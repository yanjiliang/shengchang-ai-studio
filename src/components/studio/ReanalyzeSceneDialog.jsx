import { LoaderCircle, RefreshCw, ShieldCheck } from 'lucide-react';
import { useEffect, useState } from 'react';
import { api } from '../../lib/api.js';
import { ModalShell } from '../ModalShell';

function sceneDefaultText(scene) {
  return (scene?.lines || [])
    .map((line) => {
      const text = String(line.text || '').trim();
      if (!text) return '';
      if (line.type === 'dialogue') {
        if (!line.speaker || line.speakerId === 'narrator' || line.speaker === '旁白') return text;
        return `${line.speaker}：「${text}」`;
      }
      return `[${line.label || line.type}] ${text}`;
    })
    .filter(Boolean)
    .join('\n');
}

export function ReanalyzeSceneDialog({ scene, onReanalyzeChapter, onReanalyzeScene, onClose }) {
  const hasBookChapter = Boolean(scene?.sourceBookId && Number.isInteger(scene?.sourceChapterIndex));
  const [scope, setScope] = useState(hasBookChapter ? 'chapter' : 'scene');
  const [chapterText, setChapterText] = useState('');
  const [chapterLoading, setChapterLoading] = useState(hasBookChapter);
  const [chapterError, setChapterError] = useState('');
  const [sceneText, setSceneText] = useState(() => sceneDefaultText(scene));
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    if (!hasBookChapter) return undefined;
    let alive = true;
    setChapterLoading(true);
    setChapterError('');
    api.getBookChapter(scene.sourceBookId, scene.sourceChapterIndex)
      .then((res) => { if (alive) setChapterText(res.chapter?.text || ''); })
      .catch((err) => { if (alive) { setChapterError(err.message); setScope('scene'); } })
      .finally(() => { if (alive) setChapterLoading(false); });
    return () => { alive = false; };
  }, [hasBookChapter, scene?.sourceBookId, scene?.sourceChapterIndex]);

  const activeText = scope === 'chapter' ? chapterText : sceneText;

  const submit = async () => {
    if (!activeText.trim()) { setError('重拆正文不能为空'); return; }
    setSubmitting(true);
    setError('');
    try {
      if (scope === 'chapter' && hasBookChapter) {
        await onReanalyzeChapter({
          bookId: scene.sourceBookId,
          chapterIndex: scene.sourceChapterIndex,
          chapterTitle: scene.sourceChapterTitle || scene.title,
          text: chapterText,
        });
      } else {
        await onReanalyzeScene(scene.id, { text: sceneText, title: scene.sourceChapterTitle || '' });
      }
      onClose();
    } catch (failure) {
      setError(failure.message);
      setSubmitting(false);
    }
  };

  return (
    <ModalShell title={`重拆场景「${scene.title}」`} onClose={onClose} className="reanalyze-dialog">
      <div className="dialog-form">
        <p className="reanalyze-safe-note">
          <ShieldCheck size={14} aria-hidden="true" />
          <span>将原地替换目标场景，<strong>完整保留所有角色已锁定的参考音色、分集位置与其他场景的已生成音频</strong>。</span>
        </p>

        {hasBookChapter ? (
          <div className="reanalyze-scope-tabs" role="radiogroup" aria-label="重拆范围">
            <label className={`chip ${scope === 'chapter' ? 'is-on' : ''}`}>
              <input type="radio" name="reanalyze-scope" value="chapter" checked={scope === 'chapter'} disabled={Boolean(chapterError)} onChange={() => setScope('chapter')} />
              <span>重拆所属章节（{scene.sourceChapterTitle || `第 ${scene.sourceChapterIndex + 1} 章`}）</span>
            </label>
            <label className={`chip ${scope === 'scene' ? 'is-on' : ''}`}>
              <input type="radio" name="reanalyze-scope" value="scene" checked={scope === 'scene'} onChange={() => setScope('scene')} />
              <span>仅重拆当前这 1 个场景</span>
            </label>
          </div>
        ) : null}

        {chapterError ? <p className="muted">原书导入记录已删除或不可读（{chapterError}），已切换为仅重拆当前场景。</p> : null}

        {scope === 'chapter' && chapterLoading ? (
          <p className="muted"><LoaderCircle size={13} className="spin" /> 正在读取原章节正文…</p>
        ) : (
          <label className="setting-field">
            <span>{scope === 'chapter' ? '章节原文（可直接修正错别字后再拆解）' : '场景正文（可粘贴原文片段或微调当前台词）'}</span>
            <textarea
              rows={9}
              value={activeText}
              onChange={(event) => (scope === 'chapter' ? setChapterText(event.target.value) : setSceneText(event.target.value))}
              placeholder="输入要重新拆解的小说正文…"
            />
          </label>
        )}

        {error ? <p className="dialog-error" role="alert">{error}</p> : null}
        <div className="dialog-actions">
          <button className="button secondary-button" type="button" onClick={onClose}>取消</button>
          <button className="button primary-button" type="button" disabled={submitting || chapterLoading || !activeText.trim()} onClick={submit}>
            {submitting ? <LoaderCircle size={14} className="spin" /> : <RefreshCw size={14} />}
            {scope === 'chapter' ? '开始重拆本章' : '开始重拆本场'}
          </button>
        </div>
      </div>
    </ModalShell>
  );
}
