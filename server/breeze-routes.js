// Breeze 相关 HTTP 路由。单独成模块，测试可以挂到一个临时 express app 上
// （index.js 在 import 时就 listen，没法直接拿来测）。鉴权沿用 index.js 的
// 本机 Host/Origin 守卫：这些路由挂在 /api 下，守卫先于它们执行。
//
// 错误统一返回 { error, code, rule? }：code 是稳定的机器可读码（见 docs/openapi.yaml），
// rule 指出上传校验里具体哪条规则没过。
import { readFile } from 'node:fs/promises';
import express from 'express';
import { REFERENCE_STABLE_MIN_SECONDS } from '../shared/reference-transcript.mjs';
import { readConfig } from './config-store.js';
import { getVoiceLibraryItem } from './database.js';
import { breezeHealth, BreezeError } from './breeze.js';
import { AsrError, transcodeForAsr, transcribeAudio } from './asr-client.js';
import { enqueueVoiceDesign } from './task-manager.js';
import { laneFor } from './breeze-lane.js';
import { findTake } from './voice-design.js';
import { extractVoicePitchFromFile } from './voice-drift.js';
import {
  REFERENCE_MAX_BYTES, REFERENCE_MAX_SECONDS, REFERENCE_RECOMMENDED_MIN_SECONDS,
  ReferenceError, TRANSCRIPT_MAX_CHARS, listReferenceHistory, lockReference,
  referenceFilePath, referenceImpact, relockReference, requireProjectRole,
  setReferencePitch, transcodeToMonoWav, unlockReference, validateTranscript,
  validateUploadFile,
} from './voice-references.js';

export function sendError(response, error, next) {
  if (error instanceof ReferenceError || error instanceof BreezeError || error instanceof AsrError || (error?.code && Number.isInteger(error.status))) {
    return response.status(error.status || 400).json({ error: error.message, code: error.code || '', ...(error.rule ? { rule: error.rule } : {}), ...(error.field ? { field: error.field } : {}), ...(error.details || {}) });
  }
  return next(error);
}

const ROLE_BASE = '/api/projects/:projectId/roles/:roleId';

// multipart 上传：先按大小上限收原始字节（超限直接 413，给出这条规则），再用
// Node 内置的 Response#formData() 解析，不引入新依赖。
const multipartBody = express.raw({ type: 'multipart/form-data', limit: REFERENCE_MAX_BYTES + 1024 * 1024 });
function receiveMultipart(request, response, next) {
  if (!request.is('multipart/form-data')) return next();
  multipartBody(request, response, (error) => {
    if (error?.type === 'entity.too.large') return response.status(413).json({ error: `参考音频文件最大 ${REFERENCE_MAX_BYTES / 1024 / 1024}MB`, code: 'REFERENCE_TOO_LARGE', rule: 'size' });
    if (error) return next(error);
    next();
  });
}

async function parseMultipart(request) {
  try {
    return await new Response(request.body, { headers: { 'content-type': request.headers['content-type'] } }).formData();
  } catch {
    throw new ReferenceError('multipart 表单无法解析', { code: 'REFERENCE_BAD_FORM', rule: 'form' });
  }
}

export function registerBreezeRoutes(app) {
  // 永远 200：reachable 告诉前端服务在不在；active 表示当前是否选用 Breeze。
  // via：busy = Breeze 正在 / 刚刚生成（不探测，生成期间 GET /voices 会被阻塞）；probe = 空闲时真的探了一次。
  app.get('/api/engines/breeze/health', async (_request, response, next) => {
    try {
      const config = await readConfig();
      const lane = laneFor('breeze', config);
      response.json({ ...(await breezeHealth(config, { lane })), active: config.provider === 'breeze', timeoutMs: config.breezeTimeoutMs, queue: lane.snapshot() });
    } catch (error) { next(error); }
  });

  // 音色设计试听：立即返回 jobId（= taskId），试听按顺序生成，结果轮询 GET /api/tasks/:id。
  app.post(`${ROLE_BASE}/voice-design/takes`, async (request, response, next) => {
    try {
      const config = await readConfig();
      const { task, deduplicated } = enqueueVoiceDesign(config, { projectId: request.params.projectId, roleId: request.params.roleId, body: request.body || {} });
      response.status(deduplicated ? 200 : 202).json({ jobId: task.id, taskId: task.id, status: task.status, queuePosition: laneFor('breeze', config).positionOf(task.id), deduplicated, task });
    } catch (error) { sendError(response, error, next); }
  });

  app.get(`${ROLE_BASE}/voice-reference`, (request, response, next) => {
    try {
      const { project } = requireProjectRole(request.params.projectId, request.params.roleId);
      const reference = project.state.voiceReferences?.[request.params.roleId];
      if (!reference) return response.status(404).json({ error: '该角色还没有锁定参考音', code: 'REFERENCE_NOT_FOUND' });
      response.json(reference);
    } catch (error) { sendError(response, error, next); }
  });

  // 锁定参考音：JSON { takeId }（来自音色设计试听）、JSON { libraryVoiceId }（来自个人声优库）或 multipart { file, transcript }（上传）。
  app.post(`${ROLE_BASE}/voice-reference`, receiveMultipart, async (request, response, next) => {
    try {
      const { projectId, roleId } = request.params;
      const config = await readConfig();
      if (config.provider !== 'breeze') throw new ReferenceError('当前语音引擎不是 Breeze：角色参考音只在 Breeze 引擎下可用', { status: 409, code: 'ENGINE_NOT_BREEZE' });
      requireProjectRole(projectId, roleId);
      let locked;
      // warnings：可用但不理想（目前只有 REFERENCE_SHORT：上传 5–10 秒）。没有时为 []。
      let warnings = [];
      if (request.is('multipart/form-data')) {
        const form = await parseMultipart(request);
        const transcript = validateTranscript(form.get('transcript'));
        const file = form.get('file');
        validateUploadFile(file);
        const { wav, durationMs, warnings: uploadWarnings } = await transcodeToMonoWav(Buffer.from(await file.arrayBuffer()));
        warnings = uploadWarnings;
        locked = await lockReference(config, { projectId, roleId, wav, transcript, description: String(form.get('description') || ''), source: 'upload', durationMs });
      } else if (request.body?.libraryVoiceId) {
        const item = getVoiceLibraryItem(request.body.libraryVoiceId);
        if (!item) throw new ReferenceError('声优库中找不到该条目', { status: 404, code: 'LIBRARY_VOICE_NOT_FOUND' });
        let wav;
        try { wav = await readFile(referenceFilePath(item.audioHash)); } catch {
          throw new ReferenceError(`声优库音频文件丢失（${item.audioUrl}），无法锁定`, { status: 409, code: 'REFERENCE_FILE_MISSING' });
        }
        if (Number.isFinite(item.durationMs) && item.durationMs > 0 && item.durationMs < REFERENCE_STABLE_MIN_SECONDS * 1000) {
          warnings = [{ code: 'REFERENCE_SHORT', message: `参考音频 ${(item.durationMs / 1000).toFixed(1)} 秒，短于稳定克隆建议的 ${REFERENCE_STABLE_MIN_SECONDS} 秒，声纹可能漂移`, durationMs: item.durationMs, recommendedMinSeconds: REFERENCE_STABLE_MIN_SECONDS, recommendedMaxSeconds: 15 }];
        }
        locked = await lockReference(config, {
          projectId, roleId, wav, transcript: item.transcript, description: item.description,
          seed: item.seed, source: item.source === 'upload' ? 'upload' : 'design',
          durationMs: item.durationMs, f0Hz: item.f0Hz, libraryVoiceId: item.id,
        });
      } else {
        const takeId = request.body?.takeId;
        if (!takeId) throw new ReferenceError('需要 JSON { takeId }、{ libraryVoiceId } 或 multipart { file, transcript }', { code: 'REFERENCE_INPUT_REQUIRED', rule: 'body' });
        const take = await findTake(projectId, roleId, takeId);
        const { wav, durationMs } = await transcodeToMonoWav(await readFile(take.file), { enforceDuration: false });
        if (Number.isFinite(durationMs) && durationMs > 0 && durationMs < REFERENCE_STABLE_MIN_SECONDS * 1000) {
          warnings = [{ code: 'REFERENCE_SHORT', message: `参考音频 ${(durationMs / 1000).toFixed(1)} 秒，短于稳定克隆建议的 ${REFERENCE_STABLE_MIN_SECONDS} 秒，声纹可能漂移`, durationMs, recommendedMinSeconds: REFERENCE_STABLE_MIN_SECONDS, recommendedMaxSeconds: 15 }];
        }
        locked = await lockReference(config, { projectId, roleId, wav, transcript: take.transcript, description: take.description, seed: take.take.seed, source: 'design', durationMs });
      }
      let { reference } = locked;
      const { unchanged } = locked;
      if (!Number.isFinite(reference.f0Hz)) {
        const f0Hz = await extractVoicePitchFromFile(referenceFilePath(reference.audioHash), { cacheKey: `ref:${reference.audioHash}` }).catch(() => null);
        if (Number.isFinite(f0Hz)) reference = setReferencePitch(projectId, roleId, reference.referenceId, f0Hz) || reference;
      }
      response.status(unchanged ? 200 : 201).json({ referenceId: reference.referenceId, audioHash: reference.audioHash, source: reference.source, version: reference.version, breezeVoiceId: reference.breezeVoiceId, audioUrl: reference.audioUrl, transcript: reference.transcript, durationMs: reference.durationMs ?? null, f0Hz: reference.f0Hz ?? null, unchanged, warnings });
    } catch (error) { sendError(response, error, next); }
  });

  // 解除锁定：把当前参考音归档进历史版本，保留磁盘文件。
  app.delete(`${ROLE_BASE}/voice-reference`, async (request, response, next) => {
    try {
      const outcome = await unlockReference(request.params.projectId, request.params.roleId);
      response.json(outcome);
    } catch (error) { sendError(response, error, next); }
  });

  // 历史参考音版本列表（只读）。
  app.get(`${ROLE_BASE}/voice-reference/history`, (request, response, next) => {
    try {
      response.json(listReferenceHistory(request.params.projectId, request.params.roleId));
    } catch (error) { sendError(response, error, next); }
  });

  // 换回历史版本：重新注册到 Breeze 并设为当前参考音。
  app.post(`${ROLE_BASE}/voice-reference/relock`, async (request, response, next) => {
    try {
      const config = await readConfig();
      const { reference, unchanged, history } = await relockReference(config, {
        projectId: request.params.projectId,
        roleId: request.params.roleId,
        referenceId: request.body?.referenceId,
      });
      response.json({
        referenceId: reference.referenceId, audioHash: reference.audioHash, source: reference.source,
        version: reference.version, breezeVoiceId: reference.breezeVoiceId, audioUrl: reference.audioUrl,
        transcript: reference.transcript, durationMs: reference.durationMs ?? null, f0Hz: reference.f0Hz ?? null,
        unchanged, history, warnings: [],
      });
    } catch (error) { sendError(response, error, next); }
  });

  // 影响范围（只读、不生成）：换了参考音之后，这个角色哪些已生成的台词需要重新生成。
  app.get(`${ROLE_BASE}/voice-reference/impact`, async (request, response, next) => {
    try {
      const { project } = requireProjectRole(request.params.projectId, request.params.roleId);
      const config = await readConfig();
      response.json(referenceImpact(config, project, request.params.roleId));
    } catch (error) { sendError(response, error, next); }
  });

  // 本地 / OpenAI 兼容自动转写（ASR）：上传参考录音后自动识别逐字原话。
  app.post(`${ROLE_BASE}/voice-reference/transcribe`, receiveMultipart, async (request, response, next) => {
    try {
      const { projectId, roleId } = request.params;
      requireProjectRole(projectId, roleId);
      if (!request.is('multipart/form-data')) {
        throw new ReferenceError('自动转写需要 multipart/form-data 上传录音文件', { status: 400, code: 'REFERENCE_BAD_FORM', rule: 'form' });
      }
      const form = await parseMultipart(request);
      const file = form.get('file');
      validateUploadFile(file);
      const language = String(form.get('language') ?? '').trim();
      const rawBuffer = Buffer.from(await file.arrayBuffer());
      const { wav, durationMs } = await transcodeForAsr(rawBuffer);
      const warnings = Number.isFinite(durationMs) && durationMs > 0 && durationMs < REFERENCE_RECOMMENDED_MIN_SECONDS * 1000
        ? [{
          code: 'REFERENCE_SHORT',
          message: `参考音频 ${(durationMs / 1000).toFixed(1)} 秒，短于推荐的 ${REFERENCE_RECOMMENDED_MIN_SECONDS}–${REFERENCE_MAX_SECONDS} 秒`,
          durationMs,
          recommendedMinSeconds: REFERENCE_RECOMMENDED_MIN_SECONDS,
          recommendedMaxSeconds: REFERENCE_MAX_SECONDS,
        }]
        : [];
      const config = await readConfig();
      const result = await transcribeAudio(config, {
        wavBuffer: wav,
        filename: file.name || 'reference.wav',
        language: language || config.asrLanguage || 'zh',
        maxChars: TRANSCRIPT_MAX_CHARS,
      });
      response.json({
        transcript: result.transcript,
        language: result.language,
        durationMs,
        engine: result.engine,
        model: result.model,
        latencyMs: result.latencyMs,
        truncated: result.truncated,
        warnings,
      });
    } catch (error) { sendError(response, error, next); }
  });
}

