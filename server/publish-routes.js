// 成品分发与展示路由（路线 5）：
// - GET  /api/projects/:projectId/subtitles    即时生成/下载同步字幕（.srt / .lrc / .vtt 或预览 JSON）
// - POST /api/projects/:projectId/cover        上传自定义作品封面（PNG / JPG / WebP，≤ 10MB）
// - DELETE /api/projects/:projectId/cover      重置为自动生成的主题封面
// - POST /api/projects/:projectId/export-m4b   入队带章节标记与内置封面的 M4B 有声书导出
// - POST /api/projects/:projectId/export-video 入队带封面 + 动态波形 + 同步字幕的 MP4 视频成片导出
import { createHash } from 'node:crypto';
import express from 'express';
import { VIDEO_ASPECTS } from '../shared/publish-presets.mjs';
import { readConfig } from './config-store.js';
import { getProject, listPersistentTasks, updateProject } from './database.js';
import { sendError } from './breeze-routes.js';
import { buildExportBaseName, resolveProjectTimeline, saveProjectCover } from './media-store.js';
import { buildLrc, buildSrt, buildVtt, extractSubtitleCues } from './subtitles.js';
import { enqueueM4bExport, enqueueVideoExport } from './task-manager.js';
import { annotateStaleness } from './voice-references.js';

const ACTIVE = new Set(['queued', 'running']);
const MAX_COVER_BYTES = 10 * 1024 * 1024;
const VALID_SUBTITLE_FORMATS = new Set(['srt', 'lrc', 'vtt']);
const VALID_ASPECTS = new Set(VIDEO_ASPECTS.map((item) => item.id));

const httpError = (status, code, message) => Object.assign(new Error(message), { status, code });

function ensureNotOneClickRunning(projectId, action = '编辑') {
  const active = listPersistentTasks(projectId, 100).some((task) => task.kind === 'one-click' && ACTIVE.has(task.status));
  if (active) throw httpError(409, 'ONE_CLICK_RUNNING', `一键成片运行中，完成后可${action}`);
}

function detectImageType(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 12) return null;
  // PNG: 89 50 4E 47 0D 0A 1A 0A
  if (buffer[0] === 0x89 && buffer[1] === 0x50 && buffer[2] === 0x4e && buffer[3] === 0x47) {
    return { ext: 'png', mime: 'image/png' };
  }
  // JPEG: FF D8 FF
  if (buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) {
    return { ext: 'jpg', mime: 'image/jpeg' };
  }
  // WEBP: RIFF....WEBP
  if (buffer.subarray(0, 4).toString('ascii') === 'RIFF' && buffer.subarray(8, 12).toString('ascii') === 'WEBP') {
    return { ext: 'webp', mime: 'image/webp' };
  }
  return null;
}

function validateScopeSelection(project, { episodeId = '', sceneId = '', sceneIds = null } = {}) {
  if (sceneId) {
    const scene = (project.state.scenes || []).find((item) => item.id === sceneId);
    if (!scene) throw httpError(404, 'SCENE_NOT_FOUND', '场景不存在');
    return;
  }
  if (episodeId) {
    const episode = (project.state.episodes || []).find((item) => item.id === episodeId);
    if (!episode) throw httpError(404, 'EPISODE_NOT_FOUND', '分集不存在');
    if (!episode.sceneIds?.length) throw httpError(400, 'EPISODE_EMPTY', '该分集还没有分配场景');
    return;
  }
  if (Array.isArray(sceneIds) && sceneIds.length) {
    const known = new Set((project.state.scenes || []).map((scene) => scene.id));
    if (!sceneIds.some((id) => known.has(id))) throw httpError(400, 'SCENE_NOT_FOUND', '所选场景不存在');
  }
}

export function registerPublishRoutes(app) {
  // 即时同步字幕导出/预览（不触发混音渲染，毫秒级响应）
  app.get('/api/projects/:projectId/subtitles', async (request, response, next) => {
    try {
      const project = getProject(request.params.projectId);
      if (!project) throw httpError(404, 'PROJECT_NOT_FOUND', '项目不存在');
      const format = String(request.query.format || 'srt').toLowerCase();
      if (!VALID_SUBTITLE_FORMATS.has(format)) {
        throw httpError(400, 'SUBTITLE_FORMAT_INVALID', `不支持的字幕格式：${format}（仅支持 srt / lrc / vtt）`);
      }
      const episodeId = typeof request.query.episodeId === 'string' ? request.query.episodeId.trim() : '';
      const sceneId = typeof request.query.sceneId === 'string' ? request.query.sceneId.trim() : '';
      const includeSpeaker = request.query.includeSpeaker !== '0' && request.query.includeSpeaker !== 'false';
      const preview = request.query.preview === '1' || request.query.preview === 'true';

      const timeline = await resolveProjectTimeline(project, { episodeId, sceneId });
      const cues = extractSubtitleCues(project, timeline);
      const publish = project.state?.publishSettings || {};
      const title = timeline.episodeTitle
        ? `${project.name} · ${timeline.episodeTitle}`
        : timeline.sceneTitle
          ? `${project.name} · ${timeline.sceneTitle}`
          : project.name;
      const content = format === 'lrc'
        ? buildLrc(cues, { title, artist: publish.author || '声场', album: project.name, includeSpeaker })
        : format === 'vtt'
          ? buildVtt(cues, { includeSpeaker })
          : buildSrt(cues, { includeSpeaker });

      const episode = episodeId ? (project.state.episodes || []).find((item) => item.id === episodeId) : null;
      const scene = sceneId ? (project.state.scenes || []).find((item) => item.id === sceneId) : null;
      const baseName = buildExportBaseName(project, { episode, scene, scope: scene ? 'scene' : episode ? 'episode' : 'full' });
      const filename = `${baseName}.${format}`;

      if (preview) {
        return response.json({
          projectId: project.id,
          format,
          filename,
          title,
          durationMs: timeline.durationMs,
          cueCount: cues.length,
          chapterCount: (timeline.scenes || []).length,
          chapters: (timeline.scenes || []).map((item) => ({ sceneId: item.sceneId, title: item.title, startMs: item.startMs, endMs: item.endMs })),
          cues: cues.slice(0, 120),
          content,
        });
      }

      const mime = format === 'vtt'
        ? 'text/vtt; charset=utf-8'
        : format === 'lrc'
          ? 'text/plain; charset=utf-8'
          : 'application/x-subrip; charset=utf-8';
      response.setHeader('Content-Type', mime);
      response.setHeader('Content-Disposition', `attachment; filename*=UTF-8''${encodeURIComponent(filename)}`);
      response.send(content);
    } catch (error) { sendError(response, error, next); }
  });

  // 上传自定义作品封面（PNG / JPG / WebP，≤ 10MB）
  const receiveCover = express.raw({ type: ['image/*', 'application/octet-stream'], limit: MAX_COVER_BYTES + 1024 });
  app.post('/api/projects/:projectId/cover', (request, response, next) => {
    receiveCover(request, response, (err) => {
      if (err) {
        if (err.type === 'entity.too.large') return sendError(response, httpError(413, 'COVER_TOO_LARGE', '封面图片不能超过 10MB'), next);
        return sendError(response, httpError(400, 'COVER_INVALID', err.message || '封面读取失败'), next);
      }
      next();
    });
  }, async (request, response, next) => {
    try {
      const project = getProject(request.params.projectId);
      if (!project) throw httpError(404, 'PROJECT_NOT_FOUND', '项目不存在');
      ensureNotOneClickRunning(project.id, '更换封面');
      const buffer = request.body;
      if (!Buffer.isBuffer(buffer) || !buffer.length) throw httpError(400, 'COVER_INVALID', '没有收到封面图片数据');
      if (buffer.length > MAX_COVER_BYTES) throw httpError(413, 'COVER_TOO_LARGE', '封面图片不能超过 10MB');
      const detected = detectImageType(buffer);
      if (!detected) throw httpError(415, 'COVER_INVALID', '仅支持 PNG、JPEG 或 WebP 格式的封面图片');

      const hash = createHash('sha256').update(buffer).digest('hex').slice(0, 12);
      const saved = await saveProjectCover(project.id, hash, detected.ext, buffer);
      const originalName = decodeURIComponent(request.header('X-File-Name') || `cover.${detected.ext}`).slice(0, 80);
      const cover = {
        url: saved.url,
        mime: detected.mime,
        name: originalName,
        sizeBytes: buffer.length,
        updatedAt: Date.now(),
      };
      const updated = updateProject(project.id, { trustedAudio: true, state: { ...project.state, cover } });
      response.json({ cover, project: annotateStaleness(await readConfig(), updated) });
    } catch (error) { sendError(response, error, next); }
  });

  // 移除自定义封面（恢复自动生成的主题封面）
  app.delete('/api/projects/:projectId/cover', async (request, response, next) => {
    try {
      const project = getProject(request.params.projectId);
      if (!project) throw httpError(404, 'PROJECT_NOT_FOUND', '项目不存在');
      ensureNotOneClickRunning(project.id, '移除封面');
      const nextState = { ...project.state };
      delete nextState.cover;
      const updated = updateProject(project.id, { trustedAudio: true, state: nextState });
      response.json({ ok: true, project: annotateStaleness(await readConfig(), updated) });
    } catch (error) { sendError(response, error, next); }
  });

  // 入队带章节标记与内置封面的 M4B 有声书导出
  app.post('/api/projects/:projectId/export-m4b', (request, response, next) => {
    try {
      const project = getProject(request.params.projectId);
      if (!project) throw httpError(404, 'PROJECT_NOT_FOUND', '项目不存在');
      const body = request.body || {};
      const episodeId = typeof body.episodeId === 'string' && body.episodeId.trim() ? body.episodeId.trim() : '';
      const sceneId = typeof body.sceneId === 'string' && body.sceneId.trim() ? body.sceneId.trim() : '';
      const sceneIds = Array.isArray(body.sceneIds) && body.sceneIds.length ? body.sceneIds.map(String) : null;
      validateScopeSelection(project, { episodeId, sceneId, sceneIds });
      const task = enqueueM4bExport({
        projectId: project.id,
        episodeId,
        sceneId,
        sceneIds,
        author: typeof body.author === 'string' ? body.author : '',
        coverTheme: typeof body.coverTheme === 'string' ? body.coverTheme : '',
        includeSpeaker: body.includeSpeaker,
      });
      response.status(202).json(task);
    } catch (error) { sendError(response, error, next); }
  });

  // 入队封面 + 动态波形 + 同步字幕 MP4 视频成片导出
  app.post('/api/projects/:projectId/export-video', (request, response, next) => {
    try {
      const project = getProject(request.params.projectId);
      if (!project) throw httpError(404, 'PROJECT_NOT_FOUND', '项目不存在');
      const body = request.body || {};
      const episodeId = typeof body.episodeId === 'string' && body.episodeId.trim() ? body.episodeId.trim() : '';
      const sceneId = typeof body.sceneId === 'string' && body.sceneId.trim() ? body.sceneId.trim() : '';
      const sceneIds = Array.isArray(body.sceneIds) && body.sceneIds.length ? body.sceneIds.map(String) : null;
      validateScopeSelection(project, { episodeId, sceneId, sceneIds });
      const aspect = typeof body.aspect === 'string' && body.aspect.trim() ? body.aspect.trim() : '';
      if (aspect && !VALID_ASPECTS.has(aspect)) {
        throw httpError(400, 'VIDEO_ASPECT_INVALID', `不支持的视频画幅：${aspect}（仅支持 landscape / portrait / square）`);
      }
      const task = enqueueVideoExport({
        projectId: project.id,
        episodeId,
        sceneId,
        sceneIds,
        aspect,
        coverTheme: typeof body.coverTheme === 'string' ? body.coverTheme : '',
        author: typeof body.author === 'string' ? body.author : '',
        burnSubtitles: body.burnSubtitles,
        includeSpeaker: body.includeSpeaker,
        showWaveform: body.showWaveform,
      });
      response.status(202).json(task);
    } catch (error) { sendError(response, error, next); }
  });
}
