import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';
import {
  asrRequiresApiKey,
  createSilentWav,
  normalizeTranscript,
  testAsrConnection,
  transcodeForAsr,
  transcribeAudio,
  validateAsrConfig,
} from './asr-client.js';

describe('路线 4：参考音自动转写（ASR）客户端', () => {
  let server;
  let origin;
  let lastReq = null;
  let breezeAsrAvailable = true;

  before(async () => {
    server = http.createServer(async (req, res) => {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const raw = Buffer.concat(chunks);
      lastReq = { url: req.url, method: req.method, headers: req.headers, text: raw.toString('utf8'), bytes: raw.length };

      if (req.url === '/health') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ ok: true, asr_available: breezeAsrAvailable, asr_model: 'mlx-community/whisper-large-v3-turbo' }));
      }
      if (req.url === '/transcribe') {
        if (!breezeAsrAvailable) {
          res.writeHead(501, { 'Content-Type': 'text/plain' });
          return res.end('MLX-Whisper not installed');
        }
        const body = JSON.parse(raw.toString('utf8'));
        assert.ok(body.wav_base64 && body.wav_base64.length > 20);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ ok: true, text: '风起 青萍之末。\n山雨欲来。', language: body.language || 'zh', model: 'mlx-community/whisper-large-v3-turbo', engine: 'breeze-mlx-whisper' }));
      }
      if (req.url === '/v1/audio/transcriptions') {
        if (req.headers.authorization === 'Bearer bad-secret-key-888') {
          res.writeHead(401, { 'Content-Type': 'application/json' });
          return res.end(JSON.stringify({ error: { message: 'invalid key bad-secret-key-888' } }));
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ text: '  这是一句 自动转写 原话。  ' }));
      }
      if (req.url === '/v1/audio/empty') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ text: '   ' }));
      }
      res.writeHead(404, { 'Content-Type': 'text/plain' });
      return res.end('not found');
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    origin = `http://127.0.0.1:${server.address().port}`;
  });
  after(() => server.close());

  test('normalizeTranscript：合并多行、清理中文词间多余空格并截断至 500 字', () => {
    assert.deepEqual(normalizeTranscript('风起 青萍之末。\n\n山雨 欲来。'), {
      transcript: '风起青萍之末。山雨欲来。',
      truncated: false,
    });
    const long = '声'.repeat(520);
    const out = normalizeTranscript(long, 500);
    assert.equal(Array.from(out.transcript).length, 500);
    assert.equal(out.truncated, true);
  });

  test('validateAsrConfig 与 asrRequiresApiKey：云端要求 Key，本机回环免 Key', () => {
    assert.equal(asrRequiresApiKey('https://api.openai.com/v1/audio/transcriptions'), true);
    assert.equal(asrRequiresApiKey('https://api.siliconflow.cn/v1/audio/transcriptions'), true);
    assert.equal(asrRequiresApiKey('http://127.0.0.1:8000/v1/audio/transcriptions'), false);
    assert.throws(
      () => validateAsrConfig({ asrProvider: 'openai-whisper', asrEndpoint: '' }),
      (err) => err.code === 'ASR_CONFIG_INVALID' && err.field === 'asrEndpoint',
    );
    assert.throws(
      () => validateAsrConfig({ asrProvider: 'openai-whisper', asrEndpoint: 'https://api.openai.com/v1/audio/transcriptions', asrApiKey: '' }),
      (err) => err.code === 'ASR_CONFIG_INVALID' && err.field === 'asrApiKey',
    );
    assert.doesNotThrow(() => validateAsrConfig({ asrProvider: 'openai-whisper', asrEndpoint: 'http://127.0.0.1:8000/v1/audio/transcriptions', asrApiKey: '' }));
  });

  test('Breeze MLX-Whisper 模式：调用 /transcribe 并规范化返回文本', async () => {
    breezeAsrAvailable = true;
    const wav = createSilentWav(1, 16000);
    const out = await transcribeAudio(
      { asrProvider: 'breeze', breezeEndpoint: origin, asrLanguage: 'zh' },
      { wavBuffer: wav },
    );
    assert.equal(out.transcript, '风起青萍之末。山雨欲来。');
    assert.equal(out.engine, 'breeze-mlx-whisper');
    assert.equal(out.language, 'zh');
  });

  test('OpenAI 兼容模式：multipart 上传、401 脱敏 ASR_AUTH、404 ASR_NOT_FOUND、空文本 422', async () => {
    const wav = createSilentWav(1, 16000);
    const ok = await transcribeAudio(
      { asrProvider: 'openai-whisper', asrEndpoint: `${origin}/v1/audio/transcriptions`, asrApiKey: 'sk-ok-1234', asrModel: 'whisper-1', asrLanguage: 'zh' },
      { wavBuffer: wav, filename: 'sample.wav' },
    );
    assert.equal(ok.transcript, '这是一句自动转写原话。');
    assert.equal(ok.engine, 'openai-whisper');
    assert.equal(lastReq.headers.authorization, 'Bearer sk-ok-1234');
    assert.match(lastReq.headers['content-type'], /^multipart\/form-data;/i);

    await assert.rejects(
      transcribeAudio(
        { asrProvider: 'openai-whisper', asrEndpoint: `${origin}/v1/audio/transcriptions`, asrApiKey: 'bad-secret-key-888' },
        { wavBuffer: wav },
      ),
      (err) => err.code === 'ASR_AUTH' && !err.message.includes('bad-secret-key-888'),
    );

    await assert.rejects(
      transcribeAudio(
        { asrProvider: 'openai-whisper', asrEndpoint: `${origin}/missing` },
        { wavBuffer: wav },
      ),
      (err) => err.code === 'ASR_NOT_FOUND',
    );

    await assert.rejects(
      transcribeAudio(
        { asrProvider: 'openai-whisper', asrEndpoint: `${origin}/v1/audio/empty` },
        { wavBuffer: wav },
      ),
      (err) => err.code === 'ASR_UPSTREAM' && err.status === 422,
    );
  });

  test('local-cli 模式与 auto 级联回退：Breeze 不可用时自动切本机 CLI，绝不外发网络', async () => {
    breezeAsrAvailable = false;
    const wav = createSilentWav(1, 16000);
    let capturedArgs = null;
    const mockExec = async (_bin, args) => {
      capturedArgs = args;
      const outDirIdx = args.indexOf('--output_dir');
      const outDir = args[outDirIdx + 1];
      await writeFile(path.join(outDir, 'input.txt'), '本地命令行识别成功。\n', 'utf8');
      return { stdout: '', stderr: '' };
    };
    const out = await transcribeAudio(
      { asrProvider: 'auto', breezeEndpoint: origin, asrModel: 'mlx-community/whisper-large-v3-turbo', asrLanguage: 'zh' },
      {
        wavBuffer: wav,
        detectCliImpl: () => ({ tool: 'whisper', binPath: '/mock/whisper' }),
        execFileImpl: mockExec,
      },
    );
    assert.equal(out.transcript, '本地命令行识别成功。');
    assert.equal(out.engine, 'local-cli:whisper');
    assert.ok(!capturedArgs.includes('mlx-community/whisper-large-v3-turbo'), 'openai whisper CLI 不应收到 HuggingFace mlx-community 仓库名');

    // Breeze 和 CLI 都不可用 → 503 ASR_UNAVAILABLE
    await assert.rejects(
      transcribeAudio(
        { asrProvider: 'auto', breezeEndpoint: origin },
        { wavBuffer: wav, detectCliImpl: () => null },
      ),
      (err) => err.status === 503 && err.code === 'ASR_UNAVAILABLE',
    );
  });

  test('testAsrConnection：breeze / local-cli / auto / openai-whisper 探测结果', async () => {
    breezeAsrAvailable = true;
    const b = await testAsrConnection({ asrProvider: 'breeze', breezeEndpoint: origin });
    assert.equal(b.ok, true);
    assert.equal(b.engine, 'breeze-mlx-whisper');

    breezeAsrAvailable = false;
    const autoFallback = await testAsrConnection(
      { asrProvider: 'auto', breezeEndpoint: origin },
      {
        detectCliImpl: () => ({ tool: 'mlx_whisper', binPath: '/mock/mlx_whisper' }),
        execFileImpl: async () => ({ stdout: 'usage: mlx_whisper', stderr: '' }),
      },
    );
    assert.equal(autoFallback.ok, true);
    assert.equal(autoFallback.engine, 'local-cli:mlx_whisper');

    const httpOk = await testAsrConnection({
      asrProvider: 'openai-whisper',
      asrEndpoint: `${origin}/v1/audio/empty`,
      asrModel: 'whisper-1',
    });
    assert.equal(httpOk.ok, true, '静音探测允许空转写文本，只要 200 JSON 即证明连通');
  });

  test('transcodeForAsr：真实 FFmpeg 转 16kHz 单声道 WAV 并拦损坏文件', async () => {
    const src = createSilentWav(2, 24000);
    const out = await transcodeForAsr(src);
    assert.ok(out.wav.subarray(0, 4).equals(Buffer.from('RIFF')));
    assert.ok(out.durationMs >= 1800 && out.durationMs <= 2200, `durationMs=${out.durationMs}`);

    await assert.rejects(
      transcodeForAsr(Buffer.from('not-an-audio-file')),
      (err) => err.code === 'REFERENCE_UNREADABLE',
    );
  });
});
