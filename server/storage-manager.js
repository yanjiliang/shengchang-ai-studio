// 磁盘占用统计、安全缓存清理与成片导出文件管理。
// 核心原则：
// 1. 永远保护所有进行中与已归档作品的引用音频（台词、素材、单句试听、参考音与历史版本）、个人声优库与内置 CC0 素材；
// 2. 有任务排队或运行时拒绝执行磁盘清理（409），避免误删在飞临时文件。
import { existsSync } from 'node:fs';
import { readdir, stat, unlink } from 'node:fs/promises';
import path from 'node:path';
import {
  database,
  deleteAllProjectExportRecords,
  deleteAudioCache,
  deleteProjectExportRecord,
  getProjectExport,
  hasActiveTasks,
  listAudioCache,
  listProjectExports,
  listVoiceLibrary,
  pruneAudioFeatures,
} from './database.js';
import { runtimePaths, safeId } from './media-store.js';

const ACTIVE_TEMP_GRACE_MS = 10 * 60 * 1000;
const PREVIEW_SUFFIX = '-预混.mp3';
const ATTRIBUTION_SUFFIX = '-来源清单.txt';
const EXPORT_PRIMARY_EXT = /\.(mp3|m4b|mp4)$/i;
const SIDECAR_SUFFIX = /(-来源清单\.txt|\.srt|\.lrc|\.vtt)$/i;

function httpError(status, code, message) {
  return Object.assign(new Error(message), { status, code });
}

function parseJson(value, fallback) {
  try { return JSON.parse(value); } catch { return fallback; }
}

function baseOf(url) {
  if (!url || typeof url !== 'string') return '';
  const clean = url.split('?')[0];
  return path.basename(clean);
}

/**
 * 收集全部作品（含已归档）与个人声优库引用的 MEDIA_DIR 文件名集合，
 * 以及每个作品的独立引用集合和需要保留的 audio_features 键集合。
 */
export function collectReferencedMediaFiles() {
  const referenced = new Set();
  const voiceRefs = new Set();
  const byProject = new Map();
  const keepFeatureKeys = new Set();

  const rows = database.prepare('SELECT id, name, archived, state_json FROM projects').all();
  for (const row of rows) {
    const state = parseJson(row.state_json, {});
    const projSet = new Set();
    const mark = (url, isVoice = false) => {
      const name = baseOf(url);
      if (!name || name.startsWith('builtin-')) return;
      referenced.add(name);
      projSet.add(name);
      if (isVoice) voiceRefs.add(name);
    };

    for (const scene of state.scenes || []) {
      for (const line of scene.lines || []) {
        if (line.audioUrl) mark(line.audioUrl);
        if (line.assetUrl) mark(line.assetUrl);
        if (line.audioHash) keepFeatureKeys.add(`line:${line.audioHash}`);
      }
    }
    for (const asset of state.assets || []) {
      if (asset?.url) mark(asset.url);
    }
    if (state.cover?.url) mark(state.cover.url);
    for (const record of Object.values(state.lineTakes || {})) {
      for (const take of record?.takes || []) {
        if (take?.audioUrl) mark(take.audioUrl);
        if (take?.contentHash) keepFeatureKeys.add(`take:${take.contentHash}`);
      }
    }
    for (const ref of Object.values(state.voiceReferences || {})) {
      if (ref?.audioUrl) mark(ref.audioUrl, true);
      if (ref?.audioHash) keepFeatureKeys.add(`ref:${ref.audioHash}`);
    }
    for (const list of Object.values(state.voiceReferenceHistory || {})) {
      if (!Array.isArray(list)) continue;
      for (const ref of list) {
        if (ref?.audioUrl) mark(ref.audioUrl, true);
        if (ref?.audioHash) keepFeatureKeys.add(`ref:${ref.audioHash}`);
      }
    }
    byProject.set(row.id, projSet);
  }

  for (const voice of listVoiceLibrary()) {
    const name = baseOf(voice.audioUrl);
    if (name) {
      referenced.add(name);
      voiceRefs.add(name);
    }
    if (voice.audioHash) keepFeatureKeys.add(`ref:${voice.audioHash}`);
  }

  return { referenced, voiceRefs, byProject, keepFeatureKeys };
}

async function listDirFiles(dir) {
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch {
    return [];
  }
  const files = [];
  for (const entry of entries) {
    if (!entry.isFile()) continue;
    const fullPath = path.join(dir, entry.name);
    const info = await stat(fullPath).catch(() => null);
    if (!info) continue;
    files.push({ name: entry.name, path: fullPath, size: info.size, mtimeMs: info.mtimeMs });
  }
  return files;
}

async function databaseSizeBytes() {
  const dbDir = path.dirname(runtimePaths.MEDIA_DIR);
  let total = 0;
  for (const name of ['shengchang.sqlite', 'shengchang.sqlite-wal', 'shengchang.sqlite-shm']) {
    const info = await stat(path.join(dbDir, name)).catch(() => null);
    if (info) total += info.size;
  }
  return total;
}

function isTempFilename(name) {
  return name.startsWith('.tmp-') || name.startsWith('design-take-');
}

/**
 * 计算完整的磁盘占用统计（全局 + 按作品拆分）。
 */
export async function getStorageSummary() {
  const { referenced, voiceRefs, byProject } = collectReferencedMediaFiles();
  const [mediaFiles, exportFiles, databaseBytes] = await Promise.all([
    listDirFiles(runtimePaths.MEDIA_DIR),
    listDirFiles(runtimePaths.EXPORT_DIR),
    databaseSizeBytes(),
  ]);

  const cacheRows = listAudioCache();
  const cachedFileNames = new Set(cacheRows.map((row) => baseOf(row.url)).filter(Boolean));
  const mediaSizeByName = new Map(mediaFiles.map((file) => [file.name, file.size]));

  let builtinBytes = 0;
  let builtinCount = 0;
  let voiceReferenceBytes = 0;
  let voiceReferenceCount = 0;
  let referencedMediaBytes = 0;
  let referencedMediaCount = 0;
  let cachedUnreferencedBytes = 0;
  let cachedUnreferencedCount = 0;
  let orphanMediaBytes = 0;
  let orphanMediaCount = 0;

  for (const file of mediaFiles) {
    if (file.name.startsWith('builtin-')) {
      builtinBytes += file.size;
      builtinCount += 1;
    } else if (voiceRefs.has(file.name)) {
      voiceReferenceBytes += file.size;
      voiceReferenceCount += 1;
    } else if (referenced.has(file.name)) {
      referencedMediaBytes += file.size;
      referencedMediaCount += 1;
    } else if (cachedFileNames.has(file.name)) {
      cachedUnreferencedBytes += file.size;
      cachedUnreferencedCount += 1;
    } else {
      orphanMediaBytes += file.size;
      orphanMediaCount += 1;
    }
  }

  let previewBytes = 0;
  let previewCount = 0;
  let exportBytes = 0;
  let exportCount = 0;
  for (const file of exportFiles) {
    if (file.name.endsWith(PREVIEW_SUFFIX)) {
      previewBytes += file.size;
      previewCount += 1;
    } else {
      exportBytes += file.size;
      exportCount += 1;
    }
  }

  // 按作品估算占用（同一内容寻址文件若跨作品共享，各自计入该作品视图方便用户理解）
  const projectRows = database.prepare('SELECT id, name, archived FROM projects').all();
  const projects = projectRows.map((row) => {
    const prefix = `${safeId(row.id)}-`;
    let pMediaBytes = 0;
    for (const filename of byProject.get(row.id) || []) {
      pMediaBytes += mediaSizeByName.get(filename) || 0;
    }
    let pExportBytes = 0;
    let pExportCount = 0;
    for (const file of exportFiles) {
      if (!file.name.startsWith(prefix)) continue;
      pExportBytes += file.size;
      if (!file.name.endsWith(PREVIEW_SUFFIX) && !SIDECAR_SUFFIX.test(file.name)) pExportCount += 1;
    }
    return {
      projectId: row.id,
      name: row.name,
      archived: Boolean(row.archived),
      mediaBytes: pMediaBytes,
      exportBytes: pExportBytes,
      exportCount: pExportCount,
      totalBytes: pMediaBytes + pExportBytes,
    };
  });

  const reclaimableBytes = cachedUnreferencedBytes + orphanMediaBytes + previewBytes;
  const totalBytes = databaseBytes + builtinBytes + voiceReferenceBytes + referencedMediaBytes
    + cachedUnreferencedBytes + orphanMediaBytes + previewBytes + exportBytes;

  return {
    totalBytes,
    databaseBytes,
    builtinBytes,
    builtinCount,
    voiceReferenceBytes,
    voiceReferenceCount,
    referencedMediaBytes,
    referencedMediaCount,
    cachedUnreferencedBytes,
    cachedUnreferencedCount,
    orphanMediaBytes,
    orphanMediaCount,
    previewBytes,
    previewCount,
    exportBytes,
    exportCount,
    reclaimableBytes,
    activeTasks: hasActiveTasks(),
    projects,
  };
}

/**
 * 安全执行磁盘清理：
 * - 任何运行/排队中的任务都会阻止清理（409），杜绝竞态误删；
 * - 绝不删除内置素材、声优库文件、任何在用或已归档作品的引用文件。
 */
export async function cleanupStorage({
  clearUnreferencedCache = true,
  clearPreviews = true,
  clearOrphanMedia = true,
  clearExports = false,
  forceTemp = false,
} = {}) {
  if (hasActiveTasks()) {
    throw httpError(409, 'CLEANUP_BLOCKED_BY_ACTIVE_TASK', '当前有制作任务正在运行或排队，请等待完成或取消后再清理磁盘');
  }

  const { referenced, keepFeatureKeys } = collectReferencedMediaFiles();
  const [mediaFiles, exportFiles] = await Promise.all([
    listDirFiles(runtimePaths.MEDIA_DIR),
    listDirFiles(runtimePaths.EXPORT_DIR),
  ]);
  const mediaByName = new Map(mediaFiles.map((file) => [file.name, file]));
  const now = Date.now();

  let freedBytes = 0;
  let deletedFiles = 0;
  let deletedCacheRows = 0;
  const unlinkedNames = new Set();

  // 1. 清理未被引用的音频缓存条目及对应文件（同时清掉指向不存在文件的僵尸缓存行）
  if (clearUnreferencedCache) {
    for (const row of listAudioCache()) {
      const name = baseOf(row.url);
      const file = name ? mediaByName.get(name) : null;
      if (!file) {
        deleteAudioCache(row.content_hash);
        deletedCacheRows += 1;
        continue;
      }
      if (referenced.has(name) || name.startsWith('builtin-')) continue;
      deleteAudioCache(row.content_hash);
      deletedCacheRows += 1;
      try {
        await unlink(file.path);
        freedBytes += file.size;
        deletedFiles += 1;
        unlinkedNames.add(name);
      } catch { /* ignore */ }
    }
  }

  // 2. 清理孤立媒体文件（不在任何作品、声优库或 audio_cache 中）
  if (clearOrphanMedia) {
    const remainingCached = new Set(listAudioCache().map((row) => baseOf(row.url)).filter(Boolean));
    for (const file of mediaFiles) {
      if (unlinkedNames.has(file.name)) continue;
      if (file.name.startsWith('builtin-') || referenced.has(file.name)) continue;
      if (!clearUnreferencedCache && remainingCached.has(file.name)) continue;
      if (isTempFilename(file.name) && !forceTemp && now - file.mtimeMs < ACTIVE_TEMP_GRACE_MS) continue;
      try {
        await unlink(file.path);
        freedBytes += file.size;
        deletedFiles += 1;
        unlinkedNames.add(file.name);
      } catch { /* ignore */ }
    }
  }

  // 3. 清理临时预混试听文件（*-预混.mp3）
  if (clearPreviews) {
    for (const file of exportFiles) {
      if (!file.name.endsWith(PREVIEW_SUFFIX)) continue;
      try {
        await unlink(file.path);
        freedBytes += file.size;
        deletedFiles += 1;
      } catch { /* ignore */ }
    }
  }

  // 4. 可选：清空历史导出成片（默认 false，需用户显式勾选）
  if (clearExports) {
    for (const file of exportFiles) {
      if (file.name.endsWith(PREVIEW_SUFFIX)) continue;
      try {
        await unlink(file.path);
        freedBytes += file.size;
        deletedFiles += 1;
      } catch { /* ignore */ }
    }
    deleteAllProjectExportRecords();
  }

  const prunedFeatures = pruneAudioFeatures(keepFeatureKeys);
  const summary = await getStorageSummary();
  return { freedBytes, deletedFiles, deletedCacheRows, prunedFeatures, summary };
}

/**
 * 列出单个作品或全部作品的已导出成片历史（合并 SQLite project_exports 与磁盘遗留 MP3）。
 */
export async function listExportsWithFiles({ projectId = '' } = {}) {
  const projectRows = database.prepare('SELECT id, name, archived FROM projects').all();
  const projectMap = new Map(projectRows.map((row) => [row.id, { name: row.name, archived: Boolean(row.archived) }]));
  const diskFiles = await listDirFiles(runtimePaths.EXPORT_DIR);
  const diskByName = new Map(diskFiles.map((file) => [file.name, file]));

  const records = listProjectExports(projectId);
  const seenFilenames = new Set();
  const out = [];

  for (const record of records) {
    seenFilenames.add(record.filename);
    const disk = diskByName.get(record.filename);
    const meta = projectMap.get(record.projectId) || { name: '', archived: false };
    out.push({
      ...record,
      projectName: meta.name,
      projectArchived: meta.archived,
      fileExists: Boolean(disk),
      sizeBytes: disk ? disk.size : record.sizeBytes,
    });
  }

  // 合并旧版未落入 project_exports 表的磁盘成片文件（mp3 / m4b / mp4）
  const targetProjects = projectId
    ? projectRows.filter((row) => row.id === projectId)
    : projectRows;
  for (const row of targetProjects) {
    const prefix = `${safeId(row.id)}-`;
    for (const file of diskFiles) {
      if (!file.name.startsWith(prefix)) continue;
      if (!EXPORT_PRIMARY_EXT.test(file.name) || file.name.endsWith(PREVIEW_SUFFIX)) continue;
      if (seenFilenames.has(file.name)) continue;
      seenFilenames.add(file.name);
      const extMatch = file.name.match(EXPORT_PRIMARY_EXT);
      const format = extMatch ? extMatch[1].toLowerCase() : 'mp3';
      const baseName = file.name.replace(EXPORT_PRIMARY_EXT, '');
      const attrName = `${baseName}${ATTRIBUTION_SUFFIX}`;
      const srtName = `${baseName}.srt`;
      const lrcName = `${baseName}.lrc`;
      const scope = baseName.endsWith('-整集') ? 'full' : file.name.includes('-ep-') ? 'episode' : 'scene';
      out.push({
        id: `legacy:${file.name}`,
        projectId: row.id,
        projectName: row.name,
        projectArchived: Boolean(row.archived),
        scope,
        format,
        episodeId: '',
        sceneId: '',
        title: baseName.slice(prefix.length) || file.name,
        filename: file.name,
        url: `/media/exports/${encodeURIComponent(file.name)}`,
        attributionUrl: diskByName.has(attrName) ? `/media/exports/${encodeURIComponent(attrName)}` : '',
        srtUrl: diskByName.has(srtName) ? `/media/exports/${encodeURIComponent(srtName)}` : '',
        lrcUrl: diskByName.has(lrcName) ? `/media/exports/${encodeURIComponent(lrcName)}` : '',
        meta: {},
        durationMs: 0,
        sceneCount: 0,
        trackCount: 0,
        sizeBytes: file.size,
        lufs: null,
        targetLufs: null,
        staleLineCount: null,
        taskId: '',
        createdAt: Math.round(file.mtimeMs),
        fileExists: true,
      });
    }
  }

  out.sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
  return out;
}

function decodeExportBasename(url) {
  if (!url) return '';
  try { return path.basename(decodeURIComponent(String(url))); } catch { return ''; }
}

/**
 * 删除单条成片记录及磁盘上的主文件（MP3/M4B/MP4）；无其他成片引用时同步删除伴随的来源清单与字幕文件。
 */
export async function deleteExportFile({ projectId, exportId }) {
  const id = String(exportId || '');
  let filename = '';
  const sidecarCandidates = [];

  if (id.startsWith('legacy:')) {
    filename = path.basename(id.slice('legacy:'.length));
    const prefix = `${safeId(projectId)}-`;
    if (!filename || !filename.startsWith(prefix) || !EXPORT_PRIMARY_EXT.test(filename) || filename.includes('..')) {
      throw httpError(404, 'EXPORT_NOT_FOUND', '导出成片不存在');
    }
    const target = path.join(runtimePaths.EXPORT_DIR, filename);
    if (!existsSync(target)) throw httpError(404, 'EXPORT_NOT_FOUND', '导出成片不存在');
    const base = filename.replace(EXPORT_PRIMARY_EXT, '');
    sidecarCandidates.push(`${base}${ATTRIBUTION_SUFFIX}`, `${base}.srt`, `${base}.lrc`);
  } else {
    const record = getProjectExport(id);
    if (!record || record.projectId !== projectId) {
      throw httpError(404, 'EXPORT_NOT_FOUND', '导出成片不存在');
    }
    filename = path.basename(record.filename);
    const base = filename.replace(EXPORT_PRIMARY_EXT, '');
    sidecarCandidates.push(
      decodeExportBasename(record.attributionUrl) || `${base}${ATTRIBUTION_SUFFIX}`,
      decodeExportBasename(record.srtUrl),
      decodeExportBasename(record.lrcUrl),
    );
    deleteProjectExportRecord(record.id);
  }

  // 若同一项目的其他导出格式（如同一集的 MP3 与 M4B/MP4）仍共享同一字幕或来源清单，则保留该伴随文件。
  const stillReferenced = new Set();
  for (const other of listProjectExports(projectId)) {
    for (const url of [other.attributionUrl, other.srtUrl, other.lrcUrl]) {
      const name = decodeExportBasename(url);
      if (name) stillReferenced.add(name);
    }
  }

  const toDelete = new Set([filename]);
  for (const name of sidecarCandidates) {
    if (name && !stillReferenced.has(name)) toDelete.add(name);
  }

  let freedBytes = 0;
  for (const name of toDelete) {
    if (!name || name.includes('..')) continue;
    const target = path.join(runtimePaths.EXPORT_DIR, name);
    const info = await stat(target).catch(() => null);
    if (!info) continue;
    await unlink(target).catch(() => {});
    freedBytes += info.size;
  }
  return { ok: true, filename, freedBytes };
}

/**
 * 彻底删除作品时一并清理该作品独占的导出目录文件。
 */
export async function purgeProjectExportFiles(projectId) {
  const prefix = `${safeId(projectId)}-`;
  const files = await listDirFiles(runtimePaths.EXPORT_DIR);
  let deleted = 0;
  let freedBytes = 0;
  for (const file of files) {
    if (!file.name.startsWith(prefix)) continue;
    await unlink(file.path).catch(() => {});
    deleted += 1;
    freedBytes += file.size;
  }
  return { deleted, freedBytes };
}
