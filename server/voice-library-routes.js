// 跨作品个人声优库路由（/api/voice-library）。
// 复用 MEDIA_DIR/ref-<audioHash>.wav 内容寻址存储：从项目角色入库零拷贝、不重复占磁盘；
// 删除库条目时仅当所有作品（含归档）与声优库均不再引用该文件时才清理磁盘文件。
import { access, mkdir, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import express from 'express';
import {
  createVoiceLibraryItem, deleteVoiceLibraryItem, getVoiceLibraryItem,
  isVoiceFileReferenced, listVoiceLibrary, updateVoiceLibraryItem,
} from './database.js';
import { runtimePaths } from './media-store.js';
import { sendError } from './breeze-routes.js';
import { extractVoicePitchFromFile } from './voice-drift.js';
import {
  REFERENCE_MAX_BYTES, ReferenceError, referenceFilePath, referenceFileUrl,
  referenceFingerprint, requireProjectRole, transcodeToMonoWav, validateTranscript,
  validateUploadFile,
} from './voice-references.js';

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

function parseTagsInput(raw) {
  if (Array.isArray(raw)) return raw;
  if (typeof raw === 'string') return raw.split(/[,，、\s]+/).map((item) => item.trim()).filter(Boolean);
  return [];
}

export function registerVoiceLibraryRoutes(app) {
  app.get('/api/voice-library', (_request, response, next) => {
    try { response.json({ voices: listVoiceLibrary() }); } catch (error) { next(error); }
  });

  app.post('/api/voice-library', receiveMultipart, async (request, response, next) => {
    try {
      if (request.is('multipart/form-data')) {
        const form = await parseMultipart(request);
        const transcript = validateTranscript(form.get('transcript'));
        const file = form.get('file');
        validateUploadFile(file);
        const { wav, durationMs, warnings } = await transcodeToMonoWav(Buffer.from(await file.arrayBuffer()));
        const audioHash = referenceFingerprint(wav, transcript);
        const target = referenceFilePath(audioHash);
        try { await access(target); } catch { await mkdir(runtimePaths.MEDIA_DIR, { recursive: true }); await writeFile(target, wav); }
        const f0Hz = await extractVoicePitchFromFile(target, { cacheKey: `ref:${audioHash}` }).catch(() => null);
        const voice = createVoiceLibraryItem({
          name: String(form.get('name') || '').trim() || '上传声优',
          audioHash,
          audioUrl: referenceFileUrl(audioHash),
          transcript,
          description: String(form.get('description') || ''),
          gender: String(form.get('gender') || '未知'),
          age: String(form.get('age') || '未知'),
          tags: parseTagsInput(form.get('tags')),
          source: 'upload',
          seed: null,
          durationMs,
          f0Hz,
          isDefaultNarrator: String(form.get('isDefaultNarrator') || '') === 'true',
        });
        return response.status(201).json({ voice, warnings });
      }

      const body = request.body || {};
      const projectId = String(body.projectId || '').trim();
      const roleId = String(body.roleId || '').trim();
      if (!projectId || !roleId) throw new ReferenceError('需要提供 projectId 与 roleId，或上传音频文件', { status: 400, code: 'LIBRARY_VOICE_INVALID' });
      const { project, role } = requireProjectRole(projectId, roleId);
      const ref = project.state.voiceReferences?.[roleId];
      if (!ref?.audioHash) throw new ReferenceError('该角色还没有锁定参考音，请先锁定再存入声优库', { status: 404, code: 'REFERENCE_NOT_FOUND' });
      const file = referenceFilePath(ref.audioHash);
      try { await access(file); } catch {
        throw new ReferenceError(`角色参考音频文件丢失（${ref.audioUrl}），无法存入声优库`, { status: 409, code: 'REFERENCE_FILE_MISSING' });
      }
      const f0Hz = Number.isFinite(ref.f0Hz) ? ref.f0Hz : await extractVoicePitchFromFile(file, { cacheKey: `ref:${ref.audioHash}` }).catch(() => null);
      const voice = createVoiceLibraryItem({
        name: String(body.name || '').trim() || role.name || roleId,
        audioHash: ref.audioHash,
        audioUrl: ref.audioUrl || referenceFileUrl(ref.audioHash),
        transcript: ref.transcript,
        description: body.description !== undefined ? String(body.description) : (ref.description || role.voiceDescription || role.description || ''),
        gender: body.gender !== undefined ? body.gender : (role.gender || '未知'),
        age: body.age !== undefined ? body.age : (role.age || '未知'),
        tags: body.tags !== undefined ? parseTagsInput(body.tags) : [],
        source: ref.source === 'upload' ? 'upload' : 'design',
        seed: Number.isSafeInteger(ref.seed) ? ref.seed : null,
        durationMs: Number.isFinite(ref.durationMs) ? ref.durationMs : null,
        f0Hz,
        isDefaultNarrator: Boolean(body.isDefaultNarrator),
      });
      response.status(201).json({ voice, warnings: [] });
    } catch (error) { sendError(response, error, next); }
  });

  app.patch('/api/voice-library/:voiceId', (request, response, next) => {
    try {
      const existing = getVoiceLibraryItem(request.params.voiceId);
      if (!existing) throw new ReferenceError('声优库中找不到该条目', { status: 404, code: 'LIBRARY_VOICE_NOT_FOUND' });
      const body = request.body || {};
      const voice = updateVoiceLibraryItem(existing.id, {
        ...(body.name !== undefined ? { name: body.name } : {}),
        ...(body.description !== undefined ? { description: body.description } : {}),
        ...(body.gender !== undefined ? { gender: body.gender } : {}),
        ...(body.age !== undefined ? { age: body.age } : {}),
        ...(body.tags !== undefined ? { tags: parseTagsInput(body.tags) } : {}),
        ...(body.isDefaultNarrator !== undefined ? { isDefaultNarrator: Boolean(body.isDefaultNarrator) } : {}),
      });
      response.json({ voice });
    } catch (error) { sendError(response, error, next); }
  });

  app.delete('/api/voice-library/:voiceId', async (request, response, next) => {
    try {
      const deleted = deleteVoiceLibraryItem(request.params.voiceId);
      if (!deleted) throw new ReferenceError('声优库中找不到该条目', { status: 404, code: 'LIBRARY_VOICE_NOT_FOUND' });
      const filename = path.basename(deleted.audioUrl || '');
      if (filename && !isVoiceFileReferenced(filename)) {
        await unlink(path.join(runtimePaths.MEDIA_DIR, filename)).catch(() => {});
      }
      response.json({ ok: true, id: deleted.id });
    } catch (error) { sendError(response, error, next); }
  });
}
