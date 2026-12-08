// Rule-based sound-event ↔ asset matching. Zero dependencies, fully offline:
// the sound event's text description is matched against each asset's tags,
// name, and mood through a synonym table tuned to how novels describe sounds.
// v2 can plug an embedding service in behind the same interface.

// primary tag -> novel-style variants that imply it. Keys double as the
// canonical vocabulary the builtin manifest tags are curated against.
const SYNONYM_GROUPS = [
  ['雨', '下雨', '雨天', '雨点', '雨水', '细雨', '小雨', '大雨', '淋雨', '雨幕', '雨声', '雨打', '雨落'],
  ['暴雨', '倾盆', '瓢泼', '骤雨'],
  ['海', '大海', '海边', '海上', '浪', '波涛', '潮', '海面', '涛声'],
  ['城市', '都市', '街头', '马路', '车流', '市声'],
  ['森林', '树林', '林间', '山林', '松林', '松涛', '林梢', '竹林', '林中'],
  ['鸟', '鸟鸣', '鸟叫', '雀'],
  ['篝火', '火堆', '柴火', '营火', '炉火', '火光', '炭火', '火盆', '烛火', '壁炉', '噼啪'],
  ['风', '刮风', '起风', '风声', '狂风', '夜风', '山风', '呼啸', '风雪', '朔风', '寒风', '松涛', '猎猎', '劲风', '冷风', '阴风', '疾风'],
  ['室内', '房间', '屋内', '屋里', '房中', '大堂', '账房', '厅内', '帐中', '帐内', '堂内', '客栈', '大殿', '宫殿', '书房', '静室', '寺庙', '古庙'],
  ['敲门', '叩门', '拍门', '叩响', '擂门'],
  ['门', '开门', '推门', '关门', '门轴', '吱呀', '撞门', '踹门', '掩门', '破门', '门扉', '木门', '石门'],
  ['脚步', '脚步声', '走近', '踏入', '迈步', '踏', '靴声', '马蹄', '马蹄声', '奔跑', '疾奔', '踏步', '急步', '碎石'],
  ['转场', '切换', '掠过', '划过', '风声', '呼啸而过'],
  ['雷', '打雷', '雷声', '雷鸣', '闷雷', '雷雨', '惊雷'],
  ['玻璃', '杯', '酒杯', '杯盏', '碰杯', '茶盏', '瓷杯', '摔杯', '茶杯', '酒盏'],
  ['人群', '人声', '众人', '嘈杂', '喧哗', '集市', '街市', '低语', '酒馆', '酒楼', '茶馆', '军营', '喧闹', '窃窃私语', '哄笑', '人声鼎沸'],
  ['心跳', '心脏', '胸口', '心口', '心悸', '脉搏', '砰砰'],
  ['悬疑', '诡异', '阴森', '不祥', '谜', '暗涌', '暗流', '试探', '大提琴', '低音', '权谋', '诡谲', '惊悚', '潜伏', '压抑', '神秘'],
  ['温暖', '温馨', '柔和', '暖', '回忆', '舒缓', '温情', '宁静', '治愈', '轻松', '欢快', '明快', '钢琴'],
  ['悲伤', '哀', '悲', '伤心', '泪', '哀伤', '离别', '悲凉', '苍凉', '萧瑟', '悲壮', '凄凉', '挽歌', '哽咽', '惆怅', '哀婉'],
  ['紧张', '惊', '惧', '危机', '危急', '危险', '紧绷', '绷紧', '渐紧', '骤紧', '恐惧', '肃杀', '压迫', '对峙', '剑拔弩张', '杀机', '逼近', '僵持'],
  ['推进', '渐强', '收拢', '骤起', '高潮', '爆发', '冲突', '紧迫', '战鼓', '鼓点', '急促', '追逐', '脉冲', '铜管', '厮杀'],
  ['夜', '夜晚', '深夜', '夜里', '午夜', '夜色'],
  ['晨', '清晨', '黎明', '拂晓', '天亮'],
  ['码头', '港口', '渡轮', '船', '汽笛'],
  // 扩充至 60 条全题材内置素材库对应的中文小说高频同义词组
  ['竹林', '翠竹', '竹影', '竹叶', '竹海'],
  ['溪流', '小溪', '山溪', '潺潺', '流水', '河水', '泉水', '涧水', '瀑布'],
  ['洞穴', '石窟', '山洞', '溶洞', '地牢', '密室', '水滴', '滴水', '滴答'],
  ['大漠', '沙漠', '荒漠', '戈壁', '风沙', '黄沙', '沙尘'],
  ['风雪', '暴雪', '大雪', '雪夜', '飞雪', '鹅毛大雪', '严冬', '冰原'],
  ['客栈', '酒馆', '酒楼', '酒肆', '茶馆', '茶楼', '酒家'],
  ['寺庙', '古刹', '禅院', '佛堂', '大雄宝殿', '诵经', '道观'],
  ['虫鸣', '蟋蟀', '秋虫', '蝉鸣', '蛙鸣', '蛙声', '夏夜', '草丛'],
  ['咖啡馆', '咖啡厅', '西餐厅', '餐厅', '清吧'],
  ['办公室', '写字楼', '工位', '会议室', '职场'],
  ['列车', '火车', '高铁', '地铁', '铁轨', '车厢'],
  ['飞船', '星舰', '舰桥', '太空', '宇宙', '空间站', '机甲', '实验室'],
  ['摔门', '甩门', '砰地关门', '重重关门', '关门声'],
  ['拔剑', '出鞘', '拔刀', '抽刀', '剑出鞘', '寒锋', '利剑'],
  ['刀剑', '交锋', '兵刃', '长剑', '宝剑', '佩剑', '剑鸣', '刀光', '剑气', '格挡', '兵器', '金铁交鸣'],
  ['箭矢', '羽箭', '弓箭', '射箭', '暗器', '飞镖', '飞刀', '破空'],
  ['真气', '灵力', '内力', '法术', '仙法', '剑意', '掌风', '拳风', '法阵', '冲击波', '元气'],
  ['马蹄', '战马', '骏马', '骑马', '铁骑', '策马', '奔腾', '马车'],
  ['拍桌', '拍案', '一掌拍在桌上', '猛拍', '重击', '砸桌', '拍打'],
  ['拳脚', '重拳', '打斗', '搏斗', '肉搏', '挥拳', '踹飞', '倒地', '摔倒', '撞击'],
  ['棋子', '落子', '下棋', '围棋', '棋盘', '对弈', '博弈'],
  ['钟声', '古钟', '铜钟', '大钟', '撞钟', '丧钟', '晚钟', '晨钟'],
  ['铃铛', '风铃', '铜铃', '玉佩', '环佩', '叮当', '清脆'],
  ['落水', '入水', '扑通', '水花', '溅起', '泼水', '跳水'],
  ['点火', '燃起', '起火', '火球', '烈火', '火焰', '轰然', '爆炸', '爆裂'],
  ['锁链', '铁链', '铁镣', '脚镣', '手铐', '枷锁', '铁索'],
  ['手机', '电话', '来电', '铃声', '震动', '响铃', '座机'],
  ['键盘', '打字', '敲键盘', '电脑', '终端', '按键'],
  ['汽车', '轿车', '急刹', '刹车', '轮胎', '鸣笛', '喇叭', '撞车'],
  ['警笛', '警车', '救护车', '消防车', '呜哇'],
  ['古筝', '琴声', '抚琴', '古琴', '弹琴', '筝鸣', '仙侠', '古风', '山水'],
  ['笛箫', '笛声', '长笛', '玉笛', '箫声', '长箫', '洞箫', '横笛'],
  ['琵琶', '急弦', '杀伐', '武侠', '江湖'],
  ['战鼓', '军鼓', '擂鼓', '鼓声', '沙场', '出征'],
  ['大提琴', '低音提琴', '权谋', '暗算', '城府'],
  ['钢琴', '琴键', '独奏', '都市'],
  ['史诗', '宏大', '壮阔', '交响', '铜管', '决战', '凯旋'],
  ['推理', '侦探', '破案', '线索', '真相', '钟摆', '滴答声'],
  ['科幻', '电子', '合成器', '赛博', '星海', '未来'],
];

// 时间词只做排序加权，单凭“夜/晨”不足以决定自动绑定（免得“深夜大漠”误绑雨声）。
const TIME_PRIMARIES = new Set(['夜', '晨']);
// 情绪词对配乐（music）是核心语义，但对环境声/动作音效不足以单独触发自动绑定
// （免得“紧张地拔剑”误绑心跳声，或“大殿气氛紧张”误绑暴雨）。
const MOOD_PRIMARIES = new Set(['悬疑', '温暖', '悲伤', '紧张', '推进']);
// 通用分类/来源标签不参与用户自建素材的直接子串匹配。
const GENERIC_TAGS = new Set(['本地导入', 'AI 生成', '自动生成', '内置', '音频', '音效', '环境', '环境声', '动作', '动作音效', '音乐', '背景音乐', '配乐']);
const SCENE_MOOD_PLACEHOLDERS = new Set(['', '待导演', '待设定']);

const CATEGORY_TO_TYPES = {
  环境: ['ambient'], 动作: ['sfx'], 关键音效: ['sfx'], 音乐: ['music'], 人物主题: ['music'],
};

function assetTypes(asset) {
  if (asset.type && ['ambient', 'sfx', 'music'].includes(asset.type)) return [asset.type];
  return CATEGORY_TO_TYPES[asset.category] || [];
}

function isBuiltinAsset(asset) {
  return asset?.source === 'builtin' || String(asset?.id || '').startsWith('builtin-');
}

function normalizePromptText(text) {
  return String(text || '').trim().replace(/[\s，。、；：！？""''「」『』（）()—\-·,.!?;:'"]+/g, '').toLowerCase();
}

// Which canonical primaries a text mentions, weighted by how often: novels
// repeat the sounds that matter, so frequency is signal (substring match).
function primariesIn(text) {
  const haystack = String(text || '');
  const hits = new Map();
  for (const [primary, ...variants] of SYNONYM_GROUPS) {
    let count = 0;
    for (const term of [primary, ...variants]) {
      let cursor = haystack.indexOf(term);
      while (cursor !== -1) { count += 1; cursor = haystack.indexOf(term, cursor + term.length); }
    }
    if (count > 0) hits.set(primary, Math.min(count, 3));
  }
  return hits;
}

function scoreAsset(asset, eventPrimaries, usageCount, rawText = '') {
  const tags = new Set(asset.tags || []);
  const name = String(asset.name || '');
  const mood = String(asset.mood || '');
  let semanticScore = 0;
  const matched = [];
  for (const [primary, count] of eventPrimaries) {
    if (tags.has(primary)) { semanticScore += 4 * count; matched.push(primary); }
    else if (mood.includes(primary)) { semanticScore += 3 * count; matched.push(primary); }
    else if (name.includes(primary)) { semanticScore += 2 * count; matched.push(primary); }
  }
  // 专有词字面加权：当素材已命中语义组时，原文直接出现该素材具体标签（如“马蹄/战鼓/古筝/竹林”）
  // 获得精确度加分，确保专用素材优先于泛化回退素材（如脚步/脉冲），且绝不凭空触发误绑。
  if (semanticScore > 0 && rawText) {
    let literalBonus = 0;
    for (const rawTag of tags) {
      const tag = String(rawTag || '').trim();
      if (tag.length < 2 || GENERIC_TAGS.has(tag) || TIME_PRIMARIES.has(tag) || MOOD_PRIMARIES.has(tag)) continue;
      if (rawText.includes(tag)) literalBonus += 2;
    }
    semanticScore += Math.min(6, literalBonus);
  }
  // Sounds already used elsewhere in the project get a small nudge: a
  // consistent sound world reuses its palette.
  const usageBonus = Math.min(2, usageCount || 0);
  return { score: semanticScore + usageBonus, semanticScore, matched };
}

// 项目自导入 / AI 生成的素材往往不在内置同义词表里（如“拔剑出鞘”“纸页撕裂”）：
// 直接对照其 prompt、自定义标签与名称，方便跨场复用自己的素材库。
function scoreProjectAssetDirect(asset, eventText, alreadyMatched) {
  if (isBuiltinAsset(asset)) return { score: 0, matched: [] };
  const text = String(eventText || '').trim();
  if (!text) return { score: 0, matched: [] };
  let score = 0;
  const matched = [];
  const normEvent = normalizePromptText(text);
  const normPrompt = normalizePromptText(asset.prompt);
  if (normPrompt && normEvent && normPrompt === normEvent) {
    score += 12;
    matched.push('描述一致');
  }
  const seen = new Set(alreadyMatched || []);
  for (const rawTag of asset.tags || []) {
    const tag = String(rawTag || '').trim();
    if (tag.length < 2 || GENERIC_TAGS.has(tag) || seen.has(tag)) continue;
    if (text.includes(tag)) {
      score += 4;
      matched.push(tag);
      seen.add(tag);
    }
  }
  const name = String(asset.name || '').trim();
  if (name.length >= 2 && !GENERIC_TAGS.has(name) && !seen.has(name) && text.includes(name)) {
    score += 4;
    matched.push(name);
  }
  return { score, matched };
}

function isStrongPrimary(lineType, primary) {
  if (TIME_PRIMARIES.has(primary)) return false;
  if (lineType !== 'music' && MOOD_PRIMARIES.has(primary)) return false;
  return true;
}

function rankCandidates({ line, candidates, usageCounts = {} } = {}) {
  if (!line || !['ambient', 'sfx', 'music'].includes(line.type)) return [];
  const eventPrimaries = primariesIn(line.text);
  const moodPrimaries = primariesIn(line.mood || '');
  const ranked = [];
  for (const asset of candidates || []) {
    if (!assetTypes(asset).includes(line.type)) continue;
    const usage = scoreAsset(asset, eventPrimaries, usageCounts[asset.id] || 0, line.text);
    const mood = scoreAsset(asset, moodPrimaries, 0, line.mood || '');
    const synonymMatched = [...new Set([...usage.matched, ...mood.matched])];
    const direct = scoreProjectAssetDirect(asset, line.text, synonymMatched);
    const semanticScore = usage.semanticScore + mood.semanticScore + direct.score;
    const score = usage.score + mood.score + direct.score;
    if (score <= 0) continue;
    const matched = [...new Set([...synonymMatched, ...direct.matched])];
    const strongMatched = [
      ...direct.matched,
      ...synonymMatched.filter((primary) => isStrongPrimary(line.type, primary)),
    ];
    ranked.push({
      asset,
      score,
      semanticScore,
      matched,
      strongMatched,
      reason: matched.length ? `匹配：${matched.join('、')}` : '类型匹配',
    });
  }
  ranked.sort((a, b) => b.score - a.score || a.asset.name.localeCompare(b.asset.name, 'zh'));
  return ranked;
}

// Pure: rank candidates for one sound event. candidates are builtin entries
// plus the project's own assets (uploads and generated ones alike).
export function recommendForEvent({ line, candidates, usageCounts = {}, limit = 5 } = {}) {
  return rankCandidates({ line, candidates, usageCounts })
    .slice(0, limit)
    .map(({ asset, score, matched, reason }) => ({ ...asset, score, matched, reason }));
}

export const AUTO_BIND_MIN_SCORE = 4;

// 一键成片自动选材：只接受有明确声学/语义命中且带可播 url 的候选；
// 绝不因“用过一次”或单凭时间词（夜/晨）/非配乐情绪词强行硬凑。
// 配乐（music）在自身描述未命中时，允许退一步参考场景情绪（scene.mood）。
export function pickAssetForEvent({ line, scene = null, candidates = [], usageCounts = {}, minScore = AUTO_BIND_MIN_SCORE } = {}) {
  if (!line || !['ambient', 'sfx', 'music'].includes(line.type)) return null;
  const pickFrom = (targetLine) => rankCandidates({ line: targetLine, candidates, usageCounts })
    .find((entry) => Boolean(entry.asset?.url) && entry.strongMatched.length > 0 && entry.semanticScore >= minScore) || null;
  let picked = pickFrom(line);
  if (!picked && line.type === 'music') {
    const sceneMood = String(scene?.mood || '').trim();
    if (sceneMood && !SCENE_MOOD_PLACEHOLDERS.has(sceneMood)) {
      picked = pickFrom({ ...line, mood: `${line.mood || ''} ${sceneMood}`.trim() });
    }
  }
  if (!picked) return null;
  return { ...picked.asset, score: picked.score, semanticScore: picked.semanticScore, matched: picked.matched, reason: picked.reason };
}
