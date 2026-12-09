// 同步字幕（SRT / LRC / WebVTT）、FFMETADATA 章节元数据与 MP4 烧录字幕时间轴生成。
// 全部为纯函数，输入时间轴（ms）与项目场景树，输出确定性的分发文本与分段序列。

const MIN_CUE_DURATION_MS = 180;
const SPLIT_PUNCTUATION = new Set(['。', '！', '？', '；', '!', '?', ';', '，', ',', '、', '：', ':', '…']);

function clampMs(value) {
  const numeric = Number(value);
  return Number.isFinite(numeric) && numeric > 0 ? Math.round(numeric) : 0;
}

const pad2 = (n) => String(Math.floor(n)).padStart(2, '0');
const pad3 = (n) => String(Math.floor(n)).padStart(3, '0');

export function formatSrtTime(ms) {
  const total = clampMs(ms);
  const hours = Math.floor(total / 3_600_000);
  const minutes = Math.floor((total % 3_600_000) / 60_000);
  const seconds = Math.floor((total % 60_000) / 1000);
  const millis = total % 1000;
  return `${pad2(hours)}:${pad2(minutes)}:${pad2(seconds)},${pad3(millis)}`;
}

export function formatVttTime(ms) {
  return formatSrtTime(ms).replace(',', '.');
}

export function formatLrcTime(ms) {
  // 按厘秒（10ms）四舍五入，避免出现 [00:59.100] 的非法进位。
  const totalCs = Math.round(clampMs(ms) / 10);
  const minutes = Math.floor(totalCs / 6000);
  const seconds = Math.floor((totalCs % 6000) / 100);
  const centis = totalCs % 100;
  return `[${pad2(minutes)}:${pad2(seconds)}.${pad2(centis)}]`;
}

function cleanCueText(text) {
  return String(text || '')
    .replace(/\r\n?/g, '\n')
    .replace(/[ \t]+/g, ' ')
    .replace(/\n+/g, ' ')
    .trim();
}

export function isNarratorLine(line) {
  if (!line) return false;
  const speakerId = String(line.speakerId || '').trim().toLowerCase();
  const speaker = String(line.speaker || '').trim();
  return speakerId === 'narrator' || speaker === '旁白' || speaker === '叙述者';
}

/**
 * 将时间轴中的对白片段（segments）关联回项目场景里的原台词，产出完整字幕条目列表。
 */
export function extractSubtitleCues(project, timeline) {
  const sceneMap = new Map();
  const lineMap = new Map();
  for (const scene of project?.state?.scenes || []) {
    sceneMap.set(scene.id, scene);
    for (const line of scene.lines || []) {
      lineMap.set(`${scene.id}:${line.id}`, line);
      if (!lineMap.has(line.id)) lineMap.set(line.id, line);
    }
  }

  const cues = [];
  for (const segment of timeline?.segments || []) {
    // 时间轴同时含 ambient / sfx / music 轨道；字幕只收录对白/旁白（dialogue）。
    if (segment.type && segment.type !== 'dialogue') continue;
    const line = lineMap.get(`${segment.sceneId}:${segment.lineId}`) || lineMap.get(segment.lineId);
    if (line?.type && line.type !== 'dialogue') continue;
    const text = cleanCueText(line?.text ?? segment.text ?? '');
    if (!text) continue;
    const startMs = clampMs(segment.startMs);
    const rawEnd = clampMs(segment.endMs || (startMs + (Number(segment.durationMs) || 0)));
    const endMs = Math.max(startMs + MIN_CUE_DURATION_MS, rawEnd);
    const scene = sceneMap.get(segment.sceneId);
    const narrator = isNarratorLine(line || segment);
    const speaker = String(line?.speaker || segment.speaker || (narrator ? '旁白' : '')).trim();
    cues.push({
      sceneId: segment.sceneId || '',
      sceneTitle: String(scene?.title || '').trim(),
      lineId: segment.lineId || '',
      speakerId: String(line?.speakerId || segment.speakerId || '').trim(),
      speaker,
      isNarrator: narrator,
      emotion: String(line?.emotion || '').trim(),
      text,
      startMs,
      endMs,
    });
  }

  cues.sort((a, b) => a.startMs - b.startMs || a.endMs - b.endMs);
  return cues;
}

// 视觉宽字符估算（中文/全角记 1，ASCII 记 0.55），让中英混排换行更均衡。
function visualWidth(str) {
  let width = 0;
  for (const ch of str) {
    width += ch.charCodeAt(0) <= 0x7f ? 0.55 : 1;
  }
  return width;
}

/**
 * 将单条文本按视觉宽度优雅折成多行（优先在中文标点或空格处断行）。
 */
export function wrapSubtitleText(text, maxCharsPerLine = 22, maxLines = 2) {
  const clean = cleanCueText(text);
  if (!clean) return [];
  if (visualWidth(clean) <= maxCharsPerLine) return [clean];

  const chars = Array.from(clean);
  const lines = [];
  let start = 0;

  while (start < chars.length && lines.length < maxLines) {
    if (lines.length === maxLines - 1) {
      lines.push(chars.slice(start).join('').trim());
      break;
    }
    let width = 0;
    let end = start;
    let bestBreak = -1;
    while (end < chars.length) {
      const w = chars[end].charCodeAt(0) <= 0x7f ? 0.55 : 1;
      if (width + w > maxCharsPerLine && end > start) break;
      width += w;
      if (SPLIT_PUNCTUATION.has(chars[end]) || chars[end] === ' ') {
        bestBreak = end + 1;
      }
      end += 1;
    }
    if (end >= chars.length) {
      lines.push(chars.slice(start).join('').trim());
      break;
    }
    // 如果在后半段找到自然标点断点，就在标点后断开，避免孤立标点掉到下一行。
    const splitAt = bestBreak > start + Math.floor((end - start) * 0.4) ? bestBreak : end;
    lines.push(chars.slice(start, splitAt).join('').trim());
    start = splitAt;
    while (start < chars.length && chars[start] === ' ') start += 1;
  }
  return lines.filter(Boolean);
}

/**
 * 把超长对白/旁白按中文标点拆成多条时间比例平滑衔接的子字幕，避免单屏文字过多遮挡画面。
 */
export function splitCueForDisplay(cue, { maxCharsPerCue = 40, maxCharsPerLine = 22 } = {}) {
  const clean = cleanCueText(cue?.text);
  if (!clean) return [];
  const startMs = clampMs(cue.startMs);
  const endMs = Math.max(startMs + MIN_CUE_DURATION_MS, clampMs(cue.endMs));
  const totalWidth = visualWidth(clean);

  if (totalWidth <= maxCharsPerCue) {
    return [{
      ...cue,
      text: clean,
      lines: wrapSubtitleText(clean, maxCharsPerLine, 2),
      startMs,
      endMs,
      partIndex: 0,
      partCount: 1,
    }];
  }

  // 先按句子/从句标点切块，再合并到不超过 maxCharsPerCue 的展示块。
  const clauses = [];
  let buf = '';
  for (const ch of Array.from(clean)) {
    buf += ch;
    if (SPLIT_PUNCTUATION.has(ch) && visualWidth(buf) >= Math.max(6, maxCharsPerCue * 0.35)) {
      clauses.push(buf.trim());
      buf = '';
    }
  }
  if (buf.trim()) clauses.push(buf.trim());

  const chunks = [];
  for (const clause of clauses) {
    if (!chunks.length) {
      chunks.push(clause);
    } else if (visualWidth(`${chunks[chunks.length - 1]}${clause}`) <= maxCharsPerCue) {
      chunks[chunks.length - 1] += clause;
    } else {
      chunks.push(clause);
    }
  }

  // 若某个单句无标点且仍超长，按视觉宽度硬切。
  const finalChunks = [];
  for (const chunk of chunks) {
    if (visualWidth(chunk) <= maxCharsPerCue * 1.15) {
      finalChunks.push(chunk);
      continue;
    }
    const chars = Array.from(chunk);
    let piece = '';
    for (const ch of chars) {
      if (piece && visualWidth(piece + ch) > maxCharsPerCue) {
        finalChunks.push(piece);
        piece = ch;
      } else {
        piece += ch;
      }
    }
    if (piece) finalChunks.push(piece);
  }

  const totalDuration = endMs - startMs;
  const weights = finalChunks.map((part) => Math.max(1, visualWidth(part)));
  const totalWeight = weights.reduce((sum, w) => sum + w, 0);
  let cursor = startMs;

  return finalChunks.map((part, index) => {
    const isLast = index === finalChunks.length - 1;
    const share = Math.max(MIN_CUE_DURATION_MS, Math.round((totalDuration * weights[index]) / totalWeight));
    const partEnd = isLast ? endMs : Math.min(endMs - MIN_CUE_DURATION_MS, cursor + share);
    const partStart = cursor;
    const safeEnd = Math.max(partStart + 80, partEnd);
    cursor = safeEnd;
    return {
      ...cue,
      text: part,
      lines: wrapSubtitleText(part, maxCharsPerLine, 2),
      startMs: partStart,
      endMs: safeEnd,
      partIndex: index,
      partCount: finalChunks.length,
    };
  });
}

function formatSpeakerPrefix(cue, { includeSpeaker = true, includeNarratorPrefix = false } = {}) {
  if (!includeSpeaker || !cue?.speaker) return '';
  if (cue.isNarrator && !includeNarratorPrefix) return '';
  return `${cue.speaker}：`;
}

export function buildSrt(cues, { includeSpeaker = true, includeNarratorPrefix = false, splitLongCues = true, maxCharsPerCue = 40, maxCharsPerLine = 22 } = {}) {
  const expanded = splitLongCues
    ? (cues || []).flatMap((cue) => splitCueForDisplay(cue, { maxCharsPerCue, maxCharsPerLine }))
    : (cues || []).map((cue) => ({ ...cue, lines: wrapSubtitleText(cue.text, maxCharsPerLine, 2), partIndex: 0 }));

  const blocks = [];
  expanded.forEach((item, index) => {
    const prefix = item.partIndex === 0 ? formatSpeakerPrefix(item, { includeSpeaker, includeNarratorPrefix }) : '';
    const wrapped = prefix
      ? wrapSubtitleText(`${prefix}${item.text}`, maxCharsPerLine, 2)
      : (item.lines?.length ? item.lines : [cleanCueText(item.text)]);
    if (!wrapped.length) return;
    blocks.push(`${index + 1}\n${formatSrtTime(item.startMs)} --> ${formatSrtTime(item.endMs)}\n${wrapped.join('\n')}`);
  });
  return blocks.length ? `${blocks.join('\n\n')}\n` : '';
}

export function buildVtt(cues, options = {}) {
  const expanded = options.splitLongCues !== false
    ? (cues || []).flatMap((cue) => splitCueForDisplay(cue, {
      maxCharsPerCue: options.maxCharsPerCue || 40,
      maxCharsPerLine: options.maxCharsPerLine || 22,
    }))
    : (cues || []).map((cue) => ({ ...cue, lines: wrapSubtitleText(cue.text, options.maxCharsPerLine || 22, 2), partIndex: 0 }));

  const blocks = ['WEBVTT'];
  expanded.forEach((item) => {
    const prefix = item.partIndex === 0 ? formatSpeakerPrefix(item, options) : '';
    const wrapped = prefix
      ? wrapSubtitleText(`${prefix}${item.text}`, options.maxCharsPerLine || 22, 2)
      : (item.lines?.length ? item.lines : [cleanCueText(item.text)]);
    if (!wrapped.length) return;
    blocks.push(`${formatVttTime(item.startMs)} --> ${formatVttTime(item.endMs)}\n${wrapped.join('\n')}`);
  });
  return `${blocks.join('\n\n')}\n`;
}

export function buildLrc(cues, { title = '', artist = '', album = '', includeSpeaker = true, includeNarratorPrefix = false } = {}) {
  const lines = [];
  if (title) lines.push(`[ti:${cleanCueText(title)}]`);
  if (artist) lines.push(`[ar:${cleanCueText(artist)}]`);
  if (album) lines.push(`[al:${cleanCueText(album)}]`);
  lines.push('[by:声场 AI 广播剧工作台]');
  for (const cue of cues || []) {
    const text = cleanCueText(cue.text);
    if (!text) continue;
    const prefix = formatSpeakerPrefix(cue, { includeSpeaker, includeNarratorPrefix });
    lines.push(`${formatLrcTime(cue.startMs)}${prefix}${text}`);
  }
  return `${lines.join('\n')}\n`;
}

function escapeFfmetadata(value) {
  return String(value ?? '')
    .replace(/\\/g, '\\\\')
    .replace(/=/g, '\\=')
    .replace(/;/g, '\\;')
    .replace(/#/g, '\\#')
    .replace(/\r?\n/g, ' ');
}

/**
 * 构建 FFmpeg FFMETADATA1 文件文本（用于 M4B 章节标记与全局书目元信息）。
 */
export function buildFfmetadata({ title = '', artist = '', album = '', genre = '', comment = '由声场 AI 广播剧工作台制作', chapters = [] } = {}) {
  const out = [';FFMETADATA1'];
  if (title) out.push(`title=${escapeFfmetadata(title)}`);
  if (artist) {
    out.push(`artist=${escapeFfmetadata(artist)}`);
    out.push(`album_artist=${escapeFfmetadata(artist)}`);
  }
  if (album) out.push(`album=${escapeFfmetadata(album)}`);
  if (genre) out.push(`genre=${escapeFfmetadata(genre)}`);
  if (comment) out.push(`comment=${escapeFfmetadata(comment)}`);

  for (let i = 0; i < (chapters || []).length; i += 1) {
    const ch = chapters[i];
    const startMs = clampMs(ch.startMs);
    const endMs = Math.max(startMs + 100, clampMs(ch.endMs));
    const chTitle = String(ch.title || `第 ${i + 1} 场`).trim();
    out.push('');
    out.push('[CHAPTER]');
    out.push('TIMEBASE=1/1000');
    out.push(`START=${startMs}`);
    out.push(`END=${endMs}`);
    out.push(`title=${escapeFfmetadata(chTitle)}`);
  }
  return `${out.join('\n')}\n`;
}

/**
 * 生成供 MP4 烧录字幕 overlay concat 使用的严格无重叠、顺序覆盖 [0, totalDurationMs] 的时间片列表。
 * 若两条对白存在抢白叠音，则在后一条开始时平滑切换为新说话人字幕。
 */
export function buildVideoSubtitleTimeline(cues, totalDurationMs, { includeSpeaker = true, maxCharsPerCue = 40, maxCharsPerLine = 22 } = {}) {
  const total = Math.max(200, clampMs(totalDurationMs));
  const expanded = (cues || [])
    .flatMap((cue) => splitCueForDisplay(cue, { maxCharsPerCue, maxCharsPerLine }))
    .filter((item) => item.startMs < total)
    .sort((a, b) => a.startMs - b.startMs || a.endMs - b.endMs);

  const slots = [];
  let cursor = 0;
  let cardId = 0;

  for (let i = 0; i < expanded.length; i += 1) {
    const item = expanded[i];
    const nextStart = i + 1 < expanded.length ? expanded[i + 1].startMs : total;
    const startMs = Math.max(cursor, clampMs(item.startMs));
    const naturalEnd = Math.min(total, clampMs(item.endMs));
    // 若与下一句存在抢白重叠，优先在下一句开声处切换字幕（保留至少 80ms 可见）。
    const endMs = nextStart > startMs + 80 ? Math.min(naturalEnd, nextStart) : naturalEnd;
    if (endMs <= startMs) continue;

    if (startMs > cursor) {
      slots.push({ kind: 'blank', startMs: cursor, endMs: startMs, durationMs: startMs - cursor });
    }
    const showSpeaker = includeSpeaker && item.speaker && !item.isNarrator;
    slots.push({
      kind: 'cue',
      cardId: cardId++,
      startMs,
      endMs,
      durationMs: endMs - startMs,
      speaker: showSpeaker ? item.speaker : (includeSpeaker && item.isNarrator ? '旁白' : ''),
      isNarrator: Boolean(item.isNarrator),
      lines: item.lines?.length ? item.lines : wrapSubtitleText(item.text, maxCharsPerLine, 2),
      sceneTitle: item.sceneTitle || '',
    });
    cursor = endMs;
  }

  if (cursor < total) {
    slots.push({ kind: 'blank', startMs: cursor, endMs: total, durationMs: total - cursor });
  }
  return slots;
}
