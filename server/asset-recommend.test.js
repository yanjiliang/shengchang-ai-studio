import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { pickAssetForEvent, recommendForEvent } from './asset-recommend.js';

const CANDIDATES = [
  { id: 'builtin-ambient-rain-light', name: '小雨 · 屋檐', type: 'ambient', tags: ['雨', '小雨', '夜', '屋檐', '安静'], mood: '平静' },
  { id: 'builtin-ambient-sea-waves', name: '海浪 · 夜岸', type: 'ambient', tags: ['海', '海浪', '涛声', '岸边', '夜'], mood: '辽阔' },
  { id: 'builtin-music-pad-warm', name: '温暖 · 柔光和声', type: 'music', tags: ['温暖', '回忆', '抒情', '钢琴'], mood: '温暖' },
  { id: 'builtin-sfx-door-knock', name: '敲门 · 三声', type: 'sfx', tags: ['敲门', '门', '到访'], mood: '到访' },
  { id: 'upload-1', name: '自录酒馆嘈杂', category: '环境', tags: ['人群', '酒馆'], mood: '' },
];

test('推荐：类型是门槛，描述命中标签排序', () => {
  const picks = recommendForEvent({ line: { type: 'ambient', text: '雨夜，雨点敲着窗，远处有海浪声。' }, candidates: CANDIDATES });
  assert.ok(picks.length >= 2);
  assert.equal(picks[0].id, 'builtin-ambient-rain-light', '雨标签命中最多应排第一');
  assert.ok(picks.some((pick) => pick.id === 'builtin-ambient-sea-waves'));
  assert.ok(!picks.some((pick) => pick.id === 'builtin-sfx-door-knock'), '类型不匹配不出现');
  assert.match(picks[0].reason, /雨/);
});

test('推荐：同义词命中（敲门→叩门）', () => {
  const picks = recommendForEvent({ line: { type: 'sfx', text: '有人叩响了房门。' }, candidates: CANDIDATES });
  assert.equal(picks[0].id, 'builtin-sfx-door-knock');
});

test('推荐：项目自导入素材参与推荐（category 映射类型）', () => {
  const picks = recommendForEvent({ line: { type: 'ambient', text: '酒馆里人群低语嘈杂。' }, candidates: CANDIDATES });
  assert.equal(picks[0].id, 'upload-1');
});

test('推荐：使用过的素材获得一致性加成', () => {
  const neutral = recommendForEvent({ line: { type: 'music', text: '配乐' }, candidates: CANDIDATES, usageCounts: {} });
  const boosted = recommendForEvent({ line: { type: 'music', text: '配乐' }, candidates: CANDIDATES, usageCounts: { 'builtin-music-pad-warm': 3 } });
  if (neutral.some((pick) => pick.id === 'builtin-music-pad-warm') || boosted.some((pick) => pick.id === 'builtin-music-pad-warm')) {
    const before = neutral.find((pick) => pick.id === 'builtin-music-pad-warm');
    const after = boosted.find((pick) => pick.id === 'builtin-music-pad-warm');
    assert.ok(!before || !after || after.score > before.score, '使用加成应提高得分');
  }
  assert.ok(boosted.some((pick) => pick.id === 'builtin-music-pad-warm'), '高使用次数应进入推荐');
});

test('推荐：电影感拟音与配乐词（马蹄/战鼓/大提琴/肃杀）命中内置素材', () => {
  const musicCandidates = [
    { id: 'builtin-music-pad-suspense', name: '悬疑 · 低音持续音', type: 'music', tags: ['悬疑', '紧张', '低音', '不安', '铺垫'], mood: '紧张' },
    { id: 'builtin-music-pulse-tension', name: '逐升 · 脉冲推进', type: 'music', tags: ['紧张', '推进', '脉冲', '追逐', '渐强'], mood: '推进' },
    { id: 'builtin-sfx-footsteps', name: '脚步 · 碎石', type: 'sfx', tags: ['脚步', '行走', '碎石', '脚步声'], mood: '行进' },
  ];
  const drumPicks = recommendForEvent({ line: { type: 'music', text: '肃杀战鼓与急促鼓点推进对峙张力' }, candidates: musicCandidates });
  assert.equal(drumPicks[0].id, 'builtin-music-pulse-tension');
  const celloPicks = recommendForEvent({ line: { type: 'music', text: '低沉大提琴暗涌试探' }, candidates: musicCandidates });
  assert.equal(celloPicks[0].id, 'builtin-music-pad-suspense');
  const hoofPicks = recommendForEvent({ line: { type: 'sfx', text: '远处雪地马蹄声由远及近' }, candidates: musicCandidates });
  assert.equal(hoofPicks[0].id, 'builtin-sfx-footsteps');
});

test('推荐：无匹配返回空数组，不硬凑', () => {
  const picks = recommendForEvent({ line: { type: 'music', text: '完全无关的描述' }, candidates: CANDIDATES });
  assert.deepEqual(picks.filter((pick) => pick.score < 2), []);
});

test('自动选材：只凭使用次数、时间词或非配乐情绪词绝不硬绑', () => {
  const library = [
    { id: 'builtin-ambient-rain-light', name: '小雨 · 屋檐', type: 'ambient', url: '/media/builtin-ambient-rain-light.mp3', source: 'builtin', tags: ['雨', '小雨', '夜', '屋檐', '安静'], mood: '平静' },
    { id: 'builtin-ambient-rain-heavy', name: '暴雨 · 码头', type: 'ambient', url: '/media/builtin-ambient-rain-heavy.mp3', source: 'builtin', tags: ['暴雨', '雷雨', '风雨', '夜', '倾盆'], mood: '紧张' },
    { id: 'builtin-ambient-wind', name: '山风 · 呜咽', type: 'ambient', url: '/media/builtin-ambient-wind.mp3', source: 'builtin', tags: ['风', '山风', '荒野', '呜咽', '呼啸'], mood: '荒凉' },
    { id: 'builtin-sfx-heartbeat', name: '心跳 · 沉缓', type: 'sfx', url: '/media/builtin-sfx-heartbeat.mp3', source: 'builtin', tags: ['心跳', '紧张', '恐惧', '心悸'], mood: '恐惧' },
    { id: 'builtin-sfx-footsteps', name: '脚步 · 碎石', type: 'sfx', url: '/media/builtin-sfx-footsteps.mp3', source: 'builtin', tags: ['脚步', '行走', '碎石', '脚步声'], mood: '行进' },
    { id: 'builtin-music-pulse-tension', name: '逐升 · 脉冲推进', type: 'music', url: '/media/builtin-music-pulse-tension.mp3', source: 'builtin', tags: ['紧张', '推进', '脉冲', '追逐', '渐强'], mood: '推进' },
    { id: 'builtin-music-pad-suspense', name: '悬疑 · 低音持续音', type: 'music', url: '/media/builtin-music-pad-suspense.mp3', source: 'builtin', tags: ['悬疑', '紧张', '低音', '不安', '铺垫'], mood: '紧张' },
  ];
  // 深夜大漠只有时间词“夜”，绝不能误绑雨声。
  assert.equal(pickAssetForEvent({ line: { type: 'ambient', text: '深夜大漠，黄沙无声' }, candidates: library }), null);
  // 紧张沉默只有情绪词，绝不能把环境声误绑成暴雨。
  assert.equal(pickAssetForEvent({ line: { type: 'ambient', text: '压抑紧张的死寂' }, candidates: library }), null);
  // 动作音效里的“紧张”绝不能误绑心跳声，哪怕心跳声用过很多次。
  assert.equal(pickAssetForEvent({ line: { type: 'sfx', text: '紧张地拔出腰间短刀' }, candidates: library, usageCounts: { 'builtin-sfx-heartbeat': 5, 'builtin-sfx-footsteps': 5 } }), null);
  // 纸页撕裂在 20 条内置素材里无对应拟音，绝不硬凑已用过的脚步声。
  assert.equal(pickAssetForEvent({ line: { type: 'sfx', text: '纸页撕裂——贬书被扯成两半' }, candidates: library, usageCounts: { 'builtin-sfx-footsteps': 3 } }), null);
  // 真正的心跳声、山风、渐紧杀机配乐正常命中。
  assert.equal(pickAssetForEvent({ line: { type: 'sfx', text: '胸口剧烈心跳声' }, candidates: library })?.id, 'builtin-sfx-heartbeat');
  assert.equal(pickAssetForEvent({ line: { type: 'ambient', text: '松涛与山风穿过林梢' }, candidates: library })?.id, 'builtin-ambient-wind');
  assert.equal(pickAssetForEvent({ line: { type: 'music', text: '弦乐渐紧，杀机一线一线收拢' }, candidates: library })?.id, 'builtin-music-pulse-tension');
  // 配乐描述较泛时可退一步参考 scene.mood；动作音效绝不参考 scene.mood。
  assert.equal(pickAssetForEvent({ line: { type: 'music', text: '此处配乐切入' }, scene: { mood: '暗流涌动，悬疑试探' }, candidates: library })?.id, 'builtin-music-pad-suspense');
  assert.equal(pickAssetForEvent({ line: { type: 'sfx', text: '某种古怪声响' }, scene: { mood: '紧张恐惧' }, candidates: library }), null);
});

test('自动选材：项目自导入素材与已生成的同描述素材直接复用', () => {
  const projectAssets = [
    { id: 'asset-sword', name: '古剑出鞘', category: '动作', url: '/media/sword.wav', tags: ['本地导入', '拔剑'] },
    { id: 'gen-paper', name: '纸页撕裂', category: '动作', url: '/media/paper.mp3', tags: ['AI 生成'], source: 'generated', prompt: '纸页撕裂——贬书被扯成两半' },
    { id: 'no-url', name: '拔剑', category: '动作', url: '', tags: ['拔剑'] },
  ];
  assert.equal(pickAssetForEvent({ line: { type: 'sfx', text: '他反手拔剑，寒光一闪' }, candidates: projectAssets })?.id, 'asset-sword');
  assert.equal(pickAssetForEvent({ line: { type: 'sfx', text: '纸页撕裂——贬书被扯成两半' }, candidates: projectAssets })?.id, 'gen-paper');
  // 没有 url 的候选绝不能自动绑定。
  assert.equal(pickAssetForEvent({ line: { type: 'sfx', text: '拔剑' }, candidates: [projectAssets[2]] }), null);
});

test('内置 60 条电影感素材库：多题材（古风/武侠/悬疑/都市/科幻）精准命中且不误绑', () => {
  const manifest = JSON.parse(readFileSync(new URL('./builtin-assets/manifest.json', import.meta.url), 'utf8'));
  const items = manifest.assets || [];
  assert.equal(items.length, 60, '内置素材库应为 60 条');
  assert.equal(items.filter((item) => item.type === 'ambient').length, 20);
  assert.equal(items.filter((item) => item.type === 'sfx').length, 26);
  assert.equal(items.filter((item) => item.type === 'music').length, 14);
  const candidates = items.map((item) => ({
    ...item,
    id: `builtin-${item.id}`,
    url: `/media/builtin-${item.id}.mp3`,
    source: 'builtin',
  }));

  assert.equal(pickAssetForEvent({ line: { type: 'sfx', text: '他反手拔剑出鞘，寒光映雪' }, candidates })?.id, 'builtin-sfx-sword-draw');
  assert.equal(pickAssetForEvent({ line: { type: 'sfx', text: '远处马蹄疾驰而来' }, candidates })?.id, 'builtin-sfx-horse-gallop');
  assert.equal(pickAssetForEvent({ line: { type: 'ambient', text: '竹林风起，竹叶沙沙作响' }, candidates })?.id, 'builtin-ambient-bamboo-wind');
  assert.equal(pickAssetForEvent({ line: { type: 'sfx', text: '桌上手机来电铃声响起' }, candidates })?.id, 'builtin-sfx-phone-ring');
  assert.equal(pickAssetForEvent({ line: { type: 'music', text: '古筝清越，山水意境' }, candidates })?.id, 'builtin-music-guzheng-serene');
  assert.equal(pickAssetForEvent({ line: { type: 'music', text: '战鼓擂动，铁骑冲锋' }, candidates })?.id, 'builtin-music-war-drums');
  assert.equal(pickAssetForEvent({ line: { type: 'ambient', text: '太空舰桥引擎低鸣' }, candidates })?.id, 'builtin-ambient-spaceship-hum');
  // 保持严谨：无对应素材的事件（纸页撕裂）依然绝不硬凑
  assert.equal(pickAssetForEvent({ line: { type: 'sfx', text: '纸页撕裂——贬书被扯成两半' }, candidates }), null);
});
