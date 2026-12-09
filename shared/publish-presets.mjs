// 成品分发与展示（路线 5）前后端共用预设：封面主题、视频画幅、字幕格式与默认发布配置。
// 纯数据与纯函数，不依赖 node 或浏览器 API。

export const COVER_THEMES = [
  {
    id: 'obsidian-gold',
    label: '黑金影院',
    tagline: '沉稳剧场质感，适合史诗、古装与剧情向有声剧',
    bgTop: '#12151f',
    bgBottom: '#090b12',
    glow: '#d4a359',
    accent: '#e8b968',
    accentSoft: '#f5d79b',
    wave: '0xE8B968',
    cardBg: '#191d2b',
    textMain: '#f6f2e9',
    textMuted: '#b9b2a4',
    speakerPillBg: '#3a2c17',
    speakerPillText: '#f6d692',
  },
  {
    id: 'ink-cyan',
    label: '墨青古风',
    tagline: '青黛宣纸气韵，适合武侠、仙侠与志怪故事',
    bgTop: '#0d1b20',
    bgBottom: '#070f13',
    glow: '#4db6ac',
    accent: '#6fd3c8',
    accentSoft: '#b2ece4',
    wave: '0x6FD3C8',
    cardBg: '#13242b',
    textMain: '#eef7f5',
    textMuted: '#9dbab6',
    speakerPillBg: '#15383c',
    speakerPillText: '#9ef0e6',
  },
  {
    id: 'crimson-noir',
    label: '绯红悬疑',
    tagline: '冷峻暗调张力，适合悬疑、推理与刑侦广播剧',
    bgTop: '#1e1015',
    bgBottom: '#0b0709',
    glow: '#d95367',
    accent: '#ef6b7d',
    accentSoft: '#f9b4be',
    wave: '0xEF6B7D',
    cardBg: '#27141b',
    textMain: '#faf0f2',
    textMuted: '#bfa3a9',
    speakerPillBg: '#421923',
    speakerPillText: '#ffb3be',
  },
  {
    id: 'aurora-violet',
    label: '星夜科幻',
    tagline: '深空靛紫流光，适合科幻、都市与奇幻题材',
    bgTop: '#141329',
    bgBottom: '#090814',
    glow: '#7c83ff',
    accent: '#9ca3ff',
    accentSoft: '#cfd3ff',
    wave: '0x9CA3FF',
    cardBg: '#1d1c38',
    textMain: '#f2f3ff',
    textMuted: '#aaaed1',
    speakerPillBg: '#272654',
    speakerPillText: '#c7cbff',
  },
];

export const VIDEO_ASPECTS = [
  {
    id: 'landscape',
    label: '16:9 横屏',
    platform: 'B站 / YouTube / 播客视频',
    width: 1280,
    height: 720,
    maxCharsPerLine: 26,
    maxCharsPerCue: 46,
  },
  {
    id: 'portrait',
    label: '9:16 竖屏',
    platform: '抖音 / 小红书 / 视频号',
    width: 720,
    height: 1280,
    maxCharsPerLine: 15,
    maxCharsPerCue: 28,
  },
  {
    id: 'square',
    label: '1:1 方屏',
    platform: '播客宣传 / 社群转发',
    width: 1080,
    height: 1080,
    maxCharsPerLine: 22,
    maxCharsPerCue: 40,
  },
];

export const SUBTITLE_FORMATS = [
  { id: 'srt', label: 'SRT 字幕', ext: 'srt', mime: 'application/x-subrip; charset=utf-8', hint: 'B站 / 剪映 / Premiere 通用时间轴字幕' },
  { id: 'lrc', label: 'LRC 歌词', ext: 'lrc', mime: 'text/plain; charset=utf-8', hint: '音乐播放器 / 音频平台滚动歌词字幕' },
  { id: 'vtt', label: 'WebVTT', ext: 'vtt', mime: 'text/vtt; charset=utf-8', hint: '网页播放器 / YouTube 标准字幕' },
];

export const DEFAULT_PUBLISH_SETTINGS = Object.freeze({
  coverTheme: 'obsidian-gold',
  author: '',
  aspect: 'landscape',
  includeSpeaker: true,
  burnSubtitles: true,
  showWaveform: true,
});

export function coverThemeOf(themeId) {
  return COVER_THEMES.find((item) => item.id === themeId) || COVER_THEMES[0];
}

export function videoAspectOf(aspectId) {
  return VIDEO_ASPECTS.find((item) => item.id === aspectId) || VIDEO_ASPECTS[0];
}

export function normalizePublishSettings(raw = {}) {
  const input = raw && typeof raw === 'object' ? raw : {};
  const theme = coverThemeOf(input.coverTheme).id;
  const aspect = videoAspectOf(input.aspect).id;
  return {
    coverTheme: theme,
    author: String(input.author || '').trim().slice(0, 60),
    aspect,
    includeSpeaker: input.includeSpeaker !== false,
    burnSubtitles: input.burnSubtitles !== false,
    showWaveform: input.showWaveform !== false,
  };
}
