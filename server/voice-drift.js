// 后端声纹偏离检测（voiceDrift）与参考音音高（f0Hz）提取。
// 零新增依赖：用 FFmpeg 解码 16kHz 单声道 PCM，提取有声段 13 维 MFCC + 基频 log-F0，
// 特征按 audioHash + method 缓存在 SQLite audio_features 表中。
//
// 契约对齐 src/lib/drift.js 与 ReviewInspector.jsx：
// - line.voiceDrift = { score, flagged, method, audioHash, baselineLines, typicalLineId,
//     nearestRoleId, reasons, voiceId, dOwn, dNearest, voicedSec, f0Hz, checkedAt }
// - take.drift = { dOwn, dNearest, score, flagged, nearest, method }
import { existsSync } from 'node:fs';
import { spawn } from 'node:child_process';
import path from 'node:path';
import { getAudioFeature, getProject, saveAudioFeature, updateProject } from './database.js';
import { runtimePaths } from './media-store.js';
import { effectiveVoiceMap } from './voice-references.js';

export const DRIFT_METHOD = 'mfcc13-zscore-loo@v1';
export const DRIFT_SCORE_THRESHOLD = 4.0;
export const SHORT_LINE_VOICED_SEC = 0.8;
export const SHORT_LINE_SCORE_THRESHOLD = 5.2;
const MIN_VALID_VOICED_SEC = 0.25;
const MIN_LOO_LINES_WITHOUT_REF = 3;
const REF_BASELINE_WEIGHT = 2.0;

// --- 预计算 DSP 常量（16kHz, 25ms 帧长, 10ms 帧移, 512 点 FFT, 26 Mel 滤波器 → 13 MFCC）---
const SR = 16000;
const FRAME_LEN = 400;
const HOP_LEN = 160;
const FFT_SIZE = 512;
const HALF_FFT = FFT_SIZE / 2 + 1;
const NUM_MEL = 26;
const NUM_MFCC = 13;
const F0_WIN = 640; // 40ms 窗口，覆盖低沉男声（~65Hz）约 2.6 个周期
const F0_MIN_LAG = Math.floor(SR / 420); // ~38
const F0_MAX_LAG = Math.ceil(SR / 65);   // ~246

const HAMMING = new Float32Array(FRAME_LEN);
for (let i = 0; i < FRAME_LEN; i += 1) {
  HAMMING[i] = 0.54 - 0.46 * Math.cos((2 * Math.PI * i) / (FRAME_LEN - 1));
}

// 512 点基 2 FFT 位反转表与旋转因子
const BIT_REV = new Uint16Array(FFT_SIZE);
for (let i = 0; i < FFT_SIZE; i += 1) {
  let x = i;
  let r = 0;
  for (let b = 0; b < 9; b += 1) {
    r = (r << 1) | (x & 1);
    x >>= 1;
  }
  BIT_REV[i] = r;
}
const COS_TABLE = new Float32Array(FFT_SIZE / 2);
const SIN_TABLE = new Float32Array(FFT_SIZE / 2);
for (let i = 0; i < FFT_SIZE / 2; i += 1) {
  const angle = (-2 * Math.PI * i) / FFT_SIZE;
  COS_TABLE[i] = Math.cos(angle);
  SIN_TABLE[i] = Math.sin(angle);
}

const hzToMel = (hz) => 2595 * Math.log10(1 + hz / 700);
const melToHz = (mel) => 700 * (10 ** (mel / 2595) - 1);

const MEL_FILTERS = (() => {
  const lowMel = hzToMel(80);
  const highMel = hzToMel(7600);
  const bins = new Int32Array(NUM_MEL + 2);
  for (let m = 0; m < NUM_MEL + 2; m += 1) {
    const mel = lowMel + (m * (highMel - lowMel)) / (NUM_MEL + 1);
    bins[m] = Math.min(HALF_FFT - 1, Math.max(0, Math.floor(((FFT_SIZE + 1) * melToHz(mel)) / SR)));
  }
  const filters = [];
  for (let m = 1; m <= NUM_MEL; m += 1) {
    const left = bins[m - 1];
    const center = bins[m];
    const right = bins[m + 1];
    const entries = [];
    for (let k = left; k < center; k += 1) {
      if (center > left) entries.push([k, (k - left) / (center - left)]);
    }
    for (let k = center; k <= right; k += 1) {
      if (right > center) entries.push([k, Math.max(0, (right - k) / (right - center))]);
    }
    filters.push(entries);
  }
  return filters;
})();

// 正交化 DCT-II（取 c1..c13，跳过代表响度的 c0）
const DCT_MATRIX = (() => {
  const scale = Math.sqrt(2 / NUM_MEL);
  const rows = [];
  for (let k = 1; k <= NUM_MFCC; k += 1) {
    const row = new Float32Array(NUM_MEL);
    for (let m = 0; m < NUM_MEL; m += 1) {
      row[m] = scale * Math.cos((Math.PI * k * (m + 0.5)) / NUM_MEL);
    }
    rows.push(row);
  }
  return rows;
})();

function fftPowerSpectrum(frame, re, im, power) {
  re.fill(0);
  im.fill(0);
  for (let i = 0; i < FRAME_LEN; i += 1) {
    re[BIT_REV[i]] = frame[i];
  }
  for (let size = 2; size <= FFT_SIZE; size <<= 1) {
    const half = size >> 1;
    const step = FFT_SIZE / size;
    for (let i = 0; i < FFT_SIZE; i += size) {
      for (let j = 0; j < half; j += 1) {
        const k = j * step;
        const wr = COS_TABLE[k];
        const wi = SIN_TABLE[k];
        const uRe = re[i + j];
        const uIm = im[i + j];
        const vRe = re[i + j + half] * wr - im[i + j + half] * wi;
        const vIm = re[i + j + half] * wi + im[i + j + half] * wr;
        re[i + j] = uRe + vRe;
        im[i + j] = uIm + vIm;
        re[i + j + half] = uRe - vRe;
        im[i + j + half] = uIm - vIm;
      }
    }
  }
  for (let k = 0; k < HALF_FFT; k += 1) {
    power[k] = re[k] * re[k] + im[k] * im[k];
  }
}

function estimateFrameF0(samples, centerOffset) {
  const start = Math.max(0, Math.min(samples.length - F0_WIN, centerOffset - (F0_WIN >> 1)));
  if (start < 0 || start + F0_WIN > samples.length) return null;
  let mean = 0;
  for (let i = 0; i < F0_WIN; i += 1) mean += samples[start + i];
  mean /= F0_WIN;
  const buf = new Float32Array(F0_WIN);
  let totalEnergy = 0;
  for (let i = 0; i < F0_WIN; i += 1) {
    const v = samples[start + i] - mean;
    buf[i] = v;
    totalEnergy += v * v;
  }
  if (totalEnergy < 1e-6) return null;

  const corr = new Float32Array(F0_MAX_LAG + 2);
  let maxCorr = 0;
  for (let lag = F0_MIN_LAG - 1; lag <= F0_MAX_LAG + 1; lag += 1) {
    const len = F0_WIN - lag;
    let sum = 0;
    let e1 = 0;
    let e2 = 0;
    for (let i = 0; i < len; i += 1) {
      const a = buf[i];
      const b = buf[i + lag];
      sum += a * b;
      e1 += a * a;
      e2 += b * b;
    }
    const norm = Math.sqrt(e1 * e2);
    const r = norm > 1e-9 ? sum / norm : 0;
    corr[lag] = r;
    if (lag >= F0_MIN_LAG && lag <= F0_MAX_LAG && r > maxCorr) maxCorr = r;
  }
  if (maxCorr < 0.48) return null;

  // 选第一个达到 0.88 * maxCorr 的局部峰，防止基频半频误判（八度错位）。
  const threshold = maxCorr * 0.88;
  let bestLag = -1;
  for (let lag = F0_MIN_LAG; lag <= F0_MAX_LAG; lag += 1) {
    const r = corr[lag];
    if (r >= threshold && r >= corr[lag - 1] && r >= corr[lag + 1]) {
      bestLag = lag;
      break;
    }
  }
  if (bestLag < 0) return null;
  // 抛物线插值细化峰值位置。
  const y0 = corr[bestLag - 1];
  const y1 = corr[bestLag];
  const y2 = corr[bestLag + 1];
  const denom = 2 * (y0 - 2 * y1 + y2);
  const delta = Math.abs(denom) > 1e-9 ? Math.max(-0.5, Math.min(0.5, (y0 - y2) / denom)) : 0;
  const f0 = SR / (bestLag + delta);
  return f0 >= 65 && f0 <= 420 ? f0 : null;
}

function median(values) {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = sorted.length >> 1;
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

function percentile(values, p) {
  if (!values.length) return -120;
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.floor(sorted.length * p)));
  return sorted[idx];
}

const round = (value, digits = 3) => {
  if (!Number.isFinite(value)) return null;
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
};

/**
 * 纯 JS 声学特征提取（可直接在单测里用合成波形调用，不依赖外部二进制）。
 */
export function extractFeaturesFromSamples(samples, sampleRate = SR) {
  if (!samples || samples.length < FRAME_LEN || sampleRate !== SR) {
    return { valid: false, voicedSec: 0, f0Hz: null, logF0: null, mfccMean: null, mfccStd: null };
  }
  const frameCount = Math.floor((samples.length - FRAME_LEN) / HOP_LEN) + 1;
  if (frameCount <= 0) return { valid: false, voicedSec: 0, f0Hz: null, logF0: null, mfccMean: null, mfccStd: null };

  const energies = new Float32Array(frameCount);
  for (let f = 0; f < frameCount; f += 1) {
    const off = f * HOP_LEN;
    let sumSq = 0;
    for (let i = 0; i < FRAME_LEN; i += 1) {
      const s = samples[off + i];
      sumSq += s * s;
    }
    energies[f] = 10 * Math.log10(sumSq / FRAME_LEN + 1e-12);
  }
  const refDb = percentile(Array.from(energies), 0.95);
  const vadDb = Math.max(refDb - 26, -45);

  const voicedIndices = [];
  for (let f = 0; f < frameCount; f += 1) {
    if (energies[f] >= vadDb) voicedIndices.push(f);
  }
  const voicedSec = round(voicedIndices.length * (HOP_LEN / SR), 3) || 0;
  if (voicedIndices.length < 5) {
    return { valid: false, voicedSec, f0Hz: null, logF0: null, mfccMean: null, mfccStd: null };
  }

  const windowed = new Float32Array(FRAME_LEN);
  const re = new Float32Array(FFT_SIZE);
  const im = new Float32Array(FFT_SIZE);
  const power = new Float32Array(HALF_FFT);
  const melLogs = new Float32Array(NUM_MEL);
  const mfccSum = new Float64Array(NUM_MFCC);
  const mfccSumSq = new Float64Array(NUM_MFCC);
  const f0Values = [];

  for (let idx = 0; idx < voicedIndices.length; idx += 1) {
    const f = voicedIndices[idx];
    const off = f * HOP_LEN;
    windowed[0] = samples[off] * HAMMING[0];
    for (let i = 1; i < FRAME_LEN; i += 1) {
      windowed[i] = (samples[off + i] - 0.97 * samples[off + i - 1]) * HAMMING[i];
    }
    fftPowerSpectrum(windowed, re, im, power);
    for (let m = 0; m < NUM_MEL; m += 1) {
      let energy = 0;
      for (const [bin, weight] of MEL_FILTERS[m]) energy += power[bin] * weight;
      melLogs[m] = Math.log(Math.max(energy, 1e-10));
    }
    for (let k = 0; k < NUM_MFCC; k += 1) {
      const row = DCT_MATRIX[k];
      let c = 0;
      for (let m = 0; m < NUM_MEL; m += 1) c += row[m] * melLogs[m];
      mfccSum[k] += c;
      mfccSumSq[k] += c * c;
    }
    // 每隔 2 帧估一次基频（20ms 步长），兼顾速度与中位数稳定性。
    if (idx % 2 === 0) {
      const f0 = estimateFrameF0(samples, off + (FRAME_LEN >> 1));
      if (f0 !== null) f0Values.push(f0);
    }
  }

  const count = voicedIndices.length;
  const mfccMean = [];
  const mfccStd = [];
  for (let k = 0; k < NUM_MFCC; k += 1) {
    const mean = mfccSum[k] / count;
    const variance = Math.max(0, mfccSumSq[k] / count - mean * mean);
    mfccMean.push(round(mean, 4));
    mfccStd.push(round(Math.sqrt(variance), 4));
  }
  const f0Hz = f0Values.length >= 3 ? round(median(f0Values), 1) : null;
  const logF0 = f0Hz ? round(Math.log2(f0Hz / 150), 4) : null;
  return {
    valid: voicedSec >= MIN_VALID_VOICED_SEC,
    voicedSec,
    f0Hz,
    logF0,
    mfccMean,
    mfccStd,
  };
}

function decodeAudioToMono16k(filePath) {
  return new Promise((resolve) => {
    if (!filePath || !existsSync(filePath)) return resolve(null);
    const child = spawn('ffmpeg', [
      '-hide_banner', '-nostats', '-v', 'error',
      '-i', filePath,
      '-ac', '1', '-ar', String(SR), '-f', 'f32le', '-',
    ], { stdio: ['ignore', 'pipe', 'ignore'] });
    const chunks = [];
    child.stdout.on('data', (chunk) => chunks.push(chunk));
    child.on('error', () => resolve(null));
    child.on('close', (code) => {
      if (code !== 0) return resolve(null);
      const buffer = Buffer.concat(chunks);
      const count = Math.floor(buffer.byteLength / 4);
      if (count < FRAME_LEN) return resolve(null);
      const copy = new Uint8Array(count * 4);
      buffer.copy(copy, 0, 0, count * 4);
      resolve(new Float32Array(copy.buffer));
    });
  });
}

export async function extractAudioFeaturesFromFile(filePath, { cacheKey = '' } = {}) {
  if (cacheKey) {
    const cached = getAudioFeature(cacheKey, DRIFT_METHOD);
    if (cached) return cached;
  }
  const samples = await decodeAudioToMono16k(filePath);
  if (!samples) return null;
  const feature = extractFeaturesFromSamples(samples, SR);
  if (cacheKey && feature) saveAudioFeature(cacheKey, DRIFT_METHOD, feature);
  return feature;
}

export async function extractVoicePitchFromFile(filePath, { cacheKey = '' } = {}) {
  const feature = await extractAudioFeaturesFromFile(filePath, { cacheKey });
  return Number.isFinite(feature?.f0Hz) ? feature.f0Hz : null;
}

// --- 声纹偏离统计模型（LOO + 参考音锚定）--------------------------------------
// 每维标准差下限基于真实中文语音（Breeze-TTS-2 / 16kHz 正交 DCT-II MFCC）校准：
// 避免小样本角色的某个维度因方差过小而放大噪声，同时保留 c4..c13 声道共振峰分辨力；
// log2(F0) 下限 0.22 八度容忍同一角色正常情绪起伏，对跨性别/跨年龄换人（0.6–1.2 八度）敏感。
const MFCC_SIGMA_FLOOR = [
  1.5, 1.0, 1.0, 0.75, 0.58, 0.50, 0.48, 0.42, 0.42, 0.40, 0.34, 0.32, 0.30,
];
const LOG_F0_SIGMA_FLOOR = 0.22;
const LOG_F0_WEIGHT = 3.0;
const SCORE_SCALE = 2.15;
const EXTRACT_CONCURRENCY = 4;

function featureVector(feature) {
  if (!feature?.valid || !Array.isArray(feature.mfccMean) || feature.mfccMean.length !== NUM_MFCC) return null;
  return {
    mfcc: feature.mfccMean,
    logF0: Number.isFinite(feature.logF0) ? feature.logF0 : null,
  };
}

function weightedMedian(pairs) {
  if (!pairs.length) return null;
  if (pairs.length <= 2) {
    let sum = 0;
    let totalW = 0;
    for (const [v, w] of pairs) { sum += v * w; totalW += w; }
    return totalW > 0 ? sum / totalW : null;
  }
  const sorted = [...pairs].sort((a, b) => a[0] - b[0]);
  const totalW = sorted.reduce((acc, item) => acc + item[1], 0);
  const half = totalW / 2;
  let cum = 0;
  for (let i = 0; i < sorted.length; i += 1) {
    cum += sorted[i][1];
    if (cum >= half) return sorted[i][0];
  }
  return sorted[sorted.length - 1][0];
}

// 稳健质心：样本数 >= 3 时按维取加权中位数，避免角色内 1 条极端偏离句把其余正常句的基线拉偏。
function weightedCentroid(items) {
  if (!items.length) return null;
  const mfcc = [];
  for (let d = 0; d < NUM_MFCC; d += 1) {
    mfcc.push(weightedMedian(items.map((item) => [item.vec.mfcc[d], item.weight ?? 1])));
  }
  const f0Pairs = items.filter((item) => item.vec.logF0 !== null).map((item) => [item.vec.logF0, item.weight ?? 1]);
  return {
    mfcc,
    logF0: f0Pairs.length ? weightedMedian(f0Pairs) : null,
  };
}

// 用角色内绝对偏差的中位数（MAD × 1.4826）估计稳健标准差：
// 避免小样本角色（或单旁白短篇）中出现 1 条极端偏离句时拉高全局方差而把偏离句自己“掩盖”掉。
function computePooledSigma(roleGroups) {
  const mfccAbsDevs = Array.from({ length: NUM_MFCC }, () => []);
  const f0AbsDevs = [];
  for (const items of roleGroups.values()) {
    if (items.length < 3) continue;
    for (let d = 0; d < NUM_MFCC; d += 1) {
      const vals = items.map((item) => item.vec.mfcc[d]);
      const med = median(vals);
      for (const v of vals) mfccAbsDevs[d].push(Math.abs(v - med));
    }
    const f0Vals = items.map((item) => item.vec.logF0).filter((v) => v !== null);
    if (f0Vals.length >= 3) {
      const medF0 = median(f0Vals);
      for (const v of f0Vals) f0AbsDevs.push(Math.abs(v - medF0));
    }
  }
  const mfccSigma = MFCC_SIGMA_FLOOR.map((floor, d) => {
    if (mfccAbsDevs[d].length < 4) return floor;
    const mad = median(mfccAbsDevs[d]) * 1.4826;
    return Math.max(floor, mad);
  });
  const f0Sigma = f0AbsDevs.length >= 4
    ? Math.max(LOG_F0_SIGMA_FLOOR, median(f0AbsDevs) * 1.4826)
    : LOG_F0_SIGMA_FLOOR;
  return { mfccSigma, f0Sigma };
}

function standardizedDistance(vec, centroid, sigma) {
  let sum = 0;
  let weightSum = 0;
  for (let d = 0; d < NUM_MFCC; d += 1) {
    const z = (vec.mfcc[d] - centroid.mfcc[d]) / sigma.mfccSigma[d];
    sum += z * z;
    weightSum += 1;
  }
  if (vec.logF0 !== null && centroid.logF0 !== null) {
    const z = (vec.logF0 - centroid.logF0) / sigma.f0Sigma;
    sum += LOG_F0_WEIGHT * z * z;
    weightSum += LOG_F0_WEIGHT;
  }
  return Math.sqrt(sum / weightSum) * SCORE_SCALE;
}

/**
 * 纯函数打分（给定各句与各角色参考音的声学特征），便于单测覆盖全部边界条件。
 * entries: [{ lineId, speakerId, voiceId, audioHash, feature }]
 * references: Map<roleId, { audioHash, voiceId, feature }>
 */
export function scoreVoiceDrift({ entries = [], references = new Map(), now = Date.now() }) {
  const roleItems = new Map();
  const roleVoiceIds = new Map();

  for (const [roleId, ref] of references.entries()) {
    const vec = featureVector(ref?.feature);
    if (!vec) continue;
    if (!roleItems.has(roleId)) roleItems.set(roleId, []);
    roleItems.get(roleId).push({ isRef: true, lineId: null, vec, weight: REF_BASELINE_WEIGHT });
    if (ref.voiceId) roleVoiceIds.set(roleId, ref.voiceId);
  }

  const validEntries = [];
  for (const entry of entries) {
    const vec = featureVector(entry.feature);
    if (!entry.speakerId) continue;
    if (entry.voiceId && !roleVoiceIds.has(entry.speakerId)) roleVoiceIds.set(entry.speakerId, entry.voiceId);
    if (!vec) continue;
    if (!roleItems.has(entry.speakerId)) roleItems.set(entry.speakerId, []);
    roleItems.get(entry.speakerId).push({ isRef: false, lineId: entry.lineId, vec, weight: 1, voicedSec: entry.feature.voicedSec });
    validEntries.push({ ...entry, vec });
  }

  const sigma = computePooledSigma(roleItems);

  // 为每个有效角色计算全量质心（用于与其他角色对比 nearestRoleId）。
  const roleCentroids = new Map();
  for (const [roleId, items] of roleItems.entries()) {
    const hasRef = items.some((item) => item.isRef);
    const lineCount = items.filter((item) => !item.isRef).length;
    if (!hasRef && lineCount < 2) continue;
    const centroid = weightedCentroid(items);
    if (centroid) roleCentroids.set(roleId, centroid);
  }

  const results = new Map();
  const perRoleScored = new Map();

  for (const entry of entries) {
    const vec = featureVector(entry.feature);
    const roleId = entry.speakerId;
    const voiceId = entry.voiceId || roleVoiceIds.get(roleId) || '';
    if (!vec) {
      results.set(entry.lineId, {
        score: null,
        flagged: false,
        method: DRIFT_METHOD,
        audioHash: entry.audioHash || '',
        baselineLines: [],
        typicalLineId: null,
        nearestRoleId: null,
        reasons: entry.feature?.voicedSec > 0 && entry.feature.voicedSec < SHORT_LINE_VOICED_SEC ? ['short_line'] : [],
        voiceId,
        dOwn: null,
        dNearest: null,
        voicedSec: entry.feature?.voicedSec ?? null,
        f0Hz: entry.feature?.f0Hz ?? null,
        checkedAt: now,
      });
      continue;
    }

    const items = roleItems.get(roleId) || [];
    const hasRef = items.some((item) => item.isRef);
    const ownLinesCount = items.filter((item) => !item.isRef).length;
    const baseline = items.filter((item) => item.isRef || item.lineId !== entry.lineId);

    if (!baseline.length || (!hasRef && ownLinesCount < MIN_LOO_LINES_WITHOUT_REF)) {
      results.set(entry.lineId, {
        score: null,
        flagged: false,
        method: DRIFT_METHOD,
        audioHash: entry.audioHash || '',
        baselineLines: [],
        typicalLineId: null,
        nearestRoleId: null,
        reasons: [],
        voiceId,
        dOwn: null,
        dNearest: null,
        voicedSec: entry.feature.voicedSec,
        f0Hz: entry.feature.f0Hz ?? null,
        checkedAt: now,
      });
      continue;
    }

    const ownCentroid = weightedCentroid(baseline);
    const dOwn = standardizedDistance(vec, ownCentroid, sigma);
    const shortLine = (entry.feature.voicedSec || 0) < SHORT_LINE_VOICED_SEC;

    let nearestRoleId = null;
    let dNearest = Infinity;
    for (const [otherRoleId, otherCentroid] of roleCentroids.entries()) {
      if (otherRoleId === roleId) continue;
      // 如果两个角色故意共用同一个 voiceId，不把它们互相报成「像另一个角色」。
      const otherVoice = roleVoiceIds.get(otherRoleId);
      if (voiceId && otherVoice && voiceId === otherVoice) continue;
      const dist = standardizedDistance(vec, otherCentroid, sigma);
      if (dist < dNearest) {
        dNearest = dist;
        nearestRoleId = otherRoleId;
      }
    }

    const reasons = [];
    if (shortLine) reasons.push('short_line');
    const driftThreshold = shortLine ? SHORT_LINE_SCORE_THRESHOLD : DRIFT_SCORE_THRESHOLD;
    if (dOwn >= driftThreshold) reasons.push('drift');
    const nearestOtherHit = Boolean(
      nearestRoleId
      && Number.isFinite(dNearest)
      && dNearest < dOwn * 0.85
      && (dOwn - dNearest) >= 0.55
      && dOwn >= (shortLine ? 3.8 : 2.8),
    );
    if (nearestOtherHit) reasons.push('nearest_other');

    const flagged = reasons.includes('drift') || reasons.includes('nearest_other');
    const drift = {
      score: round(dOwn, 2),
      flagged,
      method: DRIFT_METHOD,
      audioHash: entry.audioHash || '',
      baselineLines: baseline.filter((item) => !item.isRef && item.lineId).map((item) => item.lineId).slice(0, 20),
      typicalLineId: null,
      nearestRoleId: nearestOtherHit ? nearestRoleId : null,
      reasons,
      voiceId,
      dOwn: round(dOwn, 3),
      dNearest: Number.isFinite(dNearest) ? round(dNearest, 3) : null,
      voicedSec: entry.feature.voicedSec,
      f0Hz: entry.feature.f0Hz ?? null,
      checkedAt: now,
    };
    results.set(entry.lineId, drift);
    if (!perRoleScored.has(roleId)) perRoleScored.set(roleId, []);
    perRoleScored.get(roleId).push({ lineId: entry.lineId, score: drift.score, flagged, voicedSec: entry.feature.voicedSec || 0 });
  }

  // 为每个角色挑选典型句（优先非偏离、时长 >= 1 秒、score 最小）。
  for (const [roleId, list] of perRoleScored.entries()) {
    const clean = list.filter((item) => !item.flagged && Number.isFinite(item.score));
    const preferred = clean.filter((item) => item.voicedSec >= 1.0);
    const pool = preferred.length ? preferred : clean;
    pool.sort((a, b) => a.score - b.score);
    const best = pool[0]?.lineId || null;
    if (!best) continue;
    for (const item of list) {
      const drift = results.get(item.lineId);
      if (drift && item.lineId !== best) drift.typicalLineId = best;
    }
  }

  return { results, sigma, roleCentroids, roleItems, roleVoiceIds };
}

function mediaFilePath(url) {
  if (!url || !String(url).startsWith('/media/')) return null;
  const target = path.join(runtimePaths.MEDIA_DIR, path.basename(String(url)));
  return existsSync(target) ? target : null;
}

async function mapWithConcurrency(items, limit, fn) {
  const out = new Array(items.length);
  let cursor = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    for (;;) {
      const index = cursor;
      cursor += 1;
      if (index >= items.length) return;
      out[index] = await fn(items[index], index);
    }
  });
  await Promise.all(workers);
  return out;
}

async function collectProjectFeatures(project, config, { extract = extractAudioFeaturesFromFile } = {}) {
  const state = project?.state || {};
  const voiceMap = effectiveVoiceMap(config || {}, state);
  const references = new Map();

  if (config?.provider === 'breeze') {
    const refTasks = Object.entries(state.voiceReferences || {})
      .filter(([, ref]) => ref?.audioUrl && ref?.audioHash)
      .map(([roleId, ref]) => ({ roleId, ref, file: mediaFilePath(ref.audioUrl) }))
      .filter((item) => item.file);
    await mapWithConcurrency(refTasks, EXTRACT_CONCURRENCY, async ({ roleId, ref, file }) => {
      const feature = await extract(file, { cacheKey: `ref:${ref.audioHash}` });
      if (feature?.valid) {
        references.set(roleId, { audioHash: ref.audioHash, voiceId: ref.breezeVoiceId || voiceMap[roleId] || '', feature });
      }
    });
  }

  const lineTasks = [];
  for (const scene of state.scenes || []) {
    for (const line of scene.lines || []) {
      if (line.type !== 'dialogue' || !line.audioUrl || !line.speakerId) continue;
      const file = mediaFilePath(line.audioUrl);
      if (!file) continue;
      lineTasks.push({ sceneId: scene.id, line, file });
    }
  }
  const extracted = await mapWithConcurrency(lineTasks, EXTRACT_CONCURRENCY, async ({ sceneId, line, file }) => {
    const cacheKey = line.audioHash ? `line:${line.audioHash}` : '';
    const feature = await extract(file, { cacheKey });
    if (!feature) return null;
    return {
      sceneId,
      lineId: line.id,
      speakerId: line.speakerId,
      voiceId: voiceMap[line.speakerId] || '',
      audioHash: line.audioHash || '',
      feature,
    };
  });
  const entries = extracted.filter(Boolean);
  return { entries, references };
}

/**
 * 计算整部作品的声纹偏离并写回 project.state.scenes[].lines[].voiceDrift。
 * 若提供 sceneId，仍使用整部作品作为角色基线（更准），仅在返回摘要里按 sceneId 过滤统计。
 */
export async function analyzeAndSaveProjectDrift(projectId, config, { sceneId = null, extract = extractAudioFeaturesFromFile } = {}) {
  const project = getProject(projectId);
  if (!project) return null;
  const { entries, references } = await collectProjectFeatures(project, config, { extract });
  const { results } = scoreVoiceDrift({ entries, references });

  // 回写时读最新项目，避免覆盖期间落盘的其他变更。
  const fresh = getProject(projectId);
  if (!fresh) return null;
  let updatedAny = false;
  const scenes = (fresh.state.scenes || []).map((scene) => ({
    ...scene,
    lines: (scene.lines || []).map((line) => {
      if (line.type !== 'dialogue' || !line.audioUrl) return line;
      const drift = results.get(line.id);
      if (!drift) return line;
      // 只有当前音频指纹仍与分析时一致才写入。
      if (drift.audioHash && line.audioHash && drift.audioHash !== line.audioHash) return line;
      updatedAny = true;
      return { ...line, voiceDrift: drift };
    }),
  }));
  // 顺手把参考音提取出的 f0Hz 补回缺少 f0Hz 的 voiceReferences。
  let voiceReferences = fresh.state.voiceReferences || {};
  let refsUpdated = false;
  for (const [roleId, refData] of references.entries()) {
    const current = voiceReferences[roleId];
    if (current && !Number.isFinite(current.f0Hz) && Number.isFinite(refData.feature?.f0Hz)) {
      if (!refsUpdated) { voiceReferences = { ...voiceReferences }; refsUpdated = true; }
      voiceReferences[roleId] = { ...current, f0Hz: refData.feature.f0Hz };
    }
  }

  const saved = (updatedAny || refsUpdated)
    ? updateProject(projectId, { trustedAudio: true, state: { ...fresh.state, scenes, voiceReferences } })
    : fresh;

  const targetScenes = sceneId ? scenes.filter((scene) => scene.id === sceneId) : scenes;
  const roleMap = new Map();
  let checkedLineCount = 0;
  let flaggedLineCount = 0;
  let insufficientLineCount = 0;
  let skippedLineCount = 0;
  for (const scene of targetScenes) {
    for (const line of scene.lines || []) {
      if (line.type !== 'dialogue' || !line.audioUrl) continue;
      const drift = line.voiceDrift;
      if (!drift) { skippedLineCount += 1; continue; }
      const roleEntry = roleMap.get(line.speakerId) || { roleId: line.speakerId, total: 0, drifted: 0, insufficient: 0, lineIds: [] };
      roleEntry.total += 1;
      if (drift.score === null) {
        insufficientLineCount += 1;
        roleEntry.insufficient += 1;
      } else {
        checkedLineCount += 1;
        const acknowledged = Boolean(line.driftAcknowledgedHash) && line.driftAcknowledgedHash === line.audioHash;
        if (drift.flagged && !acknowledged) {
          flaggedLineCount += 1;
          roleEntry.drifted += 1;
          roleEntry.lineIds.push(line.id);
        }
      }
      roleMap.set(line.speakerId, roleEntry);
    }
  }
  return {
    projectId,
    method: DRIFT_METHOD,
    checkedLineCount,
    flaggedLineCount,
    insufficientLineCount,
    skippedLineCount,
    roles: [...roleMap.values()],
    project: saved,
  };
}

/**
 * 为单句「换一条」试听计算即时的音色一致性 verdict（挂到 take.drift 上）。
 * 对齐 ReviewInspector.jsx：take.drift = { dOwn, dNearest, score, flagged, nearest, method }。
 */
export async function scoreSingleTakeDrift({ projectId, lineId, takeAudioUrl, takeContentHash, config, extract = extractAudioFeaturesFromFile }) {
  try {
    const project = getProject(projectId);
    if (!project) return null;
    const line = (project.state.scenes || []).flatMap((scene) => scene.lines || []).find((item) => item.id === lineId);
    if (!line || line.type !== 'dialogue' || !line.speakerId) return null;
    const takeFile = mediaFilePath(takeAudioUrl);
    if (!takeFile) return null;
    const takeFeature = await extract(takeFile, { cacheKey: takeContentHash ? `line:${takeContentHash}` : '' });
    if (!takeFeature?.valid) return null;

    const { entries, references } = await collectProjectFeatures(project, config, { extract });
    // 用新试听替换该句原有特征再走同一套 LOO + 参考音打分逻辑。
    const syntheticEntries = [
      ...entries.filter((item) => item.lineId !== lineId),
      {
        sceneId: '',
        lineId,
        speakerId: line.speakerId,
        voiceId: effectiveVoiceMap(config || {}, project.state)[line.speakerId] || '',
        audioHash: takeContentHash || '',
        feature: takeFeature,
      },
    ];
    const { results } = scoreVoiceDrift({ entries: syntheticEntries, references });
    const drift = results.get(lineId);
    if (!drift || !Number.isFinite(drift.dOwn)) return null;
    return {
      dOwn: drift.dOwn,
      dNearest: drift.dNearest,
      score: drift.score,
      flagged: drift.flagged,
      nearest: drift.nearestRoleId || null,
      method: drift.method,
    };
  } catch {
    return null;
  }
}
