// Breeze 音色设计（/voice_design）参考文本挑选：服务端自动选角（one-click.js）与
// 前端手动设计（VoiceDesignPanel.jsx）共用，避免拿“嗯。”“二月二，龙抬头。”等
// 过短台词生成 < 4 秒参考音频导致克隆声纹漂移。
export const BREEZE_FALLBACK_TRANSCRIPT = '今天天气不错，我们按计划出发吧，路上的事情边走边商量，不用太着急。';

// Breeze 零样本克隆参考音稳定时长下限（秒）：低于 4 秒容易在长句或情绪变化时声线漂移。
export const REFERENCE_STABLE_MIN_SECONDS = 4;

// 优先从该角色的台词里挑 24–60 字的自然句子（约 6–15 秒，声纹最稳且耗时可控），
// 其次 18–60 字、18–120 字或截断超长句；单句都偏短时顺次拼接；仍不足 15 字则用标准中性句兜底。
export function pickReferenceTranscript(items = []) {
  const texts = (items || [])
    .map((item) => (typeof item === 'string' ? item : item?.text))
    .map((text) => String(text || '').replace(/\s+/g, ' ').trim())
    .filter(Boolean);
  const ideal = texts.find((text) => [...text].length >= 24 && [...text].length <= 60);
  if (ideal) return ideal;
  const sweet = texts.find((text) => [...text].length >= 18 && [...text].length <= 60);
  if (sweet) return sweet;
  const longer = texts.find((text) => [...text].length >= 18 && [...text].length <= 120);
  if (longer) return longer;
  const veryLong = texts.find((text) => [...text].length > 120);
  if (veryLong) {
    const sliced = [...veryLong].slice(0, 60).join('');
    const stop = Math.max(sliced.lastIndexOf('。'), sliced.lastIndexOf('！'), sliced.lastIndexOf('？'));
    return stop >= 18 ? sliced.slice(0, stop + 1) : sliced;
  }
  let combined = '';
  for (const text of texts) {
    const candidate = combined ? `${combined} ${text}` : text;
    if ([...candidate].length > 65) break;
    combined = candidate;
    if ([...combined].length >= 18) break;
  }
  if ([...combined].length >= 15) return combined;
  return BREEZE_FALLBACK_TRANSCRIPT;
}
