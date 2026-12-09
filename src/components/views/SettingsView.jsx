import { AlertCircle, AudioWaveform, BrainCircuit, Check, Cpu, Eye, EyeOff, KeyRound, LoaderCircle, Mic, RefreshCw, Save, ShieldCheck } from 'lucide-react';
import { useEffect, useId, useMemo, useRef, useState } from 'react';
import { HEADERS_REENTER, REENTER_KEY, configForSave, hasSavedHeaderSecret, llmSecretState, maskHeaders, providerSaved, secretState, ttsDraftFor, unmaskHeaders } from '../../lib/secrets.js';
import { sameEndpoint } from '../../../shared/endpoint.mjs';
import {
  ASR_PROVIDER_OPTIONS,
  ASR_QUICK_PRESETS,
  COSYVOICE_QUICK_PRESETS,
  CUSTOM_TTS_TEMPLATES,
  FISH_AUDIO_QUICK_PRESETS,
  OPENAI_TTS_QUICK_PRESETS,
  TTS_ENGINE_CATALOG,
  TTS_UI_PRESETS,
} from '../../../shared/tts-presets.mjs';
import { effectiveTtsEndpoint } from '../../../server/tts-providers.js';
import { LLM_BASE_PLACEHOLDER, LLM_KEY_NOTE, LLM_MODEL_PLACEHOLDER, llmBaseHint, llmConfigForView, llmFieldErrors, llmFingerprint, llmKeyPlaceholder, llmTestOutcome, llmUrlChanged, normalizeLlmBase, writeLlmVerified } from '../../lib/llm.js';
import { BREEZE_DEFAULT_BASE, BREEZE_HARDWARE_NOTE, BREEZE_LICENSE_FULL, BREEZE_START_HINT, BREEZE_TIME_NOTE, DOUBAO_PRESET, asrKeyRequired, breezeBaseHint, breezeBaseOf, breezePreset, engineMeta, engineOf, isLoopbackUrl, llmKeyRequired, needsCredential } from '../../lib/engine.js';
import { useBreezeStatus } from '../../lib/useBreezeStatus.js';

const PRIMARY_ENGINE_IDS = ['breeze', 'volcengine-api-key', 'fish-audio', 'cosyvoice', 'indextts', 'openai-tts'];

// 配音引擎多选切换：本地 Breeze / 豆包 2.0 / Fish Audio / CosyVoice / IndexTTS / OpenAI 兼容。
// 自定义 HTTP 接口和开发演示引擎保留在下方「接口类型」中。
export function EngineSwitch({ draft, savedConfig, onPick, status, checking, onRefresh }) {
  const engine = engineOf(draft);
  const activeId = engine === 'doubao' ? 'volcengine-api-key' : engine;
  const base = engine === 'breeze' ? breezeBaseOf(draft) : '';
  const options = PRIMARY_ENGINE_IDS.map((id) => {
    const meta = TTS_ENGINE_CATALOG.find((item) => item.id === id);
    return {
      id,
      title: meta.name,
      badge: meta.badge,
      commercial: meta.commercial,
      text: meta.tagline,
      pick: () => onPick(
        id === 'breeze'
          ? breezePreset(engine === 'breeze' ? base : savedConfig?.breezeEndpoint || BREEZE_DEFAULT_BASE)
          : id === 'volcengine-api-key'
            ? DOUBAO_PRESET
            : { provider: id },
      ),
    };
  });
  return (
    <div className="engine-switch">
      <div className="engine-options engine-options-grid" role="radiogroup" aria-label="配音引擎">
        {options.map((option) => (
          <button
            key={option.id}
            type="button"
            role="radio"
            aria-checked={activeId === option.id}
            className={`engine-option ${activeId === option.id ? 'is-selected' : ''}`}
            onClick={option.pick}
          >
            <span className="engine-option-mark" aria-hidden="true">{activeId === option.id ? <Check size={12} /> : null}</span>
            <span className="engine-option-head">
              <strong>{option.title}</strong>
              <em className={`engine-badge ${option.commercial ? 'is-commercial' : 'is-noncommercial'}`}>{option.badge}</em>
            </span>
            <small>{option.text}</small>
          </button>
        ))}
      </div>
      {engine === 'breeze' ? (
        <div className="breeze-settings">
          <div className={`breeze-status is-${status.state}`} role="status"><span className="breeze-status-dot" aria-hidden="true" /><strong>Breeze 服务 · {status.label}</strong>{status.detail ? <small>{status.detail}</small> : null}<button className="button ghost-button" type="button" disabled={checking} onClick={onRefresh}>{checking ? <LoaderCircle size={13} className="spin" /> : <RefreshCw size={13} />}重新检测</button></div>
          {status.state === 'disconnected' ? <p className="breeze-hint">{BREEZE_START_HINT}</p> : null}
          {status.state === 'unknown' ? <p className="breeze-hint">服务端还没有提供 Breeze 状态接口，保存后用一句台词试生成来确认连接。</p> : null}
          <label className="setting-field"><span>Breeze 服务地址</span><input value={draft.provider === 'breeze' ? draft.breezeEndpoint ?? '' : base} placeholder={BREEZE_DEFAULT_BASE} onChange={(event) => onPick({ provider: 'breeze', breezeEndpoint: event.target.value })} /><small>由声场服务端连接这个地址，浏览器不直接连 Breeze。只填 http://主机:端口，不用加 /tts。</small>{breezeBaseHint(draft.breezeEndpoint) ? <small className="field-warning" role="note">{breezeBaseHint(draft.breezeEndpoint)}</small> : null}</label>
          <ul className="breeze-notes">
            <li><Cpu size={13} aria-hidden="true" />{BREEZE_HARDWARE_NOTE}</li>
            <li><LoaderCircle size={13} aria-hidden="true" />{BREEZE_TIME_NOTE}；一次只生成一句，不按字计费。</li>
            <li className="license-note"><ShieldCheck size={13} aria-hidden="true" />{BREEZE_LICENSE_FULL}</li>
          </ul>
        </div>
      ) : null}
    </div>
  );
}


// 密钥输入：已保存时只显示「已设置 ···abc」+「更换」；点更换（或地址改了需要重填）才出输入框，带「显示」。
export function SecretField({ label, state, value, onChange, placeholder, note, error, autoFocusOnOpen = true }) {
  const id = useId();
  const inputRef = useRef(null);
  const [replacing, setReplacing] = useState(false);
  const [show, setShow] = useState(false);
  useEffect(() => { if (replacing && autoFocusOnOpen) inputRef.current?.focus(); }, [replacing, autoFocusOnOpen]);
  const collapsed = state.kept && !replacing && !String(value || '');
  return (
    <div className="setting-field secret-field">
      <label htmlFor={collapsed ? undefined : id} id={`${id}-label`}>{label} {state.kept ? <em className="key-saved">{state.label}</em> : null}</label>
      {collapsed
        ? <div className="secret-saved"><button type="button" className="button ghost-button" aria-describedby={`${id}-label`} onClick={() => setReplacing(true)}>更换</button></div>
        : <div className="secret-input"><input id={id} ref={inputRef} type={show ? 'text' : 'password'} value={value || ''} placeholder={state.kept ? '留空就继续用已设置的 Key' : placeholder} aria-invalid={Boolean(error)} aria-describedby={`${id}-note`} autoComplete="new-password" spellCheck={false} onChange={(event) => onChange(event.target.value)} /><button type="button" className="button ghost-button" aria-pressed={show} aria-controls={id} onClick={() => setShow(!show)}>{show ? <EyeOff size={13} aria-hidden="true" /> : <Eye size={13} aria-hidden="true" />}{show ? '隐藏' : '显示'}</button></div>}
      <span id={`${id}-note`}>{error ? <small className="field-error" role="alert">{error}</small> : null}{state.reenter ? <small className="field-warning" role="note">{REENTER_KEY}</small> : null}{note ? <small>{note}</small> : null}</span>
    </div>
  );
}

// 请求头 JSON：已保存的密钥值显示成「已保存，不显示」，保存时换回 __SAVED_SECRET__ 原样送回。
function HeadersField({ label, value, onChange, moved, rows = 3 }) {
  return <label className="setting-field"><span>{label}</span><textarea rows={rows} value={maskHeaders(value || '{}')} spellCheck={false} onChange={(event) => onChange(unmaskHeaders(event.target.value))} />{hasSavedHeaderSecret(value) ? <small className={moved ? 'field-warning' : ''} role={moved ? 'note' : undefined}>{moved ? HEADERS_REENTER : '「已保存，不显示」的值保存时原样保留。'}</small> : null}</label>;
}

// 文本模型（Design）：Base URL + API Key + 模型名 +「测试连接」。和 Breeze 分开，自己的保存按钮；
// 没测试也能保存，但导入小说要等测试通过（llm.js llmReady）。
export function LlmSettings({ draft, config, keyRequired, onChange, onSave, onTest }) {
  const ids = { base: useId(), model: useId(), result: useId() };
  const [saving, setSaving] = useState(false);
  const [testing, setTesting] = useState(false);
  const [result, setResult] = useState(null);
  const [errors, setErrors] = useState({});
  const [strippedHint, setStrippedHint] = useState('');
  // 改了地址 / Key / 模型名，上一次的测试结果就不算数了。
  const edit = (field, value) => { setResult(null); setErrors((current) => ({ ...current, [field]: undefined })); onChange(field, value); };
  const urlChanged = llmUrlChanged(draft.llmEndpoint, config.llmEndpoint);
  // 服务端规则：换了地址又没填新 Key，已保存的 Key 不再沿用（保存时会清掉）。
  const keyState = llmSecretState({ hasKey: config.hasLlmApiKey, hint: config.llmSecretHint, savedEndpoint: config.llmEndpoint, draftEndpoint: draft.llmEndpoint, typedKey: draft.llmApiKey });
  const keySaved = keyState.kept;
  const fields = () => { const { base, stripped } = normalizeLlmBase(draft.llmEndpoint); return { fields: { llmEndpoint: base, llmModel: String(draft.llmModel || '').trim(), llmApiKey: String(draft.llmApiKey || '').trim() }, stripped }; };
  const tidy = () => {
    const { fields: next, stripped } = fields();
    if (next.llmEndpoint !== draft.llmEndpoint) onChange('llmEndpoint', next.llmEndpoint);
    setStrippedHint(stripped ? llmBaseHint(draft.llmEndpoint) : '');
    return next;
  };
  const save = async () => {
    const next = tidy();
    const found = llmFieldErrors({ ...draft, ...next, hasLlmApiKey: keySaved }, { keyRequired });
    setErrors(found);
    if (found.llmModel || found.llmEndpoint) { document.getElementById(found.llmEndpoint ? ids.base : ids.model)?.focus(); return; }
    setSaving(true);
    try {
      const saved = await onSave(next);
      // 刚测通的就是这套设置：存完按保存后的样子记一次，导入时认得出来。
      if (result?.ok && result.fingerprint === llmFingerprint({ ...draft, ...next })) writeLlmVerified(saved, { latencyMs: result.latencyMs });
      onChange('llmApiKey', '');
    } catch (error) { setResult({ ok: false, text: error.message }); }
    finally { setSaving(false); }
  };
  const test = async () => {
    const next = tidy();
    setTesting(true); setResult(null); setErrors({});
    try {
      const outcome = llmTestOutcome(await onTest(next));
      const fingerprint = llmFingerprint({ ...draft, ...next });
      setResult({ ...outcome, fingerprint });
      if (outcome.field) setErrors({ [outcome.field]: outcome.text });
      // 测的就是已保存的设置（没改地址 / 模型 / Key）：直接记为连通。
      if (outcome.ok && !next.llmApiKey && !urlChanged && next.llmModel === String(config.llmModel || '').trim()) writeLlmVerified(config, { latencyMs: outcome.latencyMs });
    } catch (error) {
      const outcome = llmTestOutcome(error);
      setResult(outcome);
      if (outcome.field) setErrors({ [outcome.field]: outcome.text });
    } finally { setTesting(false); }
  };
  const unsavedVerified = result?.ok && (fields().fields.llmApiKey || urlChanged || fields().fields.llmModel !== String(config.llmModel || '').trim());
  return (
    <section className="settings-panel llm-settings-panel" aria-labelledby={`${ids.base}-title`}>
      <div className="settings-panel-head"><BrainCircuit size={17} /><div><strong id={`${ids.base}-title`}>文本模型</strong><p>用来把小说拆成角色、场景和台词。填任意 OpenAI 兼容服务的地址、Key 和模型名。</p></div></div>
      <label className="setting-field" htmlFor={ids.base}><span>Base URL</span><input id={ids.base} value={draft.llmEndpoint || ''} placeholder={LLM_BASE_PLACEHOLDER} aria-invalid={Boolean(errors.llmEndpoint)} aria-describedby={`${ids.base}-hint`} onChange={(event) => { setStrippedHint(''); edit('llmEndpoint', event.target.value); }} />
        <span id={`${ids.base}-hint`}>{errors.llmEndpoint ? <small className="field-error" role="alert">{errors.llmEndpoint}</small> : null}{strippedHint || llmBaseHint(draft.llmEndpoint) ? <small className="field-warning" role="note">{strippedHint || llmBaseHint(draft.llmEndpoint)}</small> : null}</span></label>
      <SecretField label="API Key" state={keyState} value={draft.llmApiKey} onChange={(value) => edit('llmApiKey', value)} placeholder={llmKeyPlaceholder(keyRequired)} note={LLM_KEY_NOTE} error={errors.llmApiKey} />
      <label className="setting-field" htmlFor={ids.model}><span>模型名 <em className="required-mark">必填</em></span><input id={ids.model} value={draft.llmModel || ''} required aria-required="true" aria-invalid={Boolean(errors.llmModel)} placeholder={LLM_MODEL_PLACEHOLDER} onChange={(event) => edit('llmModel', event.target.value)} />{errors.llmModel ? <small className="field-error" role="alert">{errors.llmModel}</small> : null}</label>
      <div className="llm-test-result" id={ids.result} role="status" aria-live="polite">{result && !result.field ? <div className={`test-result is-${result.ok ? 'success' : 'error'}`}>{result.ok ? <Check size={14} /> : <AlertCircle size={14} />}<span>{result.text}{unsavedVerified ? '（记得保存）' : ''}</span></div> : null}</div>
      <div className="settings-actions"><button className="button secondary-button" type="button" aria-disabled={testing} onClick={() => { if (!testing) test(); }}>{testing ? <LoaderCircle size={14} className="spin" /> : <BrainCircuit size={14} />}{testing ? '正在测试' : '测试连接'}</button><button className="button primary-button" type="button" aria-disabled={saving} onClick={() => { if (!saving) save(); }}><Save size={14} />{saving ? '保存中' : '保存文本模型'}</button></div>
    </section>
  );
}

export function SfxSettings({ draft, config, onChange, onSave, onTest }) {
  const ids = { endpoint: useId(), headers: useId(), body: useId(), timeout: useId(), result: useId() };
  const [saving, setSaving] = useState(false);
  const [testing, setTesting] = useState(false);
  const [result, setResult] = useState(null);
  const [errors, setErrors] = useState({});
  const edit = (field, value) => {
    setResult(null);
    setErrors((current) => ({ ...current, [field]: undefined }));
    onChange(field, value);
  };
  const sfxKey = secretState({
    hasKey: config?.hasSfxAccessKey,
    hint: config?.sfxSecretHint,
    savedEndpoint: config?.sfxEndpoint,
    draftEndpoint: draft?.sfxEndpoint,
    typedKey: draft?.sfxAccessKey,
  });
  const fields = () => {
    const rawSec = Number(draft.sfxTimeoutMs);
    const sfxTimeoutMs = Number.isFinite(rawSec) && rawSec >= 5_000 && rawSec <= 1_800_000 ? Math.round(rawSec) : 120_000;
    return {
      sfxProvider: draft.sfxProvider === 'custom' ? 'custom' : 'demo',
      sfxEndpoint: String(draft.sfxEndpoint || '').trim(),
      sfxAccessKey: String(draft.sfxAccessKey || '').trim(),
      sfxModel: String(draft.sfxModel || '').trim(),
      sfxCustomHeaders: String(draft.sfxCustomHeaders || '{}'),
      sfxCustomBodyTemplate: String(draft.sfxCustomBodyTemplate || '{"prompt":"{{prompt}}","duration":{{durationSec}}}'),
      sfxTimeoutMs,
    };
  };
  const save = async () => {
    const next = fields();
    setSaving(true);
    setErrors({});
    try {
      await onSave(next);
      onChange('sfxAccessKey', '');
    } catch (error) {
      setResult({ ok: false, text: error.message });
    } finally {
      setSaving(false);
    }
  };
  const test = async () => {
    if (!onTest) return;
    const next = fields();
    setTesting(true);
    setResult(null);
    setErrors({});
    try {
      const response = await onTest(next);
      setResult({
        ok: Boolean(response.ok),
        text: response.ok
          ? `${response.message || '音效服务连通成功'}${Number.isFinite(response.latencyMs) ? ` · ${response.latencyMs} ms` : ''}${response.bytes ? ` · ${Math.max(1, Math.round(response.bytes / 1024))} KB` : ''}`
          : (response.message || '音效服务测试失败'),
        previewUrl: response.previewUrl || '',
      });
    } catch (error) {
      if (error.field) setErrors({ [error.field]: error.message });
      setResult({ ok: false, text: error.message, field: error.field || '' });
    } finally {
      setTesting(false);
    }
  };
  const timeoutSec = Math.round((Number(draft.sfxTimeoutMs) || 120_000) / 1000);
  const unsavedChanges = (draft.sfxProvider || 'demo') !== (config.sfxProvider || 'demo')
    || String(draft.sfxEndpoint || '').trim() !== String(config.sfxEndpoint || '').trim()
    || Boolean(String(draft.sfxAccessKey || '').trim())
    || String(draft.sfxModel || '').trim() !== String(config.sfxModel || '').trim()
    || String(draft.sfxCustomHeaders || '{}') !== String(config.sfxCustomHeaders || '{}')
    || String(draft.sfxCustomBodyTemplate || '') !== String(config.sfxCustomBodyTemplate || '')
    || (Number(draft.sfxTimeoutMs) || 120_000) !== (Number(config.sfxTimeoutMs) || 120_000);
  return (
    <section className="settings-panel sfx-settings-panel">
      <div className="settings-panel-head"><AudioWaveform size={17} /><div><strong>音效与音乐生成</strong><p>在场景里按描述生成音效、环境声与音乐垫，与语音模型相互独立，可单独测试与保存。</p></div></div>
      <label className="setting-field"><span>生成引擎</span><select value={draft.sfxProvider || 'demo'} onChange={(event) => edit('sfxProvider', event.target.value)}><option value="demo">演示引擎 · 离线占位音</option><option value="custom">自定义 HTTP 接口（text-to-SFX 服务）</option></select></label>
      {draft.sfxProvider === 'custom' ? <>
        <label className="setting-field" htmlFor={ids.endpoint}><span>接口地址</span><input id={ids.endpoint} value={draft.sfxEndpoint || ''} placeholder="https://.../sound-effects" aria-invalid={Boolean(errors.sfxEndpoint)} onChange={(event) => edit('sfxEndpoint', event.target.value)} />{errors.sfxEndpoint ? <small className="field-error" role="alert">{errors.sfxEndpoint}</small> : null}</label>
        <SecretField label="访问凭证" state={sfxKey} value={draft.sfxAccessKey} onChange={(value) => edit('sfxAccessKey', value)} placeholder="API Key / Token" note="只保存在这台电脑上" />
        <div className="sfx-inline-fields">
          <label className="setting-field"><span>模型标识</span><input value={draft.sfxModel || ''} placeholder="服务端要求的模型名（可选）" onChange={(event) => edit('sfxModel', event.target.value)} /></label>
          <label className="setting-field" htmlFor={ids.timeout}><span>请求超时（秒）</span><input id={ids.timeout} type="number" min="5" max="1800" step="5" value={timeoutSec} onChange={(event) => edit('sfxTimeoutMs', Math.max(5, Math.min(1800, Number(event.target.value) || 120)) * 1000)} /></label>
        </div>
        <HeadersField label="请求头 JSON" rows={2} value={draft.sfxCustomHeaders} onChange={(value) => edit('sfxCustomHeaders', value)} moved={!sameEndpoint(draft.sfxEndpoint, config.sfxEndpoint)} />
        {errors.sfxCustomHeaders ? <small className="field-error" role="alert">{errors.sfxCustomHeaders}</small> : null}
        <label className="setting-field" htmlFor={ids.body}><span>请求体模板</span><textarea id={ids.body} rows="4" value={draft.sfxCustomBodyTemplate || ''} aria-invalid={Boolean(errors.sfxCustomBodyTemplate)} onChange={(event) => edit('sfxCustomBodyTemplate', event.target.value)} /><small>变量：{'{{prompt}}'}、{'{{durationSec}}'}、{'{{type}}'}、{'{{model}}'}；响应需为音频或含 base64 音频的 JSON。</small>{errors.sfxCustomBodyTemplate ? <small className="field-error" role="alert">{errors.sfxCustomBodyTemplate}</small> : null}</label>
      </> : <p className="picker-note">演示引擎产出离线占位音（链路真实，声音为合成示意），用于零密钥体验生成流程。内置库已含 60 条电影感环境声、拟音与配乐，可直接免密钥使用。</p>}
      <div className="llm-test-result" id={ids.result} role="status" aria-live="polite">
        {result && !result.field ? (
          <div className={`test-result is-${result.ok ? 'success' : 'error'}`}>
            {result.ok ? <Check size={14} /> : <AlertCircle size={14} />}
            <span>{result.text}{result.ok && unsavedChanges ? '（记得保存）' : ''}</span>
          </div>
        ) : null}
        {result?.ok && result.previewUrl ? (
          <div className="sfx-test-preview">
            <audio controls preload="none" src={result.previewUrl} />
          </div>
        ) : null}
      </div>
      <div className="settings-actions">
        {onTest ? <button className="button secondary-button" type="button" disabled={testing} onClick={test}>{testing ? <LoaderCircle size={14} className="spin" /> : <AudioWaveform size={14} />}{testing ? '正在测试' : '测试连接'}</button> : null}
        <button className="button primary-button" type="button" disabled={saving} onClick={save}><Save size={14} />{saving ? '保存中' : '保存音效设置'}</button>
      </div>
    </section>
  );
}

// 参考音自动转写（ASR）配置面板：支持纯本地 Breeze MLX-Whisper / 本机 Whisper CLI 与 OpenAI 兼容转写接口。
function AsrSettings({ draft, config, onChange, onSave, onTest }) {
  const [testing, setTesting] = useState(false);
  const [saving, setSaving] = useState(false);
  const [result, setResult] = useState(null);
  const [errors, setErrors] = useState({});
  const ids = { endpoint: useId(), timeout: useId(), result: useId() };
  const provider = draft.asrProvider || 'auto';
  const keyRequired = provider === 'openai-whisper' && ((draft.asrEndpoint || '') === (config.asrEndpoint || '') && typeof config.asrApiKeyRequired === 'boolean'
    ? config.asrApiKeyRequired
    : asrKeyRequired(draft.asrEndpoint));
  const asrKey = secretState({
    hasKey: config.hasAsrApiKey,
    hint: config.asrSecretHint,
    savedEndpoint: config.asrEndpoint,
    draftEndpoint: draft.asrEndpoint,
    typedKey: draft.asrApiKey,
  });
  const edit = (field, value) => {
    onChange(field, value);
    setResult(null);
    setErrors((current) => {
      if (!current[field]) return current;
      const next = { ...current };
      delete next[field];
      return next;
    });
  };
  const applyPreset = (preset) => {
    onChange('asrProvider', preset.asrProvider);
    onChange('asrEndpoint', preset.asrEndpoint);
    onChange('asrModel', preset.asrModel);
    setResult(null);
    setErrors({});
  };
  const fields = () => {
    const rawMs = Number(draft.asrTimeoutMs);
    const asrTimeoutMs = Number.isFinite(rawMs) && rawMs >= 5_000 && rawMs <= 600_000 ? Math.round(rawMs) : 120_000;
    return {
      asrProvider: provider,
      asrEndpoint: String(draft.asrEndpoint || '').trim(),
      asrApiKey: String(draft.asrApiKey || '').trim(),
      asrModel: String(draft.asrModel || '').trim(),
      asrLanguage: String(draft.asrLanguage || 'zh').trim() || 'zh',
      asrTimeoutMs,
    };
  };
  const save = async () => {
    const next = fields();
    setSaving(true);
    setErrors({});
    try {
      await onSave(next);
      onChange('asrApiKey', '');
    } catch (error) {
      setResult({ ok: false, text: error.message });
    } finally {
      setSaving(false);
    }
  };
  const test = async () => {
    if (!onTest) return;
    const next = fields();
    setTesting(true);
    setResult(null);
    setErrors({});
    try {
      const response = await onTest({ ...next, breezeEndpoint: draft.breezeEndpoint || config.breezeEndpoint });
      setResult({
        ok: Boolean(response.ok),
        text: response.ok
          ? `${response.message || '转写服务就绪'}${Number.isFinite(response.latencyMs) ? ` · ${response.latencyMs} ms` : ''}`
          : (response.message || '转写服务暂不可用'),
      });
    } catch (error) {
      if (error.field) setErrors({ [error.field]: error.message });
      setResult({ ok: false, text: error.message, field: error.field || '' });
    } finally {
      setTesting(false);
    }
  };
  const timeoutSec = Math.round((Number(draft.asrTimeoutMs) || 120_000) / 1000);
  const unsavedChanges = provider !== (config.asrProvider || 'auto')
    || String(draft.asrEndpoint || '').trim() !== String(config.asrEndpoint || '').trim()
    || Boolean(String(draft.asrApiKey || '').trim())
    || String(draft.asrModel || '').trim() !== String(config.asrModel || '').trim()
    || (draft.asrLanguage || 'zh') !== (config.asrLanguage || 'zh')
    || (Number(draft.asrTimeoutMs) || 120_000) !== (Number(config.asrTimeoutMs) || 120_000);
  return (
    <section className="settings-panel asr-settings-panel">
      <div className="settings-panel-head"><Mic size={17} /><div><strong>参考音自动转写（ASR）</strong><p>上传角色录音时一键识别逐字原话，省去手打；默认仅使用本机 MLX-Whisper / Whisper CLI，不外发音频。</p></div></div>
      <label className="setting-field">
        <span>转写方式</span>
        <select value={provider} onChange={(event) => edit('asrProvider', event.target.value)}>
          {ASR_PROVIDER_OPTIONS.map((opt) => <option key={opt.id} value={opt.id}>{opt.label}</option>)}
        </select>
      </label>
      {provider === 'openai-whisper' ? (
        <>
          <div className="preset-chips" aria-label="转写接口快捷预设">
            {ASR_QUICK_PRESETS.map((preset) => (
              <button key={preset.id} type="button" className="spatial-chip" onClick={() => applyPreset(preset)}>{preset.label}</button>
            ))}
          </div>
          <label className="setting-field" htmlFor={ids.endpoint}>
            <span>转写接口地址</span>
            <input id={ids.endpoint} value={draft.asrEndpoint || ''} placeholder="http://127.0.0.1:8000/v1/audio/transcriptions" aria-invalid={Boolean(errors.asrEndpoint)} onChange={(event) => edit('asrEndpoint', event.target.value)} />
            {errors.asrEndpoint ? <small className="field-error" role="alert">{errors.asrEndpoint}</small> : null}
          </label>
          <SecretField label={keyRequired ? 'API Key' : 'API Key（本地服务可留空）'} state={asrKey} value={draft.asrApiKey} onChange={(value) => edit('asrApiKey', value)} placeholder={keyRequired ? '云端转写服务 API Key' : '不需要可留空'} note="只保存在这台电脑上" error={errors.asrApiKey} />
        </>
      ) : null}
      <div className="sfx-inline-fields">
        <label className="setting-field">
          <span>转写模型（可选）</span>
          <input value={draft.asrModel || ''} placeholder={provider === 'openai-whisper' ? 'whisper-1 / FunAudioLLM/SenseVoiceSmall' : 'mlx-community/whisper-large-v3-turbo'} onChange={(event) => edit('asrModel', event.target.value)} />
        </label>
        <label className="setting-field">
          <span>识别语言</span>
          <select value={draft.asrLanguage || 'zh'} onChange={(event) => edit('asrLanguage', event.target.value)}>
            <option value="zh">中文（zh）</option>
            <option value="en">英文（en）</option>
            <option value="ja">日语（ja）</option>
            <option value="auto">自动检测</option>
          </select>
        </label>
      </div>
      <label className="setting-field" htmlFor={ids.timeout}>
        <span>单次转写超时（秒）</span>
        <input id={ids.timeout} type="number" min="5" max="600" step="5" value={timeoutSec} onChange={(event) => edit('asrTimeoutMs', Math.max(5, Math.min(600, Number(event.target.value) || 120)) * 1000)} />
      </label>
      <div className="llm-test-result" id={ids.result} role="status" aria-live="polite">
        {result && !result.field ? (
          <div className={`test-result is-${result.ok ? 'success' : 'error'}`}>
            {result.ok ? <Check size={14} /> : <AlertCircle size={14} />}
            <span>{result.text}{result.ok && unsavedChanges ? '（记得保存）' : ''}</span>
          </div>
        ) : null}
      </div>
      <div className="settings-actions">
        {onTest ? <button className="button secondary-button" type="button" disabled={testing} onClick={test}>{testing ? <LoaderCircle size={14} className="spin" /> : <Mic size={14} />}{testing ? '正在检测' : '测试转写服务'}</button> : null}
        <button className="button primary-button" type="button" disabled={saving} onClick={save}><Save size={14} />{saving ? '保存中' : '保存转写设置'}</button>
      </div>
    </section>
  );
}

// 和服务端同一份预设（shared/tts-presets.mjs TTS_UI_PRESETS），不在前端另抄一份。
const providerPresets = TTS_UI_PRESETS;

export function SettingsView({ config, onSave, onTestLlm, onTestSfx, onTestTts, onTestAsr, onToast, onReload }) {
  // 文本模型地址前端默认空白：服务端出厂默认的方舟地址（没配过时）在这里显示成空（lib/llm.js llmConfigForView）。
  const viewConfig = useMemo(() => llmConfigForView(config), [config]);
  const [draft, setDraft] = useState(viewConfig);
  const [saving, setSaving] = useState(false);
  const [demoBannerDismissed, setDemoBannerDismissed] = useState(false);
  const [ttsTestVoiceId, setTtsTestVoiceId] = useState('');
  const [ttsTesting, setTtsTesting] = useState(false);
  const [ttsTestResult, setTtsTestResult] = useState(null);

  useEffect(() => setDraft(viewConfig), [viewConfig]);
  const breeze = useBreezeStatus(true);
  // 服务端按已保存的地址算 llmApiKeyRequired；草稿改了地址就按同一规则现算。
  const llmKeyNeeded = (draft.llmEndpoint || '') === (viewConfig.llmEndpoint || '') && typeof viewConfig.llmApiKeyRequired === 'boolean' ? viewConfig.llmApiKeyRequired : llmKeyRequired(draft.llmEndpoint);

  const change = (field, value) => {
    setDraft((current) => ({ ...current, [field]: value }));
    if (['provider', 'endpoint', 'accessKey', 'resourceId', 'model', 'audioFormat', 'customHeaders', 'customBodyTemplate', 'breezeEndpoint'].includes(field)) {
      setTtsTestResult(null);
    }
  };
  // 切引擎时带上那个引擎自己已保存的地址（0035 起每个引擎各存一份；之前只有当前保存的那个）。
  // 切引擎（0035）：载入那个引擎自己已保存的配置，没有才用预设。引擎只在用户自己点了之后才变。
  const pickPreset = (preset) => {
    setTtsTestResult(null);
    setDraft((current) => ({ ...current, ...ttsDraftFor(config || {}, preset.provider, providerPresets), ...(preset.provider === 'breeze' ? preset : {}) }));
  };
  const changeProvider = (provider) => pickPreset({ provider });
  const applyVoiceQuickPreset = (patch) => {
    setTtsTestResult(null);
    setDraft((current) => ({ ...current, ...patch }));
    if (patch.sampleVoiceId) setTtsTestVoiceId(patch.sampleVoiceId);
  };
  const ttsSaved = providerSaved(config || {}, draft?.provider);
  // 豆包及内置引擎空地址 = 默认地址：和服务端一样按 effectiveTtsEndpoint 比较，免得误报「改了地址」。
  const ttsKey = secretState({ hasKey: ttsSaved?.hasKey, hint: ttsSaved?.hint, savedEndpoint: effectiveTtsEndpoint(draft?.provider, ttsSaved?.endpoint), draftEndpoint: effectiveTtsEndpoint(draft?.provider, draft?.endpoint), typedKey: draft?.accessKey });
  const buildVoicePayload = () => configForSave({
    ...draft,
    ...(draft.provider === 'breeze' && draft.breezeEndpoint ? { breezeEndpoint: normalizeBreezeBase(draft.breezeEndpoint) } : {}),
    llmEndpoint: config.llmEndpoint,
    llmModel: config.llmModel,
    llmApiKey: '',
    sfxProvider: config.sfxProvider,
    sfxEndpoint: config.sfxEndpoint,
    sfxAccessKey: '',
    sfxModel: config.sfxModel,
    sfxCustomHeaders: config.sfxCustomHeaders,
    sfxCustomBodyTemplate: config.sfxCustomBodyTemplate,
    sfxTimeoutMs: config.sfxTimeoutMs,
    asrProvider: config.asrProvider,
    asrEndpoint: config.asrEndpoint,
    asrApiKey: '',
    asrModel: config.asrModel,
    asrLanguage: config.asrLanguage,
    asrTimeoutMs: config.asrTimeoutMs,
  });
  const save = async () => {
    setSaving(true);
    try { await onSave(buildVoicePayload()); onToast('语音连接已保存'); }
    catch (error) { onToast(error.message); }
    finally { setSaving(false); }
  };
  const testTts = async () => {
    if (!onTestTts) return;
    setTtsTesting(true);
    setTtsTestResult(null);
    try {
      const response = await onTestTts({ ...buildVoicePayload(), testVoiceId: ttsTestVoiceId.trim() });
      setTtsTestResult({
        ok: Boolean(response.ok),
        text: response.ok
          ? `${response.message || '语音连接正常'}${Number.isFinite(response.latencyMs) ? ` · ${response.latencyMs} ms` : ''}`
          : (response.message || '语音连接测试失败'),
        previewUrl: response.previewUrl || '',
      });
    } catch (error) {
      setTtsTestResult({ ok: false, text: error.message });
    } finally {
      setTtsTesting(false);
    }
  };
  // 四块各存各的：语音、文本模型、音效生成、自动转写互不覆盖彼此未保存的草稿。
  const saveLlm = async (fields) => {
    const saved = await onSave(configForSave({ ...config, ...fields }));
    onToast('文本模型设置已保存');
    return saved;
  };
  const saveSfx = async (fields) => {
    const saved = await onSave(configForSave({ ...config, ...fields }));
    onToast('音效生成设置已保存');
    return saved;
  };
  const saveAsr = async (fields) => {
    const saved = await onSave(configForSave({ ...config, ...fields }));
    onToast('参考音转写设置已保存');
    return saved;
  };

  if (!draft) return <main className="asset-view settings-view"><div className="settings-loading"><AlertCircle size={20} /><p>本地配置读取失败，无法编辑。</p><button className="button secondary-button" type="button" onClick={onReload}>重新读取</button></div></main>;
  const engine = engineOf(draft);
  const meta = engineMeta(draft.provider);
  const requiresCredential = needsCredential(draft);
  const showOptionalSecret = ['cosyvoice', 'indextts', 'fish-audio', 'openai-tts'].includes(draft.provider);
  const isLoopback = isLoopbackUrl(draft.endpoint || providerPresets[draft.provider]?.endpoint || '');
  const voiceHeaderReady = !requiresCredential || ttsKey.kept || (draft.provider === 'custom' && draft.endpoint);
  const voiceHeaderLabel = draft.provider === 'demo'
    ? '开发测试模式'
    : engine === 'breeze'
      ? '本地 Breeze · 无需凭证'
      : !requiresCredential
        ? `${meta.shortName} · 无需凭证`
        : ttsKey.kept
          ? `${meta.shortName} · 凭证已保存`
          : draft.provider === 'custom' && draft.endpoint
            ? '自定义 HTTP · 无需凭证'
            : '等待配置';
  const showTestVoiceInput = !['breeze', 'demo'].includes(draft.provider);
  const needsExplicitTestVoice = ['fish-audio', 'cosyvoice', 'indextts', 'custom'].includes(draft.provider)
    || (draft.provider === 'volcengine-api-key' && draft.resourceId === 'seed-icl-2.0');
  const headersMoved = Boolean(ttsSaved) && !sameEndpoint(effectiveTtsEndpoint(draft.provider, draft.endpoint), effectiveTtsEndpoint(draft.provider, ttsSaved.endpoint));

  return (
    <main className="asset-view settings-view">
      <header className="view-header"><div><span className="view-kicker">凭证只保存在这台电脑上</span><h2>模型连接</h2><p>这里配置语音、文本、音效与自动转写连接。各语音引擎独立保存地址与凭证，切换互不覆盖。</p></div><span className={`provider-state ${voiceHeaderReady ? 'is-ready' : ''}`}><ShieldCheck size={14} />{voiceHeaderLabel}</span></header>
      {draft.provider === 'demo' && !demoBannerDismissed ? <div className="demo-provider-banner"><span>当前为离线演示引擎，生成的是占位音——链路是真的，声音是假的。选择本地 Breeze / CosyVoice / IndexTTS 或配置云端 API Key 即可生成真实语音。</span><button type="button" onClick={() => setDemoBannerDismissed(true)}>知道了</button></div> : null}
      <div className="settings-columns expanded-settings">
        <section className="settings-panel model-settings-panel">
          <div className="settings-panel-head"><KeyRound size={17} /><div><strong>语音模型</strong><p>{meta.tagline}</p></div></div>
          <EngineSwitch draft={draft} savedConfig={config} onPick={pickPreset} status={breeze.status} checking={breeze.checking} onRefresh={breeze.refresh} />
          {engine === 'breeze' ? null : <>
          <label className="setting-field">
            <span>接口类型</span>
            <select value={draft.provider} onChange={(event) => changeProvider(event.target.value)}>
              <option value="volcengine-api-key">豆包语音 · 新版 API Key</option>
              <option value="fish-audio">Fish Audio / Fish Speech（云端 / 自建）</option>
              <option value="cosyvoice">CosyVoice 2 / 3（Apache-2.0 商用合规）</option>
              <option value="indextts">IndexTTS / IndexTTS-2（Apache-2.0 商用合规）</option>
              <option value="openai-tts">OpenAI 兼容 TTS（/v1/audio/speech）</option>
              <option value="custom">自定义 HTTP 接口</option>
              <option value="demo">开发测试引擎 · 不用于成片</option>
            </select>
          </label>
          {draft.provider === 'fish-audio' ? (
            <div className="preset-chips" aria-label="Fish Audio 预设">
              {FISH_AUDIO_QUICK_PRESETS.map((preset) => (
                <button key={preset.id} type="button" className="spatial-chip" onClick={() => applyVoiceQuickPreset({ endpoint: preset.endpoint, model: preset.model, audioFormat: preset.audioFormat })}>{preset.label}</button>
              ))}
            </div>
          ) : null}
          {draft.provider === 'cosyvoice' ? (
            <div className="preset-chips" aria-label="CosyVoice 接口预设">
              {COSYVOICE_QUICK_PRESETS.map((preset) => (
                <button key={preset.id} type="button" className="spatial-chip" onClick={() => applyVoiceQuickPreset({ endpoint: preset.endpoint, model: preset.model, audioFormat: preset.audioFormat })}>{preset.label}</button>
              ))}
            </div>
          ) : null}
          {draft.provider === 'openai-tts' ? (
            <div className="preset-chips" aria-label="OpenAI 兼容 TTS 预设">
              {OPENAI_TTS_QUICK_PRESETS.map((preset) => (
                <button key={preset.id} type="button" className="spatial-chip" onClick={() => applyVoiceQuickPreset({ endpoint: preset.endpoint, model: preset.model, audioFormat: preset.audioFormat, sampleVoiceId: preset.sampleVoiceId })}>{preset.label}</button>
              ))}
            </div>
          ) : null}
          {draft.provider === 'custom' ? (
            <div className="preset-chips" aria-label="自定义 HTTP 快捷模板">
              {CUSTOM_TTS_TEMPLATES.map((tpl) => (
                <button key={tpl.id} type="button" className="spatial-chip" onClick={() => applyVoiceQuickPreset({ endpoint: tpl.endpoint, model: tpl.model, audioFormat: tpl.audioFormat, customHeaders: tpl.customHeaders, customBodyTemplate: tpl.customBodyTemplate })}>套用：{tpl.label}</button>
              ))}
            </div>
          ) : null}
          <label className="setting-field">
            <span>接口地址</span>
            <input value={draft.endpoint} disabled={draft.provider === 'demo'} placeholder={providerPresets[draft.provider]?.endpoint || 'https://.../tts'} onChange={(event) => change('endpoint', event.target.value)} />
            {draft.provider === 'cosyvoice' ? <small>路径含 <code>/inference_sft</code> 或 <code>/inference_instruct2</code> 时自动按官方 FastAPI 表单发送；其他路径自动发 JSON。</small> : null}
            {draft.provider === 'indextts' ? <small>发送 JSON（text / character / emotion / emo_alpha / speed / instruction），接收 WAV / MP3 或 JSON base64。</small> : null}
          </label>
          {requiresCredential || showOptionalSecret ? (
            <SecretField
              key={draft.provider}
              label={requiresCredential ? 'API Key' : (isLoopback ? '访问凭证（本机服务可留空）' : '访问凭证（可选）')}
              state={ttsKey}
              value={draft.accessKey}
              onChange={(value) => change('accessKey', value)}
              placeholder={draft.provider === 'volcengine-api-key' ? '新版豆包语音 API Key' : requiresCredential ? 'API Key / Bearer Token' : '不需要鉴权可留空'}
              note="只保存在这台电脑上"
            />
          ) : null}
          {draft.provider === 'volcengine-api-key' ? <label className="setting-field"><span>合成模型</span><select value={draft.resourceId} onChange={(event) => { const resourceId = event.target.value; change('resourceId', resourceId); change('model', resourceId === 'seed-icl-2.0' ? 'seed-tts-2.0-standard' : ''); }}><option value="seed-tts-2.0">豆包语音合成模型 2.0 · 官方音色</option><option value="seed-icl-2.0">豆包声音复刻模型 2.0 · 复刻音色</option></select><small>复刻音色必须选“声音复刻模型 2.0”；官方音色无需填写额外模型版本。</small></label> : null}
          {['fish-audio', 'cosyvoice', 'indextts', 'openai-tts', 'custom'].includes(draft.provider) ? (
            <div className="sfx-inline-fields">
              <label className="setting-field"><span>模型标识</span><input value={draft.model || ''} placeholder={meta.modelPlaceholder || '服务端要求的模型名'} onChange={(event) => change('model', event.target.value)} /></label>
              <label className="setting-field">
                <span>输出格式</span>
                <select value={draft.audioFormat || (['cosyvoice', 'indextts'].includes(draft.provider) ? 'wav' : 'mp3')} onChange={(event) => change('audioFormat', event.target.value)}>
                  <option value="mp3">MP3</option>
                  <option value="wav">WAV</option>
                  <option value="ogg_opus">Opus</option>
                </select>
              </label>
            </div>
          ) : null}
          {draft.provider === 'custom' ? <><HeadersField label="自定义请求头 JSON" value={draft.customHeaders} onChange={(value) => change('customHeaders', value)} moved={headersMoved} /><label className="setting-field"><span>请求体模板</span><textarea rows="5" value={draft.customBodyTemplate} onChange={(event) => change('customBodyTemplate', event.target.value)} /><small>变量：{'{{text}}'}、{'{{voiceId}}'}、{'{{emotion}}'}、{'{{emotionScale}}'}、{'{{speed}}'}、{'{{model}}'}、{'{{subtext}}'}、{'{{distance}}'}、{'{{instruction}}'}、{'{{audioFormat}}'}；若请求头设 <code>Content-Type: application/x-www-form-urlencoded</code> 将自动转为表单编码。</small></label></> : null}
          </>}
          {showTestVoiceInput ? (
            <label className="setting-field tts-test-voice-field">
              <span>测试用音色 ID{needsExplicitTestVoice ? '（测试连接时需填写）' : '（可选，留空用默认测试音色）'}</span>
              <input value={ttsTestVoiceId} placeholder={meta.voiceIdPlaceholder} onChange={(event) => { setTtsTestVoiceId(event.target.value); setTtsTestResult(null); }} />
            </label>
          ) : null}
          {ttsTestResult ? (
            <div className="llm-test-result" role="status" aria-live="polite">
              <div className={`test-result is-${ttsTestResult.ok ? 'success' : 'error'}`}>
                {ttsTestResult.ok ? <Check size={14} /> : <AlertCircle size={14} />}
                <span>{ttsTestResult.text}</span>
              </div>
              {ttsTestResult.ok && ttsTestResult.previewUrl ? (
                <div className="sfx-test-preview">
                  <audio controls preload="none" src={ttsTestResult.previewUrl} />
                </div>
              ) : null}
            </div>
          ) : null}
          <div className="settings-actions">
            {onTestTts ? <button className="button secondary-button" type="button" disabled={ttsTesting} onClick={testTts}>{ttsTesting ? <LoaderCircle size={14} className="spin" /> : <AudioWaveform size={14} />}{ttsTesting ? '正在测试' : '测试语音连接'}</button> : null}
            <button className="button primary-button" type="button" disabled={saving} onClick={save}><Save size={14} />{saving ? '保存中' : '保存语音连接'}</button>
          </div>
        </section>
        <div className="settings-side-column">
          <LlmSettings draft={draft} config={viewConfig} keyRequired={llmKeyNeeded} onChange={change} onSave={saveLlm} onTest={onTestLlm} />
          <SfxSettings draft={draft} config={viewConfig} onChange={change} onSave={saveSfx} onTest={onTestSfx} />
          <AsrSettings draft={draft} config={viewConfig} onChange={change} onSave={saveAsr} onTest={onTestAsr} />
          <div className="local-security-note"><ShieldCheck size={17} /><div><strong>本地安全边界</strong><p>访问凭证写入 <code>{draft.configPath || '~/.shengchang/config.json'}</code>，文件权限仅限当前用户；浏览器不会读取明文凭证。</p></div></div>
        </div>
      </div>
    </main>
  );
}
