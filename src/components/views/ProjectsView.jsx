import {
  Archive, ArchiveRestore, BookType, Check, Download, FileAudio, FileText, Film, FolderKanban,
  FolderOpen, FolderPlus, HardDrive, LoaderCircle, Pause, Pencil, Play,
  RefreshCw, Search, ShieldCheck, Trash2,
} from 'lucide-react';
import { useCallback, useEffect, useMemo, useState } from 'react';
import { api } from '../../lib/api.js';
import { singleAudio } from '../../lib/single-audio.js';
import { useSingleAudio } from '../../lib/useSingleAudio.js';
import { ModalShell } from '../ModalShell';

const TABS = [
  { id: 'projects', label: '全部作品', icon: FolderKanban },
  { id: 'exports', label: '成片导出', icon: FileAudio },
  { id: 'storage', label: '磁盘与缓存', icon: HardDrive },
];

const SCOPE_LABELS = { full: '整集', episode: '分集', scene: '单场', subset: '选段' };

function formatBytes(bytes) {
  const value = Math.max(0, Number(bytes) || 0);
  if (value < 1024) return `${value} B`;
  if (value < 1024 * 1024) return `${(value / 1024).toFixed(1)} KB`;
  if (value < 1024 ** 3) return `${(value / (1024 * 1024)).toFixed(1)} MB`;
  return `${(value / (1024 ** 3)).toFixed(2)} GB`;
}

function formatDuration(ms) {
  const totalSec = Math.max(0, Math.round((Number(ms) || 0) / 1000));
  if (!totalSec) return '—';
  const min = Math.floor(totalSec / 60);
  const sec = totalSec % 60;
  return `${min}分${String(sec).padStart(2, '0')}秒`;
}

function formatDate(ts) {
  const date = new Date(Number(ts) || 0);
  if (Number.isNaN(date.getTime()) || !ts) return '—';
  return date.toLocaleString('zh-CN', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' });
}

function RenameProjectDialog({ project, onSave, onClose }) {
  const [name, setName] = useState(project.name || '');
  const [genre, setGenre] = useState(project.genre || '');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const submit = async (event) => {
    event?.preventDefault();
    if (!name.trim()) { setError('作品名称不能为空'); return; }
    setSaving(true);
    setError('');
    try {
      await onSave(project.id, { name: name.trim(), genre: genre.trim() });
      onClose();
    } catch (failure) {
      setError(failure.message);
      setSaving(false);
    }
  };
  return (
    <ModalShell title="重命名与编辑作品信息" onClose={onClose} className="rename-project-dialog">
      <form className="dialog-form" onSubmit={submit}>
        <label className="setting-field">
          <span>作品名称</span>
          <input value={name} maxLength={80} autoFocus onChange={(event) => setName(event.target.value)} placeholder="例如：剑来 · 第一卷" />
        </label>
        <label className="setting-field">
          <span>题材 / 分类</span>
          <input value={genre} maxLength={40} onChange={(event) => setGenre(event.target.value)} placeholder="例如：仙侠、悬疑、都市、古风" />
        </label>
        {error ? <p className="dialog-error" role="alert">{error}</p> : null}
        <div className="dialog-actions">
          <button className="button secondary-button" type="button" onClick={onClose}>取消</button>
          <button className="button primary-button" type="submit" disabled={saving || !name.trim()}>
            {saving ? <LoaderCircle size={14} className="spin" /> : <Check size={14} />}保存
          </button>
        </div>
      </form>
    </ModalShell>
  );
}

export function ProjectsView({
  currentProjectId = '',
  onOpenProject,
  onCreateProject,
  onRenameProject,
  onArchiveProject,
  onRestoreProject,
  onDeleteProjectPermanently,
  onToast,
  refreshToken = 0,
}) {
  const [tab, setTab] = useState('projects');
  const [filter, setFilter] = useState('active');
  const [query, setQuery] = useState('');
  const [exportScope, setExportScope] = useState('all');
  const [allProjects, setAllProjects] = useState([]);
  const [exportsList, setExportsList] = useState([]);
  const [storage, setStorage] = useState(null);
  const [loading, setLoading] = useState(true);
  const [busyId, setBusyId] = useState('');
  const [renameTarget, setRenameTarget] = useState(null);
  const [cleanupOpts, setCleanupOpts] = useState({ clearUnreferencedCache: true, clearOrphanMedia: true, clearPreviews: true, clearExports: false });
  const [cleaning, setCleaning] = useState(false);
  const [previewVideoId, setPreviewVideoId] = useState('');
  const audio = useSingleAudio();

  useEffect(() => () => singleAudio.stop(), [tab]);

  const loadAll = useCallback(async () => {
    setLoading(true);
    try {
      const [projRes, expRes, storageRes] = await Promise.all([
        api.listProjects({ includeArchived: true }),
        api.listAllExports(),
        api.getStorageSummary(),
      ]);
      setAllProjects(projRes.projects || []);
      setExportsList(expRes.exports || []);
      setStorage(storageRes);
    } catch (error) {
      onToast(`读取作品管理数据失败：${error.message}`);
    } finally {
      setLoading(false);
    }
  }, [onToast]);

  useEffect(() => { loadAll(); }, [loadAll, refreshToken]);

  const storageByProject = useMemo(
    () => new Map((storage?.projects || []).map((item) => [item.projectId, item])),
    [storage],
  );

  const activeProjects = useMemo(() => allProjects.filter((item) => !item.archived), [allProjects]);
  const archivedProjects = useMemo(() => allProjects.filter((item) => item.archived), [allProjects]);

  const visibleProjects = useMemo(() => {
    const base = filter === 'archived' ? archivedProjects : activeProjects;
    const q = query.trim().toLowerCase();
    if (!q) return base;
    return base.filter((item) => `${item.name} ${item.genre || ''} ${item.sourceFilename || ''}`.toLowerCase().includes(q));
  }, [activeProjects, archivedProjects, filter, query]);

  const visibleExports = useMemo(() => {
    if (exportScope === 'current' && currentProjectId) {
      return exportsList.filter((item) => item.projectId === currentProjectId);
    }
    return exportsList;
  }, [exportsList, exportScope, currentProjectId]);

  const handleRename = async (projectId, patch) => {
    await onRenameProject(projectId, patch);
    await loadAll();
  };

  const handleArchive = async (item) => {
    setBusyId(item.id);
    try {
      const ok = await onArchiveProject(item);
      if (ok !== false) await loadAll();
    } finally { setBusyId(''); }
  };

  const handleRestore = async (item) => {
    setBusyId(item.id);
    try {
      await onRestoreProject(item);
      await loadAll();
    } finally { setBusyId(''); }
  };

  const handlePermanentDelete = async (item) => {
    setBusyId(item.id);
    try {
      const ok = await onDeleteProjectPermanently(item);
      if (ok !== false) await loadAll();
    } finally { setBusyId(''); }
  };

  const handleDeleteExport = async (record) => {
    setBusyId(record.id);
    try {
      const result = await api.deleteProjectExport(record.projectId, record.id);
      if (audio.id === `exp:${record.id}`) singleAudio.stop();
      setExportsList((current) => current.filter((item) => item.id !== record.id));
      onToast(`已删除成片「${record.title || record.filename}」，释放 ${formatBytes(result.freedBytes)}`);
      api.getStorageSummary().then(setStorage).catch(() => {});
    } catch (error) {
      onToast(error.message);
    } finally {
      setBusyId('');
    }
  };

  const runCleanup = async () => {
    if (cleaning) return;
    setCleaning(true);
    try {
      const result = await api.cleanupStorage(cleanupOpts);
      setStorage(result.summary);
      if (cleanupOpts.clearExports) {
        const expRes = await api.listAllExports().catch(() => ({ exports: [] }));
        setExportsList(expRes.exports || []);
      }
      onToast(result.freedBytes > 0
        ? `磁盘清理完成：释放 ${formatBytes(result.freedBytes)}（清理 ${result.deletedFiles} 个文件）`
        : '磁盘已经很干净，没有需要清理的冗余文件');
    } catch (error) {
      onToast(error.message);
    } finally {
      setCleaning(false);
    }
  };

  return (
    <main className="asset-view projects-view">
      <header className="view-header">
        <div>
          <span className="view-kicker">本地工作区 · 作品、成片与存储管理</span>
          <h2>作品中心</h2>
          <p>统一管理全部本地作品（含归档恢复与彻底删除）、已导出成片历史以及媒体缓存磁盘空间。</p>
        </div>
        <div className="header-actions">
          <button className="button secondary-button" type="button" disabled={loading} onClick={loadAll}>
            <RefreshCw size={14} className={loading ? 'spin' : ''} />刷新
          </button>
          <button className="button primary-button" type="button" onClick={onCreateProject}>
            <FolderPlus size={14} />新建作品
          </button>
        </div>
      </header>

      <nav className="production-tabs" aria-label="作品中心功能">
        {TABS.map(({ id, label, icon: Icon }) => (
          <button key={id} type="button" className={tab === id ? 'is-active' : ''} aria-current={tab === id ? 'page' : undefined} onClick={() => setTab(id)}>
            <Icon size={14} />
            {label}
            {id === 'projects' ? <small className="tab-count">{allProjects.length}</small> : null}
            {id === 'exports' ? <small className="tab-count">{exportsList.length}</small> : null}
            {id === 'storage' && storage ? <small className="tab-count">{formatBytes(storage.totalBytes)}</small> : null}
          </button>
        ))}
      </nav>

      {loading && !storage ? (
        <div className="empty-project"><LoaderCircle size={20} className="spin" /><p>正在读取本地作品与存储统计…</p></div>
      ) : null}

      {tab === 'projects' && (!loading || allProjects.length > 0) ? (
        <section className="projects-section">
          <div className="asset-toolbar">
            <label className="search-field">
              <Search size={15} aria-hidden="true" />
              <input aria-label="搜索作品" value={query} onChange={(event) => setQuery(event.target.value)} placeholder="搜索作品名、题材或来源文件" />
            </label>
            <div className="vd-library-filters" role="group" aria-label="按归档状态筛选">
              <button type="button" className={`chip ${filter === 'active' ? 'is-on' : ''}`} aria-pressed={filter === 'active'} onClick={() => setFilter('active')}>
                进行中（{activeProjects.length}）
              </button>
              <button type="button" className={`chip ${filter === 'archived' ? 'is-on' : ''}`} aria-pressed={filter === 'archived'} onClick={() => setFilter('archived')}>
                已归档（{archivedProjects.length}）
              </button>
            </div>
          </div>

          {!visibleProjects.length ? (
            <div className="empty-project">
              <h3>{filter === 'archived' ? '没有已归档的作品' : query ? '没有匹配的作品' : '还没有本地作品'}</h3>
              <p>{filter === 'archived' ? '归档的作品会保留在这里，随时可以恢复或彻底删除。' : '点击右上角「新建作品」开始导入小说制作广播剧。'}</p>
            </div>
          ) : (
            <div className="projects-grid">
              {visibleProjects.map((item) => {
                const isCurrent = item.id === currentProjectId && !item.archived;
                const disk = storageByProject.get(item.id);
                const progress = item.dialogueCount > 0 ? Math.round((item.voicedDialogueCount / item.dialogueCount) * 100) : 0;
                const busy = busyId === item.id;
                return (
                  <article key={item.id} className={`project-card ${isCurrent ? 'is-current' : ''} ${item.archived ? 'is-archived' : ''}`}>
                    <div className="project-card-head">
                      <div className="project-card-title">
                        <strong>{item.name}</strong>
                        <div className="project-card-badges">
                          {isCurrent ? <span className="project-badge is-active">当前打开</span> : null}
                          {item.archived ? <span className="project-badge is-archived">已归档</span> : null}
                          {item.genre ? <span className="project-badge">{item.genre}</span> : null}
                        </div>
                      </div>
                      <time>{formatDate(item.updatedAt)}</time>
                    </div>
                    <div className="project-card-metrics">
                      <span><b>{item.sceneCount || 0}</b> 场景</span>
                      {item.episodeCount > 0 ? <span><b>{item.episodeCount}</b> 分集</span> : null}
                      <span><b>{item.voicedDialogueCount || 0}/{item.dialogueCount || 0}</b> 对白</span>
                      <span><b>{item.lockedVoiceCount || 0}</b> 锁音</span>
                      <span><b>{disk?.exportCount ?? item.exportCount ?? 0}</b> 成片</span>
                      {disk ? <span><b>{formatBytes(disk.totalBytes)}</b> 占用</span> : null}
                    </div>
                    <div className="project-progress" aria-label={`配音进度 ${progress}%`}><span style={{ width: `${progress}%` }} /></div>
                    {item.sourceFilename ? <p className="project-card-source">来源：{item.sourceFilename}</p> : null}
                    <div className="project-card-actions">
                      {!item.archived ? (
                        <button className={`button ${isCurrent ? 'secondary-button' : 'primary-button'}`} type="button" disabled={busy} onClick={() => onOpenProject(item.id)}>
                          <FolderOpen size={13} />{isCurrent ? '回到工作台' : '打开作品'}
                        </button>
                      ) : (
                        <button className="button primary-button" type="button" disabled={busy} onClick={() => handleRestore(item)}>
                          <ArchiveRestore size={13} />恢复作品
                        </button>
                      )}
                      {!item.archived ? (
                        <button className="button secondary-button" type="button" disabled={busy} onClick={() => setRenameTarget(item)}>
                          <Pencil size={13} />重命名
                        </button>
                      ) : null}
                      {!item.archived ? (
                        <button className="button ghost-button" type="button" disabled={busy} onClick={() => handleArchive(item)}>
                          <Archive size={13} />归档
                        </button>
                      ) : null}
                      <button className="button ghost-button is-danger-text" type="button" disabled={busy} onClick={() => handlePermanentDelete(item)}>
                        <Trash2 size={13} />彻底删除
                      </button>
                    </div>
                  </article>
                );
              })}
            </div>
          )}
        </section>
      ) : null}

      {tab === 'exports' ? (
        <section className="projects-section">
          <div className="asset-toolbar">
            <div className="vd-library-filters" role="group" aria-label="成片范围">
              <button type="button" className={`chip ${exportScope === 'all' ? 'is-on' : ''}`} aria-pressed={exportScope === 'all'} onClick={() => setExportScope('all')}>
                全部作品（{exportsList.length}）
              </button>
              {currentProjectId ? (
                <button type="button" className={`chip ${exportScope === 'current' ? 'is-on' : ''}`} aria-pressed={exportScope === 'current'} onClick={() => setExportScope('current')}>
                  仅当前作品（{exportsList.filter((item) => item.projectId === currentProjectId).length}）
                </button>
              ) : null}
            </div>
            <span className="muted">共 {visibleExports.length} 条导出记录</span>
          </div>

          {!visibleExports.length ? (
            <div className="empty-project">
              <FileAudio size={24} />
              <h3>还没有导出的成片</h3>
              <p>在「制作中心」导出单场、分集或整集 MP3 后，所有成片都会集中列在这里试听、下载或清理。</p>
            </div>
          ) : (
            <div className="export-history-list">
              {visibleExports.map((record) => {
                const format = (record.format || 'mp3').toLowerCase();
                const formatLabel = format.toUpperCase();
                const isVideo = format === 'mp4';
                const playId = `exp:${record.id}`;
                const playing = !isVideo && audio.id === playId && audio.playing;
                const videoOpen = isVideo && previewVideoId === record.id;
                const busy = busyId === record.id;
                return (
                  <article key={record.id} className={`export-history-row ${record.fileExists ? '' : 'is-missing'} ${videoOpen ? 'has-video-open' : ''}`}>
                    <div className="export-history-copy">
                      <div className="export-history-head">
                        <span className={`project-badge is-scope-${record.scope}`}>{SCOPE_LABELS[record.scope] || record.scope}</span>
                        <span className={`format-badge is-fmt-${format}`}>{formatLabel}</span>
                        <strong>{record.title || record.filename}</strong>
                        {record.projectName ? <small>{record.projectName}</small> : null}
                      </div>
                      <p>
                        {record.durationMs ? `${formatDuration(record.durationMs)} · ` : ''}
                        {record.sceneCount ? `${record.sceneCount} 场 · ` : ''}
                        {record.meta?.chapterCount ? `${record.meta.chapterCount} 章 · ` : ''}
                        {record.meta?.width && record.meta?.height ? `${record.meta.width}×${record.meta.height} · ` : ''}
                        {Number.isFinite(record.lufs) ? `${record.lufs} LUFS · ` : ''}
                        {formatBytes(record.sizeBytes)} · {formatDate(record.createdAt)}
                        {!record.fileExists ? ' · 磁盘文件已不存在' : ''}
                      </p>
                    </div>
                    <div className="export-history-actions">
                      {isVideo ? (
                        <button className="button ghost-button" type="button" disabled={!record.fileExists} onClick={() => setPreviewVideoId(videoOpen ? '' : record.id)}>
                          <Film size={13} />{videoOpen ? '收起视频' : '播放视频'}
                        </button>
                      ) : (
                        <button className={`button ghost-button play-button ${playing ? 'is-playing' : ''}`} type="button" disabled={!record.fileExists} aria-pressed={playing} onClick={() => singleAudio.toggle(playId, record.url)}>
                          {playing ? <Pause size={13} /> : <Play size={13} />}{playing ? '停止' : '试听'}
                        </button>
                      )}
                      {record.fileExists ? (
                        <a className="button secondary-button" href={record.url} download={record.filename}>
                          <Download size={13} />下载 {formatLabel}
                        </a>
                      ) : null}
                      {record.srtUrl ? (
                        <a className="button ghost-button" href={record.srtUrl} download>
                          <FileText size={13} />SRT
                        </a>
                      ) : null}
                      {record.lrcUrl ? (
                        <a className="button ghost-button" href={record.lrcUrl} download>
                          <FileText size={13} />LRC
                        </a>
                      ) : null}
                      {record.attributionUrl ? (
                        <a className="button ghost-button" href={record.attributionUrl} download>
                          <BookType size={13} />来源清单
                        </a>
                      ) : null}
                      <button className="button ghost-button is-danger-text" type="button" disabled={busy} aria-label={`删除成片 ${record.title || record.filename}`} onClick={() => handleDeleteExport(record)}>
                        <Trash2 size={13} />删除
                      </button>
                    </div>
                    {videoOpen && record.fileExists ? (
                      <div className="export-history-video">
                        <video controls playsInline src={record.url} />
                      </div>
                    ) : null}
                  </article>
                );
              })}
            </div>
          )}
        </section>
      ) : null}

      {tab === 'storage' && storage ? (
        <section className="projects-section storage-section">
          <div className="storage-cards">
            <div className="storage-card is-highlight">
              <span>本地总占用</span>
              <strong>{formatBytes(storage.totalBytes)}</strong>
              <small>含媒体、参考音、导出成片与数据库</small>
            </div>
            <div className="storage-card is-reclaimable">
              <span>可安全清理空间</span>
              <strong>{formatBytes(storage.reclaimableBytes)}</strong>
              <small>未引用缓存 {storage.cachedUnreferencedCount} + 孤立媒体 {storage.orphanMediaCount} + 预混 {storage.previewCount}</small>
            </div>
            <div className="storage-card">
              <span>作品媒体（已保护）</span>
              <strong>{formatBytes(storage.referencedMediaBytes)}</strong>
              <small>{storage.referencedMediaCount} 个在用 / 归档作品引用文件</small>
            </div>
            <div className="storage-card">
              <span>参考音与个人声优库</span>
              <strong>{formatBytes(storage.voiceReferenceBytes)}</strong>
              <small>{storage.voiceReferenceCount} 个参考音（清理绝不误删）</small>
            </div>
            <div className="storage-card">
              <span>已导出成片</span>
              <strong>{formatBytes(storage.exportBytes)}</strong>
              <small>{storage.exportCount} 个成片与来源清单</small>
            </div>
            <div className="storage-card">
              <span>内置 CC0 与数据库</span>
              <strong>{formatBytes(storage.builtinBytes + storage.databaseBytes)}</strong>
              <small>内置素材 {storage.builtinCount} 条 · SQLite {formatBytes(storage.databaseBytes)}</small>
            </div>
          </div>

          <div className="storage-cleanup-panel">
            <div className="storage-cleanup-head">
              <div>
                <h3><ShieldCheck size={15} aria-hidden="true" />一键安全清理</h3>
                <p>自动跳过所有进行中与已归档作品的引用音频、个人声优库及内置 CC0 素材。</p>
              </div>
              <button className="button primary-button" type="button" disabled={cleaning || storage.activeTasks} onClick={runCleanup}>
                {cleaning ? <LoaderCircle size={14} className="spin" /> : <Trash2 size={14} />}
                {storage.activeTasks ? '任务运行中，暂不可清理' : cleaning ? '正在清理…' : '执行安全清理'}
              </button>
            </div>
            <div className="storage-options">
              <label className="vd-consent">
                <input type="checkbox" checked={cleanupOpts.clearUnreferencedCache} onChange={(event) => setCleanupOpts((c) => ({ ...c, clearUnreferencedCache: event.target.checked }))} />
                <span>清理未被引用的旧合成缓存（{formatBytes(storage.cachedUnreferencedBytes)}，{storage.cachedUnreferencedCount} 个文件）</span>
              </label>
              <label className="vd-consent">
                <input type="checkbox" checked={cleanupOpts.clearOrphanMedia} onChange={(event) => setCleanupOpts((c) => ({ ...c, clearOrphanMedia: event.target.checked }))} />
                <span>清理孤立媒体与过期临时文件（{formatBytes(storage.orphanMediaBytes)}，{storage.orphanMediaCount} 个文件）</span>
              </label>
              <label className="vd-consent">
                <input type="checkbox" checked={cleanupOpts.clearPreviews} onChange={(event) => setCleanupOpts((c) => ({ ...c, clearPreviews: event.target.checked }))} />
                <span>清理场景预混试听临时文件（{formatBytes(storage.previewBytes)}，{storage.previewCount} 个文件）</span>
              </label>
              <label className="vd-consent">
                <input type="checkbox" checked={cleanupOpts.clearExports} onChange={(event) => setCleanupOpts((c) => ({ ...c, clearExports: event.target.checked }))} />
                <span>同时清空全部历史导出 MP3（{formatBytes(storage.exportBytes)}，清空后可重新导出）</span>
              </label>
            </div>
          </div>

          {storage.projects?.length ? (
            <div className="storage-project-table">
              <div className="section-caption">各作品空间占用</div>
              {storage.projects.map((row) => (
                <div key={row.projectId} className="storage-project-row">
                  <strong>{row.name}{row.archived ? <small>（已归档）</small> : null}</strong>
                  <span>媒体 {formatBytes(row.mediaBytes)}</span>
                  <span>成片 {formatBytes(row.exportBytes)}（{row.exportCount} 个）</span>
                  <b>{formatBytes(row.totalBytes)}</b>
                </div>
              ))}
            </div>
          ) : null}
        </section>
      ) : null}

      {renameTarget ? (
        <RenameProjectDialog project={renameTarget} onSave={handleRename} onClose={() => setRenameTarget(null)} />
      ) : null}
    </main>
  );
}
