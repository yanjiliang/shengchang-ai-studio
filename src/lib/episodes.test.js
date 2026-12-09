import assert from 'node:assert/strict';
import test from 'node:test';
import {
  autoGroupEpisodes,
  episodeStats,
  normalizeEpisodes,
  remapEpisodesAfterSceneReplacement,
  unassignedScenes,
} from '../../shared/episodes.mjs';

const mkScene = (id, title, { bookId, chapterIndex, chapterTitle, lines = [] } = {}) => ({
  id,
  title,
  ...(bookId ? { sourceBookId: bookId, sourceChapterIndex: chapterIndex, sourceChapterTitle: chapterTitle } : {}),
  lines,
});

test('normalizeEpisodes：过滤已删场景、去重归属并重编号', () => {
  const scenes = [mkScene('s1', '一'), mkScene('s2', '二'), mkScene('s3', '三')];
  const episodes = normalizeEpisodes([
    { id: 'e1', title: '第一集', sceneIds: ['s1', 's-gone', 's2'] },
    { id: 'e2', title: '', sceneIds: ['s2', 's3'] },
  ], scenes);
  assert.equal(episodes.length, 2);
  assert.deepEqual(episodes[0].sceneIds, ['s1', 's2']);
  assert.equal(episodes[0].number, 1);
  assert.deepEqual(episodes[1].sceneIds, ['s3']);
  assert.equal(episodes[1].number, 2);
  assert.equal(episodes[1].title, '第 2 集');
});

test('unassignedScenes：找出未归入任何分集的场景', () => {
  const scenes = [mkScene('s1', '一'), mkScene('s2', '二'), mkScene('s3', '三')];
  const episodes = [{ id: 'e1', title: '第 1 集', sceneIds: ['s1', 's3'] }];
  assert.deepEqual(unassignedScenes(scenes, episodes).map((s) => s.id), ['s2']);
});

test('autoGroupEpisodes：按来源章节自动分集（同章多场景合并为同集）', () => {
  const scenes = [
    mkScene('s1', '第一章 · 山门', { bookId: 'b1', chapterIndex: 0, chapterTitle: '第一章 惊蛰' }),
    mkScene('s2', '第一章 · 泥瓶巷', { bookId: 'b1', chapterIndex: 0, chapterTitle: '第一章 惊蛰' }),
    mkScene('s3', '第二章 · 窑火', { bookId: 'b1', chapterIndex: 1, chapterTitle: '第二章 窑火' }),
  ];
  const episodes = autoGroupEpisodes(scenes, { mode: 'by-chapter', idFactory: (i) => `ep-${i + 1}` });
  assert.equal(episodes.length, 2);
  assert.deepEqual(episodes[0].sceneIds, ['s1', 's2']);
  assert.equal(episodes[0].title, '第 1 集 · 第一章 惊蛰');
  assert.deepEqual(episodes[1].sceneIds, ['s3']);
  assert.equal(episodes[1].title, '第 2 集 · 第二章 窑火');
});

test('autoGroupEpisodes：无章节来源时按标题前缀分组，再无则按场数切集', () => {
  const byPrefix = autoGroupEpisodes([
    mkScene('s1', '第一回 · 开头'),
    mkScene('s2', '第一回 · 高潮'),
    mkScene('s3', '第二回 · 尾声'),
  ], { mode: 'by-chapter', idFactory: (i) => `ep-${i + 1}` });
  assert.equal(byPrefix.length, 2);
  assert.deepEqual(byPrefix[0].sceneIds, ['s1', 's2']);

  const plain = autoGroupEpisodes([
    mkScene('s1', '山门'),
    mkScene('s2', '雨夜'),
    mkScene('s3', '渡口'),
    mkScene('s4', '破庙'),
  ], { mode: 'by-chapter', scenesPerEpisode: 2, idFactory: (i) => `ep-${i + 1}` });
  assert.equal(plain.length, 2);
  assert.deepEqual(plain[0].sceneIds, ['s1', 's2']);
  assert.deepEqual(plain[1].sceneIds, ['s3', 's4']);
});

test('autoGroupEpisodes：按字数装箱尽量保持整章不拆分', () => {
  const makeLines = (len) => [{ id: 'l', type: 'dialogue', text: '字'.repeat(len) }];
  const scenes = [
    mkScene('s1', '一', { bookId: 'b1', chapterIndex: 0, chapterTitle: '第一章', lines: makeLines(400) }),
    mkScene('s2', '二', { bookId: 'b1', chapterIndex: 0, chapterTitle: '第一章', lines: makeLines(400) }),
    mkScene('s3', '三', { bookId: 'b1', chapterIndex: 1, chapterTitle: '第二章', lines: makeLines(500) }),
  ];
  const episodes = autoGroupEpisodes(scenes, { mode: 'by-chars', targetCharsPerEpisode: 1000, idFactory: (i) => `ep-${i + 1}` });
  assert.equal(episodes.length, 2);
  assert.deepEqual(episodes[0].sceneIds, ['s1', 's2']);
  assert.deepEqual(episodes[1].sceneIds, ['s3']);
});

test('remapEpisodesAfterSceneReplacement：原地替换旧章节场景并保留分集顺序', () => {
  const nextScenes = [mkScene('s1', '一'), mkScene('n1', '新二甲'), mkScene('n2', '新二乙'), mkScene('s4', '四')];
  const episodes = [
    { id: 'e1', number: 1, title: '第 1 集', sceneIds: ['s1', 's2', 's3', 's4'] },
  ];
  const updated = remapEpisodesAfterSceneReplacement(episodes, ['s2', 's3'], ['n1', 'n2'], nextScenes);
  assert.deepEqual(updated[0].sceneIds, ['s1', 'n1', 'n2', 's4']);
});

test('episodeStats：准确统计对白、配音、过期与媒体时长', () => {
  const scenes = [
    mkScene('s1', '一', {
      lines: [
        { id: 'l1', type: 'dialogue', text: '你好', audioUrl: '/media/a.wav' },
        { id: 'l2', type: 'dialogue', text: '世界', audioUrl: '/media/b.wav', stale: true },
        { id: 'l3', type: 'dialogue', text: '待配' },
        { id: 'l4', type: 'sfx', text: '雷声' },
      ],
    }),
  ];
  const stats = episodeStats({ id: 'e1', sceneIds: ['s1'] }, scenes, { scenes: [{ sceneId: 's1', durationMs: 8500 }] });
  assert.equal(stats.sceneCount, 1);
  assert.equal(stats.voicedSceneCount, 1);
  assert.equal(stats.dialogueCount, 3);
  assert.equal(stats.voicedCount, 2);
  assert.equal(stats.missingCount, 1);
  assert.equal(stats.staleCount, 1);
  assert.equal(stats.durationMs, 8500);
});
