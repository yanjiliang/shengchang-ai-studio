import { BookmarkCheck, LoaderCircle, LockKeyhole, Pause, Play, Search, Star, Trash2 } from 'lucide-react';
import { useCallback, useEffect, useState } from 'react';
import { api } from '../../lib/api.js';
import { singleAudio } from '../../lib/single-audio.js';
import { useSingleAudio } from '../../lib/useSingleAudio.js';

const GENDER_FILTERS = ['全部', '男', '女'];

export function VoiceLibraryTab({ character, canLock, onLockLibraryVoice, onToast, refreshToken = 0 }) {
  const [voices, setVoices] = useState([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [query, setQuery] = useState('');
  const [gender, setGender] = useState('全部');
  const [busyId, setBusyId] = useState('');
  const audio = useSingleAudio();

  const load = useCallback(async () => {
    setLoading(true);
    setError('');
    try {
      const result = await api.listVoiceLibrary();
      setVoices(result.voices || []);
    } catch (failure) {
      setError(failure.message);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => { load(); }, [load, refreshToken]);

  const toggleDefaultNarrator = async (item) => {
    setBusyId(item.id);
    try {
      const next = !item.isDefaultNarrator;
      await api.updateVoiceLibraryItem(item.id, { isDefaultNarrator: next });
      await load();
      onToast(next ? `已将「${item.name}」设为跨作品默认旁白` : `已取消「${item.name}」的默认旁白标记`);
    } catch (failure) {
      onToast(failure.message);
    } finally {
      setBusyId('');
    }
  };

  const removeItem = async (item) => {
    setBusyId(item.id);
    try {
      await api.deleteVoiceLibraryItem(item.id);
      setVoices((current) => current.filter((voice) => voice.id !== item.id));
      onToast(`已从声优库移除「${item.name}」`);
    } catch (failure) {
      onToast(failure.message);
    } finally {
      setBusyId('');
    }
  };

  const normalizedQuery = query.trim().toLowerCase();
  const visible = voices.filter((voice) => {
    if (gender !== '全部' && voice.gender !== gender) return false;
    if (!normalizedQuery) return true;
    const haystack = `${voice.name} ${voice.description} ${voice.gender} ${voice.age} ${(voice.tags || []).join(' ')}`.toLowerCase();
    return haystack.includes(normalizedQuery);
  });

  if (loading) return <div className="vd-library-empty"><LoaderCircle size={15} className="spin" />正在读取个人声优库…</div>;
  if (error) return <div className="vd-library-empty" role="alert"><p>读取声优库失败：{error}</p><button className="button secondary-button" type="button" onClick={load}>重试</button></div>;

  return (
    <div className="vd-library">
      <p className="vd-step-sub">从个人声优库直接选用已验证的参考音，零等待注册并锁定给「{character.name}」。设为默认旁白的声优会在新作品一键成片时自动用于旁白。</p>
      <div className="vd-library-bar">
        <label className="search-field">
          <Search size={14} aria-hidden="true" />
          <input aria-label="搜索声优库" value={query} onChange={(event) => setQuery(event.target.value)} placeholder="搜索声优名称、标签或描述" />
        </label>
        <div className="vd-library-filters" role="group" aria-label="按性别筛选">
          {GENDER_FILTERS.map((item) => (
            <button key={item} type="button" className={`chip ${gender === item ? 'is-on' : ''}`} aria-pressed={gender === item} onClick={() => setGender(item)}>{item}</button>
          ))}
        </div>
      </div>
      {!visible.length ? (
        <div className="vd-library-empty">
          <BookmarkCheck size={18} aria-hidden="true" />
          <p>{voices.length ? '没有匹配的声优条目。' : '个人声优库还是空的。先在任意角色锁定一版参考音，再点「存入声优库」即可跨作品复用。'}</p>
        </div>
      ) : (
        <ul className="vd-library-list">
          {visible.map((voice) => {
            const playId = `lib:${voice.id}`;
            const playing = audio.id === playId && audio.playing;
            const meta = [
              voice.gender && voice.gender !== '未知' ? voice.gender : '',
              voice.age && voice.age !== '未知' ? voice.age : '',
              Number.isFinite(voice.durationMs) ? `${(voice.durationMs / 1000).toFixed(1)} 秒` : '',
              Number.isFinite(voice.f0Hz) ? `约 ${Math.round(voice.f0Hz)} Hz` : '',
            ].filter(Boolean).join(' · ');
            return (
              <li key={voice.id} className={`vd-library-item ${voice.isDefaultNarrator ? 'is-default-narrator' : ''}`}>
                <div className="vd-library-head">
                  <strong>{voice.name}</strong>
                  {voice.isDefaultNarrator ? <span className="vd-library-badge"><Star size={11} aria-hidden="true" />默认旁白</span> : null}
                  {meta ? <small>{meta}</small> : null}
                </div>
                {voice.description ? <p className="vd-library-desc">{voice.description}</p> : null}
                {voice.tags?.length ? <div className="vd-library-tags">{voice.tags.map((tag) => <span key={tag}>{tag}</span>)}</div> : null}
                <div className="vd-library-actions">
                  <button className={`button ghost-button play-button ${playing ? 'is-playing' : ''}`} type="button" disabled={!voice.audioUrl} aria-pressed={playing} onClick={() => singleAudio.toggle(playId, voice.audioUrl)}>
                    {playing ? <Pause size={13} /> : <Play size={13} />}{playing ? '停止' : '试听'}
                  </button>
                  <button className="button primary-button" type="button" disabled={!canLock || busyId === voice.id} onClick={() => onLockLibraryVoice(voice)}>
                    <LockKeyhole size={13} />锁定此音色
                  </button>
                  <button className="button ghost-button" type="button" disabled={busyId === voice.id} onClick={() => toggleDefaultNarrator(voice)}>
                    <Star size={13} />{voice.isDefaultNarrator ? '取消默认旁白' : '设为默认旁白'}
                  </button>
                  <button className="button ghost-button" type="button" aria-label={`删除声优「${voice.name}」`} disabled={busyId === voice.id} onClick={() => removeItem(voice)}>
                    <Trash2 size={13} />
                  </button>
                </div>
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}
