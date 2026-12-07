// 逐章导入与可控重拆用的合并逻辑：
// - 角色按 id 或姓名复用旧 id（文本模型每章可能给出不同的 id），场景里的 speakerId 跟着改；
// - 没在本章出现的旧角色保留，否则前面章节的台词会失去角色/音色绑定；
// - 旁白始终是 narrator；
// - 用户改过的角色字段由 mergeAnalyzedCharacters 保留；
// - 单章/单场重拆原地替换旧场景、重编号并同步更新分集 sceneIds，且完整保留已锁定的参考音色。
import { mergeAnalyzedCharacters } from './character-meta.js';
import { remapEpisodesAfterSceneReplacement } from '../shared/episodes.mjs';

export function mergeAppendedAnalysis(state, analyzed) {
  const previousCharacters = state?.characters || [];
  const byId = new Map(previousCharacters.map((character) => [character.id, character]));
  const byName = new Map(previousCharacters.map((character) => [character.name, character]));
  const characters = [...previousCharacters];
  const idMap = new Map();
  const nameMap = new Map();

  for (const character of analyzed.characters || []) {
    const existing = byId.get(character.id) || byName.get(character.name);
    if (existing) {
      idMap.set(character.id, existing.id);
      nameMap.set(character.name, existing.id);
      continue;
    }
    const fresh = { ...character };
    characters.push(fresh);
    byId.set(fresh.id, fresh);
    byName.set(fresh.name, fresh);
    idMap.set(character.id, fresh.id);
    nameMap.set(character.name, fresh.id);
  }

  // 已有角色的字段更新走同一套“用户手改优先”的规则。
  for (const character of mergeAnalyzedCharacters(previousCharacters, analyzed.characters || [])) {
    const canonicalId = idMap.get(character.id) || character.id;
    const index = characters.findIndex((item) => item.id === canonicalId);
    if (index >= 0) characters[index] = { ...characters[index], ...character, id: canonicalId };
    else characters.push({ ...character, id: canonicalId });
  }

  const scenes = (analyzed.scenes || []).map((scene) => ({
    ...scene,
    lines: (scene.lines || []).map((line) => {
      if (line.type !== 'dialogue') return line;
      if (line.speakerId === 'narrator' || line.speaker === '旁白') return { ...line, speakerId: 'narrator' };
      const mapped = idMap.get(line.speakerId) || nameMap.get(line.speaker);
      return mapped ? { ...line, speakerId: mapped } : line;
    }),
  }));

  return { characters, scenes };
}

/**
 * 全篇替换重拆时也尽量保留已有角色 ID（按 id / 姓名匹配）及已锁定参考音/已配音色的角色，
 * 避免重拆小说后已调好的参考音色失联。
 */
export function preserveVoicesOnReplace(previousState, analyzed) {
  const merged = mergeAppendedAnalysis(previousState, analyzed);
  const voiceRefs = previousState?.voiceReferences || {};
  const voiceMap = previousState?.voiceMap || {};
  const activeSpeakerIds = new Set();
  for (const scene of merged.scenes) {
    for (const line of scene.lines || []) {
      if (line.type === 'dialogue' && line.speakerId) activeSpeakerIds.add(line.speakerId);
    }
  }
  const analyzedNames = new Set((analyzed.characters || []).map((c) => c.name));
  const analyzedIds = new Set((analyzed.characters || []).map((c) => c.id));
  const characters = merged.characters.filter((character) => (
    character.id === 'narrator'
    || activeSpeakerIds.has(character.id)
    || analyzedIds.has(character.id)
    || analyzedNames.has(character.name)
    || Boolean(voiceRefs[character.id])
    || Boolean(voiceMap[character.id])
  ));
  return { characters, scenes: merged.scenes };
}

function findChapterTargetSceneIds(scenes, { bookId, chapterIndex, chapterTitle, previousSceneIds = [], replaceSceneIds = [] }) {
  if (Array.isArray(replaceSceneIds) && replaceSceneIds.length) {
    const explicit = new Set(replaceSceneIds);
    return scenes.filter((scene) => explicit.has(scene.id)).map((scene) => scene.id);
  }
  const matched = [];
  const prevSet = new Set(Array.isArray(previousSceneIds) ? previousSceneIds : []);
  for (const scene of scenes) {
    const byTag = Boolean(bookId) && Number.isInteger(chapterIndex)
      && scene.sourceBookId === bookId && scene.sourceChapterIndex === chapterIndex;
    const byRecord = prevSet.has(scene.id);
    if (byTag || byRecord) matched.push(scene.id);
  }
  if (matched.length) return matched;
  // 兼容升级前导入的旧章节（没有 sourceBookId 和 importedSceneIds）：仅当标题精确或「章名 · 」前缀匹配时替换。
  const cleanTitle = String(chapterTitle || '').trim();
  if (cleanTitle && cleanTitle !== '全文') {
    for (const scene of scenes) {
      const title = String(scene.title || '').trim();
      if (title === cleanTitle || title.startsWith(`${cleanTitle} · `)) matched.push(scene.id);
    }
  }
  return matched;
}

function findChapterInsertIndex(remainingScenes, { bookId, chapterIndex }) {
  if (!bookId || !Number.isInteger(chapterIndex)) return remainingScenes.length;
  let lastBefore = -1;
  let firstAfter = -1;
  for (let i = 0; i < remainingScenes.length; i += 1) {
    const scene = remainingScenes[i];
    if (scene.sourceBookId !== bookId || !Number.isInteger(scene.sourceChapterIndex)) continue;
    if (scene.sourceChapterIndex < chapterIndex) lastBefore = i;
    else if (scene.sourceChapterIndex > chapterIndex && firstAfter === -1) firstAfter = i;
  }
  if (lastBefore >= 0) return lastBefore + 1;
  if (firstAfter >= 0) return firstAfter;
  return remainingScenes.length;
}

/**
 * 原地重拆单章或指定场景：
 * - 复用并保留全部已有角色 ID、已锁定的 voiceReferences / voiceReferenceHistory / voiceMap；
 * - 仅替换目标场景，保持其他章节的场景顺序与已生成音频完全不变；
 * - 自动把分集（state.episodes）中的旧场景 ID 替换为新场景 ID；
 * - 清理被替换旧台词的孤立 lineTakes。
 */
export function replaceChapterScenes(state, analyzed, {
  bookId = '',
  chapterIndex = null,
  chapterTitle = '',
  previousSceneIds = [],
  replaceSceneIds = [],
  labelScenes = null,
} = {}) {
  const currentScenes = Array.isArray(state?.scenes) ? state.scenes : [];
  const targetIds = findChapterTargetSceneIds(currentScenes, { bookId, chapterIndex, chapterTitle, previousSceneIds, replaceSceneIds });
  const targetSet = new Set(targetIds);

  // 如果是单场重拆且没显式传章节元信息，沿用被替换首场的章节归属标记
  const firstReplaced = currentScenes.find((scene) => targetSet.has(scene.id)) || null;
  const effectiveBookId = bookId || firstReplaced?.sourceBookId || '';
  const effectiveChapterIndex = Number.isInteger(chapterIndex)
    ? chapterIndex
    : (Number.isInteger(firstReplaced?.sourceChapterIndex) ? firstReplaced.sourceChapterIndex : null);
  const effectiveChapterTitle = String(chapterTitle || firstReplaced?.sourceChapterTitle || '').trim();

  const merged = mergeAppendedAnalysis(state, analyzed);
  const labeled = typeof labelScenes === 'function' ? labelScenes(merged.scenes, effectiveChapterTitle) : merged.scenes;
  const taggedNewScenes = labeled.map((scene) => ({
    ...scene,
    ...(effectiveBookId && effectiveChapterIndex !== null ? {
      sourceBookId: effectiveBookId,
      sourceChapterIndex: effectiveChapterIndex,
      sourceChapterTitle: effectiveChapterTitle,
    } : {}),
  }));

  const firstTargetPos = targetIds.length ? currentScenes.findIndex((scene) => targetSet.has(scene.id)) : -1;
  const remainingScenes = currentScenes.filter((scene) => !targetSet.has(scene.id));
  const insertAt = firstTargetPos >= 0
    ? firstTargetPos
    : findChapterInsertIndex(remainingScenes, { bookId: effectiveBookId, chapterIndex: effectiveChapterIndex });

  const combined = [
    ...remainingScenes.slice(0, insertAt),
    ...taggedNewScenes,
    ...remainingScenes.slice(insertAt),
  ].map((scene, index) => ({ ...scene, number: String(index + 1).padStart(2, '0') }));

  // 清理被替换旧场景下孤立的 lineTakes
  const removedLineIds = new Set();
  for (const scene of currentScenes) {
    if (!targetSet.has(scene.id)) continue;
    for (const line of scene.lines || []) removedLineIds.add(line.id);
  }
  const nextLineTakes = { ...(state?.lineTakes || {}) };
  for (const lineId of removedLineIds) delete nextLineTakes[lineId];

  const newSceneIds = taggedNewScenes.map((scene) => scene.id);
  const nextEpisodes = remapEpisodesAfterSceneReplacement(state?.episodes || [], targetIds, newSceneIds, combined);

  return {
    state: {
      ...state,
      characters: merged.characters,
      scenes: combined,
      episodes: nextEpisodes,
      lineTakes: nextLineTakes,
      breakdown: analyzed.breakdown ?? state?.breakdown,
    },
    replacedSceneIds: targetIds,
    newScenes: taggedNewScenes,
    insertAt,
  };
}
