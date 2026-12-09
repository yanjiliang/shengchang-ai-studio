import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, describe, test } from 'node:test';

const scratch = mkdtempSync(path.join(tmpdir(), 'shengchang-drift-test-'));
process.env.HOME = scratch;
process.env.SHENGCHANG_RUNTIME_DIR = path.join(scratch, 'runtime');

const { createProject, getAudioFeature, getProject, updateProject } = await import('./database.js');
const { ensureRuntime, runtimePaths } = await import('./media-store.js');
const {
  DRIFT_METHOD, analyzeAndSaveProjectDrift, extractAudioFeaturesFromFile,
  extractFeaturesFromSamples, scoreSingleTakeDrift, scoreVoiceDrift,
} = await import('./voice-drift.js');

after(() => { rmSync(scratch, { recursive: true, force: true }); });

// 合成含谐波与共振峰包络的周期波形（比纯正弦更贴近人声，能同时体现 F0 与 MFCC 差异）。
function synthVoiceSamples({ f0Hz = 120, formantHz = 700, durationSec = 1.6, sr = 16000 }) {
  const len = Math.floor(durationSec * sr);
  const out = new Float32Array(len);
  const bw = 220;
  for (let i = 0; i < len; i += 1) {
    const t = i / sr;
    let sum = 0;
    for (let h = 1; h <= 14; h += 1) {
      const freq = f0Hz * h;
      if (freq >= sr / 2 - 200) break;
      const diff = (freq - formantHz) / bw;
      const gain = 0.25 / h + 0.85 * Math.exp(-0.5 * diff * diff);
      sum += gain * Math.sin(2 * Math.PI * freq * t + h * 0.3);
    }
    // 首尾留 50ms 静音模拟真实台词包络。
    const env = t < 0.05 || t > durationSec - 0.05 ? 0 : 0.25;
    out[i] = Math.max(-0.95, Math.min(0.95, sum * env));
  }
  return out;
}

function encodeMonoWav(samples, sr = 16000) {
  const dataSize = samples.length * 2;
  const buf = Buffer.alloc(44 + dataSize);
  buf.write('RIFF', 0);
  buf.writeUInt32LE(36 + dataSize, 4);
  buf.write('WAVE', 8);
  buf.write('fmt ', 12);
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20);
  buf.writeUInt16LE(1, 22);
  buf.writeUInt32LE(sr, 24);
  buf.writeUInt32LE(sr * 2, 28);
  buf.writeUInt16LE(2, 32);
  buf.writeUInt16LE(16, 34);
  buf.write('data', 36);
  buf.writeUInt32LE(dataSize, 40);
  for (let i = 0; i < samples.length; i += 1) {
    buf.writeInt16LE(Math.round(Math.max(-1, Math.min(1, samples[i])) * 32767), 44 + i * 2);
  }
  return buf;
}

describe('声学特征提取（extractFeaturesFromSamples）', () => {
  test('准确区分低沉男声与清亮女声的基频与 MFCC', () => {
    const male = extractFeaturesFromSamples(synthVoiceSamples({ f0Hz: 115, formantHz: 650, durationSec: 1.5 }));
    const female = extractFeaturesFromSamples(synthVoiceSamples({ f0Hz: 255, formantHz: 1450, durationSec: 1.5 }));
    assert.equal(male.valid, true);
    assert.equal(female.valid, true);
    assert.ok(male.f0Hz >= 105 && male.f0Hz <= 125, `男声 F0 应接近 115Hz，实际 ${male.f0Hz}`);
    assert.ok(female.f0Hz >= 240 && female.f0Hz <= 270, `女声 F0 应接近 255Hz，实际 ${female.f0Hz}`);
    assert.equal(male.mfccMean.length, 13);
    assert.ok(Math.abs(male.mfccMean[0] - female.mfccMean[0]) > 1.0, '不同共振峰的 MFCC 首维应明显不同');
  });

  test('纯静音或过短音频返回 valid=false', () => {
    const silence = extractFeaturesFromSamples(new Float32Array(16000));
    assert.equal(silence.valid, false);
    const tiny = extractFeaturesFromSamples(synthVoiceSamples({ durationSec: 0.1 }));
    assert.equal(tiny.valid, false);
  });
});

describe('声纹偏离统计模型（scoreVoiceDrift）', () => {
  test('一致音色不标记，换人句标为 drift + nearest_other 并给出典型句', () => {
    const fMaleA = extractFeaturesFromSamples(synthVoiceSamples({ f0Hz: 115, formantHz: 650 }));
    const fMaleB = extractFeaturesFromSamples(synthVoiceSamples({ f0Hz: 120, formantHz: 680 }));
    const fMaleC = extractFeaturesFromSamples(synthVoiceSamples({ f0Hz: 112, formantHz: 630 }));
    const fFemaleA = extractFeaturesFromSamples(synthVoiceSamples({ f0Hz: 255, formantHz: 1450 }));
    const fFemaleB = extractFeaturesFromSamples(synthVoiceSamples({ f0Hz: 262, formantHz: 1500 }));
    const fFemaleC = extractFeaturesFromSamples(synthVoiceSamples({ f0Hz: 248, formantHz: 1400 }));

    const entries = [
      { lineId: 'm1', speakerId: 'hero', voiceId: 'v-hero', audioHash: 'hm1', feature: fMaleA },
      { lineId: 'm2', speakerId: 'hero', voiceId: 'v-hero', audioHash: 'hm2', feature: fMaleB },
      { lineId: 'm3', speakerId: 'hero', voiceId: 'v-hero', audioHash: 'hm3', feature: fMaleC },
      // 这一句标的是 hero，但实际发出了 female 的声音 → 应被抓出！
      { lineId: 'm-bad', speakerId: 'hero', voiceId: 'v-hero', audioHash: 'hbad', feature: fFemaleA },
      { lineId: 'f1', speakerId: 'girl', voiceId: 'v-girl', audioHash: 'hf1', feature: fFemaleA },
      { lineId: 'f2', speakerId: 'girl', voiceId: 'v-girl', audioHash: 'hf2', feature: fFemaleB },
      { lineId: 'f3', speakerId: 'girl', voiceId: 'v-girl', audioHash: 'hf3', feature: fFemaleC },
    ];
    const { results } = scoreVoiceDrift({ entries });
    const bad = results.get('m-bad');
    assert.equal(bad.flagged, true);
    assert.ok(bad.score >= 4.0, `换人句 score 应 >= 4，实际 ${bad.score}`);
    assert.equal(bad.nearestRoleId, 'girl');
    assert.ok(bad.reasons.includes('drift'));
    assert.ok(bad.reasons.includes('nearest_other'));
    assert.ok(['m1', 'm2', 'm3'].includes(bad.typicalLineId), `应指向本角色非偏离典型句，实际 ${bad.typicalLineId}`);
    assert.equal(results.get('m1').flagged, false);
    assert.equal(results.get('f1').flagged, false);
  });

  test('非 Breeze 且同角色不足 3 句时返回 score=null（样本不足）；有参考音锚定时 1 句也可判', () => {
    const fMale = extractFeaturesFromSamples(synthVoiceSamples({ f0Hz: 115, formantHz: 650 }));
    const fFemale = extractFeaturesFromSamples(synthVoiceSamples({ f0Hz: 260, formantHz: 1500 }));
    const withoutRef = scoreVoiceDrift({
      entries: [{ lineId: 'x1', speakerId: 'solo', voiceId: 'v1', audioHash: 'h1', feature: fFemale }],
    });
    assert.equal(withoutRef.results.get('x1').score, null);
    assert.equal(withoutRef.results.get('x1').flagged, false);

    const withRef = scoreVoiceDrift({
      entries: [{ lineId: 'x1', speakerId: 'solo', voiceId: 'v1', audioHash: 'h1', feature: fFemale }],
      references: new Map([['solo', { audioHash: 'ref1', voiceId: 'v1', feature: fMale }]]),
    });
    assert.equal(withRef.results.get('x1').flagged, true);
    assert.ok(withRef.results.get('x1').score >= 4.0);
  });

  test('共用同一 voiceId 的两个角色不会互相误报 nearest_other', () => {
    const fMale = extractFeaturesFromSamples(synthVoiceSamples({ f0Hz: 120, formantHz: 660 }));
    const fMid = extractFeaturesFromSamples(synthVoiceSamples({ f0Hz: 165, formantHz: 950 }));
    const { results } = scoreVoiceDrift({
      entries: [
        { lineId: 'a1', speakerId: 'r1', voiceId: 'same-voice', audioHash: 'ha1', feature: fMale },
        { lineId: 'a2', speakerId: 'r1', voiceId: 'same-voice', audioHash: 'ha2', feature: fMale },
        { lineId: 'a3', speakerId: 'r1', voiceId: 'same-voice', audioHash: 'ha3', feature: fMid },
        { lineId: 'b1', speakerId: 'r2', voiceId: 'same-voice', audioHash: 'hb1', feature: fMid },
        { lineId: 'b2', speakerId: 'r2', voiceId: 'same-voice', audioHash: 'hb2', feature: fMid },
      ],
    });
    assert.equal(results.get('a3').nearestRoleId, null);
  });
});

describe('端到端文件解码、SQLite 特征缓存与单句试听复检', () => {
  test('真实 WAV 文件落盘 → FFmpeg 解码 → 写回 project.voiceDrift 与 audio_features 缓存', async () => {
    await ensureRuntime();
    const writeWav = (name, opts) => {
      const target = path.join(runtimePaths.MEDIA_DIR, name);
      writeFileSync(target, encodeMonoWav(synthVoiceSamples(opts)));
      return `/media/${name}`;
    };
    const refUrl = writeWav('ref-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa.wav', { f0Hz: 118, formantHz: 650, durationSec: 2.0 });
    const l1Url = writeWav('line-m1.wav', { f0Hz: 116, formantHz: 640 });
    const l2Url = writeWav('line-m2.wav', { f0Hz: 122, formantHz: 670 });
    const lBadUrl = writeWav('line-mbad.wav', { f0Hz: 270, formantHz: 1550 });
    const takeGoodUrl = writeWav('take-good.wav', { f0Hz: 119, formantHz: 655 });

    const project = createProject({
      name: '声纹复检端到端',
      state: {
        characters: [{ id: 'narrator', name: '旁白' }],
        voiceReferences: {
          narrator: {
            referenceId: 'ref-id-1',
            audioHash: 'a'.repeat(64),
            audioUrl: refUrl,
            transcript: '测试参考文本。',
            breezeVoiceId: 'narrator-aaaaaaaa',
            source: 'design',
            version: 1,
          },
        },
        scenes: [{
          id: 's1', title: '场一',
          lines: [
            { id: 'l1', type: 'dialogue', speakerId: 'narrator', speaker: '旁白', text: '稳稳的叙述一。', audioUrl: l1Url, audioHash: 'hash-l1' },
            { id: 'l2', type: 'dialogue', speakerId: 'narrator', speaker: '旁白', text: '稳稳的叙述二。', audioUrl: l2Url, audioHash: 'hash-l2' },
            { id: 'l3', type: 'dialogue', speakerId: 'narrator', speaker: '旁白', text: '突然变声的第三句！', audioUrl: lBadUrl, audioHash: 'hash-l3' },
          ],
        }],
      },
    });

    const config = { provider: 'breeze' };
    const outcome = await analyzeAndSaveProjectDrift(project.id, config);
    assert.equal(outcome.checkedLineCount, 3);
    assert.equal(outcome.flaggedLineCount, 1);
    assert.equal(outcome.roles[0].drifted, 1);
    assert.deepEqual(outcome.roles[0].lineIds, ['l3']);

    // 特征已写入 SQLite audio_features 缓存；参考音也补上了 f0Hz。
    const cachedRef = getAudioFeature(`ref:${'a'.repeat(64)}`, DRIFT_METHOD);
    assert.ok(cachedRef?.valid && cachedRef.f0Hz >= 105 && cachedRef.f0Hz <= 130);
    const saved = getProject(project.id);
    assert.ok(Number.isFinite(saved.state.voiceReferences.narrator.f0Hz));
    const l3 = saved.state.scenes[0].lines.find((line) => line.id === 'l3');
    assert.equal(l3.voiceDrift.flagged, true);

    // 浏览器普通保存（trustedAudio=false）不得抹掉服务端写入的 voiceDrift，但保留用户写入的 driftAcknowledgedHash。
    const browserSnapshot = {
      ...saved.state,
      scenes: saved.state.scenes.map((scene) => ({
        ...scene,
        lines: scene.lines.map((line) => line.id === 'l3' ? { ...line, voiceDrift: undefined, driftAcknowledgedHash: 'hash-l3' } : line),
      })),
    };
    const afterBrowserSave = updateProject(project.id, { state: browserSnapshot });
    const l3After = afterBrowserSave.state.scenes[0].lines.find((line) => line.id === 'l3');
    assert.equal(l3After.voiceDrift.flagged, true, 'voiceDrift 归服务端所有，浏览器快照不能覆盖');
    assert.equal(l3After.driftAcknowledgedHash, 'hash-l3', 'driftAcknowledgedHash 归用户所有，必须保留');

    // 单句试听新摇回正常男声 → scoreSingleTakeDrift 返回一致。
    const takeDrift = await scoreSingleTakeDrift({
      projectId: project.id,
      lineId: 'l3',
      takeAudioUrl: takeGoodUrl,
      takeContentHash: 'hash-take-good',
      config,
    });
    assert.ok(takeDrift && Number.isFinite(takeDrift.dOwn));
    assert.equal(takeDrift.flagged, false, '正常男声新试听应判定为和本角色一致');

    // 确认 extractAudioFeaturesFromFile 命中缓存后直接返回。
    const cachedHit = await extractAudioFeaturesFromFile('/non-existent-path.wav', { cacheKey: 'line:hash-l1' });
    assert.equal(cachedHit?.valid, true);
  });
});
