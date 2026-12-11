'use strict';

/*
 * Standing rules + hard constraints.
 * Pure logic, no vscode / no network, so it can be unit-tested offline.
 *
 * Three layers, from softest to hardest:
 *   1. defaultRules  - settings.json, ships with the extension (can be committed)
 *   2. memoryRules   - ExtensionContext.globalState, follows the user across sessions
 *   3. constraints   - settings.json, enforced in CODE before a tool ever runs
 * Layer 3 always wins over 1 and 2. A prompt is a request, not a security boundary.
 */

const { normalizeLessons } = require('./lessons');
/* v1.19.2：大段固定文案单独成文件，本模块只负责按条件拼装。 */
const promptText = require('./promptText');

const MAX_RULES = 20;
const MAX_RULE_CHARS = 200;

const DEFAULT_CONSTRAINTS = {
  readOnly: true,
  deniedTools: ['insertText'],
  allowedReadGlobs: ['**/*'],
  requireToolApproval: false,
  confirmWrite: false
};

function sanitizeRule(text) {
  return String(text === undefined || text === null ? '' : text)
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, MAX_RULE_CHARS);
}

/* v1.18.1：分拣规则，把"被丢弃/被截断"的事实摊开来给用户看。
 *
 * 以前 normalizeRules 静默 slice 到 MAX_RULES，第 21 条起凭空消失，
 * 而界面上还好好列着 —— 用户写了一条规则、AI 根本没收到，这就是
 * "我说了它不听"最隐蔽的一种。现在返回 dropped / truncated 两份清单，
 * 由调用方（规则管理器）明确告知用户。 */
function normalizeRulesDetailed(list) {
  const out = [];
  const seen = Object.create(null);
  const dropped = [];
  const truncated = [];
  const arr = Array.isArray(list) ? list : [];
  for (let i = 0; i < arr.length; i++) {
    const raw = String(arr[i] === undefined || arr[i] === null ? '' : arr[i]);
    if (raw.trim().length > MAX_RULE_CHARS) {
      truncated.push(raw.trim());
    }
    /* 超过条数上限的，后面全部记进 dropped（而不是悄悄 break）。 */
    if (out.length >= MAX_RULES) {
      if (raw.trim()) { dropped.push(raw.trim()); }
      continue;
    }
    const rule = sanitizeRule(arr[i]);
    if (!rule) { continue; }
    const key = rule.toLowerCase();
    if (seen[key]) { continue; }
    seen[key] = true;
    out.push(rule);
  }
  return { rules: out, dropped: dropped, truncated: truncated };
}

function normalizeRules(list) {
  const out = [];
  const seen = Object.create(null);
  const arr = Array.isArray(list) ? list : [];
  for (let i = 0; i < arr.length && out.length < MAX_RULES; i++) {
    const rule = sanitizeRule(arr[i]);
    if (!rule) { continue; }
    const key = rule.toLowerCase();
    if (seen[key]) { continue; }
    seen[key] = true;
    out.push(rule);
  }
  return out;
}

function normalizeConstraints(input) {
  const c = input && typeof input === 'object' ? input : {};
  const denied = Array.isArray(c.deniedTools)
    ? c.deniedTools.map(function (t) { return String(t).trim(); }).filter(Boolean)
    : DEFAULT_CONSTRAINTS.deniedTools.slice();
  const globs = Array.isArray(c.allowedReadGlobs) && c.allowedReadGlobs.length
    ? c.allowedReadGlobs.map(function (g) { return String(g); }).filter(Boolean)
    : DEFAULT_CONSTRAINTS.allowedReadGlobs.slice();
  return {
    readOnly: c.readOnly !== false,
    deniedTools: denied,
    allowedReadGlobs: globs.length ? globs : DEFAULT_CONSTRAINTS.allowedReadGlobs.slice(),
    requireToolApproval: Boolean(c.requireToolApproval),
    confirmWrite: false,
    subtaskMode: c.subtaskMode !== false,
    /* 计划模式（v1.15.0）：off 正常执行 / on 先出计划 / readOnly 计划内只读。
     * 三种取值不是一个布尔开关，因为「排计划」和「计划期间不许改」是两件事。 */
    planMode: (c.planMode === 'on' || c.planMode === 'readOnly') ? c.planMode : 'off'
  };
}

/* Minimal glob matcher: supports '*' (within a segment) and '**' (any depth).
 * Everything else is treated literally. Node 16 / no dependencies. */
function globToRegExp(glob) {
  const g = String(glob || '').replace(/\\/g, '/');
  let src = '^';
  for (let i = 0; i < g.length; i++) {
    const ch = g.charAt(i);
    if (ch === '*') {
      if (g.charAt(i + 1) === '*') {
        if (g.charAt(i + 2) === '/') { src += '(?:.*/)?'; i += 2; }
        else { src += '.*'; i += 1; }
      } else {
        src += '[^/]*';
      }
    } else if ('\\^$.|+?()[]{}'.indexOf(ch) !== -1) {
      src += '\\' + ch;
    } else {
      src += ch;
    }
  }
  return new RegExp(src + '$', 'i');
}

function isPathAllowed(relPath, patterns) {
  const rel = String(relPath || '').replace(/\\/g, '/').replace(/^\.\//, '');
  const list = Array.isArray(patterns) && patterns.length ? patterns : DEFAULT_CONSTRAINTS.allowedReadGlobs;
  return list.some(function (pattern) { return globToRegExp(pattern).test(rel); });
}

function describeConstraints(raw) {
  const c = normalizeConstraints(raw);
  const lines = [];
  if (c.readOnly) { lines.push('只读模式：文件写入工具 insertText / saveText / createFile 会被拦截；注意 runCommand 不受只读模式限制，仍可执行本机命令'); }
  if (c.deniedTools.length) { lines.push('禁用的工具：' + c.deniedTools.join('、')); }
  const unrestricted = c.allowedReadGlobs.length === 1 && c.allowedReadGlobs[0] === '**/*';
  if (!unrestricted) { lines.push('文件读取工具只允许读取匹配这些模式的文件：' + c.allowedReadGlobs.join('、')); }
  if (c.requireToolApproval) { lines.push('每次工具调用都需要用户逐次确认（这是独立于「命令确认」开关的工具审批，关闭命令确认不会关闭它）'); }
  /* v1.15.3：写入前不再弹窗——「写入：可写」本身就是授权。 */
  lines.push('写入：授权即可写，落盘前不再弹窗（要逐次把关请用计划模式：写前先交 change 申请）');
  lines.push('计划模式：' + (c.planMode === 'on'
    ? '开启（先写计划再动手；动手前一次写操作要先提交 change 申请，等你批准后才真正执行）'
    : c.planMode === 'readOnly'
      ? '开启 · 计划内只读（本轮不写任何文件、不跑修改类命令，只调研并给出计划）'
      : '关闭（直接执行；菜单里可开启）'));
  lines.push('子任务模式：' + (c.subtaskMode === false
    ? '关闭（runSubtask 不可用；菜单里可开启）'
    : '开启（可用 runSubtask 委派独立子任务，有数量与嵌套上限）'));
  lines.push('路径限制只适用于文件读写工具（readFile/importFile/saveText/createFile/insertText）：仅工作区内相对路径、拒绝二进制和超过 200 KB 的文件。runCommand 执行本机命令，不受此工作区路径限制——目标可以在工作区内外，它只受「命令确认开关」和「Shell 总开关」约束');
  return lines;
}

function compileSystemPrompt(params) {
  const p = params || {};
  const base = String(p.basePrompt || '').trim();
  const memoryEnabled = p.rememberRules !== false;
  const defaults = normalizeRules(p.defaultRules);
  const memory = memoryEnabled ? normalizeRules(p.memoryRules) : [];
  // Defaults come first, so a remembered rule can never silently override a
  // project-wide rule with the same text; duplicates are removed either way.
  const all = normalizeRules(defaults.concat(memory));
  const sections = [];
  if (base) { sections.push(base); }

  const ruleBlock = renderRuleBlock(p, all);
  if (ruleBlock) { sections.push(ruleBlock); }

  const lessonBlock = renderLessonBlock(p.lessons, memoryEnabled);
  if (lessonBlock) { sections.push(lessonBlock); }

  /* v1.23.0：会话级经验（用户手动设置、只在本对话生效）。单独成段、全量
   * 注入 —— 用户手写的就是让它在这一场对话里逐条遵守，不做场景召回。 */
  const sessionLessonBlock = renderSessionLessonBlock(p.sessionLessons);
  if (sessionLessonBlock) { sections.push(sessionLessonBlock); }

  // AGENTS.md (workspace root) is injected verbatim under a wrapper that
  // pins it below the hard constraints. No file -> no section.
  const agentsMd = String(p.agentsMd || '').trim();
  if (agentsMd) { sections.push(agentsMd); }

  // Shell-syntax rules (which shells exist on this machine, which dialect to
  // write, per-shell do/don't). Generated by shellEnv.js and passed in so
  // this module stays free of child_process.
  const shellSection = String(p.shellSection || '').trim();
  if (shellSection) { sections.push(shellSection); }

  const constraintBlock = renderConstraintBlock(p.constraints);
  if (constraintBlock) { sections.push(constraintBlock); }

  // Injected regardless of the user's basePrompt so tool capabilities are
  // always discoverable, even if their systemPrompt predates createFile.
  sections.push(promptText.TOOLS_SECTION);

  /* v1.16.1：领域技能与场景规则不再全量塞进系统提示，改成按本轮对话内容
   * 命中才注入（见 skills.js）。上面 always 段只留下"错一次就整轮报废"的：
   * 工具格式、安全边界、写文件禁令。其余（Win7 命令方言、SQL 改法、批量改动）
   * 移到 topic/tool 层，用小模型的注意力换准确率。 */
  const skillSection = String(p.skillSection || '').trim();
  if (skillSection) { sections.push(skillSection); }

  // Subtask mode is opt-out. Advertise the tool only when enabled, but always
  // state the boundary so a model that guesses the tool name learns why it was
  // blocked when the switch is off.
  sections.push(p.subtaskMode === false
    ? promptText.SUBTASK_OFF_SECTION
    : promptText.SUBTASK_ON_SECTION);

  sections.push(promptText.WORK_STYLE_SECTION);

  const planBlock = renderPlanModeBlock(p.constraints);
  if (planBlock) { sections.push(planBlock); }

  sections.push(promptText.PRIORITY_SECTION);

  // A small model cannot "browse" a repo the way a large one does. Handing it
  // the file list up front removes the blind listFiles rounds that used to eat
  // the tool budget before any real work started.
  const digest = String(p.workspaceDigest || '').trim();
  if (digest) {
    sections.push(
      '## 工作区文件（扩展自动提供，可能不完整）\n' +
      '- 路径都是相对工作区根目录的，可直接用于 readFile / saveText / createFile。\n' +
      '- 列表不全时用 listFiles 查，不要凭猜测编造路径。\n' + digest
    );
  }
  return sections.join('\n\n');
}

/* ---- 各段的渲染（从 compileSystemPrompt 拆出，v1.19.2）----
 *
 * 拆的理由：那个函数 176 行里，一半是"按条件决定加不加某段"，另一半是
 * 大段固定文案。文案搬去 promptText.js，条件判断留在下面几个小函数里，
 * 每段都能单独看懂、单独改。 */

/* 用户硬性要求（项目 > 工作区 > 长期）。
 *
 * v1.18.1：规则段改"强约束"写法。
 * 原来是一句"## 长期通用要求（…优先于你的默认习惯）"+ 编号列表。
 * 问题在于它长得像背景资料，而后面还有 900+ 字的工具说明和 600+ 字的
 * 工作方式 —— 小模型按篇幅分配注意力，一条 30 字的规则很容易被淹掉。
 *
 * 现在：① 用分隔线把它框成一块独立的硬约束；② 明说"违反即任务失败"，
 * 这比"请遵守"的约束力强得多；③ 层级从高到低排：项目规则 > 工作区规则
 * > 长期规则，让模型一眼看出哪条更硬。 */
function renderRuleBlock(p, allRules) {
  const projectRules = normalizeRules(p.projectRules);
  const workspaceRules = normalizeRules(p.workspaceRules);
  if (!allRules.length && !projectRules.length && !workspaceRules.length) { return ''; }

  const lines = [];
  if (projectRules.length) {
    lines.push('【本项目必须遵守（换工作区后失效）】');
    projectRules.forEach(function (r, i) { lines.push('  ' + (i + 1) + '. ' + r); });
  }
  if (workspaceRules.length) {
    lines.push('【当前工作区规则（只在这个目录生效）】');
    workspaceRules.forEach(function (r, i) { lines.push('  ' + (i + 1) + '. ' + r); });
  }
  if (allRules.length) {
    lines.push('【长期通用要求（对所有项目生效）】');
    allRules.forEach(function (r, i) { lines.push('  ' + (i + 1) + '. ' + r); });
  }
  return '============================ 用户硬性要求 ============================\n' +
    '以下每一条都是用户的明确要求。**违反其中任何一条，这次回答就算失败**，' +
    '不是"可以商量的建议"。动手前先扫一遍，产出前再核对一遍。\n' +
    lines.join('\n') + '\n' +
    '=====================================================================';
}

/* Lessons learned from earlier tool failures that were actually fixed.
 * They live in their own store and their own section: they never consume the
 * user's rule slots, and they are visibly distinguishable from what the user
 * explicitly asked for (a wrong lesson must be deletable on its own). */
function renderLessonBlock(rawLessons, memoryEnabled) {
  const lessons = memoryEnabled ? normalizeLessons(rawLessons) : [];
  if (!lessons.length) { return ''; }
  return '## 经验教训（历次执行中自动总结，下次直接照做，不要重复踩同一个坑）\n' +
    lessons.map(function (l, i) { return (i + 1) + '. ' + l.text; }).join('\n');
}

/* v1.23.0：会话级经验。用户手写在当前对话里设的，只在这一场生效，
 * 与上面的"自动总结"经验分开。全量注入、不受场景召回过滤。 */
function renderSessionLessonBlock(rawLessons) {
  const lessons = normalizeLessons(rawLessons);
  if (!lessons.length) { return ''; }
  return promptText.SESSION_LESSON_HEADER + '\n' +
    lessons.map(function (l, i) { return (i + 1) + '. ' + l.text; }).join('\n');
}

function renderConstraintBlock(rawConstraints) {
  const lines = describeConstraints(rawConstraints);
  if (!lines.length) { return ''; }
  return '## 运行约束（由扩展在工具执行层强制拦截，不要尝试绕过；被拒绝时改用已有信息回答）\n' +
    lines.map(function (line) { return '- ' + line; }).join('\n');
}

function renderPlanModeBlock(rawConstraints) {
  const planMode = rawConstraints && rawConstraints.planMode ? rawConstraints.planMode : 'off';
  if (planMode !== 'on' && planMode !== 'readOnly') { return ''; }
  const parts = [planMode === 'readOnly'
    ? promptText.PLAN_READONLY_SECTION
    : promptText.PLAN_ON_SECTION];
  parts.push(promptText.PLAN_CHANGE_ORDER_SECTION);
  return parts.join('\n\n');
}

/* The actual gate. Called BEFORE any tool function is invoked. */
function checkToolCall(call, rawConstraints) {
  const c = normalizeConstraints(rawConstraints);
  const tool = String(call && call.tool || '');
  const args = call && call.args && typeof call.args === 'object' ? call.args : {};
  if (!tool) { return { allowed: false, reason: '空的工具名' }; }
  /* 工具名大小写不敏感：settings.json 里写成 InsertText 也能拦住，
   * 否则黑名单只差一个字母就失效。 */
  const lowered = tool.toLowerCase();
  if (c.deniedTools.some(function (t) { return String(t).toLowerCase() === lowered; })) {
    return { allowed: false, reason: '工具 ' + tool + ' 已在 win7Agent.constraints.deniedTools 中被禁用' };
  }
  if (tool === 'runSubtask' && c.subtaskMode === false) {
    return { allowed: false, reason: '子任务模式未开启（win7Agent.subtaskMode=false）；请在菜单中开启后再调用' };
  }
  /* 拦截顺序即优先级（v1.15.3）：全局只读 > 计划只读。
   * 以前计划只读排在前面，两者同时成立时报的是「计划模式正在生效，等你确认
   * 后再执行」——暗示确认一下就能写，其实全局只读还压着，用户点一百次也没用。
   * 先报真正卡死的那一条，模型才不会白等确认。 */
  if ((tool === 'insertText' || tool === 'saveText' || tool === 'createFile') && c.readOnly) {
    return {
      allowed: false,
      reason: '只读模式（win7Agent.constraints.readOnly = true），禁止写入或新建文件' +
        (c.planMode === 'readOnly'
          ? '；计划模式（计划内只读）同时生效，确认计划也不会解开——需要先打开「写入：可写」。'
          : '')
    };
  }
  /* 计划内只读：只拦「写」，不拦 runSubtask。
   * 子任务只读、只回传结论，计划阶段用它去调研完全合理；以前顺手把
   * runSubtask 也拦了，结果是「子任务：开」的按钮亮着却调不动。
   * 报错里点明「不要用 runCommand 绕过」，否则模型会改去跑命令改文件。 */
  if (c.planMode === 'readOnly' && (tool === 'insertText' || tool === 'saveText' || tool === 'createFile')) {
    return {
      allowed: false,
      reason: '计划模式（计划内只读）正在生效：本轮只能调研与出计划，' + tool + ' 被拦截。' +
        '不要改用 runCommand 绕过；请把这次改动写进计划，等你确认后再执行。'
    };
  }
  if (tool === 'readFile' || tool === 'importFile') {
    const rel = String(args.path || '');
    if (!rel) { return { allowed: false, reason: tool + ' 缺少 args.path' }; }
    if (!isPathAllowed(rel, c.allowedReadGlobs)) {
      return { allowed: false, reason: '路径 ' + rel + ' 不在 win7Agent.constraints.allowedReadGlobs 白名单内' };
    }
  }
  return { allowed: true, reason: '' };
}

module.exports = {
  MAX_RULES: MAX_RULES,
  MAX_RULE_CHARS: MAX_RULE_CHARS,
  normalizeRulesDetailed: normalizeRulesDetailed,
  MAX_RULE_CHARS: MAX_RULE_CHARS,
  DEFAULT_CONSTRAINTS: DEFAULT_CONSTRAINTS,
  sanitizeRule: sanitizeRule,
  normalizeRules: normalizeRules,
  normalizeConstraints: normalizeConstraints,
  globToRegExp: globToRegExp,
  isPathAllowed: isPathAllowed,
  describeConstraints: describeConstraints,
  compileSystemPrompt: compileSystemPrompt,
  checkToolCall: checkToolCall
};
