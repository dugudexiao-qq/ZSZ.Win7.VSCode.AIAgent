'use strict';

/*
 * End-to-end smoke test WITHOUT a real VS Code installation.
 * Injects a minimal `vscode` stub (claiming version 1.70.2), activates the
 * extension, resolves the webview, and drives full conversations against a
 * local mock OpenAI-compatible HTTP server. Also runs two real child processes
 * to prove command execution cannot hang.
 *
 * Run: node scripts/smoke-host.js
 */

const assert = require('assert');
const http = require('http');
const fs = require('fs');
const path = require('path');
const Module = require('module');
const manifest = require('../package.json');

const settings = { 'http.proxy': '' };
const scoped = { global: {}, workspace: {}, workspaceFolder: {} };
const secrets = {};
const globalStore = {};
const events = [];
const commands = {};
let registeredProvider = null;
let viewMessageHandler = null;
/* 配置变更监听：设置页里改模型/地址后，面板徽章要靠它重推状态。 */
let configChangeHandler = null;
/* 设置提醒相关的桩：弹过的文案 + 下一次弹窗用户会点哪个按钮。 */
const infoMessages = [];
let nextInfoAnswer;
let firstSystemPrompt = '';
let lastToolResult = '';
let lastMessages = [];
const createdPanels = [];
const statusItems = [];
const quickPicks = [];
const executedCommands = [];

const defaults = manifest.contributes.configuration.properties;
let nextInputBoxValue = undefined;
/* createQuickPick 脚本化：{type:'文字'} 模拟「输入后回车」，{pick:n} 模拟选中第 n 行，
 * 'cancel' 模拟 Esc。undefined 等同于 cancel。 */
let nextQuickPick = undefined;
let nextConfirmAnswer = undefined;
let neverResolveWarning = false;
/* 最近一次警告文案：检查更新这类「只弹一次提示」的命令靠它断言。 */
let lastWarningText = '';
let lastUpdateTarget = null;

function disposable() { return { dispose: function () {} }; }

const vscodeStub = {
  version: '1.70.2',
  ConfigurationTarget: { Global: 1, Workspace: 2, WorkspaceFolder: 3 },
  Uri: {
    file: function (p) { return { fsPath: p, toString: function () { return 'file://' + p; } }; },
    joinPath: function (base) {
      const parts = Array.prototype.slice.call(arguments, 1);
      const p = path.join.apply(path, [base.fsPath].concat(parts));
      return { fsPath: p, toString: function () { return 'file://' + p; } };
    }
  },
  window: {
    createStatusBarItem: function () {
      const item = {
        text: '', tooltip: '', command: '', visible: false,
        show: function () { this.visible = true; },
        hide: function () { this.visible = false; },
        dispose: function () { this.visible = false; }
      };
      statusItems.push(item);
      return item;
    },
    createOutputChannel: function () {
      return { appendLine: function () {}, show: function () {}, dispose: function () {} };
    },
    registerWebviewViewProvider: function (id, provider) {
      assert.strictEqual(id, 'win7Agent.chatView');
      registeredProvider = provider;
      return disposable();
    },
    showInputBox: async function (opts) {
      const v = nextInputBoxValue;
      nextInputBoxValue = undefined;
      if (opts && typeof opts.validateInput === 'function' && v !== undefined) {
        const err = opts.validateInput(v);
        if (err) { throw new Error('validateInput rejected: ' + err); }
      }
      return v;
    },
    showQuickPick: async function () { return undefined; },
    createQuickPick: function () {
      const change = [];
      const accept = [];
      const hide = [];
      const qp = {
        placeholder: '',
        matchOnDescription: false,
        value: '',
        items: [],
        selectedItems: [],
        onDidChangeValue: function (fn) { change.push(fn); return disposable(); },
        onDidAccept: function (fn) { accept.push(fn); return disposable(); },
        onDidHide: function (fn) { hide.push(fn); return disposable(); },
        hide: function () { hide.slice().forEach(function (fn) { fn(); }); },
        dispose: function () {},
        show: function () {
          const script = nextQuickPick;
          nextQuickPick = undefined;
          setTimeout(function () {
            if (!script || script === 'cancel') {
              qp.value = '';
              hide.slice().forEach(function (fn) { fn(); });
              return;
            }
            if (script.type !== undefined) {
              qp.value = script.type;
              change.slice().forEach(function (fn) { fn(qp.value); });
            }
            qp.selectedItems = script.pick === undefined ? [] : [qp.items[script.pick]];
            accept.slice().forEach(function (fn) { fn(); });
          }, 0);
        }
      };
      quickPicks.push(qp);
      return qp;
    },
    showOpenDialog: async function () { return undefined; },
    showSaveDialog: async function () { return undefined; },
    createWebviewPanel: function (viewType, title, column, options) {
      const panelWebview = {
        cspSource: 'vscode-resource:',
        html: '',
        options: null,
        asWebviewUri: function (uri) { return { toString: function () { return 'vscode-resource:' + uri.fsPath; } }; },
        postMessage: function () {},
        onDidReceiveMessage: function () { return disposable(); }
      };
      createdPanels.push({ viewType: viewType, title: title, column: column, options: options, webview: panelWebview });
      return {
        webview: panelWebview,
        reveal: function () {},
        onDidDispose: function () { return disposable(); },
        dispose: function () {}
      };
    },
    showInformationMessage: function (text) {
      infoMessages.push(String(text || ''));
      const answer = nextInfoAnswer;
      nextInfoAnswer = undefined;
      return Promise.resolve(answer);
    },
    showErrorMessage: function () { return Promise.resolve(undefined); },
    showWarningMessage: async function (text) {
      lastWarningText = String(text || '');
      // Simulate a modal that is hidden behind another window / nobody clicks:
      // before the timeout fix this promise never settles and runAgent hangs.
      if (neverResolveWarning) { return new Promise(function () {}); }
      const a = nextConfirmAnswer;
      nextConfirmAnswer = undefined;
      return a;
    },
    activeTextEditor: {
      document: {
        languageId: 'javascript',
        uri: { fsPath: 'C:/proj/app.js' },
        getText: function () { return 'const answer = 42;'; }
      },
      selection: { isEmpty: true, end: { line: 0, character: 0 } },
      edit: async function () { return true; }
    }
  },
  workspace: {
    workspaceFolders: [{ uri: { fsPath: 'C:/proj' } }],
    getConfiguration: function (section) {
      const fullOf = function (key) { return section + '.' + key; };
      return {
        get: function (key) {
          if (section === 'http') { return settings['http.proxy']; }
          const full = fullOf(key);
          if (Object.prototype.hasOwnProperty.call(scoped.workspaceFolder, full)) { return scoped.workspaceFolder[full]; }
          if (Object.prototype.hasOwnProperty.call(scoped.workspace, full)) { return scoped.workspace[full]; }
          if (Object.prototype.hasOwnProperty.call(settings, full)) { return settings[full]; }
          const prop = defaults[full];
          return prop ? prop.default : undefined;
        },
        inspect: function (key) {
          const full = fullOf(key);
          return {
            key: full,
            defaultValue: defaults[full] ? defaults[full].default : undefined,
            globalValue: scoped.global[full],
            workspaceValue: scoped.workspace[full],
            workspaceFolderValue: scoped.workspaceFolder[full]
          };
        },
        update: async function (key, value, target) {
          const full = fullOf(key);
          let map = scoped.global;
          if (target === 2) { map = scoped.workspace; }
          if (target === 3) { map = scoped.workspaceFolder; }
          map[full] = value;
          settings[full] = value;
          lastUpdateTarget = target;
        }
      };
    },
    asRelativePath: function (uri) { return uri.fsPath || 'app.js'; },
    onDidChangeWorkspaceFolders: function () { return disposable(); },
    onDidChangeConfiguration: function (cb) { configChangeHandler = cb; return disposable(); },
    findFiles: async function () { return [{ fsPath: 'C:/proj/app.js' }]; },
    // Backed by the real disk when the path exists, so readFile's size gate and
    // binary detection can be tested for real; falls back to the fake project
    // file used by the conversation tests.
    fs: {
      stat: async function (uri) {
        try { return { size: fs.statSync(uri.fsPath).size }; } catch (e) { return { size: 42 }; }
      },
      readFile: async function (uri) {
        try { return fs.readFileSync(uri.fsPath); } catch (e) { return Buffer.from('const answer = 42;'); }
      },
      /* 假文件树：@ 索引自己遍历这个，不依赖 findFiles 的搜索索引。 */
      readDirectory: async function (uri) {
        const key = String(uri.fsPath).replace(/\\/g, '/').toLowerCase();
        const tree = {
          'c:/proj': [['src', 2], ['README.md', 1], ['node_modules', 2]],
          'c:/proj/src': [['index.js', 1], ['util.js', 1]],
          'c:/proj/node_modules': [['pkg', 2]]
        };
        if (!tree[key]) { throw new Error('ENOENT ' + key); }
        return tree[key];
      }
    }
  },
  commands: {
    registerCommand: function (id, handler) { commands[id] = handler; return disposable(); },
    executeCommand: async function (id) {
      executedCommands.push(Array.prototype.slice.call(arguments));
      return undefined;
    }
  },
  extensions: {
    all: [
      { id: 'dugudexiao.win7-ai-agent', packageJSON: { version: '0.3.12' }, extensionPath: 'C:/ext/win7-ai-agent' },
      { id: 'some.publisher.ai-assistant', packageJSON: { displayName: 'AI Assistant', contributes: { configuration: { properties: {} }, commands: [] } }, extensionPath: 'C:/ext/other' }
    ]
  },
  ViewColumn: { Beside: -2, One: 1 },
  StatusBarAlignment: { Left: 1, Right: 2 },
  CancellationTokenSource: function () {
    this.token = {
      isCancellationRequested: false,
      onCancellationRequested: function () { return disposable(); }
    };
    this.cancel = function () { this.token.isCancellationRequested = true; };
    this.dispose = function () {};
  }
};

const originalLoad = Module._load;
Module._load = function (request) {
  if (request === 'vscode') { return vscodeStub; }
  return originalLoad.apply(this, arguments);
};

function makeView() {
  const webview = {
    cspSource: 'vscode-resource:',
    html: '',
    options: null,
    asWebviewUri: function (uri) {
      return { toString: function () { return 'vscode-resource:' + uri.fsPath; } };
    },
    postMessage: function (msg) { events.push(msg); },
    onDidReceiveMessage: function (cb) { viewMessageHandler = cb; return disposable(); }
  };
  return {
    webview: webview,
    visible: true,
    onDidDispose: function () { return disposable(); },
    onDidChangeVisibility: function (cb) { this._visibilityHandler = cb; return disposable(); }
  };
}

let callCount = 0;
let lastAuth = 'unset';
let failNext = 0;
let failStatus = 503;
/* 故意拖慢响应：用来验证「整轮请求超时」这条路径（宿主必须把它标成
 * queueSafe，面板才不会把排队的下一条也一起冻住）。 */
let delayNext = 0;
const scriptedResponses = [];
/* 每次请求的消息体按顺序留底：用来验证主任务 / 子任务到底是谁在发请求。 */
const requestLog = [];
const server = http.createServer(function (req, res) {
  let body = '';
  req.on('data', function (chunk) { body += chunk; });
  req.on('end', function () {
    callCount += 1;
    lastAuth = req.headers.authorization;
    if (failNext > 0) {
      failNext -= 1;
      res.writeHead(failStatus, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'mock failure' } }));
      return;
    }
    if (delayNext > 0) {
      const wait = delayNext;
      delayNext = 0;
      setTimeout(function () {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: 'too late' } }] }));
      }, wait);
      return;
    }
    const parsed = body ? JSON.parse(body) : null;
    lastMessages = (parsed && parsed.messages) || [];
    requestLog.push({ n: callCount, messages: lastMessages });
    let content;
    if (scriptedResponses.length) {
      content = scriptedResponses.shift();
    } else if (callCount === 1) {
      firstSystemPrompt = parsed.messages[0].content;
      content = '{"tool":"getActiveFile"}';
    } else if (callCount === 2) {
      const toolResult = parsed.messages[parsed.messages.length - 1].content;
      assert.ok(/TOOL RESULT for getActiveFile/.test(toolResult), 'tool result must be fed back');
      assert.ok(/const answer = 42/.test(toolResult), 'tool result must contain file content');
      content = 'Final answer from mock.';
    } else if (callCount === 3) {
      content = '{"tool":"insertText","args":{"text":"must not be written"}}';
    } else if (callCount === 4) {
      lastToolResult = parsed.messages[parsed.messages.length - 1].content;
      content = 'OK, that write was blocked.';
    } else {
      content = 'ok';
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: content } }] }));
  });
});

async function main() {
  await new Promise(function (resolve) { server.listen(0, '127.0.0.1', resolve); });
  const port = server.address().port;

  settings['win7Agent.baseUrl'] = 'http://127.0.0.1:' + port + '/v1';
  settings['win7Agent.model'] = 'qwen3.8-flash-next-unsloth-ud-iq4-xs';
  settings['win7Agent.stream'] = false;
  settings['win7Agent.maxToolRounds'] = 4;
  /* 离线测试不能真的去请求 GitHub：关掉启动自动检查。 */
  settings['win7Agent.checkUpdatesOnStartup'] = false;
  settings['win7Agent.timeoutMs'] = 1000000;

  const context = {
    subscriptions: [],
    extensionUri: { fsPath: path.resolve(__dirname, '..') },
    secrets: {
      get: async function (k) { return secrets[k] || ''; },
      store: async function (k, v) { secrets[k] = v; },
      delete: async function (k) { delete secrets[k]; }
    },
    globalState: {
      get: function (k, fallback) {
        return Object.prototype.hasOwnProperty.call(globalStore, k) ? globalStore[k] : fallback;
      },
      update: async function (k, v) { globalStore[k] = v; }
    }
  };

  const ext = require('../extension');
  await ext.activate(context);

  assert.strictEqual(Object.keys(commands).length, 28, 'all 28 commands must be registered (v1.23.0 adds manageSessionLessons)');
  assert.ok(commands['win7Agent.manageSessionLessons'], 'the session-lesson manager command must be registered (v1.23.0)');
  assert.ok(commands['win7Agent.importImage'], 'the image import command must be registered');
  assert.ok(commands['win7Agent.checkUpdate'], 'the update-check command must be registered');
  assert.ok(registeredProvider, 'webview provider must be registered');
  assert.ok(commands['win7Agent.toggleWriteMode'], 'write-mode toggle must be registered');
  assert.ok(commands['win7Agent.toggleShellConfirm'], 'shell-confirmation toggle must be registered');
  assert.ok(commands['win7Agent.openChatPanel'], 'editor panel command must be registered');
  assert.ok(commands['win7Agent.toggleSubtaskMode'], 'subtask-mode toggle must be registered');
  ['win7Agent.showChanges', 'win7Agent.showChangeDiff', 'win7Agent.clearChanges', 'win7Agent.toggleChangeTracking'].forEach(function (id) {
    assert.ok(!commands[id], 'change-ledger command must be unregistered: ' + id);
  });
  assert.ok(commands['win7Agent.manageLessons'], 'auto-lesson manager command must be registered');
  assert.ok(commands['win7Agent.switchProfile'], 'model-profile switcher command must be registered (v1.11.4)');
  console.log('  PASS  activate() registered 25 commands and the webview provider');
  

  const runtime = require('../src/runtime');
  const config = runtime.getConfig();
  assert.strictEqual(config.model, 'qwen3.8-flash-next-unsloth-ud-iq4-xs');
  assert.strictEqual(config.localEndpoint, true);

  /* ---- v1.10.0: named model profiles, end to end against the stubbed host ---- */
  {
    const origBase = config.baseUrl;
    const origModel = config.model;
    const origKey = await runtime.getApiKey();
    const added = await runtime.addProfile('smoke-local', 'http://127.0.0.1:1234/v1', 'demo-model', 'sk-smoke');
    assert.ok(added.ok, 'addProfile must succeed: ' + (added.message || ''));
    assert.strictEqual(runtime.getProfiles().length, 1);
    assert.strictEqual(runtime.activeProfileName(), '', 'before applying, live settings do not match any profile');
    await runtime.applyProfile(runtime.getProfiles()[0]);
    const after = runtime.getConfig();
    assert.strictEqual(after.baseUrl, 'http://127.0.0.1:1234/v1', 'applyProfile must write baseUrl into settings');
    assert.strictEqual(after.model, 'demo-model', 'applyProfile must write model into settings');
    assert.strictEqual(runtime.activeProfileName(), 'smoke-local', 'after applying, the profile must be detected as active');
    const storedKey = await runtime.getApiKey();
    assert.strictEqual(storedKey, 'sk-smoke', 'applyProfile must push the profile key into SecretStorage');
    const del = await runtime.deleteProfile('smoke-local');
    assert.ok(del.ok && runtime.getProfiles().length === 0, 'deleteProfile must remove the profile');
    // restore the live endpoint so the rest of the smoke hits the mock server
    const cfgApi = require('vscode').workspace.getConfiguration('win7Agent');
    await cfgApi.update('baseUrl', origBase, 1);
    await cfgApi.update('model', origModel, 1);
    await runtime.setApiKey(origKey || '');
    assert.strictEqual(runtime.getConfig().model, origModel, 'the original endpoint must be restored');
    console.log('  PASS  model profiles: add / apply / detect-active / delete');
  }

  assert.strictEqual(Number(defaults['win7Agent.timeoutMs'].default), 1000000);
  assert.strictEqual(config.constraints.readOnly, true);
  assert.strictEqual(config.constraints.allowShell, true, 'shell must be ON by default');
  assert.strictEqual(config.constraints.confirmShell, true);
  assert.strictEqual(config.constraints.confirmWrite, false,
    'v1.15.3: writes go straight through once write mode is on');
  assert.strictEqual(config.subtaskMode, false, 'subtask mode defaults OFF');
  assert.strictEqual(config.constraints.deniedTools.indexOf('runCommand'), -1);
  assert.strictEqual(config.constraints.allowedShellCommands.length, 0, 'default shell whitelist must be empty = allow any command');
  const shellGate = require('../src/rules').checkToolCall(
    { tool: 'runCommand', args: { command: 'whoami' } }, config.constraints);
  assert.strictEqual(shellGate.allowed, true, 'runCommand must pass the hard constraints with new defaults');
  assert.strictEqual(config.constraints.confirmShell, true, 'per-command confirmation must remain ON');
  const isAllowed = require('../src/agent').isShellCommandAllowed;
  // Empty whitelist = AI may use any PowerShell / CMD command; confirmation is the real gate.
  ['Get-ChildItem', 'mkdir', 'copy', 'xcopy', 'robocopy', 'whoami',
   'python script.py', 'Remove-Item foo', 'rm -rf /', 'curl http://x'].forEach(function (cmd) {
    assert.strictEqual(isAllowed(cmd, config.constraints.allowedShellCommands), true,
      'empty whitelist must allow any command, got false for: ' + cmd);
  });
  // A non-empty whitelist still restricts, case-insensitively by prefix.
  assert.strictEqual(isAllowed('format C:', ['Get-ChildItem', 'dir']), false, 'non-empty whitelist must still restrict');
  assert.strictEqual(isAllowed('DIR C:\\', ['Dir']), true, 'non-empty whitelist prefix match must be case-insensitive');
  console.log('  PASS  defaults: local GGUF model, 1000 s timeout, read-only, shell ON with confirm, no command whitelist');
  console.log('  PASS  empty whitelist allows any PowerShell/CMD command; non-empty still restricts');

  /* 更新检查：地址填错时手动命令要当场说清楚（不联网，走的是解析失败分支）。
   * 自动检查在测试里被关掉了（settings['win7Agent.checkUpdatesOnStartup']=false），
   * 否则每次跑冒烟都会去请求 GitHub。 */
  settings['win7Agent.updateRepo'] = 'not a repo';
  lastWarningText = '';
  const badSource = await commands['win7Agent.checkUpdate']();
  assert.strictEqual(badSource, false, 'an unusable update source must not report success');
  assert.ok(/更新源地址无法识别/.test(lastWarningText), 'the reason must be shown: ' + lastWarningText);

  settings['win7Agent.updateRepo'] = '';
  lastWarningText = '';
  await commands['win7Agent.checkUpdate']();
  assert.ok(/更新源地址为空/.test(lastWarningText), 'an empty source must say so: ' + lastWarningText);
  settings['win7Agent.updateRepo'] = 'dugudexiao-qq/ZSZ.Win7.VSCode.AIAgent';
  console.log('  PASS  update check reports a bad or empty source instead of failing silently');

  const info = runtime.getExtensionInfo();
  assert.strictEqual(info.name, 'ZSZ.Win7.VSCode.AIAgent');
  assert.strictEqual(info.author, 'dugudexiao');
  assert.strictEqual(info.version, manifest.version);
  await commands['win7Agent.about']();
  await commands['win7Agent.showPrompt']();
  await commands['win7Agent.manageRules']();
  await commands['win7Agent.importFile']();
  await commands['win7Agent.exportAnswer']();
  console.log('  PASS  new name, author and all rule/file commands run without a host');

  const added = await runtime.addMemoryRule('所有回答末尾加一句：已核对');
  assert.strictEqual(added.ok, true);
  assert.ok(runtime.getMemoryRules().indexOf('所有回答末尾加一句：已核对') !== -1);
  assert.ok(Array.isArray(globalStore['win7Agent.memoryRules']), 'rules must be persisted to globalState');
  assert.strictEqual(runtime.getRuleSummary().memoryCount, 1);
  console.log('  PASS  a standing rule is remembered and persisted in globalState');

  /* v1.18.1：工作区规则按工作区隔离，换工作区自然读不到上一份。
   * 关键验证：不是"切换时删除了旧规则"，而是键随路径变化 ——
   * 所以切回来还能拿到（误关窗口不丢规则）。 */
  {
    await runtime.setWorkspaceRules(['本工作区禁用 var', '接口必须写注释']);
    assert.strictEqual(runtime.getWorkspaceRules().length, 2, 'workspace rules must persist');
    const key1 = runtime.workspaceKeyRoot();
    assert.ok(key1, 'opening a workspace must produce a fingerprint key');

    /* 模拟换工作区：路径变了 -> 指纹变了 -> 读到空的。 */
    const original = vscodeStub.workspace.workspaceFolders;
    vscodeStub.workspace.workspaceFolders = [{ uri: { fsPath: 'c:/another/workspace' }, name: 'other' }];
    assert.strictEqual(runtime.getWorkspaceRules().length, 0,
      'a different workspace must NOT see the previous workspace rules');
    assert.notStrictEqual(runtime.workspaceKeyRoot(), key1, 'the fingerprint must change with the path');

    /* 切回来：规则还在（这是有意的 —— 误关窗口不该丢规则）。 */
    vscodeStub.workspace.workspaceFolders = original;
    assert.strictEqual(runtime.getWorkspaceRules().length, 2,
      'switching back must still find the rules (closing a folder is not deleting them)');

    /* 清空只影响本工作区。 */
    await runtime.setWorkspaceRules([]);
    assert.strictEqual(runtime.getWorkspaceRules().length, 0);
    assert.ok(runtime.getMemoryRules().length > 0, 'clearing workspace rules must not touch long-term rules');
    console.log('  PASS  workspace rules are scoped by workspace and die with it');
  }

  /* v1.20.0：后台会话跑完时，会话列表要能报出"完成未读"。
   *
   * 这是"两个对话并行 + 切回来"的核心：A 在跑、用户切到 B、A 在此期间结束，
   * 此时 A 应当被标记为 unreadDone，切换按钮才有东西可提示。
   * 用户一旦切过去看，标记必须清掉 —— 否则红点永远不消失。 */
  {
    registeredProvider.newSession();
    const bId = registeredProvider._activeId;
    /* 造一个后台会话 A：切走之后它就不在 active 上了。 */
    registeredProvider.newSession();
    const aId = registeredProvider._activeId;
    registeredProvider.switchSession(bId);
    assert.strictEqual(registeredProvider._activeId, bId, 'switching must move the active pointer');

    /* 模拟 A 在后台跑完（_endTurn 是结束一轮的统一出口）。 */
    const runA = registeredProvider._run(aId);
    runA.cts = { token: {}, dispose: function () {} };
    registeredProvider._endTurn({ sid: aId, run: runA, broadcast: false, released: false });

    const items = registeredProvider._sessionItems();
    const a = items.filter(function (s) { return s.id === aId; })[0];
    const b = items.filter(function (s) { return s.id === bId; })[0];
    assert.ok(a && a.unreadDone === true, 'a session finishing in the background must be flagged unread');
    assert.ok(b && b.unreadDone === false, 'the session you are looking at must NOT be flagged');

    /* 切过去 = 看过了，标记要消失。 */
    registeredProvider.switchSession(aId);
    const after = registeredProvider._sessionItems().filter(function (s) { return s.id === aId; })[0];
    assert.strictEqual(after.unreadDone, false, 'switching to it must clear the unread flag');
    console.log('  PASS  a session finishing in the background is flagged, and cleared when switched to');
  }

  /* v1.23.0：会话级经验只属于当前对话，跟着会话对象走。 */
  {
    registeredProvider.newSession();
    const aId = registeredProvider._activeId;
    const added = registeredProvider.addSessionLesson(aId, '本对话注释都用中文');
    assert.strictEqual(added.ok, true, 'adding a session lesson must succeed');
    assert.strictEqual(registeredProvider._sessionLessons(aId).length, 1);

    registeredProvider.newSession();
    const bId = registeredProvider._activeId;
    assert.notStrictEqual(bId, aId, 'a new session must be a different conversation');
    assert.strictEqual(registeredProvider._sessionLessons(bId).length, 0,
      'a new conversation must NOT inherit the other conversation\'s lessons');
    /* 回到 A，经验还在（存在会话对象里，不是全局）。 */
    registeredProvider.switchSession(aId);
    assert.strictEqual(registeredProvider._sessionLessons(aId).length, 1,
      'switching back must restore that conversation\'s lessons');
    assert.ok(/本对话注释都用中文/.test(registeredProvider._sessionLessons(aId)[0].text));

    /* 删除 A：会话连同它的经验一起消失，B 不受影响。 */
    registeredProvider.deleteSession(aId);
    assert.strictEqual(registeredProvider._findSession(aId), null, 'deleting the session must remove it');
    assert.strictEqual(registeredProvider._sessionLessons(bId).length, 0,
      'the other conversation must be untouched by the deletion');
    console.log('  PASS  session lessons are isolated per conversation and vanish when it is deleted');
  }

  /* v1.20.1：两个 VS Code 窗口开不同工作区时，会话不能互相串。
   *
   * 这不是"两个 webview 在同一个进程里"的问题 —— 那是两个独立的扩展宿主，
   * 但 globalState 是按扩展存的、不按窗口。所以只要存储键不分工作区，
   * A 窗口就能看到 B 窗口的对话。
   *
   * 这里验证的是分区本身：不同工作区算出的区不同，同一工作区稳定。
   * （路径大小写、斜杠方向不同也要算同一个区 —— Windows 上这是常态。） */
  {
    const saved = vscodeStub.workspace.workspaceFolders;

    vscodeStub.workspace.workspaceFolders = [{ uri: { fsPath: 'C:/proj/a' } }];
    const zoneA = runtime.currentZone();
    vscodeStub.workspace.workspaceFolders = [{ uri: { fsPath: 'C:/proj/b' } }];
    const zoneB = runtime.currentZone();
    assert.notStrictEqual(zoneA, zoneB, 'two different workspaces must map to different zones');

    /* 同一路径换个写法：大小写、反斜杠，必须还是同一个区。 */
    vscodeStub.workspace.workspaceFolders = [{ uri: { fsPath: 'c:\\PROJ\\A' } }];
    assert.strictEqual(runtime.currentZone(), zoneA,
      'the same folder written differently must land in the same zone');

    /* 没有工作区（单文件窗口）也不该和任何真实工作区撞。 */
    vscodeStub.workspace.workspaceFolders = undefined;
    const zoneNone = runtime.currentZone();
    assert.strictEqual(zoneNone, 'nofolder');
    assert.notStrictEqual(zoneNone, zoneA);

    vscodeStub.workspace.workspaceFolders = saved;
    console.log('  PASS  sessions are partitioned per workspace, so two windows never share them');
  }

  /* v1.20.1：分区不只是"键名不同"，要能证明两个区各读各的。
   *
   * 模拟用户的实际场景：工作区 A 里聊了几句并保存 → 换到工作区 B →
   * B 看到的必须是空的（不是 A 的对话）→ B 里聊自己的并保存 →
   * 切回 A，A 的对话还在，且没被 B 污染。 */
  {
    const saved = vscodeStub.workspace.workspaceFolders;

    vscodeStub.workspace.workspaceFolders = [{ uri: { fsPath: 'C:/proj/alpha' } }];
    const zoneAlpha = runtime.currentZone();
    runtime.saveSessions({ activeId: 'sa', items: [{ id: 'sa', title: 'A 的对话', updatedAt: 1, history: [{ role: 'user', content: 'A 里说的话' }] }] });
    runtime.flushSessions();
    await new Promise(function (r) { setTimeout(r, 350); });

    vscodeStub.workspace.workspaceFolders = [{ uri: { fsPath: 'C:/proj/beta' } }];
    const zoneBeta = runtime.currentZone();
    assert.notStrictEqual(zoneAlpha, zoneBeta, 'sanity: the two workspaces differ');
    const inBeta = runtime.getSessions();
    /* B 区里绝不能出现 A 的会话。允许它是空的，但不许含有 'sa'。 */
    assert.ok(!inBeta.items.some(function (s) { return s.id === 'sa'; }),
      'workspace B must not see workspace A sessions');

    runtime.saveSessions({ activeId: 'sb', items: [{ id: 'sb', title: 'B 的对话', updatedAt: 2, history: [{ role: 'user', content: 'B 里说的话' }] }] });
    runtime.flushSessions();
    await new Promise(function (r) { setTimeout(r, 350); });

    /* 切回 A：A 的对话必须完好，且不能混进 B 的。 */
    vscodeStub.workspace.workspaceFolders = [{ uri: { fsPath: 'C:/proj/alpha' } }];
    const backInA = runtime.getSessions();
    assert.ok(backInA.items.some(function (s) { return s.id === 'sa'; }),
      'switching back must still find A sessions');
    assert.ok(!backInA.items.some(function (s) { return s.id === 'sb'; }),
      'A must never see B sessions');

    vscodeStub.workspace.workspaceFolders = saved;
    console.log('  PASS  two workspaces read and write their own sessions, never each other');
  }

  /* v1.11.16 regression: typing in the rules picker and hitting Enter used to be
   * a no-op (or worse, deleted whatever row the filter landed on). Enter must
   * now always mean "remember what I typed". */
  nextQuickPick = { type: '回答里不要用 emoji' };
  await commands['win7Agent.manageRules']();
  assert.ok(runtime.getMemoryRules().indexOf('回答里不要用 emoji') !== -1,
    'typing a rule in the picker + Enter must add it');
  assert.strictEqual(runtime.getMemoryRules().length, 2, 'existing rules must survive the add');

  nextQuickPick = { type: '回答里不要用 emoji' };
  await commands['win7Agent.manageRules']();
  assert.strictEqual(runtime.getMemoryRules().length, 2, 'the same text must not be added twice');

  nextQuickPick = { pick: 1 };
  nextConfirmAnswer = '删除';
  await commands['win7Agent.manageRules']();
  assert.strictEqual(runtime.getMemoryRules().length, 1, 'picking a row still deletes it after confirmation');
  assert.strictEqual(runtime.getMemoryRules()[0], '所有回答末尾加一句：已核对', 'the other rule must stay');

  nextQuickPick = { pick: 0 };
  nextConfirmAnswer = '取消';
  await commands['win7Agent.manageRules']();
  assert.strictEqual(runtime.getMemoryRules().length, 1, 'cancelling the delete confirmation must keep the rule');

  nextQuickPick = 'cancel';
  await commands['win7Agent.manageRules']();
  assert.strictEqual(runtime.getMemoryRules().length, 1, 'Esc must change nothing');
  console.log('  PASS  rules picker: typed text + Enter adds, duplicates are ignored, Esc is a no-op');

  const view = makeView();
  registeredProvider.resolveWebviewView(view);
  assert.ok(/nonce-/.test(view.webview.html), 'CSP nonce must be present');
  assert.ok(/chat\.js/.test(view.webview.html) && /chat\.css/.test(view.webview.html), 'webview assets must be referenced');
  assert.ok(/markdown\.js/.test(view.webview.html), 'markdown renderer must be injected into the webview');
  assert.ok(/ZSZ\.Win7\.VSCode\.AIAgent/.test(view.webview.html), 'new app name must be in the webview');
  ['id="rules"', 'id="progress"', 'id="messages"', 'id="importbtn"', 'id="exportbtn"',
    'id="menuToggle"', 'id="menu"', 'id="flagPerm"', 'id="flagConfirm"', 'id="flagSubtask"',
    'id="sessionBtn"', 'id="sessionMenu"', 'id="keybtn"', 'id="clear"',
    'id="queue"', 'id="panelbtn"', 'id="endpoint"', 'id="settings"'].forEach(function (id) {
    assert.ok(view.webview.html.indexOf(id) !== -1, 'webview must contain ' + id);
  });
  /* v1.13.5：最小化按钮有 bug，整个入口撤掉，不再留状态栏恢复项。 */
  assert.ok(view.webview.html.indexOf('id="minimize"') === -1,
    'the buggy minimize button must be gone from the header');
  assert.strictEqual(statusItems.length, 0, 'no minimize flow means no restore entry');

  /* 编辑器标签关闭 / 面板重建会销毁 webview：后台运行中重新打开，历史和
   * 本轮已生成的片段都要回来，不能只剩一个空面板。 */
  const mainMessageHandler = viewMessageHandler;
  registeredProvider._history.push({ role: 'user', content: 'reopen-resume-check' });
  registeredProvider._setBusy(true);
  registeredProvider._trackMemory({ type: 'start' });
  registeredProvider._trackMemory({ type: 'delta', text: 'already generated' });
  const midView = makeView();
  registeredProvider.resolveWebviewView(midView);
  const resumeMark = events.length;
  await viewMessageHandler({ type: 'ready' });
  const resumeEvents = events.slice(resumeMark);
  assert.ok(resumeEvents.some(function (e) {
    return e.type === 'replay' && e.items.some(function (m) { return m.content === 'reopen-resume-check'; });
  }), 'a fresh view must receive persisted history even while busy');
  assert.ok(resumeEvents.some(function (e) { return e.type === 'delta' && e.text === 'already generated'; }),
    'and then the partial in-flight answer, not a blank transcript');
  registeredProvider._history.pop();
  registeredProvider._setBusy(false);
  registeredProvider._liveReply = 0;
  registeredProvider._liveReplyText = '';
  /* 这个额外视图只用于恢复断言；留着会让后续共享 events 数组收到双份。 */
  registeredProvider._views = registeredProvider._views.filter(function (entry) {
    return entry.webview !== midView.webview;
  });
  viewMessageHandler = mainMessageHandler;
  console.log('  PASS  minimize is gone, but a reopened view still resumes the live transcript');

  const rowHtml = (view.webview.html.match(/<div class="row">([\s\S]*?)<\/div>/) || [])[1] || '';
  /* 记忆容量条必须在对话顶端（hdr 之后、messages 之前），常驻可见；
   * 藏进菜单或放在滚动区里都看不见。 */
  assert.ok(/id="membar"[\s\S]*id="memfill"[\s\S]*id="messages"/.test(view.webview.html),
    'the memory bar must sit between the header and the transcript');
  /* v1.15.0：定时任务与待发送合成一张任务队列，仍在对话区上方、不在输入框里。 */
  assert.ok(/id="tasklist"[\s\S]*id="taskitems"[\s\S]*id="messages"/.test(view.webview.html),
    'the task queue must sit above the transcript, not inside the composer');
  assert.ok(rowHtml.indexOf('id="keybtn"') === -1, 'Set key must not sit among the composer buttons any more');
  assert.ok(rowHtml.indexOf('id="newchat"') === -1,
    'the separate new-chat button must be gone (new chat lives at the top of the session list)');
  assert.ok(rowHtml.indexOf('id="sessionBtn"') !== -1 && rowHtml.indexOf('id="sessionMenu"') !== -1,
    'session switcher + its list must sit in the composer row');
  assert.ok(/id="stop"[^>]*>[^<]*<\/button>\s*<button id="schedbtn"/.test(rowHtml),
    '定时 must sit right after Send/Stop in the composer row (it used to hide in the menu)');
  assert.ok(rowHtml.indexOf('id="schedbtn"') !== -1, '定时 must be part of the composer row');
  assert.ok(rowHtml.indexOf('切换对话') !== -1,
    'the switcher label must be the fixed text 切换对话 (a long session title widened it and wrapped the row)');
  assert.ok(rowHtml.indexOf('<select') === -1, 'native select must be gone (it ignores the theme on Win7)');
  assert.ok(view.webview.html.indexOf('id="changesbtn"') === -1, 'change-ledger menu button must be removed');
  assert.ok(view.webview.html.indexOf('id="thoughts"') === -1,
    'the top thoughts drawer must be gone (thoughts render inline as segments since 1.9.0)');
  // 版本号跟着 package.json 走，避免每次发版都要改断言（之前漏改过一次）。
  const stampVer = manifest.version.replace(/\./g, '\\.');
  assert.ok(new RegExp('src="[^"]*chat\\.js\\?v=' + stampVer + '-\\d+"').test(view.webview.html),
    'script src must carry a build-stamp query so a same-folder upgrade cannot serve a cached old chat.js');
  assert.ok(new RegExp('chat\\.css\\?v=' + stampVer + '-\\d+').test(view.webview.html) &&
    new RegExp('markdown\\.js\\?v=' + stampVer + '-\\d+').test(view.webview.html),
    'css and markdown loader must carry the build-stamp query too');
  assert.ok(/"repository"[^}]*github\.com\/dugudexiao-qq\/ZSZ\.Win7\.VSCode\.AIAgent/.test(require('fs').readFileSync(path.join(__dirname, '..', 'package.json'), 'utf8')),
    'package.json must point at the public repository (marketplace shows the link)');
  assert.ok(view.webview.html.indexOf('© ' ) !== -1 && view.webview.html.indexOf('MIT') !== -1,
    'the panel menu must carry the (c) author / MIT copyright line (v1.9.3)');
  /* ---- v1.10.0 UI wiring: profiles menu entry, snapshot row, compaction hook ---- */
  assert.ok(view.webview.html.indexOf('id="profiles"') !== -1,
    'the menu must expose the model-profile switcher button');
  {
    const chatJs = require('fs').readFileSync(path.join(__dirname, '..', 'media', 'chat.js'), 'utf8');
    assert.ok(chatJs.indexOf("case 'snapshot'") !== -1, 'chat.js must render the snapshot revert row');
    assert.ok(chatJs.indexOf('.snap-undo') !== -1 && chatJs.indexOf("type: 'revertSnapshot'") !== -1,
      'chat.js must delegate clicks on the snapshot undo button back to the host');
    assert.ok(chatJs.indexOf("type: 'profiles'") !== -1, 'chat.js must wire the profiles menu button');
    const cvSrc = require('fs').readFileSync(path.join(__dirname, '..', 'src', 'chatView.js'), 'utf8');
    assert.ok(cvSrc.indexOf('compactIfNeeded') !== -1, 'the host must attempt context compaction before each run');
    assert.ok(cvSrc.indexOf('_revertSnapshot') !== -1, 'the host must handle revertSnapshot messages');
    assert.ok(cvSrc.indexOf('snapshots: snap') !== -1, 'the host must share a snapshot array with runAgent');
    const agSrc = require('fs').readFileSync(path.join(__dirname, '..', 'src', 'agent.js'), 'utf8');
    assert.ok(agSrc.indexOf('captureBefore') !== -1, 'write tools must capture a pre-write snapshot');
  }
  const segChatJs = require('fs').readFileSync(path.join(__dirname, '..', 'media', 'chat.js'), 'utf8');
  assert.ok(segChatJs.indexOf('addThoughtSeg') !== -1 && segChatJs.indexOf('addToolCallSeg') !== -1,
    'thoughts and tool calls must render as interleaved inline segments');
  assert.ok(/messagesEl\.addEventListener\('click'[\s\S]*seg-toggle/.test(segChatJs),
    'segment expand/collapse must use event delegation (survives innerHTML snapshot restore)');
  assert.ok(/class="menu" hidden/.test(view.webview.html), 'dropdown menu must start collapsed');
  assert.ok(!/class="subhdr"/.test(view.webview.html), 'old two-row sub-header must be gone');
  assert.ok(viewMessageHandler, 'message handler must be attached');

  /* 徽章上的模型名只在挂载/每轮结束时推。用户把 llama.cpp 换成新模型后，
   * 面板一直挂着旧名字（请求其实已经用新配置）。设置变了必须重推状态。 */
  {
    const modelBefore = settings['win7Agent.model'];
    await viewMessageHandler({ type: 'ready' });
    await new Promise(function (r) { setTimeout(r, 30); });
    const statesBefore = events.filter(function (m) { return m.type === 'state'; }).length;
    settings['win7Agent.model'] = 'intranet-qwen-72b';
    assert.ok(typeof configChangeHandler === 'function', 'activate must subscribe to configuration changes');
    configChangeHandler({
      affectsConfiguration: function (key) { return key === 'win7Agent'; }
    });
    await new Promise(function (r) { setTimeout(r, 50); });
    const states = events.filter(function (m) { return m.type === 'state'; });
    assert.ok(states.length > statesBefore, 'a settings change must push a fresh state to the panel');
    assert.strictEqual(states[states.length - 1].model, 'intranet-qwen-72b',
      'the badge must show the model that is actually configured, not the old llama.cpp');
    settings['win7Agent.model'] = modelBefore;
    console.log('  PASS  editing the model in settings repaints the panel badge');
  }

  /* 如果用户改的是「用户设置」，而工作区 settings.json 里还有旧值，生效的
   * 仍然是工作区那份。徽章显示生效值没错，但必须说明另一处没生效，
   * 否则用户只会觉得「改了半天还是 llama.cpp」。 */
  {
    scoped.global['win7Agent.model'] = 'llama.cpp';
    scoped.workspace['win7Agent.model'] = 'qwen2.5-72b-instruct';
    configChangeHandler({ affectsConfiguration: function (k) { return k === 'win7Agent'; } });
    await new Promise(function (r) { setTimeout(r, 50); });
    const states = events.filter(function (m) { return m.type === 'state'; });
    const last = states[states.length - 1];
    assert.strictEqual(last.model, 'qwen2.5-72b-instruct', 'the higher-priority scope must win');
    assert.ok(/用户设置/.test(last.modelNote || ''),
      'the tooltip must name the setting that did not take effect: ' + last.modelNote);
    delete scoped.global['win7Agent.model'];
    delete scoped.workspace['win7Agent.model'];
    console.log('  PASS  a shadowed model setting is reported, not silently ignored');
  }
  console.log('  PASS  webview has CSP, assets, compact header + dropdown menu, and all controls');

  /* ---- 会话：新开、切回，history 各自独立 ---- */
  events.length = 0;
  const sessionOf = function (type) { return events.filter(function (m) { return m.type === type; }).pop(); };
  await viewMessageHandler({ type: 'newSession' });
  const listMsg = sessionOf('sessions');
  assert.ok(listMsg && listMsg.items.length >= 2, 'newSession must publish the session list');
  const freshId = listMsg.activeId;
  const olderId = listMsg.items.filter(function (s) { return s.id !== freshId; })[0].id;
  assert.notStrictEqual(registeredProvider._history, registeredProvider._findSession(olderId).history,
    'a new session must not share history with the previous one');
  await viewMessageHandler({ type: 'switchSession', id: olderId });
  const switched = sessionOf('sessions');
  assert.strictEqual(switched.activeId, olderId, 'switch must move the active session');
  assert.strictEqual(registeredProvider._history, registeredProvider._findSession(olderId).history,
    '_history must follow the active session');
  const replayMsg = sessionOf('replay');
  assert.ok(replayMsg && Array.isArray(replayMsg.items),
    'switching sessions must replay the persisted history into the webview (v1.11.4), or the panel looks empty');
  /* v1.15.9 起保存有 200ms 合并窗口，等够再断言。 */
  await new Promise(function (r) { setTimeout(r, 350); });
  /* v1.15.9：会话不再整块写一个键，改成「索引 + 每会话一项」，
   * 而且只写变了的那几个。这里验证新格式确实落地了。
   *
   * v1.20.1：键名带上工作区分区前缀，所以不能写死 'win7Agent.sessionIndex'。
   * 用当前区去拼，同时也顺带验证了"写到了本区、没写到全局"。 */
  const zone = runtime.currentZone();
  const zoneIndexKey = 'win7Agent.zone.' + zone + '.index';
  const sessIndex = globalStore[zoneIndexKey];
  assert.ok(sessIndex && Array.isArray(sessIndex.order) && sessIndex.order.length,
    'the session index must be persisted under the workspace zone: ' +
    JSON.stringify(Object.keys(globalStore).filter(function (k) { return k.indexOf('win7Agent.zone.') !== -1; })));
  /* 全局旧键不该再被写：写它就等于又让两个窗口共享了。 */
  assert.ok(!globalStore['win7Agent.sessionIndex'],
    'writes must not go to the shared global key any more');
  /* 增量语义：内容没变的会话不该被重写。用一个写入计数器验证，
   * 这是"减少 IO"这个改动的核心，不能只靠代码看起来对。 */
  const wkey = 'win7Agent.zone.' + zone + '.session.' + sessIndex.order[0];
  const beforeItem = globalStore[wkey];
  await new Promise(function (r) { setTimeout(r, 300); });
  registeredProvider._saveSessions();
  await new Promise(function (r) { setTimeout(r, 350); });
  assert.strictEqual(globalStore[wkey], beforeItem,
    'an unchanged session object must not be re-written (that was the whole point of the change)');

  const sessFirstId = sessIndex.order[0];
  const sessFirstItem = globalStore['win7Agent.zone.' + zone + '.session.' + sessFirstId];
  assert.ok(sessFirstItem && sessFirstItem.id === sessFirstId, 'each session must be stored under its own key');
  assert.ok(Array.isArray(sessFirstItem.history), 'the per-session record must carry the history');
  assert.strictEqual(globalStore['win7Agent.sessions'], undefined,
    'the old all-in-one key must no longer be written (that was the 3.2 MB block rewrite)');

  /* v1.18.0：多会话并行。
   * 三个必须成立的性质，缺一条就会串会话或丢任务：
   *  ① 会话 A 在跑时切到 B 不被拒；
   *  ② A 的运行态不会因为切走而消失（它还在跑）；
   *  ③ A 的回答写进 A 的历史，不会落到 B 上。 */
  {
    const sidA = registeredProvider._activeId;
    const histA = registeredProvider._findSession(sidA).history;
    const lenABefore = histA.length;
    /* 手工把一个"运行中"标记放到 A 上，模拟它正在跑一轮。 */
    registeredProvider._runs[sidA] = registeredProvider._runs[sidA] || {};
    registeredProvider._runs[sidA].cts = { cancel: function () {}, dispose: function () {}, token: { isCancellationRequested: false } };

    /* 切到另一个会话：以前这里会回一句"正在回复，等这一轮结束"。 */
    const otherId = registeredProvider._sessions.filter(function (s) { return s.id !== sidA; })[0].id;
    registeredProvider.switchSession(otherId);
    assert.strictEqual(registeredProvider._activeId, otherId,
      'switching while a session is busy must be allowed (v1.18.0)');
    assert.ok(registeredProvider.isSessionBusy(sidA),
      'the original session must STILL be running after we switched away');
    assert.ok(!registeredProvider.isSessionBusy(otherId),
      'the newly active session must not inherit the busy flag');

    /* 列表要能告诉前端哪些会话在跑。 */
    const items = registeredProvider._sessionItems();
    const itemA = items.filter(function (s) { return s.id === sidA; })[0];
    assert.ok(itemA && itemA.running === true, 'the session list must flag the running session');

    /* A 的历史在这期间不能被别人动。 */
    assert.strictEqual(histA.length, lenABefore, 'switching must not append to the other session history');

    /* 清理：把手工令牌收掉，免得影响后续用例。 */
    registeredProvider._runs[sidA].cts = null;
    registeredProvider.switchSession(sidA);
  }

  /* v1.24.2：切到空闲会话后发消息，不能被打回队列。
   * 根因：视图 entry.sessionId 在首次 ready 时钉死成当时的 activeId，
   * 切换后不重绑，_beginTurn 仍按旧会话算 —— 旧会话在跑就被 queueRejected
   * 打回前端队列，用户看到的就是"新对话也要排队"。 */
  {
    /* 记下进入本块时的 active，测完恢复，避免影响后面的删除用例。 */
    const sidBeforeRebind = registeredProvider._activeId;
    /* 起步会话 A：视图钉死到它，并让它忙起来。 */
    const sidA2 = registeredProvider._activeId;
    const viewEntry = registeredProvider._views[0];
    assert.ok(viewEntry, 'a view must be attached for this assertion');
    viewEntry.sessionId = sidA2;
    const runA2 = registeredProvider._run(sidA2);
    runA2.cts = { token: {}, cancel: function () {}, dispose: function () {} };

    /* 用户新开对话 B：newSession 必须把视图重绑到 B。 */
    registeredProvider.newSession();
    const sidB2 = registeredProvider._activeId;
    assert.notStrictEqual(sidB2, sidA2, 'newSession must switch to a different conversation');
    assert.strictEqual(viewEntry.sessionId, sidB2,
      'newSession must rebind the view to the new conversation');
    assert.ok(!registeredProvider.isSessionBusy(sidB2), 'the new conversation must be idle');

    /* 打回队列的两个前提：视图仍锚定忙着的 A、B 自己不忙。重绑后前者已消除：
     * _beginTurn 优先用 entry.sessionId，现在它指向空闲的 B，不会被 queueRejected。 */
    assert.strictEqual(viewEntry.sessionId, sidB2, 'view must point at the idle conversation');
    assert.ok(registeredProvider.isSessionBusy(sidA2) === true,
      'the background conversation A must remain busy throughout');
    assert.ok(!registeredProvider.isSessionBusy(sidB2), 'B must stay idle so its send is accepted');

    /* switchSession 路径：切到一个非当前的会话也要重绑视图。 */
    const sidC2 = registeredProvider._sessions.filter(function (s) {
      return s.id !== registeredProvider._activeId;
    })[0].id;
    registeredProvider.switchSession(sidC2);
    assert.strictEqual(viewEntry.sessionId, sidC2,
      'switchSession must rebind the view to the conversation being switched to');

    /* 清理：释放手工令牌，恢复进入本块时的 active 会话。 */
    registeredProvider._runs[sidA2].cts = null;
    if (registeredProvider._findSession(sidBeforeRebind)) {
      registeredProvider.switchSession(sidBeforeRebind);
    }
    console.log('  PASS  new/switch session rebinds the view so new messages are not queued');
  }

  /* v1.24.3：改名要落到指定会话、并立刻刷新列表。 */
  {
    const target = registeredProvider._sessions[1] || registeredProvider._sessions[0];
    const oldTitle = target.title;
    nextInputBoxValue = '  周报  核对  ';   // 多空格要被压成一个
    events.length = 0;
    await viewMessageHandler({ type: 'renameSession', id: target.id });
    assert.strictEqual(target.title, '周报 核对', 'rename must trim/collapse whitespace and persist on the target session');
    const renamed = events.filter(function (m) { return m.type === 'sessions'; }).pop();
    assert.ok(renamed && renamed.items.some(function (s) {
      return s.id === target.id && s.title === '周报 核对';
    }), 'rename must republish the session list immediately');
    /* 空名字要被拒，保留原标题。 */
    nextInputBoxValue = '   ';
    await viewMessageHandler({ type: 'renameSession', id: target.id });
    assert.strictEqual(target.title, '周报 核对', 'blank rename must be rejected');
    nextInputBoxValue = undefined;          // 取消（Esc）
    await viewMessageHandler({ type: 'renameSession', id: target.id });
    assert.strictEqual(target.title, '周报 核对', 'cancelled rename must be a no-op');
    /* 复位标题，免得污染后续依赖标题的用例。 */
    registeredProvider.renameSession(target.id, oldTitle || '新对话');
    console.log('  PASS  renameSession updates the target title, trims whitespace and republishes');
  }

  /* v1.24.3：后台会话的 done/error 绝不能作为控制消息串到正在显示别的会话的视图。
   * 修复前它们在 CONTROL 集合里全广播，前端零 sid 检查 → A 的收尾把 B 的
   * 思考过程错误收口。修复后按 sid 定向：非归属视图只收到 bgActivity。 */
  {
    const viewEntry = registeredProvider._views[0];
    assert.ok(viewEntry, 'a view must be attached');
    const sidFront = registeredProvider._activeId;
    viewEntry.sessionId = sidFront;
    const sidBack = registeredProvider._sessions.filter(function (s) {
      return s.id !== sidFront;
    })[0].id;
    events.length = 0;
    registeredProvider._emitTurn(sidBack, false, { type: 'done' }, false);
    registeredProvider._emitTurn(sidBack, false, { type: 'error', text: '后台失败' }, false);
    const bodyToFront = events.filter(function (m) {
      return (m.type === 'done' || m.type === 'error') && String(m.sid) === String(sidBack);
    });
    assert.strictEqual(bodyToFront.length, 0,
      'background session done/error must NOT be delivered as control events to the front view');
    const pings = events.filter(function (m) {
      return m.type === 'bgActivity' && String(m.sid) === String(sidBack);
    });
    assert.ok(pings.length >= 2,
      'background session must send bgActivity pings so the list refreshes (done + error)');
    console.log('  PASS  background done/error are downgraded to bgActivity, no cross-talk to front screen');
  }

  /* 删除：删掉非当前会话只减一条；删掉当前会话要切到剩下的第一个 */
  const before = switched;
  events.length = 0;
  assert.ok(before.items.length >= 2, 'need at least two sessions to test deletion');
  const victim = before.items.filter(function (s) { return s.id !== before.activeId; })[0].id;
  await viewMessageHandler({ type: 'deleteSession', id: victim });
  const afterDel = sessionOf('sessions');
  assert.ok(afterDel && !afterDel.items.some(function (s) { return s.id === victim; }),
    'deleteSession must drop that conversation from the list');
  assert.strictEqual(afterDel.activeId, before.activeId, 'deleting an idle conversation must not switch the active one');

  events.length = 0;
  const activeNow = afterDel.activeId;
  await viewMessageHandler({ type: 'deleteSession', id: activeNow });
  const afterActiveDel = sessionOf('sessions');
  assert.ok(afterActiveDel, 'deleting the active conversation must republish the list');
  assert.ok(afterActiveDel.items.length >= 1, 'the list can never end up empty');
  assert.notStrictEqual(afterActiveDel.activeId, activeNow, 'active id must move to a surviving conversation');
  assert.strictEqual(registeredProvider._history,
    registeredProvider._findSession(afterActiveDel.activeId).history,
    'history must follow the surviving active conversation');
  const delReplay = sessionOf('replay');
  assert.ok(delReplay && Array.isArray(delReplay.items),
    'deleting the active conversation must replay the surviving history');
  console.log('  PASS  conversations: new session, switch back, delete (idle + active), histories stay separate');

  /* 重启后重新挂载：挂载瞬间的 replay 往往赶在 webview 注册监听之前，丢掉就
   * 白屏。webview 报 ready 后必须再定向补一次，否则「关掉 VS Code 再打开，
   * 刚才的对话不见了」。 */
  registeredProvider._history.push({ role: 'user', content: '重启前说过的一句话' });
  registeredProvider._touchSessionTitle('重启前说过的一句话');
  /* v1.15.9：保存有 200ms 合并窗口，模拟重启前要等它落盘。 */
  await new Promise(function (r) { setTimeout(r, 350); });
  const ChatViewProviderCtor = require('../src/chatView').ChatViewProvider;
  const prevHandler = viewMessageHandler;
  const reloaded = new ChatViewProviderCtor(registeredProvider._extensionUri);
  const reloadView = makeView();
  reloaded.resolveWebviewView(reloadView);
  events.length = 0;
  await viewMessageHandler({ type: 'ready' });
  viewMessageHandler = prevHandler;
  const readyReplay = events.filter(function (m) { return m.type === 'replay'; }).pop();
  assert.ok(readyReplay, 'a cold webview must receive the persisted transcript on ready');
  assert.ok(readyReplay.items.length > 0, 'the replay must carry what was said before the restart');
  assert.ok(readyReplay.items.some(function (it) { return it.role === 'user' && it.content; }),
    'the replayed transcript must include the earlier user turns');
  reloaded._views.forEach(function (v) { assert.ok(v.webview); });
  console.log('  PASS  a restarted panel replays the saved conversation once the webview is ready');

  /* v1.22.0：Stop 竞态回归。带 sid 停一个已结束的会话，绝不能误停当前正在
   * 跑的另一轮。用真实方法实现（借原型 + 最小实例），不靠正则猜。 */
  {
    const probe = Object.create(ChatViewProviderCtor.prototype);
    probe._activeId = 'B';
    let bCancelled = false;
    let aCancelled = false;
    probe._runs = Object.create(null);
    probe._runs.B = { cts: { cancel: function () { bCancelled = true; }, dispose: function () {} },
      liveText: '', liveReply: 0, liveExtra: 0, startedAt: 0 };
    /* A 已结束：没有 run。 */
    probe._stopSession('A');
    assert.strictEqual(bCancelled, false,
      'stopping a finished session must NOT cancel the other running session');
    /* A 正在跑：带 sid 必须精确命中自己。 */
    probe._runs.A = { cts: { cancel: function () { aCancelled = true; }, dispose: function () {} },
      liveText: '', liveReply: 0, liveExtra: 0, startedAt: 0 };
    probe._stopSession('A');
    assert.strictEqual(aCancelled, true, 'stop with an explicit sid must cancel that session');
    assert.strictEqual(bCancelled, false, 'stopping A must still leave B untouched');
    console.log('  PASS  Stop targets only its own session; a finished session cannot cancel another');
  }

  const fs = require('fs');
  const chatJs = fs.readFileSync(path.join(__dirname, '..', 'media', 'chat.js'), 'utf8');
  const chatCss = fs.readFileSync(path.join(__dirname, '..', 'media', 'chat.css'), 'utf8');
  assert.ok(/conclusion-done/.test(chatJs) && /conclusion-flag/.test(chatJs), 'done handler must flag the final answer');
  assert.ok(/hadError/.test(chatJs), 'failed runs must not be completion-flagged');
  /* v1.13.7：完成态收敛成冷色语义变量，不再把整段回答染成亮绿。
   * 正文保持默认前景色，只有左侧竖线换强调色 + 一枚低调标签。 */
  assert.ok(/--c-accent:\s*var\(--vscode-textLink-foreground/.test(chatCss),
    'a single cool accent variable must replace the scattered green');
  assert.ok(!/testing-iconPassed|#89d185/.test(chatCss),
    'the old bright-green conclusion colour must be gone');
  const doneBlock = (chatCss.match(/\.msg\.assistant\.conclusion-done\s*\{([^}]*)\}/) || [])[1] || '';
  assert.ok(/border-left-color:\s*var\(--c-accent\)/.test(doneBlock),
    'done state must mark the left rule, not recolour the body text');
  assert.ok(!/(^|[\s;])color:/.test(doneBlock),
    'the answer body must keep its normal foreground colour');
  const flagBlock = (chatCss.match(/\.conclusion-flag\s*\{([^}]*)\}/) || [])[1] || '';
  assert.ok(/color:\s*var\(--c-accent\)/.test(flagBlock) && /font-size:\s*10px/.test(flagBlock),
    'completion flag must be a restrained accent tag');
  console.log('  PASS  completion is a subtle accent rule/tag, not a wall of green; failures stay red');

  const agentJs = fs.readFileSync(path.join(__dirname, '..', 'src', 'agent.js'), 'utf8');
  /* v1.19.2：工具说明文案搬到了 promptText.js。 */
  const promptTextJs = fs.readFileSync(path.join(__dirname, '..', 'src', 'promptText.js'), 'utf8');
  assert.ok(/case 'createFile'/.test(agentJs) && /async function createFileTool/.test(agentJs), 'createFile tool must be implemented and dispatched');
  assert.ok(/mkdirSync/.test(agentJs) && /recursive: true/.test(agentJs), 'createFile must create missing parent directories');
  assert.ok(/createFile/.test(promptTextJs) && /工具能力/.test(promptTextJs), 'createFile must be gated by constraints and always advertised in the prompt');
  const basePrompt = manifest.contributes.configuration.properties['win7Agent.systemPrompt'].default;
  assert.ok(/createFile/.test(basePrompt), 'default system prompt must mention createFile');
  assert.ok(/以下方「工具能力」/.test(basePrompt),
    'the base prompt must defer tool details to the injected section instead of duplicating them');
  assert.ok(basePrompt.length < 700,
    'the base prompt must stay short; tool capabilities are injected separately: ' + basePrompt.length);
  assert.ok(/先给结论/.test(basePrompt) && /直接选合理默认方案/.test(basePrompt),
    'the base prompt must keep the action-first / conclusion-first behaviour');
  console.log('  PASS  createFile tool is implemented, gated, and discoverable in the prompt');

  assert.ok(/emitAwaiting/.test(agentJs), 'agent must emit an awaiting signal before confirmation dialogs');
  assert.ok(!/confirmWriteAction/.test(agentJs), 'v1.15.3: no per-write modal; plan mode replaced it');
  assert.ok(/showWarningMessage/.test(agentJs) && /case 'awaiting'/.test(chatJs),
    'confirmation dialogs and their yellow awaiting signal must remain');
  assert.ok(/case 'awaiting'/.test(chatJs) && /ptext awaiting/.test(chatJs), 'webview must render awaiting text in yellow');
  assert.ok(/\.ptext\.awaiting/.test(chatCss) && /\.msg\.awaiting/.test(chatCss) && /editorWarning-foreground/.test(chatCss), 'yellow awaiting styling must exist');
  console.log('  PASS  pending confirmations are signalled in amber (accent done / red error intact)');

  assert.ok(/function enqueue\(/.test(chatJs) && /function pumpQueue\(/.test(chatJs) &&
    /function renderTasks\(/.test(chatJs) && /queueRejected/.test(chatJs),
    'input must be queued while busy, with editable/reorderable entries (v1.15.0: both live in the task queue)');
  // v1.7.9：粘贴兜底与拖拽引用必须在 webview 和宿主两侧同时存在
  assert.ok(/addEventListener\('paste'/.test(chatJs) && /insertTextAtCaret/.test(chatJs) &&
    /addEventListener\('drop'/.test(chatJs) && /type: 'dropFiles'/.test(chatJs),
    'webview must take over paste and forward dropped files');
  assert.ok(/_resolveDrops/.test(fs.readFileSync(path.join(__dirname, '..', 'src', 'chatView.js'), 'utf8')),
    'host must resolve dropped files into workspace-relative @tokens');
  assert.ok(/subtaskMode/.test(chatJs) && /case 'subtask'/.test(chatJs), 'subtask progress must be visible in chat');
  assert.ok(/\.queue\s*\{/.test(chatCss) && /\.qitem\s*\{/.test(chatCss) && /\.msg\.subtask\s*\{/.test(chatCss),
    'queue and subtask UI styling must exist');
  assert.ok(/settingTarget/.test(fs.readFileSync(path.join(__dirname, '..', 'src', 'runtime.js'), 'utf8')),
    'toggles must write to the scope that actually wins');
  console.log('  PASS  editable input queue + subtask mode UI are wired');

  /* v1.8.0：导入的文件要出现在输入框上方（附件条），并且能被撤回；
   * 自动经验要有入口可管理。宿主与 webview 两侧都查，只有一侧存在等于没做。 */
  const chatViewSrcForAttach = fs.readFileSync(path.join(__dirname, '..', 'src', 'chatView.js'), 'utf8');
  assert.ok(/id="attachments"/.test(chatViewSrcForAttach) && /id="lessons"/.test(chatViewSrcForAttach),
    'composer must carry an attachment bar and a lessons menu entry');
  assert.ok(/function renderAttachments\(/.test(chatJs) && /case 'attachment'/.test(chatJs) &&
    /removeAttachment/.test(chatJs), 'webview must render and revoke imported files');
  assert.ok(/_removeAttachment/.test(chatViewSrcForAttach) && /attachmentRemoved/.test(chatViewSrcForAttach),
    'host must drop the imported content when the chip is removed');
  assert.ok(/\.attach-bar\s*\{/.test(chatCss) && /\.achip\s*\{/.test(chatCss) && /\.msg\.lesson\s*\{/.test(chatCss),
    'attachment bar and lesson notice must be styled');
  assert.ok(/manageLessons/.test(fs.readFileSync(path.join(__dirname, '..', 'extension.js'), 'utf8')),
    'lessons must be inspectable/deletable from a command');
  console.log('  PASS  imported files sit above the input box and auto-lessons have a manager');

  assert.ok(!/case 'change'/.test(chatJs) && !/function addChange\(/.test(chatJs) &&
    !/change-diffbtn/.test(chatCss), 'change-ledger chat UI must be removed');
  const chatViewSrc = fs.readFileSync(path.join(__dirname, '..', 'src', 'chatView.js'), 'utf8');
  assert.ok(!/case 'viewDiff'/.test(chatViewSrc) && !/showChangeDiff/.test(chatViewSrc) &&
    !/changeCount/.test(chatViewSrc), 'webview must no longer route viewDiff or expose the change count');
  console.log('  PASS  built-in change ledger UI is fully removed (v1.7.1)');

  assert.ok(/setMenu\(menuEl\.hidden\)/.test(chatJs), 'kebab button must toggle the dropdown');
  assert.ok(/Escape/.test(chatJs) && /setMenu\(false\)/.test(chatJs), 'Escape/outside click must close the dropdown');
  assert.ok(/\.menu\[hidden\]/.test(chatCss) && /\.menu-item/.test(chatCss), 'dropdown styling must exist');
  console.log('  PASS  compact dropdown opens on kebab, closes on outside click / Escape');

  await runtime.setApiKey('sk-smoke-test');
  await registeredProvider.postState();
  const state = events.filter(function (e) { return e.type === 'state'; }).pop();
  assert.strictEqual(state.hasKey, true);
  assert.strictEqual(state.author, 'dugudexiao');
  assert.strictEqual(state.version, manifest.version);
  assert.strictEqual(state.appName, 'ZSZ.Win7.VSCode.AIAgent');
  assert.strictEqual(state.timeoutSec, 1000);
  assert.ok(state.ruleCount >= 3, '2 default rules + 1 remembered rule');
  /* 记忆容量条的数据：字符占用 / 预算，且百分比必须由宿主算，前端只显示。
   * 用 agent 自己的裁剪结果作为「实际送入」，否则界面和真实上下文对不上。 */
  const mem = state.memory;
  assert.ok(mem && typeof mem === 'object', 'state must carry the context memory budget');
  assert.ok(mem.limit >= 2000, 'the budget must come from win7Agent.maxContextChars');
  assert.ok(mem.used > 0 && mem.messages > 0, 'a run has already happened, so memory must be in use');
  assert.strictEqual(mem.percent, Math.min(100, Math.round((mem.used / mem.limit) * 100)),
    'percent must be used/limit, not a free-form number');
  assert.ok(mem.included <= mem.committed && mem.includedMessages <= mem.messages,
    'the included part can never exceed the whole history');
  /* 一轮进行中要能看见「还没落库」的增量：工具结果 + 正在生成的回复。 */
  registeredProvider._liveReply = 500;
  registeredProvider._liveExtra = 1200;
  const liveState = registeredProvider._memoryState();
  assert.strictEqual(liveState.live, 1700, 'live = tool results + in-progress reply');
  assert.strictEqual(liveState.used, liveState.committed + 1700, 'used must include the live part');
  registeredProvider._liveReply = 0;
  registeredProvider._liveExtra = 0;
  /* v1.13.4：容量满格后不再是主信息，宿主必须发「谁被遗忘 / 谁被压缩」。 */
  const savedMsgLimit = settings['win7Agent.maxHistoryMessages'];
  const hist = registeredProvider._history;
  const histLen = hist.length;
  hist.push(
    { role: 'user', content: '更早的原始需求' },
    { role: 'assistant', content: '旧版已经完成的步骤' },
    { role: 'user', content: '现在的问题' }
  );
  settings['win7Agent.maxHistoryMessages'] = 2;
  const trimmedMemory = registeredProvider._memoryState();
  settings['win7Agent.maxHistoryMessages'] = savedMsgLimit;
  hist.length = histLen;
  assert.ok(trimmedMemory.forgottenCount >= 1 && trimmedMemory.forgotten.length === trimmedMemory.forgottenCount,
    'trimmed turns must be reported to the panel with a per-message preview');
  assert.ok(trimmedMemory.forgotten[0].text && trimmedMemory.forgotten[0].role,
    'each forgotten preview must say who said it and how it started');
  const probeSummary = {
    role: 'user',
    content: '【历史摘要】测试摘要',
    compressedCount: 7,
    compressedItems: [{ role: '用户', text: '最早的需求清单' }]
  };
  registeredProvider._history.push(probeSummary);
  const compressedMemory = registeredProvider._memoryState();
  registeredProvider._history.pop();
  assert.ok(compressedMemory.compressedCount >= 7, 'compressed turns must be counted, not just flagged');
  assert.ok(compressedMemory.compressed.some(function (it) { return /最早的需求清单/.test(it.text); }),
    'the panel must receive what the summary replaced');
  /* v1.13.0：上下文预算不是常用选项，界面上不放按钮；只在动设置或换模型时
   * 提醒一次，且同一组「模型 + 当前值」不重复打扰。 */
  assert.ok(view.webview.html.indexOf('memrec') === -1,
    'the panel must not carry a context-budget button');
  /* 设置界面逐位输入数字会连发多次配置变更：提醒必须防抖，测试里把延迟
   * 调成 0，行为不变但不用真等 1.2 秒。 */
  ext.testHooks.contextAdvisoryDelayMs = 0;
  const keepChars = settings['win7Agent.maxContextChars'];
  const keepMsgs = settings['win7Agent.maxHistoryMessages'];
  settings['win7Agent.maxContextChars'] = 8000;
  settings['win7Agent.maxHistoryMessages'] = 100;
  const advMark = infoMessages.length;
  configChangeHandler({ affectsConfiguration: function (k) { return k === 'win7Agent.maxContextChars'; } });
  await new Promise(function (r) { setTimeout(r, 30); });
  const advText = infoMessages.slice(advMark).filter(function (m) { return /建议预算/.test(m); })[0];
  assert.ok(advText, 'changing the budget must trigger one advisory: ' +
    JSON.stringify(infoMessages.slice(advMark)));
  assert.ok(/23000/.test(advText) && /290/.test(advText),
    'the advisory must carry both recommended numbers: ' + advText);
  assert.ok(/32k/.test(advText), 'and the window it came from, so the number is checkable: ' + advText);

  /* 弹窗被关掉（undefined）也算「保留当前」：同样的值不再弹第二次。 */
  const againMark = infoMessages.length;
  configChangeHandler({ affectsConfiguration: function (k) { return k === 'win7Agent.maxContextChars'; } });
  await new Promise(function (r) { setTimeout(r, 30); });
  assert.ok(!infoMessages.slice(againMark).some(function (m) { return /建议预算/.test(m); }),
    'the same model + budget combination must not nag twice');

  /* 选「设为推荐值」才写设置，且两条一起写。 */
  nextInfoAnswer = '设为推荐值';
  settings['win7Agent.maxContextChars'] = 12000;
  configChangeHandler({ affectsConfiguration: function (k) { return k === 'win7Agent.maxContextChars'; } });
  await new Promise(function (r) { setTimeout(r, 30); });
  assert.strictEqual(settings['win7Agent.maxContextChars'], 23000,
    'choosing the recommendation must write the character budget');
  assert.strictEqual(settings['win7Agent.maxHistoryMessages'], 290,
    'and the message cap, or the stale 100 still cuts first');

  /* 连敲几位数字只合并成一次提醒（防抖），不能每敲一位就弹一次。 */
  const burstMark = infoMessages.length;
  settings['win7Agent.maxContextChars'] = 6000;
  configChangeHandler({ affectsConfiguration: function (k) { return k === 'win7Agent.maxContextChars'; } });
  settings['win7Agent.maxContextChars'] = 6500;
  configChangeHandler({ affectsConfiguration: function (k) { return k === 'win7Agent.maxContextChars'; } });
  await new Promise(function (r) { setTimeout(r, 30); });
  assert.strictEqual(infoMessages.slice(burstMark).filter(function (m) { return /建议预算/.test(m); }).length, 1,
    'a burst of keystrokes in the settings number box must collapse into one advisory');

  /* 无关设置不弹：开关、超时跟预算没关系。 */
  const quietMark = infoMessages.length;
  settings['win7Agent.maxContextChars'] = 7000;
  configChangeHandler({ affectsConfiguration: function (k) { return k === 'win7Agent.stream'; } });
  await new Promise(function (r) { setTimeout(r, 30); });
  assert.ok(!infoMessages.slice(quietMark).some(function (m) { return /建议预算/.test(m); }),
    'unrelated settings must never trigger the budget advisory');

  if (keepChars === undefined) { delete settings['win7Agent.maxContextChars']; } else { settings['win7Agent.maxContextChars'] = keepChars; }
  if (keepMsgs === undefined) { delete settings['win7Agent.maxHistoryMessages']; } else { settings['win7Agent.maxHistoryMessages'] = keepMsgs; }
  delete scoped.global['win7Agent.maxContextChars'];
  delete scoped.global['win7Agent.maxHistoryMessages'];
  console.log('  PASS  webview state exposes author, app name, 1000 s timeout and rule count');

  events.length = 0;
  await viewMessageHandler({ type: 'send', text: 'what is in the active file?' });

  assert.strictEqual(callCount, 2, 'one tool round + one final answer');
  assert.ok(/回答一律使用简体中文/.test(firstSystemPrompt), 'shipped default rules must reach the system prompt');
  /* v1.18.1：以前只测"规则存进去了"，没测"规则真的发给了模型"。
   * 这两件事可以同时为假 —— 存储层全绿、提示里一条没有，用户就是
   * 感觉"我说了它不听"。这里拿真实请求体逐条核对。 */
  {
    const remembered = runtime.getMemoryRules();
    assert.ok(remembered.length > 0, 'the test needs at least one remembered rule to check');
    remembered.forEach(function (rule) {
      assert.ok(firstSystemPrompt.indexOf(rule) !== -1,
        'a remembered rule must appear verbatim in the real prompt: ' + rule);
    });
    /* 规则段落必须排在"工具能力"之前：排在后面会被一大堆工具说明冲淡，
     * 这是"说了不听"的常见成因。 */
    const ruleAt = firstSystemPrompt.indexOf('用户硬性要求');
    const toolAt = firstSystemPrompt.indexOf('## 工具能力');
    assert.ok(ruleAt !== -1, 'the rules section must exist in the real prompt');
    assert.ok(toolAt === -1 || ruleAt < toolAt,
      'the rules section must come BEFORE the tool section, or it gets buried');
  }
  assert.ok(/所有回答末尾加一句：已核对/.test(firstSystemPrompt), 'remembered rule must reach the system prompt');
  assert.ok(/运行约束/.test(firstSystemPrompt) && /优先级/.test(firstSystemPrompt), 'constraints + priority must be injected');
  assert.ok(/## 工作区文件/.test(firstSystemPrompt), 'the workspace file list must be injected up front');
  assert.ok(/app\.js/.test(firstSystemPrompt), 'the injected list must contain real relative paths');
  // The compiled prompt actually sent to the model must not scare it out of
  // whole-directory copy tasks by implying runCommand is workspace-bound.
  assert.ok(/工作方式/.test(firstSystemPrompt), 'work-style guidance must reach the real model prompt');
  assert.ok(/runCommand 执行本机命令，不受此工作区路径限制/.test(firstSystemPrompt),
    'real prompt must state runCommand is not workspace-path-bound');
  assert.ok(/Copy-Item|robocopy/.test(firstSystemPrompt), 'real prompt must teach one-command directory copy');
  assert.ok(!/工作区外路径、绝对路径越界、二进制文件、超过 200 KB 的文件一律拒绝/.test(firstSystemPrompt),
    'the old blanket "all out-of-workspace paths rejected" wording must be gone');
  const phases = events.filter(function (e) { return e.type === 'phase'; });
  assert.ok(events.some(function (e) { return e.type === 'memory'; }),
    'a new user turn must refresh the memory bar right away, not only when the run ends');
  assert.ok(events.some(function (e) { return e.type === 'usage' && typeof e.extraChars === 'number'; }),
    'the agent must report in-flight context growth, so the bar moves while tools run');
  assert.ok(phases.length >= 2, 'the UI must receive visible phase updates');
  assert.ok(events.some(function (e) { return e.type === 'busy' && e.value === true; }), 'busy start must be emitted');
  assert.ok(events.some(function (e) { return e.type === 'busy' && e.value === false; }), 'busy end must be emitted');
  assert.ok(events.some(function (e) { return e.type === 'progress'; }), 'progress events must be emitted');
  const deltas = events.filter(function (e) { return e.type === 'delta'; });
  assert.ok(deltas.length && /Final answer from mock/.test(deltas[deltas.length - 1].text), 'final answer must reach the webview');
  // done 是「这一轮结束」的信号，后面只允许状态刷新（state / sessions），
  // 不能再有内容事件，否则前端会把下一轮的输出画到上一轮里。
  const lastDone = events.map(function (e) { return e.type; }).lastIndexOf('done');
  assert.ok(lastDone !== -1, 'round must end with done');
  assert.ok(events.slice(lastDone + 1).every(function (e) { return e.type === 'state' || e.type === 'sessions'; }),
    'only state refreshes may follow done');
  console.log('  PASS  full agent loop + rules in prompt + phase/busy/progress feedback');

  events.length = 0;
  await viewMessageHandler({ type: 'send', text: 'now write something' });
  assert.ok(/TOOL BLOCKED BY CONSTRAINT/.test(lastToolResult), 'read-only constraint must block insertText');
  assert.ok(events.some(function (e) {
    return e.type === 'tool' && /BLOCKED/.test(e.text);
  }), 'the UI must show that the tool was blocked');
  assert.ok(!events.some(function (e) { return e.type === 'error'; }), 'a blocked tool is not a fatal error');
  console.log('  PASS  hard constraint blocks a write before the tool function runs');

  await runtime.clearApiKey();
  events.length = 0;
  lastAuth = undefined;
  await viewMessageHandler({ type: 'send', text: 'ping without a key' });
  assert.ok(!events.some(function (e) { return e.type === 'error'; }), 'local endpoints must work without a key');
  assert.ok(events.some(function (e) { return e.type === 'done'; }), 'local round must finish with done');
  assert.strictEqual(lastAuth, undefined, 'no Authorization header when the key is empty');
  console.log('  PASS  local endpoint works with no key and sends no Authorization header');

  const { checkConnection } = require('../src/llmClient');
  const diag = await checkConnection({ config: runtime.getConfig(), apiKey: 'sk-smoke-test', timeoutMs: 5000 });
  assert.strictEqual(diag.ok, true, 'diagnose should succeed: ' + diag.detail);
  console.log('  PASS  diagnose command path returns OK');

  /* Mixed text + JSON tool call must actually execute, not be mistaken for a final
   * answer (which used to mark the task "done" while doing nothing). */
  const beforeMixed = callCount;
  scriptedResponses.push('工作区只有 3 个文件，先读第一个：\n{"tool":"getActiveFile","args":{}}');
  scriptedResponses.push('文件读完了，这是最终回答。');
  events.length = 0;
  await viewMessageHandler({ type: 'send', text: '读当前文件，混合格式' });
  assert.strictEqual(callCount, beforeMixed + 2, 'mixed text+JSON must trigger a tool round + a final answer');
  assert.ok(events.some(function (e) {
    return e.type === 'tool' && /tool -> getActiveFile/.test(e.text);
  }), 'the tool call embedded in prose must be detected and executed');
  assert.ok(events.some(function (e) {
    return e.type === 'tool' && /const answer = 42/.test(e.text);
  }), 'the executed tool result (file content) must reach the webview');
  const mixedDeltas = events.filter(function (e) { return e.type === 'delta'; });
  assert.ok(mixedDeltas.some(function (e) { return /文件读完了/.test(e.text); }), 'final prose answer must reach the webview');
  console.log('  PASS  mixed prose + JSON tool calls execute for real (no false "done")');

  /* 导入的文件属于「这一轮」：内容在导入那一刻就进了对话历史，输入框上方那排
   * 标签只是临时提示。消息一发出就得收起，否则回答结束后它还挂着，看起来像
   * 附件没发出去 / 下一次还要重发一次。 */
  scriptedResponses.length = 0;
  scriptedResponses.push('已阅读导入的文件。');
  registeredProvider.addContextMessage('以下是我导入的文件《a.txt》\nhello', '已导入文件：a.txt',
    { name: 'a.txt', kind: 'text', chars: 5 });
  assert.strictEqual(registeredProvider.getAttachments().length, 1,
    'importing a file must put one chip above the input box');
  assert.ok(events.some(function (e) { return e.type === 'file'; }),
    'the transcript must keep its own record of the import');
  events.length = 0;
  await viewMessageHandler({ type: 'send', text: '看下导入的文件' });
  assert.deepStrictEqual(registeredProvider.getAttachments(), [],
    'imported files must leave the composer once the message is sent');
  const attachClear = events.filter(function (e) { return e.type === 'attachments'; }).pop();
  assert.ok(attachClear && Array.isArray(attachClear.items) && attachClear.items.length === 0,
    'the webview must be told to hide the attachment bar after sending');
  console.log('  PASS  imported files leave the composer once the message is sent');

  /* Long conversations must not be cut off after 10 rounds / 20 messages. */
  settings['win7Agent.maxHistoryMessages'] = 200;
  settings['win7Agent.maxToolRounds'] = 20;
  scriptedResponses.length = 0;
  for (let i = 0; i < 12; i++) { scriptedResponses.push('{"tool":"listFiles","args":{}}'); }
  scriptedResponses.push('第十二轮之后的最终回答');
  events.length = 0;
  await viewMessageHandler({ type: 'send', text: 'ROUND_TEST_MARKER' });
  assert.ok(lastMessages.some(function (m) { return /ROUND_TEST_MARKER/.test(m.content || ''); }),
    'first user message must survive 12 tool rounds when maxHistoryMessages is raised');
  assert.ok(events.some(function (e) { return e.type === 'delta' && /第十二轮之后/.test(e.text || ''); }),
    'the 13th model response must be delivered as the final answer');
  console.log('  PASS  12+ tool rounds keep the early context and finish normally');
  settings['win7Agent.maxToolRounds'] = 4;
  /* 离线测试不能真的去请求 GitHub：关掉启动自动检查。 */
  settings['win7Agent.checkUpdatesOnStartup'] = false;

  /* Sub-task mode: parent delegates, child runs in its own context, parent
   * must read the returned result before it can finish. v1.2.0: OFF by
   * default, so the test toggles it on explicitly. */
  assert.strictEqual(runtime.isSubtaskMode(), false, 'subtask mode must be OFF by default');
  await runtime.setSubtaskMode(true);
  assert.strictEqual(runtime.isSubtaskMode(), true);
  scriptedResponses.length = 0;
  scriptedResponses.push('{"tool":"runSubtask","args":{"goal":"核对工作区文件清单","context":"只读"}}');
  scriptedResponses.push('子任务结论：共 1 个文件。');
  // v1.11.8: 第二个子任务必须也能跑起来（曾经只开了一个的问题）。
  scriptedResponses.push('{"tool":"runSubtask","args":{"goal":"核对工作区目录结构","context":"只读"}}');
  scriptedResponses.push('子任务结论：只有根目录一层。');
  scriptedResponses.push('已汇总子任务结论，任务完成。');
  events.length = 0;
  await viewMessageHandler({ type: 'send', text: '请把核对工作拆成子任务' });
  assert.ok(events.some(function (e) { return e.type === 'subtask' && e.status === 'start'; }), 'subtask start must be visible');
  assert.ok(events.some(function (e) { return e.type === 'subtask' && e.status === 'done'; }), 'subtask completion must be visible');
  assert.ok(events.filter(function (e) { return e.type === 'subtask' && e.status === 'start'; }).length >= 2,
    'a second runSubtask in the same run must not be capped at one');
  assert.ok(events.some(function (e) {
    return e.type === 'tool' && /SUBTASK RESULT/.test(e.text || '') && /共 1 个文件/.test(e.text || '');
  }), 'parent must receive the child result as a tool result');
  assert.ok(events.some(function (e) {
    return e.type === 'tool' && /剩余子任务额度/.test(e.text || '');
  }), 'each subtask result must tell the model how much budget is left');
  assert.ok(events.some(function (e) { return e.type === 'delta' && /已汇总子任务结论/.test(e.text || ''); }),
    'parent must finish only after the subtask results');
  /* 用户反馈「子任务一开始主任务就像断了、不再和服务器交互」。把请求顺序
   * 摊开验证：主请求 → 子请求 → 主请求（带回填结果）→ …，中间没有第二个
   * 主请求，也没有主请求被丢弃。 */
  const subLog = requestLog.slice(-5);
  assert.strictEqual(subLog.length, 5, 'two subtasks + three parent calls = five requests');
  assert.ok(subLog[0].messages.some(function (m) { return /请把核对工作拆成子任务/.test(m.content || ''); }),
    'request 1 is the parent turn');
  assert.ok(subLog[1].messages.some(function (m) { return /独立子任务/.test(m.content || ''); }),
    'request 2 is the CHILD turn: the parent is awaiting a tool result, not streaming');
  assert.ok(!subLog[1].messages.some(function (m) { return /请把核对工作拆成子任务/.test(m.content || ''); }),
    'the child context must be isolated from the parent history');
  assert.ok(/SUBTASK RESULT/.test(subLog[2].messages[subLog[2].messages.length - 1].content || ''),
    'request 3 is the parent again, carrying the child result: the run was waiting, not interrupted');
  assert.ok(subLog[3].messages.some(function (m) { return /独立子任务/.test(m.content || ''); }),
    'request 4 is the second child');
  assert.ok(/SUBTASK RESULT/.test(subLog[4].messages[subLog[4].messages.length - 1].content || ''),
    'request 5 is the parent summary call');
  assert.strictEqual(events.filter(function (e) { return e.type === 'busy' && e.value === false; }).length, 1,
    'the parent run must stay busy the whole time: the UI timer never stops');
  assert.ok(events.some(function (e) { return e.type === 'phase' && /主任务等待/.test(e.text || ''); }),
    'while the child runs, the status bar must SAY the parent is waiting, not look dead');
  console.log('  PASS  subtask: parent waits (no parent request in flight), then resumes with the child result');
  console.log('  PASS  runSubtask executes an isolated child agent and feeds its conclusion back');

  /* v1.11.8: 模型列了 2 项却只委派 1 项就宣布完成时，要自动提醒一次并补完。 */
  scriptedResponses.length = 0;
  scriptedResponses.push('1) 核对文件清单\n2) 核对目录结构\n先做第 1 项：\n{"tool":"runSubtask","args":{"goal":"核对工作区文件清单"}}');
  scriptedResponses.push('子任务结论：共 1 个文件。');
  scriptedResponses.push('已完成第一项，汇总结束。');   // 漏项：这里应被提醒
  scriptedResponses.push('{"tool":"runSubtask","args":{"goal":"核对工作区目录结构"}}');
  scriptedResponses.push('子任务结论：只有根目录一层。');
  scriptedResponses.push('清单两项都已完成。');
  events.length = 0;
  await viewMessageHandler({ type: 'send', text: '请按清单核对文件与目录' });
  assert.ok(events.some(function (e) { return e.type === 'notice' && /清单有 2 项/.test(e.text || ''); }),
    'an incomplete plan must trigger exactly one nudge');
  assert.ok(events.filter(function (e) { return e.type === 'subtask' && e.status === 'start'; }).length === 2,
    'the nudge must lead to the second subtask actually running');
  console.log('  PASS  an incomplete numbered plan is nudged once and finished');

  /* Sub-task depth is bounded: a child cannot recursively spawn forever. */
  const subCfg = runtime.getConfig();
  const nested = await require('../src/agent').runTool(
    { tool: 'runSubtask', args: { goal: 'nested' } },
    subCfg,
    { token: { isCancellationRequested: false }, emit: function () {}, depth: 2 }
  );
  assert.ok(/嵌套已达上限/.test(nested), 'subtask recursion must be blocked at depth 2: ' + nested);
  await runtime.setSubtaskMode(false); // restore default-OFF for later checks
  assert.strictEqual(runtime.isSubtaskMode(), false);
  console.log('  PASS  nested subtasks stop at the depth limit');

  /* Real child processes: argv-array construction must not hang. */
  const { runCommand } = require('../src/processRunner');
  const echo = await runCommand({
    shell: 'cmd', command: 'echo hello_win7',
    limits: { timeoutMs: 8000, idleTimeoutMs: 5000, maxOutputBytes: 4096 }
  });
  assert.strictEqual(echo.ok, true, 'cmd echo should succeed: ' + echo.error);
  assert.ok(/hello_win7/.test(echo.stdout));
  assert.ok(echo.durationMs < 8000);
  console.log('  PASS  real CMD execution returns promptly (stdin ignored, no hang)');

  const ps = await runCommand({
    shell: 'powershell', command: 'Write-Output "a & b $env:USERNAME 中文"',
    limits: { timeoutMs: 10000, idleTimeoutMs: 6000, maxOutputBytes: 8192 }
  });
  if (/ENOENT/.test(ps.error || '')) {
    console.log('  SKIP  PowerShell not available on this host');
  } else {
    assert.strictEqual(ps.ok, true, 'PowerShell with special characters should succeed: ' + ps.error);
    assert.ok(/中文/.test(ps.stdout), 'UTF-8 console prelude must prevent mojibake');
    console.log('  PASS  PowerShell EncodedCommand survives & $ quotes and Chinese text');
  }

  const stuck = await runCommand({
    shell: 'cmd', command: 'ping -n 10 127.0.0.1 >nul',
    limits: { timeoutMs: 1200, idleTimeoutMs: 700, maxOutputBytes: 4096 }
  });
  assert.strictEqual(stuck.ok, false, 'a silent long-running command must be terminated');
  assert.ok(stuck.timedOut || stuck.stalled, 'the no-response mechanism must trigger');
  assert.ok(stuck.durationMs < 6000, 'it must be killed quickly, not left running');
  console.log('  PASS  no-output / wall-clock timeout kills a stuck process tree');

  /* Endpoint command must work without the Settings UI at all. */
  nextInputBoxValue = '192.168.5.9:9000';
  await commands['win7Agent.setEndpoint']();
  assert.strictEqual(settings['win7Agent.baseUrl'], 'http://192.168.5.9:9000/v1', 'setEndpoint must persist the URL');
  assert.strictEqual(lastUpdateTarget, 1, 'must write to Global (user) settings');
  assert.strictEqual(runtime.getConfig().baseUrl, 'http://192.168.5.9:9000/v1', 'runtime must pick up the new value');
  nextInputBoxValue = '9100';
  await commands['win7Agent.setEndpoint']();
  assert.strictEqual(settings['win7Agent.baseUrl'], 'http://192.168.5.9:9100/v1', 'port-only input must keep the host');
  await commands['win7Agent.openSettingsJson']();
  console.log('  PASS  Set Server URL / Port writes user settings without the Settings UI');

  /* Write mode: one command flips both remaining gates, and back. */
  assert.strictEqual(runtime.isWriteMode(), false, 'default must be read-only');
  await runtime.setWriteMode(true);
  assert.strictEqual(runtime.isWriteMode(), true, 'write mode must flip both gates on');
  assert.strictEqual(settings['win7Agent.constraints.readOnly'], false);
  assert.ok(settings['win7Agent.constraints.deniedTools'].indexOf('insertText') === -1);
  await runtime.setWriteMode(false);
  assert.strictEqual(runtime.isWriteMode(), false, 'write mode must be reversible');
  assert.strictEqual(settings['win7Agent.constraints.readOnly'], true);
  assert.ok(settings['win7Agent.constraints.deniedTools'].indexOf('insertText') !== -1);
  console.log('  PASS  write-mode toggle flips readOnly/deniedTools and back');

  /* v1.11.11: the retired allowWrite key is cleaned out, and a legacy
   * allowWrite=false must be turned into readOnly=true so an upgrade can never
   * silently grant write access. */
  scoped.global['win7Agent.allowWrite'] = false;
  settings['win7Agent.allowWrite'] = false;
  scoped.global['win7Agent.constraints.readOnly'] = false;
  settings['win7Agent.constraints.readOnly'] = false;
  const migrated = await runtime.migrateLegacyWriteSwitch();
  assert.strictEqual(migrated, true, 'legacy allowWrite must be detected and migrated');
  assert.strictEqual(settings['win7Agent.constraints.readOnly'], true,
    'legacy allowWrite=false must be converted into readOnly=true');
  assert.strictEqual(runtime.getConfig().constraints.readOnly, true, 'runtime must see the migrated constraint');
  assert.strictEqual(settings['win7Agent.allowWrite'], undefined, 'the retired key must be removed from settings');
  const secondRun = await runtime.migrateLegacyWriteSwitch();
  assert.strictEqual(secondRun, false, 'migration must be a no-op once the key is gone');
  console.log('  PASS  legacy allowWrite is retired without ever granting write access');

  /* Shell confirmation: independent user-facing switch, persists and is reversible. */
  assert.strictEqual(runtime.isShellConfirm(), true, 'shell confirmation must be ON by default');
  await runtime.setShellConfirm(false);
  assert.strictEqual(runtime.isShellConfirm(), false, 'shell confirmation must be switchable OFF');
  assert.strictEqual(settings['win7Agent.constraints.confirmShell'], false, 'confirmShell must persist to user settings');
  assert.strictEqual(runtime.getConfig().constraints.confirmShell, false, 'runtime config must pick up confirmShell=false');
  await runtime.setShellConfirm(true);
  assert.strictEqual(runtime.isShellConfirm(), true, 'shell confirmation must be reversible');

  // A workspace setting outranks the user setting. Writing Global only would
  // show "off" in the menu while runCommand kept popping a dialog.
  scoped.workspace['win7Agent.constraints.confirmShell'] = true;
  settings['win7Agent.constraints.confirmShell'] = true;
  assert.strictEqual(runtime.isShellConfirm(), true, 'workspace setting must win when present');
  await runtime.setShellConfirm(false);
  assert.strictEqual(lastUpdateTarget, 2, 'toggle must write the effective Workspace scope');
  assert.strictEqual(runtime.isShellConfirm(), false, 'toggle must actually disable confirmation');
  assert.strictEqual(scoped.workspace['win7Agent.constraints.confirmShell'], false);
  delete scoped.workspace['win7Agent.constraints.confirmShell'];
  await runtime.setShellConfirm(true);
  console.log('  PASS  shell confirmation toggles the effective scope, even under a workspace override');

  assert.strictEqual(runtime.isSubtaskMode(), false, 'subtask mode must be OFF by default (v1.2.0)');
  await runtime.setSubtaskMode(true);
  assert.strictEqual(runtime.isSubtaskMode(), true, 'subtask mode must be switchable on');
  await runtime.setSubtaskMode(false);
  assert.strictEqual(runtime.isSubtaskMode(), false, 'subtask mode must be reversible');
  console.log('  PASS  subtask-mode switch toggles and persists reversibly (default OFF)');

  /* The reported bug: with confirmShell=false a .bat / cmd command must run
   * straight away, with no modal at all. */
  const beforeGate = vscodeStub.workspace.workspaceFolders;
  vscodeStub.workspace.workspaceFolders = [{ uri: { fsPath: process.cwd() } }];
  await runtime.setShellConfirm(false);
  nextConfirmAnswer = undefined; // any modal would resolve to "rejected"
  const runCfg = runtime.getConfig();
  const noConfirm = await require('../src/agent').runTool(
    { tool: 'runCommand', args: { shell: 'cmd', command: 'echo ZSZ_NO_CONFIRM' } },
    runCfg,
    { token: { isCancellationRequested: false }, emit: function () {} }
  );
  assert.ok(/STATUS: OK/.test(noConfirm), 'command must run with confirmation off: ' + noConfirm);
  assert.ok(/ZSZ_NO_CONFIRM/.test(noConfirm), 'command output must be reported');
  await runtime.setShellConfirm(true);
  vscodeStub.workspace.workspaceFolders = beforeGate;
  console.log('  PASS  CMD/.bat commands run without any dialog when confirmation is off');

  /* createFile: a real file is written into a temp workspace, including missing
   * parent folders; existing files are protected unless overwrite=true. */
  const os = require('os');
  const fsmod = require('fs');
  const tmpRoot = fsmod.mkdtempSync(path.join(os.tmpdir(), 'zsz-createfile-'));
  const savedFolders = vscodeStub.workspace.workspaceFolders;
  vscodeStub.workspace.workspaceFolders = [{ uri: { fsPath: tmpRoot } }];
  await runtime.setWriteMode(true);
  const { runTool } = require('../src/agent');
  const writeEvents = [];
  const writeCtx = { token: { isCancellationRequested: false }, emit: function (e) { writeEvents.push(e); } };
  const liveCfg = runtime.getConfig();
  nextConfirmAnswer = 'Create';
  const made = await runTool({ tool: 'createFile', args: { path: 'nested/deep/new.txt', text: 'hello zsz' } }, liveCfg, writeCtx);
  assert.ok(/^Created file/.test(made), 'createFile must report a new file: ' + made);
  const madePath = path.join(tmpRoot, 'nested', 'deep', 'new.txt');
  assert.strictEqual(fsmod.readFileSync(madePath, 'utf8'), 'hello zsz', 'nested dirs + file content must be written');
  assert.strictEqual(writeEvents.filter(function (e) { return e && e.type === 'change'; }).length, 0,
    'no change-ledger events may be emitted (feature removed in v1.7.1)');
  const dup = await runTool({ tool: 'createFile', args: { path: 'nested/deep/new.txt', text: 'x' } }, liveCfg, writeCtx);
  assert.ok(/already exists/.test(dup), 'createFile must refuse to clobber an existing file: ' + dup);

  /* v1.16.0：grep 与多文件读必须真的能跑，而不只是"能解析"。
   * 这两条是"减少往返"的核心，跑不通就等于没加。
   * 注意：smoke 的 workspace.fs 是假文件树（c:/proj），grep 走的是真实 fs，
   * 所以这里临时把 readDirectory 指向 tmpRoot，让索引看到刚写的文件。 */
  fsmod.mkdirSync(path.join(tmpRoot, 'grepcase'), { recursive: true });
  fsmod.writeFileSync(path.join(tmpRoot, 'grepcase', 'alpha.js'), 'const x = 1;\nfunction main() {\n  return TODO_MARKER;\n}\n');
  fsmod.writeFileSync(path.join(tmpRoot, 'grepcase', 'beta.js'), 'export const y = 2; // no marker here\n');
  const realReadDirectory = vscodeStub.workspace.fs.readDirectory;
  vscodeStub.workspace.fs.readDirectory = async function (uri) {
    const dir = uri.fsPath;
    return fsmod.readdirSync(dir, { withFileTypes: true }).map(function (d) {
      return [d.name, d.isDirectory() ? 2 : 1];
    });
  };
  vscodeStub.workspace.workspaceFolders = [{ uri: { fsPath: tmpRoot } }];
  /* 索引有 60s 缓存：刚换过目录必须让它重扫。 */
  await require('../src/agent').runTool({ tool: 'grep', args: { pattern: 'NOTHING_AT_ALL' } }, liveCfg, writeCtx);
  const grepRes = await runTool({ tool: 'grep', args: { pattern: 'TODO_MARKER', include: '.js' } }, liveCfg, writeCtx);
  assert.ok(/alpha\.js:3/.test(grepRes),
    'grep must report file:line for the hit: ' + grepRes.slice(0, 240));
  assert.ok(!/beta\.js/.test(grepRes), 'grep must not report files without a match');

  const grepNone = await runTool({ tool: 'grep', args: { pattern: 'DEFINITELY_NOT_THERE_XYZ' } }, liveCfg, writeCtx);
  assert.ok(/^NO MATCH/.test(grepNone), 'a miss must say so explicitly: ' + grepNone.slice(0, 120));

  const grepBad = await runTool({ tool: 'grep', args: { pattern: '([' } }, liveCfg, writeCtx);
  assert.ok(/TOOL ERROR/.test(grepBad) && /Invalid regular expression/.test(grepBad),
    'a broken regex must fail cleanly, not crash: ' + grepBad.slice(0, 160));

  const batch = await runTool({
    tool: 'readFile',
    args: { paths: ['grepcase/alpha.js', 'grepcase/beta.js', 'grepcase/missing.js'] }
  }, liveCfg, writeCtx);
  assert.ok(/alpha\.js/.test(batch), 'the batch must include the first file');
  assert.ok(/beta\.js/.test(batch), 'the batch must include the second file');
  /* 注意：smoke 的 workspace.fs.readFile 有兜底（读不到就返回假内容），
   * 所以"文件不存在"在这里不会失败。用越界路径才能真正触发失败分支。 */
  const batch2 = await runTool({
    tool: 'readFile',
    args: { paths: ['grepcase/alpha.js', '../../etc/passwd'] }
  }, liveCfg, writeCtx);
  assert.ok(/FAILED \(1\/2\)/.test(batch2),
    'a path outside the workspace must be reported as failed, not abort the batch: ' + batch2.slice(-240));
  assert.ok(/alpha\.js/.test(batch2), 'the good file in the batch must still come back');
  assert.ok(/TODO_MARKER/.test(batch), 'batch content must carry the file bodies');

  vscodeStub.workspace.fs.readDirectory = realReadDirectory;
  nextConfirmAnswer = 'Create';
  const over = await runTool({ tool: 'createFile', args: { path: 'nested/deep/new.txt', text: 'replaced', overwrite: true } }, liveCfg, writeCtx);
  assert.ok(/^Overwrote file/.test(over), 'overwrite=true must allow replacing: ' + over);
  assert.strictEqual(fsmod.readFileSync(madePath, 'utf8'), 'replaced');
  nextConfirmAnswer = undefined;
  vscodeStub.workspace.workspaceFolders = savedFolders;
  await runtime.setWriteMode(false);
  fsmod.rmSync(tmpRoot, { recursive: true, force: true });
  console.log('  PASS  createFile writes new files with parent dirs, blocks overwrite unless asked');

  /* v1.15.3：写入确认已取消，下面这条退化成「可写就直接写、零弹窗」的回归。
   * 原来的 BUG: with confirmWrite=false, writing a .py file must NOT pop
   * any dialog. 1.0.0/1.1.0 hard-coded the modal and had no switch at all. */
  const tmpRoot2 = fsmod.mkdtempSync(path.join(os.tmpdir(), 'zsz-write-noconfirm-'));
  vscodeStub.workspace.workspaceFolders = [{ uri: { fsPath: tmpRoot2 } }];
  await runtime.setWriteMode(true);
  const noConfirmCfg = runtime.getConfig();
  let awaitingDuringWrite = 0;
  const noConfirmCtx = { token: { isCancellationRequested: false }, emit: function (e) {
    if (e && e.type === 'awaiting') { awaitingDuringWrite++; }
  } };
  // If any modal appeared it would resolve to "rejected" (no answer set) and
  // the write would fail — so success here proves there was no dialog.
  nextConfirmAnswer = undefined;
  const pyMade = await runTool({ tool: 'createFile', args: { path: 'nested/write_no_confirm.py', text: 'print(1)\n' } }, noConfirmCfg, noConfirmCtx);
  assert.ok(/^Created file/.test(pyMade), 'a write must succeed without any dialog: ' + pyMade);
  assert.strictEqual(fsmod.readFileSync(path.join(tmpRoot2, 'nested', 'write_no_confirm.py'), 'utf8'), 'print(1)\n');
  assert.strictEqual(awaitingDuringWrite, 0, 'no yellow awaiting signal when write confirmation is off');
  const pySaved = await runTool({ tool: 'saveText', args: { path: 'nested/write_no_confirm.py', text: 'print(2)\n' } }, noConfirmCfg, noConfirmCtx);
  assert.ok(/^Wrote /.test(pySaved), 'saveText must also skip the modal: ' + pySaved);
  assert.strictEqual(awaitingDuringWrite, 0, 'saveText must not signal awaiting either');
  await runtime.setWriteMode(false);
  vscodeStub.workspace.workspaceFolders = savedFolders;
  fsmod.rmSync(tmpRoot2, { recursive: true, force: true });
  console.log('  PASS  .py write (createFile/saveText) runs with zero dialogs');

  /* Edge cases reported as "untested" after the manual run:
   * 1. saveText into a missing folder
   * 2. the exact 200 KB readFile boundary
   * 3. insertText's success path (needs an active editor) */
  const tmpEdges = fsmod.mkdtempSync(path.join(os.tmpdir(), 'zsz-edges-'));
  const savedForEdges = vscodeStub.workspace.workspaceFolders;
  vscodeStub.workspace.workspaceFolders = [{ uri: { fsPath: tmpEdges } }];
  await runtime.setWriteMode(true);
  const edgeCfg = runtime.getConfig();
  const edgeEvents = [];
  const edgeCtx = {
    token: { isCancellationRequested: false },
    emit: function (e) { edgeEvents.push(e); }
  };
  let awaitingEdges = 0;
  const edgeAwaitCtx = {
    token: { isCancellationRequested: false },
    emit: function (e) { if (e && e.type === 'awaiting') { awaitingEdges++; } }
  };

  /* 1. saveText never invents folders, and refuses before asking the user. */
  nextConfirmAnswer = undefined; // any dialog would resolve to "rejected"
  const ghost = await runTool(
    { tool: 'saveText', args: { path: 'ghost/dir/x.txt', text: 'nope' } }, edgeCfg, edgeAwaitCtx);
  assert.ok(/Target directory does not exist/.test(ghost), 'saveText must name the missing folder: ' + ghost);
  assert.ok(/createFile/.test(ghost), 'the error must point at createFile as the fix: ' + ghost);
  assert.strictEqual(fsmod.existsSync(path.join(tmpEdges, 'ghost')), false, 'saveText must not create parent folders');
  assert.strictEqual(awaitingEdges, 0, 'a write that cannot succeed must not ask the user first');
  console.log('  PASS  saveText refuses a missing parent folder up front, names createFile, creates nothing');

  /* 2. 200 KB is a hard inclusive boundary: 204800 bytes pass, 204801 fail. */
  fsmod.writeFileSync(path.join(tmpEdges, 'exact.txt'), 'a'.repeat(200 * 1024), 'utf8');
  const exactRead = await runTool({ tool: 'readFile', args: { path: 'exact.txt' } }, edgeCfg, edgeCtx);
  assert.ok(/^FILE: exact\.txt/.test(exactRead), 'exactly 200 KB must still be readable: ' + exactRead.slice(0, 120));
  assert.ok(!/too large/.test(exactRead), 'exactly 200 KB must not trip the gate');
  assert.ok(exactRead.length < 200 * 1024, 'result must be truncated for the model, not dumped whole');
  fsmod.writeFileSync(path.join(tmpEdges, 'over.txt'), 'a'.repeat(200 * 1024 + 1), 'utf8');
  const overRead = await runTool({ tool: 'readFile', args: { path: 'over.txt' } }, edgeCfg, edgeCtx);
  assert.ok(/File too large \(204801 bytes > 204800\)/.test(overRead),
    'one byte past 200 KB must be refused with exact sizes: ' + overRead);
  console.log('  PASS  readFile boundary is exact: 204800 bytes OK, 204801 bytes refused');

  /* 3. insertText success path with a real (stubbed) editor buffer. */
  const editorPath = path.join(tmpEdges, 'app.js');
  const savedEditor = vscodeStub.window.activeTextEditor;
  let buffer = 'const a = 1;\n';
  vscodeStub.window.activeTextEditor = {
    document: {
      languageId: 'javascript',
      uri: { fsPath: editorPath },
      fileName: editorPath,
      getText: function () { return buffer; }
    },
    selection: { isEmpty: true, end: { line: 1, character: 0 } },
    edit: async function (cb) {
      cb({
        insert: function (pos, text) {
          const lines = buffer.split('\n');
          let offset = 0;
          for (let i = 0; i < pos.line; i++) { offset += lines[i].length + 1; }
          offset += pos.character;
          buffer = buffer.slice(0, offset) + text + buffer.slice(offset);
        },
        replace: function () {},
        delete: function () {}
      });
      return true;
    }
  };
  const inserted = 'console.log(42);\n';
  const insRes = await runTool({ tool: 'insertText', args: { text: inserted } }, edgeCfg, edgeCtx);
  assert.ok(insRes.indexOf('Inserted ' + inserted.length + ' characters') === 0,
    'insertText must report the inserted length: ' + insRes);
  assert.strictEqual(buffer, 'const a = 1;\n' + inserted, 'text must land at the selection end');
  // A rejected / failed edit must not report success.
  vscodeStub.window.activeTextEditor.edit = async function () { return false; };
  const insFail = await runTool({ tool: 'insertText', args: { text: 'x' } }, edgeCfg, edgeCtx);
  assert.ok(/Editor rejected the edit/.test(insFail), 'a failed edit must surface as an error: ' + insFail);
  vscodeStub.window.activeTextEditor = savedEditor;
  console.log('  PASS  insertText writes into the active editor');

  await runtime.setWriteMode(false);
  vscodeStub.workspace.workspaceFolders = savedForEdges;
  fsmod.rmSync(tmpEdges, { recursive: true, force: true });

  /* Repeat guard: a model that keeps repeating the exact same failing call
   * used to flood the chat with identical errors and burn every round. The
   * third identical attempt must be skipped with an explanation. */
  const loopRoot = fsmod.mkdtempSync(path.join(os.tmpdir(), 'zsz-loop-'));
  const savedForLoop = vscodeStub.workspace.workspaceFolders;
  vscodeStub.workspace.workspaceFolders = [{ uri: { fsPath: loopRoot } }];
  const savedRounds = settings['win7Agent.maxToolRounds'];
  settings['win7Agent.maxToolRounds'] = 6;
  // The setEndpoint test above pointed baseUrl at a dead host; aim it back.
  settings['win7Agent.baseUrl'] = 'http://127.0.0.1:' + port + '/v1';
  events.length = 0;
  scriptedResponses.length = 0;
  const doomed = '{"tool":"readFile","args":{"path":"../escape.txt"}}';
  scriptedResponses.push(doomed, doomed, doomed, '放弃：路径不允许，改用工作区内相对路径。');
  await viewMessageHandler({ type: 'send', text: '读取 ../escape.txt' });
  const toolResults = events.filter(function (e) { return e.type === 'tool' && e.status && e.status !== 'call'; });
  assert.ok(toolResults.length >= 3, 'three tool results expected, got ' + toolResults.length);
  assert.strictEqual(toolResults.filter(function (e) { return e.status === 'failed'; }).length, 2,
    'only the first two identical calls may actually run');
  const skipped = toolResults.filter(function (e) { return e.status === 'blocked'; }).pop();
  assert.ok(skipped, 'the third identical call must be reported as blocked');
  assert.ok(/already failed 2 times/.test(skipped.text), 'the skip reason must be explicit: ' + skipped.text);
  assert.ok(/Do not repeat it unchanged/.test(skipped.text), 'the model must be told to change the call');
  // A raw exception can carry newlines; the chat must get one line, not a block.
  const failedTexts = toolResults.filter(function (e) { return e.status === 'failed'; })
    .map(function (e) { return String(e.text || ''); });
  assert.ok(failedTexts.length > 0, 'expected at least one failure to inspect');
  assert.ok(failedTexts.every(function (t) { return t.indexOf('\n') === -1; }),
    'a failed call must stay on one line: ' + JSON.stringify(failedTexts));
  assert.ok(failedTexts.every(function (t) { return t.length <= 320; }),
    'a failed call must be capped near 300 chars: ' + failedTexts.map(function (t) { return t.length; }).join(','));
  // UI contract: every tool event carries a status so the chat can label it.
  assert.ok(events.filter(function (e) { return e.type === 'tool'; }).every(function (e) { return !!e.status; }),
    'every tool event must carry a status for the chat renderer');
  const chatJsSrc = fs.readFileSync(path.join(__dirname, '..', 'media', 'chat.js'), 'utf8');
  const chatCssSrc = fs.readFileSync(path.join(__dirname, '..', 'media', 'chat.css'), 'utf8');
  assert.ok(chatJsSrc.indexOf('function addToolIssue') >= 0, 'chat must render failures as a readable line');
  assert.ok(chatJsSrc.indexOf('重复 ') >= 0, 'chat must collapse repeated identical failures');
  assert.ok(chatJsSrc.indexOf('文件已存在') >= 0, 'common refusals must have a Chinese label');
  assert.ok(chatCssSrc.indexOf('.msg.tool-fail') >= 0 && chatCssSrc.indexOf('.msg.tool-block') >= 0);
  settings['win7Agent.maxToolRounds'] = savedRounds;
  vscodeStub.workspace.workspaceFolders = savedForLoop;
  fsmod.rmSync(loopRoot, { recursive: true, force: true });
  console.log('  PASS  identical failing calls are capped: the third is skipped with a reason');

  /* v1.8.0 自动经验记忆：报错 → 后来被修好 → 记一条；只在修好之后记，
   * 且要真的进下一次的系统提示词（否则「记忆」只是聊天区的一句话）。
   * 这里用 createFile 制造真实失败：smoke 的 readFile 是桩，永远返回成功。 */
  const lessonRoot = fsmod.mkdtempSync(path.join(os.tmpdir(), 'zsz-lesson-'));
  const savedForLesson = vscodeStub.workspace.workspaceFolders;
  const savedLessonRounds = settings['win7Agent.maxToolRounds'];
  vscodeStub.workspace.workspaceFolders = [{ uri: { fsPath: lessonRoot } }];
  await runtime.setWriteMode(true);
  settings['win7Agent.maxToolRounds'] = 8;
  await runtime.clearLessons();
  assert.strictEqual(runtime.getLessons().length, 0, 'lessons start empty');

  scriptedResponses.length = 0;
  scriptedResponses.push('{"tool":"createFile","args":{"path":"dup.txt","text":"one"}}');
  scriptedResponses.push('{"tool":"createFile","args":{"path":"dup.txt","text":"two"}}');
  scriptedResponses.push('{"tool":"createFile","args":{"path":"dup.txt","text":"two","overwrite":true}}');
  scriptedResponses.push('覆盖成功，这是最终回答。');
  events.length = 0;
  await viewMessageHandler({ type: 'send', text: '把这个文件改成 two' });
  const learned = runtime.getLessons();
  assert.strictEqual(learned.length, 1, 'one recovered failure leaves exactly one lesson');
  assert.ok(/overwrite/.test(learned[0].text), 'the lesson must say how to fix it: ' + learned[0].text);
  assert.ok(events.some(function (e) { return e.type === 'lesson'; }), 'the user must be told what was memorized');
  const promptWithLesson = runtime.getEffectivePrompt();
  assert.ok(promptWithLesson.indexOf('## 经验教训') !== -1 && promptWithLesson.indexOf(learned[0].text) !== -1,
    'a learned lesson must reach the next system prompt');

  // 只报错、没修好 —— 不能记，否则会把「这次就是跑不通」当成经验。
  scriptedResponses.length = 0;
  scriptedResponses.push('{"tool":"createFile","args":{"path":"dup.txt","text":"three"}}');
  scriptedResponses.push('没写进去，先停下。');
  events.length = 0;
  await viewMessageHandler({ type: 'send', text: '再写一次同名文件' });
  assert.strictEqual(runtime.getLessons().length, 1, 'an unsolved failure must not be memorized');

  /* 上一轮没修好、这一轮才修好：同一个工具的失败必须能接上。小模型很常见
   * 一次 run 内自愈不了，若失败只存活一轮，多数真实修复都会被丢掉。 */
  scriptedResponses.length = 0;
  scriptedResponses.push('{"tool":"createFile","args":{"path":"dup.txt","text":"three","overwrite":true}}');
  scriptedResponses.push('这次覆盖成功了。');
  events.length = 0;
  await viewMessageHandler({ type: 'send', text: '继续，用覆盖方式写 three' });
  const afterCrossRound = runtime.getLessons();
  assert.strictEqual(afterCrossRound.length, 1, 'a repeat of the same category must reinforce, not duplicate');
  assert.ok(afterCrossRound[0].hits >= 2, 'the previous round failure must count as solved: ' + JSON.stringify(afterCrossRound[0]));
  const repeatNotice = events.filter(function (e) { return e.type === 'lesson'; }).pop();
  assert.ok(repeatNotice && repeatNotice.repeated === true,
    'a reinforced lesson must be flagged repeated so the UI does not announce it again');

  // 关掉自动学习：同样的「报错→修好」不再新增、也不再提示。
  settings['win7Agent.autoLearn'] = false;
  scriptedResponses.length = 0;
  scriptedResponses.push('{"tool":"createFile","args":{"path":"dup.txt","text":"four"}}');
  scriptedResponses.push('{"tool":"createFile","args":{"path":"dup.txt","text":"four","overwrite":true}}');
  scriptedResponses.push('这次覆盖成功了。');
  events.length = 0;
  await viewMessageHandler({ type: 'send', text: '关掉自动学习再写一次' });
  assert.strictEqual(runtime.getLessons().length, 1, 'autoLearn=false must stop new lessons');
  assert.ok(!events.some(function (e) { return e.type === 'lesson'; }), 'no lesson notice when learning is off');
  settings['win7Agent.autoLearn'] = true;

  // 管理入口：删掉一条就必须真的从提示词里消失。
  await runtime.removeLesson(0);
  assert.strictEqual(runtime.getLessons().length, 0);
  assert.ok(runtime.getEffectivePrompt().indexOf('## 经验教训') === -1, 'deleting a lesson removes it from the prompt');

  await runtime.setWriteMode(false);
  settings['win7Agent.maxToolRounds'] = savedLessonRounds;
  vscodeStub.workspace.workspaceFolders = savedForLesson;
  fsmod.rmSync(lessonRoot, { recursive: true, force: true });
  console.log('  PASS  a fixed failure becomes a memory (and only when autoLearn is on)');

  /* Two tool calls in one reply: only the first runs, but the model must be
   * told, or it assumes the second was executed as well. */
  events.length = 0;
  scriptedResponses.length = 0;
  scriptedResponses.push('{"tool":"listFiles","args":{}}\n{"tool":"readFile","args":{"path":"README.md"}}');
  scriptedResponses.push('明白，一次只发一个。');
  await viewMessageHandler({ type: 'send', text: '看看工作区有什么' });
  const multiNote = events.filter(function (e) {
    return e.type === 'tool' && /only the first/.test(e.text || '');
  }).pop();
  assert.ok(multiNote, 'the model must be told only the first of two calls ran');
  assert.ok(/2 tool calls/.test(multiNote.text), multiNote.text);
  console.log('  PASS  a reply with two tool calls runs the first and explains why');

  /* Completion check (v1.5.0): the verdict must come from the real trace, not
   * from the model's own claim. Two runs: one that only talks, one that writes. */
  assert.strictEqual(runtime.getConfig().taskCheck, true, 'completion check must be ON by default');
  // setEndpoint's test left baseUrl on a dead host; point it back at the mock.
  settings['win7Agent.baseUrl'] = 'http://127.0.0.1:' + port + '/v1';
  events.length = 0;
  scriptedResponses.length = 0;
  // v1.11.4: a "talked but did nothing" round is retried up to twice
  // automatically, so the mock has to keep claiming completion three times
  // before the run gives up.
  scriptedResponses.push('已完成，工作区所有文件都复制到 backup 目录了。');
  scriptedResponses.push('已完成，工作区所有文件都复制到 backup 目录了。');
  scriptedResponses.push('已完成，工作区所有文件都复制到 backup 目录了。');
  await viewMessageHandler({ type: 'send', text: '帮我把工作区文件复制到 backup' });
  const retryNotice = events.filter(function (e) { return e.type === 'notice'; }).pop();
  assert.ok(retryNotice, 'the automatic retry must be announced in the chat');
  assert.ok(/你没有调用任何工具/.test(lastMessages.map(function (m) {
    return String(m.content || '');
  }).join('\n')), 'the model must be told to actually run a tool');
  const claimCheck = events.filter(function (e) { return e.type === 'check'; }).pop();
  assert.ok(claimCheck, 'a check event must be emitted for a task-like message');
  assert.strictEqual(claimCheck.level, 'fail', 'zero tool calls + "已完成" must fail the check');
  assert.strictEqual(claimCheck.verdict, 'false-claim');
  assert.ok(/工具调用 0 次/.test(claimCheck.evidence.join(' ')), 'evidence must state that no tool ran');
  const doneIdx = events.map(function (e) { return e.type; }).indexOf('done');
  assert.ok(events.indexOf(claimCheck) < doneIdx, 'the verdict must arrive before "done" so the completion flag can be suppressed');

  const checkRoot = fsmod.mkdtempSync(path.join(os.tmpdir(), 'zsz-check-'));
  const savedForCheck = vscodeStub.workspace.workspaceFolders;
  vscodeStub.workspace.workspaceFolders = [{ uri: { fsPath: checkRoot } }];
  await runtime.setWriteMode(true);
  events.length = 0;
  scriptedResponses.length = 0;
  scriptedResponses.push('{"tool":"createFile","args":{"path":"out/report.txt","text":"hello zsz"}}');
  scriptedResponses.push('已创建 out/report.txt。');
  await viewMessageHandler({ type: 'send', text: '新建 out/report.txt 写上 hello zsz' });
  const realCheck = events.filter(function (e) { return e.type === 'check'; }).pop();
  assert.ok(realCheck, 'a check event must be emitted for the write run');
  assert.strictEqual(realCheck.level, 'ok', 'a verified write must pass the check: ' + JSON.stringify(realCheck));
  assert.strictEqual(realCheck.verdict, 'done');
  assert.ok(realCheck.evidence.join(' ').indexOf('out/report.txt') !== -1, 'evidence must name the written file');
  assert.ok(/本轮已更新|存在/.test(realCheck.evidence.join(' ')), 'evidence must confirm the file on disk');
  assert.ok(fsmod.existsSync(path.join(checkRoot, 'out', 'report.txt')));
  assert.ok(/case 'check'/.test(chatJs) && /function addCheck\(/.test(chatJs), 'webview must render the check card');
  assert.ok(/lastCheck && lastCheck\.level === 'fail'/.test(chatJs), 'a failed check must suppress the "已完成" flag');
  assert.ok(/\.msg\.check/.test(chatCss) && /chk-tag-fail/.test(chatCss), 'check card styling must exist');
  await runtime.setWriteMode(false);
  vscodeStub.workspace.workspaceFolders = savedForCheck;
  fsmod.rmSync(checkRoot, { recursive: true, force: true });
  console.log('  PASS  completion check flags a false "已完成" and confirms a real write on disk');

  /* Pseudo-streaming (v1.6.0): stream=true must keep the tool loop alive. */
  settings['win7Agent.baseUrl'] = 'http://127.0.0.1:' + port + '/v1';
  settings['win7Agent.stream'] = true;
  events.length = 0;
  scriptedResponses.length = 0;
  scriptedResponses.push('{"tool":"listFiles","args":{}}');
  scriptedResponses.push('工作区文件清单已经拿到。' + '补充说明。'.repeat(20));
  await viewMessageHandler({ type: 'send', text: '列一下工作区文件' });
  const streamTool = events.filter(function (e) { return e.type === 'tool' && e.status === 'ok'; });
  const streamDeltas = events.filter(function (e) { return e.type === 'delta'; });
  assert.ok(streamTool.length >= 1, 'stream=true must still execute tools: ' + streamTool.length);
  assert.ok(streamDeltas.length > 1, 'the answer must be replayed in slices: ' + streamDeltas.length);
  assert.ok(streamDeltas.map(function (e) { return e.text; }).join('').indexOf('工作区文件清单已经拿到') === 0,
    'the replayed text must match the answer');
  assert.ok(!events.some(function (e) { return /streaming mode/.test(e.text || ''); }),
    'the old "streaming disables tools" warning must be gone');
  settings['win7Agent.stream'] = false;
  console.log('  PASS  stream=true replays the answer in slices and still runs tools');

  /* A transient 503 must be retried instead of killing the whole round. */
  settings['win7Agent.baseUrl'] = 'http://127.0.0.1:' + port + '/v1';
  failNext = 1;
  events.length = 0;
  scriptedResponses.length = 0;
  scriptedResponses.push('重试成功了。');
  await viewMessageHandler({ type: 'send', text: '今天状态怎么样？' });
  const retryNote = events.filter(function (e) { return e.type === 'notice' && /自动重试/.test(e.text || ''); }).pop();
  assert.ok(retryNote, 'a 503 must be retried and announced');
  assert.ok(events.filter(function (e) { return e.type === 'delta'; })
    .map(function (e) { return e.text; }).join('').indexOf('重试成功了') !== -1, 'the retried answer must arrive');
  assert.strictEqual(events.filter(function (e) { return e.type === 'error'; }).length, 0, 'no error must reach the user');
  console.log('  PASS  a transient 503 is retried automatically and announced');

  /* v1.11.18：失败的「类型」必须随 error 事件到达面板。超时 → 队列继续；
   * 401 这类配置错误 → 队列暂停。分类错了，要么白等好几轮，要么把好端端的
   * 队列冻住。 */
  settings['win7Agent.timeoutMs'] = 150;
  delayNext = 1200;
  events.length = 0;
  await viewMessageHandler({ type: 'send', text: '这条会超时' });
  const timeoutErr = events.filter(function (e) { return e.type === 'error'; }).pop();
  assert.ok(timeoutErr, 'a wall-clock timeout must surface as an error event');
  assert.strictEqual(timeoutErr.kind, 'timeout', 'the timeout must be labelled so the queue can continue');
  assert.strictEqual(timeoutErr.queueSafe, true);
  assert.strictEqual(events.filter(function (e) { return e.type === 'done'; }).length, 1,
    'the round must still finish cleanly (busy released) after a timeout');

  settings['win7Agent.timeoutMs'] = 1000000;
  failStatus = 401;
  failNext = 1;
  events.length = 0;
  await viewMessageHandler({ type: 'send', text: '这条会 401' });
  const authErr = events.filter(function (e) { return e.type === 'error'; }).pop();
  assert.ok(authErr, 'a 401 must reach the user');
  assert.strictEqual(authErr.kind, 'other', 'a config error is not a timeout');
  assert.strictEqual(authErr.queueSafe, false, 'a 401 must pause the queue');
  failStatus = 503;
  console.log('  PASS  error events carry a queue policy: timeout continues, 401 pauses');

  /* v1.12.0：定时任务到点由宿主自己发起一轮——webview 没开、也没人按 Send，
   * 用户气泡得宿主补，历史里要留下「这是定时发的」。 */
  settings['win7Agent.baseUrl'] = 'http://127.0.0.1:' + port + '/v1';
  events.length = 0;
  scriptedResponses.length = 0;
  scriptedResponses.push('夜里跑完了，链接检查报告已生成。');
  const beforeSched = registeredProvider._history.length;
  const firedAt = Date.now();
  await registeredProvider.runScheduled('把 docs 下的链接检查一遍', { at: firedAt });
  const schedUser = events.filter(function (e) { return e.type === 'userMessage'; }).pop();
  assert.ok(schedUser, 'a scheduled run must render the user bubble itself');
  assert.strictEqual(schedUser.text, '把 docs 下的链接检查一遍');
  assert.strictEqual(schedUser.scheduledAt, firedAt);
  assert.ok(events.some(function (e) { return e.type === 'notice' && /\[定时\]/.test(e.text || ''); }),
    'the transcript must say this round came from the scheduler');
  const schedTurn = registeredProvider._history[beforeSched];
  assert.strictEqual(schedTurn.role, 'user');
  assert.strictEqual(schedTurn.scheduled, firedAt, 'history must remember the scheduled fire time');
  assert.strictEqual(registeredProvider._history[beforeSched + 1].role, 'assistant');
  assert.strictEqual(events.filter(function (e) { return e.type === 'error'; }).length, 0,
    'a scheduled run must not report an error: ' + JSON.stringify(events.filter(function (e) { return e.type === 'error'; })));

  /* 正在回复时到点：宿主侧排队，这一轮结束立刻接上，而不是丢掉。 */
  registeredProvider._busy = true;
  const queuedRun = await registeredProvider.runScheduled('排队等这一轮结束的那条', { at: Date.now() });
  assert.strictEqual(queuedRun, false, 'a busy session must not start a second run');
  assert.strictEqual(registeredProvider._autoPending.length, 1, 'the scheduled task must wait, not disappear');
  assert.ok(events.some(function (e) { return e.type === 'notice' && /待执行队列最前/.test(e.text || ''); }),
    'the user must be told the due task jumped to the front of the queue: ' +
    JSON.stringify(events.filter(function (e) { return e.type === 'notice'; }).map(function (e) { return e.text; })));
  registeredProvider._busy = false;
  events.length = 0;
  scriptedResponses.push('排队的那条也跑完了。');
  registeredProvider._drainAutoQueue();
  await new Promise(function (r) { setTimeout(r, 900); });
  assert.strictEqual(registeredProvider._autoPending.length, 0, 'the queued scheduled task must eventually run');
  assert.ok(events.some(function (e) { return e.type === 'done'; }), 'the queued run must finish a full turn');
  assert.ok(events.filter(function (e) { return e.type === 'delta'; })
    .map(function (e) { return e.text; }).join('').indexOf('排队的那条也跑完了') !== -1,
    'the queued run must produce its answer');

  /* 到点时正在跑：待执行队列要能被用户看见、撤销、调顺序，且落盘。 */
  registeredProvider._busy = true;
  events.length = 0;
  await registeredProvider.runScheduled('待执行第一条', { at: Date.now() });
  await registeredProvider.runScheduled('待执行第二条', { at: Date.now() });
  assert.strictEqual(registeredProvider._autoPending.length, 2, 'two due jobs must both stay in the queue');
  const queuedMsg = events.filter(function (e) { return e.type === 'autoQueue'; }).pop();
  assert.ok(queuedMsg && queuedMsg.items.length === 2, 'the panel must receive the visible pending queue');
  assert.ok(queuedMsg.items[0].id && queuedMsg.items[1].id, 'each queued job needs an id for undo/reorder');
  assert.strictEqual(runtime.getPendingRuns().length, 2, 'the pending queue must survive a reload');
  const firstId = queuedMsg.items[0].id;
  const secondId = queuedMsg.items[1].id;
  events.length = 0;
  await viewMessageHandler({ type: 'autoQueueAction', id: secondId, action: 'up' });
  assert.strictEqual(registeredProvider._autoPending[0].text, '待执行第二条',
    'up must move the queued job ahead of the current one');
  await viewMessageHandler({ type: 'autoQueueAction', id: firstId, action: 'remove' });
  assert.strictEqual(registeredProvider._autoPending.length, 1, 'remove must drop exactly one queued job');
  assert.strictEqual(runtime.getPendingRuns()[0].text, '待执行第二条', 'undo must be persisted');
  assert.ok(events.some(function (e) { return e.type === 'autoQueue' && e.items.length === 1; }),
    'the panel must repaint after undo/reorder');
  registeredProvider._autoPending.length = 0;
  await runtime.savePendingRuns([]);
  registeredProvider._busy = false;
  console.log('  PASS  due jobs queue while busy, with visible undo / reorder and persistence');

  /* v1.13.2：已排定的任务要在面板顶部可见——考察 host 是否把任务格式化后
   * 推给 webview（前端只摆字符串），以及点某条是否带 id 直达管理。 */
  const schedJobs = [
    { id: 'job-a', text: '检查所有失效链接', kind: 'daily', time: '02:00', at: Date.now() + 7 * 3600e3 },
    { id: 'job-b', text: '暂停的那条', kind: 'once', at: Date.now() + 86400e3, enabled: false }
  ];
  await runtime.saveSchedules(schedJobs);
  events.length = 0;
  registeredProvider.postSchedules();
  const schedMsg = events.filter(function (e) { return e.type === 'schedules'; })[0];
  assert.ok(schedMsg, 'the host must push the schedule list to the panel');
  assert.strictEqual(schedMsg.items.length, 2, 'every scheduled task must be listed');
  assert.ok(schedMsg.items[0].when && schedMsg.items[0].gap && schedMsg.items[0].repeat,
    'each item must carry a ready-to-show time, countdown and repeat rule');
  assert.strictEqual(schedMsg.items[0].repeat, '每天', 'a daily job must be labelled 每天');
  assert.strictEqual(schedMsg.items[1].disabled, true, 'a paused job must be marked disabled');
  assert.ok(schedMsg.items[0].short && schedMsg.items[0].full,
    'the list needs both a short snippet and a full tooltip');

  events.length = 0;
  await viewMessageHandler({ type: 'ready' });
  assert.ok(events.some(function (e) { return e.type === 'schedules' && e.items.length === 2; }),
    'the ready handshake must re-send the schedule list (mount-time post may be lost)');

  executedCommands.length = 0;
  await viewMessageHandler({ type: 'scheduleManage', id: 'job-b' });
  const manageCmd = executedCommands.filter(function (c) { return c[0] === 'win7Agent.manageSchedules'; })[0];
  assert.ok(manageCmd, 'clicking a list row must open the task manager');
  assert.strictEqual(manageCmd[1].id, 'job-b', 'the clicked task id must reach the manager');

  /* 清单里的 ↑ / ✕ 直接改数据：顺序要落盘，撤销要少一条。 */
  await commands['win7Agent.manageSchedules']({ id: 'job-a', action: 'down' });
  assert.deepStrictEqual(runtime.getSchedules().map(function (j) { return j.id; }), ['job-b', 'job-a'],
    'down must persist a new execution order');
  nextConfirmAnswer = '撤销';
  await commands['win7Agent.manageSchedules']({ id: 'job-b', action: 'delete' });
  assert.deepStrictEqual(runtime.getSchedules().map(function (j) { return j.id; }), ['job-a'],
    'delete must remove exactly the chosen job');
  /* v1.15.0：两类任务合成一张清单，撤销/拖动/展开都在任务队列里完成。 */
  assert.ok(chatJs.indexOf("type: 'taskAction'") !== -1 &&
    chatJs.indexOf("type: 'taskReorder'") !== -1 &&
    chatJs.indexOf('renderTasks') !== -1 &&
    chatCss.indexOf('.task-act') !== -1,
    'the panel needs inline undo/reorder controls for the merged task queue');
  console.log('  PASS  scheduled tasks can be undone and reordered from the panel');

  /* ---- v1.15.0 任务队列：拖动一次就落地 ---- */
  await runtime.saveSchedules([
    { id: 'x1', text: '第一条', kind: 'once', at: Date.now() + 3600e3 },
    { id: 'x2', text: '第二条', kind: 'once', at: Date.now() + 7200e3 }
  ]);
  await viewMessageHandler({ type: 'taskReorder', ids: ['s:x2', 's:x1'] });
  assert.strictEqual(runtime.getSchedules()[0].id, 'x2',
    'a drag on the panel must persist the new execution order');
  await viewMessageHandler({ type: 'taskReorder', ids: ['s:x1', 's:x2'] });
  assert.strictEqual(runtime.getSchedules()[0].id, 'x1', 'reordering back must also stick');

  /* 单条动作走同一条通道：暂停只影响被点的那条。 */
  executedCommands.length = 0;
  await viewMessageHandler({ type: 'taskAction', id: 's:x1', action: 'toggle' });
  const toggleCmd = executedCommands.filter(function (c) { return c[0] === 'win7Agent.manageSchedules'; })[0];
  assert.ok(toggleCmd && toggleCmd[1].id === 'x1' && toggleCmd[1].action === 'toggle',
    'pausing one task from the queue must target exactly that task');
  executedCommands.length = 0;
  await viewMessageHandler({ type: 'taskManage', id: 's:x2' });
  const manageById = executedCommands.filter(function (c) { return c[0] === 'win7Agent.manageSchedules'; })[0];
  assert.ok(manageById && manageById[1].id === 'x2', 'the s: prefix must be stripped before the host sees the id');
  await runtime.saveSchedules([]);
  console.log('  PASS  the task queue persists drag order and per-task actions');

  /* 任务本身落 globalState：扩展重载后按 at 重新排，不会丢。 */
  await runtime.saveSchedules([{ text: '每天夜里跑一次', kind: 'daily', time: '02:00', at: Date.now() + 3600e3 }]);
  const persisted = runtime.getSchedules();
  assert.strictEqual(persisted.length, 1);
  assert.strictEqual(persisted[0].kind, 'daily');
  assert.strictEqual(persisted[0].time, '02:00');
  assert.ok(persisted[0].at > Date.now(), 'a daily job must carry a future fire time');
  await runtime.saveSchedules([]);
  assert.strictEqual(runtime.getSchedules().length, 0);

  /* 真的排一次计时器：这是整个功能的骨架——到点把任务变成一轮对话，然后
   * 把一次性任务从列表里删掉。只测纯函数的话，接错线也发现不了。 */
  await runtime.saveSchedules([{ text: '到点自动跑的这一条', kind: 'once', at: Date.now() + 700 }]);
  assert.strictEqual(runtime.getSchedules().length, 1, 'precondition: one job is scheduled');
  events.length = 0;
  scriptedResponses.length = 0;
  scriptedResponses.push('到点跑完了。');
  ext.testHooks.armSchedules();
  await new Promise(function (r) { setTimeout(r, 2500); });
  assert.strictEqual(runtime.getSchedules().length, 0, 'a fired once-job must be removed from the list');
  assert.ok(events.some(function (e) { return e.type === 'userMessage' && /到点自动跑的这一条/.test(e.text || ''); }),
    'the timer must actually start a turn: ' + JSON.stringify(events.map(function (e) { return e.type; })));
  assert.ok(events.some(function (e) { return e.type === 'done'; }), 'the fired run must finish');

  /* v1.12.1：定时任务多在夜里跑，确认弹窗没人点就等于白跑一趟（等满 120 秒
   * 被当成拒绝）。到点的那一轮必须按推荐自动确认写入——这里把弹窗桩设成
   * 「永远不返回」，只要代码还去等它，这一轮就会卡住，测试立刻暴露。 */
  const schedRoot = fsmod.mkdtempSync(path.join(os.tmpdir(), 'zsz-sched-'));
  const savedFoldersForSched = vscodeStub.workspace.workspaceFolders;
  vscodeStub.workspace.workspaceFolders = [{ uri: { fsPath: schedRoot } }];
  await runtime.setWriteMode(true);
  scriptedResponses.length = 0;
  scriptedResponses.push('{"tool":"createFile","args":{"path":"night.txt","text":"夜里写好的"}}');
  scriptedResponses.push('夜里这一趟写完了。');
  events.length = 0;
  neverResolveWarning = true;
  nextConfirmAnswer = undefined;
  const schedWrite = await Promise.race([
    registeredProvider.runScheduled('夜里把报告写出来', { at: Date.now() }),
    new Promise(function (r) { setTimeout(function () { r('__HUNG__'); }, 5000); })
  ]);
  neverResolveWarning = false;
  assert.notStrictEqual(schedWrite, '__HUNG__', 'an unattended run must not wait on a confirmation dialog');
  assert.ok(fsmod.existsSync(path.join(schedRoot, 'night.txt')),
    'the scheduled write must go through without a human');
  assert.ok(events.some(function (e) { return e.type === 'notice' && /无人值守/.test(e.text || ''); }),
    'the transcript must record that the AI approved it on its own: ' +
    JSON.stringify(events.filter(function (e) { return e.type === 'notice'; }).map(function (e) { return e.text; })));
  assert.ok(!events.some(function (e) { return e.type === 'awaiting'; }),
    'no modal may be awaited during a scheduled run');
  assert.strictEqual(events.filter(function (e) { return e.type === 'error'; }).length, 0,
    'an unattended write must not fail');

  /* 关掉无人值守：定时任务就该像手动那一轮一样弹窗等确认，没人点就超时不动。
   * v1.15.3 起写入不再单独确认，所以这里改用「命令确认」验证同一条路径——
   * 无人值守要覆盖的是所有确认弹窗，不只是写入那一种。 */
  settings['win7Agent.scheduledUnattended'] = false;
  settings['win7Agent.confirmTimeoutMs'] = 300;
  settings['win7Agent.constraints.allowShell'] = true;
  scriptedResponses.length = 0;
  scriptedResponses.push('{"tool":"runCommand","args":{"shell":"powershell","command":"echo guarded"}}');
  scriptedResponses.push('没等到确认，先停。');
  events.length = 0;
  neverResolveWarning = true;
  const guarded = await Promise.race([
    registeredProvider.runScheduled('这条要人确认', { at: Date.now() }),
    new Promise(function (r) { setTimeout(function () { r('__HUNG__'); }, 8000); })
  ]);
  neverResolveWarning = false;
  assert.notStrictEqual(guarded, '__HUNG__');
  assert.ok(events.some(function (e) { return e.type === 'awaiting'; }),
    'with scheduledUnattended=false the run must still ask before running a command');
  delete settings['win7Agent.constraints.allowShell'];
  delete settings['win7Agent.scheduledUnattended'];
  delete settings['win7Agent.confirmTimeoutMs'];

  await runtime.setWriteMode(false);
  vscodeStub.workspace.workspaceFolders = savedFoldersForSched;
  fsmod.rmSync(schedRoot, { recursive: true, force: true });
  console.log('  PASS  a scheduled turn auto-approves its confirmations (and only when unattended is on)');

  /* 同一个 tick 里连发两条（面板和边栏各发一条、或手快连点）：_busy 必须在
   * 第一个 await 之前就占位，否则两条都通过检查，两轮 runAgent 并行跑。 */
  scriptedResponses.length = 0;
  scriptedResponses.push('第一条的回答。');
  scriptedResponses.push('第二条的回答。');
  const firstSend = registeredProvider._handleSend('同时发的第一条', null, null);
  const secondSend = registeredProvider._handleSend('同时发的第二条', null, null);
  await Promise.all([firstSend, secondSend]);
  assert.strictEqual(scriptedResponses.length, 1,
    'the second concurrent send must be turned away instead of starting a second run');
  assert.ok(!registeredProvider._history.some(function (m) {
    return m.role === 'user' && m.content === '同时发的第二条';
  }), 'the rejected message stays in the webview queue, not in the host history');

  /* 正在回复时清空对话：runAgent 握着同一个 history 数组，清了也会被写回来。 */
  delayNext = 600;
  const slowRun = registeredProvider._handleSend('慢任务', null, null);
  const historyBeforeClear = registeredProvider._history.length;
  registeredProvider.clearHistory();
  assert.strictEqual(registeredProvider._history.length, historyBeforeClear,
    'clearHistory must refuse while a run is in flight');
  await slowRun;
  console.log('  PASS  concurrent sends start one run, and clearing waits for it');

  const cvSource = fs.readFileSync(path.join(__dirname, '..', 'src', 'chatView.js'), 'utf8');
  const chatSource = fs.readFileSync(path.join(__dirname, '..', 'media', 'chat.js'), 'utf8');
  const cssSource = fs.readFileSync(path.join(__dirname, '..', 'media', 'chat.css'), 'utf8');
  assert.ok(!/id="schedbtn" class="menu-item"/.test(cvSource), 'the menu must not keep a second 定时 entry');
  /* 发送行里所有按钮同一个长相：Send 以前是实心主按钮，和 Stop/Import 并排时两种外框。 */
  const flatRule = cssSource.match(/#send[^{]*\{([^}]*)\}/) || [];
  assert.ok(/#send[^{]*#schedbtn/.test(flatRule[0] || ''),
    'Send and 定时 must be in the same outlined-button rule as Stop / Import / Save');
  const flatBody = flatRule[1] || '';
  assert.ok(/background:\s*transparent/.test(flatBody) && /border:\s*1px solid/.test(flatBody),
    'the shared composer style must be a transparent fill with a 1px border');
  assert.ok(/scheduleDraft/.test(chatSource), 'the composer must hand the draft to the host');
  assert.ok(/case 'userMessage'/.test(chatSource), 'the webview must render host-initiated user bubbles');
  assert.ok(/\.msg-badge/.test(cssSource), 'scheduled bubbles need a visible badge');
  console.log('  PASS  scheduled tasks fire a full turn, queue when busy, and persist across reloads');

  const diagRoot = fsmod.mkdtempSync(path.join(os.tmpdir(), 'zsz-diag-'));
  const savedFoldersForDiag = vscodeStub.workspace.workspaceFolders;
  vscodeStub.workspace.workspaceFolders = [{ uri: { fsPath: diagRoot } }];
  await commands['win7Agent.exportDiagnostics']();
  const diagFiles = fsmod.readdirSync(diagRoot).filter(function (f) { return /^zsz-diagnostics-.*\.txt$/.test(f); });
  assert.strictEqual(diagFiles.length, 1, 'exactly one bundle must be written');
  const bundle = fsmod.readFileSync(path.join(diagRoot, diagFiles[0]), 'utf8');
  assert.ok(bundle.indexOf('诊断包') !== -1, 'the bundle must be self-describing');
  assert.ok(bundle.indexOf('v' + manifest.version) !== -1, 'the bundle must carry the extension version');
  assert.ok(bundle.indexOf('constraints.readOnly') !== -1, 'scoped settings must be listed');
  assert.ok(bundle.indexOf('扩展冲突扫描') !== -1, 'the conflict scan must be included');
  vscodeStub.workspace.workspaceFolders = savedFoldersForDiag;
  fsmod.rmSync(diagRoot, { recursive: true, force: true });
  console.log('  PASS  exportDiagnostics writes one self-contained bundle');

  /* A modal nobody answers must NOT hang the run. Before this fix all three
   * confirmation gates awaited showWarningMessage() with no deadline at all. */
  const { confirmWithTimeout, confirmTimeoutMs, CONFIRM_TIMEOUT } = require('../src/agent');
  let noticeCount = 0;
  const never = new Promise(function () {});
  const raceStart = Date.now();
  const raced = await confirmWithTimeout(never, 40, function () { noticeCount++; });
  assert.strictEqual(raced, CONFIRM_TIMEOUT, 'a never-answered dialog must time out instead of hanging');
  assert.strictEqual(noticeCount, 1, 'timeout notice must fire exactly once');
  assert.ok(Date.now() - raceStart < 3000, 'timeout must resolve promptly');
  const answered = await confirmWithTimeout(Promise.resolve('Run'), 40, function () { noticeCount++; });
  assert.strictEqual(answered, 'Run', 'a real answer must win the race');
  assert.strictEqual(noticeCount, 1, 'no timeout notice after a real answer (timer cleared)');
  const broken = await confirmWithTimeout(Promise.reject(new Error('host gone')), 40, function () { noticeCount++; });
  assert.strictEqual(broken, undefined, 'a rejected dialog must resolve, not hang');
  const throwingNotice = await confirmWithTimeout(never, 40, function () { throw new Error('bad notice'); });
  assert.strictEqual(throwingNotice, CONFIRM_TIMEOUT, 'a throwing notice callback must not hang');
  assert.strictEqual(confirmTimeoutMs({ confirmTimeoutMs: 40 }), 40);
  console.log('  PASS  confirmWithTimeout races the modal, clears its timer, survives broken dialogs');

  const timeoutRoot = fsmod.mkdtempSync(path.join(os.tmpdir(), 'zsz-confirm-timeout-'));
  const savedFoldersForTimeout = vscodeStub.workspace.workspaceFolders;
  vscodeStub.workspace.workspaceFolders = [{ uri: { fsPath: timeoutRoot } }];
  await runtime.setWriteMode(true);
  const tinyCfg = Object.assign({}, runtime.getConfig(), { confirmTimeoutMs: 50 });
  const timeoutEvents = [];
  const timeoutCtx = { token: { isCancellationRequested: false }, emit: function (e) { timeoutEvents.push(e); } };
  function hungGuard() {
    return new Promise(function (resolve) { setTimeout(function () { resolve('__HUNG__'); }, 5000); });
  }

  // (a) command confirmation: the command must NOT run after a timeout.
  neverResolveWarning = true;
  const cmdStart = Date.now();
  const cmdTimeout = await Promise.race([
    runTool({ tool: 'runCommand', args: { shell: 'cmd', command: 'echo SHOULD_NOT_RUN > should_not_exist.txt' } }, tinyCfg, timeoutCtx),
    hungGuard()
  ]);
  neverResolveWarning = false;
  assert.notStrictEqual(cmdTimeout, '__HUNG__', 'runCommand must not hang on a never-answered dialog');
  assert.ok(/CONFIRM TIMEOUT/.test(cmdTimeout), 'runCommand must report a timeout: ' + cmdTimeout);
  assert.ok(!/STATUS: OK/.test(cmdTimeout), 'the command must NOT have run');
  assert.ok(!fsmod.existsSync(path.join(timeoutRoot, 'should_not_exist.txt')), 'no side effect after timeout');
  assert.ok(Date.now() - cmdStart < 5000, 'runCommand timeout must resolve quickly');
  assert.ok(timeoutEvents.some(function (e) { return e && e.type === 'awaiting'; }), 'yellow awaiting signal comes first');
  assert.ok(timeoutEvents.some(function (e) { return e && e.type === 'awaitTimeout' && /再点也不会执行/.test(e.text); }),
    'timeout notice must explain the VS Code 1.70 modal limitation');

  // (b) v1.15.3：写入不再有确认弹窗——给了可写就直接落盘，
  //     所以这里断言"不弹窗、不等、文件真的写出来了"，这正是取消它的目的。
  timeoutEvents.length = 0;
  const writeNow = await Promise.race([
    runTool({ tool: 'createFile', args: { path: 'written_without_asking.py', text: 'print(1)' } }, tinyCfg, timeoutCtx),
    hungGuard()
  ]);
  assert.notStrictEqual(writeNow, '__HUNG__', 'a write must never wait on a dialog any more');
  assert.ok(/Created file/.test(writeNow), 'the write must go straight through: ' + writeNow);
  assert.ok(fsmod.existsSync(path.join(timeoutRoot, 'written_without_asking.py')),
    'the file must exist: writable now means authorised');
  assert.ok(!timeoutEvents.some(function (e) { return e && e.type === 'awaitTimeout'; }),
    'no write-timeout notice may be emitted: there is no write confirmation any more');

  // (c) tool approval: runAgent's requireToolApproval branch, same bare await.
  // setEndpoint's test above left baseUrl pointing at a dead host; restore the
  // mock server so this run actually reaches the model and hits the approval gate.
  settings['win7Agent.baseUrl'] = 'http://127.0.0.1:' + port + '/v1';
  settings['win7Agent.constraints.requireToolApproval'] = true;
  settings['win7Agent.confirmTimeoutMs'] = 50;
  scriptedResponses.length = 0;
  scriptedResponses.push('{"tool":"listFiles","args":{}}');
  scriptedResponses.push('工具审批超时后的最终回答');
  events.length = 0;
  neverResolveWarning = true;
  const approvalRun = await Promise.race([
    viewMessageHandler({ type: 'send', text: '工具审批超时测试' }),
    hungGuard()
  ]);
  neverResolveWarning = false;
  assert.notStrictEqual(approvalRun, '__HUNG__', 'runAgent must not hang on a never-answered approval dialog');
  assert.ok(events.some(function (e) { return e && e.type === 'awaitTimeout'; }), 'approval timeout must emit awaitTimeout');
  assert.ok(events.some(function (e) { return e && e.type === 'tool' && /tool approval timed out/.test(e.text); }),
    'the model must be told the tool was NOT called');
  assert.ok(events.some(function (e) { return e && e.type === 'delta' && /工具审批超时后的最终回答/.test(e.text); }),
    'the agent must continue and deliver the final answer after a timeout');
  delete settings['win7Agent.constraints.requireToolApproval'];
  delete settings['win7Agent.confirmTimeoutMs'];

  await runtime.setWriteMode(false);
  vscodeStub.workspace.workspaceFolders = savedFoldersForTimeout;
  fsmod.rmSync(timeoutRoot, { recursive: true, force: true });
  console.log('  PASS  never-answered dialogs time out for command, write and tool-approval gates; no action runs');

  /* Editor-area panel: opens beside, reuses the same HTML, shares the session. */
  commands['win7Agent.openChatPanel']();
  assert.strictEqual(createdPanels.length, 1, 'a webview panel must be created');
  assert.strictEqual(createdPanels[0].viewType, 'win7Agent.chatPanel');
  assert.strictEqual(createdPanels[0].column, -2, 'panel must open beside the editor');
  assert.ok(/id="messages"/.test(createdPanels[0].webview.html), 'panel must render chat HTML');
  commands['win7Agent.openChatPanel']();
  assert.strictEqual(createdPanels.length, 1, 'revealing an open panel must not create a duplicate');
  console.log('  PASS  editor-area chat panel opens beside and reuses the chat UI');

  /* CSV/MD export: escaping must keep the answer verbatim inside one cell. */
  const csv = require('../src/fileImport').csvEscape('a,b\n"quoted"');
  assert.strictEqual(csv, '"a,b\n""quoted"""', 'CSV export must double quotes and wrap');
  console.log('  PASS  CSV export escapes commas, quotes and newlines correctly');

  /* v1.14.0：Save 导出整段对话，不再只存最后一条回答。 */
  {
    const fsn = require('fs');
    const osn = require('os');
    const tmpExport = fsn.mkdtempSync(path.join(osn.tmpdir(), 'zsz-export-'));
    const savedDialog = vscodeStub.window.showSaveDialog;
    const savedHistory = registeredProvider._history;
    const savedLast = registeredProvider._lastAnswer;
    const savedBusy = registeredProvider._busy;
    const savedLive = registeredProvider._liveReplyText;

    registeredProvider._history = [
      { role: 'user', content: '第一个问题' },
      { role: 'assistant', content: '第一条回答' },
      { role: 'user', content: '第二个问题,带"引号"' },
      { role: 'assistant', content: '第二条回答\n换行' }
    ];
    registeredProvider._lastAnswer = '第二条回答\n换行';
    registeredProvider._busy = false;
    registeredProvider._liveReplyText = '';

    const mdPath = path.join(tmpExport, 'conversation.md');
    vscodeStub.window.showSaveDialog = async function () { return { fsPath: mdPath }; };
    await commands['win7Agent.exportAnswer']();
    const md = fsn.readFileSync(mdPath, 'utf8');
    assert.ok(/第一个问题/.test(md) && /第一条回答/.test(md),
      'the exported file must contain the earlier turns, not only the last answer');
    assert.ok(/第二个问题/.test(md) && /第二条回答/.test(md), 'and the latest turn');
    assert.ok(/^# 对话记录/.test(md), 'markdown export must be titled as a conversation');
    assert.ok(/## 你/.test(md) && /## AI/.test(md), 'each turn must be labelled by role');

    const csvPath = path.join(tmpExport, 'conversation.csv');
    vscodeStub.window.showSaveDialog = async function () { return { fsPath: csvPath }; };
    await commands['win7Agent.exportAnswer']();
    const csvOut = fsn.readFileSync(csvPath, 'utf8');
    assert.ok(/第一个问题/.test(csvOut) && /第一条回答/.test(csvOut),
      'CSV export must carry the whole conversation too');
    assert.ok(/"第二个问题,带""引号"""/.test(csvOut), 'CSV cell must keep quotes/commas verbatim');

    /* 生成中的正文还没进 history，也要导出，否则「刚写的回答没存上」。 */
    registeredProvider._busy = true;
    registeredProvider._liveReplyText = '正在生成的回复';
    const livePath = path.join(tmpExport, 'live.md');
    vscodeStub.window.showSaveDialog = async function () { return { fsPath: livePath }; };
    await commands['win7Agent.exportAnswer']();
    const liveOut = fsn.readFileSync(livePath, 'utf8');
    assert.ok(/正在生成的回复/.test(liveOut) && /生成中/.test(liveOut),
      'an in-flight reply must be included and marked as still generating');

    vscodeStub.window.showSaveDialog = savedDialog;
    registeredProvider._history = savedHistory;
    registeredProvider._lastAnswer = savedLast;
    registeredProvider._busy = savedBusy;
    registeredProvider._liveReplyText = savedLive;
    fsn.rmSync(tmpExport, { recursive: true, force: true });
    console.log('  PASS  Save exports the full conversation (md/csv) including in-flight replies');
  }

  /* @ mention: half/full-width @, CJK/punctuation boundary, always-visible
   * feedback, and host fallback when the first findFiles pass is empty. */
  const mentionJs = fs.readFileSync(path.join(__dirname, '..', 'media', 'chat.js'), 'utf8');
  const mentionCss = fs.readFileSync(path.join(__dirname, '..', 'media', 'chat.css'), 'utf8');
  assert.ok(/\[@＠\]/.test(mentionJs), 'mention trigger must accept full-width ＠');
  assert.ok(/\[\^A-Za-z0-9_\.\\-\/@＠\]/.test(mentionJs), 'mention must fire after CJK text but not inside emails');
  assert.ok(/mention-empty/.test(mentionJs) && /mention-empty/.test(mentionCss),
    'an empty/loading hint must be visible instead of a silent no-op');
  assert.ok(/if \(currentMention\) \{ renderMention\(\); \}/.test(mentionJs),
    'host reply must repaint even while the popup is hidden');
  assert.ok(/compositionend/.test(mentionJs), 'IME composition must re-check the @ query');
  const cvSrc = fs.readFileSync(path.join(__dirname, '..', 'src', 'chatView.js'), 'utf8');
  assert.ok(/_mentionIndex\.collect\(/.test(cvSrc), 'host must serve the mention list from its own index');
  assert.ok(!/workspace\.findFiles\(/.test(cvSrc), 'the mention list must not depend on the search index any more');
  assert.ok(/error: String\(err/.test(cvSrc), 'host must pass the failure reason to the webview');
  assert.ok(/mention-retry/.test(mentionJs) && /mention-retry/.test(mentionCss),
    'an empty/loading list must offer a retry affordance');
  assert.ok(/mentionQuery', force: !!force/.test(mentionJs) && /!!msg\.force/.test(cvSrc),
    'the retry must be able to bypass the 60s cache');

  /* 端到端：刚打开的面板第一次 @ 就要拿到完整清单（含被 files.exclude 藏起来的
   * 文件），并且 node_modules 不出现。 */
  const beforeMention = events.length;
  await viewMessageHandler({ type: 'mentionQuery' });
  const mentionReply = events.slice(beforeMention).filter(function (e) { return e.type === 'mentionFiles'; }).pop();
  assert.ok(mentionReply, 'host must answer a mentionQuery');
  assert.strictEqual(mentionReply.error, undefined, 'the fresh index must not fail: ' + mentionReply.error);
  /* v1.15.7：清单里也带目录（src/），排在文件前面。 */
  assert.deepStrictEqual(mentionReply.files.slice().sort(), ['README.md', 'src/', 'src/index.js', 'src/util.js'],
    'got: ' + JSON.stringify(mentionReply),
    'the first @ must see every real file and skip node_modules');
  assert.strictEqual(mentionReply.truncated, false);
  console.log('  PASS  @ mention: full-width/CJK trigger, complete first-load index, retry wired');

  /* Fabricated tool transcripts: prompt forbids them, and a zero-tool run that
   * still shows "TOOL RESULT"-style text raises a notice. */
  assert.ok(/不要编造执行记录/.test(require('../src/rules').compileSystemPrompt({
    basePrompt: '', constraints: {}, rules: []
  })), 'system prompt must forbid fabricated tool output');
  assert.ok(/TOOL RESULT\|STATUS:/.test(fs.readFileSync(path.join(__dirname, '..', 'src', 'agent.js'), 'utf8')),
    'agent must detect fake tool transcripts in a run with zero executions');
  console.log('  PASS  fabricated tool transcripts are forbidden and detected');

  /* v1.11.14：设置体检要能从真实 settings.json 里认出旧版本残留，并且清理时只删
   * 用户点过的那一类。这里用临时目录造一份「被 0.3.12 污染过」的设置来跑。 */
  {
    const os = require('os');
    const settingsAudit = require('../src/settingsAudit');
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'zsz-settings-'));
    const id = require('../package.json').publisher + '.' + require('../package.json').name;
    const userDir = path.join(root, 'User');
    const extRoot = path.join(root, 'extensions');
    assert.ok(settingsAudit.LEGACY_DEFAULTS.systemPrompt.some(function (s) { return /backup\//.test(s); }),
      'the long-lived v1.13.5 base prompt must be recognized as a stale copied default');
    const active = path.join(extRoot, id + '-1.11.14');
    fs.mkdirSync(path.join(userDir, 'globalStorage', id), { recursive: true });
    fs.mkdirSync(active, { recursive: true });
    fs.mkdirSync(path.join(extRoot, id + '-0.3.12'), { recursive: true });
    fs.writeFileSync(path.join(userDir, 'settings.json'), [
      '{',
      '  // 旧版本留下的',
      '  "win7Agent.allowWrite": false,',
      '  "win7Agent.localOnlyKnob": true,',
      '  "win7Agent.systemPrompt": ' + JSON.stringify(settingsAudit.LEGACY_DEFAULTS.systemPrompt[0]) + ',',
      '  "win7Agent.model": "deepseek-flash"',
      '}'
    ].join('\n'), 'utf8');

    const ctx = {
      extensionPath: active,
      globalStorageUri: { fsPath: path.join(userDir, 'globalStorage', id) }
    };
    const r = settingsAudit.audit(ctx);
    assert.strictEqual(r.retired.length, 1, 'retired allowWrite must be found in a real settings.json');
    assert.strictEqual(r.retired[0].key, 'win7Agent.allowWrite');
    assert.strictEqual(r.unknown.length, 1, 'the key nobody defines any more must be found');
    assert.strictEqual(r.unknown[0].key, 'win7Agent.localOnlyKnob');
    assert.strictEqual(r.legacy.length, 1, 'a value copied from the 0.3.12 default must be flagged');
    assert.strictEqual(r.siblings.length, 1, 'the leftover 0.3.12 folder must be listed');
    assert.strictEqual(r.siblings[0].version, '0.3.12');
    assert.ok(/设置体检报告/.test(settingsAudit.report(r)) && /0\.3\.12/.test(settingsAudit.report(r)),
      'the report must be readable text that names the offending version');

    /* 清理：只清「不认识的键」，且不能顺手删掉正常键的值。 */
    settings['win7Agent.model'] = 'deepseek-flash';
    settings['win7Agent.localOnlyKnob'] = true;
    const res = await settingsAudit.cleanup(ctx, { retired: false, unknown: true });
    assert.strictEqual(res.removed.length, 1, 'only the unknown key may be removed');
    assert.strictEqual(settings['win7Agent.localOnlyKnob'], undefined, 'unknown key must be gone from settings');
    assert.strictEqual(settings['win7Agent.model'], 'deepseek-flash', 'live settings must survive the cleanup');
    assert.strictEqual(typeof commands['win7Agent.auditSettings'], 'function',
      'the audit must be reachable from the command palette');
    fs.rmSync(root, { recursive: true, force: true });
    console.log('  PASS  settings audit finds stale keys/old defaults/old versions and cleans only what was asked');
  }

  ext.deactivate();
  Module._load = originalLoad;
  server.close();
  console.log('\nSmoke test passed against a mocked VS Code 1.70.2 host.');
}

main().catch(function (err) {
  console.error('\nSMOKE TEST FAILED: ' + (err && err.stack ? err.stack : err));
  server.close();
  process.exitCode = 1;
});
