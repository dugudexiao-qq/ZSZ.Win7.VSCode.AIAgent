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
  /* v1.18.1：规则段改"强约束"写法。
   *
   * 原来是一句"## 长期通用要求（…优先于你的默认习惯）"+ 编号列表。
   * 问题在于它长得像背景资料，而后面还有 900+ 字的工具说明和 600+ 字的
   * 工作方式 —— 小模型按篇幅分配注意力，一条 30 字的规则很容易被淹掉。
   *
   * 现在：① 用分隔线把它框成一块独立的硬约束；② 明说"违反即任务失败"，
   * 这比"请遵守"的约束力强得多；③ 层级从高到低排：项目规则 > 工作区规则
   * > 长期规则，让模型一眼看出哪条更硬。 */
  const projectRules = normalizeRules(p.projectRules);
  const workspaceRules = normalizeRules(p.workspaceRules);
  if (all.length || projectRules.length || workspaceRules.length) {
    const lines = [];
    if (projectRules.length) {
      lines.push('【本项目必须遵守（换工作区后失效）】');
      projectRules.forEach(function (r, i) { lines.push('  ' + (i + 1) + '. ' + r); });
    }
    if (workspaceRules.length) {
      lines.push('【当前工作区规则（只在这个目录生效）】');
      workspaceRules.forEach(function (r, i) { lines.push('  ' + (i + 1) + '. ' + r); });
    }
    if (all.length) {
      lines.push('【长期通用要求（对所有项目生效）】');
      all.forEach(function (r, i) { lines.push('  ' + (i + 1) + '. ' + r); });
    }
    sections.push(
      '============================ 用户硬性要求 ============================\n' +
      '以下每一条都是用户的明确要求。**违反其中任何一条，这次回答就算失败**，' +
      '不是"可以商量的建议"。动手前先扫一遍，产出前再核对一遍。\n' +
      lines.join('\n') + '\n' +
      '====================================================================='
    );
  }
  // Lessons learned from earlier tool failures that were actually fixed.
  // They live in their own store and their own section: they never consume the
  // user's rule slots, and they are visibly distinguishable from what the user
  // explicitly asked for (a wrong lesson must be deletable on its own).
  const lessons = memoryEnabled ? normalizeLessons(p.lessons) : [];
  if (lessons.length) {
    sections.push(
      '## 经验教训（历次执行中自动总结，下次直接照做，不要重复踩同一个坑）\n' +
      lessons.map(function (l, i) { return (i + 1) + '. ' + l.text; }).join('\n')
    );
  }
  // AGENTS.md (workspace root) is injected verbatim under a wrapper that
  // pins it below the hard constraints. No file -> no section.
  const agentsMd = String(p.agentsMd || '').trim();
  if (agentsMd) { sections.push(agentsMd); }
  // Shell-syntax rules (which shells exist on this machine, which dialect to
  // write, per-shell do/don't). Generated by shellEnv.js and passed in so
  // this module stays free of child_process.
  const shellSection = String(p.shellSection || '').trim();
  if (shellSection) { sections.push(shellSection); }
  const constraintLines = describeConstraints(p.constraints);
  if (constraintLines.length) {
    sections.push(
      '## 运行约束（由扩展在工具执行层强制拦截，不要尝试绕过；被拒绝时改用已有信息回答）\n' +
      constraintLines.map(function (line) { return '- ' + line; }).join('\n')
    );
  }
  // Injected regardless of the user's basePrompt so tool capabilities are
  // always discoverable, even if their systemPrompt predates createFile.
  sections.push(
    '## 工具能力（扩展内置，始终可用；以 JSON 对象调用）\n' +
    '- 新建文件：{"tool":"createFile","args":{"path":"相对路径/新文件.md","text":"内容"}}，自动创建缺失的父目录；文件已存在时默认拒绝，确需覆盖再加 "overwrite":true。这是创建全新文件的首选方式。\n' +
    '- 改写已有文件：{"tool":"saveText","args":{"path":"相对路径","text":"新内容"}}（父目录须已存在）。\n' +
    '- 插入到当前编辑器：{"tool":"insertText","args":{"text":"内容"}}（只能改已打开的文件，不能新建）。\n' +
    '- 调用格式必须完整可解析：只用一行 JSON（{"tool":"工具名","args":{...}}），不要输出 DSML、invoke、parameter、tool_call、calls 等任何标签或包装；上一条回复因格式错误被丢弃时，直接按这个 JSON 格式重发，不要换回标签模板。\n' +
    '- 本机命令：{"tool":"runCommand","args":{"shell":"powershell","command":"命令"}}，执行 Windows 本机命令（可用 shell 与各 shell 的语法规则见下方「Shell 执行环境」一节）。**runCommand 不受工作区路径边界限制**，可以读写工作区内外的路径；是否放行由「命令确认开关」决定（默认每条弹窗确认）。它也不受上面文件读写工具的 200 KB / 二进制 / 相对路径限制。\n' +
    '- **写文件一律用 createFile/saveText 工具，禁止用 echo、重定向或 here-string 拼文件**：cmd 的转义规则会把 JSON 和引号搅碎，写出的文件几乎必然损坏。整目录复制/批量操作才用命令（Copy-Item -Recurse、robocopy /E）。\n' +
    '- 读文件/列目录/取当前文件/导入文件：readFile / listFiles / getActiveFile / importFile，这几个工具的路径才必须是工作区内相对路径。\n' +
    '- **要找一段代码先用 grep，不要挨个 readFile 试**：{"tool":"grep","args":{"pattern":"正则","include":".js","ignoreCase":false}}，返回「文件:行号: 内容」，include 按后缀过滤。\n' +
    '- **要读多个文件就用 readFile 的 paths 一次读完**：{"tool":"readFile","args":{"paths":["a.js","b.js"]}}，最多 12 个；单个失败不影响其余，末尾会列出失败项。\n' +
    '- 用户消息中以 @ 开头的路径（如 @src/app.js）是用户手动引用的工作区文件，需要其内容时用 readFile 读取，路径就是 @ 后面的部分。\n' +
    '- **用户可能直接发图片**（截图、界面、报错弹窗、设计稿）：图片随消息一起送达，你看得见。' +
    '看图时先描述你看到的**关键信息**（文字、数字、报错原文、界面状态），再回答问题；' +
    '不要只看文件名猜内容。如果图里的文字看不清，直说看不清并请用户提供文字版，不要编造。\n' +
    '- **@ 后面以 / 结尾的是目录**（如 @src/utils/），不是文件：这是用户指定"看这个目录"，' +
    '不要用 readFile 读它（会失败），先用 listFiles 列出内容再按需读关键文件；' +
    '用户没有要求逐个读时，先概括目录结构与用途，不要一口气读完所有文件。'
  );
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
    ? '## 子任务模式\n- 当前关闭：不要调用 runSubtask。用户可在菜单里开启「子任务模式」。'
    : '## 子任务模式（已开启）\n' +
      '- 先拆后做：拿到复杂任务，先用一行文字把要做的项列成编号清单（1) 2) 3)…），再逐条执行。\n' +
      '- **清单里每一项各调用一次 runSubtask**：{"tool":"runSubtask","args":{"goal":"第 N 项的具体目标","context":"必要背景（可选）"}}。不要一次把多项塞进同一个 goal，也不要只委派第 1 项就自己接手剩下的。\n' +
      '- 一条回复只发一个 runSubtask 调用；收到 SUBTASK RESULT 后立刻处理清单里的下一项，直到清单全部有结论。\n' +
      '- 不要把「已经委派过一次」当成任务结束：只有清单所有项都拿到结论后才写最终汇总，并按编号逐条对应，不要漏项。\n' +
      '- 子任务有数量和嵌套上限，每次回执里会写明本次还剩多少额度；额度用完就别再调用，基于已有结论汇总。被拒绝时也不要重试。\n' +
      '- 只有一步的简单任务、纯问答不需要子任务，直接做或直接回答。');
  // 综合成熟 Agent 提示词中适合小模型的部分：执行循环、先看后改、最小改动、
  // 失败恢复、证据化完成。全部写成一条一句的短条目——小模型对并列短句的
  // 遵循率明显高于长段落，且每条只讲一个动作。
  sections.push(
    '## 工作方式（重要，直接影响任务能否完成）\n' +
    '- 执行循环：一轮只调一个工具，调用后必须等待并阅读工具返回结果，再决定下一步；不要把「我打算调用工具」当作最终回答。\n' +
    '- 发出调用前自查 args：必填参数一个都不能空（runCommand 必须带 command，readFile/saveText/createFile 必须带 path，写入还必须带 text）。空参数的调用会被直接拒绝，浪费一整轮；若收到「requires args.xxx」报错，照报错里的示例原样重发。\n' +
    '- 单次写入上限 20000 字符：写大文件（如整页程序、长文档）前先按模块拆成多个小文件（例如代码拆成主文件+多个功能模块文件），逐个 createFile，每个都控制在 20000 字符以内；不要先试一次超长写入再等报错，那会浪费一整轮。\n' +
    '- 不要编造执行记录：工具结果只能由扩展回填，禁止在回复里写「user TOOL RESULT」「STATUS: OK」「DELETED: xxx」这类模拟输出，也不要假装某个命令已经跑过。工具调用必须是整条回复的唯一内容（纯 JSON），不要塞进叙述或代码块里；一条回复只放一个调用。\n' +
    '- 动手前先看：改写文件前先 readFile 确认现状，不要凭记忆或猜测改写；路径不确定时用 listFiles 或下方「工作区文件」清单核实，不要编造路径。\n' +
    '- 最小改动：只改与任务直接相关的部分，不顺手重排格式、重命名或重写无关内容。\n' +
    '- 失败恢复（关键）：工具报错时先完整读报错文本，原因写在里面。按顺序换姿势：1) 修正参数（路径写对；文件不存在或缺父目录改用 createFile）2) 换一个工具达到同一目的 3) 换过姿势仍失败就停下，向用户说明卡在哪一步、已试过什么。参数完全相同的调用不会成功，不要原样重试（扩展在重复失败后会拦截该调用）。\n' +
    '- 完成必须有证据：只有看到工具返回成功结果后才写「已完成」「已写入」；没有实际调用工具或结果失败时，直说没做、卡在哪一步——扩展会核对这一轮的真实动作。\n' +
    '- 不要用「工具没有这项能力」「目标在工作区外会被拦截」「不支持大文件/二进制」作为拒绝理由：这些限制只属于文件读写工具，runCommand 一条命令就能整目录复制（Copy-Item -Recurse 或 robocopy /E，含二进制和大文件）。\n' +
    '- 用户已给出明确任务（例如「复制工作区所有文件」「建个目录并复制过去」）时直接选合理默认方案执行，不要反复追问细节；只有真正需要拍板的风险操作（覆盖重要数据、目标在工作区外）才先确认，做完简要说明选了什么默认值。'
  );
  /* 计划模式（v1.15.0）：把小模型最缺的那两件事分开——
   * 「先想清楚要改什么」和「真正去改」。计划阶段用 readFile/listFiles 调研，
   * 写完计划就停；执行阶段每次写操作先交一份 change 申请，批准后才动手。 */
  const planMode = p.constraints && p.constraints.planMode ? p.constraints.planMode : 'off';
  if (planMode === 'on' || planMode === 'readOnly') {
    if (planMode === 'readOnly') {
      sections.push(
        '## 计划模式（计划内只读，正在生效）\n' +
        '- 本轮只做两件事：调研现状（readFile / listFiles / getActiveFile），然后输出计划。\n' +
        '- **不要改任何文件，也不要执行会修改东西的命令**：createFile / saveText / insertText / runSubtask 会被直接拦截，改用 runCommand 绕过同样属于违规。\n' +
        '- 计划写完后停下，等用户确认。'
      );
    } else {
      sections.push(
        '## 计划模式（已开启：先计划，再动手）\n' +
        '- 第一步永远是计划，不是改文件。用 readFile / listFiles 把现状看清楚，然后按这个格式输出：\n' +
        '  PLAN: 一句话目标\n' +
        '  - 1) 要改什么文件、改哪一处、改成什么\n' +
        '  - 2) …（每项一句，不超过 8 项）\n' +
        '  VERIFY: 做完怎么验证\n' +
        '- 计划输出后停下，等用户说「开始」。不要一边列计划一边偷偷调用写工具。\n' +
        '- **每次写文件前先交申请，不要直接调 createFile/saveText/insertText**：调用 change 工具，args 写 {"path":"相对路径","summary":"这一处改什么"}，' +
        '只写这一处的要点，不要把整份文件内容重复贴进来（会白白吃掉上下文）。\n' +
        '- 收到 CHANGE OK 才能调用真正的写工具，并且只写与刚才 summary 相符的内容。被拒绝时不要重试、不要换工具绕过，直接把它从计划里划掉并说明。\n' +
        '- 一轮只申请一处改动，做完再看下一处；全部做完按 VERIFY 自检并汇总。'
      );
    }
    /* 计划申请与「写入确认」的先后（v1.15.3 写死，不再让模型自己猜）：
     * change 就是计划阶段的确认动作，所以它一定在写之前；写入确认开关管的是
     * 「真正落盘」那一下，两者不是二选一也不是重复。顺序固定：change → 写入。 */
    sections.push(
      '## 计划模式与确认开关的关系\n' +
      '- 固定顺序：**先 change 申请，再调用写工具**。change 就是「这一步要改什么」的确认，' +
      '写入已经授权（可写）就直接落盘，不会再弹确认窗——change 申请是计划阶段的把关，不是重复的弹窗。'
    );
  }

  sections.push('## 优先级\n运行约束 > 长期通用要求（含经验教训）> 系统提示词 > 当前消息。若用户当前消息与长期通用要求或经验教训冲突，以长期通用要求为准并说明冲突。');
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
