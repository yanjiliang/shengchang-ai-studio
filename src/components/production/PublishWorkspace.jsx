import {
  BookHeadphones, BookType, Check, Download, FileAudio, FileText, Film,
  ImagePlus, LoaderCircle, Pause, Play, RefreshCw, Sparkles, Subtitles, Trash2, Video,
} from 'lucide-react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { api, waitForTask } from '../../lib/api.js';
import { EXPORT_LOCK_TEXT } from '../../lib/export-lock.js';
import { singleAudio } from '../../lib/single-audio.js';
import { useSingleAudio } from '../../lib/useSingleAudio.js';
import {
  COVER_THEMES,
  SUBTITLE_FORMATS,
  VIDEO_ASPECTS,
  coverThemeOf,
  normalizePublishSettings,
  videoAspectOf,
} from '../../../shared/publish-presets.mjs';
import { normalizeEpisodes } from '../../../shared/episodes.mjs';

function formatClock(ms) {
  const totalSec = Math.max(0, Math.round((Number(ms) || 0) / 1000));
  const min = Math.floor(totalSec / 60);
  const sec = totalSec % 60;
  return `${String(min).padStart(2, '0')}:${String(sec).padStart(2, '0')}`;
}

function formatBytes(bytes) {
  const n = Number(bytes) || 0;
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / (1024 * 1024)).toFixed(1)} MB`;
}

function triggerDownload(url, filename) {
  if (!url) return;
  const anchor = document.createElement('a');
  anchor.href = url;
  if (filename) anchor.download = filename;
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
}

export function PublishWorkspace({
  project,
  initialScope = null,
  onUpdatePublishSettings,
  onRefreshProject,
  exportLocked = false,
  refreshToken = 0,
  onToast,
}) {
  const scenes = project?.state?.scenes || [];
  const episodes = useMemo(() => normalizeEpisodes(project?.state?.episodes || [], scenes), [project?.state?.episodes, scenes]);
  const settings = useMemo(() => normalizePublishSettings(project?.state?.publishSettings), [project?.state?.publishSettings]);
  const cover = project?.state?.cover || null;

  const [scopeKind, setScopeKind] = useState(initialScope?.kind || 'full'); // 'full' | 'episode' | 'scene'
  const [selectedEpisodeId, setSelectedEpisodeId] = useState(initialScope?.episodeId || episodes[0]?.id || '');
  const [selectedSceneId, setSelectedSceneId] = useState(initialScope?.sceneId || scenes[0]?.id || '');
  const [authorDraft, setAuthorDraft] = useState(settings.author);
  const [uploadingCover, setUploadingCover] = useState(false);

  const [subPreview, setSubPreview] = useState(null);
  const [loadingPreview, setLoadingPreview] = useState(false);
  const [exportsList, setExportsList] = useState([]);
  const [activeVideoUrl, setActiveVideoUrl] = useState('');

  const [m4bJob, setM4bJob] = useState(null); // { progress, message }
  const [videoJob, setVideoJob] = useState(null); // { progress, message }
  const coverInputRef = useRef(null);
  const audio = useSingleAudio();

  useEffect(() => { setAuthorDraft(settings.author); }, [settings.author]);
  useEffect(() => {
    if (!initialScope) return;
    if (initialScope.kind === 'episode' && initialScope.episodeId) {
      setScopeKind('episode');
      setSelectedEpisodeId(initialScope.episodeId);
    } else if (initialScope.kind === 'scene' && initialScope.sceneId) {
      setScopeKind('scene');
      setSelectedSceneId(initialScope.sceneId);
    }
  }, [initialScope]);
  useEffect(() => {
    if (scopeKind === 'episode' && !episodes.some((ep) => ep.id === selectedEpisodeId)) {
      if (episodes.length) setSelectedEpisodeId(episodes[0].id);
      else setScopeKind('full');
    }
  }, [scopeKind, episodes, selectedEpisodeId]);
  useEffect(() => {
    if (scopeKind === 'scene' && !scenes.some((s) => s.id === selectedSceneId)) {
      if (scenes.length) setSelectedSceneId(scenes[0].id);
      else setScopeKind('full');
    }
  }, [scopeKind, scenes, selectedSceneId]);
  useEffect(() => () => singleAudio.stop(), []);

  const scopeQuery = useMemo(() => {
    if (scopeKind === 'episode' && selectedEpisodeId) return { episodeId: selectedEpisodeId };
    if (scopeKind === 'scene' && selectedSceneId) return { sceneId: selectedSceneId };
    return {};
  }, [scopeKind, selectedEpisodeId, selectedSceneId]);

  const scopeLabel = useMemo(() => {
    if (scopeKind === 'episode') {
      const ep = episodes.find((item) => item.id === selectedEpisodeId);
      return ep ? ep.title : '指定分集';
    }
    if (scopeKind === 'scene') {
      const sc = scenes.find((item) => item.id === selectedSceneId);
      return sc ? `${sc.number} · ${sc.title}` : '指定单场';
    }
    return `整部作品（${scenes.length} 场）`;
  }, [scopeKind, selectedEpisodeId, selectedSceneId, episodes, scenes]);

  const loadExports = useCallback(async () => {
    if (!project?.id) return;
    try {
      const res = await api.listProjectExports(project.id);
      setExportsList(res.exports || []);
    } catch { /* ignore */ }
  }, [project?.id]);

  const loadSubtitlePreview = useCallback(async () => {
    if (!project?.id) return;
    setLoadingPreview(true);
    try {
      const res = await api.previewSubtitles(project.id, {
        format: 'srt',
        includeSpeaker: settings.includeSpeaker,
        ...scopeQuery,
      });
      setSubPreview(res);
    } catch {
      setSubPreview(null);
    } finally {
      setLoadingPreview(false);
    }
  }, [project?.id, settings.includeSpeaker, scopeQuery]);

  useEffect(() => { loadExports(); }, [loadExports, refreshToken]);
  useEffect(() => { loadSubtitlePreview(); }, [loadSubtitlePreview, refreshToken]);

  const updateSetting = (patch) => {
    onUpdatePublishSettings?.({ ...settings, ...patch });
  };

  const commitAuthor = () => {
    const clean = authorDraft.trim().slice(0, 60);
    if (clean !== settings.author) updateSetting({ author: clean });
  };

  const handleCoverFile = async (file) => {
    if (!file || !project?.id) return;
    setUploadingCover(true);
    try {
      await api.uploadCover(project.id, file);
      await onRefreshProject?.();
      onToast?.('作品封面已上传，将自动用于 M4B 与 MP4 成片');
    } catch (error) {
      onToast?.(error.message);
    } finally {
      setUploadingCover(false);
      if (coverInputRef.current) coverInputRef.current.value = '';
    }
  };

  const handleRemoveCover = async () => {
    if (!project?.id || !cover) return;
    setUploadingCover(true);
    try {
      await api.deleteCover(project.id);
      await onRefreshProject?.();
      onToast?.('已恢复为自动生成的主题封面');
    } catch (error) {
      onToast?.(error.message);
    } finally {
      setUploadingCover(false);
    }
  };

  const runM4bExport = async () => {
    if (exportLocked) { onToast?.(EXPORT_LOCK_TEXT); return; }
    if (!subPreview?.cueCount) { onToast?.('所选范围内还没有可导出的对白音频'); return; }
    setM4bJob({ progress: 4, message: '正在入队 M4B 有声书任务…' });
    try {
      const task = await api.exportM4b(project.id, {
        ...scopeQuery,
        author: authorDraft.trim(),
        coverTheme: settings.coverTheme,
        includeSpeaker: settings.includeSpeaker,
      });
      const completed = await waitForTask(task.id, (state) => {
        setM4bJob({ progress: state.progress || 10, message: state.message || '正在封装 M4B…' });
      });
      const result = completed.result || {};
      triggerDownload(result.url, result.name);
      onToast?.(`M4B 有声书已导出：${result.chapterCount || 0} 个章节 · ${formatClock(result.durationMs)}`);
      await loadExports();
    } catch (error) {
      onToast?.(error.message);
    } finally {
      setM4bJob(null);
    }
  };

  const runVideoExport = async () => {
    if (exportLocked) { onToast?.(EXPORT_LOCK_TEXT); return; }
    if (!subPreview?.cueCount) { onToast?.('所选范围内还没有可导出的对白音频'); return; }
    setVideoJob({ progress: 4, message: '正在入队 MP4 视频渲染任务…' });
    try {
      const task = await api.exportVideo(project.id, {
        ...scopeQuery,
        aspect: settings.aspect,
        coverTheme: settings.coverTheme,
        author: authorDraft.trim(),
        burnSubtitles: settings.burnSubtitles,
        includeSpeaker: settings.includeSpeaker,
        showWaveform: settings.showWaveform,
      });
      const completed = await waitForTask(task.id, (state) => {
        setVideoJob({ progress: state.progress || 10, message: state.message || '正在渲染 MP4 视频…' });
      });
      const result = completed.result || {};
      if (result.url) {
        setActiveVideoUrl(result.url);
        triggerDownload(result.url, result.name);
      }
      onToast?.(`MP4 视频成片已导出：${result.width}×${result.height} · ${formatClock(result.durationMs)}`);
      await loadExports();
    } catch (error) {
      onToast?.(error.message);
    } finally {
      setVideoJob(null);
    }
  };

  const theme = coverThemeOf(settings.coverTheme);
  const aspectSpec = videoAspectOf(settings.aspect);
  const sampleCue = subPreview?.cues?.find((cue) => !cue.isNarrator) || subPreview?.cues?.[0] || null;
  const hasVoicedAudio = Boolean(subPreview && subPreview.cueCount > 0);
  const busyExport = Boolean(m4bJob || videoJob);

  return (
    <section className="publish-workspace">
      <header className="publish-scope-bar">
        <div className="publish-scope-copy">
          <strong>分发范围</strong>
          <div className="publish-scope-tabs" role="tablist" aria-label="分发导出范围">
            <button type="button" className={`chip ${scopeKind === 'full' ? 'is-on' : ''}`} onClick={() => setScopeKind('full')}>
              整部作品（{scenes.length} 场）
            </button>
            {episodes.length > 0 ? (
              <button type="button" className={`chip ${scopeKind === 'episode' ? 'is-on' : ''}`} onClick={() => setScopeKind('episode')}>
                指定分集
              </button>
            ) : null}
            {scenes.length > 0 ? (
              <button type="button" className={`chip ${scopeKind === 'scene' ? 'is-on' : ''}`} onClick={() => setScopeKind('scene')}>
                指定单场（短视频快出）
              </button>
            ) : null}
          </div>
        </div>
        <div className="publish-scope-picker">
          {scopeKind === 'episode' && episodes.length > 0 ? (
            <select aria-label="选择分集" value={selectedEpisodeId} onChange={(event) => setSelectedEpisodeId(event.target.value)}>
              {episodes.map((ep) => <option key={ep.id} value={ep.id}>EP {String(ep.number).padStart(2, '0')} · {ep.title}</option>)}
            </select>
          ) : null}
          {scopeKind === 'scene' && scenes.length > 0 ? (
            <select aria-label="选择场景" value={selectedSceneId} onChange={(event) => setSelectedSceneId(event.target.value)}>
              {scenes.map((sc) => <option key={sc.id} value={sc.id}>{sc.number} · {sc.title}</option>)}
            </select>
          ) : null}
          <span className="publish-scope-meta">
            {loadingPreview ? '正在读取时间轴…' : hasVoicedAudio
              ? `${subPreview.chapterCount} 场 · ${subPreview.cueCount} 句字幕 · ${formatClock(subPreview.durationMs)}`
              : '所选范围暂无已配音对白'}
          </span>
        </div>
      </header>

      <div className="publish-grid">
        {/* 左列：视觉封面 + 实时画幅预览 */}
        <article className="publish-card publish-visual-card">
          <div className="publish-card-head">
            <div>
              <h3><Sparkles size={15} />封面与成片视觉预览</h3>
              <p>自定义封面或切换主题，同步应用于 M4B 内置封面与 MP4 视频画面。</p>
            </div>
            <div className="publish-cover-actions">
              <input
                ref={coverInputRef}
                type="file"
                accept="image/png,image/jpeg,image/webp"
                hidden
                onChange={(event) => handleCoverFile(event.target.files?.[0])}
              />
              <button className="button secondary-button" type="button" disabled={uploadingCover} onClick={() => coverInputRef.current?.click()}>
                {uploadingCover ? <LoaderCircle size={13} className="spin" /> : <ImagePlus size={13} />}
                {cover ? '更换封面图' : '上传封面图'}
              </button>
              {cover ? (
                <button className="button ghost-button" type="button" disabled={uploadingCover} onClick={handleRemoveCover}>
                  <Trash2 size={13} />恢复主题封面
                </button>
              ) : null}
            </div>
          </div>

          <div className="publish-stage-wrap">
            <div
              className={`publish-stage is-${settings.aspect}`}
              style={{
                background: `linear-gradient(180deg, ${theme.bgTop}, ${theme.bgBottom})`,
                '--stage-accent': theme.accent,
                '--stage-text': theme.textMain,
                '--stage-muted': theme.textMuted,
                '--stage-pill-bg': theme.speakerPillBg,
                '--stage-pill-text': theme.speakerPillText,
              }}
            >
              <div className="publish-stage-top">
                <div className="publish-stage-cover">
                  {cover?.url ? (
                    <img src={cover.url} alt={`${project.name} 封面`} />
                  ) : (
                    <div className="publish-stage-poster">
                      <span className="poster-genre">{project.genre || 'AI 广播剧'}</span>
                      <strong>{project.name}</strong>
                      <small>{scopeLabel}</small>
                    </div>
                  )}
                </div>
                <div className="publish-stage-info">
                  <span className="stage-kicker">{project.genre || 'AI 多人广播剧'}</span>
                  <h4>{project.name}</h4>
                  <p>{scopeLabel}</p>
                  {authorDraft.trim() ? <small>出品：{authorDraft.trim()}</small> : null}
                </div>
              </div>
              {settings.showWaveform ? (
                <div className="publish-stage-wave" aria-hidden="true">
                  {Array.from({ length: 28 }, (_, idx) => (
                    <i key={idx} style={{ height: `${24 + Math.round(Math.abs(Math.sin(idx * 0.72 + 0.5)) * 70)}%` }} />
                  ))}
                </div>
              ) : null}
              {settings.burnSubtitles ? (
                <div className="publish-stage-subtitle">
                  {settings.includeSpeaker && sampleCue?.speaker ? (
                    <span className="stage-speaker-pill">{sampleCue.speaker}</span>
                  ) : null}
                  <p>{sampleCue?.text || '「风雪夜归人，故事在此开场。」'}</p>
                </div>
              ) : null}
            </div>
          </div>

          <div className="publish-theme-row">
            <span className="publish-field-label">配色主题</span>
            <div className="publish-theme-chips" role="radiogroup" aria-label="封面主题">
              {COVER_THEMES.map((item) => (
                <button
                  key={item.id}
                  type="button"
                  role="radio"
                  aria-checked={settings.coverTheme === item.id}
                  className={`theme-chip ${settings.coverTheme === item.id ? 'is-active' : ''}`}
                  onClick={() => updateSetting({ coverTheme: item.id })}
                >
                  <i style={{ background: `linear-gradient(135deg, ${item.bgTop}, ${item.accent})` }} />
                  <span>{item.label}</span>
                </button>
              ))}
            </div>
          </div>

          <label className="setting-field publish-author-field">
            <span>作者 / 出品方署名（写入 M4B 元数据与视频封面）</span>
            <input
              value={authorDraft}
              maxLength={60}
              placeholder="例如：声场工作室 / 原著作者名（可选）"
              onChange={(event) => setAuthorDraft(event.target.value)}
              onBlur={commitAuthor}
            />
          </label>
        </article>

        {/* 右列：三大分发通道（同步字幕 / M4B 有声书 / MP4 视频成片） */}
        <div className="publish-channels">
          {/* 通道 1：同步字幕 */}
          <article className="publish-card">
            <div className="publish-card-head">
              <div>
                <h3><Subtitles size={15} />同步字幕导出（即时生成）</h3>
                <p>毫秒级对齐混音时间轴，无需重渲音频；每次导出 MP3/M4B/MP4 也会自动附带 .srt 与 .lrc。</p>
              </div>
              <label className="publish-toggle">
                <input
                  type="checkbox"
                  checked={settings.includeSpeaker}
                  onChange={(event) => updateSetting({ includeSpeaker: event.target.checked })}
                />
                <span>带角色名</span>
              </label>
            </div>
            <div className="publish-subtitle-buttons">
              {SUBTITLE_FORMATS.map((fmt) => (
                <a
                  key={fmt.id}
                  className={`button secondary-button ${!hasVoicedAudio ? 'is-disabled' : ''}`}
                  href={hasVoicedAudio ? api.subtitleUrl(project.id, { format: fmt.id, includeSpeaker: settings.includeSpeaker, ...scopeQuery }) : undefined}
                  aria-disabled={!hasVoicedAudio}
                  onClick={(event) => { if (!hasVoicedAudio) { event.preventDefault(); onToast?.('所选范围内暂无已配音对白'); } }}
                  download
                  title={fmt.hint}
                >
                  <Download size={13} />下载 .{fmt.ext}
                </a>
              ))}
            </div>
            {subPreview?.cues?.length ? (
              <div className="subtitle-preview-box">
                <div className="subtitle-preview-head">
                  <span>时间轴字幕预览（共 {subPreview.cueCount} 条）</span>
                  <button type="button" className="button ghost-button" onClick={loadSubtitlePreview}>
                    <RefreshCw size={12} />刷新
                  </button>
                </div>
                <ul>
                  {subPreview.cues.slice(0, 6).map((cue, idx) => (
                    <li key={`${cue.lineId}-${idx}`}>
                      <time>{formatClock(cue.startMs)}</time>
                      <span>{settings.includeSpeaker && cue.speaker && !cue.isNarrator ? <b>{cue.speaker}：</b> : null}{cue.text}</span>
                    </li>
                  ))}
                </ul>
              </div>
            ) : null}
          </article>

          {/* 通道 2：M4B 有声书 */}
          <article className="publish-card">
            <div className="publish-card-head">
              <div>
                <h3><BookHeadphones size={15} />M4B 章节有声书（Apple Books / 喜马拉雅）</h3>
                <p>从无损母带直压 AAC 192k，自动嵌入封面与按场景切分的章节跳转标记。</p>
              </div>
              <button
                className="button primary-button"
                type="button"
                disabled={!hasVoicedAudio || busyExport || exportLocked}
                onClick={runM4bExport}
              >
                {m4bJob ? <LoaderCircle size={14} className="spin" /> : <BookHeadphones size={14} />}
                {m4bJob ? `封装中 ${m4bJob.progress}%` : '导出带章节 M4B'}
              </button>
            </div>
            {m4bJob ? (
              <div className="publish-progress">
                <span>{m4bJob.message}</span>
                <div><i style={{ width: `${m4bJob.progress}%` }} /></div>
              </div>
            ) : null}
            {subPreview?.chapters?.length ? (
              <div className="chapter-pill-list">
                {subPreview.chapters.slice(0, 8).map((ch, idx) => (
                  <span key={`${ch.sceneId}-${idx}`} className="chapter-pill">
                    <b>{String(idx + 1).padStart(2, '0')}</b> {ch.title || `第 ${idx + 1} 场`} <em>{formatClock(ch.startMs)}</em>
                  </span>
                ))}
                {subPreview.chapters.length > 8 ? <span className="chapter-pill is-more">+{subPreview.chapters.length - 8} 章</span> : null}
              </div>
            ) : null}
          </article>

          {/* 通道 3：MP4 视频成片 */}
          <article className="publish-card">
            <div className="publish-card-head">
              <div>
                <h3><Film size={15} />封面波形字幕 MP4 视频成片</h3>
                <p>H.264 + AAC 192k + 实时波形 + 硬烧录中文字幕（兼带软字幕轨），一键直发视频平台。</p>
              </div>
              <button
                className="button primary-button"
                type="button"
                disabled={!hasVoicedAudio || busyExport || exportLocked}
                onClick={runVideoExport}
              >
                {videoJob ? <LoaderCircle size={14} className="spin" /> : <Video size={14} />}
                {videoJob ? `渲染中 ${videoJob.progress}%` : `渲染 ${aspectSpec.label} MP4`}
              </button>
            </div>

            <div className="aspect-options" role="radiogroup" aria-label="视频画幅">
              {VIDEO_ASPECTS.map((item) => (
                <button
                  key={item.id}
                  type="button"
                  role="radio"
                  aria-checked={settings.aspect === item.id}
                  className={`aspect-option ${settings.aspect === item.id ? 'is-active' : ''}`}
                  onClick={() => updateSetting({ aspect: item.id })}
                >
                  <strong>{item.label} {settings.aspect === item.id ? <Check size={12} /> : null}</strong>
                  <small>{item.width}×{item.height} · {item.platform}</small>
                </button>
              ))}
            </div>

            <div className="publish-video-toggles">
              <label className="publish-toggle">
                <input type="checkbox" checked={settings.burnSubtitles} onChange={(event) => updateSetting({ burnSubtitles: event.target.checked })} />
                <span>烧录动态中文字幕</span>
              </label>
              <label className="publish-toggle">
                <input type="checkbox" checked={settings.showWaveform} onChange={(event) => updateSetting({ showWaveform: event.target.checked })} />
                <span>叠加实时音频波形</span>
              </label>
              <label className="publish-toggle">
                <input type="checkbox" checked={settings.includeSpeaker} onChange={(event) => updateSetting({ includeSpeaker: event.target.checked })} />
                <span>字幕显示角色标签</span>
              </label>
            </div>

            {videoJob ? (
              <div className="publish-progress">
                <span>{videoJob.message}</span>
                <div><i style={{ width: `${videoJob.progress}%` }} /></div>
              </div>
            ) : null}

            {activeVideoUrl ? (
              <div className="publish-video-player">
                <video controls playsInline src={activeVideoUrl} />
              </div>
            ) : null}
          </article>
        </div>
      </div>

      {/* 本作品最新分发成果列表 */}
      <section className="publish-exports-box">
        <header>
          <div>
            <h4>本作品已生成成片（{exportsList.length}）</h4>
            <p>涵盖 MP3 音频、M4B 有声书与 MP4 视频成片，附带同步字幕与版权来源清单。</p>
          </div>
          <button className="button ghost-button" type="button" onClick={loadExports}><RefreshCw size={13} />刷新列表</button>
        </header>
        {exportsList.length ? (
          <div className="export-history-list">
            {exportsList.slice(0, 12).map((record) => {
              const fmt = (record.format || 'mp3').toUpperCase();
              const isVideo = record.format === 'mp4';
              const playId = `pub:${record.id}`;
              const playing = !isVideo && audio.id === playId && audio.playing;
              return (
                <article key={record.id} className={`export-history-row ${record.fileExists ? '' : 'is-missing'}`}>
                  <div className="export-history-copy">
                    <div className="export-history-head">
                      <span className={`format-badge is-fmt-${record.format || 'mp3'}`}>{fmt}</span>
                      <strong>{record.title || record.filename}</strong>
                      {record.meta?.width && record.meta?.height ? <small>{record.meta.width}×{record.meta.height}</small> : null}
                      {record.meta?.chapterCount ? <small>{record.meta.chapterCount} 章</small> : null}
                    </div>
                    <p>
                      {record.durationMs ? `${formatClock(record.durationMs)} · ` : ''}
                      {Number.isFinite(record.lufs) ? `${record.lufs} LUFS · ` : ''}
                      {formatBytes(record.sizeBytes)}
                      {!record.fileExists ? ' · 磁盘文件已不存在' : ''}
                    </p>
                  </div>
                  <div className="export-history-actions">
                    {isVideo ? (
                      <button
                        className="button ghost-button"
                        type="button"
                        disabled={!record.fileExists}
                        onClick={() => setActiveVideoUrl(activeVideoUrl === record.url ? '' : record.url)}
                      >
                        <Film size={13} />{activeVideoUrl === record.url ? '收起预览' : '播放视频'}
                      </button>
                    ) : (
                      <button
                        className={`button ghost-button play-button ${playing ? 'is-playing' : ''}`}
                        type="button"
                        disabled={!record.fileExists}
                        aria-pressed={playing}
                        onClick={() => singleAudio.toggle(playId, record.url)}
                      >
                        {playing ? <Pause size={13} /> : <Play size={13} />}{playing ? '停止' : '试听'}
                      </button>
                    )}
                    {record.fileExists ? (
                      <a className="button secondary-button" href={record.url} download={record.filename}>
                        <Download size={13} />下载 {fmt}
                      </a>
                    ) : null}
                    {record.srtUrl ? <a className="button ghost-button" href={record.srtUrl} download><FileText size={12} />SRT</a> : null}
                    {record.lrcUrl ? <a className="button ghost-button" href={record.lrcUrl} download><FileAudio size={12} />LRC</a> : null}
                    {record.attributionUrl ? <a className="button ghost-button" href={record.attributionUrl} download><BookType size={12} />来源清单</a> : null}
                  </div>
                </article>
              );
            })}
          </div>
        ) : (
          <p className="muted">还没有导出过成片，点击上方按钮即可生成带字幕的 MP3 / M4B / MP4。</p>
        )}
      </section>
    </section>
  );
}
