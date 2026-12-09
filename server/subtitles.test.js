import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import {
  buildFfmetadata,
  buildLrc,
  buildSrt,
  buildVideoSubtitleTimeline,
  buildVtt,
  extractSubtitleCues,
  formatLrcTime,
  formatSrtTime,
  formatVttTime,
  splitCueForDisplay,
  wrapSubtitleText,
} from './subtitles.js';

describe('路线 5：同步字幕（SRT / LRC / WebVTT）与章节元数据', () => {
  test('时间格式化：SRT / VTT / LRC 含厘秒进位边界', () => {
    assert.equal(formatSrtTime(0), '00:00:00,000');
    assert.equal(formatSrtTime(3_723_456), '01:02:03,456');
    assert.equal(formatVttTime(3_723_456), '01:02:03.456');
    assert.equal(formatLrcTime(0), '[00:00.00]');
    assert.equal(formatLrcTime(65_430), '[01:05.43]');
    assert.equal(formatLrcTime(59_999), '[01:00.00]');
  });

  test('extractSubtitleCues：只提取对白/旁白，自动过滤环境/音效/配乐轨道', () => {
    const project = {
      state: {
        scenes: [{
          id: 's1',
          title: '第一章 雨夜客栈',
          lines: [
            { id: 'a1', type: 'ambient', text: '细雨拍窗' },
            { id: 'd1', type: 'dialogue', speakerId: 'narrator', speaker: '旁白', text: '夜色已深。' },
            { id: 'd2', type: 'dialogue', speakerId: 'hero', speaker: '沈青', text: '门外何人？' },
            { id: 'x1', type: 'sfx', text: '木门吱呀推开' },
          ],
        }],
      },
    };
    const timeline = {
      segments: [
        { sceneId: 's1', lineId: 'a1', type: 'ambient', startMs: 0, endMs: 5000 },
        { sceneId: 's1', lineId: 'd1', type: 'dialogue', startMs: 200, endMs: 1800 },
        { sceneId: 's1', lineId: 'x1', type: 'sfx', startMs: 1900, endMs: 2400 },
        { sceneId: 's1', lineId: 'd2', type: 'dialogue', startMs: 2200, endMs: 4100 },
      ],
    };
    const cues = extractSubtitleCues(project, timeline);
    assert.equal(cues.length, 2);
    assert.equal(cues[0].isNarrator, true);
    assert.equal(cues[0].text, '夜色已深。');
    assert.equal(cues[1].isNarrator, false);
    assert.equal(cues[1].speaker, '沈青');
    assert.equal(cues[1].sceneTitle, '第一章 雨夜客栈');
  });

  test('buildSrt / buildVtt / buildLrc：旁白默认省略前缀，角色对白带说话人，支持关闭前缀', () => {
    const cues = [
      { lineId: 'l1', speaker: '旁白', isNarrator: true, text: '风雪渐急。', startMs: 0, endMs: 1500 },
      { lineId: 'l2', speaker: '林夏', isNarrator: false, text: '快进屋暖暖身子！', startMs: 1800, endMs: 3600 },
    ];
    const srt = buildSrt(cues, { includeSpeaker: true });
    assert.match(srt, /^1\n00:00:00,000 --> 00:00:01,500\n风雪渐急。/m);
    assert.match(srt, /2\n00:00:01,800 --> 00:00:03,600\n林夏：快进屋暖暖身子！/);

    const srtNoSpeaker = buildSrt(cues, { includeSpeaker: false });
    assert.ok(!srtNoSpeaker.includes('林夏：'));
    assert.ok(srtNoSpeaker.includes('快进屋暖暖身子！'));

    const vtt = buildVtt(cues, { includeSpeaker: true });
    assert.ok(vtt.startsWith('WEBVTT\n\n'));
    assert.match(vtt, /00:00:01\.800 --> 00:00:03\.600/);

    const lrc = buildLrc(cues, { title: '雪夜', artist: '声场', album: '测试剧', includeSpeaker: true });
    assert.match(lrc, /\[ti:雪夜\]/);
    assert.match(lrc, /\[ar:声场\]/);
    assert.match(lrc, /\[00:00\.00\]风雪渐急。/);
    assert.match(lrc, /\[00:01\.80\]林夏：快进屋暖暖身子！/);
  });

  test('长句自动按标点拆分为时间比例连续的子字幕并优雅折行', () => {
    const longText = '长安城外的雪已经连续下了三天三夜，城门楼上的灯笼在朔风中摇曳不定，守夜的士卒缩着脖子互相搓手取暖。';
    const parts = splitCueForDisplay({ text: longText, startMs: 1000, endMs: 7000, speaker: '旁白', isNarrator: true }, { maxCharsPerCue: 26, maxCharsPerLine: 16 });
    assert.ok(parts.length >= 2, `应拆成多屏，实际 ${parts.length}`);
    assert.equal(parts[0].startMs, 1000);
    assert.equal(parts.at(-1).endMs, 7000);
    for (let i = 1; i < parts.length; i += 1) {
      assert.equal(parts[i].startMs, parts[i - 1].endMs, '子字幕时间应首尾严丝合缝');
    }
    const wrapped = wrapSubtitleText('门外忽起一阵急促马蹄，惊起檐下宿鸟。', 12, 2);
    assert.equal(wrapped.length, 2);
  });

  test('buildFfmetadata：正确转义特殊字符并输出毫秒级 CHAPTER 块', () => {
    const meta = buildFfmetadata({
      title: '山海=奇谭;卷一#测试',
      artist: '声场\\工作室',
      album: '山海奇谭',
      genre: '古风',
      chapters: [
        { title: '第一场 山门', startMs: 0, endMs: 12_340 },
        { title: '第二场 客栈', startMs: 12_340, endMs: 28_000 },
      ],
    });
    assert.ok(meta.startsWith(';FFMETADATA1\n'));
    assert.match(meta, /title=山海\\=奇谭\\;卷一\\#测试/);
    assert.match(meta, /artist=声场\\\\工作室/);
    assert.equal((meta.match(/\[CHAPTER\]/g) || []).length, 2);
    assert.match(meta, /START=12340\nEND=28000\ntitle=第二场 客栈/);
  });

  test('buildVideoSubtitleTimeline：处理静默间隙与抢白叠音，严格无重叠铺满总时长', () => {
    const cues = [
      { lineId: 'l1', speaker: '甲', isNarrator: false, text: '你先听我说完！', startMs: 500, endMs: 2500 },
      // 抢白叠音：在 1900ms 插话打断
      { lineId: 'l2', speaker: '乙', isNarrator: false, text: '我不想听！', startMs: 1900, endMs: 3200 },
    ];
    const slots = buildVideoSubtitleTimeline(cues, 4000, { includeSpeaker: true });
    assert.equal(slots[0].kind, 'blank');
    assert.equal(slots[0].startMs, 0);
    assert.equal(slots[0].endMs, 500);
    assert.equal(slots[1].kind, 'cue');
    assert.equal(slots[1].speaker, '甲');
    assert.equal(slots[1].endMs, 1900, '抢白时在后一句开声处切换字幕，不重叠');
    assert.equal(slots[2].kind, 'cue');
    assert.equal(slots[2].speaker, '乙');
    assert.equal(slots[2].startMs, 1900);
    assert.equal(slots[2].endMs, 3200);
    assert.equal(slots.at(-1).kind, 'blank');
    assert.equal(slots.at(-1).endMs, 4000);
    const total = slots.reduce((sum, s) => sum + s.durationMs, 0);
    assert.equal(total, 4000);
  });
});
