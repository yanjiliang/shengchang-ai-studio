import { AlertTriangle, Check, CircleDot, FlaskConical, LockKeyhole, MapPin, Mic2, Sparkles, Volume2 } from 'lucide-react';
import { useEffect, useState } from 'react';
import { DRIFT_RISK_HINT, emotionDriftRisk } from '../../lib/directable';
import { intensityOf, showsNoEmotion, zeroIntensityHint, NO_SUBTEXT_NOTE } from '../../lib/intensity.js';
import { DirectableBadge } from '../DirectableBadge';
import { DISTANCE_OPTIONS, DISTANCE_PRESETS, normalizeDistance } from '../../../shared/mix-defaults.mjs';

const emotions = ['警惕', '怀疑', '克制', '疲惫', '愤怒', '悲伤'];

// Direction-lab takes (Approach C): the same line under three contrasting
// directions. The pitch is the direction layer itself — identical text and
// voice, audibly different performances.
const labPresets = (line) => [
  { name: 'A · 隐忍克制', emotion: '克制', intensity: 30, subtext: '压住情绪，话里有话', distance: line?.distance || '近讲' },
  { name: 'B · 情绪外放', emotion: '愤怒', intensity: 85, subtext: '情绪决堤，音量抬高', distance: '近讲' },
  { name: 'C · 耳语试探', emotion: '警惕', intensity: 45, subtext: '贴近耳边，压低声音试探', distance: '耳语' },
];

function RangeField({ label, value, suffix, min = 0, max = 100, onChange, zeroLabel = '' }) {
  return (
    <label className="range-field">
      <span><b>{label}</b><output>{value}{suffix}{zeroLabel && Number(value) === 0 ? <em className="range-zero">{zeroLabel}</em> : null}</output></span>
      <input type="range" min={min} max={max} value={value} onChange={(event) => onChange(Number(event.target.value))} />
    </label>
  );
}

export function Inspector({ line, characters = [], voiceMap = {}, provider, config, onUpdate, onOpenVoices, onAcquireSound, onUnbindSound, onLabGenerate, lab, labGenerating }) {
  const [tab, setTab] = useState('performance');
  const [labOpen, setLabOpen] = useState(false);
  const [variants, setVariants] = useState(() => labPresets(line));

  // Variants reset to presets when the selected line changes; edits within a
  // line survive re-renders (state object identity changes on every keystroke,
  // so the dependency has to be the id, not the object).
  useEffect(() => { setVariants(labPresets(line)); setLabOpen(false); }, [line?.id]);
  const updateVariant = (index, patch) => setVariants((current) => current.map((variant, position) => position === index ? { ...variant, ...patch } : variant));

  if (!line || line.type !== 'dialogue') {
    return (
      <aside className="inspector">
        <div className="inspector-title"><strong>声音事件</strong></div>
        <div className="event-inspector-empty"><CircleDot size={28} /><h3>{line?.label || '选择一个事件'}</h3>{line ? <><div className="similarity-row"><span>当前绑定</span><b>{line.assetName ? `${line.assetName}${line.assetAuto ? '（自动匹配）' : ''}` : '未绑定素材'}</b></div><div className="event-binding-actions"><button className="button primary-button" type="button" onClick={() => onAcquireSound(line)}><Sparkles size={14} />{line.assetUrl ? '更换素材' : '获取素材'}</button>{line.assetUrl ? <button className="button secondary-button" type="button" onClick={() => onUnbindSound(line)}>解除绑定</button> : null}</div><p className="picker-note">按事件描述推荐内置素材、AI 生成，或从本地导入。解除绑定不会删除素材库中的音频。</p><textarea className="intent-editor" rows="6" value={line.text || ''} aria-label="事件描述" onChange={(event) => onUpdate({ text: event.target.value })} /></> : <p>选择对白或声音事件，在这里调整生成参数。</p>}</div>
      </aside>
    );
  }

  const character = characters.find((item) => item.id === line.speakerId) || { id: line.speakerId, name: line.speaker || '未命名角色' };
  const currentSpeakerId = line.speakerId || 'narrator';
  const voiceId = voiceMap?.[currentSpeakerId] || '';
  // 拆解归属错了时直接改这句的说话人；选项来自项目角色表，旁白始终可用。
  const speakerOptions = [...characters];
  if (!speakerOptions.some((item) => item.id === 'narrator')) speakerOptions.unshift({ id: 'narrator', name: '旁白', role: '叙事者' });
  if (!speakerOptions.some((item) => item.id === currentSpeakerId)) speakerOptions.unshift({ id: currentSpeakerId, name: line.speaker || '未命名角色', role: '' });
  const changeSpeaker = (speakerId) => {
    const next = speakerOptions.find((item) => item.id === speakerId);
    if (!next || next.id === currentSpeakerId) return;
    onUpdate({ speaker: next.name, speakerId: next.id });
  };
  // 没验证过的音色 + 这句带情绪指令 → 在指令旁提示（只在真正发指令的 seed-tts-2.0 下）。
  const driftRisk = emotionDriftRisk({ line, voiceId, config });
  const driftHint = driftRisk ? <p className="drift-risk-hint" role="note"><AlertTriangle size={11} />{DRIFT_RISK_HINT}</p> : null;
  // 强度 0：Breeze 只发语速（不发情绪、情绪来由）；豆包照旧发，所以只在 Breeze 下淡化并说明。
  const noEmotion = line ? showsNoEmotion(line.intensity, provider) : false;
  // 强度 0 时滑块旁的字：Breeze「不加情绪」；豆包「豆包上强度 0 按 40 处理」（数值照实显示 0）。
  const zeroLabel = zeroIntensityHint(0, provider);
  return (
    <aside className="inspector">
      <div className="inspector-title"><strong>导演检查器</strong></div>
      <div className="inspector-tabs" role="tablist">
        <button className={tab === 'performance' ? 'is-active' : ''} type="button" role="tab" aria-selected={tab === 'performance'} onClick={() => setTab('performance')}>表演</button>
        <button className={tab === 'voice' ? 'is-active' : ''} type="button" role="tab" aria-selected={tab === 'voice'} onClick={() => setTab('voice')}>声音</button>
        <button className={tab === 'space' ? 'is-active' : ''} type="button" role="tab" aria-selected={tab === 'space'} onClick={() => setTab('space')}>空间</button>
      </div>
      {tab === 'performance' ? (
        <>
          <section className="inspector-section">
            <div className="section-caption">当前角色</div>
            <button className="character-selector" type="button" onClick={onOpenVoices}>
              <span className="character-avatar" style={{ '--avatar-color': character.color || 'var(--color-accent)' }}>{character.name.slice(0, 1)}</span>
              <span><strong>{character.name}<DirectableBadge voiceId={voiceId} /></strong><small>{voiceId || '尚未绑定 voice_id'}</small></span>
              <span className="voice-lock"><LockKeyhole size={11} />{voiceId ? '已绑定' : '待配置'}</span>
            </button>
            <label className="speaker-switch">
              <span>切换角色</span>
              <select value={currentSpeakerId} onChange={(event) => changeSpeaker(event.target.value)} aria-label="切换这句台词的说话人">
                {speakerOptions.map((item) => <option key={item.id} value={item.id}>{item.name}{item.role ? ` · ${item.role}` : ''}</option>)}
              </select>
            </label>
            <p className="speaker-switch-hint">拆解归属不对时，直接在这里改成旁白或其他角色。</p>
            <div className="similarity-row"><span>当前音频</span><b>{line.audioUrl ? '已生成' : '待生成'}</b></div>
          </section>
          <section className={`inspector-section ${noEmotion ? 'is-muted' : ''}`}>
            <div className="section-caption">说话意图</div>
            <textarea className="intent-editor" rows="4" value={line.subtext || ''} placeholder="具体可演的心理动机或发声状态，如：明面客套，实则试探底牌" onChange={(event) => onUpdate({ subtext: event.target.value })} />
            {noEmotion ? <small className="muted-note">{NO_SUBTEXT_NOTE}</small> : provider === 'breeze' && currentSpeakerId === 'narrator' ? <small className="muted-note">Breeze 旁白不发送说话意图以防声线漂移；常规叙述自动走纯克隆，非中性情绪且强度 ≥ 40 时轻度引导。</small> : null}
          </section>
          <section className="inspector-section">
            <div className="section-caption">情绪与力度</div>
            <div className={`emotion-options ${noEmotion ? 'is-muted' : ''}`}>
              {emotions.map((emotion) => <button key={emotion} className={line.emotion === emotion ? 'is-active' : ''} type="button" onClick={() => onUpdate({ emotion })}>{emotion}</button>)}
            </div>
            <RangeField label="情绪强度" value={intensityOf(line.intensity)} suffix="%" zeroLabel={zeroLabel} onChange={(intensity) => onUpdate({ intensity })} />
            {driftHint}
            <RangeField label="语速" value={line.pace} suffix="%" min={70} max={120} onChange={(pace) => onUpdate({ pace })} />
          </section>
          <section className="inspector-section lab-section">
            <div className="section-caption">方向实验室</div>
            <button className="lab-toggle" type="button" onClick={() => setLabOpen((open) => !open)}><FlaskConical size={12} />{labOpen ? '收起对比' : '同一句台词，试三种演法'}</button>
            {labOpen ? (
              <>
                <p className="lab-hint">对比只用于试听，不会写回台词；应用某个方向后重新生成，会直接命中缓存、瞬间完成。</p>
                {variants.map((variant, index) => {
                  const audio = lab?.lineId === line.id ? lab.results?.[index]?.url : '';
                  const emotionOptions = emotions.includes(variant.emotion) ? emotions : [variant.emotion, ...emotions];
                  return (
                    <div className="lab-variant" key={variant.name}>
                      <div className="lab-variant-head">
                        <b>{variant.name}</b>
                        <button type="button" onClick={() => onUpdate({ emotion: variant.emotion, intensity: variant.intensity, subtext: variant.subtext, distance: variant.distance })}>应用方向</button>
                      </div>
                      <label className="lab-field"><span>情绪</span><select value={variant.emotion} onChange={(event) => updateVariant(index, { emotion: event.target.value })}>{emotionOptions.map((emotion) => <option key={emotion} value={emotion}>{emotion}</option>)}</select></label>
                      <RangeField label="强度" value={intensityOf(variant.intensity)} suffix="%" zeroLabel={zeroLabel} onChange={(intensity) => updateVariant(index, { intensity })} />
                      <label className="lab-field"><span>潜台词</span><input value={variant.subtext} onChange={(event) => updateVariant(index, { subtext: event.target.value })} /></label>
                      {audio ? <audio controls preload="none" src={audio} /> : null}
                    </div>
                  );
                })}
                <button className="button secondary-button full-button" type="button" disabled={labGenerating} onClick={() => onLabGenerate(line, variants)}>{labGenerating ? '正在生成对比…' : '生成对比试听'}</button>
              </>
            ) : null}
          </section>
          <section className="inspector-section continuity-section">
            <div className="section-caption">连续性</div>
            <div className="continuity-note"><Check size={15} /><p>人物一致性由项目固定 voice_id 保证；修改台词或表演参数后需重新生成当前音频。</p></div>
          </section>
        </>
      ) : null}
      {tab === 'voice' ? (
        <section className="inspector-section inspector-stack">
          <div className="section-caption">语音合成</div>
          <div className="parameter-row"><Mic2 size={15} /><span>语音适配器</span><b>{provider || '未配置'}</b></div>
          <div className="parameter-row"><LockKeyhole size={15} /><span>项目 voice_id</span><b>{voiceId || '待配置'}</b></div>
          <div className="parameter-row"><Check size={15} /><span>生成状态</span><b>{line.audioUrl ? '已有音频' : '没有音频'}</b></div>
          <button className="button secondary-button full-button" type="button" onClick={onOpenVoices}>管理角色音色</button>
        </section>
      ) : null}
      {tab === 'space' ? (() => {
        const currentDistance = normalizeDistance(line.distance);
        return (
          <section className="inspector-section inspector-stack">
            <div className="section-caption">声场位置</div>
            <div className="parameter-row"><MapPin size={15} /><span>说话距离</span><b>{currentDistance}</b></div>
            <label className="setting-field"><span>声场距离预设</span><select value={currentDistance} onChange={(event) => onUpdate({ distance: event.target.value })}>{DISTANCE_OPTIONS.map((option) => <option key={option} value={option}>{option}</option>)}</select></label>
            <div className="parameter-row"><Volume2 size={15} /><span>混音处理</span><b>{DISTANCE_PRESETS[currentDistance].summary}</b></div>
            <p className="picker-note">混音预听与导出时自动做声场处理，调整距离无需重新生成语音。</p>
          </section>
        );
      })() : null}
    </aside>
  );
}
