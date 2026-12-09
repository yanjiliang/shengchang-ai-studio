import { randomUUID } from 'node:crypto';
import { access, rename, stat, unlink, writeFile } from 'node:fs/promises';
import { mergeAnalyzedCharacters } from './character-meta.js';
import { mergeAppendedAnalysis, preserveVoicesOnReplace, replaceChapterScenes } from './append-analysis.js';
import path from 'node:path';
import { readConfig } from './config-store.js';
import { audioContentHash, cacheAudio, createPersistentTask, deleteAudioCache, findCachedAudio, getPersistentTask, getProject, isVoiceFileReferenced, listAudioCache, listProjects, markBookChapterFailed, markBookChapterImported, nextQueuedTask, recordProjectExport, requestTaskCancellation, soundContentHash, touchCachedAudio, updatePersistentTask, updateProject } from './database.js';
import { exportProjectTimeline, probeDuration, runtimePaths, saveMedia } from './media-store.js';
import { synthesize, synthesizeSound } from './model-adapters.js';
import { analyzeNovel } from './story-analyzer.js';
import { runOneClickPipeline } from './one-click.js';
import { buildAttribution } from './attribution.js';
import { ensureBuiltinAssets } from './builtin-assets.js';
import { ensureReferenceRegistered, healReferenceRegistration, isBreezeRejection, resolveReferenceRequest, applyPronunciation, staleLineCount } from './voice-references.js';
import { cancelJobEverywhere, laneFor, PRIORITY, queuePositionOf } from './breeze-lane.js';
import { BreezeError, breezeHealth, isBreezeConnectionError } from './breeze.js';
import { createVoiceDesignJob, runVoiceDesignTask } from './voice-design.js';
import { createLineTakeJob, runLineTakeTask } from './line-takes.js';
import { analyzeAndSaveProjectDrift } from './voice-drift.js';
import { exportProjectM4b, exportProjectVideo, writeSidecarSubtitles } from './publish-export.js';

const MAX_CONCURRENCY = 2;
const INTERACTIVE_SLOTS = 1;
// 用户在等着听的任务：单句生成 / 单句重来、方向对比、音色设计。
export const INTERACTIVE_KINDS = new Set(['line', 'direction-lab', 'voice-design', 'line-take']);
let activeWorkers = 0;
let activeInteractive = 0;

function extensionForMime(mime, configuredFormat) {
  if (mime.includes('wav')) return 'wav';
  if (mime.includes('ogg')) return 'ogg';
  return configuredFormat === 'wav' ? 'wav' : 'mp3';
}

async function validCache(cache) {
  if (!cache) return false;
  try { await access(path.join(runtimePaths.MEDIA_DIR, path.basename(cache.url))); return true; }  catch { return false; }
}

const KNOWN_AUDIO_EXTENSIONS = [['mp3', 'audio/mpeg'], ['wav', 'audio/wav'], ['ogg', 'audio/ogg']];

// Eviction drops the cache row but keeps files still referenced by project
// lines. Before paying for a new synthesis, re-index such a file from disk.
export async function recoverCachedAudioFromDisk(contentHash) {
  for (const [extension, mime] of KNOWN_AUDIO_EXTENSIONS) {
    try {
      await access(path.join(runtimePaths.MEDIA_DIR, `${contentHash}.${extension}`));
      return { url: `/media/${contentHash}.${extension}`, mime };
    } catch { /* try the next extension */ }
  }
  return null;
}

// Evict oldest cache entries once cached audio exceeds cacheLimitGb. Files
// still referenced by a project line are kept on disk (only the cache row is
// dropped); unreferenced files are removed.
async function evictAudioCacheIfNeeded(limitGb) {
  const limitBytes = (Number(limitGb) || 0) * 1024 ** 3;
  if (!limitBytes) return;
  const referenced = new Set();
  for (const summary of listProjects({ includeArchived: true })) {
    const project = getProject(summary.id);
    for (const scene of project?.state?.scenes || []) {
      for (const line of scene.lines || []) {
        if (line.audioUrl) referenced.add(path.basename(line.audioUrl));
        if (line.assetUrl) referenced.add(path.basename(line.assetUrl));
      }
    }
    // 单句试听（A/B 历史）引用的缓存文件也保留，否则“采用旧试听”会 410。
    for (const record of Object.values(project?.state?.lineTakes || {})) for (const take of record?.takes || []) if (take.audioUrl) referenced.add(path.basename(take.audioUrl));
    for (const ref of Object.values(project?.state?.voiceReferences || {})) if (ref?.audioUrl) referenced.add(path.basename(ref.audioUrl));
    for (const list of Object.values(project?.state?.voiceReferenceHistory || {})) for (const ref of list || []) if (ref?.audioUrl) referenced.add(path.basename(ref.audioUrl));
  }
  let total = 0;
  const entries = [];
  for (const row of listAudioCache()) {
    const file = path.join(runtimePaths.MEDIA_DIR, path.basename(row.url));
    const size = await stat(file).then((info) => info.size).catch(() => 0);
    entries.push({ row, file, size });
    total += size;
  }
  for (const entry of entries) {
    if (total <= limitBytes) break;
    deleteAudioCache(entry.row.content_hash);
    const base = path.basename(entry.row.url);
    if (!referenced.has(base) && !isVoiceFileReferenced(base)) await unlink(entry.file).catch(() => {});
    total -= entry.size;
  }
}

// Exported for tests. The audio fields here are server-owned; trustedAudio
// tells updateProject to skip the browser-snapshot merge for this write.
export function applyResultsToProject(projectId, sceneId, results) {
  const project = getProject(projectId);
  if (!project) return;
  const resultByScene = new Map();
  for (const result of results) {
    const targetSceneId = result.sceneId || sceneId;
    if (!resultByScene.has(targetSceneId)) resultByScene.set(targetSceneId, []);
    resultByScene.get(targetSceneId).push(result);
  }
  const state = { ...project.state, scenes: (project.state.scenes || []).map((scene) => {
    if (!resultByScene.has(scene.id)) return scene;
    const lines = scene.lines.map((line) => {
      const result = resultByScene.get(scene.id).find((item) => item.lineId === line.id);
      if (!result) return line;
      return {
        ...line,
        audioUrl: result.url,
        audioMime: result.mime,
        audioHash: result.contentHash,
        generatedAt: result.createdAt,
        ...(result.engine ? { audioEngine: result.engine } : {}),
        // 进缓存键的显式 seed（采用单句试听时）；普通生成清空。stale 判断要用它复算缓存键。
        audioSeed: Number.isSafeInteger(result.requestSeed) ? result.requestSeed : null,
        // 实际出这段音频的 seed（Breeze 响应头 X-Seed）。普通生成也记，以后想“锁定这一版”
        // 就用它。缓存命中拿不到 X-Seed：同一段音频（hash 相同）沿用原值，否则为 null。
        // 只是记录，不进缓存键、不影响 stale（那是 audioSeed 的事）。
        renderSeed: Number.isSafeInteger(result.seed) ? result.seed
          : (line.audioHash === result.contentHash && Number.isSafeInteger(line.renderSeed) ? line.renderSeed : null),
        synthesizedText: result.synthesizedText,
        // 这段音频对应的原文（发音词典替换前）。stale 的 text 判断和存盘合并都对照它，
        // 而不是“上一次保存的文本”——否则改了再改回去永远清不掉。
        audioText: result.text,
        // The request captured the text at enqueue time. If the line has been
        // edited since, this fresh clip is already stale for the current text;
        // otherwise the regeneration must clear the badge.
        audioStale: String(line.text ?? '') !== String(result.text ?? ''),
      };
    });
    // A scene is only ready once every dialogue line actually has audio; a
    // partially-failed run must not relabel the scene as finished.
    const complete = lines.some((line) => line.type === 'dialogue') && lines.every((line) => line.type !== 'dialogue' || line.audioUrl);
    return { ...scene, status: complete ? 'ready' : scene.status, lines };
  }) };
  updateProject(projectId, { state, trustedAudio: true });
}

// 发音词典替换移到 voice-references.js（stale 判断要复用同一实现），这里保留导出名。
export { applyPronunciation };

// B3: the single pipeline every generation flow - manual scene/line, batch
// fill/stale, and the future one-click orchestrator - runs requests through.
// Per-line failures are collected and the run continues (TODO-2): one bad
// line must not hide the state of the lines after it. synthesize is
// injectable so tests can fail specific lines on demand.
// jobId / priority：合成请求经过该引擎的生成通道（breeze-lane.js），同一引擎的
// 并发受 engineConcurrency 限制，交互任务插到批量任务前面；取消任务时通道里的
// 排队项被移除、在飞项结果被丢弃（TASK_CANCELLED → 本函数返回 cancelled）。
//
// Breeze 连接类失败（0036）：
// - 预检：第一句真的要发给 Breeze 之前（缓存命中的句子不需要 Breeze）做一次健康检查；
//   连不上 / 超时 → 整个任务一次性返回 status 'unreachable'（code BREEZE_UNREACHABLE），
//   不再给每一句都记一条 ECONNREFUSED。
// - 运行中：参考音核对 / 合成遇到连接错误（ECONNREFUSED / ECONNRESET / 超时）按 retryDelaysMs
//   退避重试（默认 2 次）；仍失败 → 停掉本任务剩下的句子，同样返回 'unreachable'。
// - 退避等待期间取消立即生效（TASK_CANCELLED → cancelled）。
// 'unreachable' 结果：{ status, code, causeCode, error, results, failures, skippedCount, skippedLineIds }。
export const BREEZE_RETRY_DELAYS_MS = [2_000, 5_000];

function cancelledError() { return Object.assign(new Error('任务已取消'), { code: 'TASK_CANCELLED' }); }

async function waitUnlessCancelled(ms, shouldCancel) {
  const until = Date.now() + ms;
  for (;;) {
    if (shouldCancel?.()) throw cancelledError();
    const left = until - Date.now();
    if (left <= 0) return;
    await new Promise((resolve) => setTimeout(resolve, Math.min(left, 100)));
  }
}

export async function runGenerationRequests(config, requests, { projectId, sceneId, onProgress, onLaneStart, shouldCancel, jobId = '', priority = PRIORITY.batch, synthesize: synthesizeLine = synthesize, retryDelaysMs = BREEZE_RETRY_DELAYS_MS, preflight = breezeHealth } = {}) {
  const results = [];
  const failures = [];
  const projectState = getProject(projectId)?.state || {};
  const projectDictionary = projectState.pronunciationDictionary || [];
  let preflightPending = config.provider === 'breeze';
  const stopUnreachable = (index, error) => ({
    status: 'unreachable', code: 'BREEZE_UNREACHABLE', causeCode: error.code || '',
    error: `Breeze 服务连不上，任务已停止，剩余 ${requests.length - index} 句未生成：${error.message}`,
    results, failures, skippedCount: requests.length - index, skippedLineIds: requests.slice(index).map((item) => item.lineId),
    // 0037：completedLineCount = 本次已拿到音频的句数（含缓存命中）；remainingLineCount = 还需要生成的句数
    // （总数 − 已完成，含停下之前逐句失败的）。预检就失败且前面没有缓存命中时是 0 / 总数。
    completedLineCount: results.length, remainingLineCount: requests.length - results.length,
  });
  const withConnectionRetry = async (fn) => {
    for (let attempt = 0; ; attempt += 1) {
      try { return await fn(); } catch (error) {
        if (!isBreezeConnectionError(error) || attempt >= retryDelaysMs.length) throw error;
        // 重试之前先强制探一次 GET /voices（lane: null = 不看忙信号，HEALTH_TIMEOUT_MS 10 秒）；
        // 探不通就别重试，按原错误往上抛 → 停掉任务（BREEZE_UNREACHABLE，causeCode = 原错误码）。
        // - 超时：直接重试可能再等满 breezeTimeoutMs（默认 180 秒）两次。
        // - 连不上 / 被重置（0042）：服务挂了时 2 s + 5 s 的退避只是白等（e2e4 Bug 1，约 7 秒、3 次 /tts）；
        //   探测对连不上是毫秒级的。探得通（偶发的重置）才按退避重试。
        if (config.provider === 'breeze') {
          const health = await preflight(config, { lane: null });
          if (shouldCancel?.()) throw cancelledError();
          if (!health.reachable) throw error;
        }
        await waitUnlessCancelled(retryDelaysMs[attempt], shouldCancel);
      }
    }
  };
  for (let index = 0; index < requests.length; index += 1) {
    if (shouldCancel?.()) return { status: 'cancelled', results, failures };
    const request = requests[index];
    onProgress?.({ index, total: requests.length, message: `正在处理 ${index + 1} / ${requests.length} 句` });
    try {
      // Breeze 下有参考音的角色：voiceId 换成注册的 Breeze voice，参考指纹进缓存键。
      const resolved = resolveReferenceRequest(config, projectState, { ...request, text: applyPronunciation(request.text, projectDictionary) });
      const contentHash = audioContentHash(config, resolved);
      const cached = findCachedAudio(contentHash);
      const reqSeed = Number.isSafeInteger(request.seed) ? { requestSeed: request.seed } : {};
      if (await validCache(cached)) {
        // Hit: record last_used_at only (eviction is LRU). created_at must keep
        // meaning "when this audio was generated" — re-inserting it made every
        // cache hit look like a fresh render (0005).
        touchCachedAudio(contentHash);
        results.push({ lineId: request.lineId, sceneId: request.sceneId || sceneId, url: cached.url, mime: cached.mime, text: request.text, synthesizedText: resolved.text, contentHash, voiceId: resolved.voiceId || '', engine: config.provider || '', cached: true, ...reqSeed, createdAt: Date.now() });
      } else {
        const recovered = await recoverCachedAudioFromDisk(contentHash);
        if (recovered) {
          cacheAudio({ contentHash, url: recovered.url, mime: recovered.mime, provider: config.provider || '', model: config.model || '', voiceId: resolved.voiceId || '' });
          results.push({ lineId: request.lineId, sceneId: request.sceneId || sceneId, url: recovered.url, mime: recovered.mime, text: request.text, synthesizedText: resolved.text, contentHash, voiceId: resolved.voiceId || '', engine: config.provider || '', cached: true, ...reqSeed, createdAt: Date.now() });
        } else {
          if (preflightPending) {
            preflightPending = false;
            const health = await preflight(config, { lane: laneFor('breeze', config) });
            if (shouldCancel?.()) return { status: 'cancelled', results, failures };
            if (!health.reachable && ['unreachable', 'timeout'].includes(health.status)) {
              return stopUnreachable(index, new BreezeError(health.error || 'Breeze 服务连不上', { code: health.status === 'timeout' ? 'BREEZE_TIMEOUT' : 'BREEZE_UNREACHABLE' }));
            }
          }
          const reference = resolved.referenceHash ? projectState.voiceReferences[request.speakerId] : null;
          if (reference) await withConnectionRetry(() => ensureReferenceRegistered(config, reference));
          // 取消可能发生在上面的 await 期间（此时还不在通道里，cancelJobEverywhere 摸不到）：
          // 进通道前同步再查一次；轮到它时再查一次，已取消的绝不发给引擎。
          if (shouldCancel?.()) return { status: 'cancelled', results, failures };
          const synthesizeOnce = () => laneFor(config.provider, config).run({ jobId, priority, fn: () => {
            if (shouldCancel?.()) throw Object.assign(new Error('任务已取消'), { code: 'TASK_CANCELLED' });
            // 轮到它、真的要发给引擎了（单句试听据此从 queued 变 running）。
            onLaneStart?.({ lineId: request.lineId });
            return synthesizeLine(config, resolved);
          } });
          let audio;
          try { audio = await withConnectionRetry(synthesizeOnce); } catch (error) {
            // 自愈：Breeze 重启后注册表是空的，/tts 拒收这个 voiceId。重新核对 GET /voices，
            // 确实不在就用本地参考音补注册，然后重试一次（只一次）；voice 在则原样报错。
            if (!reference || !isBreezeRejection(error) || !(await withConnectionRetry(() => healReferenceRegistration(config, reference)))) throw error;
            if (shouldCancel?.()) return { status: 'cancelled', results, failures };
            audio = await withConnectionRetry(synthesizeOnce);
          }
          const extension = extensionForMime(audio.mime, config.audioFormat);
          const saved = await saveMedia(contentHash, extension, audio.buffer);
          cacheAudio({ contentHash, url: saved.url, mime: audio.mime, provider: config.provider || '', model: config.model || '', voiceId: resolved.voiceId || '' });
          results.push({ lineId: request.lineId, sceneId: request.sceneId || sceneId, url: saved.url, mime: audio.mime, text: request.text, synthesizedText: resolved.text, contentHash, voiceId: resolved.voiceId || '', engine: config.provider || '', cached: false, ...reqSeed, ...(Number.isSafeInteger(audio.seed) ? { seed: audio.seed } : {}), usage: audio.usage || null, usageExpected: config.provider === 'volcengine-api-key', createdAt: Date.now() });
        }
      }
    } catch (error) {
      if (error.code === 'TASK_CANCELLED') return { status: 'cancelled', results, failures };
      // 重试过仍连不上：Breeze 挂了，剩下的句子不再逐句失败。
      if (config.provider === 'breeze' && isBreezeConnectionError(error)) return stopUnreachable(index, error);
      failures.push({ lineId: request.lineId, sceneId: request.sceneId || sceneId, text: request.text, error: error.name === 'AbortError' ? '模型请求超时' : error.message, ...(error.code ? { code: error.code } : {}) });
    }
  }
  return { status: 'done', results, failures };
}

// 计费字数只统计真正调用了模型的句子（缓存命中不计费）；没有 usage 的
// 提供方（demo / custom）返回 null，避免把“未知”显示成 0。
export function sumBilledCharacters(results) {
  const billed = results.map((item) => item.usage?.billedCharacters).filter((value) => Number.isFinite(value));
  return billed.length ? billed.reduce((sum, value) => sum + value, 0) : null;
}

// 诚实的计费汇总：billedCharacters 只是“已知部分”之和；本该返回 usage
// （豆包 API Key）却没返回的新生成句子单独计数，避免把部分和当成总数。
// 缓存命中不调用接口、不计费，也单独计数。
export function summarizeBilling(results) {
  const fresh = results.filter((item) => !item.cached);
  return {
    billedCharacters: sumBilledCharacters(results),
    freshCount: fresh.length,
    cacheHits: results.length - fresh.length,
    missingUsageCount: fresh.filter((item) => item.usageExpected && !Number.isFinite(item.usage?.billedCharacters)).length,
  };
}

async function runGenerationTask(task, config) {
  const requests = task.payload.requests || [];
  // Direction-lab takes (design Approach C) are auditions only: same line,
  // different 潜台词/情绪/强度/距离. The clips land in the audio cache (keyed
  // by those params), so applying a take to the line and regenerating hits
  // the cache for free — but the take itself must never overwrite the line.
  const isDirectionLab = task.kind === 'direction-lab';
  updatePersistentTask(task.id, { status: 'running', progress: 2, message: isDirectionLab ? '正在生成方向对比' : '正在准备生成参数', startedAt: Date.now(), error: '' });
  try {
    const outcome = await runGenerationRequests(config, requests, {
      projectId: task.projectId,
      sceneId: task.sceneId,
      onProgress: ({ index, total, message }) => updatePersistentTask(task.id, { message, progress: Math.max(3, Math.round((index / total) * 90)) }),
      shouldCancel: () => Boolean(getPersistentTask(task.id)?.cancelRequested),
      jobId: task.id,
      priority: INTERACTIVE_KINDS.has(task.kind) ? PRIORITY.interactive : PRIORITY.batch,
    });
    if (outcome.status === 'cancelled') {
      updatePersistentTask(task.id, { status: 'cancelled', message: '任务已取消', result: { results: outcome.results }, completedAt: Date.now() });
      return;
    }
    if (outcome.status === 'unreachable') {
      // 已生成的句子照常写入项目（重试时缓存命中、不再付费）；任务整体失败一次，code 在 result.code。
      if (!isDirectionLab && outcome.results.length) applyResultsToProject(task.projectId, task.sceneId, outcome.results);
      updatePersistentTask(task.id, {
        status: 'failed', message: `Breeze 服务连不上，任务已停止（${outcome.results.length} 句已完成，${outcome.skippedCount} 句未生成）`, error: outcome.error,
        result: { code: outcome.code, causeCode: outcome.causeCode, results: outcome.results, failures: outcome.failures, skippedCount: outcome.skippedCount, skippedLineIds: outcome.skippedLineIds, completedLineCount: outcome.completedLineCount, remainingLineCount: outcome.remainingLineCount, ...summarizeBilling(outcome.results) },
        completedAt: Date.now(),
      });
      return;
    }
    if (!isDirectionLab) {
      applyResultsToProject(task.projectId, task.sceneId, outcome.results);
      if (outcome.results.length) await analyzeAndSaveProjectDrift(task.projectId, config).catch(() => {});
    }
    await evictAudioCacheIfNeeded(config.cacheLimitGb);
    const { results, failures } = outcome;
    const { cacheHits, billedCharacters, freshCount, missingUsageCount } = summarizeBilling(results);
    const billing = { cacheHits, billedCharacters, freshCount, missingUsageCount };
    const usageNote = missingUsageCount ? `；${missingUsageCount} 句新生成的语音没有返回计费字数，计费字数只含已知部分` : '';
    if (failures.length) {
      // All-failed runs keep the failed status so one-click retry applies;
      // partial failures complete so the good audio lands in the project.
      // Successful lines stay in the audio cache, so a retry replays them
      // for free and only pays for the failed ones.
      const allFailed = !results.length;
      updatePersistentTask(task.id, {
        status: allFailed ? 'failed' : 'completed', progress: 100,
        message: allFailed ? `生成失败：${failures.length} 句全部失败` : `生成完成：${results.length} 句成功，${failures.length} 句失败（任务历史可逐句查看）${usageNote}`,
        error: allFailed ? failures[0].error : '',
        result: { results, failures, ...billing }, completedAt: Date.now(),
      });
      return;
    }
    updatePersistentTask(task.id, { status: 'completed', progress: 100, message: isDirectionLab
      ? `方向对比已生成（${results.length} 组，可在检查器试听）`
      : `${cacheHits ? `生成完成，复用了 ${cacheHits} 条缓存` : '语音已生成并写入项目'}${usageNote}`, result: { results, ...billing }, completedAt: Date.now() });
  } catch (error) {
    updatePersistentTask(task.id, { status: 'failed', message: '生成失败', error: error.name === 'AbortError' ? '模型请求超时' : error.message, completedAt: Date.now() });
  }
}

// 逐章导入时给场景名带上章节标题：文本模型可能把一章拆成几个场景，
// 标题只写“山门/夜雨”时，侧栏里看不出属于哪一章。章节标题可能带卷名前缀，
// 这里只取卷名部分，避免“章节名 · 章节名”重复。
function labelChapterScenes(scenes, chapterTitle) {
  const prefix = String(chapterTitle || '').trim();
  if (!prefix || prefix === '全文') return scenes;
  // 章节标题可能是“卷名 · 章节名”；场景名只需要卷名做前缀，避免“章节名 · 章节名”重复。
  const volume = prefix.includes(' · ') ? prefix.split(' · ')[0].trim() : '';
  return scenes.map((scene) => {
    const title = String(scene.title || '').trim();
    if (!title) return { ...scene, title: prefix };
    if (volume) {
      if (title.includes(volume)) return scene;
      return { ...scene, title: `${volume} · ${title}` };
    }
    if (title === prefix || title.startsWith(prefix) || prefix.startsWith(title)) return scene;
    return { ...scene, title: `${prefix} · ${title}` };
  });
}

async function probeValidDurationMs(filePath, probe) {
  try {
    const durationMs = Math.round((await probe(filePath)) * 1000);
    return Number.isFinite(durationMs) && durationMs > 0 ? durationMs : 0;
  } catch (error) {
    if (error?.code === 'ENOENT') throw error;
    return 0;
  }
}

// 声音素材生成与缓存（导出给测试）：先写临时文件并校验有效时长，通过后再原子落盘
// 并写入 audio_cache，避免损坏音频污染缓存导致重试反复命中坏文件。
export async function generateSoundAsset(config, sound, { synthesize: synthesizeClip = synthesizeSound, probe = probeDuration } = {}) {
  // Same content-addressed cache as speech, keyed by prompt + params: the
  // same description reused anywhere in the project is a free hit.
  const contentHash = soundContentHash(config, sound);
  const cached = findCachedAudio(contentHash);
  let badCachedUrl = '';
  if (await validCache(cached)) {
    const durationMs = await probeValidDurationMs(path.join(runtimePaths.MEDIA_DIR, path.basename(cached.url)), probe);
    if (durationMs > 0) {
      touchCachedAudio(contentHash);
      return { url: cached.url, mime: cached.mime, contentHash, durationMs, cached: true };
    }
    badCachedUrl = cached.url;
    deleteAudioCache(contentHash);
  }
  const recovered = await recoverCachedAudioFromDisk(contentHash);
  if (recovered && recovered.url !== badCachedUrl) {
    const durationMs = await probeValidDurationMs(path.join(runtimePaths.MEDIA_DIR, path.basename(recovered.url)), probe);
    if (durationMs > 0) {
      cacheAudio({ contentHash, url: recovered.url, mime: recovered.mime, provider: config.sfxProvider || 'demo', model: config.sfxModel || '', voiceId: '' });
      return { url: recovered.url, mime: recovered.mime, contentHash, durationMs, cached: true };
    }
  }
  const audio = await synthesizeClip(config, sound);
  const extension = extensionForMime(audio.mime, 'mp3');
  const staged = await saveMedia(`.tmp-${contentHash}-${randomUUID()}`, extension, audio.buffer);
  try {
    // Report the decoded file duration; undecodable or zero-length files must
    // never be promoted to the cache path.
    const durationMs = Math.round((await probe(staged.target)) * 1000);
    if (!Number.isFinite(durationMs) || durationMs <= 0) throw new Error('生成的声音素材没有有效时长，请重新生成');
    const finalTarget = path.join(runtimePaths.MEDIA_DIR, `${contentHash}.${extension}`);
    await rename(staged.target, finalTarget);
    const url = `/media/${path.basename(finalTarget)}`;
    cacheAudio({ contentHash, url, mime: audio.mime, provider: config.sfxProvider || 'demo', model: config.sfxModel || '', voiceId: '' });
    return { url, mime: audio.mime, contentHash, durationMs, cached: false };
  } catch (error) {
    await unlink(staged.target).catch(() => {});
    throw error;
  }
}

async function runTask(task) {
  const config = await readConfig();
  if (task.kind === 'voice-design') return runVoiceDesignTask(task, config);
  if (task.kind === 'line-take') return runLineTakeTask(task, config, { runGeneration: runGenerationRequests });
  if (task.kind === 'one-click') {
    // The pipeline owns its progress/message/status writes; this wrapper only
    // maps its outcomes onto task status.
    updatePersistentTask(task.id, { status: 'running', progress: 2, message: '一键成片启动', startedAt: Date.now(), error: '' });
    try {
      await runOneClickPipeline(task, config);
    } catch (error) {
      if (error.code === 'TASK_CANCELLED') updatePersistentTask(task.id, { status: 'cancelled', message: '一键成片已取消', error: '', completedAt: Date.now() });
      else updatePersistentTask(task.id, { status: 'failed', message: error.code === 'VOICE_NOT_READY' ? '一键成片暂停：有角色缺少参考音' : error.code === 'BREEZE_UNREACHABLE' ? '一键成片已停止：Breeze 服务连不上' : '一键成片失败', error: error.message, completedAt: Date.now(), ...(error.details ? { result: { code: error.code, ...error.details } } : {}) });
    }
    return;
  }
  if (task.kind === 'export-project') {
    const episodeId = String(task.payload?.episodeId || '');
    const sceneIds = Array.isArray(task.payload?.sceneIds) && task.payload.sceneIds.length ? task.payload.sceneIds : null;
    updatePersistentTask(task.id, { status: 'running', progress: 5, message: episodeId ? '正在准备分集时间轴' : '正在准备整集时间轴', startedAt: Date.now(), error: '' });
    try {
      const project = getProject(task.projectId);
      if (!project) throw new Error('导出目标项目不存在');
      const result = await exportProjectTimeline({
        project, targetLufs: config.targetLufs, episodeId, sceneIds,
        shouldCancel: () => Boolean(getPersistentTask(task.id)?.cancelRequested),
        onProgress: ({ progress, message }) => updatePersistentTask(task.id, { progress, message }),
      });
      const exportedSceneIds = (result.scenes || []).map((item) => item.sceneId);
      result.staleLineCount = staleLineCount(config, project, (episodeId || sceneIds) ? { sceneIds: exportedSceneIds } : {});
      // 随片生成同步字幕（.srt / .lrc）与来源清单
      try {
        const baseName = String(result.name || '').replace(/\.[^.]+$/, '');
        const publish = project.state?.publishSettings || {};
        const sidecars = await writeSidecarSubtitles({
          project,
          timeline: result,
          baseName,
          title: result.episodeTitle ? `${project.name} · ${result.episodeTitle}` : project.name,
          artist: publish.author || '声场',
          album: project.name,
          includeSpeaker: publish.includeSpeaker !== false,
        });
        if (sidecars.srtUrl) result.srtUrl = sidecars.srtUrl;
        if (sidecars.lrcUrl) result.lrcUrl = sidecars.lrcUrl;
      } catch { /* subtitle sidecar is best-effort */ }
      try {
        const exportedSet = new Set(exportedSceneIds);
        const targetScenes = (episodeId || sceneIds)
          ? (project.state.scenes || []).filter((scene) => exportedSet.has(scene.id))
          : (project.state.scenes || []);
        const lines = targetScenes.flatMap((scene) => scene.lines || []);
        const attribution = buildAttribution({ lines, assets: project.state.assets || [], builtinIndex: await ensureBuiltinAssets() });
        const name = String(result.name || '').replace(/\.[^.]+$/, '');
        await writeFile(path.join(runtimePaths.EXPORT_DIR, `${name}-来源清单.txt`), `${attribution}\n`, 'utf8');
        result.attributionUrl = `/media/exports/${encodeURIComponent(`${name}-来源清单.txt`)}`;
      } catch { /* attribution is best-effort; the export itself is done */ }
      try {
        recordProjectExport({
          projectId: project.id,
          scope: result.scope || (episodeId ? 'episode' : 'full'),
          format: 'mp3',
          episodeId: result.episodeId || episodeId,
          title: result.episodeTitle || `${project.name} · 整集`,
          filename: result.name,
          url: result.url,
          attributionUrl: result.attributionUrl || '',
          srtUrl: result.srtUrl || '',
          lrcUrl: result.lrcUrl || '',
          durationMs: result.durationMs,
          sceneCount: result.sceneCount,
          trackCount: result.trackCount,
          sizeBytes: result.sizeBytes || 0,
          lufs: result.lufs,
          targetLufs: result.targetLufs,
          staleLineCount: result.staleLineCount,
          taskId: task.id,
        });
      } catch { /* recording export history is best-effort */ }
      const doneMessage = result.episodeTitle
        ? `分集「${result.episodeTitle}」导出完成，共 ${result.sceneCount} 个场景`
        : `整集导出完成，共 ${result.sceneCount} 个场景`;
      updatePersistentTask(task.id, { status: 'completed', progress: 100, message: doneMessage, result, completedAt: Date.now() });
    } catch (error) {
      if (error.code === 'TASK_CANCELLED') updatePersistentTask(task.id, { status: 'cancelled', message: episodeId ? '分集导出已取消' : '整集导出已取消', error: '', completedAt: Date.now() });
      else updatePersistentTask(task.id, { status: 'failed', message: episodeId ? '分集导出失败' : '整集导出失败', error: error.message, completedAt: Date.now() });
    }
    return;
  }
  if (task.kind === 'export-m4b') {
    const payload = task.payload || {};
    const episodeId = String(payload.episodeId || '');
    const sceneId = String(payload.sceneId || '');
    const sceneIds = Array.isArray(payload.sceneIds) && payload.sceneIds.length ? payload.sceneIds : null;
    updatePersistentTask(task.id, { status: 'running', progress: 5, message: '正在准备 M4B 有声书时间轴与章节', startedAt: Date.now(), error: '' });
    try {
      const project = getProject(task.projectId);
      if (!project) throw new Error('导出目标项目不存在');
      const result = await exportProjectM4b({
        project,
        targetLufs: config.targetLufs,
        episodeId,
        sceneId,
        sceneIds,
        author: payload.author || '',
        coverTheme: payload.coverTheme || '',
        includeSpeaker: payload.includeSpeaker !== false,
        shouldCancel: () => Boolean(getPersistentTask(task.id)?.cancelRequested),
        onProgress: ({ progress, message }) => updatePersistentTask(task.id, { progress, message }),
      });
      const exportedSceneIds = (result.scenes || []).map((item) => item.sceneId);
      result.staleLineCount = staleLineCount(config, project, (episodeId || sceneId || sceneIds) ? { sceneIds: exportedSceneIds } : {});
      try {
        const exportedSet = new Set(exportedSceneIds);
        const targetScenes = (episodeId || sceneId || sceneIds)
          ? (project.state.scenes || []).filter((scene) => exportedSet.has(scene.id))
          : (project.state.scenes || []);
        const lines = targetScenes.flatMap((scene) => scene.lines || []);
        const attribution = buildAttribution({ lines, assets: project.state.assets || [], builtinIndex: await ensureBuiltinAssets() });
        const name = String(result.name || '').replace(/\.[^.]+$/, '');
        await writeFile(path.join(runtimePaths.EXPORT_DIR, `${name}-来源清单.txt`), `${attribution}\n`, 'utf8');
        result.attributionUrl = `/media/exports/${encodeURIComponent(`${name}-来源清单.txt`)}`;
      } catch { /* attribution is best-effort */ }
      try {
        recordProjectExport({
          projectId: project.id,
          scope: result.scope || (sceneId ? 'scene' : episodeId ? 'episode' : 'full'),
          format: 'm4b',
          episodeId: result.episodeId || episodeId,
          sceneId: result.sceneId || sceneId,
          title: result.episodeTitle || result.sceneTitle || `${project.name} · M4B 有声书`,
          filename: result.name,
          url: result.url,
          attributionUrl: result.attributionUrl || '',
          srtUrl: result.srtUrl || '',
          lrcUrl: result.lrcUrl || '',
          meta: { chapterCount: result.chapterCount || 0, coverTheme: result.coverTheme || '' },
          durationMs: result.durationMs,
          sceneCount: result.sceneCount,
          trackCount: result.trackCount,
          sizeBytes: result.sizeBytes || 0,
          lufs: result.lufs,
          targetLufs: result.targetLufs,
          staleLineCount: result.staleLineCount,
          taskId: task.id,
        });
      } catch { /* best-effort */ }
      updatePersistentTask(task.id, {
        status: 'completed',
        progress: 100,
        message: `M4B 有声书导出完成，共 ${result.chapterCount} 个章节`,
        result,
        completedAt: Date.now(),
      });
    } catch (error) {
      if (error.code === 'TASK_CANCELLED') updatePersistentTask(task.id, { status: 'cancelled', message: 'M4B 导出已取消', error: '', completedAt: Date.now() });
      else updatePersistentTask(task.id, { status: 'failed', message: 'M4B 导出失败', error: error.message, completedAt: Date.now() });
    }
    return;
  }
  if (task.kind === 'export-video') {
    const payload = task.payload || {};
    const episodeId = String(payload.episodeId || '');
    const sceneId = String(payload.sceneId || '');
    const sceneIds = Array.isArray(payload.sceneIds) && payload.sceneIds.length ? payload.sceneIds : null;
    updatePersistentTask(task.id, { status: 'running', progress: 5, message: '正在准备 MP4 视频成片混音与字幕', startedAt: Date.now(), error: '' });
    try {
      const project = getProject(task.projectId);
      if (!project) throw new Error('导出目标项目不存在');
      const result = await exportProjectVideo({
        project,
        targetLufs: config.targetLufs,
        episodeId,
        sceneId,
        sceneIds,
        aspect: payload.aspect || '',
        coverTheme: payload.coverTheme || '',
        author: payload.author || '',
        burnSubtitles: payload.burnSubtitles,
        includeSpeaker: payload.includeSpeaker,
        showWaveform: payload.showWaveform,
        shouldCancel: () => Boolean(getPersistentTask(task.id)?.cancelRequested),
        onProgress: ({ progress, message }) => updatePersistentTask(task.id, { progress, message }),
      });
      const exportedSceneIds = (result.scenes || []).map((item) => item.sceneId);
      result.staleLineCount = staleLineCount(config, project, (episodeId || sceneId || sceneIds) ? { sceneIds: exportedSceneIds } : {});
      try {
        const exportedSet = new Set(exportedSceneIds);
        const targetScenes = (episodeId || sceneId || sceneIds)
          ? (project.state.scenes || []).filter((scene) => exportedSet.has(scene.id))
          : (project.state.scenes || []);
        const lines = targetScenes.flatMap((scene) => scene.lines || []);
        const attribution = buildAttribution({ lines, assets: project.state.assets || [], builtinIndex: await ensureBuiltinAssets() });
        const name = String(result.name || '').replace(/\.[^.]+$/, '');
        await writeFile(path.join(runtimePaths.EXPORT_DIR, `${name}-来源清单.txt`), `${attribution}\n`, 'utf8');
        result.attributionUrl = `/media/exports/${encodeURIComponent(`${name}-来源清单.txt`)}`;
      } catch { /* attribution is best-effort */ }
      try {
        recordProjectExport({
          projectId: project.id,
          scope: result.scope || (sceneId ? 'scene' : episodeId ? 'episode' : 'full'),
          format: 'mp4',
          episodeId: result.episodeId || episodeId,
          sceneId: result.sceneId || sceneId,
          title: result.episodeTitle || result.sceneTitle || `${project.name} · 视频成片`,
          filename: result.name,
          url: result.url,
          attributionUrl: result.attributionUrl || '',
          srtUrl: result.srtUrl || '',
          lrcUrl: result.lrcUrl || '',
          meta: {
            aspect: result.aspect,
            width: result.width,
            height: result.height,
            coverTheme: result.coverTheme,
            burnSubtitles: result.burnSubtitles,
            showWaveform: result.showWaveform,
            cueCount: result.cueCount || 0,
          },
          durationMs: result.durationMs,
          sceneCount: result.sceneCount,
          trackCount: result.trackCount,
          sizeBytes: result.sizeBytes || 0,
          lufs: result.lufs,
          targetLufs: result.targetLufs,
          staleLineCount: result.staleLineCount,
          taskId: task.id,
        });
      } catch { /* best-effort */ }
      updatePersistentTask(task.id, {
        status: 'completed',
        progress: 100,
        message: `MP4 视频成片导出完成（${result.width}×${result.height} · ${result.sceneCount} 场）`,
        result,
        completedAt: Date.now(),
      });
    } catch (error) {
      if (error.code === 'TASK_CANCELLED') updatePersistentTask(task.id, { status: 'cancelled', message: '视频导出已取消', error: '', completedAt: Date.now() });
      else updatePersistentTask(task.id, { status: 'failed', message: '视频导出失败', error: error.message, completedAt: Date.now() });
    }
    return;
  }
  if (task.kind === 'sound-generate') {
    const sound = task.payload.sound || {};
    updatePersistentTask(task.id, { status: 'running', progress: 10, message: `正在生成声音素材：${String(sound.prompt || '').slice(0, 30)}`, startedAt: Date.now(), error: '' });
    try {
      const { url, mime, contentHash, durationMs } = await generateSoundAsset(config, sound);
      await evictAudioCacheIfNeeded(config.cacheLimitGb);
      updatePersistentTask(task.id, {
        status: 'completed', progress: 100, message: `声音素材已生成：${String(sound.prompt || '').slice(0, 30)}`,
        result: { url, mime, name: `${String(sound.prompt || '声音素材').slice(0, 24)}`, contentHash, durationMs, prompt: sound.prompt, type: sound.type, provider: config.sfxProvider || 'demo' },
        completedAt: Date.now(),
      });
    } catch (error) {
      updatePersistentTask(task.id, { status: 'failed', message: '声音素材生成失败', error: error.message, completedAt: Date.now() });
    }
    return;
  }
  if (task.kind === 'analyze-novel') {
    updatePersistentTask(task.id, { status: 'running', progress: 8, message: '正在理解人物、场景与剧情结构', startedAt: Date.now(), error: '' });
    try {
      const before = getProject(task.projectId);
      if (!before) throw new Error('分析目标项目不存在');
      const append = Boolean(task.payload.appendScenes);
      const replaceChapter = Boolean(task.payload.replaceChapter);
      const replaceSceneIds = Array.isArray(task.payload.replaceSceneIds) ? task.payload.replaceSceneIds.filter(Boolean) : [];
      const isScopedReplace = replaceChapter || replaceSceneIds.length > 0;
      const keepCharacters = append || isScopedReplace;
      const seedPreviousScene = (() => {
        const existingScenes = before.state?.scenes || [];
        if (replaceSceneIds.length) {
          const idx = existingScenes.findIndex((scene) => replaceSceneIds.includes(scene.id));
          return idx > 0 ? existingScenes[idx - 1] : null;
        }
        if (replaceChapter && task.payload.bookId && Number.isInteger(task.payload.chapterIndex)) {
          const idx = existingScenes.findIndex((scene) => scene.sourceBookId === task.payload.bookId && scene.sourceChapterIndex === task.payload.chapterIndex);
          return idx > 0 ? existingScenes[idx - 1] : null;
        }
        return append ? existingScenes.at(-1) || null : null;
      })();
      const analyzed = await analyzeNovel(config, { ...task.payload, seedCharacters: keepCharacters ? before.state?.characters || [] : [], seedPreviousScene }, {
        shouldCancel: () => Boolean(getPersistentTask(task.id)?.cancelRequested),
        onProgress: ({ current, total, progress, message }) => updatePersistentTask(task.id, { progress, message: message || `正在拆解原文 ${current} / ${total} 段` }),
        // Chunk checkpoints land in the task payload; retryTask copies the
        // payload, so a failed multi-chunk run resumes from the last completed
        // chunk instead of re-paying for every LLM call.
        resume: task.payload.resume,
        onCheckpoint: (checkpoint) => updatePersistentTask(task.id, { payload: { resume: checkpoint } }),
        chunkChars: Number(config.llmChunkChars) || 6_000,
      });
      const project = getProject(task.projectId);
      if (!project) throw new Error('分析目标项目不存在');
      let state;
      let sourceText;
      let nextName = analyzed.name;
      let writtenSceneIds = [];
      let replacedSceneCount = 0;
      const chapterTitle = String(task.payload.chapterTitle || '').trim();
      const bookId = String(task.payload.bookId || '');
      const chapterIndex = Number.isInteger(task.payload.chapterIndex) ? task.payload.chapterIndex : null;
      const renumber = (scenes) => scenes.map((scene, index) => ({ ...scene, number: String(index + 1).padStart(2, '0') }));
      const tagChapter = (scenes) => (bookId && chapterIndex !== null
        ? scenes.map((scene) => ({ ...scene, sourceBookId: bookId, sourceChapterIndex: chapterIndex, sourceChapterTitle: chapterTitle }))
        : scenes);

      if (isScopedReplace) {
        const replaced = replaceChapterScenes(project.state, analyzed, {
          bookId,
          chapterIndex,
          chapterTitle,
          previousSceneIds: Array.isArray(task.payload.previousSceneIds) ? task.payload.previousSceneIds : [],
          replaceSceneIds,
          labelScenes: labelChapterScenes,
        });
        state = replaced.state;
        writtenSceneIds = replaced.newScenes.map((scene) => scene.id);
        replacedSceneCount = replaced.replacedSceneIds.length;
        sourceText = project.sourceText || task.payload.text;
        nextName = project.name;
      } else if (append) {
        const merged = mergeAppendedAnalysis(project.state, analyzed);
        const addedScenes = tagChapter(labelChapterScenes(merged.scenes, chapterTitle));
        writtenSceneIds = addedScenes.map((scene) => scene.id);
        const scenes = renumber([...(project.state.scenes || []), ...addedScenes]);
        state = { ...project.state, characters: merged.characters, scenes, breakdown: analyzed.breakdown };
        // 逐章导入时 sourceText 跟着累积，保证“查看小说原文”是完整的已导入内容。
        sourceText = project.sourceText ? `${project.sourceText}\n\n${task.payload.text}` : task.payload.text;
      } else {
        const preserved = preserveVoicesOnReplace(project.state, analyzed);
        const freshScenes = renumber(tagChapter(labelChapterScenes(preserved.scenes, chapterTitle)));
        writtenSceneIds = freshScenes.map((scene) => scene.id);
        state = { ...project.state, characters: preserved.characters, scenes: freshScenes, assets: project.state.assets || [], breakdown: analyzed.breakdown };
        sourceText = task.payload.text;
      }
      updateProject(task.projectId, { name: nextName, genre: analyzed.genre || project.genre, sourceFilename: task.payload.filename || project.sourceFilename, sourceText, trustedAudio: true, state });
      // 这本书的章节进度：只有项目写入成功后才标记已导入并记录场景 ID，失败可在导入记录里看到原因。
      if (bookId && chapterIndex !== null) markBookChapterImported(bookId, chapterIndex, { taskId: task.id, sceneCount: writtenSceneIds.length, sceneIds: writtenSceneIds });
      const doneMsg = isScopedReplace
        ? `重拆完成：新生成 ${writtenSceneIds.length} 个场景${replacedSceneCount ? `（已替换 ${replacedSceneCount} 个旧场景，已锁定音色已保留）` : ''}`
        : `拆解完成，共 ${writtenSceneIds.length} 个场景`;
      updatePersistentTask(task.id, {
        status: 'completed', progress: 100, message: doneMsg,
        result: {
          sceneCount: writtenSceneIds.length,
          replacedSceneCount,
          characterCount: analyzed.characters.length,
          breakdown: analyzed.breakdown,
          ...(isScopedReplace ? { replaced: true } : {}),
          ...(bookId ? { bookId, chapterIndex, chapterTitle: task.payload.chapterTitle || '' } : {}),
        },
        completedAt: Date.now(),
      });
    } catch (error) {
      const bookId = String(task.payload.bookId || '');
      const chapterIndex = Number.isInteger(task.payload.chapterIndex) ? task.payload.chapterIndex : null;
      if (bookId && chapterIndex !== null && error.code !== 'TASK_CANCELLED') markBookChapterFailed(bookId, chapterIndex, error.message);
      if (error.code === 'TASK_CANCELLED') updatePersistentTask(task.id, { status: 'cancelled', message: '小说拆解已取消', error: '', completedAt: Date.now() });
      else updatePersistentTask(task.id, { status: 'failed', message: '小说拆解失败', error: error.name === 'AbortError' ? '文本模型请求超时' : error.message, completedAt: Date.now() });
    }
    return;
  }
  await runGenerationTask(task, config);
}

// 两个通用槽（任意任务，先来先领）+ 一个交互槽（只领试听 / 单句 / 音色设计）：
// 两个整场批量任务占满通用槽时，用户点的单句试听不必等它们跑完才被领取；
// 真正发往引擎的顺序再由生成通道按优先级排（交互先于批量）。
function claim(task, slot) {
  if (slot === 'interactive') activeInteractive += 1; else activeWorkers += 1;
  updatePersistentTask(task.id, { status: 'running', message: '本地工作进程已领取任务', startedAt: Date.now() });
  runTask(task).finally(() => {
    if (slot === 'interactive') activeInteractive -= 1; else activeWorkers -= 1;
    queueMicrotask(pumpQueue);
  });
}

function pumpQueue() {
  while (activeInteractive < INTERACTIVE_SLOTS) {
    const task = nextQueuedTask({ kinds: [...INTERACTIVE_KINDS] });
    if (!task) break;
    claim(task, 'interactive');
  }
  while (activeWorkers < MAX_CONCURRENCY) {
    const task = nextQueuedTask();
    if (!task) break;
    claim(task, 'general');
  }
}

const GENERATION_KINDS = new Set(['scene', 'line', 'batch-missing', 'batch-stale', 'direction-lab']);

export function enqueueGeneration(input) {
  const kind = GENERATION_KINDS.has(input.kind) ? input.kind : 'scene';
  const task = createPersistentTask({ kind, projectId: input.projectId, sceneId: input.sceneId || '', payload: { requests: input.requests } });
  queueMicrotask(pumpQueue);
  return task;
}

export function enqueueNovelAnalysis(input) {
  const task = createPersistentTask({
    kind: 'analyze-novel',
    projectId: input.projectId,
    payload: {
      text: input.text,
      filename: input.filename,
      name: input.name,
      appendScenes: Boolean(input.appendScenes),
      replaceChapter: Boolean(input.replaceChapter),
      previousSceneIds: Array.isArray(input.previousSceneIds) ? input.previousSceneIds : [],
      replaceSceneIds: Array.isArray(input.replaceSceneIds) ? input.replaceSceneIds : [],
      chapterTitle: String(input.chapterTitle || ''),
      bookId: String(input.bookId || ''),
      chapterIndex: Number.isInteger(input.chapterIndex) ? input.chapterIndex : null,
    },
  });
  queueMicrotask(pumpQueue);
  return task;
}

export function enqueueSoundGeneration(input) {
  const task = createPersistentTask({ kind: 'sound-generate', projectId: input.projectId, payload: { sound: input.sound } });
  queueMicrotask(pumpQueue);
  return task;
}

export function enqueueProjectExport(input) {
  const payload = {
    ...(input.episodeId ? { episodeId: String(input.episodeId) } : {}),
    ...(Array.isArray(input.sceneIds) && input.sceneIds.length ? { sceneIds: input.sceneIds } : {}),
  };
  const task = createPersistentTask({ kind: 'export-project', projectId: input.projectId, payload });
  queueMicrotask(pumpQueue);
  return task;
}

export function enqueueM4bExport(input) {
  const payload = {
    ...(input.episodeId ? { episodeId: String(input.episodeId) } : {}),
    ...(input.sceneId ? { sceneId: String(input.sceneId) } : {}),
    ...(Array.isArray(input.sceneIds) && input.sceneIds.length ? { sceneIds: input.sceneIds } : {}),
    ...(input.author ? { author: String(input.author).slice(0, 60) } : {}),
    ...(input.coverTheme ? { coverTheme: String(input.coverTheme) } : {}),
    ...(input.includeSpeaker !== undefined ? { includeSpeaker: Boolean(input.includeSpeaker) } : {}),
  };
  const task = createPersistentTask({ kind: 'export-m4b', projectId: input.projectId, sceneId: input.sceneId || '', payload });
  queueMicrotask(pumpQueue);
  return task;
}

export function enqueueVideoExport(input) {
  const payload = {
    ...(input.episodeId ? { episodeId: String(input.episodeId) } : {}),
    ...(input.sceneId ? { sceneId: String(input.sceneId) } : {}),
    ...(Array.isArray(input.sceneIds) && input.sceneIds.length ? { sceneIds: input.sceneIds } : {}),
    ...(input.aspect ? { aspect: String(input.aspect) } : {}),
    ...(input.coverTheme ? { coverTheme: String(input.coverTheme) } : {}),
    ...(input.author ? { author: String(input.author).slice(0, 60) } : {}),
    ...(input.burnSubtitles !== undefined ? { burnSubtitles: Boolean(input.burnSubtitles) } : {}),
    ...(input.includeSpeaker !== undefined ? { includeSpeaker: Boolean(input.includeSpeaker) } : {}),
    ...(input.showWaveform !== undefined ? { showWaveform: Boolean(input.showWaveform) } : {}),
  };
  const task = createPersistentTask({ kind: 'export-video', projectId: input.projectId, sceneId: input.sceneId || '', payload });
  queueMicrotask(pumpQueue);
  return task;
}

// one-click gets its own enqueue path on purpose: GENERATION_KINDS above
// would coerce the kind to 'scene' (design B3, endpoint guards).
export function enqueueOneClick({ projectId }) {
  const task = createPersistentTask({ kind: 'one-click', projectId, payload: { completedStages: [] } });
  queueMicrotask(pumpQueue);
  return task;
}

// Cache-hit prediction for the estimate endpoint (§8 follow-up): runs the
// exact hash path generation would take, minus the synthesis.
export async function estimateGeneration(config, requests, { projectId } = {}) {
  const projectState = getProject(projectId)?.state || {};
  const projectDictionary = projectState.pronunciationDictionary || [];
  let cacheHits = 0;
  for (const request of requests) {
    const resolved = resolveReferenceRequest(config, projectState, { ...request, text: applyPronunciation(request.text, projectDictionary) });
    if (await validCache(findCachedAudio(audioContentHash(config, resolved)))) cacheHits += 1;
  }
  return cacheHits;
}

// 一键成片预估：characters 仍是全量上限；这里给出“净计费”拆分。
// - estimatedBillableCharacters：已绑定音色、且不是已知缓存命中的句子字数
//   （没有任何句子绑定音色时为 null——选角前无法判断）。
// - unknownCharacters：尚未绑定音色的句子字数（要等选角后才知道是否命中）。
export async function estimateBillableCharacters(config, requests, { projectId } = {}) {
  const projectState = getProject(projectId)?.state || {};
  const projectDictionary = projectState.pronunciationDictionary || [];
  let billable = 0;
  let unknown = 0;
  let mapped = 0;
  for (const request of requests) {
    const length = String(request.text || '').length;
    const resolved = resolveReferenceRequest(config, projectState, { ...request, text: applyPronunciation(request.text, projectDictionary) });
    if (!resolved.voiceId) { unknown += length; continue; }
    mapped += 1;
    if (!(await validCache(findCachedAudio(audioContentHash(config, resolved))))) billable += length;
  }
  return { estimatedBillableCharacters: (mapped || requests.length === 0) ? billable : null, unknownCharacters: unknown };
}

// 音色设计试听：创建（或复用相同参数的进行中任务）并交给任务泵。
export function enqueueVoiceDesign(config, input) {
  const created = createVoiceDesignJob(config, input);
  queueMicrotask(pumpQueue);
  return created;
}

// 单句试听：创建（或复用同 seed 的进行中任务）并交给任务泵。
export function enqueueLineTake(config, input) {
  const created = createLineTakeJob(config, input);
  queueMicrotask(pumpQueue);
  return created;
}

export function retryTask(taskId) {
  const task = getPersistentTask(taskId);
  if (!task) throw new Error('任务不存在');
  if (!['failed', 'cancelled'].includes(task.status)) throw new Error('只有失败或已取消的任务可以重试');
  const retried = createPersistentTask({ kind: task.kind, projectId: task.projectId, sceneId: task.sceneId, payload: task.payload });
  queueMicrotask(pumpQueue);
  return retried;
}

export { getPersistentTask as getTask };

// 取消：排队中的任务直接变成已取消；运行中的任务置 cancelRequested，同时把它在
// 引擎通道里的排队项移除、在飞项结果丢弃（runGenerationRequests / 音色设计随即
// 以 cancelled 收尾）。已结束的任务原样返回（幂等）。
export function cancelTask(taskId) {
  const task = getPersistentTask(taskId);
  if (!task) throw Object.assign(new Error('任务不存在'), { status: 404, code: 'JOB_NOT_FOUND' });
  if (['completed', 'failed', 'cancelled'].includes(task.status)) return { ...task, lane: { removed: 0, discardedInFlight: 0 } };
  const wasQueued = task.status === 'queued';
  const updated = requestTaskCancellation(taskId);
  const lane = cancelJobEverywhere(taskId);
  if (wasQueued && (task.kind === 'voice-design' || task.kind === 'line-take')) {
    const events = [...(task.result?.events || []), { type: 'cancelled', at: Date.now() }];
    updatePersistentTask(taskId, { result: { ...(task.result || {}), events } });
  }
  return { ...(getPersistentTask(taskId) || updated), lane };
}

// 等任务离开 running（取消后通常几毫秒内收尾），最多等 timeoutMs。
export async function waitForTaskToSettle(taskId, timeoutMs = 2_000) {
  const started = Date.now();
  for (;;) {
    const task = getPersistentTask(taskId);
    if (!task || !['queued', 'running'].includes(task.status) || Date.now() - started >= timeoutMs) return task;
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
}

// 轮询接口附带实时排队位置：0 = 正在生成，n = 前面还有 n 个生成，null = 不在引擎通道里。
// 单句试听在真正轮到它之前（还没有 started 事件：在引擎通道里排队，或在做缓存 / 参考音
// 检查）对外报 status = queued、progress = 0、startedAt = null；进度看 queuePosition。
// 库里仍是 running（任务泵领取时写的），这样不会被重复领取。
export function taskWithQueuePosition(task) {
  if (!task) return task;
  const waiting = task.kind === 'line-take' && task.status === 'running' && !(task.result?.events || []).some((event) => event.type === 'started');
  return { ...task, ...(waiting ? { status: 'queued', progress: 0, startedAt: null } : {}), queuePosition: queuePositionOf(task.id) };
}

// index.js 在所有模块加载完（包括 database.js 的 recoverInterruptedTasks）之后再踢一次队列，
// 避免启动时 pump 先于任务恢复执行，恢复出来的任务一直排队等到下一次 enqueue。
export function kickTaskQueue() { queueMicrotask(pumpQueue); }

queueMicrotask(pumpQueue);
