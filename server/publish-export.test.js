import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';

const scratch = mkdtempSync(path.join(tmpdir(), 'shengchang-publish-test-'));
process.env.SHENGCHANG_RUNTIME_DIR = path.join(scratch, 'runtime');

const { ensureRuntime, runtimePaths, saveMedia } = await import('./media-store.js');
const { createGradientPngBuffer, exportProjectM4b, exportProjectVideo } = await import('./publish-export.js');

function makeToneWav(seconds = 1.0, freq = 330, sampleRate = 24000) {
  const samples = Math.floor(seconds * sampleRate);
  const pcm = Buffer.alloc(samples * 2);
  for (let i = 0; i < samples; i += 1) {
    const env = Math.min(1, i / 400, (samples - i) / 400);
    const val = Math.sin((2 * Math.PI * freq * i) / sampleRate) * 0.25 * env;
    pcm.writeInt16LE(Math.round(val * 32767), i * 2);
  }
  const header = Buffer.alloc(44);
  header.write('RIFF', 0);
  header.writeUInt32LE(36 + pcm.length, 4);
  header.write('WAVEfmt ', 8);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(1, 22);
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(sampleRate * 2, 28);
  header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34);
  header.write('data', 36);
  header.writeUInt32LE(pcm.length, 40);
  return Buffer.concat([header, pcm]);
}

function ffprobeJson(filePath) {
  const out = execFileSync('ffprobe', [
    '-v', 'quiet', '-print_format', 'json',
    '-show_chapters', '-show_streams', '-show_format',
    filePath,
  ], { encoding: 'utf8' });
  return JSON.parse(out);
}

describe('路线 5：M4B 章节有声书 + MP4 封面波形字幕视频成片（真实 FFmpeg）', () => {
  let project;

  before(async () => {
    await ensureRuntime();
    const clip1 = await saveMedia('pub-line-1', 'wav', makeToneWav(1.0, 260));
    const clip2 = await saveMedia('pub-line-2', 'wav', makeToneWav(1.1, 380));
    const clip3 = await saveMedia('pub-line-3', 'wav', makeToneWav(0.9, 440));
    project = {
      id: 'proj-publish-01',
      name: '长安风雪夜',
      genre: '古风悬疑',
      state: {
        publishSettings: { coverTheme: 'ink-cyan', author: '声场测试社' },
        scenes: [
          {
            id: 'scene-1',
            number: '01',
            title: '第一场 城门落雪',
            lines: [
              { id: 'l1', type: 'dialogue', speakerId: 'narrator', speaker: '旁白', text: '风雪封城，更鼓三响。', audioUrl: clip1.url },
              { id: 'l2', type: 'dialogue', speakerId: 'shen', speaker: '沈青', text: '来者止步，出示腰牌！', audioUrl: clip2.url },
            ],
          },
          {
            id: 'scene-2',
            number: '02',
            title: '第二场 客栈密谈',
            lines: [
              { id: 'l3', type: 'dialogue', speakerId: 'lin', speaker: '林夏', text: '此信务必今夜送达。', audioUrl: clip3.url },
            ],
          },
        ],
      },
    };
  });

  after(() => {
    rmSync(scratch, { recursive: true, force: true });
  });

  test('纯 Node PNG 降级编码器生成合法 RGB PNG 与正确尺寸', () => {
    const png = createGradientPngBuffer(120, 80, '#12151f', '#090b12');
    assert.ok(png.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])));
    assert.equal(png.readUInt32BE(16), 120);
    assert.equal(png.readUInt32BE(20), 80);
  });

  test('exportProjectM4b：生成真实 .m4b（含 2 个章节、AAC 音频、内置封面）与 .srt / .lrc 伴随字幕', async () => {
    const res = await exportProjectM4b({ project, targetLufs: -16 });
    assert.equal(res.format, 'm4b');
    assert.equal(res.chapterCount, 2);
    assert.ok(res.srtUrl.endsWith('.srt'));
    assert.ok(res.lrcUrl.endsWith('.lrc'));

    const m4bPath = path.join(runtimePaths.EXPORT_DIR, res.name);
    assert.ok(existsSync(m4bPath));
    const probe = ffprobeJson(m4bPath);
    assert.equal(probe.chapters.length, 2);
    assert.deepEqual(probe.chapters.map((c) => c.tags.title), ['第一场 城门落雪', '第二场 客栈密谈']);
    assert.ok(probe.streams.some((s) => s.codec_type === 'audio' && s.codec_name === 'aac'));
    assert.ok(probe.streams.some((s) => s.codec_type === 'video' && s.disposition?.attached_pic === 1));

    const srtPath = path.join(runtimePaths.EXPORT_DIR, decodeURIComponent(path.basename(res.srtUrl)));
    const lrcPath = path.join(runtimePaths.EXPORT_DIR, decodeURIComponent(path.basename(res.lrcUrl)));
    const srt = readFileSync(srtPath, 'utf8');
    const lrc = readFileSync(lrcPath, 'utf8');
    assert.match(srt, /风雪封城，更鼓三响。/);
    assert.match(srt, /沈青：来者止步，出示腰牌！/);
    assert.match(lrc, /林夏：此信务必今夜送达。/);
  });

  test('exportProjectVideo：生成横屏 1280×720 与竖屏 720×1280 MP4（H.264 + AAC + 波形 + 硬烧录/软字幕）', async () => {
    const landscape = await exportProjectVideo({
      project,
      sceneId: 'scene-1',
      aspect: 'landscape',
      coverTheme: 'obsidian-gold',
      burnSubtitles: true,
      showWaveform: true,
      fps: 12,
    });
    assert.equal(landscape.format, 'mp4');
    assert.equal(landscape.aspect, 'landscape');
    assert.equal(landscape.width, 1280);
    assert.equal(landscape.height, 720);
    // 宿主机有 Python Pillow 时启用硬烧录 PNG 字幕轨，无 Pillow 时自动降级仅保留 mov_text 软字幕。
    assert.equal(typeof landscape.burnSubtitles, 'boolean');

    const mp4Path = path.join(runtimePaths.EXPORT_DIR, landscape.name);
    assert.ok(existsSync(mp4Path));
    const probe = ffprobeJson(mp4Path);
    const vStream = probe.streams.find((s) => s.codec_type === 'video');
    const aStream = probe.streams.find((s) => s.codec_type === 'audio');
    const sStream = probe.streams.find((s) => s.codec_type === 'subtitle');
    assert.equal(vStream.codec_name, 'h264');
    assert.equal(vStream.width, 1280);
    assert.equal(vStream.height, 720);
    assert.equal(aStream.codec_name, 'aac');
    assert.equal(sStream.codec_name, 'mov_text');
    assert.ok(Math.abs(Number(probe.format.duration) * 1000 - landscape.durationMs) < 300, '视频时长应与母带对齐');

    const portrait = await exportProjectVideo({
      project,
      sceneId: 'scene-2',
      aspect: 'portrait',
      coverTheme: 'crimson-noir',
      burnSubtitles: true,
      showWaveform: true,
      fps: 12,
    });
    const pProbe = ffprobeJson(path.join(runtimePaths.EXPORT_DIR, portrait.name));
    const pv = pProbe.streams.find((s) => s.codec_type === 'video');
    assert.equal(pv.width, 720);
    assert.equal(pv.height, 1280);
  });
});
