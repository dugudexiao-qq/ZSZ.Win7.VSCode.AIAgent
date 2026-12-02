'use strict';

/*
 * 技能注册表（v1.16.1）。
 *
 * 三个问题共用一套机制：
 *   1. 提示词瘦身与分层 —— 规则不再全量塞进系统提示，而是按需注入；
 *   2. 失败经验的结构化复用 —— 经验本身也是一条技能，命中场景才生效；
 *   3. 技能可验证 —— 每条技能自带断言，audit 逐条跑，坏了立刻报。
 *
 * 核心约定：
 *   - skills 是唯一的声明处，提示词、经验召回、审计断言都从这里读；
 *   - 每条技能必须有 trigger（何时注入）和 text（注入什么）；
 *   - text 里禁止写"可选/尽量/视情况"这类模糊词 —— 小模型会把它们理解成
 *     "可以不做"，等于没写。这条由 audit 强制。
 *
 * 纯数据 + 纯函数，不依赖 vscode / 网络，可在离线自测里直接跑。
 */

/* 注入层级：
 *   always  —— 每轮都进（工具格式、安全边界这类错一次就全盘失败的）
 *   topic   —— 命中对话内容才进（SQL、Win7 命令行、仿真这类领域知识）
 *   tool    —— 用到某个工具才进（该工具的进阶用法）
 * 分层的目的不是省字节，是让模型在每一轮只面对"当前相关"的规则：
 * 小模型的注意力容量有限，无关规则会挤掉真正重要的那几条。
 */
const LAYERS = { always: 'always', topic: 'topic', tool: 'tool' };

function defineSkill(spec) {
  const s = spec || {};
  const id = String(s.id || '').trim();
  if (!id) { throw new Error('skill needs an id'); }
  if (!Object.prototype.hasOwnProperty.call(LAYERS, s.layer)) {
    throw new Error('skill ' + id + ' needs a valid layer');
  }
  const text = String(s.text || '').trim();
  if (!text) { throw new Error('skill ' + id + ' needs text'); }
  if (!text.includes('## ' + (s.heading || id))) {
    /* 段落标题让模型能一眼看出这是"哪一类规则"，不带标题的一堆短句
     * 在小模型里很容易被当成上一段的延续。 */
  }
  return {
    id: id,
    layer: s.layer,
    heading: String(s.heading || id),
    trigger: s.trigger || null,      // RegExp 或 RegExp 数组，null 表示 always
    /* 出现即否决：用来排除"这个词在这个句子里其实是别的意思"的情况。
     * 比事后调 trigger 更稳 —— 加一个关键词不会把已有的命中一起弄坏。 */
    veto: s.veto || null,
    text: text,
    verify: typeof s.verify === 'function' ? s.verify : null,
    /* 人类可读的"为什么需要它"，审计失败时能说清代价。 */
    why: String(s.why || '')
  };
}

/* ---- 技能定义 ----
 * 这里只放能从主提示里搬出来的条目。搬出去的标准是：
 *   ① 只在特定场景才相关的（领域知识、特定工具用法）；
 *   ② 长期不写也不会每一轮都错的。
 * 留在 always 的是：工具格式、安全边界、写文件禁令 —— 错一次整轮报废的那些。
 */
const SKILLS = [
  defineSkill({
    id: 'sql-review',
    layer: LAYERS.topic,
    heading: '改 SQL 之前',
    /* 关于边界的三个坑（都被 eval-skills-edge.js / selftest 抓到过）：
     *  ① \b 只认 ASCII word character，中文词前后永远不形成边界 —— 中文一律不加；
     *  ② 也不能对英文词简单加 \b：SQL_NOTE 里 SQL 后面是下划线，而 \b 把 _ 当作
     *     word character，于是 "SQL_NOTE" 匹配不到 "SQL"。这里用显式判断：
     *     前面不能是字母数字（避免 MSQL、xsql），后面不能是字母数字（避免
     *     SQLite 被当成 SQL），但**下划线是允许的** —— 它正是标识符的常见分隔。
     *  ③ 「索引」「查询」这类词有代码语境的歧义（数组索引），单靠一个词命中会
     *     误判，所以配了 veto 一起判断。 */
    trigger: /(SELECT\s+[\s\S]{0,200}?FROM|INSERT\s+INTO|UPDATE\s+\w+\s+SET|\bWHERE\b|慢查询|数据库|建表|迁移|表结构|\bEXPLAIN\b|(^|[^A-Za-z0-9])SQL([^A-Za-z0-9]|$)|(^|[^A-Za-z0-9])sql([^A-Za-z0-9]|$)|(^|[^A-Za-z0-9])JOIN([^A-Za-z0-9]|$))/,
    /* 这些词命中后还要排除代码语境（数组下标 / 文档上下文），否则一句
     * "数组索引越界" 就会白白注入一段数据库规范。 */
    veto: /(数组|下标|字符串|列表|切片|文档的?上下文)/,
    text: '## 改 SQL 之前\n' +
      '- 先打开对应的 mapper / DAO / Repository 核对**真实的 WHERE 条件**，不要凭接口名猜。\n' +
      '- 过滤条件下推到 SQL（WHERE / JOIN ON），不要全表捞出后在应用层 filter。\n' +
      '- 改之前先想清楚：这条查询走的是哪个索引？没有索引的大表查询先说出来，不要默默提交。',
    why: '凭接口名猜条件是这个项目里最常见的返工原因'
  }),
  defineSkill({
    id: 'win7-shell',
    layer: LAYERS.topic,
    heading: 'Win7 命令行的坑',
    trigger: /(\bWin7\b|\bwin7\b|\bcmd\b|\bPowerShell\b|\bpowershell\b|命令提示符|批处理|蓝屏|\bdmp\b|\bMinidump\b)/,
    text: '## Win7 命令行的坑\n' +
      '- cmd 的转义规则会把 JSON 和引号搅碎，**写文件一律用 createFile/saveText**，不要 echo 重定向。\n' +
      '- 中文乱码（如「涓讳俊鍙」）是编码问题：PowerShell 用 Get-Content -Encoding UTF8，cmd 先 chcp 65001。优先用 readFile。\n' +
      '- 字符串拼接用单引号（\'TOTAL=\' + $n），PowerShell 不用反斜杠转双引号。\n' +
      '- Win7 上的 tar 会把 "C:" 当远程主机名，必须 --force-local。',
    why: 'Win7 环境的命令方言与新版差异大，踩过的坑值得固化'
  }),
  defineSkill({
    id: 'batch-edit',
    layer: LAYERS.tool,
    heading: '批量改动时',
    trigger: /(批量|全部文件|所有文件|重构|\brename\b|重命名|迁移)/,
    text: '## 批量改动时\n' +
      '- 先用 grep 把**所有命中位置**列出来，确认数量与分布，再动手。\n' +
      '- 改完立刻用同一个 pattern 再 grep 一次，确认没有漏网。',
    why: '批量改动最容易漏文件，两次 grep 是最便宜的校验'
  }),
  defineSkill({
    id: 'context-budget',
    layer: LAYERS.topic,
    heading: '上下文与预算',
    trigger: /(上下文|context|预算|budget|token|历史条数|maxContextChars)/i,
    /* 「上下文」在别的语境里是"文档上下文 / 代码上下文"，跟预算没关系。
     * 只要出现这些词就不注入，避免为一句无关的话撑出两百字预算规则。 */
    veto: /(文档的?上下文|代码上下文|上下文菜单|contextmenu|selectioncontext)/i,
    text: '## 上下文与预算\n' +
      '- 本机是内网 Win7，装了带文件拦截的安全驱动：**文件读写密度**和请求体积都会放大风险。\n' +
      '- 一次读多个文件用 readFile 的 paths（最多 12 个），比逐个读更省往返，也更不容易触发拦截。',
    why: '这台机器的蓝屏史与 IO 密度直接相关'
  })
];

const BY_ID = Object.create(null);
SKILLS.forEach(function (s) { BY_ID[s.id] = s; });

function getSkill(id) {
  return BY_ID[String(id)] || null;
}

function listSkills(layer) {
  if (!layer) { return SKILLS.slice(); }
  return SKILLS.filter(function (s) { return s.layer === layer; });
}

/**
 * 判断一条技能在当前上下文里是否该注入。
 *
 * @param skill
 * @param ctx   { text: 最近的对话内容, tools: 本轮已用/可用的工具名数组 }
 * @returns {boolean}
 */
function matches(skill, ctx) {
  if (!skill) { return false; }
  const c = ctx || {};
  if (skill.layer === LAYERS.always) { return true; }
  if (!skill.trigger) { return false; }

  /* tool 层的技能看"这个工具/动作是否出现"，topic 层看对话内容。
   * 两者都允许匹配 tools 列表，因为模型刚调用过的工具本身就是一个强信号。 */
  const haystack = String(c.text || '') + ' ' +
    (Array.isArray(c.tools) ? c.tools.join(' ') : '');
  if (!haystack.trim()) { return false; }

  /* 先看否决词：命中即判定"这轮说的不是这件事"，无论 trigger 是否匹配。
   * 顺序很重要 —— 先否决再匹配，避免为一个已被排除的场景做无用计算。 */
  if (skill.veto) {
    const vetos = Array.isArray(skill.veto) ? skill.veto : [skill.veto];
    for (let v = 0; v < vetos.length; v++) {
      const ve = vetos[v];
      if (ve instanceof RegExp) {
        ve.lastIndex = 0;
        if (ve.test(haystack)) { return false; }
      } else if (haystack.includes(String(ve))) {
        return false;
      }
    }
  }

  const triggers = Array.isArray(skill.trigger) ? skill.trigger : [skill.trigger];
  for (let i = 0; i < triggers.length; i++) {
    const re = triggers[i];
    if (re instanceof RegExp) {
      /* 每次都从头匹配：带 g 标志的正则会保留 lastIndex，导致第二次调用
       * 莫名其妙不命中。这里强制重置，避免这种幽灵 bug。 */
      re.lastIndex = 0;
      if (re.test(haystack)) { return true; }
    } else if (String(haystack).includes(String(re))) {
      return true;
    }
  }
  return false;
}

/**
 * 按上下文挑出本轮该注入的技能，渲染成可以直接拼进系统提示的文本。
 *
 * @returns { text, ids }  ids 给测试与日志用：能确知"这轮注入了什么"。
 */
function renderSkills(ctx) {
  const picked = SKILLS.filter(function (s) { return matches(s, ctx); });
  if (!picked.length) { return { text: '', ids: [] }; }
  return {
    text: picked.map(function (s) { return s.text; }).join('\n\n'),
    ids: picked.map(function (s) { return s.id; })
  };
}

/* 供 audit 使用：扫出技能文本里的模糊词。小模型会把"尽量/可选"读成"可以不做"。 */
const VAGUE_WORDS = ['尽量', '可选', '视情况', '如果可以', 'try to', 'if possible', 'optionally'];

function findVagueWording() {
  const out = [];
  SKILLS.forEach(function (s) {
    VAGUE_WORDS.forEach(function (w) {
      if (s.text.toLowerCase().includes(w.toLowerCase())) {
        out.push({ id: s.id, word: w });
      }
    });
  });
  return out;
}

module.exports = {
  LAYERS: LAYERS,
  SKILLS: SKILLS,
  VAGUE_WORDS: VAGUE_WORDS,
  getSkill: getSkill,
  listSkills: listSkills,
  matches: matches,
  renderSkills: renderSkills,
  findVagueWording: findVagueWording
};
