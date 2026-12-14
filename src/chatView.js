'use strict';

const vscode = require('vscode');
const fs = require('fs');
const manifest = require('../package.json');
const runtime = require('./runtime');
const { runAgent, historyLimit, contextCharLimit, takeRecent } = require('./agent');
const compact = require('./compact');
const snapLib = require('./snapshots');
/* v1.23.0：会话级经验复用 lessonsLib 的归一化与字符预算。 */
const lessonsLib = require('./lessons');
const fileIndex = require('./fileIndex');
const failure = require('./failure');
const schedulerLib = require('./scheduler');
/* v1.17.0：图片识别的体积/类型校验。 */
const vision = require('./vision');
/* v1.19.0：上下文用量分解（token 换算 + 分类归因）。 */
const contextBreakdown = require('./contextBreakdown');
const pathUtils = require('./pathUtils');

const EXT_ID = manifest.publisher + '.' + manifest.name;

/* History replay cap. Imported files push their FULL text into the history;
 * replaying that verbatim into a fresh webview would freeze the DOM and cost
 * megabytes of scrollback. The complete text stays in the context either way. */
const REPLAY_MAX_CHARS = 4000;

/* 合并清单的序号刻度（v1.15.0）：待发送队列从 1 起算，定时任务从大数起编，
 * 两者共用一个 seq 空间就能稳定排序——待发送永远排在前面（它确实更早发），
 * 拖动时面板交出完整 id 序列，宿主按新位置把两边的号一起重编。 */
const NET_SEQ_BASE = 100000;

/* 面板挂载后多久预热 @ 文件索引（v1.15.2）。0 = 不预热。 */
const INDEX_PREWARM_DELAY_MS = 800;

function makeNonce() {
  const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
  let text = '';
  for (let i = 0; i < 32; i++) {
    text += chars.charAt(Math.floor(Math.random() * chars.length));
  }
  return text;
}

class ChatViewProvider {
  constructor(extensionUri) {
    this._extensionUri = extensionUri;
    this._views = [];       // every attached webview (sidebar + editor panels)
    this._panel = null;     // the single editor-area panel, if open
    /* 会话列表：每项 { id, title, updatedAt, history }。_history 始终指向当前会话的
     * history 数组（引用），所以发送/追加/清空都作用在同一个数组上，切换只是换引用。 */
    const saved = runtime.getSessions();
    this._sessions = saved.items.slice();
    if (!this._sessions.length) { this._sessions.push(this._blankSession()); }
    this._activeId = saved.activeId;
    if (!this._sessions.some((s) => s.id === this._activeId)) { this._activeId = this._sessions[0].id; }
    this._history = this._findSession(this._activeId).history;
    this._pending = [];
    this._attachments = [];  // imported files shown above the input box
    /* 每轮写入快照（内存，最多 5 轮）：{ id, at, files: [{rel, existed, content}] }。
     * 只存内存：文件内容可能很大，落盘的过期快照重启后反而危险。 */
    this._snapshots = [];
    /* 跨轮失败追踪：key = 会话 id，value = Map（结构见 agent.js pendingFixes）。
     * 小模型常见的「这轮没修好、下一轮才修好」需要能接上，否则经验只在
     * 单次 run 内有效，多数真实修复都会被丢掉。只存内存，不落盘。 */
    this._fixMaps = Object.create(null);
    /* v1.18.0：多会话并行。
     *
     * 以前 _busy / _cts / _liveReplyText 全是单例字段，含义是"整个扩展只有
     * 一轮在跑"。要做到「A 会话在跑时切到 B 会话再发一条」，运行态必须按
     * 会话隔离 —— 否则切会话会把 A 的取消令牌和正在生成的正文一起换掉，
     * A 那一轮就成了孤儿：还在跑、还在发事件、但没人能停它。
     *
     * this._runs[sessionId] = { cts, liveText, liveReply, liveExtra, startedAt }
     *
     * _busy / _cts / _liveReplyText 改成访问器（见类定义末尾的 get/set），
     * 永远读写「当前会话」的那一份。这样几百处读取它们的代码一行都不用改，
     * 语义却自动变成"当前会话是否在跑"。
     */
    this._runs = Object.create(null);
    /* 本轮尚未落进历史的占用：工具结果（宿主从 agent 的 usage 事件得知）与
     * 正在流式生成的回复（按 delta 累加）。进度条要「实时动」，靠的就是这两项；
     * 否则一轮里只在发送和结束各跳一次。
     * v1.18.0 起这三项也随会话隔离（见 _run 访问器），
     * 不然切到 B 会话会看到 A 的实时字数在跳。 */
    this._memoryTimer = null;
    /* 定时任务撞上正在回复时的等待队列：宿主侧排队，这一轮结束立刻接着跑。
     * 前端那条队列是「用户手动打的字」，两者互不干扰。落盘是为了让用户在
     * 面板里撤销/调顺序，重载窗口后待执行任务也不会凭空消失。 */
    this._autoPending = runtime.getPendingRuns();
    /* v1.15.2：@ 索引的预热时机。默认挂载后 800ms 空闲预热；用户可以在设置里
     * 关掉（win7Agent.prewarmFileIndex=false），关掉后只有第一次打 @ 才扫。 */
    this._indexWarmTimer = null;
    this._prewarmIndex = (function () {
      try {
        const cfg = vscode.workspace.getConfiguration('win7Agent');
        return cfg.get('prewarmFileIndex') !== false;
      } catch (e) { return true; }
    })();
    /* 面板首次可见时把设置体检提前叫醒（见 extension.js）。 */
    this._onFirstVisible = null;
    this._autoDrainTimer = null;
    this._lastAnswer = '';
    /* @ 引用的文件清单：自己遍历工作区（不依赖搜索索引），带 60s 缓存。
     * 刚打开窗口时 VS Code 的 search provider 往往还没就绪，findFiles 会
     * 返回空/残缺，用户看到的就是「@ 里少了一大半文件」。 */
    this._mentionIndex = fileIndex.createFileIndex(vscode);
  }

  /* ---- conversation sessions ---- */

  _blankSession() {
    return {
      id: 's' + Date.now().toString(36) + '-' + Math.floor(Math.random() * 1e4).toString(36),
      title: '新对话',
      updatedAt: Date.now(),
      history: [],
      /* v1.23.0：会话级经验（用户手写、只在本对话生效）。 */
      lessons: [],
      /* v1.20.0：后台跑完但用户还没切过来看。
       * 用户在 B 会话里忙着，A 会话跑完了 —— 不提示的话他不会知道，
       * 可能一直等，或者以为 A 被中断了。切到 A 就清掉（看过了）。 */
      unreadDone: false
    };
  }

  _findSession(id) {
    for (let i = 0; i < this._sessions.length; i++) {
      if (this._sessions[i].id === id) { return this._sessions[i]; }
    }
    return null;
  }

  /* ---- 会话级经验（v1.23.0）----
   * 用户手动设置、只在本对话生效。存在会话对象自己的 lessons 字段里，
   * 所以切换/新建对话不会带上、删除对话随之消失、冷启动能恢复。
   * 复用 lessonsLib 的归一化与 12000 字符预算，和自动经验同一套结构。 */
  _sessionLessons(sid) {
    const s = this._findSession(sid || this._activeId);
    return s ? lessonsLib.normalizeLessons(s.lessons) : [];
  }

  addSessionLesson(sid, text) {
    const s = this._findSession(sid || this._activeId);
    if (!s) { return { ok: false, message: '会话不存在' }; }
    const clean = lessonsLib.sanitizeLessonText(text);
    if (!clean) { return { ok: false, message: '经验内容为空' }; }
    /* 时间戳 + 随机后缀做 id：用户可能加多条内容相近的经验，不该互相覆盖。 */
    const id = 'session-' + Date.now().toString(36) + '-' +
      Math.floor(Math.random() * 1e4).toString(36);
    const next = lessonsLib.addLesson(s.lessons, { id: id, text: clean });
    s.lessons = next;
    this._saveSessions();
    this.postState();
    return { ok: true, text: clean, count: next.length };
  }

  removeSessionLesson(sid, index) {
    const s = this._findSession(sid || this._activeId);
    if (!s) { return { ok: false }; }
    const list = lessonsLib.normalizeLessons(s.lessons);
    if (index < 0 || index >= list.length) { return { ok: false, count: list.length }; }
    list.splice(index, 1);
    s.lessons = list;
    this._saveSessions();
    this.postState();
    return { ok: true, count: list.length };
  }

  clearSessionLessons(sid) {
    const s = this._findSession(sid || this._activeId);
    if (!s) { return { ok: false }; }
    s.lessons = [];
    this._saveSessions();
    this.postState();
    return { ok: true, count: 0 };
  }

  /* 管理菜单：列出本对话经验（点一条删除）、新增、清空。
   * 命令面板入口不带 sid 时用 _activeId；面板菜单入口会带当前会话 id。 */
  async manageSessionLessons(sid) {
    const appName = runtime.getExtensionInfo().name;
    const targetSid = String(sid || this._activeId || '');
    const list = this._sessionLessons(targetSid);
    const items = list.map(function (lesson, index) {
      return {
        label: lesson.text,
        description: '本对话 · 点选删除',
        lessonIndex: index
      };
    });
    if (!list.length) {
      items.push({ label: '$(info) 本对话还没有经验', description: '点下方「添加一条」给当前对话记一条要求' });
    }
    items.push({ label: '$(add) 添加一条本对话经验', description: '只在当前对话生效，换对话不带过去', action: 'add' });
    if (list.length) {
      items.push({ label: '$(trash) 清空本对话经验', description: '只清当前对话的，不影响长期要求与自动经验', action: 'clear' });
    }
    const pick = await vscode.window.showQuickPick(items, {
      placeHolder: '本对话经验 ' + list.length + ' 条（仅当前对话生效）｜点一条删除，或添加新的一条'
    });
    if (!pick) { return; }
    if (pick.lessonIndex !== undefined) {
      const answer = await vscode.window.showWarningMessage(
        '删除这条本对话经验？\n\n' + pick.label, { modal: true }, '删除');
      if (answer === '删除') {
        this.removeSessionLesson(targetSid, pick.lessonIndex);
        vscode.window.showInformationMessage(appName + ': 已删除一条本对话经验。');
      }
      return;
    }
    if (pick.action === 'add') {
      const text = await vscode.window.showInputBox({
        prompt: '输入一条只在本对话生效的经验/要求（例：本对话里注释都用中文）',
        placeHolder: '一句话说清要 AI 在当前对话里怎么做',
        ignoreFocusOut: true
      });
      if (text === undefined || !text.trim()) { return; }
      const saved = this.addSessionLesson(targetSid, text);
      if (saved.ok) {
        vscode.window.showInformationMessage(appName + ': 已记下本对话经验（共 ' + saved.count + ' 条）。');
      }
      return;
    }
    if (pick.action === 'clear') {
      const answer = vscode.window.showWarningMessage(
        '清空当前对话的全部经验？长期要求与自动经验不受影响。', { modal: true }, '清空');
      if (answer === '清空') {
        this.clearSessionLessons(targetSid);
        vscode.window.showInformationMessage(appName + ': 本对话经验已清空。');
      }
    }
  }

  /* 某个会话的失败追踪表（懒创建）。会话之间互不干扰，避免 A 会话的报错
   * 被 B 会话的成功调用「顺手记成经验」。 */
  _pendingFixesFor(id) {
    const key = String(id || this._activeId || '');
    if (!this._fixMaps[key]) { this._fixMaps[key] = new Map(); }
    return this._fixMaps[key];
  }

  /* _sessionItems 已移到类末尾，和运行态访问器放在一起（v1.18.0：
   * 列表要带上 running 标记，逻辑依赖 isSessionBusy）。 */

  /* 只发列表与当前会话，屏幕内容由 webview 自己按会话保存快照后恢复。 */
  _publishSessions() {
    this._post({
      type: 'sessions',
      items: this._sessionItems(),
      activeId: this._activeId,
      count: this._history.length,
      /* v1.23.0：会话切换必发 sessions，带当前会话经验数让菜单按钮跟着刷新。 */
      sessionLessonCount: this._sessionLessons(this._activeId).length
    }, true);
  }

  _saveSessions() {
    runtime.saveSessions({ activeId: this._activeId, items: this._sessions });
  }

  /* v1.18.0：可以在当前会话回复期间新开一个 —— 这正是"一个任务跑着、
   * 另开一个聊别的"的入口。原来这里拒绝，是因为运行态全局唯一。 */
  newSession() {
    const s = this._blankSession();
    this._sessions.unshift(s);
    /* v1.18.0：超上限时要挤掉最旧的，但**正在跑的会话不能挤** ——
     * 挤掉之后它那一轮还在跑，回答会写进一个已经不在列表里的会话，
     * 用户重启后什么都找不到。从尾部往前找第一个空闲的会话挤掉。 */
    while (this._sessions.length > runtime.MAX_SESSIONS) {
      let victim = -1;
      for (let i = this._sessions.length - 1; i >= 0; i--) {
        if (!this.isSessionBusy(this._sessions[i].id)) { victim = i; break; }
      }
      if (victim < 0) { break; }   // 全在跑：宁可暂时超限，也不丢跑到一半的会话
      this._sessions.splice(victim, 1);
    }
    this._activeId = s.id;
    this._history = s.history;
    this._attachments = [];
    this._lastAnswer = '';
    this._rebindViews(s.id);
    /* v1.24.3：先发 sessions（前端据此切到新会话、载入它的队列快照），
     * 再发 busy（带新会话 sid）—— 顺序反了前端会在旧会话上下文里收到
     * 新会话的忙碌态，切屏后被清掉，Stop 按钮和计时器就不出现。 */
    this._publishSessions();
    this._syncBusyToViews();
    this._saveSessions();
    this._replay();
  }

  /* v1.18.0：切换会话不再要求"先等这一轮结束"。
   *
   * 原来这里有一道 `if (this._busy) 拒绝` —— 它假设全局只有一轮在跑。
   * 现在运行态按会话隔离（见 _run），切走只是换 _history 引用：
   * 原会话那一轮在自己的 sid 上继续跑，事件也只会投给显示它的视图，
   * 不会污染新会话。 */
  switchSession(id) {
    const s = this._findSession(id);
    if (!s || s.id === this._activeId) { return; }
    this._activeId = s.id;
    this._history = s.history;
    /* v1.20.0：用户切过来了 = 看过了，清掉未读提示。
     * 这一步必须在 _publishSessions 之前做，否则面板还会闪一下红点。 */
    s.unreadDone = false;
    this._attachments = [];
    this._lastAnswer = '';
    /* v1.24.2：把视图锚定到新会话。前端 ready 不带 sid，entry.sessionId
     * 首次就绪后被钉死；不重绑的话，切到 B 后从面板发的消息仍按 A 处理，
     * A 在跑就被 queueRejected 打回队列 —— 表现出来就是"新对话也要排队"。 */
    this._rebindViews(s.id);
    /* v1.24.3：先发 sessions 让前端切屏、载入目标会话的队列快照，
     * 再发 busy 同步这一屏的忙碌态（顺序反了会被 switchScreen 清掉）。 */
    this._publishSessions();
    /* 切回来时把"这个会话是否在跑"同步给面板：它可能在后台跑了很久。 */
    this._syncBusyToViews();
    this._saveSessions();
    this._replay();
    /* 这个会话如果还有另一轮在后台跑，把已生成的正文补上，别让用户对着
     * 半截内容等。 */
    const run = this._run(s.id);
    if (run.cts && run.liveText) {
      this._post({ type: 'start', sid: s.id }, false);
      this._post({ type: 'delta', text: run.liveText, sid: s.id }, false);
    }
  }

  /* 删掉一个对话。删的是当前对话就切到列表里剩下的第一个；只剩这一个时
   * 不把列表清空，而是换成新的空白对话（否则列表空了没地方可去）。 */
  deleteSession(id) {
    const idx = this._sessions.findIndex((s) => s.id === id);
    if (idx < 0) { return; }
    if (this._busy && id === this._activeId) {
      this._post({ type: 'notice', text: '正在回复，等这一轮结束再删除当前对话。' }, false);
      return;
    }
    const wasActive = id === this._activeId;
    this._sessions.splice(idx, 1);
    delete this._fixMaps[String(id)];
    if (!this._sessions.length) { this._sessions.push(this._blankSession()); }
    if (wasActive) {
      this._activeId = this._sessions[0].id;
      this._history = this._sessions[0].history;
      this._attachments = [];
      this._lastAnswer = '';
      this._rebindViews(this._activeId);
      this._replay();
    }
    this._publishSessions();
    this._saveSessions();
  }

  /* 前端点「改名」：弹输入框，预填当前标题，确认后落到指定会话。
   * 用 showInputBox 而不是前端 prompt —— webview 里的 prompt 在 1.70.2
   * 可能被 CSP 拦掉，宿主弹窗稳定且能复用 escape 取消语义。 */
  async promptRenameSession(id) {
    const s = this._findSession(String(id || ''));
    if (!s) { return; }
    const picked = await vscode.window.showInputBox({
      prompt: '给这个对话起个名字（只改显示标题，不影响对话内容）',
      value: s.title && s.title !== '新对话' ? s.title : '',
      placeHolder: '例如：报价单核对',
      ignoreFocusOut: true
    });
    if (picked === undefined) { return; }
    const clean = String(picked || '').replace(/\s+/g, ' ').trim();
    if (!clean) {
      vscode.window.showInformationMessage(runtime.getExtensionInfo().name + ': 名字不能为空，已保留原标题。');
      return;
    }
    this.renameSession(s.id, clean);
  }

  /* v1.24.3：用户手动给对话改名。与 _touchSessionTitle 的自动命名不同，
   * 这里允许改成任意非空文本（含已经自动命名过的会话）。
   * 显式 sid：列表里每一行都能改名，不限于当前会话。
   * 返回 true 表示真的改了（供测试与提示用）。 */
  renameSession(id, title) {
    const s = this._findSession(String(id || ''));
    if (!s) { return false; }
    const clean = String(title || '').replace(/\s+/g, ' ').trim();
    if (!clean) { return false; }
    s.title = pathUtils.clip(clean, 28);
    s.updatedAt = Date.now();
    this._saveSessions();
    /* 标题变了要立刻刷新列表，否则要等下一次切换才看得到新名字。 */
    this._publishSessions();
    return true;
  }

  /* 首条消息当会话名，列表里才认得出是哪一轮对话。
   * v1.18.0：显式传 sid —— 后台会话跑完时 _activeId 可能已经是别的会话，
   * 按 _activeId 改名会把标题写到错误的会话上。 */
  _touchSessionTitle(text, sid) {
    const s = this._findSession(sid || this._activeId);
    if (!s) { return; }
    const clean = String(text || '').replace(/\s+/g, ' ').trim();
    if (clean && (!s.title || s.title === '新对话')) { s.title = pathUtils.clip(clean, 28); }
    s.updatedAt = Date.now();
    this._saveSessions();
    /* 标题变了要通知列表，否则后台会话跑完标题不刷新。 */
    this._publishSessions();
  }

  /* The transcript lives only in the webview DOM: closing the panel (or
   * switching sessions) destroys it. Every fresh attach and every session
   * switch therefore replays the persisted history, or the panel looks
   * empty even though the conversation is still there. */
  _replayItems() {
    return (this._history || []).map((m) => {
      const role = m && m.role === 'assistant' ? 'assistant' : 'user';
      let text = String((m && m.content) || '');
      if (text.length > REPLAY_MAX_CHARS) {
        text = text.slice(0, REPLAY_MAX_CHARS) +
          '\n\n（内容过长，仅显示前 ' + REPLAY_MAX_CHARS + ' 字符；完整内容仍在对话上下文中）';
      }
      const item = { role: role, content: text };
      /* 定时发出去的消息在历史里带 scheduled 时间戳：重开面板后仍能看出
       * 这一轮不是自己打的，而是凌晨两点排的批。 */
      if (m && m.scheduled) { item.scheduled = Number(m.scheduled) || 1; }
      return item;
    });
  }

  /* entry 给定时只发给那个视图：webview 的脚本还没跑起来时广播的 replay
   * 会丢（监听器尚未注册），ready 握手后再定向补一次才不会白屏。 */
  _replay(entry) {
    /* 重放 = 换了会话，记忆条必须跟着换；顺手推一次比在每个调用点重复更省事。 */
    this.postMemory();
    const items = this._replayItems();
    if (entry && entry.webview) {
      try { entry.webview.postMessage({ type: 'replay', items: items }); } catch (e) { /* 视图已销毁 */ }
      return;
    }
    this._post({ type: 'replay', items: items }, false);
  }

  /* Shared attach path for the sidebar WebviewView and editor WebviewPanel.
   * Both render the same HTML and drive the same conversation session. */
  _attach(part) {
    const webview = part.webview;
    webview.options = {
      enableScripts: true,
      localResourceRoots: [vscode.Uri.joinPath(this._extensionUri, 'media')]
    };
    webview.html = this._getHtml(webview);

    const entry = { webview: webview, part: part };
    this._views.push(entry);
    part.onDidDispose(() => {
      const i = this._views.indexOf(entry);
      if (i !== -1) { this._views.splice(i, 1); }
      if (part === this._panel) { this._panel = null; }
    });
    webview.onDidReceiveMessage((msg) => this._onMessage(msg, entry));

    // Replay order matters: first wipe the DOM and lay down the persisted
    // history, THEN replay queued live-run events so in-flight output
    // continues below the restored transcript.
    this._replay();
    const queued = this._pending;
    this._pending = [];
    queued.forEach((msg) => { this._post(msg, false); });
    this.postState();
    this.postSchedules();
    this.postAutoQueue();

    /* v1.15.2：文件索引不再在挂载瞬间就扫全工作区。大仓库里这是一次完整
     * 目录遍历（打开就卡一下的主因之一），而绝大多数会话根本不会用 @。
     * 改成面板空闲后预热：先让首屏画完，再在 800ms 的静默期里扫。用户第一次
     * 打 @ 时若还没扫完，_sendMentionFiles 会自己 await 同一份缓存，不会重复扫。 */
    if (typeof this._onFirstVisible === 'function') {
      const cb = this._onFirstVisible;
      this._onFirstVisible = null;
      setTimeout(cb, 0);
    }
    if (this._prewarmIndex) {
      const self = this;
      this._indexWarmTimer = setTimeout(function () {
        self._indexWarmTimer = null;
        self._mentionIndex.collect().catch(function () {});
      }, INDEX_PREWARM_DELAY_MS);
    }
  }

  /* 换工作区/加文件夹后清单要重算，否则新目录里的文件一直 @ 不到。 */
  invalidateFileIndex() {
    this._mentionIndex.invalidate();
  }

  resolveWebviewView(webviewView) {
    this._attach(webviewView);
  }

  /* Open a second chat surface in the editor area so the chat can sit beside
   * the file explorer (or any editor) instead of sharing the sidebar. */
  showEditorPanel() {
    if (this._panel) {
      this._panel.reveal(vscode.ViewColumn.Beside, true);
      return;
    }
    if (typeof vscode.window.createWebviewPanel !== 'function') {
      vscode.window.showErrorMessage('当前 VS Code 不支持在编辑器区域打开面板。');
      return;
    }
    const panel = vscode.window.createWebviewPanel(
      'win7Agent.chatPanel',
      'ZSZ AI Agent · 对话',
      vscode.ViewColumn.Beside,
      {
        enableScripts: true,
        retainContextWhenHidden: true,
        localResourceRoots: [vscode.Uri.joinPath(this._extensionUri, 'media')]
      }
    );
    this._panel = panel;
    this._attach(panel);
    panel.reveal(vscode.ViewColumn.Beside, true);
  }

  /* ---- webview 资源缓存穿透（v1.9.1）----
   * VS Code 1.70 的 webview 会按 URL 缓存脚本；升级时如果只覆盖同名文件夹
   * （或只重载窗口），协议层/Chromium 缓存可能仍回旧脚本，用户看到的就还是
   * 旧界面。给脚本/样式 URL 附上「版本号-构建时间戳」查询参数，文件一换
   * URL 就变，缓存自然失效。协议处理器只取 URI.path 解析文件路径，
   * query 不影响加载。 */
  _mediaStamp() {
    if (!this._mediaStampCache) {
      let stamp = manifest.version;
      try {
        const st = fs.statSync(vscode.Uri.joinPath(this._extensionUri, 'media', 'chat.js').fsPath);
        stamp = manifest.version + '-' + Math.floor(st.mtimeMs);
      } catch (e) { /* 读不到就用版本号兜底 */ }
      this._mediaStampCache = stamp;
    }
    return this._mediaStampCache;
  }

  _getHtml(webview) {
    const nonce = makeNonce();
    const info = runtime.getExtensionInfo();
    const stamp = '?v=' + this._mediaStamp();
    const cssUri = webview.asWebviewUri(vscode.Uri.joinPath(this._extensionUri, 'media', 'chat.css')) + stamp;
    const jsUri = webview.asWebviewUri(vscode.Uri.joinPath(this._extensionUri, 'media', 'chat.js')) + stamp;
    const mdUri = webview.asWebviewUri(vscode.Uri.joinPath(this._extensionUri, 'media', 'markdown.js')) + stamp;
    const appName = info.name;
    return '<!DOCTYPE html>\n' +
      '<html lang="zh-CN">\n' +
      '<head>\n' +
      '<meta charset="UTF-8">\n' +
      '<meta http-equiv="Content-Security-Policy" content="default-src \'none\'; style-src ' + webview.cspSource + ' \'unsafe-inline\'; script-src \'nonce-' + nonce + '\';">\n' +
      '<meta name="viewport" content="width=device-width, initial-scale=1.0">\n' +
      '<link href="' + cssUri + '" rel="stylesheet">\n' +
      '<title>' + appName + '</title>\n' +
      '</head>\n' +
      '<body>\n' +
      '<div class="hdr">' +
        '<span class="title" title="' + appName + '">ZSZ · AI Agent</span>' +
        '<span id="keystate" class="badge" title="点击查看连接诊断">checking</span>' +
        '<button id="menuToggle" class="iconbtn menu-toggle" title="选项" aria-label="选项" aria-expanded="false">···</button>' +
        '<div id="menu" class="menu" hidden>' +
          '<div class="menu-head"><button id="author" class="menu-author" title="© 2026 ' + info.author + ' · MIT 许可 · 反馈：' + info.email + ' · 点击查看关于">© ' + info.author + ' · MIT · v' + info.version + '</button></div>' +
          '<button id="clear" class="menu-item" title="清空当前对话（屏幕和上下文都清）">清空当前对话</button>' +
          '<button id="keybtn" class="menu-item" title="设置或更换 API Key">设置 API Key</button>' +
          '<button id="rules" class="menu-item" title="管理长期要求">长期要求 (0)</button>' +
          '<button id="lessons" class="menu-item" title="查看/删除自动总结的经验">经验记忆 (0)</button>' +
          '<button id="sessionLessons" class="menu-item" title="手动设置只在本对话生效的经验">本对话经验 (0)</button>' +
          '<button id="profiles" class="menu-item" title="多套模型配置一键切换">模型配置</button>' +
          '<div class="menu-sep"></div>' +
          '<button id="panelbtn" class="menu-item" title="在编辑器区域打开独立聊天窗">在新面板打开</button>' +
          '<button id="endpoint" class="menu-item" title="设置服务地址 / 端口">服务地址 / 端口</button>' +
          '<button id="settings" class="menu-item" title="打开插件设置">插件设置</button>' +
        '</div>' +
        /* 3 个运行开关（v1.15.3 由 5 个合并而来）：
         *   权限  —— 全局写入 + 计划两态（只读 / 先计划）合成一个"现在能不能写"
         *   确认  —— 写入确认 + 命令确认合成一个"要问几次"
         *   子任务
         * 原来 5 个按钮在窄侧栏里折成两三行，而且「写入：只读」和「计划：只读」
         * 两个都叫只读，用户根本分不清谁管谁。合并后每个按钮只回答一个问题：
         * 能不能写、问不问、能不能拆分。细节点开再看。 */
        '<span class="flags" role="group" aria-label="运行选项">' +
          '<span class="perm-wrap">' +
            '<button id="flagPerm" class="flag" type="button" aria-pressed="false" aria-haspopup="menu" aria-expanded="false" title="权限：只读（点击选择 只读 / 可写 / 先计划 / 计划只读）">权限：只读 ▾</button>' +
            '<div id="permMenu" class="perm-menu" role="menu" hidden></div>' +
          '</span>' +
          '<span class="perm-wrap">' +
            '<button id="flagConfirm" class="flag" type="button" aria-pressed="true" aria-haspopup="menu" aria-expanded="false" title="确认：写入 + 命令都问（点击分别关闭）">确认：都问 ▾</button>' +
            '<div id="confirmMenu" class="perm-menu" role="menu" hidden></div>' +
          '</span>' +
          '<button id="flagSubtask" class="flag" type="button" aria-pressed="false" title="子任务模式：关（点击允许把独立子任务交给子代理）">子任务：关</button>' +
        '</span>' +
      '</div>\n' +
      /* 记忆条：百分比退到后台，主标题直接说「忘了什么 / 压缩了什么」。
       * 需要看细节时展开下面的清单，逐条给出角色与开头，而不是盯着 100%。 */
      '<div id="membar" class="membar" role="progressbar" aria-label="上下文记忆状态" aria-valuemin="0" aria-valuemax="100" aria-valuenow="0" tabindex="0">' +
        '<div class="membar-track"><div id="memfill" class="membar-fill"></div></div>' +
        '<span id="memtext" class="membar-text">记忆 —</span>' +
      '</div>\n' +
      /* v1.19.0：上下文用量分解。点记忆条弹出：总占用 + 堆叠色条 +
       * 分类清单（系统提示词 / 工具及子智能体 / 对话消息 / 规则 / 经验 / 技能）。
       * 数字来自真实请求，不是估算 —— 见 src/contextBreakdown.js。 */
      '<div id="ctxpanel" class="ctxpanel" hidden>' +
        '<div class="ctx-head">' +
          '<span class="ctx-title">上下文用量</span>' +
          '<button id="ctxclose" class="ctx-close" type="button" title="关闭">✕</button>' +
        '</div>' +
        '<div class="ctx-big">' +
          '<span id="ctxpct" class="ctx-pct">0%</span>' +
          '<span id="ctxtotal" class="ctx-total">已使用 0K</span>' +
        '</div>' +
        '<div id="ctxstack" class="ctx-stack"></div>' +
        '<div id="ctxlist" class="ctx-list"></div>' +
        '<div id="ctxfoot" class="ctx-foot"></div>' +
      '</div>\n' +
      '<div id="memdetail" class="memdetail" hidden>' +
        '<button id="memdetailhead" class="memdetail-head" type="button" aria-expanded="false" title="展开 / 收起被遗忘或压缩的内容">' +
          '<span id="memdetailcount" class="memdetail-count">记忆变化</span>' +
          '<span class="sched-caret" aria-hidden="true">▾</span>' +
        '</button>' +
        '<div id="memdetailitems" class="memdetail-items" hidden></div>' +
      '</div>\n' +
      /* 任务队列（v1.15.0）：待发送的消息与尚未到点的定时任务放在同一张清单里，
       * 顺序就是执行顺序，可以整行上下拖动（也支持 ↑/↓ 给键盘用）。
       * 每条默认折叠成一行，点开看全文与更多操作。 */
      '<div id="tasklist" class="tasklist" hidden>' +
        '<div class="task-head">' +
          '<span id="taskcount" class="task-count">任务队列</span>' +
          '<span id="tasknext" class="task-next"></span>' +
          '<button id="taskpause" class="task-headbtn" type="button" aria-pressed="false" title="暂停队列：只挂着不发送，点一下恢复">暂停</button>' +
        '</div>' +
        '<div id="taskitems" class="task-items"></div>' +
      '</div>\n' +
      '<div id="messages" aria-live="polite"></div>\n' +
      '<div class="statusbar"><span id="phaseDot" class="pdot"></span><span id="phaseText" class="ptext">就绪</span><span id="timer" class="timer"></span>' +
        /* v1.21.7：一键收起全部执行过程，方便向上翻看之前任务的回复结果。
         * 只作用于过程（思考/工具/子任务），不动问答气泡；用户随时可切回。 */
        '<button id="processToggle" class="proc-toggle" type="button" aria-pressed="false" title="隐藏 / 显示所有思考与工具过程（不影响回答）">隐藏过程</button>' +
        '</div>\n' +
      '<div id="progress" class="progress" hidden><div class="bar"></div></div>\n' +
      '<div class="composer">\n' +
      '  <div id="queue" class="queue" hidden></div>\n' +
      '  <div id="attachments" class="attach-bar" hidden aria-label="已导入的文件"></div>\n' +
      '  <div class="input-wrap">\n' +
      '    <textarea id="input" rows="3" placeholder="输入消息；上一条未完成时可直接继续输入，Ctrl+Enter 发送并暂存"></textarea>\n' +
      /* textarea 原生 resize 手柄固定在右下角，和「输入区贴在面板底部」的
       * 布局相冲：往下拖没地方去，想放大反而要往上。改成右上角的小把手，
       * 纯 CSS 画斜纹，不赌 Win7 字体里有没有对应符号。 */
      '    <button id="inputResizer" class="input-resizer" type="button" title="按住上下拖动，调整输入框高度" aria-label="调整输入框高度"></button>\n' +
      '  </div>\n' +
      '  <div class="row"><button id="send" class="primary">Send</button><button id="stop" disabled>Stop</button>' +
        '<button id="schedbtn" title="定时发送：把输入框里的内容排到指定时间执行（内网错峰、夜里跑批）">定时</button>' +
        '<button id="importbtn" title="导入文件作为本轮上下文">Import</button>' +
        '<button id="exportbtn" title="把当前会话的完整对话保存成文件（.md / .csv / .txt）">Save</button>' +
        /* 会话切换：原生 select 在 Win7 上是系统控件，配色跟主题对不上，
         * 改成按钮 + 自绘列表（向上弹出，显示标题 / 时间，可删除）。
         * 按钮只写「切换对话」，不放会话名——会话名长短不一会把按钮撑宽，
         * 窄面板里直接挤到换行；当前是哪个，列表里有 ✓ 标着。 */
        '<span class="sess-wrap">' +
          '<button id="sessionBtn" class="sess-btn" type="button" aria-haspopup="listbox" aria-expanded="false" title="切换 / 新建 / 删除对话">' +
            '<span class="sess-label">切换对话</span><span class="sess-caret" aria-hidden="true">▾</span>' +
            /* v1.20.0：后台会话跑完时在这里出数字红点。默认隐藏，
             * 由 updateSessionBadge 按未读数量开关。 */
            '<span id="sessionBadge" class="sess-badge" hidden></span>' +
          '</button>' +
          '<div id="sessionMenu" class="sess-menu" role="listbox" aria-label="对话列表" hidden></div>' +
        '</span></div>\n' +
      '</div>\n' +
      '<script nonce="' + nonce + '" src="' + mdUri + '"></script>\n' +
      '<script nonce="' + nonce + '" src="' + jsUri + '"></script>\n' +
      '</body>\n' +
      '</html>';
  }

  _post(msg, queueIfHidden) {
    if (this._views.length) {
      this._views.forEach(function (entry) { entry.webview.postMessage(msg); });
    } else if (queueIfHidden) {
      this._pending.push(msg);
    }
  }

  /* 面板顶端的记忆容量条：当前会话历史有多少字符、预算多少、这一轮真正会
   * 送进模型的有几条。上限与裁剪都复用它自己（agent.takeRecent），否则界面
   * 说的容量会和实际送进去的内容对不上。 */
  _memoryState() {
    const config = runtime.getConfig();
    const history = Array.isArray(this._history) ? this._history : [];
    let used = 0;
    let summarized = false;
    for (let i = 0; i < history.length; i++) {
      const m = history[i];
      if (!m || typeof m.content !== 'string') { continue; }
      used += m.content.length;
      if (m.content.indexOf(compact.SUMMARY_MARKER) === 0) { summarized = true; }
    }
    const limit = contextCharLimit(config);
    const msgLimit = historyLimit(config);
    const recent = takeRecent(history, msgLimit, limit);
    /* v1.13.4：容量百分比本身说明不了问题——满格之后永远停在 100%。
     * 真正有用的是「谁被挤出了上下文、谁被压成了摘要」，两者都按消息开头
     * 留一小段，展开就能看，不逼用户悬停一条细进度条猜。 */
    const forgotten = [];
    (Array.isArray(recent.lost) ? recent.lost : []).forEach(function (m) {
      if (!compact.isSummary(m)) { forgotten.push(compact.preview(m)); }
    });
    const compressed = [];
    let compressedCount = 0;
    history.forEach(function (m) {
      if (!compact.isSummary(m)) { return; }
      const carried = Array.isArray(m.compressedItems) ? m.compressedItems : [];
      const count = Number(m.compressedCount);
      compressedCount += Number.isFinite(count) && count > 0 ? count : (carried.length || 1);
      carried.forEach(function (it) {
        if (compressed.length < 12 && it && typeof it.text === 'string') { compressed.push(it); }
      });
      if (!carried.length) {
        compressed.push({ role: '摘要', text: '较早对话（旧版本未保留逐条记录）' });
      }
    });
    /* 这一轮还在跑：工具结果与流式输出已经占着上下文，但还没 push 进 history。
     * 不把它们算进来，进度条就会「一轮只动两次」，看着像坏了。 */
    const live = Math.max(0, (Number(this._liveExtra) || 0) + (Number(this._liveReply) || 0));
    const total = used + live;
    const percent = limit > 0 ? Math.min(100, Math.round((total / limit) * 100)) : 0;
    return {
      used: total,
      committed: used,
      live: live,
      limit: limit,
      /* v1.19.0：token 口径。char 预算仍是裁剪依据，token 只用来显示 ——
       * 两者换算见 contextBreakdown.estimateTokens。 */
      limitTokens: contextBreakdown.estimateTokens(limit),
      percent: percent,
      included: recent.chars,
      includedMessages: recent.messages.length,
      messages: history.length,
      messageLimit: msgLimit,
      dropped: recent.dropped,
      forgottenCount: forgotten.length,
      forgotten: forgotten,
      compressedCount: compressedCount,
      compressed: compressed,
      summarized: summarized,
      /* v1.19.0：真实请求的用量分解（谁占了上下文）。
       * 没有（还没跑过一轮）就是 null，面板会自己隐藏。 */
      breakdown: this._run().breakdown || null
    };
  }

  /* 每次 push 历史后只推这一条，不必整套 postState（那要读 Key、拼会话列表）。 */
  postMemory() {
    this._post({ type: 'memory', memory: this._memoryState() }, false);
  }

  /* 流式输出时 delta 来得很快（每几十毫秒一条）：限流 250ms 推一次，既看得见
   * 条在走，也不至于把 message 通道灌满。 */
  _scheduleMemory() {
    if (this._memoryTimer) { return; }
    this._memoryTimer = setTimeout(() => {
      this._memoryTimer = null;
      this.postMemory();
    }, 250);
  }

  /* 本轮上下文增长的两个来源：agent 报的 usage（工具结果等临时消息）、
   * 尚未写完的回复正文（delta 累计）。run 结束时清零，改用落库后的真实值。
   *
   * v1.18.0：sid 必须显式传。以前它读写 this._liveExtra / this._liveReply，
   * 那是"当前会话"的量；后台会话的事件落到前台会话上，进度条就是乱的。 */
  _trackMemory(evt, sid) {
    if (!evt || !evt.type) { return; }
    const run = this._run(sid || this._activeId);
    if (evt.type === 'usage') {
      run.liveExtra = Math.max(0, Number(evt.extraChars) || 0);
      /* v1.19.0：把这一轮真实的分解结果挂到运行态上，postMemory 会带出去。
       * 只在有数据时覆盖 —— 报错时 breakdown 为 null，不能把上一次的
       * 有效数字清空，否则面板会闪一下空白。 */
      if (evt.breakdown) { run.breakdown = evt.breakdown; }
      if ((sid || this._activeId) === this._activeId) { this._scheduleMemory(); }
      return;
    }
    if (evt.type === 'delta') {
      run.liveReply += String(evt.text || '').length;
      run.liveText += String(evt.text || '');
      if ((sid || this._activeId) === this._activeId) { this._scheduleMemory(); }
      return;
    }
    /* 新一轮（或另一段回答）从零开始计回复长度，避免上段正文重复计算。 */
    if (evt.type === 'start') {
      run.liveReply = 0;
      run.liveText = '';
      return;
    }
    if (evt.type === 'busy' && evt.value === false) {
      run.liveExtra = 0;
      run.liveReply = 0;
    }
  }

  async postState() {
    const key = await runtime.getApiKey();
    const config = runtime.getConfig();
    const info = runtime.getExtensionInfo();
    const summary = runtime.getRuleSummary();
    this._post({
      type: 'state',
      hasKey: Boolean(key),
      /* v1.15.4：不显示 key 本身，只给指纹，让用户能确认"确实存进去了"。 */
      keyHint: key ? runtime.apiKeyFingerprint(key) : '',
      memory: this._memoryState(),
      localEndpoint: config.localEndpoint,
      model: config.model,
      modelNote: runtime.getModelScopeNote(),
      baseUrl: config.baseUrl,
      author: info.author,
      email: info.email,
      version: info.version,
      target: info.target,
      appName: info.name,
      ruleCount: summary.total,
      memoryCount: summary.memoryCount,
      lessonCount: summary.lessonCount,
      sessionLessonCount: this._sessionLessons(this._activeId).length,
      autoLearn: summary.autoLearn,
      readOnly: summary.constraints.readOnly,
      sessions: this._sessionItems(),
      activeId: this._activeId,
      writeMode: runtime.isWriteMode(),
      shellConfirm: runtime.isShellConfirm(),
      allowShell: summary.constraints.allowShell,
      subtaskMode: config.subtaskMode === true,
      planMode: runtime.getPlanMode(),
      profileCount: runtime.getProfiles().length,
      profileName: runtime.activeProfileName(),
      maxToolRounds: config.maxToolRounds,
      maxHistoryMessages: config.maxHistoryMessages,
      timeoutSec: Math.round(config.timeoutMs / 1000)
    }, false);
  }

  /* 已排定的定时任务：面板顶部常驻一条清单，让用户随时看见「设了什么、
   * 下次几点跑」。格式化全在宿主做（webview 里没有 scheduler 模块），
   * 前端只负责把字符串摆出来——这样倒计时/重复规则的口径和 QuickPick 完全一致。 */
  postSchedules() {
    const now = Date.now();
    const jobs = runtime.getSchedules();
    const items = jobs.map((job, index) => {
      const when = schedulerLib.describeAt(job.at, now);
      const gap = job.at > now
        ? '（还有 ' + schedulerLib.humanizeGap(job.at - now) + '）'
        : '（已到期）';
      return {
        id: job.id,
        /* at 原样带给面板：倒计时由前端按本地时钟每秒重算，不能只靠这一份
         * 推送时的快照，否则面板开着不动，数字就一直停在推的那一刻。 */
        at: Number(job.at) || 0,
        kind: job.kind === schedulerLib.DAILY ? 'daily' : 'once',
        disabled: job.enabled === false,
        /* seq 是这张合并清单里的执行序号（v1.15.0）：待发送队列从 1 开始
         * 编自己的号，定时任务接着往下编，两者合成一条顺序。 */
        seq: NET_SEQ_BASE + index,
        when: when,
        gap: gap,
        repeat: job.kind === schedulerLib.DAILY ? '每天' : '仅一次',
        short: schedulerLib.shortText(job.text, 48),
        text: String(job.text || '').replace(/\s+/g, ' ').trim(),
        full: schedulerLib.describe(job, now)
      };
    });
    this._post({ type: 'schedules', items: items }, false);
  }

  /* 到点却赶上主任务还在跑的清单。用 id 标识每条，前端的撤销/排序按钮
   * 把 id 传回来，宿主只对这一条动刀，不会误伤正在执行的那一轮。 */
  postAutoQueue() {
    const items = this._autoPending.map((item) => ({
      id: item.id,
      text: schedulerLib.shortText(item.text, 48),
      full: String(item.text || '').replace(/\s+/g, ' ').trim(),
      at: Number(item.scheduled) || 0,
      when: schedulerLib.fmtClock(item.scheduled || Date.now()) + ' 已到点'
    }));
    this._post({ type: 'autoQueue', items: items }, false);
  }

  prefill(text) {
    this._post({ type: 'prefill', text: text }, true);
  }

  /* 系统级提示（定时任务跳过了、排队了）：面板没开着就先存着，
   * 下次挂载时一起投递，免得「发生了什么」完全没有记录。 */
  notify(text) {
    this._post({ type: 'notice', text: String(text || '') }, true);
  }

  /* Used by the Import File command: put the file into the conversation and
   * show a compact chip in the transcript (the full text is not re-rendered).
   * The same import is also listed above the input box as a removable chip, so
   * the user can see what is currently attached without scrolling back. */
  addContextMessage(content, label, meta) {
    const info = meta && typeof meta === 'object' ? meta : {};
    const id = 'att-' + Date.now().toString(36) + '-' + Math.floor(Math.random() * 1e6).toString(36);
    this._history.push({ role: 'user', content: content });
    this._attachments.push({
      id: id,
      name: info.name || String(label || '已导入文件'),
      kind: String(info.kind || ''),
      chars: Number(info.chars) || 0,
      truncated: Boolean(info.truncated)
    });
    this._post({ type: 'file', text: label, path: String(info.name || '') }, true);
    this._post({
      type: 'attachment',
      item: {
        id: id,
        name: info.name || String(label || '已导入文件'),
        kind: String(info.kind || ''),
        chars: Number(info.chars) || 0,
        truncated: Boolean(info.truncated)
      }
    }, true);
  }

  getAttachments() { return this._attachments.slice(); }

  /* v1.17.0：接收面板粘贴进来的图片。
   * 面板只能给出 base64（webview 拿不到真实路径），所以这里直接构造 image
   * 对象，不经过 vision.readImage —— 那条路是读文件的。但体积/类型校验仍要
   * 做一遍，否则一个 50MB 的粘贴会把请求体撑爆。
   */
  _acceptPastedImage(msg, entry) {
    const name = String((msg && msg.name) || '粘贴的图片');
    const base64 = String((msg && msg.base64) || '');
    if (!base64) {
      this._post({ type: 'notice', text: '［图片］读取失败：没有拿到数据' }, false);
      return;
    }
    const bytes = Math.floor(base64.length * 3 / 4);
    if (bytes > vision.MAX_IMAGE_BYTES) {
      this._post({
        type: 'notice',
        text: '［图片］「' + name + '」约 ' + (bytes / 1024 / 1024).toFixed(1) +
          ' MB，超过单张 ' + (vision.MAX_IMAGE_BYTES / 1024 / 1024) + ' MB 上限'
      }, false);
      return;
    }
    /* 魔数校验：桌面截图工具给的都是真图片，但"从网页复制的 data URL"
     * 偶尔会是别的类型，提前拦下来比让模型报 invalid image 好懂。 */
    const buf = Buffer.from(base64.slice(0, 64), 'base64');
    const sniffed = vision.sniffMime(buf);
    const mime = sniffed || String(msg.mime || 'image/png');
    if (!sniffed) {
      this._post({ type: 'notice', text: '［图片］「' + name + '」不是有效的图片文件' }, false);
      return;
    }
    this.addImageMessage({ name: name, mime: mime, base64: base64, bytes: bytes },
      '请直接看这张图回答');
  }

  /* v1.17.0：把一张图片挂到对话里。
   *
   * 和 addContextMessage 的区别：那条把整段文字塞进 content，这条只把
   * 图片放在 message.images 上，content 仍是一句简短说明。
   * 为什么这么做 —— content 必须是字符串：compact / 记忆条 / 经验抽取都靠
   * .indexOf / .length 判断内容，改成数组它们会静默算错而不是报错。
   */
  addImageMessage(image, label) {
    const id = 'img-' + Date.now().toString(36) + '-' + Math.floor(Math.random() * 1e6).toString(36);
    const text = '［图片］' + (image && image.name ? image.name : '未命名') +
      '（' + (label || '已附加，请直接看图回答') + '）';
    this._history.push({ role: 'user', content: text, images: [image] });
    const meta = {
      id: id,
      name: (image && image.name) || '未命名图片',
      kind: 'image',
      chars: 0,
      truncated: false,
      bytes: (image && image.bytes) || 0
    };
    this._attachments.push(meta);
    this._post({ type: 'file', text: '［图片］' + meta.name, path: meta.name }, true);
    this._post({ type: 'attachment', item: meta }, true);
    return id;
  }

  /* 取消一条导入：从对话历史里摘掉对应的上下文内容，输入框上方的标签同步消失。
   * 这样「移除标签」不是纯视觉操作——模型下一轮真的看不到那份文件了。 */
  _removeAttachment(id, entry) {
    const idx = this._attachments.findIndex(function (a) { return a.id === id; });
    if (idx < 0) { return; }
    const item = this._attachments[idx];
    this._attachments.splice(idx, 1);
    /* 图片消息与文字导入的标记不同：图片靠 message.images 认，不靠 content 前缀。
     * 从后往前找，摘掉最近那条带图的 —— 否则连点两次 × 会摘错。 */
    if (item.kind === 'image') {
      for (let i = this._history.length - 1; i >= 0; i--) {
        const m = this._history[i];
        if (m && m.role === 'user' && Array.isArray(m.images) && m.images.length) {
          this._history.splice(i, 1);
          break;
        }
      }
      this._post({ type: 'attachmentRemoved', id: id }, false);
      return;
    }
    const marker = '以下是我导入的文件《' + item.name + '》';
    for (let i = this._history.length - 1; i >= 0; i--) {
      const m = this._history[i];
      if (m && m.role === 'user' && typeof m.content === 'string' && m.content.indexOf(marker) === 0) {
        this._history.splice(i, 1);
        break;
      }
    }
    this._post({ type: 'attachmentRemoved', id: id }, false);
  }

  /* 撤回某一轮的文件改动：恢复原内容 / 删除新建文件。一次性，撤完即失效。 */
  async _revertSnapshot(id) {
    const idx = this._snapshots.findIndex(function (s) { return s.id === id; });
    if (idx < 0) {
      this._post({ type: 'notice', text: '这份快照已失效（只能撤回最近几轮、且重启后不可撤回）。' }, false);
      return;
    }
    const entry = this._snapshots[idx];
    const root = (vscode.workspace.workspaceFolders && vscode.workspace.workspaceFolders[0])
      ? vscode.workspace.workspaceFolders[0].uri.fsPath : '';
    if (!root) {
      this._post({ type: 'error', text: '没有打开的工作区文件夹，无法撤回。' }, false);
      return;
    }
    const answer = await vscode.window.showWarningMessage(
      '撤回这一轮的文件改动？将恢复/删除：' + snapLib.describeFiles(entry.files).join('、'),
      { modal: true },
      '撤回'
    );
    if (answer !== '撤回') { return; }
    const results = snapLib.revert(root, entry.files);
    this._snapshots.splice(idx, 1);
    const okCount = results.filter(function (r) { return r.ok; }).length;
    const bad = results.filter(function (r) { return !r.ok; })
      .map(function (r) { return r.rel + '（' + r.reason + '）'; });
    this._post({ type: 'notice', text: '已撤回本轮改动：' + okCount + '/' + results.length + ' 个文件' +
      (bad.length ? '；失败：' + bad.join('、') : '') }, false);
    runtime.log('snapshot reverted: ' + id + ' -> ' + results.map(function (r) {
      return r.rel + '=' + (r.ok ? r.action : 'FAILED');
    }).join(', '));
  }

  getLastAnswer() { return this._lastAnswer; }

  /* Save 按钮导出「当前会话的完整对话」，不只最后一条回答。
   * 直接读持久化的 history（user / assistant / 历史摘要），这样面板关着、
   * 或刚重开 VS Code 也能导出；正在生成的那一段还没进 history，补上去。
   * 返回 [{ role, text, scheduled? }]，由调用方按 md/csv/txt 排版。 */
  getConversation() {
    const items = [];
    const history = Array.isArray(this._history) ? this._history : [];
    history.forEach((m) => {
      const raw = m && typeof m.content === 'string' ? m.content : String((m && m.content) || '');
      if (!raw) { return; }
      const role = m && m.role === 'assistant' ? 'assistant' : (m && m.role === 'system' ? 'system' : 'user');
      const item = { role: role, text: raw };
      if (m && m.scheduled) { item.scheduled = Number(m.scheduled) || 1; }
      items.push(item);
    });
    /* 生成中的正文尚未 push 进 history；漏掉它会出现「刚写的回答没保存」。 */
    if (this._busy && this._liveReplyText) {
      items.push({ role: 'assistant', text: this._liveReplyText + '\n\n（本轮仍在生成中）' });
    }
    return items;
  }

  clearHistory() {
    /* 正在回复时清空：runAgent 手里握着同一个 history 数组，清完它还会把
     * 这一轮的回复 push 进「新对话」，看起来像清空没生效。和切换/删除会话
     * 一致，先让这一轮结束（或点 Stop）。 */
    if (this._busy) {
      this._post({ type: 'notice', text: '正在回复，等这一轮结束（或点 Stop）再清空对话。' }, false);
      return;
    }
    const s = this._findSession(this._activeId);
    if (s) { s.history.length = 0; s.title = '新对话'; s.updatedAt = Date.now(); }
    this._history = s ? s.history : [];
    this._attachments = [];
    this._lastAnswer = '';
    /* 清空对话 = 放弃这条线索，上一轮的失败不该再被下一次成功「顺手」记录。 */
    delete this._fixMaps[String(this._activeId)];
    this._post({ type: 'cleared' }, false);
    this.postMemory();
    this._publishSessions();
    this._saveSessions();
  }

  _postTo(entry, msg) {
    if (entry && entry.webview) { entry.webview.postMessage(msg); }
    else { this._post(msg, false); }
  }

  /* A reopened sidebar/panel must still show what is attached. */
  _postAttachments(entry) {
    if (!this._attachments.length) { return; }
    this._postTo(entry, { type: 'attachments', items: this._attachments.slice() });
  }

  /* 导入的内容在导入那一刻就已经写进对话历史了，输入框上方那排标签只是
   * 「我刚导入了什么」的临时提示。消息一发出，这份文件就属于上一轮，标签
   * 必须跟着收起——继续挂着会让人以为这条消息还带着附件、或者下次还要再发
   * 一次，也把输入区挤得越来越长。 */
  _consumeAttachments() {
    if (!this._attachments.length) { return; }
    this._attachments = [];
    this._post({ type: 'attachments', items: [] }, false);
  }

  /* _busy 是派生值（cts 是否存在），所以这里只能写 cts，不能写 _busy。
   * 保留这个方法是为了兼容已有的几十处 _setBusy(true/false) 调用。 */
  _setBusy(value) {
    if (value) {
      /* 置忙：确保有一个令牌。已经有就不动（尊重正在跑的那一轮）。 */
      if (!this._run().cts) { this._run().cts = new vscode.CancellationTokenSource(); }
    } else {
      const run = this._run();
      if (run.cts) { try { run.cts.dispose(); } catch (e) { /* 已释放 */ } run.cts = null; }
    }
  }

  /* v1.18.0：**这是多会话并行的关键。**
   *
   * 背景：_post 会把消息广播给所有 webview。单会话时没问题，多个会话同时跑
   * 时就成了灾难 —— A 会话流的正文会出现在 B 会话的聊天区里。
   *
   * 规则：
   *   · 消息只发给"正在显示这个会话"的视图；
   *   · 但**如果这个会话不在任何视图上显示**（用户切走了），仍然广播一份
   *     "归属标记"版本，让所有视图更新自己的后台状态（比如列表里的运行中
   *     标记、未读提示），而不是把正文塞进别人的聊天区。
   *   · 视图自己按 sessionId 决定丢弃还是渲染。前端不区分 sessionId 的旧消息
   *     （没有 sid 字段）照原样广播，保证向后兼容。
   */
  _postToSession(sid, msg, queueIfHidden) {
    const key = String(sid || '');
    const payload = (msg && typeof msg === 'object')
      ? Object.assign({}, msg, { sid: key })
      : msg;
    if (!this._views.length) {
      if (queueIfHidden) { this._pending.push(payload); }
      return;
    }
    const active = String(this._activeId || '');
    /* v1.24.3：**done / error 绝不能广播。**
     * 它们是"这一轮结束/失败"的收尾信号：前端收到会收起思考过程、标记完成、
     * 关掉 Stop、pump 队列。A 在后台跑完若把 done 广播给正在显示 B 的视图，
     * B 的过程就被 A 的收尾信号收掉 —— 这正是"切换对话后思考过程交叉错乱"。
     * 现在所有事件（含 done/error）一律按 sid 定向：只有锚定该会话的视图收到
     * 完整事件；用户已切走、没有视图锚定 A 时，A 的 done 走 bgActivity，前端
     * 只刷新会话列表（含未读标记），绝不碰 B 的屏幕。
     *
     * 剩下这几个仍属"全局控制"，本就不经过 _postToSession 以正文形式投递：
     * busy / sessions 走 _post 广播，queueRejected 走 _postTo 定向发给发起视图。
     * 保留在此仅为语义清晰 —— 它们不带正文，即便广播也不会串内容。 */
    const CONTROL = { busy: 1, queueRejected: 1, sessions: 1 };
    const isControl = Boolean(payload && CONTROL[payload.type]);
    this._views.forEach(function (entry) {
      const shown = entry.sessionId ? String(entry.sessionId) : active;
      /* v1.18.0：判据从"视图现在显示哪个会话"改成"这个视图是不是这个会话的
       * 宿主" —— entry.sessionId 在挂载后不再变化，它就是该会话的归属。
       * 用户切走再切回，仍然还是这个视图在显示它。 */
      if (shown === key || isControl) {
        entry.webview.postMessage(payload);
      } else {
        entry.webview.postMessage({ type: 'bgActivity', sid: key, kind: payload && payload.type });
      }
    });
  }

  /* 一轮的事件出口：有发起视图就定向投递，没有就广播。
   * 抽出来是为了让 _handleSend 里几十处调用保持可读，
   * 也避免"漏改一处就串会话"这类错误。 */
  _emitTurn(sid, broadcast, msg, queueIfHidden) {
    if (broadcast) {
      this._post(Object.assign({}, msg, { sid: String(sid || '') }), Boolean(queueIfHidden));
      return;
    }
    this._postToSession(sid, msg, queueIfHidden);
  }

  /* 只在"某个会话是前台会话"时才改忙碌态。
   * 后台会话结束不能把前台正在跑那一轮的 Stop 按钮按掉。 */
  _setBusyFor(sid, value) {
    if (String(sid || '') !== String(this._activeId || '')) { return; }
    this._setBusy(value);
  }

  /* v1.24.2：用户切到别的会话后，把每个视图锚定的会话跟着改过去。
   *
   * 前端 ready 不带 sid（media/chat.js 末尾只发 {type:'ready'}），所以
   * entry.sessionId 在首次就绪时被钉死成当时的 _activeId，之后不再变。
   * 单面板场景没问题（视图跟着 _activeId 切屏），但发送归属依赖它：
   * _beginTurn 优先用 entry.sessionId，切到 B 后发的消息仍算在 A 头上，
   * A 正在跑就被 queueRejected 打回前端队列 —— 用户看到的就是
   * "切了对话，新对话还要排队"。
   *
   * 与"后台事件定向投递"并不冲突：_postToSession 判定的是**这一轮事件
   * 属于哪个会话**（用发射事件时传进来的 sid），entry.sessionId 只是
   * "这个视图此刻显示哪个会话"。用户在 A 发起、切到 B、A 后台继续跑时，
   * A 的事件按 A 的 sid 投给仍锚定 A 的视图；没有别的视图锚定 A 就走
   * bgActivity（发列表刷新），绝不把正文写进 B 的屏幕。重绑只改"当前显示"
   * 的语义，让新会话的发送落对新会话。 */
  _rebindViews(id) {
    const sid = String(id || this._activeId || '');
    this._views.forEach(function (entry) { entry.sessionId = sid; });
  }

  /* 切会话后把"这一轮在不在跑"告诉面板：切回一个后台仍在跑的会话，
   * 界面要立刻显示 Stop 和计时器，而不是空等。
   *
   * entry.sessionId 由 _rebindViews 在切换时更新，代表"这个视图现在显示
   * 哪个会话"；它和"某一轮事件属于哪个会话"是两回事，后者始终用事件自带
   * 的 sid 判定，因此后台会话的正文不会串到前台屏幕上。 */
  _syncBusyToViews() {
    const self = this;
    const sid = String(this._activeId || '');
    this._post({ type: 'busy', value: this._busy, sid: sid }, false);
  }

  /* Stop 只取消指定会话那轮。带 sid 时按 sid 找；没带（旧版 webview 缓存）
   * 回退到当前活跃会话。多会话并行时不能只 cancel 当前视图，否则用户看着
   * A 点 Stop，实际停的是别处那轮。 */
  _stopSession(sid) {
    const explicit = String(sid || '');
    if (explicit) {
      /* 明确带了 sid：只停这一个会话。找不到它的 run 说明这轮已经跑完，
       * 直接返回。绝不能回退到 _cts —— 那是「当前活跃会话」，会把用户正在
       * 看的另一轮误停（A 刚结束时点 Stop，结果停了正在跑的 B）。 */
      const run = this._runs[explicit];
      if (run && run.cts) { run.cts.cancel(); }
      return;
    }
    /* 没带 sid（旧版 webview 缓存）：才回退到当前活跃会话。 */
    if (this._cts) { this._cts.cancel(); }
  }

  _onMessage(msg, entry) {
    if (!msg || !msg.type) { return; }
    switch (msg.type) {
      case 'ready':
        /* v1.18.0：记下这个视图锚定哪个会话（只在首次 ready 时定，之后不变）。
         * _postToSession 靠它判断"这条事件该投给哪个视图" ——
         * 没有它，后台会话的正文会串到前台会话的聊天区。
         * 不做成"跟着 _activeId 走"：视图切会话是前端自己重绘的，
         * 宿主这里的归属必须稳定，否则后台事件找不到收件人。 */
        if (!entry.sessionId) {
          entry.sessionId = String(msg.sessionId || this._activeId || '');
        }
        /* 挂载时那份 replay 常常赶在脚本注册监听之前发出，就此丢掉——表现出来
         * 就是「关掉 VS Code 再打开，看不到刚才的对话」。webview 主动报 ready
         * 说明监听器已就位，这时定向补一次才可靠。正在跑的那一轮也可以重放：
         * 这是全新视图，随后会补发本轮已生成正文，不会清掉旧视图的内容。 */
        this._replay(entry);
        /* 最小化编辑器标签后，Agent 仍在跑。新视图先拿到落库历史，再补上
         * 本轮已生成的片段；后续 delta 会照常接着到达。
         * v1.18.0：只补"这个视图正在显示的那个会话"的正文。 */
        if (this.isSessionBusy(entry.sessionId) && this._run(entry.sessionId).liveText) {
          this._postTo(entry, { type: 'start', sid: entry.sessionId });
          this._postTo(entry, { type: 'delta', text: this._run(entry.sessionId).liveText, sid: entry.sessionId });
        }
        this.postState();
        /* 定时任务清单和 replay 同理：挂载时那次可能在脚本监听就位前发出而丢失，
         * ready 握手后再定向补一次，刚打开面板就能看到已排定的任务。 */
        this.postSchedules();
        this.postAutoQueue();
        this._postAttachments(entry);
        break;
      case 'mentionQuery':
        return this._sendMentionFiles(entry, !!msg.force);
      case 'dropFiles':
        return this._resolveDrops(Array.isArray(msg.files) ? msg.files : [], entry);
      /* v1.18.0：面板收到"后台会话有动静"后要求刷新会话列表，
       * 主要为了更新"运行中"标记（那个会话跑完了，点该灭了）。 */
      case 'sessionListRefresh':
        return this._publishSessions();
      case 'pasteImage':
        return this._acceptPastedImage(msg, entry);
      case 'removeAttachment':
        return this._removeAttachment(String(msg.id || ''), entry);
      case 'lessons':
        vscode.commands.executeCommand('win7Agent.manageLessons');
        break;
      case 'sessionLessons':
        return this.manageSessionLessons(String(msg.sid || ''));
      case 'profiles':
        vscode.commands.executeCommand('win7Agent.switchProfile');
        break;
      case 'revertSnapshot':
        return this._revertSnapshot(String(msg.id || ''));
      case 'send':
        return this._handleSend(String(msg.text || ''), entry);
      case 'scheduleDraft':
        /* 面板把输入框里的任务交给宿主，由宿主弹时间选择器（命令也能走同一条路）。 */
        return vscode.commands.executeCommand('win7Agent.scheduleTask', { text: String(msg.text || '') });
      case 'scheduleManage':
        /* 点顶部清单里的某条：直接打开那条任务的操作菜单（带 id 定位）。 */
        return vscode.commands.executeCommand('win7Agent.manageSchedules', { id: String(msg.id || '') });
      case 'scheduleAction':
        /* ↑ / ↓ / ✕：直接执行，不再多弹一层菜单。 */
        return vscode.commands.executeCommand('win7Agent.manageSchedules', {
          id: String(msg.id || ''), action: String(msg.action || '')
        });
      case 'scheduleRefresh':
        return this.postSchedules();
      case 'autoQueueAction':
        return this._autoQueueAction(String(msg.id || ''), String(msg.action || ''));
      /* ---- 任务队列（v1.15.0）：一张清单同时管定时任务与到点待执行 ----
       * 面板只交出完整 id 序列，宿主负责把 's:<jobId>' 落回 scheduler、
       * 'q:<runId>' 落回待执行队列，顺序以面板为准（用户在界面上拖的）。 */
      case 'taskReorder':
        return this._taskReorder(Array.isArray(msg.ids) ? msg.ids.map(String) : []);
      case 'taskAction':
        return this._taskAction(String(msg.id || ''), String(msg.action || ''));
      case 'taskManage':
        return vscode.commands.executeCommand('win7Agent.manageSchedules', {
          id: String(msg.id || '').replace(/^s:/, '')
        });
      case 'stop':
        return this._stopSession(String(msg.sid || ''));
      case 'clear':
        this.clearHistory();
        break;
      case 'newSession': this.newSession(); break;
      case 'renameSession': return this.promptRenameSession(String(msg.id || ''));
      case 'switchSession':
        this.switchSession(String(msg.id || ''));
        break;
      case 'deleteSession':
        this.deleteSession(String(msg.id || ''));
        break;
      case 'setKey':
        vscode.commands.executeCommand('win7Agent.setApiKey');
        break;
      case 'diagnose':
        vscode.commands.executeCommand('win7Agent.diagnose');
        break;
      case 'about':
        vscode.commands.executeCommand('win7Agent.about');
        break;
      case 'rules':
        vscode.commands.executeCommand('win7Agent.manageRules');
        break;
      case 'endpoint':
        vscode.commands.executeCommand('win7Agent.setEndpoint');
        break;
      case 'settings':
        vscode.commands.executeCommand('workbench.action.openSettings', '@ext:' + EXT_ID + ' win7Agent');
        break;
      case 'writeMode':
        vscode.commands.executeCommand('win7Agent.toggleWriteMode');
        break;
      case 'shellConfirm':
        vscode.commands.executeCommand('win7Agent.toggleShellConfirm');
        break;
      case 'writeConfirm':
        /* v1.15.3：写入确认已取消。旧面板/旧快捷方式发来时给一句说明，
         * 不要静默吞掉，否则用户会以为按钮坏了。 */
        vscode.window.showInformationMessage('写入确认已取消：给「可写」就等于授权，不再逐次弹窗；需要逐次把关请用计划模式。');
        break;
      case 'subtaskMode':
        vscode.commands.executeCommand('win7Agent.toggleSubtaskMode');
        break;
      case 'planMode':
        vscode.commands.executeCommand('win7Agent.switchPlanMode');
        break;
      case 'setPlanMode':
        /* v1.15.3：面板的「权限」下拉直接指定档位，不再弹 QuickPick。
         * 与命令同一条写入路径（runtime.setPlanMode -> 能感知作用域的那一层）。 */
        return runtime.setPlanMode(String(msg.mode || 'off'))
          .then(function () { return this.postState(); }.bind(this))
          .catch(function (e) {
            vscode.window.showErrorMessage('切换计划模式失败：' + (e && e.message ? e.message : e));
          });
      case 'openPanel':
        vscode.commands.executeCommand('win7Agent.openChatPanel');
        break;
      case 'import':
        vscode.commands.executeCommand('win7Agent.importFile');
        break;
      case 'export':
        vscode.commands.executeCommand('win7Agent.exportAnswer');
        break;
      default:
        break;
    }
  }

  /* @ 引用：用户在输入框打出 @ 时，webview 请求一份工作区文件清单做模糊
   * 匹配。清单由 fileIndex 自己遍历工作区得到（不依赖搜索索引，也不吃
   * files.exclude），首次打开窗口就是完整的一份；force=true 时跳过缓存。
   * 空结果会把原因带回 webview 显示，避免「打了 @ 毫无反应」的静默失败。 */
  async _sendMentionFiles(entry, force) {
    try {
      const index = await this._mentionIndex.collect(force);
      this._postTo(entry, {
        type: 'mentionFiles',
        files: index.files,
        total: index.files.length,
        truncated: !!index.truncated,
        reason: index.reason || ''
      });
    } catch (err) {
      this._mentionIndex.invalidate();
      this._postTo(entry, {
        type: 'mentionFiles',
        files: [],
        error: String(err && err.message ? err.message : err)
      });
    }
  }

  /* 拖拽文件 → @引用。每个文件解析成工作区相对路径：
   * ① webview 带来绝对路径（Electron 的 File.path）且在工作区内 → 直接转；
   * ② 否则按文件名在清单里做后缀匹配（拖进来的可能是桌面路径）；
   * ③ 都找不到就原样用文件名，模型 readFile 失败时自己会报告。 */
  async _resolveDrops(files, entry) {
    const tokens = [];
    for (let i = 0; i < files.length; i++) {
      try { tokens.push(await this._resolveDrop(files[i])); }
      catch (err) { tokens.push(String(files[i] && files[i].name) || ''); }
    }
    this._postTo(entry, { type: 'dropResolved', tokens: tokens });
  }

  async _resolveDrop(f) {
    const raw = String((f && f.path) || '');
    if (raw && /[\\/]/.test(raw)) {
      try {
        const rel = vscode.workspace.asRelativePath(vscode.Uri.file(raw), false);
        // 工作区外 asRelativePath 会退回绝对路径或带 .. ——一律不接受
        if (rel && rel.indexOf('..') !== 0 && !/^[A-Za-z]:[\\/]/.test(rel) && !/^\\\\/.test(rel)) {
          let out = rel.replace(/\\/g, '/');
          /* 拖进来的是目录：索引用尾随斜杠标记，这里补上，语义才一致。 */
          try {
            const st = await vscode.workspace.fs.stat(vscode.Uri.file(raw));
            if (st && st.type === 2 && out.slice(-1) !== '/') { out += '/'; }
          } catch (err) { /* 读不到就按原样返回 */ }
          return out;
        }
      } catch (err) { /* 继续按文件名找 */ }
    }
    const name = String((f && f.name) || '').trim();
    if (!name) { return ''; }
    /* 同一份索引，不再单独跑一遍 findFiles：清单更全，也不用重复遍历。 */
    const index = await this._mentionIndex.collect();
    const lower = name.toLowerCase();
    /* v1.15.7：索引里的目录带尾随斜杠。拖进来的是目录时，优先匹配目录项，
     * 否则会命中同名的文件（或干脆只给出裸名字，让模型去猜）。 */
    const asDir = index.files.find(function (rel) {
      const rl = rel.toLowerCase();
      return rl.slice(-1) === '/' && (rl === lower + '/' || rl.endsWith('/' + lower + '/'));
    });
    if (asDir) { return asDir; }
    const hit = index.files.find(function (rel) {
      const rl = rel.toLowerCase();
      return rl === lower || rl.endsWith('/' + lower);
    });
    return hit || name;
  }

  /* ---- 一轮对话（v1.19.2 拆分）----
   *
   * 原来 _handleSend 一个函数 196 行，把"占槽、读密钥、压缩、跑模型、
   * 收尾"全塞在一起。改一处不相关的逻辑也得通读全文，很容易踩到旁边
   * 那段的假设（比如 finish 里清 run.cts，而准备段刚建好它）。
   *
   * 现在按"一轮的生命周期"拆成三段，_handleSend 只负责串起来：
   *   _beginTurn   占槽 + 前置检查 + 把用户这条写进历史（失败就 return null）
   *   _runTurnBody 压缩 + 跑 agent + 落回复
   *   _endTurn     释放令牌 + 刷新 UI（无论成败都跑）
   *
   * 关键不变量：三段共用同一个 ctx（sid / run / token / turnHistory），
   * 任何一段都不能再去读 this._activeId —— 用户随时可能切走。 */
  async _handleSend(text, entry, meta) {
    const ctx = await this._beginTurn(text, entry, meta);
    if (!ctx) { return; }
    try {
      await this._runTurnBody(ctx);
    } catch (err) {
      this._reportTurnFailure(ctx, err);
    } finally {
      this._endTurn(ctx);
    }
  }

  /* 准备一轮：会话归属、占槽、API Key、把用户消息写进历史。
   * 返回 null 表示这一轮没能开始（已在内部把原因发给了面板）。 */
  async _beginTurn(text, entry, meta) {
    if (!text.trim()) { return null; }
    /* v1.18.0：把本轮属于哪个会话钉死在这里。
     *
     * 优先用发起视图锚定的会话（entry.sessionId）—— 用户从哪个面板发的，
     * 回答就回哪个面板，哪怕他中途切走了。只有定时任务/队列（entry 为 null）
     * 才回落到 _activeId。
     *
     * 以前全程读 this._activeId / this._history —— 单会话时没问题，一旦允许
     * 并行就出事：A 会话跑到一半，用户切到 B，this._activeId 变成 B，
     * 于是 A 这一轮的回答被写进 B 的历史。 */
    const sid = String((entry && entry.sessionId) || this._activeId || '');
    const session = this._findSession(sid) || this._findSession(this._activeId);
    /* 用会话自己的 history 数组，不用 this._history —— 后者已经指向别的会话了。 */
    const turnHistory = session ? session.history : this._history;
    /* 没有发起视图（定时任务 / 队列 / 后台补跑）：这一轮的回答无处可回，
     * 只能广播给所有视图。用户可能正在看别的会话，但至少能在当前面板
     * 看到"这一轮跑出了什么"，而不是完全静默。 */
    const broadcast = !entry;
    if (this.isSessionBusy(sid)) {
      // Another webview (e.g. the side-by-side panel) may have sent while the
      // shared session is busy. Don't drop the message; hand it back so its
      // own editable queue keeps it.
      this._postTo(entry, { type: 'queueRejected', text: text });
      return null;
    }
    /* 先占住 busy，再 await：runtime.getApiKey() 是异步的，旧写法把
     * `_busy = true` 放在两个 await 之后，连点两下发送（或面板 + 边栏同时发）
     * 两边都能通过 busy 检查，最后两轮 runAgent 并行跑、共用同一个 _cts——
     * Stop 只停掉后一轮，前一轮继续写历史，会话就乱了。 */
    const run = this._run(sid);
    run.cts = new vscode.CancellationTokenSource();
    run.startedAt = Date.now();
    const token = run.cts.token;
    /* 只有"我还在前台"时才更新面板上的忙碌态；后台会话完成不能把前台
     * 正在跑的那一轮的 Stop 按钮按掉。 */
    this._setBusyFor(sid, true);

    let config;
    let apiKey;
    try {
      config = runtime.getConfig();
      apiKey = await runtime.getApiKey();
    } catch (err) {
      this._releaseTurn({ sid: sid, run: run, broadcast: broadcast, released: false });
      this._emitTurn(sid, broadcast, { type: 'error', text: '读取 API Key 失败：' +
        (err && err.message ? err.message : String(err)) }, false);
      this._emitTurn(sid, broadcast, { type: 'done' }, false);
      return null;
    }
    if (!apiKey && !config.localEndpoint) {
      this._releaseTurn({ sid: sid, run: run, broadcast: broadcast, released: false });
      this._emitTurn(sid, broadcast, { type: 'error', text: 'This endpoint needs an API key. Click "Set key" first.' }, false);
      /* 也要给一个 done：否则面板会一直以为有任务在飞，排队的下一条永远不发。 */
      this._emitTurn(sid, broadcast, { type: 'done' }, false);
      return null;
    }

    /* 定时任务没有 webview 发消息：这一轮的「用户气泡」得由宿主补上，
     * 否则面板里只会看到回答，前提条件凭空消失。 */
    const scheduledAt = meta && meta.scheduled ? Number(meta.scheduled) || Date.now() : 0;
    /* 定时任务多半在夜里无人值守：确认弹窗没人点就等于白等，改为按推荐自动
     * 执行（见 agent.js 的 unattended）。可以用 scheduledUnattended 关掉。 */
    const unattended = Boolean(scheduledAt) && config.scheduledUnattended !== false;
    if (scheduledAt) {
      /* 定时任务没有发起视图：这条气泡要让用户无论在看哪个会话都能看到
       * "有个定时任务开跑了"，所以用 _post 广播，不用 _postToSession。 */
      this._post({ type: 'userMessage', text: text, scheduledAt: scheduledAt, sid: sid }, false);
      this._post({ type: 'notice', text: '[定时] ' + schedulerLib.fmtClock(scheduledAt) +
        ' 的定时任务开始执行' + (unattended ? '（无人值守：需要确认的写入/命令按推荐自动执行）' : ''), sid: sid }, false);
    }

    const userTurn = { role: 'user', content: text };
    if (scheduledAt) { userTurn.scheduled = scheduledAt; }
    turnHistory.push(userTurn);
    this._touchSessionTitle(text, sid);
    /* 用户这一条已经进历史了，记忆条立刻反映（不必等整轮结束）。 */
    run.liveExtra = 0;
    run.liveReply = 0;
    this.postMemory();
    /* 引入的文件已经在历史里，标签到此为止（「回答结束后还留在输入框」）。 */
    this._consumeAttachments();

    return {
      sid: sid,
      run: run,
      token: token,
      turnHistory: turnHistory,
      broadcast: broadcast,
      config: config,
      apiKey: apiKey,
      unattended: unattended
    };
  }

  /* 跑这一轮：必要时先压缩历史，再调 agent，把回复写回历史。 */
  async _runTurnBody(ctx) {
    const sid = ctx.sid;
    const broadcast = ctx.broadcast;

    /* 自动上下文压缩（v1.10）：历史超过 agent 的同款限额时，先把被淘汰的
     * 旧消息摘要成一条，替换进会话历史，长任务不再因硬上限丢开头。失败
     * 静默降级为普通裁剪，绝不影响本轮对话。 */
    try {
      const report = await compact.compactIfNeeded({
        config: ctx.config,
        apiKey: ctx.apiKey,
        history: ctx.turnHistory,
        token: ctx.token
      });
      if (report && report.ok) {
        this._saveSessions();
        /* 压缩把旧消息换成了摘要，占用会掉下来——让记忆条当场回落，
         * 用户能看见「空间被腾出来了」，而不是等下一轮才变。 */
        this.postMemory();
        this._emitTurn(sid, broadcast, { type: 'notice', text: '历史较长，已自动压缩：' + report.dropped +
          ' 条旧消息 → 摘要 ' + report.summaryChars + ' 字（保留最近 ' + report.kept + ' 条）' }, false);
      } else if (report && report.error) {
        runtime.log('compaction skipped: ' + report.error);
      }
    } catch (e) {
      runtime.log('compaction failed (ignored): ' + (e && e.message ? e.message : String(e)));
    }

    const snap = [];
    const reply = await runAgent({
      config: ctx.config,
      apiKey: ctx.apiKey || '',
      history: ctx.turnHistory,
      token: ctx.token,
      unattended: ctx.unattended,
      rules: {
        memoryRules: runtime.getMemoryRules(),
        workspaceRules: runtime.getWorkspaceRules(),
        projectRules: runtime.getProjectRules(),
        lessons: runtime.getLessons(),
        /* v1.23.0：会话级经验跟着这一轮的 sid 走，不读 _activeId ——
         * 后台会话 A 跑到一半时用户切到 B，A 这轮仍该带 A 自己的经验。 */
        sessionLessons: this._sessionLessons(ctx.sid)
      },
      autoLearn: ctx.config.autoLearn,
      /* 跨轮复用同一份失败追踪表，让「上一轮报错、这一轮才修好」也能
       * 沉淀成经验（只认同一工具的成功，换话题不会误记）。 */
      pendingFixes: this._pendingFixesFor(sid),
      /* 工具报错后被修好 → 沉淀成一条长期经验。渲染在这里做：宿主持久化成功后
       * 才往聊天区发提示，用户能看到「记住了什么」，而不是悄悄改提示词。 */
      onLesson: async (lesson) => {
        const saved = await runtime.addLesson(lesson);
        if (!saved || !saved.ok) { return; }
        this._emitTurn(sid, broadcast, {
          type: 'lesson',
          text: saved.text,
          id: lesson && lesson.id,
          count: saved.count,
          repeated: Boolean(saved.repeated)
        }, false);
      },
      onEvent: (evt) => {
        this._trackMemory(evt, sid);
        this._emitTurn(sid, broadcast, evt, false);
      },
      snapshots: snap
    });
    ctx.turnHistory.push({ role: 'assistant', content: reply });
    this._lastAnswer = reply;
    /* 本轮有真实写入 → 生成可撤回条目发给面板。 */
    if (snap.length) {
      const snapEntry = { id: 'snap-' + Date.now().toString(36) + '-' + Math.floor(Math.random() * 1e4).toString(36), at: Date.now(), files: snap.slice() };
      this._snapshots.unshift(snapEntry);
      while (this._snapshots.length > 5) { this._snapshots.pop(); }
      this._emitTurn(sid, broadcast, { type: 'snapshot', id: snapEntry.id, files: snapLib.describeFiles(snapEntry.files) }, false);
    }
  }

  /* 把一轮的失败告诉面板。类型决定排队的下一条要不要接着发。 */
  _reportTurnFailure(ctx, err) {
    const text = err && err.message ? err.message : String(err);
    /* 失败带类型：面板据此决定排队的下一条要不要接着发。超时（模型服务
     * 慢 / 刚加载 / 网络抖动）和这一轮任务本身无关，队列继续；
     * 认证、地址、用户 Stop 之类继续发只会同样失败，仍然暂停。 */
    const kind = failure.classify(text);
    runtime.log('runAgent failed (' + kind + '): ' + text);
    this._emitTurn(ctx.sid, ctx.broadcast,
      { type: 'error', text: text, kind: kind, queueSafe: failure.queueSafe(kind) }, false);
  }

  /* 释放本轮占用的运行态。失败路径（还没进 finally）和正常收尾都走这里，
   * 所以用 released 标记防止重复释放。 */
  _releaseTurn(ctx) {
    if (ctx.released) { return; }
    ctx.released = true;
    const run = ctx.run;
    if (run.cts) { try { run.cts.dispose(); } catch (e) { /* 已释放 */ } }
    run.cts = null;
    /* 整个运行态一起清掉：liveText 留着会让下次开这个会话时闪出一段
     * 上一轮的残留正文。 */
    this._dropRun(ctx.sid);
    this._publishSessions();
    if (ctx.sid === this._activeId) { this._setBusy(false); }
  }

  /* 收尾：无论成败都要做。清临时占用、发 done、刷新列表与状态。 */
  _endTurn(ctx) {
    /* v1.18.0：清的是【本轮】的运行态，不是"当前会话"的 —— 用户可能已经
     * 切到别的会话，而那边说不定正在跑另一轮。 */
    this._releaseTurn(ctx);
    /* 本轮结束：临时占用要么已经落进 history（assistant 回复），要么被丢弃
     * （失败的中途工具结果），继续挂在进度条上就是虚高。 */
    if (this._memoryTimer) { clearTimeout(this._memoryTimer); this._memoryTimer = null; }
    ctx.run.liveExtra = 0;
    ctx.run.liveReply = 0;
    ctx.run.liveText = '';

    /* v1.20.0：后台会话跑完了，但用户此刻正在看别的会话 —— 标一个未读，
     * 让切换按钮上出现提示。不提示的话他不会知道，可能一直干等，或者
     * 以为那轮被中断了。
     *
     * 只标"后台完成"，不标"前台完成"：用户就看着这个会话，屏幕上已经
     * 出现了结果，再弹个未读标记反而多余。
     *
     * 注意判断用的是 _activeId 的**此刻**值，不是发起时的值 —— 用户
     * 可能在 A 发起、切到 B、A 在 B 期间结束，这才是要提示的情况。 */
    if (ctx.sid !== this._activeId) {
      const done = this._findSession(ctx.sid);
      if (done) { done.unreadDone = true; }
    }

    // The webview starts the next queued item on 'done', so clear the host
    // guard first to avoid a fast round-trip being rejected as "busy".
    this._emitTurn(ctx.sid, ctx.broadcast, { type: 'done' }, false);
    // 这一轮可能追加了 assistant/tool 消息：落盘并刷新会话列表里的条数。
    this._publishSessions();
    this._saveSessions();
    // A run may have written files or toggled switches: refresh the UI state.
    this.postState();
    /* 这一轮结束后，把等待中的定时任务接上（错峰时连排两三条很常见）。 */
    this._drainAutoQueue();
  }


  /* ---- scheduled tasks ---- */

  /* 到点了：没在回复就立刻跑，正在回复就排队等这一轮结束。 */
  runScheduled(text, meta) {
    const body = String(text || '');
    if (!body.trim()) { return Promise.resolve(false); }
    const info = { scheduled: (meta && meta.at) || Date.now() };
    if (this._busy) {
      const item = {
        id: 'q' + Date.now().toString(36) + '-' + Math.floor(Math.random() * 1e4).toString(36),
        text: body,
        scheduled: info.scheduled,
        queuedAt: Date.now()
      };
      /* v1.15.8：定时任务到点就是"现在该跑了"，不该排在手填的待发送后面。
       * 默认状态下定时任务在清单最底部（seq = NET_SEQ_BASE + index），因为它们
       * 是未来才发生的事；可一旦到点，这个理由就消失了——它比其他还在等的条目
       * 更紧急，所以插到待执行队列最前面，当前这一轮结束立刻执行。
       * 多条同时到点时保持各自的到点先后（后到的排在前一条之后）。 */
      const firstFuture = this._autoPending.findIndex(function (p) {
        return Number(p.scheduled) > info.scheduled;
      });
      if (firstFuture < 0) {
        this._autoPending.push(item);
      } else {
        this._autoPending.splice(firstFuture, 0, item);
      }
      runtime.savePendingRuns(this._autoPending);
      this.postAutoQueue();
      this._post({ type: 'notice', text: '[定时] 正在回复中，定时任务已到点，已插到待执行队列最前：' +
        '这一轮结束立即执行（队列共 ' + this._autoPending.length + ' 条；可在面板上撤销 / 调顺序）' }, false);
      return Promise.resolve(false);
    }
    return this._handleSend(body, null, info);
  }

  /* 面板上的撤销 / 上移 / 下移：只改宿主里的待执行队列，再落盘 + 重推。 */
  _autoQueueAction(id, action) {
    const i = this._autoPending.findIndex((item) => item.id === id);
    if (i < 0) { return; }
    let verb = '';
    if (action === 'remove') {
      this._autoPending.splice(i, 1);
      verb = '已撤销';
    } else if (action === 'up' && i > 0) {
      const prev = this._autoPending[i - 1];
      this._autoPending[i - 1] = this._autoPending[i];
      this._autoPending[i] = prev;
      verb = '已上移';
    } else if (action === 'down' && i < this._autoPending.length - 1) {
      const next = this._autoPending[i + 1];
      this._autoPending[i + 1] = this._autoPending[i];
      this._autoPending[i] = next;
      verb = '已下移';
    } else {
      return;
    }
    runtime.savePendingRuns(this._autoPending);
    this.postAutoQueue();
    this._post({ type: 'notice', text: '[定时] 待执行任务' + verb }, false);
  }

  /* 面板拖动/上移下移后交上来的完整顺序。两类任务混在一条清单里，
   * 所以这里要把同一个序列拆成两半：定时任务按出现先后重排 order
   * （合到一块的时间也会被一并拉过来），到点待执行队列按出现先后重排。
   * 只在面板排过序时才动 order，不会影响「按时间」的老数据。 */
  async _taskReorder(ids) {
    if (!ids.length) { return; }
    const jobs = runtime.getSchedules();
    const byId = new Map(jobs.map((j) => [j.id, j]));
    const pendingById = new Map(this._autoPending.map((p) => [p.id, p]));
    const nextJobs = [];
    const nextPending = [];
    ids.forEach((raw) => {
      const sep = raw.indexOf(':');
      const kind = sep > 0 ? raw.slice(0, sep) : 's';
      const id = sep > 0 ? raw.slice(sep + 1) : raw;
      if (kind === 'q') {
        const item = pendingById.get(id);
        if (item) { nextPending.push(item); pendingById.delete(id); }
        return;
      }
      const job = byId.get(id);
      if (job) { nextJobs.push(job); byId.delete(id); }
    });
    /* 面板这次没提到的（比如刚新建、还没收到推送）保持原相对顺序追加在后面，
     * 免得一次拖动就把别的任务弄丢。 */
    jobs.forEach((j) => { if (byId.has(j.id)) { nextJobs.push(j); } });
    this._autoPending.forEach((p) => { if (pendingById.has(p.id)) { nextPending.push(p); } });

    if (nextJobs.length === jobs.length) {
      nextJobs.forEach((job, i) => { job.order = i + 1; });
      await runtime.saveSchedules(nextJobs);
      /* 任务顺序变了，下一次触发的也该跟着变：重新安排定时器。 */
      if (typeof this._onSchedulesChanged === 'function') { this._onSchedulesChanged(); }
    }
    this._autoPending = nextPending;
    await runtime.savePendingRuns(this._autoPending);
    this.postSchedules();
    this.postAutoQueue();
  }

  /* 面板上单条任务的「暂停/启用/立即执行/删除」。
   * 定时任务走 scheduler 的同一条动作通道（与命令面板、面板清单一致），
   * 待执行队列走自己的移除通道，两者都只影响被点到的那一条。 */
  async _taskAction(id, action) {
    const sep = id.indexOf(':');
    const kind = sep > 0 ? id.slice(0, sep) : 's';
    const raw = sep > 0 ? id.slice(sep + 1) : id;
    if (kind === 'q') {
      if (action === 'remove') { return this._autoQueueAction(raw, 'remove'); }
      return;
    }
    if (!raw) { return; }
    return vscode.commands.executeCommand('win7Agent.manageSchedules', { id: raw, action: action });
  }

  _drainAutoQueue() {    if (this._busy || !this._autoPending.length || this._autoDrainTimer) { return; }
    const self = this;
    /* 让 finally 里的 done / state 先落到 webview，再起下一轮。 */
    this._autoDrainTimer = setTimeout(function () {
      self._autoDrainTimer = null;
      /* 这 60ms 里用户可能又发了一条，或撤销/重排了队列：重新检查再出手。 */
      if (self._busy || !self._autoPending.length) { return; }
      const next = self._autoPending[0];
      self._autoPending.shift();
      runtime.savePendingRuns(self._autoPending);
      self.postAutoQueue();
      self._handleSend(next.text, null, { scheduled: next.scheduled }).catch(function (e) {
        runtime.log('queued scheduled run failed: ' + (e && e.message ? e.message : e));
      });
    }, 60);
  }

  dispose() {
    if (this._indexWarmTimer) { clearTimeout(this._indexWarmTimer); this._indexWarmTimer = null; }
    if (this._autoDrainTimer) { clearTimeout(this._autoDrainTimer); this._autoDrainTimer = null; }
    /* v1.18.0：可能有多个会话同时在跑，退出时全都取消 —— 只取消当前会话
     * 会让后台那几轮变成孤儿，扩展都卸载了还在发请求。 */
    this._runningIds.forEach((id) => {
      const r = this._runs[id];
      if (r && r.cts) {
        try { r.cts.cancel(); r.cts.dispose(); } catch (e) { /* 已释放 */ }
      }
    });
    this._runs = Object.create(null);
  }

  /* ---- v1.18.0：按会话隔离的运行态 ----
   *
   * 做法：把原来的单例字段改成访问器，读写都落到 this._runs[当前会话]。
   * 这样几百处读 this._busy / this._cts 的代码一行不用改，语义却从
   * "整个扩展在跑" 变成 "当前这个会话在跑" —— 正是并行的前提。
   *
   * 为什么不用普通字段再加同步函数：同步函数总有被忘记调用的时候
   * （尤其切会话、新建、删除这几个入口），漏一次就会串会话。
   * 访问器没有"忘记同步"的可能。
   */

  _run(id) {
    /* 兜底 '__none__'：构造早期 _activeId 可能还没赋值，get 访问器会在这时
     * 被触发（比如别的地方读 this._busy）。给个固定键，避免创建出
     * key 为 "undefined" 的幽灵条目。 */
    const key = String(id || this._activeId || '__none__');
    if (!this._runs[key]) {
      this._runs[key] = {
        cts: null,
        liveText: '',
        liveReply: 0,
        liveExtra: 0,
        startedAt: 0
      };
    }
    return this._runs[key];
  }

  /* 把某会话的运行态整个清掉（一轮跑完后调用）。 */
  _dropRun(id) {
    delete this._runs[String(id || '')];
  }

  get _busy() { return Boolean(this._run().cts); }
  /* setter 保留：测试要模拟"这个会话正在跑"，直接写 _busy 比构造一个真令牌
   * 方便。生产代码不该用它 —— 正常路径是 _handleSend 建令牌 / releaseSlot 释放。 */
  set _busy(value) {
    if (value) {
      if (!this._run().cts) { this._run().cts = new vscode.CancellationTokenSource(); }
    } else {
      const run = this._run();
      if (run.cts) { try { run.cts.dispose(); } catch (e) { /* 已释放 */ } run.cts = null; }
    }
  }

  get _cts() { return this._run().cts; }
  set _cts(value) { this._run().cts = value; }

  get _liveReplyText() { return this._run().liveText; }
  set _liveReplyText(value) { this._run().liveText = String(value || ''); }

  get _liveReply() { return this._run().liveReply; }
  set _liveReply(value) { this._run().liveReply = Number(value) || 0; }

  get _liveExtra() { return this._run().liveExtra; }
  set _liveExtra(value) { this._run().liveExtra = Number(value) || 0; }

  /* 哪些会话正在跑：给会话列表打"运行中"标记，也用于退出时统一取消。 */
  get _runningIds() {
    return Object.keys(this._runs).filter((id) => this._runs[id] && this._runs[id].cts);
  }

  isSessionBusy(id) {
    const r = this._runs[String(id || '')];
    return Boolean(r && r.cts);
  }

  /* 给前端会话列表用：把"哪些会话在跑"带出去。 */
  _sessionItems() {
    const active = this._activeId;
    const self = this;
    return this._sessions.map(function (s) {
      return {
        id: s.id,
        title: s.title,
        count: s.history.length,
        updatedAt: s.updatedAt,
        active: s.id === active,
        running: self.isSessionBusy(s.id),
        /* v1.20.0：后台跑完、用户还没看过。
         * 与 running 互斥：跑完就不再 running，改成"完成未读"。 */
        unreadDone: s.unreadDone === true
      };
    });
  }
}

module.exports = { ChatViewProvider };
