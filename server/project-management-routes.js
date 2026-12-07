// 作品管理中心、磁盘统计清理、成片历史、分集编排与单场可控重拆路由。
import { randomUUID } from 'node:crypto';
import { readConfig } from './config-store.js';
import { sendError } from './breeze-routes.js';
import {
  getProject,
  listPersistentTasks,
  restoreProject,
  updateProject,
} from './database.js';
import {
  cleanupStorage,
  deleteExportFile,
  getStorageSummary,
  listExportsWithFiles,
} from './storage-manager.js';
import { enqueueNovelAnalysis } from './task-manager.js';
import { annotateStaleness } from './voice-references.js';
import { autoGroupEpisodes, normalizeEpisodes } from '../shared/episodes.mjs';

const ACTIVE = new Set(['queued', 'running']);
const MAX_SCENE_TEXT_CHARS = 2_000_000;

const httpError = (status, code, message) => Object.assign(new Error(message), { status, code });

function ensureNotOneClickRunning(projectId, action = '编辑') {
  const active = listPersistentTasks(projectId, 100).some((task) => task.kind === 'one-click' && ACTIVE.has(task.status));
  if (active) throw httpError(409, 'ONE_CLICK_RUNNING', `一键成片运行中，完成后可${action}`);
}

function sceneFallbackText(scene) {
  return (scene?.lines || [])
    .map((line) => {
      const text = String(line.text || '').trim();
      if (!text) return '';
      if (line.type === 'dialogue') {
        if (!line.speaker || line.speakerId === 'narrator' || line.speaker === '旁白') return text;
        return `${line.speaker}：「${text}」`;
      }
      return `[${line.label || line.type}] ${text}`;
    })
    .filter(Boolean)
    .join('\n');
}

export function registerProjectManagementRoutes(app) {
  // 轻量更新作品元数据（重命名 / 题材分类），不回传整棵 state。
  app.patch('/api/projects/:projectId', async (request, response, next) => {
    try {
      const project = getProject(request.params.projectId);
      if (!project) throw httpError(404, 'PROJECT_NOT_FOUND', '项目不存在');
      ensureNotOneClickRunning(project.id, '修改作品信息');
      const body = request.body || {};
      const patch = {};
      if (body.name !== undefined) {
        const name = String(body.name || '').trim().slice(0, 80);
        if (!name) throw httpError(400, 'PROJECT_INVALID', '作品名称不能为空');
        patch.name = name;
      }
      if (body.genre !== undefined) {
        patch.genre = String(body.genre || '').trim().slice(0, 40);
      }
      const saved = Object.keys(patch).length ? updateProject(project.id, patch) : project;
      response.json(annotateStaleness(await readConfig(), saved));
    } catch (error) { sendError(response, error, next); }
  });

  // 恢复已归档作品。
  app.post('/api/projects/:projectId/restore', async (request, response, next) => {
    try {
      const restored = restoreProject(request.params.projectId);
      response.json(annotateStaleness(await readConfig(), restored));
    } catch (error) { sendError(response, error, next); }
  });

  // 成片导出历史（单个作品 / 全局全部作品）。
  app.get('/api/projects/:projectId/exports', async (request, response, next) => {
    try {
      const project = getProject(request.params.projectId);
      if (!project) throw httpError(404, 'PROJECT_NOT_FOUND', '项目不存在');
      response.json({ exports: await listExportsWithFiles({ projectId: project.id }) });
    } catch (error) { sendError(response, error, next); }
  });

  app.get('/api/exports', async (_request, response, next) => {
    try {
      response.json({ exports: await listExportsWithFiles() });
    } catch (error) { sendError(response, error, next); }
  });

  app.delete('/api/projects/:projectId/exports/:exportId', async (request, response, next) => {
    try {
      const project = getProject(request.params.projectId);
      if (!project) throw httpError(404, 'PROJECT_NOT_FOUND', '项目不存在');
      const result = await deleteExportFile({ projectId: project.id, exportId: request.params.exportId });
      response.json(result);
    } catch (error) { sendError(response, error, next); }
  });

  // 磁盘占用统计与一键安全清理。
  app.get('/api/storage/summary', async (_request, response, next) => {
    try {
      response.json(await getStorageSummary());
    } catch (error) { sendError(response, error, next); }
  });

  app.post('/api/storage/cleanup', async (request, response, next) => {
    try {
      const body = request.body || {};
      const result = await cleanupStorage({
        clearUnreferencedCache: body.clearUnreferencedCache !== false,
        clearPreviews: body.clearPreviews !== false,
        clearOrphanMedia: body.clearOrphanMedia !== false,
        clearExports: body.clearExports === true,
      });
      response.json(result);
    } catch (error) { sendError(response, error, next); }
  });

  // 分集编排：手动保存分集列表。
  app.put('/api/projects/:projectId/episodes', async (request, response, next) => {
    try {
      const project = getProject(request.params.projectId);
      if (!project) throw httpError(404, 'PROJECT_NOT_FOUND', '项目不存在');
      ensureNotOneClickRunning(project.id, '调整分集');
      const body = request.body || {};
      if (!Array.isArray(body.episodes)) throw httpError(400, 'EPISODE_INVALID', '分集列表必须是数组');
      const episodes = normalizeEpisodes(body.episodes, project.state.scenes || []);
      const saved = updateProject(project.id, { state: { ...project.state, episodes }, trustedAudio: true });
      response.json({ episodes: saved.state.episodes, project: annotateStaleness(await readConfig(), saved) });
    } catch (error) { sendError(response, error, next); }
  });

  // 自动分集：支持按章节（by-chapter）、按场数（by-count）、按字数（by-chars）。
  app.post('/api/projects/:projectId/episodes/auto-group', async (request, response, next) => {
    try {
      const project = getProject(request.params.projectId);
      if (!project) throw httpError(404, 'PROJECT_NOT_FOUND', '项目不存在');
      ensureNotOneClickRunning(project.id, '自动分集');
      const body = request.body || {};
      const scenes = project.state.scenes || [];
      if (!scenes.length) throw httpError(400, 'EPISODE_INVALID', '当前作品还没有场景，无法分集');
      const episodes = autoGroupEpisodes(scenes, {
        mode: body.mode || 'by-chapter',
        scenesPerEpisode: body.scenesPerEpisode,
        targetCharsPerEpisode: body.targetCharsPerEpisode,
        idFactory: () => `ep-${randomUUID().slice(0, 8)}`,
      });
      const saved = updateProject(project.id, { state: { ...project.state, episodes }, trustedAudio: true });
      response.json({ episodes: saved.state.episodes, project: annotateStaleness(await readConfig(), saved) });
    } catch (error) { sendError(response, error, next); }
  });

  // 单场可控重拆：原地替换指定场景，完整保留全部角色已锁定参考音与其他场景音频。
  app.post('/api/projects/:projectId/scenes/:sceneId/reanalyze', async (request, response, next) => {
    try {
      const project = getProject(request.params.projectId);
      if (!project) throw httpError(404, 'PROJECT_NOT_FOUND', '项目不存在');
      const scene = (project.state.scenes || []).find((item) => item.id === request.params.sceneId);
      if (!scene) throw httpError(404, 'SCENE_NOT_FOUND', '场景不存在');
      ensureNotOneClickRunning(project.id, '重拆场景');
      const body = request.body || {};
      const text = typeof body.text === 'string' && body.text.trim() ? body.text : sceneFallbackText(scene);
      if (!text.trim()) throw httpError(400, 'SCENE_TEXT_EMPTY', '请提供要重拆的场景正文');
      if (text.length > MAX_SCENE_TEXT_CHARS) throw httpError(400, 'SCENE_TEXT_TOO_LONG', '重拆文本超过 200 万字符上限');
      const task = enqueueNovelAnalysis({
        projectId: project.id,
        text,
        filename: project.sourceFilename || 'scene.txt',
        name: project.name,
        appendScenes: true,
        replaceSceneIds: [scene.id],
        chapterTitle: typeof body.title === 'string' ? body.title : (scene.sourceChapterTitle || ''),
      });
      response.status(202).json({ taskId: task.id, task, sceneId: scene.id });
    } catch (error) { sendError(response, error, next); }
  });
}
