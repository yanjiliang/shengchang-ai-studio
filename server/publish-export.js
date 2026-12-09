// 成品分发与展示（路线 5）：
// 1. 随片生成同步字幕（.srt / .lrc）
// 2. 带场景章节标记与内置封面的 M4B 有声书封装（Apple Books / 喜马拉雅 / 播客标准）
// 3. 封面 + 音频实时波形 + 同步字幕（硬烧录 PNG 轨 + mov_text 软字幕轨）MP4 视频成片
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { deflateSync } from 'node:zlib';
import { coverThemeOf, normalizePublishSettings, videoAspectOf } from '../shared/publish-presets.mjs';
import { ensureRuntime, probeDuration, renderScopedMasterAudio, resolveMediaFilePath, runFfmpeg, runtimePaths } from './media-store.js';
import { buildFfmetadata, buildLrc, buildSrt, buildVideoSubtitleTimeline, extractSubtitleCues } from './subtitles.js';

const SERVER_DIR = path.dirname(fileURLToPath(import.meta.url));
const RENDER_SCRIPT = path.resolve(SERVER_DIR, '..', 'scripts', 'render-video-assets.py');

function runPythonRender(jobJsonPath, timeoutMs = 120_000) {
  return new Promise((resolve, reject) => {
    execFile('python3', [RENDER_SCRIPT, jobJsonPath], { timeout: timeoutMs, maxBuffer: 4 * 1024 * 1024 }, (error, stdout, stderr) => {
      if (error) {
        const detail = String(stderr || error.message || '').trim().slice(0, 400);
        return reject(new Error(detail || 'Python 视觉渲染脚本执行失败'));
      }
      resolve({ stdout, stderr });
    });
  });
}

// --- 零依赖纯 Node PNG 编码器（当宿主机缺少 Python/Pillow 时无缝降级） -------
const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(buffer) {
  let c = 0xffffffff;
  for (let i = 0; i < buffer.length; i += 1) c = CRC_TABLE[(c ^ buffer[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const typeBuf = Buffer.from(type, 'ascii');
  const lenBuf = Buffer.alloc(4);
  lenBuf.writeUInt32BE(data.length, 0);
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
  return Buffer.concat([lenBuf, typeBuf, data, crcBuf]);
}

function hexToRgb(hex, fallback = [18, 21, 31]) {
  const clean = String(hex || '').replace(/^#/, '').trim();
  if (clean.length === 6) {
    const r = Number.parseInt(clean.slice(0, 2), 16);
    const g = Number.parseInt(clean.slice(2, 4), 16);
    const b = Number.parseInt(clean.slice(4, 6), 16);
    if (Number.isFinite(r) && Number.isFinite(g) && Number.isFinite(b)) return [r, g, b];
  }
  return fallback;
}

export function createGradientPngBuffer(width, height, topHex = '#12151f', bottomHex = '#090b12') {
  const top = hexToRgb(topHex);
  const bot = hexToRgb(bottomHex);
  const rowBytes = 1 + width * 3;
  const raw = Buffer.alloc(rowBytes * height);
  for (let y = 0; y < height; y += 1) {
    const t = y / Math.max(1, height - 1);
    const r = Math.round(top[0] + (bot[0] - top[0]) * t);
    const g = Math.round(top[1] + (bot[1] - top[1]) * t);
    const b = Math.round(top[2] + (bot[2] - top[2]) * t);
    const offset = y * rowBytes;
    raw[offset] = 0; // filter None
    for (let x = 0; x < width; x += 1) {
      const px = offset + 1 + x * 3;
      raw[px] = r;
      raw[px + 1] = g;
      raw[px + 2] = b;
    }
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 2; // RGB
  ihdr[10] = 0; ihdr[11] = 0; ihdr[12] = 0;
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', deflateSync(raw, { level: 6 })),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

export function videoLayoutFor(aspectId = 'landscape') {
  if (aspectId === 'portrait') {
    return {
      width: 720, height: 1280,
      coverX: 160, coverY: 112, coverSize: 400,
      waveX: 60, waveY: 740, waveW: 600, waveH: 108,
      subX: 48, subY: 892, subW: 624, subH: 230,
    };
  }
  if (aspectId === 'square') {
    return {
      width: 1080, height: 1080,
      coverX: 340, coverY: 74, coverSize: 400,
      waveX: 84, waveY: 676, waveW: 912, waveH: 98,
      subX: 84, subY: 804, subW: 912, subH: 196,
    };
  }
  return {
    width: 1280, height: 720,
    coverX: 84, coverY: 72, coverSize: 300,
    waveX: 84, waveY: 406, waveW: 1112, waveH: 98,
    subX: 84, subY: 528, subW: 1112, subH: 158,
  };
}

function projectCoverFilePath(project) {
  const url = project?.state?.cover?.url;
  if (!url || typeof url !== 'string') return '';
  const resolved = resolveMediaFilePath(url);
  return resolved && existsSync(resolved) ? resolved : '';
}

function summarizeCastLine(project, sceneIds = null) {
  const allowed = sceneIds ? new Set(sceneIds) : null;
  const counts = new Map();
  for (const scene of project?.state?.scenes || []) {
    if (allowed && !allowed.has(scene.id)) continue;
    for (const line of scene.lines || []) {
      if (line.type !== 'dialogue') continue;
      const name = String(line.speaker || '').trim();
      if (!name || name === '旁白') continue;
      counts.set(name, (counts.get(name) || 0) + 1);
    }
  }
  const top = [...counts.entries()].sort((a, b) => b[1] - a[1]).slice(0, 5).map(([name]) => name);
  return top.join(' / ');
}

/**
 * 随音频/视频导出同步写出 .srt 与 .lrc 字幕伴随文件。
 */
export async function writeSidecarSubtitles({
  project,
  timeline,
  baseName,
  title = '',
  artist = '',
  album = '',
  includeSpeaker = true,
  maxCharsPerCue = 40,
  maxCharsPerLine = 22,
} = {}) {
  await ensureRuntime();
  const cues = extractSubtitleCues(project, timeline);
  if (!cues.length || !baseName) return { srtUrl: '', lrcUrl: '', srtPath: '', lrcPath: '', cueCount: 0, cues: [] };

  const srtContent = buildSrt(cues, { includeSpeaker, splitLongCues: true, maxCharsPerCue, maxCharsPerLine });
  const lrcContent = buildLrc(cues, { title: title || project?.name || '', artist, album: album || project?.name || '', includeSpeaker });
  const srtFilename = `${baseName}.srt`;
  const lrcFilename = `${baseName}.lrc`;
  const srtPath = path.join(runtimePaths.EXPORT_DIR, srtFilename);
  const lrcPath = path.join(runtimePaths.EXPORT_DIR, lrcFilename);
  await Promise.all([
    writeFile(srtPath, srtContent, 'utf8'),
    writeFile(lrcPath, lrcContent, 'utf8'),
  ]);
  return {
    srtUrl: `/media/exports/${encodeURIComponent(srtFilename)}`,
    lrcUrl: `/media/exports/${encodeURIComponent(lrcFilename)}`,
    srtPath,
    lrcPath,
    cueCount: cues.length,
    cues,
  };
}

function escapeFfconcatPath(filePath) {
  return String(filePath).replace(/'/g, "'\\''");
}

/**
 * 导出带章节标记与内置封面的 M4B 有声书。
 */
export async function exportProjectM4b({
  project,
  targetLufs = -16,
  episodeId = '',
  sceneId = '',
  sceneIds = null,
  author = '',
  coverTheme = '',
  includeSpeaker = true,
  onProgress,
  shouldCancel,
}) {
  await ensureRuntime();
  const publish = normalizePublishSettings(project?.state?.publishSettings);
  const theme = coverThemeOf(coverTheme || publish.coverTheme);
  const resolvedAuthor = String(author || publish.author || '').trim();
  const workDir = await mkdtemp(path.join(tmpdir(), 'shengchang-m4b-'));

  try {
    const masterWav = path.join(workDir, 'master.wav');
    const master = await renderScopedMasterAudio({
      project,
      targetLufs,
      episodeId,
      sceneId,
      sceneIds,
      outputPath: masterWav,
      codecArgs: ['-codec:a', 'pcm_s16le'],
      shouldCancel,
      onProgress: onProgress
        ? ({ current, total, progress, message }) => onProgress({ current, total, progress: Math.min(72, progress), message })
        : undefined,
    });

    if (shouldCancel?.()) throw Object.assign(new Error('M4B 导出已取消'), { code: 'TASK_CANCELLED' });

    const subtitleText = master.episodeTitle || master.sceneTitle || (master.sceneCount > 1 ? `共 ${master.sceneCount} 场` : '');
    const displayTitle = master.episodeTitle
      ? `${project.name} · ${master.episodeTitle}`
      : master.sceneTitle
        ? `${project.name} · ${master.sceneTitle}`
        : project.name;

    onProgress?.({ progress: 78, message: '正在生成 M4B 封面与分场景章节元数据' });
    const chapters = (master.scenes || []).map((item, idx) => ({
      title: item.title || `第 ${idx + 1} 场`,
      startMs: item.startMs,
      endMs: item.endMs,
    }));
    const metadataPath = path.join(workDir, 'ffmetadata.txt');
    const metadataText = buildFfmetadata({
      title: displayTitle,
      artist: resolvedAuthor || '声场 AI 广播剧工作台',
      album: project.name || displayTitle,
      genre: project.genre || '有声书',
      chapters,
    });
    await writeFile(metadataPath, metadataText, 'utf8');

    // 生成 M4B 封面（优先使用 Python Pillow 精美封面；缺失时回退纯 Node 渐变 PNG 或用户原图）
    const uploadedCover = projectCoverFilePath(project);
    let coverPath = path.join(workDir, 'cover.jpg');
    let coverCodec = 'mjpeg';
    try {
      const jobPath = path.join(workDir, 'cover-job.json');
      await writeFile(jobPath, JSON.stringify({
        mode: 'cover',
        size: 1000,
        outputPath: coverPath,
        coverPath: uploadedCover,
        title: project.name || '未命名作品',
        subtitle: subtitleText,
        genre: project.genre || 'AI 多人广播剧',
        author: resolvedAuthor,
        theme,
      }), 'utf8');
      await runPythonRender(jobPath, 45_000);
    } catch {
      if (uploadedCover) {
        coverPath = uploadedCover;
        coverCodec = uploadedCover.toLowerCase().endsWith('.png') ? 'png' : 'mjpeg';
      } else {
        coverPath = path.join(workDir, 'cover.png');
        coverCodec = 'png';
        await writeFile(coverPath, createGradientPngBuffer(600, 600, theme.bgTop, theme.bgBottom));
      }
    }

    onProgress?.({ progress: 86, message: '正在封装带章节标记的 M4B 有声书（AAC 192k）' });
    const filename = `${master.baseName}.m4b`;
    const output = path.join(runtimePaths.EXPORT_DIR, filename);
    await runFfmpeg([
      '-y',
      '-i', masterWav,
      '-i', coverPath,
      '-i', metadataPath,
      '-map', '0:a',
      '-map', '1:v',
      '-map_metadata', '2',
      '-map_chapters', '2',
      '-c:a', 'aac', '-b:a', '192k', '-ar', '48000', '-ac', '2',
      '-c:v', coverCodec, '-disposition:v:0', 'attached_pic',
      '-f', 'ipod',
      output,
    ]);

    const sidecars = await writeSidecarSubtitles({
      project,
      timeline: master,
      baseName: master.baseName,
      title: displayTitle,
      artist: resolvedAuthor || '声场',
      album: project.name,
      includeSpeaker,
    });
    const sizeBytes = await stat(output).then((info) => info.size).catch(() => 0);

    return {
      url: `/media/exports/${encodeURIComponent(filename)}`,
      name: filename,
      format: 'm4b',
      sizeBytes,
      scope: master.scope,
      ...(master.episodeId ? { episodeId: master.episodeId, episodeTitle: master.episodeTitle, episodeNumber: master.episodeNumber } : {}),
      ...(master.sceneId ? { sceneId: master.sceneId, sceneTitle: master.sceneTitle } : {}),
      durationMs: master.durationMs,
      sceneCount: master.sceneCount,
      chapterCount: chapters.length,
      chapters,
      trackCount: master.trackCount,
      scenes: master.scenes,
      segments: master.segments,
      missingLineIds: master.missingLineIds,
      targetLufs: master.targetLufs,
      lufs: master.lufs,
      lufsReason: master.lufsReason,
      coverTheme: theme.id,
      srtUrl: sidecars.srtUrl,
      lrcUrl: sidecars.lrcUrl,
      cueCount: sidecars.cueCount,
    };
  } finally {
    await rm(workDir, { recursive: true, force: true }).catch(() => {});
  }
}

/**
 * 导出带封面 + 动态音频波形 + 同步字幕的 MP4 视频成片（支持 16:9 / 9:16 / 1:1）。
 */
export async function exportProjectVideo({
  project,
  targetLufs = -16,
  episodeId = '',
  sceneId = '',
  sceneIds = null,
  aspect = '',
  coverTheme = '',
  author = '',
  burnSubtitles,
  includeSpeaker,
  showWaveform,
  fps = 24,
  onProgress,
  shouldCancel,
}) {
  await ensureRuntime();
  const publish = normalizePublishSettings(project?.state?.publishSettings);
  const aspectSpec = videoAspectOf(aspect || publish.aspect);
  const theme = coverThemeOf(coverTheme || publish.coverTheme);
  const resolvedAuthor = String(author !== undefined && author !== '' ? author : publish.author).trim();
  const wantBurn = burnSubtitles !== undefined ? Boolean(burnSubtitles) : publish.burnSubtitles;
  const wantSpeaker = includeSpeaker !== undefined ? Boolean(includeSpeaker) : publish.includeSpeaker;
  const wantWave = showWaveform !== undefined ? Boolean(showWaveform) : publish.showWaveform;
  const layout = videoLayoutFor(aspectSpec.id);
  const workDir = await mkdtemp(path.join(tmpdir(), 'shengchang-mp4-'));

  try {
    const masterWav = path.join(workDir, 'master.wav');
    const master = await renderScopedMasterAudio({
      project,
      targetLufs,
      episodeId,
      sceneId,
      sceneIds,
      outputPath: masterWav,
      codecArgs: ['-codec:a', 'pcm_s16le'],
      shouldCancel,
      onProgress: onProgress
        ? ({ current, total, progress, message }) => onProgress({ current, total, progress: Math.min(58, Math.round(progress * 0.85)), message })
        : undefined,
    });

    if (shouldCancel?.()) throw Object.assign(new Error('视频导出已取消'), { code: 'TASK_CANCELLED' });

    const actualAudioSec = await probeDuration(masterWav).catch(() => master.durationMs / 1000);
    const actualDurationMs = Math.max(200, Math.round(actualAudioSec * 1000));

    const displayTitle = master.episodeTitle
      ? `${project.name} · ${master.episodeTitle}`
      : master.sceneTitle
        ? `${project.name} · ${master.sceneTitle}`
        : project.name;
    const subtitleLabel = master.episodeTitle || master.sceneTitle || (master.sceneCount > 1 ? `共 ${master.sceneCount} 场` : '');
    const castLine = summarizeCastLine(project, (master.scenes || []).map((s) => s.sceneId));

    const sidecars = await writeSidecarSubtitles({
      project,
      timeline: master,
      baseName: master.baseName,
      title: displayTitle,
      artist: resolvedAuthor || '声场',
      album: project.name,
      includeSpeaker: wantSpeaker,
      maxCharsPerCue: aspectSpec.maxCharsPerCue,
      maxCharsPerLine: aspectSpec.maxCharsPerLine,
    });

    const subtitleSlots = wantBurn && sidecars.cues.length
      ? buildVideoSubtitleTimeline(sidecars.cues, actualDurationMs, {
        includeSpeaker: wantSpeaker,
        maxCharsPerCue: aspectSpec.maxCharsPerCue,
        maxCharsPerLine: aspectSpec.maxCharsPerLine,
      })
      : [];
    const subtitleCards = subtitleSlots.filter((slot) => slot.kind === 'cue');

    onProgress?.({ progress: 66, message: `正在渲染视频封面与 ${subtitleCards.length} 张同步字幕画面` });
    const bgPath = path.join(workDir, 'bg.png');
    const subDir = path.join(workDir, 'subs');
    const uploadedCover = projectCoverFilePath(project);
    let hasBurntSubtitles = false;

    try {
      const jobPath = path.join(workDir, 'video-job.json');
      await writeFile(jobPath, JSON.stringify({
        mode: 'video-pack',
        aspect: aspectSpec.id,
        width: layout.width,
        height: layout.height,
        layout,
        bgOutputPath: bgPath,
        subDir,
        coverPath: uploadedCover,
        title: project.name || '未命名作品',
        subtitle: subtitleLabel,
        genre: project.genre || 'AI 多人广播剧',
        author: resolvedAuthor,
        castLine,
        theme,
        showWaveform: wantWave,
        burnSubtitles: wantBurn && subtitleCards.length > 0,
        subtitleCards,
      }), 'utf8');
      await runPythonRender(jobPath, 90_000);
      hasBurntSubtitles = wantBurn && subtitleCards.length > 0 && existsSync(path.join(subDir, 'blank.png'));
    } catch {
      // 宿主机无 Pillow 时降级为纯 Node 渐变底图 + FFmpeg 波形 + mov_text 软字幕，绝不崩溃。
      await writeFile(bgPath, createGradientPngBuffer(layout.width, layout.height, theme.bgTop, theme.bgBottom));
      hasBurntSubtitles = false;
    }

    if (shouldCancel?.()) throw Object.assign(new Error('视频导出已取消'), { code: 'TASK_CANCELLED' });

    onProgress?.({ progress: 78, message: `正在合成 ${aspectSpec.label} MP4 视频（H.264 + AAC）` });
    const filename = `${master.baseName}-${aspectSpec.id}.mp4`;
    const output = path.join(runtimePaths.EXPORT_DIR, filename);
    const exactDurationSec = Math.max(0.2, actualAudioSec).toFixed(3);

    const ffArgs = ['-y', '-loop', '1', '-framerate', String(fps), '-i', bgPath, '-i', masterWav];
    let subConcatInputIndex = -1;
    let srtInputIndex = -1;

    if (hasBurntSubtitles && subtitleSlots.length) {
      const blankPng = path.join(subDir, 'blank.png');
      const lines = ['ffconcat version 1.0'];
      let lastFile = blankPng;
      for (const slot of subtitleSlots) {
        const file = slot.kind === 'cue' ? path.join(subDir, `cue-${slot.cardId}.png`) : blankPng;
        const durSec = Math.max(0.04, slot.durationMs / 1000).toFixed(3);
        lines.push(`file '${escapeFfconcatPath(file)}'`);
        lines.push(`duration ${durSec}`);
        lastFile = file;
      }
      // FFmpeg concat demuxer 规范：末尾重复最后一张无 duration 行，确保最后一段完整展示。
      lines.push(`file '${escapeFfconcatPath(lastFile)}'`);
      const ffconcatPath = path.join(workDir, 'subs.ffconcat');
      await writeFile(ffconcatPath, `${lines.join('\n')}\n`, 'utf8');
      subConcatInputIndex = 2;
      ffArgs.push('-f', 'concat', '-safe', '0', '-i', ffconcatPath);
    }

    if (sidecars.srtPath && existsSync(sidecars.srtPath)) {
      srtInputIndex = subConcatInputIndex >= 0 ? 3 : 2;
      ffArgs.push('-i', sidecars.srtPath);
    }

    const filters = [];
    let currentVideo = '[0:v]';
    if (wantWave) {
      filters.push(`[1:a]showwaves=s=${layout.waveW}x${layout.waveH}:mode=cline:rate=${fps}:colors=${theme.wave}@0.92:scale=sqrt,format=rgba[wave]`);
      filters.push(`${currentVideo}[wave]overlay=${layout.waveX}:${layout.waveY}:shortest=1[v_wave]`);
      currentVideo = '[v_wave]';
    }
    if (subConcatInputIndex >= 0) {
      filters.push(`[${subConcatInputIndex}:v]fps=${fps},format=rgba[sub_stream]`);
      filters.push(`${currentVideo}[sub_stream]overlay=${layout.subX}:${layout.subY}:eof_action=pass[v_sub]`);
      currentVideo = '[v_sub]';
    }
    filters.push(`${currentVideo}format=yuv420p[vout]`);

    ffArgs.push(
      '-filter_complex', filters.join(';'),
      '-map', '[vout]',
      '-map', '1:a',
      ...(srtInputIndex >= 0 ? ['-map', `${srtInputIndex}:s`] : []),
      '-t', exactDurationSec,
      '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '22', '-r', String(fps), '-pix_fmt', 'yuv420p',
      '-c:a', 'aac', '-b:a', '192k', '-ar', '48000', '-ac', '2',
      ...(srtInputIndex >= 0 ? ['-c:s', 'mov_text', '-metadata:s:s:0', 'language=zho'] : []),
      '-metadata', `title=${displayTitle}`,
      '-metadata', `artist=${resolvedAuthor || '声场 AI 广播剧工作台'}`,
      '-movflags', '+faststart',
      output,
    );

    await runFfmpeg(ffArgs);
    const sizeBytes = await stat(output).then((info) => info.size).catch(() => 0);

    return {
      url: `/media/exports/${encodeURIComponent(filename)}`,
      name: filename,
      format: 'mp4',
      aspect: aspectSpec.id,
      width: layout.width,
      height: layout.height,
      coverTheme: theme.id,
      burnSubtitles: hasBurntSubtitles,
      showWaveform: wantWave,
      sizeBytes,
      scope: master.scope,
      ...(master.episodeId ? { episodeId: master.episodeId, episodeTitle: master.episodeTitle, episodeNumber: master.episodeNumber } : {}),
      ...(master.sceneId ? { sceneId: master.sceneId, sceneTitle: master.sceneTitle } : {}),
      durationMs: master.durationMs,
      sceneCount: master.sceneCount,
      trackCount: master.trackCount,
      scenes: master.scenes,
      segments: master.segments,
      missingLineIds: master.missingLineIds,
      targetLufs: master.targetLufs,
      lufs: master.lufs,
      lufsReason: master.lufsReason,
      srtUrl: sidecars.srtUrl,
      lrcUrl: sidecars.lrcUrl,
      cueCount: sidecars.cueCount,
    };
  } finally {
    await rm(workDir, { recursive: true, force: true }).catch(() => {});
  }
}
