import { randomUUID } from 'node:crypto';
import { breezeCustomConfig, breezeHealth, breezeSettings, explainBreezeFailure, parseSeedHeader, upstreamError } from './breeze.js';
import { numberOr } from '../shared/generation-requests.mjs';
import {
  COSYVOICE_DEFAULT_ENDPOINT,
  FISH_AUDIO_DEFAULT_ENDPOINT,
  INDEXTTS_DEFAULT_ENDPOINT,
  OPENAI_TTS_DEFAULT_ENDPOINT,
  VOLCENGINE_DEFAULT_ENDPOINT,
} from '../shared/tts-presets.mjs';

function requestTimeout(timeoutMs = 90_000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  return { signal: controller.signal, clear: () => clearTimeout(timer) };
}

function parseJsonObject(value, fieldName) {
  try {
    const parsed = JSON.parse(value || '{}');
    if (!parsed || Array.isArray(parsed) || typeof parsed !== 'object') throw new Error();
    return parsed;
  } catch {
    throw new Error(`${fieldName}必须是有效的 JSON 对象`);
  }
}

function interpolateTemplate(template, values) {
  return template.replace(/{{\s*([\w]+)\s*}}/g, (_, key) => {
    const value = values[key];
    if (typeof value === 'number') return String(value);
    return JSON.stringify(value ?? '').slice(1, -1);
  });
}

function audioMime(format) {
  if (format === 'wav') return 'audio/wav';
  if (format === 'ogg_opus') return 'audio/ogg';
  return 'audio/mpeg';
}

function extractBase64(payload) {
  const candidates = [payload?.data, payload?.audio, payload?.audio_data, payload?.result?.data, payload?.result?.audio, payload?.result?.audio_data];
  return candidates.find((item) => typeof item === 'string' && item.length > 20) || null;
}

function decodeBase64Audio(value) {
  return Buffer.from(value.replace(/^data:audio\/[^;]+;base64,/, ''), 'base64');
}

// The v3 unidirectional endpoint answers with chunked NDJSON: one JSON object
// per line, each carrying a base64 audio slice. Single-object responses stay
// valid, so try the whole body first and only then fall back to stream parsing.
// The body is read in full (response.text()) before parsing, so a line split
// across network reads can't lose an event. The scanner below also tolerates
// CRLF, a missing trailing newline, several objects on one line ("}{") and
// SSE-style "data: " prefixes; any other byte outside an object means the
// body is not a JSON stream at all.
export function parseJsonStream(text) {
  const payloads = [];
  let depth = 0; let start = -1; let inString = false; let escaped = false;
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index];
    if (inString) {
      if (escaped) escaped = false;
      else if (char === '\\') escaped = true;
      else if (char === '"') inString = false;
      continue;
    }
    if (char === '"') { if (depth === 0) return null; inString = true; continue; }
    if (char === '{') { if (depth === 0) start = index; depth += 1; continue; }
    if (char === '}') {
      if (depth === 0) return null;
      depth -= 1;
      if (depth === 0) {
        try { payloads.push(JSON.parse(text.slice(start, index + 1))); } catch { return null; }
      }
      continue;
    }
    if (depth > 0) continue;
    if (/\s/.test(char)) continue;
    // SSE framing: "data:" before an object, "event:/id:" lines are ignored.
    const rest = text.slice(index, index + 6);
    if (rest.startsWith('data:')) { index += 4; continue; }
    const lineEnd = text.indexOf('\n', index);
    if (/^(event|id|retry):/.test(text.slice(index, index + 6))) { index = lineEnd < 0 ? text.length : lineEnd; continue; }
    return null;
  }
  if (depth !== 0) return null;
  return payloads.length ? payloads : null;
}

// 豆包 v3 流式接口：音频分片 code=0，流的最后一个事件 code=20000000 表示正常结束
// （同时携带 usage）。其余非零码才是业务错误。
const DOUBAO_SUCCESS_CODES = new Set([0, 20000000]);

function assertNoServiceError(payload) {
  const code = Number(payload?.code);
  if (Number.isFinite(code) && !DOUBAO_SUCCESS_CODES.has(code)) throw new Error(`模型服务返回错误码 ${code}: ${payload.message || payload.Message || '没有错误描述'}`);
}

// 请求头 X-Control-Require-Usage-Tokens-Return: * 让豆包在结束事件里返回用量，
// 例如 { usage: { text_words: 12 } }。保留原始对象，另外归一出计费字数。
function normalizeUsage(usage) {
  if (!usage || typeof usage !== 'object') return null;
  const billed = Number(usage.text_words ?? usage.textWords);
  return { ...usage, billedCharacters: Number.isFinite(billed) ? billed : null };
}

// 调试日志：豆包流正常结束却没带 usage。只记录事件数、code 序列和最后一个
// 事件的键名（不记录音频、文本或任何请求头/密钥），方便对照原始响应。
function logMissingUsage(payloads) {
  const last = payloads[payloads.length - 1] || {};
  const codes = [...new Set(payloads.map((item) => item?.code))].join('/');
  console.warn(`[doubao-tts] 流结束但没有 usage：events=${payloads.length} codes=${codes} lastEventKeys=${Object.keys(last).join(',')}`);
}

// 音色代际 vs 模型资源校验：1.0 音色（*_mars_bigtts / *_moon_bigtts）不能用于
// seed-tts-2.0 / seed-icl-2.0。识别不了的 id（克隆音色 S_xxx 等）放行，交给服务端判断。
const VOICE_GENERATION_RULES = [
  { pattern: /_(mars|moon)_bigtts$/, generation: '1.0' },
  { pattern: /_uranus_bigtts$/, generation: '2.0' },
];
const RESOURCE_GENERATIONS = { 'seed-tts-2.0': '2.0', 'seed-icl-2.0': '2.0' };

export function voiceGeneration(voiceId) {
  return VOICE_GENERATION_RULES.find((rule) => rule.pattern.test(String(voiceId || '')))?.generation || null;
}

export function assertVoiceMatchesResource(resourceId, voiceId) {
  const expected = RESOURCE_GENERATIONS[resourceId];
  const actual = voiceGeneration(voiceId);
  if (expected && actual && expected !== actual) {
    const error = new Error(`音色 ${voiceId} 属于豆包 ${actual} 音色，不能用于 ${resourceId}；请在“角色音色”中换成 ${expected} 音色（如 *_uranus_bigtts）`);
    error.code = 'VOICE_MODEL_MISMATCH';
    throw error;
  }
}

async function parseAudioResponse(response, config) {
  if (!response.ok) {
    const message = (await response.text()).slice(0, 800);
    const error = new Error(`模型服务返回 ${response.status}: ${message || response.statusText}`);
    error.upstreamStatus = response.status;
    throw error;
  }
  const contentType = response.headers.get('content-type') || '';
  if (contentType.startsWith('audio/') || contentType.startsWith('application/octet-stream') || config.responseMode === 'binary') {
    const mime = contentType.startsWith('audio/') ? contentType.split(';')[0].trim() : audioMime(config.audioFormat);
    return { buffer: Buffer.from(await response.arrayBuffer()), mime };
  }
  const text = await response.text();
  let payloads;
  try { payloads = [JSON.parse(text)]; }
  catch { payloads = parseJsonStream(text); }
  if (!payloads) throw new Error(`模型服务返回的响应不是有效 JSON: ${text.slice(0, 300)}`);
  const slices = [];
  let usage = null;
  for (const payload of payloads) {
    assertNoServiceError(payload);
    const base64 = extractBase64(payload);
    if (base64) slices.push(decodeBase64Audio(base64));
    // usage 可能在结束事件里，也可能单独成一个事件（在 20000000 前后都有可能）：
    // 取最后一个带 usage 的事件，不因为看到 20000000 就停止解析。
    if (payload?.usage) usage = normalizeUsage(payload.usage);
  }
  if (!slices.length) throw new Error('响应中没有找到音频数据，请检查响应方式和接口版本');
  if (!usage && config.expectUsage) logMissingUsage(payloads);
  return { buffer: Buffer.concat(slices), mime: audioMime(config.audioFormat), usage };
}

// seed-tts-2.0 官方音色的语音指令（additions.context_texts）。2026-10-26 实测
// （zh_female_vv_uranus_bigtts）：情绪和节奏类指令有效，音色类指令（耳语、
// 沙哑、哭腔等）无效，所以这里只写情绪 + 节奏，不出现任何音色词。措辞学官方
// 示例的口语化祈使句（“用特别痛心的语气说”），而不是参数化的“强度约 N%”。
// 声音距离不再进指令：模型不认它，距离感应由混音层处理。
const EMOTION_DEGREE = [
  { min: 0.8, word: '特别特别' },
  { min: 0.6, word: '特别' },
  { min: 0.4, word: '比较' },
  { min: 0, word: '略带一点' },
];

// 豆包措辞保持原样（改了就要升 TTS_INSTRUCTION_VERSION，整批豆包缓存失效、重新计费）。
// Breeze 只写程度、不写停顿：“句间多停顿”会让模型在句子内部插入长停顿、把一句话
// 说断；Breeze 渲染的慢速台词改由混音层加长句后停顿（shared/mix-defaults.mjs）。
function pacingPhrase(speed, { pauseWording = true } = {}) {
  const value = Number(speed) || 1;
  if (value <= 0.9) return pauseWording ? '语速放慢，句间多停顿一下' : '语速稍慢、从容';
  if (value >= 1.1) return '语速加快，说得紧凑一些';
  return '';
}

// 指令逻辑版本：措辞/拼装规则一改就要加一，它进音频缓存键（database.js
// audioContentHash），旧指令生成的缓存自然失效，不会被当成新指令的结果复用。
export const TTS_INSTRUCTION_VERSION = 2;
// Breeze 专用措辞的版本（只进 Breeze 的缓存键，不影响豆包缓存）。1：慢速不写停顿。
// 改为 breezeInstruction（声场为准）时没有加：规则与 1 逐字相同（Tavi 的 server.py 也一样），
// 只多了 300 字上限，现有 Breeze 缓存 / stale 判断不受影响。
export const BREEZE_INSTRUCTION_VERSION = 1;

// 稳定说话人从句（0001 之前就有，0005 恢复，配置 ttsStableSpeaker 控制，默认开）：
// 实测未验证可导演的男声在情绪指令下会漂移（同一角色句间音高/音色不一致），
// 这句话本身不改变音色，只提示模型别跟着情绪跑偏。没有其他指令时不单独发送。
export const STABLE_SPEAKER_CLAUSE = '保持当前基础音色稳定';

// Breeze 的情绪那一句：与 voiceInstructions（豆包，0036 起未改）同一算法——emotionScale 缺省 0.4，
// 夹到 [0.1, 1] 后按 EMOTION_DEGREE 取程度词。没有情绪名不写。
function emotionClause(request) {
  if (!request.emotion) return '';
  const scale = Math.min(1, Math.max(0.1, numberOr(request.emotionScale, 0.4)));
  const degree = EMOTION_DEGREE.find((item) => scale >= item.min).word;
  return `用${degree}${request.emotion}的语气说`;
}

export function voiceInstructions(request, { stableSpeaker = true, pauseWording = true } = {}) {
  const fragments = [];
  if (request.emotion) {
    const scale = Math.min(1, Math.max(0.1, numberOr(request.emotionScale, 0.4)));
    const degree = EMOTION_DEGREE.find((item) => scale >= item.min).word;
    fragments.push(`用${degree}${request.emotion}的语气说`);
  }
  const pacing = pacingPhrase(request.speed, { pauseWording });
  if (pacing) fragments.push(pacing);
  const subtext = String(request.subtext || '').trim().slice(0, 100);
  if (subtext) fragments.push(`这句话的情绪来由是：${subtext}`);
  if (fragments.length && stableSpeaker) fragments.push(STABLE_SPEAKER_CLAUSE);
  return fragments.length ? [`${fragments.join('，')}。`] : [];
}

// Breeze /tts 的指令：声场说了算（Breeze 已改为优先用请求里的 instruction，≤ 300 字；
// 缺省 / null 才由 Breeze 自己拼；空字符串 = 不要指令，纯克隆）。规则照搬 Tavi 的
// Breeze server.py（第 37–58 行）——两边一致，接管前后同一参数出同一条指令：
//   - 情绪：emotionScale 缺省 0.4、夹到 [0.1, 1]；≥0.8 特别特别 / ≥0.6 特别 / ≥0.4 比较 /
//     否则 略带一点；“用{程度}{情绪}的语气说”；
//   - speed ≤ 0.9 “语速稍慢、从容”，≥ 1.1 “语速加快，说得紧凑一些”，否则不写；
//   - 潜台词取前 100 字：“这句话的情绪来由是：{潜台词}”；
//   - 用“，”连接、句号结尾；什么都没有 → ''（纯克隆）。
// 不加豆包的“保持当前基础音色稳定”，也不写停顿（慢速句的停顿由混音层加）。
// 措辞 / 规则一改就要加 BREEZE_INSTRUCTION_VERSION（进 Breeze 缓存键）。
// 豆包的 voiceInstructions / TTS_INSTRUCTION_VERSION 与此无关，保持不动。
export const BREEZE_INSTRUCTION_MAX_CHARS = 300;
// Breeze 旁白稳定性约束（仅 speakerId === 'narrator' 生效，角色对白与豆包缓存零变动）：
// 1) 旁白潜台词常含第三人称他角描写（如“表现她听见自己被谈价时的惊慌”），在 cfg_scale=4 下极易把旁白声线拉偏，故不发送；
// 2) 常规叙述（中性情绪或强度 < 40，且语速在 81–109 常规区间）走纯克隆（instruction: '' → tts_clone）；
// 3) 仅强戏剧情绪（非中性且强度 ≥ 40）或极端语速（≤ 80 / ≥ 110）才走 tts_direction，并将 cfg_scale 降至 2.0。
export const BREEZE_NARRATOR_MIN_EMOTION_SCALE = 0.4;
export const BREEZE_NARRATOR_SLOW_SPEED = 0.8;
export const BREEZE_NARRATOR_CFG_SCALE = 2.0;
const BREEZE_NARRATOR_NEUTRAL_EMOTIONS = new Set([
  '平实', '平稳', '平静', '平淡', '沉静', '克制', '温和', '安静', '朴素',
  '叙述', '讲述', '解释', '坦然', '自然', '正常', '中性', '客观', '淡然', '舒缓', '从容',
]);

export function isBreezeNarrator(request = {}) {
  return request?.speakerId === 'narrator';
}

export function isNarratorNeutralEmotion(emotion) {
  const text = String(emotion || '').trim();
  return !text || BREEZE_NARRATOR_NEUTRAL_EMOTIONS.has(text);
}

export function breezeInstruction(request = {}) {
  const parts = [];
  const narrator = isBreezeNarrator(request);
  // 强度恰好 0（request.emotionOff）= 不要情绪：情绪那句和潜台词（情绪来由）都不写，只留语速；
  // 语速正常时什么都不剩 → ''（纯克隆）。
  const emotionOff = request.emotionOff === true;
  const scale = Math.min(1, Math.max(0.1, numberOr(request.emotionScale, 0.4)));
  const suppressEmotion = emotionOff || (narrator && (isNarratorNeutralEmotion(request.emotion) || scale < BREEZE_NARRATOR_MIN_EMOTION_SCALE));
  const emotion = suppressEmotion ? '' : emotionClause(request);
  if (emotion) parts.push(emotion);
  const speed = Number(request.speed) || 1;
  const slowThreshold = narrator ? BREEZE_NARRATOR_SLOW_SPEED : 0.9;
  if (speed <= slowThreshold) parts.push('语速稍慢、从容');
  else if (speed >= 1.1) parts.push('语速加快，说得紧凑一些');
  const subtext = emotionOff || narrator ? '' : String(request.subtext || '').trim().slice(0, 100);
  if (subtext) parts.push(`这句话的情绪来由是：${subtext}`);
  if (!parts.length) return '';
  return Array.from(`${parts.join('，')}。`).slice(0, BREEZE_INSTRUCTION_MAX_CHARS).join('');
}

export function breezeCfgScale(request = {}, instruction = breezeInstruction(request)) {
  if (!isBreezeNarrator(request) || !instruction) return null;
  return BREEZE_NARRATOR_CFG_SCALE;
}

// Breeze 在响应头 X-Instruction-B64 里回显它实际用的指令（base64 UTF-8）。没有这个头
// （旧版 Breeze）返回 null。
export function parseInstructionHeader(value) {
  if (value === null || value === undefined) return null;
  try { return Buffer.from(String(value), 'base64').toString('utf8'); } catch { return null; }
}

async function synthesizeVolcengineApiKey(config, request) {
  assertVoiceMatchesResource(config.resourceId, request.voiceId);
  const timeout = requestTimeout(config.engineTimeoutMs?.['volcengine-api-key'] || 90_000);
  try {
    const instructions = config.resourceId === 'seed-tts-2.0' ? voiceInstructions(request, { stableSpeaker: config.ttsStableSpeaker !== false }) : [];
    const response = await fetch(config.endpoint || 'https://openspeech.bytedance.com/api/v3/tts/unidirectional', {
      method: 'POST', signal: timeout.signal,
      headers: {
        'Content-Type': 'application/json',
        'X-Api-Key': config.accessKey,
        'X-Api-Resource-Id': config.resourceId,
        'X-Api-Request-Id': randomUUID(),
        'X-Control-Require-Usage-Tokens-Return': '*',
      },
      body: JSON.stringify({
        req_params: {
          text: request.text,
          speaker: request.voiceId,
          ...(config.model ? { model: config.model } : {}),
          audio_params: {
            format: config.audioFormat,
            sample_rate: config.sampleRate,
            speech_rate: Math.round(((request.speed || 1) - 1) * 100),
          },
          additions: JSON.stringify({
            disable_markdown_filter: true,
            ...(instructions.length ? { context_texts: instructions } : {}),
          }),
        },
      }),
    });
    return parseAudioResponse(response, { ...config, expectUsage: true });
  } finally { timeout.clear(); }
}

async function synthesizeCustom(config, request) {
  const timeout = requestTimeout(config.timeoutMs || config.engineTimeoutMs?.custom || 90_000);
  try {
    const headers = parseJsonObject(config.customHeaders, '自定义请求头');
    if (config.accessKey && !Object.values(headers).some((value) => String(value).includes(config.accessKey))) headers.Authorization ||= `Bearer ${config.accessKey}`;
    const breezeNarrator = config.breeze && isBreezeNarrator(request);
    const breezeEmotionOff = config.breeze && request.emotionOff === true;
    const instruction = config.breeze ? breezeInstruction(request) : (voiceInstructions(request, { stableSpeaker: config.ttsStableSpeaker !== false })[0] || '');
    const cfgScale = config.breeze ? breezeCfgScale(request, instruction) : null;
    let body = interpolateTemplate(config.customBodyTemplate, {
      text: request.text, voiceId: request.voiceId, emotion: request.emotion || '',
      emotionScale: numberOr(request.emotionScale, 1), speed: request.speed || 1, model: config.model, resourceId: config.resourceId,
      subtext: request.subtext || '', distance: request.distance || '',
      audioFormat: config.audioFormat || 'mp3',
      // 同一套情绪/节奏指令（与豆包 seed-tts-2.0 同源，含 TTS_INSTRUCTION_VERSION）。
      // Breeze：声场的指令为准（breezeInstruction，可能是 '' = 纯克隆）。其他 custom 服务
      // 沿用豆包同源的指令（含 TTS_INSTRUCTION_VERSION）。
      instruction,
    });
    // Breeze 预设：显式种子（单句换种子重生成）才进请求体；没有就让服务用默认种子。
    // 强度 0（emotionOff）：emotion / subtext / emotionScale 整项不发（不是发空）——Breeze 服务在
    // 没有 instruction 时会拿 emotion / subtext 自己拼情绪指令（breeze-deploy/server.py voice_instruction）。
    // 旁白同理：绝不发 subtext，常规/低强度叙述不发 emotion/emotionScale，带指令时附带较低 cfg_scale。
    if (breezeEmotionOff || breezeNarrator || (config.breeze && Number.isSafeInteger(request.seed))) {
      const parsed = JSON.parse(body);
      if (breezeEmotionOff) { delete parsed.emotion; delete parsed.subtext; delete parsed.emotionScale; }
      else if (breezeNarrator) {
        delete parsed.subtext;
        const scale = Math.min(1, Math.max(0.1, numberOr(request.emotionScale, 0.4)));
        if (isNarratorNeutralEmotion(request.emotion) || scale < BREEZE_NARRATOR_MIN_EMOTION_SCALE) {
          delete parsed.emotion;
          delete parsed.emotionScale;
        }
      }
      if (cfgScale !== null) parsed.cfg_scale = cfgScale;
      if (Number.isSafeInteger(request.seed)) parsed.seed = request.seed;
      body = JSON.stringify(parsed);
    }
    const contentTypeHeader = Object.entries(headers).find(([key]) => key.toLowerCase() === 'content-type')?.[1] || '';
    let requestBody = body;
    const requestHeaders = { 'Content-Type': 'application/json', ...headers };
    if (/application\/x-www-form-urlencoded/i.test(contentTypeHeader)) {
      try {
        const parsed = JSON.parse(body);
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          requestBody = new URLSearchParams(Object.entries(parsed).map(([k, v]) => [k, v == null ? '' : String(v)])).toString();
        }
      } catch { /* keep template verbatim when already form-encoded */ }
    }
    const response = await fetch(config.endpoint, { method: 'POST', signal: timeout.signal, headers: requestHeaders, body: requestBody });
    if (config.breeze && !response.ok) throw await upstreamError(response, '/tts');
    const seed = parseSeedHeader(response.headers.get('x-seed'));
    const audio = await parseAudioResponse(response, config);
    const result = seed === null ? audio : { ...audio, seed };
    if (!config.breeze) return result;
    // 核对 Breeze 实际用的指令；不一致只记日志（说明 Breeze 那边没按声场的来），不报错。
    const sent = JSON.parse(body).instruction ?? null;
    const used = parseInstructionHeader(response.headers.get('x-instruction-b64'));
    if (used !== null && sent !== null && used !== sent) console.warn(`[breeze] /tts 实际指令与声场发送的不一致：sent=${JSON.stringify(sent)} used=${JSON.stringify(used)}`);
    return { ...result, instructionSent: sent, instructionUsed: used };
  } finally { timeout.clear(); }
}

// Breeze-TTS-2 预设：走 custom 适配器，只是地址/模板/超时由预设给出。
async function synthesizeBreeze(config, request) {
  const custom = breezeCustomConfig(config);
  try { return await synthesizeCustom(custom, request); }
  catch (error) { throw explainBreezeFailure(error, { endpoint: breezeSettings(config).endpoint, timeoutMs: custom.timeoutMs }); }
}

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);
export function isLoopbackEndpoint(endpoint) {
  try { return LOOPBACK_HOSTS.has(new URL(String(endpoint || '').trim()).hostname.toLowerCase()); } catch { return false; }
}

function defaultEndpointFor(provider) {
  if (provider === 'volcengine-api-key') return VOLCENGINE_DEFAULT_ENDPOINT;
  if (provider === 'fish-audio') return FISH_AUDIO_DEFAULT_ENDPOINT;
  if (provider === 'cosyvoice') return COSYVOICE_DEFAULT_ENDPOINT;
  if (provider === 'indextts') return INDEXTTS_DEFAULT_ENDPOINT;
  if (provider === 'openai-tts') return OPENAI_TTS_DEFAULT_ENDPOINT;
  return '';
}

export function ttsRequiresApiKey(provider, endpoint = '') {
  if (provider === 'volcengine-api-key') return true;
  if (provider === 'fish-audio' || provider === 'openai-tts') {
    const resolved = String(endpoint || '').trim() || defaultEndpointFor(provider);
    return !isLoopbackEndpoint(resolved);
  }
  return false;
}

const clampNumber = (value, min, max, fallback) => {
  const numeric = Number(value);
  return Number.isFinite(numeric) ? Math.min(max, Math.max(min, numeric)) : fallback;
};

function mergeAuthHeaders(config, label = '自定义请求头') {
  const headers = parseJsonObject(config.customHeaders, label);
  const hasAuth = Object.keys(headers).some((key) => key.toLowerCase() === 'authorization');
  if (config.accessKey && !hasAuth && !Object.values(headers).some((value) => String(value).includes(config.accessKey))) {
    headers.Authorization = `Bearer ${config.accessKey}`;
  }
  return headers;
}

// Fish Audio / Fish Speech（云端 https://api.fish.audio/v1/tts 或自建本地 Fish Speech）。
async function synthesizeFishAudio(config, request) {
  const endpoint = String(config.endpoint || FISH_AUDIO_DEFAULT_ENDPOINT).trim();
  const timeout = requestTimeout(config.timeoutMs || config.engineTimeoutMs?.['fish-audio'] || 90_000);
  try {
    const headers = mergeAuthHeaders(config, 'Fish Audio 请求头');
    const hasModelHeader = Object.keys(headers).some((key) => key.toLowerCase() === 'model');
    const model = String(config.model || '').trim() || 's1';
    if (!hasModelHeader && model) headers.model = model;
    const format = config.audioFormat === 'ogg_opus' ? 'opus' : (config.audioFormat === 'wav' ? 'wav' : 'mp3');
    const speed = Number(clampNumber(request.speed, 0.5, 2.0, 1.0).toFixed(2));
    const response = await fetch(endpoint, {
      method: 'POST',
      signal: timeout.signal,
      headers: { 'Content-Type': 'application/json', ...headers },
      body: JSON.stringify({
        text: request.text,
        reference_id: request.voiceId,
        format,
        prosody: { speed },
        normalize: true,
      }),
    });
    return parseAudioResponse(response, { ...config, audioFormat: config.audioFormat || 'mp3', responseMode: config.responseMode || 'auto' });
  } finally { timeout.clear(); }
}

// CosyVoice 2 / 3（Apache-2.0 商用合规）：
// - 路径含 /inference_sft / /inference_instruct2 等 → 按官方 FunAudioLLM FastAPI multipart 表单发送；
// - 其他路径（如 /tts JSON 包装服务）→ 发送通用 JSON（含 speaker/spk_id/instruct/speed）。
async function synthesizeCosyVoice(config, request) {
  const endpoint = String(config.endpoint || COSYVOICE_DEFAULT_ENDPOINT).trim();
  const timeout = requestTimeout(config.timeoutMs || config.engineTimeoutMs?.cosyvoice || 180_000);
  try {
    const headers = mergeAuthHeaders(config, 'CosyVoice 请求头');
    const instruction = breezeInstruction(request);
    const speed = Number(clampNumber(request.speed, 0.5, 2.0, 1.0).toFixed(2));
    let pathname = '';
    try { pathname = new URL(endpoint).pathname; } catch { pathname = endpoint; }
    const isFastApiForm = /\/inference_(sft|instruct2?|cross_lingual|zero_shot)\b/i.test(pathname);
    let response;
    if (isFastApiForm) {
      const form = new FormData();
      form.append('tts_text', request.text);
      form.append('spk_id', request.voiceId);
      if (instruction || /\/inference_instruct/i.test(pathname)) form.append('instruct_text', instruction);
      // 去掉可能误填的 Content-Type，让 fetch 自动带上 multipart boundary
      for (const key of Object.keys(headers)) {
        if (key.toLowerCase() === 'content-type') delete headers[key];
      }
      response = await fetch(endpoint, { method: 'POST', signal: timeout.signal, headers, body: form });
    } else {
      response = await fetch(endpoint, {
        method: 'POST',
        signal: timeout.signal,
        headers: { 'Content-Type': 'application/json', ...headers },
        body: JSON.stringify({
          text: request.text,
          speaker: request.voiceId,
          spk_id: request.voiceId,
          voice_id: request.voiceId,
          instruct: instruction,
          instruct_text: instruction,
          speed,
          format: config.audioFormat || 'wav',
          ...(config.model ? { model: config.model } : {}),
        }),
      });
    }
    return parseAudioResponse(response, { ...config, audioFormat: config.audioFormat || 'wav', responseMode: config.responseMode || 'auto' });
  } finally { timeout.clear(); }
}

// IndexTTS / IndexTTS-2（B 站开源 Apache-2.0 商用合规）：支持情感引导与 emo_alpha 调节。
async function synthesizeIndexTts(config, request) {
  const endpoint = String(config.endpoint || INDEXTTS_DEFAULT_ENDPOINT).trim();
  const timeout = requestTimeout(config.timeoutMs || config.engineTimeoutMs?.indextts || 180_000);
  try {
    const headers = mergeAuthHeaders(config, 'IndexTTS 请求头');
    const instruction = breezeInstruction(request);
    const speed = Number(clampNumber(request.speed, 0.5, 2.0, 1.0).toFixed(2));
    const emoAlpha = request.emotionOff === true ? 0 : Number(clampNumber(numberOr(request.emotionScale, 0.6), 0, 1, 0.6).toFixed(2));
    const response = await fetch(endpoint, {
      method: 'POST',
      signal: timeout.signal,
      headers: { 'Content-Type': 'application/json', ...headers },
      body: JSON.stringify({
        text: request.text,
        character: request.voiceId,
        voice_id: request.voiceId,
        emotion: request.emotionOff === true ? '' : (request.emotion || ''),
        emo_alpha: emoAlpha,
        speed,
        instruction,
        format: config.audioFormat || 'wav',
        ...(config.model ? { model: config.model } : {}),
        ...(Number.isSafeInteger(request.seed) ? { seed: request.seed } : {}),
      }),
    });
    return parseAudioResponse(response, { ...config, audioFormat: config.audioFormat || 'wav', responseMode: config.responseMode || 'auto' });
  } finally { timeout.clear(); }
}

// OpenAI 兼容 /v1/audio/speech（OpenAI gpt-4o-mini-tts / 硅基流动 CosyVoice2 / Kokoro-FastAPI 等）。
async function synthesizeOpenAiTts(config, request) {
  const endpoint = String(config.endpoint || OPENAI_TTS_DEFAULT_ENDPOINT).trim();
  const timeout = requestTimeout(config.timeoutMs || config.engineTimeoutMs?.['openai-tts'] || 90_000);
  try {
    const headers = mergeAuthHeaders(config, 'OpenAI TTS 请求头');
    const instruction = breezeInstruction(request);
    const responseFormat = config.audioFormat === 'ogg_opus' ? 'opus' : (config.audioFormat === 'wav' ? 'wav' : 'mp3');
    const speed = Number(clampNumber(request.speed, 0.25, 4.0, 1.0).toFixed(2));
    const response = await fetch(endpoint, {
      method: 'POST',
      signal: timeout.signal,
      headers: { 'Content-Type': 'application/json', ...headers },
      body: JSON.stringify({
        model: String(config.model || '').trim() || 'gpt-4o-mini-tts',
        input: request.text,
        voice: request.voiceId,
        response_format: responseFormat,
        speed,
        ...(instruction ? { instructions: instruction } : {}),
      }),
    });
    return parseAudioResponse(response, { ...config, audioFormat: config.audioFormat || 'mp3', responseMode: config.responseMode || 'auto' });
  } finally { timeout.clear(); }
}

function writeWavHeader(buffer, sampleRate = 24000, channels = 1) {
  const header = Buffer.alloc(44);
  const bytesPerSample = 2;
  header.write('RIFF', 0); header.writeUInt32LE(36 + buffer.length, 4); header.write('WAVEfmt ', 8); header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20); header.writeUInt16LE(channels, 22); header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(sampleRate * channels * bytesPerSample, 28); header.writeUInt16LE(channels * bytesPerSample, 32);
  header.writeUInt16LE(16, 34); header.write('data', 36); header.writeUInt32LE(buffer.length, 40);
  return Buffer.concat([header, buffer]);
}

function demoAudio(request, config) {
  const seconds = Math.max(0.8, Math.min(8, request.text.length * 0.115));
  const sampleRate = Number(config.sampleRate) || 24000;
  const samples = Math.floor(seconds * sampleRate);
  const pcm = Buffer.alloc(samples * 2);
  const baseFrequency = 150 + (request.voiceId || '').split('').reduce((sum, char) => sum + char.charCodeAt(0), 0) % 90;
  for (let index = 0; index < samples; index += 1) {
    const envelope = Math.min(1, index / (sampleRate * 0.035), (samples - index) / (sampleRate * 0.06));
    const syllable = 0.55 + 0.45 * Math.sin((2 * Math.PI * index) / (sampleRate * 0.22));
    const sample = Math.sin((2 * Math.PI * baseFrequency * index) / sampleRate) * 0.14 * envelope * syllable;
    pcm.writeInt16LE(Math.round(sample * 32767), index * 2);
  }
  return { buffer: writeWavHeader(pcm, sampleRate), mime: 'audio/wav' };
}

// --- Sound-effect / music-bed generation (SoundPicker 生成 tab) -----------
// Same provider pattern as speech: demo synth (offline placeholder), or a
// custom HTTP template against any text-to-SFX service.

export function validateSoundConfig(config) {
  const provider = config.sfxProvider || 'demo';
  if (provider === 'demo') return;
  if (provider === 'custom') {
    if (!String(config.sfxEndpoint || '').trim()) throw Object.assign(new Error('请填写音效生成接口地址'), { field: 'sfxEndpoint', code: 'SFX_CONFIG_INVALID' });
    let parsed;
    try { parsed = new URL(String(config.sfxEndpoint).trim()); } catch { parsed = null; }
    if (!parsed || !['http:', 'https:'].includes(parsed.protocol)) {
      throw Object.assign(new Error('音效生成接口地址需为有效的 http:// 或 https:// 地址'), { field: 'sfxEndpoint', code: 'SFX_CONFIG_INVALID' });
    }
    try { parseJsonObject(config.sfxCustomHeaders, '音效生成请求头'); } catch (error) {
      throw Object.assign(new Error(error.message), { field: 'sfxCustomHeaders', code: 'SFX_CONFIG_INVALID' });
    }
    if (!String(config.sfxCustomBodyTemplate || '').includes('{{prompt}}')) {
      throw Object.assign(new Error('音效请求体模板需包含 {{prompt}}'), { field: 'sfxCustomBodyTemplate', code: 'SFX_CONFIG_INVALID' });
    }
    return;
  }
  throw Object.assign(new Error(`不支持的音效生成适配器: ${provider}`), { field: 'sfxProvider', code: 'SFX_CONFIG_INVALID' });
}

function redactSecret(text, secret) {
  const raw = String(text || '');
  if (!secret || secret.length < 4) return raw;
  return raw.replaceAll(secret, '***');
}

export async function testSoundConnection(config) {
  validateSoundConfig(config);
  const provider = config.sfxProvider || 'demo';
  if (provider === 'demo') {
    const started = Date.now();
    const sample = await synthesizeSound({ ...config, sfxProvider: 'demo' }, { prompt: '微风轻拂', durationMs: 1500, type: 'sfx' });
    const previewUrl = `data:${sample.mime || 'audio/wav'};base64,${sample.buffer.toString('base64')}`;
    return {
      ok: true,
      latencyMs: Date.now() - started,
      code: null,
      message: '演示引擎就绪（离线合成示意音）',
      provider: 'demo',
      mime: sample.mime || 'audio/wav',
      bytes: sample.buffer.length,
      previewUrl,
    };
  }
  const started = Date.now();
  const configuredTimeout = Number(config.sfxTimeoutMs);
  const timeoutMs = Number.isFinite(configuredTimeout) && configuredTimeout > 0 ? Math.min(configuredTimeout, 30_000) : 30_000;
  const timeout = requestTimeout(timeoutMs);
  try {
    const headers = parseJsonObject(config.sfxCustomHeaders, '音效生成请求头');
    if (config.sfxAccessKey && !Object.values(headers).some((value) => String(value).includes(config.sfxAccessKey))) {
      headers.Authorization ||= `Bearer ${config.sfxAccessKey}`;
    }
    const body = interpolateTemplate(config.sfxCustomBodyTemplate, {
      prompt: '微风轻拂', durationSec: 2, type: 'sfx', model: config.sfxModel || '',
    });
    const response = await fetch(String(config.sfxEndpoint).trim(), {
      method: 'POST', signal: timeout.signal,
      headers: { 'Content-Type': 'application/json', ...headers },
      body,
    });
    const latencyMs = Date.now() - started;
    if (!response.ok) {
      const detail = redactSecret((await response.text().catch(() => '')).slice(0, 260), config.sfxAccessKey);
      const code = response.status === 401 || response.status === 403 ? 'SFX_AUTH'
        : response.status === 404 ? 'SFX_NOT_FOUND' : 'SFX_UPSTREAM';
      const label = code === 'SFX_AUTH' ? '认证失败，请检查访问凭证或请求头'
        : code === 'SFX_NOT_FOUND' ? '接口路径不存在（404），请检查接口地址'
        : `音效服务返回异常（HTTP ${response.status}）`;
      return { ok: false, latencyMs, code, status: response.status, message: detail ? `${label}：${detail}` : label };
    }
    const result = await parseAudioResponse(response, { ...config, responseMode: 'auto', audioFormat: 'mp3' });
    if (!result?.buffer?.length) {
      return { ok: false, latencyMs, code: 'SFX_UPSTREAM', message: '接口返回成功，但音频内容为空' };
    }
    const previewUrl = result.buffer.length <= 2_000_000
      ? `data:${result.mime || 'audio/mpeg'};base64,${result.buffer.toString('base64')}` : '';
    return {
      ok: true,
      latencyMs,
      code: null,
      message: `连接正常（收到 ${(result.buffer.length / 1024).toFixed(1)} KB 音频）`,
      mime: result.mime,
      bytes: result.buffer.length,
      previewUrl,
    };
  } catch (error) {
    const latencyMs = Date.now() - started;
    const raw = redactSecret(error?.cause?.message || error?.message || '连接失败', config.sfxAccessKey);
    const isNetwork = error?.name === 'AbortError' || /fetch failed|ECONNREFUSED|ENOTFOUND|ECONNRESET|ETIMEDOUT|network/i.test(raw);
    return {
      ok: false,
      latencyMs,
      code: isNetwork ? 'SFX_UNREACHABLE' : 'SFX_UPSTREAM',
      message: error?.name === 'AbortError' ? `连接超时（${Math.round(timeoutMs / 1000)} 秒未响应）` : raw.slice(0, 300),
    };
  } finally {
    timeout.clear();
  }
}

function demoSound(request, config) {
  const sampleRate = Number(config.sampleRate) || 24000;
  const defaultSeconds = request.type === 'music' || request.type === 'ambient' ? 12 : 3;
  const seconds = Math.max(1, Math.min(30, Number(request.durationMs) ? Number(request.durationMs) / 1000 : defaultSeconds));
  const samples = Math.floor(seconds * sampleRate);
  const pcm = Buffer.alloc(samples * 2);
  const seed = [...String(request.prompt || '')].reduce((sum, char) => sum + char.charCodeAt(0), 0);
  let filtered = 0;
  for (let index = 0; index < samples; index += 1) {
    const t = index / sampleRate;
    let sample = 0;
    if (request.type === 'music') {
      const base = 150 + (seed % 6) * 26;
      const chord = Math.sin(2 * Math.PI * base * t) + Math.sin(2 * Math.PI * base * 1.5 * t) + Math.sin(2 * Math.PI * base * 2 * t);
      sample = 0.18 * (0.6 + 0.4 * Math.sin(2 * Math.PI * 0.15 * t + seed)) * (chord / 3);
    } else if (request.type === 'ambient') {
      const white = Math.random() * 2 - 1;
      filtered += 0.04 * (white - filtered);
      sample = filtered * 0.95 * (0.7 + 0.3 * Math.sin(2 * Math.PI * 0.2 * t + seed));
    } else {
      const decay = Math.exp(-2.2 * t);
      const white = Math.random() * 2 - 1;
      filtered += 0.2 * (white - filtered);
      sample = filtered * decay * 1.4;
    }
    const envelope = Math.min(1, t / 0.05, (seconds - t) / 0.4);
    pcm.writeInt16LE(Math.round(Math.max(-1, Math.min(1, sample * envelope)) * 32767), index * 2);
  }
  return { buffer: writeWavHeader(pcm, sampleRate), mime: 'audio/wav' };
}

async function synthesizeSoundCustom(config, request) {
  const timeout = requestTimeout(config.sfxTimeoutMs || 120_000);
  try {
    const headers = parseJsonObject(config.sfxCustomHeaders, '音效生成请求头');
    if (config.sfxAccessKey && !Object.values(headers).some((value) => String(value).includes(config.sfxAccessKey))) headers.Authorization ||= `Bearer ${config.sfxAccessKey}`;
    const body = interpolateTemplate(config.sfxCustomBodyTemplate, {
      prompt: request.prompt, durationSec: (Number(request.durationMs) || 0) / 1000 || '', type: request.type || 'sfx', model: config.sfxModel,
    });
    const response = await fetch(config.sfxEndpoint, { method: 'POST', signal: timeout.signal, headers: { 'Content-Type': 'application/json', ...headers }, body });
    return parseAudioResponse(response, { ...config, responseMode: 'auto', audioFormat: 'mp3' });
  } finally { timeout.clear(); }
}

export async function synthesizeSound(config, request) {
  validateSoundConfig(config);
  if (!String(request.prompt || '').trim()) throw new Error('音效生成描述不能为空');
  const provider = config.sfxProvider || 'demo';
  if (provider === 'demo') return demoSound(request, config);
  if (provider === 'custom') return synthesizeSoundCustom(config, request);
  throw new Error(`不支持的音效生成适配器: ${provider}`);
}

function ttsConfigError(field, message) {
  return Object.assign(new Error(message), { status: 400, code: 'TTS_CONFIG_INVALID', field });
}

function assertHttpUrl(value, field, label) {
  const trimmed = String(value || '').trim();
  if (!trimmed) throw ttsConfigError(field, `请填写${label}`);
  let parsed;
  try { parsed = new URL(trimmed); } catch { parsed = null; }
  if (!parsed || !['http:', 'https:'].includes(parsed.protocol)) {
    throw ttsConfigError(field, `${label}需为有效的 http:// 或 https:// 地址`);
  }
}

export function validateProviderConfig(config) {
  const provider = config.provider || 'demo';
  if (provider === 'demo') return;
  // 本地 Breeze 服务不需要凭证，只要地址合法。
  if (provider === 'breeze') { breezeSettings(config); return; }
  if (provider === 'volcengine-api-key') {
    if (!config.endpoint) throw ttsConfigError('endpoint', '请填写接口地址');
    if (!config.accessKey) throw ttsConfigError('accessKey', '请填写访问凭证');
    if (!config.resourceId) throw ttsConfigError('resourceId', '请选择豆包语音模型');
    return;
  }
  if (['fish-audio', 'cosyvoice', 'indextts', 'openai-tts'].includes(provider)) {
    const endpoint = String(config.endpoint || '').trim() || defaultEndpointFor(provider);
    assertHttpUrl(endpoint, 'endpoint', '接口地址');
    if (ttsRequiresApiKey(provider, endpoint) && !config.accessKey) {
      throw ttsConfigError('accessKey', '请填写访问凭证（API Key）');
    }
    try { parseJsonObject(config.customHeaders, '自定义请求头'); } catch (error) {
      throw ttsConfigError('customHeaders', error.message);
    }
    return;
  }
  if (provider === 'custom') {
    if (!config.endpoint) throw ttsConfigError('endpoint', '请填写接口地址');
    assertHttpUrl(config.endpoint, 'endpoint', '接口地址');
    try { parseJsonObject(config.customHeaders, '自定义请求头'); } catch (error) {
      throw ttsConfigError('customHeaders', error.message);
    }
    return;
  }
  throw ttsConfigError('provider', `不支持的模型适配器: ${provider}`);
}

export async function synthesize(config, request) {
  validateProviderConfig(config);
  if (!request.text?.trim()) throw new Error('合成文本不能为空');
  if (!request.voiceId?.trim()) throw new Error('请先在“角色音色”中为该角色绑定 voice_id');
  if (config.provider === 'demo') return demoAudio(request, config);
  if (config.provider === 'volcengine-api-key') return synthesizeVolcengineApiKey(config, request);
  if (config.provider === 'fish-audio') return synthesizeFishAudio(config, request);
  if (config.provider === 'cosyvoice') return synthesizeCosyVoice(config, request);
  if (config.provider === 'indextts') return synthesizeIndexTts(config, request);
  if (config.provider === 'openai-tts') return synthesizeOpenAiTts(config, request);
  if (config.provider === 'custom') return synthesizeCustom(config, request);
  if (config.provider === 'breeze') return synthesizeBreeze(config, request);
  throw new Error(`不支持的模型适配器: ${config.provider}`);
}

function defaultTestVoiceId(config) {
  if (config.provider === 'demo') return 'demo_narrator_warm';
  if (config.provider === 'volcengine-api-key' && config.resourceId === 'seed-tts-2.0') return 'zh_female_cancan_uranus_bigtts';
  if (config.provider === 'openai-tts') {
    const endpoint = String(config.endpoint || OPENAI_TTS_DEFAULT_ENDPOINT);
    if (/siliconflow\.cn/i.test(endpoint)) {
      const model = String(config.model || 'FunAudioLLM/CosyVoice2-0.5B').trim();
      return `${model}:alex`;
    }
    return 'alloy';
  }
  return '';
}

// 语音引擎连通性测试：本地校验失败抛出 400 TTS_CONFIG_INVALID；
// 上游连通与鉴权结果统一返回 { ok, latencyMs, code, message, provider, mime?, bytes?, previewUrl? }。
export async function testTtsConnection(config, { voiceId = '', text = '' } = {}) {
  validateProviderConfig(config);
  const provider = config.provider || 'demo';
  const started = Date.now();
  if (provider === 'breeze') {
    const health = await breezeHealth(config);
    return {
      ok: Boolean(health.reachable),
      latencyMs: health.latencyMs ?? (Date.now() - started),
      code: health.reachable ? null : (health.status === 'timeout' ? 'TTS_TIMEOUT' : 'TTS_UNREACHABLE'),
      message: health.reachable
        ? `本地 Breeze 服务连接正常${Number.isFinite(health.voiceCount) ? `（已注册 ${health.voiceCount} 个音色）` : ''}`
        : (health.error || '无法连接本地 Breeze 服务'),
      provider,
      voiceCount: health.voiceCount ?? null,
    };
  }
  const testVoice = String(voiceId || '').trim() || defaultTestVoiceId(config);
  if (!testVoice) {
    throw ttsConfigError('testVoiceId', '请填写一个测试用音色 ID（voice_id / reference_id / spk_id）');
  }
  const testText = String(text || '').trim().slice(0, 60) || '声场语音连接测试正常。';
  const configuredTimeout = Number(config.engineTimeoutMs?.[provider] ?? config.timeoutMs);
  const timeoutMs = Number.isFinite(configuredTimeout) && configuredTimeout > 0 ? Math.min(configuredTimeout, 30_000) : 30_000;
  try {
    const result = await synthesize(
      { ...config, timeoutMs, engineTimeoutMs: { ...(config.engineTimeoutMs || {}), [provider]: timeoutMs } },
      { text: testText, voiceId: testVoice, speed: 1, emotion: '平静', emotionScale: 0.3 },
    );
    const latencyMs = Date.now() - started;
    if (!result?.buffer?.length) {
      return { ok: false, latencyMs, code: 'TTS_UPSTREAM', provider, message: '接口返回成功，但音频内容为空' };
    }
    const previewUrl = result.buffer.length <= 2_000_000
      ? `data:${result.mime || 'audio/mpeg'};base64,${result.buffer.toString('base64')}`
      : '';
    return {
      ok: true,
      latencyMs,
      code: null,
      provider,
      message: provider === 'demo'
        ? '演示引擎就绪（离线合成占位音）'
        : `语音连接正常（收到 ${(result.buffer.length / 1024).toFixed(1)} KB 音频）`,
      mime: result.mime || audioMime(config.audioFormat),
      bytes: result.buffer.length,
      previewUrl,
    };
  } catch (error) {
    const latencyMs = Date.now() - started;
    const status = Number(error?.upstreamStatus) || 0;
    const raw = redactSecret(error?.cause?.message || error?.message || '连接失败', config.accessKey)
      .replace(/bearer\s+[A-Za-z0-9._~+\/=-]{6,}/gi, 'Bearer ***');
    if (status === 401 || status === 403) {
      return { ok: false, latencyMs, code: 'TTS_AUTH', status, provider, message: `认证失败，请检查 API Key 或请求头：${raw.slice(0, 220)}` };
    }
    if (status === 404) {
      return { ok: false, latencyMs, code: 'TTS_NOT_FOUND', status, provider, message: `接口路径不存在（404），请检查接口地址：${raw.slice(0, 220)}` };
    }
    const timedOut = error?.name === 'AbortError' || error?.name === 'TimeoutError';
    if (timedOut) {
      return { ok: false, latencyMs, code: 'TTS_TIMEOUT', provider, message: `连接超时（${Math.round(timeoutMs / 1000)} 秒未响应）` };
    }
    const isNetwork = /fetch failed|ECONNREFUSED|ENOTFOUND|ECONNRESET|ETIMEDOUT|network/i.test(raw);
    return {
      ok: false,
      latencyMs,
      code: isNetwork ? 'TTS_UNREACHABLE' : 'TTS_UPSTREAM',
      ...(status ? { status } : {}),
      provider,
      message: raw.slice(0, 300),
    };
  }
}

export async function designVoice(config, input) {
  if (config.provider === 'demo') return { voiceId: `demo_${randomUUID().slice(0, 8)}`, preview: await synthesize(config, { text: input.sampleText || '这是角色的声音基准。', voiceId: input.characterId }) };
  const timeout = requestTimeout();
  try {
    if (config.provider === 'volcengine-api-key') {
      if (!input.voiceId?.trim()) throw new Error('请先填写用于设计的基础 speaker_id');
      const response = await fetch('https://openspeech.bytedance.com/api/v3/tts/voice_design', {
        method: 'POST', signal: timeout.signal,
        headers: { 'Content-Type': 'application/json', 'X-Api-Key': config.accessKey, 'X-Api-Request-Id': randomUUID() },
        body: JSON.stringify({
          speaker_id: input.voiceId.trim(),
          prompt: { text_prompt: String(input.description || '自然、清晰、适合广播剧表演。').slice(0, 200) },
          text: (input.sampleText || '这是角色的声音基准。').slice(0, 300),
          language: 0,
        }),
      });
      if (!response.ok) throw new Error(`音色设计接口返回 ${response.status}: ${(await response.text()).slice(0, 500)}`);
      const payload = await response.json();
      const voiceId = payload.speaker_id || payload.voice_id || payload.data?.speaker_id || payload.data?.voice_id;
      if (!voiceId) throw new Error('音色设计响应中没有返回 speaker_id');
      return { voiceId, status: payload.status, previewUrl: payload.demo_audio || undefined };
    }
    throw new Error('音色设计仅支持新版豆包语音 API Key 连接');
  } finally { timeout.clear(); }
}
