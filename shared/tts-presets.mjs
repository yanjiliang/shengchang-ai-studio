// 设置页切换语音引擎时往草稿里填的预设值。前端（SettingsView 的 providerPresets）和服务端
// （tts-providers.js 的 applyTtsUpdate：切引擎那次保存里等于预设的字段视为“没改”）共用这一份，
// 两边不会漂移。纯数据，不依赖 node / 浏览器 API。
export const VOLCENGINE_DEFAULT_ENDPOINT = 'https://openspeech.bytedance.com/api/v3/tts/unidirectional';
export const FISH_AUDIO_DEFAULT_ENDPOINT = 'https://api.fish.audio/v1/tts';
export const COSYVOICE_DEFAULT_ENDPOINT = 'http://127.0.0.1:50000/inference_sft';
export const INDEXTTS_DEFAULT_ENDPOINT = 'http://127.0.0.1:9880/tts';
export const OPENAI_TTS_DEFAULT_ENDPOINT = 'https://api.openai.com/v1/audio/speech';

export const TTS_UI_PRESETS = {
  demo: { endpoint: '本地内置，无外部请求', resourceId: 'demo', model: 'demo-voice-engine', audioFormat: 'wav' },
  'volcengine-api-key': { endpoint: VOLCENGINE_DEFAULT_ENDPOINT, resourceId: 'seed-tts-2.0', model: '', audioFormat: 'mp3' },
  custom: { endpoint: '', resourceId: '', model: '', audioFormat: 'mp3' },
  breeze: {},
  'fish-audio': { endpoint: FISH_AUDIO_DEFAULT_ENDPOINT, resourceId: '', model: 's1', audioFormat: 'mp3' },
  cosyvoice: { endpoint: COSYVOICE_DEFAULT_ENDPOINT, resourceId: '', model: 'cosyvoice2-0.5b', audioFormat: 'wav' },
  indextts: { endpoint: INDEXTTS_DEFAULT_ENDPOINT, resourceId: '', model: 'indextts-2', audioFormat: 'wav' },
  'openai-tts': { endpoint: OPENAI_TTS_DEFAULT_ENDPOINT, resourceId: '', model: 'gpt-4o-mini-tts', audioFormat: 'mp3' },
};

// 引擎元数据目录：前后端共享显示名称、商用合规标识、音色 ID 字段文案与默认并发/超时。
export const TTS_ENGINE_CATALOG = [
  {
    id: 'breeze',
    name: '本地 Breeze-TTS-2',
    shortName: 'Breeze',
    tagline: '本机 MLX 运行，不按字计费；支持按描述设计并锁定角色音色',
    badge: '本地 · 仅限非商用',
    commercial: false,
    local: true,
    voiceIdLabel: '参考音色 ID',
    voiceIdPlaceholder: '在「角色音色」页通过描述生成或上传录音锁定',
    modelPlaceholder: 'breeze-tts-2',
    supportsInstruction: true,
    defaultConcurrency: 1,
    defaultTimeoutMs: 180_000,
  },
  {
    id: 'volcengine-api-key',
    name: '豆包语音 2.0',
    shortName: '豆包',
    tagline: '火山引擎云端合成，按台词字数扣费；官方 2.0 音色支持自然语言情绪导演',
    badge: '云端 · 商用合规',
    commercial: true,
    local: false,
    voiceIdLabel: '豆包 speaker_id / voice_id',
    voiceIdPlaceholder: '例如 zh_female_vv_uranus_bigtts 或复刻 S_xxxxx',
    modelPlaceholder: '',
    supportsInstruction: true,
    defaultConcurrency: 2,
    defaultTimeoutMs: 90_000,
  },
  {
    id: 'fish-audio',
    name: 'Fish Audio / Fish Speech',
    shortName: 'Fish Audio',
    tagline: '高拟真中文情绪与声音克隆；支持 Fish Audio 云端 API 与本机自建 Fish Speech',
    badge: '云端/自建 · 商用合规',
    commercial: true,
    local: false,
    voiceIdLabel: 'Fish Audio reference_id',
    voiceIdPlaceholder: '填写 Fish Audio 模型 / 声音的 reference_id（32 位十六进制）',
    modelPlaceholder: 's1 / speech-1.6 / speech-1.5',
    supportsInstruction: false,
    defaultConcurrency: 2,
    defaultTimeoutMs: 90_000,
  },
  {
    id: 'cosyvoice',
    name: 'CosyVoice 2 / 3',
    shortName: 'CosyVoice',
    tagline: '阿里开源商用级中文语音引擎（Apache-2.0）；兼容官方 FastAPI 与 JSON 包装接口',
    badge: 'Apache-2.0 · 商用合规',
    commercial: true,
    local: true,
    voiceIdLabel: 'CosyVoice 说话人 ID（spk_id）',
    voiceIdPlaceholder: '例如 中文女 / 沉稳旁白 或自建服务注册的 speaker 名',
    modelPlaceholder: 'cosyvoice2-0.5b / cosyvoice3',
    supportsInstruction: true,
    defaultConcurrency: 1,
    defaultTimeoutMs: 180_000,
  },
  {
    id: 'indextts',
    name: 'IndexTTS / IndexTTS-2',
    shortName: 'IndexTTS',
    tagline: 'B 站开源有声书专用引擎（Apache-2.0）；强情感表现与情绪权重 emo_alpha 调节',
    badge: 'Apache-2.0 · 商用合规',
    commercial: true,
    local: true,
    voiceIdLabel: 'IndexTTS 角色名 / 参考音标识',
    voiceIdPlaceholder: '例如 narrator / hero_male 或本地参考音频标识',
    modelPlaceholder: 'indextts-2 / indextts-1.5',
    supportsInstruction: true,
    defaultConcurrency: 1,
    defaultTimeoutMs: 180_000,
  },
  {
    id: 'openai-tts',
    name: 'OpenAI 兼容 TTS',
    shortName: 'OpenAI TTS',
    tagline: '标准 /v1/audio/speech 协议；一键接入硅基流动 CosyVoice2、OpenAI、Kokoro 等',
    badge: '通用标准 · 商用合规',
    commercial: true,
    local: false,
    voiceIdLabel: '音色名称（voice）',
    voiceIdPlaceholder: '例如 alloy / nova，或硅基流动 FunAudioLLM/CosyVoice2-0.5B:alex',
    modelPlaceholder: 'gpt-4o-mini-tts / FunAudioLLM/CosyVoice2-0.5B',
    supportsInstruction: true,
    defaultConcurrency: 2,
    defaultTimeoutMs: 90_000,
  },
  {
    id: 'custom',
    name: '自定义 HTTP 接口',
    shortName: '自定义 HTTP',
    tagline: '自由配置请求头与 JSON / 表单模板，适配任意自建或第三方 TTS 服务',
    badge: '灵活适配',
    commercial: true,
    local: false,
    voiceIdLabel: '音色标识（voice_id）',
    voiceIdPlaceholder: '填写目标 HTTP 接口要求的角色 voice_id',
    modelPlaceholder: '服务端要求的模型名（可选）',
    supportsInstruction: true,
    defaultConcurrency: 2,
    defaultTimeoutMs: 90_000,
  },
  {
    id: 'demo',
    name: '离线演示引擎',
    shortName: '演示引擎',
    tagline: '零配置离线占位音，仅用于体验导演与混音全链路，不用于成品发布',
    badge: '离线 · 测试用',
    commercial: false,
    local: true,
    voiceIdLabel: '演示音色 ID',
    voiceIdPlaceholder: 'demo_narrator_warm / demo_female_1',
    modelPlaceholder: 'demo-voice-engine',
    supportsInstruction: false,
    defaultConcurrency: 4,
    defaultTimeoutMs: 30_000,
  },
];

// OpenAI 兼容 TTS 快捷服务商预设（设置页一键填充）
export const OPENAI_TTS_QUICK_PRESETS = [
  {
    id: 'siliconflow-cosyvoice2',
    label: '硅基流动 · CosyVoice2',
    endpoint: 'https://api.siliconflow.cn/v1/audio/speech',
    model: 'FunAudioLLM/CosyVoice2-0.5B',
    audioFormat: 'mp3',
    sampleVoiceId: 'FunAudioLLM/CosyVoice2-0.5B:alex',
  },
  {
    id: 'openai-official',
    label: 'OpenAI · gpt-4o-mini-tts',
    endpoint: OPENAI_TTS_DEFAULT_ENDPOINT,
    model: 'gpt-4o-mini-tts',
    audioFormat: 'mp3',
    sampleVoiceId: 'alloy',
  },
  {
    id: 'kokoro-local',
    label: '本地 Kokoro-FastAPI',
    endpoint: 'http://127.0.0.1:8880/v1/audio/speech',
    model: 'kokoro',
    audioFormat: 'mp3',
    sampleVoiceId: 'zf_xiaobei',
  },
];

// Fish Audio 快捷预设（云端 vs 本地 Fish Speech）
export const FISH_AUDIO_QUICK_PRESETS = [
  { id: 'fish-cloud', label: 'Fish Audio 云端（OpenAudio S1）', endpoint: FISH_AUDIO_DEFAULT_ENDPOINT, model: 's1', audioFormat: 'mp3' },
  { id: 'fish-local', label: '本机 Fish Speech 服务', endpoint: 'http://127.0.0.1:8080/v1/tts', model: 's1', audioFormat: 'wav' },
];

// CosyVoice 快捷预设（官方 FastAPI vs JSON 包装服务）
export const COSYVOICE_QUICK_PRESETS = [
  { id: 'cosyvoice-sft', label: '官方 FastAPI（/inference_sft）', endpoint: COSYVOICE_DEFAULT_ENDPOINT, model: 'cosyvoice2-0.5b', audioFormat: 'wav' },
  { id: 'cosyvoice-instruct', label: '官方情绪导演（/inference_instruct2）', endpoint: 'http://127.0.0.1:50000/inference_instruct2', model: 'cosyvoice2-0.5b', audioFormat: 'wav' },
  { id: 'cosyvoice-json', label: 'JSON 包装服务（/tts）', endpoint: 'http://127.0.0.1:50000/tts', model: 'cosyvoice2-0.5b', audioFormat: 'wav' },
];

// 自定义 HTTP 接口一键模板
export const CUSTOM_TTS_TEMPLATES = [
  {
    id: 'gpt-sovits',
    label: 'GPT-SoVITS v2',
    endpoint: 'http://127.0.0.1:9880/tts',
    model: 'gpt-sovits-v2',
    audioFormat: 'wav',
    customHeaders: '{}',
    customBodyTemplate: '{"text":"{{text}}","text_lang":"zh","ref_audio_path":"{{voiceId}}","speed_factor":{{speed}},"media_type":"wav"}',
  },
  {
    id: 'fish-speech-custom',
    label: 'Fish Speech JSON',
    endpoint: 'http://127.0.0.1:8080/v1/tts',
    model: 's1',
    audioFormat: 'wav',
    customHeaders: '{}',
    customBodyTemplate: '{"text":"{{text}}","reference_id":"{{voiceId}}","format":"{{audioFormat}}","prosody":{"speed":{{speed}}}}',
  },
  {
    id: 'generic-instruct',
    label: '通用带导演指令 JSON',
    endpoint: 'http://127.0.0.1:8000/tts',
    model: '',
    audioFormat: 'wav',
    customHeaders: '{}',
    customBodyTemplate: '{"text":"{{text}}","voice_id":"{{voiceId}}","emotion":"{{emotion}}","emotion_scale":{{emotionScale}},"speed":{{speed}},"instruction":"{{instruction}}"}',
  },
];

// 参考音自动转写（ASR）模式与快捷预设
export const ASR_PROVIDER_OPTIONS = [
  { id: 'auto', label: '自动检测本地（Breeze MLX-Whisper → 本机 Whisper CLI）' },
  { id: 'breeze', label: '本地 Breeze MLX-Whisper（/transcribe）' },
  { id: 'local-cli', label: '本机命令行（mlx_whisper / whisper-cli / whisper）' },
  { id: 'openai-whisper', label: 'OpenAI 兼容转写接口（/v1/audio/transcriptions）' },
];

export const ASR_QUICK_PRESETS = [
  {
    id: 'local-whisper-http',
    label: '本地 Whisper HTTP 服务',
    asrProvider: 'openai-whisper',
    asrEndpoint: 'http://127.0.0.1:8000/v1/audio/transcriptions',
    asrModel: 'mlx-community/whisper-large-v3-turbo',
  },
  {
    id: 'siliconflow-sensevoice',
    label: '硅基流动 · SenseVoiceSmall',
    asrProvider: 'openai-whisper',
    asrEndpoint: 'https://api.siliconflow.cn/v1/audio/transcriptions',
    asrModel: 'FunAudioLLM/SenseVoiceSmall',
  },
  {
    id: 'openai-whisper-1',
    label: 'OpenAI · whisper-1',
    asrProvider: 'openai-whisper',
    asrEndpoint: 'https://api.openai.com/v1/audio/transcriptions',
    asrModel: 'whisper-1',
  },
];

export function engineCatalogEntry(providerId) {
  return TTS_ENGINE_CATALOG.find((item) => item.id === providerId) || TTS_ENGINE_CATALOG.find((item) => item.id === 'custom');
}
