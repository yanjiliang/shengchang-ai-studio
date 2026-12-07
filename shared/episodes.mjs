// 分集（Episode）纯逻辑模块：服务端与前端共享同一套数据结构、自动分集和重拆重映射规则。
// 旧项目没有 episodes（为空数组）时完全向后兼容：整部作品视为一整集。

const MAX_EPISODE_TITLE = 80;
const MAX_EPISODE_SUMMARY = 300;

export function sceneDialogueStats(scene) {
  let dialogueCount = 0;
  let voicedCount = 0;
  let staleCount = 0;
  let charCount = 0;
  for (const line of scene?.lines || []) {
    if (line.type !== 'dialogue') continue;
    dialogueCount += 1;
    charCount += Array.from(String(line.text || '')).length;
    if (line.audioUrl) {
      voicedCount += 1;
      if (line.stale === true || line.audioStale === true) staleCount += 1;
    }
  }
  return { dialogueCount, voicedCount, staleCount, missingCount: dialogueCount - voicedCount, charCount };
}

/**
 * 规范化分集列表：
 * - 只保留当前仍存在的 sceneId；
 * - 每个场景最多归属一个分集（先到先得）；
 * - 补齐 number（1..N）、title 与时间戳。
 */
export function normalizeEpisodes(episodes = [], scenes = []) {
  if (!Array.isArray(episodes) || episodes.length === 0) return [];
  const validSceneIds = new Set((scenes || []).map((scene) => scene.id));
  const assigned = new Set();
  const now = Date.now();
  const out = [];
  for (const raw of episodes) {
    if (!raw || typeof raw !== 'object') continue;
    const id = String(raw.id || '').trim() || `ep-${out.length + 1}`;
    const sceneIds = [];
    for (const sceneId of Array.isArray(raw.sceneIds) ? raw.sceneIds : []) {
      const sid = String(sceneId || '');
      if (!sid || !validSceneIds.has(sid) || assigned.has(sid)) continue;
      assigned.add(sid);
      sceneIds.push(sid);
    }
    const number = out.length + 1;
    const title = String(raw.title || '').trim().slice(0, MAX_EPISODE_TITLE) || `第 ${number} 集`;
    const summary = String(raw.summary || '').trim().slice(0, MAX_EPISODE_SUMMARY);
    out.push({
      id,
      number,
      title,
      summary,
      sceneIds,
      createdAt: Number.isFinite(Number(raw.createdAt)) ? Number(raw.createdAt) : now,
      updatedAt: Number.isFinite(Number(raw.updatedAt)) ? Number(raw.updatedAt) : now,
    });
  }
  return out;
}

/**
 * 返回尚未归入任何分集的场景（保持原顺序）。
 */
export function unassignedScenes(scenes = [], episodes = []) {
  const assigned = new Set();
  for (const ep of episodes || []) {
    for (const sid of ep.sceneIds || []) assigned.add(sid);
  }
  return (scenes || []).filter((scene) => !assigned.has(scene.id));
}

/**
 * 解析分集对应的场景对象数组（按 episode.sceneIds 顺序）。
 */
export function resolveEpisodeScenes(episode, scenes = []) {
  if (!episode) return [];
  const byId = new Map((scenes || []).map((scene) => [scene.id, scene]));
  return (episode.sceneIds || []).map((id) => byId.get(id)).filter(Boolean);
}

/**
 * 统计单集的对白/音频/过期/时长进度。
 */
export function episodeStats(episode, scenes = [], mediaReport = null) {
  const epScenes = resolveEpisodeScenes(episode, scenes);
  const mediaByScene = new Map((mediaReport?.scenes || []).map((item) => [item.sceneId, item]));
  let dialogueCount = 0;
  let voicedCount = 0;
  let staleCount = 0;
  let charCount = 0;
  let voicedSceneCount = 0;
  let durationMs = 0;
  for (const scene of epScenes) {
    const s = sceneDialogueStats(scene);
    dialogueCount += s.dialogueCount;
    voicedCount += s.voicedCount;
    staleCount += s.staleCount;
    charCount += s.charCount;
    if (s.voicedCount > 0) voicedSceneCount += 1;
    durationMs += Number(mediaByScene.get(scene.id)?.durationMs) || 0;
  }
  return {
    sceneCount: epScenes.length,
    voicedSceneCount,
    dialogueCount,
    voicedCount,
    missingCount: dialogueCount - voicedCount,
    staleCount,
    charCount,
    durationMs,
  };
}

function chapterKeyOf(scene) {
  if (scene?.sourceBookId && Number.isInteger(scene?.sourceChapterIndex)) {
    return {
      key: `book:${scene.sourceBookId}:${scene.sourceChapterIndex}`,
      label: String(scene.sourceChapterTitle || '').trim() || `第 ${scene.sourceChapterIndex + 1} 章`,
    };
  }
  const title = String(scene?.title || '').trim();
  const sep = title.indexOf(' · ');
  if (sep > 0) {
    const prefix = title.slice(0, sep).trim();
    if (prefix) return { key: `prefix:${prefix}`, label: prefix };
  }
  return null;
}

/**
 * 自动分集：
 * - by-chapter：优先按来源章节（sourceBookId + sourceChapterIndex）分组，无章节标记时按标题「章名 · 场名」前缀分组，再无则按 scenesPerEpisode 兜底。
 * - by-count：每 scenesPerEpisode 个场景编为一集。
 * - by-chars：按目标对白字数（targetCharsPerEpisode）顺序切集，尽量把同章节场景留在同一集。
 */
export function autoGroupEpisodes(scenes = [], options = {}) {
  const list = Array.isArray(scenes) ? scenes : [];
  if (!list.length) return [];
  const mode = ['by-chapter', 'by-count', 'by-chars'].includes(options.mode) ? options.mode : 'by-chapter';
  const perEpisode = Math.max(1, Math.min(50, Math.round(Number(options.scenesPerEpisode) || 3)));
  const targetChars = Math.max(300, Math.min(50_000, Math.round(Number(options.targetCharsPerEpisode) || 3000)));
  const now = Date.now();
  const makeId = typeof options.idFactory === 'function' ? options.idFactory : (index) => `ep-${index + 1}-${now.toString(36)}`;

  const groups = [];
  if (mode === 'by-chapter') {
    const hasAnyChapterKey = list.some((scene) => Boolean(chapterKeyOf(scene)));
    if (!hasAnyChapterKey) {
      return autoGroupEpisodes(list, { ...options, mode: 'by-count', scenesPerEpisode: perEpisode });
    }
    for (const scene of list) {
      const info = chapterKeyOf(scene);
      const key = info ? info.key : `scene:${scene.id}`;
      const label = info ? info.label : String(scene.title || '').trim();
      const prev = groups.at(-1);
      if (prev && prev.key === key) {
        prev.sceneIds.push(scene.id);
      } else {
        groups.push({ key, label, sceneIds: [scene.id] });
      }
    }
  } else if (mode === 'by-count') {
    for (let i = 0; i < list.length; i += perEpisode) {
      const slice = list.slice(i, i + perEpisode);
      const firstTitle = String(slice[0]?.title || '').trim();
      groups.push({
        key: `count:${i}`,
        label: slice.length === 1 ? firstTitle : `${firstTitle}${slice.length > 1 ? ` 等 ${slice.length} 场` : ''}`,
        sceneIds: slice.map((scene) => scene.id),
      });
    }
  } else {
    // by-chars：先按连续章节成块，再贪心装箱到 targetChars
    const blocks = [];
    for (const scene of list) {
      const info = chapterKeyOf(scene);
      const chars = sceneDialogueStats(scene).charCount;
      const prev = blocks.at(-1);
      if (info && prev && prev.key === info.key) {
        prev.sceneIds.push(scene.id);
        prev.chars += chars;
      } else {
        blocks.push({ key: info ? info.key : `scene:${scene.id}`, label: info ? info.label : String(scene.title || '').trim(), sceneIds: [scene.id], chars });
      }
    }
    let current = null;
    for (const block of blocks) {
      if (current && current.chars > 0 && current.chars + block.chars > targetChars) {
        groups.push(current);
        current = null;
      }
      if (!current) current = { label: block.label, sceneIds: [...block.sceneIds], chars: block.chars, labels: [block.label] };
      else {
        current.sceneIds.push(...block.sceneIds);
        current.chars += block.chars;
        if (block.label && !current.labels.includes(block.label)) current.labels.push(block.label);
      }
    }
    if (current) groups.push(current);
    for (const g of groups) {
      if (g.labels?.length > 1) g.label = `${g.labels[0]} — ${g.labels.at(-1)}`;
    }
  }

  return groups.map((group, index) => {
    const number = index + 1;
    const rawLabel = String(group.label || '').trim();
    const title = rawLabel && !rawLabel.startsWith(`第 ${number} 集`) && !rawLabel.startsWith(`第${number}集`)
      ? `第 ${number} 集 · ${rawLabel}`.slice(0, MAX_EPISODE_TITLE)
      : (rawLabel || `第 ${number} 集`).slice(0, MAX_EPISODE_TITLE);
    return {
      id: makeId(index),
      number,
      title,
      summary: '',
      sceneIds: group.sceneIds,
      createdAt: now,
      updatedAt: now,
    };
  });
}

/**
 * 章节或场景重拆后，把分集里引用旧 sceneIds 的位置无缝替换为新 sceneIds。
 * 若同一批旧场景跨越多个分集，新场景挂到第一个受影响分集的首次出现位置，其他分集仅移除旧 ID。
 */
export function remapEpisodesAfterSceneReplacement(episodes = [], oldSceneIds = [], newSceneIds = [], nextScenes = []) {
  if (!Array.isArray(episodes) || !episodes.length) return [];
  const oldSet = new Set(oldSceneIds);
  if (!oldSet.size) return normalizeEpisodes(episodes, nextScenes);
  let inserted = false;
  const remapped = episodes.map((episode) => {
    const nextIds = [];
    for (const sid of episode.sceneIds || []) {
      if (oldSet.has(sid)) {
        if (!inserted) {
          nextIds.push(...newSceneIds);
          inserted = true;
        }
        continue;
      }
      nextIds.push(sid);
    }
    return { ...episode, sceneIds: nextIds, updatedAt: Date.now() };
  });
  return normalizeEpisodes(remapped, nextScenes);
}
