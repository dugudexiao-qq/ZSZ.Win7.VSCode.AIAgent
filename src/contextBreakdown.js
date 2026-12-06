'use strict';

/*
 * 上下文用量分解（v1.19.0）。
 *
 * 需求：把"用了多少"拆成"谁占的"，像一条堆叠色条 + 分类清单：
 *   系统提示词 / 工具及子智能体 / 对话消息 / 经验与规则 / 技能
 *
 * 设计取舍：
 *
 * ① **不做估算，按最终字符串量。**
 *    模型真正收到的是 compileSystemPrompt 拼出来的那一整串。要拆它，
 *    就必须对同一份字符串分段。另算一套"理论占用"没有意义 —— 一旦和
 *    实际拼装逻辑不一致，面板上的数字就是假的。
 *
 * ② 拆法是"按段落标题切"，而不是复算各段长度。
 *    复算要重复一遍 compileSystemPrompt 的全部条件（memoryEnabled、
 *    subtaskMode、有没有 AGENTS.md…），漏一个条件就错一段。
 *    按标题切只需要知道标题长什么样，实际切多少就是多少。
 *    唯一的耦合是标题文案：改标题会让归因落到"其他"。
 *    为此下面的 PATTERNS 用宽松匹配，并对未识别的段落兜底归类。
 *
 * ③ token 数用字符数估算（约 1 token ≈ 1.6 个中文字符）。
 *    只是给人看量级的，不参与任何裁剪决策 —— 裁剪仍按字符预算走。
 */

/* 段落标题 → 分类。顺序即匹配优先级（先匹配先说）。
 * 用宽松正则：标题常被改措辞（"## 工作方式（重要…）"），不能钉死整串。 */
const SEGMENTS = [
  { key: 'rules', label: '规则与记忆', pattern: /用户硬性要求|长期通用要求|本项目必须遵守|当前工作区规则/ },
  { key: 'tools', label: '工具及子智能体', pattern: /^##\s*工具能力|^##\s*子任务模式/m },
  { key: 'prompt', label: '系统提示词', pattern: /^##\s*(运行约束|Shell|优先级|工作方式)/m },
  { key: 'skills', label: '技能', pattern: /^#{2,3}\s*(技能|领域技能)/m },
  { key: 'lessons', label: '经验', pattern: /^##\s*经验教训/m },
  { key: 'agents', label: '项目约定', pattern: /AGENTS\.md/ }
];

/* 段落切分：
 * 系统提示里两个层级的分隔都在行首 —— "## " 标题和 "==== 用户硬性要求 ====" 线。
 * 按这些位置切成若干块，每块单独归因。 */
function splitSegments(text) {
  const src = String(text || '');
  const out = [];
  const lines = src.split('\n');
  let buf = [];

  function flush() {
    if (!buf.length) { return; }
    const chunk = buf.join('\n');
    if (chunk.trim()) { out.push(chunk); }
    buf = [];
  }

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    /* 分隔线（==== 用户硬性要求 ====）本身开一个新段：它前面是 basePrompt，
     * 后面是规则块，必须分开算。 */
    const isRuleFence = /^=+\s*\S+\s*=+$/.test(line);
    /* 第一行的 "## " 不该切：切出来的空块没有意义，flush 也不会推空块。
     * 用 buf 是否为空判断"是不是开头"，比另记一个游标简单。 */
    const isH2 = /^##\s+/.test(line) && buf.length > 0;
    if (isRuleFence || isH2) { flush(); }
    buf.push(line);
    if (isRuleFence) { flush(); }
  }
  flush();
  return out;
}

function classify(chunk) {
  const text = String(chunk || '');
  for (let i = 0; i < SEGMENTS.length; i++) {
    if (SEGMENTS[i].pattern.test(text)) { return SEGMENTS[i]; }
  }
  /* 没认出来：归"系统提示词"。它几乎总是 basePrompt 或紧邻的引导语，
   * 归到这里比单开一个"其他"更接近真相，也不会吓用户一跳。 */
  return { key: 'prompt', label: '系统提示词' };
}

/** 字符数 → token 估算。中文约 1.6 字符/token，英文约 4。混排取中间值。 */
function estimateTokens(chars) {
  const n = Number(chars) || 0;
  if (n <= 0) { return 0; }
  return Math.max(1, Math.round(n / 1.6));
}

/**
 * 把一次真实请求拆成"谁占了多少"。
 *
 * @param {object} input
 *   systemPrompt  最终拼出的系统提示（字符串）
 *   messages      实际发出去的消息数组（含 system 以外的那些）
 *   toolsChars    工具定义占的字符数（若工具 schema 另发，不计入 system）
 * @returns { total, categories: [{key,label,chars,tokens,percent}] }
 */
function breakdown(input) {
  const p = input || {};
  const sys = String(p.systemPrompt || '');
  const messages = Array.isArray(p.messages) ? p.messages : [];
  const toolsChars = Math.max(0, Number(p.toolsChars) || 0);

  const buckets = Object.create(null);
  function add(key, label, chars) {
    if (!buckets[key]) { buckets[key] = { key: key, label: label, chars: 0, tokens: 0, percent: 0 }; }
    buckets[key].chars += chars;
  }

  /* ① 系统提示按段落切。 */
  let sysTotal = 0;
  splitSegments(sys).forEach(function (chunk) {
    sysTotal += chunk.length;
    const seg = classify(chunk);
    add(seg.key, seg.label, chunk.length);
  });
  /* 切分理论上不会丢字符，但真的丢了也要能看见 —— 差额补进"系统提示词"。 */
  if (sysTotal < sys.length) { add('prompt', '系统提示词', sys.length - sysTotal); }

  /* ② 对话消息：按角色分。用户/助手都算"对话消息"，工具结果单列成
   *    "工具及子智能体" —— 那是工具跑出来的东西，跟人说的话性质不同，
   *    而且常常是大头，混在一起就看不出问题在哪。 */
  messages.forEach(function (m) {
    if (!m) { return; }
    const len = typeof m.content === 'string' ? m.content.length
      : Array.isArray(m.content) ? JSON.stringify(m.content).length : 0;
    if (!len) { return; }
    if (m.role === 'tool' || m.role === 'function') {
      add('tools', '工具及子智能体', len);
    } else if (m.role === 'system') {
      add('prompt', '系统提示词', len);
    } else {
      add('dialogue', '对话消息', len);
    }
  });

  /* ③ 工具 schema 单独发的那些。 */
  if (toolsChars) { add('tools', '工具及子智能体', toolsChars); }

  const list = Object.keys(buckets).map(function (k) { return buckets[k]; });
  list.forEach(function (b) { b.tokens = estimateTokens(b.chars); });
  const total = list.reduce(function (n, b) { return n + b.chars; }, 0);
  list.forEach(function (b) { b.percent = total > 0 ? (b.chars / total) * 100 : 0; });
  /* 占比大的排前面：用户想先看到"谁最占地方"。 */
  list.sort(function (a, b) { return b.chars - a.chars; });

  return { total: total, totalTokens: estimateTokens(total), categories: list };
}

module.exports = {
  SEGMENTS: SEGMENTS,
  splitSegments: splitSegments,
  classify: classify,
  estimateTokens: estimateTokens,
  breakdown: breakdown
};
