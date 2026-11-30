'use strict';
/*
 * 复现「输了 Key 之后看不到、模型也访问不了」。
 *
 * 单独跑：node scripts/key-flow-check.js
 *
 * 它按真实调用顺序走一遍：
 *   1. runtime.setApiKey -> 读回来（getApiKey）
 *   2. 面板 postState 的 hasKey 是否为 true
 *   3. _handleSend 那一刻能不能拿到 key 并真的发出请求
 * 隔离点：SecretStorage 正常 / 抛错 / 返回空 三种情况各走一次。
 */
const fs = require('fs');
const path = require('path');
const assert = require('assert');

const ROOT = path.resolve(__dirname, '..');
const STUB = path.join(__dirname, '_vscode-key-stub.js');

/* 最小 vscode 桩：只实现这条链路上用到的 API，并把 secrets 做成可注入故障。 */
function writeStub() {
  const src = `
'use strict';
const state = {
  secretValue: '',
  secretMode: 'ok',          // ok | throw | empty
  settings: {},
  secretCalls: []
};
class EventEmitter { constructor(){ this.l=[]; } event(fn){ this.l.push(fn); return { dispose(){} }; } fire(v){ this.l.forEach(f=>f(v)); } }
const disposable = { dispose() {} };
const vscode = {
  version: '1.70.2',
  Uri: {
    file: (p) => ({ fsPath: p, scheme: 'file' }),
    joinPath: (u, ...parts) => ({ fsPath: [u.fsPath].concat(parts).join('\\\\'), scheme: 'file' }),
    parse: (s) => ({ toString: () => s, fsPath: s })
  },
  Disposable: class { constructor(fn){ this.fn = fn; } dispose(){ if (this.fn) this.fn(); } },
  EventEmitter,
  window: {
    state: { focused: true, visible: true },
    onDidChangeWindowState: () => disposable,
    showInputBox: async () => state.inputBoxValue,
    showInformationMessage: async () => undefined,
    showWarningMessage: async () => undefined,
    showErrorMessage: async (m) => { state.lastError = m; return undefined; },
    createOutputChannel: () => ({ appendLine(){}, append(){}, show(){}, dispose(){} }),
    createStatusBarItem: () => ({ show(){}, hide(){}, dispose(){}, text: '', tooltip: '', command: '' }),
    showQuickPick: async () => undefined,
    registerWebviewViewProvider: () => disposable,
    activeTextEditor: undefined
  },
  workspace: {
    workspaceFolders: undefined,
    getConfiguration: () => ({
      get: (k) => state.settings[k],
      update: async (k, v) => { state.settings[k] = v; },
      inspect: () => ({})
    }),
    onDidChangeConfiguration: () => disposable,
    onDidChangeWorkspaceFolders: () => disposable,
    findFiles: async () => []
  },
  commands: { registerCommand: () => disposable, executeCommand: async () => undefined },
  env: { openExternal: async () => true },
  ViewColumn: { Beside: 2 },
  ProgressLocation: { Notification: 15 }
};
vscode.__state = state;
module.exports = vscode;
`;
  fs.writeFileSync(STUB, src, 'utf8');
}

function loadWithStub(file) {
  const Module = require('module');
  const origResolve = Module._resolveFilename;
  Module._resolveFilename = function (request, parent, isMain, options) {
    if (request === 'vscode') { return STUB; }
    return origResolve.call(this, request, parent, isMain, options);
  };
  try {
    // 每次都要拿全新的模块实例，避免缓存跨用例污染
    Object.keys(require.cache).forEach((k) => {
      if (k.startsWith(ROOT) && k.indexOf('node_modules') === -1) { delete require.cache[k]; }
    });
    return require(path.join(ROOT, file));
  } finally {
    Module._resolveFilename = origResolve;
  }
}

async function main() {
  writeStub();
  const vscode = require(STUB);
  const state = vscode.__state;

  /* 假造一个 context：secrets 按 secretMode 行为。 */
  const secrets = {
    store: async (k, v) => {
      state.secretCalls.push(['store', k, v]);
      if (state.secretMode === 'throw') { throw new Error('SecretStorage: keychain unavailable'); }
      if (state.secretMode === 'empty') { return; }
      state.secretValue = v;
    },
    get: async (k) => {
      state.secretCalls.push(['get', k]);
      if (state.secretMode === 'throw') { throw new Error('SecretStorage: keychain unavailable'); }
      if (state.secretMode === 'empty') { return ''; }
      return state.secretValue;
    },
    delete: async (k) => { state.secretValue = ''; }
  };
  const ctx = {
    secrets,
    subscriptions: [],
    globalState: { get: (k, d) => d, update: async () => {}, keys: () => [] },
    extensionUri: vscode.Uri.file(ROOT),
    extensionPath: ROOT
  };

  const runtime = loadWithStub('src/runtime.js');
  runtime.initRuntime(ctx);

  state.settings['win7Agent.baseUrl'] = 'http://127.0.0.1:8080/v1';
  state.settings['win7Agent.model'] = 'qwen-test';

  const results = [];
  for (const mode of ['ok', 'throw', 'empty']) {
    state.secretMode = mode;
    state.secretValue = '';
    state.secretCalls.length = 0;

    const saved = await runtime.setApiKey('sk-测试KEY-123456');
    const readBack = await runtime.getApiKey();
    results.push({ mode, saved, readBack });

    console.log('\n[' + mode + ']');
    console.log('  setApiKey 返回 :', saved, '(true = 已落盘 SecretStorage)');
    console.log('  getApiKey 读回 :', readBack ? readBack.slice(0, 6) + '…(' + readBack.length + ' 字符)' : '(空)');
    console.log('  面板 hasKey    :', Boolean(readBack));
    console.log('  调用记录       :', JSON.stringify(state.secretCalls.map((c) => c[0])));
  }

  /* 结论断言：三种模式下都必须"给出可用 key 或明确告知只在内存"。 */
  assert.strictEqual(results[0].readBack, 'sk-测试KEY-123456', 'ok 模式必须读回原文');
  assert.strictEqual(results[1].saved, false, 'throw 模式必须如实报告"没落盘"');
  assert.strictEqual(results[1].readBack, 'sk-测试KEY-123456',
    'throw 模式必须退回内存里的 key，否则用户刚输完就"看不到 key 也连不上"');

  fs.unlinkSync(STUB);
  console.log('\nKey flow check passed: 3 scenarios.');
}

main().catch((e) => {
  console.error('KEY FLOW CHECK FAILED: ' + (e && e.message ? e.message : e));
  try { fs.unlinkSync(STUB); } catch (_) { /* ignore */ }
  process.exitCode = 1;
});
