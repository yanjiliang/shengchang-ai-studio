// 声音一致性闭环（模块 B + 模块 C）：
// - 参考音解除锁定、版本历史查询与换回、浏览器保存不覆盖 voiceReferenceHistory
// - 角色合并（含 keepVoice 策略、narrator 保护、一键成片互斥）
// - 跨作品个人声优库（入库 / 编辑 / 默认旁白互斥 / 跨作品锁定 / 删除与文件保护 / 一键成片自动复用默认旁白）
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';
import { startMockBreeze, toneWav } from './test-support/mock-breeze.js';

const scratch = mkdtempSync(path.join(tmpdir(), 'shengchang-consistency-test-'));
process.env.HOME = scratch;
process.env.SHENGCHANG_RUNTIME_DIR = path.join(scratch, 'runtime');

const { writeConfig } = await import('./config-store.js');
const {
  createPersistentTask, createProject, getDefaultNarratorVoice, getPersistentTask,
  getProject, updatePersistentTask, updateProject,
} = await import('./database.js');
const { ensureRuntime, runtimePaths } = await import('./media-store.js');
const { registerBreezeRoutes } = await import('./breeze-routes.js');
const { registerProductionRoutes } = await import('./production-routes.js');
const { registerVoiceLibraryRoutes } = await import('./voice-library-routes.js');
const { forgetRegisteredVoices, lockReference, referenceFilePath } = await import('./voice-references.js');
const { runOneClickPipeline } = await import('./one-click.js');
const express = (await import('express')).default;

let mock;
let server;
let base;
let breezeConfig;

const req = async (route, { method = 'GET', body } = {}) => {
  const response = await fetch(`${base}${route}`, {
    method,
    headers: body !== undefined ? { 'Content-Type': 'application/json' } : {},
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const payload = await response.json().catch(() => ({}));
  return { status: response.status, payload };
};

before(async () => {
  await ensureRuntime();
  mock = await startMockBreeze();
  breezeConfig = { provider: 'breeze', breezeEndpoint: mock.endpoint, breezeTimeoutMs: 5000, audioFormat: 'wav', sampleRate: 24000 };
  await writeConfig(breezeConfig);
  const app = express();
  app.use(express.json());
  registerBreezeRoutes(app);
  registerProductionRoutes(app);
  registerVoiceLibraryRoutes(app);
  app.use((error, _req, res, _next) => res.status(error.status || 400).json({ error: error.message, code: error.code || '' }));
  server = await new Promise((resolve) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
  base = `http://127.0.0.1:${server.address().port}`;
});

after(async () => {
  await new Promise((resolve) => server?.close(resolve));
  await mock?.close();
  rmSync(scratch, { recursive: true, force: true });
});

describe('模块 B：参考音解锁、版本历史与回退', () => {
  test('锁定 v1 → 锁定 v2 自动归档 v1 → 解锁归档 v2 → relock 换回 v1；浏览器保存不抹历史', async () => {
    forgetRegisteredVoices();
    const project = createProject({
      name: '历史回退测试',
      state: {
        characters: [{ id: 'hero', name: '主角', gender: '男', age: '青年' }],
        scenes: [{ id: 's1', title: '场', lines: [{ id: 'l1', type: 'dialogue', speakerId: 'hero', speaker: '主角', text: '你好。' }] }],
      },
    });
    const wav1 = toneWav(5.2, { frequency: 220 });
    const wav2 = toneWav(5.5, { frequency: 330 });
    const r1 = await lockReference(breezeConfig, { projectId: project.id, roleId: 'hero', wav: wav1, transcript: '第一版参考音频文本。', source: 'design', durationMs: 5200 });
    const r2 = await lockReference(breezeConfig, { projectId: project.id, roleId: 'hero', wav: wav2, transcript: '第二版参考音频文本。', source: 'design', durationMs: 5500 });
    assert.equal(r1.reference.version, 1);
    assert.equal(r2.reference.version, 2);

    // 历史列表里应有 v1。
    const hist1 = await req(`/api/projects/${project.id}/roles/hero/voice-reference/history`);
    assert.equal(hist1.status, 200);
    assert.equal(hist1.payload.current.referenceId, r2.reference.referenceId);
    assert.equal(hist1.payload.history.length, 1);
    assert.equal(hist1.payload.history[0].referenceId, r1.reference.referenceId);

    // 浏览器普通保存不能覆盖服务端持有的 voiceReferenceHistory。
    const saved = getProject(project.id);
    const afterBrowser = updateProject(project.id, { state: { ...saved.state, voiceReferenceHistory: {} } });
    assert.equal(afterBrowser.state.voiceReferenceHistory.hero.length, 1);

    // 解除锁定：v2 进历史顶部，磁盘文件保留；再次解锁返回 404。
    const unlocked = await req(`/api/projects/${project.id}/roles/hero/voice-reference`, { method: 'DELETE' });
    assert.equal(unlocked.status, 200);
    assert.equal(unlocked.payload.unlocked, true);
    assert.equal(unlocked.payload.history.length, 2);
    assert.equal(unlocked.payload.history[0].referenceId, r2.reference.referenceId);
    assert.ok(existsSync(referenceFilePath(r2.reference.audioHash)), '解除锁定不得删除磁盘参考音频');
    const unlockAgain = await req(`/api/projects/${project.id}/roles/hero/voice-reference`, { method: 'DELETE' });
    assert.equal(unlockAgain.status, 404);
    assert.equal(unlockAgain.payload.code, 'REFERENCE_NOT_FOUND');

    // relock 换回 v1。
    const relocked = await req(`/api/projects/${project.id}/roles/hero/voice-reference/relock`, { method: 'POST', body: { referenceId: r1.reference.referenceId } });
    assert.equal(relocked.status, 200);
    assert.equal(relocked.payload.referenceId, r1.reference.referenceId);
    assert.equal(getProject(project.id).state.voiceReferences.hero.referenceId, r1.reference.referenceId);
    assert.ok(mock.state.voices.has(r1.reference.breezeVoiceId));

    // 不存在的历史 id → 404。
    const missing = await req(`/api/projects/${project.id}/roles/hero/voice-reference/relock`, { method: 'POST', body: { referenceId: 'nope' } });
    assert.equal(missing.status, 404);
    assert.equal(missing.payload.code, 'REFERENCE_HISTORY_NOT_FOUND');
  });
});

describe('模块 B：角色合并', () => {
  test('合并重复角色：迁台词、更新 scene.cast、清旧 voiceDrift、保留音频并支持 keepVoice=source', async () => {
    const project = createProject({
      name: '合并测试',
      state: {
        characters: [
          { id: 'narrator', name: '旁白', role: '叙事者' },
          { id: 'song', name: '宋集薪', role: '主角', gender: '男', age: '未知', description: '' },
          { id: 'brocade', name: '锦衣少年', role: '配角', gender: '男', age: '少年', description: '眉目骄矜的少年' },
        ],
        voiceMap: { song: 'v-song', brocade: 'v-brocade' },
        scenes: [{
          id: 's1', title: '泥瓶巷', cast: '旁白 / 宋集薪 / 锦衣少年',
          lines: [
            { id: 'l1', type: 'dialogue', speakerId: 'song', speaker: '宋集薪', text: '走吧。', audioUrl: '/media/l1.wav', audioHash: 'h1' },
            { id: 'l2', type: 'dialogue', speakerId: 'brocade', speaker: '锦衣少年', text: '哼，泥腿子。', audioUrl: '/media/l2.wav', audioHash: 'h2', voiceDrift: { score: 5.5, flagged: true }, driftAcknowledgedHash: 'h2' },
          ],
        }],
      },
    });
    const refBrocade = await lockReference(breezeConfig, { projectId: project.id, roleId: 'brocade', wav: toneWav(5.1, { frequency: 260 }), transcript: '锦衣少年参考音。', source: 'design', durationMs: 5100 });

    // 禁止合并旁白。
    const badNarrator = await req(`/api/projects/${project.id}/characters/merge`, { method: 'POST', body: { sourceRoleId: 'narrator', targetRoleId: 'song' } });
    assert.equal(badNarrator.status, 400);
    assert.equal(badNarrator.payload.code, 'CANNOT_MERGE_NARRATOR');

    // 一键成片运行中返回 409。
    const oc = createPersistentTask({ kind: 'one-click', projectId: project.id, payload: {} });
    const blocked = await req(`/api/projects/${project.id}/characters/merge`, { method: 'POST', body: { sourceRoleId: 'brocade', targetRoleId: 'song' } });
    assert.equal(blocked.status, 409);
    assert.equal(blocked.payload.code, 'ONE_CLICK_RUNNING');
    updatePersistentTask(oc.id, { status: 'completed' });

    // 正常合并且继承源角色音色。
    const merged = await req(`/api/projects/${project.id}/characters/merge`, { method: 'POST', body: { sourceRoleId: 'brocade', targetRoleId: 'song', keepVoice: 'source' } });
    assert.equal(merged.status, 200);
    assert.equal(merged.payload.mergedLineCount, 1);
    assert.equal(merged.payload.affectedSceneCount, 1);
    const after = getProject(project.id);
    assert.equal(after.state.characters.some((c) => c.id === 'brocade'), false);
    const song = after.state.characters.find((c) => c.id === 'song');
    assert.equal(song.age, '少年', '目标未知年龄应从源角色补全');
    assert.equal(song.description, '眉目骄矜的少年', '目标空白描述应从源角色补全');
    assert.equal(after.state.voiceReferences.song.referenceId, refBrocade.reference.referenceId);
    assert.equal(after.state.voiceReferences.brocade, undefined);
    assert.equal(after.state.voiceMap.song, 'v-brocade');
    assert.equal(after.state.voiceMap.brocade, undefined);
    const l2 = after.state.scenes[0].lines.find((line) => line.id === 'l2');
    assert.equal(l2.speakerId, 'song');
    assert.equal(l2.speaker, '宋集薪');
    assert.equal(l2.audioUrl, '/media/l2.wav', '迁移句音频保留');
    assert.equal(l2.voiceDrift, undefined, '迁移句旧 voiceDrift 已清空');
    assert.equal(l2.driftAcknowledgedHash, undefined);
    assert.equal(after.state.scenes[0].cast, '宋集薪');
  });
});

describe('模块 C：跨作品个人声优库与默认旁白联动', () => {
  test('从作品 A 入库 → 设为默认旁白 → 作品 B 直接选用锁定 → 一键成片自动复用默认旁白', async () => {
    const projectA = createProject({
      name: '作品A',
      state: {
        characters: [{ id: 'narrator', name: '旁白', gender: '男', age: '中年', voiceDescription: '沉稳说书男声' }],
        scenes: [{ id: 'sa', title: '场A', lines: [{ id: 'la', type: 'dialogue', speakerId: 'narrator', speaker: '旁白', text: '话说天下大势。' }] }],
      },
    });
    const lockedA = await lockReference(breezeConfig, { projectId: projectA.id, roleId: 'narrator', wav: toneWav(5.4, { frequency: 150 }), transcript: '话说天下大势，分久必合，合久必分。', description: '沉稳男旁白', source: 'design', durationMs: 5400 });

    // 入库并设为默认旁白。
    const saved = await req('/api/voice-library', {
      method: 'POST',
      body: { projectId: projectA.id, roleId: 'narrator', name: '金牌说书旁白', tags: ['旁白', '古风'], isDefaultNarrator: true },
    });
    assert.equal(saved.status, 201);
    const libVoice = saved.payload.voice;
    assert.equal(libVoice.name, '金牌说书旁白');
    assert.equal(libVoice.isDefaultNarrator, true);
    assert.deepEqual(libVoice.tags, ['旁白', '古风']);
    assert.equal(getDefaultNarratorVoice()?.id, libVoice.id);

    // 作品 B 直接用 libraryVoiceId 锁定给任意角色。
    const projectB = createProject({
      name: '作品B',
      state: {
        characters: [{ id: 'storyteller', name: '说书人' }],
        scenes: [{ id: 'sb', title: '场B', lines: [{ id: 'lb', type: 'dialogue', speakerId: 'storyteller', speaker: '说书人', text: '列位看官请听。' }] }],
      },
    });
    const lockedB = await req(`/api/projects/${projectB.id}/roles/storyteller/voice-reference`, {
      method: 'POST',
      body: { libraryVoiceId: libVoice.id },
    });
    assert.equal(lockedB.status, 201);
    assert.equal(lockedB.payload.audioHash, lockedA.reference.audioHash);

    // 作品 C 未锁定 narrator 与配角 → 一键成片自动复用默认旁白（不调 designVoice），其余角色仍走自动设计！
    const projectC = createProject({
      name: '作品C',
      state: {
        characters: [
          { id: 'narrator', name: '旁白', role: '叙事者' },
          { id: 'hero', name: '主角', role: '主角', voiceDescription: '清朗少年男声' },
        ],
        voiceReferences: {},
        scenes: [{
          id: 'sc', title: '场C',
          lines: [
            { id: 'lc1', type: 'dialogue', speakerId: 'narrator', speaker: '旁白', text: '夜幕低垂，长街无声。' },
            { id: 'lc2', type: 'dialogue', speakerId: 'hero', speaker: '主角', text: '我回来了。' },
          ],
        }],
      },
    });
    const task = createPersistentTask({ kind: 'one-click', projectId: projectC.id, payload: { completedStages: ['拆解'] } });
    const designedRoles = [];
    await runOneClickPipeline(task, breezeConfig, {
      preflight: async () => ({ reachable: true, status: 'ok' }),
      designVoice: async (_cfg, { roleId }) => {
        designedRoles.push(roleId);
        return { buffer: toneWav(5.0, { frequency: 210 }), mime: 'audio/wav', seed: 77 };
      },
      transcodeReference: async (buf) => ({ wav: buf, durationMs: 5000, warnings: [] }),
      runGeneration: async (_cfg, requests) => ({
        status: 'done', failures: [],
        results: requests.map((item) => ({ lineId: item.lineId, sceneId: item.sceneId, url: `/media/${item.lineId}.wav`, mime: 'audio/wav', text: item.text, synthesizedText: item.text, contentHash: `h-${item.lineId}`, voiceId: item.voiceId, engine: 'breeze', cached: false, createdAt: 1 })),
      }),
      inspectMedia: async () => ({ scenes: [], projectDurationMs: 0 }),
      checkDrift: async () => null,
      exportTimeline: async () => ({ url: '/media/exports/c.mp3', name: 'c.mp3', sceneCount: 1, durationMs: 3000 }),
    });
    assert.deepEqual(designedRoles, ['hero'], '旁白命中声优库默认旁白，不应调用 /voice_design');
    const afterC = getProject(projectC.id);
    assert.equal(afterC.state.voiceReferences.narrator.audioHash, libVoice.audioHash);
    assert.equal(afterC.state.voiceReferences.narrator.libraryVoiceId, libVoice.id);
    const finished = getPersistentTask(task.id);
    assert.ok(finished.result.attention.some((item) => item.includes('金牌说书旁白')));

    // PATCH 取消默认旁白并删除库条目：因作品 A/B/C 仍引用该 ref WAV，磁盘文件不被删除。
    const patched = await req(`/api/voice-library/${libVoice.id}`, { method: 'PATCH', body: { isDefaultNarrator: false, name: '旧旁白' } });
    assert.equal(patched.status, 200);
    assert.equal(patched.payload.voice.isDefaultNarrator, false);
    assert.equal(getDefaultNarratorVoice(), null);

    const deleted = await req(`/api/voice-library/${libVoice.id}`, { method: 'DELETE' });
    assert.equal(deleted.status, 200);
    assert.ok(existsSync(referenceFilePath(libVoice.audioHash)), '仍有作品引用该参考音，删除声优库条目不得误删磁盘文件');
  });
});
