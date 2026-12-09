import express from 'express';
import path from 'node:path';
import { unlink } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import { buildGenerationRequests, normalizeEmotionOff } from '../shared/generation-requests.mjs';
import { publicConfig, readConfig, writeConfig } from './config-store.js';
import { TTS_SLOT_FIELDS, activeTtsSettings, applyTtsUpdate } from './tts-providers.js';
import { archiveProject, createProject, deleteProjectPermanently, getProject, isVoiceFileReferenced, listPersistentTasks, listProjects, recordProjectExport, updateProject } from './database.js';
import { designVoice, testSoundConnection, testTtsConnection, validateProviderConfig, validateSoundConfig } from './model-adapters.js';
import { redactAsrSecret, testAsrConnection, validateAsrConfig } from './asr-client.js';
import { assertDialogueFilesPresent, ensureRuntime, exportSceneTimeline, extractPeaks, inspectProjectMedia, probeDuration, probeFfmpeg, renderScenePreview, runtimePaths, saveUploadedAsset } from './media-store.js';
import { taskWithQueuePosition, cancelTask, enqueueGeneration, enqueueNovelAnalysis, enqueueOneClick, enqueueProjectExport, enqueueSoundGeneration, estimateBillableCharacters, estimateGeneration, getTask, kickTaskQueue, retryTask } from './task-manager.js';
import { seedSampleProject } from './sample-project.js';
import { ensureBuiltinAssets, listBuiltinAssets } from './builtin-assets.js';
import { recommendForEvent } from './asset-recommend.js';
import { redactLlmSecret, resolveLlmApiKey, resolveSavedSecret, testLlm, validateLlmConfig } from './llm-client.js';
import { sameEndpoint, sameLlmEndpoint } from '../shared/endpoint.mjs';
import { registerBreezeRoutes, sendError } from './breeze-routes.js';
import { registerBookImportRoutes } from './book-import-routes.js';
import { isSoundEvent, oneClickMissingVoiceRoles, planBreezeAutoCasting, planSoundAssets, voiceNotReadyError } from './one-click.js';
import { annotateStaleness, generationVoiceMap, needsGenerationPredicate, staleLineCount } from './voice-references.js';
import { registerProductionRoutes } from './production-routes.js';
import { registerProjectManagementRoutes } from './project-management-routes.js';
import { registerVoiceLibraryRoutes } from './voice-library-routes.js';
import { registerPublishRoutes } from './publish-routes.js';
import { writeSidecarSubtitles } from './publish-export.js';
import { purgeProjectExportFiles } from './storage-manager.js';

const PORT = Number(process.env.SHENGCHANG_API_PORT || 4174);
// Default binds loopback only. Docker sets SHENGCHANG_BIND_HOST=0.0.0.0 because
// published ports (-p) forward to the container interface, never its loopback;
// the Host/Origin guard below remains the actual security boundary there.
const BIND_HOST = process.env.SHENGCHANG_BIND_HOST || '127.0.0.1';
const serverDir = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(serverDir, '..');
const app = express();

await ensureRuntime();
// Register the built-in CC0 library into MEDIA_DIR (shared, read-only): the
// picker, recommendations, and mixes all treat builtin clips like any audio.
try {
  const builtin = await ensureBuiltinAssets();
  console.log(`内置声音素材库就绪：${builtin.size} 条（CC0）`);
} catch (error) {
  console.warn(`内置素材库登记失败（功能降级，不影响其他能力）：${error.message}`);
}
// Fresh install (zero project rows): seed the 三打白骨精 sample so the first
// contact is 一键成片 on a real, direction-rich project — no key, no setup.
const seeded = seedSampleProject();
if (seeded.created) console.log(`已创建示例项目「西游记 · 三打白骨精」：一键成片可在离线演示引擎下完整跑通`);
// Each chapter is capped at 2M characters, but a whole book is saved as one
// chapter payload when the import record is created. CJK costs 3 bytes per
// character in UTF-8; 64MB clears a multi-million-character book with room to
// spare while still bounding a local request.
app.use(express.json({ limit: '64mb' }));
// Loopback-only guard: the server binds 127.0.0.1, but a hostile web page can
// still drive mutations at it (form POSTs need no CORS preflight, and a DNS-
// rebinding attack can fake the Host). Reject API calls whose Host or Origin
// is not loopback. Non-browser clients (curl, e2e) send no Origin and pass.
const LOCAL_HOSTNAMES = new Set(['127.0.0.1', 'localhost', '[::1]']);
const hostnameOf = (header) => {
  // Host arrives bare (127.0.0.1:4174), Origin with a scheme (http://...).
  try { return new URL(header.includes('://') ? header : `http://${header}`).hostname; } catch { return ''; }
};
app.use('/api', (request, response, next) => {
  if (!LOCAL_HOSTNAMES.has(hostnameOf(request.headers.host || ''))) {
    return response.status(403).json({ error: '仅允许本机访问' });
  }
  if (request.headers.origin && !LOCAL_HOSTNAMES.has(hostnameOf(request.headers.origin))) {
    return response.status(403).json({ error: '仅允许本机页面调用接口' });
  }
  next();
});
app.use('/media/exports', express.static(runtimePaths.EXPORT_DIR, { fallthrough: false }));
app.use('/media', express.static(runtimePaths.MEDIA_DIR, { fallthrough: false }));

app.get('/api/health', async (_request, response) => {
  const config = await readConfig();
  let configured = true;
  try { validateProviderConfig(config); } catch { configured = false; }
  response.json({ ok: true, provider: config.provider, configured, ffmpeg: await probeFfmpeg() });
});
app.get('/api/config', async (_request, response) => response.json(publicConfig(await readConfig())));
// Redacted secret headers round-trip as __SAVED_SECRET__. Merge per key so
// editing a non-secret header no longer discards the edit (the old behavior
// restored the entire saved JSON whenever any secret was present).
// keepSaved=false（接口地址换了）→ 占位符落成空串，已保存的头部密钥不带到新地址。
function mergeRedactedHeaders(incoming, saved, keepSaved = true) {
  try {
    const merged = JSON.parse(incoming);
    const previous = JSON.parse(saved || '{}');
    for (const key of Object.keys(merged)) if (merged[key] === '__SAVED_SECRET__') merged[key] = keepSaved ? previous[key] ?? '' : '';
    return JSON.stringify(merged);
  } catch { return incoming; }
}

// 已保存的密钥：没填新值时，只有对应接口地址（规范化后）没变才沿用；地址换了就清空，
// 不能把旧 Key 带到另一家服务。preserveSecret:false = 明确要求按请求体原样保存。
// 语音（TTS）的 accessKey / customHeaders 不在这里：按引擎分槽，由 applyTtsUpdate 在本槽内套同一规则。
const SAVED_SECRETS = [
  { secretField: 'llmApiKey', endpointField: 'llmEndpoint', same: sameLlmEndpoint },
  { secretField: 'sfxAccessKey', endpointField: 'sfxEndpoint' },
  { secretField: 'asrApiKey', endpointField: 'asrEndpoint' },
];
const SECRET_HEADERS = [
  { headersField: 'sfxCustomHeaders', endpointField: 'sfxEndpoint' },
];

app.put('/api/config', async (request, response, next) => {
  try {
    const current = await readConfig();
    // 平铺的 TTS 字段写进目标引擎那一槽（请求里切引擎就是新引擎）；ttsProviders 是只读摘要，忽略请求体里的。
    const { ttsProviders: _readOnlySummary, ...body } = request.body || {};
    for (const field of TTS_SLOT_FIELDS) delete body[field];
    const nextConfig = { ...current, ...body, ...applyTtsUpdate(current, request.body || {}, { currentPublic: publicConfig(current), preserveSecret: request.body?.preserveSecret !== false }) };
    if (request.body.preserveSecret !== false) {
      for (const rule of SAVED_SECRETS) nextConfig[rule.secretField] = resolveSavedSecret(request.body, current, rule);
    }
    for (const { headersField, endpointField } of SECRET_HEADERS) {
      if (!String(request.body[headersField] ?? '').includes('__SAVED_SECRET__')) continue;
      const endpoint = request.body[endpointField] === undefined ? current[endpointField] : request.body[endpointField];
      nextConfig[headersField] = mergeRedactedHeaders(request.body[headersField], current[headersField], sameEndpoint(endpoint, current[endpointField]));
    }
    response.json(publicConfig(await writeConfig(nextConfig)));
  } catch (error) { next(error); }
});
// 永远回 JSON {ok, latencyMs, code, message, status?}。本地校验没过 → 400 LLM_CONFIG_INVALID；
// 上游失败（401/404/超时/其他）→ 200 + ok:false，测试本身成功地报告了结果。
app.post('/api/config/test-llm', async (request, response) => {
  let config;
  try {
    const current = await readConfig();
    config = { ...current, ...request.body, llmApiKey: resolveLlmApiKey(request.body, current) };
    validateLlmConfig(config);
  } catch (error) {
    return response.status(400).json({ ok: false, latencyMs: null, code: 'LLM_CONFIG_INVALID', message: error.message, ...(error.field ? { field: error.field } : {}), error: error.message });
  }
  try { response.json(await testLlm(config)); }
  catch (error) { response.status(500).json({ ok: false, latencyMs: null, code: 'LLM_UPSTREAM', message: redactLlmSecret(error.message, config.llmApiKey).slice(0, 300), error: '测试连接失败' }); }
});
// 音效与音乐服务连通性测试：与 /api/config/test-llm 同口径，本地校验失败 400 SFX_CONFIG_INVALID，上游失败 200 ok:false。
app.post('/api/config/test-sfx', async (request, response) => {
  let config;
  try {
    const current = await readConfig();
    const body = request.body || {};
    const endpoint = body.sfxEndpoint === undefined ? current.sfxEndpoint : body.sfxEndpoint;
    const sameUrl = sameEndpoint(endpoint, current.sfxEndpoint);
    const sfxAccessKey = resolveSavedSecret(body, current, { secretField: 'sfxAccessKey', endpointField: 'sfxEndpoint' });
    const sfxCustomHeaders = String(body.sfxCustomHeaders ?? '').includes('__SAVED_SECRET__')
      ? mergeRedactedHeaders(body.sfxCustomHeaders, current.sfxCustomHeaders, sameUrl)
      : (body.sfxCustomHeaders ?? current.sfxCustomHeaders);
    config = { ...current, ...body, sfxAccessKey, sfxCustomHeaders };
    validateSoundConfig(config);
  } catch (error) {
    return response.status(400).json({ ok: false, latencyMs: null, code: error.code || 'SFX_CONFIG_INVALID', message: error.message, ...(error.field ? { field: error.field } : {}), error: error.message });
  }
  try { response.json(await testSoundConnection(config)); }
  catch (error) { response.status(500).json({ ok: false, latencyMs: null, code: 'SFX_UPSTREAM', message: String(error.message || '测试连接失败').slice(0, 300), error: '测试连接失败' }); }
});
// 语音引擎连通性测试：复用按槽密钥沿用规则，本地校验失败 400 TTS_CONFIG_INVALID，上游结果 200。
app.post('/api/config/test-tts', async (request, response) => {
  let config;
  const body = request.body || {};
  try {
    const current = await readConfig();
    const { ttsProviders: _ignored, testVoiceId: _v, testText: _t, ...rest } = body;
    const ttsUpdate = applyTtsUpdate(current, body, { currentPublic: publicConfig(current), preserveSecret: body.preserveSecret !== false });
    const active = activeTtsSettings(ttsUpdate);
    config = { ...current, ...rest, ...ttsUpdate, ...active };
    validateProviderConfig(config);
  } catch (error) {
    return response.status(400).json({ ok: false, latencyMs: null, code: error.code || 'TTS_CONFIG_INVALID', message: error.message, ...(error.field ? { field: error.field } : {}), error: error.message });
  }
  try {
    const result = await testTtsConnection(config, { voiceId: body.testVoiceId ?? body.voiceId, text: body.testText ?? body.text });
    response.json(result);
  } catch (error) {
    const status = error.status === 400 || error.code === 'TTS_CONFIG_INVALID' ? 400 : 500;
    response.status(status).json({ ok: false, latencyMs: null, code: error.code || 'TTS_UPSTREAM', message: String(error.message || '测试语音连接失败').slice(0, 300), ...(error.field ? { field: error.field } : {}), error: error.message || '测试语音连接失败' });
  }
});
// 参考音自动转写（ASR）连通性测试：本地校验失败 400 ASR_CONFIG_INVALID，探测结果 200。
app.post('/api/config/test-asr', async (request, response) => {
  let config;
  try {
    const current = await readConfig();
    const body = request.body || {};
    const asrApiKey = resolveSavedSecret(body, current, { secretField: 'asrApiKey', endpointField: 'asrEndpoint' });
    config = { ...current, ...body, asrApiKey };
    validateAsrConfig(config);
  } catch (error) {
    return response.status(400).json({ ok: false, latencyMs: null, code: error.code || 'ASR_CONFIG_INVALID', message: error.message, ...(error.field ? { field: error.field } : {}), error: error.message });
  }
  try { response.json(await testAsrConnection(config)); }
  catch (error) { response.status(500).json({ ok: false, latencyMs: null, code: 'ASR_UPSTREAM', message: redactAsrSecret(error.message || '测试转写服务失败', config.asrApiKey).slice(0, 300), error: '测试转写服务失败' }); }
});
app.get('/api/projects', (request, response) => {
  const includeArchived = request.query.includeArchived === '1' || request.query.includeArchived === 'true';
  response.json({ projects: listProjects({ includeArchived }) });
});
app.post('/api/projects', (request, response, next) => {
  try { response.status(201).json(createProject({ name: request.body.name, genre: request.body.genre })); } catch (error) { next(error); }
});
// 每句台词附带 stale / staleReason（按当前参数复算缓存键，见 voice-references.js）。
app.get('/api/projects/:projectId', async (request, response) => {
  const project = getProject(request.params.projectId);
  return project ? response.json(annotateStaleness(await readConfig(), project)) : response.status(404).json({ error: '项目不存在' });
});
app.put('/api/projects/:projectId', async (request, response, next) => {
  try {
    // OV-4 stale-autosave guard: the browser holds a whole-project snapshot,
    // so an autosave landing mid-orchestration would silently revert the
    // voiceMap/scenes the one-click task just wrote. Read-only until it ends.
    const active = listPersistentTasks(request.params.projectId, 100).some((task) => task.kind === 'one-click' && ['queued', 'running'].includes(task.status));
    if (active) return response.status(409).json({ error: '一键成片运行中，完成后可继续编辑' });
    // Whitelist: trustedAudio is a server-internal flag and must never be
    // settable by the browser, or the stale-snapshot guard is bypassable.
    const saved = updateProject(request.params.projectId, { name: request.body.name, genre: request.body.genre, sourceFilename: request.body.sourceFilename, sourceText: request.body.sourceText, state: request.body.state });
    response.json(annotateStaleness(await readConfig(), saved));
  } catch (error) { next(error); }
});
app.delete('/api/projects/:projectId', async (request, response, next) => {
  try {
    const permanent = request.query.permanent === '1' || request.query.permanent === 'true';
    if (permanent) {
      deleteProjectPermanently(request.params.projectId);
      const purged = await purgeProjectExportFiles(request.params.projectId).catch(() => ({ deleted: 0, freedBytes: 0 }));
      return response.json({ ok: true, permanent: true, deletedExportFiles: purged.deleted, freedBytes: purged.freedBytes });
    }
    archiveProject(request.params.projectId);
    response.json({ ok: true, permanent: false });
  } catch (error) { sendError(response, error, next); }
});
app.post('/api/projects/:projectId/analyze', (request, response, next) => {
  try {
    if (!request.body.text?.trim()) throw new Error('小说文本为空');
    if (request.body.text.length > 2_000_000) throw new Error('单章导入上限为 200 万字符，请把它拆成更小的章节');
    const project = getProject(request.params.projectId);
    if (!project) throw new Error('项目不存在');
    // 一键成片运行中导入会改写场景树，和生成/导出抢同一份状态；等它结束再导入。
    const active = listPersistentTasks(project.id, 100).some((task) => task.kind === 'one-click' && ['queued', 'running'].includes(task.status));
    if (active) return response.status(409).json({ error: '一键成片运行中，完成后可继续导入' });
    response.status(202).json(enqueueNovelAnalysis({ projectId: project.id, text: request.body.text, filename: request.body.filename || 'novel.txt', name: request.body.name || project.name, appendScenes: request.body.appendScenes === true, chapterTitle: request.body.chapterTitle || '' }));
  } catch (error) { next(error); }
});
app.get('/api/projects/:projectId/tasks', (request, response, next) => {
  try {
    if (!getProject(request.params.projectId)) throw new Error('项目不存在');
    response.json({ tasks: listPersistentTasks(request.params.projectId, request.query.limit) });
  } catch (error) { next(error); }
});
app.get('/api/projects/:projectId/media-report', async (request, response, next) => {
  try {
    const project = getProject(request.params.projectId);
    if (!project) throw new Error('项目不存在');
    response.json(await inspectProjectMedia(project));
  } catch (error) { next(error); }
});
app.post('/api/projects/:projectId/export-scene', async (request, response, next) => {
  try {
    const project = getProject(request.params.projectId);
    if (!project) throw new Error('项目不存在');
    const scene = project.state.scenes?.find((item) => item.id === request.body.sceneId);
    if (!scene) throw new Error('场景不存在');
    assertDialogueFilesPresent([scene]);
    const media = await inspectProjectMedia(project);
    const report = media.scenes.find((item) => item.sceneId === scene.id);
    if (report?.invalidFileCount) throw new Error(`场景含 ${report.invalidFileCount} 个无法解码的音频文件，请重新生成或重新绑定后再导出`);
    const config = await readConfig();
    const exported = await exportSceneTimeline({ projectId: project.id, scene, targetLufs: config.targetLufs });
    const stale = staleLineCount(config, project, { sceneIds: [scene.id] });
    try {
      const baseName = String(exported.name || '').replace(/\.[^.]+$/, '');
      const publish = project.state?.publishSettings || {};
      const sidecars = await writeSidecarSubtitles({
        project,
        timeline: exported,
        baseName,
        title: `${project.name} · ${scene.title || `场景 ${scene.number || ''}`}`,
        artist: publish.author || '声场',
        album: project.name,
        includeSpeaker: publish.includeSpeaker !== false,
      });
      if (sidecars.srtUrl) exported.srtUrl = sidecars.srtUrl;
      if (sidecars.lrcUrl) exported.lrcUrl = sidecars.lrcUrl;
    } catch { /* subtitle sidecar is best-effort */ }
    try {
      recordProjectExport({
        projectId: project.id,
        scope: 'scene',
        format: 'mp3',
        sceneId: scene.id,
        title: scene.title || `场景 ${scene.number || ''}`,
        filename: exported.name,
        url: exported.url,
        srtUrl: exported.srtUrl || '',
        lrcUrl: exported.lrcUrl || '',
        durationMs: exported.durationMs,
        sceneCount: 1,
        trackCount: exported.trackCount || 0,
        sizeBytes: exported.sizeBytes || 0,
        lufs: exported.lufs ?? null,
        targetLufs: exported.targetLufs ?? config.targetLufs ?? null,
        staleLineCount: stale,
      });
    } catch { /* export history write is best-effort */ }
    // staleLineCount：本场里音频已过期（进入导出的是旧音频）的对白句数。
    response.json({ ...exported, staleLineCount: stale });
  } catch (error) { next(error); }
});
app.post('/api/projects/:projectId/preview-scene', async (request, response, next) => {
  try {
    const project = getProject(request.params.projectId);
    if (!project) throw new Error('项目不存在');
    const scene = project.state.scenes?.find((item) => item.id === request.body.sceneId);
    if (!scene) throw new Error('场景不存在');
    assertDialogueFilesPresent([scene]);
    const media = await inspectProjectMedia(project);
    const report = media.scenes.find((item) => item.sceneId === scene.id);
    if (report?.invalidFileCount) throw new Error(`场景含 ${report.invalidFileCount} 个无法解码的音频文件，无法预混试听`);
    response.json(await renderScenePreview({ projectId: project.id, scene }));
  } catch (error) { next(error); }
});
app.post('/api/projects/:projectId/export-episode', (request, response, next) => {
  try {
    const project = getProject(request.params.projectId);
    if (!project) return sendError(response, Object.assign(new Error('项目不存在'), { status: 404, code: 'PROJECT_NOT_FOUND' }), next);
    const body = request.body || {};
    const episodeId = typeof body.episodeId === 'string' && body.episodeId.trim() ? body.episodeId.trim() : '';
    const sceneIds = Array.isArray(body.sceneIds) && body.sceneIds.length ? body.sceneIds.map(String) : null;
    if (episodeId) {
      const episode = (project.state.episodes || []).find((item) => item.id === episodeId);
      if (!episode) return sendError(response, Object.assign(new Error('分集不存在'), { status: 404, code: 'EPISODE_NOT_FOUND' }), next);
      if (!episode.sceneIds?.length) return sendError(response, Object.assign(new Error('该分集还没有分配场景'), { status: 400, code: 'EPISODE_EMPTY' }), next);
    }
    response.status(202).json(enqueueProjectExport({ projectId: project.id, episodeId, sceneIds }));
  } catch (error) { sendError(response, error, next); }
});
// One-click pre-flight + enqueue (design B3 endpoint guards): 409 on a live
// run, 400 when there is nothing to make an episode from, provider validation
// before any money can burn. The LLM check is deliberately absent: since the
// offline 拆解 fallback shipped, a keyless project runs the whole pipeline
// heuristically instead of dying at stage 1.
app.post('/api/projects/:projectId/one-click', async (request, response, next) => {
  try {
    const project = getProject(request.params.projectId);
    if (!project) throw new Error('项目不存在');
    const active = listPersistentTasks(project.id, 100).some((task) => task.kind === 'one-click' && ['queued', 'running'].includes(task.status));
    if (active) return response.status(409).json({ error: '该项目的一键成片任务已在运行中' });
    if (!project.state.scenes?.length && !project.sourceText?.trim()) throw new Error('请先导入小说文本或手动创建场景');
    const config = await readConfig();
    validateProviderConfig(config);
    // Breeze：由一键成片「音色」阶段自动设计并锁定未绑定角色的参考音；
    // 只有其他无法自动分配音色的引擎才会返回非空 missingVoiceRoles（409 VOICE_NOT_READY）。
    if (project.state.scenes?.length) {
      const missingVoiceRoles = oneClickMissingVoiceRoles(config, project.state);
      if (config.provider === 'breeze' && missingVoiceRoles.length) return sendError(response, voiceNotReadyError(missingVoiceRoles), next);
    }
    response.status(202).json(enqueueOneClick({ projectId: project.id }));
  } catch (error) { next(error); }
});
// Cost guardrail (design B4 + §8 server estimate follow-up): the browser has
// the scene math, but only the server can predict cache hits.
app.post('/api/projects/:projectId/one-click-estimate', async (request, response, next) => {
  try {
    const project = getProject(request.params.projectId);
    if (!project) throw new Error('项目不存在');
    const config = await readConfig();
    const dialogue = (project.state.scenes || []).flatMap((scene) => (scene.lines || []).filter((line) => line.type === 'dialogue'));
    // Count every line the run would generate: the pipeline's 音色 stage
    // auto-maps unmapped characters first (preset voices or Breeze auto-design),
    // so requests without a voiceId today are still billable/generatable lines.
    // Breeze 只认锁定的参考音（与生成阶段 generationVoiceMap 一致）。
    const requests = buildGenerationRequests({ ...project.state, voiceMap: generationVoiceMap(config, project.state) }, { needGeneration: needsGenerationPredicate(config, project.state) });
    const mappable = requests.filter((item) => item.voiceId);
    const missingVoiceRoles = oneClickMissingVoiceRoles(config, project.state);
    const autoDesignRoles = planBreezeAutoCasting(config, project.state);
    const hasUnboundSounds = (project.state.scenes || []).some((scene) => (scene.lines || []).some((line) => isSoundEvent(line) && !line.assetUrl));
    const soundPlan = planSoundAssets(project.state, hasUnboundSounds ? await listBuiltinAssets() : [], config);
    response.json({
      // 与 GET voice-readiness 的 missingRoles 同形；Breeze 已支持自动选角，此项为 []。
      missingVoiceRoles,
      voiceReady: missingVoiceRoles.length === 0,
      autoDesignVoiceCount: autoDesignRoles.length,
      autoDesignRoles: autoDesignRoles.map(({ roleId, name, lineCount, hasVoiceDescription }) => ({ roleId, name, lineCount, hasVoiceDescription })),
      provider: config.provider,
      sceneCount: project.state.scenes?.length || 0,
      dialogueCount: dialogue.length,
      requestCount: requests.length,
      unmappedVoiceCount: requests.length - mappable.length,
      characters: requests.reduce((sum, item) => sum + String(item.text || '').length, 0),
      // 未绑定音色的句子要等 音色 阶段选角后才知道缓存键：它们的命中数是
      // “未知”，不是 0。全部未绑定（还没选角）时 cacheHits 为 null。
      cacheHits: mappable.length ? await estimateGeneration(config, mappable, { projectId: project.id }) : (requests.length ? null : 0),
      cacheHitsUnknownCount: requests.length - mappable.length,
      ...(await estimateBillableCharacters(config, requests, { projectId: project.id })),
      soundEventCount: soundPlan.totalCount,
      unboundSoundCount: soundPlan.unboundCount,
      autoBindableSoundCount: soundPlan.matched.length,
      generatableSoundCount: soundPlan.toGenerate.length,
      unmatchedSoundCount: soundPlan.unmatched.length,
      sfxProvider: config.sfxProvider || 'demo',
      sfxConfigured: soundPlan.sfxConfigured,
      needsLlm: !project.state.scenes?.length && !['demo'].includes(config.provider),
    });
  } catch (error) { next(error); }
});
app.post('/api/generate', async (request, response, next) => {
  try {
    // Sound-effect / music-bed generation has its own provider config and
    // request shape (prompt, not text + direction params).
    if (request.body.kind === 'sound-generate') {
      const config = await readConfig();
      validateSoundConfig(config);
      const sound = request.body.sound || {};
      if (!String(sound.prompt || '').trim()) throw new Error('生成描述不能为空');
      const project = getProject(request.body.projectId);
      if (!project) throw new Error('生成任务缺少有效项目');
      return response.status(202).json(enqueueSoundGeneration({ projectId: project.id, sound }));
    }
    const config = await readConfig();
    validateProviderConfig(config);
    if (!Array.isArray(request.body.requests) || request.body.requests.length === 0) throw new Error('生成任务没有台词');
    const project = request.body.projectId && getProject(request.body.projectId);
    if (!project) throw new Error('生成任务缺少有效项目');
    const scenesById = new Map((project.state.scenes || []).map((scene) => [scene.id, scene]));
    const requests = request.body.requests.map((item) => {
      const sceneId = item.sceneId || request.body.sceneId;
      const scene = scenesById.get(sceneId);
      const line = scene?.lines?.find((candidate) => candidate.id === item.lineId);
      if (!scene || !line || line.type !== 'dialogue') throw new Error('生成任务中存在无效的对白位置');
      if (!String(item.text || '').trim()) throw new Error('生成任务中存在空白台词');
      return { ...normalizeEmotionOff(item), speakerId: item.speakerId || line.speakerId, sceneId };
    });
    response.status(202).json(enqueueGeneration({ ...request.body, requests }));
  } catch (error) { next(error); }
});
app.post('/api/voices/design', async (request, response, next) => {
  try {
    const config = await readConfig();
    const result = await designVoice(config, request.body);
    if (result.preview) {
      // Previews are auditioned once and never referenced by any project, so
      // persist nothing: files written here could never be reclaimed (not in
      // the audio cache, not deletable via the asset policy). A data URL lets
      // the browser play the clip straight from the response.
      result.previewUrl = `data:${result.preview.mime};base64,${result.preview.buffer.toString('base64')}`;
      delete result.preview;
    }
    response.json(result);
  } catch (error) { next(error); }
});
app.post('/api/assets/upload', express.raw({ type: 'audio/*', limit: '100mb' }), async (request, response, next) => {
  try {
    if (!Buffer.isBuffer(request.body) || request.body.length === 0) throw new Error('没有收到音频文件');
    const originalName = decodeURIComponent(request.header('X-File-Name') || 'audio.wav');
    const extension = path.extname(originalName).slice(1) || 'wav';
    const id = randomUUID();
    const saved = await saveUploadedAsset(id, extension, request.body);
    // Best-effort duration probe so the library shows a real length from the
    // start; a file ffprobe cannot read still uploads (the report flags it).
    let durationMs = null;
    try { durationMs = Math.round((await probeDuration(saved.target)) * 1000); } catch { durationMs = null; }
    response.json({ id: `asset-${id}`, name: originalName.replace(/\.[^.]+$/, ''), url: saved.url, mime: request.header('content-type'), size: request.body.length, durationMs });
  } catch (error) { next(error); }
});
// Real waveform peaks for UI drawing; same path policy as asset deletion.
app.get('/api/media/peaks', async (request, response, next) => {
  try {
    const url = String(request.query.url || '');
    const filename = path.basename(url);
    if (!url.startsWith('/media/') || !filename || filename.includes('..')) throw new Error('无效的音频地址');
    response.json({ peaks: await extractPeaks(url) });
  } catch (error) { next(error); }
});
// Built-in CC0 library (shared read-only supply for the sound picker).
app.get('/api/assets/builtin', async (_request, response, next) => {
  try { response.json({ assets: await listBuiltinAssets() }); } catch (error) { next(error); }
});
// Rule-based recommendations: the sound event's text description against
// builtin entries + the project's own assets, with usage-consistency bonus.
app.get('/api/assets/recommend', async (request, response, next) => {
  try {
    const project = getProject(String(request.query.projectId || ''));
    const line = (project?.state?.scenes || [])
      .flatMap((scene) => scene.lines || [])
      .find((item) => item.id === String(request.query.lineId || ''));
    if (!line || line.type === 'dialogue') throw new Error('没有找到对应的声音事件');
    const usageCounts = {};
    for (const scene of project.state.scenes || []) for (const item of scene.lines || []) if (item.assetId) usageCounts[item.assetId] = (usageCounts[item.assetId] || 0) + 1;
    const candidates = [...await listBuiltinAssets(), ...(project.state.assets || [])];
    response.json({ recommendations: recommendForEvent({ line, candidates, usageCounts }) });
  } catch (error) { next(error); }
});
// Asset-file deletion policy (§8): a file leaves disk only once nothing
// references it. The browser unbinds its lines first, so a 409 here means
// another project (or a manual reference) still needs the file.
app.delete('/api/assets', async (request, response, next) => {
  try {
    const url = String(request.query.url || '');
    const filename = path.basename(url);
    if (!url.startsWith('/media/') || !filename || filename.includes('..')) throw new Error('无效的素材地址');
    if (filename.startsWith('builtin-')) throw new Error('内置素材属于共享资源，不可删除');
    const referenced = isVoiceFileReferenced(filename) || listProjects({ includeArchived: true }).some((summary) => {
      const project = getProject(summary.id);
      return (project?.state?.scenes || []).some((scene) => (scene.lines || []).some((line) => line.assetUrl === url || line.audioUrl === url));
    });
    if (referenced) return response.status(409).json({ error: '素材仍被台词引用，请先解除全部绑定' });
    await unlink(path.join(runtimePaths.MEDIA_DIR, filename)).catch(() => {});
    response.json({ ok: true });
  } catch (error) { next(error); }
});
app.get('/api/tasks/:taskId', (request, response) => {
  const task = getTask(request.params.taskId);
  return task ? response.json(taskWithQueuePosition(task)) : response.status(404).json({ error: '任务不存在或本地服务已重启' });
});
app.post('/api/tasks/:taskId/cancel', (request, response, next) => {
  try { response.json(cancelTask(request.params.taskId)); } catch (error) { next(error); }
});
app.post('/api/tasks/:taskId/retry', (request, response, next) => {
  try { response.status(202).json(retryTask(request.params.taskId)); } catch (error) { next(error); }
});
registerBreezeRoutes(app);
registerBookImportRoutes(app);
registerProductionRoutes(app);
registerProjectManagementRoutes(app);
registerVoiceLibraryRoutes(app);
registerPublishRoutes(app);
// Unknown API routes must not fall through to the SPA fallback: apiRequest
// would parse the HTML shell as `{}` and treat the call as a success.
app.use('/api', (_request, response) => response.status(404).json({ error: '接口不存在' }));
app.use(express.static(path.join(rootDir, 'dist')));
app.get('/{*splat}', (_request, response) => response.sendFile(path.join(rootDir, 'dist', 'index.html')));
app.use((error, _request, response, _next) => {
  const status = error.type === 'entity.too.large' ? 413
    : Number.isInteger(error.status) && error.status >= 400 && error.status < 600 ? error.status : 400;
  // Expected client errors (bad JSON, missing files) are noise; only log stacks
  // for genuine server faults.
  if (status >= 500) console.error(error);
  else console.warn(`请求失败（${status}）：${error.message}`);
  if (status === 413) return response.status(413).json({ error: '请求体过大，请减少单次导入的章节篇幅' });
  response.status(status).json({ error: error.message || '本地服务处理失败', ...(Number.isInteger(error.status) && typeof error.code === 'string' ? { code: error.code } : {}), ...(error.code === 'AUDIO_FILE_MISSING' ? { details: error.details } : {}) });
});
app.listen(PORT, BIND_HOST, () => console.log(`声场本地服务：http://127.0.0.1:${PORT}（监听 ${BIND_HOST}）`));
// 所有模块（含数据库恢复）都加载完后再踢一次任务队列，确保重启后恢复的任务会被领取。
kickTaskQueue();
