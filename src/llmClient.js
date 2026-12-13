'use strict';

/*
 * HTTP client for OpenAI-compatible /chat/completions.
 * Pure Node.js built-ins only. Target runtime: Node 16.13.2 (VS Code 1.70.x).
 * Node bundles its own OpenSSL + root CAs, so this does NOT depend on WinHTTP /
 * Schannel TLS 1.2 registry flags on Windows 7.
 */

const https = require('https');
const http = require('http');
const tls = require('tls');
const fs = require('fs');
const URLCtor = require('url').URL;
const pathUtils = require('./pathUtils');

const MAX_ERROR_BODY = 4096;

function CancelledError() {
  const err = new Error('Cancelled');
  err.name = 'CancelledError';
  err.cancelled = true;
  return err;
}

/* v1.21.1：抽出统一的 data 行收集逻辑，push 与 flush 共用。
 * 旧 flush 只看"剩余 buffer 是否以 data: 开头"，末尾事件如果前面带
 * event:/id: 行（SSE 规范允许），或没有 \n\n 收尾，就会被整条吞掉。 */
function collectSseData(block) {
  const parts = [];
  String(block).split('\n').forEach(function (line) {
    if (line.indexOf('data:') !== 0) { return; }
    let value = line.slice(5);
    if (value.charAt(0) === ' ') { value = value.slice(1); }
    parts.push(value);
  });
  return parts;
}

/* v1.24.1：CRLF 必须在"已拼接的 buffer"上归一化，不能逐 chunk 做。
 *
 * 旧代码在 push 里对单个 chunk 执行 replace(/\r\n/g, '\n')。当网关把 \r 与
 * \n 切进两个网络 chunk（切点落在 \r│\n），两边都不成对，替换不发生；拼回
 * buffer 后得到 '...}\n\r\ndata: ...'，两个 data 行之间隔着 '\r' 而不是空
 * 行，collectSseData 于是把两帧并成一个事件，JSON.parse 返回 null ——
 * 用户看到的就是"回答静默少了一段"。
 *
 * 修法：整段 buffer 归一化，并把末尾单个 \r 留在 buffer 里不处理，
 * 等下一块到来再判断它是否与开头的 \n 组成 CRLF。 */
function normalizeSseBreaks(text) {
  const s = String(text);
  if (s.indexOf('\r') === -1) { return s; }
  let out = '';
  for (let i = 0; i < s.length; i++) {
    const ch = s.charAt(i);
    if (ch !== '\r') { out += ch; continue; }
    if (i === s.length - 1) { out += ch; break; }  /* 挂起，留给下一块配对 */
    if (s.charAt(i + 1) === '\n') { i += 1; }
    out += '\n';                                   /* 裸 \r 也按换行处理 */
  }
  return out;
}

function createSseDecoder() {
  let buffer = '';
  return {
    push: function (chunk) {
      buffer = normalizeSseBreaks(buffer + String(chunk));
      const events = [];
      let idx = buffer.indexOf('\n\n');
      while (idx !== -1) {
        const block = buffer.slice(0, idx);
        buffer = buffer.slice(idx + 2);
        const parts = collectSseData(block);
        if (parts.length) { events.push(parts.join('\n')); }
        idx = buffer.indexOf('\n\n');
      }
      return events;
    },
    flush: function () {
      const parts = collectSseData(normalizeSseBreaks(buffer).trim());
      buffer = '';
      return parts.length ? [parts.join('\n')] : [];
    }
  };
}

/* v1.21.2：把网关返回的 assistant 正文归一化成扩展协议认识的"一行 JSON"。
 *
 * 本扩展的工具协议是让模型在正文里输出 {"tool":...,"args":...}。但 OpenAI
 * 兼容网关（内网 strata 等）有两种常见返回形态会让正文看起来是空的：
 *   ① 标准 function calling：正文 content 为空/null，调用放在 message.tool_calls；
 *   ② 多模态分段：content 是 [{type:'text',text:'...'},…] 数组，不是字符串。
 * 旧代码只认字符串正文，两种情况都当成"空回复"抛错 —— 用户看到的就是
 * "一调用工具就异常终止"。这里在读取层就把它们翻译成协议正文，下游
 * parseToolCalls 完全不用改。
 *
 * 同时带正文和 tool_calls 时：工具 JSON 附在正文后（有 call 主循环就不显示
 * 正文，不会污染界面），确保调用一定被解析到。 */
function messageToContent(message) {
  const msg = message || {};
  let text = '';
  const content = msg.content;
  if (typeof content === 'string') {
    text = content;
  } else if (Array.isArray(content)) {
    const parts = [];
    content.forEach(function (part) {
      if (typeof part === 'string') { parts.push(part); return; }
      if (part && typeof part.text === 'string') { parts.push(part.text); }
    });
    text = parts.join('\n');
  }

  const calls = Array.isArray(msg.tool_calls) ? msg.tool_calls : [];
  const jsonLines = [];
  calls.forEach(function (c) {
    if (!c || typeof c !== 'object') { return; }
    let name = '';
    let rawArgs = null;
    if (c.function && typeof c.function === 'object') {
      name = c.function.name;
      rawArgs = c.function.arguments;
    } else if (typeof c.name === 'string') {
      name = c.name;
      rawArgs = c.args;
    }
    if (typeof name !== 'string' || !name.trim()) { return; }
    let args = rawArgs;
    if (typeof args === 'string') {
      try { args = JSON.parse(args); } catch (e) { args = {}; }
    }
    if (!args || typeof args !== 'object' || Array.isArray(args)) { args = {}; }
    jsonLines.push(JSON.stringify({ tool: name.trim(), args: args }));
  });
  if (jsonLines.length) {
    text = (text ? text + '\n' : '') + jsonLines.join('\n');
  }
  return text;
}

/* Only real reasoning fields are surfaced. If the endpoint does not send one,
 * the UI shows nothing - we never fabricate a chain of thought. */
function extractReasoning(delta) {
  if (!delta || typeof delta !== 'object') { return ''; }
  const keys = ['reasoning_content', 'reasoning', 'thinking', 'thought'];
  for (let i = 0; i < keys.length; i++) {
    if (typeof delta[keys[i]] === 'string' && delta[keys[i]]) { return delta[keys[i]]; }
  }
  return '';
}

function safeParse(text) {
  try { return JSON.parse(text); } catch (e) { return null; }
}

function buildRequestOptions(params) {
  const config = params.config;
  const base = String(config.baseUrl || '').trim().replace(/\/+$/, '');
  if (!base) {
    throw new Error('未设置模型服务地址。本扩展不内置地址或端口，请先运行命令「设置服务地址 / 端口」，或在 win7Agent.baseUrl 填入完整地址（例如 http://主机:端口/v1）。');
  }
  const endpoint = new URLCtor(base + params.pathSuffix);
  const isHttps = endpoint.protocol === 'https:';
  if (!isHttps && endpoint.protocol !== 'http:') {
    throw new Error('Unsupported protocol: ' + endpoint.protocol + '. Use http:// for an intranet relay or https:// for a cloud API.');
  }
  const payload = params.payload || '';
  const headers = {
    'Content-Type': 'application/json',
    'Accept': params.stream ? 'text/event-stream' : 'application/json',
    'User-Agent': 'zsz-win7-vscode-aiagent/0.3'
  };
  // Local llama.cpp / Ollama / LM Studio servers usually ignore auth. Sending a
  // bogus "Bearer undefined" header confuses some of them, so omit it entirely.
  if (params.apiKey) {
    /* v1.15.4：兜底。保存时已经校验过，但旧版本存下的 key、或从 profile 里
     * 读出来的老数据可能带着非法字符——那会让 Node 在 setHeader 抛
     * ERR_INVALID_CHAR，调用方只能看到一句"网络问题"。这里先清洗，实在不行
     * 就抛一个人能看懂的错误，而不是让请求死在建连阶段。 */
    const bearer = 'Bearer ' + String(params.apiKey);
    if (!/^[\x20-\x7e]+$/.test(bearer)) {
      const err = new Error('API key contains characters that cannot be sent in an HTTP header ' +
        '(non-ASCII, such as Chinese punctuation, a full-width space, or a line break). ' +
        'Re-enter it with the "Set API Key" command - the key itself is probably fine, it was ' +
        'copied with invisible characters.');
      err.code = 'INVALID_API_KEY_CHARS';
      throw err;
    }
    headers['Authorization'] = bearer;
  }
  if (payload) { headers['Content-Length'] = Buffer.byteLength(payload); }

  const options = {
    protocol: endpoint.protocol,
    hostname: endpoint.hostname,
    port: endpoint.port || (isHttps ? 443 : 80),
    path: endpoint.pathname + endpoint.search,
    method: payload ? 'POST' : 'GET',
    headers: headers,
    timeout: params.timeoutMs || 1000000,
    agent: false
  };

  if (isHttps && config.extraCaFile) {
    const extra = fs.readFileSync(config.extraCaFile, 'utf8');
    // Keep Node's built-in roots, then append the corporate/self-signed CA.
    options.ca = tls.rootCertificates.concat([extra]);
  }
  return { options: options, isHttps: isHttps, payload: payload };
}

function openTunnel(proxyUrl, hostname, port) {
  return new Promise(function (resolve, reject) {
    let proxy;
    try { proxy = new URLCtor(proxyUrl); } catch (e) {
      reject(new Error('Invalid http.proxy setting: ' + proxyUrl));
      return;
    }
    const headers = { Host: hostname + ':' + port };
    if (proxy.username) {
      const user = decodeURIComponent(proxy.username);
      const pass = decodeURIComponent(proxy.password || '');
      headers['Proxy-Authorization'] = 'Basic ' + Buffer.from(user + ':' + pass).toString('base64');
    }
    const req = http.request({
      hostname: proxy.hostname,
      port: proxy.port || 80,
      method: 'CONNECT',
      path: hostname + ':' + port,
      headers: headers,
      timeout: 10000
    });
    req.on('connect', function (res, socket) {
      if (res.statusCode !== 200) {
        socket.destroy();
        reject(new Error('Proxy CONNECT failed with HTTP ' + res.statusCode));
        return;
      }
      resolve(socket);
    });
    req.on('timeout', function () { req.destroy(new Error('ETIMEDOUT: proxy CONNECT timed out')); });
    req.on('error', reject);
    req.end();
  });
}

function createTunnelAgent(proxyUrl, fallbackHost, fallbackPort) {
  const agent = new https.Agent({ keepAlive: false });
  agent.createConnection = function (opts, callback) {
    const host = opts.host || fallbackHost;
    const port = opts.port || fallbackPort;
    openTunnel(proxyUrl, host, port).then(function (socket) {
      const secure = tls.connect({
        socket: socket,
        servername: opts.servername || host,
        ca: opts.ca
      });
      secure.once('secureConnect', function () { callback(null, secure); });
      secure.once('error', function (err) { callback(err); });
    }).catch(function (err) { callback(err); });
  };
  return agent;
}

function makeHttpError(status, body) {
  const err = new Error('HTTP ' + status + ': ' + pathUtils.truncate(body, 300));
  err.status = status;
  err.body = body;
  return err;
}

function classifyError(err, config) {
  if (!err) { return 'Unknown error'; }
  if (err.cancelled || err.name === 'CancelledError') { return 'Cancelled.'; }
  const code = String(err.code || '');
  const msg = String(err.message || err);
  const combined = code + ' ' + msg;
  const local = config && config.localEndpoint;

  if (/CERT_HAS_EXPIRED|UNABLE_TO_VERIFY_LEAF_SIGNATURE|DEPTH_ZERO_SELF_SIGNED_CERT|SELF_SIGNED_CERT_IN_CHAIN|ERR_TLS_CERT_ALTNAME_INVALID/i.test(combined)) {
    return 'TLS certificate validation failed (' + (code || 'certificate') + '). Node uses its own root CA store, not the Windows one. For a corporate MITM proxy or a self-signed intranet relay, put the root CA PEM in win7Agent.extraCaFile. Do NOT disable certificate verification.';
  }
  if (/ERR_SSL|EPROTO|Ciphers|wrong version number/i.test(combined)) {
    return 'TLS handshake failed: ' + msg + '. Check that the endpoint supports TLS 1.2+ and that a transparent proxy is not downgrading the connection.';
  }
  /* v1.15.4：key 里混了非 ASCII 字符时 Node 会抛 ERR_INVALID_CHAR，
   * 以前落到最后的通用分支，提示"跑一下诊断"，完全误导。 */
  if (/ERR_INVALID_CHAR|INVALID_API_KEY_CHARS|Invalid character in header content/i.test(combined)) {
    return 'API key 里有 HTTP 请求头发不了的字符（中文标点、全角空格、换行或零宽字符等），' +
      '请求还没发出去就被拒了——这不是网络问题，也不是服务地址问题。' +
      '请用 "Set API Key" 重新粘贴一次，只保留 sk- 开头的纯 ASCII 部分；本地模型服务可以直接留空。';
  }
  if (err.status === 401 || err.status === 403) {
    return 'Authentication failed (HTTP ' + err.status + '). ' + (local ? 'Local model servers usually need no key - either remove the stored key or check the server\'s auth setting.' : 'Check the API key with the "Set API Key" command.') + ' ' + pathUtils.truncate(err.body || '', 160);
  }
  if (err.status === 404) {
    return 'Endpoint not found (HTTP 404). Check win7Agent.baseUrl - most servers need a /v1 suffix and the model name must match the server alias.';
  }
  if (err.status === 429) {
    return 'Rate limited (HTTP 429). Wait and retry, or check your quota.';
  }
  if (err.status >= 500) {
    return 'Upstream server error (HTTP ' + err.status + '). ' + pathUtils.truncate(err.body || '', 160);
  }
  if (/ETIMEDOUT|ESOCKETTIMEDOUT|ECONNRESET|ECONNREFUSED|ENOTFOUND|EAI_AGAIN|EHOSTUNREACH|ENETUNREACH|socket hang up|Proxy CONNECT/i.test(combined)) {
    if (local && /ECONNREFUSED|ENOTFOUND|EHOSTUNREACH|ETIMEDOUT|ESOCKETTIMEDOUT|socket hang up/i.test(combined)) {
      return 'Cannot reach the local model server (' + msg + '). Check that llama-server / Ollama / LM Studio is running, that win7Agent.baseUrl uses the right host and port, and that the GGUF has finished loading. The default timeout is 1000 s - the progress bar shows elapsed time while waiting.';
    }
    return 'Network problem: ' + msg + '. If this machine needs an outbound proxy, set VS Code\'s http.proxy setting (https://user:pass@host:port).';
  }
  if (err.status) {
    return 'HTTP ' + err.status + ': ' + pathUtils.truncate(err.body || msg, 200);
  }
  return msg + ' (run the "Diagnose Connection" command for details)';
}

function performRequest(params) {
  const built = buildRequestOptions(params);
  const options = built.options;
  const transport = built.isHttps ? https : http;

  if (built.isHttps && params.config.proxy) {
    options.agent = createTunnelAgent(params.config.proxy, options.hostname, options.port);
  }

  return new Promise(function (resolve, reject) {
    let cancelSub = null;
    let settled = false;
    let wallTimer = null;
    function finish(err, value) {
      if (settled) { return; }
      settled = true;
      if (wallTimer) { clearTimeout(wallTimer); wallTimer = null; }
      if (cancelSub && typeof cancelSub.dispose === 'function') { cancelSub.dispose(); }
      if (err) { reject(err); } else { resolve(value); }
    }

    let req;
    try {
      req = transport.request(options, function (res) {
        const status = res.statusCode || 0;
        const isSse = /text\/event-stream/i.test(String(res.headers['content-type'] || ''));
        res.setEncoding('utf8');

        if (status < 200 || status >= 300) {
          let body = '';
          res.on('data', function (chunk) {
            if (body.length < MAX_ERROR_BODY) { body += chunk; }
          });
          res.on('end', function () { finish(makeHttpError(status, body)); });
          return;
        }

        if (isSse && params.onChunk) {
          const decoder = createSseDecoder();
          res.on('data', function (chunk) {
            decoder.push(chunk).forEach(params.onChunk);
          });
          res.on('end', function () {
            decoder.flush().forEach(params.onChunk);
            finish(null, { status: status, stream: true, text: '' });
          });
          return;
        }

        let text = '';
        res.on('data', function (chunk) { text += chunk; });
        res.on('end', function () { finish(null, { status: status, stream: false, text: text }); });
      });
    } catch (e) {
      finish(e);
      return;
    }

    // options.timeout in Node is an INACTIVITY timeout. A slow-but-alive stream
    // would never hit it, so add a hard wall-clock deadline as well.
    if (options.timeout > 0 && options.timeout < 2147483647) {
      wallTimer = setTimeout(function () {
        req.destroy(new Error('ETIMEDOUT: total request time exceeded ' + options.timeout + ' ms'));
      }, options.timeout);
    }
    req.on('timeout', function () {
      req.destroy(new Error('ETIMEDOUT: no data for ' + options.timeout + ' ms'));
    });
    req.on('error', function (err) { finish(err); });

    if (params.token) {
      if (params.token.isCancellationRequested) {
        req.destroy(CancelledError());
        return;
      }
      if (typeof params.token.onCancellationRequested === 'function') {
        cancelSub = params.token.onCancellationRequested(function () {
          req.destroy(CancelledError());
        });
      }
    }

    if (built.payload) { req.write(built.payload); }
    req.end();
  });
}

/* Transient failures only. ETIMEDOUT is deliberately NOT retried: the wall
 * clock is set to the user's chat timeout (1000 s by default), so retrying
 * would make a dead server hang the run twice as long. Nothing is retried once
 * text has been shown, otherwise the user would see the same words twice. */
const RETRY_DELAYS = [1000, 3000];

function isRetryableError(err) {
  if (!err || err.cancelled || err.name === 'CancelledError') { return false; }
  const status = Number(err.status || 0);
  if (status === 429) { return true; }
  if (status >= 500 && status <= 599) { return true; }
  if (!status) {
    const text = String(err.code || '') + ' ' + String(err.message || '');
    return /ECONNRESET|EPIPE|ECONNABORTED|EAI_AGAIN|socket hang up/i.test(text);
  }
  return false;
}

function sleep(ms) { return new Promise(function (resolve) { setTimeout(resolve, ms); }); }

function shortReason(err) {
  if (err && err.status) { return 'HTTP ' + err.status; }
  if (err && err.code) { return String(err.code); }
  return '连接中断';
}

async function chatCompletion(params) {
  const config = params.config;
  const apiKey = params.apiKey;
  const stream = Boolean(params.stream);
  const onDelta = typeof params.onDelta === 'function' ? params.onDelta : function () {};
  const onThought = typeof params.onThought === 'function' ? params.onThought : function () {};
  const onRetry = typeof params.onRetry === 'function' ? params.onRetry : function () {};

  const body = {
    model: config.model,
    messages: params.messages,
    stream: stream
  };
  if (params.maxTokens) { body.max_tokens = params.maxTokens; }

  for (let attempt = 0; ; attempt++) {
    const full = { text: '', thinking: '', emitted: false };
    try {
      const result = await performRequest({
        config: config,
        apiKey: apiKey,
        pathSuffix: '/chat/completions',
        payload: JSON.stringify(body),
        stream: stream,
        timeoutMs: params.timeoutMs || config.timeoutMs,
        token: params.token,
        onChunk: function (data) {
          if (data === '[DONE]') { return; }
          const json = safeParse(data);
          if (!json || !json.choices || !json.choices.length) { return; }
          const choice = json.choices[0];
          const delta = choice.delta || choice.message || {};
          const piece = typeof delta.content === 'string' ? delta.content : '';
          if (piece) { full.text += piece; full.emitted = true; onDelta(piece); }
          /* 流式帧里也可能直接带 tool_calls（网关把整条调用塞在最后一帧）。 */
          if (Array.isArray(delta.tool_calls) && delta.tool_calls.length) {
            const line = messageToContent({ tool_calls: delta.tool_calls });
            if (line) { full.text += (full.text ? '\n' : '') + line; full.emitted = true; }
          }
          const thought = extractReasoning(delta);
          if (thought) { full.thinking += thought; full.emitted = true; onThought(thought); }
        }
      });

      if (!result.stream) {
        const json = safeParse(result.text);
        let text = '';
        if (json && json.choices && json.choices.length) {
          const msg = json.choices[0].message || {};
          text = messageToContent(msg);
          const thought = extractReasoning(msg);
          if (thought) { full.thinking += thought; onThought(thought); }
        }
        if (!text && !full.thinking) {
          if (params.allowEmpty) { return { content: '', thinking: '', streamed: false }; }
          throw new Error('Empty or unrecognized response from /chat/completions. Raw: ' + pathUtils.truncate(result.text, 300));
        }
        full.text = text;
        if (text) { onDelta(text); }
      }
      return { content: full.text, thinking: full.thinking, streamed: result.stream };
    } catch (e) {
      const delay = RETRY_DELAYS[attempt];
      const cancelled = params.token && params.token.isCancellationRequested;
      if (delay === undefined || cancelled || !isRetryableError(e) || full.emitted) { throw e; }
      onRetry(shortReason(e) + '，' + Math.round(delay / 1000) + ' 秒后自动重试（第 ' +
        (attempt + 1) + ' / ' + RETRY_DELAYS.length + ' 次）');
      await sleep(delay);
    }
  }
}

async function checkConnection(params) {
  try {
    // Diagnostics deliberately use a short timeout, independent of the
    // (very long) chat timeout, so a dead endpoint fails fast.
    const res = await chatCompletion({
      config: params.config,
      apiKey: params.apiKey,
      messages: [{ role: 'user', content: 'ping' }],
      stream: false,
      maxTokens: 1,
      allowEmpty: true,
      timeoutMs: params.timeoutMs || 15000,
      onDelta: function () {},
      onThought: function () {}
    });
    return { ok: true, detail: 'HTTP OK, model ' + params.config.model + ' accepted the request (' + res.content.length + ' chars returned).' };
  } catch (e) {
    return { ok: false, detail: classifyError(e, params.config) };
  }
}

function isLocalEndpoint(baseUrl) {
  try {
    const u = new URLCtor(String(baseUrl || ''));
    const h = u.hostname.toLowerCase();
    if (h === 'localhost' || h === '127.0.0.1' || h === '::1' || h === '[::1]' || h === '0.0.0.0') { return true; }
    if (/^10\./.test(h) || /^192\.168\./.test(h)) { return true; }
    if (/^172\.(1[6-9]|2[0-9]|3[01])\./.test(h)) { return true; }
    if (/\.local$/i.test(h) || /\.internal$/i.test(h)) { return true; }
    return false;
  } catch (e) {
    return false;
  }
}

module.exports = {
  createSseDecoder,
  buildRequestOptions,
  isLocalEndpoint,
  classifyError,
  extractReasoning,
  messageToContent,
  chatCompletion,
  checkConnection,
  CancelledError
};
