(function () {
  'use strict';

  var vscode = acquireVsCodeApi();
  var messagesEl = document.getElementById('messages');
  var phaseText = document.getElementById('phaseText');
  var phaseDot = document.getElementById('phaseDot');
  var timerEl = document.getElementById('timer');
  var progressEl = document.getElementById('progress');
  /* v1.21.7：全局过程开关。用户主动隐藏所有执行过程，只留问答，方便翻看历史结果。 */
  var processToggle = document.getElementById('processToggle');
  var processHidden = false;
  var inputEl = document.getElementById('input');
  var sendBtn = document.getElementById('send');
  var stopBtn = document.getElementById('stop');
  var clearBtn = document.getElementById('clear');
  var keyBtn = document.getElementById('keybtn');
  var importBtn = document.getElementById('importbtn');
  var exportBtn = document.getElementById('exportbtn');
  var settingsBtn = document.getElementById('settings');
  var endpointBtn = document.getElementById('endpoint');
  var keyState = document.getElementById('keystate');
  var memBar = document.getElementById('membar');
  var memFill = document.getElementById('memfill');
  var memText = document.getElementById('memtext');
  var memDetail = document.getElementById('memdetail');
  var memDetailHead = document.getElementById('memdetailhead');
  var memDetailCount = document.getElementById('memdetailcount');
  var memDetailItems = document.getElementById('memdetailitems');
  var memExpanded = false;
  var memUserToggled = false;
  /* v1.19.0：上下文用量分解面板。点记忆条打开。 */
  var ctxPanel = document.getElementById('ctxpanel');
  var ctxPct = document.getElementById('ctxpct');
  var ctxTotal = document.getElementById('ctxtotal');
  var ctxStack = document.getElementById('ctxstack');
  var ctxList = document.getElementById('ctxlist');
  var ctxFoot = document.getElementById('ctxfoot');
  var ctxClose = document.getElementById('ctxclose');
  var lastMemory = null;
  var authorBtn = document.getElementById('author');
  var rulesBtn = document.getElementById('rules');
  var lessonsBtn = document.getElementById('lessons');
  var sessionLessonsBtn = document.getElementById('sessionLessons');
  var profilesBtn = document.getElementById('profiles');
  var schedBtn = document.getElementById('schedbtn');
  var attachEl = document.getElementById('attachments');
  /* 标题旁的 4 个运行开关（写入模式 / 写入确认 / 命令确认 / 子任务）。
   * 常看常切，所以常驻图标 + 悬停说明，状态变化只改图标与 class。 */
  /* v1.15.3：5 个开关并成 3 个。旧的 flagWrite/flagWriteConfirm/flagShellConfirm/
   * flagPlan 不再存在，合并成 flagPerm（写入+计划）与 flagConfirm（两个确认）。 */
  var flagPerm = document.getElementById('flagPerm');
  var flagConfirm = document.getElementById('flagConfirm');
  var permMenu = document.getElementById('permMenu');
  var confirmMenu = document.getElementById('confirmMenu');
  var lastPerm = { writeMode: false, planMode: 'off', shellConfirm: true };
  var flagSubtask = document.getElementById('flagSubtask');
  var sessionBtn = document.getElementById('sessionBtn');
  /* v1.20.0：后台会话完成提示。数字表示"有几个会话跑完了还没看"。 */
  var sessionBadge = document.getElementById('sessionBadge');
  var sessionMenu = document.getElementById('sessionMenu');
  var sessionItems = [];
  var panelBtn = document.getElementById('panelbtn');
  var menuToggle = document.getElementById('menuToggle');
  var menuEl = document.getElementById('menu');

  var currentBubble = null;
  var currentRaw = '';
  var busy = false;
  var timerId = null;
  var startedAt = 0;
  var chars = 0;
  /* ---- 内联过程段（v1.9.0）：思考与工具调用按发生顺序穿插在回复正文之间，
   * 默认折叠成一行标题，点标题展开详情。事件到达顺序就是真实顺序。 ---- */
  var segThoughtEl = null;      // 正在积累的思考块
  var segThoughtLabel = null;
  var segThoughtBody = null;
  var segThoughtRaw = '';
  var pendingTool = null;       // 正在执行的工具段 { el, head, glyph, label, body, title, argsRaw, startedAt }
  var hadError = false;
  /* v1.21.0：本轮是不是「托管模式」（定时任务到点后无人值守执行）。
   *
   * 用途：托管模式下出错不该把整个队列停掉 —— 没人守在那里点「继续」，
   * 一停就永远不会再动了，后面的消息全部作废。正确做法是记下这条失败、
   * 接着发下一条，最后一并汇报。
   *
   * 判断依据是宿主发的 userMessage 带 scheduledAt（定时任务由宿主发起，
   * 前端没走过 dispatch）。dispatch 里会把它重置为 false。 */
  var turnUnattended = false;

  /* Locally editable outbound queue. The host session stays one-at-a-time;
   * this queue lets the human keep typing while a reply is still streaming. */
  /* 与宿主 chatView.js 同一个基准：定时任务的 seq 从此开始，
   * 保证它们默认排在所有待发送条目之后。 */
  var NET_SEQ_BASE = 100000;
  /* v1.24.3：待发队列按会话隔离。以前 queue 是全局单例，切一次对话就清空
   * ——A 会话忙时排的几条，切到 B 再回来全没了，而且 B 也会看到 A 的排队。
   * 现在每个会话各存一份 slots，switchScreen 只切换当前引用，队列各自保留、
   * 互不串台。queueSeq 仍是全局单调序号（只要唯一即可，不必按会话分段）。 */
  var queueStates = Object.create(null);
  function queueSlots(sid) {
    var k = String(sid || '_');
    if (!queueStates[k]) {
      queueStates[k] = { items: [], paused: false, userPaused: false, streak: 0, lastErr: '' };
    }
    return queueStates[k];
  }
  function saveQueueSlots(sid) {
    if (!sid) { return; }
    var s = queueSlots(sid);
    s.items = queue;
    s.paused = queuePaused;
    s.userPaused = userPaused;
    s.streak = timeoutStreak;
    s.lastErr = lastErrorKind;
  }
  function loadQueueSlots(sid) {
    var s = queueSlots(sid);
    queue = s.items;
    queuePaused = s.paused;
    userPaused = s.userPaused;
    timeoutStreak = s.streak;
    lastErrorKind = s.lastErr;
  }
  var queue = [];
  var queuePaused = false;
  /* 用户亲手点的暂停（v1.15.0）：与「因为报错自动挂起」区分开。以前一轮成功
   * 会自动解除暂停，那是对的——错误不是队列的错；但用户明确说「先别发」时
   * 也一并放行，等于把开关关掉，排队的消息照样自己跑了出去。 */
  var userPaused = false;
  var queueSeq = 0;
  /* 这一轮失败的类别（宿主随 error 事件带来）。超时属于环境问题：模型服务
   * 慢、GGUF 刚加载、内网抖动，和队列里下一条任务无关，所以接着发；
   * 认证失败 / 地址写错 / 用户 Stop 则继续发只会同样失败，照旧暂停。
   * 连续超时到上限才停，避免在已经死掉的服务上空转。 */
  var MAX_TIMEOUT_STREAK = 2;
  var timeoutStreak = 0;
  var lastErrorKind = '';

  /* 已导入的文件：显示在输入框正上方，× 可以撤销这一次导入。
   * 文件正文已经在对话历史里了，标签是它的可见凭据与撤回入口。 */
  var attachments = [];

  /* 会话：宿主保存每个会话的 history（模型上下文），屏幕内容在这里按会话存
   * innerHTML 快照，切回来直接还原。消息区里的节点都是静态展示，不需要重新绑事件。 */
  var snapshots = {};
  var activeSessionId = '';
  var keyPresent = true;

  var markdown = (typeof window !== 'undefined' && window.MarkdownLite) ? window.MarkdownLite : null;
  var lastCheck = null;

  /* Consecutive identical tool failures collapse into one line with a counter,
   * otherwise a looping model floods the chat with the same English error. */
  var lastToolEl = null;
  var lastToolBadge = null;
  var lastToolKey = '';
  var lastToolRepeat = 0;

  /* Raw host messages are English (they also go to the model). Show a short
   * Chinese reason instead, keep the raw text in the tooltip. */
  var TOOL_NOTICES = [
    [/^TOOL ERROR: File already exists/, '文件已存在，没有覆盖（要覆盖请加 overwrite:true；改写用 saveText）'],
    [/^TOOL ERROR: Refusing to access a path outside the workspace folder/, '拒绝访问工作区外的路径（只能用工作区内的相对路径）'],
    [/^TOOL ERROR: Binary file, not text/, '这是二进制文件，不能当文本读'],
    [/^TOOL ERROR: File too large/, '文件超过 200 KB 读取上限'],
    [/^TOOL ERROR: Target directory does not exist/, '目标目录不存在，没有写（改用 createFile）'],
    [/^TOOL ERROR: No active editor/, '当前没有打开的编辑器'],
    [/^TOOL ERROR: Text too long/, '内容超过写入长度上限'],
    [/^TOOL ERROR: Path not allowed/, '路径不在允许的范围内'],
    [/^TOOL BLOCKED BY CONSTRAINT/, '被硬约束拦下，没有执行'],
    [/^TOOL BLOCKED: this exact call/, '重复的失败调用已跳过'],
    [/^TOOL BLOCKED: user rejected/, '你拒绝了这次调用，没有执行'],
    [/^TOOL BLOCKED: tool approval timed out/, '工具审批超时，没有执行'],
    [/^TOOL BLOCKED/, '没有执行'],
    [/^TOOL ERROR:/, '工具执行失败']
  ];

  function toolNotice(text) {
    var raw = String(text || '');
    for (var i = 0; i < TOOL_NOTICES.length; i++) {
      if (TOOL_NOTICES[i][0].test(raw)) {
        var detail = raw.replace(/^TOOL (ERROR|BLOCKED)[^:]*:?/, '').trim();
        return { label: TOOL_NOTICES[i][1], detail: detail };
      }
    }
    return null;
  }

  function resetToolDedupe() {
    lastToolEl = null;
    lastToolBadge = null;
    lastToolKey = '';
    lastToolRepeat = 0;
  }

  function addToolIssue(text, status) {
    var notice = toolNotice(text);
    var key = status + '|' + text;
    if (lastToolEl && lastToolKey === key) {
      lastToolRepeat += 1;
      if (lastToolBadge) { lastToolBadge.textContent = '（重复 ' + lastToolRepeat + ' 次）'; }
      scrollDown();
      return;
    }
    var el = document.createElement('div');
    el.className = 'msg tool ' + (status === 'blocked' ? 'tool-block' : 'tool-fail');
    el.title = text;
    var head = document.createElement('span');
    head.className = 'tool-head';
    head.textContent = (status === 'blocked' ? '⊘ ' : '⚠ ') + (notice ? notice.label : '工具执行失败');
    el.appendChild(head);
    if (notice && notice.detail) {
      var detail = document.createElement('div');
      detail.className = 'tool-detail';
      detail.textContent = safeClip(notice.detail, 200);
      el.appendChild(detail);
    }
    lastToolBadge = document.createElement('span');
    lastToolBadge.className = 'tool-repeat';
    el.appendChild(lastToolBadge);
    messagesEl.appendChild(el);
    lastToolEl = el;
    lastToolKey = key;
    lastToolRepeat = 0;
    scrollDown();
  }

  function addToolLine(msg) {
    var status = msg.status || '';
    if (status === 'call') { addToolCallSeg(msg); return; }
    if (status === 'failed' || status === 'blocked') { finishToolIssue(msg); return; }
    if (status === 'ok') {
      finishToolSeg(msg);
      resetToolDedupe();
      return;
    }
    addMessage('tool', msg.text || '');
  }

  function renderRich(el, raw) {
    if (markdown && typeof markdown.render === 'function') {
      el.innerHTML = markdown.render(raw);
    } else {
      el.textContent = raw;
    }
  }

  /* 自动跟随只在用户已经贴着底部时生效。
   * 展开一段思考/工具详情阅读时，新内容继续追加也不能把视口拽走；
   * 只有用户手动把窗口拉回底部，才恢复跟随。BOTTOM_SLACK 留几像素误差，
   * 免得差 1px 就永远不跟随。 */
  var BOTTOM_SLACK = 48;
  var stickyBottom = true;
  function nearBottom() {
    return (messagesEl.scrollHeight - messagesEl.scrollTop - messagesEl.clientHeight) <= BOTTOM_SLACK;
  }
  function scrollDown() {
    if (!stickyBottom) { return; }
    messagesEl.scrollTop = messagesEl.scrollHeight;
  }
  /* 会话切换 / 面板重建：明确要看到最新内容，强制回到底部并恢复跟随。 */
  function scrollDownForce() {
    stickyBottom = true;
    messagesEl.scrollTop = messagesEl.scrollHeight;
  }
  messagesEl.addEventListener('scroll', function () {
    stickyBottom = nearBottom();
  });

  /* 回合分割线：一次完整回答结束后，下一条用户消息之前插一条横线，
   * 让「上一轮到此结束、下面是新的一问」有明确的视觉停顿。只在已有内容、
   * 且上一条不是分割线时插入，重放历史时同样生效。 */
  function addTurnDivider(container) {
    var host = container || messagesEl;
    if (!host.firstChild) { return; }
    var last = host.lastChild;
    if (last && last.classList && last.classList.contains('divider')) { return; }
    var el = document.createElement('div');
    el.className = 'msg divider';
    el.setAttribute('role', 'separator');
    host.appendChild(el);
  }

  /* badge：气泡左上角的小角标（目前用于「定时 02:00」）。文本放进子节点
   * 而不是直接 el.textContent，否则设置 textContent 会把角标一起清掉。 */
  /* container 只给历史折叠用：历史气泡装进折叠体，不直接平铺在消息区。
   * 传空时行为完全不变，实时消息仍走老路径。 */
  function addMessage(role, text, badge, container) {
    if (role === 'user') { addTurnDivider(container); }
    var el = document.createElement('div');
    el.className = 'msg ' + role;
    if (role === 'assistant' || role === 'error') {
      renderRich(el, text);
    } else if (badge) {
      var chip = document.createElement('span');
      chip.className = 'msg-badge';
      chip.textContent = badge;
      el.appendChild(chip);
      var body = document.createElement('div');
      body.className = 'msg-body';
      body.textContent = text;
      el.appendChild(body);
    } else {
      el.textContent = text;
    }
    (container || messagesEl).appendChild(el);
    scrollDown();
    return el;
  }

  /* v1.21.6：Process-fold —— 一轮跑完后，把这一轮的「思考 + 工具过程」
   * 收拢成一个默认折叠的块，只留一行摘要；用户问题和最终答案照常展开。
   * 这正是用户要看的：过程不关心、答案要留在眼前。
   *
   * 与 v1.21.5 的区别：v1.21.5 把整轮问答（含答案）折成一行，只在切会话
   * 的 replay 里生效；这里改成实时收起过程段，答案不动，且一轮结束即刻触发。
   *
   * 做法：在 messagesEl 里找到本轮起点（最后一条 divider 或 user 气泡），
   * 把它之后、还没被别的分割线隔开的 .seg / .tool 过程节点搬进折叠体。
   * 答案气泡（.assistant）留在原地，保证顺序与可读性。 */
  function foldTurnProcesses() {
    /* 用 className 字符串判断而不是 classList.contains：真实 DOM 两者等价，
     * 但测试桩的 classList 是独立集合、不随 className 赋值同步。 */
    function has(n, name) { return (' ' + (n.className || '') + ' ').indexOf(' ' + name + ' ') !== -1; }
    var kids = messagesEl.children;
    var start = -1;
    for (var i = 0; i < kids.length; i++) {
      var c = kids[i];
      if (has(c, 'divider') || has(c, 'user')) { start = i; }
    }
    if (start < 0) { return; }

    var proc = [];
    for (var j = start + 1; j < kids.length; j++) {
      var n = kids[j];
      if (has(n, 'seg') || has(n, 'tool') || has(n, 'subtask')) { proc.push(n); }
    }
    if (!proc.length) { return; }

    var thoughtChars = 0;
    var toolCount = 0;
    proc.forEach(function (n) {
      if (has(n, 'seg-thought')) {
        var m = /(\d+)\s*字/.exec(n.textContent || '');
        thoughtChars += m ? Number(m[1]) : 0;
      }
      if (has(n, 'seg-tool')) { toolCount += 1; }
    });

    var fold = document.createElement('div');
    fold.className = 'msg fold proc-fold';

    var head = document.createElement('button');
    head.type = 'button';
    head.setAttribute('aria-expanded', 'false');
    head.className = 'fold-head';
    head.title = '展开 / 收起本轮思考与工具过程';
    var caret = document.createElement('span');
    caret.className = 'fold-caret';
    caret.textContent = '▸';
    var label = document.createElement('span');
    label.className = 'fold-label';
    var bits = [];
    if (thoughtChars) { bits.push('思考 ' + thoughtChars + ' 字'); }
    if (toolCount) { bits.push('工具 ' + toolCount + ' 次'); }
    label.textContent = '过程 · ' + (bits.length ? bits.join(' · ') : '本轮细节');
    head.appendChild(caret);
    head.appendChild(label);

    var body = document.createElement('div');
    body.className = 'proc-fold-body';
    body.hidden = true;

    head.addEventListener('click', function () {
      var open = body.hidden;
      body.hidden = !open;
      caret.textContent = open ? '▾' : '▸';
      head.setAttribute('aria-expanded', open ? 'true' : 'false');
      fold.classList.toggle('open', open);
    });

    fold.appendChild(head);
    fold.appendChild(body);
    messagesEl.insertBefore(fold, proc[0]);
    proc.forEach(function (n) {
      if (n.parentNode && n.parentNode.removeChild) { n.parentNode.removeChild(n); }
      body.appendChild(n);
    });
  }

  /* v1.21.6：历史回放恢复平铺 —— 用户问题和答案都展开。
   * v1.21.5 曾把整轮折成一行，但用户要的是「过程收起、答案可见」，
   * 而落库历史里本就不含思考/工具段，没有可收的过程，直接平铺最清楚。 */
  function replayHistory(items) {
    messagesEl.innerHTML = '';
    currentBubble = null;
    currentRaw = '';
    attachments = [];
    resetSegs();
    renderAttachments();
    (items || []).forEach(function (it) {
      var role = it.role === 'assistant' ? 'assistant' : 'user';
      addMessage(role, it.content || '', it.scheduled ? scheduleBadge(it.scheduled) : '');
    });
    scrollDownForce();
  }

  /* v1.18.3：可折叠的提示行。
   *
   * 背景：经验记忆那条提示原来是整段平铺（"已存入经验记忆：工具 X 必须带
   * args.path：空参数会被直接拒绝，重发时一次写全…"），一晚上攒十几条就
   * 把聊天区挤得没法看 —— 而用户根本不需要在流水里读全文，只需要知道
   * "又学到了一条"。全文属于"想核对时才看"的内容。
   *
   * 所以默认只留一行摘要，点标题展开全文。折叠后占的高度从 3~4 行降到 1 行。 */
  function addFoldRow(kind, summary, detail) {
    var el = document.createElement('div');
    el.className = 'msg ' + kind + ' fold';

    var head = document.createElement('button');
    head.type = 'button';
    head.className = 'fold-head';
    head.title = '点击展开/收起';

    var caret = document.createElement('span');
    caret.className = 'fold-caret';
    caret.textContent = '▸';

    var label = document.createElement('span');
    label.className = 'fold-label';
    label.textContent = summary;

    head.appendChild(caret);
    head.appendChild(label);

    var body = document.createElement('div');
    body.className = 'fold-body';
    body.textContent = detail;
    body.hidden = true;

    head.addEventListener('click', function () {
      var open = body.hidden;
      body.hidden = !open;
      caret.textContent = open ? '▾' : '▸';
      el.classList.toggle('open', open);
      if (open) { scrollDown(); }
    });

    el.appendChild(head);
    el.appendChild(body);
    messagesEl.appendChild(el);
    scrollDown();
    return el;
  }

  /* 定时任务的角标只写文字。以前前面挂一个闹钟 emoji（U+23F0）：Win7 的
   * Segoe UI Symbol 里它是黑白轮廓，字体被精简过的机器上还会变成豆腐块。
   * 「定时」两个字本身就说明了一切，不必赌字体。 */
  function scheduleBadge(ts) { return '定时 ' + clockLabel(ts); }

  /* 顶端记忆状态条。v1.13.4 起不再把「占用 100%」当主信息——满了以后
   * 数字永远不动，没有意义；真正要说清的是哪些内容已经送不进模型、哪些
   * 已经被压成摘要。条本身表达「历史里还留着多少能进模型」。 */
  function fmtChars(n) {
    n = Number(n) || 0;
    if (n < 10000) { return String(n); }
    var w = n / 10000;
    return (w >= 10 ? Math.round(w) : Math.round(w * 10) / 10) + ' 万';
  }

  function countOf(mem, key, list) {
    var n = Number(mem[key]);
    if (!isFinite(n) || n < 0) { n = 0; }
    return Math.max(Math.round(n), list.length ? list.length : 0);
  }

  function shortList(items, limit) {
    var arr = Array.isArray(items) ? items.slice(0, limit) : [];
    return arr.map(function (it) {
      return '· ' + (it && it.role ? it.role + '：' : '') + (it && it.text ? it.text : '（内容已省略）');
    }).join('\n');
  }

  function renderMemoryDetail(mem) {
    if (!memDetail || !memDetailCount || !memDetailItems) { return; }
    if (!mem) {
      memDetail.hidden = true;
      return;
    }
    var forgotten = Array.isArray(mem.forgotten) ? mem.forgotten : [];
    var compressed = Array.isArray(mem.compressed) ? mem.compressed : [];
    var fCount = countOf(mem, 'forgottenCount', forgotten);
    var cCount = countOf(mem, 'compressedCount', compressed);
    if (!fCount && !cCount) {
      memDetail.hidden = true;
      memDetailItems.hidden = true;
      return;
    }
    /* 第一次出现遗忘/压缩时自动展开，否则用户只会看到一行小字；
     * 之后如果用户手动收起过，就尊重他的选择。 */
    if (!memUserToggled) { memExpanded = true; }
    memDetail.hidden = false;
    memDetailCount.textContent = '记忆变化 · 遗忘 ' + fCount + ' 条 · 压缩 ' + cCount + ' 条';
    memDetailItems.hidden = !memExpanded;
    if (memDetailHead) { memDetailHead.setAttribute('aria-expanded', memExpanded ? 'true' : 'false'); }
    if (!memExpanded) { return; }

    memDetailItems.innerHTML = '';
    function addGroup(title, items, max) {
      if (!items.length) { return; }
      var group = document.createElement('div');
      group.className = 'memdetail-group';
      var head = document.createElement('div');
      head.className = 'memdetail-title';
      head.textContent = title;
      group.appendChild(head);
      items.slice(0, max).forEach(function (it) {
        var row = document.createElement('div');
        row.className = 'memdetail-row';
        var role = document.createElement('span');
        role.className = 'memdetail-role';
        role.textContent = (it && it.role) || '用户';
        var text = document.createElement('span');
        text.className = 'memdetail-text';
        text.textContent = (it && it.text) || '（内容已省略）';
        row.appendChild(role);
        row.appendChild(text);
        group.appendChild(row);
      });
      memDetailItems.appendChild(group);
    }
    addGroup('已遗忘 · 不再送入模型', forgotten, 8);
    addGroup('已压缩 · 收进【历史摘要】', compressed, 8);
  }

  function applyMemory(mem) {
    if (!memBar || !memFill || !memText || !mem || typeof mem !== 'object') { return; }
    lastMemory = mem;
    var pct = Number(mem.percent);
    if (!isFinite(pct)) { pct = 0; }
    pct = Math.max(0, Math.min(100, Math.round(pct)));
    var used = Number(mem.used) || 0;
    var committed = Number(mem.committed) || used;
    var limit = Number(mem.limit) || 0;
    var msgs = Number(mem.messages) || 0;
    var included = Number(mem.included) || 0;
    var live = Number(mem.live) || 0;
    var forgotten = Array.isArray(mem.forgotten) ? mem.forgotten : [];
    var compressed = Array.isArray(mem.compressed) ? mem.compressed : [];
    var fCount = countOf(mem, 'forgottenCount', forgotten);
    var cCount = countOf(mem, 'compressedCount', compressed);
    var loss = fCount > 0 || cCount > 0;
    /* 有裁剪时条子表示「历史里还留着多少能进模型」；没有裁剪时按占用走。 */
    var fill = loss && committed > 0
      ? Math.max(0, Math.min(100, Math.round((included / committed) * 100)))
      : pct;
    memFill.style.width = fill + '%';
    memBar.setAttribute('aria-valuenow', String(fill));
    var full = loss;
    var warn = !full && pct >= 80;
    memBar.className = 'membar' + (full ? ' full' : (warn ? ' warn' : ''));

    var label;
    if (msgs === 0 && !live) {
      label = '记忆 · 新对话';
    } else if (!loss) {
      label = '记忆 · 完整保留';
    } else {
      var parts = [];
      if (fCount) { parts.push('遗忘 ' + fCount + ' 条'); }
      if (cCount) { parts.push('压缩 ' + cCount + ' 条'); }
      label = '记忆 · ' + parts.join(' · ');
    }
    if (live) { label += ' · 生成中'; }
    memText.textContent = label;
    memBar.setAttribute('aria-valuetext', label);

    var title = '上下文记忆：' + used + ' / ' + limit + ' 字符（占用 ' + pct + '%），共 ' + msgs +
      ' 条消息；本轮会送入最近 ' + (Number(mem.includedMessages) || 0) + ' 条（' +
      included + ' 字符）。';
    if (live) {
      title += '其中 ' + live + ' 字符是本轮进行中的临时内容（工具结果 / 正在生成的回复），尚未写入历史。';
    }
    if (fCount) {
      title += '\n已遗忘（不再送入模型）：\n' + shortList(forgotten, 8);
    }
    if (cCount) {
      title += '\n已压缩（收进【历史摘要】）：\n' + shortList(compressed, 8);
    }
    if (pct >= 80 && !full) { title += '\n接近上限，必要时可清空对话或新开一条。'; }
    title += '\n上限由设置 win7Agent.maxContextChars（' + limit + '）与 maxHistoryMessages（' +
      (Number(mem.messageLimit) || 0) + '）决定。';
    memBar.title = title;
    renderMemoryDetail(mem);
    /* v1.19.0：面板如果正开着，跟着一起更新 —— 一边跑一边看占比变化，
     * 这比"关掉再点开才刷新"有用得多。关着就只记数据，不强制弹出。 */
    if (ctxPanel && !ctxPanel.hidden) { renderContextPanel(mem); }
  }

  /* 定时任务的时间戳在历史里是毫秒数，显示成 02:00 就够。 */
  function clockLabel(ts) {
    var d = new Date(Number(ts) || Date.now());
    var h = d.getHours();
    var m = d.getMinutes();
    return (h < 10 ? '0' : '') + h + ':' + (m < 10 ? '0' : '') + m;
  }

  /* ---- 任务队列（v1.15.0）----
   * 一张清单同时装两类任务：
   *   once  —— 定时任务（宿主 scheduler 里的 job，到点由宿主触发）
   *   queue —— 待发送（正在回复时你顺手打的话，这一轮结束后按序发出）
   * 两者顺序合成一条执行顺序，可整行拖动，也可用 ↑/↓；每条默认折叠成一行，
   * 点开看全文与更多操作。暂停开关只对「待发送」生效：定时任务有自己的
   * 暂停（单条暂停）与到点语义，一起停会让用户莫名其妙错过时间点。 */
  var taskEl = document.getElementById('tasklist');
  var taskItemsEl = document.getElementById('taskitems');
  var taskCountEl = document.getElementById('taskcount');
  var taskNextEl = document.getElementById('tasknext');
  var taskPauseBtn = document.getElementById('taskpause');
  var schedJobs = [];       // 宿主的定时任务（最近一次推送）
  var autoJobs = [];        // 到点但还在等当前轮结束的任务
  var taskRows = [];        // 合并后的快照（渲染用）
  var openTasks = {};       // id -> true，展开状态跨刷新保留
  var taskTickTimer = 0;
  var taskTickAt = 0;
  var taskDragId = '';
  var taskDragOverId = '';
  /* 宿主回执的完整顺序（一次性）：拖动/上移下移后本地立即按新顺序画，
   * 宿主把结果写回存储再回推，期间不能因为旧 seq 又弹回原样。 */
  var taskOrderOverride = null;

  /* 与宿主 scheduler.humanizeGap 同一口径（天/小时/分钟/秒），这样每秒重算
   * 和推送时的文案不会一会儿一个样。 */
  function humanizeGap(ms) {
    var total = Math.max(0, Math.round(ms / 1000));
    var days = Math.floor(total / 86400);
    var hours = Math.floor((total % 86400) / 3600);
    var mins = Math.floor((total % 3600) / 60);
    if (days > 0) { return days + ' 天' + (hours ? ' ' + hours + ' 小时' : ''); }
    if (hours > 0) { return hours + ' 小时' + (mins ? ' ' + mins + ' 分' : ''); }
    if (mins > 0) { return mins + ' 分钟'; }
    return Math.max(1, total) + ' 秒';
  }

  function gapText(at, now) {
    if (!at) { return ''; }
    return at > now ? '（还有 ' + humanizeGap(at - now) + '）' : '（已到期）';
  }

  /* ---- v1.19.0：上下文用量分解面板 ----
   *
   * 用户真正想知道的不是"用了 46%"，而是"46% 里谁占的"。
   * 面板内容全部来自宿主回传的真实分解（src/contextBreakdown.js）：
   * 它拆的是真正要发出去的那份 systemPrompt + messages，不是估算。
   *
   * 每个分类固定一种颜色，色条与清单共用 —— 看到橙色最宽，直接能在
   * 下面找到"对话消息"那一行。颜色走 CSS 变量，跟随主题。 */
  var CTX_COLORS = {
    prompt: '#4e9bff',
    tools: '#3ecf8e',
    dialogue: '#f0a020',
    rules: '#a970ff',
    skills: '#ff6bc1',
    lessons: '#ffd166',
    agents: '#8fd3ff'
  };

  function fmtK(n) {
    var v = Number(n) || 0;
    if (v < 1000) { return String(Math.round(v)); }
    return (Math.round(v / 100) / 10) + 'K';
  }

  function renderContextPanel(mem) {
    if (!ctxPanel) { return; }
    var bd = mem && mem.breakdown;
    if (!bd || !Array.isArray(bd.categories) || !bd.categories.length) {
      ctxPanel.hidden = true;
      return;
    }
    var limitTokens = Number(mem.limitTokens) || 0;
    var usedTokens = Number(bd.totalTokens) || 0;

    ctxPct.textContent = (limitTokens > 0
      ? Math.round((usedTokens / limitTokens) * 100)
      : Math.round(Number(mem.percent) || 0)) + '%';

    ctxTotal.textContent = limitTokens > 0
      ? '已使用 ' + fmtK(usedTokens) + ' / ' + fmtK(limitTokens) + ' token'
      : '已使用 ' + fmtK(usedTokens) + ' token';

    /* 堆叠条：宽度按分类占比。最小值 2% 是为了让很小的分类仍然看得见，
     * 否则 0.3% 那一条在视觉上等于不存在。 */
    ctxStack.textContent = '';
    bd.categories.forEach(function (c) {
      var seg = document.createElement('div');
      seg.className = 'ctx-seg';
      seg.style.width = Math.max(2, c.percent) + '%';
      seg.style.background = CTX_COLORS[c.key] || 'var(--vscode-descriptionForeground)';
      seg.title = c.label + ' · ' + c.percent.toFixed(1) + '%';
      ctxStack.appendChild(seg);
    });

    ctxList.textContent = '';
    bd.categories.forEach(function (c) {
      var row = document.createElement('div');
      row.className = 'ctx-row';

      var dot = document.createElement('span');
      dot.className = 'ctx-dot';
      dot.style.background = CTX_COLORS[c.key] || 'var(--vscode-descriptionForeground)';

      var name = document.createElement('span');
      name.className = 'ctx-name';
      name.textContent = c.label;

      var pct = document.createElement('span');
      pct.className = 'ctx-val';
      pct.textContent = c.percent.toFixed(1) + '%';

      row.appendChild(dot);
      row.appendChild(name);
      row.appendChild(pct);
      row.title = c.label + '：' + c.chars + ' 字符 ≈ ' + c.tokens + ' token';
      ctxList.appendChild(row);
    });

    /* 底部一句说明：上限来自哪个设置项。用户看到 300K 时要知道去哪改。 */
    ctxFoot.textContent = limitTokens > 0
      ? fmtK(limitTokens) + ' 上下文 · 由 win7Agent.maxContextChars 决定'
      : '上限未配置';

    ctxPanel.hidden = false;
  }

  function toggleContextPanel(force) {
    if (!ctxPanel) { return; }
    var show = force === undefined ? ctxPanel.hidden : force;
    if (show) {
      renderContextPanel(lastMemory);
    } else {
      ctxPanel.hidden = true;
    }
  }

  function clockLabel(ts) {
    var d = new Date(Number(ts) || Date.now());
    var h = d.getHours();
    var m = d.getMinutes();
    return (h < 10 ? '0' : '') + h + ':' + (m < 10 ? '0' : '') + m;
  }

  /* 把两路数据按执行顺序拼成一张清单。合并规则：
   *   定时任务之间按宿主给的顺序（已经是用户调过的）；
   *   待发送之间按队列顺序；
   *   同类谁先？未到点的定时任务按时间先后插进待发送里也有先有后，但两者
   *   之间没有天然先后——用「宿主 order / 队内位置」归一成一个序号后稳定排序，
   *   于是拖动产生的新顺序能原样回去。 */
  function buildTaskRows() {
    if (!schedJobs) { schedJobs = []; }
    if (!autoJobs) { autoJobs = []; }
    var rows = [];
    schedJobs.forEach(function (job, i) {
      rows.push({
        id: 's:' + job.id,
        kind: 'once',
        rawId: job.id,
        due: Number(job.at) > 0 && Number(job.at) <= Date.now(),
        seq: Number(job.seq) || (i + 1),
        at: Number(job.at) || 0,
        when: job.when || '',
        /* v1.15.8：倒计时一律本地算。宿主推来的 gap 是"推送那一刻"的快照，
         * 面板开着不动时它就是陈旧的；更糟的是任务到点后宿主可能还没重推，
         * gap 仍写着「还有 3 秒」，把本地的「已到期」压掉。
         * 没有 at 的条目（罕见）才退回宿主给的文字。 */
        gap: Number(job.at) > 0 ? gapText(job.at, Date.now()) : (job.gap || ''),
        repeat: job.repeat || '',
        disabled: job.disabled === true,
        text: job.text || job.short || '',
        short: job.short || job.text || ''
      });
    });
    var pending = autoJobs.length > 0;
    /* v1.15.8：到点但还没跑上的定时任务（_autoPending）也要占一行。
     * v1.15.0 把它们并进这张清单时只用了 length 判断文案，却没有生成行——
     * 结果这些任务在面板上是隐形的：用户看不到"马上要跑的是哪条"，
     * 也没法撤销/调顺序，而提示里明明写着"可在面板上撤销"。 */
    autoJobs.forEach(function (job, i) {
      rows.push({
        id: 's:' + job.id,
        kind: 'once',
        rawId: job.id,
        auto: true,
        due: true,
        seq: NET_SEQ_BASE - 1000 + i,
        at: Number(job.at) || Date.now(),
        when: job.when || '',
        gap: '（已到点）',
        repeat: '',
        disabled: false,
        text: job.full || job.text || '',
        short: job.text || job.full || ''
      });
    });
    queue.forEach(function (item, i) {
      rows.push({
        id: 'q:' + item.id,
        kind: 'queue',
        rawId: item.id,
        seq: Number(item.seq) || (i + 1),
        at: 0,
        when: pending ? '当前回复结束后发送' : '下一条',
        gap: '',
        repeat: '',
        /* v1.21.0：单条暂停。以前只有全局 queuePaused，用户想跳过其中一条
         * 只能把整个队列停掉再手工删 —— 排了五条时很难受。
         * item.paused 是这一条自己的状态，与全局暂停互不覆盖：
         *   · 全局暂停 → 全部不走；
         *   · 单条暂停 → 其余照常，这条等用户点「继续」。 */
        paused: item.paused === true,
        disabled: queuePaused || item.paused === true,
        text: item.text,
        short: item.text,
        queued: true
      });
    });
    /* v1.15.8：排序分三段，回答"什么时候该跑"这个问题。
     *
     *   ① 已到点的待执行项（含到点后仍未跑上的定时任务）——最紧急，排最前，
     *      组内按到点先后；
     *   ② 其余条目按 seq（待发送队列在前，定时任务用 NET_SEQ_BASE 排在最后）；
     *   ③ 已禁用的（比如队列暂停）沉到末尾，别挡住能跑的。
     *
     * 原来只有一个 seq 排序：定时任务的 seq 是 100000+index，所以永远在底部
     * ——默认状态这是对的（未来的事不该插队），但到点之后它们还压在底下，
     * 用户看不到"马上要跑的就是这条"。 */
    var now = Date.now();
    function dueAt(r) {
      /* 定时任务：有 at 且已到点。待发送队列的条目不参与这一段（at 为 0）。 */
      return r.kind !== 'queue' && r.at > 0 && r.at <= now;
    }
    rows.sort(function (a, b) {
      var ad = a.disabled ? 1 : 0;
      var bd = b.disabled ? 1 : 0;
      if (ad !== bd) { return ad - bd; }
      var aDue = dueAt(a) ? 1 : 0;
      var bDue = dueAt(b) ? 1 : 0;
      if (aDue !== bDue) { return bDue - aDue; }
      if (aDue && bDue && a.at !== b.at) { return a.at - b.at; }
      if (a.seq !== b.seq) { return a.seq - b.seq; }
      return a.id < b.id ? -1 : 1;
    });
    return rows;
  }

  function taskRowById(id) {
    for (var i = 0; i < taskRows.length; i++) {
      if (taskRows[i].id === id) { return taskRows[i]; }
    }
    return null;
  }

  function smallBtn(label, title, cls, handler) {
    var btn = document.createElement('button');
    btn.className = 'task-act' + (cls ? ' ' + cls : '');
    btn.type = 'button';
    btn.textContent = label;
    btn.title = title || '';
    btn.addEventListener('click', function (e) {
      e.stopPropagation();
      handler();
    });
    return btn;
  }

  function paintTaskCounts() {
    var once = 0;
    var queued = 0;
    var due = 0;
    taskRows.forEach(function (r) {
      if (r.kind === 'once') {
        /* v1.15.8：到点的算"到点"，不算"定时"——它们现在就要跑，
         * 混在"定时 N"里会让人以为还有一堆未来的事挂在前面。 */
        if (r.due && !r.disabled) { due += 1; } else { once += 1; }
      } else {
        queued += 1;
      }
    });
    var parts = [];
    if (due) { parts.push('到点 ' + due); }
    if (queued) { parts.push('待发送 ' + queued); }
    if (once) { parts.push('定时 ' + once); }
    taskCountEl.textContent = '任务队列' + (parts.length ? ' · ' + parts.join(' · ') : '');
    taskCountEl.title = '到点待执行 ' + due + ' 条，待发送 ' + queued + ' 条，定时任务 ' + once + ' 条';

    /* 折叠条上的「下一条」：取清单第一条还能跑的，让人一眼知道接下来是什么。 */
    var next = null;
    for (var i = 0; i < taskRows.length; i++) {
      if (!taskRows[i].disabled) { next = taskRows[i]; break; }
    }
    taskNextEl.textContent = next
      ? (next.kind === 'once' ? next.when + next.gap : '下一条：' + shortLine(next.text, 20))
      : (queuePaused ? '已暂停' : '');
    taskPauseBtn.textContent = queuePaused ? '继续队列' : '暂停';
    taskPauseBtn.setAttribute('aria-pressed', queuePaused ? 'true' : 'false');
    taskPauseBtn.className = 'task-headbtn' + (queuePaused ? ' on' : '');
    taskPauseBtn.title = queuePaused
      ? '队列已暂停：待发送的消息只挂着不发送，点一下继续'
      : '暂停整个队列：待发送的消息挂在队列里不发送（定时任务不受影响）。只想跳过某一条，用那条自己的「暂停」';
    /* 没有待发送的消息时暂停按钮没有意义，直接禁用而不是留个空按钮。 */
    taskPauseBtn.disabled = queued === 0 && !queuePaused;
  }

  /* v1.19.3：按码位安全截断，别把 emoji 切成半个。
   *
   * 原来直接 slice(0, n)：只要切点落在一个代理对中间（任何 emoji、
   * 部分生僻汉字都是 2 个码元的代理对），后面那个半字符就渲染成 �。
   * 任务摘要、通知详情都会中招 —— 用户看到的是莫名其妙的一个方块。 */
  function safeClip(text, n) {
    var s = String(text === undefined || text === null ? '' : text);
    var max = Number(n) || 0;
    if (max <= 0 || s.length <= max) { return s; }
    var end = max;
    var code = s.charCodeAt(end - 1);
    if (code >= 0xD800 && code <= 0xDBFF) { end -= 1; }
    return s.slice(0, end);
  }

  function shortLine(text, n) {
    var clean = String(text || '').replace(/\s+/g, ' ').trim();
    var max = n || 24;
    return clean.length > max ? safeClip(clean, max) + '…' : clean;
  }

  /* 一条任务：折叠态只有一行（图标 + 时间 + 摘要 + 拖动/展开/操作），
   * 展开后加一行全文和更细的操作。 */
  /* ---- 任务行渲染（v1.19.2 拆分）----
   *
   * 原来 buildTaskRow 一个函数 184 行，把"编辑态、行头、展开体、事件绑定"
   * 四件事揉在一起，改其中一个按钮都得在 180 行里找位置。
   *
   * 现在按 DOM 结构拆：入口负责判断走哪个形态，其余各管一段。
   * 共用的是 row / open / renderTasks —— 它们本来就是同一份状态。 */
  function buildTaskRow(row, index) {
    var editing = findEditingItem(row);
    if (editing) { return buildTaskEditRow(row, editing); }

    var open = openTasks[row.id] === true;
    var el = document.createElement('div');
    el.className = 'task-row ' + (row.kind === 'once' ? 'is-once' : 'is-queued') +
      (row.disabled ? ' disabled' : '') + (open ? ' open' : '');
    el.setAttribute('data-id', row.id);
    el.setAttribute('data-kind', row.kind);
    el.setAttribute('draggable', 'true');
    el.setAttribute('role', 'listitem');

    var head = buildTaskHead(row, open);
    el.appendChild(head);
    if (open) { el.appendChild(buildTaskBody(row)); }

    /* 点行体切换展开；键盘 Enter / 空格同样可用。拖动由鼠标按住整行完成。 */
    head.addEventListener('click', function (e) {
      if (e.target && e.target.closest && e.target.closest('.task-act')) { return; }
      toggleTaskOpen(row.id, open);
    });
    head.addEventListener('keydown', function (e) {
      if (e.key === 'Enter' || e.key === ' ') {
        e.preventDefault();
        toggleTaskOpen(row.id, open);
      }
    });
    return el;
  }

  /* 这条待发送消息是否正处于编辑态；是就返回它。 */
  function findEditingItem(row) {
    if (row.kind !== 'queue') { return null; }
    for (var q = 0; q < queue.length; q++) {
      if ('q:' + queue[q].id === row.id && queue[q].editing) { return queue[q]; }
    }
    return null;
  }

  function toggleTaskOpen(id, open) {
    if (open) { delete openTasks[id]; } else { openTasks[id] = true; }
    renderTasks();
  }

  /* 编辑态：不参与拖动（拖动会带走正在输入的焦点），单独一块。 */
  function buildTaskEditRow(row, editing) {
    var el = document.createElement('div');
    el.className = 'task-row is-queued editing';
    el.setAttribute('data-id', row.id);
    el.setAttribute('data-kind', row.kind);

    var ta = document.createElement('textarea');
    ta.className = 'task-edit';
    ta.rows = 3;
    ta.value = editing.text;
    el.appendChild(ta);

    var editBar = document.createElement('div');
    editBar.className = 'task-bodybar';
    editBar.appendChild(smallBtn('保存', '保存修改', '', function () {
      var v = ta.value.trim();
      if (!v) {
        /* 清空即删除：留一条空消息在队列里没有意义。 */
        for (var k = 0; k < queue.length; k++) {
          if ('q:' + queue[k].id === row.id) { queue.splice(k, 1); break; }
        }
      } else {
        editing.text = v;
        editing.editing = false;
      }
      renderTasks();
    }));
    editBar.appendChild(smallBtn('取消', '放弃修改', '', function () {
      editing.editing = false;
      renderTasks();
    }));
    el.appendChild(editBar);
    setTimeout(function () { ta.focus(); }, 0);
    return el;
  }

  /* 行头：拖动把手 + 类型徽标 + 时间 + 重复 + 暂停标记 + 摘要 + 操作按钮。 */
  function buildTaskHead(row, open) {
    var head = document.createElement('div');
    head.className = 'task-line';
    head.setAttribute('tabindex', '0');
    head.title = row.text || '';

    var grip = document.createElement('span');
    grip.className = 'task-grip';
    grip.textContent = '⋮⋮';
    grip.title = '按住拖动可以调整顺序';
    head.appendChild(grip);

    var badge = document.createElement('span');
    badge.className = 'task-badge' + (row.due && !row.disabled ? ' due' : '');
    badge.textContent = row.due && !row.disabled
      ? '到点'
      : (row.kind === 'once' ? '定时' : '待发');
    if (row.due && !row.disabled) {
      badge.title = '已到点，排在队列最前：当前这一轮结束立刻执行';
    }
    head.appendChild(badge);

    var when = document.createElement('span');
    when.className = 'task-when';
    var whenText = document.createElement('span');
    whenText.textContent = row.when;
    var gap = document.createElement('span');
    gap.className = 'task-gap';
    gap.textContent = row.gap;
    when.appendChild(whenText);
    when.appendChild(gap);
    /* 倒计时靠外部定时更新这两个节点，不重绘整行（重绘会打断拖动和焦点）。 */
    row._whenEl = whenText;
    row._gapEl = gap;
    head.appendChild(when);

    if (row.repeat) {
      var rep = document.createElement('span');
      rep.className = 'task-repeat';
      rep.textContent = row.repeat;
      head.appendChild(rep);
    }
    if (row.disabled) {
      var paused = document.createElement('span');
      paused.className = 'task-paused';
      /* v1.21.0：区分"这一条自己暂停"和"整个队列暂停" —— 两种原因
       * 混淆的话，用户点了单条暂停却看到"队列暂停"，会以为把全部都停了。 */
      paused.textContent = row.kind === 'queue'
        ? (row.paused ? '本条暂停' : '队列暂停')
        : '已暂停';
      head.appendChild(paused);
    }

    var summary = document.createElement('span');
    summary.className = 'task-summary';
    summary.textContent = row.kind === 'once' ? shortLine(row.text, 40) : shortLine(row.text, 44);
    head.appendChild(summary);

    head.appendChild(buildTaskActs(row, open));
    return head;
  }

  /* 行头右侧的操作按钮组。 */
  function buildTaskActs(row, open) {
    var acts = document.createElement('div');
    acts.className = 'task-acts';
    acts.appendChild(smallBtn(open ? '收起' : '展开', open ? '收起全文' : '展开看全文', 'task-expand', function () {
      toggleTaskOpen(row.id, open);
    }));
    if (row.kind === 'once') {
      acts.appendChild(smallBtn(row.disabled ? '启用' : '暂停',
        row.disabled ? '恢复这条定时任务' : '暂停这条定时任务（到点不执行）',
        'task-toggle', function () {
          vscode.postMessage({ type: 'taskAction', id: row.id, action: 'toggle' });
        }));
      acts.appendChild(smallBtn('设置', '改时间 / 立即执行 / 删除这条定时任务', '', function () {
        vscode.postMessage({ type: 'taskManage', id: row.id });
      }));
    } else {
      /* v1.21.0：单条暂停 / 继续。
       *
       * 全局暂停按钮管的是"整个队列停不停"，这里管的是"这一条发不发"。
       * 两个粒度都需要：排了五条时，想跳过中间一条不该把全部停掉再做减法。
       *
       * 恢复只走这一条自己的按钮（用户明确要求），不去动全局状态 ——
       * 否则点一下"继续"顺手把队列整体放行了，用户会莫名其妙看到
       * 一堆没准备好的消息发出去。 */
      acts.appendChild(smallBtn(row.paused ? '继续' : '暂停',
        row.paused ? '把这条放回队列，轮到它就发送' : '单独跳过这一条（其余照常发送）',
        'task-toggle', function () {
          for (var q = 0; q < queue.length; q++) {
            if ('q:' + queue[q].id === row.id) {
              queue[q].paused = !queue[q].paused;
              break;
            }
          }
          renderTasks();
          /* 刚放行的那条如果正好轮到，立刻发出去，不必等下一次轮询。
           * 队列里还有暂停条目时 pumpQueue 会自己找下一条可行的，不用区分。 */
          if (!queuePaused) { pumpQueue(); }
        }));
      acts.appendChild(smallBtn('编辑', '改这条待发送的内容', '', function () {
        for (var q = 0; q < queue.length; q++) {
          if ('q:' + queue[q].id === row.id) { queue[q].editing = true; break; }
        }
        renderTasks();
      }));
    }
    acts.appendChild(smallBtn('✕', row.kind === 'once' ? '撤销这条定时任务' : '撤回这条待发送消息', 'ic',
      function () { taskRemove(row); }));
    return acts;
  }

  /* 展开体：全文 + 底部按钮（上移/下移/立即执行/复制/重发）。
   * 定时任务和待发送的按钮集不同，所以按 kind 分支，但骨架一致。 */
  function buildTaskBody(row) {
    var body = document.createElement('div');
    body.className = 'task-body';

    var pre = document.createElement('div');
    pre.className = 'task-fulltext';
    pre.textContent = row.text || '（空）';
    body.appendChild(pre);

    var bar = document.createElement('div');
    bar.className = 'task-bodybar';
    row._bar = bar;

    if (row.kind === 'once') {
      bar.appendChild(smallBtn('↑', '上移（更早执行）', 'ic', function () { taskMove(row.id, -1); }));
      bar.appendChild(smallBtn('↓', '下移（更晚执行）', 'ic', function () { taskMove(row.id, 1); }));
      bar.appendChild(smallBtn('立即执行', '现在就跑这一条', '', function () {
        vscode.postMessage({ type: 'taskAction', id: row.id, action: 'run' });
      }));
      bar.appendChild(smallBtn('复制到输入框', '把任务内容填进输入框再改一改', '', function () {
        fillInput(row.text);
      }));
    } else {
      bar.appendChild(smallBtn('↑', '上移（更早发送）', 'ic', function () { taskMove(row.id, -1); }));
      bar.appendChild(smallBtn('↓', '下移（更晚发送）', 'ic', function () { taskMove(row.id, 1); }));
      bar.appendChild(smallBtn('复制到输入框', '把内容填进输入框再改一改', '', function () {
        fillInput(row.text);
      }));
      bar.appendChild(smallBtn('删改后重发', '取出这条并撤回', '', function () {
        fillInput(row.text);
        taskRemove(row);
      }));
    }
    body.appendChild(bar);
    return body;
  }


  function taskRemove(row) {
    if (row.kind === 'once') {
      vscode.postMessage({ type: 'taskAction', id: row.id, action: 'delete' });
      return;
    }
    for (var i = 0; i < queue.length; i++) {
      if ('q:' + queue[i].id === row.id) { queue.splice(i, 1); break; }
    }
    renderTasks();
  }

  /* 上移/下移走统一的 taskReorder：宿主按完整 id 序列重排，前端只管把
   * 相邻两条换个位置交上去。 */
  function taskMove(id, delta) {
    var ids = taskRows.map(function (r) { return r.id; });
    var i = ids.indexOf(id);
    var to = i + delta;
    if (i < 0 || to < 0 || to >= ids.length) { return; }
    ids.splice(to, 0, ids.splice(i, 1)[0]);
    vscode.postMessage({ type: 'taskReorder', ids: ids });
  }

  function taskReorderByIds(ids) {
    taskOrderOverride = ids.slice();
    /* 本地先按新顺序重排，手感立刻跟上；宿主落库后会回推权威顺序。 */
    var pos = {};
    ids.forEach(function (id, i) { pos[id] = i + 1; });
    schedJobs.forEach(function (j) { if (pos['s:' + j.id]) { j.seq = pos['s:' + j.id]; } });
    queue.forEach(function (q) { if (pos['q:' + q.id]) { q.seq = pos['q:' + q.id]; } });
    renderTasks();
    vscode.postMessage({ type: 'taskReorder', ids: ids });
  }

  /* 拖动：整行是拖源，落到另一行的上半/下半决定插到前面还是后面。
   * 只用原生 HTML5 drag，老 Electron 完全支持，不需要鼠标位置计算。 */
  function bindTaskDrag(el, row) {
    el.addEventListener('dragstart', function (e) {
      taskDragId = row.id;
      el.classList && el.classList.add('dragging');
      if (e.dataTransfer) {
        e.dataTransfer.effectAllowed = 'move';
        try { e.dataTransfer.setData('text/plain', row.id); } catch (_) { /* 老 webview 可能拒绝 */ }
      }
    });
    el.addEventListener('dragover', function (e) {
      if (!taskDragId || taskDragId === row.id) { return; }
      if (e.preventDefault) { e.preventDefault(); }
      if (e.dataTransfer) { e.dataTransfer.dropEffect = 'move'; }
      if (taskDragOverId !== row.id) {
        taskDragOverId = row.id;
        markDropTarget(taskItemsEl, row.id);
      }
    });
    el.addEventListener('dragleave', function () {
      if (taskDragOverId === row.id) { taskDragOverId = ''; }
      el.classList && el.classList.remove('drop-into');
    });
    el.addEventListener('drop', function (e) {
      if (e.preventDefault) { e.preventDefault(); }
      el.classList && el.classList.remove('drop-into');
      var fromId = taskDragId;
      taskDragId = '';
      taskDragOverId = '';
      if (!fromId || fromId === row.id) { return; }
      var ids = taskRows.map(function (r) { return r.id; });
      var from = ids.indexOf(fromId);
      var to = ids.indexOf(row.id);
      if (from < 0 || to < 0) { return; }
      ids.splice(from, 1);
      ids.splice(to, 0, fromId);
      taskReorderByIds(ids);
    });
    el.addEventListener('dragend', function () {
      taskDragId = '';
      taskDragOverId = '';
      el.classList && el.classList.remove('dragging');
      markDropTarget(taskItemsEl, '');
    });
  }

  function markDropTarget(container, id) {
    if (!container) { return; }
    for (var i = 0; i < container.children.length; i++) {
      var child = container.children[i];
      var on = child.getAttribute('data-id') === id;
      if (child.classList) {
        if (on) { child.classList.add('drop-into'); } else { child.classList.remove('drop-into'); }
      }
    }
  }

  function renderTasks() {
    if (!taskEl) { return; }
    taskRows = buildTaskRows();
    /* 拖动/插入类操作后宿主会回推一份新顺序；此时用宿主顺序覆盖本地 seq，
     * 否则下一次重绘又会按旧 seq 排回去（看起来像拖动没生效）。 */
    if (taskOrderOverride && taskOrderOverride.length) {
      var pos = {};
      taskOrderOverride.forEach(function (id, i) { pos[id] = i + 1; });
      taskRows.forEach(function (r) { if (pos[r.id]) { r.seq = pos[r.id]; } });
      taskRows.sort(function (a, b) { return a.seq - b.seq; });
      schedJobs.forEach(function (j) { if (pos['s:' + j.id]) { j.seq = pos['s:' + j.id]; } });
      queue.forEach(function (q) { if (pos['q:' + q.id]) { q.seq = pos['q:' + q.id]; } });
      taskOrderOverride = null;
    }
    taskEl.hidden = taskRows.length === 0 && !queuePaused;
    if (taskEl.hidden) { stopTaskTick(); return; }
    paintTaskCounts();
    taskItemsEl.innerHTML = '';
    taskRows.forEach(function (row, i) {
      var el = buildTaskRow(row, i);
      bindTaskDrag(el, row);
      taskItemsEl.appendChild(el);
    });
    startTaskTick();
  }

  function paintTaskClocks() {
    if (!taskRows.length) { return; }
    var now = Date.now();
    var changed = false;
    var justDue = false;
    taskRows.forEach(function (row) {
      if (row.kind !== 'once' || !row.at) { return; }
      var g = gapText(row.at, now);
      /* v1.15.8：跨过"到点"这一刻要重排一次——它得从清单底部跳到最前，
       * 只改文字是不够的（位置不变，用户看不出它已经该跑了）。 */
      if (!row.due && row.at <= now) { justDue = true; row.due = true; }
      if (g === row.gap) { return; }
      row.gap = g;
      changed = true;
      if (row._gapEl) { row._gapEl.textContent = g; }
    });
    /* 清单头部的「下一条」也带倒计时：它由 paintTaskCounts 拼出来，
     * 只在倒计时真的变了才重算一次，避免每秒都动 DOM。 */
    if (changed && taskCountEl) { paintTaskCounts(); }
    /* 到点却还没被执行（页面在后台被节流）：节流 5 秒向宿主确认一次。
     * 这一步必须排在重排之前——重排只是换个显示位置，真正让它跑起来的是
     * 宿主的 scheduleRefresh。之前先 return 会把这条确认吞掉，任务就停在
     * 面板上一直显示「已到期」却始终不动。 */
    var due = taskRows.some(function (r) { return r.kind === 'once' && r.at && !r.disabled && r.at <= now; });
    if (due && now - taskTickAt >= 5000) {
      taskTickAt = now;
      vscode.postMessage({ type: 'scheduleRefresh' });
    }
    /* 跨过到点这一刻：重排一次，让它从清单底部跳到最前。
     * 只改文字是不够的（位置不变，用户看不出它已经该跑了）。 */
    if (justDue) {
      /* renderTasks 会用 buildTaskRows 重建行，那边的 gap 是按它自己取的时间
       * 算的；这里先把自己算出的「已到期」写回数据，重建后才不会又跳回
       * 「还有 3 秒」。 */
      renderTasks();
    }
  }

  function stopTaskTick() {
    if (taskTickTimer) { clearInterval(taskTickTimer); taskTickTimer = 0; }
  }

  /* v1.15.2：没有任务、或页面被切到后台时，这个 1 秒计时器不该继续跑。
   * 老机器上常开面板时它是唯一常驻的唤醒源，很便宜但没必要——后台的
   * 倒计时反正看不见，回到前台会立刻对齐一次。 */
  function pageVisible() {
    return typeof document === 'undefined' || document.hidden !== true;
  }

  function startTaskTick() {
    if (!taskRows.length || !pageVisible()) { stopTaskTick(); return; }
    if (taskTickTimer) { return; }
    taskTickTimer = setInterval(paintTaskClocks, 1000);
  }

  if (taskPauseBtn) {
    taskPauseBtn.addEventListener('click', function () {
      queuePaused = !queuePaused;
      userPaused = queuePaused;
      renderTasks();
      if (!queuePaused) {
        timeoutStreak = 0;
        pumpQueue();
        phaseText.textContent = '队列已继续';
      } else {
        phaseText.textContent = '队列已暂停：待发送的消息挂起，点「继续队列」恢复';
      }
      phaseText.className = 'ptext';
    });
  }
  /* 撤回条目（v1.10）：本轮 Agent 真实写入了文件时，在回复下方给一行
   * 「↩ 撤回本轮改动」，点一下恢复原内容/删除新建文件。快照在宿主内存里
   * 只保留最近几轮，重启后点击会得到「快照已失效」提示。 */
  function addSnapshotRow(id, files) {
    if (!id || !files.length) { return; }
    var names = [];
    for (var i = 0; i < files.length && i < 6; i++) { names.push(String(files[i] || '')); }
    if (files.length > 6) { names.push('等 ' + files.length + ' 个文件'); }
    var el = document.createElement('div');
    el.className = 'msg snapshot';
    var btn = document.createElement('button');
    btn.className = 'snap-undo';
    btn.type = 'button';
    btn.setAttribute('data-id', id);
    btn.textContent = '↩ 撤回本轮改动（' + files.length + ' 个文件）';
    btn.title = '恢复这一轮写入前的文件内容；本轮新建的文件会被删除。\n' + names.join('\n');
    el.appendChild(btn);
    var label = document.createElement('span');
    label.className = 'snap-files';
    label.textContent = names.join('、');
    el.appendChild(label);
    messagesEl.appendChild(el);
    scrollDown();
  }

  /* Completion check card. The host sends a verdict built from this round's
   * real tool calls, so the user can tell "真的做了" from "只是说做了". */
  function addCheck(msg) {
    var lvl = msg.level === 'fail' ? 'fail' : (msg.level === 'warn' ? 'warn' : 'ok');
    var el = document.createElement('div');
    el.className = 'msg check chk-' + lvl;

    var head = document.createElement('div');
    head.className = 'check-head';
    var tag = document.createElement('span');
    tag.className = 'check-tag chk-tag-' + lvl;
    tag.textContent = lvl === 'ok' ? '[完成自检]' : (lvl === 'warn' ? '[自检提醒]' : '[自检未通过]');
    head.appendChild(tag);
    var title = document.createElement('span');
    title.className = 'check-title';
    title.textContent = msg.title || '';
    head.appendChild(title);
    el.appendChild(head);

    if (msg.text) {
      var body = document.createElement('div');
      body.className = 'check-text';
      body.textContent = msg.text;
      el.appendChild(body);
    }

    var lines = Array.isArray(msg.evidence) ? msg.evidence : [];
    if (lines.length) {
      var ul = document.createElement('div');
      ul.className = 'check-evidence';
      lines.forEach(function (line) {
        var li = document.createElement('div');
        li.className = 'check-line';
        li.textContent = line;
        ul.appendChild(li);
      });
      el.appendChild(ul);
    }

    messagesEl.appendChild(el);
    scrollDown();
    return el;
  }

  function setBusy(value) {
    busy = value;
    // Deliberately keep Send enabled while busy: new input goes to the queue.
    sendBtn.disabled = false;
    stopBtn.disabled = !value;
    /* 按钮始终写「Send」。忙碌时点它其实是排到这一轮之后，但把按钮改名成
     * 「排队」会让人以为功能变了、找不到发送键；用悬停提示说明就够了。 */
    sendBtn.textContent = 'Send';
    sendBtn.title = value
      ? '正在回复：点击会排到这一轮结束之后发送'
      : '发送（Ctrl+Enter）';
  }

  function fmt(sec) {
    if (sec < 60) { return sec.toFixed(1) + ' s'; }
    return Math.floor(sec / 60) + ' m ' + (sec % 60).toFixed(0) + ' s';
  }

  function renderTimer() {
    if (!timerId) { return; }
    var sec = (Date.now() - startedAt) / 1000;
    timerEl.textContent = '已用时 ' + fmt(sec) + (chars ? ' · ' + chars + ' 字' : '');
  }

  function startTimer(ts) {
    if (timerId) { clearInterval(timerId); }
    startedAt = ts || Date.now();
    chars = 0;
    timerId = setInterval(renderTimer, 200);
    progressEl.hidden = false;
    phaseDot.className = 'pdot active';
    timerEl.textContent = '';
    renderTimer();
  }

  function stopTimer(elapsedMs) {
    if (timerId) { clearInterval(timerId); timerId = null; }
    var ms = typeof elapsedMs === 'number' ? elapsedMs : (Date.now() - startedAt);
    timerEl.textContent = '用时 ' + fmt(ms / 1000);
    progressEl.hidden = true;
    phaseDot.className = 'pdot';
  }

  function resetSegs() {
    segThoughtEl = null;
    segThoughtLabel = null;
    segThoughtBody = null;
    segThoughtRaw = '';
    pendingTool = null;
  }

  /* 思考块遇到新事件（正文 / 工具调用）就收口：后面的思考属于下一轮。 */
  function closeThoughtSeg() {
    segThoughtEl = null;
    segThoughtLabel = null;
    segThoughtBody = null;
    segThoughtRaw = '';
  }

  function addThoughtSeg(text) {
    if (!segThoughtEl) {
      segThoughtEl = document.createElement('div');
      segThoughtEl.className = 'msg seg seg-thought';
      var head = document.createElement('button');
      head.type = 'button';
      head.className = 'seg-toggle';
      head.setAttribute('aria-expanded', 'false');
      head.title = '点开/收起思考过程';
      var glyph = document.createElement('span');
      glyph.className = 'seg-glyph';
      glyph.setAttribute('aria-hidden', 'true');
      glyph.textContent = '▸';
      head.appendChild(glyph);
      segThoughtLabel = document.createElement('span');
      segThoughtLabel.className = 'seg-label';
      segThoughtLabel.textContent = '思考过程 (0 字)';
      head.appendChild(segThoughtLabel);
      segThoughtEl.appendChild(head);
      segThoughtBody = document.createElement('pre');
      segThoughtBody.className = 'seg-body';
      segThoughtBody.hidden = true;
      segThoughtEl.appendChild(segThoughtBody);
      segThoughtRaw = '';
      messagesEl.appendChild(segThoughtEl);
    }
    segThoughtRaw += String(text || '');
    segThoughtBody.textContent = segThoughtRaw;
    segThoughtLabel.textContent = '思考过程 (' + segThoughtRaw.length + ' 字)';
    scrollDown();
  }

  /* 工具调用段：一行标题（✎ 动作：对象 · 状态），展开看参数与结果。 */
  function toolArgsOf(text) {
    var m = /^tool -> (\S+)\s*([\s\S]*)$/.exec(String(text || ''));
    if (m) { return { name: m[1], argsRaw: m[2] }; }
    return { name: '', argsRaw: String(text || '') };
  }

  function shortOf(s, n) {
    s = String(s || '');
    return s.length > n ? s.slice(0, n) + '…' : s;
  }

  function friendlyTool(name, argsRaw) {
    var args = {};
    try { args = JSON.parse(argsRaw) || {}; } catch (e) { /* 截断的 JSON 解不了，就走默认 */ }
    var p = String(args.path || args.dir || args.task || args.command || '');
    switch (name) {
      case 'readFile': return '查看文件' + (p ? '：' + shortOf(p, 60) : '');
      case 'importFile': return '导入文件' + (p ? '：' + shortOf(p, 60) : '');
      case 'listFiles': return '列出目录' + (p ? '：' + shortOf(p, 60) : '');
      case 'getActiveFile': return '读取当前打开的文件';
      case 'insertText': return '插入文本' + (p ? '：' + shortOf(p, 60) : '');
      case 'saveText': return '修改文件' + (p ? '：' + shortOf(p, 60) : '');
      case 'createFile': return '新建文件' + (p ? '：' + shortOf(p, 60) : '');
      case 'runCommand': return '运行命令' + (p ? '：' + shortOf(p, 70) : '');
      case 'runSubtask': return '子任务' + (p ? '：' + shortOf(p, 40) : '');
      default: return name ? '调用 ' + name : '调用工具';
    }
  }

  function fmtSegDur(ms) {
    var sec = ms / 1000;
    if (sec < 60) { return sec.toFixed(1) + ' s'; }
    return Math.floor(sec / 60) + ' m ' + Math.round(sec % 60) + ' s';
  }

  function addToolCallSeg(msg) {
    closeThoughtSeg();
    var parsed = toolArgsOf(msg.text);
    var title = friendlyTool(parsed.name, parsed.argsRaw);
    var el = document.createElement('div');
    el.className = 'msg seg seg-tool running';
    var head = document.createElement('button');
    head.type = 'button';
    head.className = 'seg-toggle';
    head.setAttribute('aria-expanded', 'false');
    head.title = '点开查看调用参数与结果';
    var glyph = document.createElement('span');
    glyph.className = 'seg-glyph';
    glyph.setAttribute('aria-hidden', 'true');
    glyph.textContent = '▸';
    head.appendChild(glyph);
    var label = document.createElement('span');
    label.className = 'seg-label';
    label.textContent = '✎ ' + title + ' · 运行中…';
    head.appendChild(label);
    el.appendChild(head);
    var body = document.createElement('pre');
    body.className = 'seg-body';
    body.hidden = true;
    body.textContent = '参数：' + (parsed.argsRaw || '（无）');
    el.appendChild(body);
    messagesEl.appendChild(el);
    pendingTool = { el: el, head: head, label: label, body: body, title: title, argsRaw: parsed.argsRaw, startedAt: Date.now() };
    scrollDown();
  }

  function segBodyText(argsRaw, resultText) {
    return '参数：' + (argsRaw || '（无）') + (resultText ? '\n结果：' + resultText : '');
  }

  function finishToolSeg(msg) {
    if (!pendingTool) { return; }
    var p = pendingTool;
    pendingTool = null;
    p.label.textContent = '✎ ' + p.title + ' · ' + fmtSegDur(Date.now() - p.startedAt);
    p.el.className = 'msg seg seg-tool done';
    p.body.textContent = segBodyText(p.argsRaw, msg.text);
  }

  /* 失败 / 被拦截：把「运行中」那行就地变成红色问题行，并接上原有的重复折叠计数。 */
  function finishToolIssue(msg) {
    var notice = toolNotice(msg.text);
    var key = (msg.status || '') + '|' + (msg.text || '');
    var verdict = msg.status === 'blocked' ? '已拦截' : '失败';
    /* 和上一次失败一模一样：折叠进上一行，只加重复计数，不刷屏。
     * 这轮新开的「运行中」行也一并移除。 */
    if (lastToolEl && lastToolKey === key) {
      if (pendingTool && pendingTool.el.parentNode) {
        pendingTool.el.parentNode.removeChild(pendingTool.el);
      }
      pendingTool = null;
      lastToolRepeat += 1;
      if (lastToolBadge) { lastToolBadge.textContent = '（重复 ' + lastToolRepeat + ' 次）'; }
      scrollDown();
      return;
    }
    if (pendingTool) {
      var p = pendingTool;
      pendingTool = null;
      /* 失败原因直接写在标题行上，不用展开就能看到为什么没执行 */
      p.label.textContent = '✎ ' + p.title + ' · ' + verdict + '：' + (notice ? notice.label : '工具执行失败');
      p.el.className = 'msg seg seg-tool ' + (msg.status === 'blocked' ? 'tool-block' : 'tool-fail');
      p.el.title = msg.text || '';
      p.body.textContent = segBodyText(p.argsRaw, (notice && notice.detail ? notice.detail + '\n' : '') + (msg.text || ''));
      lastToolEl = p.el;
      lastToolKey = key;
      lastToolRepeat = 0;
      lastToolBadge = document.createElement('span');
      lastToolBadge.className = 'tool-repeat';
      p.head.appendChild(lastToolBadge);
      scrollDown();
      return;
    }
    addToolIssue(msg.text || '', msg.status);
  }

  /* 一轮结束时如果工具结果没等到（出错 / 用户停止），别把「运行中…」留在屏上。 */
  function abandonPendingTool(word) {
    if (!pendingTool) { return; }
    var p = pendingTool;
    pendingTool = null;
    p.label.textContent = '✎ ' + p.title + ' · ' + (word || '已中断');
    p.el.className = 'msg seg seg-tool failed';
    scrollDown();
  }

  function qbtn(label, handler, title) {
    var b = document.createElement('button');
    b.className = 'qbtn';
    b.type = 'button';
    b.textContent = label;
    /* 图标按钮（✎ ✕ ↑ ↓）没有文字，悬停提示与无障碍名必须补上语义。 */
    if (title) { b.title = title; b.setAttribute('aria-label', title); }
    if (handler) { b.addEventListener('click', handler); }
    return b;
  }

  /* 附件标签只显示文件名：完整路径放在悬停提示里。长路径会把 chip 挤到
   * 省略号，反而看不到到底是哪个文件，所以正文用 basename。 */
  function baseName(p) {
    var s = String(p == null ? '' : p);
    var i = Math.max(s.lastIndexOf('/'), s.lastIndexOf('\\'));
    return (i >= 0 && i < s.length - 1) ? s.slice(i + 1) : s;
  }

  function attachMeta(item) {
    var bits = [];
    if (item.kind) { bits.push(item.kind); }
    if (item.chars) { bits.push(item.chars + ' 字符'); }
    if (item.truncated) { bits.push('已截断'); }
    return bits.join(' · ');
  }

  /* ---- 会话列表与屏幕切换 ---- */

  /* 相对时间：列表里只需要"多久以前"，精确到分钟就够，省宽度。 */
  function relTime(ts) {
    var t = Number(ts) || 0;
    if (!t) { return ''; }
    var diff = Date.now() - t;
    if (diff < 60000) { return '刚刚'; }
    if (diff < 3600000) { return Math.floor(diff / 60000) + ' 分钟前'; }
    if (diff < 86400000) { return Math.floor(diff / 3600000) + ' 小时前'; }
    if (diff < 172800000) { return '昨天'; }
    return Math.floor(diff / 86400000) + ' 天前';
  }

  function openSessionMenu() {
    if (!sessionMenu || !sessionBtn) { return; }
    sessionMenu.hidden = false;
    sessionBtn.classList.add('open');
    sessionBtn.setAttribute('aria-expanded', 'true');
  }

  function closeSessionMenu() {
    if (!sessionMenu || !sessionBtn) { return; }
    sessionMenu.hidden = true;
    sessionBtn.classList.remove('open');
    sessionBtn.setAttribute('aria-expanded', 'false');
  }

  /* v1.20.0：把"几个后台会话已跑完"画到切换按钮上。
   *
   * 为什么要有：用户正在 B 会话里干活，A 会话在后台跑完了 —— 如果只在
   * 菜单里标个点，用户不点开就永远不知道。所以提示必须出现在**按钮本身**，
   * 那是他视线扫过的地方。
   *
   * items 用于拼 tooltip：点名是哪些会话完成了，比"有 2 个完成"更有用。 */
  function updateSessionBadge(doneCount, items) {
    if (!sessionBtn) { return; }
    if (!sessionBadge) {
      /* 老快照里没有这个节点（面板是拆开加载的），补一个。 */
      sessionBadge = document.createElement('span');
      sessionBadge.id = 'sessionBadge';
      sessionBadge.className = 'sess-badge';
      sessionBadge.hidden = true;
      sessionBtn.appendChild(sessionBadge);
    }
    if (!doneCount) {
      sessionBadge.hidden = true;
      sessionBadge.textContent = '';
      sessionBtn.classList.remove('has-done');
      return;
    }
    var names = (items || []).filter(function (s) {
      return s.unreadDone === true && s.id !== activeSessionId;
    }).map(function (s) { return s.title || '新对话'; });

    sessionBadge.textContent = doneCount > 9 ? '9+' : String(doneCount);
    sessionBadge.hidden = false;
    sessionBtn.classList.add('has-done');
    sessionBtn.title = '切换 / 新建 / 删除对话（共 ' + (items || []).length + ' 个）' +
      '\n有 ' + doneCount + ' 个对话已完成，你还没看：\n· ' + names.join('\n· ');
  }

  function renderSessionList(items, activeId) {
    sessionItems = items || [];
    /* 对话被删掉后，它对应的屏幕快照也别留着了。 */
    var alive = {};
    sessionItems.forEach(function (s) { alive[s.id] = 1; });
    Object.keys(snapshots).forEach(function (k) {
      if (!alive[k] && k !== activeSessionId) { delete snapshots[k]; }
    });
    if (sessionBtn) {
      sessionBtn.title = '切换 / 新建 / 删除对话（共 ' + sessionItems.length + ' 个）';
    }
    /* v1.20.0：后台会话跑完时，在**切换按钮**上直接给提示 —— 用户正看着
     * 当前对话，不点开菜单就看到"那边有结果了"。这是这次要求的重点。
     *
     * 数一下有几个未读完成的会话：
     *   · 0 个 → 不显示标记；
     *   · 1 个及以上 → 按钮右上角一个红点，带数字。
     * 不只标点不标数：同时跑两三个会话时，"有 2 个完成了"比"有个红的"
     * 有用得多。 */
    var doneCount = sessionItems.filter(function (s) {
      return s.unreadDone === true && s.id !== activeId;
    }).length;
    updateSessionBadge(doneCount, sessionItems);
    if (!sessionMenu) { return; }
    sessionMenu.textContent = '';

    /* 新建放在列表最上面：+ 不再是 composer 里的独立按钮，省一行宽度。 */
    var addRow = document.createElement('button');
    addRow.type = 'button';
    addRow.className = 'sess-item sess-new';
    addRow.title = '开一个空对话；当前对话保留在列表里';
    var addMark = document.createElement('span');
    addMark.className = 's-mark';
    addMark.setAttribute('aria-hidden', 'true');
    addMark.textContent = '＋';
    var addTitle = document.createElement('span');
    addTitle.className = 's-title';
    addTitle.textContent = '新对话';
    addRow.appendChild(addMark);
    addRow.appendChild(addTitle);
    addRow.addEventListener('click', function () {
      closeSessionMenu();
      vscode.postMessage({ type: 'newSession' });
    });
    sessionMenu.appendChild(addRow);

    var sep = document.createElement('div');
    sep.className = 'sess-sep';
    sessionMenu.appendChild(sep);

    sessionItems.forEach(function (s) {
      var isActive = s.id === activeId;
      var row = document.createElement('div');
      /* v1.20.0：完成未读的会话整行高亮 —— 只靠一个小小的"完成"字，
       * 在长列表里容易被略过。 */
      var cls = isActive ? 'sess-row active' : 'sess-row';
      if (s.unreadDone === true && !isActive) { cls += ' has-done'; }
      row.className = cls;

      var item = document.createElement('button');
      item.type = 'button';
      item.className = 'sess-item';
      item.setAttribute('role', 'option');
      item.setAttribute('aria-selected', isActive ? 'true' : 'false');
      item.title = (s.title || '新对话') + '（' + (s.count || 0) + ' 条消息' +
        (s.updatedAt ? ' · ' + relTime(s.updatedAt) : '') + '）';

      var mark = document.createElement('span');
      mark.className = 's-mark';
      mark.setAttribute('aria-hidden', 'true');
      mark.textContent = isActive ? '✓' : '';

      var title = document.createElement('span');
      title.className = 's-title';
      title.textContent = s.title || '新对话';

      var meta = document.createElement('span');
      meta.className = 's-meta';
      /* v1.18.0：正在跑的会话标出来。用户切走后还能知道"那个还在跑"，
       * 否则会以为它被中断了。 */
      if (s.running) {
        var runDot = document.createElement('span');
        runDot.className = 's-running';
        runDot.textContent = '●';
        runDot.title = '这个对话正在运行';
        meta.appendChild(runDot);
      }
      /* v1.20.0：后台跑完还没看的，给一个明确的"完成"标记 ——
       * 和"正在运行"的脉动点是两种状态，不能混用同一个符号：
       * 用户看到 ● 会以为还在跑。 */
      if (s.unreadDone === true && !isActive) {
        var doneTag = document.createElement('span');
        doneTag.className = 's-done';
        doneTag.textContent = '完成';
        doneTag.title = '这个对话刚刚跑完，你还没看过';
        meta.appendChild(doneTag);
      }
      meta.appendChild(document.createTextNode(relTime(s.updatedAt)));

      item.appendChild(mark);
      item.appendChild(title);
      item.appendChild(meta);
      item.addEventListener('click', function () {
        closeSessionMenu();
        vscode.postMessage({ type: 'switchSession', id: s.id });
      });

      /* v1.24.3：改名按钮。与删除并排，平时隐身、悬停/聚焦才出现，
       * 名字已经能手动改，不再只能由首条消息自动命名。 */
      var ren = document.createElement('button');
      ren.type = 'button';
      ren.className = 'sess-ren';
      ren.title = '改名这个对话';
      ren.setAttribute('aria-label', '改名对话：' + (s.title || '新对话'));
      ren.textContent = '✎';
      ren.addEventListener('click', function (e) {
        e.stopPropagation();   // 别触发切换
        vscode.postMessage({ type: 'renameSession', id: s.id });
      });

      var del = document.createElement('button');
      del.type = 'button';
      del.className = 'sess-del';
      del.title = '删除这个对话（不可恢复）';
      del.setAttribute('aria-label', '删除对话：' + (s.title || '新对话'));
      del.textContent = '×';
      del.addEventListener('click', function (e) {
        e.stopPropagation();   // 别触发切换
        vscode.postMessage({ type: 'deleteSession', id: s.id });
      });

      row.appendChild(item);
      row.appendChild(ren);
      row.appendChild(del);
      sessionMenu.appendChild(row);
    });
  }

  function switchScreen(id, count, silent) {
    var prev = activeSessionId;
    activeSessionId = id || '';
    if (prev === activeSessionId) { return; }
    if (prev) { snapshots[prev] = messagesEl.innerHTML || ''; }
    /* v1.24.3：把上一屏的待发队列连同暂停/超时计数存回它自己的会话，
     * 再载入目标会话那份 —— 排队需求跟着对话走，切回来还在、不串台。 */
    saveQueueSlots(prev);
    loadQueueSlots(activeSessionId);
    var snap = snapshots[activeSessionId];
    messagesEl.textContent = '';
    if (snap) {
      messagesEl.innerHTML = snap;
    } else if (count > 0 && !silent) {
      // 重启后只剩模型上下文，屏幕内容没有快照：说清楚，别让人以为历史丢了。
      addMessage('notice', '已切到这个对话：' + count + ' 条上下文仍在（旧消息不重绘）。');
    }
    currentBubble = null;
    currentRaw = '';
    hadError = false;
    lastCheck = null;
    resetToolDedupe();
    resetSegs();
    attachments = [];
    renderAttachments();
    /* v1.24.3：不再 queue = [] —— 上面 loadQueueSlots 已载入本会话的队列。
     * userPaused 也跟着走：每个会话记住自己有没有被用户手动暂停。 */
    renderTasks();
    /* 换会话就是换了一屏内容：看到最新一条并恢复跟随，别沿用上一屏
     * 「停在中间」的滚动位置。 */
    scrollDownForce();
  }

  function renderAttachments() {
    if (!attachEl) { return; }
    attachEl.hidden = attachments.length === 0;
    attachEl.textContent = '';
    if (!attachments.length) { return; }

    var head = document.createElement('span');
    head.className = 'attach-head';
    head.textContent = '已导入 (' + attachments.length + ')';
    attachEl.appendChild(head);

    attachments.forEach(function (item) {
      var meta = attachMeta(item);
      var chip = document.createElement('span');
      chip.className = 'achip';
      chip.title = item.name + (meta ? ' · ' + meta : '') + '｜点 × 移除';

      var name = document.createElement('span');
      name.className = 'achip-name';
      name.textContent = baseName(item.name);
      chip.appendChild(name);

      if (meta) {
        var metaEl = document.createElement('span');
        metaEl.className = 'achip-meta';
        metaEl.textContent = meta;
        chip.appendChild(metaEl);
      }

      var x = document.createElement('button');
      x.className = 'achip-x';
      x.type = 'button';
      x.textContent = '×';
      x.title = '移除这份文件（下一轮起模型不再看到它）';
      x.addEventListener('click', function () {
        vscode.postMessage({ type: 'removeAttachment', id: item.id });
      });
      chip.appendChild(x);

      attachEl.appendChild(chip);
    });
  }

  /* Ids make the render idempotent: a reopened view can receive the full list
   * and a single item for the same import without showing it twice. */
  function upsertAttachment(item) {
    if (!item || !item.id) { return; }
    var i = -1;
    for (var k = 0; k < attachments.length; k++) {
      if (attachments[k].id === item.id) { i = k; break; }
    }
    if (i >= 0) { attachments[i] = item; } else { attachments.push(item); }
    renderAttachments();
  }

  /* 待发送队列已并入上面的任务清单：这里只保留「入队」这一个入口，
   * 渲染统一由 renderTasks 负责（队列项与定时任务同属一张清单）。 */
  function enqueue(text) {
    /* seq 让待发送与定时任务共用同一个刻度，但两者不在同一段区间里：
     *   待发送 1..N         —— 用户手填的，马上就发
     *   定时 NET_SEQ_BASE+  —— 未来的事，默认排在所有待发送之后（v1.15.0）
     * 所以这里只能取【待发送队列】的末尾 +1。以前取的是整张清单的末尾，
     * 只要有一个定时任务在清单里，新消息就会被编到它后面——定时任务反而
     * 跑到了待发送前面，正好与"定时默认排最后"相反。 */
    var tail = 0;
    queue.forEach(function (q) { if (Number(q.seq) > tail) { tail = Number(q.seq); } });
    /* 已到点、正在插队执行的条目不影响编号：它马上就会被移出清单。 */
    if (tail >= NET_SEQ_BASE) { tail = 0; }
    queue.push({ id: ++queueSeq, text: text, editing: false, seq: tail + 1 });
    renderTasks();
    phaseText.textContent = '已暂存 ' + queue.length + ' 条，当前回复完成后按顺序发送';
    phaseText.className = 'ptext';
  }

  function pumpQueue() {
    if (busy || queuePaused || !queue.length) { return; }
    /* v1.21.0：跳过被单独暂停的条目，但不把它从队列里删掉 ——
     * 用户点「继续」时它还在原位，顺序不变。
     * 一条都没有可发的就停下，等用户处理（全暂停时不该空转）。 */
    var idx = -1;
    for (var i = 0; i < queue.length; i++) {
      if (queue[i].paused !== true) { idx = i; break; }
    }
    if (idx === -1) { return; }
    var next = queue.splice(idx, 1)[0];
    renderTasks();
    dispatch(next.text);
  }

  function dispatch(text) {
    addMessage('user', text);
    currentBubble = null;
    currentRaw = '';
    hadError = false;
    lastErrorKind = '';
    /* v1.21.0：用户手动发出的消息不是托管模式，出错时仍按原逻辑暂停队列
     * （让人来决定要不要继续，比自动跳过错的东西更稳妥）。 */
    turnUnattended = false;
    lastCheck = null;
    resetToolDedupe();
    phaseText.textContent = '正在准备请求…';
    phaseText.className = 'ptext';
    phaseDot.className = 'pdot';
    /* 乐观进入忙碌：busy=true 要等模型真正发起请求才由宿主发来，
     * 中间这段（读 Key、建连接）Stop 一直是 disabled，点了发送却取消不了。
     * 这里先启用 Stop；若宿主拒绝（无 Key / 另一视图占用），error/done
     * 会把状态纠正回来。 */
    setBusy(true);
    vscode.postMessage({ type: 'send', text: text });
  }

  function send() {
    var text = inputEl.value.trim();
    if (!text) { return; }
    /* v1.15.8：先在【入队之前】清空输入框。原来是先清空再判断 busy，
     * 而 enqueue() 读的是 inputEl.value——于是忙的时候点发送，进队列的是
     * 空字符串：清单上多出一行空白，用户还会以为消息丢了。
     * 现在把读取和清空分开：text 已经拿在手里，清空只影响输入框。 */
    inputEl.value = '';
    if (busy) { enqueue(text); return; }
    dispatch(text);
  }

  sendBtn.addEventListener('click', send);
  stopBtn.addEventListener('click', function () {
    phaseText.textContent = '正在取消…';
    phaseText.className = 'ptext';
    /* 带上当前会话：多会话并行时，宿主要取消的是这一屏正在跑的那轮，
     * 不是"当前活跃会话"——用户可能刚切走，或另一个视图在跑。 */
    vscode.postMessage({ type: 'stop', sid: activeSessionId });
  });
  clearBtn.addEventListener('click', function () { vscode.postMessage({ type: 'clear' }); });
  /* 全局过程开关：只切 messages 容器的 class，运行中新产生的过程段也自动受控。
   * 每个折叠块自身的展开状态不动 —— 用户切回「显示过程」时看到的还是原样。 */
  if (processToggle) {
    processToggle.addEventListener('click', function () {
      processHidden = !processHidden;
      messagesEl.classList.toggle('hide-process', processHidden);
      processToggle.textContent = processHidden ? '显示过程' : '隐藏过程';
      processToggle.setAttribute('aria-pressed', processHidden ? 'true' : 'false');
      scrollDownForce();
    });
  }
  keyBtn.addEventListener('click', function () { vscode.postMessage({ type: 'setKey' }); });
  importBtn.addEventListener('click', function () { vscode.postMessage({ type: 'import' }); });
  exportBtn.addEventListener('click', function () { vscode.postMessage({ type: 'export' }); });
  settingsBtn.addEventListener('click', function () { vscode.postMessage({ type: 'settings' }); });
  endpointBtn.addEventListener('click', function () { vscode.postMessage({ type: 'endpoint' }); });
  keyState.addEventListener('click', function () {
    // 没配 key 时这个徽标就是唯一显眼的入口：直接弹设置框，而不是先诊断再让人去菜单找。
    vscode.postMessage({ type: keyPresent ? 'diagnose' : 'setKey' });
  });
  authorBtn.addEventListener('click', function () { vscode.postMessage({ type: 'about' }); });
  rulesBtn.addEventListener('click', function () { vscode.postMessage({ type: 'rules' }); });
  if (lessonsBtn) {
    lessonsBtn.addEventListener('click', function () { vscode.postMessage({ type: 'lessons' }); });
  }
  if (sessionLessonsBtn) {
    sessionLessonsBtn.addEventListener('click', function () {
      vscode.postMessage({ type: 'sessionLessons', sid: activeSessionId });
    });
  }
  if (profilesBtn) {
    profilesBtn.addEventListener('click', function () { vscode.postMessage({ type: 'profiles' }); });
  }
  if (schedBtn) {
    /* 定时发送：内容是输入框里现成的那段文字，时间由宿主弹选择器。
     * 输入框空着就直接提示，不要弹一个「定时什么」的空白窗口。 */
    schedBtn.addEventListener('click', function () {
      var text = inputEl.value.trim();
      if (!text) {
        phaseText.textContent = '先在输入框写好要定时执行的任务';
        phaseText.className = 'ptext awaiting';
        inputEl.focus();
        return;
      }
      vscode.postMessage({ type: 'scheduleDraft', text: text });
    });
  }
  if (memDetailHead) {
    memDetailHead.addEventListener('click', function () {
      memUserToggled = true;
      memExpanded = !memExpanded;
      renderMemoryDetail(lastMemory || { forgotten: [], compressed: [] });
    });
  }
  /* v1.19.0：点记忆条打开/关闭用量分解面板。
   * 键盘也要能用：记忆条是 tabindex=0 的进度条，回车/空格打开。 */
  if (memBar) {
    memBar.addEventListener('click', function () { toggleContextPanel(); });
    memBar.addEventListener('keydown', function (e) {
      if (e.key === 'Enter' || e.key === ' ') {
        e.preventDefault();
        toggleContextPanel();
      }
    });
  }
  if (ctxClose) {
    ctxClose.addEventListener('click', function () { toggleContextPanel(false); });
  }
  /* 页面被切到后台时浏览器会节流 setInterval，回来第一件事就是对一次时间，
   * 否则会先显示一个过期的「还有 3 秒」再跳。
   * 注意：老 Electron 上没有 document.hidden（undefined 恒假），写成
   * !document.hidden 的话每次 visibilitychange 都会白刷一次。 */
  document.addEventListener('visibilitychange', function () {
    if (document.hidden === true) {
      /* 切到后台：停掉倒计时，别让它在看不见的地方每秒醒一次。 */
      stopTaskTick();
      return;
    }
    /* 回到前台：先对齐一次时间（后台可能被节流很久），再按需重新起表。 */
    paintTaskClocks();
    startTaskTick();
  });
  /* ---- 权限 / 确认：合并后的两个下拉（v1.15.3）----
   * 点按钮在它下面展开一个小菜单，选项即最终状态（不是"切换"）：
   * 用户看到「只读 / 可写 / 先计划 / 计划只读」四项，点哪个就是哪个。
   * 菜单在面板内画，不走宿主 QuickPick——少一次往返，也不会把 VS Code
   * 的命令面板弹到屏幕中间遮住对话。 */
  function permMenuItem(label, hint, checked, onPick) {
    var b = document.createElement('button');
    b.type = 'button';
    b.className = 'perm-item' + (checked ? ' checked' : '');
    b.setAttribute('role', 'menuitemradio');
    b.setAttribute('aria-checked', checked ? 'true' : 'false');
    var t = document.createElement('span');
    t.className = 'perm-item-label';
    t.textContent = (checked ? '✓ ' : '') + label;
    b.appendChild(t);
    if (hint) {
      var h = document.createElement('span');
      h.className = 'perm-item-hint';
      h.textContent = hint;
      b.appendChild(h);
    }
    b.addEventListener('click', function (e) {
      e.stopPropagation();
      closePermMenus();
      onPick();
    });
    return b;
  }

  function closePermMenus() {
    if (permMenu) { permMenu.hidden = true; }
    if (confirmMenu) { confirmMenu.hidden = true; }
    if (flagPerm) { flagPerm.setAttribute('aria-expanded', 'false'); }
    if (flagConfirm) { flagConfirm.setAttribute('aria-expanded', 'false'); }
  }

  function openPermMenu() {
    if (!permMenu) { return; }
    var cur = !lastPerm.writeMode ? 'readonly'
      : lastPerm.planMode === 'readOnly' ? 'plan'
        : lastPerm.planMode === 'on' ? 'planOn'
          : 'write';
    permMenu.textContent = '';
    permMenu.appendChild(permMenuItem('只读', 'Agent 不能改文件', cur === 'readonly', function () {
      if (lastPerm.writeMode) { vscode.postMessage({ type: 'writeMode' }); }
      if (lastPerm.planMode !== 'off') { vscode.postMessage({ type: 'setPlanMode', mode: 'off' }); }
    }));
    permMenu.appendChild(permMenuItem('可写', '能直接改文件，写完才看结果', cur === 'write', function () {
      if (!lastPerm.writeMode) { vscode.postMessage({ type: 'writeMode' }); }
      if (lastPerm.planMode !== 'off') { vscode.postMessage({ type: 'setPlanMode', mode: 'off' }); }
    }));
    permMenu.appendChild(permMenuItem('先计划', '先出计划，写每处前先申请', cur === 'planOn', function () {
      if (!lastPerm.writeMode) { vscode.postMessage({ type: 'writeMode' }); }
      vscode.postMessage({ type: 'setPlanMode', mode: 'on' });
    }));
    permMenu.appendChild(permMenuItem('计划只读', '只调研出计划，本轮不写', cur === 'plan', function () {
      if (!lastPerm.writeMode) { vscode.postMessage({ type: 'writeMode' }); }
      vscode.postMessage({ type: 'setPlanMode', mode: 'readOnly' });
    }));
    permMenu.hidden = false;
    flagPerm.setAttribute('aria-expanded', 'true');
  }

  /* v1.15.3：写入确认已取消，这里只剩「命令前问我」。
   * 写入要不要逐次把关，交给「权限 → 先计划」——那才是"先看要改什么再放行"。 */
  function openConfirmMenu() {
    if (!confirmMenu) { return; }
    confirmMenu.textContent = '';
    confirmMenu.appendChild(permMenuItem(
      '命令前问我', lastPerm.shellConfirm ? '开' : '关', lastPerm.shellConfirm,
      function () { vscode.postMessage({ type: 'shellConfirm' }); }
    ));
    var note = document.createElement('div');
    note.className = 'perm-note';
    note.textContent = '写入不再单独确认：可写即已授权。要逐次把关请用「权限 → 先计划」。';
    confirmMenu.appendChild(note);
    confirmMenu.hidden = false;
    flagConfirm.setAttribute('aria-expanded', 'true');
  }

  if (flagPerm && permMenu) {
    flagPerm.addEventListener('click', function (e) {
      e.stopPropagation();
      var wasOpen = !permMenu.hidden;
      closePermMenus();
      if (!wasOpen) { openPermMenu(); }
    });
  }
  if (flagConfirm && confirmMenu) {
    flagConfirm.addEventListener('click', function (e) {
      e.stopPropagation();
      var wasOpen = !confirmMenu.hidden;
      closePermMenus();
      if (!wasOpen) { openConfirmMenu(); }
    });
  }
  document.addEventListener('click', function () { closePermMenus(); });
  document.addEventListener('keydown', function (e) {
    if (e.key === 'Escape') { closePermMenus(); }
  });
  if (flagSubtask) {
    flagSubtask.addEventListener('click', function () { vscode.postMessage({ type: 'subtaskMode' }); });
  }
  if (sessionBtn && sessionMenu) {
    sessionBtn.addEventListener('click', function (e) {
      e.stopPropagation();
      if (sessionMenu.hidden) { openSessionMenu(); } else { closeSessionMenu(); }
    });
    // 点面板任何其他位置、或按 Esc 都收起；点条目由条目自己处理（切换后收起）。
    document.addEventListener('click', function () { closeSessionMenu(); });
    document.addEventListener('keydown', function (e) {
      if (e.key === 'Escape' && !sessionMenu.hidden) {
        closeSessionMenu();
        sessionBtn.focus();
      }
    });
  }
  if (panelBtn) {
    panelBtn.addEventListener('click', function () { vscode.postMessage({ type: 'openPanel' }); });
  }

  // Dropdown menu: toggle on the kebab button, close on outside click / Escape,
  // and auto-close after any menu item is chosen.
  function setMenu(open) {
    if (!menuEl || !menuToggle) { return; }
    menuEl.hidden = !open;
    menuToggle.setAttribute('aria-expanded', open ? 'true' : 'false');
    menuToggle.classList.toggle('open', open);
  }
  if (menuToggle && menuEl) {
    menuToggle.addEventListener('click', function (e) {
      e.stopPropagation();
      setMenu(menuEl.hidden);
    });
    menuEl.addEventListener('click', function (e) {
      e.stopPropagation();
      if (e.target.closest('button')) { setMenu(false); }
    });
    document.addEventListener('click', function () { setMenu(false); });
    document.addEventListener('keydown', function (e) {
      if (e.key === 'Escape') { setMenu(false); }
    });
  }

  /* 过程段的展开/收起用事件委托绑在消息区上：会话切换是 innerHTML 快照还原，
   * 直接绑在块上的监听器会被还原冲掉，委托不会。 */
  messagesEl.addEventListener('click', function (e) {
    /* v1.20.3：代码块的复制按钮。同样走委托 —— 会话切换会整体替换
     * innerHTML，绑在按钮上的监听器会被冲掉。 */
    var copyBtn = e.target && e.target.closest ? e.target.closest('.code-copy') : null;
    if (copyBtn) {
      copyCodeBlock(copyBtn);
      return;
    }
    /* 撤回本轮改动按钮（v1.10）：消息区节点在会话切换时会被 innerHTML 快照
     * 整体替换，所以用事件委托，data-id 恢复后依然有效。 */
    var undo = e.target && e.target.closest ? e.target.closest('.snap-undo') : null;
    if (undo && undo.getAttribute('data-id')) {
      vscode.postMessage({ type: 'revertSnapshot', id: undo.getAttribute('data-id') });
      undo.disabled = true;
      undo.textContent = '已请求撤回…';
      return;
    }
    var t = e.target && e.target.closest ? e.target.closest('.seg-toggle') : null;
    if (!t) { return; }
    var seg = t.parentNode;
    var body = seg.querySelector ? seg.querySelector('.seg-body') : null;
    if (!body) {
      // 兜底：直接在子节点里找（也兼容极端环境没有 querySelector 的情况）
      for (var i = 0; i < seg.children.length; i++) {
        if (seg.children[i].className.indexOf('seg-body') !== -1) { body = seg.children[i]; break; }
      }
    }
    if (!body) { return; }
    var open = body.hidden;
    body.hidden = !open;
    var glyph = t.querySelector('.seg-glyph');
    if (glyph) { glyph.textContent = open ? '▾' : '▸'; }
    t.setAttribute('aria-expanded', open ? 'true' : 'false');
    /* 展开/收起改变内容高度，但多数浏览器不会为此发 scroll 事件；
     * 主动重算一次，否则展开中间一段后仍会被新消息拽到底部。 */
    stickyBottom = nearBottom();
  });

  /* v1.20.3：复制代码块内容。
   *
   * 文本从按钮所在容器里的 <code> 读 textContent —— DOM 里的文本已经是
   * 解码过的（&lt; 变回 <），不需要再处理 HTML 实体。
   *
   * 复制通道按可靠性排序：
   *   ① navigator.clipboard.writeText  —— 标准，但 webview 里可能被权限挡；
   *   ② document.execCommand('copy')   —— 老但稳，VS Code 1.70.2 基于的
   *      Chromium 98 一定支持，而且不要求用户手势之外的东西；
   *   ③ 选中代码并提示手动 Ctrl+C   —— 前两条都失败时的兜底，至少不让用户
   *      无从下手。
   * 之所以不直接用 ①，是因为内网/受限环境下剪贴板 API 常常不可用，
   * 而这个扩展的主要场景就是那种环境。 */
  function copyCodeBlock(btn) {
    var wrap = btn.parentNode;
    var codeEl = null;
    if (wrap) {
      var nodes = wrap.querySelectorAll ? wrap.querySelectorAll('code') : [];
      if (nodes && nodes.length) { codeEl = nodes[0]; }
      if (!codeEl && wrap.children) {
        /* 兜底：手动找 <pre><code>。 */
        for (var i = 0; i < wrap.children.length; i++) {
          var c = wrap.children[i];
          if (c.tagName === 'PRE' && c.children && c.children.length) {
            codeEl = c.children[0];
            break;
          }
        }
      }
    }
    var text = codeEl ? String(codeEl.textContent || '') : '';
    if (!text) { return; }

    function done(ok) {
      showCopyResult(btn, ok);
    }

    /* ② 优先用 execCommand：同步、无权限提示、老内核也支持。
     * 做法是临时塞一个 textarea，选中再复制，然后还原焦点。 */
    var ok = false;
    try {
      var ta = document.createElement('textarea');
      ta.value = text;
      /* 放到屏幕外，避免界面闪一下；不能 display:none（那样选不中）。 */
      ta.style.position = 'fixed';
      ta.style.top = '-2000px';
      ta.style.opacity = '0';
      document.body.appendChild(ta);
      ta.select();
      ok = document.execCommand('copy');
      document.body.removeChild(ta);
    } catch (err) { ok = false; }

    if (ok) { done(true); return; }

    /* ① 再试标准 API（异步）。 */
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(text).then(function () {
        done(true);
      }).catch(function () {
        fallbackSelect(codeEl, btn);
      });
      return;
    }
    fallbackSelect(codeEl, btn);
  }

  /* ③ 兜底：把代码选中，让用户自己 Ctrl+C。 */
  function fallbackSelect(codeEl, btn) {
    try {
      var range = document.createRange();
      range.selectNodeContents(codeEl);
      var sel = window.getSelection ? window.getSelection() : null;
      if (sel) {
        sel.removeAllRanges();
        sel.addRange(range);
      }
      showCopyResult(btn, false);
    } catch (err) {
      showCopyResult(btn, false);
    }
  }

  /* 按钮反馈：成功显示"已复制"，1.2 秒后复原。
   * 失败时提示去手动复制 —— 光变个红字用户不知道该干什么。 */
  function showCopyResult(btn, ok) {
    var old = btn.textContent;
    btn.textContent = ok ? '已复制' : '请按 Ctrl+C';
    btn.classList.add(ok ? 'copied' : 'copy-failed');
    if (btn._resetTimer) { clearTimeout(btn._resetTimer); }
    btn._resetTimer = setTimeout(function () {
      btn.textContent = old;
      btn.classList.remove('copied', 'copy-failed');
      btn._resetTimer = null;
    }, 1200);
  }

  /* ---- @ 文件引用弹出 ----
   * 输入框里打出 @（词首）即弹出工作区文件的模糊匹配列表；
   * 上下键选择、Enter/Tab 确认、Esc 关闭，点击条目同样可选。
   * 选中后以 "@相对路径" 插入，随消息原样发给模型。 */
  var mentionFiles = [];
  var mentionItems = [];
  var mentionSel = 0;
  var currentMention = null;
  var mentionEl = null;
  var mentionReady = false;   // 宿主是否回过文件清单
  var mentionError = '';      // 宿主读取失败时的原因
  var mentionTruncated = false; // 文件太多，只索引了一部分
  var mentionTotal = 0;       // 索引到的文件数（用于提示）
  var mentionAskedAt = 0;     // 上次请求时间，避免每次按键都重发

  function ensureMentionEl() {
    if (mentionEl) { return mentionEl; }
    mentionEl = document.createElement('div');
    mentionEl.id = 'mention';
    mentionEl.hidden = true;
    inputEl.parentNode.appendChild(mentionEl);
    return mentionEl;
  }

  function closeMention() {
    if (mentionEl) { mentionEl.hidden = true; }
    mentionItems = [];
  }

  /* @ 的触发边界：开头、空白、标点、任意中文之后都算（中文输入习惯里 @ 前
   * 常常不敲空格）；只要 @ 前面不是字母/数字/下划线/点/斜杠（避免把
   * name@example.com 这类邮箱当成引用），就触发。全角 ＠ 与半角 @ 都认。 */
  function mentionQueryFromInput() {
    var pos = inputEl.selectionStart;
    if (pos === null || pos === undefined) { return null; }
    var before = inputEl.value.slice(0, pos);
    var re = /(^|[^A-Za-z0-9_.\-/@＠])[@＠]([^\s@＠]*)$/;
    var m = before.match(re);
    if (!m) { return null; }
    return { start: pos - m[2].length - 1, query: m[2] };
  }

  function fuzzyScore(path, q) {
    if (!q) { return 1; }
    var p = path.toLowerCase();
    var qi = q.toLowerCase();
    /* 目录加一点点权重：输入 "src" 时 src/ 应该排在 src/app.js 之前，
     * 因为用户打前缀多半就是在挑那个目录。 */
    var dirBoost = path.slice(-1) === '/' ? 8 : 0;
    var idx = p.indexOf(qi);
    if (idx === 0) { return 100 - p.length / 1000 + dirBoost; }
    if (idx > 0) { return 60 - idx - p.length / 1000 + dirBoost; }
    var pi = 0;
    for (var k = 0; k < qi.length; k++) {
      pi = p.indexOf(qi.charAt(k), pi);
      if (pi === -1) { return -1; }
      pi++;
    }
    return 20 - qi.length + (path.slice(-1) === '/' ? 4 : 0);
  }

  function mentionHintText() {
    if (!mentionReady) { return '正在读取工作区文件…'; }
    if (mentionError) { return '文件清单读取失败：' + mentionError; }
    if (!mentionFiles.length) { return '工作区里没有可引用的文件或目录（先打开一个文件夹）'; }
    if (mentionTruncated) {
      return '没有匹配的文件或目录（已索引前 ' + mentionTotal + ' 项，可用更具体的片段再试）';
    }
    return '没有匹配的文件或目录（共 ' + mentionTotal + ' 项可引用）';
  }

  /* 清单是宿主自己遍历出来的，卡住/为空时给一个显式重试入口——
   * force 会跳过宿主那 60 秒缓存。 */
  function requestMentionFiles(force) {
    mentionAskedAt = Date.now();
    vscode.postMessage({ type: 'mentionQuery', force: !!force });
  }

  function renderMention() {
    ensureMentionEl();
    var q = currentMention ? currentMention.query : '';
    var scored = [];
    for (var i = 0; i < mentionFiles.length && scored.length < 200; i++) {
      var s = fuzzyScore(mentionFiles[i], q);
      if (s > 0) { scored.push({ path: mentionFiles[i], score: s }); }
    }
    scored.sort(function (a, b) { return b.score - a.score; });
    mentionItems = scored.slice(0, 8).map(function (x) { return x.path; });
    if (mentionSel >= mentionItems.length) { mentionSel = Math.max(mentionItems.length - 1, 0); }
    // 没有候选也要给出可见反馈：首个 @ 时列出「正在读取」，读不到/无匹配
    // 时说明原因，否则用户会以为 @ 功能坏了。
    mentionEl.hidden = false;
    while (mentionEl.firstChild) { mentionEl.removeChild(mentionEl.firstChild); }
    if (!mentionItems.length) {
      var hint = document.createElement('div');
      hint.className = 'mention-empty';
      hint.textContent = mentionHintText();
      mentionEl.appendChild(hint);
      var retry = document.createElement('div');
      retry.className = 'mention-retry';
      retry.textContent = mentionReady ? '重新读取工作区文件' : '取消';
      retry.addEventListener('mousedown', function (e) {
        e.preventDefault();
        if (!mentionReady) { closeMention(); return; }
        mentionReady = false;
        mentionError = '';
        requestMentionFiles(true);
        renderMention();
      });
      mentionEl.appendChild(retry);
      return;
    }
    mentionItems.forEach(function (p, idx) {
      /* v1.15.7：目录以 / 结尾。给一个明显的视觉区分，否则用户以为自己点了
       * 一个文件，实际引用的是整个目录——两者发给模型的东西完全不同。 */
      var isDir = p.slice(-1) === '/';
      var it = document.createElement('div');
      it.className = 'mention-item' + (isDir ? ' dir' : '') + (idx === mentionSel ? ' sel' : '');
      if (isDir) {
        var tag = document.createElement('span');
        tag.className = 'mention-tag';
        tag.textContent = '目录';
        var name = document.createElement('span');
        name.className = 'mention-path';
        name.textContent = p;
        it.appendChild(tag);
        it.appendChild(name);
      } else {
        it.textContent = p;
      }
      it.addEventListener('mousedown', function (e) { e.preventDefault(); applyMention(idx); });
      mentionEl.appendChild(it);
    });
    if (mentionTruncated) {
      var foot = document.createElement('div');
      foot.className = 'mention-empty';
      foot.textContent = '已索引前 ' + mentionTotal + ' 项（文件 + 目录，跳过 node_modules/.git）';
      mentionEl.appendChild(foot);
    }
  }

  function applyMention(idx) {
    if (!currentMention || !mentionItems[idx]) { closeMention(); currentMention = null; return; }
    var path = mentionItems[idx];
    var v = inputEl.value;
    var caret = inputEl.selectionStart;
    var before = v.slice(0, currentMention.start) + '@' + path + ' ';
    var after = v.slice(caret);
    inputEl.value = before + after;
    var next = before.length;
    inputEl.setSelectionRange(next, next);
    inputEl.focus();
    caretIntoView();
    currentMention = null;
    closeMention();
  }

  function handleMentionInput() {
    var q = mentionQueryFromInput();
    currentMention = q;
    if (!q) { closeMention(); return; }
    if (q.query === '') { mentionSel = 0; }
    ensureMentionEl();
    // 文件清单按需请求：第一次、上次失败（5 秒后重试）、或超过 60 秒
    // （期间可能新建了文件）
    var quickRetry = !!mentionError || !mentionFiles.length;
    /* 已就绪：清单为空/失败 5 秒后可再问，否则 60 秒（期间可能新建了文件）。
     * 未就绪：1.5 秒内不重复发，避免连续按键把宿主问爆。 */
    var due = mentionReady
      ? (Date.now() - mentionAskedAt > (quickRetry ? 5000 : 60000))
      : (Date.now() - mentionAskedAt > 1500);
    if (due) { requestMentionFiles(false); }
    renderMention();
  }

  inputEl.addEventListener('input', handleMentionInput);
  // 中文输入法下 @ 的半角/全角转换不一定触发 input，compositionend 和
  // keydown 各补一次，避免「打了 @ 却没有任何反应」。
  inputEl.addEventListener('compositionend', function () {
    setTimeout(handleMentionInput, 0);
  });

  inputEl.addEventListener('keydown', function (e) {
    if (e.key === '@' || e.key === '＠') {
      setTimeout(handleMentionInput, 0);
    }
    if (mentionEl && !mentionEl.hidden && mentionItems.length) {
      if (e.key === 'ArrowDown') {
        e.preventDefault();
        mentionSel = Math.min(mentionSel + 1, mentionItems.length - 1);
        renderMention();
        return;
      }
      if (e.key === 'ArrowUp') {
        e.preventDefault();
        mentionSel = Math.max(mentionSel - 1, 0);
        renderMention();
        return;
      }
      if (e.key === 'Enter' || e.key === 'Tab') {
        e.preventDefault();
        applyMention(mentionSel);
        return;
      }
      if (e.key === 'Escape') {
        e.preventDefault();
        closeMention();
        currentMention = null;
        return;
      }
    }
    if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
      e.preventDefault();
      send();
    }
  });

  inputEl.addEventListener('blur', function () {
    setTimeout(function () { closeMention(); }, 200);
  });

  /* 焦点/光标可见：JS 改写 textarea.value 后，光标虽有 selectionStart，但浏览器
   * 不会自动把 textarea 滚到那一行。粘贴长文时内容高度远大于可视高度，光标落在
   * 视口外——用户看到的就是「粘贴完光标不见了 / 输入框像卡住」。
   * 用隐藏镜像测出光标前的文本高度，再按需设置 scrollTop 把光标带回视野。
   * 测量失败（只读态/无布局）不影响输入本身。 */
  function caretIntoView() {
    try {
      var el = inputEl;
      var pos = el.selectionStart;
      if (pos === null || pos === undefined) { return; }
      if (!el.scrollHeight || el.scrollHeight <= el.clientHeight) { return; }
      var before = el.value.slice(0, pos);
      var mirror = document.createElement('div');
      var cs = window.getComputedStyle ? window.getComputedStyle(el) : null;
      var props = ['boxSizing', 'width', 'fontFamily', 'fontSize', 'fontWeight',
        'fontStyle', 'letterSpacing', 'lineHeight', 'paddingTop', 'paddingRight',
        'paddingBottom', 'paddingLeft', 'borderTopWidth', 'borderLeftWidth',
        'borderRightWidth', 'borderBottomWidth', 'whiteSpace', 'wordWrap',
        'wordBreak', 'tabSize'];
      for (var i = 0; i < props.length; i++) {
        var val = '';
        try { val = cs ? cs[props[i]] : (el.style ? el.style[props[i]] : ''); } catch (e) { val = ''; }
        if (val) { mirror.style[props[i]] = val; }
      }
      mirror.style.position = 'absolute';
      mirror.style.visibility = 'hidden';
      mirror.style.top = '0';
      mirror.style.left = '-9999px';
      mirror.style.height = 'auto';
      mirror.style.whiteSpace = 'pre-wrap';
      mirror.style.wordWrap = 'break-word';
      if (!mirror.style.width) { mirror.style.width = (el.clientWidth || 400) + 'px'; }
      mirror.textContent = before + '\u200b';
      document.body.appendChild(mirror);
      var caretY = mirror.offsetHeight || 0;
      document.body.removeChild(mirror);
      var lineH = parseFloat(cs ? cs.lineHeight : '0') || 18;
      var top = el.scrollTop || 0;
      var viewH = el.clientHeight || 0;
      if (caretY - lineH < top) {
        el.scrollTop = Math.max(0, caretY - lineH);
      } else if (caretY > top + viewH) {
        el.scrollTop = Math.max(0, caretY - viewH + lineH);
      }
    } catch (e) { /* 测量失败就保持原状，光标位置本身已设好 */ }
  }

  /* 把整段文字回填进输入框并把光标放到末尾、滚动到可见。任务清单的
   * 「复制到输入框」「删改后重发」共用，避免各处漏掉光标跟随。 */
  function fillInput(text) {
    inputEl.value = text || '';
    inputEl.focus();
    try { inputEl.setSelectionRange(inputEl.value.length, inputEl.value.length); } catch (e) { /* 忽略 */ }
    caretIntoView();
  }

  /* 在光标处插入文本（粘贴与拖拽共用）。 */
  function insertTextAtCaret(text) {
    var v = inputEl.value;
    var start = (inputEl.selectionStart === null || inputEl.selectionStart === undefined) ? v.length : inputEl.selectionStart;
    var end = (inputEl.selectionEnd === null || inputEl.selectionEnd === undefined) ? v.length : inputEl.selectionEnd;
    inputEl.value = v.slice(0, start) + text + v.slice(end);
    var pos = start + text.length;
    try { inputEl.setSelectionRange(pos, pos); } catch (err) { /* 只读态忽略 */ }
    inputEl.focus();
    caretIntoView();
    setTimeout(handleMentionInput, 0);
  }

  /* 粘贴兜底：VS Code webview 里 Ctrl+V 偶发异常——事件到了但默认插入失效，
   * 或事件被宿主工作台整个吞掉。两层接住且不会重复插入：
   * ① paste 事件到达时一律 preventDefault 并手动在光标处插入纯文本；
   * ② Ctrl+V 后 50ms 内没见到 paste 事件（被宿主吞掉），主动读系统剪贴板
   *    插入；读不到（无权限）就放弃，与旧行为一致，不会有副作用。 */
  var pasteSeenAt = 0;
  inputEl.addEventListener('paste', function (e) {
    pasteSeenAt = Date.now();

    /* v1.20.2：先取文本，再决定要不要当图片。
     *
     * 原来的顺序是先找 image 文件、有就直接发图并 return —— 这对"截图粘贴"
     * 是对的，但对 **Excel / Word / 网页表格** 是错的：从 Excel 复制一片
     * 单元格时，剪贴板里同时有三份数据：
     *     text/html  —— 表格结构
     *     text/plain —— 制表符分隔的纯文本  ← 我们真正想要的
     *     image/png  —— Excel 附带的"截图版"，给不支持富文本的程序用
     * 旧逻辑看到 image/png 就把前两份扔了，用户粘进来一张图，内容没法改、
     * 没法让模型逐行分析 —— 明显不是他想要的。
     *
     * 现在的判断：
     *   · 有非空文本 → 一律按文本插入，图片忽略；
     *   · 没有任何文本（纯截图/纯图片文件）→ 才走图片那条路。
     * 也就是说「要不要当图片」由"有没有文本"决定，而不是"有没有图片"。 */
    var text = '';
    try {
      text = (e.clipboardData || window.clipboardData).getData('text/plain') || '';
    } catch (err) { text = ''; }

    /* 例外：在资源管理器里复制"一个图片文件"时，剪贴板也会带一行文本，
     * 但那只是文件名（image.png）—— 把它当文本插进去是噪音，用户要的是图。
     * 判据很窄：整段文本就是一个图片文件名的形态（单行、有图片后缀、
     * 不含换行和制表符）。Excel 的表格复制带的是制表符/换行，走不到这里。 */
    var looksLikeImageName = /^\s*[^\r\n\t]{1,200}\.(png|jpe?g|gif|bmp|webp)\s*$/i.test(text);

    if (text && !looksLikeImageName) {
      if (e.preventDefault) { e.preventDefault(); }
      insertTextAtCaret(text);
      return;
    }

    /* 到这里说明没有可用文本：可能是截图，也可能是复制了一个图片文件。
     * 取出来交给宿主存成附件。 */
    var imgFiles = [];
    try {
      var items = (e.clipboardData && e.clipboardData.items) || [];
      for (var ii = 0; ii < items.length; ii++) {
        if (items[ii].kind === 'file' && /^image\//.test(items[ii].type || '')) {
          var f = items[ii].getAsFile();
          if (f) { imgFiles.push(f); }
        }
      }
    } catch (err) { /* 拿不到就当没有 */ }
    if (imgFiles.length) {
      if (e.preventDefault) { e.preventDefault(); }
      imgFiles.forEach(readPastedImage);
      return;
    }
    /* 既没文本也没图片：让浏览器按默认行为处理（例如粘贴普通文件路径）。 */
  });

  /* 把粘贴进来的 File 读成 base64 交给宿主。webview 里拿不到文件的真实路径
   * （安全限制），所以这里不走"路径"那条路，直接把数据递过去。 */
  function readPastedImage(file) {
    if (!file) { return; }
    if (file.size > 4 * 1024 * 1024) {
      hostMessageNotice('图片「' + (file.name || '粘贴的图片') + '」超过 4 MB，请先压缩再粘贴');
      return;
    }
    var reader = new FileReader();
    reader.onload = function () {
      var result = String(reader.result || '');
      var comma = result.indexOf(',');
      if (comma < 0) { return; }
      vscode.postMessage({
        type: 'pasteImage',
        name: file.name || ('粘贴-' + new Date().toISOString().slice(11, 19) + '.png'),
        mime: file.type || 'image/png',
        base64: result.slice(comma + 1)
      });
    };
    reader.onerror = function () {
      hostMessageNotice('读取粘贴的图片失败');
    };
    reader.readAsDataURL(file);
  }

  function hostMessageNotice(text) {
    if (phaseText) {
      phaseText.textContent = text;
      phaseText.className = 'ptext';
    }
  }
  inputEl.addEventListener('keydown', function (e) {
    if ((e.ctrlKey || e.metaKey) && String(e.key || '').toLowerCase() === 'v') {
      setTimeout(function () {
        if (Date.now() - pasteSeenAt < 200) { return; }
        if (navigator.clipboard && navigator.clipboard.readText) {
          navigator.clipboard.readText().then(function (t) {
            if (t && Date.now() - pasteSeenAt >= 200) { insertTextAtCaret(t); }
          }).catch(function () { /* 无权限，保持原状 */ });
        }
      }, 50);
    }
  });

  /* 拖文件到聊天区 → 自动变成 @相对路径 引用。webview 是 iframe：文件拖入
   * 若不 preventDefault 会被浏览器当导航处理（整个面板被文件替换掉），
   * 所以 document 级别一律拦截；文件名/绝对路径交给宿主解析成工作区相对
   * 路径（工作区外的文件按文件名在工作区内模糊匹配）。 */
  var dragDepth = 0;
  document.addEventListener('dragover', function (e) {
    if (e.preventDefault) { e.preventDefault(); }
  });
  document.addEventListener('dragenter', function (e) {
    if (e.preventDefault) { e.preventDefault(); }
    dragDepth += 1;
    inputEl.classList.add('dragging');
  });
  document.addEventListener('dragleave', function () {
    dragDepth = Math.max(0, dragDepth - 1);
    if (!dragDepth) { inputEl.classList.remove('dragging'); }
  });
  document.addEventListener('drop', function (e) {
    if (e.preventDefault) { e.preventDefault(); }
    dragDepth = 0;
    inputEl.classList.remove('dragging');
    var files = (e.dataTransfer && e.dataTransfer.files) || [];
    if (!files.length) { return; }
    var list = [];
    for (var i = 0; i < files.length; i++) {
      list.push({ name: files[i].name || '', path: (files[i].path || '') });
    }
    vscode.postMessage({ type: 'dropFiles', files: list });
  });

  window.addEventListener('message', function (event) {
    var msg = event.data;
    if (!msg || !msg.type) { return; }
    switch (msg.type) {
      case 'state':
        applyMemory(msg.memory);
        /* 徽章直接显示当前在用的模型名：比 "key ok" 有用——一眼知道这次
         * 请求会打到哪个模型。没配 Key 才退回提示文字。 */
        var modelName = String(msg.model || '').trim();
        /* v1.15.4：以前这里只写模型名，输了 Key 也看不出「到底存上没有」——
         * 用户以为没保存，其实已经存了。现在明确写出 Key 状态，并在悬停里
         * 给出指纹（头尾几位），既能确认是哪一把，又不把整串 key 摆在屏幕上。 */
        if (msg.hasKey || msg.localEndpoint) {
          var keyWord = msg.hasKey ? 'Key 已配置' : '本地端点';
          keyState.textContent = (modelName ? modelName + ' · ' : '') + keyWord;
          keyState.className = 'badge ok';
        } else {
          keyState.textContent = '未配置 Key';
          keyState.className = 'badge warn';
        }
        keyPresent = Boolean(msg.hasKey || msg.localEndpoint);
        keyState.title = keyPresent
          ? (modelName ? modelName + ' · ' : '') + (msg.baseUrl || '（未设置服务地址）') +
            (msg.keyHint ? '｜Key ' + msg.keyHint : (msg.localEndpoint ? '｜本地端点不需要 Key' : '')) +
            '（点击诊断连接）'
          : '还没有配置 API Key（点击设置；本地端点可留空）';
        /* 用户改了一处设置、另一处 scope 还压着它时，光显示生效值会让人以为
         * 「改了没用」。把谁在生效、谁没生效写进悬停提示。 */
        if (msg.modelNote) { keyState.title += '｜' + msg.modelNote; }
        if (msg.author) {
          authorBtn.textContent = '© ' + msg.author + ' · MIT · v' + msg.version;
          authorBtn.title = '© 2026 ' + msg.author + ' · MIT License · 反馈：' + (msg.email || '') + ' · ' + msg.appName + ' · ' + msg.target;
        }
        rulesBtn.textContent = '长期要求 (' + (msg.ruleCount || 0) + ')';
        if (lessonsBtn) {
          lessonsBtn.textContent = '经验记忆 (' + (msg.lessonCount || 0) + ')';
          lessonsBtn.title = '工具报错后被修好时自动总结的经验 ' + (msg.lessonCount || 0) +
            ' 条（' + (msg.autoLearn ? '自动学习已开启' : '自动学习已关闭') + '；点开可查看或删除）';
        }
        if (sessionLessonsBtn) {
          sessionLessonsBtn.textContent = '本对话经验 (' + (msg.sessionLessonCount || 0) + ')';
          sessionLessonsBtn.title = '手动设置、只在本对话生效的经验 ' + (msg.sessionLessonCount || 0) +
            ' 条（换对话不带过去；点开可添加或删除）';
        }
        rulesBtn.title = '长期通用要求 ' + (msg.ruleCount || 0) + ' 条（其中记忆 ' +
          (msg.memoryCount || 0) + ' 条）｜Shell ' + (msg.allowShell ? '开' : '关') +
          '｜超时 ' + msg.timeoutSec + ' s';
        /* 配色语义：warn（黄）= 已经开始不问就做，属于要留意的状态；
         * on（蓝）= 某项能力开着；其余中性灰。所以「确认：关」才是黄的。 */
        /* v1.15.3：5 个开关并成 3 个，合并后「权限」一个按钮回答一个问题：
         * 现在能不能写？四档按"放开程度"排序，面板上只显示结论。
         *   只读      —— 全局只读（压着一切）
         *   可写      —— 全局放开，计划关
         *   先计划    —— 可写，但先出计划、写前交 change 申请
         *   计划只读  —— 可写，但本轮只调研、不写（比全局只读软：子任务仍可用）
         * 四个内部状态照旧存着（writeMode / planMode），只是不再各占一个按钮。 */
        var planNow = msg.planMode === 'on' ? 'on' : (msg.planMode === 'readOnly' ? 'readOnly' : 'off');
        var permKind = !msg.writeMode ? 'readonly'
          : planNow === 'readOnly' ? 'plan'
            : planNow === 'on' ? 'planOn'
              : 'write';
        lastPerm = {
          writeMode: !!msg.writeMode, planMode: planNow,
          shellConfirm: !!msg.shellConfirm
        };
        if (flagPerm) {
          var permLabel = { readonly: '只读', write: '可写', planOn: '先计划', plan: '计划只读' }[permKind];
          flagPerm.textContent = '权限：' + permLabel + ' ▾';
          flagPerm.className = 'flag' + (permKind === 'write' ? ' on' : '');
          flagPerm.setAttribute('aria-pressed', permKind === 'write' ? 'true' : 'false');
          flagPerm.title = {
            readonly: '权限：只读——Agent 不能改文件（点开可以选择可写）',
            write: '权限：可写——Agent 能直接改文件（点开可以改成先计划或只读）',
            planOn: '权限：先计划——先出计划；每次写文件前先交改动申请，批准后再落盘',
            plan: '权限：计划只读——本轮只调研出计划，不写任何文件（子任务仍可用）'
          }[permKind];
        }
        if (flagConfirm) {
          /* v1.15.3：写入确认已取消，这个按钮只剩命令确认一项。 */
          flagConfirm.textContent = '命令确认：' + (msg.shellConfirm ? '开' : '关') + ' ▾';
          /* 关掉 = 不问就执行本机命令，是要留意的状态，用警示色。 */
          flagConfirm.className = 'flag' + (msg.shellConfirm ? '' : ' warn');
          flagConfirm.setAttribute('aria-pressed', msg.shellConfirm ? 'true' : 'false');
          flagConfirm.title = msg.shellConfirm
            ? '命令确认：开——每条 PowerShell/CMD 执行前先问你（点开可关闭）'
            : '命令确认：关——本机命令直接执行，不再问你（点开可重新打开）';
        }
        if (flagSubtask) {
          flagSubtask.textContent = msg.subtaskMode ? '子任务：开' : '子任务：关';
          flagSubtask.className = 'flag' + (msg.subtaskMode ? ' on' : '');
          flagSubtask.setAttribute('aria-pressed', msg.subtaskMode ? 'true' : 'false');
          flagSubtask.title = msg.subtaskMode
            ? '子任务模式：开（独立子任务可交给子代理，点击关闭；计划只读时仍可用）'
            : '子任务模式：关（点击开启）';
        }
        if (msg.sessions) {
          switchScreen(msg.activeId, 0, true);
          renderSessionList(msg.sessions, msg.activeId);
        }
        rulesBtn.title = '长期通用要求 ' + (msg.ruleCount || 0) + ' 条（其中记忆 ' +
          (msg.memoryCount || 0) + ' 条）｜Shell ' + (msg.allowShell ? '开' : '关') +
          '｜超时 ' + msg.timeoutSec + ' s｜工具轮数 ' + msg.maxToolRounds +
          '｜历史 ' + msg.maxHistoryMessages + ' 条';
        if (profilesBtn) {
          profilesBtn.textContent = '模型配置 (' + (msg.profileCount || 0) + ')';
          profilesBtn.title = '多套「服务地址 + 模型 + key」一键切换' +
            (msg.profileName ? '｜当前：' + msg.profileName : '｜当前为自定义配置（未匹配任何已存配置）');
        }
        break;
      case 'prefill':
        inputEl.value = msg.text || '';
        inputEl.focus();
        /* 长文回填（点任务「复制到输入框」/定时草稿）后光标也要可见。 */
        try { inputEl.setSelectionRange(inputEl.value.length, inputEl.value.length); } catch (e) { /* 忽略 */ }
        caretIntoView();
        break;
      case 'memory':
        applyMemory(msg.memory);
        break;
      case 'schedules':
        /* 定时任务与待发送合并成一张清单渲染：两路数据各自更新，
         * 谁到齐谁重绘，顺序由 buildTaskRows 统一合成。 */
        if (Array.isArray(msg.items)) {
          schedJobs = msg.items.map(function (it, i) {
            return {
              id: it.id,
              at: Number(it.at) || 0,
              when: it.when || '',
              gap: it.gap || '',
              repeat: it.repeat || '',
              disabled: it.disabled === true,
              short: it.short || '',
              text: it.text || it.short || '',
              seq: Number(it.seq) || (i + 1)
            };
          });
        }
        renderTasks();
        break;
      case 'autoQueue':
        autoJobs = Array.isArray(msg.items) ? msg.items.slice() : [];
        renderTasks();
        break;
      case 'busy':
        if (msg.value) {
          setBusy(true);
          currentBubble = null;
          resetSegs();
          startTimer(msg.startedAt);
        } else {
          setBusy(false);
          stopTimer(msg.elapsedMs);
          /* v1.24.3：切回一个「后台已跑完、但本会话还有排队」的对话时，
           * busy(false) 是这屏收到的结束信号（那一轮的 done 当时被定向成了
           * bgActivity，前端没 pump 过）。这里补一次，队列才不会干等。
           * 队列为空时 pumpQueue 是空操作，不影响普通的切屏。 */
          if (queue.length && !queuePaused) { setTimeout(pumpQueue, 60); }
        }
        break;
      case 'phase':
        phaseText.textContent = msg.text || '';
        phaseText.className = 'ptext';
        phaseDot.className = busy ? 'pdot active' : 'pdot';
        break;
      case 'awaiting':
        // The agent is paused on a confirmation dialog. Highlight it in yellow
        // so the user knows a decision is required before it continues.
        phaseText.textContent = msg.text || '等待你的确认…';
        phaseText.className = 'ptext awaiting';
        phaseDot.className = 'pdot awaiting';
        addMessage('awaiting', msg.text || '等待你的确认…');
        break;
      case 'awaitTimeout':
        // Nobody answered the modal. Drop the yellow "waiting" state so it
        // does not look stuck, but leave a visible record of what happened.
        phaseText.textContent = msg.text || '确认超时，本次操作已自动取消';
        phaseText.className = 'ptext';
        phaseDot.className = busy ? 'pdot active' : 'pdot';
        addMessage('awaiting', msg.text || '确认超时，本次操作已自动取消，Agent 继续');
        break;
      case 'progress':
        chars = msg.chars || 0;
        renderTimer();
        break;
      case 'thought':
        addThoughtSeg(msg.text);
        break;
      case 'file':
        var fileEl = addMessage('file', msg.text || '已导入文件');
        if (msg.path) { fileEl.title = msg.path; }
        break;
      case 'userMessage':
        /* 定时任务由宿主发起，webview 没有走过 dispatch()，用户气泡得补上。 */
        addMessage('user', msg.text || '', msg.scheduledAt ? scheduleBadge(msg.scheduledAt) : '');
        hadError = false;
        lastErrorKind = '';
        lastCheck = null;
        currentBubble = null;
        currentRaw = '';
        /* v1.21.0：带 scheduledAt 说明是定时任务到点执行 —— 这一轮按
         * 托管模式处理（出错不停队列）。 */
        turnUnattended = Boolean(msg.scheduledAt);
        resetToolDedupe();
        phaseText.textContent = '定时任务开始执行…';
        phaseText.className = 'ptext';
        break;
      case 'replay':
        // The host rebuilt (panel reopened) or switched the session: wipe the
        // transcript and re-render the persisted history so the conversation
        // is not lost with the old DOM. Long imports arrive pre-truncated.
        // v1.21.5：历史按轮折叠，实现抽到 replayHistory，别堆在 switch 里。
        replayHistory(msg.items);
        break;
      case 'attachment':
        upsertAttachment(msg.item);
        break;
      case 'attachments':
        attachments = Array.isArray(msg.items) ? msg.items.slice() : [];
        renderAttachments();
        break;
      case 'attachmentRemoved':
        attachments = attachments.filter(function (a) { return a.id !== msg.id; });
        renderAttachments();
        break;
      case 'lesson':
        /* 菜单按钮计数实时刷新：经验记忆的事件在工具循环里发出，等整轮结束
         * 才由 state 刷新会让人以为「记了但没生效」。count 是宿主持久化后
         * 回传的真实条数，直接用它更新按钮。 */
        if (lessonsBtn && msg.count) {
          lessonsBtn.textContent = '经验记忆 (' + msg.count + ')';
          lessonsBtn.title = '工具报错后被修好时自动总结的经验 ' + msg.count + ' 条（点开可查看或删除）';
        }
        /* 同一类错误又踩了一次（repeated）：命中次数由宿主累加即可，不再往
         * 聊天区重复播报「已存入经验记忆」——那条提示是给「新学到的」看的，
         * 重复出现会被当成又写了一条。 */
        if (msg.repeated) { break; }
        /* v1.18.3：改成折叠行。摘要只说"学了什么类别"，全文收在展开里 ——
         * 一晚上十几条时，平铺会把整个聊天区淹掉，而用户平时并不需要读全文。 */
        addFoldRow('lesson',
          '已存入经验记忆' + (msg.count ? '（共 ' + msg.count + ' 条）' : ''),
          (msg.text || '') + (msg.count ? '\n\n可在菜单「经验记忆」里查看或删除全部 ' + msg.count + ' 条。' : ''));
        break;
      case 'snapshot':
        addSnapshotRow(msg.id || '', Array.isArray(msg.files) ? msg.files : []);
        break;
      case 'start':
        abandonPendingTool('已中断');
        closeThoughtSeg();
        currentBubble = addMessage('assistant', '');
        currentRaw = '';
        break;
      case 'delta':
        if (!currentBubble) { currentBubble = addMessage('assistant', ''); currentRaw = ''; }
        currentRaw += msg.text || '';
        renderRich(currentBubble, currentRaw);
        scrollDown();
        break;
      case 'status':
        phaseText.textContent = msg.text || '';
        phaseText.className = 'ptext';
        break;
      case 'tool':
        addToolLine(msg);
        break;
      case 'check':
        lastCheck = msg;
        addCheck(msg);
        break;
      case 'notice':
        // Process notices that are not tool output: auto retry, request retry.
        addMessage('subtask', '[系统] ' + (msg.text || ''));
        phaseText.textContent = msg.text || '';
        phaseText.className = 'ptext awaiting';
        break;
      case 'subtask':
        addMessage('subtask', (msg.status === 'done' ? '✓ ' : '▸ ') + (msg.text || '子任务'));
        phaseText.textContent = msg.text || '';
        phaseText.className = msg.status === 'done' ? 'ptext done' : 'ptext';
        break;
      case 'subtaskEvent':
        if (msg.event && msg.event.type !== 'thought') {
          addMessage('subtask', '↳ ' + (msg.event.text || msg.event.type));
        }
        break;
      case 'queueRejected':
        enqueue(msg.text || '');
        break;
      case 'error':
        hadError = true;
        /* 宿主给的失败类型：timeout / confirm-timeout / cancelled / other。
         * 老宿主没有 kind，按 other 处理（保守：暂停）。 */
        lastErrorKind = msg.kind || (msg.queueSafe ? 'timeout' : 'other');
        abandonPendingTool('已中断');
        closeThoughtSeg();
        addMessage('error', msg.text || 'Unknown error');
        phaseText.textContent = '出错，详见上方红色提示';
        phaseText.className = 'ptext failed';
        phaseDot.className = 'pdot';
        /* v1.21.6：出错也是一轮的结束，把本轮过程收起，错误提示保持展开。 */
        foldTurnProcesses();
        break;
      case 'done':
        abandonPendingTool('已中断');
        closeThoughtSeg();
        // 只有成功且非空的回答才标完成（正文保持原色，仅左侧竖线换强调色）。
        // 出错仍是红色，被取消的不标完成；自检有最终裁定权：这一轮什么都没做
        // 就不打印「已完成」。
        if (!hadError && currentBubble) {
          if (lastCheck && lastCheck.level === 'fail') {
            currentBubble.classList.add('conclusion-warn');
            currentBubble.insertAdjacentHTML('afterbegin',
              '<div class="conclusion-flag warn">未完成（见下方自检）</div>');
          } else if (lastCheck && lastCheck.level === 'warn') {
            currentBubble.classList.add('conclusion-warn');
            currentBubble.insertAdjacentHTML('afterbegin',
              '<div class="conclusion-flag warn">已完成，但有提醒</div>');
          } else {
            currentBubble.classList.add('conclusion-done');
            currentBubble.insertAdjacentHTML('afterbegin',
              '<div class="conclusion-flag">✓ 已完成</div>');
          }
        }
        /* v1.21.6：一轮结束即刻把思考/工具过程收成折叠块，答案保持展开。 */
        foldTurnProcesses();
        currentBubble = null;
        currentRaw = '';
        setBusy(false);
        if (!hadError) {
          phaseText.textContent = lastCheck && lastCheck.level === 'fail'
            ? '自检未通过：' + lastCheck.title
            : (lastCheck && lastCheck.level === 'warn'
              ? '完成，但有提醒'
              : '✓ 已完成');
          phaseText.className = lastCheck && lastCheck.level === 'fail' ? 'ptext failed'
            : (lastCheck && lastCheck.level === 'warn' ? 'ptext awaiting' : 'ptext done');
          phaseDot.className = lastCheck && lastCheck.level === 'fail' ? 'pdot' : 'pdot done';
        }
        if (queue.length) {
          /* 这一轮成功了，说明链路本身没问题：把之前因为某次报错 / Stop /
           * 确认超时而挂起的暂停状态一并放行。否则「暂停」会一直粘着——后面
           * 每一轮都成功、却仍然停在「已暂停」，排队的任务永远等一个人来点
           * 「继续队列」，看起来就像成功了也不往下跑。 */
          if (!hadError && !userPaused) {
            queuePaused = false;
            timeoutStreak = 0;
            renderTasks();
          }
          /* 超时不算「队列的错」：上一轮等太久被掐断，和排队的下一条内容无关，
           * 接着发；连续超时到上限（多半是服务已经死了）才停下来等人。 */
          var keepGoing = hadError && lastErrorKind === 'timeout' && timeoutStreak < MAX_TIMEOUT_STREAK;

          /* v1.21.0：托管模式（定时任务无人值守）下出错**不停队列**。
           *
           * 原因：无人值守时没人在旁边点「继续」，一暂停就永远不会再动，
           * 后面排着的消息全部作废。正确做法是记一条失败、继续发下一条，
           * 让用户回来时看到完整的"哪条成了、哪条挂了"。
           *
           * 但不无限重试：走 timeoutStreak 同一个计数器做上限保护 ——
           * 连着挂 MAX_TIMEOUT_STREAK 条说明是链路/配置坏了（不是某条消息的
           * 问题），这时候继续发也只是把同样的错误刷 N 遍，不如停下等人。 */
          var unattendedKeepGoing = hadError && turnUnattended &&
            lastErrorKind !== 'timeout' && timeoutStreak < MAX_TIMEOUT_STREAK;

          if (keepGoing || unattendedKeepGoing) {
            timeoutStreak += 1;
            /* 超时和"这条本身出错"是两种原因，提示要分开写 ——
             * 都写成「超时」会让用户以为是网络问题，实际可能是这条消息
             * 本身触发了某个必然失败的操作。 */
            var why = lastErrorKind === 'timeout' ? '请求超时' : '这一条执行失败';
            addMessage('subtask', '[系统] ' + why + '，托管模式继续发送队列剩余 ' + queue.length + ' 条');
            phaseText.textContent = why + '，继续发送队列剩余 ' + queue.length + ' 条';
            phaseText.className = 'ptext awaiting';
            setTimeout(pumpQueue, 60);
          } else if (hadError) {
            queuePaused = true;
            renderTasks();
            phaseText.textContent = (lastErrorKind === 'timeout'
              ? '连续 ' + timeoutStreak + ' 条请求超时，队列已暂停（点「继续队列」发送剩余 ' + queue.length + ' 条）'
              : '出错了，队列已暂停（点「继续队列」发送剩余 ' + queue.length + ' 条）');
            phaseText.className = 'ptext failed';
          } else {
            /* 这一轮成功了：超时计数清零，下一条立刻发，不等任何点击。 */
            timeoutStreak = 0;
            setTimeout(pumpQueue, 60);
          }
        } else if (!hadError) {
          /* 队列空了也要撤掉暂停标记：下次再排队不该一上来就显示「已暂停」。 */
          queuePaused = false;
          timeoutStreak = 0;
          renderTasks();
        }
        break;
      case 'mentionFiles':
        mentionReady = true;
        mentionError = msg.error ? String(msg.error) : '';
        mentionTruncated = !!msg.truncated;
        mentionTotal = msg.total || (msg.files ? msg.files.length : 0);
        if (msg.files) { mentionFiles = msg.files; }
        // 关键：清单回来时弹层可能正处于「正在读取…」的隐藏/占位状态，
        // 只要用户光标还在 @ 词里就重绘一次，否则首个 @ 永远看不到列表。
        if (currentMention) { renderMention(); }
        break;
      case 'dropResolved':
        // 拖拽文件已由宿主解析成工作区相对路径，逐个变成 @引用 插进输入框
        if (msg.tokens && msg.tokens.length) {
          insertTextAtCaret(msg.tokens.map(function (t) { return '@' + t; }).join(' ') + ' ');
        }
        break;
      case 'sessions':
        // activeId 变了才换屏幕；同一会话只刷新下拉列表（避免误清屏）。
        switchScreen(msg.activeId, msg.count || 0, false);
        renderSessionList(msg.items, msg.activeId);
        /* v1.23.0：本对话经验数跟着会话走，切到哪个对话就显示哪个的。 */
        if (sessionLessonsBtn && msg.sessionLessonCount !== undefined) {
          sessionLessonsBtn.textContent = '本对话经验 (' + (msg.sessionLessonCount || 0) + ')';
          sessionLessonsBtn.title = '手动设置、只在本对话生效的经验 ' + (msg.sessionLessonCount || 0) +
            ' 条（换对话不带过去；点开可添加或删除）';
        }
        break;
      /* v1.18.0：别的会话在后台有动静。这里只做两件事：
       *  ① 收到 done 时把列表刷新一下（那个会话的运行中标记该消失了）；
       *  ② 其余一律忽略 —— 正文绝不渲染到当前会话里。
       * 这条消息的存在本身就说明宿主已经做好了隔离，前端不必再判 sessionId。 */
      case 'bgActivity':
        if (msg.kind === 'done' || msg.kind === 'sessions') {
          vscode.postMessage({ type: 'sessionListRefresh' });
        }
        break;
      case 'cleared':
        messagesEl.textContent = '';
        if (activeSessionId) { snapshots[activeSessionId] = ''; }
        currentBubble = null;
        currentRaw = '';
        resetSegs();
        hadError = false;
        lastCheck = null;
        resetToolDedupe();
        /* v1.24.3：清空当前会话的队列，并同步覆盖它的 slots，
         * 否则切走再切回 loadQueueSlots 会把已清的队列又读回来。 */
        queue = [];
        queuePaused = false;
        userPaused = false;
        timeoutStreak = 0;
        lastErrorKind = '';
        if (activeSessionId) {
          queueStates[String(activeSessionId)] = {
            items: queue, paused: queuePaused, userPaused: userPaused,
            streak: timeoutStreak, lastErr: lastErrorKind
          };
        }
        renderTasks();
        attachments = [];
        renderAttachments();
        phaseText.textContent = '就绪';
        phaseText.className = 'ptext';
        phaseDot.className = 'pdot';
        timerEl.textContent = '';
        resetSegs();
        break;
      default:
        break;
    }
  });

  /* Normalize the composer before the first host message arrives: an empty
   * attachment bar must be invisible even if the markup forgot the attribute. */
  renderAttachments();

  /* v1.21.5：右上角把手接管输入框缩放。原生 resize 手柄钉在右下角，
   * 输入框贴着面板底部时几乎没法往下拖；把手在右上，往上拖就是增高。
   * 拖的是输入框自身的高度，不动会话状态，也不发消息给宿主。 */
  function initInputResizer() {
    var grip = document.getElementById('inputResizer');
    if (!grip || !inputEl) { return; }
    var startY = 0;
    var startH = 0;
    var dragging = false;

    function onMove(e) {
      if (!dragging) { return; }
      var y = (e && typeof e.clientY === 'number') ? e.clientY : startY;
      var viewport = window.innerHeight || 600;
      var max = Math.max(120, Math.round(viewport * 0.6));
      var next = Math.min(max, Math.max(64, startH - (y - startY)));
      inputEl.style.height = next + 'px';
      if (e && e.preventDefault) { e.preventDefault(); }
    }

    function onUp() {
      if (!dragging) { return; }
      dragging = false;
      grip.classList.remove('dragging');
      document.removeEventListener('mousemove', onMove);
      document.removeEventListener('mouseup', onUp);
    }

    grip.addEventListener('mousedown', function (e) {
      if (e && e.preventDefault) { e.preventDefault(); }
      dragging = true;
      startY = (e && typeof e.clientY === 'number') ? e.clientY : 0;
      var rect = inputEl.getBoundingClientRect();
      startH = (rect && rect.height) || 72;
      grip.classList.add('dragging');
      document.addEventListener('mousemove', onMove);
      document.addEventListener('mouseup', onUp);
    });
  }
  initInputResizer();

  vscode.postMessage({ type: 'ready' });
}());
