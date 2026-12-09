// 一键成片 orchestrator (design doc B3). One persistent task walks six
// in-process stages; after each stage the checkpoint list is merged into the
// task payload so a crash, cancel, or retry resumes from the last completed
// stage instead of re-paying for finished work.
//
//   queued ─▶ 拆解 ─▶ 音色 ─▶ 生成 ─▶ 素材 ─▶ 体检 ─▶ 导出 ─▶ completed
//              │       │       │       │       │       │
//              └───────┴───────┴───────┴───┬───┴───────┘
//                                failed（completedStages 已落盘）
//                                  │ retryTask / 服务重启恢复
//                                  ▼
//                       queued（带 completedStages）→ 跳过已完成阶段
//
// The orchestrator NEVER enqueues child tasks: MAX_CONCURRENCY = 2 means
// enqueue-and-wait would burn a worker slot for the whole run (eng-review A1).
// Stage functions are called directly, reusing runGenerationRequests,
// generateSoundAsset, and analyzeNovel in-process.
import { randomInt } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { pickAssetForEvent } from './asset-recommend.js';
import { buildAttribution } from './attribution.js';
import { writeSidecarSubtitles } from './publish-export.js';
import { breezeAudio, breezeHealth, isBreezeConnectionError } from './breeze.js';
import { laneFor, PRIORITY } from './breeze-lane.js';
import { ensureBuiltinAssets, listBuiltinAssets } from './builtin-assets.js';
import { voiceDirectability } from './directable-voices.js';
import { mergeAnalyzedCharacters, normalizeAge, normalizeGender } from './character-meta.js';
import { buildGenerationRequests } from '../shared/generation-requests.mjs';
import { BREEZE_FALLBACK_TRANSCRIPT, pickReferenceTranscript } from '../shared/reference-transcript.mjs';
import { getDefaultNarratorVoice, getPersistentTask, getProject, recordProjectExport, updatePersistentTask, updateProject } from './database.js';
import { exportProjectTimeline, inspectProjectMedia, runtimePaths } from './media-store.js';
import { validateSoundConfig } from './model-adapters.js';
import { analyzeNovel } from './story-analyzer.js';
import { applyResultsToProject, generateSoundAsset, runGenerationRequests, summarizeBilling } from './task-manager.js';
import { analyzeAndSaveProjectDrift, extractVoicePitchFromFile } from './voice-drift.js';
import { effectiveVoiceMap, generationVoiceMap, lockReference, needsGenerationPredicate, referenceFilePath, setReferencePitch, setRoleAutoError, staleLineCount, transcodeToMonoWav, voiceDesignDescription, voiceReadiness } from './voice-references.js';

// Preset roster (design OQ1: hardcoded known-good voices, simple > clever).
// Demo accepts any voice id (pitch derives from the string). 豆包预设按
// resourceId 分组：音色代际必须和模型匹配（1.0 的 *_mars_bigtts 不能用于
// seed-tts-2.0）。seed-tts-2.0 的 id 取自豆包语音合成 2.0 公开音色列表
// （标注“指令遵循”）；后续换成经复测确认的白名单时只改这张表。
// seed-icl-2.0 是用户自己的克隆音色，没有通用预设，留空 = 不自动映射。
// Users can remap any character on the 角色音色 page; presets only ever fill
// UNMAPPED characters.
//
// 音色元数据只写“有据可查”的：gender 来自 voice id 的 zh_female/zh_male；
// age 只在音色名或已引用的公开列表里写明时才填（婆婆 = 老年，擎苍“低沉霸总
// 大叔” = 中年），其余留 null = 未知，不猜。
const PRESET_VOICES = {
  demo: { narrator: 'demo_narrator_warm', cast: ['demo_female_1', 'demo_male_1', 'demo_female_2', 'demo_male_2', 'demo_elder_1', 'demo_youth_1'] },
  'volcengine-api-key': {
    'seed-tts-2.0': {
      narrator: { voiceId: 'zh_female_cancan_uranus_bigtts', gender: 'female', age: null }, // 知性灿灿 2.0
      cast: [
        { voiceId: 'zh_female_vv_uranus_bigtts', gender: 'female', age: null }, // Vivi 2.0（实测可导演）
        { voiceId: 'zh_male_ruyayichen_uranus_bigtts', gender: 'male', age: null }, // 儒雅逸辰 2.0
        { voiceId: 'zh_male_qingcang_uranus_bigtts', gender: 'male', age: 'middle' }, // 擎苍 2.0（低沉霸总大叔）
        { voiceId: 'zh_female_gufengshaoyu_uranus_bigtts', gender: 'female', age: null }, // 古风少御 2.0
        { voiceId: 'zh_male_m191_uranus_bigtts', gender: 'male', age: null }, // 云舟 2.0
        { voiceId: 'zh_female_popo_uranus_bigtts', gender: 'female', age: 'elder' }, // 婆婆 2.0
        // 以下取自 instr-test2/tts2-instruction-voices.csv（公开列表标注“指令遵循”），
        // 性别取自 id，年龄只按音色名里写明的（少年/青年/童声）；均未实测可导演
        // （directable-voices.json 未收录 = 未验证）。IP 角色音色（猴哥、唐僧、
        // 猪八戒等）实测几乎不响应指令，不收。
        { voiceId: 'zh_male_ruyaqingnian_uranus_bigtts', gender: 'male', age: 'young' }, // 儒雅青年 2.0
        { voiceId: 'zh_male_yangguangqingnian_uranus_bigtts', gender: 'male', age: 'young' }, // 阳光青年 2.0
        { voiceId: 'zh_male_shaonianzixin_uranus_bigtts', gender: 'male', age: 'teen' }, // 少年梓辛 2.0
        { voiceId: 'zh_male_gaolengchenwen_uranus_bigtts', gender: 'male', age: null }, // 高冷沉稳 2.0
        { voiceId: 'zh_male_baqiqingshu_uranus_bigtts', gender: 'male', age: null }, // 霸气青叔 2.0
        { voiceId: 'zh_male_yuanboxiaoshu_uranus_bigtts', gender: 'male', age: null }, // 渊博小叔 2.0
        { voiceId: 'zh_male_tiancaitongsheng_uranus_bigtts', gender: 'male', age: 'child' }, // 天才童声 2.0
        { voiceId: 'zh_female_wenroushunv_uranus_bigtts', gender: 'female', age: null }, // 温柔淑女 2.0
        { voiceId: 'zh_female_gaolengyujie_uranus_bigtts', gender: 'female', age: null }, // 高冷御姐 2.0
      ],
    },
    'seed-icl-2.0': null,
  },
};

const asVoice = (entry) => (typeof entry === 'string' ? { voiceId: entry, gender: null, age: null } : { gender: null, age: null, ...entry });

// 可导演的排前面，实测不可导演的排最后；未验证的保持原顺序。
const DIRECTABILITY_RANK = { true: 0, null: 1, false: 2 };
const directabilityRank = (voiceId) => DIRECTABILITY_RANK[String(voiceDirectability(voiceId))];

// 返回 { narrator, cast }，元素为 { voiceId, gender, age }（demo 的元数据为 null）。
const NO_PRESET_VOICES_PROVIDERS = new Set(['breeze', 'fish-audio', 'cosyvoice', 'indextts', 'openai-tts']);
export function presetVoicesFor(provider, resourceId) {
  // Breeze / Fish Audio / CosyVoice / IndexTTS / OpenAI 兼容服务没有通用硬编码预设表：
  // 绝不把演示/豆包音色 id 填进 voiceMap 再发给这些引擎。
  if (NO_PRESET_VOICES_PROVIDERS.has(provider)) return null;
  const presets = provider === 'volcengine-api-key'
    ? PRESET_VOICES['volcengine-api-key'][resourceId] ?? null
    : PRESET_VOICES[provider] || PRESET_VOICES.demo;
  if (!presets) return null;
  const cast = presets.cast.map((entry, index) => ({ ...asVoice(entry), index }))
    .sort((a, b) => directabilityRank(a.voiceId) - directabilityRank(b.voiceId) || a.index - b.index)
    .map(({ index: _index, ...voice }) => voice);
  return { narrator: asVoice(presets.narrator), cast };
}

// 角色元数据：当前拆解提示词不产出性别/年龄，这里接受将来可能出现的
// gender / age 字段（中英文都认），认不出就是 null，绝不从描述里猜。
const GENDER_KEYS = { 男: 'male', 女: 'female' };
const AGE_KEYS = { 儿童: 'child', 少年: 'teen', 青年: 'young', 中年: 'middle', 老年: 'elder' };
// 用户在角色卡上设的值优先：重新拆解时 mergeAnalyzedCharacters 已保证用户值
// 不会被拆解覆盖，所以这里直接读 character.gender / age 即可。
export function characterGender(character) { return GENDER_KEYS[normalizeGender(character?.gender)] || null; }
export function characterAge(character) { return AGE_KEYS[normalizeAge(character?.age)] || null; }
// 年龄退路：明确相符 > 相邻段 > 年龄未知的音色；其余明确不符的不用。
// 少年优先少年音色，退到青年，再退到未知，绝不用中年/老年。
const AGE_ADJACENT = { teen: ['young'] };

const NEUTRAL_EMOTIONS = new Set(['', '平静', '中性', '自然', '无', '正常']);
// 每个角色“带表演指示的台词数”（有潜台词或非中性情绪）和总台词数。
export function directionDemand(scenes) {
  const demand = {};
  for (const scene of scenes || []) for (const line of scene.lines || []) {
    if (line.type !== 'dialogue' || !line.speakerId) continue;
    const entry = demand[line.speakerId] ||= { directed: 0, lines: 0 };
    entry.lines += 1;
    if (String(line.subtext || '').trim() || !NEUTRAL_EMOTIONS.has(String(line.emotion || '').trim())) entry.directed += 1;
  }
  return demand;
}

export function voiceGenderFromId(voiceId) {
  const match = /(?:^|_)(female|male)_/.exec(String(voiceId || ''));
  return match ? match[1] : null;
}

const isNarratorCharacter = (character) => character.id === 'narrator' || character.role === '叙事者' || character.name === '旁白';
const GENDER_LABEL = { male: '男', female: '女' };

// Pure, exported for unit tests. Fills ONLY unmapped characters - a user's
// voice choice is never overwritten by automation (design stage 2).
//
// 规则：
// 1. 角色有性别 → 只在同性别音色里选（音色性别未知的也算候选），绝不跨性别；
//    角色有年龄 → 明确相符 > 相邻段（少年→青年）> 年龄未知，排除明确不符的；
//    全部明确不符时退回只按性别并记一条注意。
// 2. 候选内：可导演且未被占用的优先 → 未验证 → 不可导演 → 都占满后复用最少用的。
//    分配顺序按“带表演指示的台词数”降序，台词总数次之，所以可导演音色给戏最重的角色。
// 3. 一个角色都没有性别信息时保持旧行为（按角色顺序轮换），并在注意事项里说明。
export function planCasting(characters, voiceMap, provider, resourceId, { scenes } = {}) {
  const presets = presetVoicesFor(provider, resourceId);
  const assignments = {};
  const notes = [];
  if (!presets) return { assignments, notes };
  const pending = (characters || []).filter((character) => character?.id && !voiceMap?.[character.id]);
  // 用户已绑定的音色绝不自动改；但角色性别已知、绑定音色的性别（从 id 的
  // _female_/_male_ 看出）与之相反时提示一下。克隆音色等看不出性别的不提示。
  const conflicts = (characters || []).filter((character) => {
    const bound = character?.id && voiceMap?.[character.id];
    const gender = characterGender(character);
    const voiceGender = bound ? voiceGenderFromId(bound) : null;
    return gender && voiceGender && gender !== voiceGender;
  });
  if (conflicts.length) notes.push(`${conflicts.length} 个角色已绑定的音色与角色性别不符（未自动改动）：${conflicts.map((item) => `${item.name || item.id}（${GENDER_LABEL[characterGender(item)]}）→ ${voiceMap[item.id]}`).join('、')}`);
  const hasVoiceMetadata = [presets.narrator, ...presets.cast].some((voice) => voice.gender);
  const anyGender = pending.some((character) => characterGender(character));

  if (!hasVoiceMetadata || !anyGender) {
    let castIndex = 0;
    for (const character of pending) {
      assignments[character.id] = isNarratorCharacter(character) ? presets.narrator.voiceId : presets.cast[castIndex++ % presets.cast.length].voiceId;
    }
    const guessed = pending.filter((character) => !isNarratorCharacter(character));
    if (hasVoiceMetadata && guessed.length) notes.push(`${guessed.length} 个角色缺少性别/年龄信息，预设音色按顺序轮换分配，可能性别不符，请在角色音色页核对：${guessed.map((item) => item.name || item.id).join('、')}`);
    return { assignments, notes };
  }

  const demand = directionDemand(scenes);
  const usage = new Map();
  const take = (character, candidates) => {
    const pick = [...candidates].sort((a, b) => (usage.get(a.voiceId) || 0) - (usage.get(b.voiceId) || 0)
      || directabilityRank(a.voiceId) - directabilityRank(b.voiceId))[0];
    usage.set(pick.voiceId, (usage.get(pick.voiceId) || 0) + 1);
    assignments[character.id] = pick.voiceId;
  };

  const ordered = pending.map((character, index) => ({ character, index, gender: characterGender(character), age: characterAge(character), demand: demand[character.id] || { directed: 0, lines: 0 } }))
    // 性别已知的先分（它们约束更强），再按戏份排序；性别未知的最后，避免抢走可导演音色。
    .sort((a, b) => Number(!a.gender) - Number(!b.gender) || b.demand.directed - a.demand.directed || b.demand.lines - a.demand.lines || a.index - b.index);
  const unknown = [];
  const noMatch = [];
  const ageFallback = [];
  for (const item of ordered) {
    const { character, gender, age } = item;
    const narrator = isNarratorCharacter(character);
    if (narrator && (!gender || !presets.narrator.gender || presets.narrator.gender === gender)) {
      assignments[character.id] = presets.narrator.voiceId;
      continue;
    }
    if (!gender) {
      unknown.push(character);
      take(character, presets.cast);
      continue;
    }
    const sameGender = presets.cast.filter((voice) => !voice.gender || voice.gender === gender);
    if (!sameGender.length) { noMatch.push(`${character.name || character.id}（${GENDER_LABEL[gender]}）`); continue; }
    // 年龄：明确相符 > 未知 > 明确不符（只有全部明确不符时才退回并记注意）。
    const tiers = age ? [[age], AGE_ADJACENT[age] || [], [null]] : [];
    // 先找还有空闲音色的最优年龄档；都占满了才在最优档里复用。
    const groups = tiers.map((ages) => sameGender.filter((voice) => ages.includes(voice.age ?? null)));
    const pool = groups.find((group) => group.some((voice) => !usage.get(voice.voiceId))) || groups.find((group) => group.length);
    if (age && !pool) ageFallback.push(character.name || character.id);
    take(character, pool || sameGender);
  }
  if (unknown.length) notes.push(`${unknown.length} 个角色缺少性别信息，音色可能性别不符，请在角色音色页核对：${unknown.map((item) => item.name || item.id).join('、')}`);
  if (noMatch.length) notes.push(`${noMatch.length} 个角色没有同性别的预设音色，未自动绑定：${noMatch.join('、')}`);
  if (ageFallback.length) notes.push(`${ageFallback.length} 个角色没有年龄相符的预设音色，已按性别分配：${ageFallback.join('、')}`);
  return { assignments, notes };
}

export const BREEZE_NEUTRAL_SUFFIX = '这段话用正常语速、平静中性的语气说，不带情绪。';
export { BREEZE_FALLBACK_TRANSCRIPT };
const BREEZE_GENDER_LABEL = { 男: '男声', 女: '女声' };
const BREEZE_AGE_LABEL = { 儿童: '童声', 少年: '少年', 青年: '青年', 中年: '中年', 老年: '老年' };
const BREEZE_NARRATOR_DESCRIPTION = '中性偏成熟声线，中低音区，沉稳清晰，语速平缓，吐字自然';
const BREEZE_DEFAULT_DESCRIPTION = '自然清晰的中文人声，中音区，吐字清楚，语速平缓';

// Breeze 自动选角用的声音描述：
//   1. 优先拆解/用户给出的 voiceDescription 或「年龄+性别+角色描述」（voiceDesignDescription）
//   2. 其次只有性别/年龄时拼一句基础声学描述
//   3. 旁白用沉稳中性旁白描述
//   4. 什么都没写时落回默认中性描述（usedFallback=true，写入需注意提醒用户可改）
// 实际发给 Breeze /voice_design 的 instruction 会追加中性语气要求，避免参考音自带极端情绪。
export function breezeAutoVoiceDescription(character = {}) {
  const fromMeta = voiceDesignDescription(character);
  let description = fromMeta;
  let usedFallback = false;
  if (!description) {
    const gender = normalizeGender(character?.gender);
    const age = normalizeAge(character?.age);
    const prefix = [BREEZE_AGE_LABEL[age], BREEZE_GENDER_LABEL[gender]].filter(Boolean).join('');
    if (prefix) description = `${prefix}，自然清晰，吐字清楚，语速适中`;
    else if (character?.id === 'narrator' || character?.role === '叙事者') description = BREEZE_NARRATOR_DESCRIPTION;
    else { description = BREEZE_DEFAULT_DESCRIPTION; usedFallback = true; }
  }
  const clean = description.trim().slice(0, 500);
  const instruction = `${clean.replace(/[。.]?$/, '。')}${BREEZE_NEUTRAL_SUFFIX}`;
  return { description: clean, instruction, usedFallback };
}

// 为 Breeze 自动选角挑一句适合克隆的参考文本：复用 shared/reference-transcript.mjs
// （优先 24–60 / 18–60 字自然句子，过短拼接，仍不足则用标准中性句兜底）。
export function pickAutoReferenceTranscript(roleId, scenes = []) {
  const lines = (scenes || [])
    .flatMap((scene) => (scene.lines || []).filter((line) => line.type === 'dialogue' && line.speakerId === roleId));
  return pickReferenceTranscript(lines);
}

// 规划 Breeze 模式下「音色」阶段需要自动设计并锁定的角色：
// 只包含“有待生成台词、且尚未锁定参考音”的角色——绝不覆盖已锁定的参考音，
// 也不为全片台词都已就绪的角色白跑 GPU 音色设计。
export function planBreezeAutoCasting(config, state = {}) {
  if (config?.provider !== 'breeze') return [];
  const needGeneration = needsGenerationPredicate(config, state);
  const pendingRoleIds = new Set();
  for (const scene of state?.scenes || []) {
    for (const line of scene.lines || []) {
      if (line.type === 'dialogue' && line.speakerId && String(line.text || '').trim() && needGeneration(line)) {
        pendingRoleIds.add(line.speakerId);
      }
    }
  }
  if (!pendingRoleIds.size) return [];
  const characters = new Map((state?.characters || []).map((character) => [character.id, character]));
  return voiceReadiness(config, state).missingRoles
    .filter((role) => pendingRoleIds.has(role.roleId))
    .map((role) => {
      const character = characters.get(role.roleId) || { id: role.roleId, name: role.name };
      const { description, instruction, usedFallback } = breezeAutoVoiceDescription(character);
      return {
        ...role,
        designDescription: description,
        instruction,
        transcript: pickAutoReferenceTranscript(role.roleId, state?.scenes),
        usedFallbackDescription: usedFallback,
      };
    });
}

// 一键成片开跑前仍然没有音色的角色（与 voice-readiness 的 missingRoles 同形）：
// Breeze = 由「音色」阶段自动设计并锁定参考音，不再在开跑前拦住；
// 其他引擎 = 预设选角之后仍分配不到音色的角色（如豆包克隆 seed-icl-2.0 / 自定义接口）。
export function oneClickMissingVoiceRoles(config, state) {
  if (config?.provider === 'breeze') return [];
  const { missingRoles } = voiceReadiness(config, state);
  if (!missingRoles.length) return [];
  const { assignments } = planCasting(state?.characters, effectiveVoiceMap(config, state), config.provider, config.resourceId, { scenes: state?.scenes });
  return missingRoles.filter((role) => !assignments[role.roleId]);
}

export function voiceNotReadyError(missingVoiceRoles) {
  const error = new Error(`${missingVoiceRoles.length} 个角色没有锁定参考音，一键成片未开始：${missingVoiceRoles.map((role) => role.name).join('、')}（请在角色音色页设计或上传参考音后重试）`);
  error.status = 409;
  error.code = 'VOICE_NOT_READY';
  error.details = { missingVoiceRoles };
  return error;
}

export function mapCharactersToPresets(characters, voiceMap, provider, resourceId, options) {
  return planCasting(characters, voiceMap, provider, resourceId, options).assignments;
}

function cancelledError() {
  const error = new Error('一键成片已取消');
  error.code = 'TASK_CANCELLED';
  return error;
}

const SOUND_EVENT_TYPES = new Set(['ambient', 'sfx', 'music']);
const SOUND_EVENT_PLACEHOLDERS = new Set(['描述需要的音乐氛围', '描述需要的环境声音', '描述需要的动作音效', '描述需要的声音']);
const SFX_CONNECTION_CODES = new Set(['ECONNREFUSED', 'ENOTFOUND', 'EHOSTUNREACH', 'ENETUNREACH']);

export function isSoundEvent(line) {
  return Boolean(line && SOUND_EVENT_TYPES.has(line.type));
}

// 只有用户明确配置了可用的自定义音效生成服务（sfxProvider: 'custom' 且配置完整）
// 才在一键成片里自动调用 AI 生成；默认的 demo 引擎只产出合成示意占位音，绝不自动塞进真实成片。
export function isCustomSfxConfigured(config = {}) {
  if (config?.sfxProvider !== 'custom') return false;
  try { validateSoundConfig(config); return true; } catch { return false; }
}

function cleanSoundPrompt(text) {
  const cleaned = String(text || '').trim();
  if (!cleaned || SOUND_EVENT_PLACEHOLDERS.has(cleaned)) return '';
  return cleaned;
}

function soundDurationMs(line) {
  const explicit = Number(line?.mix?.durationMs);
  if (Number.isFinite(explicit) && explicit >= 1_000 && explicit <= 60_000) return Math.round(explicit);
  return line?.type === 'sfx' ? 4_000 : 16_000;
}

function formatAssetDuration(durationMs) {
  const seconds = Math.max(0, Math.round((Number(durationMs) || 0) / 1000));
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`;
}

function formatSoundPreview(items, limit = 4) {
  const names = items.slice(0, limit).map((item) => {
    const label = String(item.text || item.label || item.lineId || '未命名事件').trim().slice(0, 18);
    return item.error ? `${label}（${item.error}）` : label;
  });
  return items.length > limit ? `${names.join('、')}等 ${items.length} 项` : names.join('、');
}

function isSfxConnectionError(error) {
  const code = error?.cause?.code || error?.code || '';
  return SFX_CONNECTION_CODES.has(code);
}

// 纯函数：规划一键成片“素材”阶段要自动绑定、AI 生成与跳过的声音事件。
// 预估接口（one-click-estimate）与实际执行共用这份逻辑，保证口径一致；
// 用户已经绑定的事件（line.assetUrl 非空）永不覆盖，且其 assetId 计入使用频次以保持声景统一。
export function planSoundAssets(state = {}, builtinAssets = [], config = {}) {
  const scenes = state?.scenes || [];
  const usageCounts = {};
  let totalCount = 0;
  let alreadyBoundCount = 0;
  const unbound = [];
  for (const scene of scenes) {
    for (const line of scene.lines || []) {
      if (!isSoundEvent(line)) continue;
      totalCount += 1;
      if (line.assetUrl) {
        alreadyBoundCount += 1;
        if (line.assetId) usageCounts[line.assetId] = (usageCounts[line.assetId] || 0) + 1;
      } else {
        unbound.push({ scene, line });
      }
    }
  }
  const candidates = [...(builtinAssets || []), ...(state?.assets || [])];
  const sfxConfigured = isCustomSfxConfigured(config);
  const matched = [];
  const toGenerate = [];
  const unmatched = [];
  for (const { scene, line } of unbound) {
    const prompt = cleanSoundPrompt(line.text);
    const picked = prompt ? pickAssetForEvent({ line, scene, candidates, usageCounts }) : null;
    if (picked) {
      matched.push({ sceneId: scene.id, lineId: line.id, type: line.type, text: line.text || '', asset: picked, reason: picked.reason });
      usageCounts[picked.id] = (usageCounts[picked.id] || 0) + 1;
      continue;
    }
    if (prompt && sfxConfigured) {
      toGenerate.push({ sceneId: scene.id, lineId: line.id, type: line.type, text: line.text || '', prompt, durationMs: soundDurationMs(line) });
    } else {
      unmatched.push({ sceneId: scene.id, lineId: line.id, type: line.type, text: line.text || '', label: line.label || '', reason: prompt ? 'no-match' : 'empty-prompt' });
    }
  }
  return {
    totalCount,
    alreadyBoundCount,
    unboundCount: unbound.length,
    matched,
    toGenerate,
    unmatched,
    sfxConfigured,
  };
}

function buildGeneratedProjectAsset(item, clip, config = {}) {
  const hashPart = String(clip?.contentHash || item.lineId || 'clip').slice(0, 12);
  const durationMs = Number(clip?.durationMs) || item.durationMs;
  return {
    id: `gen-${hashPart}`,
    name: item.prompt.slice(0, 20),
    url: clip.url,
    category: item.type === 'music' ? '音乐' : item.type === 'ambient' ? '环境' : '动作',
    tags: ['AI 生成'],
    color: '#8fb4ff',
    durationMs,
    mime: clip.mime || 'audio/mpeg',
    duration: formatAssetDuration(durationMs),
    source: 'generated',
    license: 'AI 生成',
    prompt: item.prompt,
    provider: config.sfxProvider || 'custom',
  };
}

function applySoundBindingsToProject(projectId, bindings, newAssets = []) {
  if (!bindings.size && !newAssets.length) return;
  const project = getProject(projectId);
  if (!project) return;
  const existingAssets = project.state.assets || [];
  const existingIds = new Set(existingAssets.map((item) => item.id));
  const toPrepend = newAssets.filter((asset) => asset?.id && !existingIds.has(asset.id));
  const nextScenes = (project.state.scenes || []).map((scene) => ({
    ...scene,
    lines: (scene.lines || []).map((line) => {
      if (!isSoundEvent(line) || line.assetUrl) return line;
      const asset = bindings.get(line.id);
      if (!asset?.url) return line;
      return { ...line, assetUrl: asset.url, assetName: asset.name, assetId: asset.id, assetAuto: true };
    }),
  }));
  updateProject(projectId, {
    trustedAudio: true,
    state: { ...project.state, assets: toPrepend.length ? [...toPrepend, ...existingAssets] : existingAssets, scenes: nextScenes },
  });
}

export async function runOneClickPipeline(task, config, deps = {}) {
  const {
    runGeneration = runGenerationRequests,
    analyze = analyzeNovel,
    exportTimeline = exportProjectTimeline,
    inspectMedia = inspectProjectMedia,
    listBuiltin = listBuiltinAssets,
    generateSound = generateSoundAsset,
    preflight = breezeHealth,
    designVoice = null,
    transcodeReference = transcodeToMonoWav,
    lockVoiceReference = lockReference,
    checkDrift = analyzeAndSaveProjectDrift,
    getDefaultNarrator = getDefaultNarratorVoice,
  } = deps;
  const completedStages = [...task.payload.completedStages || []];
  const done = (stage) => {
    completedStages.push(stage);
    updatePersistentTask(task.id, { payload: { completedStages } });
  };
  const shouldCancel = () => Boolean(getPersistentTask(task.id)?.cancelRequested);
  const progress = (value, message) => updatePersistentTask(task.id, { progress: Math.min(99, value), message });
  const skip = (stage) => completedStages.includes(stage);

  // Stage 1: 拆解 - in-process novel breakdown when the project has no scenes.
  if (!skip('拆解')) {
    const project = getProject(task.projectId);
    if (!project) throw new Error('一键成片目标项目不存在');
    if (project.state.scenes?.length) done('拆解');
    else {
      if (!project.sourceText?.trim()) throw new Error('项目既没有场景也没有小说原文，无法拆解');
      progress(8, '拆解 · 正在理解人物与场景结构');
      const analyzed = await analyze(config, { text: project.sourceText, filename: project.sourceFilename || 'novel.txt', name: project.name }, {
        onProgress: ({ current, total, progress: percent, message }) => progress(8 + Math.round(percent * 0.2), message ? `拆解 · ${message}` : `拆解 · 原文 ${current} / ${total} 段`),
        shouldCancel,
      });
      if (shouldCancel()) throw cancelledError();
      updateProject(task.projectId, { name: analyzed.name, genre: analyzed.genre, trustedAudio: true, state: { ...project.state, characters: mergeAnalyzedCharacters(project.state.characters, analyzed.characters), scenes: analyzed.scenes, assets: project.state.assets || [], breakdown: analyzed.breakdown } });
      done('拆解');
    }
  }

  // Stage 2: 音色 - auto-map unmapped characters.
  // Breeze：为有待配台词、尚未锁定参考音的角色自动调用 /voice_design 并锁定参考音
  // （标为 auto: true，绝不覆盖用户已锁定的参考音）；连不上时立即以 BREEZE_UNREACHABLE
  // 停止，绝不回落到付费引擎。
  if (!skip('音色') && config.provider === 'breeze') {
    if (shouldCancel()) throw cancelledError();
    const project = getProject(task.projectId);
    const state = project?.state || {};
    const toDesign = planBreezeAutoCasting(config, state);
    if (!toDesign.length) {
      updatePersistentTask(task.id, { payload: { castingNotes: [], failedVoiceRoleIds: [] } });
      done('音色');
    } else {
      const pendingDialogueCount = buildGenerationRequests({ ...state, voiceMap: generationVoiceMap(config, state) }, { needGeneration: needsGenerationPredicate(config, state) }).length;
      const health = await preflight(config, { lane: laneFor('breeze', config) });
      if (shouldCancel()) throw cancelledError();
      if (!health.reachable && ['unreachable', 'timeout'].includes(health.status)) {
        const causeCode = health.status === 'timeout' ? 'BREEZE_TIMEOUT' : 'BREEZE_UNREACHABLE';
        throw Object.assign(new Error(health.error || 'Breeze 服务连不上'), {
          code: 'BREEZE_UNREACHABLE',
          details: { causeCode, skippedCount: pendingDialogueCount, completedLineCount: 0, remainingLineCount: pendingDialogueCount, failures: [] },
        });
      }
      // 兜底：若场景里有不在角色表里的说话人 id，先补一条最小角色记录，避免 lockReference 报 ROLE_NOT_FOUND。
      const existingIds = new Set((state.characters || []).map((item) => item?.id));
      const missingChars = toDesign
        .filter((role) => !existingIds.has(role.roleId))
        .map((role) => ({ id: role.roleId, name: role.name, role: role.roleId === 'narrator' ? '叙事者' : '角色', description: '' }));
      if (missingChars.length) {
        updateProject(task.projectId, { trustedAudio: true, state: { ...state, characters: [...(state.characters || []), ...missingChars] } });
      }
      const runDesignClip = designVoice || ((cfg, { text, instruction, seed, jobId }) => laneFor('breeze', cfg).run({
        jobId,
        priority: PRIORITY.batch,
        fn: () => {
          if (shouldCancel()) throw cancelledError();
          return breezeAudio(cfg, '/voice_design', { text, instruction, seed });
        },
      }));
      const usedSeeds = new Set();
      const autoDesigned = [];
      const libraryAssigned = [];
      const failedRoles = [];
      const defaultNarrator = getDefaultNarrator?.() || null;
      const defaultNarratorFile = defaultNarrator?.audioHash && /^[a-f0-9]{64}$/.test(defaultNarrator.audioHash) ? referenceFilePath(defaultNarrator.audioHash) : '';
      const hasDefaultNarrator = Boolean(defaultNarrator && defaultNarratorFile && existsSync(defaultNarratorFile));
      for (let index = 0; index < toDesign.length; index += 1) {
        if (shouldCancel()) throw cancelledError();
        const role = toDesign[index];
        // 个人声优库已设置默认旁白且文件在磁盘上：直接复用并锁定，跳过随机音色设计。
        if (role.roleId === 'narrator' && hasDefaultNarrator) {
          progress(29 + Math.round((index / toDesign.length) * 5), `音色 · 旁白采用个人声优库默认旁白「${defaultNarrator.name}」`);
          try {
            const wav = await readFile(defaultNarratorFile);
            if (shouldCancel()) throw cancelledError();
            await lockVoiceReference(config, {
              projectId: task.projectId,
              roleId: 'narrator',
              wav,
              transcript: defaultNarrator.transcript,
              description: defaultNarrator.description,
              seed: defaultNarrator.seed,
              source: defaultNarrator.source === 'upload' ? 'upload' : 'design',
              auto: false,
              durationMs: defaultNarrator.durationMs,
              f0Hz: defaultNarrator.f0Hz,
              libraryVoiceId: defaultNarrator.id,
            });
            libraryAssigned.push({ roleId: 'narrator', name: role.name, libraryName: defaultNarrator.name });
            continue;
          } catch (error) {
            if (error?.code === 'TASK_CANCELLED') throw cancelledError();
            if (isBreezeConnectionError(error)) {
              throw Object.assign(new Error(error.message || 'Breeze 服务连不上'), {
                code: 'BREEZE_UNREACHABLE',
                details: { causeCode: error.code, skippedCount: pendingDialogueCount, completedLineCount: 0, remainingLineCount: pendingDialogueCount, failures: [] },
              });
            }
            // 默认旁白读取或注册失败时，继续回落到自动设计流程，不阻断整集。
          }
        }
        progress(29 + Math.round((index / toDesign.length) * 5), `音色 · 自动设计 ${index + 1} / ${toDesign.length}：${role.name}`);
        let seed = randomInt(1, 2 ** 31 - 1);
        while (usedSeeds.has(seed)) seed = randomInt(1, 2 ** 31 - 1);
        usedSeeds.add(seed);
        try {
          const audio = await runDesignClip(config, { roleId: role.roleId, text: role.transcript, instruction: role.instruction, seed, jobId: task.id });
          if (shouldCancel()) throw cancelledError();
          const { wav, durationMs } = await transcodeReference(audio.buffer, { enforceDuration: false });
          if (shouldCancel()) throw cancelledError();
          const locked = await lockVoiceReference(config, {
            projectId: task.projectId,
            roleId: role.roleId,
            wav,
            transcript: role.transcript,
            description: role.designDescription,
            seed: Number.isSafeInteger(audio.seed) ? audio.seed : seed,
            source: 'design',
            auto: true,
            durationMs,
          });
          if (locked?.reference?.audioHash && /^[a-f0-9]{64}$/.test(locked.reference.audioHash) && !Number.isFinite(locked.reference.f0Hz)) {
            try {
              const f0Hz = await extractVoicePitchFromFile(referenceFilePath(locked.reference.audioHash), { cacheKey: `ref:${locked.reference.audioHash}` });
              if (Number.isFinite(f0Hz)) setReferencePitch(task.projectId, role.roleId, locked.reference.referenceId, f0Hz);
            } catch { /* best-effort pitch metadata */ }
          }
          autoDesigned.push(role);
        } catch (error) {
          if (error?.code === 'TASK_CANCELLED') throw cancelledError();
          if (isBreezeConnectionError(error)) {
            throw Object.assign(new Error(error.message || 'Breeze 服务连不上'), {
              code: 'BREEZE_UNREACHABLE',
              details: { causeCode: error.code, skippedCount: pendingDialogueCount, completedLineCount: 0, remainingLineCount: pendingDialogueCount, failures: [] },
            });
          }
          const message = error?.message || '音色设计失败';
          setRoleAutoError(task.projectId, role.roleId, message);
          failedRoles.push({
            roleId: role.roleId,
            name: role.name,
            lineCount: role.lineCount,
            hasVoiceDescription: role.hasVoiceDescription,
            voiceDescription: role.voiceDescription,
            reason: `自动设计没成功：${message}`,
          });
        }
      }
      const afterState = getProject(task.projectId)?.state || {};
      const lockedVoiceMap = generationVoiceMap(config, afterState);
      const speakers = [...new Set((afterState.scenes || []).flatMap((scene) => (scene.lines || []).filter((line) => line.type === 'dialogue' && line.speakerId).map((line) => line.speakerId)))];
      const hasAnyLockedSpeaker = speakers.some((id) => Boolean(lockedVoiceMap[id]));
      if (failedRoles.length && !hasAnyLockedSpeaker) throw voiceNotReadyError(failedRoles);

      const fallbackRoles = autoDesigned.filter((role) => role.usedFallbackDescription);
      const notes = [];
      if (libraryAssigned.length) notes.push(`旁白已自动复用个人声优库默认旁白「${libraryAssigned[0].libraryName}」`);
      if (autoDesigned.length) notes.push(`已为 ${autoDesigned.length} 个角色自动设计并锁定 Breeze 参考音（标记为「自动选角」，可在角色音色页试听或更换）：${autoDesigned.map((role) => role.name).join('、')}`);
      if (fallbackRoles.length) notes.push(`${fallbackRoles.length} 个角色缺少声音描述，已按默认中性声线自动设计：${fallbackRoles.map((role) => role.name).join('、')}`);
      if (failedRoles.length) notes.push(`${failedRoles.length} 个角色自动选角失败，相关台词未生成（请在角色音色页设计或上传参考音）：${failedRoles.map((role) => `${role.name}（${role.reason.replace(/^自动设计没成功：/, '')}）`).join('、')}`);
      updatePersistentTask(task.id, {
        payload: {
          castingNotes: notes,
          failedVoiceRoleIds: failedRoles.map((role) => role.roleId),
          breezeAutoCast: {
            designedCount: autoDesigned.length,
            failedCount: failedRoles.length,
            fallbackCount: fallbackRoles.length,
            roleIds: autoDesigned.map((role) => role.roleId),
          },
        },
      });
      done('音色');
    }
  }
  if (!skip('音色')) {
    const project = getProject(task.projectId);
    const { assignments, notes } = planCasting(project?.state?.characters, effectiveVoiceMap(config, project?.state), config.provider, config.resourceId, { scenes: project?.state?.scenes });
    // 选角说明存进 payload（浅合并），导出阶段并入“需注意”；断点续跑不丢。
    updatePersistentTask(task.id, { payload: { castingNotes: notes } });
    const count = Object.keys(assignments).length;
    if (count) {
      progress(31, `音色 · 自动映射 ${count} 个角色（预设音色，可在角色音色页修改）`);
      updateProject(task.projectId, { trustedAudio: true, state: { ...project.state, voiceMap: { ...project.state.voiceMap, ...assignments } } });
    }
    done('音色');
  }

  // Stage 3: 生成 - rebuild the missing-line list from live project state,
  // then run the shared per-request pipeline scene by scene. Requests without
  // a voiceId are skipped and reported in the attention list rather than
  // burning a doomed synthesis call.
  if (!skip('生成')) {
    const project = getProject(task.projectId);
    const state = project.state;
    // Breeze 下锁了参考音的角色算作已绑定（voiceId 在生成时解析成注册的 Breeze voice）。
    const allRequests = buildGenerationRequests({ ...state, voiceMap: generationVoiceMap(config, state) }, { needGeneration: needsGenerationPredicate(config, state) });
    const requests = allRequests.filter((request) => request.voiceId);
    const unmapped = allRequests.length - requests.length;
    const results = [];
    let processed = 0;
    // 本集累计计费字数：存进 payload（浅合并），失败重试时累加而不是覆盖，
    // 因为失败那一轮已经付过费的句子在重试时走缓存、不会再返回 usage。
    // 同理累计：新生成句数、缓存命中句数、缺 usage 的新生成句数。
    const recordBilled = (sceneResults) => {
      const summary = summarizeBilling(sceneResults);
      const prior = getPersistentTask(task.id)?.payload || {};
      updatePersistentTask(task.id, { payload: {
        ...(summary.billedCharacters === null ? {} : { billedCharacters: (prior.billedCharacters || 0) + summary.billedCharacters }),
        freshCount: (prior.freshCount || 0) + summary.freshCount,
        cacheHits: (prior.cacheHits || 0) + summary.cacheHits,
        missingUsageCount: (prior.missingUsageCount || 0) + summary.missingUsageCount,
        // 逐句记录实际使用的音色（以及是否命中缓存、计费字数），跨场景/重试累计。
        lineResults: [...(prior.lineResults || []), ...sceneResults.map((item) => ({
          lineId: item.lineId, sceneId: item.sceneId, voiceId: item.voiceId || '', cached: Boolean(item.cached),
          contentHash: item.contentHash, billedCharacters: Number.isFinite(item.usage?.billedCharacters) ? item.usage.billedCharacters : null,
        }))],
      } });
    };
    const byScene = new Map();
    for (const request of requests) {
      if (!byScene.has(request.sceneId)) byScene.set(request.sceneId, []);
      byScene.get(request.sceneId).push(request);
    }
    for (const [sceneId, sceneRequests] of byScene) {
      if (shouldCancel()) throw cancelledError();
      const scene = state.scenes.find((item) => item.id === sceneId);
      const outcome = await runGeneration(config, sceneRequests, {
        projectId: task.projectId,
        sceneId,
        jobId: task.id,
        onProgress: ({ index, total, message }) => progress(35 + Math.round(((processed + index) / Math.max(1, requests.length)) * 40), `生成 · ${scene?.title || '场景'} · ${message}`),
        shouldCancel,
      });
      if (outcome.status === 'cancelled') throw cancelledError();
      results.push(...outcome.results);
      recordBilled(outcome.results);
      if (outcome.status === 'unreachable') {
        // Breeze 挂了：整个一键成片失败一次（不逐句失败）；已完成的句子照样写入，
        // 重试时缓存命中。生成阶段检查点不写。
        applyResultsToProject(task.projectId, '', results);
        throw Object.assign(new Error(outcome.error), { code: 'BREEZE_UNREACHABLE', details: { causeCode: outcome.causeCode, skippedCount: outcome.skippedCount + requests.length - processed - sceneRequests.length, completedLineCount: results.length, remainingLineCount: requests.length - results.length, failures: outcome.failures } });
      }
      if (outcome.failures.length) {
        // Successful lines (this scene AND earlier scenes) are applied so a
        // retry only pays for the failures; the stage checkpoint is
        // intentionally NOT written.
        applyResultsToProject(task.projectId, '', results);
        throw new Error(`生成阶段有 ${outcome.failures.length} 句失败（${outcome.failures[0].error}）；已完成的句子已写入项目，重试将只补缺失句${unmapped ? `，另有 ${unmapped} 句因角色未绑定音色被跳过` : ''}`);
      }
      processed += sceneRequests.length;
    }
    applyResultsToProject(task.projectId, '', results);
    done('生成');
  }

  // Stage 4: 素材 - auto-bind unbound sound events (ambient / sfx / music) from
  // the builtin CC0 library + project assets; optionally fall back to AI SFX
  // generation when the user configured a custom sound endpoint. Individual
  // unmatched or failed sound events never block episode export — they land in
  // the attention list for the creator to swap or fill in later.
  if (!skip('素材')) {
    if (shouldCancel()) throw cancelledError();
    const project = getProject(task.projectId);
    const state = project?.state || {};
    const hasUnboundSounds = (state.scenes || []).some((scene) => (scene.lines || []).some((line) => isSoundEvent(line) && !line.assetUrl));
    if (!hasUnboundSounds) {
      done('素材');
    } else {
      progress(76, '素材 · 正在匹配声音素材库');
      const builtinAssets = await listBuiltin();
      if (shouldCancel()) throw cancelledError();
      const plan = planSoundAssets(state, builtinAssets, config);
      const bindings = new Map();
      const newAssets = new Map();
      for (const item of plan.matched) bindings.set(item.lineId, item.asset);
      if (bindings.size) applySoundBindingsToProject(task.projectId, bindings, []);

      let boundFromGenerated = 0;
      let generatedClips = 0;
      let generatedCacheHits = 0;
      const failedSounds = [];
      if (plan.toGenerate.length) {
        const generatedByKey = new Map();
        const failedByKey = new Map();
        let serviceUnreachable = '';
        for (let index = 0; index < plan.toGenerate.length; index += 1) {
          if (shouldCancel()) {
            if (newAssets.size) applySoundBindingsToProject(task.projectId, bindings, [...newAssets.values()]);
            throw cancelledError();
          }
          const item = plan.toGenerate[index];
          const dedupeKey = `${item.type}|${item.durationMs}|${item.prompt}`;
          if (generatedByKey.has(dedupeKey)) {
            bindings.set(item.lineId, generatedByKey.get(dedupeKey));
            boundFromGenerated += 1;
            continue;
          }
          if (failedByKey.has(dedupeKey)) {
            failedSounds.push({ ...item, error: failedByKey.get(dedupeKey) });
            continue;
          }
          if (serviceUnreachable) {
            failedSounds.push({ ...item, error: serviceUnreachable });
            continue;
          }
          progress(77 + Math.round((index / plan.toGenerate.length) * 7), `素材 · AI 生成 ${index + 1} / ${plan.toGenerate.length}：${item.prompt.slice(0, 18)}`);
          try {
            const clip = await generateSound(config, { prompt: item.prompt, durationMs: item.durationMs, type: item.type });
            const asset = buildGeneratedProjectAsset(item, clip, config);
            generatedByKey.set(dedupeKey, asset);
            newAssets.set(asset.id, asset);
            bindings.set(item.lineId, asset);
            boundFromGenerated += 1;
            generatedClips += 1;
            if (clip.cached) generatedCacheHits += 1;
          } catch (error) {
            const message = error.name === 'AbortError' ? '音效生成请求超时' : (error.message || '音效生成失败');
            failedByKey.set(dedupeKey, message);
            failedSounds.push({ ...item, error: message });
            if (isSfxConnectionError(error)) serviceUnreachable = `音效生成服务不可达（${message}）`;
          }
        }
        applySoundBindingsToProject(task.projectId, bindings, [...newAssets.values()]);
      }

      const soundNotes = failedSounds.length
        ? [`${failedSounds.length} 个声音事件 AI 生成失败，未进入成片（可在工作台手动获取素材）：${formatSoundPreview(failedSounds)}`]
        : [];
      updatePersistentTask(task.id, {
        payload: {
          soundNotes,
          failedSoundLineIds: failedSounds.map((item) => item.lineId),
          soundSummary: {
            total: plan.totalCount,
            alreadyBound: plan.alreadyBoundCount,
            boundFromLibrary: plan.matched.length,
            boundFromGenerated,
            generatedClips,
            generatedCacheHits,
            failed: failedSounds.length,
            unmatched: plan.unmatched.length,
          },
        },
      });
      done('素材');
    }
  }

  // Stage 5: 体检 - media health report + acoustic voice-drift check feed the attention list.
  if (!skip('体检')) {
    if (shouldCancel()) throw cancelledError();
    progress(85, '体检 · 正在检查音频文件健康与声纹一致性');
    await inspectMedia(getProject(task.projectId));
    if (shouldCancel()) throw cancelledError();
    await checkDrift(task.projectId, config).catch(() => null);
    done('体检');
  }

  // Stage 6: 导出 - render the episode; the completion message carries the
  // URL plus a plain-text attention list for everything automation could not
  // finish (missing voices, stale lines, unbound sounds, invalid files).
  if (!skip('导出')) {
    progress(87, '导出 · 正在渲染整集');
    const project = getProject(task.projectId);
    const media = await inspectMedia(project);
    const report = await exportTimeline({
      project: getProject(task.projectId), targetLufs: config.targetLufs,
      shouldCancel, onProgress: ({ progress: percent, message }) => progress(87 + Math.round(percent * 0.12), `导出 · ${message}`),
    });
    const finalProject = getProject(task.projectId);
    const billing = getPersistentTask(task.id)?.payload || {};
    const usageNotes = billing.missingUsageCount ? [`${billing.missingUsageCount} 句新生成的语音没有返回计费字数：计费字数 ${billing.billedCharacters ?? 0} 只是已知部分（服务端日志里有 [doubao-tts] 调试行）`] : [];
    const failedSoundLineIds = new Set(billing.failedSoundLineIds || []);
    const failedVoiceRoleIds = new Set(billing.failedVoiceRoleIds || []);
    const attention = [
      ...(billing.castingNotes || []),
      ...(billing.soundNotes || []),
      ...usageNotes,
      ...buildAttentionList(finalProject, media, config, { failedSoundLineIds, failedVoiceRoleIds }),
    ];
    const attentionNote = attention.length ? `\n需注意：\n${attention.join('\n')}` : '';
    const breezeAutoCast = billing.breezeAutoCast || null;
    const castNote = breezeAutoCast?.designedCount ? `，自动选角 ${breezeAutoCast.designedCount} 个角色` : '';
    const soundSummary = billing.soundSummary || null;
    const autoBoundTotal = (soundSummary?.boundFromLibrary || 0) + (soundSummary?.boundFromGenerated || 0);
    const soundNote = autoBoundTotal
      ? `，自动配齐 ${autoBoundTotal} 条声音素材${soundSummary?.boundFromGenerated ? `（素材库 ${soundSummary.boundFromLibrary}、AI 生成 ${soundSummary.boundFromGenerated}）` : ''}`
      : '';
    const cacheNote = billing.cacheHits ? `，${billing.cacheHits} 句复用缓存（未调用接口、不计费）` : '';
    let attributionUrl = '';
    let srtUrl = '';
    let lrcUrl = '';
    try {
      const baseName = String(report.name || '').replace(/\.[^.]+$/, '');
      if (baseName) {
        const publish = finalProject?.state?.publishSettings || {};
        const sidecars = await writeSidecarSubtitles({
          project: finalProject,
          timeline: report,
          baseName,
          title: finalProject?.name || '作品',
          artist: publish.author || '声场',
          album: finalProject?.name || '',
          includeSpeaker: publish.includeSpeaker !== false,
        });
        srtUrl = sidecars.srtUrl || '';
        lrcUrl = sidecars.lrcUrl || '';
      }
    } catch { /* subtitle sidecar is best-effort */ }
    try {
      const lines = (finalProject?.state?.scenes || []).flatMap((scene) => scene.lines || []);
      const usesBuiltin = lines.some((line) => isSoundEvent(line) && String(line.assetId || '').startsWith('builtin-'));
      const builtinIndex = usesBuiltin
        ? (deps.listBuiltin ? new Map((await listBuiltin()).map((asset) => [asset.id, asset])) : await ensureBuiltinAssets())
        : new Map();
      const baseName = String(report.name || '').replace(/\.[^.]+$/, '');
      if (baseName) {
        const attribution = buildAttribution({ lines, assets: finalProject?.state?.assets || [], builtinIndex });
        await mkdir(runtimePaths.EXPORT_DIR, { recursive: true });
        await writeFile(path.join(runtimePaths.EXPORT_DIR, `${baseName}-来源清单.txt`), `${attribution}\n`, 'utf8');
        attributionUrl = `/media/exports/${encodeURIComponent(`${baseName}-来源清单.txt`)}`;
      }
    } catch { /* attribution is best-effort; the export itself is done */ }
    done('导出');
    const finalStaleCount = staleLineCount(config, finalProject);
    try {
      recordProjectExport({
        projectId: task.projectId,
        scope: 'full',
        format: 'mp3',
        title: `${finalProject?.name || '作品'} · 整集`,
        filename: report.name,
        url: report.url,
        attributionUrl,
        srtUrl,
        lrcUrl,
        durationMs: report.durationMs,
        sceneCount: report.sceneCount,
        trackCount: report.trackCount || 0,
        sizeBytes: report.sizeBytes || 0,
        lufs: report.lufs ?? null,
        targetLufs: report.targetLufs ?? config.targetLufs ?? null,
        staleLineCount: finalStaleCount,
        taskId: task.id,
      });
    } catch { /* export history write is best-effort */ }
    updatePersistentTask(task.id, {
      status: 'completed', progress: 100, completedAt: Date.now(),
      message: `一键成片完成：${report.sceneCount} 个场景已导出${castNote}${soundNote}${cacheNote}${attention.length ? `，${attention.length} 项待处理` : ''}${attentionNote}`,
      result: {
        url: report.url, name: report.name,
        ...(attributionUrl ? { attributionUrl } : {}),
        ...(srtUrl ? { srtUrl } : {}),
        ...(lrcUrl ? { lrcUrl } : {}),
        sceneCount: report.sceneCount, durationMs: report.durationMs, scenes: report.scenes || [], segments: report.segments || [],
        lufs: report.lufs ?? null, lufsReason: report.lufsReason ?? null, targetLufs: report.targetLufs ?? config.targetLufs ?? null,
        staleLineCount: finalStaleCount, attention, stages: completedStages,
        ...(breezeAutoCast ? { breezeAutoCast } : {}),
        ...(soundSummary ? { soundSummary } : {}),
        billedCharacters: billing.billedCharacters ?? null, freshCount: billing.freshCount ?? 0, cacheHits: billing.cacheHits ?? 0, missingUsageCount: billing.missingUsageCount ?? 0, results: billing.lineResults || [],
      },
    });
  }
}

// 只标记豆包 2.0 官方音色（*_uranus_bigtts）；demo / 克隆音色不适用这张白名单。
export function flagUndirectableVoices(voiceMap, characterIds) {
  return (characterIds || Object.keys(voiceMap || {}))
    .map((characterId) => ({ characterId, voiceId: voiceMap?.[characterId] }))
    .filter((item) => /_uranus_bigtts$/.test(item.voiceId || '') && voiceDirectability(item.voiceId) !== true)
    .map((item) => ({ ...item, directable: voiceDirectability(item.voiceId) }));
}

function buildAttentionList(project, mediaReport, config = {}, { failedSoundLineIds = new Set(), failedVoiceRoleIds = new Set() } = {}) {
  const attention = [];
  const state = { ...project.state, voiceMap: generationVoiceMap(config, project.state) };
  const speakers = [...new Set((state.scenes || []).flatMap((scene) => (scene.lines || []).filter((line) => line.type === 'dialogue' && line.speakerId).map((line) => line.speakerId)))];
  const unmappedVoices = speakers.filter((id) => !state.voiceMap?.[id] && !failedVoiceRoleIds.has(id));
  if (unmappedVoices.length) attention.push(`${unmappedVoices.length} 个角色未绑定音色（相关台词未生成）`);
  const notDirectable = flagUndirectableVoices(state.voiceMap, speakers);
  if (notDirectable.length) attention.push(`${notDirectable.length} 个角色的音色未确认可导演（情绪/节奏指令可能不生效）：${notDirectable.map((item) => `${item.characterId}=${item.voiceId}${item.directable === false ? '（实测不可导演）' : '（未验证）'}`).join('、')}`);
  const stale = staleLineCount(config, project);
  if (stale) attention.push(`${stale} 句音频已过期（台词或表演参数改过），进入成片的是旧音频`);
  const missing = (state.scenes || []).flatMap((scene) => (scene.lines || []).filter((line) => line.type === 'dialogue' && !line.audioUrl));
  if (missing.length) attention.push(`${missing.length} 句对白没有音频，未进入成片`);
  const unboundSounds = (state.scenes || []).flatMap((scene) => (scene.lines || []).filter((line) => isSoundEvent(line) && !line.assetUrl && !failedSoundLineIds.has(line.id)));
  if (unboundSounds.length) {
    const hint = config?.sfxProvider === 'custom' && !isCustomSfxConfigured(config)
      ? '自定义音效服务未配置完整，可在设置页补全接口地址或在工作台手动绑定'
      : isCustomSfxConfigured(config)
        ? '可在工作台手动绑定素材'
        : '可在工作台手动绑定，或在设置中配置音效生成服务';
    attention.push(`${unboundSounds.length} 个声音事件未匹配到素材，未进入成片（${hint}）：${formatSoundPreview(unboundSounds)}`);
  }
  const invalid = mediaReport?.scenes?.reduce((sum, scene) => sum + (scene.invalidFileCount || 0), 0);
  if (invalid) attention.push(`${invalid} 个音频文件无法解码，请重新生成或重新绑定`);
  const drifted = (state.scenes || []).flatMap((scene) => (scene.lines || []).filter((line) => (
    line.type === 'dialogue'
    && line.audioUrl
    && line.voiceDrift?.flagged === true
    && (!line.voiceDrift.audioHash || !line.audioHash || line.voiceDrift.audioHash === line.audioHash)
    && !(line.driftAcknowledgedHash && line.driftAcknowledgedHash === line.audioHash)
  )));
  if (drifted.length) attention.push(`${drifted.length} 句对白疑似音色偏离，建议在「制作中心 · 审听修句」试听对比或重摇`);
  return attention;
}
