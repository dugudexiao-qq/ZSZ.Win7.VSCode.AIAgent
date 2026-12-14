'use strict';

/* Offline self-test. No network, no vscode module, no npm dependencies.
 * Run with: node scripts/selftest.js   (or: npm run selftest)
 */

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const zlib = require('zlib');
const { createSseDecoder, buildRequestOptions, isLocalEndpoint, classifyError, extractReasoning, messageToContent } = require('../src/llmClient');
const { parseToolCall, parseToolCalls, hasBrokenToolTemplate } = require('../src/toolProtocol');
// agent.js imports vscode for its tool implementations; the pure helpers we
// test here only need a placeholder module at require time.
const Module = require('module');
const originalLoad = Module._load;
Module._load = function (request) {
  if (request === 'vscode') { return { workspace: {}, window: {} }; }
  return originalLoad.apply(this, arguments);
};
const { historyLimit, subtaskLimit, isSubtaskMode, confirmTimeoutMs, confirmWithTimeout, replayAsStream, CONFIRM_TIMEOUT, CONFIRM_CANCELLED, SUBTASK_MAX_DEPTH, contextCharLimit, takeRecent, needsAutoRetry } = require('../src/agent');
Module._load = originalLoad;
const { isPathInside, truncate, truncateMiddle } = require('../src/pathUtils');
const rules = require('../src/rules');
const fileImport = require('../src/fileImport');
const proc = require('../src/processRunner');
const endpoint = require('../src/endpoint');
const taskCheck = require('../src/taskCheck');
const failure = require('../src/failure');
const modelWindow = require('../src/modelWindow');
const md = require('../media/markdown');
const manifest = require('../package.json');

let passed = 0;
const pending = [];
function check(name, fn) {
  fn();
  passed += 1;
  console.log('  PASS  ' + name);
}
/* Async checks are queued and awaited at the end, so a promise-based module
 * (the @ mention file walk) can be tested without turning the whole file into
 * a promise chain. */
function checkAsync(name, fn) {
  pending.push(fn().then(function () {
    passed += 1;
    console.log('  PASS  ' + name);
  }));
}

function makeError(props) {
  const err = new Error('synthetic');
  Object.keys(props).forEach(function (k) { err[k] = props[k]; });
  return err;
}

/* Build a minimal ZIP by hand so the zero-dependency reader can be tested
 * without shipping binary fixtures. CRC fields are left at 0 because our
 * reader does not use them. */
function makeZip(files) {
  const locals = [];
  const centrals = [];
  let offset = 0;
  files.forEach(function (f) {
    const name = Buffer.from(f.name, 'utf8');
    const data = Buffer.from(f.data, 'utf8');
    const comp = f.deflate ? zlib.deflateRawSync(data) : data;
    const method = f.deflate ? 8 : 0;
    const lh = Buffer.alloc(30);
    lh.writeUInt32LE(0x04034b50, 0);
    lh.writeUInt16LE(20, 4);
    lh.writeUInt16LE(method, 8);
    lh.writeUInt32LE(comp.length, 18);
    lh.writeUInt32LE(data.length, 22);
    lh.writeUInt16LE(name.length, 26);
    locals.push(lh, name, comp);
    const ch = Buffer.alloc(46);
    ch.writeUInt32LE(0x02014b50, 0);
    ch.writeUInt16LE(20, 4);
    ch.writeUInt16LE(20, 6);
    ch.writeUInt16LE(method, 10);
    ch.writeUInt32LE(comp.length, 20);
    ch.writeUInt32LE(data.length, 24);
    ch.writeUInt16LE(name.length, 28);
    ch.writeUInt32LE(offset, 42);
    centrals.push(ch, name);
    offset += lh.length + name.length + comp.length;
  });
  const cd = Buffer.concat(centrals);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(files.length, 8);
  eocd.writeUInt16LE(files.length, 10);
  eocd.writeUInt32LE(cd.length, 12);
  eocd.writeUInt32LE(offset, 16);
  return Buffer.concat(locals.concat([cd, eocd]));
}

(async function () {
try {
  check('SSE decoder reassembles split chunks and ignores comments', function () {
    const decoder = createSseDecoder();
    let events = [];
    [
      'data: {"choices":[{"delta":{"content":"Hel"}}]}\n\ndata: {"choices":',
      '[{"delta":{"content":"lo"}}]}\n\n',
      ': keepalive\n\ndata: [DONE]\n\n'
    ].forEach(function (chunk) {
      events = events.concat(decoder.push(chunk));
    });
    events = events.concat(decoder.flush());
    assert.strictEqual(events.length, 3);
    assert.strictEqual(JSON.parse(events[0]).choices[0].delta.content, 'Hel');
    assert.strictEqual(JSON.parse(events[1]).choices[0].delta.content, 'lo');
    assert.strictEqual(events[2], '[DONE]');
  });

  check('SSE decoder handles CRLF frames', function () {
    const decoder = createSseDecoder();
    const events = decoder.push('data: {"a":1}\r\n\r\n');
    assert.strictEqual(events.length, 1);
    assert.strictEqual(JSON.parse(events[0]).a, 1);
  });

  check('SSE flush keeps a trailing event with event:/id: lines (v1.21.1)', function () {
    /* 旧 flush 只看 buffer 是否以 data: 开头 —— 末尾事件前面带 event:/id:
     * 行（SSE 规范允许）或没写 \n\n 就会被整条吞掉，思考流最后一帧丢失。 */
    const decoder = createSseDecoder();
    let events = decoder.push('data: {"a":1}\n\n');
    events = events.concat(decoder.push('event: message\nid: 42\ndata: {"b":2}'));
    assert.strictEqual(events.length, 1, 'incomplete frame stays buffered');
    events = events.concat(decoder.flush());
    assert.strictEqual(events.length, 2, 'flush must release the trailing event');
    assert.strictEqual(JSON.parse(events[1]).b, 2);
  });

  check('SSE decoder keeps CRLF frames separate at every chunk boundary (v1.24.1)', function () {
    /* cut=16 曾把 \r 与 \n 切到两块：逐块 replace 两边都不成对，
     * 拼回 buffer 后两帧之间隔着 '\r'，两个 data 行被并成一个事件，
     * safeParse 返回 null —— 用户看到的是"回答静默少了一段"。 */
    const stream = 'data: {"a":1}\r\n\r\ndata: {"b":2}\r\n\r\n';
    for (let cut = 0; cut <= stream.length; cut++) {
      const decoder = createSseDecoder();
      let events = decoder.push(stream.slice(0, cut)).concat(decoder.push(stream.slice(cut)));
      events = events.concat(decoder.flush());
      assert.strictEqual(events.length, 2, 'cut ' + cut + ': ' + JSON.stringify(events));
      assert.strictEqual(JSON.parse(events[0]).a, 1, 'cut ' + cut);
      assert.strictEqual(JSON.parse(events[1]).b, 2, 'cut ' + cut);
    }
  });

  check('SSE decoder strips a CR held at the chunk tail before [DONE] (v1.24.1)', function () {
    const decoder = createSseDecoder();
    const events = decoder.push('data: {"a":1}\r\n\r\ndata: [DONE]\r').concat(decoder.push('\n\r\n'));
    assert.strictEqual(events.length, 2, JSON.stringify(events));
    assert.strictEqual(events[1], '[DONE]', 'a stray CR would break the [DONE] equality check');
  });

  check('request builder targets /v1/chat/completions over https', function () {
    const built = buildRequestOptions({
      config: { baseUrl: 'https://api.example.com/v1/', proxy: '', extraCaFile: '' },
      apiKey: 'sk-test',
      pathSuffix: '/chat/completions',
      payload: '{"a":1}',
      stream: false,
      timeoutMs: 1234
    });
    assert.strictEqual(built.isHttps, true);
    assert.strictEqual(built.options.hostname, 'api.example.com');
    assert.strictEqual(built.options.path, '/v1/chat/completions');
    assert.strictEqual(built.options.headers.Authorization, 'Bearer sk-test');
    assert.strictEqual(built.options.headers['Content-Length'], 7);
    assert.strictEqual(built.options.timeout, 1234);
  });

  check('request builder allows plain http for an intranet relay', function () {
    const built = buildRequestOptions({
      config: { baseUrl: 'http://192.168.1.10:8080/v1', proxy: '', extraCaFile: '' },
      apiKey: 'local', pathSuffix: '/chat/completions', payload: '{}', stream: false, timeoutMs: 5000
    });
    assert.strictEqual(built.isHttps, false);
    assert.strictEqual(String(built.options.port), '8080');
  });

  check('request builder rejects unsupported protocols', function () {
    assert.throws(function () {
      buildRequestOptions({
        config: { baseUrl: 'ftp://example.com/v1', proxy: '', extraCaFile: '' },
        apiKey: 'x', pathSuffix: '/chat/completions', payload: '{}', stream: false
      });
    }, /Unsupported protocol/);
  });

  check('empty baseUrl fails with a clear "set endpoint" hint (no built-in address)', function () {
    assert.throws(function () {
      buildRequestOptions({
        config: { baseUrl: '', proxy: '', extraCaFile: '' },
        apiKey: 'x', pathSuffix: '/chat/completions', payload: '{}', stream: false
      });
    }, /未设置模型服务地址|设置服务地址/);
  });

  check('tool protocol parses plain JSON, fenced JSON, mixed text and DSML/XML calls', function () {
    assert.deepStrictEqual(
      parseToolCall('{"tool":"readFile","args":{"path":"src/a.js"}}'),
      { tool: 'readFile', args: { path: 'src/a.js' } }
    );
    /* v1.16.0：新工具也要能被修复分支认出来，否则模型按简写发时会被丢掉。 */
    assert.deepStrictEqual(
      parseToolCall('{"tool":"grep","args":{"pattern":"function main","include":".js"}}'),
      { tool: 'grep', args: { pattern: 'function main', include: '.js' } },
      'grep must parse like any other tool'
    );
    assert.deepStrictEqual(
      parseToolCall('{"grep":{"pattern":"TODO"}}'),
      { tool: 'grep', args: { pattern: 'TODO' } },
      'the shorthand {"toolName":{...}} form must be repaired for grep too'
    );
    assert.deepStrictEqual(
      parseToolCall('{"tool":"readFile","args":{"paths":["a.js","b.js"]}}'),
      { tool: 'readFile', args: { paths: ['a.js', 'b.js'] } },
      'readFile must accept a paths array'
    );
    assert.strictEqual(parseToolCall('```json\n{"tool":"listFiles"}\n```').tool, 'listFiles');
    // 模型把说明文字写在 JSON 前后 —— 必须仍能识别出工具调用（否则会被误当最终回答、任务假完成）
    assert.deepStrictEqual(
      parseToolCall('工作区只有 3 个文件，先读第一个：\n{"tool":"readFile","args":{"path":"index.html"}}'),
      { tool: 'readFile', args: { path: 'index.html' } }
    );
    assert.deepStrictEqual(
      parseToolCall('{"tool":"listFiles","args":{}}\n说明：以上命令复制文件'),
      { tool: 'listFiles', args: {} }
    );
    // DeepSeek 等模型的 DSML / XML 函数调用格式（全角/半角竖线、有无 DSML 前缀）
    assert.deepStrictEqual(
      parseToolCall('<｜｜DSML｜｜ invoke name="readFile">\n<｜｜DSML｜｜ parameter name="args" string="false">{"path":"index.html"}</｜｜DSML｜｜ parameter>\n</｜｜DSML｜｜ invoke>'),
      { tool: 'readFile', args: { path: 'index.html' } }
    );
    assert.strictEqual(
      parseToolCall('<invoke name="listFiles"><parameter name="args" string="false">{}</parameter></invoke>').tool,
      'listFiles'
    );
    /* DeepSeek V3.2 的新分隔符：全角竖线 + ｟ ｠（U+FF5F/FF60）。用户实际
     * 见到的就是这一坨被原样当成回答打印出来——必须解析成可执行的调用。 */
    const v32 = '<｜｟DSML｠｜ calls>\n<｜｟DSML｠｜ invoke name="readFile">\n' +
      '<｜｟DSML｠｜ parameter name="args" string="false">{"path": "target.js"}</｜｟DSML｠｜ parameter>\n' +
      '</｟DSML｠｜ invoke>\n</｟DSML｠｜ calls>';
    assert.deepStrictEqual(parseToolCall(v32), { tool: 'readFile', args: { path: 'target.js' } });
    assert.strictEqual(hasBrokenToolTemplate(v32), false, 'a well-formed ｟｠ call is not a broken template');
    /* 只有外层 calls、没有 invoke 名字：解析不出，但必须交给重试，不能当回答。 */
    assert.strictEqual(hasBrokenToolTemplate('<｜｟DSML｠｜ calls>\n</｜｟DSML｠｜ calls>'), true);
    // 模板退化兜底（v1.7.2）：竖线带空格、invoke 无闭合也要能识别出工具名
    assert.strictEqual(
      parseToolCall('< | | | | DSML | | | |\n<｜｜DSML｜｜ invoke name="runCommand">\n< | | DSML | |').tool,
      'runCommand'
    );
    // 坏模板检测（v1.7.3）：invoke 开标签整个缺失、只剩参数标签与孤立闭合——
    // 解析不出调用，但必须能识别为「坏模板」交给 agent 回填格式纠错；
    // 好调用与普通文字不能误判。
    const brokenLeak = '<｜｜DSML｜｜ calls>\n<｜｜DSML｜｜ parameter name="args" string="false">{"command":"dir","shell":"powershell"}</｜｜DSML｜｜ parameter>\n</｜｜DSML｜｜ invoke>\n</｜｜DSML｜｜ calls>';
    assert.strictEqual(parseToolCall(brokenLeak), null);
    assert.strictEqual(hasBrokenToolTemplate(brokenLeak), true);
    assert.strictEqual(hasBrokenToolTemplate('<｜｜DSML｜｜ invoke name="readFile"><｜｜DSML｜｜ parameter name="args" string="false">{"path":"a.txt"}</｜｜DSML｜｜ parameter></｜｜DSML｜｜ invoke>'), false);
    assert.strictEqual(hasBrokenToolTemplate('任务已完成。'), false);
    assert.strictEqual(hasBrokenToolTemplate('HTML 里 <parameter> 不是标准标签。'), false);
    /* v1.24.4：独占一行的裸工具名标签（截图里模型把 <runCommand> 当正文吐出）
     * 必须识别为坏模板交给重试；正文里讨论这个写法时不能误伤。 */
    assert.strictEqual(parseToolCall('先确认工作目录。\n<runCommand>'), null);
    assert.strictEqual(hasBrokenToolTemplate('先确认工作目录。\n<runCommand>'), true);
    assert.strictEqual(hasBrokenToolTemplate('< readFile >'), true);
    assert.strictEqual(hasBrokenToolTemplate('</runCommand>'), true);
    assert.strictEqual(hasBrokenToolTemplate('正文里提到 <runCommand> 这种写法是可以的'), false);
    assert.strictEqual(hasBrokenToolTemplate('总结：runCommand 已执行 2 次。'), false);
    assert.strictEqual(parseToolCall('Just a normal answer.'), null);
    assert.strictEqual(parseToolCall('{not json}'), null);
    /* v1.21.2：网关把工具调用放在 tool_calls（正文空/null）或 content 数组里。 */
    const tc = [{ id: '1', type: 'function', function: { name: 'readFile', arguments: '{"path":"a.txt"}' } }];
    assert.deepStrictEqual(parseToolCall(messageToContent({ content: '', tool_calls: tc })),
      { tool: 'readFile', args: { path: 'a.txt' } }, 'standard tool_calls with empty content');
    assert.deepStrictEqual(parseToolCall(messageToContent({ content: null, tool_calls: tc })),
      { tool: 'readFile', args: { path: 'a.txt' } }, 'standard tool_calls with null content');
    assert.deepStrictEqual(parseToolCall(messageToContent({ content: [
      { type: 'text', text: '{"tool":"readFile","args":{"path":"a.txt"}}' }
    ] })), { tool: 'readFile', args: { path: 'a.txt' } }, 'array content segments');
    assert.strictEqual(parseToolCall(messageToContent({ content: '正在读取', tool_calls: tc })).tool,
      'readFile', 'prose plus tool_calls still yields the call');
    assert.strictEqual(parseToolCalls(messageToContent({ content: '', tool_calls: tc.concat([
      { id: '2', type: 'function', function: { name: 'listFiles', arguments: '{"path":"."}' } }
    ]) })).length, 2, 'multiple tool_calls are all extracted');
    /* DeepSeek 原生 token：<｜tool▁call▁begin｜>tool<｜tool▁sep｜>name ... */
    const dsToken = '<｜tool▁calls▁begin｜><｜tool▁call▁begin｜>tool<｜tool▁sep｜>readFile\n```json\n' +
      '{"path":"a.txt"}\n```<｜tool▁call▁end｜><｜tool▁calls▁end｜>';
    assert.deepStrictEqual(parseToolCall(dsToken), { tool: 'readFile', args: { path: 'a.txt' } },
      'DeepSeek native tool token with tool keyword prefix');
  });

  check('path guard blocks traversal and absolute escapes', function () {
    const root = path.resolve('C:' + path.sep + 'proj');
    assert.strictEqual(isPathInside(root, path.join('src', 'a.js')), true);
    assert.strictEqual(isPathInside(root, '..' + path.sep + 'secret.txt'), false);
    assert.strictEqual(isPathInside(root, path.sep + 'etc' + path.sep + 'passwd'), false);
    assert.strictEqual(isPathInside(root, ''), false);
  });

  check('truncate keeps output bounded', function () {
    const out = truncate('abcdef', 3);
    assert.ok(out.indexOf('abc') === 0);
    assert.ok(out.indexOf('truncated') !== -1);
    assert.strictEqual(truncate('abc', 10), 'abc');
  });

  check('error hints point at the right Win7 remedy', function () {
    assert.ok(/extraCaFile/.test(classifyError(makeError({ code: 'UNABLE_TO_VERIFY_LEAF_SIGNATURE', message: 'cert' }))));
    assert.ok(/API key/.test(classifyError(makeError({ status: 401, body: '' }))));
    assert.ok(/\/v1/.test(classifyError(makeError({ status: 404, body: '' }))));
    assert.ok(/http\.proxy/.test(classifyError(makeError({ code: 'ECONNRESET', message: 'socket hang up' }))));
    assert.strictEqual(classifyError(makeError({ cancelled: true })), 'Cancelled.');
  });

  check('local endpoint detection (localhost / private LAN / cloud)', function () {
    assert.strictEqual(isLocalEndpoint('http://127.0.0.1:8080/v1'), true);
    assert.strictEqual(isLocalEndpoint('http://localhost:11434/v1'), true);
    assert.strictEqual(isLocalEndpoint('http://192.168.1.20:8080/v1'), true);
    assert.strictEqual(isLocalEndpoint('https://api.openai.com/v1'), false);
    assert.strictEqual(isLocalEndpoint(''), false);
  });

  check('empty API key omits the Authorization header', function () {
    const built = buildRequestOptions({
      config: { baseUrl: 'http://127.0.0.1:8080/v1', proxy: '', extraCaFile: '' },
      apiKey: '', pathSuffix: '/chat/completions', payload: '{}', stream: false
    });
    assert.strictEqual(built.options.headers.Authorization, undefined);
  });

  check('local connection errors point at the model server', function () {
    const hint = classifyError(makeError({ code: 'ECONNREFUSED', message: 'connect ECONNREFUSED' }), { localEndpoint: true });
    assert.ok(/local model server/.test(hint));
  });

  check('real reasoning fields are extracted, absent ones stay empty', function () {
    assert.strictEqual(extractReasoning({ reasoning_content: '思考A' }), '思考A');
    assert.strictEqual(extractReasoning({ reasoning: '思考B' }), '思考B');
    assert.strictEqual(extractReasoning({ content: '普通回答' }), '');
    assert.strictEqual(extractReasoning(null), '');
  });

  /* ---- rules / memory / constraints ---- */

  check('rules are trimmed, deduplicated and capped', function () {
    const list = rules.normalizeRules(['  回答  用中文  ', '回答 用中文', '', null, '第二条']);
    assert.deepStrictEqual(list, ['回答 用中文', '第二条']);
    assert.strictEqual(rules.sanitizeRule('x'.repeat(500)).length, rules.MAX_RULE_CHARS);
    const many = [];
    for (let i = 0; i < 40; i++) { many.push('rule ' + i); }
    assert.strictEqual(rules.normalizeRules(many).length, rules.MAX_RULES);
  });

  check('system prompt combines defaults, memory and constraints with a priority order', function () {
    const prompt = rules.compileSystemPrompt({
      basePrompt: 'BASE',
      defaultRules: ['默认规则'],
      memoryRules: ['记忆规则'],
      rememberRules: true,
      constraints: { readOnly: true, deniedTools: ['insertText'], allowedReadGlobs: ['**/*'] }
    });
    assert.ok(prompt.indexOf('BASE') === 0);
    assert.ok(/默认规则/.test(prompt) && /记忆规则/.test(prompt));
    assert.ok(/运行约束/.test(prompt) && /只读模式/.test(prompt));
    assert.ok(/运行约束 > 长期通用要求/.test(prompt));
    const disabled = rules.compileSystemPrompt({
      basePrompt: 'BASE', defaultRules: [], memoryRules: ['记忆规则'], rememberRules: false, constraints: {}
    });
    assert.ok(!/记忆规则/.test(disabled), 'rememberRules=false must exclude memory');
    assert.ok(/工具能力/.test(prompt) && /createFile/.test(prompt), 'createFile capability must be injected regardless of basePrompt');
    assert.ok(/工具能力/.test(disabled), 'tool capability section must be present even with no base prompt rules');
    // runCommand must NOT be described as workspace-path-bound — that wording
    // made the model refuse legitimate whole-directory copy tasks (v0.3.19).
    assert.ok(/工作方式/.test(prompt), 'work-style guidance section must be present');
    assert.ok(/runCommand 不受.*工作区路径|不受工作区路径.*runCommand|runCommand 执行本机命令，不受此工作区路径限制/.test(prompt),
      'prompt must state runCommand is not bound by the workspace path limit');
    assert.ok(/Copy-Item|robocopy/.test(prompt), 'prompt must teach one-command whole-directory copy');
    assert.ok(/不要反复追问|选合理默认方案/.test(prompt), 'prompt must tell the model to act instead of asking endless clarifications');
    // v1.6.6: small-model work rules (distilled from mature agent prompts).
    assert.ok(/一轮只调一个工具/.test(prompt), 'one tool call per round must be stated');
    assert.ok(/失败恢复/.test(prompt) && /不要原样重试/.test(prompt), 'error-recovery playbook must be present');
    assert.ok(/动手前先看/.test(prompt) && /最小改动/.test(prompt), 'read-before-write and minimal-diff rules must be present');
    assert.ok(/完成必须有证据/.test(prompt), 'evidence-based completion rule must be present');
  });

  check('hard constraints block denied tools, writes and out-of-whitelist paths', function () {
    const c = { readOnly: true, deniedTools: ['runCommand'], allowedReadGlobs: ['src/**/*'] };
    assert.strictEqual(rules.checkToolCall({ tool: 'runCommand', args: {} }, c).allowed, false);
    assert.strictEqual(rules.checkToolCall({ tool: 'insertText', args: { text: 'x' } }, c).allowed, false);
    assert.strictEqual(rules.checkToolCall({ tool: 'createFile', args: { path: 'a.txt', text: 'x' } }, c).allowed, false, 'createFile blocked in read-only');
    assert.strictEqual(rules.checkToolCall({ tool: 'saveText', args: {} }, c).allowed, false);
    assert.strictEqual(rules.checkToolCall({ tool: 'readFile', args: { path: 'secret.txt' } }, c).allowed, false);
    assert.strictEqual(rules.checkToolCall({ tool: 'readFile', args: { path: 'src/a.js' } }, c).allowed, true);
    assert.strictEqual(rules.checkToolCall({ tool: 'importFile', args: { path: 'docs/a.md' } }, c).allowed, false);
    const writable = { readOnly: false, deniedTools: [], allowedReadGlobs: ['**/*'] };
    assert.strictEqual(rules.checkToolCall({ tool: 'createFile', args: { path: 'a.txt', text: 'x' } }, writable).allowed, true, 'createFile allowed in write mode');
  });

  check('glob whitelist matches nested paths but not siblings', function () {
    assert.strictEqual(rules.isPathAllowed('src/a.js', ['src/**/*']), true);
    assert.strictEqual(rules.isPathAllowed('src/deep/b.js', ['src/**/*']), true);
    assert.strictEqual(rules.isPathAllowed('docs/a.md', ['src/**/*']), false);
    assert.strictEqual(rules.isPathAllowed('a.md', ['*.md']), true);
    assert.strictEqual(rules.isPathAllowed('docs/a.md', ['*.md']), false);
  });

  /* ---- subtask mode + unbounded conversation rounds (v1.1.0) ---- */
  check('subtask mode is advertised in the prompt only when enabled and gated in code', function () {
    const on = rules.compileSystemPrompt({
      basePrompt: 'BASE', constraints: { subtaskMode: true }, subtaskMode: true
    });
    const off = rules.compileSystemPrompt({
      basePrompt: 'BASE', constraints: { subtaskMode: false }, subtaskMode: false
    });
    assert.ok(/子任务模式（已开启）/.test(on) && /runSubtask/.test(on));
    assert.ok(/子任务模式\n/.test(off) && !/子任务模式（已开启）/.test(off));
    assert.strictEqual(rules.checkToolCall({ tool: 'runSubtask', args: { goal: 'x' } }, { subtaskMode: false }).allowed, false);
    assert.strictEqual(rules.checkToolCall({ tool: 'runSubtask', args: { goal: 'x' } }, { subtaskMode: true }).allowed, true);
    assert.strictEqual(SUBTASK_MAX_DEPTH, 2, 'nested subtasks must be bounded');
  });

  /* ---- v1.11.8: 子任务一项一次，漏项要能兜住 ---- */
  check('subtasks: one call per plan item, budget echoed back, incomplete plans nudged', function () {
    const agent = require('../src/agent');
    assert.strictEqual(agent.countPlanItems('1) 读文件\n2) 改文件'), 2);
    assert.strictEqual(agent.countPlanItems('1. 甲\n2. 乙\n3. 丙'), 3);
    assert.strictEqual(agent.countPlanItems('3、丙'), 1);
    assert.strictEqual(agent.countPlanItems('- 读文件\n- 改文件'), 0, 'dash bullets are not a plan');
    assert.strictEqual(agent.countPlanItems(''), 0);

    const on = rules.compileSystemPrompt({
      basePrompt: 'BASE', constraints: { subtaskMode: true }, subtaskMode: true
    });
    assert.ok(/每一项各调用一次 runSubtask/.test(on), 'prompt must ask for one call per item');
    assert.ok(/不要把「已经委派过一次」当成任务结束/.test(on),
      'prompt must say one delegation is not the end of the task');

    const src = fs.readFileSync(path.join(__dirname, '..', 'src', 'agent.js'), 'utf8');
    assert.ok(/剩余子任务额度/.test(src), 'subtask result must echo the remaining budget');
    assert.ok(/PLAN INCOMPLETE/.test(src), 'an incomplete plan must trigger a single nudge');
    assert.strictEqual(/planNudged = true/.test(src), true);
  });

  check('history / subtask budgets are configurable, not hard-coded to 10 rounds', function () {
    assert.strictEqual(historyLimit({ maxHistoryMessages: 400 }), 400);
    assert.strictEqual(historyLimit({ maxHistoryMessages: 1 }), 100, 'invalid values fall back safely');
    assert.strictEqual(historyLimit({}), 100);
    assert.strictEqual(subtaskLimit({ maxSubtasksPerRun: 20 }), 20);
    assert.strictEqual(subtaskLimit({}), 6);
    assert.strictEqual(isSubtaskMode({ subtaskMode: true }), true);
    assert.strictEqual(isSubtaskMode({ constraints: { subtaskMode: false } }), false);
  });

  check('confirm dialog timeout is configurable with a safe default and a distinct sentinel', function () {
    assert.strictEqual(confirmTimeoutMs({}), 120000, 'missing config falls back to 120 s');
    assert.strictEqual(confirmTimeoutMs({ confirmTimeoutMs: 0 }), 120000, '0 is invalid');
    assert.strictEqual(confirmTimeoutMs({ confirmTimeoutMs: -1 }), 120000, 'negative is invalid');
    assert.strictEqual(confirmTimeoutMs({ confirmTimeoutMs: 'abc' }), 120000, 'NaN is invalid');
    assert.strictEqual(confirmTimeoutMs({ confirmTimeoutMs: 45000 }), 45000);
    assert.strictEqual(typeof CONFIRM_TIMEOUT, 'string');
    assert.notStrictEqual(CONFIRM_TIMEOUT, undefined, 'timeout sentinel must never equal a real answer');
    assert.strictEqual(typeof CONFIRM_CANCELLED, 'string');
    assert.notStrictEqual(CONFIRM_CANCELLED, CONFIRM_TIMEOUT, 'cancel and timeout must be distinguishable');
  });

  checkAsync('Stop cancels a pending confirmation immediately (v1.21.3)', async function () {
    // A modal that never gets clicked: only cancellation may end the wait.
    const never = new Promise(function () {});
    let cancelCb = null;
    let disposed = false;
    const token = {
      isCancellationRequested: false,
      onCancellationRequested: function (fn) { cancelCb = fn; return { dispose: function () { disposed = true; } }; }
    };
    let cancelNotice = false;
    const t0 = Date.now();
    const p = confirmWithTimeout(never, 30000, null, token, function () { cancelNotice = true; });
    setTimeout(function () { token.isCancellationRequested = true; if (cancelCb) { cancelCb(); } }, 20);
    const value = await p;
    assert.strictEqual(value, CONFIRM_CANCELLED, 'cancelled wait must return the cancel sentinel');
    assert.ok(Date.now() - t0 < 1000, 'must not wait for the timeout when cancelled');
    assert.ok(cancelNotice, 'cancel notice callback must fire so the UI explains it');
    assert.ok(disposed, 'cancellation subscription must be disposed');
  });

  checkAsync('confirm dialog still honours timeout and a real click (v1.21.3)', async function () {
    const never = new Promise(function () {});
    const timedOut = await confirmWithTimeout(never, 80, null, null, null);
    assert.strictEqual(timedOut, CONFIRM_TIMEOUT, 'no-token path must keep the timeout fallback');
    const clicked = await confirmWithTimeout(Promise.resolve('Run'), 5000, null, null, null);
    assert.strictEqual(clicked, 'Run', 'a real click must still win');
  });

  checkAsync('Stop during streamed playback aborts the round (v1.21.4)', async function () {
    /* 复现真实缺陷：stream=true 时 Stop 只让回放静默 return，调用方会把
     * 完整正文当成功返回、落库、标记「已完成」、队列继续。这里必须抛错，
     * 走和 HTTP/确认取消一样的失败路径。 */
    const token = { isCancellationRequested: false };
    let threw = false;
    let emitted = 0;
    const longText = '一段用于流式回放的正文'.repeat(50);
    const p = replayAsStream(longText, function () { emitted += 1; }, token);
    setTimeout(function () { token.isCancellationRequested = true; }, 20);
    try { await p; } catch (e) { threw = /cancel/i.test(String(e && e.message)); }
    assert.ok(threw, 'cancelled playback must throw Cancelled so the round fails instead of completing');
    assert.ok(emitted > 1 && emitted < 100, 'playback must have started but not fully drained');
  });

  checkAsync('streamed playback still completes fully when not cancelled (v1.21.4)', async function () {
    const events = [];
    const token = { isCancellationRequested: false };
    await replayAsStream('abcdefghij', function (e) { events.push(e); }, token);
    const text = events.filter(function (e) { return e.type === 'delta'; })
      .map(function (e) { return e.text; }).join('');
    assert.strictEqual(text, 'abcdefghij', 'without cancellation every chunk must be delivered');
  });

  /* ---- 写入确认已取消（v1.15.3）：可写即已授权 ---- */
  check('writes no longer ask for a second permission after the write switch is on', function () {
    const agentSrc = fs.readFileSync(path.join(__dirname, '..', 'src', 'agent.js'), 'utf8');
    assert.ok(!/confirmWriteAction/.test(agentSrc),
      'the per-write modal must be gone: "writable" already means "you may write"');
    assert.ok(!/isWriteConfirm/.test(agentSrc), 'the switch itself must be gone too');
    /* 仍然要能被只读/黑名单挡住——取消的是弹窗，不是权限。 */
    const c = { readOnly: true, planMode: 'off', deniedTools: [], allowedReadGlobs: ['**/*'], subtaskMode: true };
    assert.strictEqual(rules.checkToolCall({ tool: 'createFile', args: { path: 'a.txt', text: 'x' } }, c).allowed, false,
      'read-only must still block writes');
    /* 需要逐次把关时用计划模式：写前先交 change 申请。 */
    const plan = rules.compileSystemPrompt({
      constraints: Object.assign({}, c, { readOnly: false, planMode: 'on' }), basePrompt: 'B'
    });
    assert.ok(/change/.test(plan) && /计划模式（已开启/.test(plan),
      'the plan mode is the replacement for per-write confirmation');
    const desc = rules.describeConstraints({ readOnly: false, planMode: 'off', deniedTools: [], allowedReadGlobs: ['**/*'] });
    assert.ok(desc.some(function (l) { return /落盘前不再弹窗/.test(l); }),
      'the constraint summary must say writes go straight through');
  });

  /* ---- @ 里也要能选目录（v1.15.7） ---- */
  check('the file index lists directories too, marked by a trailing slash', async function () {
    const { walkWorkspace } = require('../src/fileIndex');
    const tree = {
      '/r': [['src', 2], ['README.md', 1], ['node_modules', 2]],
      '/r/src': [['a.js', 1], ['utils', 2]],
      '/r/src/utils': [['b.js', 1]]
    };
    const readDirectory = async (u) => tree[u.path] || [];
    const joinPath = (u, name) => ({ path: u.path + '/' + name });
    const out = await walkWorkspace([{ path: '/r' }], readDirectory, joinPath, {});
    const dirs = out.files.filter((x) => x.slice(-1) === '/');
    assert.deepStrictEqual(dirs, ['src/', 'src/utils/'],
      'every readable directory must be referenceable');
    assert.ok(out.files.indexOf('node_modules/') === -1, 'the skip list still applies to directories');
    assert.ok(out.dirCount === 2, 'the count must be reported for the panel hint');
    /* 没有尾随斜杠的条目必须是文件——这是前后端唯一的区分依据。 */
    out.files.forEach(function (f) {
      if (f.slice(-1) !== '/') {
        assert.ok(/\.[A-Za-z0-9]+$/.test(f), 'a non-directory entry must look like a file: ' + f);
      }
    });
  });

  check('directories sort before files so a folder can be picked without scrolling', async function () {
    const { walkWorkspace } = require('../src/fileIndex');
    const tree = {
      '/r': [['aa', 1], ['zz', 2]],
      '/r/zz': [['deep.txt', 1]]
    };
    const out = await walkWorkspace([{ path: '/r' }], async (u) => tree[u.path] || [],
      (u, n) => ({ path: u.path + '/' + n }), {});
    assert.strictEqual(out.files[0], 'zz/', 'a directory outranks a same-level file');
  });

  /* ---- 技能注册表（v1.16.1） ---- */
  check('a skill only fires on its own topic, and never on an unrelated message', function () {
    const skills = require('../src/skills');
    assert.ok(skills.SKILLS.length >= 4, 'the registry must have the declared skills');

    assert.deepStrictEqual(skills.renderSkills({ text: '帮我改一下这个慢查询' }).ids, ['sql-review']);
    assert.deepStrictEqual(skills.renderSkills({ text: '这个 dmp 文件怎么打开' }).ids, ['win7-shell']);
    assert.deepStrictEqual(skills.renderSkills({ text: '批量重命名所有文件' }).ids, ['batch-edit']);
    /* 无关的话不能注入任何领域技能：注入一条不适用的规则，模型会照着做错，
     * 比不注入更糟。 */
    assert.deepStrictEqual(skills.renderSkills({ text: '今天天气不错' }).ids, [],
      'an unrelated message must inject nothing');
    /* 空上下文同理。 */
    assert.deepStrictEqual(skills.renderSkills({}).ids, []);
  });

  check('skill triggers survive Chinese text (no \\b border bug)', function () {
    const skills = require('../src/skills');
    /* JS 的 \b 只认 ASCII word character：中文关键词前后永远不形成边界，
     * 用 /\b(查询)\b/ 会静默失配。这条断言把这个坑钉住。
     * 注意用词选择：孤立的「查询」「索引」太宽（数组索引、文档查询），
     * 已改由 veto 排除，这里用不会歧义的组合词验证中文匹配本身。 */
    ['慢查询', '数据库', '建表'].forEach(function (w) {
      const hit = skills.renderSkills({ text: '我想优化' + w }).ids;
      assert.ok(hit.indexOf('sql-review') !== -1, 'Chinese keyword must match: ' + w);
    });
    ['批处理', '蓝屏'].forEach(function (w) {
      const hit = skills.renderSkills({ text: '说说' + w }).ids;
      assert.ok(hit.indexOf('win7-shell') !== -1, 'Chinese keyword must match: ' + w);
    });
  });

  check('repeated matching must not be poisoned by a sticky regex', function () {
    const skills = require('../src/skills');
    const first = skills.renderSkills({ text: '慢查询' }).ids;
    const second = skills.renderSkills({ text: '慢查询' }).ids;
    const third = skills.renderSkills({ text: '慢查询' }).ids;
    assert.deepStrictEqual(first, second, 'the second call must give the same answer');
    assert.deepStrictEqual(second, third, 'and so must the third');
  });

  check('no skill wording reads as optional (small models obey "尽量" as "skip it")', function () {
    const skills = require('../src/skills');
    assert.deepStrictEqual(skills.findVagueWording(), [],
      'skill text must not contain hedges: they get read as "you may skip this"');
  });

  check('skills do not fire on a word that means something else in code', function () {
    const skills = require('../src/skills');
    /* evaluator（eval-skills-edge.js）抓出来的两类真实误判：
     *   「数组索引越界」是代码语境，不是数据库索引；
     *   「文档上下文」跟上下文预算无关。
     * 误注入比漏注入更糟：模型会照着一段完全无关的规范做事。 */
    assert.deepStrictEqual(skills.renderSkills({ text: '数组索引越界了' }).ids, [],
      'an array index is not a database index');
    assert.deepStrictEqual(skills.renderSkills({ text: '看看这段文档的上下文' }).ids, [],
      'document context is not the context budget');

    /* 但真正的场景必须还能命中，否决词不能把正常用法一起干掉。 */
    assert.deepStrictEqual(skills.renderSkills({ text: '这个 JOIN 没走索引' }).ids, ['sql-review']);
    assert.deepStrictEqual(skills.renderSkills({ text: '上下文预算调到多少' }).ids, ['context-budget']);
  });

  check('SQL keyword matching survives underscores and code structure', function () {
    const skills = require('../src/skills');
    /* \b 把 _ 当作 word character，所以 "SQL_NOTE" 当年是匹配不到 "SQL" 的。
     * 这类标识符在真实代码里极常见，必须能命中。 */
    ['SQL_NOTE', 'sql_query', 'JOIN_TABLE'].forEach(function (ident) {
      const got = skills.renderSkills({ text: '改一下 ' + ident + ' 这个字段' }).ids;
      assert.ok(got.indexOf('sql-review') !== -1, 'an identifier must count as SQL: ' + ident);
    });
    /* 孤立的 SELECT 不算：要求 SELECT ... FROM 的完整结构，
     * 否则"选中这一行"之类的日常说法会天天误命中。 */
    assert.deepStrictEqual(skills.renderSkills({ text: 'SELECT 这一行' }).ids, [],
      'a lone SELECT is not SQL');
    assert.deepStrictEqual(skills.renderSkills({ text: 'SELECT * FROM users' }).ids, ['sql-review']);
  });

  /* ---- 字符安全（v1.19.3） ---- */
  check('truncation never splits a surrogate pair (no half-emoji in output)', function () {
    const p = require('../src/pathUtils');
    /* 孤立代理是"偶发乱码"的典型来源：界面上是 �，写进文件就是坏字节。
     * 穷举每个可能的切点，一个都不许漏。 */
    const lone = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
    for (let pos = 0; pos < 24; pos++) {
      const s = 'a'.repeat(pos) + '😀' + 'b'.repeat(24);
      const cut = p.truncate(s, pos + 1);
      assert.ok(!lone.test(cut), 'truncate left a lone surrogate at cut ' + pos + ': ' + JSON.stringify(cut));
      const mid = p.truncateMiddle(s + '😀'.repeat(12), 32);
      assert.ok(!lone.test(mid), 'truncateMiddle left a lone surrogate at cut ' + pos);
    }
    /* 正常内容不受影响。 */
    assert.strictEqual(p.truncate('短文本', 100), '短文本');
    assert.ok(!lone.test(p.truncate('中文'.repeat(500), 100)));
  });

  check('a tool path with control chars or a broken surrogate is rejected with a usable message', function () {
    const src = fs.readFileSync(path.join(__dirname, '..', 'src', 'agent.js'), 'utf8');
    /* 这两条校验必须存在，否则 NUL 路径会让 Node 抛内部错误、孤立代理会在
     * Windows 上悄悄变成另一个文件名 —— 两种都让模型无从下手。 */
    assert.ok(/control character/.test(src), 'NUL/control chars in a path must be rejected');
    assert.ok(/broken emoji\/surrogate/.test(src), 'a half-cut emoji in a path must be rejected');

    /* 正则本身要能分清"坏代理"和"正常 emoji"。 */
    const ctl = /[\u0000-\u001F\u007F]/;
    const surr = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
    assert.ok(ctl.test('a\u0000b.js'), 'NUL must be caught');
    assert.ok(ctl.test('a\nb.js'), 'a newline in a path must be caught');
    assert.ok(surr.test('a\uD800b.js'), 'a lone high surrogate must be caught');
    assert.ok(!surr.test('emoji😀.js'), 'a complete emoji in a filename is fine');
    assert.ok(!surr.test('src/app.js'), 'ordinary paths must pass');
  });

  check('rendered markdown escapes anything that could become live HTML', function () {
    const md = require('../media/markdown.js');
    ['<script>alert(1)</script>', '<img src=x onerror=alert(1)>',
      '<svg onload=alert(1)>', '<a href="javascript:x">x</a>'].forEach(function (evil) {
      const out = md.render(evil);
      assert.ok(!/<script|<img|<svg|<a\s/i.test(out), 'live tag leaked from: ' + evil);
      assert.ok(!/href=["']?javascript:/i.test(out), 'javascript: URL leaked from: ' + evil);
    });
    /* 正常 markdown 仍要工作。 */
    assert.ok(/<strong>粗体<\/strong>/.test(md.render('**粗体**')));
  });

  /* ---- 内网判定（v1.19.1） ---- */
  check('intranet detection recognises private endpoints and never the public ones', function () {
    const net = require('../src/networkEnv');
    const yes = [
      'http://192.168.1.20:8080/v1',
      'http://10.0.0.5:8000/v1',
      'http://127.0.0.1:11434/v1',
      'http://localhost:8000/v1',
      'http://ai-server:8080/v1',      /* 短主机名，无点 */
      'http://gw.intranet/v1',
      'http://172.20.1.1/v1',
      'http://172.31.0.1/v1',
      'http://box.local/v1'
    ];
    yes.forEach(function (u) {
      assert.strictEqual(net.isIntranetEndpoint(u), true, 'must be intranet: ' + u);
    });

    const no = [
      'https://api.openai.com/v1',
      'https://example.com/v1',
      'http://172.32.1.1/v1',          /* 172.32 已出私有段 */
      'http://8.8.8.8/v1',
      ''
    ];
    no.forEach(function (u) {
      assert.strictEqual(net.isIntranetEndpoint(u), false, 'must NOT be intranet: ' + u);
    });

    /* 关键取舍：宁可判成公网（多查一次、失败无害），也不要判成内网
     * （用户明明有公网却永远不检查更新）。无法解析的一律当公网。 */
    assert.strictEqual(net.isIntranetEndpoint('not a url'), false,
      'an unparseable address must not be treated as intranet');
  });

  /* ---- 上下文用量分解（v1.19.0） ---- */
  check('context breakdown accounts for every character exactly once', function () {
    const cb = require('../src/contextBreakdown');
    const rules = require('../src/rules');
    const sys = rules.compileSystemPrompt({
      basePrompt: '你是内网编程助手。',
      memoryRules: ['回答末尾标注出处'],
      lessons: [{ id: 'x', text: '写入前确认文件存在' }],
      constraints: { readOnly: true, planMode: 'off', deniedTools: [], allowedReadGlobs: ['**/*'], subtaskMode: true }
    });
    const messages = [
      { role: 'user', content: '帮我改个函数' },
      { role: 'assistant', content: '改好了' },
      { role: 'tool', content: 'x'.repeat(500) }
    ];
    const r = cb.breakdown({ systemPrompt: sys, messages: messages });

    /* 最重要的性质：分类之和必须等于总量。少算或多算都意味着面板在骗人。 */
    const sum = r.categories.reduce(function (n, c) { return n + c.chars; }, 0);
    assert.strictEqual(sum, r.total, 'categories must add up to the total');
    /* 总量必须等于真正发出去的字符数。 */
    const expected = sys.length + messages.reduce(function (n, m) { return n + m.content.length; }, 0);
    assert.strictEqual(r.total, expected, 'the total must match the real request size');

    /* 百分比之和为 100（允许浮点误差）。 */
    const pctSum = r.categories.reduce(function (n, c) { return n + c.percent; }, 0);
    assert.ok(Math.abs(pctSum - 100) < 0.001, 'percentages must sum to 100, got ' + pctSum);
  });

  check('context breakdown puts each kind of content in the right bucket', function () {
    const cb = require('../src/contextBreakdown');
    const sys = [
      '你是助手。',
      '============================ 用户硬性要求 ============================',
      '【长期通用要求（对所有项目生效）】',
      '  1. 回答末尾标注出处',
      '=====================================================================',
      '## 工具能力（扩展内置，始终可用）',
      '- readFile：读文件',
      '## 工作方式（重要）',
      '- 先看再改'
    ].join('\n');

    const r = cb.breakdown({
      systemPrompt: sys,
      messages: [
        { role: 'user', content: '你好' },
        { role: 'tool', content: '{"ok":true}' }
      ]
    });
    const byKey = {};
    r.categories.forEach(function (c) { byKey[c.key] = c; });

    assert.ok(byKey.rules && byKey.rules.chars >= 30, 'the rule block must be its own bucket');
    assert.ok(byKey.rules.label.indexOf('规则') !== -1);
    assert.ok(byKey.tools && byKey.tools.chars > 0, 'tool output and tool schema share the tools bucket');
    assert.ok(byKey.dialogue && byKey.dialogue.chars > 0, 'user turns are dialogue');

    /* 排序：占比大的排前面，用户先看到"谁最占地方"。 */
    for (let i = 1; i < r.categories.length; i++) {
      assert.ok(r.categories[i - 1].chars >= r.categories[i].chars,
        'categories must be sorted by size descending');
    }
  });

  check('context breakdown never double-counts the system prompt', function () {
    const cb = require('../src/contextBreakdown');
    /* 真实请求里 convo[0] 就是 systemPrompt。调用方传的是 convo.slice(1)，
     * 但这里要钉住"传了也不会重复计"之外的另一半：如果误传进去，
     * 总量会凭空多一倍，面板直接失真。 */
    const sys = '## 工具能力\n工具说明';
    const once = cb.breakdown({ systemPrompt: sys, messages: [] });
    assert.strictEqual(once.total, sys.length, 'system-only request counts exactly the prompt length');
    const withSys = cb.breakdown({ systemPrompt: sys, messages: [{ role: 'system', content: sys }] });
    assert.strictEqual(withSys.total, sys.length * 2,
      'a system message is counted as its own content (callers must not pass convo[0])');
  });

  check('token estimate is proportional and never zero for real content', function () {
    const cb = require('../src/contextBreakdown');
    assert.strictEqual(cb.estimateTokens(0), 0);
    assert.ok(cb.estimateTokens(1) >= 1, 'a non-empty text must not report 0 tokens');
    assert.ok(cb.estimateTokens(1600) > cb.estimateTokens(800), 'more chars must mean more tokens');
    /* 只要求量级对：中文大致 1.6 字符/token。 */
    const t = cb.estimateTokens(1600);
    assert.ok(t >= 800 && t <= 1200, 'the estimate must stay in a sane range, got ' + t);
  });

  /* ---- 规则分层与硬约束格式（v1.18.1） ---- */
  check('project, workspace and long-term rules all reach the prompt, in that order', function () {
    const rules = require('../src/rules');
    const p = rules.compileSystemPrompt({
      basePrompt: '你是助手。',
      projectRules: ['本项目接口必须写注释'],
      workspaceRules: ['本目录禁用 var'],
      memoryRules: ['回答末尾标注出处'],
      constraints: { readOnly: true, planMode: 'off', deniedTools: [], allowedReadGlobs: ['**/*'], subtaskMode: true }
    });
    assert.ok(p.indexOf('本项目接口必须写注释') !== -1, 'project rules must reach the prompt');
    assert.ok(p.indexOf('本目录禁用 var') !== -1, 'workspace rules must reach the prompt');
    assert.ok(p.indexOf('回答末尾标注出处') !== -1, 'long-term rules must reach the prompt');
    /* 层级从硬到软：项目 > 工作区 > 长期。模型读到的顺序就是优先级。 */
    assert.ok(p.indexOf('本项目必须遵守') < p.indexOf('当前工作区规则'), 'project rules come first');
    assert.ok(p.indexOf('当前工作区规则') < p.indexOf('长期通用要求'), 'workspace rules come before long-term');
    /* 强约束措辞：这是"说了不听"的主要对策，不能退化成"请遵守"。 */
    assert.ok(/违反其中任何一条，这次回答就算失败/.test(p),
      'the rules block must state the consequence, not just say "please follow"');
    /* 必须排在工具说明之前，否则会被 900 字工具描述冲淡。 */
    assert.ok(p.indexOf('用户硬性要求') < p.indexOf('## 工具能力'),
      'the rules block must come before the tool section');
  });

  check('the rule cap is enforced loudly, never by silently dropping rules', function () {
    const rules = require('../src/rules');
    const many = [];
    for (let i = 0; i < rules.MAX_RULES + 5; i++) { many.push('规则编号 ' + i); }

    const detailed = rules.normalizeRulesDetailed(many);
    assert.strictEqual(detailed.rules.length, rules.MAX_RULES);
    assert.strictEqual(detailed.dropped.length, 5, 'every dropped rule must be accounted for');
    assert.ok(detailed.dropped[0].indexOf('规则编号 ' + rules.MAX_RULES) !== -1,
      'the dropped list must name the actual rules');

    const long = 'x'.repeat(rules.MAX_RULE_CHARS + 30);
    const t = rules.normalizeRulesDetailed([long]);
    assert.strictEqual(t.truncated.length, 1, 'an over-long rule must be flagged as truncated');
    assert.strictEqual(t.rules[0].length, rules.MAX_RULE_CHARS);
  });

  /* ---- 经验按场景召回（v1.16.1） ---- */
  check('lessons are recalled by topic, and hand-written ones always survive', function () {
    const L = require('../src/lessons');
    const list = L.normalizeLessons([
      { id: 'not-found', text: '目标文件不存在时改用 createFile' },
      { id: 'encoding', text: '命令输出中文乱码是编码问题' },
      { id: 'arg-missing', text: '必须带 args.path' },
      { id: 'custom-1', text: '这个项目一律用 pnpm' }
    ]);

    const fileCtx = L.recallLessons(list, { text: '帮我读这个文件' }).ids;
    assert.ok(fileCtx.indexOf('not-found') !== -1, 'a file message must recall the file lesson');
    /* v1.18.1：encoding 现在同时属于 path 和 shell（乱码在文件读写里同样常见），
     * 所以"读文件"场景下它应该被带上，而不是被排除。
     * 之前的断言写的是"不能带进来"，那正是漏召回的原因之一。 */
    assert.ok(fileCtx.indexOf('encoding') !== -1,
      'a file message must also recall the encoding lesson (it applies to reads too)');
    assert.ok(fileCtx.indexOf('arg-missing') === -1,
      'but a tool-protocol lesson must NOT be dragged in by a file message');

    const shellCtx = L.recallLessons(list, { text: '这个终端里的脚本报错了' }).ids;
    assert.ok(shellCtx.indexOf('encoding') !== -1, 'a terminal message must recall the shell lesson');
    /* not-found 也跨场景（命令里找不到文件很常见），终端场景带上是对的。 */
    assert.ok(shellCtx.indexOf('not-found') !== -1,
      'a terminal message must also recall not-found (commands hit it constantly)');
    assert.ok(shellCtx.indexOf('arg-missing') === -1,
      'but a tool-protocol lesson must NOT be dragged in by a terminal message');

    const unrelated = L.recallLessons(list, { text: '你好' }).ids;
    assert.deepStrictEqual(unrelated, ['custom-1'],
      'an unrelated message keeps only the hand-written lesson, nothing else');

    /* 没有上下文（子任务/定时任务首跑）时全量注入：此时没有依据判断相关性，
     * 漏掉经验的代价更大。 */
    const blind = L.recallLessons(list, {}).ids;
    assert.strictEqual(blind.length, 4, 'with no context every lesson must be kept');
  });

  /* ---- 会话级经验（v1.23.0） ---- */
  check('session lessons render in their own always-on prompt section', function () {
    const rules = require('../src/rules');
    const sessionLessons = [
      { id: 'session-a', text: '本对话注释一律用中文' },
      { id: 'session-b', text: '本对话禁止改动 test 目录' }
    ];
    const withSession = rules.compileSystemPrompt({
      basePrompt: 'BASE',
      lessons: [{ id: 'encoding', text: '自动经验：乱码用 UTF8' }],
      sessionLessons: sessionLessons,
      constraints: {}
    });
    assert.ok(/本对话经验/.test(withSession), 'session lessons must get a distinct section');
    assert.ok(withSession.indexOf('本对话注释一律用中文') !== -1, 'session lesson text must be injected');
    assert.ok(withSession.indexOf('本对话禁止改动 test 目录') !== -1, 'every session lesson must be injected (no topic filtering)');
    /* 独立成段：本对话经验段要排在全局自动经验段之后、且两者都在。 */
    assert.ok(withSession.indexOf('自动经验：乱码用 UTF8') !== -1, 'global auto-lessons must stay too');
    const sessionAt = withSession.indexOf('本对话经验');
    const autoAt = withSession.indexOf('经验教训（历次执行中自动总结');
    assert.ok(sessionAt > autoAt, 'session section must come after the auto-lesson section');

    /* 没有会话经验时不能留出空段。 */
    const without = rules.compileSystemPrompt({ basePrompt: 'BASE', sessionLessons: [], constraints: {} });
    assert.ok(!/本对话经验（仅当前对话生效/.test(without), 'no empty session section when there are none');
  });

  /* ---- 图片识别（v1.17.0） ---- */
  check('image magic bytes are trusted over the file extension', function () {
    const vision = require('../src/vision');
    /* 扩展名可以随便改，内容不会撒谎。1x1 的 GIF 只有 35 字节，
     * 不能让"长度不足 12"提前把它判成无效。 */
    assert.strictEqual(vision.sniffMime(Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex')), 'image/png');
    assert.strictEqual(vision.sniffMime(Buffer.from('ffd8ffe000104a464946', 'hex')), 'image/jpeg');
    assert.strictEqual(vision.sniffMime(Buffer.from('474946383961', 'hex')), 'image/gif');
    assert.strictEqual(vision.sniffMime(Buffer.from('424d0011223344', 'hex')), 'image/bmp');
    assert.strictEqual(vision.sniffMime(Buffer.from('RIFF1234WEBPVP8 ', 'binary')), 'image/webp');
    /* 一段文本改名成 .png 必须被识破 —— 否则模型只会回一句 invalid image，
     * 用户完全不知道哪里错了。 */
    assert.strictEqual(vision.sniffMime(Buffer.from('this is just text, not a picture')), '');
  });

  check('only known image extensions are accepted', function () {
    const vision = require('../src/vision');
    ['.png', '.PNG', '.jpg', '.JPEG', '.gif', '.webp', '.bmp'].forEach(function (ext) {
      assert.ok(vision.isImagePath('a' + ext), 'must accept ' + ext);
    });
    ['.txt', '.pdf', '.svg', '.docx', ''].forEach(function (ext) {
      assert.ok(!vision.isImagePath('a' + ext), 'must reject ' + ext);
    });
  });

  check('a message with images becomes multimodal content; one without stays a plain string', function () {
    const vision = require('../src/vision');
    const withImg = vision.toWireContent({
      content: '这是什么',
      images: [{ mime: 'image/png', base64: 'AAAA' }]
    });
    assert.ok(Array.isArray(withImg), 'a message with images must become a content array');
    assert.deepStrictEqual(withImg[0], { type: 'text', text: '这是什么' });
    assert.strictEqual(withImg[1].type, 'image_url');
    assert.strictEqual(withImg[1].image_url.url, 'data:image/png;base64,AAAA');

    /* 关键：没有图片时必须还是字符串。改成数组会让 compact / 记忆条 /
     * 经验抽取里所有 m.content.indexOf(...) 静默算错。 */
    assert.strictEqual(vision.toWireContent({ content: 'hi' }), 'hi');
    assert.strictEqual(vision.toWireContent({ content: 'hi', images: [] }), 'hi');
    /* 图片数据坏了也不能产出空数组。 */
    assert.strictEqual(vision.toWireContent({ content: 'hi', images: [{ base64: '' }] }), 'hi');
  });

  check('old images drop out of the history but their text stays', function () {
    const vision = require('../src/vision');
    const img = function (n) { return { name: n, mime: 'image/png', base64: 'AA', bytes: 100 }; };
    const history = [];
    /* 造 10 条带图消息，上限是 6 张。 */
    for (let i = 0; i < 10; i++) {
      history.push({ role: 'user', content: '图 ' + i, images: [img('p' + i + '.png')] });
    }
    const out = vision.trimImagesInHistory(history);
    const keptImages = out.reduce(function (n, m) { return n + (Array.isArray(m.images) ? m.images.length : 0); }, 0);
    assert.strictEqual(keptImages, vision.MAX_IMAGES_IN_HISTORY,
      'only the newest ' + vision.MAX_IMAGES_IN_HISTORY + ' images may stay');

    /* 文字一条不能少：用户的问题还在，只是老图不再发送。 */
    assert.strictEqual(out.length, history.length, 'no message may be dropped, only its images');
    assert.strictEqual(out[0].content, '图 0', 'the oldest text must survive');
    assert.strictEqual(out[0].images, undefined, 'but its image must be gone');

    /* 原始数组不能被改动 —— 下一轮还要拿它重新算。 */
    assert.strictEqual(history[0].images.length, 1, 'trimImagesInHistory must not mutate the input');
  });

  check('readImage rejects oversized, empty and non-image files with a readable reason', function () {
    const vision = require('../src/vision');
    const fsmod = require('fs');
    const os = require('os');
    const pathmod = require('path');
    const dir = fsmod.mkdtempSync(pathmod.join(os.tmpdir(), 'zsz-vision-'));

    assert.throws(function () { vision.readImage(pathmod.join(dir, 'nope.png')); },
      /读不到|不是文件/, 'a missing file must say so');

    const empty = pathmod.join(dir, 'empty.png');
    fsmod.writeFileSync(empty, '');
    assert.throws(function () { vision.readImage(empty); }, /空文件/, 'an empty file must be rejected');

    const badExt = pathmod.join(dir, 'a.txt');
    fsmod.writeFileSync(badExt, 'hello');
    assert.throws(function () { vision.readImage(badExt); }, /不支持的图片格式/, 'a .txt must be rejected by extension');

    /* 真 PNG 头，让魔数通过，再看体积分支。 */
    const ok = pathmod.join(dir, 'ok.png');
    fsmod.writeFileSync(ok, Buffer.concat([
      Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex'), Buffer.alloc(200)
    ]));
    const img = vision.readImage(ok);
    assert.strictEqual(img.mime, 'image/png');
    assert.ok(img.base64.length > 0, 'a valid png must produce base64');
    assert.strictEqual(img.bytes, 16 + 200, 'bytes must be the real file size');

    fsmod.rmSync(dir, { recursive: true, force: true });
  });

  /* ---- file import ---- */

  check('text decoding handles UTF-8 BOM, UTF-16 LE and GBK', function () {
    assert.strictEqual(fileImport.decodeText(Buffer.from([0xef, 0xbb, 0xbf, 0x61])).text, 'a');
    assert.strictEqual(fileImport.decodeText(Buffer.from([0xff, 0xfe, 0x61, 0x00])).text, 'a');
    const gbk = fileImport.decodeText(Buffer.from([0xd6, 0xd0, 0xce, 0xc4]));
    assert.ok(gbk.text === '中文' || gbk.note === 'UTF-8', 'GBK should decode when ICU supports it');
    assert.strictEqual(fileImport.decodeXmlEntities('a &amp; b &lt;c&gt;'), 'a & b <c>');
  });

  check('numeric XML entities decode supplementary planes via code point (v1.21.1)', function () {
    /* fromCharCode 只取低 16 位，&#x1F600; 会解成 0xF600 乱码。
     * 越界/代理区码位不能让整篇文档抛断。 */
    assert.strictEqual(fileImport.decodeXmlEntities('hi &#x1F600;'), 'hi \u{1F600}');
    assert.strictEqual(fileImport.decodeXmlEntities('&#128512;'), '\u{1F600}');
    assert.strictEqual(fileImport.decodeXmlEntities('&#x110000;'), '\uFFFD');
    assert.strictEqual(fileImport.decodeXmlEntities('&#xD800;'), '\uFFFD');
  });

  check('docx XML becomes plain text, xlsx cells become CSV', function () {
    const doc = '<w:document><w:body><w:p><w:r><w:t>Hello &amp; 中文</w:t></w:r></w:p><w:p><w:t>第二段</w:t></w:p></w:body></w:document>';
    assert.ok(/Hello & 中文/.test(fileImport.docxToText(doc)));
    assert.ok(/第二段/.test(fileImport.docxToText(doc)));
    assert.strictEqual(fileImport.csvEscape('a,b'), '"a,b"');
    assert.strictEqual(fileImport.csvEscape('say "hi"'), '"say ""hi"""');
  });

  check('ZIP central directory + deflate extraction works with zero dependencies', function () {
    const zip = makeZip([
      { name: 'word/document.xml', data: '<w:document><w:p><w:t>压缩包里的中文</w:t></w:p></w:document>', deflate: true },
      { name: 'xl/sharedStrings.xml', data: '<sst><si><t>姓名</t></si><si><t>分数</t></si></sst>', deflate: false }
    ]);
    const entries = fileImport.zipEntries(zip);
    assert.strictEqual(entries.length, 2);
    const doc = entries.filter(function (e) { return e.name === 'word/document.xml'; })[0];
    assert.ok(/压缩包里的中文/.test(fileImport.extractEntry(zip, doc).toString('utf8')));
    const ss = entries.filter(function (e) { return e.name === 'xl/sharedStrings.xml'; })[0];
    assert.ok(/姓名/.test(fileImport.extractEntry(zip, ss).toString('utf8')));
    assert.throws(function () { fileImport.zipEntries(Buffer.from('not a zip')); }, /有效的 docx/);
  });

  check('xlsx sheet XML with shared strings is converted to CSV rows', function () {
    const zip = makeZip([
      { name: 'xl/sharedStrings.xml', data: '<sst><si><t>姓名</t></si><si><t>分数</t></si></sst>' },
      { name: 'xl/worksheets/sheet1.xml', data: '<worksheet><sheetData>' +
        '<row r="1"><c r="A1" t="s"><v>0</v></c><c r="B1" t="s"><v>1</v></c></row>' +
        '<row r="2"><c r="A2" t="s"><v>0</v></c><c r="B2"><v>98</v></c></row>' +
        '</sheetData></worksheet>' }
    ]);
    const csv = fileImport.xlsxToCsv(zip, fileImport.zipEntries(zip));
    assert.ok(/姓名,分数/.test(csv));
    assert.ok(/姓名,98/.test(csv));
  });

  check('import truncation never leaves an isolated surrogate (v1.24.1)', function () {
    const limit = fileImport.MAX_TEXT_CHARS;
    const lone = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zsz-import-'));
    try {
      /* 切点正落在 emoji 高代理之后：旧 slice(0, 60000) 留下孤立 \uD83D。 */
      const file = path.join(dir, 'emoji.txt');
      fs.writeFileSync(file, 'x'.repeat(limit - 1) + '\u{1F600}' + 'tail', 'utf8');
      const result = fileImport.readAsText(file);
      assert.strictEqual(result.truncated, true);
      assert.strictEqual(result.chars, limit - 1, 'cut must step back one UTF-16 code unit');
      assert.ok(!lone.test(result.text), 'isolated surrogate in imported text');
      assert.strictEqual(result.text.slice(limit - 1),
        '\n[...已截断，仅保留前 ' + (limit - 1) + ' 字符]', 'marker must report the real count');

      /* 恰好在限额内结束的代理对不能被误伤，也不能被标成截断。 */
      const exact = path.join(dir, 'exact.txt');
      fs.writeFileSync(exact, 'y'.repeat(limit - 2) + '\u{1F600}', 'utf8');
      const exactResult = fileImport.readAsText(exact);
      assert.strictEqual(exactResult.truncated, false);
      assert.strictEqual(exactResult.chars, limit);
      assert.ok(!lone.test(exactResult.text));
      assert.strictEqual(exactResult.text.slice(-2), '\u{1F600}');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  /* ---- safe process construction ---- */

  check('PowerShell uses EncodedCommand so quotes/backticks/dollars cannot break the argv', function () {
    const tricky = 'Write-Output "$env:USERNAME `& ^ | < > % ! \\ path with spaces 中文"';
    const spec = proc.buildSpawnSpec({ shell: 'powershell', command: tricky });
    assert.strictEqual(spec.shell, false);
    assert.strictEqual(spec.file, 'powershell.exe');
    assert.ok(spec.args.indexOf('-NonInteractive') !== -1);
    assert.ok(spec.args.indexOf('-EncodedCommand') !== -1);
    assert.strictEqual(spec.args[spec.args.indexOf('-ExecutionPolicy') + 1], 'Bypass',
      'Restricted-policy machines would otherwise refuse to run any .ps1');
    assert.ok(spec.args.indexOf('-ExecutionPolicy') < spec.args.indexOf('-EncodedCommand'),
      '-ExecutionPolicy must precede -EncodedCommand');
    assert.strictEqual(spec.stdio[0], 'ignore', 'stdin must be ignored or a prompt can hang forever');
    const decoded = proc.fromEncodedCommand(spec.args[spec.args.length - 1]);
    assert.ok(decoded.indexOf(tricky) !== -1, 'the original script must survive the round trip');
    assert.ok(/OutputEncoding/.test(decoded), 'UTF-8 console prelude must be prepended');
    assert.ok(/ProgressPreference\s*=\s*'SilentlyContinue'/.test(decoded),
      'progress records must be silenced, or Invoke-WebRequest floods STDERR with CLIXML');
    assert.ok(/SecurityProtocol.*-bor.*Tls12/.test(decoded) && /catch \{ \}/.test(decoded),
      'TLS 1.2 must be added (guarded) or https downloads fail on Win7 PS 5.1');
  });

  check('CMD receives the command as ONE argv element with a chcp 65001 prefix', function () {
    const spec = proc.buildSpawnSpec({ shell: 'cmd', command: 'echo a & echo b' });
    assert.strictEqual(spec.shell, false);
    assert.ok(spec.args[spec.args.length - 1].indexOf('echo a & echo b') !== -1, 'user command must survive intact');
    assert.ok(/^chcp 65001>nul&/.test(spec.args[spec.args.length - 1]), 'GBK output must be switched to UTF-8');
    assert.strictEqual(spec.windowsHide, true);
    assert.throws(function () { proc.buildSpawnSpec({ shell: 'cmd', command: '   ' }); }, /不能为空/);
    assert.ok(/墙钟/.test(proc.describeLimits({ timeoutMs: 60000, idleTimeoutMs: 15000, maxOutputBytes: 65536 })));
  });

  /* ---- endpoint / port normalization ---- */
  check('endpoint: port-only, host:port, full URL, custom path and invalid input', function () {
    const cur = 'http://192.168.1.20:8080/v1';
    let r = endpoint.normalizeEndpoint('9000', cur);
    assert.strictEqual(r.ok, true);
    assert.strictEqual(r.value, 'http://192.168.1.20:9000/v1');
    assert.strictEqual(r.port, '9000');
    r = endpoint.normalizeEndpoint('192.168.1.30:8080', cur);
    assert.strictEqual(r.value, 'http://192.168.1.30:8080/v1');
    r = endpoint.normalizeEndpoint('http://10.0.0.5:1234/v1', cur);
    assert.strictEqual(r.value, 'http://10.0.0.5:1234/v1');
    r = endpoint.normalizeEndpoint('https://llm.internal/ollama/v1', cur);
    assert.strictEqual(r.value, 'https://llm.internal/ollama/v1');
    assert.strictEqual(r.port, '443');
    assert.strictEqual(endpoint.normalizeEndpoint('', cur).ok, false);
    assert.strictEqual(endpoint.normalizeEndpoint('99999', cur).ok, false);
    assert.strictEqual(endpoint.normalizeEndpoint('ftp://host/v1', cur).ok, false);
    assert.strictEqual(endpoint.normalizeEndpoint('http://u:p@host/v1', cur).ok, false);
    assert.strictEqual(endpoint.shortEndpoint('http://192.168.1.20:8080/v1'), '192.168.1.20:8080/v1');
  });

  check('endpoint: no built-in default - port-only rejected when no current address', function () {
    const empty = endpoint.normalizeEndpoint('8080', '');
    assert.strictEqual(empty.ok, false, 'port-only must be rejected with no current address');
    assert.ok(/不内置|完整地址/.test(empty.error));
    // A full address still works from a blank state.
    const full = endpoint.normalizeEndpoint('http://10.1.2.3:9000/v1', '');
    assert.strictEqual(full.ok, true);
    assert.strictEqual(full.value, 'http://10.1.2.3:9000/v1');
  });

  /* ---- markdown rendering + XSS safety ---- */

  check('markdown: headings, inline styles, lists, code fence', function () {
    let h = md.render('# 标题\n## 小标题\n这是 **粗体**、*斜体*、~~删除~~ 和 `inline`.');
    assert.ok(/<h1>标题<\/h1>/.test(h));
    assert.ok(/<h2>小标题<\/h2>/.test(h));
    assert.ok(/<strong>粗体<\/strong>/.test(h));
    assert.ok(/<em>斜体<\/em>/.test(h));
    assert.ok(/<del>删除<\/del>/.test(h));
    assert.ok(/<code>inline<\/code>/.test(h));
    h = md.render('- 甲\n- 乙\n1. 一\n2. 二');
    assert.ok(/<ul><li>甲<\/li><li>乙<\/li><\/ul>/.test(h), 'unordered list');
    assert.ok(/<ol><li>一<\/li><li>二<\/li><\/ol>/.test(h), 'ordered list must not merge into ul');
    h = md.render('```js\nconst x = 1 < 2 && 3 > 2;\n```');
    assert.ok(/<pre data-lang="js"><code>const x = 1 &lt; 2 &amp;&amp; 3 &gt; 2;<\/code><\/pre>/.test(h), 'code fence escaped + lang tag');
    h = md.render('```python\nunclosed\n');
    assert.ok(/<pre data-lang="python">/.test(h), 'unclosed fence still renders during streaming');
  });

  check('markdown: table, blockquote, hr', function () {
    let h = md.render('| 姓名 | 分数 |\n| --- | ---: |\n| 张三 | 98 |');
    assert.ok(/<table>/.test(h) && /<th style="text-align:right">分数<\/th>/.test(h));
    assert.ok(/<td style="text-align:right">98<\/td>/.test(h));
    h = md.render('> 引用一\n> 引用二\n\n---');
    assert.ok(/<blockquote>/.test(h) && /引用一/.test(h) && /引用二/.test(h));
    assert.ok(/<hr>/.test(h));
  });

  check('markdown: XSS escaped, javascript: urls not clickable', function () {
    let h = md.render('<script>alert(1)</script>\n<img src=x onerror=alert(1)>');
    assert.ok(!/<script/.test(h) && !/<img/.test(h), 'raw HTML must be escaped');
    assert.ok(/&lt;script&gt;/.test(h));
    h = md.render('[点我](javascript:alert(1)) [安全](https://example.com/a?x=1&y=2)');
    assert.ok(!/href="javascript:/i.test(h), 'javascript: must not become href');
    assert.ok(/href="https:\/\/example.com\/a\?x=1&amp;y=2"/.test(h), 'https link allowed and & escaped');
    assert.strictEqual(md.safeUrl('data:text/html,x'), '');
    assert.strictEqual(md.safeUrl('mailto:a@b.com'), 'mailto:a@b.com');
  });

  /* ---- completion check (taskCheck) ---- */

  check('taskCheck: intent detection separates "do it" from "explain it"', function () {
    const doIt = taskCheck.detectIntent('帮我复制工作区所有文件到 backup 目录');
    assert.strictEqual(doIt.wantsAction, true);
    assert.strictEqual(doIt.wantsWrite, true);
    const explain = taskCheck.detectIntent('解释一下这个函数的原理');
    assert.strictEqual(explain.wantsAction, false, 'pure questions must not be treated as tasks');
    const readOnly = taskCheck.detectIntent('列出 src 目录下的文件');
    assert.strictEqual(readOnly.wantsAction, true);
    assert.strictEqual(readOnly.wantsWrite, false);
  });

  check('taskCheck: a pasted error log counts as a task, not small talk', function () {
    // 用户把网页错误响应贴进来：正文没有动作动词，原来会被判成纯问答，
    // 模型只回一段分析就“完成”。长内容默认按任务处理。
    const log = 'HTTP/1.1 500 Internal Server Error\n' +
      '<html><body><h1>服务器内部错误</h1></body></html>\n' +
      'at com.example.DispatcherServlet.invoke(DispatcherServlet.java:99)\n' +
      'java.lang.NullPointerException: config must not be null\n' +
      '    ... 42 more frames\n'.repeat(12);
    const pasted = taskCheck.detectIntent(log);
    assert.ok(pasted.pasted, 'long paste must be flagged');
    assert.strictEqual(pasted.wantsAction, true, 'a pasted log is a work request');
    // 日志正文里偶然出现“是否/为什么”不能把整条消息拖回纯问答
    const noisy = log.replace('服务器内部错误', '请确认配置是否正确后再试');
    assert.strictEqual(taskCheck.detectIntent(noisy).wantsAction, true,
      'question words inside the pasted body must not suppress the task intent');
    // 明确提问仍然优先：贴日志 + 结尾问句 = 纯问答
    const asked = taskCheck.detectIntent(log + '\n这是什么原因？');
    assert.strictEqual(asked.wantsAction, false, 'an explicit question stays Q&A');
    // 开头带疑问词也算提问
    const askedHead = taskCheck.detectIntent('为什么会出现这个错误？\n' + log);
    assert.strictEqual(askedHead.wantsAction, false, 'a leading question stays Q&A');
  });

  check('taskCheck: "已完成" with zero tool calls is a false claim', function () {
    const r = taskCheck.evaluate({
      userText: '帮我把这些文件复制到 backup',
      answer: '已完成，所有文件都复制好了。',
      trace: { rounds: 1, tools: [], writeChecks: [] }
    });
    assert.strictEqual(r.verdict, 'false-claim');
    assert.strictEqual(r.level, 'fail');
    assert.ok(r.text.indexOf('已完成') !== -1);
    assert.ok(r.evidence.join(' ').indexOf('工具调用 0 次') !== -1);
  });

  check('taskCheck: task with zero tools but no claim is still no-action', function () {
    const r = taskCheck.evaluate({
      userText: '运行一下 npm test',
      answer: '建议你先在终端里运行 npm test 看看结果。',
      trace: { rounds: 1, tools: [], writeChecks: [] }
    });
    assert.strictEqual(r.verdict, 'no-action');
    assert.strictEqual(r.level, 'fail');
  });

  check('taskCheck: plain Q&A produces no card at all', function () {
    const r = taskCheck.evaluate({
      userText: '这个报错是什么意思',
      answer: '意思是端口被占用了。',
      trace: { rounds: 1, tools: [], writeChecks: [] }
    });
    assert.strictEqual(r.level, 'none');
    assert.strictEqual(r.verdict, 'talk-only');
  });

  check('taskCheck: all tools failed or were blocked', function () {
    const failed = taskCheck.evaluate({
      userText: '读取 src/a.js 并把内容告诉我',
      answer: '读不到。',
      trace: { rounds: 2, tools: [{ tool: 'readFile', status: 'failed' }], writeChecks: [] }
    });
    assert.strictEqual(failed.verdict, 'failed');
    assert.strictEqual(failed.level, 'fail');

    const blocked = taskCheck.evaluate({
      userText: '写入 src/a.js',
      answer: '写不了。',
      trace: { rounds: 2, tools: [{ tool: 'saveText', status: 'blocked' }], writeChecks: [] }
    });
    assert.strictEqual(blocked.verdict, 'blocked');
    assert.strictEqual(blocked.level, 'fail');
  });

  check('taskCheck: read-only answer for a write task is "incomplete"', function () {
    const r = taskCheck.evaluate({
      userText: '把这段代码写进 src/a.js',
      answer: '你可以自己粘贴进去。',
      trace: { rounds: 2, tools: [{ tool: 'readFile', status: 'ok', path: 'src/a.js' }], writeChecks: [] }
    });
    assert.strictEqual(r.verdict, 'incomplete');
    assert.strictEqual(r.level, 'warn');
  });

  check('taskCheck: verified write is "done"', function () {
    const r = taskCheck.evaluate({
      userText: '新建 src/b.js 写上 hello',
      answer: '已创建 src/b.js。',
      trace: {
        rounds: 2,
        tools: [{ tool: 'createFile', status: 'ok', path: 'src/b.js' }],
        writeChecks: [{ path: 'src/b.js', exists: true, size: 12, fresh: true }]
      }
    });
    assert.strictEqual(r.verdict, 'done');
    assert.strictEqual(r.level, 'ok');
    assert.ok(r.text.indexOf('磁盘上确认') !== -1);
  });

  check('taskCheck: write reported but file missing on disk is "unverified"', function () {
    const r = taskCheck.evaluate({
      userText: '新建 src/c.js',
      answer: '已创建。',
      trace: {
        rounds: 2,
        tools: [{ tool: 'createFile', status: 'ok', path: 'src/c.js' }],
        writeChecks: [{ path: 'src/c.js', exists: false, size: 0, fresh: false }]
      }
    });
    assert.strictEqual(r.verdict, 'unverified');
    assert.strictEqual(r.level, 'warn');
    assert.ok(r.text.indexOf('src/c.js') !== -1);
  });

  check('taskCheck: partial success with failures/blocked is warn, not green done', function () {
    /* 截图场景：8 次调用成功 4 / 失败 3 / 被拦 1，旧逻辑打绿标「已完成」。 */
    const tools = [{ tool: 'listFiles', status: 'ok' }];
    for (let i = 0; i < 3; i++) { tools.push({ tool: 'runCommand', status: 'ok' }); }
    for (let i = 0; i < 3; i++) { tools.push({ tool: 'runCommand', status: 'failed' }); }
    tools.push({ tool: 'readFile', status: 'blocked' });
    const r = taskCheck.evaluate({
      userText: '帮我确认 cmd 的实际工作目录并读取那个中文文件',
      answer: '改用 cmd 的 type。\n<runCommand>',
      trace: { rounds: 11, tools: tools, writeChecks: [] }
    });
    assert.strictEqual(r.verdict, 'partial');
    assert.strictEqual(r.level, 'warn');
    assert.ok(r.text.indexOf('失败 3 次') !== -1);
    assert.ok(r.text.indexOf('被拦 1 次') !== -1);
  });

  check('taskCheck: one success plus one blocked is still partial', function () {
    const r = taskCheck.evaluate({
      userText: '读取 src/a.js',
      answer: '已读取。',
      trace: {
        rounds: 2,
        tools: [{ tool: 'runCommand', status: 'ok' }, { tool: 'readFile', status: 'blocked' }],
        writeChecks: []
      }
    });
    assert.strictEqual(r.verdict, 'partial');
    assert.strictEqual(r.level, 'warn');
    assert.ok(r.text.indexOf('被拦 1 次') !== -1);
  });

  check('taskCheck: file copy done through runCommand counts as work', function () {
    const r = taskCheck.evaluate({
      userText: '复制工作区所有文件到 backup',
      answer: '已用 robocopy 复制完成。',
      trace: { rounds: 3, tools: [{ tool: 'runCommand', status: 'ok' }], writeChecks: [] }
    });
    assert.strictEqual(r.verdict, 'done');
  });

  check('taskCheck: max tool rounds and cancellation are not "done"', function () {
    const capped = taskCheck.evaluate({
      userText: '整理 src 目录',
      answer: '继续中。',
      trace: { rounds: 20, tools: [{ tool: 'readFile', status: 'ok' }], writeChecks: [], exhausted: true }
    });
    assert.strictEqual(capped.verdict, 'max-rounds');
    assert.strictEqual(capped.level, 'warn');

    const cancelled = taskCheck.evaluate({
      userText: '整理 src 目录',
      answer: '',
      trace: { rounds: 2, tools: [{ tool: 'readFile', status: 'ok' }], writeChecks: [], error: 'Cancelled.' }
    });
    assert.strictEqual(cancelled.verdict, 'cancelled');
    assert.strictEqual(cancelled.level, 'fail');
  });

  check('taskCheck: stream mode no longer blames streaming for a missing action', function () {
    const r = taskCheck.evaluate({
      userText: '帮我把文件复制过去',
      answer: '已完成。',
      trace: { rounds: 0, tools: [], writeChecks: [], streamMode: true }
    });
    assert.strictEqual(r.verdict, 'false-claim');
    assert.ok(r.text.indexOf('流式') === -1, 'v1.6.0 streams locally, so tools are not blocked by it');
  });

  check('taskCheck: successful read-only work stays silent (no card spam)', function () {
    const r = taskCheck.evaluate({
      userText: '列出 src 目录下的文件',
      answer: '共有 11 个文件。',
      trace: { rounds: 2, tools: [{ tool: 'listFiles', status: 'ok' }], writeChecks: [] }
    });
    assert.strictEqual(r.level, 'none');
    assert.strictEqual(r.verdict, 'done');
  });

  check('taskCheck: negative wording is not read as a completion claim', function () {
    assert.strictEqual(taskCheck.claimsCompletion('无法创建该文件，权限不足'), '');
    assert.strictEqual(taskCheck.claimsCompletion('已创建 src/a.js'), '已创建');
  });

  /* ---- context budget / pseudo streaming (v1.6.0) ---- */

  check('context: history is trimmed by characters, newest message always kept', function () {
    const big = 'x'.repeat(5000);
    const history = [
      { role: 'user', content: big },
      { role: 'assistant', content: big },
      { role: 'user', content: '最新问题' }
    ];
    const picked = takeRecent(history, 100, 6000);
    assert.strictEqual(picked.messages[picked.messages.length - 1].content, '最新问题', 'the newest message must survive');
    assert.ok(picked.chars <= 6000, 'budget must be respected: ' + picked.chars);
    assert.strictEqual(picked.dropped, 1, 'the oldest oversized message must be dropped');
    assert.strictEqual(picked.lost.length, 1, 'the panel must be told which message was dropped');
    assert.strictEqual(picked.lost[0].content, big, 'and it must be the oldest one, not an arbitrary message');
    const single = takeRecent([{ role: 'user', content: big }], 100, 100);
    assert.strictEqual(single.messages.length, 1, 'a single oversized message is still kept');
    assert.strictEqual(contextCharLimit({ maxContextChars: 8000 }), 8000);
    assert.strictEqual(contextCharLimit({}), 8000);
    assert.strictEqual(contextCharLimit({ maxContextChars: 10 }), 8000, 'absurd values fall back to the default');
    assert.strictEqual(takeRecent(history, 1, 100000).messages.length, 1, 'message count is still a hard cap');
  });

  check('tool results keep head and tail so the model sees both ends', function () {
    const text = 'HEAD' + 'x'.repeat(10000) + 'TAIL';
    const out = truncateMiddle(text, 600);
    assert.ok(out.length < 900, 'must be shortened: ' + out.length);
    assert.ok(out.indexOf('HEAD') === 0, 'head must be kept');
    assert.ok(out.slice(-4) === 'TAIL', 'tail must be kept');
    assert.ok(/truncated \d+ chars/.test(out), 'the cut must be announced');
    assert.strictEqual(truncateMiddle('short', 600), 'short');
  });

  /* 上下文预算推荐：模型名是唯一线索，按族系估窗口再折算成历史字符预算。
   * 认不出来的名字必须返回 null——宁可让用户自己填，也不能编一个数字。 */
  check('context budget recommendation follows the configured model window', function () {
    assert.strictEqual(modelWindow.inferWindow('deepseek-chat').tokens, 128000);
    assert.strictEqual(modelWindow.inferWindow('openai/gpt-4o').tokens, 128000, 'provider prefixes must be stripped');
    assert.strictEqual(modelWindow.inferWindow('qwen2.5:14b').tokens, 32768, 'a local qwen is not a 128k cloud model');
    assert.strictEqual(modelWindow.inferWindow('qwen-max').tokens, 128000);
    assert.strictEqual(modelWindow.inferWindow('qwen3.8-flash-iq4').tokens, 32768, 'local GGUF names stay at 32k');
    assert.strictEqual(modelWindow.inferWindow('llama-3.1-8b').tokens, 128000);
    assert.strictEqual(modelWindow.inferWindow('llama-2-7b-chat').tokens, 4096);
    assert.strictEqual(modelWindow.inferWindow('my-own-model'), null, 'unknown names get no invented number');
    assert.strictEqual(modelWindow.inferWindow(''), null);

    const rec = modelWindow.recommendContext('deepseek-chat');
    assert.strictEqual(rec.chars, 90000);
    assert.ok(rec.chars > 8000, 'a 128k model must not be left at the 8000 default');
    assert.ok(rec.messages > 100, 'message cap must grow with the budget: ' + rec.messages);
    assert.ok(/128k/.test(rec.note), 'the note must say which window the number came from');

    assert.strictEqual(modelWindow.recommendContext('gemini-1.5-pro').chars, 200000, 'the hard cap applies');
    assert.ok(modelWindow.recommendContext('phi-3-mini').chars <= 4000, 'a 4k model must get a small budget');
    assert.strictEqual(modelWindow.needsAdjust(8000, 90000), true);
    assert.strictEqual(modelWindow.needsAdjust(85000, 90000), false, 'within 20% needs no nagging');
    assert.strictEqual(modelWindow.windowLabel(32768), '32k');
    assert.strictEqual(modelWindow.windowLabel(128000), '128k');
    assert.strictEqual(modelWindow.windowLabel(4096), '4k');

    /* 提醒只在真的不匹配时出现，同一组合只出现一次。 */
    const cfg = { model: 'deepseek-chat', maxContextChars: 8000, maxHistoryMessages: 100 };
    const adv = modelWindow.advisoryFor(cfg, '');
    assert.ok(adv && adv.rec.chars === 90000, 'a default budget under a 128k model must be flagged');
    assert.strictEqual(modelWindow.advisoryFor(cfg, adv.key), null, 'the same model + budget must not nag twice');
    assert.strictEqual(modelWindow.advisoryFor({ model: 'deepseek-chat', maxContextChars: 90000, maxHistoryMessages: 500 }, ''), null,
      'a matching budget needs no reminder');
    assert.strictEqual(modelWindow.advisoryFor({ model: 'my-own-model', maxContextChars: 1000, maxHistoryMessages: 10 }, ''), null,
      'an unknown model gets no advice at all');
  });

  check('auto retry only for "talked but did nothing" verdicts', function () {
    assert.strictEqual(needsAutoRetry({ verdict: 'false-claim' }), true);
    assert.strictEqual(needsAutoRetry({ verdict: 'no-action' }), true);
    assert.strictEqual(needsAutoRetry({ verdict: 'done' }), false);
    assert.strictEqual(needsAutoRetry({ verdict: 'max-rounds' }), false);
    assert.strictEqual(needsAutoRetry(null), false);
  });

  check('workspace digest reaches the system prompt only when present', function () {
    const withDigest = rules.compileSystemPrompt({ constraints: {}, workspaceDigest: 'a.js\nb/c.md' });
    assert.ok(withDigest.indexOf('## 工作区文件') !== -1, 'digest section must be added');
    assert.ok(withDigest.indexOf('b/c.md') !== -1, 'file list must appear verbatim');
    const without = rules.compileSystemPrompt({ constraints: {} });
    assert.strictEqual(without.indexOf('## 工作区文件'), -1, 'no empty section when there is no workspace');
  });

  /* ---- inline <think> stripping (qwen3 hybrid thinking) ---- */
  check('splitInlineThinking moves <think> blocks out of the visible answer', function () {
    const { splitInlineThinking } = require('../src/agent');
    const a = splitInlineThinking('<think>先想一下</think>这是答案。');
    assert.strictEqual(a.visible, '这是答案。');
    assert.strictEqual(a.thinking, '先想一下');
    const b = splitInlineThinking('直接回答，没有思考块');
    assert.strictEqual(b.visible, '直接回答，没有思考块');
    assert.strictEqual(b.thinking, '');
    // 截断：只有开头没有闭合，其后全部算思考
    const c = splitInlineThinking('<think>思考到一半被截断');
    assert.strictEqual(c.visible, '');
    assert.ok(/截断/.test(c.thinking));
    // 孤立闭合标签也要清掉
    const d = splitInlineThinking('</think>答案在这里');
    assert.strictEqual(d.visible, '答案在这里');
    // 正文里带 tool_call 时原文不受影响（解析仍用全文，这里只验证剥壳）
    const e = splitInlineThinking('<think>计划</think>\n{"tool":"listFiles","args":{}}');
    assert.ok(e.visible.indexOf('listFiles') !== -1);
    // v1.6.7: 小模型写歪标签（大写/空格/thinking）时也必须剥离，不能漏到正文
    const variants = ['<THINK>想一下</THINK>答案', '<think >想一下</think >答案',
      '<thinking>想一下</thinking>答案', '<think\n>想一下</think>答案'];
    for (let i = 0; i < variants.length; i++) {
      const r = splitInlineThinking(variants[i]);
      assert.strictEqual(r.visible, '答案', 'tag variant leaked into the answer: ' + variants[i]);
      assert.ok(/想一下/.test(r.thinking), 'thinking text must be kept for: ' + variants[i]);
    }
    // 开闭标签不一致时也要成对处理，答案不能被吞进思考区
    const mixed = splitInlineThinking('<thinking>想一下</think>答案');
    assert.strictEqual(mixed.visible, '答案');
  });

  /* ---- v1.13.0 视觉打磨：简约 + 科技感，但不能引入 Win7 跑不动的特性 ---- */
  check('chat UI polish: focus ring, quiet hovers, empty-state card, reduced motion', function () {
    const css = fs.readFileSync(path.join(__dirname, '..', 'media', 'chat.css'), 'utf8');
    assert.ok(/button:focus-visible/.test(css), 'keyboard users need a visible focus ring');
    assert.ok(/#send:hover:not\(:disabled\)/.test(css) && /#schedbtn:hover:not\(:disabled\)/.test(css),
      'composer buttons must share one quiet hover instead of turning solid blue');
    const focus = /textarea:focus\s*\{([^}]*)\}/.exec(css);
    assert.ok(focus && /box-shadow/.test(focus[1]), 'the input needs a soft focus halo, not the default outline');
    assert.ok(/#messages:empty::before/.test(css), 'an empty conversation must explain what to do next');
    assert.ok(/@media \(prefers-reduced-motion: reduce\)/.test(css), 'animations must respect the OS setting');
    assert.ok(/::-webkit-scrollbar-thumb/.test(css), 'scrollbars must not look like stock Win32 chrome');
    /* 渐变只做在记忆条上，黄色/红色警示仍然盖得住它。 */
    assert.ok(/\.membar-fill\s*\{[^}]*linear-gradient/.test(css), 'the memory bar may use a gradient');
    assert.ok(/\.membar\.warn \.membar-fill/.test(css) && /\.membar\.full \.membar-fill/.test(css),
      'warning colours must still override the gradient');
    /* Win7 上的老 Electron 没有这些特性，用了就是整块样式失效。 */
    const noComments = css.replace(/\/\*[\s\S]*?\*\//g, '');
    assert.ok(!/backdrop-filter\s*:/.test(noComments) && !/:has\(/.test(noComments),
      'no CSS features the Win7 webview cannot parse');
    /* 括号不配对的 CSS 会让后面的规则整段失效，且不会有人报错。 */
    let depth = 0;
    for (let i = 0; i < css.length; i++) {
      if (css[i] === '{') { depth++; }
      if (css[i] === '}') { depth--; }
      assert.ok(depth >= 0, 'unbalanced braces near offset ' + i);
    }
    assert.strictEqual(depth, 0, 'every rule must be closed');
  });

  /* ---- v1.13.2 面板顶部的定时任务清单：只动样式，不能引入 Win7 跑不动的特性 ---- */
  check('schedule strip: compact, theme-only, no clock glyph that Win7 may render as tofu', function () {
    const css = fs.readFileSync(path.join(__dirname, '..', 'media', 'chat.css'), 'utf8');
    const html = fs.readFileSync(path.join(__dirname, '..', 'src', 'chatView.js'), 'utf8');
    const js = fs.readFileSync(path.join(__dirname, '..', 'media', 'chat.js'), 'utf8');
    assert.ok(/\.tasklist\s*\{/.test(css) && /\.task-head\s*\{/.test(css) && /\.task-row\s*\{/.test(css),
      'the task queue needs header + row styles');
    assert.ok(/\.task-row\.disabled/.test(css), 'a paused task must have its own muted style');
    assert.ok(/\.task-row\.drop-into/.test(css), 'dragging needs a visible drop target');
    assert.ok(/\.task-headbtn\.on/.test(css), 'the paused queue switch needs its own state style');
    /* v1.15.0：定时任务与待发送合并成同一张「任务队列」，容器换成 tasklist。 */
    assert.ok(html.indexOf('id="tasklist"') !== -1 && html.indexOf('id="taskitems"') !== -1,
      'the panel HTML must carry the task queue containers');
    assert.ok(html.indexOf('id="taskpause"') !== -1, 'the queue needs its own pause switch');
    /* 上一版按用户要求去掉了闹钟图标；这里不许把 U+23F0 / U+25F7 之类的字形塞回来。 */
    const strip = html.slice(html.indexOf('id="tasklist"'), html.indexOf('id="tasklist"') + 700);
    assert.ok(!/[\u23F0\u25F7\u26F5]/.test(strip), 'no clock glyph: Win7 Segoe UI Symbol may not have it');
    assert.ok(/case 'schedules'/.test(js) && /type: 'taskManage'/.test(js) && /type: 'taskReorder'/.test(js),
      'the webview must render the list, let the user reorder it, and open a task');
    assert.ok(/draggable/.test(js), 'rows must be draggable for reordering');
  });

  /* ---- manifest ---- */

  check('manifest: versioned, no built-in endpoint/model, 26 commands, all activation events', function () {
    assert.strictEqual(manifest.displayName, 'ZSZ.Win7.VSCode.AIAgent');
    assert.ok(/^\d+\.\d+\.\d+$/.test(manifest.version), 'manifest needs a semver version');
    assert.strictEqual(manifest.publisher, 'dugudexiao');
    assert.strictEqual(manifest.author.name, 'dugudexiao');
    assert.strictEqual(manifest.icon, 'media/icon.png', 'marketplace icon must be declared');
    assert.ok(fs.existsSync(path.join(__dirname, '..', 'media', 'icon.png')), 'icon.png must exist');
    assert.ok(fs.existsSync(path.join(__dirname, '..', 'media', 'icon.svg')), 'activity-bar icon.svg must exist');
    assert.strictEqual(manifest.engines.vscode, '^1.70.0');
    assert.strictEqual(manifest.contributes.configuration.type, 'object', 'old VS Code needs an explicit type');
    const props = manifest.contributes.configuration.properties;
    assert.strictEqual(props['win7Agent.timeoutMs'].default, 1000000);
    assert.strictEqual(props['win7Agent.maxToolRounds'].maximum, 1000, 'tool round cap must be raised beyond 10');
    assert.ok(props['win7Agent.maxToolRounds'].default > 10);
    assert.strictEqual(props['win7Agent.maxHistoryMessages'].default, 100, 'history must no longer stop at 20 messages / 10 rounds');
    assert.strictEqual(props['win7Agent.maxHistoryMessages'].maximum, 2000);
    assert.strictEqual(props['win7Agent.subtaskMode'].default, false, 'subtask mode must default OFF');
    assert.strictEqual(props['win7Agent.maxSubtasksPerRun'].default, 6);
    assert.strictEqual(props['win7Agent.baseUrl'].default, '', 'no built-in endpoint address');
    assert.strictEqual(props['win7Agent.model'].default, '', 'no built-in model name');
    assert.strictEqual(props['win7Agent.constraints.allowShell'].default, true, 'shell must be ON by default');
    assert.strictEqual(props['win7Agent.constraints.confirmShell'].default, true, 'per-command confirmation must stay ON');
    assert.strictEqual(props['win7Agent.constraints.confirmWrite'], undefined,
      'v1.15.3: the write-confirmation switch is gone (writable == authorised)');
    /* v1.11.11: 旧的 win7Agent.allowWrite 已废弃，写入只由 readOnly + deniedTools 决定。 */
    assert.ok(!props['win7Agent.allowWrite'], 'the redundant legacy write switch must be gone');
    assert.strictEqual(props['win7Agent.confirmTimeoutMs'].default, 120000, 'confirm dialogs must time out by default');
    assert.strictEqual(props['win7Agent.confirmTimeoutMs'].minimum, 10000);
    /* v1.12.1：定时任务夜里无人值守，确认弹窗改按推荐自动执行（可关）。 */
    assert.strictEqual(props['win7Agent.scheduledUnattended'].default, true,
      'scheduled runs must auto-approve their confirmations by default');
    assert.strictEqual(props['win7Agent.taskCheck'].default, true, 'completion check must exist and default ON');
    assert.strictEqual(props['win7Agent.maxContextChars'].default, 8000, 'context budget must exist');
    assert.strictEqual(props['win7Agent.maxContextChars'].minimum, 2000);
    assert.strictEqual(props['win7Agent.constraints.allowedShellCommands'].default.length, 0, 'default command whitelist must be empty = allow any command');
    assert.strictEqual(props['win7Agent.constraints.readOnly'].default, true);
    assert.strictEqual(props['win7Agent.constraints.deniedTools'].default.indexOf('runCommand'), -1, 'runCommand must not be blacklisted by default');
    const factoryRules = props['win7Agent.defaultRules'].default.join('\n');
    assert.ok(!/不修改任何文件|默认只做解释和建议/.test(factoryRules), 'factory rules must NOT forbid writing files');
    assert.strictEqual(manifest.contributes.commands.length, 28);
    const ids = manifest.contributes.commands.map(function (c) { return c.command; });
    assert.ok(ids.indexOf('win7Agent.manageSessionLessons') !== -1, 'session-lesson manager command must exist (v1.23.0)');
    assert.ok(ids.indexOf('win7Agent.switchProfile') !== -1, 'model-profile switcher command must exist');
    assert.ok(ids.indexOf('win7Agent.toggleShellConfirm') !== -1, 'shell-confirmation toggle command must exist');
    assert.ok(ids.indexOf('win7Agent.toggleSubtaskMode') !== -1, 'subtask-mode toggle command must exist');
    assert.ok(ids.indexOf('win7Agent.manageLessons') !== -1, 'auto-lesson manager command must exist');
    assert.ok(ids.indexOf('win7Agent.importImage') !== -1, 'image import command must exist (v1.17.0)');
    assert.ok(ids.indexOf('win7Agent.manageWorkspaceRules') !== -1, 'workspace-rule manager must exist (v1.18.1)');
    assert.strictEqual(props['win7Agent.autoLearn'].default, true, 'auto-lesson learning must default ON');
    ['win7Agent.showChanges', 'win7Agent.showChangeDiff', 'win7Agent.clearChanges', 'win7Agent.toggleChangeTracking'].forEach(function (id) {
      assert.ok(ids.indexOf(id) === -1, 'change-ledger command must be removed: ' + id);
    });
    ids.forEach(function (id) {
      assert.ok(manifest.activationEvents.indexOf('onCommand:' + id) !== -1, 'missing activationEvent for ' + id);
    });
  });

  /* ---- chat transcript look (v1.11.6) ---- */

  check('chat UI: user/AI turns are distinct, turns are split, flags are uniform, header shows model', function () {
    const css = fs.readFileSync(path.join(__dirname, '..', 'media', 'chat.css'), 'utf8');
    const user = /\.msg\.user\s*\{([\s\S]*?)\}/.exec(css);
    const assistant = /\.msg\.assistant\s*\{([\s\S]*?)\}/.exec(css);
    assert.ok(user, 'user bubble rule must exist');
    assert.ok(assistant, 'assistant bubble rule must exist');
    assert.ok(/margin-left:\s*\d+px/.test(user[1]), 'user bubble must be indented to the right');
    assert.ok(/margin-right:\s*\d+px/.test(assistant[1]), 'assistant bubble must be inset from the other side');
    assert.ok(/border-left:/.test(user[1]) && /border-left:/.test(assistant[1]), 'both sides need a left rail');
    assert.ok(/::before/.test(css) && /content:\s*'你'/.test(css) && /content:\s*'AI'/.test(css),
      'speaker labels must not depend on colour alone');

    // v1.11.7: 一次回答结束与下一问之间要有分割线
    const divider = /\.msg\.divider\s*\{([\s\S]*?)\}/.exec(css);
    assert.ok(divider, 'turn divider rule must exist');
    assert.ok(/border-top:\s*1px/.test(divider[1]), 'divider must be a hairline');
    const chatJs = fs.readFileSync(path.join(__dirname, '..', 'media', 'chat.js'), 'utf8');
    assert.ok(/function addTurnDivider\(container\)/.test(chatJs), 'addTurnDivider must exist');
    assert.ok(/if \(role === 'user'\) \{ addTurnDivider\(container\); \}/.test(chatJs),
      'every user turn after the first must be preceded by a divider');
    assert.ok(/classList\.contains\('divider'\)/.test(chatJs), 'divider must not be doubled');

    const view = fs.readFileSync(path.join(__dirname, '..', 'src', 'chatView.js'), 'utf8');
    /* v1.11.10: 复位按钮去掉了——四个开关外观统一，不再有「颜色看着像坏了」
     * 的问题，也就不需要一键回默认。 */
    assert.ok(!/id="resetFlags"/.test(view), 'the reset-flags menu item must be gone');
    assert.ok(!/_resetFlags/.test(view), 'the reset-flags handler must be gone too');
    assert.ok(!/'flag on'|'flag warn'/.test(chatJs), 'runtime flags must not be colour-coded by state');

    /* 顶部徽章显示模型名，而不是无意义的 key ok。 */
    /* 顶部徽章：模型名 + Key 状态（v1.15.4）。以前只写模型名，
     * 输了 Key 也看不出存没存上，用户以为没保存。 */
    assert.ok(/keyWord/.test(chatJs) && /Key 已配置/.test(chatJs),
      'header badge must say whether a key is stored, not just the model name');
    assert.ok(/msg\.keyHint/.test(chatJs),
      'the badge tooltip must carry the key fingerprint so the user can tell which key was stored');
    const runtimeSrc = fs.readFileSync(path.join(__dirname, '..', 'src', 'runtime.js'), 'utf8');
    assert.ok(/function apiKeyFingerprint/.test(runtimeSrc), 'runtime must expose the fingerprint helper');
    /* 指纹的实现不变量：只露头 4 + 尾 4，中间永不出现在提示里。 */
    const fpSrc = (runtimeSrc.match(/function apiKeyFingerprint[\s\S]*?\n}/) || [''])[0];
    assert.ok(/slice\(0, 4\)/.test(fpSrc) && /slice\(-4\)/.test(fpSrc),
      'the fingerprint must be built from the head and tail only');
    assert.ok(!/slice\(4, -4\)/.test(fpSrc), 'the middle of the key must never be rendered');
    assert.ok(!/'key ok'/.test(chatJs), 'the old "key ok" label must be gone');
  });

  /* v1.11.15: 详情页里手绘图示全撤了（读者反馈难看）。
   * 用例反过来守：README 不许再嵌示意图，media/docs 也不许残留，免得下次又混进来。 */
  check('README embeds no hand-drawn diagrams and media/docs stays clean', function () {
    const readme = fs.readFileSync(path.join(__dirname, '..', 'README.md'), 'utf8');
    assert.ok(!/<img[^>]+src="media\/docs\//.test(readme),
      'README must not embed media/docs diagrams any more');

    const docs = path.join(__dirname, '..', 'media', 'docs');
    const left = fs.existsSync(docs) ? fs.readdirSync(docs) : [];
    assert.strictEqual(left.length, 0, 'media/docs must hold no leftover diagrams: ' + left.join(', '));

    /* 活动栏/详情页图标仍是 svg，打包器必须继续把 media 下的 svg 打进去。 */
    const pack = fs.readFileSync(path.join(__dirname, 'pack-vsix.js'), 'utf8');
    assert.ok(/addDir\('media'[\s\S]{0,160}svg/.test(pack), 'packer must include media/**/*.svg');
  });

  /* v1.11.16: 在「长期要求」选择框里打字回车必须算数——列表是输入框也是菜单，
   * 第一行永远是「记住：<你刚打的字>」，回车不能被过滤结果吃掉。 */
  /* v1.11.17: @ 的文件清单改成自己遍历工作区。VS Code 的 findFiles 在刚打开
   * 窗口时可能返回空/残缺，还会被 files.exclude 吃掉；表现就是「@ 里少了一大半
   * 文件」。这里用假树验证：跳过 node_modules/.git、广度优先、预算截断、坏目录
   * 不崩、空结果与无工作区都不进缓存。 */
  /* v1.11.18：超时后队列要继续，其它错误照旧暂停——分类错了会连着白等
   * 好几轮 1000 秒，所以每种真实文案都钉一遍。 */
  check('failure kinds: only a real timeout keeps the queue running', function () {
    /* 聊天请求总时长到点（远端 / 本地两种翻法都要认） */
    assert.strictEqual(failure.classify(
      'Network problem: ETIMEDOUT: total request time exceeded 1000000 ms. If this machine needs an outbound proxy, set VS Code\'s http.proxy setting.'), 'timeout');
    assert.strictEqual(failure.classify(
      'Cannot reach the local model server (ETIMEDOUT: no data for 1000000 ms). Check that llama-server / Ollama / LM Studio is running.'), 'timeout');
    assert.strictEqual(failure.classify('请求超时，已中止'), 'timeout');

    /* 用户点 Stop：队列也该停，不自动续 */
    assert.strictEqual(failure.classify('Cancelled.'), 'cancelled');
    assert.strictEqual(failure.classify('cancelled'), 'cancelled');

    /* 弹窗没人点：不是环境问题，继续发只会一路超时 */
    assert.strictEqual(failure.classify(
      'CONFIRM TIMEOUT: nobody answered the write confirmation within 300 s. This write was NOT performed.'), 'confirm-timeout');

    /* 认证 / 地址 / 配额：下一条只会同样失败 */
    assert.strictEqual(failure.classify('Authentication failed (HTTP 401). Check the API key with the "Set API Key" command.'), 'other');
    assert.strictEqual(failure.classify('Endpoint not found (HTTP 404). Check win7Agent.baseUrl.'), 'other');
    assert.strictEqual(failure.classify(''), 'other');

    assert.strictEqual(failure.queueSafe('timeout'), true);
    ['cancelled', 'confirm-timeout', 'other'].forEach(function (kind) {
      assert.strictEqual(failure.queueSafe(kind), false, kind + ' must pause the queue');
    });

    /* 宿主必须把类型随 error 事件带出去，否则面板只能猜。 */
    const cv = fs.readFileSync(path.join(__dirname, '..', 'src', 'chatView.js'), 'utf8');
    assert.ok(/failure\.classify\(text\)/.test(cv), 'the host must classify the failure');
    assert.ok(/type: 'error', text: text, kind: kind/.test(cv), 'the error event must carry the kind');
  });

  /* v1.12.0：定时任务的算术全在 scheduler 里，触发器只是个 setTimeout。
   * 这里把「今天/明天、宽限内执行、错过跳过」三种边界钉死。 */
  check('scheduler: clock parsing, daily rollover, and grace-based firing', function () {
    const sch = require('../src/scheduler');
    const noon = new Date(2026, 10, 26, 12, 0, 0, 0).getTime();

    assert.deepStrictEqual(sch.parseClock('2:5'), { h: 2, m: 5 });
    assert.deepStrictEqual(sch.parseClock('02：30'), { h: 2, m: 30 }, 'full-width colon must work');
    assert.deepStrictEqual(sch.parseClock('２：３０'), { h: 2, m: 30 }, 'full-width digits must work');
    assert.deepStrictEqual(sch.parseClock('2点30'), { h: 2, m: 30 });
    assert.deepStrictEqual(sch.parseClock('2点'), { h: 2, m: 0 });
    assert.deepStrictEqual(sch.parseClock('23:59'), { h: 23, m: 59 });
    ['24:00', '02:60', 'abc', '', '-1:00'].forEach(function (bad) {
      assert.strictEqual(sch.parseClock(bad), null, 'must reject: ' + bad);
    });

    /* 02:00 在中午看已经是过去时 → 明天；23:00 还没到 → 今天 */
    assert.strictEqual(new Date(sch.nextDailyAt('02:00', noon)).getDate(), 27);
    assert.strictEqual(new Date(sch.nextDailyAt('23:00', noon)).getDate(), 26);
    assert.strictEqual(sch.nextDailyAt('bogus', noon), null);

    const jobs = [
      { id: 'a', text: 'x', kind: 'once', at: noon - 60000, enabled: true },
      { id: 'b', text: 'y', kind: 'once', at: noon - 3 * 3600e3, enabled: true },
      { id: 'c', text: 'z', kind: 'daily', time: '02:00', at: noon - 3 * 3600e3, enabled: true },
      { id: 'd', text: 'w', kind: 'once', at: noon + 60000, enabled: true },
      { id: 'e', text: 'v', kind: 'once', at: noon - 60000, enabled: false }
    ];
    const plan = sch.plan(jobs, noon, sch.GRACE_MS);
    assert.deepStrictEqual(plan.run.map(function (j) { return j.id; }), ['a'],
      'a one-minute-late job still runs; a disabled one does not');
    assert.deepStrictEqual(plan.drop.map(function (j) { return j.id; }), ['b'],
      'a once job missed by hours is dropped, not replayed at noon');
    assert.deepStrictEqual(plan.advance.map(function (j) { return j.id; }), ['c'],
      'a daily job missed by hours moves to tomorrow, not today');

    const daily = { id: 'c', kind: 'daily', time: '02:00', at: noon };
    assert.strictEqual(new Date(sch.advance(daily, noon)).getDate(), 27);
    assert.strictEqual(sch.advance({ kind: 'once' }, noon), 0, 'once jobs have no next run');

    assert.strictEqual(sch.nextWakeup(jobs, noon), noon + 60000, 'the timer targets the nearest future job');
    assert.strictEqual(sch.describeAt(noon, noon), '今天 12:00');
    assert.strictEqual(sch.describeAt(noon + 86400e3, noon), '明天 12:00');
    assert.ok(/小时/.test(sch.humanizeGap(2 * 3600e3 + 7 * 60e3)));
  });

  check('scheduler: jobs are normalized, capped, and the timer is armed on activate', function () {
    const sch = require('../src/scheduler');
    const now = Date.now();
    const list = sch.normalizeJobs([
      { text: '   ', at: now },
      { text: 'b', kind: 'once', at: now + 5000 },
      { text: 'a', kind: 'once', at: now + 1000 },
      { text: 'c', kind: 'daily', time: '02:00' }
    ], now);
    assert.deepStrictEqual(list.map(function (j) { return j.text; }), ['a', 'b', 'c'],
      'empty tasks are dropped and the rest are sorted by fire time');
    assert.ok(list[2].at > now, 'a daily job without an absolute time gets one computed');
    assert.strictEqual(list[2].time, '02:00', 'the clock string survives normalization');

    const many = [];
    for (let i = 0; i < 30; i++) { many.push({ text: 't' + i, at: now + i * 1000 }); }
    assert.strictEqual(sch.normalizeJobs(many, now).length, sch.MAX_JOBS,
      'globalState must not grow without bound');

    const rt = fs.readFileSync(path.join(__dirname, '..', 'src', 'runtime.js'), 'utf8');
    assert.ok(/SCHEDULES_KEY/.test(rt) && /function getSchedules/.test(rt) && /function saveSchedules/.test(rt),
      'scheduled tasks must persist in globalState, not just memory');

    const ext = fs.readFileSync(path.join(__dirname, '..', 'extension.js'), 'utf8');
    assert.ok(/schedulerLib\.plan\(/.test(ext), 'the tick must use the pure planner');
    assert.ok(/armSchedules\(\);/.test(ext), 'activate must arm the timer');
    assert.ok(/clearTimeout\(scheduleTimer\)/.test(ext), 'the timer must be cleared on deactivate');
    assert.ok(/Math\.min\(Math\.max\(next - now/.test(ext),
      'long waits must be chunked: a 3-week setTimeout is unreliable after sleep');
  });

  checkAsync('@ mention index walks the workspace itself, and never caches an empty result', async function () {
    const fi = require('../src/fileIndex');
    const tree = {
      '/root': [['node_modules', 2], ['.git', 2], ['src', 2], ['a.md', 1], ['b.txt', 1]],
      '/root/src': [['deep', 2], ['main.js', 1]],
      '/root/src/deep': [['x.js', 1]],
      '/root/node_modules': [['pkg', 2]],
      '/root/node_modules/pkg': [['index.js', 1]],
      '/root/.git': [['config', 1]]
    };
    const readDirectory = async function (uri) {
      if (tree[uri] === undefined) { throw new Error('ENOENT'); }
      return tree[uri];
    };
    const joinPath = function (uri, name) { return uri + '/' + name; };

    const res = await fi.walkWorkspace(['/root'], readDirectory, joinPath, {});
    /* v1.15.7：目录也进清单（尾随斜杠），且排在文件前面。 */
    assert.deepStrictEqual(res.files,
      ['src/', 'src/deep/', 'a.md', 'b.txt', 'src/deep/x.js', 'src/main.js'],
      'must list real files and directories, skip node_modules/.git, directories first');
    assert.strictEqual(res.truncated, false);

    const capped = await fi.walkWorkspace(['/root'], readDirectory, joinPath, { maxFiles: 2 });
    assert.strictEqual(capped.files.length, 2, 'file budget must be enforced');
    assert.strictEqual(capped.truncated, true, 'hitting the budget must be reported');

    const shallow = await fi.walkWorkspace(['/root'], readDirectory, joinPath, { maxDepth: 0 });
    assert.deepStrictEqual(shallow.files, ['a.md', 'b.txt'], 'depth limit keeps only top-level files');
    assert.strictEqual(shallow.truncated, true);

    /* 坏目录（权限/网络盘）不能把整次索引带崩 */
    const partial = await fi.walkWorkspace(['/root'], async function (uri) {
      if (uri === '/root/src') { throw new Error('EACCES'); }
      return readDirectory(uri);
    }, joinPath, {});
    assert.ok(partial.files.indexOf('src/main.js') === -1, 'unreadable folder is skipped');
    assert.ok(partial.files.indexOf('a.md') !== -1, 'the rest of the tree still comes back');

    /* createFileIndex：缓存、force、空结果不缓存 */
    let calls = 0;
    const fakeVscode = {
      workspace: {
        workspaceFolders: [{ uri: '/root' }],
        fs: { readDirectory: function (uri) { calls += 1; return readDirectory(uri); } }
      },
      Uri: { joinPath: function (uri, name) { return joinPath(uri, name); } }
    };
    const index = fi.createFileIndex(fakeVscode, { ttlMs: 60000 });
    const first = await index.collect(false);
    /* v1.15.7：清单里还包含目录（src/ 与 src/deep/），共 6 项。 */
    assert.strictEqual(first.files.length, 6);
    const firstCalls = calls;
    await index.collect(false);
    assert.strictEqual(calls, firstCalls, 'a warm cache must not walk the tree again');
    await index.collect(true);
    assert.ok(calls > firstCalls, 'force must bypass the cache');

    let emptyCalls = 0;
    const emptyVscode = {
      workspace: { workspaceFolders: [{ uri: '/empty' }], fs: { readDirectory: function () { emptyCalls += 1; return Promise.resolve([]); } } },
      Uri: { joinPath: function (uri, name) { return uri + '/' + name; } }
    };
    const emptyIndex = fi.createFileIndex(emptyVscode);
    await emptyIndex.collect(false);
    await emptyIndex.collect(false);
    assert.ok(emptyCalls >= 2, 'an empty result must be re-read next time, not cached');

    const noFolder = fi.createFileIndex({ workspace: { workspaceFolders: [] }, Uri: {} });
    const none = await noFolder.collect(false);
    assert.strictEqual(none.reason, 'no-folder');
    assert.strictEqual(none.at, 0, 'no-folder must not be cached');
  });

  check('rules picker: typed text + Enter always means "remember this"', function () {
    const rp = require('../src/rulePicker');
    const memory = ['注释用中文'];

    const empty = rp.buildItems(memory, {}, '', 'http://host:8080/v1');
    assert.strictEqual(empty[0].kind, 'rule', 'with no input the first row is an existing rule');
    assert.ok(empty.some(function (i) { return i.action === 'endpoint' && /host:8080/.test(i.description); }),
      'endpoint row must show the current address');

    const typed = rp.buildItems(memory, {}, '  回答用中文  ', '');
    assert.strictEqual(typed[0].kind, 'addNew', 'typed text must become the first row');
    assert.strictEqual(typed[0].value, '回答用中文', 'typed text is trimmed');
    assert.ok(/记住/.test(typed[0].label), 'the row must say it will be remembered');
    assert.strictEqual(typed[0].alwaysShow, true, 'the typed row must survive filtering');

    const dup = rp.buildItems(memory, {}, '注释用中文', '');
    assert.strictEqual(dup[0].kind, 'duplicate', 'an existing rule must not be offered as new');
    assert.strictEqual(dup.filter(function (i) { return i.kind === 'addNew'; }).length, 0);

    /* 没有高亮行时（过滤后为空）回车仍要落到输入文本上 */
    assert.strictEqual(rp.resolveAccept([], '回报率用百分数', memory).kind, 'addNew');
    assert.strictEqual(rp.resolveAccept([], '  ', memory), undefined);
    assert.strictEqual(rp.resolveAccept([{ kind: 'rule', ruleIndex: 0 }], 'abc', memory).kind, 'rule',
      'a highlighted row still wins, so deleting stays possible');

    /* 宿主侧必须用 createQuickPick（可输入），而不是 showQuickPick + 二次弹框；
     * 也不能再拿 ignoreFocusOut 把输入框挂成「假活」状态。 */
    const ext = fs.readFileSync(path.join(__dirname, '..', 'extension.js'), 'utf8');
    assert.ok(/createQuickPick\(\)/.test(ext), 'manageRules must build its own quick pick');
    assert.ok(!/ignoreFocusOut/.test(ext.replace(/\/\*[\s\S]*?\*\//g, '')),
      'ignoreFocusOut breaks Enter on old VS Code builds and must stay out');
  });

  /* v1.11.13: 导入的文件只属于「刚导入」这一小段时间，消息一发出去就该从输入框
   * 上方消失——内容早在导入时就进了历史，标签继续挂着会让人以为还没发出去。 */
  check('imported files are dropped from the composer once the message is sent', function () {
    const view = fs.readFileSync(path.join(__dirname, '..', 'src', 'chatView.js'), 'utf8');
    assert.ok(/_consumeAttachments\(\)\s*\{/.test(view), 'host must have a way to drop the chips');
    /* v1.19.2：_handleSend 拆成了 begin/body/end 三段，芯片清理落在
     * _beginTurn 里（"用户这条已进历史"那一刻）。断言不再绑定某个函数名，
     * 只要求"发送流程里有且只有一次清理" —— 绑实现细节的断言每次重构都得改，
     * 久了就会被顺手删掉，反而失去保护作用。 */
    const begin = /_beginTurn\(text, entry, meta\)\s*\{([\s\S]*?)\n  \}/.exec(view);
    assert.ok(begin, '_beginTurn must exist');
    assert.ok(/this\._consumeAttachments\(\)/.test(begin[1]),
      'the send path must clear the attachment chips after accepting the message');
    /* 只清理一次：发完还剩标签，说明清在了错误的位置。 */
    const calls = (view.match(/this\._consumeAttachments\(\);/g) || []).length;
    assert.strictEqual(calls, 1, 'the chips must be consumed exactly once per send');
    assert.ok(/type: 'attachments', items: \[\]/.test(view),
      'clearing must tell the webview to hide the bar, not just wipe host state');
    const chat = fs.readFileSync(path.join(__dirname, '..', 'media', 'chat.js'), 'utf8');
    assert.ok(/attachEl\.hidden = attachments\.length === 0/.test(chat),
      'empty list must hide the attachment bar');
  });

  /* v1.11.14: 设置体检——旧版本/同名插件留下的键要能被认出来，且不能误伤正常键。 */
  check('settings audit tells stale keys apart from our own', function () {
    const audit = require('../src/settingsAudit');
    /* JSONC：settings.json 里常有注释和尾逗号，解析不能炸。 */
    const parsed = JSON.parse(audit.stripJsonc([
      '{',
      '  // 用户注释',
      '  "win7Agent.model": "m",',
      '  /* 块注释 */',
      '  "win7Agent.list": [1, 2,],',
      '}'
    ].join('\n')));
    assert.strictEqual(parsed['win7Agent.model'], 'm');
    assert.deepStrictEqual(parsed['win7Agent.list'], [1, 2], 'trailing comma must be tolerated');

    const schema = audit.schemaKeys();
    assert.ok(schema.indexOf('constraints.readOnly') !== -1, 'schema keys must come from package.json');
    assert.ok(audit.RETIRED_KEYS.allowWrite, 'allowWrite must stay in the retired list');

    const sample = {
      'win7Agent.model': 'deepseek-flash',
      'win7Agent.allowWrite': false,
      'win7Agent.oldKnob': 1,
      'win7Agent.systemPrompt': audit.LEGACY_DEFAULTS.systemPrompt[0],
      'editor.fontSize': 14
    };
    const c = audit.classify(sample, schema, audit.RETIRED_KEYS, audit.LEGACY_DEFAULTS);
    assert.deepStrictEqual(c.retired.map(function (i) { return i.key; }), ['win7Agent.allowWrite']);
    assert.deepStrictEqual(c.unknown.map(function (i) { return i.key; }), ['win7Agent.oldKnob'],
      'only keys we no longer define may be flagged as unknown');
    assert.deepStrictEqual(c.legacy.map(function (i) { return i.key; }), ['win7Agent.systemPrompt'],
      'a value copied from an old default must be reported');
    assert.ok(!c.unknown.some(function (i) { return i.key === 'win7Agent.model'; }), 'live keys must never be flagged');

    /* 每个键在 package.json 里都必须真实存在，否则体检会把它当「不认识」。 */
    const props = manifest.contributes.configuration.properties;
    assert.strictEqual(schema.length, Object.keys(props).length);
  });

  /* 旧版本目录要能被点出来（VS Code 只启用一个，但旧 package.json 的默认值会被合并）。 */
  check('settings audit lists older copies of this extension on disk', function () {
    const audit = require('../src/settingsAudit');
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'zsz-exts-'));
    const id = manifest.publisher + '.' + manifest.name;
    const active = path.join(root, id + '-' + manifest.version);
    fs.mkdirSync(active);
    fs.mkdirSync(path.join(root, id + '-0.3.12'));
    fs.mkdirSync(path.join(root, 'someone.else-1.0.0'));
    try {
      const list = audit.siblingVersions({ extensionPath: active });
      assert.strictEqual(list.length, 1, 'exactly one older copy must be reported');
      assert.strictEqual(list[0].version, '0.3.12');
      assert.ok(/0\.3\.12$/.test(list[0].path));
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  /* ---- 版本更新检查（v1.12.3）---- */

  check('update source accepts owner/repo, GitHub URLs and custom feeds', function () {
    const u = require('../src/updateCheck');
    const gh = u.parseRepo('dugudexiao-qq/ZSZ.Win7.VSCode.AIAgent');
    assert.strictEqual(gh.kind, 'github');
    assert.strictEqual(gh.owner, 'dugudexiao-qq');
    assert.strictEqual(gh.repo, 'ZSZ.Win7.VSCode.AIAgent');

    const withGit = u.parseRepo('someone/agent.git');
    assert.strictEqual(withGit.repo, 'agent', '.git suffix must be trimmed');

    const pasted = u.parseRepo('https://github.com/acme/my-agent');
    assert.strictEqual(pasted.kind, 'github', 'a pasted repo page must become an API query');
    assert.strictEqual(pasted.owner, 'acme');

    const feed = u.parseRepo('https://intranet.example.com/aiagent/latest.json');
    assert.strictEqual(feed.kind, 'feed');
    const withQuery = u.parseRepo('https://intranet.example.com/f.json?token=abc');
    assert.ok(/\?token=abc$/.test(withQuery.url), 'feed query string must survive');

    assert.strictEqual(u.parseRepo(''), null);
    assert.strictEqual(u.parseRepo('   '), null);
    assert.strictEqual(u.parseRepo('not a repo'), null);
    assert.strictEqual(u.parseRepo('ftp://x/y.json'), null);

    assert.ok(/api\.github\.com/.test(u.buildRequest(gh).hostname));
    assert.ok(/\/releases\/latest$/.test(u.buildRequest(gh).path));
    assert.strictEqual(u.buildRequest(feed).hostname, 'intranet.example.com');
  });

  check('versions compare numerically, and a release beats its prerelease', function () {
    const u = require('../src/updateCheck');
    assert.strictEqual(u.compareVersions('1.12.2', '1.12.1'), 1);
    assert.strictEqual(u.compareVersions('1.12.10', '1.12.9'), 1, 'string compare would get this wrong');
    assert.strictEqual(u.compareVersions('v1.12.2', '1.12.2'), 0, 'the v prefix is decoration');
    assert.strictEqual(u.compareVersions('1.13.0', '1.12.99'), 1);
    assert.strictEqual(u.compareVersions('2.0.0-beta.1', '2.0.0'), -1);
    assert.strictEqual(u.compareVersions('2.0.0', '2.0.0-beta.1'), 1);
    assert.strictEqual(u.isNewer('1.12.3', '1.12.2'), true);
    assert.strictEqual(u.isNewer('1.12.2', '1.12.2'), false);
    assert.strictEqual(u.compareVersions('garbage', '1.0.0'), 0, 'unparsable input must not invent an update');
  });

  check('a feed can be a plain JSON, a GitHub release, or a list', function () {
    const u = require('../src/updateCheck');
    const plain = u.extractRelease({ version: '1.2.3', url: 'https://x/y.vsix', notes: 'fix' });
    assert.deepStrictEqual([plain.version, plain.url, plain.notes], ['1.2.3', 'https://x/y.vsix', 'fix']);

    const gh = u.extractRelease({
      tag_name: 'v1.13.0',
      url: 'https://api.github.com/repos/a/b/releases/1',
      html_url: 'https://github.com/a/b/releases/tag/v1.13.0',
      body: 'notes'
    });
    assert.strictEqual(gh.version, '1.13.0', 'GitHub tag_name must be accepted raw');
    assert.strictEqual(gh.url, 'https://github.com/a/b/releases/tag/v1.13.0',
      'the human release page wins over the api.github.com URL');

    const apiOnly = u.extractRelease({ tag_name: 'v2.0.0', url: 'https://api.github.com/repos/a/b/releases/2' });
    assert.strictEqual(apiOnly.url, '', 'an API URL alone is useless to a human: let the caller fall back');

    const listed = u.extractRelease({
      releases: [
        { version: '1.12.0' },
        { version: '1.13.2' },
        { version: '1.12.9' }
      ]
    });
    assert.strictEqual(listed.version, '1.13.2', 'pick the highest, not the first');

    assert.strictEqual(u.extractRelease({}), null);
    assert.strictEqual(u.extractRelease(null), null);
  });

  check('auto check runs once a day, manual always, skip silences exactly one version', function () {
    const u = require('../src/updateCheck');
    const day = 24 * 60 * 60 * 1000;
    const now = 1700000000000;
    assert.strictEqual(u.shouldCheck({ enabled: true, lastCheckAt: 0, now: now }), true, 'never checked');
    assert.strictEqual(u.shouldCheck({ enabled: true, lastCheckAt: now - day + 1000, now: now }), false, 'too soon');
    assert.strictEqual(u.shouldCheck({ enabled: true, lastCheckAt: now - day - 1, now: now }), true, 'a day passed');
    assert.strictEqual(u.shouldCheck({ enabled: false, lastCheckAt: 0, now: now }), false, 'switch off');
    assert.strictEqual(u.shouldCheck({ manual: true, enabled: false, lastCheckAt: now, now: now }), true,
      'the command must ignore both the switch and the throttle');
    assert.strictEqual(u.shouldCheck({ enabled: true, lastCheckAt: now + 99999, now: now }), true,
      'a clock拨回 must not freeze the check forever');

    assert.strictEqual(u.shouldNotify('1.13.0', '1.12.2', ''), true);
    assert.strictEqual(u.shouldNotify('1.13.0', '1.12.2', '1.13.0'), false, 'skipped version stays quiet');
    assert.strictEqual(u.shouldNotify('1.13.0', '1.12.2', '1.12.9'), true, 'skipping an older one must not mute this');
    assert.strictEqual(u.shouldNotify('1.12.2', '1.12.2', ''), false);
  });

  checkAsync('checkLatest reports a usable version and never throws on a bad source', async function () {
    const u = require('../src/updateCheck');
    const ok = await u.checkLatest('acme/agent', {
      get: async function () { return JSON.stringify({ tag_name: 'v9.9.9', html_url: 'https://x' }); }
    });
    assert.strictEqual(ok.ok, true);
    assert.strictEqual(ok.latest.version, '9.9.9');
    assert.strictEqual(ok.target.label, 'acme/agent');

    const netFail = await u.checkLatest('acme/agent', {
      get: async function () { throw new Error('ECONNREFUSED'); }
    });
    assert.strictEqual(netFail.ok, false);
    assert.ok(/ECONNREFUSED/.test(netFail.error), netFail.error);

    const html = await u.checkLatest('https://intranet/x', {
      get: async function () { return '<html>login</html>'; }
    });
    assert.strictEqual(html.ok, false);
    assert.ok(/不是 JSON/.test(html.error), html.error);

    const empty = await u.checkLatest('https://intranet/x', {
      get: async function () { return '{"message":"no releases"}'; }
    });
    assert.strictEqual(empty.ok, false);
    assert.ok(/没有版本号/.test(empty.error), empty.error);

    const badRepo = await u.checkLatest('not a repo', { get: async function () { return '{}'; } });
    assert.strictEqual(badRepo.ok, false);
    assert.ok(/无法识别/.test(badRepo.error), badRepo.error);
  });

  check('the update settings exist with a sane default, and the command is declared', function () {
    const props = manifest.contributes.configuration.properties;
    assert.strictEqual(props['win7Agent.updateRepo'].default, 'dugudexiao-qq/ZSZ.Win7.VSCode.AIAgent');
    /* v1.19.1：默认改为**关闭**。
     * 这个扩展的主要使用场景是内网隔离环境，那里访问 GitHub 只会白等
     * 8 秒超时、日志堆报错，用户还以为扩展坏了。想要自动检查的人显式
     * 打开即可（设置里一行），而"默默超时"没法靠设置关掉 ——
     * 默认值应当倾向于"不做无用功"。 */
    assert.strictEqual(props['win7Agent.checkUpdatesOnStartup'].default, false,
      'startup update check must default OFF: this runs on offline intranets');
    assert.ok(manifest.activationEvents.indexOf('onCommand:win7Agent.checkUpdate') !== -1,
      'the check-update command must activate the extension');
    const cmd = manifest.contributes.commands.filter(function (c) { return c.command === 'win7Agent.checkUpdate'; })[0];
    assert.ok(cmd && /更新/.test(cmd.title), 'command title must be findable by 更新');
  });

  check('a settings change repaints the model badge, even when another scope wins', function () {
    const ext = fs.readFileSync(path.join(__dirname, '..', 'extension.js'), 'utf8');
    assert.ok(/affectsConfiguration\('win7Agent'\)/.test(ext),
      'the host must listen for win7Agent settings changes');
    assert.ok(/affectsConfiguration\('win7Agent'\)[\s\S]{0,800}refresh\(\)/.test(ext),
      'a settings change must push a fresh state to the panel (otherwise the badge stays on llama.cpp)');
    const cv = fs.readFileSync(path.join(__dirname, '..', 'src', 'chatView.js'), 'utf8');
    assert.ok(cv.indexOf('getModelScopeNote') !== -1,
      'the state sent to the panel must explain which scope actually supplies the model');
    const chat = fs.readFileSync(path.join(__dirname, '..', 'media', 'chat.js'), 'utf8');
    assert.ok(/msg\.modelNote/.test(chat),
      'the badge tooltip must surface the scope note');
  });

  check('release notes extract the matching version bullet from README changelog', function () {
    const { extract } = require('../scripts/changelog');
    const readme = [
      '# Title',
      '<details>',
      '<summary>各版本更新内容</summary>',
      '',
      '- **v1.24.0**：**新功能一句话亮点**。',
      '  - 细节一',
      '  - 细节二',
      '- **v1.23.0**：**上一版亮点**。',
      '  - 老细节',
      '</details>',
      '',
      '## 卸载'
    ].join('\n');
    const entry = extract(readme, '1.24.0');
    assert.ok(entry && entry.indexOf('**v1.24.0**') !== -1, 'must find the target version');
    assert.ok(entry.indexOf('细节一') !== -1 && entry.indexOf('细节二') !== -1,
      'sub-bullets must be included');
    assert.ok(!/^\s+/.test(entry.split('\n')[1]), 'sub-bullets must be de-indented');
    assert.strictEqual(entry.indexOf('上一版亮点'), -1, 'must stop at the next version');
    assert.strictEqual(entry.indexOf('</details>'), -1, 'must stop at the details close');
    assert.strictEqual(extract(readme, '1.24.0.1'), null,
      'a dotted-version prefix must not match a different version');
    assert.strictEqual(extract(readme, '9.9.9'), null, 'missing version returns null');
  });

  check('publish-release pulls highlights from README before the generic template', function () {
    const pub = fs.readFileSync(path.join(__dirname, '..', 'scripts', 'publish-release.js'), 'utf8');
    assert.ok(/require\('\.\/changelog'\)/.test(pub), 'publisher must load the changelog helper');
    assert.ok(/notesFor\(version\)/.test(pub), 'both hosts must use the README-first notes');
    assert.ok((pub.match(/notesFor\(version\)/g) || []).length >= 2,
      'both GitHub and GitCode bodies must prefer README highlights');
  });

  await Promise.all(pending);

  console.log('\nAll ' + passed + ' self-tests passed.');
} catch (err) {
  console.error('\nSELF-TEST FAILED: ' + (err && err.stack ? err.stack : err));
  process.exitCode = 1;
}
})();
