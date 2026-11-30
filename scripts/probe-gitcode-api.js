'use strict';
/*
 * 探测 GitCode 的 Release API（v1.15.6 排查用）。
 *
 * GitCode 是 Gitea/自研混合的接口风格，公开文档不完整。这里只做只读探测：
 *   - /api/v5/repos/{owner}/{repo}/releases          列表
 *   - /api/v1/repos/{owner}/{repo}/releases          Gitea 风格
 * 不写任何东西，只打印状态码与结构，避免瞎猜把仓库写坏。
 */
const https = require('https');

const OWNER = 'dugudexiao';
const REPO = 'zsz.Win7.AIAgent';

function getJson(url, token) {
  return new Promise((resolve) => {
    const headers = { 'User-Agent': 'win7-agent', Accept: 'application/json' };
    if (token) { headers.Authorization = 'token ' + token; }
    const req = https.get(url, { headers }, (r) => {
      const chunks = [];
      r.on('data', (c) => chunks.push(c));
      r.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let parsed = null;
        try { parsed = JSON.parse(text); } catch (e) { parsed = null; }
        resolve({ status: r.statusCode, type: r.headers['content-type'], body: parsed, raw: text.slice(0, 160) });
      });
    });
    req.on('error', (e) => resolve({ status: 0, err: e.message }));
    req.setTimeout(12000, () => { req.destroy(new Error('timeout')); });
  });
}

(async () => {
  const token = process.env.GITCODE_TOKEN || '';
  const urls = [
    'https://gitcode.com/api/v5/repos/' + OWNER + '/' + REPO + '/releases',
    'https://api.gitcode.com/api/v5/repos/' + OWNER + '/' + REPO + '/releases',
    'https://gitcode.com/api/v5/repos/' + OWNER + '/' + REPO + '/tags'
  ];
  for (const u of urls) {
    const r = await getJson(u, token);
    const host = u.replace('https://', '').split('/')[0];
    const path = u.replace('https://' + host, '');
    console.log('\n' + host + path);
    console.log('  status: ' + r.status + (r.type ? '  ' + r.type : '') + (r.err ? '  err=' + r.err : ''));
    if (Array.isArray(r.body)) {
      console.log('  数组长度: ' + r.body.length);
      if (r.body.length) {
        const first = r.body[0] || {};
        console.log('  首项字段: ' + Object.keys(first).slice(0, 10).join(', '));
        console.log('  首项: ' + JSON.stringify(first).slice(0, 200));
      }
    } else if (r.body && typeof r.body === 'object') {
      console.log('  对象字段: ' + Object.keys(r.body).slice(0, 10).join(', '));
      console.log('  内容: ' + JSON.stringify(r.body).slice(0, 200));
    } else {
      console.log('  原文: ' + r.raw);
    }
  }
})();
