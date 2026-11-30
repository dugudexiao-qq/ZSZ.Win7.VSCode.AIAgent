'use strict';

/*
 * 启动体检：量一量 activate 到底把时间花在哪。
 *
 *   node scripts/startup-profile.js
 *
 * 只用本地依赖（不加载 vscode），所以量到的是「模块解析 + 同步 IO」这部分
 * ——扩展宿主里最容易被忽略、也最该省的部分。每项都标"是否必要"：
 *   boot   启动路径上必须有
 *   lazy   第一次真正用到时才需要（可以推迟）
 *   idle   完全可以在空闲/后台跑
 */

const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');

/* 与 extension.js 顶部的 require 一致；VSCode 依赖的模块单独标出来。 */
const MODULES = [
  ['vscode', 'boot', '宿主注入，不算我们的开销'],
  ['path', 'boot', 'Node 内置'],
  ['fs', 'boot', 'Node 内置'],
  ['package.json', 'boot', '版本 / 命令 / 配置声明'],
  ['./src/runtime', 'boot', '配置、secret、globalState 入口'],
  ['./src/chatView', 'boot', '注册视图（面板 HTML 在首次挂载时才生成）'],
  ['./src/llmClient', 'lazy', '只有发请求/连通性检查才用'],
  ['./src/fileImport', 'lazy', '只有导入文件才用'],
  ['./src/rules', 'boot', '拼系统提示词要来'],
  ['./src/lessons', 'boot', '经验记忆要拼进提示词'],
  ['./src/endpoint', 'lazy', '只有设置地址时用'],
  ['./src/settingsAudit', 'idle', '启动体检——可以在面板首次可见后再做'],
  ['./src/rulePicker', 'lazy', '只有编辑规则时用'],
  ['./src/scheduler', 'boot', '要在启动时排定时器'],
  ['./src/updateCheck', 'idle', '已经在延迟后执行'],
  ['./src/modelWindow', 'boot', '上下文预算推荐'],
  ['./src/agent', 'lazy', '第一次发消息才用'],
  ['./src/shellEnv', 'lazy', '第一次跑命令才用'],
  ['./src/toolProtocol', 'lazy', '第一次解析工具调用才用'],
  ['./src/processRunner', 'lazy', '第一次跑命令才用'],
  ['./src/snapshots', 'lazy', '第一次写文件才用'],
  ['./src/compact', 'lazy', '第一次压缩历史才用'],
  ['./src/taskCheck', 'lazy', '自检时用'],
  ['./src/agentsMd', 'boot', '拼提示词时读 AGENTS.md'],
  ['./src/failure', 'lazy', '错误分类时用'],
  ['./src/profiles', 'lazy', '切换模型配置时才用'],
  ['./src/fileIndex', 'lazy', '@ 引用索引（首次打 @ 或拖文件）']
];

const MOCK_VSCODE = path.join(__dirname, '_vscode-stub.js');

function ensureStub() {
  if (fs.existsSync(MOCK_VSCODE)) { return; }
  fs.writeFileSync(MOCK_VSCODE, [
    "'use strict';",
    '/* 只为了让 startup-profile 能 require 到依赖 vscode 的模块；',
    ' * 不参与任何功能测试，量完就删。 */',
    'const noop = function () {};',
    'const handler = { get: function () { return noop; } };',
    'module.exports = new Proxy({ version: "1.70.2", Uri: { file: function () { return {}; }, joinPath: function () { return {}; } },',
    '  workspace: {}, window: { createOutputChannel: function () { return { appendLine: noop, append: noop, show: noop, dispose: noop }; } } }, handler);'
  ].join('\n'), 'utf8');
}

function loadWithStub(mod) {
  const id = require.resolve(path.join(ROOT, mod));
  const orig = require('module')._resolveFilename;
  require('module')._resolveFilename = function (request, parent, isMain, options) {
    if (request === 'vscode') { return MOCK_VSCODE; }
    return orig.call(this, request, parent, isMain, options);
  };
  try { return require(id); } finally { require('module')._resolveFilename = orig; }
}

function kb(file) {
  try { return (fs.statSync(path.join(ROOT, file)).size / 1024).toFixed(0) + ' KB'; }
  catch (e) { return '—'; }
}

ensureStub();
const rows = [];
let bootTotal = 0;
let allTotal = 0;

for (const [name, need, why] of MODULES) {
  const t = process.hrtime.bigint();
  let ok = true;
  try {
    if (name === 'vscode') { throw new Error('skip'); }
    loadWithStub(name);
  } catch (e) { ok = false; }
  const ms = Number(process.hrtime.bigint() - t) / 1e6;
  allTotal += ms;
  if (need === 'boot') { bootTotal += ms; }
  rows.push({ name, need, ms, ok, why });
}

rows.sort(function (a, b) { return b.ms - a.ms; });
console.log('\n  耗时    阶段    模块');
console.log('  ' + '─'.repeat(72));
for (const r of rows) {
  const ms = r.ok ? r.ms.toFixed(1).padStart(6) : '   n/a';
  console.log('  ' + ms + ' ms  ' + r.need.padEnd(6) + ' ' + r.name.padEnd(22) + ' ' + r.why);
}
console.log('  ' + '─'.repeat(72));
console.log('  boot 合计 ' + bootTotal.toFixed(1) + ' ms｜全部合计 ' + allTotal.toFixed(1) + ' ms');

/* 大文件：媒体资源不进 Node 加载路径，但会影响 webview 首屏。 */
console.log('\n  webview 首屏资源：');
for (const f of ['media/chat.js', 'media/chat.css', 'media/markdown.js', 'extension.js', 'src/chatView.js']) {
  console.log('    ' + kb(f).padStart(8) + '  ' + f);
}
console.log('');

fs.unlinkSync(MOCK_VSCODE);
