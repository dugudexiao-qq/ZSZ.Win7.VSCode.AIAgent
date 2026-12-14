'use strict';

/*
 * Minimal agent loop. The model asks for tools by emitting a plain JSON object
 * (no function-calling / tools parameter), which keeps it compatible with older
 * OpenAI-compatible endpoints that VS Code 1.70-era users are likely to reach.
 *
 * Every tool call passes through rules.checkToolCall() BEFORE the tool function
 * runs. Prompt-level rules are advisory; this gate is the real boundary.
 */

const vscode = require('vscode');
const path = require('path');
const fs = require('fs');
const { chatCompletion, classifyError } = require('./llmClient');
const { parseToolCall, parseToolCalls, hasBrokenToolTemplate, extractJsonObjects, isBareToolTagLine } = require('./toolProtocol');
const pathUtils = require('./pathUtils');
const rules = require('./rules');
const lessons = require('./lessons');
const fileImport = require('./fileImport');
/* v1.16.0：grep 复用同一份工作区文件清单（已跳过 node_modules/.git 且带缓存），
 * 避免每次搜索再完整遍历一遍目录。 */
const fileIndex = require('./fileIndex');
/* v1.16.1：领域技能按需注入（提示词分层）。 */
const skills = require('./skills');
/* v1.17.0：图片识别（PNG/JPG 等）。 */
const vision = require('./vision');
/* v1.19.0：上下文用量分解（系统/工具/对话/规则/技能）。 */
const contextBreakdown = require('./contextBreakdown');

/* 取最近几条用户消息拼成一段文本，供 skills.matches 判断"这轮在聊什么"。
 * 只取用户侧：assistant 自己写的内容会污染匹配（它可能顺口提到 SQL，
 * 而用户其实在问别的事）。最多 3 条、每条截 500 字符。 */
function recentSkillText(history) {
  const list = Array.isArray(history) ? history : [];
  const out = [];
  for (let i = list.length - 1; i >= 0 && out.length < 3; i--) {
    const m = list[i];
    if (!m || m.role !== 'user') { continue; }
    out.push(pathUtils.clip(String(m.content || ''), 500));
  }
  return out.join('\n');
}
/* 独立实例：与面板的 @ 索引互不干扰（两个索引各缓存一份，代价可以接受，
 * 换来的是任何一方 invalidate 都不会把另一方打空）。 */
let grepIndex = null;
function grepFileIndex() {
  if (!grepIndex) { grepIndex = fileIndex.createFileIndex(vscode); }
  return grepIndex;
}
const shellEnv = require('./shellEnv');
const agentsMdLib = require('./agentsMd');
const proc = require('./processRunner');
const snapLib = require('./snapshots');

const taskCheck = require('./taskCheck');

const MAX_FILE_BYTES = 200 * 1024;
/* How much of ONE tool result reaches the model. 12000 chars was enough to
 * swallow a small model's whole context in two reads; head+tail keeps the
 * shape of a file without starving the conversation. */
const MAX_RESULT_CHARS = 4000;
/* Total budget for the conversation (system prompt excluded). Chinese text is
 * roughly 1 char ~ 1 token, so 8000 chars fits an 8k-token model; raise it for bigger windows. */
const DEFAULT_MAX_CONTEXT_CHARS = 8000;
/* Local pseudo-streaming: replay a finished answer in slices so the user still
 * sees text appear, while the tool loop keeps working. */
const STREAM_CHUNK_CHARS = 24;
const STREAM_CHUNK_DELAY_MS = 12;
const AUTO_RETRY_MAX = 2;
/* Degraded tool-call templates (invoke open tag missing, only a parameter
 * tag and a lone closing tag left) carry no tool name, so they cannot be
 * executed. Instead of dumping the raw template into the chat we feed a
 * format-error notice back to the model — at most twice per run, then the
 * fragments are stripped and whatever prose remains is shown. */
const BROKEN_TEMPLATE_RETRIES = 2;
/* One failed call used to dump the raw exception into the chat: Windows paths,
 * command echoes and node internals all carry newlines, so a single failure
 * became a three-line red block. The model only needs the reason; the user only
 * needs one line. 300 chars is enough to carry a path plus a fix hint. */
const MAX_ERROR_CHARS = 300;
const MAX_WRITE_CHARS = 20000;
const SUBTASK_MAX_DEPTH = 2;
const DEFAULT_MAX_HISTORY = 100;
const DEFAULT_MAX_SUBTASKS = 6;
const DEFAULT_CONFIRM_TIMEOUT_MS = 120000;
const CONFIRM_TIMEOUT = '__zsz_confirm_timeout__';
/* 用户点 Stop（token 取消）时确认弹窗的返回值。和超时一样，调用方必须把它
 * 当成「操作未执行」，绝不能继续往下走。区别于超时是为了给用户不同的提示。 */
const CONFIRM_CANCELLED = '__zsz_confirm_cancelled__';

function confirmTimeoutMs(config) {
  const n = Number(config && config.confirmTimeoutMs);
  return Number.isFinite(n) && n > 0 ? n : DEFAULT_CONFIRM_TIMEOUT_MS;
}

const DEFAULT_MAX_TOOL_ROUNDS = 20;

/* win7Agent.maxToolRounds=0 的文档语义是「完全禁用工具」，但旧写法
 * `Number(x) || 20` 会把 0 变成 20，设置等于没生效。这里显式保留 0，
 * 并把非法值（NaN / 负数 / 超大）收敛回可用范围。 */
function toolRoundBudget(value) {
  const n = Number(value);
  if (!Number.isFinite(n)) { return DEFAULT_MAX_TOOL_ROUNDS; }
  return Math.max(0, Math.min(1000, Math.floor(n)));
}

/* Race a VS Code modal dialog against a deadline.
 *
 * showWarningMessage() resolves ONLY when a human clicks a button. If the
 * dialog is hidden behind another window, nobody is at the machine, or the
 * host loses focus, that promise never settles and runAgent waits forever.
 * VS Code 1.70 has no API to close a modal programmatically, so on timeout we
 * simply stop waiting: the dialog may stay on screen, but its promise is no
 * longer observed and clicking it later does NOT run the action.
 *
 * The timer is always cleared on a real answer, and a broken/rejected dialog
 * also resolves (to undefined) instead of hanging the whole run. The timeout
 * notice callback is wrapped in try/catch for the same reason. */
function confirmWithTimeout(promise, ms, onTimeout, token, onCancel) {
  const waitMs = Number(ms) > 0 ? Number(ms) : DEFAULT_CONFIRM_TIMEOUT_MS;
  return new Promise(function (resolve) {
    let settled = false;
    let timer = null;
    let cancelSub = null;
    function finish(value, kind) {
      if (settled) { return; }
      settled = true;
      if (timer) { clearTimeout(timer); timer = null; }
      if (cancelSub && typeof cancelSub.dispose === 'function') {
        try { cancelSub.dispose(); } catch (e) { /* already gone */ }
        cancelSub = null;
      }
      if (kind === 'timeout' && typeof onTimeout === 'function') {
        try { onTimeout(); } catch (e) { /* a broken notice must not hang the run */ }
      }
      if (kind === 'cancel' && typeof onCancel === 'function') {
        try { onCancel(); } catch (e) { /* a broken notice must not hang the run */ }
      }
      resolve(value);
    }
    /* 用户点 Stop 必须立刻中断等待，否则 agent 卡在 modal 上直到超时——
     * 表现就是「点了停止没反应」。modal 本身 VS Code 1.70 关不掉，但取消后
     * 这个 promise 不再被观察：晚点用户再点弹窗也不会执行操作。 */
    if (token) {
      if (token.isCancellationRequested) {
        finish(CONFIRM_CANCELLED, 'cancel');
        return;
      }
      if (typeof token.onCancellationRequested === 'function') {
        cancelSub = token.onCancellationRequested(function () {
          finish(CONFIRM_CANCELLED, 'cancel');
        });
      }
    }
    timer = setTimeout(function () { finish(CONFIRM_TIMEOUT, 'timeout'); }, waitMs);
    Promise.resolve(promise).then(
      function (value) { finish(value, 'answer'); },
      function () { finish(undefined, 'answer'); }
    );
  });
}

/* Clear the yellow "waiting" state and explain the 1.70 modal limitation. */
function emitConfirmTimeout(sink, what, ms) {
  var emit = typeof sink === 'function' ? sink
    : (sink && typeof sink.emit === 'function' ? sink.emit : null);
  if (!emit) { return; }
  var seconds = Math.round(ms / 1000);
  emit({
    type: 'awaitTimeout',
    text: '确认超时（' + seconds + ' 秒）：' + what + '已自动取消，Agent 继续。' +
      '屏幕上若仍有确认对话框，再点也不会执行该操作，可直接忽略或按 Esc 关闭。'
  });
}

/* Stop 打断确认等待时的提示。明确说清两件事：操作没执行；屏幕上的弹窗可忽略。 */
function emitConfirmCancelled(sink, what) {
  var emit = typeof sink === 'function' ? sink
    : (sink && typeof sink.emit === 'function' ? sink.emit : null);
  if (!emit) { return; }
  emit({
    type: 'awaitTimeout',
    text: '已取消：' + what + '未执行。屏幕上若仍有确认对话框，可直接忽略或按 Esc 关闭。'
  });
}

/* Emit a "waiting for your confirmation" signal before any modal dialog.
 * The webview renders this text in yellow so it is obvious that the agent is
 * paused and a decision is required. Safe when no event sink is available. */
function emitAwaiting(sink, text) {
  var emit = typeof sink === 'function' ? sink
    : (sink && typeof sink.emit === 'function' ? sink.emit : null);
  if (emit) { emit({ type: 'awaiting', text: text }); }
}

/* 定时任务多在夜里无人值守的时候跑：「确认弹窗」没人点，等满 120 秒就被当成
 * 拒绝，整条任务白跑一趟——这正是用户设了定时却什么也没发生的原因。
 * 这类轮次（params.unattended）直接采用弹窗上的推荐按钮，等于「AI 自己按推荐
 * 决定」，并在聊天区留一条记录，事后能看清它替你点了什么。 */
function isUnattended(sink) {
  return Boolean(sink && sink.unattended === true);
}

/* 弹窗文案统一是「等待你确认（某开关）：是否……」——自动确认时把前缀去掉，
 * 只留下「到底做了什么」，避免日志里出现「等待你确认…已自动确认」的自相矛盾。 */
function cleanConfirmText(text) {
  return String(text || '').replace(/^等待你确认（[^）]*）：\s*/, '').trim();
}

function emitAutoApprove(sink, text) {
  var emit = typeof sink === 'function' ? sink
    : (sink && typeof sink.emit === 'function' ? sink.emit : null);
  if (!emit) { return; }
  emit({
    type: 'notice',
    text: '[无人值守] 定时任务未弹窗询问，已按推荐自动确认：' + cleanConfirmText(text)
  });
}

/* 写入只有两道门：readOnly（代码级硬约束）与 deniedTools（工具黑名单）。
 * 旧的顶层 allowWrite 开关已废弃，这里不再考虑它。 */
function canWrite(config) {
  const c = config && config.constraints;
  if (!c) { return false; }
  if (c.readOnly !== false) { return false; }
  /* 与 rules.checkToolCall 保持同一套大小写规则，否则两个开关会互相矛盾。 */
  return !(c.deniedTools || []).some(function (t) {
    return String(t).toLowerCase() === 'inserttext';
  });
}

function isSubtaskMode(config) {
  return Boolean(config && (
    config.subtaskMode === true ||
    (config.constraints && config.constraints.subtaskMode === true)
  ));
}

/* v1.15.3：写入确认这一层已取消。
 * 理由：「写入：可写」本身就是一次授权，授权之后每次落盘再弹一次窗，等于把
 * 同一件事问两遍。需要逐次把关的场合用计划模式（写前交 change 申请）——那是
 * "先看要改什么再放行"，而不是"已经说能改了还问一遍"。
 * 写工具现在直接执行；能不能写仍由 constraints.readOnly 和 deniedTools 把关。 */

function historyLimit(config) {
  const n = Number(config && config.maxHistoryMessages);
  return Number.isFinite(n) && n >= 2 ? Math.floor(n) : DEFAULT_MAX_HISTORY;
}

function contextCharLimit(config) {
  const n = Number(config && config.maxContextChars);
  return Number.isFinite(n) && n >= 2000 ? Math.floor(n) : DEFAULT_MAX_CONTEXT_CHARS;
}

/* Message count alone says nothing about size: three tool results can be
 * 12000 characters each. Walk backwards from the newest message and stop at
 * the character budget, so the model always sees the most recent turns and
 * never gets a half-empty context window of old chatter. */
function takeRecent(history, maxMessages, maxChars) {
  const picked = [];
  let used = 0;
  const list = Array.isArray(history) ? history : [];
  for (let i = list.length - 1; i >= 0 && picked.length < maxMessages; i--) {
    const m = list[i];
    const len = m && typeof m.content === 'string' ? m.content.length : 0;
    // The newest message is always kept, even when it alone exceeds the budget.
    if (picked.length && used + len > maxChars) { break; }
    picked.unshift(m);
    used += len;
  }
  /* lost 只给界面用来解释「哪些消息不再送给模型」，不参与任何推理。 */
  return {
    messages: picked,
    chars: used,
    dropped: list.length - picked.length,
    lost: list.slice(0, list.length - picked.length)
  };
}

/* v1.17.0：统计一条消息里的图片总体积。
 * 不参与历史裁剪（图片本来就不该挤占文字预算），只用于：
 *  ① 超限时给出能懂的错误（"图片共 12.3 MB，请求体太大"）；
 *  ② 面板上显示"这轮带了 3 张图，约 4.1 MB"，让用户知道代价在哪里。 */
function imageBytesOf(messages) {
  let total = 0;
  let count = 0;
  (Array.isArray(messages) ? messages : []).forEach(function (m) {
    const imgs = Array.isArray(m && m.images) ? m.images : [];
    imgs.forEach(function (img) {
      total += Number(img && img.bytes) || 0;
      count += 1;
    });
  });
  return { count: count, bytes: total };
}

function subtaskLimit(config) {
  const n = Number(config && config.maxSubtasksPerRun);
  return Number.isFinite(n) && n >= 0 ? Math.floor(n) : DEFAULT_MAX_SUBTASKS;
}

/* ---- completion check -------------------------------------------------
 * The model's own "已完成" is not evidence. Every run keeps a small trace of
 * what actually happened (which tool ran, whether it succeeded, which file
 * was written and whether it really exists on disk) and hands it to
 * taskCheck.evaluate(), which renders a verifiable verdict under the answer. */

function lastUserText(history) {
  for (let i = history.length - 1; i >= 0; i--) {
    const m = history[i];
    if (m && m.role === 'user' && typeof m.content === 'string') { return m.content; }
  }
  return '';
}

/* Map a tool result string back to ok / failed / blocked. runTool() turns
 * exceptions into "TOOL ERROR: ..." and the gates into "TOOL BLOCKED: ...",
 * so the prefix is a reliable signal. Command failures carry a STATUS line.
 * The STATUS check is anchored on the "| exit=NN" tail that runCommandTool
 * always appends: a file read whose text happens to contain "STATUS: FAILED"
 * must not be reported as a failed command (and must not poison the learned
 * lessons / the完成自检 verdict). */
function toolStatusOf(result) {
  const text = String(result || '');
  if (text.indexOf('TOOL BLOCKED') === 0) { return 'blocked'; }
  if (text.indexOf('TOOL ERROR') === 0) { return 'failed'; }
  if (/STATUS: (?:FAILED|TIMEOUT|STALLED|CANCELLED)[^|\n]*\| exit=/.test(text)) { return 'failed'; }
  if (text.indexOf('子任务执行失败') !== -1) { return 'failed'; }
  return 'ok';
}

/* Verify a written file really exists, and whether this run touched it.
 * mtime has 1-2 s granularity on some Windows setups, hence the slack. */
function diskCheckOf(rel, startedAt) {
  try {
    const root = workspaceRoot();
    if (!root || !rel) { return null; }
    const full = path.resolve(root, rel);
    if (!fs.existsSync(full)) { return { path: rel, exists: false, size: 0, fresh: false }; }
    const st = fs.statSync(full);
    return {
      path: rel,
      exists: true,
      size: st.size,
      fresh: Number(st.mtimeMs) >= startedAt - 2000
    };
  } catch (e) {
    return { path: rel, exists: false, size: 0, fresh: false };
  }
}

function evaluateCheck(config, depth, userText, answer, trace) {
  if (depth > 0) { return null; }
  if (config && config.taskCheck === false) { return null; }
  try {
    return taskCheck.evaluate({ userText: userText, answer: answer, trace: trace });
  } catch (e) {
    return null;
  }
}

/* Verdicts that mean "the model only talked". They justify ONE automatic
 * nudge: with a small local model, telling it "you ran nothing, do it now" is
 * usually enough, and it spares the user from retyping the whole request. */
function needsAutoRetry(result) {
  return Boolean(result && (result.verdict === 'false-claim' || result.verdict === 'no-action'));
}

/* Emit the verdict. A broken check must never break the answer, so every
 * failure path here is swallowed. Subtask runs (depth > 0) stay quiet: the
 * parent already reports the overall result and would just get double cards. */
function emitCheck(emit, config, depth, userText, answer, trace) {
  if (typeof emit !== 'function') { return; }
  const result = evaluateCheck(config, depth, userText, answer, trace);
  if (!result || !result.level || result.level === 'none') { return; }
  emit({
    type: 'check',
    level: result.level,
    verdict: result.verdict,
    title: result.title,
    text: result.text,
    evidence: result.evidence || []
  });
}

function workspaceRoot() {
  const folders = vscode.workspace.workspaceFolders;
  if (!folders || !folders.length) { return null; }
  return folders[0].uri.fsPath;
}

/* A short file list straight in the system prompt. A small model cannot "look
 * around" the way a large one does: without this it spends whole rounds on
 * listFiles before it can even name a path. Capped so a huge repo cannot eat
 * the context window. */
async function workspaceDigest(limit) {
  const folders = vscode.workspace.workspaceFolders;
  if (!folders || !folders.length) { return ''; }
  const max = Number(limit) > 0 ? Number(limit) : 80;
  let uris = [];
  try {
    uris = await vscode.workspace.findFiles('**/*', '**/{node_modules,.git,.vscode}/**', max);
  } catch (e) {
    return '';
  }
  const lines = uris.map(function (uri) {
    try { return vscode.workspace.asRelativePath(uri).replace(/\\/g, '/'); } catch (e) { return ''; }
  }).filter(Boolean).sort();
  if (!lines.length) { return ''; }
  return lines.slice(0, max).join('\n') +
    (lines.length >= max ? '\n(只列出前 ' + max + ' 个；需要更多用 listFiles)' : '');
}

function safeRelPath(args, label) {
  const root = workspaceRoot();
  if (!root) { throw new Error('No workspace folder is open.'); }
  const rel = String(args.path || '');
  if (!rel) {
    throw new Error(label + ' requires args.path. Resend exactly as: {"tool":"' + label +
      '","args":{"path":"<workspace-relative path>"}}.');
  }
  /* v1.19.3：先拦"根本没法当路径用"的字符，再谈越界。
   *
   * 否则模型吐出一个带 NUL 的路径（常见于把 \u0000 当成转义失败），
   * fs 会抛 ERR_INVALID_ARG_VALUE，报错文本是 Node 的内部信息，
   * 模型看不懂、用户更看不懂，白耗一轮。孤立代理同理 —— Windows 上
   * 会被截断成另一个文件名，写出去的东西找不回来。
   *
   * 这里给的是可执行的提示（"路径里不能有控制字符"），模型能自己改。 */
  if (/[\u0000-\u001F\u007F]/.test(rel)) {
    throw new Error(label + ': the path contains a control character (such as \\u0000 or a newline), ' +
      'which cannot be used in a file name. Resend with a plain path like "src/app.js".');
  }
  if (/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(rel)) {
    throw new Error(label + ': the path contains a broken emoji/surrogate character. ' +
      'It was most likely cut in half somewhere upstream — resend the path as-is.');
  }
  if (!pathUtils.isPathInside(root, rel)) {
    throw new Error('Refusing to access a path outside the workspace folder: ' + rel);
  }
  if (!rules.isPathAllowed(rel, arguments[2] || ['**/*'])) {
    throw new Error('Path not allowed by win7Agent.constraints.allowedReadGlobs: ' + rel);
  }
  return { root: root, rel: rel, fullPath: path.resolve(root, rel) };
}

/* 读一个文件（多文件读取与单文件共用这一段）。 */
async function readOneFile(rel, config) {
  const loc = safeRelPath({ path: rel }, 'readFile', config.constraints.allowedReadGlobs);
  const uri = vscode.Uri.file(loc.fullPath);
  const stat = await vscode.workspace.fs.stat(uri);
  if (stat.size > MAX_FILE_BYTES) {
    throw new Error('File too large (' + stat.size + ' bytes > ' + MAX_FILE_BYTES + ').');
  }
  const bytes = await vscode.workspace.fs.readFile(uri);
  const text = Buffer.from(bytes).toString('utf8');
  if (text.indexOf('\u0000') !== -1) { throw new Error('Binary file, not text.'); }
  return 'FILE: ' + loc.rel + '\n' + pathUtils.truncateMiddle(text, MAX_RESULT_CHARS);
}

/* v1.16.0：args.paths 一次读多个文件。
 *
 * 为什么：模型的典型循环是 listFiles → readFile × N → 判断，一次任务轻易
 * 烧掉 5~10 轮。多文件读取把「N 次往返」压成「1 次」，对上下文预算紧、网络
 * 慢的内网环境收益最大。
 *
 * 单个文件失败不能拖垮整批：成功与失败分开收集，按原顺序拼接，末尾列出
 * 失败的（模型据此决定重试还是换路径）。 */
const MAX_BATCH_FILES = 12;

async function readFileTool(args, config) {
  const batch = Array.isArray(args.paths) ? args.paths.map(String).filter(Boolean) : null;
  if (!batch || batch.length === 0) {
    return await readOneFile(String(args.path || ''), config);
  }
  const list = batch.slice(0, MAX_BATCH_FILES);
  const ok = [];
  const failed = [];
  for (let i = 0; i < list.length; i++) {
    try {
      ok.push(await readOneFile(list[i], config));
    } catch (e) {
      failed.push(list[i] + ' — ' + oneLineError(e && e.message ? e.message : String(e)));
    }
  }
  const parts = [];
  if (ok.length) { parts.push(ok.join('\n\n---\n\n')); }
  if (failed.length) {
    parts.push('FAILED (' + failed.length + '/' + list.length + '):\n' + failed.join('\n'));
  }
  if (batch.length > MAX_BATCH_FILES) {
    parts.push('(只读了前 ' + MAX_BATCH_FILES + ' 个；还有 ' + (batch.length - MAX_BATCH_FILES) +
      ' 个没读，需要时再发一批)');
  }
  return parts.join('\n\n');
}

/* v1.16.0：在工作区里按内容搜索，直接定位到「哪个文件第几行」。
 *
 * 以前模型要找一个函数只能 listFiles 再逐个 readFile，读几十个文件才可能
 * 命中那一行。grep 把这件事压成一次调用。
 *
 * 复用 fileIndex 的遍历结果（它已跳过 node_modules/.git 且有缓存），再用
 * Node 的 fs 读文件：不走 findTextInFiles，那个在 1.70.2 + 内网文件拦截
 * 驱动下会额外走索引路径，而且不容易加预算上限。 */
const GREP_MAX_FILES = 400;
const GREP_MAX_MATCHES = 80;
const GREP_MAX_FILE_BYTES = 1024 * 1024;
const GREP_MAX_LINE_CHARS = 240;

async function grepTool(args, config) {
  const pattern = String(args.pattern || '');
  if (!pattern) {
    throw new Error('grep requires args.pattern, e.g. {"tool":"grep","args":{"pattern":"function main"}}');
  }
  let re;
  try {
    re = new RegExp(pattern, args.ignoreCase ? 'i' : '');
  } catch (e) {
    throw new Error('Invalid regular expression: ' + pattern + ' — ' + e.message);
  }

  const root = workspaceRoot();
  if (!root) { throw new Error('No workspace folder is open, so there is nothing to search.'); }

  const include = String(args.include || '').replace(/^\.?\//, '');
  const maxMatches = Math.min(Number(args.max) || GREP_MAX_MATCHES, GREP_MAX_MATCHES);
  const globs = (config.constraints && config.constraints.allowedReadGlobs) || ['**/*'];

  const index = await grepFileIndex().collect();
  const files = (index.files || []).filter(function (rel) {
    if (rel.slice(-1) === '/') { return false; }
    if (include && !rel.endsWith(include)) { return false; }
    return rules.isPathAllowed(rel, globs);
  });

  const hits = [];
  let scanned = 0;
  let truncated = false;
  let stoppedEarly = false;

  for (let i = 0; i < files.length; i++) {
    if (scanned >= GREP_MAX_FILES) { stoppedEarly = true; break; }
    const rel = files[i];
    let text = '';
    try {
      const full = path.resolve(root, rel);
      const st = await fs.promises.stat(full);
      if (st.size > GREP_MAX_FILE_BYTES) { continue; }
      text = await fs.promises.readFile(full, 'utf8');
    } catch (e) {
      continue;
    }
    if (text.indexOf('\u0000') !== -1) { continue; }
    scanned += 1;
    const lines = text.split(/\r?\n/);
    for (let ln = 0; ln < lines.length; ln++) {
      if (!re.test(lines[ln])) { continue; }
      const shown = lines[ln].length > GREP_MAX_LINE_CHARS
        ? pathUtils.clip(lines[ln], GREP_MAX_LINE_CHARS) + '…'
        : lines[ln];
      hits.push(rel + ':' + (ln + 1) + ': ' + shown.trim());
      if (hits.length >= maxMatches) { truncated = true; break; }
    }
    if (truncated) { break; }
  }

  if (!hits.length) {
    return 'NO MATCH for /' + pattern + '/ after scanning ' + scanned + ' file(s)' +
      (stoppedEarly ? ' (stopped at ' + GREP_MAX_FILES + '; narrow it with include)' : '') + '.';
  }
  return 'MATCHES (' + hits.length + (truncated ? ', capped' : '') + ', scanned ' + scanned +
    ' file(s)):\n' + hits.join('\n');
}

async function importFileTool(args, config) {
  const loc = safeRelPath(args, 'importFile', config.constraints.allowedReadGlobs);
  const imported = fileImport.readAsText(loc.fullPath);
  return 'IMPORTED FILE: ' + loc.rel + ' (' + imported.kind + ', ' + imported.note +
    ', ' + imported.chars + ' chars' + (imported.truncated ? ', truncated' : '') + ')\n' +
    imported.text;
}

async function listFilesTool(args) {
  const pattern = String(args.pattern || '**/*');
  const uris = await vscode.workspace.findFiles(pattern, '**/{node_modules,.git,.vscode}/**', 200);
  if (!uris.length) { return '(no files matched ' + pattern + ')'; }
  return 'FILES (max 200):\n' + uris.map(function (u) {
    return vscode.workspace.asRelativePath(u);
  }).join('\n');
}

async function getActiveFileTool() {
  const editor = vscode.window.activeTextEditor;
  if (!editor) { throw new Error('No active editor.'); }
  const doc = editor.document;
  const selected = doc.getText(editor.selection);
  const text = selected || doc.getText();
  const name = vscode.workspace.asRelativePath(doc.uri);
  const scope = selected ? 'selection' : 'whole file';
  return 'FILE: ' + name + ' (' + scope + ', ' + doc.languageId + ')\n' + pathUtils.truncateMiddle(text, MAX_RESULT_CHARS);
}

async function insertTextTool(args, config, ctx) {
  if (!canWrite(config)) {
    throw new Error('insertText is disabled (write mode is off: win7Agent.constraints.readOnly=true, or insertText sits in constraints.deniedTools).');
  }
  const editor = vscode.window.activeTextEditor;
  if (!editor) { throw new Error('No active editor.'); }
  const text = String(args.text || '');
  if (!text) {
    throw new Error('insertText requires args.text. Resend exactly as: {"tool":"insertText","args":{"text":"<content to insert>"}}.');
  }
  if (text.length > MAX_WRITE_CHARS) {
    throw new Error('Text too long to insert: ' + text.length + ' chars, single-call limit is ' + MAX_WRITE_CHARS +
      '. Split the content into several shorter insertText calls.');
  }
  const relPath = vscode.workspace.asRelativePath
    ? vscode.workspace.asRelativePath(editor.document.uri || editor.document.fileName)
    : (editor.document.fileName || 'active-editor');
  /* v1.15.3：写入已授权（writeMode=可写），不再逐次弹窗。 */
  const ok = await editor.edit(function (builder) {
    builder.insert(editor.selection.end, text);
  });
  if (!ok) { throw new Error('Editor rejected the edit.'); }
  return 'Inserted ' + text.length + ' characters into the active editor.';
}

async function saveTextTool(args, config, ctx) {
  if (!canWrite(config)) {
    throw new Error('saveText is disabled (write mode is off: win7Agent.constraints.readOnly=true, or saveText sits in constraints.deniedTools).');
  }
  const loc = safeRelPath(args, 'saveText', config.constraints.allowedReadGlobs);
  const text = String(args.text || '');
  if (!text) {
    throw new Error('saveText requires args.text. Resend exactly as: {"tool":"saveText","args":{"path":"<workspace-relative path>","text":"<full new content>"}}.');
  }
  if (text.length > MAX_WRITE_CHARS) {
    throw new Error('Text too long to write: ' + text.length + ' chars, single-call limit is ' + MAX_WRITE_CHARS +
      '. Do NOT try to write it in one call again. Split the content into several smaller files (each within the limit) and create them one by one, or shorten the content.');
  }
  if (!fs.existsSync(path.dirname(loc.fullPath))) {
    // Checked BEFORE the confirmation dialog on purpose: no point asking the
    // user to approve a write that cannot happen. saveText only rewrites
    // existing files; createFile is the one that makes missing folders.
    throw new Error('Target directory does not exist: ' + path.dirname(loc.fullPath) +
      '. Use createFile to create this file (it creates missing parent folders), then saveText to update it.');
  }
  /* v1.15.3：写入已授权（writeMode=可写），不再逐次弹窗。 */
  /* 快照在「已批准、未写入」之间采集：拒绝的写入不留无意义快照。 */
  if (ctx && Array.isArray(ctx.snapshots)) {
    const rec = snapLib.captureBefore(loc.fullPath, loc.rel);
    if (rec) { snapLib.record(ctx.snapshots, rec); }
  }
  fs.writeFileSync(loc.fullPath, text, 'utf8');
  return 'Wrote ' + text.length + ' characters to ' + loc.rel + '.';
}

/* Create a brand-new file, including any missing parent directories.
 * Unlike saveText this does NOT require the parent directory to pre-exist,
 * and it refuses to clobber an existing file unless overwrite=true is given
 * explicitly. Same write-mode gate and workspace boundary as the other tools. */
async function createFileTool(args, config, ctx) {
  if (!canWrite(config)) {
    throw new Error('createFile is disabled (write mode is off: win7Agent.constraints.readOnly=true, or createFile sits in constraints.deniedTools).');
  }
  const loc = safeRelPath(args, 'createFile', config.constraints.allowedReadGlobs);
  /* "dir/" names a folder, not a file. Windows happily writes a file literally
   * called "dir" if we pass it through, which is never what the model meant. */
  if (/[\\/]\s*$/.test(String(args.path || ''))) {
    throw new Error('createFile needs a file path, not a folder: "' + args.path +
      '". Drop the trailing slash and add a file name, e.g. "' + String(args.path).replace(/[\\/]+$/, '') + '/name.md".');
  }
  const text = String(args.text === undefined || args.text === null ? '' : args.text);
  if (text.length > MAX_WRITE_CHARS) {
    throw new Error('Text too long to write: ' + text.length + ' chars, single-call limit is ' + MAX_WRITE_CHARS +
      '. Do NOT try to write it in one call again. Split the content into several smaller files (each within the limit) and create them one by one, or shorten the content.');
  }
  const exists = fs.existsSync(loc.fullPath);
  const overwrite = args.overwrite === true;
  if (exists && !overwrite) {
    throw new Error('File already exists: ' + loc.rel + '. Use saveText to update it, or set args.overwrite=true to replace it.');
  }
  /* v1.15.3：写入已授权（writeMode=可写），不再逐次弹窗。 */
  if (ctx && Array.isArray(ctx.snapshots)) {
    const rec = snapLib.captureBefore(loc.fullPath, loc.rel);
    if (rec) { snapLib.record(ctx.snapshots, rec); }
  }
  fs.mkdirSync(path.dirname(loc.fullPath), { recursive: true });
  fs.writeFileSync(loc.fullPath, text, 'utf8');
  return (exists ? 'Overwrote' : 'Created') + ' file ' + loc.rel + ' (' + text.length + ' characters).';
}

// 空白名单 = 放行任意命令；非空时按前缀（不区分大小写）匹配。
// 只填了空串（例如误配 [""]）按「什么都不放行」处理，绝不等于放行全部。
/* 白名单是「只能跑这些程序」，不是「命令以这些字符开头」。
 * 旧实现只比较整条命令的前缀，于是「git status; del /s /q C:\*」因为以
 * git 开头而被放行——分号/&&/管道把白名单变成了摆设。
 * 现在按命令分隔符切开，每一段都必须以某个白名单项开头，且前缀后面必须是
 * 命令边界（空格、引号或结尾），避免 "git" 放行 "gitx"。
 * 重定向（> < 2>&1）不切分：它是 shell 固有语法，切开会误拒 2>&1 这类常见
 * 写法；`.bat` 里的 cmd /c 仍然能拆出子命令，白名单挡不住——这层只是降低
 * 误用，真正的兜底是「命令确认」弹窗。 */
function splitShellSegments(command) {
  return String(command === undefined || command === null ? '' : command)
    .split(/&&|\|\||[;|&\n\r`]|\$\(/)
    .map(function (part) { return part.trim().replace(/^["']+/, ''); })
    .filter(function (part) { return part.length > 0; });
}

function isShellCommandAllowed(command, whitelist) {
  const raw = Array.isArray(whitelist) ? whitelist : [];
  if (!raw.length) { return true; }
  const list = raw.map(function (item) { return String(item === undefined || item === null ? '' : item).trim(); })
    .filter(function (item) { return item.length > 0; })
    .map(function (item) { return item.toLowerCase(); });
  if (!list.length) { return false; }
  const segments = splitShellSegments(command);
  if (!segments.length) { return false; }
  return segments.every(function (segment) {
    const lowered = segment.toLowerCase();
    return list.some(function (prefix) {
      if (lowered.indexOf(prefix) !== 0) { return false; }
      const next = lowered.charAt(prefix.length);
      return next === '' || next === ' ' || next === '\t' || next === '"' || next === "'";
    });
  });
}

async function runCommandTool(args, config, ctx) {
  const c = config.constraints;
  if (!c.allowShell) {
    throw new Error('Shell execution is OFF (win7Agent.constraints.allowShell=false). Re-enable it, or remove runCommand from deniedTools if it is listed there.');
  }
  const command = String(args.command || '');
  if (!command.trim()) {
    throw new Error('runCommand requires args.command. Resend exactly as: {"tool":"runCommand","args":{"shell":"powershell","command":"<the full command>"}}.');
  }
  if (!isShellCommandAllowed(command, c.allowedShellCommands)) {
    throw new Error('Command is not in win7Agent.constraints.allowedShellCommands: ' + pathUtils.clip(command, 120));
  }
  /* Model asked for a shell it can't have (or none at all): resolve against
   * the user's preferShell setting and what actually exists on this machine.
   * resolved.note (if any) is echoed back so the model learns why. */
  const resolvedShell = shellEnv.resolveShell(config.preferShell, args.shell);
  const shell = resolvedShell.shell;
  if (c.confirmShell) {
    if (isUnattended(ctx)) {
      /* 定时任务按推荐放行：否则夜里没人点「Run」，命令确认超时直接把任务掐死。 */
      emitAutoApprove(ctx, '执行 ' + shellEnv.shellLabel(shell) + ' 命令：' + pathUtils.clip(command, 120));
    } else {
      const waitMs = confirmTimeoutMs(config);
      emitAwaiting(ctx, '等待你确认（命令确认开关）：是否执行 ' + shellEnv.shellLabel(shell) + ' 命令？');
      const answer = await confirmWithTimeout(
        vscode.window.showWarningMessage(
          'ZSZ.Win7.VSCode.AIAgent wants to run a ' + shellEnv.shellLabel(shell) +
          ' command:\n\n' + pathUtils.clip(command, 500) + '\n\n' + proc.describeLimits(config.process),
          { modal: true },
          'Run'
        ),
        waitMs,
        function () { emitConfirmTimeout(ctx, '命令执行', waitMs); },
        ctx.token,
        function () { emitConfirmCancelled(ctx, '命令执行'); }
      );
      if (answer === CONFIRM_CANCELLED) {
        throw new Error('Cancelled.');
      }
      if (answer === CONFIRM_TIMEOUT) {
        throw new Error('CONFIRM TIMEOUT: nobody answered the command confirmation within ' +
          Math.round(waitMs / 1000) + ' s. The command was NOT executed. Do not retry automatically.');
      }
      if (answer !== 'Run') { throw new Error('User rejected the command.'); }
    }
  }
  const result = await proc.runCommand({
    shell: shell,
    command: command,
    cwd: workspaceRoot() || undefined,
    bashPath: shellEnv.bashPath() || undefined,
    limits: config.process,
    token: ctx.token
  });
  const status = result.ok ? 'OK' : (result.stalled ? 'STALLED (killed)' : result.timedOut ? 'TIMEOUT (killed)' : result.cancelled ? 'CANCELLED' : 'FAILED');
  /* Wrong-dialect detector: bash syntax inside cmd, PowerShell cmdlets inside
   * cmd, && inside PS 5.1, %VAR% inside bash ... The hint is appended right
   * after the failure so the very next retry uses the right syntax. */
  let mismatch = '';
  if (!result.ok && !result.cancelled) {
    mismatch = shellEnv.diagnoseMismatch(shell, command,
      String(result.stderr || '') + '\n' + String(result.stdout || '') + '\n' + String(result.error || ''));
  }
  return 'COMMAND (' + shell + '): ' + pathUtils.clip(command, 200) +
    '\nSTATUS: ' + status + ' | exit=' + result.exitCode + ' | ' + result.durationMs + ' ms' +
    (resolvedShell.note ? '\nNOTE: ' + resolvedShell.note : '') +
    (result.truncated ? ' | output truncated' : '') +
    (result.error ? '\nERROR: ' + result.error : '') +
    (mismatch ? '\nHINT: 疑似 shell 语法错配——' + mismatch : '') +
    '\nSTDOUT:\n' + pathUtils.truncateMiddle(result.stdout || '(empty)', 4000) +
    '\nSTDERR:\n' + pathUtils.truncate(result.stderr || '(empty)', 1200);
}

/* Delegate one well-scoped piece of work to a sub-agent with its own context.
 * Same config, same cancellation token, same hard constraints. Depth and count
 * are bounded so a local model cannot recurse until the VS Code host dies. */
async function runSubtaskTool(args, config, ctx) {
  if (!isSubtaskMode(config)) {
    throw new Error('子任务模式未开启（win7Agent.subtaskMode=false），请在菜单中开启后再调用。');
  }
  const depth = Number(ctx.depth) || 0;
  if (depth >= SUBTASK_MAX_DEPTH) {
    throw new Error('子任务嵌套已达上限 ' + SUBTASK_MAX_DEPTH + ' 层，请直接完成当前工作。');
  }
  const state = ctx.taskState || { subtasks: 0 };
  const cap = subtaskLimit(config);
  if (state.subtasks >= cap) {
    throw new Error('本次任务的子任务数已达上限 ' + cap + '，请基于已有结果继续或汇总。');
  }
  const goal = String(args.goal || args.task || args.description || '').trim();
  if (!goal) { throw new Error('runSubtask 需要 args.goal（子任务目标）。'); }
  const context = pathUtils.truncate(String(args.context || args.background || ''), MAX_RESULT_CHARS);

  state.subtasks += 1;
  const index = state.subtasks;
  const label = '子任务 ' + index + '/' + cap + (depth ? ' · 第' + (depth + 1) + '级' : '') + '：' + pathUtils.clip(goal, 70);
  const emit = typeof ctx.emit === 'function' ? ctx.emit : function () {};
  emit({ type: 'subtask', status: 'start', index: index, depth: depth + 1, text: label });
  /* 主代理的工作方式是「请求 → 拿到完整回复 → 本地执行工具 → 再请求」。
   * 子任务就是一个工具，所以等待期间主代理本来就不会有请求在飞——这不是
   * 中断，但必须说出来，否则状态栏停在「正在执行工具 runSubtask…」几分钟，
   * 看起来就像主任务死了。 */
  emit({
    type: 'phase',
    text: '子任务 ' + index + '/' + cap + ' 运行中，主任务等待其结果（等待期间主任务不发送请求，属正常）…'
  });

  const subConfig = Object.assign({}, config, {
    stream: false,
    maxToolRounds: Math.min(toolRoundBudget(config.maxToolRounds), 8)
  });
  const history = [{
    role: 'user',
    content: '你正在执行一个独立子任务，只交付这一项，不要重复主任务的其他部分。\n' +
      '目标：' + goal + '\n' +
      (context ? '背景与约束：' + context + '\n' : '') +
      '完成后给出简明结论；需要时用工具，工具返回后继续推进直到完成。'
  }];

  let result;
  try {
    result = await runAgent({
      config: subConfig,
      apiKey: ctx.apiKey || '',
      token: ctx.token,
      history: history,
      rules: ctx.rules || {},
      depth: depth + 1,
      taskState: state,
      // 父轮是无人值守的定时任务：子任务的确认也按推荐自动通过。
      unattended: ctx.unattended === true,
      // 子代理写的文件也要能撤回：共用父轮的快照列表。
      snapshots: Array.isArray(ctx.snapshots) ? ctx.snapshots : [],
      // A lesson learned inside a subtask is still a lesson: share the sink.
      onLesson: typeof ctx.onLesson === 'function' ? ctx.onLesson : null,
      autoLearn: typeof ctx.onLesson === 'function',
      onEvent: function (evt) {
        // Keep the parent transcript readable: forward meaningful steps only,
        // never the child's busy/progress/stream events.
        if (evt && ['phase', 'tool', 'awaiting', 'error', 'thought'].indexOf(evt.type) !== -1) {
          emit({ type: 'subtaskEvent', subtask: label, event: evt });
          /* 状态栏跟着子任务走，并一直标明「主任务在等待」：等待几分钟时，
           * 用户能看到子任务推进到哪一步，而不是对着一行静止的文字猜。 */
          if (evt.type === 'phase' && evt.text) {
            emit({
              type: 'phase',
              text: '主任务等待中 · 子任务 ' + index + '：' + pathUtils.clip(String(evt.text), 60)
            });
          }
        }
      }
    });
  } catch (e) {
    result = '子任务执行失败：' + (e && e.message ? e.message : String(e));
  }
  emit({ type: 'subtask', status: 'done', index: index, depth: depth + 1,
    text: label + ' → ' + pathUtils.truncate(result || '(no result)', 80) });
  emit({ type: 'phase', text: '子任务 ' + index + ' 已返回，结果回填主任务，继续推理…' });
  const left = Math.max(0, cap - index);
  return 'SUBTASK RESULT [' + label + ']:\n' + result + '\n\n' +
    (left > 0
      ? '剩余子任务额度：' + left + ' 个（本次已用 ' + index + '/' + cap + '）。清单里还有未完成项就继续调用 runSubtask，一项一次；全部完成后再汇总。'
      : '子任务额度已用完（' + index + '/' + cap + '），请基于已有结论汇总，不要再调用 runSubtask。');
}

/* 从一段正文里数「编号清单」的项数（1) 2、3. 这类行）。
 * 只用于子任务模式的漏项保护：模型列了 3 项却只委派 1 项就收尾时提醒一次。
 * 只认编号行，不认 -/* 列表——后者太常见，容易误判。 */
function countPlanItems(text) {
  const lines = String(text || '').split(/\r?\n/);
  let n = 0;
  for (let i = 0; i < lines.length; i++) {
    if (/^\s*\d{1,2}\s*[).、]/.test(lines[i])) { n += 1; }
    if (n >= 12) { break; }
  }
  return n;
}

/* Collapse any error text to exactly one line: newlines, tabs and runs of * spaces all become a single space, then the tail is cut at MAX_ERROR_CHARS.
 * The prefix "TOOL ERROR: " is added by the caller and must stay intact. */
function oneLineError(text) {
  const flat = String(text === undefined || text === null ? '' : text)
    .replace(/\s+/g, ' ')
    .trim();
  if (flat.length <= MAX_ERROR_CHARS) { return flat; }
  return pathUtils.clip(flat, MAX_ERROR_CHARS) + '...';
}

/* Remove tool-template fragments (DSML markers, invoke/parameter tags) from a
 * reply so a degraded template never leaks as user-visible text. Only used
 * when hasBrokenToolTemplate() confirmed the reply is a broken call, so prose
 * that merely *discusses* such tags is untouched. */
function stripToolTemplateFragments(text) {
  let s = String(text || '');
  /* 整块抠掉「长得像工具调用」的 JSON（坏形/解析不出才走到这里，正常的调用
   * 已被执行不会进入本函数）。支持多行 JSON：按提取出的平衡块删除，而不是
   * 按行判断。普通讨论里没有 "tool": 键或工具名当键的 JSON，不会误伤。 */
  const blocks = extractJsonObjects(s);
  for (let i = 0; i < blocks.length; i++) {
    if (/"tool"\s*:/.test(blocks[i]) ||
        /\{\s*"(?:readFile|importFile|listFiles|getActiveFile|insertText|saveText|createFile|runCommand|runSubtask)"\s*:\s*\{/.test(blocks[i])) {
      /* 连同行尾换行一起删，避免独占一行的调用块留下空行 */
      s = s.replace(blocks[i] + '\n', '').replace(blocks[i], '');
    }
  }
  const lines = s.split('\n').filter(function (line) {
    if (/<\s*\/?\s*[｜|\s]*DSML/i.test(line)) { return false; }
    if (/<\s*\/?\s*(?:[｜|\s]{0,4}DSML[｜|\s]{0,4}\s*)?(?:invoke|parameter|tool_call|calls|function)\b/i.test(line)) { return false; }
    // DeepSeek 特殊 token 泄漏（全角 ｜ + 拉丁字母，如 <｜tool / <｜User｜>）
    if (/<[｜][A-Za-z]/.test(line)) { return false; }
    // v1.24.4：独占一行的裸工具名标签（<runCommand> 等），与 hasBrokenToolTemplate 同一口径
    if (isBareToolTagLine(line)) { return false; }
    // 提取不出平衡块的残缺调用 JSON（截断形态）
    if (/"tool"\s*:\s*"[^"]+"\s*:\s*\{/.test(line)) { return false; }
    return true;
  });
  return lines.join('\n').trim();
}

/* 计划模式下的写操作申请（v1.15.0）。
 * 小模型最大的毛病不是不会改，是「没说清楚就动手改了一大片」。所以计划模式
 * 下每次写文件前先调 change：只写 path + summary（这一处改什么），宿主确认
 * 后回一个 CHANGE OK，模型才去调真正的写工具。
 * 这里有意不接收全文：把整份文件塞进申请既浪费上下文，也让用户看不出重点。 */
async function changeTool(args, config, ctx) {
  const plan = config && config.constraints ? config.constraints.planMode : 'off';
  if (plan === 'readOnly') {
    throw new Error('计划模式（计划内只读）正在生效：本轮不接受改动申请，先把计划写完等用户确认。');
  }
  if (plan !== 'on') {
    return 'CHANGE SKIPPED: 计划模式未开启，直接调用 createFile / saveText / insertText 即可。';
  }
  const reason = String(args.reason || args.why || args.summary || '').trim();
  const path = pathUtils.clip(String(args.path || args.file || '(未填写路径)'), 300);
  if (!reason) {
    throw new Error('change 需要 args.reason（这一步要改什么、为什么改），一句话就够。');
  }
  /* 记进本轮状态：这不只是给模型的一个回执，也让「模型跳过申请直接写」
   * 这件事在自检里说得清（改了几个文件 vs 申请了几次）。 */
  if (ctx && ctx.planTrace && Array.isArray(ctx.planTrace.changes)) {
    ctx.planTrace.changes.push({ path: path, reason: pathUtils.truncate(reason, 120) });
  }
  return 'CHANGE OK: ' + path + ' — ' + pathUtils.truncate(reason, 200) +
    '\n现在可以调用真正的写工具，只改这一步说明的内容。';
}

async function runTool(call, config, ctx) {
  try {
    switch (call.tool) {
      case 'readFile': return await readFileTool(call.args, config);
      case 'importFile': return await importFileTool(call.args, config);
      case 'listFiles': return await listFilesTool(call.args);
      case 'grep': return await grepTool(call.args, config);
      case 'getActiveFile': return await getActiveFileTool();
      case 'insertText': return await insertTextTool(call.args, config, ctx);
      case 'saveText': return await saveTextTool(call.args, config, ctx);
      case 'createFile': return await createFileTool(call.args, config, ctx);
      case 'runCommand': return await runCommandTool(call.args, config, ctx);
      case 'runSubtask': return await runSubtaskTool(call.args, config, ctx);
      case 'change': return await changeTool(call.args, config, ctx);
      default: return 'TOOL ERROR: unknown tool "' + oneLineError(call.tool) +
        '". Allowed: readFile, importFile, listFiles, grep, getActiveFile, insertText, saveText, createFile, runCommand, runSubtask, change.';
    }
  } catch (e) {
    return 'TOOL ERROR: ' + oneLineError(e && e.message ? e.message : String(e));
  }
}

function sleep(ms) {
  return new Promise(function (resolve) { setTimeout(resolve, ms); });
}

/* Local pseudo-streaming. The request itself is always non-streaming, so the
 * tool loop keeps working; the finished text is then replayed in slices, which
 * looks the same to the user without costing any tool execution. The old
 * stream=true branch returned text only and silently skipped every tool. */
async function replayAsStream(text, emit, token) {
  const value = String(text || '');
  emit({ type: 'start' });
  for (let i = 0; i < value.length; i += STREAM_CHUNK_CHARS) {
    /* Stop 必须真的中止这一轮。以前这里静默 return，调用方会把完整正文
     * 当成功返回、落库、标记「已完成」、队列还继续发下一条——点 Stop 看起来
     * 没用。改成抛 Cancelled，和 HTTP / 确认弹窗取消走同一条失败路径。 */
    if (token && token.isCancellationRequested) { throw new Error('Cancelled.'); }
    emit({ type: 'delta', text: value.slice(i, i + STREAM_CHUNK_CHARS) });
    await sleep(STREAM_CHUNK_DELAY_MS);
  }
}

/* Qwen3 等混合思考模型会把思考过程内联在正文里（<think>...</think>），
 * 服务端模板没剥掉时整段原样显示，答案被顶到很后面，还容易让用户误以为
 * 模型在自言自语。这里把思考剥出来走「思考过程」折叠区，正文只留答案。
 * 工具调用解析仍用原始全文，防止调用写在思考块里被丢掉。 */
/* Small models write the tag in every shape: <THINK>, <think >, <thinking>,
 * sometimes unclosed. Normalize first so one code path handles them all;
 * otherwise the raw tag leaks into the visible answer. */
function splitInlineThinking(content) {
  const text = String(content || '');
  if (!/<\/?\s*think/i.test(text)) {
    return { visible: text, thinking: '' };
  }
  const normalized = text
    .replace(/<\s*think(?:ing)?\b[^>]*>/gi, '<think>')
    .replace(/<\s*\/\s*think(?:ing)?\s*>/gi, '</think>');
  let thinking = '';
  let visible = normalized.replace(/<think>([\s\S]*?)<\/think>/gi, function (m, inner) {
    const part = inner.trim();
    if (part) { thinking += (thinking ? '\n' : '') + part; }
    return '';
  });
  const openRe = /<think>/i;
  const m = visible.match(openRe);
  if (m) {
    const before = visible.slice(0, m.index);
    const rest = visible.slice(m.index + 7).trim();
    if (rest) { thinking += (thinking ? '\n' : '') + rest; }
    visible = before;
  }
  visible = visible.replace(/<\/think>/gi, '').replace(/^\s+/, '');
  return { visible: visible, thinking: thinking };
}

/* ---- 失败追踪（自动经验记忆的原料）-------------------------------------
 * key = 工具名，value = [{ tool, error, seq }]。
 *
 * 为什么不是「每个工具只留第一条错误」：
 *   同一个工具在修好之前往往会连错几次，而且几次的错误可以完全不同
 *   （第一次网络抖动/审批超时，第二次才是「文件已存在」）。只留第一条，
 *   真正能总结的那条就被挡掉了 —— 这正是「跑了好几次、最后成功了，经验
 *   却没记上」的主因。
 *
 * seq 是本轮序号：跨轮带过来的失败只能被「同一个工具」的成功消费。否则
 * 用户换了话题、别的工具随便成功一次，就会凭空记一条不相关的经验。 */
let RUN_SEQ = 0;
const MAX_PENDING_PER_TOOL = 3;
/* 失败最多带入下一轮：再久就与「这次真的修好了」无关了。 */
const PENDING_FIX_TTL_RUNS = 1;

function prunePendingFixes(map, runSeq) {
  if (!map || typeof map.forEach !== 'function') { return; }
  const stale = [];
  map.forEach(function (list, tool) {
    const kept = (Array.isArray(list) ? list : []).filter(function (e) {
      return runSeq - (Number(e && e.seq) || 0) <= PENDING_FIX_TTL_RUNS;
    });
    if (kept.length) { map.set(tool, kept); } else { stale.push(tool); }
  });
  for (let i = 0; i < stale.length; i++) { map.delete(stale[i]); }
}

function notePendingFix(map, tool, error, runSeq) {
  const sig = pathUtils.clip(String(error || ''), 600);
  if (!sig) { return; }
  const list = (map.get(tool) || []).slice();
  if (list.some(function (e) { return e.error === sig; })) { return; } // 同一错误重复出现不是新信息
  list.push({ tool: tool, error: sig, seq: runSeq });
  while (list.length > MAX_PENDING_PER_TOOL) { list.shift(); }
  map.set(tool, list);
}

/* 取出「可以认为已解决」的失败：当前工具的全部；其它工具只取本轮内的
 * （同一轮里有成功动作，说明 agent 是在往下推进，而不是换了话题）。 */
function takePendingFixes(map, okTool, runSeq) {
  const taken = [];
  Array.from(map.keys()).forEach(function (tool) {
    const list = map.get(tool) || [];
    const rest = [];
    for (let i = 0; i < list.length; i++) {
      const e = list[i];
      if (tool === okTool || e.seq === runSeq) { taken.push(e); } else { rest.push(e); }
    }
    if (rest.length) { map.set(tool, rest); } else { map.delete(tool); }
  });
  return taken;
}

async function runAgent(params) {
  const config = params.config;
  const apiKey = params.apiKey;
  const token = params.token;
  const emit = typeof params.onEvent === 'function' ? params.onEvent : function () {};
  const history = params.history || [];
  const userRules = params.rules || {};
  const depth = Number(params.depth) || 0;
  const taskState = params.taskState || { subtasks: 0 };
  /* Auto-lessons: only persist AFTER a failure was actually recovered from,
   * never on a lone error — an error the run never solved is not a lesson,
   * it is just bad luck. 宿主按会话传入同一个 Map，这样「这轮没修好、下轮
   * 才修好」也能接上，不必要求一次 run 内自愈。 */
  const onLesson = typeof params.onLesson === 'function' ? params.onLesson : null;
  const autoLearn = params.autoLearn !== false && Boolean(onLesson);
  const pendingFixes = params.pendingFixes instanceof Map ? params.pendingFixes : new Map();
  /* 无人值守（定时任务）：所有确认弹窗按推荐选项自动通过。子任务继承同一个值，
   * 否则主任务不问、子任务照样卡在弹窗上。 */
  const unattended = params.unattended === true;
  const runSeq = ++RUN_SEQ;
  prunePendingFixes(pendingFixes, runSeq);
  /* 工具轮数预算：0 = 只回答、完全不执行工具（见设置项说明）。 */
  const maxRounds = toolRoundBudget(config.maxToolRounds);
  /* 0 时仍给模型一次机会把话说清楚：第一轮的工具调用被拒，第二轮回答。 */
  const loopRounds = maxRounds === 0 ? 1 : maxRounds;
  const startedAt = Date.now();
  let producedChars = 0;

  /* One trace per run: what the agent actually did, not what it says it did. */
  const trace = {
    rounds: 0,
    tools: [],
    writeChecks: [],
    error: '',
    cancelled: false,
    exhausted: false,
    streamMode: config.stream === true
  };
  const userText = lastUserText(history);
  /* Identical call -> how many times it has already failed in this run.
   * Small local models tend to repeat the exact same doomed call; every retry
   * is a wasted round and one more scary TOOL ERROR line in the chat. */
  const callFailures = new Map();

  let digest = '';
  if (depth === 0) { digest = await workspaceDigest(80); }
  /* 技能与经验共用的"这轮在聊什么"依据：取最近几条用户消息。
   * 只取用户侧 —— assistant 自己写的内容会污染匹配（它可能顺口提到 SQL，
   * 而用户其实在问别的事）。最多 3 条、每条截 500 字符。 */
  const skillText = recentSkillText(history);
  const systemPrompt = rules.compileSystemPrompt({
    basePrompt: config.systemPrompt,
    defaultRules: config.defaultRules,
    memoryRules: userRules.memoryRules,
    /* v1.18.1：工作区级规则（换工作区自动失效）与项目级规则。
     * 两者都来自 runtime 的键=工作区指纹存储，所以这里只负责透传。 */
    workspaceRules: userRules.workspaceRules,
    projectRules: userRules.projectRules,
    /* v1.16.1：经验按场景召回，不再全量注入。学得多了也不会把提示词撑爆，
     * 也不会让一堆无关短句占掉小模型的注意力。手写经验（未归类）始终保留。 */
    lessons: lessons.recallLessons(userRules.lessons, { text: skillText }).list,
    /* v1.23.0：会话级经验 —— 用户在当前对话里手写设置，只在本对话生效，
     * 全量注入、不做场景召回（手写的就是要求逐条遵守的）。 */
    sessionLessons: userRules.sessionLessons,
    rememberRules: config.rememberRules,
    constraints: config.constraints,
    subtaskMode: isSubtaskMode(config),
    workspaceDigest: digest,
    agentsMd: depth === 0 ? agentsMdLib.agentsMdSection(workspaceRoot()) : '',
    shellSection: shellEnv.shellSyntaxSection(config.preferShell),
    /* v1.16.1：按本轮对话内容挑技能（SQL / Win7 命令 / 批量改动 / 预算）。
     * 取最近几条用户消息做匹配依据 —— 只看最后一条会漏掉"上一句说了主题、
     * 这一句只说接着改"的情况。 */
    skillSection: skills.renderSkills({ text: skillText }).text
  });
  // Two windows now: message count AND a character budget. The second one is
  // what actually protects a small model's context.
  const recent = takeRecent(history, historyLimit(config), contextCharLimit(config));
  /* v1.17.0：图片只在发请求这一刻展开成多模态 content。
   * ① 历史里的 message.content 始终是字符串 —— compact / 记忆条 / 经验抽取
   *    都靠 .indexOf / .length，改成数组会让它们静默算错。
   * ② 只保留最近几张：再往前的图片从消息上摘掉（文字留着），否则每轮都把
   *    历史图片重发一遍，token 直接爆。 */
  const imageMessages = vision.trimImagesInHistory(recent.messages).map(function (m) {
    if (!Array.isArray(m.images) || !m.images.length) { return m; }
    return Object.assign({}, m, { content: vision.toWireContent(m) });
  });
  const convo = [{ role: 'system', content: systemPrompt }].concat(imageMessages);
  const toolCtx = {
    token: token,
    emit: emit,
    depth: depth,
    unattended: unattended,
    taskState: taskState,
    apiKey: apiKey,
    rules: userRules,
    onLesson: autoLearn ? onLesson : null,
    /* 本轮写入快照：宿主传入共享数组（子任务也写进同一份），run 结束后
     * 宿主据此生成「撤回本轮改动」条目。 */
    snapshots: Array.isArray(params.snapshots) ? params.snapshots : []
  };
  /* 顶栏记忆条要能实时动：工具结果、重试提示、工具调用的正文都会塞进这一轮
   * 的上下文，但它们没有落进会话历史。把「本轮额外占用」按差值报给宿主
   * （扣掉 system prompt 与已经计入 history 的 recent），面板据此推进进度，
   * 而不是等到整轮结束才跳一格。 */
  const baseConvoChars = systemPrompt.length + recent.chars;
  function reportUsage() {
    /* 子代理有自己的上下文，报上来只会把根代理的进度条打乱。 */
    if (depth > 0) { return; }
    let total = 0;
    for (let i = 0; i < convo.length; i++) {
      const m = convo[i];
      if (m && typeof m.content === 'string') { total += m.content.length; }
    }
    /* v1.19.0：同时把"谁占了上下文"算出来一起报。
     * 用真正要发出去的 convo 与 systemPrompt，不另算一套理论值 ——
     * 面板上的分类必须与实际请求逐字对应，否则数字骗人。 */
    let breakdown = null;
    try {
      breakdown = contextBreakdown.breakdown({
        systemPrompt: systemPrompt,
        messages: convo.slice(1)   // 第一条就是 systemPrompt，别重复计
      });
    } catch (e) {
      /* v1.21.1：这里原先引用了未 require 的 runtime，breakdown 一抛错就会
       * 在 catch 里再抛 ReferenceError，顶掉原始异常并中断用量上报。
       * console 是 Node 全局，一定可用。 */
      console.log('context breakdown skipped: ' + (e && e.message));
      breakdown = null;
    }
    emit({
      type: 'usage',
      extraChars: Math.max(0, total - baseConvoChars),
      messages: convo.length,
      breakdown: breakdown
    });
  }

  function phase(text) {
    emit({ type: 'phase', text: text, elapsedMs: Date.now() - startedAt });
  }
  function progress(chars) {
    producedChars += chars;
    emit({ type: 'progress', chars: producedChars });
  }
  function onThought(piece) { emit({ type: 'thought', text: piece }); }

  emit({ type: 'busy', value: true, startedAt: startedAt, timeoutMs: config.timeoutMs });
  emit({ type: 'progress', chars: 0 });
  phase('正在连接模型服务 · 超时 ' + Math.round(config.timeoutMs / 1000) + ' s（可随时点 Stop）');

  let answer = '';
  let autoRetries = 0;
  let formatRetries = 0;
  /* 子任务漏项保护：模型先写编号清单、却只委派其中一项就收尾时，提醒一次
   * （只提醒一次，避免和模型拉锯）。planRound 记下清单出现在哪一轮，防止把
   * 最终汇总里自己列的编号误当成计划。 */
  let planItems = 0;
  let planRound = -1;
  let planNudged = false;
  try {
    for (let round = 0; round <= loopRounds; round++) {
      trace.rounds = round + 1;
      if (token && token.isCancellationRequested) {
        trace.cancelled = true;
        throw new Error('Cancelled.');
      }
      phase(round === 0 ? '请求已发送，等待模型响应（大模型首次加载可能数分钟）…'
        : '第 ' + round + ' 轮：工具结果已回填，继续推理…');
      /* 上一轮可能因为模板/空回复/重试往 convo 里加了消息，逐轮报一次，
       * 让进度条跟着走。 */
      reportUsage();

      let content = '';
      try {
        const result = await chatCompletion({
          config: config,
          apiKey: apiKey,
          messages: convo,
          stream: false,
          token: token,
          onThought: onThought,
          onRetry: function (text) { emit({ type: 'notice', text: text }); }
        });
        content = result.content;
      } catch (e) {
        throw new Error(classifyError(e, config));
      }
      // 内联思考块剥到「思考过程」折叠区；工具解析与历史仍用原始全文。
      const inline = splitInlineThinking(content);
      if (inline.thinking) { emit({ type: 'thought', text: inline.thinking }); }
      const visible = inline.visible;
      answer = visible;
      /* 记下模型自己列的编号清单。放在工具调用分支之前：模型常常先写
       * 「1) … 2) …」再在同一回复里发 runSubtask，只在不带调用的分支里
       * 记会漏掉计划。只记最早出现的那一份，只认根代理。 */
      if (depth === 0 && planRound < 0) {
        const n = countPlanItems(visible);
        if (n >= 2) { planItems = n; planRound = round; }
      }

      const calls = parseToolCalls(content);
      const call = calls[0] || null;
      if (!call) {
        /* Degraded tool-call template: the model clearly tried to call a tool
         * but the template carries no recoverable tool name (e.g. the invoke
         * open tag vanished, leaving only a parameter tag and a lone closing
         * tag). Feed a format error back instead of leaking the raw template
         * as chat text; after two attempts, show the prose with fragments
         * stripped. */
        const brokenTemplate = hasBrokenToolTemplate(content);
        if (brokenTemplate && formatRetries < BROKEN_TEMPLATE_RETRIES && round < loopRounds) {
          formatRetries += 1;
          phase('调用模板不完整，已要求模型重发');
          emit({ type: 'notice', text: '模型输出的调用模板不完整（无法识别工具名），已自动要求重发，原文不显示' });
          convo.push({ role: 'assistant', content: content });
          convo.push({
            role: 'user',
            content: 'TOOL FORMAT ERROR: 你上一条回复里的工具调用模板不完整（缺少工具名，或出现了泄漏的特殊标记），无法执行，模板原文已被丢弃。' +
              '请重新发送这次调用，只用最简单可靠的格式：一行 JSON，例如 {"tool":"runCommand","args":{"command":"...","shell":"powershell"}}。' +
              '如果这一步其实已经不需要执行（任务已完成），就不要输出任何调用模板，直接用文字回答。'
          });
          continue;
        }
        const shown = brokenTemplate
          ? (stripToolTemplateFragments(visible) || '（模型输出的调用模板不完整，已忽略。可重试或直接描述需求。）')
          : visible;
        answer = shown;
        /* Empty-but-thinking replies: the model spent everything inside its
         * thinking block and produced neither prose nor a tool call. Ending
         * the run here looks like a silent success ("已完成" with nothing in
         * the transcript) — nudge it back to work instead. */
        if (!String(shown || '').trim()) {
          if (autoRetries < AUTO_RETRY_MAX && round < loopRounds) {
            autoRetries += 1;
            phase('本轮没有正文，已要求模型继续');
            emit({ type: 'notice', text: '模型本轮只有思考过程，没有正文也没有工具调用，已自动要求继续' });
            convo.push({ role: 'assistant', content: content });
            convo.push({
              role: 'user',
              content: 'EMPTY REPLY: 你上一条回复没有可显示的正文，也没有工具调用。请直接推进任务：要么调用工具完成下一步，要么给出明确结论。不要把全部输出放进思考过程。'
            });
            continue;
          }
          emit({ type: 'notice', text: '⚠ 模型多轮只输出思考过程，没有正文也没有工具调用，已按空回复结束。可换用能力更强的模型或重试。' });
          phase('完成（空回复）');
          emitCheck(emit, config, depth, userText, visible, trace);
          return '';
        }
        /* 伪造执行记录的检测：本轮一次工具都没真跑，正文却出现工具输出的
         * 样子（TOOL RESULT / STATUS: OK …），基本是模型在自编执行过程。
         * 只提示，不改正文——用户据此判断「文件到底有没有被改动」。 */
        if (!trace.tools.length && /TOOL RESULT|STATUS:\s*(OK|FAILED|TIMEOUT|STALLED)/i.test(visible)) {
          emit({
            type: 'notice',
            text: '⚠ 回复里出现了「工具结果」样式的文字，但本轮没有任何真实工具执行——文件并未被改动，请勿据此认定操作已完成'
          });
        }
        /* The model answered with prose only. If this message asked for real
         * work and nothing ran, nudge it once instead of making the user type
         * the same request again. */
        const verdictInfo = evaluateCheck(config, depth, userText, visible, trace);
        if (autoRetries < AUTO_RETRY_MAX && needsAutoRetry(verdictInfo)) {
          autoRetries += 1;
          emit({ type: 'notice', text: '这一轮没有实际动作，已自动要求重做（最多 ' + AUTO_RETRY_MAX + ' 次）' });
          convo.push({ role: 'assistant', content: content });
          convo.push({
            role: 'user',
            content: '你没有调用任何工具，但这条消息要求实际动手（' +
              (verdictInfo && verdictInfo.title ? verdictInfo.title : '没有任何实际操作') +
              '）。请现在直接调用工具完成任务，不要只描述计划或说"已完成"。' +
              '如果确实不需要工具（纯问答），就直接回答并说明为什么不需要。'
          });
          continue;
        }
        /* 清单列了 N 项、只委派了 1 项就想收尾：提醒一次，把剩下的项补完。
         * 只提醒一次，也不在子代理里触发。 */
        if (depth === 0 && !planNudged && isSubtaskMode(config) &&
            planItems >= 2 && taskState.subtasks > 0 && taskState.subtasks < planItems &&
            round < loopRounds &&
            /* 只在模型「宣布收尾」时才提醒：它若正在描述下一步动作，别打断。 */
            /完成|汇总|搞定|finished|done/i.test(shown)) {
          planNudged = true;
          const left = planItems - taskState.subtasks;
          phase('清单还有 ' + left + ' 项未委派，已要求继续');
          emit({ type: 'notice', text: '你列的清单有 ' + planItems + ' 项，目前只完成 ' +
            taskState.subtasks + ' 个子任务，已要求继续（还剩 ' + left + ' 项）' });
          convo.push({ role: 'assistant', content: content });
          convo.push({
            role: 'user',
            content: 'PLAN INCOMPLETE: 你开头列的清单有 ' + planItems + ' 项，但目前只完成了 ' +
              taskState.subtasks + ' 个子任务，还有 ' + left + ' 项没有结论。' +
              '请立刻为下一项调用 runSubtask（一项一次调用），全部有结论后再写汇总。'
          });
          continue;
        }
        if (config.stream === true) {
          await replayAsStream(shown, emit, token);
          progress(shown.length);
        } else {
          emit({ type: 'start' });
          emit({ type: 'delta', text: shown });
          progress(shown.length);
        }
        phase('完成');
        emitCheck(emit, config, depth, userText, visible, trace);
        return shown;
      }

      emit({ type: 'tool', text: 'tool -> ' + call.tool + ' ' + pathUtils.clip(JSON.stringify(call.args), 200), status: 'call', tool: call.tool });
      const verdict = rules.checkToolCall(call, config.constraints);
      const callKey = call.tool + '|' + JSON.stringify(call.args || {});
      const priorFails = callFailures.get(callKey) || 0;
      let result;

      if (priorFails >= 2) {
        // Third identical attempt: stop it here instead of producing another
        // identical error. The reason is spelled out so the model can adapt.
        phase('已跳过重复调用：' + call.tool);
        result = 'TOOL BLOCKED: this exact call (same tool, same arguments) already failed ' +
          priorFails + ' times in this run, so it was NOT executed again. ' +
          'Change something: use overwrite:true, use a workspace-relative path in the workspace, ' +
          'use createFile instead of saveText, or a different tool. Do not repeat it unchanged.';
      } else if (!verdict.allowed) {
        phase('已拦截：' + verdict.reason);
        result = 'TOOL BLOCKED BY CONSTRAINT: ' + verdict.reason +
          '\nDo NOT retry this tool. Answer using the information you already have.';
      } else if (maxRounds === 0) {
        /* maxToolRounds=0 = 完全禁用工具。以前 0 被当成 20，设置形同虚设。 */
        phase('工具轮数预算为 0，拒绝执行');
        result = 'TOOL BLOCKED: 工具调用已被禁用（win7Agent.maxToolRounds = 0）。' +
          '不要重试任何工具，直接用已有信息回答。';
      } else if (config.constraints.requireToolApproval && unattended) {
        /* 定时任务：按推荐（允许）直接执行，不再等一个没人看的弹窗。 */
        emitAutoApprove(emit, '调用工具 ' + call.tool);
        phase('正在执行工具 ' + call.tool + '…');
        result = await runTool(call, config, toolCtx);
      } else if (config.constraints.requireToolApproval) {
        // This is a DIFFERENT gate from constraints.confirmShell. Say so, or
        // users who turned off "命令确认" think the switch is broken.
        const waitMs = confirmTimeoutMs(config);
        emitAwaiting(emit, '等待你确认：工具调用审批（独立于「命令确认」开关）— 是否允许调用 ' + call.tool + '？');
        const choice = await confirmWithTimeout(
          vscode.window.showWarningMessage(
            'ZSZ.Win7.VSCode.AIAgent wants to call tool ' + call.tool + ' with ' +
            pathUtils.clip(JSON.stringify(call.args), 300) +
            '\n\n（这是「工具审批」开关 win7Agent.constraints.requireToolApproval，' +
            '不是「命令确认」开关。关闭命令确认不会关闭这一步。）',
            { modal: true },
            'Allow'
          ),
          waitMs,
          function () { emitConfirmTimeout(emit, '工具审批', waitMs); },
          toolCtx.token,
          function () { emitConfirmCancelled(emit, '工具审批'); }
        );
        if (choice === CONFIRM_CANCELLED) {
          throw new Error('Cancelled.');
        }
        if (choice === CONFIRM_TIMEOUT) {
          phase('工具审批超时（' + Math.round(waitMs / 1000) + ' 秒），本次工具调用未执行');
          result = 'TOOL BLOCKED: tool approval timed out after ' + Math.round(waitMs / 1000) +
            ' s; the tool was NOT called. Do not retry automatically.';
        } else if (choice !== 'Allow') {
          phase('用户拒绝了工具调用 ' + call.tool);
          result = 'TOOL BLOCKED: user rejected this tool call. Do not retry.';
        } else {
          phase('正在执行工具 ' + call.tool + '…');
          result = await runTool(call, config, toolCtx);
        }
      } else {
        phase('正在执行工具 ' + call.tool + '…');
        result = await runTool(call, config, toolCtx);
      }

      /* Several calls in one reply: only the first runs. Say so explicitly,
       * otherwise the model believes the rest were executed too. */
      if (calls.length > 1) {
        result += '\nNOTE: your reply contained ' + calls.length + ' tool calls; only the first (' +
          call.tool + ') was executed. Send one tool call per reply.';
      }

      const toolStatus = toolStatusOf(result);
      if (toolStatus === 'ok') { callFailures.delete(callKey); } else { callFailures.set(callKey, priorFails + 1); }

      /* 自动经验记忆：失败先记在案（同一工具可记多条不同错误），之后有成功
       * 动作才算「问题已解决」，这时才把解决方式沉淀成经验交给宿主持久化。
       * 只在报错当场总结会把「这次就是跑不通」的噪声也记成经验。 */
      if (toolStatus === 'failed') {
        notePendingFix(pendingFixes, call.tool, result, runSeq);
      }
      if (toolStatus === 'ok' && pendingFixes.size) {
        /* 先把已解决的失败取出来（即使自动学习关着也要清账），否则关掉一阵
         * 再打开会把旧账当成新经验补记。 */
        const fixes = takePendingFixes(pendingFixes, call.tool, runSeq);
        const taught = Object.create(null);
        for (let i = 0; i < fixes.length && autoLearn; i++) {
          const lesson = lessons.deriveLesson(fixes[i]);
          if (!lesson || taught[lesson.id]) { continue; }
          taught[lesson.id] = true;
          try { await onLesson(lesson); } catch (e) { /* 记忆失败不影响任务本身 */ }
        }
      }
      trace.tools.push({
        tool: call.tool,
        status: toolStatus,
        path: String((call.args && call.args.path) || '')
      });
      if (toolStatus === 'ok' && (call.tool === 'saveText' || call.tool === 'createFile')) {
        const written = diskCheckOf(String((call.args && call.args.path) || ''), startedAt);
        if (written) { trace.writeChecks.push(written); }
      }

      emit({ type: 'tool', text: pathUtils.truncate(result, 600), status: toolStatus, tool: call.tool });
      convo.push({ role: 'assistant', content: content });
      convo.push({ role: 'user', content: 'TOOL RESULT for ' + call.tool + ':\n' + pathUtils.truncateMiddle(result, MAX_RESULT_CHARS) });
      reportUsage();
    }

    trace.exhausted = true;
    phase('达到工具轮数上限');
    emitCheck(emit, config, depth, userText, answer, trace);
    return answer || '(no answer)';
  } catch (e) {
    /* Errors and cancellations still get a verdict: the user needs to know
     * that this round did not finish, and what was already done before it broke. */
    trace.error = e && e.message ? e.message : String(e);
    if (token && token.isCancellationRequested) { trace.cancelled = true; }
    emitCheck(emit, config, depth, userText, answer, trace);
    throw e;
  } finally {
    emit({ type: 'busy', value: false, elapsedMs: Date.now() - startedAt });
  }
}

module.exports = {
  runAgent,
  parseToolCall,
  parseToolCalls,
  runTool,
  oneLineError,
  stripToolTemplateFragments,
  MAX_ERROR_CHARS,
  splitInlineThinking,
  countPlanItems,
  isShellCommandAllowed,
  isSubtaskMode,
  confirmWithTimeout,
  confirmTimeoutMs,
  replayAsStream,
  emitConfirmCancelled,
  CONFIRM_TIMEOUT,
  CONFIRM_CANCELLED,
  historyLimit,
  contextCharLimit,
  takeRecent,
  imageBytesOf,
  needsAutoRetry,
  MAX_RESULT_CHARS,
  DEFAULT_MAX_CONTEXT_CHARS,
  subtaskLimit,
  SUBTASK_MAX_DEPTH,
  /* 纯函数，给离线审计用：失败追踪的入队 / 消费 / 过期规则 */
  notePendingFix,
  takePendingFixes,
  prunePendingFixes,
  MAX_PENDING_PER_TOOL,
  PENDING_FIX_TTL_RUNS,
  /* 纯函数，给离线审计用：工具结果定级 / 轮数预算 */
  toolStatusOf,
  toolRoundBudget
};
