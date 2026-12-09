import { AlertTriangle, Check, GitMerge, LoaderCircle, LockKeyhole, Save, Search, Sparkles } from 'lucide-react';
import { useEffect, useMemo, useState } from 'react';
import { chainApi } from '../../lib/chain-api.js';
import { goFixText, missingNames, missingText, missingVoiceRoles } from '../../lib/one-click.js';
import { DirectableBadge } from '../DirectableBadge';
import { ModalShell } from '../ModalShell';
import { castDirectableBanner } from '../../lib/directable';
import { singleAudio } from '../../lib/single-audio.js';
import { engineMeta } from '../../lib/engine.js';
import { emptyDraft, roleLines, roleVoiceStatus, staleLineCount, voiceFromReference } from '../../lib/voice-design.js';
import { VoiceDesignPanel } from '../voice/VoiceDesignPanel';

// Field names and values are the casting contract with the server's one-click
// voice assignment: user-set values win over the analyzer's guesses.
// Stored values are the same Chinese words the story analyzer writes.
export const GENDER_OPTIONS = ['男', '女', '未知'];
export const AGE_OPTIONS = ['儿童', '少年', '青年', '中年', '老年', '未知'];
const normalize = (options, value) => (options.includes(value) ? value : '未知');

function MergeCharacterDialog({ source, characters, scenes, hasSourceVoice, onConfirm, onClose }) {
  const candidates = characters.filter((item) => item.id !== source.id);
  const [targetId, setTargetId] = useState(candidates[0]?.id || '');
  const [keepVoice, setKeepVoice] = useState('target');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const sourceLineCount = roleLines(scenes, source.id).length;
  const target = candidates.find((item) => item.id === targetId) || candidates[0];
  const submit = async () => {
    if (!target) return;
    setBusy(true);
    setError('');
    try {
      await onConfirm({ sourceRoleId: source.id, targetRoleId: target.id, keepVoice });
      onClose();
    } catch (failure) {
      setError(failure.message);
      setBusy(false);
    }
  };
  return (
    <ModalShell title={`合并角色「${source.name}」`} onClose={onClose} className="merge-character-dialog">
      <div className="dialog-form">
        <p className="muted">把「{source.name}」（{sourceLineCount} 句台词）合并进另一个角色，并删除「{source.name}」这条重复角色记录。</p>
        <label className="setting-field">
          <span>合并到目标角色</span>
          <select value={targetId} onChange={(event) => setTargetId(event.target.value)}>
            {candidates.map((item) => <option key={item.id} value={item.id}>{item.name}（{roleLines(scenes, item.id).length} 句）</option>)}
          </select>
        </label>
        {hasSourceVoice ? (
          <div className="setting-field">
            <span>音色保留方式</span>
            <label className="vd-consent"><input type="radio" name="keep-voice" value="target" checked={keepVoice === 'target'} onChange={() => setKeepVoice('target')} /><span>保留目标角色「{target?.name || ''}」的音色（默认）</span></label>
            <label className="vd-consent"><input type="radio" name="keep-voice" value="source" checked={keepVoice === 'source'} onChange={() => setKeepVoice('source')} /><span>改用「{source.name}」的已配置音色</span></label>
          </div>
        ) : null}
        <p className="muted">已有音频不会丢失；若迁移后音色发生变化，受影响的句子会自动标为「需重渲」，可在审听页重配。</p>
      </div>
      {error ? <p className="dialog-error" role="alert">{error}</p> : null}
      <div className="dialog-actions">
        <button className="button secondary-button" type="button" onClick={onClose}>取消</button>
        <button className="button primary-button" type="button" disabled={busy || !target} onClick={submit}>{busy ? <LoaderCircle size={14} className="spin" /> : <GitMerge size={14} />}确认合并</button>
      </div>
    </ModalShell>
  );
}

// breeze：本地 Breeze 模式（声音设计 handoff v3）——不显示 voice_id / 可导演，改成描述生成 / 上传录音 + 锁定参考音色。
export function VoicesView({ characters: rawCharacters, voiceReferences = null, voiceReferenceHistory = null, voiceMap, voiceDesignConfig, onDesignVoice, onSetVoice, onUpdateCharacter, onMergeCharacter = null, onToast, breeze = null, scenes = [], projectId = '', voiceDrafts = null, onApplyVoice, onOpenSettings, initialRoleId = '', focusRequest = 0 }) {
  // Breeze：角色「定了什么声音」与历史版本以服务端 state.voiceReferences / voiceReferenceHistory 为准。
  const characters = useMemo(() => {
    if (!breeze || !voiceReferences) return rawCharacters;
    return rawCharacters.map((character) => {
      const serverHistory = Array.isArray(voiceReferenceHistory?.[character.id])
        ? voiceReferenceHistory[character.id].map((ref) => voiceFromReference(ref)).filter(Boolean)
        : null;
      return {
        ...character,
        voice: voiceFromReference(voiceReferences[character.id], character.voice),
        ...(serverHistory ? { voiceHistory: serverHistory } : {}),
      };
    });
  }, [rawCharacters, voiceReferences, voiceReferenceHistory, breeze]);
  const [selectedId, setSelectedId] = useState(initialRoleId && characters.some((item) => item.id === initialRoleId) ? initialRoleId : characters[0]?.id || 'narrator');
  useEffect(() => { if (initialRoleId && characters.some((item) => item.id === initialRoleId)) setSelectedId(initialRoleId); }, [initialRoleId]); // eslint-disable-line react-hooks/exhaustive-deps
  // 同一时间只播一段：切换角色就停。
  useEffect(() => { singleAudio.stop(); }, [selectedId]);
  const [designing, setDesigning] = useState(false);
  const [mergeOpen, setMergeOpen] = useState(false);
  const [query, setQuery] = useState('');
  const [voiceId, setVoiceId] = useState('');
  useEffect(() => {
    if (!characters.some((item) => item.id === selectedId)) setSelectedId(characters[0]?.id || 'narrator');
  }, [characters, selectedId]);
  const selected = characters.find((item) => item.id === selectedId) || characters[0];
  const directableBanner = castDirectableBanner({ characters, voiceMap, config: voiceDesignConfig });
  const configuredVoiceId = selected ? voiceMap?.[selected.id] || '' : '';
  const visibleCharacters = characters.filter((character) => `${character.name} ${character.role} ${voiceMap?.[character.id] || ''}`.toLowerCase().includes(query.trim().toLowerCase()));
  useEffect(() => setVoiceId(configuredVoiceId), [configuredVoiceId, selected?.id]);
  const handleMerge = async (payload) => {
    if (!onMergeCharacter) return;
    await onMergeCharacter(payload);
    setSelectedId(payload.targetRoleId);
  };
  if (selected && breeze) return <BreezeVoicesView {...{ characters, scenes, selected, selectedId, setSelectedId, query, setQuery, visibleCharacters, breeze, projectId, voiceDrafts, onApplyVoice, onUpdateCharacter, onMergeCharacter: onMergeCharacter ? handleMerge : null, onToast, onOpenSettings, focusRequest }} />;
  if (!selected) return <main className="asset-view"><div className="empty-project"><h2>还没有角色</h2><p>导入并拆解小说后，识别出的角色会出现在这里。</p></div></main>;
  const canMerge = Boolean(onMergeCharacter) && selected.id !== 'narrator' && characters.length > 1;
  const design = async () => {
    setDesigning(true);
    try {
      const result = await onDesignVoice({ characterId: selected.id, voiceId, description: selected.description, sampleText: `${selected.name}，这是我在整部作品中保持一致的声音。` });
      onToast(result.status === 1 ? `音色设计任务已提交：${result.voiceId}` : `音色已设计并锁定：${result.voiceId}`);
    } catch (error) { onToast(error.message); }
    finally { setDesigning(false); }
  };
  return (
    <main className="asset-view voices-view">
      <header className="view-header"><div><span className="view-kicker">当前作品的角色资产</span><h2>角色音色</h2><p>每个角色的 voice_id 随项目保存，不会与其他小说混用；在右侧详情中绑定或设计音色。</p></div></header>
      <div className="asset-toolbar"><label className="search-field"><Search size={15} /><input aria-label="搜索角色" value={query} onChange={(event) => setQuery(event.target.value)} placeholder="搜索角色或音色 ID" /></label><div className="toolbar-summary"><span><Check size={13} />{Object.values(voiceMap || {}).filter(Boolean).length} / {characters.length} 个角色已锁定</span><span>按项目独立保存</span></div></div>
      <div className="voice-workspace">
        <section className="voice-list" aria-label="角色列表">
          {directableBanner ? <p className="drift-risk-hint directable-banner" role="note"><AlertTriangle size={12} />{directableBanner}</p> : null}
          {visibleCharacters.map((character) => {
            const mapped = voiceMap?.[character.id];
            return <button className={`voice-list-row ${selectedId === character.id ? 'is-selected' : ''}`} type="button" key={character.id} onClick={() => setSelectedId(character.id)}><span className="large-avatar" style={{ '--avatar-color': character.color || 'var(--color-accent)' }}>{character.name.slice(0, 1)}</span><span className="voice-list-copy"><strong>{character.name}<small>{character.role}</small></strong><span>{character.description}</span><span className="voice-traits">{(character.traits || []).map((trait) => <i key={trait}>{trait}</i>)}</span></span><span className="voice-score"><b>{mapped ? '已配置' : '待配置'}</b><small>{mapped || '没有 voice_id'}</small><DirectableBadge voiceId={mapped} /></span><span className="lock-cell"><LockKeyhole size={13} /></span></button>;
          })}
        </section>
        <aside className="voice-detail">
          <div className="detail-top"><div className="detail-avatar" style={{ '--avatar-color': selected.color || 'var(--color-accent)' }}>{selected.name.slice(0, 1)}</div><div className="detail-top-copy"><span>{selected.role}</span><h3>{selected.name}<DirectableBadge voiceId={configuredVoiceId} /></h3><p>{configuredVoiceId || '尚未绑定真实 voice_id'}</p></div>{canMerge ? <button className="button ghost-button detail-merge-btn" type="button" onClick={() => setMergeOpen(true)}><GitMerge size={13} />合并角色</button> : null}</div>
          <div className={`voice-lock-banner ${configuredVoiceId ? '' : 'is-unconfigured'}`}><LockKeyhole size={15} /><span><strong>{configuredVoiceId ? '真实音色身份已锁定' : '角色音色尚未完成'}</strong><small>{configuredVoiceId ? '所有场景固定使用这个 voice_id' : '填写控制台音色库中的 speaker_id / voice_id 后锁定到当前作品'}</small></span></div>
          <div className="casting-fields">
            <label className="setting-field"><span>性别</span><select aria-label={`${selected.name}的性别`} value={normalize(GENDER_OPTIONS, selected.gender)} onChange={(event) => onUpdateCharacter(selected.id, { gender: event.target.value })}>{GENDER_OPTIONS.map((value) => <option key={value} value={value}>{value}</option>)}</select></label>
            <label className="setting-field"><span>年龄段</span><select aria-label={`${selected.name}的年龄段`} value={normalize(AGE_OPTIONS, selected.age)} onChange={(event) => onUpdateCharacter(selected.id, { age: event.target.value })}>{AGE_OPTIONS.map((value) => <option key={value} value={value}>{value}</option>)}</select></label>
          </div>
          <p className="casting-hint">一键成片按性别和年龄段匹配预设音色；这里标注的值优先于自动拆解的判断。</p>
          <label className="setting-field voice-id-field"><span>{engineMeta(voiceDesignConfig?.provider).voiceIdLabel}</span><input value={voiceId} placeholder={engineMeta(voiceDesignConfig?.provider).voiceIdPlaceholder} onChange={(event) => setVoiceId(event.target.value)} /></label>
          <button className="button primary-button full-button" type="button" disabled={!voiceId.trim() || voiceId.trim() === configuredVoiceId} onClick={() => { onSetVoice(selected.id, voiceId.trim()); onToast(`已绑定 ${selected.name} 的 voice_id`); }}><Save size={14} />保存 voice_id</button>
          <dl className="voice-facts"><div><dt>角色定位</dt><dd>{selected.role || '角色'}</dd></div><div><dt>性别 · 年龄</dt><dd>{normalize(GENDER_OPTIONS, selected.gender)} · {normalize(AGE_OPTIONS, selected.age)}</dd></div><div><dt>项目音色</dt><dd>{configuredVoiceId ? '已锁定' : '待配置'}</dd></div><div><dt>角色 ID</dt><dd>{selected.id}</dd></div><div><dt>一致性策略</dt><dd>固定 ID</dd></div></dl>
          <section className="voice-description"><div className="section-caption">声音圣经</div><p>{selected.description}</p><div className="voice-boundary"><span>表演边界</span><p>允许情绪变化，但保持共鸣位置、发声年龄与句尾习惯稳定。高强度情绪优先改变气息与节奏，不改变基础音色。</p></div></section>
          <div className="voice-actions"><button className="button secondary-button full-button" type="button" disabled={designing || !voiceId.trim() || voiceDesignConfig?.provider !== 'volcengine-api-key'} onClick={design}><Sparkles size={15} />{designing ? '正在提交' : '设计当前音色'}</button><p>先填写控制台预创建的音色槽位 speaker_id。音色设计复用“模型连接”中的新版 API Key，并会消耗控制台额度。</p></div>
        </aside>
      </div>
      {mergeOpen ? <MergeCharacterDialog source={selected} characters={characters} scenes={scenes} hasSourceVoice={Boolean(configuredVoiceId)} onConfirm={handleMerge} onClose={() => setMergeOpen(false)} /> : null}
    </main>
  );
}

function BreezeVoicesView({ characters, scenes, selected, selectedId, setSelectedId, query, setQuery, visibleCharacters, breeze, projectId, voiceDrafts, onApplyVoice, onUpdateCharacter, onMergeCharacter, onToast, onOpenSettings, focusRequest = 0 }) {
  const lockedCount = characters.filter((character) => character.voice?.referenceId).length;
  const lines = roleLines(scenes, selected.id);
  const [mergeOpen, setMergeOpen] = useState(false);
  const canMerge = Boolean(onMergeCharacter) && selected.id !== 'narrator' && characters.length > 1;
  // 还没定声音的角色（GET /api/projects/{id}/voice-readiness；读不到就按项目自己算）。
  const [readiness, setReadiness] = useState(null);
  useEffect(() => {
    let alive = true;
    chainApi.voiceReadiness(projectId).then((result) => { if (alive) setReadiness(result); }).catch(() => { if (alive) setReadiness(null); });
    return () => { alive = false; };
  }, [projectId, lockedCount]);
  const missing = missingVoiceRoles({ readiness, config: { ttsEngine: 'breeze' }, characters, scenes });
  // 「去给X定声音」：选中那个角色，焦点放到声音描述框。
  const [focusToken, setFocusToken] = useState(focusRequest);
  useEffect(() => { if (focusRequest) setFocusToken(focusRequest); }, [focusRequest]);
  const goFix = (roleId) => { setSelectedId(roleId); setFocusToken(Date.now()); };
  return (
    <main className="asset-view voices-view is-breeze">
      <header className="view-header"><div><span className="view-kicker">当前作品的角色资产 · 本地 Breeze</span><h2>角色音色</h2><p>每个角色锁定一段参考音频，之后的每句台词都从它克隆。参考音色随项目保存，不和其他小说混用。</p></div></header>
      <div className="asset-toolbar"><label className="search-field"><Search size={15} /><input aria-label="搜索角色" value={query} onChange={(event) => setQuery(event.target.value)} placeholder="搜索角色" /></label><div className="toolbar-summary"><span><Check size={13} />{lockedCount} / {characters.length} 个角色已定声音</span><span>按项目独立保存</span></div></div>
      {missing.length ? <div className="readiness-banner" role="status"><AlertTriangle size={14} aria-hidden="true" /><div><strong>{missingText(missing)}</strong><p>{missingNames(missing)}</p></div>{missing[0].roleId !== selected.id || !focusToken ? <button className="button secondary-button" type="button" onClick={() => goFix(missing[0].roleId)}>{goFixText(missing)}</button> : null}</div> : null}
      <div className="voice-workspace">
        <section className="voice-list" aria-label="角色列表">
          {visibleCharacters.map((character) => {
            const draft = voiceDrafts?.drafts?.[character.id];
            const status = roleVoiceStatus(character, draft);
            const stale = character.voice?.referenceId ? staleLineCount(roleLines(scenes, character.id)) : 0;
            const tone = character.voice?.referenceId ? 'is-locked' : status === '未设计' ? 'is-empty' : 'is-working';
            return <button className={`voice-list-row ${selectedId === character.id ? 'is-selected' : ''}`} type="button" key={character.id} aria-current={selectedId === character.id ? 'true' : undefined} onClick={() => setSelectedId(character.id)}><span className="large-avatar" style={{ '--avatar-color': character.color || 'var(--color-accent)' }}>{character.name.slice(0, 1)}</span><span className="voice-list-copy"><strong>{character.name}<small>{character.role}</small></strong><span>{character.voice?.description || character.voiceDescription || character.description}</span></span><span className="voice-score"><b className={`role-status-pill ${tone}`}>{status}</b>{stale ? <small className="stale-pill">{stale} 句需重渲</small> : null}</span><span className="lock-cell">{character.voice?.referenceId ? <LockKeyhole size={13} aria-label="已锁定" /> : null}</span></button>;
          })}
        </section>
        <aside className="voice-detail" aria-label={`${selected.name}的声音设计`}>
          <div className="detail-top"><div className="detail-avatar" style={{ '--avatar-color': selected.color || 'var(--color-accent)' }}>{selected.name.slice(0, 1)}</div><div className="detail-top-copy"><span>{selected.role}</span><h3>{selected.name}</h3><p>{lines.length} 句台词 · {normalize(GENDER_OPTIONS, selected.gender)} · {normalize(AGE_OPTIONS, selected.age)}</p></div>{canMerge ? <button className="button ghost-button detail-merge-btn" type="button" onClick={() => setMergeOpen(true)}><GitMerge size={13} />合并角色</button> : null}</div>
          {onUpdateCharacter ? (
            <details className="breeze-role-meta">
              <summary>编辑角色设定（性别、年龄与声音描述）</summary>
              <div className="casting-fields">
                <label className="setting-field"><span>性别</span><select aria-label={`${selected.name}的性别`} value={normalize(GENDER_OPTIONS, selected.gender)} onChange={(event) => onUpdateCharacter(selected.id, { gender: event.target.value })}>{GENDER_OPTIONS.map((value) => <option key={value} value={value}>{value}</option>)}</select></label>
                <label className="setting-field"><span>年龄段</span><select aria-label={`${selected.name}的年龄段`} value={normalize(AGE_OPTIONS, selected.age)} onChange={(event) => onUpdateCharacter(selected.id, { age: event.target.value })}>{AGE_OPTIONS.map((value) => <option key={value} value={value}>{value}</option>)}</select></label>
              </div>
              <label className="setting-field"><span>声学特征描述</span><textarea rows={2} aria-label={`${selected.name}的声学特征描述`} value={selected.voiceDescription || ''} placeholder="例如：沉稳中年男声，略带沙哑，吐字清晰" onChange={(event) => onUpdateCharacter(selected.id, { voiceDescription: event.target.value })} /></label>
            </details>
          ) : null}
          <VoiceDesignPanel key={selected.id} character={selected} characters={characters} lines={lines} draft={voiceDrafts?.drafts?.[selected.id] || emptyDraft(selected.voice?.description || selected.voiceDescription || '')} actions={voiceDrafts} breeze={breeze} projectId={projectId} onApplyVoice={onApplyVoice} onToast={onToast} onOpenSettings={onOpenSettings} focusToken={selected.id === selectedId ? focusToken : 0} />
        </aside>
      </div>
      {mergeOpen ? <MergeCharacterDialog source={selected} characters={characters} scenes={scenes} hasSourceVoice={Boolean(selected.voice?.referenceId)} onConfirm={onMergeCharacter} onClose={() => setMergeOpen(false)} /> : null}
    </main>
  );
}
