import { Check, Circle, Layers, Plus, RefreshCw, Sparkles, Trash2 } from 'lucide-react';
import { useMemo } from 'react';
import { normalizeEpisodes, resolveEpisodeScenes, unassignedScenes } from '../../../shared/episodes.mjs';

function isSceneGenerated(scene) {
  const dialogue = scene.lines?.filter((line) => line.type === 'dialogue') || [];
  return dialogue.length > 0 && dialogue.every((line) => Boolean(line.audioUrl));
}

function SceneState({ scene }) {
  if (isSceneGenerated(scene)) return <Check size={12} className="state-ready" aria-label="已生成" />;
  const status = scene.status;
  if (status === 'draft') return <Sparkles size={12} className="state-draft" aria-label="有改动" />;
  return <Circle size={9} className="state-pending" aria-label="待生成" />;
}

function formatMs(milliseconds) {
  const seconds = Math.max(0, Math.round((milliseconds || 0) / 1000));
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`;
}

export function SceneSidebar({
  project,
  scenes,
  currentSceneId,
  mediaReport,
  onSceneChange,
  onImportNovel,
  onAddScene,
  onDeleteScene,
  onReanalyzeScene = null,
  onOpenEpisodes = null,
}) {
  const generatedCount = scenes.filter(isSceneGenerated).length;
  const probedDuration = (sceneId) => mediaReport?.scenes?.find((item) => item.sceneId === sceneId)?.durationMs || 0;
  const episodes = useMemo(() => normalizeEpisodes(project?.state?.episodes || [], scenes), [project?.state?.episodes, scenes]);
  const unassigned = useMemo(() => unassignedScenes(scenes, episodes), [scenes, episodes]);

  const renderSceneRow = (scene) => {
    const probed = probedDuration(scene.id);
    return (
      <div className={`scene-row-wrap ${scene.id === currentSceneId ? 'is-selected' : ''}`} key={scene.id}>
        <button
          className={`scene-row ${scene.id === currentSceneId ? 'is-selected' : ''}`}
          type="button"
          onClick={() => onSceneChange(scene.id)}
        >
          <span className="scene-number">{scene.number}</span>
          <span className="scene-copy"><strong>{scene.title}</strong><small>{scene.cast}</small></span>
          <span className="scene-duration">{probed ? formatMs(probed) : scene.duration}</span>
          <SceneState scene={scene} />
        </button>
        {onReanalyzeScene ? (
          <button
            className="scene-reanalyze"
            type="button"
            aria-label={`重拆场景${scene.title}`}
            title="原地重拆本场或所属章节（保留已锁定音色）"
            onClick={() => onReanalyzeScene(scene)}
          >
            <RefreshCw size={12} />
          </button>
        ) : null}
        <button className="scene-delete" type="button" aria-label={`删除场景${scene.title}`} title="删除场景" onClick={() => onDeleteScene(scene.id)}><Trash2 size={13} /></button>
      </div>
    );
  };

  return (
    <aside className="scene-sidebar">
      <section className="project-summary">
        <div className="sidebar-eyebrow">当前作品</div>
        <div className="project-heading">
          <div>
            <h1>{project.name}</h1>
            <p>{project.genre || '未分类'} · {scenes.length} 个场景{episodes.length ? ` · ${episodes.length} 集` : ''}</p>
          </div>
        </div>
        <div className="project-progress"><span style={{ width: `${scenes.length ? (generatedCount / scenes.length) * 100 : 0}%` }} /></div>
        <div className="progress-copy"><span>{generatedCount} / {scenes.length} 场已生成</span><span>{project.sourceFilename || '未导入原文'}</span></div>
      </section>
      <div className="episode-row">
        <div>{episodes.length ? '分集与场景' : '场景列表'} <span>{project.name}</span></div>
        {onOpenEpisodes ? (
          <button type="button" className="sidebar-episodes-btn" title="管理分集编排与按集导出" onClick={onOpenEpisodes}>
            <Layers size={12} />{episodes.length ? `${episodes.length} 集` : '分集'}
          </button>
        ) : <strong>{scenes.length}</strong>}
      </div>
      <div className="scene-list">
        {episodes.length > 0 ? (
          <>
            {episodes.map((ep) => {
              const epScenes = resolveEpisodeScenes(ep, scenes);
              return (
                <div key={ep.id} className="sidebar-episode-group">
                  <div className="sidebar-episode-head">
                    <span>{ep.title}</span>
                    <small>{epScenes.length} 场</small>
                  </div>
                  {epScenes.map(renderSceneRow)}
                </div>
              );
            })}
            {unassigned.length > 0 ? (
              <div className="sidebar-episode-group">
                <div className="sidebar-episode-head">
                  <span>未分集场景</span>
                  <small>{unassigned.length} 场</small>
                </div>
                {unassigned.map(renderSceneRow)}
              </div>
            ) : null}
          </>
        ) : scenes.map(renderSceneRow)}
      </div>
      <button className="add-scene-button" type="button" onClick={onAddScene}><Plus size={14} />新建空场景</button>
      <button className="add-scene-button" type="button" onClick={onImportNovel}><Plus size={14} />导入或重新拆解小说</button>
      <div className="sidebar-footer-note"><span>小说原文</span><strong>{project.sourceFilename || '尚未导入'}</strong></div>
    </aside>
  );
}
