import {
  ArrowDown, ArrowUp, BookType, Download, FileText, Film, Layers, LoaderCircle, Pause,
  Play, Plus, Sparkles, Trash2, WandSparkles, X,
} from 'lucide-react';
import { useCallback, useEffect, useMemo, useState } from 'react';
import { api } from '../../lib/api.js';
import { EXPORT_LOCK_TEXT } from '../../lib/export-lock.js';
import { singleAudio } from '../../lib/single-audio.js';
import { useSingleAudio } from '../../lib/useSingleAudio.js';
import {
  episodeStats, normalizeEpisodes, resolveEpisodeScenes, unassignedScenes,
} from '../../../shared/episodes.mjs';
import { SCENE_CROSSFADE_OPTIONS } from '../../../shared/mix-defaults.mjs';

function formatDuration(ms) {
  const totalSec = Math.max(0, Math.round((Number(ms) || 0) / 1000));
  if (!totalSec) return '待估算';
  return `${Math.floor(totalSec / 60)}分${String(totalSec % 60).padStart(2, '0')}秒`;
}

export function EpisodesWorkspace({
  project,
  mediaReport,
  onSaveEpisodes,
  onAutoGroupEpisodes,
  onExportEpisode,
  onGenerateMissing,
  onOpenScene,
  onOpenPublish,
  onUpdateMixSettings,
  generating = false,
  exporting = false,
  exportLocked = false,
  refreshToken = 0,
  onToast,
}) {
  const scenes = project.state?.scenes || [];
  const episodes = useMemo(() => normalizeEpisodes(project.state?.episodes || [], scenes), [project.state?.episodes, scenes]);
  const unassigned = useMemo(() => unassignedScenes(scenes, episodes), [scenes, episodes]);
  const [exportsByEpisode, setExportsByEpisode] = useState(new Map());
  const [perCount, setPerCount] = useState(3);
  const [grouping, setGrouping] = useState(false);
  const [exportingEpisodeId, setExportingEpisodeId] = useState('');
  const [editingTitleId, setEditingTitleId] = useState('');
  const [titleDraft, setTitleDraft] = useState('');
  const audio = useSingleAudio();

  const loadExports = useCallback(async () => {
    if (!project?.id) return;
    try {
      const res = await api.listProjectExports(project.id);
      const map = new Map();
      for (const item of res.exports || []) {
        if (item.scope === 'episode' && item.episodeId && (!item.format || item.format === 'mp3') && !map.has(item.episodeId)) {
          map.set(item.episodeId, item);
        }
      }
      setExportsByEpisode(map);
    } catch { /* ignore */ }
  }, [project?.id]);

  useEffect(() => { loadExports(); }, [loadExports, refreshToken]);
  useEffect(() => () => singleAudio.stop(), []);

  const commitEpisodes = async (next) => {
    const normalized = normalizeEpisodes(next, scenes);
    await onSaveEpisodes(normalized);
  };

  const runAutoGroup = async (mode, extra = {}) => {
    if (!scenes.length) { onToast('当前作品还没有场景，请先导入小说'); return; }
    setGrouping(true);
    try {
      await onAutoGroupEpisodes({ mode, ...extra });
    } finally {
      setGrouping(false);
    }
  };

  const addEpisode = async (seedSceneIds = []) => {
    const number = episodes.length + 1;
    const next = [
      ...episodes,
      { id: `ep-${Date.now().toString(36)}-${number}`, number, title: `第 ${number} 集`, summary: '', sceneIds: seedSceneIds },
    ];
    await commitEpisodes(next);
  };

  const moveEpisode = async (index, delta) => {
    const target = index + delta;
    if (target < 0 || target >= episodes.length) return;
    const next = [...episodes];
    const [item] = next.splice(index, 1);
    next.splice(target, 0, item);
    await commitEpisodes(next);
  };

  const removeEpisode = async (episodeId) => {
    await commitEpisodes(episodes.filter((item) => item.id !== episodeId));
    onToast('已解散该分集（原有场景保留在「未分集场景」中）');
  };

  const startRename = (ep) => {
    setEditingTitleId(ep.id);
    setTitleDraft(ep.title);
  };

  const finishRename = async (episodeId) => {
    const clean = titleDraft.trim();
    setEditingTitleId('');
    if (!clean) return;
    await commitEpisodes(episodes.map((item) => (item.id === episodeId ? { ...item, title: clean } : item)));
  };

  const removeSceneFromEpisode = async (episodeId, sceneId) => {
    await commitEpisodes(episodes.map((item) => (
      item.id === episodeId ? { ...item, sceneIds: item.sceneIds.filter((id) => id !== sceneId) } : item
    )));
  };

  const assignSceneToEpisode = async (sceneId, targetEpisodeId) => {
    if (!targetEpisodeId) return;
    await commitEpisodes(episodes.map((item) => {
      const cleaned = item.sceneIds.filter((id) => id !== sceneId);
      return item.id === targetEpisodeId ? { ...item, sceneIds: [...cleaned, sceneId] } : { ...item, sceneIds: cleaned };
    }));
  };

  const triggerEpisodeExport = async (ep) => {
    setExportingEpisodeId(ep.id);
    try {
      await onExportEpisode({ episodeId: ep.id, title: ep.title });
      await loadExports();
    } finally {
      setExportingEpisodeId('');
    }
  };

  if (!scenes.length) {
    return (
      <div className="empty-project">
        <Layers size={24} />
        <h3>还没有可分集的场景</h3>
        <p>先在「场景导演」导入小说或创建场景，再回到这里按章/按集编组并分别导出 MP3。</p>
      </div>
    );
  }

  return (
    <section className="episodes-workspace">
      <div className="episodes-toolbar">
        <div className="episodes-toolbar-left">
          <button className="button primary-button" type="button" disabled={grouping} onClick={() => runAutoGroup('by-chapter')}>
            {grouping ? <LoaderCircle size={14} className="spin" /> : <Sparkles size={14} />}按章节自动分集
          </button>
          <div className="episodes-inline-group">
            <select aria-label="每集场景数" value={perCount} onChange={(event) => setPerCount(Number(event.target.value))}>
              {[2, 3, 4, 5, 8, 10].map((n) => <option key={n} value={n}>每 {n} 场一集</option>)}
            </select>
            <button className="button secondary-button" type="button" disabled={grouping} onClick={() => runAutoGroup('by-count', { scenesPerEpisode: perCount })}>
              按场数切集
            </button>
          </div>
          <button className="button secondary-button" type="button" disabled={grouping} onClick={() => runAutoGroup('by-chars', { targetCharsPerEpisode: 3000 })}>
            按字数均衡分集
          </button>
          <button className="button ghost-button" type="button" onClick={() => addEpisode([])}>
            <Plus size={14} />新建空白分集
          </button>
        </div>
        <div className="episodes-toolbar-right">
          {onUpdateMixSettings ? (() => {
            const currentCrossfadeMs = Math.max(0, Number(project.state?.mixSettings?.sceneCrossfadeMs) || 0);
            const choices = SCENE_CROSSFADE_OPTIONS.some((item) => item.ms === currentCrossfadeMs)
              ? SCENE_CROSSFADE_OPTIONS
              : [...SCENE_CROSSFADE_OPTIONS, { label: `自定义 · ${(currentCrossfadeMs / 1000).toFixed(1)} 秒`, ms: currentCrossfadeMs }];
            return (
              <label className="crossfade-select" title="整集/分集导出时相邻场景间的等功率交叉淡化时长">
                <span>场景转场</span>
                <select value={currentCrossfadeMs} onChange={(event) => onUpdateMixSettings({ sceneCrossfadeMs: Number(event.target.value) })}>
                  {choices.map((item) => <option key={item.ms} value={item.ms}>{item.label}</option>)}
                </select>
              </label>
            );
          })() : null}
          {exportLocked ? <span className="export-lock-note" role="status">{EXPORT_LOCK_TEXT}</span> : null}
          <button className="button secondary-button" type="button" disabled={exporting || exportLocked} onClick={() => onExportEpisode({})}>
            <Download size={14} />导出整部作品（{scenes.length} 场）
          </button>
        </div>
      </div>

      {!episodes.length ? (
        <div className="episodes-empty-hint">
          <Layers size={20} />
          <div>
            <strong>当前作品尚未分集（整部作品默认作为一个整集导出）</strong>
            <p>长篇连载建议点击上方「按章节自动分集」或「按场数切集」，把几十章拆成多集独立管理、独立补全对白与按集导出 MP3。</p>
          </div>
        </div>
      ) : (
        <div className="episodes-list">
          {episodes.map((ep, index) => {
            const stats = episodeStats(ep, scenes, mediaReport);
            const epScenes = resolveEpisodeScenes(ep, scenes);
            const latestExport = exportsByEpisode.get(ep.id);
            const playId = latestExport ? `ep-exp:${latestExport.id}` : '';
            const playing = Boolean(playId) && audio.id === playId && audio.playing;
            const busyThis = exporting && exportingEpisodeId === ep.id;
            return (
              <article key={ep.id} className="episode-card">
                <header className="episode-card-head">
                  <span className="episode-index">EP {String(ep.number).padStart(2, '0')}</span>
                  {editingTitleId === ep.id ? (
                    <input
                      className="episode-title-input"
                      value={titleDraft}
                      autoFocus
                      maxLength={80}
                      onChange={(event) => setTitleDraft(event.target.value)}
                      onBlur={() => finishRename(ep.id)}
                      onKeyDown={(event) => {
                        if (event.key === 'Enter') finishRename(ep.id);
                        else if (event.key === 'Escape') setEditingTitleId('');
                      }}
                    />
                  ) : (
                    <button type="button" className="episode-title-btn" title="点击重命名本集" onClick={() => startRename(ep)}>
                      <strong>{ep.title}</strong>
                    </button>
                  )}
                  <div className="episode-meta">
                    <span>{stats.sceneCount} 场</span>
                    <span>{stats.voicedCount}/{stats.dialogueCount} 句已配</span>
                    <span>{stats.charCount} 字</span>
                    {stats.durationMs > 0 ? <span>{formatDuration(stats.durationMs)}</span> : null}
                    {stats.staleCount > 0 ? <span className="is-warning">{stats.staleCount} 句需重渲</span> : null}
                  </div>
                  <div className="episode-head-controls">
                    <button type="button" className="button ghost-button" disabled={index === 0} aria-label="上移分集" onClick={() => moveEpisode(index, -1)}><ArrowUp size={13} /></button>
                    <button type="button" className="button ghost-button" disabled={index === episodes.length - 1} aria-label="下移分集" onClick={() => moveEpisode(index, 1)}><ArrowDown size={13} /></button>
                    <button type="button" className="button ghost-button" aria-label={`解散${ep.title}`} title="解散分集（保留场景）" onClick={() => removeEpisode(ep.id)}><Trash2 size={13} /></button>
                  </div>
                </header>

                <div className="episode-scenes-chips">
                  {epScenes.length ? epScenes.map((scene) => (
                    <span key={scene.id} className="episode-scene-chip">
                      <button type="button" className="episode-scene-jump" onClick={() => onOpenScene(scene.id)}>
                        <b>{scene.number}</b> {scene.title}
                      </button>
                      <button type="button" className="episode-scene-remove" aria-label={`从${ep.title}移除${scene.title}`} title="移出本集" onClick={() => removeSceneFromEpisode(ep.id, scene.id)}>
                        <X size={11} />
                      </button>
                    </span>
                  )) : <small className="muted">还没有分配场景，可从下方「未分集场景」添加。</small>}
                </div>

                <footer className="episode-card-footer">
                  <div className="episode-export-status">
                    {latestExport && latestExport.fileExists ? (
                      <>
                        <button type="button" className={`button ghost-button play-button ${playing ? 'is-playing' : ''}`} aria-pressed={playing} onClick={() => singleAudio.toggle(playId, latestExport.url)}>
                          {playing ? <Pause size={12} /> : <Play size={12} />}{playing ? '停止' : '试听成片'}
                        </button>
                        <a className="button ghost-button" href={latestExport.url} download={latestExport.filename}>
                          <Download size={12} />下载 MP3
                        </a>
                        {latestExport.srtUrl ? (
                          <a className="button ghost-button" href={latestExport.srtUrl} download>
                            <FileText size={12} />SRT
                          </a>
                        ) : null}
                        {latestExport.lrcUrl ? (
                          <a className="button ghost-button" href={latestExport.lrcUrl} download>
                            <FileText size={12} />LRC
                          </a>
                        ) : null}
                        {latestExport.attributionUrl ? (
                          <a className="button ghost-button" href={latestExport.attributionUrl} download>
                            <BookType size={12} />来源清单
                          </a>
                        ) : null}
                        {Number.isFinite(latestExport.lufs) ? <small className="muted">{latestExport.lufs} LUFS</small> : null}
                      </>
                    ) : <small className="muted">尚未导出本集成片</small>}
                  </div>
                  <div className="episode-card-actions">
                    {stats.missingCount > 0 ? (
                      <button className="button secondary-button" type="button" disabled={generating} onClick={() => onGenerateMissing(ep.sceneIds)}>
                        {generating ? <LoaderCircle size={13} className="spin" /> : <WandSparkles size={13} />}补全本集对白 · {stats.missingCount}
                      </button>
                    ) : null}
                    {onOpenPublish && stats.voicedSceneCount > 0 ? (
                      <button className="button secondary-button" type="button" onClick={() => onOpenPublish({ kind: 'episode', episodeId: ep.id })}>
                        <Film size={13} />字幕 / M4B / 视频
                      </button>
                    ) : null}
                    <button
                      className="button primary-button"
                      type="button"
                      disabled={!stats.voicedSceneCount || exporting || exportLocked}
                      onClick={() => triggerEpisodeExport(ep)}
                    >
                      {busyThis ? <LoaderCircle size={13} className="spin" /> : <Download size={13} />}
                      {busyThis ? '正在导出…' : `导出本集 MP3`}
                    </button>
                  </div>
                </footer>
              </article>
            );
          })}
        </div>
      )}

      {episodes.length > 0 && unassigned.length > 0 ? (
        <section className="unassigned-scenes-box">
          <header>
            <div>
              <h4>未分集场景（{unassigned.length}）</h4>
              <p>这些场景还没有归入任何分集，可直接指派到已有分集，或一键新建为下一集。</p>
            </div>
            <button className="button secondary-button" type="button" onClick={() => addEpisode(unassigned.map((s) => s.id))}>
              <Plus size={13} />全部建为第 {episodes.length + 1} 集
            </button>
          </header>
          <div className="unassigned-scenes-list">
            {unassigned.map((scene) => (
              <div key={scene.id} className="unassigned-scene-row">
                <span><b>{scene.number}</b> {scene.title}</span>
                <select aria-label={`将${scene.title}加入分集`} defaultValue="" onChange={(event) => { if (event.target.value) assignSceneToEpisode(scene.id, event.target.value); }}>
                  <option value="">加入指定分集…</option>
                  {episodes.map((ep) => <option key={ep.id} value={ep.id}>{ep.title}</option>)}
                </select>
              </div>
            ))}
          </div>
        </section>
      ) : null}
    </section>
  );
}
