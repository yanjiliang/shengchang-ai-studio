import assert from 'node:assert/strict';
import http from 'node:http';
import { after, before, describe, test } from 'node:test';
import { publicConfig, sanitizeConfig } from './config-store.js';
import { synthesize, testTtsConnection, ttsRequiresApiKey, validateProviderConfig } from './model-adapters.js';
import { presetVoicesFor } from './one-click.js';
import { applyTtsUpdate, effectiveTtsEndpoint, TTS_PROVIDER_IDS } from './tts-providers.js';

const FAKE_WAV = Buffer.concat([Buffer.from('RIFF\x24\x00\x00\x00WAVEfmt '), Buffer.alloc(64, 0x42)]);
const FAKE_MP3 = Buffer.alloc(128, 0x33);

describe('路线 4：多语音引擎适配（Fish Audio / CosyVoice / IndexTTS / OpenAI TTS / Custom Form）', () => {
  let server;
  let origin;
  let lastReq = null;

  before(async () => {
    server = http.createServer(async (req, res) => {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const raw = Buffer.concat(chunks);
      lastReq = {
        url: req.url,
        method: req.method,
        headers: req.headers,
        text: raw.toString('utf8'),
      };
      if (req.url === '/fish/v1/tts') {
        res.writeHead(200, { 'Content-Type': 'audio/mpeg' });
        return res.end(FAKE_MP3);
      }
      if (req.url === '/cosy/inference_sft' || req.url === '/cosy/inference_instruct2') {
        // 真实 CosyVoice FastAPI 常返回 application/octet-stream
        res.writeHead(200, { 'Content-Type': 'application/octet-stream' });
        return res.end(FAKE_WAV);
      }
      if (req.url === '/cosy/tts' || req.url === '/indextts/tts' || req.url === '/custom/form') {
        res.writeHead(200, { 'Content-Type': 'audio/wav' });
        return res.end(FAKE_WAV);
      }
      if (req.url === '/openai/v1/audio/speech') {
        res.writeHead(200, { 'Content-Type': 'audio/mpeg' });
        return res.end(FAKE_MP3);
      }
      if (req.url === '/auth-fail') {
        res.writeHead(401, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ error: { message: 'invalid token Bearer fish-secret-999999' } }));
      }
      res.writeHead(404, { 'Content-Type': 'text/plain' });
      return res.end('not found');
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    origin = `http://127.0.0.1:${server.address().port}`;
  });
  after(() => server.close());

  test('Fish Audio：发送 reference_id、prosody.speed、model 请求头与 Bearer 凭证', async () => {
    const result = await synthesize(
      {
        provider: 'fish-audio',
        endpoint: `${origin}/fish/v1/tts`,
        accessKey: 'fish-key-123456',
        model: 's1',
        audioFormat: 'mp3',
      },
      { text: '风雪夜归人。', voiceId: '7f92f8afb8ec43bf81429cc1c9199cb1', speed: 1.15 },
    );
    assert.deepEqual(result.buffer, FAKE_MP3);
    assert.equal(result.mime, 'audio/mpeg');
    assert.equal(lastReq.headers.authorization, 'Bearer fish-key-123456');
    assert.equal(lastReq.headers.model, 's1');
    const body = JSON.parse(lastReq.text);
    assert.equal(body.text, '风雪夜归人。');
    assert.equal(body.reference_id, '7f92f8afb8ec43bf81429cc1c9199cb1');
    assert.equal(body.format, 'mp3');
    assert.equal(body.prosody.speed, 1.15);
  });

  test('Fish Audio 与 OpenAI TTS：远程云端要求 API Key，本机 loopback 免 Key', () => {
    assert.equal(ttsRequiresApiKey('fish-audio', 'https://api.fish.audio/v1/tts'), true);
    assert.equal(ttsRequiresApiKey('fish-audio', 'http://127.0.0.1:8080/v1/tts'), false);
    assert.equal(ttsRequiresApiKey('openai-tts', 'https://api.openai.com/v1/audio/speech'), true);
    assert.equal(ttsRequiresApiKey('openai-tts', 'http://localhost:8880/v1/audio/speech'), false);
    assert.equal(ttsRequiresApiKey('cosyvoice', 'http://192.168.1.9:50000/inference_sft'), false);
    assert.equal(ttsRequiresApiKey('indextts', 'http://192.168.1.9:9880/tts'), false);

    assert.throws(
      () => validateProviderConfig({ provider: 'fish-audio', endpoint: 'https://api.fish.audio/v1/tts', accessKey: '' }),
      (err) => err.code === 'TTS_CONFIG_INVALID' && err.field === 'accessKey',
    );
    assert.doesNotThrow(() => validateProviderConfig({ provider: 'fish-audio', endpoint: 'http://127.0.0.1:8080/v1/tts', accessKey: '' }));
    assert.doesNotThrow(() => validateProviderConfig({ provider: 'cosyvoice', endpoint: 'http://127.0.0.1:50000/inference_sft', accessKey: '' }));
    assert.doesNotThrow(() => validateProviderConfig({ provider: 'indextts', endpoint: 'http://127.0.0.1:9880/tts', accessKey: '' }));
  });

  test('CosyVoice：官方 FastAPI /inference_instruct2 自动走 multipart 表单并接收 octet-stream 音频', async () => {
    const result = await synthesize(
      { provider: 'cosyvoice', endpoint: `${origin}/cosy/inference_instruct2`, audioFormat: 'wav' },
      { text: '谁在门外？', voiceId: '沉稳男声', emotion: '警惕', emotionScale: 0.7, speed: 0.9, subtext: '门外脚步停在檐下' },
    );
    assert.deepEqual(result.buffer, FAKE_WAV);
    assert.equal(result.mime, 'audio/wav');
    assert.match(lastReq.headers['content-type'], /^multipart\/form-data;/i);
    assert.match(lastReq.text, /name="tts_text"[\s\S]*谁在门外？/);
    assert.match(lastReq.text, /name="spk_id"[\s\S]*沉稳男声/);
    assert.match(lastReq.text, /name="instruct_text"[\s\S]*警惕/);
  });

  test('CosyVoice：JSON 包装路径 /tts 自动发 JSON（含 speaker/spk_id/instruct）', async () => {
    const result = await synthesize(
      { provider: 'cosyvoice', endpoint: `${origin}/cosy/tts`, model: 'cosyvoice2-0.5b', audioFormat: 'wav' },
      { text: '请坐。', voiceId: '旁白', emotion: '平静', emotionScale: 0.3, speed: 1 },
    );
    assert.deepEqual(result.buffer, FAKE_WAV);
    assert.match(lastReq.headers['content-type'], /application\/json/i);
    const body = JSON.parse(lastReq.text);
    assert.equal(body.text, '请坐。');
    assert.equal(body.speaker, '旁白');
    assert.equal(body.spk_id, '旁白');
    assert.equal(body.model, 'cosyvoice2-0.5b');
  });

  test('IndexTTS：发送 character / emo_alpha / instruction；emotionOff 时 emo_alpha 归零', async () => {
    const res1 = await synthesize(
      { provider: 'indextts', endpoint: `${origin}/indextts/tts`, model: 'indextts-2', audioFormat: 'wav' },
      { text: '此剑绝不可拔！', voiceId: 'sword_master', emotion: '愤怒', emotionScale: 0.85, speed: 1.1, seed: 77 },
    );
    assert.deepEqual(res1.buffer, FAKE_WAV);
    const body1 = JSON.parse(lastReq.text);
    assert.equal(body1.character, 'sword_master');
    assert.equal(body1.emo_alpha, 0.85);
    assert.equal(body1.emotion, '愤怒');
    assert.equal(body1.seed, 77);
    assert.match(body1.instruction, /愤怒/);

    await synthesize(
      { provider: 'indextts', endpoint: `${origin}/indextts/tts`, audioFormat: 'wav' },
      { text: '平稳读完。', voiceId: 'sword_master', emotion: '愤怒', emotionScale: 0.85, emotionOff: true, speed: 1 },
    );
    const body2 = JSON.parse(lastReq.text);
    assert.equal(body2.emo_alpha, 0);
    assert.equal(body2.emotion, '');
  });

  test('OpenAI 兼容 TTS：发送 model / input / voice / response_format / speed / instructions', async () => {
    const result = await synthesize(
      { provider: 'openai-tts', endpoint: `${origin}/openai/v1/audio/speech`, accessKey: 'sk-test-1234', model: 'gpt-4o-mini-tts', audioFormat: 'mp3' },
      { text: '夜深了。', voiceId: 'nova', emotion: '悲伤', emotionScale: 0.6, speed: 0.9 },
    );
    assert.deepEqual(result.buffer, FAKE_MP3);
    assert.equal(lastReq.headers.authorization, 'Bearer sk-test-1234');
    const body = JSON.parse(lastReq.text);
    assert.equal(body.model, 'gpt-4o-mini-tts');
    assert.equal(body.input, '夜深了。');
    assert.equal(body.voice, 'nova');
    assert.equal(body.response_format, 'mp3');
    assert.equal(body.speed, 0.9);
    assert.match(body.instructions, /悲伤/);
  });

  test('Custom HTTP：支持 application/x-www-form-urlencoded 自动表单编码与 {{audioFormat}}', async () => {
    const result = await synthesize(
      {
        provider: 'custom',
        endpoint: `${origin}/custom/form`,
        audioFormat: 'wav',
        customHeaders: '{"Content-Type":"application/x-www-form-urlencoded"}',
        customBodyTemplate: '{"tts_text":"{{text}}","spk_id":"{{voiceId}}","fmt":"{{audioFormat}}"}',
      },
      { text: '表单测试', voiceId: 'spk_01', speed: 1 },
    );
    assert.deepEqual(result.buffer, FAKE_WAV);
    const params = new URLSearchParams(lastReq.text);
    assert.equal(params.get('tts_text'), '表单测试');
    assert.equal(params.get('spk_id'), 'spk_01');
    assert.equal(params.get('fmt'), 'wav');
  });

  test('testTtsConnection：demo 离线试听、成功返回 previewUrl、401 脱敏 TTS_AUTH、缺 testVoiceId 报 400', async () => {
    const demo = await testTtsConnection({ provider: 'demo' });
    assert.equal(demo.ok, true);
    assert.match(demo.previewUrl, /^data:audio\/wav;base64,/);

    const ok = await testTtsConnection(
      { provider: 'fish-audio', endpoint: `${origin}/fish/v1/tts`, accessKey: 'fish-ok-key', model: 's1', audioFormat: 'mp3' },
      { voiceId: 'ref-001' },
    );
    assert.equal(ok.ok, true);
    assert.equal(ok.code, null);
    assert.match(ok.previewUrl, /^data:audio\/mpeg;base64,/);

    await assert.rejects(
      testTtsConnection({ provider: 'fish-audio', endpoint: `${origin}/fish/v1/tts`, accessKey: 'fish-ok-key' }),
      (err) => err.code === 'TTS_CONFIG_INVALID' && err.field === 'testVoiceId',
    );

    const authFail = await testTtsConnection(
      { provider: 'fish-audio', endpoint: `${origin}/auth-fail`, accessKey: 'fish-secret-999999' },
      { voiceId: 'ref-001' },
    );
    assert.equal(authFail.ok, false);
    assert.equal(authFail.code, 'TTS_AUTH');
    assert.ok(!authFail.message.includes('fish-secret-999999'), '错误文案绝不能泄露明文 Key');

    const notFound = await testTtsConnection(
      { provider: 'openai-tts', endpoint: `${origin}/missing`, accessKey: 'sk-123' },
      { voiceId: 'alloy' },
    );
    assert.equal(notFound.ok, false);
    assert.equal(notFound.code, 'TTS_NOT_FOUND');
  });

  test('多引擎分槽存储隔离与 presetVoicesFor 安全保护', () => {
    for (const id of ['fish-audio', 'cosyvoice', 'indextts', 'openai-tts']) {
      assert.ok(TTS_PROVIDER_IDS.includes(id));
      assert.equal(presetVoicesFor(id), null, `${id} 不应回退填入 demo 假音色`);
    }
    const base = sanitizeConfig({ provider: 'fish-audio', endpoint: 'https://api.fish.audio/v1/tts', accessKey: 'fish-secret-1111' });
    const pub = publicConfig(base);
    assert.equal(pub.accessKey, '');
    assert.equal(pub.ttsProviders['fish-audio'].hasKey, true);
    assert.equal(pub.ttsProviders['fish-audio'].secretHint, '···111');
    assert.equal(effectiveTtsEndpoint('fish-audio', ''), 'https://api.fish.audio/v1/tts');

    // 切到 cosyvoice 保存后，fish-audio 槽的 Key 原封不动保留
    const toCosy = applyTtsUpdate(base, { provider: 'cosyvoice', endpoint: 'http://127.0.0.1:50000/inference_sft' }, { currentPublic: pub });
    assert.equal(toCosy.provider, 'cosyvoice');
    assert.equal(toCosy.ttsProviders['fish-audio'].accessKey, 'fish-secret-1111');
    assert.equal(toCosy.ttsProviders.cosyvoice.accessKey, '');
  });
});
