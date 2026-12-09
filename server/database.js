import { BREEZE_INSTRUCTION_VERSION, TTS_INSTRUCTION_VERSION, breezeCfgScale, breezeInstruction, isBreezeNarrator } from './model-adapters.js';
import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { runtimePaths } from './media-store.js';
import { normalizeAge, normalizeGender, sanitizeCharacters } from './character-meta.js';
import { normalizeEpisodes } from '../shared/episodes.mjs';

const DATABASE_PATH = path.join(path.dirname(runtimePaths.MEDIA_DIR), 'shengchang.sqlite');
mkdirSync(path.dirname(DATABASE_PATH), { recursive: true });

export const database = new DatabaseSync(DATABASE_PATH);
database.exec(`
  PRAGMA journal_mode = WAL;
  PRAGMA foreign_keys = ON;
  CREATE TABLE IF NOT EXISTS projects (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    genre TEXT NOT NULL DEFAULT '',
    source_filename TEXT NOT NULL DEFAULT '',
    source_text TEXT NOT NULL DEFAULT '',
    state_json TEXT NOT NULL,
    archived INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS tasks (
    id TEXT PRIMARY KEY,
    kind TEXT NOT NULL,
    project_id TEXT,
    scene_id TEXT,
    status TEXT NOT NULL,
    progress INTEGER NOT NULL DEFAULT 0,
    message TEXT NOT NULL DEFAULT '',
    payload_json TEXT NOT NULL,
    result_json TEXT NOT NULL DEFAULT '{}',
    error TEXT NOT NULL DEFAULT '',
    cancel_requested INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL,
    started_at INTEGER,
    completed_at INTEGER,
    FOREIGN KEY(project_id) REFERENCES projects(id) ON DELETE CASCADE
  );
  CREATE INDEX IF NOT EXISTS idx_tasks_status_created ON tasks(status, created_at);
  CREATE TABLE IF NOT EXISTS audio_cache (
    content_hash TEXT PRIMARY KEY,
    url TEXT NOT NULL,
    mime TEXT NOT NULL,
    provider TEXT NOT NULL,
    model TEXT NOT NULL,
    voice_id TEXT NOT NULL,
    created_at INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS book_imports (
    id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL,
    source_hash TEXT NOT NULL,
    filename TEXT NOT NULL DEFAULT '',
    format TEXT NOT NULL DEFAULT '',
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    UNIQUE(project_id, source_hash),
    FOREIGN KEY(project_id) REFERENCES projects(id) ON DELETE CASCADE
  );
  CREATE INDEX IF NOT EXISTS idx_book_imports_project ON book_imports(project_id, updated_at);
  CREATE TABLE IF NOT EXISTS book_chapters (
    book_id TEXT NOT NULL,
    chapter_index INTEGER NOT NULL,
    title TEXT NOT NULL DEFAULT '',
    text TEXT NOT NULL,
    char_count INTEGER NOT NULL,
    imported_at INTEGER,
    imported_scene_count INTEGER NOT NULL DEFAULT 0,
    task_id TEXT NOT NULL DEFAULT '',
    last_error TEXT NOT NULL DEFAULT '',
    PRIMARY KEY(book_id, chapter_index),
    FOREIGN KEY(book_id) REFERENCES book_imports(id) ON DELETE CASCADE
  );
  CREATE TABLE IF NOT EXISTS voice_library (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    audio_hash TEXT NOT NULL,
    audio_url TEXT NOT NULL,
    transcript TEXT NOT NULL,
    description TEXT NOT NULL DEFAULT '',
    gender TEXT NOT NULL DEFAULT '未知',
    age TEXT NOT NULL DEFAULT '未知',
    tags_json TEXT NOT NULL DEFAULT '[]',
    source TEXT NOT NULL DEFAULT 'design',
    seed INTEGER,
    duration_ms INTEGER,
    f0_hz REAL,
    is_default_narrator INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_voice_library_updated ON voice_library(updated_at DESC);
  CREATE TABLE IF NOT EXISTS audio_features (
    audio_hash TEXT NOT NULL,
    method TEXT NOT NULL,
    feature_json TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    PRIMARY KEY(audio_hash, method)
  );
  CREATE TABLE IF NOT EXISTS project_exports (
    id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL,
    scope TEXT NOT NULL,
    episode_id TEXT NOT NULL DEFAULT '',
    scene_id TEXT NOT NULL DEFAULT '',
    title TEXT NOT NULL DEFAULT '',
    filename TEXT NOT NULL,
    url TEXT NOT NULL,
    attribution_url TEXT NOT NULL DEFAULT '',
    duration_ms INTEGER NOT NULL DEFAULT 0,
    scene_count INTEGER NOT NULL DEFAULT 0,
    track_count INTEGER NOT NULL DEFAULT 0,
    size_bytes INTEGER NOT NULL DEFAULT 0,
    lufs REAL,
    target_lufs REAL,
    stale_line_count INTEGER,
    task_id TEXT NOT NULL DEFAULT '',
    created_at INTEGER NOT NULL,
    FOREIGN KEY(project_id) REFERENCES projects(id) ON DELETE CASCADE
  );
  CREATE INDEX IF NOT EXISTS idx_project_exports_project ON project_exports(project_id, created_at DESC);
  CREATE INDEX IF NOT EXISTS idx_project_exports_file ON project_exports(project_id, filename);
`);
// 0005：created_at 只表示“这条缓存何时生成”；命中时只更新 last_used_at（LRU 用）。
if (!database.prepare('PRAGMA table_info(audio_cache)').all().some((column) => column.name === 'last_used_at')) {
  database.exec('ALTER TABLE audio_cache ADD COLUMN last_used_at INTEGER');
}
// v0.3.0：记录每章拆出的场景 ID，供单章原地重拆精准定位旧场景。
if (!database.prepare('PRAGMA table_info(book_chapters)').all().some((column) => column.name === 'imported_scene_ids_json')) {
  database.exec("ALTER TABLE book_chapters ADD COLUMN imported_scene_ids_json TEXT NOT NULL DEFAULT '[]'");
}
// v0.3.0 路线 5：成片历史扩展格式（mp3/m4b/mp4）、伴随字幕链接（srt/lrc）与分发元信息。
const exportCols = new Set(database.prepare('PRAGMA table_info(project_exports)').all().map((column) => column.name));
if (!exportCols.has('format')) database.exec("ALTER TABLE project_exports ADD COLUMN format TEXT NOT NULL DEFAULT 'mp3'");
if (!exportCols.has('srt_url')) database.exec("ALTER TABLE project_exports ADD COLUMN srt_url TEXT NOT NULL DEFAULT ''");
if (!exportCols.has('lrc_url')) database.exec("ALTER TABLE project_exports ADD COLUMN lrc_url TEXT NOT NULL DEFAULT ''");
if (!exportCols.has('meta_json')) database.exec("ALTER TABLE project_exports ADD COLUMN meta_json TEXT NOT NULL DEFAULT '{}'");

function parseJson(value, fallback) {
  try { return JSON.parse(value); } catch { return fallback; }
}

function projectRow(row) {
  if (!row) return null;
  const state = parseJson(row.state_json, { scenes: [], assets: [], characters: [] });
  if (!Array.isArray(state.characters) || state.characters.length === 0) {
    const derived = new Map();
    for (const scene of state.scenes || []) for (const line of scene.lines || []) {
      if (line.type !== 'dialogue' || !line.speakerId) continue;
      derived.set(line.speakerId, { id: line.speakerId, name: line.speaker || line.speakerId, role: line.speakerId === 'narrator' ? '叙事者' : '角色', description: line.speakerId === 'narrator' ? '保持叙述口吻稳定，避免改变基础发声特征。' : '声音设定待完善。' });
    }
    state.characters = [...derived.values()];
  }
  state.assets ||= [];
  state.voiceMap ||= {};
  state.pronunciationDictionary ||= [];
  state.voiceReferences ||= {};
  state.voiceReferenceHistory ||= {};
  state.lineTakes ||= {};
  state.episodes = normalizeEpisodes(state.episodes || [], state.scenes || []);
  return { id: row.id, name: row.name, genre: row.genre, sourceFilename: row.source_filename, sourceText: row.source_text, archived: Boolean(row.archived), state, createdAt: row.created_at, updatedAt: row.updated_at };
}

export function listProjects({ includeArchived = false } = {}) {
  const sql = includeArchived
    ? 'SELECT id,name,genre,state_json,source_filename,archived,created_at,updated_at FROM projects ORDER BY archived ASC, updated_at DESC'
    : 'SELECT id,name,genre,state_json,source_filename,archived,created_at,updated_at FROM projects WHERE archived=0 ORDER BY updated_at DESC';
  const exportCounts = new Map();
  for (const row of database.prepare('SELECT project_id, COUNT(*) AS count, MAX(created_at) AS last_at FROM project_exports GROUP BY project_id').all()) {
    exportCounts.set(row.project_id, { count: Number(row.count) || 0, lastAt: row.last_at ?? null });
  }
  return database.prepare(sql).all().map((row) => {
    const project = projectRow(row);
    const scenes = project.state.scenes || [];
    let dialogueCount = 0;
    let voicedDialogueCount = 0;
    for (const scene of scenes) {
      for (const line of scene.lines || []) {
        if (line.type !== 'dialogue') continue;
        dialogueCount += 1;
        if (line.audioUrl) voicedDialogueCount += 1;
      }
    }
    const exp = exportCounts.get(project.id) || { count: 0, lastAt: null };
    return {
      ...project,
      state: undefined,
      sceneCount: scenes.length,
      episodeCount: project.state.episodes?.length || 0,
      characterCount: project.state.characters?.length || 0,
      lockedVoiceCount: Object.keys(project.state.voiceReferences || {}).length,
      dialogueCount,
      voicedDialogueCount,
      exportCount: exp.count,
      lastExportAt: exp.lastAt,
    };
  });
}

// Counts every row including archived ones — the sample seeder treats ANY
// row as "this install is not fresh".
export function countProjects() {
  return database.prepare('SELECT COUNT(*) AS count FROM projects').get().count;
}

export function getProject(id) {
  return projectRow(database.prepare('SELECT * FROM projects WHERE id=?').get(id));
}

export function createProject({ name = '未命名作品', genre = '', state = { scenes: [], assets: [], characters: [] }, sourceFilename = '', sourceText = '' }) {
  const id = randomUUID();
  const now = Date.now();
  database.prepare('INSERT INTO projects(id,name,genre,source_filename,source_text,state_json,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?)')
    .run(id, name.trim() || '未命名作品', genre, sourceFilename, sourceText, JSON.stringify(Array.isArray(state?.characters) ? { ...state, characters: sanitizeCharacters(state.characters, [], { trusted: true }) } : state), now, now);
  return getProject(id);
}

// Audio fields belong to the task layer, not the browser. The editor holds a
// whole-project snapshot and autosaves it back, so a generation finishing
// between load and save would otherwise be erased by a stale snapshot. Keep
// whatever the server already has, and mark a clip stale (instead of deleting
// it) when the text it was synthesized from has changed.
const AUDIO_FIELDS = ['audioUrl', 'audioMime', 'audioHash', 'generatedAt', 'synthesizedText', 'audioEngine', 'audioSeed', 'audioText', 'renderSeed', 'voiceDrift'];

function mergeServerOwnedAudio(incomingState, currentState) {
  const currentLines = new Map();
  for (const scene of currentState.scenes || []) for (const line of scene.lines || []) currentLines.set(line.id, line);
  return {
    ...incomingState,
    scenes: (incomingState.scenes || []).map((scene) => ({
      ...scene,
      lines: (scene.lines || []).map((line) => {
        const current = currentLines.get(line.id);
        // stale / staleReason 是响应里算出来的，不落盘。
        const { stale: _stale, staleReason: _staleReason, ...clean } = line;
        if (!current?.audioUrl) return clean;
        const merged = { ...clean };
        for (const field of AUDIO_FIELDS) if (current[field] !== undefined) merged[field] = current[field];
        // 对照音频生成时的原文（audioText）：改回原文就不再过期。旧数据没有 audioText 时，
        // 未过期的音频以当前文本为原文；已过期的不知道原文，保持过期直到重新生成。
        const sourceText = current.audioText ?? (current.audioStale ? null : current.text);
        merged.audioStale = sourceText === null ? true : String(line.text ?? '') !== String(sourceText ?? '');
        return merged;
      }),
    })),
  };
}

export function updateProject(id, patch) {
  const current = database.prepare('SELECT * FROM projects WHERE id=?').get(id);
  if (!current) throw new Error('项目不存在');
  const currentState = parseJson(current.state_json, {});
  let state = patch.state ?? currentState;
  if (patch.state && !patch.trustedAudio) state = mergeServerOwnedAudio(patch.state, currentState);
  // 角色参考音（voiceReferences / voiceReferenceHistory）只由服务端锁定接口写入；浏览器保存的旧快照不能覆盖。
  // 单句试听（lineTakes）同理，只由服务端生成/采用接口写入。
  if (patch.state && !patch.trustedAudio) {
    state = {
      ...state,
      voiceReferences: currentState.voiceReferences || {},
      voiceReferenceHistory: currentState.voiceReferenceHistory || {},
      lineTakes: currentState.lineTakes || {},
    };
  }
  // 角色性别/年龄：校验枚举；浏览器保存时来源由服务端推断（见 character-meta.js）。
  if (patch.state && Array.isArray(state.characters)) state = { ...state, characters: sanitizeCharacters(state.characters, currentState.characters, { trusted: Boolean(patch.trustedAudio) }) };
  // 分集列表自动过滤掉已删除的场景 ID，保证数据一致。
  if (patch.state && Array.isArray(state.episodes)) state = { ...state, episodes: normalizeEpisodes(state.episodes, state.scenes || []) };
  database.prepare('UPDATE projects SET name=?,genre=?,source_filename=?,source_text=?,state_json=?,updated_at=? WHERE id=?').run(
    patch.name ?? current.name,
    patch.genre ?? current.genre,
    patch.sourceFilename ?? current.source_filename,
    patch.sourceText ?? current.source_text,
    JSON.stringify(state),
    Date.now(), id,
  );
  return getProject(id);
}

export function archiveProject(id) {
  const result = database.prepare('UPDATE projects SET archived=1,updated_at=? WHERE id=?').run(Date.now(), id);
  if (!result.changes) throw Object.assign(new Error('项目不存在'), { status: 404, code: 'PROJECT_NOT_FOUND' });
}

export function restoreProject(id) {
  const result = database.prepare('UPDATE projects SET archived=0,updated_at=? WHERE id=?').run(Date.now(), id);
  if (!result.changes) throw Object.assign(new Error('项目不存在'), { status: 404, code: 'PROJECT_NOT_FOUND' });
  return getProject(id);
}

export function hasActiveTasks(projectId = '') {
  if (projectId) {
    return Boolean(database.prepare("SELECT 1 FROM tasks WHERE project_id=? AND status IN ('queued','running') LIMIT 1").get(projectId));
  }
  return Boolean(database.prepare("SELECT 1 FROM tasks WHERE status IN ('queued','running') LIMIT 1").get());
}

export function deleteProjectPermanently(id) {
  const existing = getProject(id);
  if (!existing) throw Object.assign(new Error('项目不存在'), { status: 404, code: 'PROJECT_NOT_FOUND' });
  if (hasActiveTasks(id)) throw Object.assign(new Error('该项目仍有运行或排队中的任务，请取消或等待完成后再彻底删除'), { status: 409, code: 'PROJECT_HAS_ACTIVE_TASKS' });
  database.prepare('DELETE FROM projects WHERE id=?').run(id);
  return existing;
}

export function createPersistentTask({ kind, projectId, sceneId = '', payload }) {
  const id = randomUUID();
  database.prepare('INSERT INTO tasks(id,kind,project_id,scene_id,status,progress,message,payload_json,created_at) VALUES(?,?,?,?,?,?,?,?,?)')
    .run(id, kind, projectId || null, sceneId, 'queued', 0, '任务已进入本地队列', JSON.stringify(payload), Date.now());
  return getPersistentTask(id);
}

export function getPersistentTask(id) {
  const row = database.prepare('SELECT * FROM tasks WHERE id=?').get(id);
  if (!row) return null;
  return { id: row.id, kind: row.kind, projectId: row.project_id, sceneId: row.scene_id, status: row.status, progress: row.progress, message: row.message, payload: parseJson(row.payload_json, {}), result: parseJson(row.result_json, {}), error: row.error, cancelRequested: Boolean(row.cancel_requested), createdAt: row.created_at, startedAt: row.started_at, completedAt: row.completed_at };
}

export function listPersistentTasks(projectId, limit = 30) {
  return database.prepare('SELECT id FROM tasks WHERE project_id=? ORDER BY created_at DESC LIMIT ?').all(projectId, Math.min(100, Math.max(1, Number(limit) || 30))).map((row) => {
    const { payload: _payload, ...summary } = getPersistentTask(row.id);
    return summary;
  });
}

export function updatePersistentTask(id, patch) {
  const task = getPersistentTask(id);
  if (!task) throw new Error('任务不存在');
  // payload merges shallowly (design T2): the one-click orchestrator persists
  // completedStages checkpoints here - the one home that survives both crash
  // recovery and retryTask (which copies only payload).
  const payload = patch.payload ? { ...task.payload, ...patch.payload } : task.payload;
  database.prepare('UPDATE tasks SET status=?,progress=?,message=?,payload_json=?,result_json=?,error=?,cancel_requested=?,started_at=?,completed_at=? WHERE id=?').run(
    patch.status ?? task.status, patch.progress ?? task.progress, patch.message ?? task.message,
    JSON.stringify(payload), JSON.stringify(patch.result ?? task.result), patch.error ?? task.error,
    patch.cancelRequested === undefined ? Number(task.cancelRequested) : Number(patch.cancelRequested),
    patch.startedAt ?? task.startedAt, patch.completedAt ?? task.completedAt, id,
  );
  return getPersistentTask(id);
}

// kinds：只在这些 kind 里挑（交互槽用）；不传 = 任意 kind。同一条件下按创建时间先来先领。
export function nextQueuedTask({ kinds } = {}) {
  const list = Array.isArray(kinds) && kinds.length ? kinds : null;
  const row = list
    ? database.prepare(`SELECT id FROM tasks WHERE status='queued' AND kind IN (${list.map(() => '?').join(',')}) ORDER BY created_at ASC LIMIT 1`).get(...list)
    : database.prepare("SELECT id FROM tasks WHERE status='queued' ORDER BY created_at ASC LIMIT 1").get();
  return row ? getPersistentTask(row.id) : null;
}

export function recoverInterruptedTasks() {
  database.prepare("UPDATE tasks SET status='queued',message='本地服务重启，任务等待恢复',started_at=NULL WHERE status='running'").run();
}

export function requestTaskCancellation(id) {
  const task = getPersistentTask(id);
  if (!task) throw new Error('任务不存在');
  if (task.status === 'queued') return updatePersistentTask(id, { status: 'cancelled', message: '任务已取消', completedAt: Date.now(), cancelRequested: true });
  return updatePersistentTask(id, { cancelRequested: true, message: '正在停止任务' });
}

export function findCachedAudio(contentHash) {
  return database.prepare('SELECT * FROM audio_cache WHERE content_hash=?').get(contentHash) || null;
}

export function cacheAudio({ contentHash, url, mime, provider, model, voiceId }) {
  database.prepare('INSERT OR REPLACE INTO audio_cache(content_hash,url,mime,provider,model,voice_id,created_at) VALUES(?,?,?,?,?,?,?)')
    .run(contentHash, url, mime, provider, model, voiceId, Date.now());
}

// 命中缓存：只记录使用时间，不改 created_at（否则看起来像这次新生成的）。
export function touchCachedAudio(contentHash) {
  database.prepare('UPDATE audio_cache SET last_used_at=? WHERE content_hash=?').run(Date.now(), contentHash);
}

export function listAudioCache() {
  return database.prepare('SELECT * FROM audio_cache ORDER BY COALESCE(last_used_at, created_at) ASC').all();
}

export function deleteAudioCache(contentHash) {
  database.prepare('DELETE FROM audio_cache WHERE content_hash=?').run(contentHash);
}

// --- 书籍导入（整本小说的章节数据与导入进度）--------------------------------
// 章节文本存在 book_chapters；状态（imported_at / 错误）也在这里。
// 同一项目 + 同一本原文（source_hash）只建一条，重复导入直接复用已有进度。

function bookRow(row) {
  if (!row) return null;
  return {
    id: row.id,
    projectId: row.project_id,
    sourceHash: row.source_hash,
    filename: row.filename,
    format: row.format,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function bookChapterSummary(row) {
  return {
    index: row.chapter_index,
    title: row.title,
    charCount: row.char_count,
    importedAt: row.imported_at ?? null,
    importedSceneCount: row.imported_scene_count || 0,
    importedSceneIds: parseJson(row.imported_scene_ids_json || '[]', []),
    taskId: row.task_id || '',
    lastError: row.last_error || '',
  };
}

export function getBookImport(id) {
  const book = bookRow(database.prepare('SELECT * FROM book_imports WHERE id=?').get(id));
  if (!book) return null;
  const chapters = database.prepare('SELECT chapter_index,title,char_count,imported_at,imported_scene_count,imported_scene_ids_json,task_id,last_error FROM book_chapters WHERE book_id=? ORDER BY chapter_index').all(id).map(bookChapterSummary);
  const importedCount = chapters.filter((chapter) => chapter.importedAt).length;
  return { ...book, chapterCount: chapters.length, importedCount, remainingCount: chapters.length - importedCount, chapters };
}

export function listBookImports(projectId) {
  return database.prepare('SELECT * FROM book_imports WHERE project_id=? ORDER BY updated_at DESC').all(projectId).map((row) => {
    const book = bookRow(row);
    const stats = database.prepare('SELECT COUNT(*) AS total, SUM(CASE WHEN imported_at IS NOT NULL THEN 1 ELSE 0 END) AS imported FROM book_chapters WHERE book_id=?').get(book.id);
    const chapterCount = Number(stats.total) || 0;
    const importedCount = Number(stats.imported) || 0;
    return { ...book, chapterCount, importedCount, remainingCount: chapterCount - importedCount };
  });
}

export function findBookImport(projectId, sourceHash) {
  const row = database.prepare('SELECT id FROM book_imports WHERE project_id=? AND source_hash=?').get(projectId, sourceHash);
  return row ? getBookImport(row.id) : null;
}

export function createBookImport({ projectId, sourceHash, filename = '', format = '', chapters = [] }) {
  const existing = findBookImport(projectId, sourceHash);
  if (existing) {
    database.prepare('UPDATE book_imports SET updated_at=? WHERE id=?').run(Date.now(), existing.id);
    return getBookImport(existing.id);
  }
  const id = randomUUID();
  const now = Date.now();
  database.exec('BEGIN IMMEDIATE');
  try {
    database.prepare('INSERT INTO book_imports(id,project_id,source_hash,filename,format,created_at,updated_at) VALUES(?,?,?,?,?,?,?)').run(id, projectId, sourceHash, String(filename || ''), String(format || ''), now, now);
    const insert = database.prepare('INSERT INTO book_chapters(book_id,chapter_index,title,text,char_count) VALUES(?,?,?,?,?)');
    chapters.forEach((chapter, index) => {
      const text = String(chapter.text || '');
      insert.run(id, index, String(chapter.title || ''), text, text.length);
    });
    database.exec('COMMIT');
  } catch (error) {
    database.exec('ROLLBACK');
    throw error;
  }
  return getBookImport(id);
}

export function getBookChapter(bookId, index) {
  const row = database.prepare('SELECT chapter_index,title,text,char_count,imported_at,imported_scene_count,imported_scene_ids_json,task_id,last_error FROM book_chapters WHERE book_id=? AND chapter_index=?').get(bookId, index);
  if (!row) return null;
  return { ...bookChapterSummary(row), text: row.text };
}

export function updateBookChapterText(bookId, index, text) {
  const clean = String(text ?? '');
  database.prepare('UPDATE book_chapters SET text=?, char_count=? WHERE book_id=? AND chapter_index=?')
    .run(clean, clean.length, bookId, index);
  database.prepare('UPDATE book_imports SET updated_at=? WHERE id=?').run(Date.now(), bookId);
  return getBookChapter(bookId, index);
}

export function markBookChapterImported(bookId, index, { taskId = '', sceneCount = 0, sceneIds = null } = {}) {
  const ids = Array.isArray(sceneIds) ? sceneIds.map((id) => String(id || '')).filter(Boolean) : null;
  if (ids !== null) {
    database.prepare('UPDATE book_chapters SET imported_at=?, imported_scene_count=?, imported_scene_ids_json=?, task_id=?, last_error=? WHERE book_id=? AND chapter_index=?')
      .run(Date.now(), Number(sceneCount) || ids.length, JSON.stringify(ids), String(taskId || ''), '', bookId, index);
  } else {
    database.prepare('UPDATE book_chapters SET imported_at=?, imported_scene_count=?, task_id=?, last_error=? WHERE book_id=? AND chapter_index=?')
      .run(Date.now(), Number(sceneCount) || 0, String(taskId || ''), '', bookId, index);
  }
  database.prepare('UPDATE book_imports SET updated_at=? WHERE id=?').run(Date.now(), bookId);
}

export function markBookChapterFailed(bookId, index, error) {
  database.prepare('UPDATE book_chapters SET last_error=?, task_id=? WHERE book_id=? AND chapter_index=?')
    .run(String(error || '').slice(0, 500), '', bookId, index);
  database.prepare('UPDATE book_imports SET updated_at=? WHERE id=?').run(Date.now(), bookId);
}

// 删记录不删已导入的场景；用户只是不想再看到这本书的导入进度。
export function deleteBookImport(id) {
  return Boolean(database.prepare('DELETE FROM book_imports WHERE id=?').run(id).changes);
}

// --- 跨作品个人声优库（voice_library）-----------------------------------------
// 全局共享的角色参考音资产，复用 MEDIA_DIR/ref-<audioHash>.wav。
// 最多只有一条记录可标为默认旁白（is_default_narrator = 1），供新作品一键成片自动复用。

function sanitizeTags(tags) {
  if (!Array.isArray(tags)) return [];
  const seen = new Set();
  const out = [];
  for (const item of tags) {
    const text = String(item || '').trim().slice(0, 24);
    if (!text || seen.has(text)) continue;
    seen.add(text);
    out.push(text);
    if (out.length >= 12) break;
  }
  return out;
}

function voiceLibraryRow(row) {
  if (!row) return null;
  return {
    id: row.id,
    name: row.name,
    audioHash: row.audio_hash,
    audioUrl: row.audio_url,
    transcript: row.transcript,
    description: row.description || '',
    gender: normalizeGender(row.gender),
    age: normalizeAge(row.age),
    tags: sanitizeTags(parseJson(row.tags_json, [])),
    source: row.source === 'upload' ? 'upload' : 'design',
    seed: Number.isSafeInteger(row.seed) ? row.seed : null,
    durationMs: Number.isFinite(row.duration_ms) ? row.duration_ms : null,
    f0Hz: Number.isFinite(row.f0_hz) ? row.f0_hz : null,
    isDefaultNarrator: Boolean(row.is_default_narrator),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export function listVoiceLibrary() {
  return database.prepare('SELECT * FROM voice_library ORDER BY is_default_narrator DESC, updated_at DESC').all().map(voiceLibraryRow);
}

export function getVoiceLibraryItem(id) {
  return voiceLibraryRow(database.prepare('SELECT * FROM voice_library WHERE id=?').get(String(id || '')));
}

export function getDefaultNarratorVoice() {
  return voiceLibraryRow(database.prepare('SELECT * FROM voice_library WHERE is_default_narrator=1 ORDER BY updated_at DESC LIMIT 1').get());
}

export function createVoiceLibraryItem({ name, audioHash, audioUrl, transcript, description = '', gender = '未知', age = '未知', tags = [], source = 'design', seed = null, durationMs = null, f0Hz = null, isDefaultNarrator = false }) {
  const id = randomUUID();
  const now = Date.now();
  const cleanName = String(name || '').trim().slice(0, 60) || '未命名声优';
  const defaultFlag = isDefaultNarrator ? 1 : 0;
  database.exec('BEGIN IMMEDIATE');
  try {
    if (defaultFlag) database.prepare('UPDATE voice_library SET is_default_narrator=0 WHERE is_default_narrator=1').run();
    database.prepare(`
      INSERT INTO voice_library(id,name,audio_hash,audio_url,transcript,description,gender,age,tags_json,source,seed,duration_ms,f0_hz,is_default_narrator,created_at,updated_at)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
    `).run(
      id, cleanName, String(audioHash), String(audioUrl), String(transcript),
      String(description || '').slice(0, 500),
      normalizeGender(gender), normalizeAge(age),
      JSON.stringify(sanitizeTags(tags)),
      source === 'upload' ? 'upload' : 'design',
      Number.isSafeInteger(seed) ? seed : null,
      Number.isFinite(durationMs) ? Math.round(durationMs) : null,
      Number.isFinite(f0Hz) ? Math.round(f0Hz * 10) / 10 : null,
      defaultFlag, now, now,
    );
    database.exec('COMMIT');
  } catch (error) {
    database.exec('ROLLBACK');
    throw error;
  }
  return getVoiceLibraryItem(id);
}

export function updateVoiceLibraryItem(id, patch = {}) {
  const current = getVoiceLibraryItem(id);
  if (!current) return null;
  const now = Date.now();
  const nextName = patch.name !== undefined ? (String(patch.name || '').trim().slice(0, 60) || current.name) : current.name;
  const nextDescription = patch.description !== undefined ? String(patch.description || '').slice(0, 500) : current.description;
  const nextGender = patch.gender !== undefined ? normalizeGender(patch.gender) : current.gender;
  const nextAge = patch.age !== undefined ? normalizeAge(patch.age) : current.age;
  const nextTags = patch.tags !== undefined ? sanitizeTags(patch.tags) : current.tags;
  const nextDefault = patch.isDefaultNarrator !== undefined ? (patch.isDefaultNarrator ? 1 : 0) : (current.isDefaultNarrator ? 1 : 0);
  const nextF0 = patch.f0Hz !== undefined ? (Number.isFinite(patch.f0Hz) ? Math.round(patch.f0Hz * 10) / 10 : null) : current.f0Hz;
  database.exec('BEGIN IMMEDIATE');
  try {
    if (nextDefault) database.prepare('UPDATE voice_library SET is_default_narrator=0 WHERE is_default_narrator=1 AND id<>?').run(current.id);
    database.prepare('UPDATE voice_library SET name=?,description=?,gender=?,age=?,tags_json=?,f0_hz=?,is_default_narrator=?,updated_at=? WHERE id=?')
      .run(nextName, nextDescription, nextGender, nextAge, JSON.stringify(nextTags), nextF0, nextDefault, now, current.id);
    database.exec('COMMIT');
  } catch (error) {
    database.exec('ROLLBACK');
    throw error;
  }
  return getVoiceLibraryItem(current.id);
}

export function deleteVoiceLibraryItem(id) {
  const current = getVoiceLibraryItem(id);
  if (!current) return null;
  database.prepare('DELETE FROM voice_library WHERE id=?').run(current.id);
  return current;
}

// 检查一个参考音频文件名（ref-<hash>.wav）是否仍被任意作品（含归档）或声优库引用。
export function isVoiceFileReferenced(filename) {
  const base = path.basename(String(filename || ''));
  if (!base) return false;
  const inLib = database.prepare('SELECT 1 FROM voice_library WHERE audio_url=? LIMIT 1').get(`/media/${base}`);
  if (inLib) return true;
  const rows = database.prepare('SELECT state_json FROM projects').all();
  for (const row of rows) {
    const state = parseJson(row.state_json, {});
    for (const ref of Object.values(state.voiceReferences || {})) {
      if (ref?.audioUrl && path.basename(ref.audioUrl) === base) return true;
    }
    for (const list of Object.values(state.voiceReferenceHistory || {})) {
      if (Array.isArray(list) && list.some((ref) => ref?.audioUrl && path.basename(ref.audioUrl) === base)) return true;
    }
  }
  return false;
}

// --- 声学特征缓存（audio_features）-------------------------------------------
export function getAudioFeature(audioHash, method) {
  const row = database.prepare('SELECT feature_json FROM audio_features WHERE audio_hash=? AND method=?').get(String(audioHash || ''), String(method || ''));
  return row ? parseJson(row.feature_json, null) : null;
}

export function saveAudioFeature(audioHash, method, feature) {
  if (!audioHash || !method || !feature) return;
  database.prepare('INSERT OR REPLACE INTO audio_features(audio_hash,method,feature_json,created_at) VALUES(?,?,?,?)')
    .run(String(audioHash), String(method), JSON.stringify(feature), Date.now());
}

export function pruneAudioFeatures(keepKeys) {
  if (!(keepKeys instanceof Set)) return 0;
  const rows = database.prepare('SELECT audio_hash, method FROM audio_features').all();
  let removed = 0;
  const del = database.prepare('DELETE FROM audio_features WHERE audio_hash=? AND method=?');
  for (const row of rows) {
    if (!keepKeys.has(row.audio_hash)) {
      del.run(row.audio_hash, row.method);
      removed += 1;
    }
  }
  return removed;
}

// --- 成片导出历史（project_exports）-------------------------------------------
function inferExportFormat(filename, format) {
  if (['mp3', 'm4b', 'mp4'].includes(format)) return format;
  const lower = String(filename || '').toLowerCase();
  if (lower.endsWith('.m4b')) return 'm4b';
  if (lower.endsWith('.mp4')) return 'mp4';
  return 'mp3';
}

function projectExportRow(row) {
  if (!row) return null;
  return {
    id: row.id,
    projectId: row.project_id,
    scope: row.scope,
    format: inferExportFormat(row.filename, row.format),
    episodeId: row.episode_id || '',
    sceneId: row.scene_id || '',
    title: row.title || '',
    filename: row.filename,
    url: row.url,
    attributionUrl: row.attribution_url || '',
    srtUrl: row.srt_url || '',
    lrcUrl: row.lrc_url || '',
    meta: parseJson(row.meta_json || '{}', {}),
    durationMs: Number(row.duration_ms) || 0,
    sceneCount: Number(row.scene_count) || 0,
    trackCount: Number(row.track_count) || 0,
    sizeBytes: Number(row.size_bytes) || 0,
    lufs: Number.isFinite(row.lufs) ? row.lufs : null,
    targetLufs: Number.isFinite(row.target_lufs) ? row.target_lufs : null,
    staleLineCount: Number.isInteger(row.stale_line_count) ? row.stale_line_count : null,
    taskId: row.task_id || '',
    createdAt: row.created_at,
  };
}

// 同一项目覆盖同一个输出文件名时复用/替换旧记录，避免导出历史出现指向已被覆盖文件的重复行。
export function recordProjectExport({
  projectId, scope = 'full', format = '', episodeId = '', sceneId = '', title = '',
  filename, url, attributionUrl = '', srtUrl = '', lrcUrl = '', meta = null,
  durationMs = 0, sceneCount = 0, trackCount = 0, sizeBytes = 0, lufs = null,
  targetLufs = null, staleLineCount = null, taskId = '', createdAt = Date.now(),
}) {
  if (!projectId || !filename || !url) return null;
  const existing = database.prepare('SELECT id FROM project_exports WHERE project_id=? AND filename=?').get(projectId, filename);
  const id = existing?.id || randomUUID();
  const normalizedFormat = inferExportFormat(filename, format);
  database.prepare(`
    INSERT OR REPLACE INTO project_exports(
      id,project_id,scope,format,episode_id,scene_id,title,filename,url,attribution_url,srt_url,lrc_url,meta_json,
      duration_ms,scene_count,track_count,size_bytes,lufs,target_lufs,stale_line_count,task_id,created_at
    ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
  `).run(
    id, projectId, String(scope || 'full'), normalizedFormat, String(episodeId || ''), String(sceneId || ''),
    String(title || ''), String(filename), String(url), String(attributionUrl || ''),
    String(srtUrl || ''), String(lrcUrl || ''), JSON.stringify(meta && typeof meta === 'object' ? meta : {}),
    Math.max(0, Math.round(Number(durationMs) || 0)),
    Math.max(0, Math.round(Number(sceneCount) || 0)),
    Math.max(0, Math.round(Number(trackCount) || 0)),
    Math.max(0, Math.round(Number(sizeBytes) || 0)),
    Number.isFinite(lufs) ? lufs : null,
    Number.isFinite(targetLufs) ? targetLufs : null,
    Number.isInteger(staleLineCount) ? staleLineCount : null,
    String(taskId || ''),
    Number(createdAt) || Date.now(),
  );
  return getProjectExport(id);
}

export function getProjectExport(id) {
  return projectExportRow(database.prepare('SELECT * FROM project_exports WHERE id=?').get(String(id || '')));
}

export function listProjectExports(projectId = '') {
  const rows = projectId
    ? database.prepare('SELECT * FROM project_exports WHERE project_id=? ORDER BY created_at DESC').all(projectId)
    : database.prepare('SELECT * FROM project_exports ORDER BY created_at DESC').all();
  return rows.map(projectExportRow);
}

export function deleteProjectExportRecord(id) {
  return Boolean(database.prepare('DELETE FROM project_exports WHERE id=?').run(String(id || '')).changes);
}

export function deleteAllProjectExportRecords(projectId = '') {
  if (projectId) return database.prepare('DELETE FROM project_exports WHERE project_id=?').run(projectId).changes;
  return database.prepare('DELETE FROM project_exports').run().changes;
}

// Every field that can change the synthesized audio must participate here;
// missing fields cause stale cache hits, extra fields cause paid re-synthesis.
// 生成逻辑进缓存键：豆包 seed-tts-2.0 的实际指令由 TTS_INSTRUCTION_VERSION 版本的
// 拼装规则 + 稳定说话人开关决定，任一变化都必须重新合成，不能复用旧音频。
// 其他提供方不发指令，键保持原样（它们的缓存不受影响）。
function ttsGeneratorKey(config) {
  // Breeze /tts 的指令由 breezeInstruction 生成（声场为准），它的版本进键：措辞一改旧缓存
  // 要失效。instructionVersion 固定写 2（当年的豆包版本号）只为不挪动现有 Breeze 缓存键；
  // 以后豆包升 TTS_INSTRUCTION_VERSION（例如清理停顿措辞）不再连带让 Breeze 缓存失效。
  if (config.provider === 'breeze') return { instructionVersion: 2, breezeInstructionVersion: BREEZE_INSTRUCTION_VERSION };
  if (config.provider !== 'volcengine-api-key' || config.resourceId !== 'seed-tts-2.0') return {};
  return { instructionVersion: TTS_INSTRUCTION_VERSION, stableSpeaker: config.ttsStableSpeaker !== false };
}

export function audioContentHash(config, request) {
  // Breeze + 强度 0（emotionOff）：请求体里不发 emotion / subtext / emotionScale，指令只剩语速，
  // 所以这三项不进键（值为 undefined，JSON 里整项消失）；其他情况键与之前逐字相同。
  const breezeEmotionOff = config.provider === 'breeze' && request.emotionOff === true;
  // Breeze 旁白走稳定策略（不发 subtext、常规叙述走纯克隆、强戏剧情绪降 cfg_scale）：
  // 缓存键直接跟随实际生效的 instruction + cfgScale，非旁白台词键逐字不变。
  const breezeNarrator = config.provider === 'breeze' && isBreezeNarrator(request);
  const narratorInstruction = breezeNarrator ? breezeInstruction(request) : undefined;
  const narratorCfgScale = breezeNarrator ? breezeCfgScale(request, narratorInstruction) : null;
  return createHash('sha256').update(JSON.stringify({ ...ttsGeneratorKey(config), provider: config.provider, endpoint: config.provider === 'breeze' ? config.breezeEndpoint : config.endpoint, model: config.model, resourceId: config.resourceId, voiceId: request.voiceId, text: request.text,
    subtext: breezeEmotionOff || breezeNarrator ? undefined : request.subtext,
    emotion: breezeEmotionOff || breezeNarrator ? undefined : request.emotion,
    emotionScale: breezeEmotionOff || breezeNarrator ? undefined : request.emotionScale,
    speed: breezeNarrator ? undefined : request.speed,
    distance: request.distance, format: config.audioFormat, sampleRate: config.sampleRate,
    // 只在出现时才加入：既有台词（无参考音、无显式 seed）的缓存键保持不变。
    // referenceHash = 角色参考音指纹（Breeze 参考音角色）；seed = 显式指定的生成种子。
    ...(request.referenceHash ? { referenceHash: request.referenceHash } : {}),
    ...(Number.isSafeInteger(request.seed) ? { seed: request.seed } : {}),
    // 强度恰好 0 = 不要情绪：只改 Breeze 指令，所以只进 Breeze 的键；豆包 / 自定义的键与 0036 逐字相同。
    ...(breezeEmotionOff && !breezeNarrator ? { emotionOff: true } : {}),
    ...(breezeNarrator ? { narratorInstruction, ...(narratorCfgScale !== null ? { cfgScale: narratorCfgScale } : {}) } : {}) })).digest('hex');
}

// Generated sound effects / beds: same content-addressed cache, different key
// inputs (prompt instead of text + direction params).
export function soundContentHash(config, sound) {
  return createHash('sha256').update(JSON.stringify({ provider: config.sfxProvider, endpoint: config.sfxEndpoint, model: config.sfxModel, prompt: sound.prompt, durationMs: sound.durationMs || 0, type: sound.type })).digest('hex');
}

// Imports a pre-sqlite project-state.json once. A genuinely fresh install
// creates nothing here — the sample seeder (sample-project.js, called from
// index.js) owns the first-run experience.
export function migrateLegacyProject() {
  if (countProjects()) return;
  const legacyPath = path.join(path.dirname(runtimePaths.MEDIA_DIR), 'project-state.json');
  let state = null;
  try { state = JSON.parse(readFileSync(legacyPath, 'utf8')); } catch { /* No legacy file: fresh install, nothing to do. */ }
  if (state) createProject({ name: state.scenes?.length ? '雾港来信' : '我的第一部广播剧', genre: state.scenes?.length ? '悬疑' : '', state });
}

recoverInterruptedTasks();
migrateLegacyProject();
