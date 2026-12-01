import test from 'node:test';
import assert from 'node:assert/strict';
import { exportOnlyDialogue, goFixText, missingDetail, missingText, missingVoiceRoles, oneClickNothingPending } from './one-click.js';
import { breezePreset, DOUBAO_PRESET } from './engine.js';

const breeze = breezePreset();
const scenes = [{ lines: [{ type: 'dialogue', speakerId: 'a' }, { type: 'dialogue', speakerId: 'b' }, { type: 'sfx' }] }];
const characters = [{ id: 'a', name: '孙悟空', voice: { referenceId: 'vr_1' } }, { id: 'b', name: '唐僧' }, { id: 'c', name: '路人' }];

test('没定声音：先用 estimate.missingVoiceRoles，其次 voice-readiness，最后本地算', () => {
  assert.deepEqual(missingVoiceRoles({ estimate: { missingVoiceRoles: [{ roleId: 'b', reason: '自动设计没成功：Breeze 返回错误' }] }, config: breeze, characters }), [{ roleId: 'b', name: '唐僧', reason: '自动设计没成功：Breeze 返回错误' }]);
  assert.deepEqual(missingVoiceRoles({ estimate: {}, readiness: { ready: false, missingRoles: [{ roleId: 'b' }] }, config: breeze, characters }), [{ roleId: 'b', name: '唐僧', reason: '' }]);
  assert.deepEqual(missingVoiceRoles({ readiness: { ready: true, missingRoles: [{ roleId: 'b' }] }, config: breeze, characters }), []);
  assert.deepEqual(missingVoiceRoles({ config: breeze, characters, scenes }), [{ roleId: 'b', name: '唐僧', reason: '' }]);
  // 豆包：服务端 estimate 也给 missingVoiceRoles（自动配不上音色的角色），照样拦；没有 estimate 就不本地算。
  assert.deepEqual(missingVoiceRoles({ estimate: { missingVoiceRoles: [{ roleId: 'b', name: '唐僧' }], voiceReady: false }, config: DOUBAO_PRESET, characters, scenes }).map((role) => role.roleId), ['b']);
  assert.deepEqual(missingVoiceRoles({ estimate: { missingVoiceRoles: [], voiceReady: true }, config: breeze, characters, scenes }), []);
  assert.deepEqual(missingVoiceRoles({ config: DOUBAO_PRESET, characters, scenes }), []);
  // 本地兜底以服务端的 state.voiceReferences 为准（角色上残留的 voice 不算）。
  assert.deepEqual(missingVoiceRoles({ config: breeze, characters, scenes, voiceReferences: { b: { referenceId: 'r' } } }).map((role) => role.roleId), ['a']);
});

test('没定声音的文案：名单带原因，跳到第一个', () => {
  const roles = [{ roleId: 'b', name: '老妪', reason: '自动设计没成功：Breeze 返回错误' }, { roleId: 'c', name: '旁白', reason: '' }];
  assert.equal(missingText(roles), '还有 2 个角色没定声音');
  assert.equal(missingDetail(roles), '老妪（自动设计没成功：Breeze 返回错误）、旁白。一键配音不会生成这些角色的台词，先给它们定好声音。');
  assert.equal(goFixText(roles), '去给老妪定声音');
  assert.doesNotMatch(missingDetail(roles), /字符/);
});

test('导出只有对白：有音效行但都没素材才提示', () => {
  assert.equal(exportOnlyDialogue(scenes), true);
  assert.equal(exportOnlyDialogue([{ lines: [{ type: 'sfx', assetUrl: '/x' }] }]), false);
  assert.equal(exportOnlyDialogue([{ lines: [{ type: 'dialogue' }] }]), false);
});

test('oneClickNothingPending：0 句要配且有场景才直接导出整集', () => {
  assert.equal(oneClickNothingPending({ sceneCount: 8, requestCount: 0 }), true);
  assert.equal(oneClickNothingPending({ sceneCount: 8, requestCount: 3 }), false);
  assert.equal(oneClickNothingPending({ sceneCount: 0, requestCount: 0, needsLlm: true }), false);
  assert.equal(oneClickNothingPending({ sceneCount: 8, requestCount: 0, needsLlm: true }), false);
  assert.equal(oneClickNothingPending({ sceneCount: 8, requestCount: null }), false);
  assert.equal(oneClickNothingPending(null), false);
});

test('N1：待配句数只用 export-precheck 的 pendingLineCount，K = pending − 没音频', async () => {
  const { oneClickPlan, pendingFromPrecheck, mixFreshText, pendingLinesText } = await import('./one-click.js');
  const estimate = { sceneCount: 2, requestCount: 3 };
  const precheck = { pendingLineCount: 3, missingAudioLineCount: 0, staleLineCount: 2, missingFileLineCount: 1 };
  assert.deepEqual(pendingFromPrecheck(precheck), { pending: 3, redub: 3 });
  const plan = oneClickPlan(estimate, precheck);
  assert.equal(plan.linesText, '3 句待生成（其中 3 句要重配）');
  assert.equal(plan.confirmLabel, '先配完这 3 句');
  assert.equal(plan.nothingPending, false);
  // 只有没音频的：不写括号。
  assert.equal(oneClickPlan(estimate, { pendingLineCount: 4, missingAudioLineCount: 4 }).linesText, '4 句待生成');
  assert.equal(pendingLinesText({ pending: 5, redub: 2 }), '5 句待生成（其中 2 句要重配）');
  // 0：台词都已配好，主按钮导出整集（即使老 estimate 还说有句子要配，也以 precheck 为准）。
  const zero = oneClickPlan({ sceneCount: 2, requestCount: 1 }, { pendingLineCount: 0, missingAudioLineCount: 0 });
  assert.equal(zero.nothingPending, true);
  assert.equal(zero.confirmLabel, '导出整集');
  // precheck 读不到：退回 estimate.requestCount。
  assert.equal(oneClickPlan({ sceneCount: 2, requestCount: 0 }, null).confirmLabel, '导出整集');
  assert.equal(oneClickPlan({ sceneCount: 2, requestCount: 2 }, null).confirmLabel, '先配完这 2 句');
  // 还要先拆解：不看 precheck。
  assert.equal(oneClickPlan({ sceneCount: 0, requestCount: 0, needsLlm: true }, { pendingLineCount: 0 }).confirmLabel, '开始');
  assert.equal(mixFreshText(0), '整集混音是最新的');
  assert.equal(mixFreshText(3), '有 3 句改过，整集混音不是最新的');
});

test('素材阶段预估：台词已齐但还有可自动配齐的声音素材时，不走空导出快捷路径', async () => {
  const { oneClickPlan, pendingSoundCount, soundPlanText } = await import('./one-click.js');
  const estimate = { sceneCount: 3, requestCount: 0, autoBindableSoundCount: 2, generatableSoundCount: 1 };
  assert.equal(pendingSoundCount(estimate), 3);
  assert.equal(soundPlanText(estimate), '自动配 3 条素材（素材库 2 · AI 生成 1）');
  assert.equal(oneClickNothingPending(estimate), false);
  const plan = oneClickPlan(estimate, { pendingLineCount: 0, missingAudioLineCount: 0 });
  assert.equal(plan.nothingPending, false);
  assert.equal(plan.confirmLabel, '配齐 3 条素材并导出');
  assert.equal(plan.soundText, '自动配 3 条素材（素材库 2 · AI 生成 1）');
  // 未匹配且没配 AI 音效服务（auto=0, gen=0, unmatched=1）：没有可自动做的事，直接导出整集。
  const unmatchOnly = { sceneCount: 3, requestCount: 0, autoBindableSoundCount: 0, generatableSoundCount: 0, unmatchedSoundCount: 1 };
  assert.equal(oneClickNothingPending(unmatchOnly), true);
  assert.equal(oneClickPlan(unmatchOnly, { pendingLineCount: 0, missingAudioLineCount: 0 }).confirmLabel, '导出整集');
  // 还没有场景（且 demo 下 needsLlm=false）时，主按钮应为「开始」而非「配齐 0 条素材并导出」。
  assert.equal(oneClickPlan({ sceneCount: 0, requestCount: 0, needsLlm: false }, { pendingLineCount: 0, missingAudioLineCount: 0 }).confirmLabel, '开始');
  assert.equal(soundPlanText({ autoBindableSoundCount: 2, generatableSoundCount: 0 }), '自动匹配 2 条声音素材');
  assert.equal(soundPlanText({ autoBindableSoundCount: 0, generatableSoundCount: 1 }), 'AI 生成 1 条声音素材');
  const { autoDesignVoiceText } = await import('./one-click.js');
  assert.equal(autoDesignVoiceText({ autoDesignVoiceCount: 3 }), '自动设计 3 个角色音色');
  assert.equal(autoDesignVoiceText({ autoDesignVoiceCount: 0 }), '');
});
