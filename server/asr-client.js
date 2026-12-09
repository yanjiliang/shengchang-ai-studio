// 本地 / 远程参考音自动转写（ASR）客户端。
// 支持四种模式（config.asrProvider）：
//   - auto（默认，100% 本机，绝不外发网络）：优先调用本机 Breeze /transcribe（MLX-Whisper），
//     不可用时回退本机已安装的 mlx_whisper / whisper-cli / whisper 命令行。
//   - breeze：仅调用本机 Breeze 服务的 POST /transcribe（MLX-Whisper）。
//   - local-cli：仅调用本机已安装的 whisper 系列命令行（零外部服务、零 shell 注入）。
//   - openai-whisper：调用用户指定的 OpenAI 兼容 /v1/audio/transcriptions（本地 faster-whisper /
//     whisper.cpp server / 硅基流动 SenseVoice / OpenAI Whisper 等）。
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { breezeSettings } from './breeze.js';

export const ASR_PROVIDERS = ['auto', 'breeze', 'local-cli', 'openai-whisper'];
export const ASR_MAX_SECONDS = 60;
export const ASR_DEFAULT_TIMEOUT_MS = 120_000;
export const ASR_DEFAULT_MODEL = 'mlx-community/whisper-large-v3-turbo';
export const ASR_TRANSCRIPT_MAX_CHARS = 500;

const SERVER_DIR = path.dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = path.resolve(SERVER_DIR, '..');
const CLOUD_ASR_HOST = /(^|\.)(openai\.com|groq\.com|siliconflow\.cn|volces\.com|aliyuncs\.com)$/i;
const ASR_TEST_MESSAGE_MAX = 300;

export class AsrError extends Error {
  constructor(message, { status = 502, code = 'ASR_UPSTREAM', field = '', details = null } = {}) {
    super(message);
    this.name = 'AsrError';
    this.status = status;
    this.code = code;
    if (field) this.field = field;
    if (details) this.details = details;
  }
}

export function asrRequiresApiKey(endpoint) {
  const raw = String(endpoint || '').trim();
  if (!raw) return false;
  try {
    return CLOUD_ASR_HOST.test(new URL(raw).hostname);
  } catch {
    return false;
  }
}

export function redactAsrSecret(text, apiKey) {
  let value = String(text ?? '');
  if (apiKey && apiKey.length >= 4) value = value.split(apiKey).join('***');
  return value
    .replace(/(authorization["']?\s*[:=]\s*["']?)(bearer\s+)?[^\s"',}]+/gi, '$1$2***')
    .replace(/bearer\s+[A-Za-z0-9._~+\/=-]{6,}/gi, 'Bearer ***');
}

const truncateMsg = (text) => {
  const s = String(text || '').trim();
  return s.length > ASR_TEST_MESSAGE_MAX ? `${s.slice(0, ASR_TEST_MESSAGE_MAX)}…` : s;
};

export function validateAsrConfig(config = {}) {
  const provider = String(config.asrProvider || 'auto');
  if (!ASR_PROVIDERS.includes(provider)) {
    throw new AsrError(`不支持的转写引擎：${provider}`, { status: 400, code: 'ASR_CONFIG_INVALID', field: 'asrProvider' });
  }
  if (provider === 'breeze') {
    try { breezeSettings(config); } catch (error) {
      throw new AsrError(error.message, { status: 400, code: 'ASR_CONFIG_INVALID', field: 'breezeEndpoint' });
    }
    return;
  }
  if (provider === 'openai-whisper') {
    const endpoint = String(config.asrEndpoint || '').trim();
    if (!endpoint) throw new AsrError('请填写转写接口地址（/v1/audio/transcriptions）', { status: 400, code: 'ASR_CONFIG_INVALID', field: 'asrEndpoint' });
    let url = null;
    try { url = new URL(endpoint); } catch { url = null; }
    if (!url || !['http:', 'https:'].includes(url.protocol)) {
      throw new AsrError('转写接口地址需为有效的 http:// 或 https:// 地址', { status: 400, code: 'ASR_CONFIG_INVALID', field: 'asrEndpoint' });
    }
    if (!config.asrApiKey && asrRequiresApiKey(endpoint)) {
      throw new AsrError('该云端转写服务需要填写 API Key', { status: 400, code: 'ASR_CONFIG_INVALID', field: 'asrApiKey' });
    }
  }
}

function defaultExecFile(command, args, options = {}) {
  return new Promise((resolve, reject) => {
    execFile(command, args, { maxBuffer: 8 * 1024 * 1024, ...options }, (error, stdout, stderr) => {
      if (error) {
        error.stdout = String(stdout || '');
        error.stderr = String(stderr || '');
        reject(error);
      } else {
        resolve({ stdout: String(stdout || ''), stderr: String(stderr || '') });
      }
    });
  });
}

// 查找本机已安装的 whisper 命令行工具（优先级：breeze venv mlx_whisper → PATH mlx_whisper → whisper-cli → whisper）。
export function detectLocalAsrCli({ projectRoot = PROJECT_ROOT, env = process.env, existsSyncImpl = existsSync } = {}) {
  const pathDirs = String(env.PATH || '').split(path.delimiter).filter(Boolean);
  const extraDirs = [
    path.join(projectRoot, 'breeze', '.venv', 'bin'),
    '/opt/homebrew/bin',
    '/usr/local/bin',
    path.join(homedir(), '.local', 'bin'),
  ];
  const searchDirs = [...new Set([...extraDirs.slice(0, 1), ...pathDirs, ...extraDirs.slice(1)])];
  const tools = ['mlx_whisper', 'whisper-cli', 'whisper'];
  for (const tool of tools) {
    for (const dir of searchDirs) {
      const candidate = path.join(dir, tool);
      if (existsSyncImpl(candidate)) return { tool, binPath: candidate };
    }
  }
  return null;
}

// 生成一小段 16kHz 单声道静音 WAV，用于探测 OpenAI 兼容 /audio/transcriptions 连通性与鉴权。
export function createSilentWav(seconds = 0.5, sampleRate = 16000) {
  const sampleCount = Math.max(1600, Math.round(seconds * sampleRate));
  const dataBytes = sampleCount * 2;
  const buffer = Buffer.alloc(44 + dataBytes);
  buffer.write('RIFF', 0);
  buffer.writeUInt32LE(36 + dataBytes, 4);
  buffer.write('WAVE', 8);
  buffer.write('fmt ', 12);
  buffer.writeUInt32LE(16, 16);
  buffer.writeUInt16LE(1, 20); // PCM
  buffer.writeUInt16LE(1, 22); // mono
  buffer.writeUInt32LE(sampleRate, 24);
  buffer.writeUInt32LE(sampleRate * 2, 28);
  buffer.writeUInt16LE(2, 32);
  buffer.writeUInt16LE(16, 34);
  buffer.write('data', 36);
  buffer.writeUInt32LE(dataBytes, 40);
  return buffer;
}

// 将上传音频转为 16kHz 单声道 PCM WAV（Whisper 最佳输入）并测量真实时长。
export async function transcodeForAsr(buffer, { maxSeconds = ASR_MAX_SECONDS, execFileImpl = defaultExecFile } = {}) {
  const dir = await mkdtemp(path.join(tmpdir(), 'shengchang-asr-'));
  const inputPath = path.join(dir, 'input');
  const outputPath = path.join(dir, 'audio-16k.wav');
  try {
    await writeFile(inputPath, buffer);
    let durationSec = NaN;
    try {
      const probe = await execFileImpl('ffprobe', ['-v', 'error', '-show_entries', 'format=duration', '-of', 'default=noprint_wrappers=1:nokey=1', inputPath]);
      durationSec = Number.parseFloat(String(probe.stdout || '').trim());
    } catch {
      throw new AsrError('无法解析上传的音频文件，请确认文件未损坏且为常见音频格式', { status: 400, code: 'REFERENCE_UNREADABLE' });
    }
    if (!Number.isFinite(durationSec) || durationSec <= 0) {
      throw new AsrError('无法读取音频时长，请确认文件包含有效音轨', { status: 400, code: 'REFERENCE_UNREADABLE' });
    }
    if (durationSec > maxSeconds) {
      throw new AsrError(`自动转写音频不能超过 ${maxSeconds} 秒（当前 ${durationSec.toFixed(1)} 秒）`, { status: 400, code: 'REFERENCE_TOO_LONG' });
    }
    try {
      await execFileImpl('ffmpeg', ['-y', '-i', inputPath, '-ac', '1', '-ar', '16000', '-c:a', 'pcm_s16le', outputPath]);
    } catch {
      throw new AsrError('音频转码失败，请确认文件完整或本机已安装 FFmpeg', { status: 400, code: 'REFERENCE_UNREADABLE' });
    }
    const wav = await readFile(outputPath);
    return { wav, durationMs: Math.round(durationSec * 1000) };
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}

export function normalizeTranscript(raw, maxChars = ASR_TRANSCRIPT_MAX_CHARS) {
  const cleaned = String(raw || '')
    .replace(/\r\n?/g, '\n')
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean)
    .join(' ')
    // 中文标点/汉字之间去掉多余空格（Whisper 分段合并时常见）
    .replace(/([一-鿿，。！？、；：])\s+([一-鿿])/g, '$1$2')
    .replace(/\s{2,}/g, ' ')
    .trim();
  const chars = Array.from(cleaned);
  if (chars.length > maxChars) {
    return { transcript: chars.slice(0, maxChars).join(''), truncated: true };
  }
  return { transcript: cleaned, truncated: false };
}

function parseUpstreamErrorText(text) {
  try {
    const payload = JSON.parse(text);
    const err = payload?.error;
    const message = typeof err === 'string' ? err : err?.message || payload?.message || payload?.detail;
    if (message) return String(message);
  } catch { /* plain text */ }
  return String(text || '').trim();
}

function resolveAsrTimeout(config, override) {
  const raw = Number(override ?? config.asrTimeoutMs);
  if (Number.isFinite(raw) && raw >= 5_000 && raw <= 600_000) return Math.round(raw);
  return ASR_DEFAULT_TIMEOUT_MS;
}

async function transcribeViaBreeze(config, { wavBuffer, language, timeoutMs, fetchImpl = fetch, maxChars = ASR_TRANSCRIPT_MAX_CHARS }) {
  let endpoint;
  try { endpoint = breezeSettings(config).endpoint; } catch (error) {
    throw new AsrError(error.message, { status: 400, code: 'ASR_CONFIG_INVALID', field: 'breezeEndpoint' });
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const startedAt = Date.now();
  try {
    let response;
    try {
      const model = String(config.asrModel || '').trim();
      response = await fetchImpl(`${endpoint}/transcribe`, {
        method: 'POST',
        signal: controller.signal,
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          wav_base64: wavBuffer.toString('base64'),
          ...(language && language !== 'auto' ? { language } : {}),
          ...(model ? { model } : {}),
        }),
      });
    } catch (error) {
      const timedOut = controller.signal.aborted || error?.name === 'AbortError' || error?.name === 'TimeoutError';
      if (timedOut) throw new AsrError(`本地 Breeze 转写超时（${Math.round(timeoutMs / 1000)} 秒）`, { status: 504, code: 'ASR_TIMEOUT' });
      throw new AsrError(`无法连接本地 Breeze 服务（${endpoint}）`, { status: 503, code: 'ASR_UNAVAILABLE' });
    }
    const text = await response.text().catch(() => '');
    if (response.status === 404 || response.status === 501) {
      throw new AsrError(parseUpstreamErrorText(text) || '本机 Breeze 服务暂未启用 MLX-Whisper 转写（请安装 mlx-whisper 并重启 Breeze）', { status: 503, code: 'ASR_UNAVAILABLE' });
    }
    if (!response.ok) {
      throw new AsrError(truncateMsg(parseUpstreamErrorText(text) || `Breeze 转写返回 HTTP ${response.status}`), { status: response.status >= 500 ? 502 : 422, code: 'ASR_UPSTREAM' });
    }
    let payload = null;
    try { payload = JSON.parse(text); } catch { payload = { text }; }
    const rawText = payload?.text ?? payload?.transcript ?? '';
    const normalized = normalizeTranscript(rawText, maxChars);
    if (!normalized.transcript) {
      throw new AsrError('未识别到有效语音内容，请确认录音清晰且包含人声，或手动输入原话', { status: 422, code: 'ASR_UPSTREAM' });
    }
    return {
      transcript: normalized.transcript,
      truncated: normalized.truncated,
      language: String(payload?.language || language || config.asrLanguage || 'zh'),
      engine: String(payload?.engine || 'breeze-mlx-whisper'),
      model: String(payload?.model || config.asrModel || ASR_DEFAULT_MODEL),
      latencyMs: Date.now() - startedAt,
    };
  } finally {
    clearTimeout(timer);
  }
}

async function transcribeViaLocalCli(config, { wavBuffer, language, timeoutMs, execFileImpl = defaultExecFile, detectCliImpl = detectLocalAsrCli, maxChars = ASR_TRANSCRIPT_MAX_CHARS }) {
  const cli = detectCliImpl();
  if (!cli) {
    throw new AsrError('本机未检测到 mlx_whisper、whisper-cli 或 whisper 命令，请安装 mlx-whisper 或在设置页配置转写服务', { status: 503, code: 'ASR_UNAVAILABLE' });
  }
  const dir = await mkdtemp(path.join(tmpdir(), 'shengchang-asr-cli-'));
  const wavPath = path.join(dir, 'input.wav');
  const outPrefix = path.join(dir, 'out');
  const startedAt = Date.now();
  try {
    await writeFile(wavPath, wavBuffer);
    const model = String(config.asrModel || '').trim();
    const lang = language && language !== 'auto' ? language : '';
    let args;
    let txtPath;
    if (cli.tool === 'mlx_whisper') {
      args = [wavPath, '--output-dir', dir, '--output-format', 'txt'];
      if (lang) args.push('--language', lang);
      if (model) args.push('--model', model);
      txtPath = path.join(dir, 'input.txt');
    } else if (cli.tool === 'whisper-cli') {
      args = ['-f', wavPath, '-nt', '-otxt', '-of', outPrefix];
      if (lang) args.push('-l', lang);
      if (model && existsSync(model)) args.push('-m', model);
      txtPath = `${outPrefix}.txt`;
    } else {
      // OpenAI whisper CLI：避免把 HuggingFace mlx-community/* 仓库名直接传给 openai-whisper
      args = [wavPath, '--output_dir', dir, '--output_format', 'txt', '--fp16', 'False', '--verbose', 'False'];
      if (lang) args.push('--language', lang);
      if (model && !model.includes('/')) args.push('--model', model);
      txtPath = path.join(dir, 'input.txt');
    }
    let result;
    try {
      result = await execFileImpl(cli.binPath, args, { timeout: timeoutMs });
    } catch (error) {
      if (error?.killed || error?.signal === 'SIGTERM' || error?.code === 'ETIMEDOUT') {
        throw new AsrError(`本机 ${cli.tool} 转写超时（${Math.round(timeoutMs / 1000)} 秒）`, { status: 504, code: 'ASR_TIMEOUT' });
      }
      const detail = truncateMsg(error?.stderr || error?.message || '命令执行失败');
      throw new AsrError(`本机 ${cli.tool} 转写失败：${detail}`, { status: 502, code: 'ASR_UPSTREAM' });
    }
    let rawText = '';
    try { rawText = await readFile(txtPath, 'utf8'); } catch { rawText = result?.stdout || ''; }
    const normalized = normalizeTranscript(rawText, maxChars);
    if (!normalized.transcript) {
      throw new AsrError('未识别到有效语音内容，请确认录音清晰且包含人声，或手动输入原话', { status: 422, code: 'ASR_UPSTREAM' });
    }
    return {
      transcript: normalized.transcript,
      truncated: normalized.truncated,
      language: lang || 'auto',
      engine: `local-cli:${cli.tool}`,
      model: model || (cli.tool === 'mlx_whisper' ? ASR_DEFAULT_MODEL : 'default'),
      latencyMs: Date.now() - startedAt,
    };
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}

async function transcribeViaOpenAiHttp(config, { wavBuffer, filename = 'reference.wav', language, timeoutMs, fetchImpl = fetch, maxChars = ASR_TRANSCRIPT_MAX_CHARS, allowEmpty = false }) {
  validateAsrConfig({ ...config, asrProvider: 'openai-whisper' });
  const endpoint = String(config.asrEndpoint || '').trim();
  const apiKey = String(config.asrApiKey || '').trim();
  const model = String(config.asrModel || '').trim() || 'whisper-1';
  const lang = language && language !== 'auto' ? language : '';
  const form = new FormData();
  const safeName = /\.wav$/i.test(filename) ? filename : 'reference.wav';
  form.append('file', new Blob([wavBuffer], { type: 'audio/wav' }), safeName);
  form.append('model', model);
  form.append('response_format', 'json');
  if (lang) form.append('language', lang);

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const startedAt = Date.now();
  try {
    let response;
    try {
      response = await fetchImpl(endpoint, {
        method: 'POST',
        signal: controller.signal,
        headers: apiKey ? { Authorization: `Bearer ${apiKey}` } : {},
        body: form,
      });
    } catch (error) {
      const timedOut = controller.signal.aborted || error?.name === 'AbortError' || error?.name === 'TimeoutError';
      if (timedOut) throw new AsrError(`转写服务连接超时（${Math.round(timeoutMs / 1000)} 秒）`, { status: 504, code: 'ASR_TIMEOUT' });
      const cause = error?.cause?.code || error?.code || '';
      throw new AsrError(`无法连接转写服务（${endpoint}）${cause ? `（${cause}）` : ''}`, { status: 503, code: 'ASR_UNAVAILABLE' });
    }
    const text = await response.text().catch(() => '');
    if (!response.ok) {
      const detail = truncateMsg(redactAsrSecret(parseUpstreamErrorText(text), apiKey));
      if (response.status === 401 || response.status === 403) {
        throw new AsrError(detail ? `转写服务认证失败：${detail}` : '转写服务认证失败，请检查 API Key', { status: 502, code: 'ASR_AUTH' });
      }
      if (response.status === 404) {
        throw new AsrError(detail ? `转写接口路径不存在（404）：${detail}` : '转写接口路径不存在（404），请确认地址为 /v1/audio/transcriptions', { status: 502, code: 'ASR_NOT_FOUND' });
      }
      throw new AsrError(detail ? `转写服务返回异常（HTTP ${response.status}）：${detail}` : `转写服务返回异常（HTTP ${response.status}）`, { status: response.status >= 500 ? 502 : 422, code: 'ASR_UPSTREAM' });
    }
    let payload = null;
    try { payload = JSON.parse(text); } catch { payload = { text }; }
    const rawText = payload?.text ?? payload?.transcript ?? (typeof payload === 'string' ? payload : '');
    const normalized = normalizeTranscript(rawText, maxChars);
    if (!allowEmpty && !normalized.transcript) {
      throw new AsrError('转写接口返回空文本，请确认录音清晰且包含人声，或手动输入原话', { status: 422, code: 'ASR_UPSTREAM' });
    }
    return {
      transcript: normalized.transcript,
      truncated: normalized.truncated,
      language: String(payload?.language || lang || 'auto'),
      engine: 'openai-whisper',
      model,
      latencyMs: Date.now() - startedAt,
    };
  } finally {
    clearTimeout(timer);
  }
}

export async function transcribeAudio(config = {}, { wavBuffer, filename = 'reference.wav', language, timeoutMs, fetchImpl = fetch, execFileImpl = defaultExecFile, detectCliImpl = detectLocalAsrCli, maxChars = ASR_TRANSCRIPT_MAX_CHARS } = {}) {
  validateAsrConfig(config);
  if (!Buffer.isBuffer(wavBuffer) || !wavBuffer.length) {
    throw new AsrError('待转写音频为空', { status: 400, code: 'REFERENCE_FILE_REQUIRED' });
  }
  const provider = String(config.asrProvider || 'auto');
  const lang = String(language ?? config.asrLanguage ?? 'zh').trim() || 'zh';
  const effectiveTimeout = resolveAsrTimeout(config, timeoutMs);

  if (provider === 'breeze') {
    return transcribeViaBreeze(config, { wavBuffer, language: lang, timeoutMs: effectiveTimeout, fetchImpl, maxChars });
  }
  if (provider === 'local-cli') {
    return transcribeViaLocalCli(config, { wavBuffer, language: lang, timeoutMs: effectiveTimeout, execFileImpl, detectCliImpl, maxChars });
  }
  if (provider === 'openai-whisper') {
    return transcribeViaOpenAiHttp(config, { wavBuffer, filename, language: lang, timeoutMs: effectiveTimeout, fetchImpl, maxChars });
  }
  // auto：纯本地级联（Breeze MLX-Whisper → 本机 Whisper CLI），绝不偷偷发往云端。
  let breezeReason = '';
  try {
    return await transcribeViaBreeze(config, { wavBuffer, language: lang, timeoutMs: effectiveTimeout, fetchImpl, maxChars });
  } catch (error) {
    if (error?.code !== 'ASR_UNAVAILABLE') throw error;
    breezeReason = error.message;
  }
  const cli = detectCliImpl();
  if (cli) {
    return transcribeViaLocalCli(config, { wavBuffer, language: lang, timeoutMs: effectiveTimeout, execFileImpl, detectCliImpl, maxChars });
  }
  throw new AsrError(
    `本机未检测到可用自动转写服务（${breezeReason || 'Breeze 未启动或未安装 mlx-whisper'}，且未找到 mlx_whisper / whisper 命令）。可在设置页配置 OpenAI 兼容转写接口，或安装 mlx-whisper 后重试。`,
    { status: 503, code: 'ASR_UNAVAILABLE' },
  );
}

// 设置页「测试转写服务」：本地校验失败抛 400 ASR_CONFIG_INVALID；连通检测结果始终返回 { ok, latencyMs, code, message, engine, model }。
export async function testAsrConnection(config = {}, { fetchImpl = fetch, execFileImpl = defaultExecFile, detectCliImpl = detectLocalAsrCli } = {}) {
  validateAsrConfig(config);
  const provider = String(config.asrProvider || 'auto');
  const startedAt = Date.now();

  const probeBreeze = async () => {
    const { endpoint } = breezeSettings(config);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 8_000);
    try {
      const response = await fetchImpl(`${endpoint}/health`, { method: 'GET', signal: controller.signal });
      const latencyMs = Date.now() - startedAt;
      if (!response.ok) return { ok: false, latencyMs, code: 'ASR_UNAVAILABLE', message: `Breeze 服务返回 HTTP ${response.status}` };
      const payload = await response.json().catch(() => ({}));
      if (payload?.asr_available) {
        return {
          ok: true,
          latencyMs,
          code: null,
          engine: 'breeze-mlx-whisper',
          model: String(payload.asr_model || config.asrModel || ASR_DEFAULT_MODEL),
          message: `本机 Breeze MLX-Whisper 就绪（${payload.asr_model || config.asrModel || ASR_DEFAULT_MODEL}）`,
        };
      }
      return {
        ok: false,
        latencyMs,
        code: 'ASR_UNAVAILABLE',
        message: 'Breeze 服务在线，但尚未安装 mlx-whisper（在 breeze/.venv 中安装 mlx-whisper 后重启即可启用）',
      };
    } catch {
      return { ok: false, latencyMs: Date.now() - startedAt, code: 'ASR_UNAVAILABLE', message: `无法连接本机 Breeze 服务（${endpoint}）` };
    } finally {
      clearTimeout(timer);
    }
  };

  const probeCli = async () => {
    const cli = detectCliImpl();
    if (!cli) {
      return {
        ok: false,
        latencyMs: Date.now() - startedAt,
        code: 'ASR_UNAVAILABLE',
        message: '本机未检测到 mlx_whisper、whisper-cli 或 whisper 命令',
      };
    }
    try {
      await execFileImpl(cli.binPath, ['--help'], { timeout: 8_000 });
      return {
        ok: true,
        latencyMs: Date.now() - startedAt,
        code: null,
        engine: `local-cli:${cli.tool}`,
        model: String(config.asrModel || (cli.tool === 'mlx_whisper' ? ASR_DEFAULT_MODEL : 'default')),
        message: `检测到本机命令 ${cli.tool}（${cli.binPath}）`,
      };
    } catch (error) {
      return {
        ok: false,
        latencyMs: Date.now() - startedAt,
        code: 'ASR_UPSTREAM',
        message: `检测到 ${cli.binPath}，但无法正常运行：${truncateMsg(error?.stderr || error?.message)}`,
      };
    }
  };

  if (provider === 'breeze') return probeBreeze();
  if (provider === 'local-cli') return probeCli();
  if (provider === 'auto') {
    const breezeResult = await probeBreeze();
    if (breezeResult.ok) return breezeResult;
    const cliResult = await probeCli();
    if (cliResult.ok) return cliResult;
    return {
      ok: false,
      latencyMs: Date.now() - startedAt,
      code: 'ASR_UNAVAILABLE',
      message: `${breezeResult.message}；且本机未检测到 mlx_whisper / whisper 命令`,
    };
  }

  // openai-whisper：发送 0.5 秒 16kHz 静音 WAV 验证 URL、鉴权、模型名与 multipart 上传全链路
  const probeTimeout = Math.min(resolveAsrTimeout(config), 30_000);
  try {
    const outcome = await transcribeViaOpenAiHttp(config, {
      wavBuffer: createSilentWav(0.5, 16000),
      filename: 'probe.wav',
      language: config.asrLanguage || 'zh',
      timeoutMs: probeTimeout,
      fetchImpl,
      allowEmpty: true,
    });
    return {
      ok: true,
      latencyMs: outcome.latencyMs,
      code: null,
      engine: outcome.engine,
      model: outcome.model,
      message: `转写接口连通正常（模型：${outcome.model}）`,
    };
  } catch (error) {
    return {
      ok: false,
      latencyMs: Date.now() - startedAt,
      code: error?.code || 'ASR_UPSTREAM',
      message: truncateMsg(redactAsrSecret(error?.message || '转写测试失败', config.asrApiKey)),
    };
  }
}
