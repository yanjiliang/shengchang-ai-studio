import { existsSync } from 'node:fs';
import { mkdir, stat, unlink, writeFile } from 'node:fs/promises';
import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { defaultFadeInMs, defaultFadeOutMs, defaultGainDb, defaultLoop, distanceFilters, nextDialogueCursorMs, normalizeDistance, parseLegacyStartMs, resolveGapAfterMs, resolvePanRange, resolveSceneCrossfadeMs, sfxCursorAdvanceMs } from '../shared/mix-defaults.mjs';

const SERVER_DIR = path.dirname(fileURLToPath(import.meta.url));
// Overridable so tests can point the database and media tree at a scratch
// directory instead of the real .runtime.
const RUNTIME_DIR = process.env.SHENGCHANG_RUNTIME_DIR || path.resolve(SERVER_DIR, '..', '.runtime');
const MEDIA_DIR = path.join(RUNTIME_DIR, 'media');
const EXPORT_DIR = path.join(RUNTIME_DIR, 'exports');

export async function ensureRuntime() {
  await Promise.all([mkdir(MEDIA_DIR, { recursive: true }), mkdir(EXPORT_DIR, { recursive: true })]);
}

export async function saveMedia(id, extension, buffer) {
  await ensureRuntime();
  const target = path.join(MEDIA_DIR, `${id}.${extension}`);
  await writeFile(target, buffer);
  return { target, url: `/media/${path.basename(target)}` };
}

export async function saveUploadedAsset(id, extension, buffer) {
  const safeExtension = ['mp3', 'wav', 'ogg', 'm4a', 'aac', 'flac'].includes(extension.toLowerCase()) ? extension.toLowerCase() : 'bin';
  return saveMedia(`asset-${id}`, safeExtension, buffer);
}

export async function saveProjectCover(projectId, hash, extension, buffer) {
  const normalized = String(extension || '').toLowerCase().replace(/^\./, '');
  const safeExtension = ['png', 'jpg', 'jpeg', 'webp'].includes(normalized) ? (normalized === 'jpeg' ? 'jpg' : normalized) : 'png';
  return saveMedia(`cover-${safeId(projectId)}-${safeId(hash)}`, safeExtension, buffer);
}

export function runFfmpeg(args) {
  return run('ffmpeg', args);
}

export function resolveMediaFilePath(url) {
  return mediaPath(url);
}

// ffmpeg/ffprobe failures: drop the version/build banner and keep the last few
// stderr lines, which is where the real error is (e.g. "No such file", "Invalid
// argument"). Exported for tests.
const BANNER_LINE = /^(ffmpeg|ffprobe) version |^\s+(built with|configuration:|lib(avutil|avcodec|avformat|avdevice|avfilter|swscale|swresample|postproc)\s)/;
export function ffmpegFailureMessage(command, stderr, maxLines = 5) {
  const lines = String(stderr || '').split(/\r?\n/).map((line) => line.trimEnd()).filter((line) => line.trim() && !BANNER_LINE.test(line));
  const tail = lines.slice(-maxLines).join('\n').slice(-1200);
  return tail || `${command}执行失败`;
}

function withHideBanner(command, args) {
  return command === 'ffmpeg' && !args.includes('-hide_banner') ? ['-hide_banner', ...args] : args;
}

function run(command, args) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, withHideBanner(command, args), { stdio: ['ignore', 'ignore', 'pipe'] });
    let stderr = '';
    child.stderr.on('data', (chunk) => { stderr += chunk.toString(); });
    child.on('error', reject);
    child.on('close', (code) => (code === 0 ? resolve() : reject(new Error(ffmpegFailureMessage(command, stderr)))));
  });
}

function runWithOutput(command, args) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, withHideBanner(command, args), { stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = ''; let stderr = '';
    child.stdout.on('data', (chunk) => { stdout += chunk.toString(); });
    child.stderr.on('data', (chunk) => { stderr += chunk.toString(); });
    child.on('error', reject);
    child.on('close', (code) => (code === 0 ? resolve(stdout) : reject(new Error(ffmpegFailureMessage(command, stderr)))));
  });
}

// Binary stdout variant, for piping raw PCM out of ffmpeg.
function runBinary(command, args) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, withHideBanner(command, args), { stdio: ['ignore', 'pipe', 'pipe'] });
    const chunks = [];
    let stderr = '';
    child.stdout.on('data', (chunk) => chunks.push(chunk));
    child.stderr.on('data', (chunk) => { stderr += chunk.toString(); });
    child.on('error', reject);
    child.on('close', (code) => (code === 0 ? resolve(Buffer.concat(chunks)) : reject(new Error(ffmpegFailureMessage(command, stderr)))));
  });
}

// stderr-capturing variant: ffmpeg prints filter summaries (ebur128) there.
function runStderr(command, args) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, withHideBanner(command, args), { stdio: ['ignore', 'ignore', 'pipe'] });
    let stderr = '';
    child.stderr.on('data', (chunk) => { stderr += chunk.toString(); });
    child.on('error', reject);
    child.on('close', (code) => (code === 0 ? resolve(stderr) : reject(new Error(ffmpegFailureMessage(command, stderr)))));
  });
}

/**
 * Integrated loudness (EBU R128, LUFS) of a rendered file. Never throws:
 * returns { lufs: null, lufsReason } when ffmpeg is missing or the
 * measurement can't be parsed, so an export never fails on the meter.
 */
export async function measureLoudness(source) {
  try {
    const stderr = await runStderr('ffmpeg', ['-hide_banner', '-nostats', '-i', source, '-af', 'ebur128=framelog=quiet', '-f', 'null', '-']);
    const summary = stderr.slice(stderr.lastIndexOf('Summary:'));
    const match = summary.match(/Integrated loudness:\s*\n\s*I:\s*(-?[\d.]+|-inf)\s*LUFS/);
    if (!match) return { lufs: null, lufsReason: 'LOUDNESS_UNPARSEABLE' };
    if (match[1] === '-inf') return { lufs: null, lufsReason: 'SILENT' };
    return { lufs: Math.round(Number(match[1]) * 10) / 10, lufsReason: null };
  } catch (error) {
    return { lufs: null, lufsReason: error.code === 'ENOENT' ? 'FFMPEG_UNAVAILABLE' : 'LOUDNESS_MEASURE_FAILED' };
  }
}

/**
 * Where each line sits in the mix: [{ lineId, sceneId, type, startMs, endMs }]
 * from the resolved timeline (dialogue start = previous line's end + its
 * gapAfterMs, unless mix.startMs pins it). offsetMs shifts a scene into
 * episode time. Sorted by start, dialogue first on ties.
 */
export function timelineSegments(resolved, { sceneId = null, offsetMs = 0 } = {}) {
  return (resolved?.tracks || [])
    .map((track) => ({
      lineId: track.lineId, sceneId, type: track.type,
      startMs: Math.round(offsetMs + track.start * 1000),
      endMs: Math.round(offsetMs + (track.start + track.duration) * 1000),
    }))
    .sort((a, b) => a.startMs - b.startMs || (a.type === 'dialogue' ? -1 : 0) - (b.type === 'dialogue' ? -1 : 0));
}

function optionalNumber(value) {
  return value === '' || value === null || value === undefined ? NaN : Number(value);
}

function clamp(value, min, max, fallback) {
  const number = Number(value);
  return Number.isFinite(number) ? Math.min(max, Math.max(min, number)) : fallback;
}

let ffmpegProbe = null;
// Cached: whether ffmpeg is on PATH cannot change during the server's lifetime.
export function probeFfmpeg() {
  ffmpegProbe ||= runWithOutput('ffmpeg', ['-version']).then(() => true, () => false);
  return ffmpegProbe;
}

// Project/scene ids come from project state, which the browser can write;
// strip anything path-unsafe before using them in output filenames.
export const safeId = (value) => String(value || '').replace(/[^A-Za-z0-9_-]/g, '-') || 'item';

async function mapWithConcurrency(items, limit, worker) {
  const results = new Array(items.length);
  let cursor = 0;
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (cursor < items.length) {
      const index = cursor;
      cursor += 1;
      results[index] = await worker(items[index]);
    }
  }));
  return results;
}

function mediaPath(url) {
  if (!url) return null;
  return path.join(MEDIA_DIR, path.basename(url));
}

// Real waveform peaks for the UI: decode to mono 8 kHz PCM and keep the max
// amplitude per bucket, so what the browser draws is the actual file — never
// a decorative canned shape. Cached by url + size + mtime: generated clips
// are content-addressed (new file per change), but preview renders overwrite
// in place and must not serve a stale shape.
const PEAKS_CACHE_LIMIT = 400;
const peaksCache = new Map();

export async function extractPeaks(url, buckets = 48) {
  const source = mediaPath(url);
  if (!source || !path.basename(url).includes('.')) throw new Error('无效的音频地址');
  const info = await stat(source);
  const cached = peaksCache.get(url);
  if (cached && cached.size === info.size && cached.mtimeMs === info.mtimeMs) return cached.peaks;
  const pcm = await runBinary('ffmpeg', ['-i', source, '-map', '0:a:0', '-ac', '1', '-ar', '8000', '-f', 's16le', 'pipe:1']);
  const samples = new Int16Array(pcm.buffer, pcm.byteOffset, pcm.length >> 1);
  const perBucket = Math.max(1, Math.ceil(samples.length / buckets));
  const peaks = new Array(buckets).fill(0);
  for (let bucket = 0; bucket < buckets; bucket += 1) {
    const end = Math.min(samples.length, (bucket + 1) * perBucket);
    for (let index = bucket * perBucket; index < end; index += 1) {
      const magnitude = Math.abs(samples[index]);
      if (magnitude > peaks[bucket]) peaks[bucket] = magnitude;
    }
  }
  const loudest = Math.max(...peaks);
  const normalized = loudest > 0 ? peaks.map((peak) => peak / loudest) : peaks;
  if (peaksCache.size >= PEAKS_CACHE_LIMIT) peaksCache.delete(peaksCache.keys().next().value);
  peaksCache.set(url, { size: info.size, mtimeMs: info.mtimeMs, peaks: normalized });
  return normalized;
}

// 时长缓存：按 路径 + 大小 + mtime 记，文件被替换就自然失效。304 句的时间线原来每句串行跑一次
// ffprobe（约 15 秒），命中缓存后只剩 stat。失败不缓存。
const durationCache = new Map();
const DURATION_CACHE_MAX = 20_000;
export async function probeDuration(source) {
  let key = '';
  try { const info = await stat(source); key = `${source}|${info.size}|${info.mtimeMs}`; } catch { /* 交给 ffprobe 报真实错误 */ }
  if (key && durationCache.has(key)) return durationCache.get(key);
  const output = await runWithOutput('ffprobe', ['-v', 'error', '-show_entries', 'format=duration', '-of', 'default=nw=1:nk=1', source]);
  const seconds = Number(output.trim());
  if (!Number.isFinite(seconds) || seconds <= 0) throw new Error(`无法读取音频时长：${path.basename(source)}`);
  if (key) { if (durationCache.size >= DURATION_CACHE_MAX) durationCache.clear(); durationCache.set(key, seconds); }
  return seconds;
}

// 冷缓存时并发预取（最多 8 个 ffprobe 同时跑），失败忽略：之后串行那遍会按原逻辑报错。
async function prefetchDurations(sources, concurrency = 8) {
  const queue = [...new Set(sources)];
  const worker = async () => { while (queue.length) { const source = queue.shift(); await probeDuration(source).catch(() => {}); } };
  await Promise.all(Array.from({ length: Math.min(concurrency, queue.length) }, worker));
}

async function probeMedia(source) {
  const output = await runWithOutput('ffprobe', ['-v', 'error', '-show_entries', 'format=duration,size:stream=codec_name,sample_rate,channels', '-of', 'json', source]);
  const payload = JSON.parse(output);
  const stream = payload.streams?.find((item) => item.sample_rate || item.channels) || payload.streams?.[0] || {};
  return {
    durationMs: Math.round((Number(payload.format?.duration) || 0) * 1000),
    size: Number(payload.format?.size) || 0,
    codec: stream.codec_name || '', sampleRate: Number(stream.sample_rate) || 0, channels: Number(stream.channels) || 0,
  };
}

export async function inspectProjectMedia(project) {
  const scenes = [];
  for (const scene of project.state.scenes || []) {
    const targets = (scene.lines || [])
      .map((line) => ({ line, url: line.type === 'dialogue' ? line.audioUrl : line.assetUrl }))
      .filter((target) => target.url);
    // One ffprobe spawn per file; a full scene of these adds up, so probe a few
    // at a time instead of strictly sequentially.
    const files = await mapWithConcurrency(targets, 4, async ({ line, url }) => {
      const source = mediaPath(url);
      try {
        const info = await probeMedia(source);
        return { lineId: line.id, type: line.type, url, ok: info.durationMs > 0 && info.sampleRate > 0 && info.channels > 0, ...info };
      } catch (error) {
        return { lineId: line.id, type: line.type, url, ok: false, error: error.message };
      }
    });
    const dialogue = (scene.lines || []).filter((line) => line.type === 'dialogue');
    const dialogueFiles = files.filter((item) => item.type === 'dialogue');
    scenes.push({
      sceneId: scene.id, title: scene.title, files,
      dialogueCount: dialogue.length, healthyDialogueCount: dialogueFiles.filter((item) => item.ok).length,
      missingDialogueCount: dialogue.filter((line) => !line.audioUrl).length,
      invalidFileCount: files.filter((item) => !item.ok).length,
      durationMs: dialogueFiles.filter((item) => item.ok).reduce((sum, item) => sum + item.durationMs, 0),
    });
  }
  const files = scenes.flatMap((scene) => scene.files);
  return {
    checkedAt: Date.now(), scenes,
    summary: {
      fileCount: files.length,
      healthyCount: files.filter((item) => item.ok).length,
      invalidCount: files.filter((item) => !item.ok).length,
      missingDialogueCount: scenes.reduce((sum, scene) => sum + scene.missingDialogueCount, 0),
      totalDurationMs: files.filter((item) => item.ok).reduce((sum, item) => sum + item.durationMs, 0),
    },
  };
}

// Exported for tests (句后停顿等时间轴规则)。
export async function resolveSceneTimeline(scene) {
  const tracks = [];
  const missing = [];
  let dialogueCursor = 0;
  await prefetchDurations((scene.lines || []).map((line) => (line.type === 'dialogue' ? line.audioUrl : line.assetUrl)).filter(Boolean).map(mediaPath));
  for (const line of scene.lines || []) {
    const url = line.type === 'dialogue' ? line.audioUrl : line.assetUrl;
    if (!url) { if (line.type === 'dialogue') missing.push(line.id); continue; }
    const source = mediaPath(url);
    try { await stat(source); } catch { missing.push(line.id); continue; }
    const sourceDuration = await probeDuration(source);
    const mix = line.mix || {};
    const isDialogue = line.type === 'dialogue';
    const isSfx = line.type === 'sfx';
    const explicitStart = mix.startMs !== '' && mix.startMs !== null && mix.startMs !== undefined && Number.isFinite(Number(mix.startMs)) ? Math.max(0, Number(mix.startMs)) / 1000 : null;
    const legacyStart = !isDialogue ? parseLegacyStartMs(line.time) : null;
    const autoAnchorSfx = isSfx && explicitStart === null && legacyStart === null;
    const start = explicitStart ?? (isDialogue ? dialogueCursor : autoAnchorSfx ? dialogueCursor : (legacyStart ?? 0) / 1000);
    const trimStart = clamp(optionalNumber(mix.trimStartMs) / 1000, 0, Math.max(0, sourceDuration - 0.02), 0);
    const hasTrimEnd = mix.trimEndMs !== '' && mix.trimEndMs !== null && mix.trimEndMs !== undefined;
    const requestedTrimEnd = hasTrimEnd ? Number(mix.trimEndMs) / 1000 : sourceDuration;
    if (hasTrimEnd && (!Number.isFinite(requestedTrimEnd) || requestedTrimEnd <= trimStart)) throw new Error(`轨道「${line.speaker || line.label || line.id}」的裁切结束必须晚于裁切开始`);
    const trimEndSetting = hasTrimEnd ? clamp(requestedTrimEnd, trimStart + 0.02, sourceDuration, sourceDuration) : sourceDuration;
    const trimmedSourceDuration = Math.max(0.02, trimEndSetting - trimStart);
    const requestedDuration = mix.durationMs !== '' && mix.durationMs !== null && mix.durationMs !== undefined ? clamp(Number(mix.durationMs) / 1000, 0.05, 21_600, 0) : 0;
    const loop = !isDialogue && (mix.loop ?? defaultLoop(line.type));
    const duration = requestedDuration || trimmedSourceDuration;
    const gapAfterMs = isDialogue ? resolveGapAfterMs({ ...line, mix }) : 0;
    const { pan, panEnd, moving: panMoving } = resolvePanRange(mix);
    tracks.push({
      lineId: line.id, type: line.type, source, sourceDuration, trimmedSourceDuration, trimStart, trimEnd: trimEndSetting, start, duration, loop,
      distance: isDialogue ? normalizeDistance(line.distance) : null,
      gainDb: clamp(optionalNumber(mix.gainDb), -60, 12, defaultGainDb(line.type)),
      fadeIn: clamp(optionalNumber(mix.fadeInMs) / 1000, 0, 30, defaultFadeInMs(line.type) / 1000),
      fadeOut: clamp(optionalNumber(mix.fadeOutMs) / 1000, 0, 30, defaultFadeOutMs(line.type) / 1000),
      pan,
      panEnd,
      panMoving,
    });
    if (isDialogue) {
      dialogueCursor = nextDialogueCursorMs({
        startMs: start * 1000,
        durationMs: duration * 1000,
        gapAfterMs,
        prevCursorMs: dialogueCursor * 1000,
      }) / 1000;
    } else if (autoAnchorSfx) {
      dialogueCursor = Math.max(dialogueCursor, start + sfxCursorAdvanceMs(duration * 1000) / 1000);
    }
  }
  if (!tracks.some((track) => track.type === 'dialogue')) throw new Error(`场景「${scene.title}」没有可用对白音频`);
  let totalDuration = Math.max(dialogueCursor, ...tracks.map((track) => track.start + track.duration));
  for (const track of tracks) {
    if (track.loop && !(Number(track.duration) > track.trimmedSourceDuration)) track.duration = Math.max(0.1, totalDuration - track.start);
    totalDuration = Math.max(totalDuration, track.start + track.duration);
  }
  return { tracks, missing, totalDuration };
}

function busFilter(labels, name, filters) {
  if (labels.length === 1) filters.push(`${labels[0]}anull[${name}]`);
  else filters.push(`${labels.join('')}amix=inputs=${labels.length}:duration=longest:normalize=0[${name}]`);
}

// Exported for tests: pure FFmpeg filter graph builder for a resolved timeline.
// 分三条总线：对白（含说话距离声场建模）、声床（ambient/music，随对白 sidechain 闪避）、
// 动作音效（sfx，独立总线不参与对白闪避，保留敲门/雷声/撞击等瞬态冲击）。
export function buildRenderFilterGraph(resolved, { targetLufs = -16, normalize = true, tailPadMs = 350 } = {}) {
  const inputs = [];
  const filters = [];
  const dialogueLabels = [];
  const bedLabels = [];
  const sfxLabels = [];
  resolved.tracks.forEach((track, index) => {
    inputs.push('-i', track.source);
    const label = track.type === 'dialogue' ? `[d${index}]` : track.type === 'sfx' ? `[s${index}]` : `[b${index}]`;
    const chain = [`[${index}:a]aresample=48000`, 'aformat=sample_fmts=fltp:channel_layouts=stereo', `atrim=start=${track.trimStart.toFixed(3)}:end=${track.trimEnd.toFixed(3)}`, 'asetpts=PTS-STARTPTS'];
    if (track.loop && track.duration > track.trimmedSourceDuration) chain.push(`aloop=loop=-1:size=${Math.max(1, Math.round(track.trimmedSourceDuration * 48000))}`);
    else if (track.duration > track.trimmedSourceDuration) chain.push('apad');
    chain.push(`atrim=duration=${track.duration.toFixed(3)}`, 'asetpts=PTS-STARTPTS', `volume=${Math.pow(10, track.gainDb / 20).toFixed(6)}`);
    if (track.fadeIn > 0) chain.push(`afade=t=in:st=0:d=${Math.min(track.fadeIn, track.duration).toFixed(3)}`);
    if (track.fadeOut > 0) chain.push(`afade=t=out:st=${Math.max(0, track.duration - track.fadeOut).toFixed(3)}:d=${Math.min(track.fadeOut, track.duration).toFixed(3)}`);
    if (track.type === 'dialogue') {
      const spatial = distanceFilters(track.distance);
      if (spatial.length) chain.push(...spatial);
    }
    const delayFilter = `adelay=${Math.round(track.start * 1000)}:all=1`;
    if (track.panMoving && track.duration > 0.05) {
      // 动态声像移动：按 512 采样帧（~10.6ms）实时扫掠左右声道平衡，保持居中 0 dB、零削波。
      const p0 = track.pan.toFixed(3);
      const dp = (track.panEnd - track.pan).toFixed(3);
      const dur = Math.max(0.05, track.duration).toFixed(3);
      const pExpr = `(${p0}+(${dp})*min(1,if(isnan(t),0,t)/${dur}))`;
      chain.push('asetnsamples=n=512:p=0', 'asetpts=PTS-STARTPTS', 'channelsplit=channel_layout=stereo');
      filters.push(`${chain.join(',')}[pl${index}][pr${index}]`);
      filters.push(`[pl${index}]volume='max(0,min(1,1-${pExpr}))':eval=frame[plv${index}]`);
      filters.push(`[pr${index}]volume='max(0,min(1,1+${pExpr}))':eval=frame[prv${index}]`);
      filters.push(`[plv${index}][prv${index}]join=inputs=2:channel_layout=stereo:map=0.0-FL|1.0-FR,${delayFilter}${label}`);
    } else {
      if (track.pan !== 0) chain.push(`stereotools=balance_out=${track.pan.toFixed(3)}`);
      chain.push(delayFilter);
      filters.push(`${chain.join(',')}${label}`);
    }
    if (track.type === 'dialogue') dialogueLabels.push(label);
    else if (track.type === 'sfx') sfxLabels.push(label);
    else bedLabels.push(label);
  });
  busFilter(dialogueLabels, 'dialogue', filters);
  const mixInputs = [];
  if (bedLabels.length) {
    busFilter(bedLabels, 'beds', filters);
    filters.push('[dialogue]asplit=2[dialogue_mix][dialogue_side]');
    // Pad the sidechain copy of the dialogue bus: sidechaincompress stops
    // when EITHER input ends, so an unpadded sidechain would cut looped beds
    // off at the end of the last dialogue line (caught by structural test).
    // The pad is bounded (not infinite apad) or the filter graph never sees
    // EOF and the render hangs.
    filters.push(`[dialogue_side]apad=pad_dur=${resolved.totalDuration.toFixed(3)}[dialogue_side_pad]`);
    filters.push(`[beds][dialogue_side_pad]sidechaincompress=threshold=0.025:ratio=8:attack=20:release=450[ducked]`);
    mixInputs.push('[dialogue_mix]', '[ducked]');
  } else {
    mixInputs.push('[dialogue]');
  }
  if (sfxLabels.length) {
    busFilter(sfxLabels, 'sfx', filters);
    mixInputs.push('[sfx]');
  }
  let mixedLabel = mixInputs[0];
  if (mixInputs.length > 1) {
    filters.push(`${mixInputs.join('')}amix=inputs=${mixInputs.length}:duration=longest:normalize=0[mixed]`);
    mixedLabel = '[mixed]';
  }
  const finalDuration = resolved.totalDuration + tailPadMs / 1000;
  // Pad past the end and cut at finalDuration: totalDuration can run longer
  // than any track's actual content (e.g. the trailing gap after the last
  // dialogue line), which would leave the rendered file shorter than the
  // duration we report. pad_dur=finalDuration is a guaranteed-sufficient
  // bound; an unbounded apad can hang downstream filters waiting for EOF.
  const finalChain = [`apad=pad_dur=${finalDuration.toFixed(3)}`, `atrim=0:${finalDuration.toFixed(3)}`];
  if (normalize) finalChain.push(`loudnorm=I=${targetLufs}:TP=-1:LRA=11`);
  finalChain.push('alimiter=limit=0.95');
  filters.push(`${mixedLabel}${finalChain.join(',')}[out]`);
  return { inputs, filters, finalDuration };
}

async function renderTimeline(scene, output, { targetLufs = -16, normalize = true, tailPadMs = 350 } = {}) {
  const resolved = await resolveSceneTimeline(scene);
  const { inputs, filters, finalDuration } = buildRenderFilterGraph(resolved, { targetLufs, normalize, tailPadMs });
  const codec = output.endsWith('.wav') ? ['-codec:a', 'pcm_s24le'] : ['-codec:a', 'libmp3lame', '-b:a', '192k'];
  await run('ffmpeg', ['-y', ...inputs, '-filter_complex', filters.join(';'), '-map', '[out]', '-ar', '48000', '-ac', '2', ...codec, output]);
  return { ...resolved, durationMs: Math.round(finalDuration * 1000) };
}

export async function exportSceneTimeline({ projectId, scene, targetLufs = -16 }) {
  assertDialogueFilesPresent([scene]);
  await ensureRuntime();
  const safeTitle = String(scene.title || '未命名场景').replace(/[\\/:*?"<>|]/g, '-');
  const output = path.join(EXPORT_DIR, `${safeId(projectId)}-${safeId(scene.id)}-${safeTitle}.mp3`);
  const rendered = await renderTimeline(scene, output, { targetLufs, normalize: true, tailPadMs: 350 });
  const loudness = await measureLoudness(output);
  const sizeBytes = await stat(output).then((info) => info.size).catch(() => 0);
  return { url: `/media/exports/${path.basename(output)}`, name: path.basename(output), sizeBytes, durationMs: rendered.durationMs, trackCount: rendered.tracks.length, missingLineIds: rendered.missing, segments: timelineSegments(rendered, { sceneId: scene.id }), targetLufs, ...loudness };
}

export async function renderScenePreview({ projectId, scene }) {
  await ensureRuntime();
  const safeTitle = String(scene.title || '未命名场景').replace(/[\\/:*?"<>|]/g, '-');
  // Fixed name per scene: previews are disposable, so overwrite instead of
  // accumulating a new file on every render.
  const output = path.join(EXPORT_DIR, `${safeId(projectId)}-${safeId(scene.id)}-${safeTitle}-预混.mp3`);
  const rendered = await renderTimeline(scene, output, { normalize: false, tailPadMs: 180 });
  return { url: `/media/exports/${path.basename(output)}`, name: path.basename(output), durationMs: rendered.durationMs, trackCount: rendered.tracks.length, missingLineIds: rendered.missing };
}

// B4（e2e6）：台词有 audioUrl 但文件已不在磁盘上时，导出不能悄悄少一句。没有 audioUrl 的句子
// 照旧跳过（导出预检的 missingAudioLineCount 会提前提示）；文件丢失的直接拒绝导出并列出是哪几句。
export function missingDialogueFiles(scenes) {
  const missing = [];
  for (const scene of scenes || []) for (const line of scene.lines || []) {
    if (line.type !== 'dialogue' || !line.audioUrl) continue;
    if (!existsSync(mediaPath(line.audioUrl))) missing.push({ sceneId: scene.id, lineId: line.id, speaker: line.speaker || '', text: String(line.text || '').slice(0, 20) });
  }
  return missing;
}

export function assertDialogueFilesPresent(scenes) {
  const missing = missingDialogueFiles(scenes);
  if (!missing.length) return;
  const sample = missing.slice(0, 3).map((item) => `${item.speaker ? `${item.speaker}：` : ''}「${item.text}」`).join('、');
  const error = new Error(`有 ${missing.length} 句台词的音频文件不见了（${sample}${missing.length > 3 ? ' 等' : ''}），请先重新生成这几句再导出`);
  error.code = 'AUDIO_FILE_MISSING';
  error.status = 409;
  error.details = { missingFileLines: missing };
  throw error;
}

function selectScopedScenes(project, { episodeId = '', sceneId = '', sceneIds = null } = {}) {
  const allScenes = project?.state?.scenes || [];
  if (sceneId) {
    const scene = allScenes.find((item) => item.id === sceneId);
    if (!scene) {
      const error = new Error('场景不存在');
      error.status = 404;
      error.code = 'SCENE_NOT_FOUND';
      throw error;
    }
    return { scenes: [scene], episode: null, scene, scope: 'scene' };
  }
  if (episodeId) {
    const episode = (project?.state?.episodes || []).find((item) => item.id === episodeId);
    if (!episode) {
      const error = new Error('分集不存在');
      error.status = 404;
      error.code = 'EPISODE_NOT_FOUND';
      throw error;
    }
    const byId = new Map(allScenes.map((scene) => [scene.id, scene]));
    const scoped = (episode.sceneIds || []).map((id) => byId.get(id)).filter(Boolean);
    return { scenes: scoped, episode, scene: null, scope: 'episode' };
  }
  if (Array.isArray(sceneIds) && sceneIds.length) {
    const byId = new Map(allScenes.map((scene) => [scene.id, scene]));
    const scoped = sceneIds.map((id) => byId.get(id)).filter(Boolean);
    return { scenes: scoped, episode: null, scene: null, scope: 'subset' };
  }
  return { scenes: allScenes, episode: null, scene: null, scope: 'full' };
}

export function buildExportBaseName(project, { episode = null, scene = null, scope = 'full' } = {}) {
  const safeName = String(project?.name || '未命名作品').replace(/[\\/:*?"<>|]/g, '-');
  if (scene) {
    const safeTitle = String(scene.title || '未命名场景').replace(/[\\/:*?"<>|]/g, '-').slice(0, 60);
    return `${safeId(project.id)}-${safeId(scene.id)}-${safeTitle}`;
  }
  if (episode) {
    const safeEpTitle = String(episode.title || `第${episode.number || 1}集`).replace(/[\\/:*?"<>|]/g, '-').slice(0, 60);
    return `${safeId(project.id)}-ep-${safeId(episode.id)}-${safeName}-${safeEpTitle}`;
  }
  if (scope === 'subset') return `${safeId(project.id)}-subset-${safeName}`;
  return `${safeId(project.id)}-${safeName}-整集`;
}

/**
 * 渲染整集 / 分集 / 单场的混音母带（支持输出 MP3 或无损 PCM WAV 供 M4B/MP4 零二次损压缩封装）。
 * 使用与 exportProjectTimeline 完全一致的空间声像、抢白叠音、场景交叉淡化与 EBU R128 响度规范化。
 */
export async function renderScopedMasterAudio({
  project,
  targetLufs = -16,
  episodeId = '',
  sceneId = '',
  sceneIds = null,
  crossfadeMs = null,
  outputPath = '',
  codecArgs = ['-codec:a', 'libmp3lame', '-b:a', '192k'],
  onProgress,
  shouldCancel,
}) {
  await ensureRuntime();
  const { scenes: scopedScenes, episode, scene: singleScene, scope } = selectScopedScenes(project, { episodeId, sceneId, sceneIds });
  const renderedScenes = [];
  const eligible = scopedScenes.filter((scene) => scene.lines?.some((line) => line.type === 'dialogue' && line.audioUrl));
  if (!eligible.length) {
    const label = singleScene ? `场景「${singleScene.title || '当前场景'}」` : episode ? `分集「${episode.title}」` : '整部作品';
    throw Object.assign(new Error(`${label}还没有可导出的对白音频`), { status: 400, code: 'EXPORT_NO_AUDIO' });
  }
  assertDialogueFilesPresent(eligible);
  const projectCrossfadeMs = crossfadeMs !== null && crossfadeMs !== undefined
    ? Number(crossfadeMs)
    : Number(project?.state?.mixSettings?.sceneCrossfadeMs || 0);
  const runNonce = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
  const runTag = singleScene ? `scene-${safeId(singleScene.id)}-${runNonce}` : episode ? `ep-${safeId(episode.id)}-${runNonce}` : `episode-${runNonce}`;
  const manifest = path.join(EXPORT_DIR, `${safeId(project.id)}-${runTag}-concat.txt`);
  try {
    for (let index = 0; index < eligible.length; index += 1) {
      if (shouldCancel?.()) {
        const error = new Error(episode ? `分集「${episode.title}」导出已取消` : '导出已取消');
        error.code = 'TASK_CANCELLED';
        throw error;
      }
      const scene = eligible[index];
      onProgress?.({ current: index + 1, total: eligible.length, progress: 8 + Math.round(index / eligible.length * 52), message: `正在混音场景 ${index + 1} / ${eligible.length}` });
      const sceneWav = path.join(EXPORT_DIR, `${safeId(project.id)}-${runTag}-${safeId(scene.id)}.wav`);
      const rendered = await renderTimeline(scene, sceneWav, { normalize: false, tailPadMs: singleScene ? 350 : EPISODE_TAIL_PAD_MS });
      renderedScenes.push({ scene, output: sceneWav, rendered });
    }
    const { scenes, segments, durationMs, transitions } = episodeLayout(renderedScenes.map(({ scene, rendered }) => ({ scene, rendered })), { projectCrossfadeMs });
    const hasCrossfade = renderedScenes.length > 1 && transitions.some((ms) => ms > 0);
    onProgress?.({ current: eligible.length, total: eligible.length, progress: 68, message: episode ? `正在统一「${episode.title}」响度与峰值` : '正在统一响度与峰值' });
    const baseName = buildExportBaseName(project, { episode, scene: singleScene, scope });
    const targetOutput = outputPath || path.join(EXPORT_DIR, `${baseName}.mp3`);
    const masterAf = `loudnorm=I=${targetLufs}:TP=-1:LRA=11,alimiter=limit=0.95`;
    if (hasCrossfade) {
      // 场景转场交叉淡化：对有 crossfade 的相邻场景用等功率正弦 acrossfade，0ms 边界用 concat 无缝拼接。
      const inputs = renderedScenes.flatMap(({ output: wav }) => ['-i', wav]);
      const filters = [];
      let prevLabel = '[0:a]';
      for (let i = 1; i < renderedScenes.length; i += 1) {
        const nextLabel = `[cf${i}]`;
        const fadeMs = transitions[i] || 0;
        if (fadeMs > 0) {
          filters.push(`${prevLabel}[${i}:a]acrossfade=d=${(fadeMs / 1000).toFixed(3)}:c1=qsin:c2=qsin${nextLabel}`);
        } else {
          filters.push(`${prevLabel}[${i}:a]concat=n=2:v=0:a=1${nextLabel}`);
        }
        prevLabel = nextLabel;
      }
      filters.push(`${prevLabel}${masterAf}[out]`);
      await run('ffmpeg', ['-y', ...inputs, '-filter_complex', filters.join(';'), '-map', '[out]', '-ar', '48000', '-ac', '2', ...codecArgs, targetOutput]);
    } else {
      await writeFile(manifest, renderedScenes.map(({ output: wav }) => `file '${wav.replaceAll("'", "'\\''")}'`).join('\n'));
      await run('ffmpeg', ['-y', '-f', 'concat', '-safe', '0', '-i', manifest, '-af', masterAf, '-ar', '48000', '-ac', '2', ...codecArgs, targetOutput]);
    }
    const loudness = await measureLoudness(targetOutput);
    const sizeBytes = await stat(targetOutput).then((info) => info.size).catch(() => 0);
    return {
      outputPath: targetOutput,
      baseName,
      url: `/media/exports/${path.basename(targetOutput)}`,
      name: path.basename(targetOutput),
      sizeBytes,
      scope,
      ...(episode ? { episodeId: episode.id, episodeTitle: episode.title, episodeNumber: episode.number } : {}),
      ...(singleScene ? { sceneId: singleScene.id, sceneTitle: singleScene.title || '' } : {}),
      durationMs,
      sceneCount: renderedScenes.length,
      trackCount: renderedScenes.reduce((sum, item) => sum + item.rendered.tracks.length, 0),
      scenes,
      segments,
      missingLineIds: renderedScenes.flatMap((item) => item.rendered.missing),
      targetLufs,
      ...loudness,
    };
  } finally {
    // Per-scene intermediate WAVs and the concat manifest are only inputs to
    // the final encode; never leave them behind.
    await unlink(manifest).catch(() => {});
    await Promise.all(renderedScenes.map(({ output }) => unlink(output).catch(() => {})));
  }
}

export async function exportProjectTimeline({ project, targetLufs = -16, episodeId = '', sceneIds = null, crossfadeMs = null, onProgress, shouldCancel }) {
  const result = await renderScopedMasterAudio({
    project,
    targetLufs,
    episodeId,
    sceneIds,
    crossfadeMs,
    codecArgs: ['-codec:a', 'libmp3lame', '-b:a', '192k'],
    onProgress: onProgress
      ? ({ current, total, progress, message }) => onProgress({ current, total, progress: Math.min(95, Math.round(progress * 1.3)), message })
      : undefined,
    shouldCancel,
  });
  const { outputPath: _o, baseName: _b, ...publicResult } = result;
  return publicResult;
}

const EPISODE_TAIL_PAD_MS = 900;

// Scenes are concatenated back to back (or overlapped by crossfadeMs when
// configured); each rendered scene already carries its tail pad in durationMs.
function episodeLayout(items, { projectCrossfadeMs = 0 } = {}) {
  let cursor = 0;
  const scenes = [];
  const segments = [];
  const transitions = [];
  for (let i = 0; i < items.length; i += 1) {
    const { scene, rendered } = items[i];
    const fadeMs = i > 0
      ? resolveSceneCrossfadeMs({
        prevScene: items[i - 1].scene,
        nextScene: scene,
        projectCrossfadeMs,
        prevDurationMs: items[i - 1].rendered.durationMs,
        nextDurationMs: rendered.durationMs,
      })
      : 0;
    transitions.push(fadeMs);
    const startMs = Math.max(0, cursor - fadeMs);
    const endMs = startMs + rendered.durationMs;
    const sceneSegments = timelineSegments(rendered, { sceneId: scene.id, offsetMs: startMs });
    scenes.push({ sceneId: scene.id, title: scene.title || '', startMs, endMs, durationMs: rendered.durationMs, ...(fadeMs > 0 ? { crossfadeInMs: fadeMs } : {}) });
    segments.push(...sceneSegments);
    cursor = endMs;
  }
  return { scenes, segments, durationMs: cursor, transitions };
}

/**
 * The episode timeline without rendering: same layout as exportProjectTimeline
 * (ffprobe for durations only). Scenes with no usable dialogue are skipped,
 * as the export skips them; a scene whose timeline can't be resolved is
 * reported in skippedScenes with the reason.
 */
export async function resolveProjectTimeline(project, options = {}) {
  const { scenes: scopedScenes, episode, scene: singleScene } = selectScopedScenes(project, options);
  const projectCrossfadeMs = options.crossfadeMs !== undefined && options.crossfadeMs !== null
    ? Number(options.crossfadeMs)
    : Number(project?.state?.mixSettings?.sceneCrossfadeMs || 0);
  const tailPadMs = singleScene ? 350 : EPISODE_TAIL_PAD_MS;
  const items = [];
  const missingLineIds = [];
  const skippedScenes = [];
  for (const scene of scopedScenes) {
    if (!scene.lines?.some((line) => line.type === 'dialogue' && line.audioUrl)) { skippedScenes.push({ sceneId: scene.id, reason: 'NO_DIALOGUE_AUDIO' }); continue; }
    try {
      const resolved = await resolveSceneTimeline(scene);
      items.push({ scene, rendered: { ...resolved, durationMs: Math.round(resolved.totalDuration * 1000 + tailPadMs) } });
      missingLineIds.push(...resolved.missing);
    } catch (error) { skippedScenes.push({ sceneId: scene.id, reason: 'TIMELINE_INVALID', message: error.message }); }
  }
  const { scenes, segments, durationMs } = episodeLayout(items, { projectCrossfadeMs });
  return {
    scenes,
    segments,
    durationMs,
    missingLineIds,
    skippedScenes,
    ...(episode ? { episodeId: episode.id, episodeTitle: episode.title } : {}),
    ...(singleScene ? { sceneId: singleScene.id, sceneTitle: singleScene.title || '' } : {}),
  };
}

export const runtimePaths = { MEDIA_DIR, EXPORT_DIR };
