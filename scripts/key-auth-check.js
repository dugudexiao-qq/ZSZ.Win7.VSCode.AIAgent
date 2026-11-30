'use strict';
/*
 * 复现「输入 Key 之后模型就访问不了」的两种真实原因。
 *
 * 起一个可控的假模型服务（可切 401 / 正常），走真实的 llmClient 请求路径：
 *   1. 端点需要 key、给了对的 key          -> 应当成功
 *   2. 端点需要 key、给了错的 key          -> 401，且错误文本要指向 Key
 *   3. 本地端本不需要 key、却存了 key      -> 服务端不认 Bearer，应当能解释清楚
 *
 * 用法：node scripts/key-auth-check.js
 */
const http = require('http');
const fs = require('fs');
const path = require('path');
const assert = require('assert');

const ROOT = path.resolve(__dirname, '..');
const STUB = path.join(__dirname, '_vscode-auth-stub.js');

function writeStub() {
  fs.writeFileSync(STUB, `'use strict';
const noop = function () {};
module.exports = {
  version: '1.70.2',
  Uri: { file: (p) => ({ fsPath: p, scheme: 'file' }), joinPath: () => ({ fsPath: '', scheme: 'file' }) },
  window: { createOutputChannel: () => ({ appendLine: noop, append: noop, show: noop, dispose: noop }) },
  workspace: { getConfiguration: () => ({ get: () => undefined, update: async () => {} }) }
};
`, 'utf8');
}

function loadClient() {
  const Module = require('module');
  const origResolve = Module._resolveFilename;
  Module._resolveFilename = function (request, parent, isMain, options) {
    if (request === 'vscode') { return STUB; }
    return origResolve.call(this, request, parent, isMain, options);
  };
  try {
    delete require.cache[require.resolve(path.join(ROOT, 'src/llmClient.js'))];
    return require(path.join(ROOT, 'src/llmClient.js'));
  } finally {
    Module._resolveFilename = origResolve;
  }
}

/* 假服务：needKey 为真时校验 Bearer；同时模拟本地 llama.cpp 对多余 Bearer 的严格。 */
function startServer() {
  const state = { mode: 'needKey', expected: 'sk-good', rejectAnyBearer: false };
  const server = http.createServer((req, res) => {
    const auth = String(req.headers.authorization || '');
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      if (state.mode === 'needKey') {
        if (state.rejectAnyBearer && auth) {
          res.writeHead(401, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: { message: 'unexpected Authorization header' } }));
          return;
        }
        if (auth !== 'Bearer ' + state.expected) {
          res.writeHead(401, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: { message: 'Invalid API key' } }));
          return;
        }
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: 'pong' } }] }));
    });
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve({ server, state, port: server.address().port }));
  });
}

async function ask(client, port, apiKey, basePath) {
  const config = {
    baseUrl: 'http://127.0.0.1:' + port + (basePath || '/v1'),
    model: 'test-model',
    timeoutMs: 5000,
    maxTokens: 32,
    localEndpoint: false
  };
  try {
    const out = await client.chatCompletion({
      config, apiKey, messages: [{ role: 'user', content: 'ping' }]
    });
    return { ok: true, out: String(out && out.content || '') };
  } catch (e) {
    return { ok: false, error: client.classifyError(e, config) };
  }
}

function loadRuntime() {
  const Module = require('module');
  const origResolve = Module._resolveFilename;
  Module._resolveFilename = function (request, parent, isMain, options) {
    if (request === 'vscode') { return STUB; }
    return origResolve.call(this, request, parent, isMain, options);
  };
  try {
    delete require.cache[require.resolve(path.join(ROOT, 'src/runtime.js'))];
    delete require.cache[require.resolve(path.join(ROOT, 'src/llmClient.js'))];
    return require(path.join(ROOT, 'src/runtime.js'));
  } finally {
    Module._resolveFilename = origResolve;
  }
}

async function main() {
  writeStub();
  const client = loadClient();
  const { server, state, port } = await startServer();
  try {
    const good = await ask(client, port, 'sk-good');
    console.log('\n[1] 对 key ->', good.ok ? '成功：' + good.out.slice(0, 20) : '失败：' + good.error);
    assert.strictEqual(good.ok, true, 'the correct key must work');

    const bad = await ask(client, port, 'sk-wrong-but-ascii');
    console.log('[2] 错 key ->', bad.ok ? '成功（不该）' : bad.error.slice(0, 90));
    assert.strictEqual(bad.ok, false);
    assert.ok(/Authentication failed \(HTTP 401\)/.test(bad.error), 'a wrong key must be reported as an auth failure');
    assert.ok(/Set API Key/.test(bad.error), 'the message must point at the key, not at the network');

    /* 本地端点被人手滑存了 key：某些服务不接受任何 Bearer。 */
    state.rejectAnyBearer = true;
    const localHasKey = await ask(client, port, 'sk-good');
    console.log('[3] 本地端点 + 多余 key ->', localHasKey.ok ? '成功' : localHasKey.error.slice(0, 110));
    assert.strictEqual(localHasKey.ok, false);
    assert.ok(/remove the stored key|Authentication failed/.test(localHasKey.error),
      'the message must tell the user to remove the key for a local endpoint');

    /* 这一步测「本地端点完全不发 Authorization」：服务端此时不要求 key。 */
    state.mode = 'any';
    state.rejectAnyBearer = false;
    const localNoKey = await ask(client, port, '');
    console.log('[4] 本地端点 + 空 key ->', localNoKey.ok ? '成功' : localNoKey.error.slice(0, 80));
    assert.strictEqual(localNoKey.ok, true, 'a local endpoint must work with no key at all');

    /* v1.15.4 的核心回归：key 里混进中文标点/全角空格时，Node 在建请求阶段
     * 就会抛 ERR_INVALID_CHAR。以前它被分类成"网络问题"，用户会去查服务地址；
     * 现在必须直接说"这是 key 的字符问题，重新粘贴"。 */
    for (const dirty of ['sk-错的', 'sk-abc\u3000def', 'sk-abc\ndef']) {
      const r = await ask(client, port, dirty);
      console.log('[5] Key 含非法字符 ' + JSON.stringify(dirty) + ' ->', r.ok ? '成功（不该）' : r.error.slice(0, 70));
      assert.strictEqual(r.ok, false, 'a key with non-ASCII/control chars cannot be sent');
      assert.ok(/API key 里有 HTTP 请求头发不了的字符/.test(r.error),
        'the error must name the key characters as the cause, not the network: ' + r.error);
    }

    /* 保存前就能挡住，不必等到发请求。 */
    const runtime = loadRuntime();
    /* 首尾的全角空格属于"粘贴时带上的垃圾"，清洗掉就该放行；
     * 中间夹着非法字符才是真问题，必须挡住并说清是第几个字符。 */
    const edgeCheck = runtime.validateApiKey('sk-abc\u3000');
    console.log('[6a] 尾部全角空格 ->', edgeCheck.ok, JSON.stringify(edgeCheck.cleaned));
    assert.strictEqual(edgeCheck.ok, true, 'a trailing full-width space must be trimmed, not rejected');
    assert.strictEqual(edgeCheck.cleaned, 'sk-abc');

    const midCheck = runtime.validateApiKey('sk-ab错cd');
    console.log('[6b] 中间夹中文 ->', midCheck.ok, midCheck.reason.slice(0, 46));
    assert.strictEqual(midCheck.ok, false, 'validation must refuse a key with a non-ASCII character inside');
    assert.ok(/第 6 个字符/.test(midCheck.reason), 'the reason must say which character: ' + midCheck.reason);
    const cleanCheck = runtime.validateApiKey('  sk-good  ');
    assert.strictEqual(cleanCheck.ok, true);
    assert.strictEqual(cleanCheck.cleaned, 'sk-good', 'surrounding whitespace must be trimmed');
    const fp = runtime.apiKeyFingerprint('sk-1234567890abcdef');
    console.log('[7] 指纹 ->', fp);
    assert.ok(/^sk-1…cdef/.test(fp) && /19 字符/.test(fp),
      'the fingerprint must show head/tail plus the length, not the whole key');
  } finally {
    server.close();
    try { fs.unlinkSync(STUB); } catch (_) { /* ignore */ }
  }
  console.log('\nKey auth check passed: 8 scenarios.');
}

main().catch((e) => {
  console.error('KEY AUTH CHECK FAILED: ' + (e && e.message ? e.message : e));
  try { fs.unlinkSync(STUB); } catch (_) { /* ignore */ }
  process.exitCode = 1;
});
