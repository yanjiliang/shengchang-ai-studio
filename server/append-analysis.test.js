import test from 'node:test';
import assert from 'node:assert/strict';
import { mergeAppendedAnalysis, preserveVoicesOnReplace, replaceChapterScenes } from './append-analysis.js';

const previous = {
  characters: [
    { id: 'narrator', name: '旁白', role: '叙事者' },
    { id: 'tangseng', name: '唐僧', role: '师父', gender: '男', genderSource: 'user' },
    { id: 'old-only', name: '旧角色', role: '路人' },
  ],
};

test('追加导入：按姓名复用旧角色 id，保留未出场角色，旁白固定 narrator', () => {
  const merged = mergeAppendedAnalysis(previous, {
    characters: [
      { id: 'llm-tangseng', name: '唐僧', role: '取经人', gender: '男' },
      { id: 'llm-wukong', name: '孙悟空', role: '徒弟' },
    ],
    scenes: [{
      title: '第一章',
      lines: [
        { type: 'dialogue', speaker: '唐僧', speakerId: 'llm-tangseng', text: '走吧。' },
        { type: 'dialogue', speaker: '孙悟空', speakerId: 'llm-wukong', text: '好。' },
        { type: 'dialogue', speaker: '旁白', speakerId: 'narrator', text: '山门。' },
      ],
    }],
  });
  assert.deepEqual(merged.characters.map((character) => character.id), ['narrator', 'tangseng', 'old-only', 'llm-wukong']);
  assert.equal(merged.characters.find((character) => character.id === 'tangseng').role, '取经人');
  assert.equal(merged.characters.find((character) => character.id === 'tangseng').genderSource, 'user');
  assert.equal(merged.scenes[0].lines[0].speakerId, 'tangseng');
  assert.equal(merged.scenes[0].lines[1].speakerId, 'llm-wukong');
  assert.equal(merged.scenes[0].lines[2].speakerId, 'narrator');
});

test('追加导入：用姓名当 id 也能映射到已有角色', () => {
  const merged = mergeAppendedAnalysis(
    { characters: [{ id: 'tangseng', name: '唐僧' }] },
    {
      characters: [{ id: '唐僧', name: '唐僧' }],
      scenes: [{ lines: [{ type: 'dialogue', speaker: '唐僧', speakerId: '唐僧', text: '走。' }] }],
    },
  );
  assert.equal(merged.characters.length, 1);
  assert.equal(merged.characters[0].id, 'tangseng');
  assert.equal(merged.scenes[0].lines[0].speakerId, 'tangseng');
});

test('preserveVoicesOnReplace：全篇替换时保留已有角色 ID 与已锁定参考音色', () => {
  const previousState = {
    characters: [
      { id: 'narrator', name: '旁白', role: '叙事者' },
      { id: 'char-chen', name: '陈平安', role: '主角', gender: '男', genderSource: 'user' },
      { id: 'char-locked-offscreen', name: '齐静春', role: '先生', gender: '男' },
      { id: 'char-temp', name: '路人甲', role: '配角' },
    ],
    voiceReferences: {
      'char-chen': { referenceId: 'ref-chen', breezeVoiceId: 'v-chen' },
      'char-locked-offscreen': { referenceId: 'ref-qi', breezeVoiceId: 'v-qi' },
    },
    voiceMap: {},
  };
  const replaced = preserveVoicesOnReplace(previousState, {
    characters: [
      { id: 'llm-new-chen', name: '陈平安', role: '少年' },
      { id: 'llm-song', name: '宋集薪', role: '少年' },
    ],
    scenes: [{
      id: 's-new', title: '新场',
      lines: [
        { id: 'l1', type: 'dialogue', speaker: '陈平安', speakerId: 'llm-new-chen', text: '走。' },
        { id: 'l2', type: 'dialogue', speaker: '宋集薪', speakerId: 'llm-song', text: '嗯。' },
      ],
    }],
  });
  assert.equal(replaced.scenes[0].lines[0].speakerId, 'char-chen', '应按姓名映射回旧角色 ID，确保 voiceReferences 不失联');
  assert.equal(replaced.scenes[0].lines[1].speakerId, 'llm-song');
  assert.ok(replaced.characters.some((c) => c.id === 'char-locked-offscreen'), '已锁定参考音的旧角色应保留');
  assert.ok(!replaced.characters.some((c) => c.id === 'char-temp'), '未出场且未锁音色的临时旧角色可清理');
});

test('replaceChapterScenes：原地替换单章场景、保持顺序、保留音色与其他章音频并更新分集', () => {
  const state = {
    characters: [
      { id: 'narrator', name: '旁白' },
      { id: 'hero', name: '陈平安', gender: '男', genderSource: 'user' },
    ],
    voiceReferences: { hero: { referenceId: 'ref-hero', breezeVoiceId: 'v-hero' } },
    voiceMap: { hero: 'v-hero' },
    lineTakes: { 'l-ch1': { takes: [{ takeId: 't1' }] }, 'l-ch2': { takes: [{ takeId: 't2' }] } },
    scenes: [
      {
        id: 's-ch0', number: '01', title: '序章 · 开端', sourceBookId: 'b1', sourceChapterIndex: 0, sourceChapterTitle: '序章',
        lines: [{ id: 'l-ch0', type: 'dialogue', speaker: '旁白', speakerId: 'narrator', text: '序言', audioUrl: '/media/ch0.wav' }],
      },
      {
        id: 's-ch1-a', number: '02', title: '第一章 · 旧场甲', sourceBookId: 'b1', sourceChapterIndex: 1, sourceChapterTitle: '第一章',
        lines: [{ id: 'l-ch1', type: 'dialogue', speaker: '陈平安', speakerId: 'hero', text: '旧句' }],
      },
      {
        id: 's-ch2', number: '03', title: '第二章 · 后章', sourceBookId: 'b1', sourceChapterIndex: 2, sourceChapterTitle: '第二章',
        lines: [{ id: 'l-ch2', type: 'dialogue', speaker: '陈平安', speakerId: 'hero', text: '保留句', audioUrl: '/media/ch2.wav' }],
      },
    ],
    episodes: [
      { id: 'ep1', number: 1, title: '第 1 集', sceneIds: ['s-ch0', 's-ch1-a'] },
      { id: 'ep2', number: 2, title: '第 2 集', sceneIds: ['s-ch2'] },
    ],
  };

  const result = replaceChapterScenes(state, {
    characters: [{ id: 'llm-hero', name: '陈平安', role: '主角' }],
    scenes: [
      { id: 's-new-1', title: '新场一', lines: [{ id: 'ln1', type: 'dialogue', speaker: '陈平安', speakerId: 'llm-hero', text: '重拆一' }] },
      { id: 's-new-2', title: '新场二', lines: [{ id: 'ln2', type: 'dialogue', speaker: '旁白', speakerId: 'narrator', text: '重拆二' }] },
    ],
    breakdown: 'llm',
  }, { bookId: 'b1', chapterIndex: 1, chapterTitle: '第一章' });

  assert.deepEqual(result.replacedSceneIds, ['s-ch1-a']);
  assert.deepEqual(result.state.scenes.map((s) => s.id), ['s-ch0', 's-new-1', 's-new-2', 's-ch2']);
  assert.deepEqual(result.state.scenes.map((s) => s.number), ['01', '02', '03', '04']);
  assert.equal(result.state.scenes[1].sourceChapterIndex, 1);
  assert.equal(result.state.scenes[1].lines[0].speakerId, 'hero', '新台词复用旧角色 ID');
  assert.equal(result.state.voiceReferences.hero.referenceId, 'ref-hero', '参考音锁定完整保留');
  assert.equal(result.state.scenes[0].lines[0].audioUrl, '/media/ch0.wav', '其他章节音频不受影响');
  assert.equal(result.state.scenes[3].lines[0].audioUrl, '/media/ch2.wav', '后续章节音频不受影响');
  assert.deepEqual(result.state.episodes[0].sceneIds, ['s-ch0', 's-new-1', 's-new-2'], '分集内的旧场景 ID 自动替换为新场景');
  assert.deepEqual(result.state.episodes[1].sceneIds, ['s-ch2']);
  assert.equal(result.state.lineTakes['l-ch1'], undefined, '被替换旧台词的孤立 lineTakes 被清理');
  assert.ok(result.state.lineTakes['l-ch2'], '保留章节的 lineTakes 保留');
});
