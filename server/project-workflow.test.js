// 路线 2（长篇制作工作流）服务端端到端集成测试：
// - 作品管理中心：重命名、归档、恢复、彻底删除（含活跃任务保护）、成片导出历史查询与删除
// - 磁盘占用统计与安全清理：保护在用/归档作品和声优库，安全回收未引用缓存、孤立媒体、预混临时文件，任务运行中拒绝清理
// - 单章与单场可控重拆：原地替换场景、保留已锁定角色音色、兼容默认 409 防重导保护
// - 分集管理与分集导出：自动分集、分集导出前检查、分集时间轴、分集 MP3 导出与独立来源清单
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';
import { toneWav } from './test-support/mock-breeze.js';

const scratch = mkdtempSync(path.join(tmpdir(), 'shengchang-workflow-test-'));
process.env.HOME = scratch;
process.env.SHENGCHANG_RUNTIME_DIR = path.join(scratch, 'runtime');

const { writeConfig } = await import('./config-store.js');
const {
  archiveProject, cacheAudio, createPersistentTask, createProject, createVoiceLibraryItem,
  deleteProjectPermanently, getBookImport, getPersistentTask, getProject, listProjects,
  updatePersistentTask, updateProject,
} = await import('./database.js');
const { ensureRuntime, exportProjectTimeline, probeFfmpeg, runtimePaths, safeId } = await import('./media-store.js');
const { registerBookImportRoutes } = await import('./book-import-routes.js');
const { registerProductionRoutes } = await import('./production-routes.js');
const { registerProjectManagementRoutes } = await import('./project-management-routes.js');
const { sendError } = await import('./breeze-routes.js');
const { cleanupStorage, getStorageSummary, purgeProjectExportFiles } = await import('./storage-manager.js');
const { enqueueProjectExport } = await import('./task-manager.js');
const express = (await import('express')).default;

const hasFfmpeg = await probeFfmpeg();
const needsFfmpeg = { skip: hasFfmpeg ? false : '需要 ffmpeg/ffprobe' };

let appServer;
let base;
let fakeLlmServer;
let llmCallCount = 0;

const req = async (route, { method = 'GET', body } = {}) => {
  const response = await fetch(`${base}${route}`, {
    method,
    headers: body !== undefined ? { 'Content-Type': 'application/json' } : {},
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const payload = await response.json().catch(() => ({}));
  return { status: response.status, payload };
};

async function waitTask(taskId) {
  for (let i = 0; i < 80; i += 1) {
    const task = getPersistentTask(taskId);
    if (task && ['completed', 'failed', 'cancelled'].includes(task.status)) return task;
    await new Promise((resolve) => setTimeout(resolve, 40));
  }
  return getPersistentTask(taskId);
}

before(async () => {
  await ensureRuntime();
  // 本地模拟文本模型（OpenAI chat/completions），返回随调用递增的剧本分镜，方便验证重拆替换。
  fakeLlmServer = http.createServer((request, response) => {
    let raw = '';
    request.on('data', (chunk) => { raw += chunk.toString(); });
    request.on('end', () => {
      llmCallCount += 1;
      const body = JSON.parse(raw || '{}');
      const userPrompt = String(body.messages?.find((m) => m.role === 'user')?.content || '');
      const isStage2 = userPrompt.includes('逐句导演') || userPrompt.includes('director') || userPrompt.includes('scene_lines') || userPrompt.includes('情绪');
      const marker = `版本${llmCallCount}`;
      const content = isStage2
        ? JSON.stringify({
            lines: [
              { type: 'dialogue', speaker: '旁白', text: `重拆旁白 ${marker}`, emotion: '平静', intensity: 30, pace: 95, distance: '近讲' },
              { type: 'dialogue', speaker: '陈平安', text: `重拆台词 ${marker}`, emotion: '笃定', intensity: 50, pace: 100, distance: '近讲' },
            ],
          })
        : JSON.stringify({
            name: '长篇测试',
            genre: '仙侠',
            characters: [
              { id: 'narrator', name: '旁白', role: '叙事者', gender: '男', age: '中年', description: '沉稳叙事' },
              { id: `llm-chen-${llmCallCount}`, name: '陈平安', role: '主角', gender: '男', age: '少年', description: '倔强清朗' },
            ],
            scenes: [{
              title: `新场景 ${marker}`,
              location: '泥瓶巷',
              mood: '微凉',
              lines: [
                { type: 'dialogue', speaker: '旁白', speakerId: 'narrator', text: `重拆旁白 ${marker}`, emotion: '平静', intensity: 30, pace: 95, distance: '近讲' },
                { type: 'dialogue', speaker: '陈平安', speakerId: `llm-chen-${llmCallCount}`, text: `重拆台词 ${marker}`, emotion: '笃定', intensity: 50, pace: 100, distance: '近讲' },
              ],
            }],
          });
      response.writeHead(200, { 'Content-Type': 'application/json' });
      response.end(JSON.stringify({ choices: [{ message: { content } }] }));
    });
  });
  await new Promise((resolve) => fakeLlmServer.listen(0, '127.0.0.1', resolve));
  const llmPort = fakeLlmServer.address().port;
  await writeConfig({
    provider: 'demo',
    llmEndpoint: `http://127.0.0.1:${llmPort}/v1`,
    llmModel: 'mock-director',
    llmApiKey: '',
    llmTimeoutMs: 15000,
    targetLufs: -16,
  });

  const app = express();
  app.use(express.json());
  app.get('/api/projects', (request, response) => {
    const includeArchived = request.query.includeArchived === '1' || request.query.includeArchived === 'true';
    response.json({ projects: listProjects({ includeArchived }) });
  });
  app.delete('/api/projects/:projectId', async (request, response, next) => {
    try {
      const permanent = request.query.permanent === '1' || request.query.permanent === 'true';
      if (permanent) {
        deleteProjectPermanently(request.params.projectId);
        const purged = await purgeProjectExportFiles(request.params.projectId);
        return response.json({ ok: true, permanent: true, deletedExportFiles: purged.deleted });
      }
      archiveProject(request.params.projectId);
      response.json({ ok: true, permanent: false });
    } catch (error) { sendError(response, error, next); }
  });
  app.post('/api/projects/:projectId/export-episode', (request, response, next) => {
    try {
      const project = getProject(request.params.projectId);
      if (!project) return sendError(response, Object.assign(new Error('项目不存在'), { status: 404, code: 'PROJECT_NOT_FOUND' }), next);
      const body = request.body || {};
      const episodeId = typeof body.episodeId === 'string' && body.episodeId.trim() ? body.episodeId.trim() : '';
      if (episodeId) {
        const ep = (project.state.episodes || []).find((item) => item.id === episodeId);
        if (!ep) return sendError(response, Object.assign(new Error('分集不存在'), { status: 404, code: 'EPISODE_NOT_FOUND' }), next);
        if (!ep.sceneIds?.length) return sendError(response, Object.assign(new Error('该分集还没有分配场景'), { status: 400, code: 'EPISODE_EMPTY' }), next);
      }
      response.status(202).json(enqueueProjectExport({ projectId: project.id, episodeId }));
    } catch (error) { sendError(response, error, next); }
  });
  registerBookImportRoutes(app);
  registerProductionRoutes(app);
  registerProjectManagementRoutes(app);
  app.use((error, _req, res, _next) => res.status(error.status || 400).json({ error: error.message, code: error.code || '' }));
  appServer = await new Promise((resolve) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
  base = `http://127.0.0.1:${appServer.address().port}`;
});

after(async () => {
  await new Promise((resolve) => appServer?.close(resolve));
  await new Promise((resolve) => fakeLlmServer?.close(resolve));
  rmSync(scratch, { recursive: true, force: true });
});

describe('模块 1：作品管理中心（重命名 / 归档恢复 / 彻底删除）', () => {
  test('重命名 → 归档 → includeArchived 可见 → 恢复 → 有活跃任务拦截彻底删除 → 彻底删除并清导出文件', async () => {
    const project = createProject({ name: '初始名', genre: '悬疑' });
    const renamed = await req(`/api/projects/${project.id}`, { method: 'PATCH', body: { name: '剑来 · 第一卷', genre: '仙侠' } });
    assert.equal(renamed.status, 200);
    assert.equal(renamed.payload.name, '剑来 · 第一卷');
    assert.equal(renamed.payload.genre, '仙侠');

    const emptyName = await req(`/api/projects/${project.id}`, { method: 'PATCH', body: { name: '   ' } });
    assert.equal(emptyName.status, 400);
    assert.equal(emptyName.payload.code, 'PROJECT_INVALID');

    // 归档后默认列表隐藏，includeArchived=1 可见
    const archived = await req(`/api/projects/${project.id}`, { method: 'DELETE' });
    assert.equal(archived.status, 200);
    assert.equal(archived.payload.permanent, false);
    const activeOnly = await req('/api/projects');
    assert.equal(activeOnly.payload.projects.some((p) => p.id === project.id), false);
    const withArchived = await req('/api/projects?includeArchived=1');
    const archivedItem = withArchived.payload.projects.find((p) => p.id === project.id);
    assert.equal(archivedItem?.archived, true);

    // 恢复后回到活跃列表
    const restored = await req(`/api/projects/${project.id}/restore`, { method: 'POST' });
    assert.equal(restored.status, 200);
    assert.equal(restored.payload.archived, false);

    // 活跃任务存在时禁止彻底删除（409）
    const activeTask = createPersistentTask({ kind: 'export-project', projectId: project.id, payload: {} });
    updatePersistentTask(activeTask.id, { status: 'running' });
    const blocked = await req(`/api/projects/${project.id}?permanent=1`, { method: 'DELETE' });
    assert.equal(blocked.status, 409);
    assert.equal(blocked.payload.code, 'PROJECT_HAS_ACTIVE_TASKS');
    updatePersistentTask(activeTask.id, { status: 'cancelled', completedAt: Date.now() });

    // 准备一个该作品的导出文件，验证彻底删除会顺带清理
    const exportFile = path.join(runtimePaths.EXPORT_DIR, `${safeId(project.id)}-test.mp3`);
    writeFileSync(exportFile, Buffer.from('fake-mp3'));
    const purged = await req(`/api/projects/${project.id}?permanent=1`, { method: 'DELETE' });
    assert.equal(purged.status, 200);
    assert.equal(purged.payload.permanent, true);
    assert.equal(purged.payload.deletedExportFiles, 1);
    assert.equal(getProject(project.id), null);
    assert.equal(existsSync(exportFile), false);
  });
});

describe('模块 2：磁盘占用统计与一键安全清理', () => {
  test('保护在用/归档作品、声优库与内置素材；安全回收未引用缓存、孤立媒体与预混临时文件', async () => {
    const activeMedia = path.join(runtimePaths.MEDIA_DIR, 'active-line.wav');
    const archivedMedia = path.join(runtimePaths.MEDIA_DIR, 'archived-line.wav');
    const libRef = path.join(runtimePaths.MEDIA_DIR, `ref-${'b'.repeat(64)}.wav`);
    const builtinClip = path.join(runtimePaths.MEDIA_DIR, 'builtin-rain.mp3');
    const unrefCache = path.join(runtimePaths.MEDIA_DIR, 'dead-cache-hash.wav');
    const orphanFile = path.join(runtimePaths.MEDIA_DIR, 'orphan-leftover.wav');
    const previewFile = path.join(runtimePaths.EXPORT_DIR, 'p1-s1-场一-预混.mp3');

    writeFileSync(activeMedia, Buffer.alloc(1024, 1));
    writeFileSync(archivedMedia, Buffer.alloc(1024, 2));
    writeFileSync(libRef, Buffer.alloc(1024, 3));
    writeFileSync(builtinClip, Buffer.alloc(512, 4));
    writeFileSync(unrefCache, Buffer.alloc(2048, 5));
    writeFileSync(orphanFile, Buffer.alloc(2048, 6));
    writeFileSync(previewFile, Buffer.alloc(1024, 7));

    const pActive = createProject({
      name: '活跃作品',
      state: { scenes: [{ id: 'sa', title: '场', lines: [{ id: 'la', type: 'dialogue', speakerId: 'narrator', text: 'A', audioUrl: '/media/active-line.wav' }] }] },
    });
    const pArchived = createProject({
      name: '归档作品',
      state: { scenes: [{ id: 'sb', title: '场', lines: [{ id: 'lb', type: 'dialogue', speakerId: 'narrator', text: 'B', audioUrl: '/media/archived-line.wav' }] }] },
    });
    archiveProject(pArchived.id);
    createVoiceLibraryItem({ name: '固定旁白', audioHash: 'b'.repeat(64), audioUrl: `/media/ref-${'b'.repeat(64)}.wav`, transcript: '参考文本' });
    cacheAudio({ contentHash: 'dead-cache-hash', url: '/media/dead-cache-hash.wav', mime: 'audio/wav', provider: 'demo', model: '', voiceId: 'v1' });

    const beforeSummary = await getStorageSummary();
    assert.ok(beforeSummary.reclaimableBytes >= 2048 + 2048 + 1024);
    assert.ok(beforeSummary.voiceReferenceBytes >= 1024);
    assert.ok(beforeSummary.builtinBytes >= 512);

    // 任务进行中必须拒绝清理（409）
    const runningTask = createPersistentTask({ kind: 'scene', projectId: pActive.id, payload: {} });
    updatePersistentTask(runningTask.id, { status: 'running' });
    const blockedCleanup = await req('/api/storage/cleanup', { method: 'POST', body: {} });
    assert.equal(blockedCleanup.status, 409);
    assert.equal(blockedCleanup.payload.code, 'CLEANUP_BLOCKED_BY_ACTIVE_TASK');
    updatePersistentTask(runningTask.id, { status: 'completed', completedAt: Date.now() });

    const cleaned = await cleanupStorage({ clearUnreferencedCache: true, clearPreviews: true, clearOrphanMedia: true });
    assert.ok(cleaned.freedBytes >= 2048 + 2048 + 1024);
    assert.equal(existsSync(activeMedia), true, '在用作品音频不得删除');
    assert.equal(existsSync(archivedMedia), true, '已归档作品音频不得删除');
    assert.equal(existsSync(libRef), true, '声优库音频不得删除');
    assert.equal(existsSync(builtinClip), true, '内置 CC0 素材不得删除');
    assert.equal(existsSync(unrefCache), false, '未引用缓存应被清理');
    assert.equal(existsSync(orphanFile), false, '孤立媒体应被清理');
    assert.equal(existsSync(previewFile), false, '预混临时文件应被清理');
  });
});

describe('模块 3：单章与单场可控重拆（保留已锁定角色音色）', () => {
  test('逐章导入后：默认重导仍 409，调用 reanalyze 原地替换本章并保留锁定参考音与分集', async () => {
    const project = createProject({
      name: '重拆长篇',
      state: {
        characters: [
          { id: 'narrator', name: '旁白', role: '叙事者' },
          { id: 'chen-locked', name: '陈平安', role: '主角', gender: '男', genderSource: 'user' },
        ],
        voiceReferences: {
          'chen-locked': { referenceId: 'ref-chen-1', audioHash: 'c'.repeat(64), audioUrl: `/media/ref-${'c'.repeat(64)}.wav`, breezeVoiceId: 'chen-locked-cccccccc', transcript: '测试。', source: 'design', version: 1 },
        },
        scenes: [],
      },
    });
    const savedBook = await req(`/api/projects/${project.id}/book-imports`, {
      method: 'POST',
      body: {
        filename: 'jianlai.txt',
        format: 'txt',
        chapters: [
          { title: '第一章 惊蛰', text: '第一章 惊蛰\n泥瓶巷里下起细雨。' },
          { title: '第二章 窑火', text: '第二章 窑火\n窑洞灯火通明。' },
        ],
      },
    });
    assert.equal(savedBook.status, 201);
    const bookId = savedBook.payload.book.id;

    // 依次导入第 0 章与第 1 章
    const imp0 = await req(`/api/book-imports/${bookId}/chapters/0/import`, { method: 'POST', body: { appendScenes: false } });
    assert.equal(imp0.status, 202);
    assert.equal((await waitTask(imp0.payload.taskId)).status, 'completed');

    const imp1 = await req(`/api/book-imports/${bookId}/chapters/1/import`, { method: 'POST', body: { appendScenes: true } });
    assert.equal(imp1.status, 202);
    assert.equal((await waitTask(imp1.payload.taskId)).status, 'completed');

    // 先自动按章分集，并给第 1 章打上音频用于验证不被波及
    const autoEp = await req(`/api/projects/${project.id}/episodes/auto-group`, { method: 'POST', body: { mode: 'by-chapter' } });
    assert.equal(autoEp.status, 200);
    assert.equal(autoEp.payload.episodes.length, 2);

    const beforeReanalyze = getProject(project.id);
    const ch0OldSceneId = beforeReanalyze.state.scenes[0].id;
    const ch1SceneId = beforeReanalyze.state.scenes[1].id;
    updateProject(project.id, {
      trustedAudio: true,
      state: {
        ...beforeReanalyze.state,
        scenes: beforeReanalyze.state.scenes.map((scene) => scene.id === ch1SceneId
          ? { ...scene, lines: scene.lines.map((line) => ({ ...line, audioUrl: '/media/keep-ch1.wav' })) }
          : scene),
      },
    });

    // 默认不带 reanalyze 依然 409 防误触
    const dup = await req(`/api/book-imports/${bookId}/chapters/0/import`, { method: 'POST', body: {} });
    assert.equal(dup.status, 409);
    assert.equal(dup.payload.code, 'BOOK_CHAPTER_ALREADY_IMPORTED');

    // 显式调用重拆本章：原地替换第 0 章，保留陈平安已锁参考音和第 1 章音频！
    const reanalyze = await req(`/api/book-imports/${bookId}/chapters/0/reanalyze`, { method: 'POST', body: {} });
    assert.equal(reanalyze.status, 202);
    const done = await waitTask(reanalyze.payload.taskId);
    assert.equal(done.status, 'completed');
    assert.equal(done.result.replaced, true);
    assert.equal(done.result.replacedSceneCount, 1);

    const after = getProject(project.id);
    assert.equal(after.state.scenes.length, 2);
    assert.notEqual(after.state.scenes[0].id, ch0OldSceneId, '第 0 章应为新拆出的场景');
    assert.equal(after.state.scenes[1].id, ch1SceneId, '第 1 章顺序和 ID 保持不变');
    assert.equal(after.state.scenes[1].lines[0].audioUrl, '/media/keep-ch1.wav', '第 1 章已有音频完好无损');
    assert.equal(after.state.voiceReferences['chen-locked'].referenceId, 'ref-chen-1', '已锁定参考音完好保留');
    const chenLine = after.state.scenes[0].lines.find((line) => line.speaker === '陈平安');
    assert.equal(chenLine.speakerId, 'chen-locked', '重拆出的新台词仍绑定原已锁定角色 ID');
    assert.deepEqual(after.state.episodes[0].sceneIds, [after.state.scenes[0].id], '第 1 集自动指向重拆后的新场景');
    assert.deepEqual(after.state.episodes[1].sceneIds, [ch1SceneId]);

    const bookAfter = getBookImport(bookId);
    assert.deepEqual(bookAfter.chapters[0].importedSceneIds, [after.state.scenes[0].id]);

    // 单场重拆接口也能原地替换第 1 章场景并保留音色
    const sceneRe = await req(`/api/projects/${project.id}/scenes/${ch1SceneId}/reanalyze`, {
      method: 'POST',
      body: { text: '陈平安推开窑门，热浪扑面而来。' },
    });
    assert.equal(sceneRe.status, 202);
    const sceneDone = await waitTask(sceneRe.payload.taskId);
    assert.equal(sceneDone.status, 'completed');
    const afterScene = getProject(project.id);
    assert.equal(afterScene.state.scenes.length, 2);
    assert.notEqual(afterScene.state.scenes[1].id, ch1SceneId);
    assert.equal(afterScene.state.episodes[1].sceneIds[0], afterScene.state.scenes[1].id);
  });
});

describe('模块 4：分集编排、分集导出与成片历史管理', () => {
  test('按集预检 / 时间轴 / 分集导出 MP3 → 记录进 project_exports → 支持查询与删除成片', needsFfmpeg, async () => {
    const aUrl = '/media/ep-a.wav';
    const bUrl = '/media/ep-b.wav';
    writeFileSync(path.join(runtimePaths.MEDIA_DIR, 'ep-a.wav'), toneWav(1.0, { frequency: 220 }));
    writeFileSync(path.join(runtimePaths.MEDIA_DIR, 'ep-b.wav'), toneWav(1.2, { frequency: 330 }));

    const project = createProject({
      name: '分集大戏',
      state: {
        characters: [{ id: 'narrator', name: '旁白' }],
        voiceMap: { narrator: 'demo_voice' },
        scenes: [
          { id: 's1', number: '01', title: '第一章 · 场一', sourceBookId: 'bk', sourceChapterIndex: 0, sourceChapterTitle: '第一章', lines: [{ id: 'l1', type: 'dialogue', speaker: '旁白', speakerId: 'narrator', text: '第一集台词。', audioUrl: aUrl }] },
          { id: 's2', number: '02', title: '第二章 · 场二', sourceBookId: 'bk', sourceChapterIndex: 1, sourceChapterTitle: '第二章', lines: [{ id: 'l2', type: 'dialogue', speaker: '旁白', speakerId: 'narrator', text: '第二集台词。', audioUrl: bUrl }, { id: 'l3', type: 'dialogue', speaker: '旁白', speakerId: 'narrator', text: '第二集待配句。' }] },
        ],
      },
    });

    const grouped = await req(`/api/projects/${project.id}/episodes/auto-group`, { method: 'POST', body: { mode: 'by-chapter' } });
    assert.equal(grouped.status, 200);
    const [ep1, ep2] = grouped.payload.episodes;
    assert.equal(ep1.sceneIds.length, 1);
    assert.equal(ep2.sceneIds.length, 1);

    // 分集导出前检查：ep1 全部配齐（missingAudioLineCount=0），ep2 缺 1 句！
    const pre1 = await req(`/api/projects/${project.id}/export-precheck?episodeId=${ep1.id}`);
    assert.equal(pre1.status, 200);
    assert.equal(pre1.payload.missingAudioLineCount, 0);
    assert.equal(pre1.payload.dialogueLineCount, 1);

    const pre2 = await req(`/api/projects/${project.id}/export-precheck?episodeId=${ep2.id}`);
    assert.equal(pre2.status, 200);
    assert.equal(pre2.payload.missingAudioLineCount, 1);
    assert.equal(pre2.payload.dialogueLineCount, 2);

    // 导出第 1 集（异步任务）
    const queued = await req(`/api/projects/${project.id}/export-episode`, { method: 'POST', body: { episodeId: ep1.id } });
    assert.equal(queued.status, 202);
    const exportedTask = await waitTask(queued.payload.id);
    assert.equal(exportedTask.status, 'completed', exportedTask.error);
    assert.equal(exportedTask.result.scope, 'episode');
    assert.equal(exportedTask.result.episodeId, ep1.id);
    assert.equal(exportedTask.result.sceneCount, 1);
    assert.ok(exportedTask.result.url.endsWith('.mp3'));
    assert.ok(exportedTask.result.attributionUrl);

    // 分集时间轴只含该集场景，并关联到该集的 lastExport
    const tl1 = await req(`/api/projects/${project.id}/timeline?episodeId=${ep1.id}`);
    assert.equal(tl1.status, 200);
    assert.equal(tl1.payload.scenes.length, 1);
    assert.equal(tl1.payload.scenes[0].sceneId, 's1');
    assert.equal(tl1.payload.lastExport?.url, exportedTask.result.url);

    // 成片历史列表包含刚才导出的第 1 集，且支持删除释放磁盘
    const exportsList = await req(`/api/projects/${project.id}/exports`);
    assert.equal(exportsList.status, 200);
    assert.equal(exportsList.payload.exports.length, 1);
    const record = exportsList.payload.exports[0];
    assert.equal(record.scope, 'episode');
    assert.equal(record.episodeId, ep1.id);
    assert.equal(record.fileExists, true);
    assert.ok(record.sizeBytes > 0);

    const del = await req(`/api/projects/${project.id}/exports/${record.id}`, { method: 'DELETE' });
    assert.equal(del.status, 200);
    assert.ok(del.payload.freedBytes > 0);
    assert.equal(existsSync(path.join(runtimePaths.EXPORT_DIR, record.filename)), false);
    const afterDel = await req(`/api/projects/${project.id}/exports`);
    assert.equal(afterDel.payload.exports.length, 0);
  });
});
