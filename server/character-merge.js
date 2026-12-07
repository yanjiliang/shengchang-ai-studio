// 角色合并：把拆解中误拆为两个角色的说话人原子合并为一个。
// - 禁止删除旁白（sourceRoleId === 'narrator'），但允许把多余角色合并进旁白。
// - 保留迁移台词的 audioUrl，由 annotateStaleness 自动判定是否需重渲，不悄悄删掉已有音频。
// - 迁移句清掉旧 voiceDrift / driftAcknowledgedHash，等待下次复检或重配。
import { getProject, listPersistentTasks, updateProject } from './database.js';
import { pushReferenceHistory } from './voice-references.js';

const ACTIVE = new Set(['queued', 'running']);

export class CharacterMergeError extends Error {
  constructor(message, { status = 400, code = 'CHARACTER_MERGE_INVALID' } = {}) {
    super(message);
    this.name = 'CharacterMergeError';
    this.status = status;
    this.code = code;
  }
}

function knownMeta(value) {
  return Boolean(value) && value !== '未知';
}

function rebuildSceneCast(lines = []) {
  const seen = new Set();
  const names = [];
  for (const line of lines) {
    if (line?.type !== 'dialogue') continue;
    const name = String(line.speaker || line.speakerId || '').trim();
    if (!name || seen.has(name)) continue;
    seen.add(name);
    names.push(name);
  }
  return names.join(' / ');
}

export function mergeProjectCharacters(state, { sourceRoleId, targetRoleId, keepVoice = 'target' } = {}) {
  const sourceId = String(sourceRoleId || '').trim();
  const targetId = String(targetRoleId || '').trim();
  if (!sourceId || !targetId) throw new CharacterMergeError('请指定要合并的源角色和目标角色', { code: 'CHARACTER_MERGE_INVALID' });
  if (sourceId === targetId) throw new CharacterMergeError('不能把角色合并到自己', { code: 'CHARACTER_MERGE_INVALID' });
  if (sourceId === 'narrator') throw new CharacterMergeError('不能删除旁白角色，可以把多余角色合并到旁白中', { code: 'CANNOT_MERGE_NARRATOR' });
  const voicePolicy = keepVoice === 'source' ? 'source' : 'target';

  const characters = Array.isArray(state?.characters) ? state.characters : [];
  const source = characters.find((item) => item?.id === sourceId);
  const target = characters.find((item) => item?.id === targetId);
  if (!source || !target) throw new CharacterMergeError('角色不存在', { status: 404, code: 'ROLE_NOT_FOUND' });

  let mergedLineCount = 0;
  let affectedSceneCount = 0;
  const scenes = (state?.scenes || []).map((scene) => {
    let sceneChanged = false;
    const lines = (scene.lines || []).map((line) => {
      if (line?.type !== 'dialogue' || line.speakerId !== sourceId) return line;
      sceneChanged = true;
      mergedLineCount += 1;
      const { voiceDrift: _drift, driftAcknowledgedHash: _ack, ...rest } = line;
      return { ...rest, speakerId: target.id, speaker: target.name || target.id };
    });
    if (!sceneChanged) return scene;
    affectedSceneCount += 1;
    return { ...scene, lines, cast: rebuildSceneCast(lines) || scene.cast || '' };
  });

  const voiceMap = { ...(state?.voiceMap || {}) };
  if (voicePolicy === 'source' && voiceMap[sourceId]) voiceMap[targetId] = voiceMap[sourceId];
  delete voiceMap[sourceId];

  const voiceReferences = { ...(state?.voiceReferences || {}) };
  const voiceReferenceHistory = { ...(state?.voiceReferenceHistory || {}) };
  const sourceRef = voiceReferences[sourceId] || null;
  const targetRef = voiceReferences[targetId] || null;
  const sourceHist = Array.isArray(voiceReferenceHistory[sourceId]) ? voiceReferenceHistory[sourceId] : [];
  const targetHist = Array.isArray(voiceReferenceHistory[targetId]) ? voiceReferenceHistory[targetId] : [];

  if (voicePolicy === 'source' && sourceRef) {
    voiceReferences[targetId] = sourceRef;
    let mergedHistory = pushReferenceHistory(targetHist, targetRef, sourceRef.referenceId);
    for (const item of sourceHist) mergedHistory = pushReferenceHistory(mergedHistory, item, sourceRef.referenceId);
    if (mergedHistory.length) voiceReferenceHistory[targetId] = mergedHistory;
  } else {
    const activeId = targetRef?.referenceId || '';
    let mergedHistory = pushReferenceHistory(targetHist, sourceRef, activeId);
    for (const item of sourceHist) mergedHistory = pushReferenceHistory(mergedHistory, item, activeId);
    if (mergedHistory.length) voiceReferenceHistory[targetId] = mergedHistory;
  }
  delete voiceReferences[sourceId];
  delete voiceReferenceHistory[sourceId];

  const nextCharacters = characters
    .filter((item) => item?.id !== sourceId)
    .map((item) => {
      if (item?.id !== targetId) return item;
      const next = { ...item };
      if (!String(next.description || '').trim() && String(source.description || '').trim()) next.description = source.description;
      if (!String(next.voiceDescription || '').trim() && String(source.voiceDescription || '').trim()) next.voiceDescription = source.voiceDescription;
      if (!knownMeta(next.gender) && knownMeta(source.gender)) {
        next.gender = source.gender;
        if (source.genderSource) next.genderSource = source.genderSource;
      }
      if (!knownMeta(next.age) && knownMeta(source.age)) {
        next.age = source.age;
        if (source.ageSource) next.ageSource = source.ageSource;
      }
      if (voiceReferences[targetId]) next.voiceAutoError = '';
      return next;
    });

  return {
    state: {
      ...state,
      scenes,
      characters: nextCharacters,
      voiceMap,
      voiceReferences,
      voiceReferenceHistory,
    },
    mergedLineCount,
    affectedSceneCount,
    sourceRoleId: sourceId,
    targetRoleId: targetId,
    sourceName: source.name || sourceId,
    targetName: target.name || targetId,
    keepVoice: voicePolicy,
  };
}

export function mergeCharactersInProject(projectId, input) {
  const project = getProject(projectId);
  if (!project) throw new CharacterMergeError('项目不存在', { status: 404, code: 'PROJECT_NOT_FOUND' });
  const runningOneClick = listPersistentTasks(projectId, 100).some((task) => task.kind === 'one-click' && ACTIVE.has(task.status));
  if (runningOneClick) throw new CharacterMergeError('一键成片运行中，完成后可合并角色', { status: 409, code: 'ONE_CLICK_RUNNING' });
  const outcome = mergeProjectCharacters(project.state, input);
  const saved = updateProject(projectId, { state: outcome.state, trustedAudio: true });
  return { ...outcome, project: saved };
}
