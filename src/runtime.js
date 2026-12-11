'use strict';

const vscode = require('vscode');
const manifest = require('../package.json');
const { isLocalEndpoint } = require('./llmClient');
const { normalizeRules, normalizeConstraints, sanitizeRule, compileSystemPrompt, MAX_RULES, MAX_RULE_CHARS } = require('./rules');
const lessonsLib = require('./lessons');
const profilesLib = require('./profiles');
const scheduler = require('./scheduler');
const pathUtils = require('./pathUtils');

const SECRET_KEY = 'win7Agent.apiKey';
const MEMORY_RULES_KEY = 'win7Agent.memoryRules';
const MEMORY_LESSONS_KEY = 'win7Agent.lessons';
/* v1.18.1：工作区规则。
 * 存 globalState（而不是 workspaceState），因为 workspaceState 在文件夹
 * 被移除时会跟着丢——用户临时关掉一个工作区再打开，规则不该消失。
 * 键里带工作区指纹，所以换工作区自然读不到上一份，也就"自动清空"了，
 * 不需要监听窗口切换去做删除（少一个可能出错的环节）。 */
const WORKSPACE_RULES_KEY = 'win7Agent.workspaceRules.';
const WORKSPACE_PROJECT_KEY = 'win7Agent.projectRules.';

let ctx = null;
let output = null;
let memoryKey = '';
let memoryRulesCache = [];
let memoryLessonsCache = [];
/* Recent log lines are kept in memory so "export diagnostics" can hand a
 * support person everything at once instead of asking for screenshots. */
const LOG_BUFFER_MAX = 400;
const logBuffer = [];

function initRuntime(context) {
  ctx = context;
  output = vscode.window.createOutputChannel(manifest.displayName);
  context.subscriptions.push(output);
  memoryRulesCache = getMemoryRules();
  memoryLessonsCache = getLessons();
}

function log(line) {
  const text = '[' + new Date().toISOString() + '] ' + line;
  if (output) { output.appendLine(text); }
  logBuffer.push(text);
  if (logBuffer.length > LOG_BUFFER_MAX) { logBuffer.shift(); }
}

function getLogLines(limit) {
  const n = Number(limit) > 0 ? Number(limit) : logBuffer.length;
  return logBuffer.slice(-n);
}

function configDefault(key) {
  const prop = manifest.contributes.configuration.properties['win7Agent.' + key];
  return prop ? prop.default : undefined;
}

function cfgValue(c, key) {
  const v = c.get(key);
  return v === undefined ? configDefault(key) : v;
}

/* A toggle that always writes Global is silently overridden when the same key
 * exists in a workspace / folder settings.json. That made "命令确认：关" show
 * as off in the menu while runCommand still popped a dialog. Write to the
 * highest-priority scope that currently defines the key instead. */
function settingTarget(c, key) {
  const targets = vscode.ConfigurationTarget || {};
  if (typeof c.inspect !== 'function') { return targets.Global; }
  let seen;
  try { seen = c.inspect(key); } catch (e) { return targets.Global; }
  if (!seen) { return targets.Global; }
  if (seen.workspaceFolderValue !== undefined) {
    return targets.WorkspaceFolder === undefined ? targets.Workspace : targets.WorkspaceFolder;
  }
  if (seen.workspaceValue !== undefined) { return targets.Workspace; }
  return targets.Global;
}

function describeSettingScope(key) {
  const c = vscode.workspace.getConfiguration('win7Agent');
  if (typeof c.inspect !== 'function') { return 'effective=' + cfgValue(c, key) + ' (scope unknown)'; }
  const seen = c.inspect(key) || {};
  function mark(v) { return v === undefined ? '-' : String(v); }
  return 'default=' + mark(seen.defaultValue) + ' | user=' + mark(seen.globalValue) +
    ' | workspace=' + mark(seen.workspaceValue) + ' | folder=' + mark(seen.workspaceFolderValue) +
    ' | effective=' + mark(cfgValue(c, key));
}

function getConfig() {
  const c = vscode.workspace.getConfiguration('win7Agent');
  let proxy = '';
  try { proxy = vscode.workspace.getConfiguration('http').get('proxy') || ''; } catch (e) { log('Could not read http.proxy: ' + e.message); }

  const baseUrl = String(cfgValue(c, 'baseUrl') || '').replace(/\/+$/, '');
  const globs = cfgValue(c, 'constraints.allowedReadGlobs');
  const denied = cfgValue(c, 'constraints.deniedTools');
  const shellWhitelist = cfgValue(c, 'constraints.allowedShellCommands');

  const subtaskMode = cfgValue(c, 'subtaskMode') !== false;
  /* 计划模式：off / on / readOnly（v1.15.0）。取值可能来自旧版布尔值，
   * 统一归一成这三种。 */
  const rawPlan = cfgValue(c, 'planMode');
  const planMode = rawPlan === 'on' ? 'on' : (rawPlan === 'readOnly' ? 'readOnly' : 'off');
  const constraints = Object.assign(normalizeConstraints({
    readOnly: cfgValue(c, 'constraints.readOnly'),
    deniedTools: Array.isArray(denied) ? denied : [],
    allowedReadGlobs: Array.isArray(globs) ? globs : [],
    requireToolApproval: cfgValue(c, 'constraints.requireToolApproval'),
    subtaskMode: subtaskMode
  }), {
    allowShell: Boolean(cfgValue(c, 'constraints.allowShell')),
    confirmShell: cfgValue(c, 'constraints.confirmShell') !== false,
    /* v1.15.3：写入确认已取消，这里恒为 false，仅为兼容旧字段保留。 */
    confirmWrite: false,
    allowedShellCommands: Array.isArray(shellWhitelist) ? shellWhitelist.map(String) : []
  });

  return {
    baseUrl: baseUrl,
    model: String(cfgValue(c, 'model') || ''),
    preferShell: String(cfgValue(c, 'preferShell') || 'auto'),
    systemPrompt: String(cfgValue(c, 'systemPrompt') || ''),
    maxToolRounds: Number(cfgValue(c, 'maxToolRounds') || 0),
    maxHistoryMessages: Number(cfgValue(c, 'maxHistoryMessages') || 100),
    maxContextChars: Number(cfgValue(c, 'maxContextChars') || 0),
    subtaskMode: subtaskMode,
    planMode: planMode,
    maxSubtasksPerRun: Number(cfgValue(c, 'maxSubtasksPerRun') || 6),
    timeoutMs: Number(cfgValue(c, 'timeoutMs') || 1000000),
    confirmTimeoutMs: Number(cfgValue(c, 'confirmTimeoutMs') || 120000),
    /* 定时任务无人值守：确认弹窗改按推荐自动执行（默认开，可关）。 */
    scheduledUnattended: cfgValue(c, 'scheduledUnattended') !== false,
    stream: Boolean(cfgValue(c, 'stream')),
    extraCaFile: String(cfgValue(c, 'extraCaFile') || '').trim(),
    proxy: String(proxy).trim(),
    localEndpoint: isLocalEndpoint(baseUrl),
    defaultRules: normalizeRules(cfgValue(c, 'defaultRules')),
    rememberRules: cfgValue(c, 'rememberRules') !== false,
    autoLearn: cfgValue(c, 'autoLearn') !== false,
    taskCheck: cfgValue(c, 'taskCheck') !== false,
    constraints: constraints,
    process: {
      timeoutMs: Number(cfgValue(c, 'process.timeoutMs') || 60000),
      idleTimeoutMs: Number(cfgValue(c, 'process.idleTimeoutMs') || 15000),
      maxOutputBytes: Number(cfgValue(c, 'process.maxOutputBytes') || 65536)
    }
  };
}

/* 模型名可能在多个 scope 里都写着：用户改了「用户设置」，工作区 settings.json
 * 里还留着旧的（反之亦然）。生效值只看最高优先级那一处，界面显示的也是它。
 * 这时候光把新名字刷上去没用——得说清楚「你改的那处被谁盖住了」。 */
function getModelScopeNote() {
  const c = vscode.workspace.getConfiguration('win7Agent');
  if (!c || typeof c.inspect !== 'function') { return ''; }
  let seen;
  try { seen = c.inspect('model'); } catch (e) { return ''; }
  if (!seen) { return ''; }

  const effective = String(cfgValue(c, 'model') || '');
  const layers = [
    { label: '工作区文件夹设置', value: seen.workspaceFolderValue },
    { label: '工作区设置', value: seen.workspaceValue },
    { label: '用户设置', value: seen.globalValue }
  ].filter(function (l) { return l.value !== undefined && String(l.value) !== ''; });

  const winner = layers.filter(function (l) { return String(l.value) === effective; })[0];
  const overridden = layers.filter(function (l) { return String(l.value) !== effective; });
  if (!overridden.length) { return ''; }
  const losers = overridden.map(function (l) { return l.label + '「' + l.value + '」'; }).join('、');
  return '当前生效：' + (winner ? winner.label : '默认值') + '；' + losers + ' 未生效';
}

function getExtensionInfo() {
  const author = manifest.author && manifest.author.name ? manifest.author.name : String(manifest.author || '');
  return {
    name: manifest.displayName,
    version: manifest.version,
    author: author,
    publisher: manifest.publisher,
    id: manifest.publisher + '.' + manifest.name,
    license: manifest.license,
    year: 2026,
    email: author && manifest.author.email ? manifest.author.email : 'dugudexiao@sina.com',
    target: 'VS Code 1.70.x on Windows 7 (target host: 1.70.2)'
  };
}

/* ---- remembered standing rules (persisted in globalState) ---- */

function getMemoryRules() {
  if (!ctx) { return memoryRulesCache.slice(); }
  try {
    return normalizeRules(ctx.globalState.get(MEMORY_RULES_KEY, []));
  } catch (e) {
    log('globalState unavailable, remembered rules are kept in memory only: ' + e.message);
    return memoryRulesCache.slice();
  }
}

async function setMemoryRules(list) {
  const rules = normalizeRules(list);
  memoryRulesCache = rules;
  if (!ctx) { return false; }
  try {
    await ctx.globalState.update(MEMORY_RULES_KEY, rules);
    return true;
  } catch (e) {
    log('globalState.update failed, rules kept in memory only: ' + e.message);
    return false;
  }
}

async function addMemoryRule(text) {
  const rule = sanitizeRule(text);
  if (!rule) { return { ok: false, message: '规则不能为空' }; }
  /* v1.18.1：超长要明说。以前 sanitizeRule 悄悄 slice(0,200)，
   * 用户写了一大段、实际只有前 200 字进了提示，后面全丢；
   * 界面看起来"记住了"，AI 收到的是半句话。 */
  const raw = String(text === undefined || text === null ? '' : text).replace(/\s+/g, ' ').trim();
  const truncated = raw.length > MAX_RULE_CHARS;
  const current = getMemoryRules();
  if (current.some(function (r) { return r.toLowerCase() === rule.toLowerCase(); })) {
    return { ok: false, message: '这条规则已经记住了' };
  }
  if (current.length >= MAX_RULES) {
    /* 不再静默丢弃：明确告诉用户满了，以及为什么满了会出问题。 */
    return {
      ok: false,
      full: true,
      message: '规则已达上限 ' + MAX_RULES + ' 条。上限之外的要求不会进入提示词（AI 根本看不到），' +
        '请先删掉一条再添加，或把多条合并成一条。'
    };
  }
  current.push(rule);
  const persisted = await setMemoryRules(current);
  return {
    ok: true,
    count: current.length,
    persisted: persisted,
    truncated: truncated,
    message: (truncated
      ? '已记住（原文 ' + raw.length + ' 字，超出 ' + MAX_RULE_CHARS + ' 字的部分已截断）：' + rule
      : '已记住：' + rule)
  };
}

async function removeMemoryRule(index) {
  const current = getMemoryRules();
  if (index < 0 || index >= current.length) { return { ok: false }; }
  current.splice(index, 1);
  await setMemoryRules(current);
  return { ok: true, count: current.length };
}

async function clearMemoryRules() {
  await setMemoryRules([]);
  return { ok: true, count: 0 };
}

/* ---- 工作区级规则（v1.18.1）----
 *
 * 需求：有一层"本项目必须遵守"的规则，换工作区时自动清空。
 *
 * 实现取巧点：不做"监听切换 → 删除旧规则"，而是把工作区指纹放进存储键里。
 *   · 换工作区 → 键变了 → 自然读不到上一份，等效于清空；
 *   · 切回原工作区 → 同一个键 → 规则还在（这比"清空后不可恢复"友好，
 *     用户误关窗口不该丢规则）；
 *   · 全程没有需要维护的清理逻辑，也就没有清理漏掉的 bug。
 *
 * 指纹用工作区根目录的绝对路径做 hash：同一台机器路径唯一，
 * 也不依赖 workspace.name（同名文件夹很常见）。 */
function workspaceKeyRoot() {
  const folders = (vscode.workspace && vscode.workspace.workspaceFolders) || [];
  if (!folders.length) { return ''; }
  const p = String(folders[0].uri && folders[0].uri.fsPath || '').replace(/\\/g, '/').toLowerCase();
  if (!p) { return ''; }
  /* 简单稳定的字符串 hash，不需要密码学强度，只要路径 -> 短键可复现。 */
  let h = 5381;
  for (let i = 0; i < p.length; i++) { h = ((h << 5) + h + p.charCodeAt(i)) | 0; }
  return String(h >>> 0);
}

function workspaceRulesKey() {
  const k = workspaceKeyRoot();
  return k ? WORKSPACE_RULES_KEY + k : '';
}

function projectRulesKey() {
  const k = workspaceKeyRoot();
  return k ? WORKSPACE_PROJECT_KEY + k : '';
}

function getWorkspaceRules() {
  const key = workspaceRulesKey();
  if (!key || !ctx) { return []; }
  try {
    return normalizeRules(ctx.globalState.get(key, []));
  } catch (e) {
    log('workspace rules unavailable: ' + e.message);
    return [];
  }
}

async function setWorkspaceRules(list) {
  const key = workspaceRulesKey();
  const rules = normalizeRules(list);
  if (!key) { return { ok: false, message: '当前没有打开工作区，工作区规则无处存放' }; }
  if (!ctx) { return { ok: false, message: '扩展尚未就绪' }; }
  await ctx.globalState.update(key, rules);
  return { ok: true, count: rules.length };
}

function getProjectRules() {
  const key = projectRulesKey();
  if (!key || !ctx) { return []; }
  try {
    return normalizeRules(ctx.globalState.get(key, []));
  } catch (e) { return []; }
}

async function setProjectRules(list) {
  const key = projectRulesKey();
  const rules = normalizeRules(list);
  if (!key) { return { ok: false, message: '当前没有打开工作区' }; }
  if (!ctx) { return { ok: false, message: '扩展尚未就绪' }; }
  await ctx.globalState.update(key, rules);
  return { ok: true, count: rules.length };
}

/* ---- auto-lessons (separate store, separate budget) ----
 * Kept apart from memoryRules on purpose: a machine-written note must never
 * push out a rule the user typed by hand, and deleting a bad note must not
 * touch the user's rules. */

function getLessons() {
  if (!ctx) { return memoryLessonsCache.slice(); }
  try {
    return lessonsLib.normalizeLessons(ctx.globalState.get(MEMORY_LESSONS_KEY, []));
  } catch (e) {
    log('globalState unavailable, lessons are kept in memory only: ' + e.message);
    return memoryLessonsCache.slice();
  }
}

async function setLessons(list) {
  const items = lessonsLib.normalizeLessons(list);
  memoryLessonsCache = items;
  if (!ctx) { return false; }
  try {
    await ctx.globalState.update(MEMORY_LESSONS_KEY, items);
    return true;
  } catch (e) {
    log('globalState.update failed, lessons kept in memory only: ' + e.message);
    return false;
  }
}

/* Called when a failure has been recovered from. Returns { ok, text, count }. */
async function addLesson(lesson) {
  const text = lessonsLib.sanitizeLessonText(lesson && lesson.text);
  if (!text) { return { ok: false, message: '经验内容为空' }; }
  const current = getLessons();
  const before = current.map(function (it) { return it.text; }).join('\n');
  const next = lessonsLib.addLesson(current, { id: lesson.id, text: text });
  await setLessons(next);
  const repeated = current.some(function (it) { return it.id === String(lesson.id || 'custom'); });
  log('lesson ' + (repeated ? 'reinforced' : 'learned') + ': ' + text);
  return {
    ok: before !== next.map(function (it) { return it.text; }).join('\n') || repeated,
    text: text,
    count: next.length,
    repeated: repeated
  };
}

async function removeLesson(index) {
  const current = getLessons();
  if (index < 0 || index >= current.length) { return { ok: false, count: current.length }; }
  current.splice(index, 1);
  await setLessons(current);
  return { ok: true, count: current.length };
}

async function clearLessons() {
  await setLessons([]);
  return { ok: true, count: 0 };
}

/* ---- conversation sessions (persisted in globalState) ----
 * 一个会话就是一份发给模型的 history。切换会话只换 history 的引用，
 * 屏幕上的旧消息由 webview 自己保存快照，这里不存 DOM。
 * 上限：8 个会话 / 每个会话 200 条消息且总字符数 40 万，防止 globalState
 * 无限增长。旧的 40 条硬上限会在一轮长任务里就把开头的需求描述和自动压缩
 * 生成的摘要挤掉——重开窗口后模型看不到任务前提，只能瞎猜。 */

const SESSIONS_KEY = 'win7Agent.sessions';
const MAX_SESSIONS = 8;
const MAX_SESSION_MESSAGES = 200;
const MAX_SESSION_CHARS = 400000;

/* 从最后一条往前收，条数与字符数两道闸都满足才停。 */
function trimHistory(list) {
  const kept = [];
  let chars = 0;
  for (let i = list.length - 1; i >= 0; i--) {
    const m = list[i];
    if (kept.length >= MAX_SESSION_MESSAGES) { break; }
    const size = String(m.content || '').length;
    if (kept.length && chars + size > MAX_SESSION_CHARS) { break; }
    chars += size;
    kept.unshift(m);
  }
  return kept;
}

function normalizeSessions(raw) {
  const src = raw && typeof raw === 'object' ? raw : {};
  const list = Array.isArray(src.items) ? src.items : [];
  const items = [];
  list.forEach(function (s) {
    if (!s || typeof s !== 'object' || !s.id) { return; }
    const history = Array.isArray(s.history) ? trimHistory(s.history.filter(function (m) {
      return m && typeof m === 'object' && typeof m.role === 'string' && typeof m.content === 'string';
    })) : [];
    const title = pathUtils.clip(s.title, 40);
    items.push({
      id: String(s.id),
      title: title || '新对话',
      updatedAt: Number(s.updatedAt) || 0,
      history: history,
      /* v1.23.0：会话级经验（用户手写、只在本对话生效）。复用 lessonsLib 的
       * 结构与字符预算；老会话没有这个字段时归一化成空数组。 */
      lessons: lessonsLib.normalizeLessons(s.lessons)
    });
  });
  return { activeId: String(src.activeId || ''), items: items.slice(0, MAX_SESSIONS) };
}

/* 读会话：新格式（索引 + 每会话一项）优先，读不到再退回旧的一整块。
 * 退回旧格式时不做迁移写入——升级那一刻不额外碰磁盘，等用户下一次真的
 * 保存时自然转成新格式（saveSessions 只写变了的项，旧键会留着但不再更新）。 */
function getSessions() {
  if (!ctx) { return { activeId: '', items: [] }; }
  const keys = zoneKeys();
  try {
    /* v1.20.1：先读本工作区的分区键。 */
    const index = ctx.globalState.get(keys.index, null);
    if (index && Array.isArray(index.order) && index.order.length) {
      const items = [];
      index.order.forEach(function (id) {
        const item = ctx.globalState.get(keys.itemPrefix + id, null);
        if (item && item.id) { items.push(item); }
      });
      if (items.length) {
        return normalizeSessions({ activeId: index.activeId || items[0].id, items: items });
      }
    }
    /* 本区还是空的：可能是第一次升级。退回全局旧键把历史接过来 ——
     * 只在读的时候回退，不立刻写，等用户下次存自然落到本区。 */
    const legacyIndex = ctx.globalState.get(SESSION_INDEX_KEY, null);
    if (legacyIndex && Array.isArray(legacyIndex.order) && legacyIndex.order.length) {
      const items = [];
      legacyIndex.order.forEach(function (id) {
        const item = ctx.globalState.get(SESSION_ITEM_PREFIX + id, null);
        if (item && item.id) { items.push(item); }
      });
      if (items.length) {
        log('adopting legacy global sessions into workspace zone ' + keys.zone);
        return normalizeSessions({ activeId: legacyIndex.activeId || items[0].id, items: items });
      }
    }
    return normalizeSessions(ctx.globalState.get(keys.legacyGlobal, null));
  } catch (e) {
    log('globalState unavailable, sessions are kept in memory only: ' + e.message);
    return { activeId: '', items: [] };
  }
}

/* ---- 会话落盘：只写变的、并合并短时间内的多次写入（v1.15.9） ----
 *
 * 原来的做法：每存一次就把【全部 8 个会话】整块序列化写进 globalState。
 * 单个会话上限 40 万字符，最坏一次要拼出 320 万字符的 JSON，而且 globalState
 * 会整块重写——这不是"高频小文件写"，是"低频大块重写"，对带文件拦截的安全
 * 驱动（如 vrvuad_c64.sys）同样不友好，而且每次都要在堆上生成一份完整副本。
 *
 * 现在的做法：
 *   1. 按会话拆开存：win7Agent.session.<id>，另用一个索引项记录顺序与当前会话；
 *   2. 内容没变的会话直接跳过，不重写；
 *   3. 200ms 内的多次保存合并成一次（一轮对话里可能连着触发好几次）。
 * 索引很小，改标题、切会话都只动它，正文各写各的。 */

const SESSION_INDEX_KEY = 'win7Agent.sessionIndex';
const SESSION_ITEM_PREFIX = 'win7Agent.session.';

/* ---- v1.20.1：会话按工作区分区 ----
 *
 * 为什么必须分：globalState 是"按扩展存的"，不按窗口。同时开两个 VS Code
 * 窗口、各开一个工作区时，两边读的是**同一个** win7Agent.sessionIndex ——
 * 于是 A 窗口能看到 B 窗口的对话，B 一保存又把 A 的覆盖掉。
 *
 * 分法：复用 workspaceKeyRoot() 算出的工作区指纹（它已经做了路径归一化：
 * 反斜杠转正斜杠、统一小写），拼进键名。**不再另写一套 hash** —— 两套
 * 指纹实现迟早会偏离，那时"规则"和"会话"会分到不同的区，排查起来极其痛苦。
 *
 *   · 有工作区 → ws<指纹>
 *   · 没开工作区（单文件窗口）→ 'nofolder'，单独一区
 *
 * 兼容：第一次升级时新键是空的，会退回去读旧的全局键（见 getSessions）——
 * 把原有对话接过来，不让用户丢掉历史。这条回退只在"本区还没存过东西"时
 * 生效，之后各写各的。 */
const WORKSPACE_ZONE_PREFIX = 'win7Agent.zone.';

/* 当前区。每次现算而不缓存：用户可能在同一个窗口里切换/添加文件夹
 * （VS Code 会复用窗口），缓存了就会写到旧区去。 */
function currentZone() {
  let root = '';
  try {
    root = workspaceKeyRoot();
  } catch (e) {
    root = '';
  }
  /* 没有文件夹时 workspaceKeyRoot 返回空串：给一个不会与任何真实指纹
   * 撞车的固定值（纯数字指纹里不会有字母）。 */
  return root ? 'ws' + root : 'nofolder';
}

function zoneKeys() {
  const z = currentZone();
  return {
    zone: z,
    index: WORKSPACE_ZONE_PREFIX + z + '.index',
    itemPrefix: WORKSPACE_ZONE_PREFIX + z + '.session.',
    /** 旧格式一整块（v1.15.9 之前的全局键），只在迁移时读。 */
    legacyGlobal: SESSIONS_KEY
  };
}

/* 上一次写出去的内容指纹：用来判断"这条到底变了没有"。
 * 只存字符串长度 + 首尾片段，不做全量 hash（那本身也要遍历一遍大字符串）。 */
const sessionFingerprints = new Map();
let savePending = null;
let saveTimer = null;
const SAVE_COALESCE_MS = 200;

function sessionFingerprint(item) {
  const history = Array.isArray(item.history) ? item.history : [];
  const last = history.length ? history[history.length - 1] : null;
  /* v1.23.0：把会话级经验纳入指纹，否则只改经验时旧指纹不变会被跳过落盘。 */
  const lessons = Array.isArray(item.lessons) ? item.lessons : [];
  return [
    String(item.title || ''),
    Number(item.updatedAt) || 0,
    history.length,
    last ? String(last.role || '') + ':' + String(last.content || '').length : '-',
    lessons.map(function (l) { return String(l.id || '') + ':' + String(l.text || ''); }).join('~')
  ].join('|');
}

async function writeSessionsNow(state) {
  if (!ctx) { return false; }
  const norm = normalizeSessions(state);
  const keys = zoneKeys();
  /* v1.20.1：指纹按"区 + 会话 id"记。
   * 只按 id 记的话，两个区里恰好同名（id 时间戳撞上）或者切区之后
   * 会把另一个区的指纹当成本区的，导致该写的没写、不该删的删了。 */
  const fpKey = function (id) { return keys.zone + '\u0000' + id; };
  try {
    let wrote = 0;
    for (const item of norm.items) {
      const fp = sessionFingerprint(item);
      if (sessionFingerprints.get(fpKey(item.id)) === fp) { continue; }
      await ctx.globalState.update(keys.itemPrefix + item.id, item);
      sessionFingerprints.set(fpKey(item.id), fp);
      wrote += 1;
    }
    /* 清理已经不在清单里的旧会话键（超上限被挤掉的）。只清本区的。 */
    const alive = new Set(norm.items.map(function (x) { return x.id; }));
    const zoneHead = keys.zone + '\u0000';
    for (const key of Array.from(sessionFingerprints.keys())) {
      if (key.indexOf(zoneHead) !== 0) { continue; }
      const id = key.slice(zoneHead.length);
      if (alive.has(id)) { continue; }
      try { await ctx.globalState.update(keys.itemPrefix + id, undefined); } catch (e) { /* 忽略 */ }
      sessionFingerprints.delete(key);
    }
    await ctx.globalState.update(keys.index, {
      activeId: norm.activeId,
      order: norm.items.map(function (x) { return x.id; })
    });
    if (wrote) { log('sessions written: ' + wrote + ' changed of ' + norm.items.length + ' (zone ' + keys.zone + ')'); }
    return true;
  } catch (e) {
    log('globalState.update failed, sessions kept in memory only: ' + e.message);
    return false;
  }
}

/* 对外接口保持不变（调用方仍 await 它），但短时间内连着的多次调用会合并。
 *
 * 关键点：合并窗口内的【每一次】调用都要拿到"写入真的完成了"的同一个 Promise。
 * 之前写成"第二次调用直接 resolve(true)"，于是 await 它的人立刻就继续了，
 * 而数据还在 200ms 窗口里没落盘——退出时丢了最后一轮就是这么来的。 */
let saveInflight = null;

function saveSessions(state) {
  if (!ctx) { return Promise.resolve(false); }
  savePending = state;
  if (saveInflight) { return saveInflight; }
  saveInflight = new Promise(function (resolve) {
    saveTimer = setTimeout(function () {
      saveTimer = null;
      const snapshot = savePending;
      savePending = null;
      const p = writeSessionsNow(snapshot);
      saveInflight = null;
      resolve(p);
    }, SAVE_COALESCE_MS);
  });
  return saveInflight;
}

/* 退出/重载时把还挂着的写入立刻刷掉，别丢最后一轮。 */
async function flushSessions() {
  if (saveTimer) {
    clearTimeout(saveTimer);
    saveTimer = null;
    const snapshot = savePending;
    savePending = null;
    saveInflight = null;
    if (snapshot) { await writeSessionsNow(snapshot); }
  }
  return true;
}

/* ---- scheduled tasks (persisted in globalState) ----
 * 定时任务本身存这里（提示词 + 触发时刻），真正的计时器在 extension.js。
 * 只存数据不存 timer：重启后按 at 重新排一遍，任务不会因为扩展重载丢失。 */

const SCHEDULES_KEY = 'win7Agent.schedules';
let schedulesCache = [];

function getSchedules() {
  if (!ctx) { return scheduler.normalizeJobs(schedulesCache, Date.now()); }
  try {
    schedulesCache = scheduler.normalizeJobs(ctx.globalState.get(SCHEDULES_KEY, []), Date.now());
  } catch (e) {
    log('globalState unavailable, scheduled tasks are kept in memory only: ' + e.message);
  }
  return schedulesCache.map(function (job) { return Object.assign({}, job); });
}

async function saveSchedules(list) {
  const items = scheduler.normalizeJobs(list, Date.now());
  schedulesCache = items;
  if (!ctx) { return false; }
  try {
    await ctx.globalState.update(SCHEDULES_KEY, items);
    return true;
  } catch (e) {
    log('globalState.update failed, scheduled tasks kept in memory only: ' + e.message);
    return false;
  }
}

/* ---- 到点但正在回复的定时任务 ----
 * 任务到点时会从 schedules 里移走（一次性任务本来就该消失），但这一轮若还在
 * 跑，它并没有执行完。这里把「待执行」落盘：用户能撤销/调顺序，重载窗口也
 * 不会丢。和 schedules 分开存，免得 armSchedules 把它当成新的到点任务。 */
const PENDING_RUNS_KEY = 'win7Agent.pendingScheduledRuns';
const MAX_PENDING_RUNS = 20;
let pendingRunsCache = [];

function normalizePendingRuns(list) {
  const src = Array.isArray(list) ? list : [];
  const out = [];
  const seen = Object.create(null);
  src.forEach(function (item) {
    if (!item || typeof item !== 'object') { return; }
    const text = String(item.text || '').trim();
    const id = String(item.id || '');
    if (!text || !id || seen[id]) { return; }
    seen[id] = true;
    out.push({
      id: id,
      text: text.slice(0, scheduler.MAX_TEXT),
      scheduled: Number(item.scheduled) || Date.now(),
      queuedAt: Number(item.queuedAt) || Date.now()
    });
  });
  return out.slice(0, MAX_PENDING_RUNS);
}

function getPendingRuns() {
  if (!ctx) { return normalizePendingRuns(pendingRunsCache); }
  try {
    pendingRunsCache = normalizePendingRuns(ctx.globalState.get(PENDING_RUNS_KEY, []));
  } catch (e) {
    log('globalState unavailable, pending scheduled runs are kept in memory only: ' + e.message);
  }
  return pendingRunsCache.map(function (item) { return Object.assign({}, item); });
}

async function savePendingRuns(list) {
  const items = normalizePendingRuns(list);
  pendingRunsCache = items;
  if (!ctx) { return false; }
  try {
    await ctx.globalState.update(PENDING_RUNS_KEY, items);
    return true;
  } catch (e) {
    log('globalState.update failed, pending scheduled runs kept in memory only: ' + e.message);
    return false;
  }
}

/* ---- named model profiles (persisted in globalState) ----
 * 每个 profile 是一套「名字 + 服务地址 + 模型 + key」。切换 = 把 baseUrl/model
 * 写进设置、key 写进 SecretStorage。key 存在 profile 里只落在本机 globalState，
 * 与 SecretStorage 同级的安全边界（本机用户数据目录），文档里写明。 */

const PROFILES_KEY = 'win7Agent.profiles';
let profilesCache = [];

function getProfiles() {
  if (!ctx) { return profilesCache.slice(); }
  try {
    profilesCache = profilesLib.normalizeProfiles(ctx.globalState.get(PROFILES_KEY, []));
  } catch (e) {
    log('globalState unavailable, profiles are kept in memory only: ' + e.message);
  }
  return profilesCache.slice();
}

async function saveProfiles(list) {
  const items = profilesLib.normalizeProfiles(list);
  profilesCache = items;
  if (!ctx) { return false; }
  try {
    await ctx.globalState.update(PROFILES_KEY, items);
    return true;
  } catch (e) {
    log('globalState.update failed, profiles kept in memory only: ' + e.message);
    return false;
  }
}

async function addProfile(name, baseUrl, model, key) {
  const entry = {
    name: String(name || '').trim(),
    baseUrl: String(baseUrl || '').trim().replace(/\/+$/, ''),
    model: String(model || '').trim(),
    key: String(key || ''),
    at: Date.now()
  };
  const current = getProfiles();
  const dup = current.some(function (p) { return p.name.toLowerCase() === entry.name.toLowerCase(); });
  if (dup) { return { ok: false, message: '同名配置已存在' }; }
  if (current.length >= profilesLib.MAX_PROFILES) {
    return { ok: false, message: '配置数量已达上限 ' + profilesLib.MAX_PROFILES + ' 个，请先删除一个' };
  }
  if (!entry.name || (!entry.baseUrl && !entry.model)) {
    return { ok: false, message: '配置缺少名字或服务地址' };
  }
  current.push(entry);
  await saveProfiles(current);
  log('profile added: ' + entry.name + ' -> ' + entry.baseUrl + ' / ' + entry.model);
  return { ok: true, count: current.length };
}

async function deleteProfile(name) {
  const current = getProfiles();
  const result = profilesLib.deleteProfile(current, name);
  if (!result.ok) { return { ok: false, message: '没有这个配置' }; }
  await saveProfiles(result.list);
  return { ok: true, count: result.list.length };
}

function activeProfileName() {
  const config = getConfig();
  return profilesLib.findActive(getProfiles(), config.baseUrl, config.model);
}

/* 把一个 profile 应用为当前配置：写 baseUrl/model 到设置（与手改同一作用域），
 * key 写进 SecretStorage（本地端点允许空 key）。 */
async function applyProfile(profile) {
  const cfg = vscode.workspace.getConfiguration('win7Agent');
  const target = settingTarget(cfg, 'baseUrl');
  await cfg.update('baseUrl', String(profile.baseUrl || ''), target);
  await cfg.update('model', String(profile.model || ''), target);
  await setApiKey(String(profile.key || ''));
  log('profile applied: ' + profile.name + ' -> ' + profile.baseUrl + ' / ' + profile.model);
  return getConfig();
}

function getRuleSummary() {
  const config = getConfig();
  const memory = getMemoryRules();
  const active = config.rememberRules ? normalizeRules(config.defaultRules.concat(memory)) : normalizeRules(config.defaultRules);
  return {
    defaultCount: config.defaultRules.length,
    memoryCount: memory.length,
    lessonCount: getLessons().length,
    autoLearn: config.autoLearn,
    total: active.length,
    rememberEnabled: config.rememberRules,
    constraints: config.constraints
  };
}

function getEffectivePrompt() {
  const config = getConfig();
  return compileSystemPrompt({
    basePrompt: config.systemPrompt,
    defaultRules: config.defaultRules,
    memoryRules: getMemoryRules(),
    workspaceRules: getWorkspaceRules(),
    projectRules: getProjectRules(),
    lessons: getLessons(),
    rememberRules: config.rememberRules,
    constraints: config.constraints,
    subtaskMode: config.subtaskMode
  });
}

/* ---- API key (SecretStorage, with in-memory fallback) ---- */

async function getApiKey() {
  /* API key 只经命令存入 SecretStorage（加密）。v1.21.7 曾加过一个明文
   * settings 配置项，v1.21.8 按用户要求撤销——settings.json 是明文文件，
   * 不该用来放密钥。 */
  if (!ctx) { return memoryKey; }
  try {
    const stored = await ctx.secrets.get(SECRET_KEY);
    return stored || memoryKey;
  } catch (e) {
    log('SecretStorage unavailable on this machine, key kept in memory only: ' + e.message);
    return memoryKey;
  }
}

/* v1.15.4：key 只允许可打印 ASCII（RFC 7230 的 header 字符集）。
 * 中文、全角空格、零宽字符、换行都会让 Node 在 HTTP 层抛 ERR_INVALID_CHAR，
 * 请求根本发不出去——而报错文本看起来像网络问题，用户会一直怀疑服务地址。
 * 这里在保存那一刻就挡住，并把清洗后的结果返回给调用方展示指纹。 */
function normalizeApiKey(raw) {
  const text = String(raw === undefined || raw === null ? '' : raw);
  /* 首尾空白（含全角空格 U+3000、不换行空格 U+00A0）一律去掉：
   * 复制粘贴时最常见的就是这类"看不见的字符"。 */
  const trimmed = text.replace(/^[\s\u00a0\u3000]+|[\s\u00a0\u3000]+$/g, '');
  const bad = [];
  for (let i = 0; i < trimmed.length; i++) {
    const code = trimmed.charCodeAt(i);
    if (code < 0x21 || code > 0x7e) { bad.push({ at: i, ch: trimmed[i], code: code }); }
  }
  return { value: trimmed, bad: bad };
}

async function setApiKey(key) {
  memoryKey = key;
  if (!ctx) { return false; }
  try { await ctx.secrets.store(SECRET_KEY, key); return true; }
  catch (e) { log('SecretStorage.store failed, key kept in memory only: ' + e.message); return false; }
}

/* 保存前的校验：返回 { ok, cleaned, reason }。
 * ok=false 时 reason 已经是可以直接给用户看的中文句子。 */
function validateApiKey(raw) {
  const norm = normalizeApiKey(raw);
  if (!norm.value) {
    return { ok: false, cleaned: '', reason: 'Key 是空的（本地模型服务可以留空，但那就别设置 key）' };
  }
  if (norm.bad.length) {
    const first = norm.bad[0];
    const shown = first.code === 0x20 ? '空格' : '「' + first.ch + '」';
    return {
      ok: false,
      cleaned: norm.value,
      reason: 'Key 第 ' + (first.at + 1) + ' 个字符是' + shown + '（U+' +
        first.code.toString(16).toUpperCase().padStart(4, '0') + '），HTTP 请求头不允许非 ASCII 字符，' +
        '这样的 key 会被直接拒绝。请重新复制，注意不要带上中文标点或全角空格。'
    };
  }
  return { ok: true, cleaned: norm.value, reason: '' };
}

/* 给面板看的指纹：只露头尾，用来确认"存的确实是这一把"，而不是把 key 显示出来。 */
function apiKeyFingerprint(key) {
  const v = String(key || '');
  if (!v) { return ''; }
  if (v.length <= 10) { return v.slice(0, 2) + '…' + v.slice(-2) + '（' + v.length + ' 字符）'; }
  return v.slice(0, 4) + '…' + v.slice(-4) + '（' + v.length + ' 字符）';
}

async function clearApiKey() {
  memoryKey = '';
  if (!ctx) { return; }
  try { await ctx.secrets.delete(SECRET_KEY); }
  catch (e) { log('SecretStorage.delete failed: ' + e.message); }
}

/* ---- write mode: the two gates that guard insertText/saveText/createFile ----
 * readOnly is the code-level hard constraint, deniedTools is the per-tool
 * blacklist; both must be clear for write mode to be on. (The old top-level
 * allowWrite switch was a third, always-redundant gate and has been retired —
 * migrateLegacyWriteSwitch() below cleans it out of existing settings.) */
function isWriteMode() {
  const c = getConfig().constraints;
  return c.readOnly === false && c.deniedTools.indexOf('insertText') === -1;
}

/* 老版本的 win7Agent.allowWrite 已废弃：写入只由 readOnly + deniedTools 决定。
 * 升级时要做两件事，否则语义会漂移：
 *   1) 旧值 allowWrite=false 意味着「禁止写入」，补一个 readOnly=true —— 不然
 *      曾经被挡住的人升级后突然就能写盘了；
 *   2) 把这个键从 settings.json 里删掉，免得它在设置界面里继续误导人。 */
async function migrateLegacyWriteSwitch() {
  const cfg = vscode.workspace.getConfiguration('win7Agent');
  const info = typeof cfg.inspect === 'function' ? cfg.inspect('allowWrite') : null;
  if (!info) { return false; }
  const scopes = [
    [info.globalValue, vscode.ConfigurationTarget.Global],
    [info.workspaceValue, vscode.ConfigurationTarget.Workspace],
    [info.workspaceFolderValue, vscode.ConfigurationTarget.WorkspaceFolder]
  ];
  const set = scopes.filter(function (s) { return s[0] !== undefined; });
  if (!set.length) { return false; }
  if (cfg.get('allowWrite') === false) {
    // 用旧开关实际所在的 scope 写，避免被另一层设置覆盖。
    await cfg.update('constraints.readOnly', true, set[set.length - 1][1]);
  }
  for (let i = 0; i < set.length; i++) {
    await cfg.update('allowWrite', undefined, set[i][1]);
  }
  return true;
}

async function setWriteMode(enabled) {
  const cfg = vscode.workspace.getConfiguration('win7Agent');
  // Both gates must be written to the SAME scope, otherwise a workspace
  // setting can override only one of them and leave write mode half-on.
  const target = settingTarget(cfg, 'constraints.readOnly');
  await cfg.update('constraints.readOnly', !enabled, target);
  const denied = (cfg.get('constraints.deniedTools') || []).map(String);
  const withoutInsert = denied.filter(function (t) { return t !== 'insertText'; });
  const next = enabled ? withoutInsert : (withoutInsert.indexOf('insertText') === -1 ? withoutInsert.concat(['insertText']) : withoutInsert);
  await cfg.update('constraints.deniedTools', next, target);
  return isWriteMode();
}

/* ---- shell confirmation: user-facing switch for constraints.confirmShell ----
 * true = each proposed command must be approved in a modal before it runs.
 * false = commands run without a confirmation dialog (lower safety). */
function isShellConfirm() {
  return getConfig().constraints.confirmShell === true;
}

async function setShellConfirm(enabled) {
  const cfg = vscode.workspace.getConfiguration('win7Agent');
  await cfg.update('constraints.confirmShell', enabled === true, settingTarget(cfg, 'constraints.confirmShell'));
  return isShellConfirm();
}

/* ---- 写入确认（v1.15.3 起恒为关：可写即已授权，不再逐次弹窗）----
 * true = each write (insert/save/create) must be approved in a modal.
 * false = writes go straight through (lower safety, but no repeated prompts). */
function isWriteConfirm() {
  return false;
}

async function setWriteConfirm(enabled) {
  const cfg = vscode.workspace.getConfiguration('win7Agent');
  /* 保留接口，避免旧调用点崩；实际不再写入设置。 */
  return isWriteConfirm();
}

/* ---- subtask mode: delegate independent pieces of work to a sub-agent ---- */
function isSubtaskMode() {
  return getConfig().subtaskMode === true;
}

/* 计划模式三态：off 直接执行 / on 先计划再动手 / readOnly 计划内只读。 */
function getPlanMode() {
  const mode = getConfig().planMode;
  return mode === 'on' || mode === 'readOnly' ? mode : 'off';
}

async function setPlanMode(mode) {
  const next = mode === 'on' ? 'on' : (mode === 'readOnly' ? 'readOnly' : 'off');
  const cfg = vscode.workspace.getConfiguration('win7Agent');
  await cfg.update('planMode', next, settingTarget(cfg, 'planMode'));
  return getPlanMode();
}

async function setSubtaskMode(enabled) {
  const cfg = vscode.workspace.getConfiguration('win7Agent');
  await cfg.update('subtaskMode', enabled === true, settingTarget(cfg, 'subtaskMode'));
  return isSubtaskMode();
}

function getContext() { return ctx; }
function showOutput() { if (output) { output.show(true); } }

module.exports = {
  initRuntime,
  getContext,
  getConfig,
  getExtensionInfo,
  getMemoryRules,
  setMemoryRules,
  addMemoryRule,
  removeMemoryRule,
  clearMemoryRules,
  getWorkspaceRules,
  setWorkspaceRules,
  getProjectRules,
  setProjectRules,
  workspaceKeyRoot,
  getLessons,
  setLessons,
  addLesson,
  removeLesson,
  clearLessons,
  getSessions,
  saveSessions,
  /* v1.20.1：暴露给测试，用来验证两个工作区算出的分区互不相同。 */
  currentZone,
  flushSessions,
  getSchedules,
  saveSchedules,
  getPendingRuns,
  savePendingRuns,
  normalizeSessions,
  MAX_SESSIONS,
  MAX_SESSION_MESSAGES,
  MAX_SESSION_CHARS,
  getRuleSummary,
  getEffectivePrompt,
  getApiKey,
  setApiKey,
  validateApiKey,
  apiKeyFingerprint,
  clearApiKey,
  isWriteMode,
  setWriteMode,
  migrateLegacyWriteSwitch,
  isShellConfirm,
  setShellConfirm,
  isWriteConfirm,
  setWriteConfirm,
  isSubtaskMode,
  setSubtaskMode,
  getPlanMode,
  setPlanMode,
  getProfiles,
  saveProfiles,
  addProfile,
  deleteProfile,
  activeProfileName,
  applyProfile,
  settingTarget,
  describeSettingScope,
  getModelScopeNote,
  log,
  getLogLines,
  showOutput
};
