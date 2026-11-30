'use strict';
/* 逐条验证 README 里的徽章链接：必须是 image/png 且字节头是 PNG。 */
const fs = require('fs');
const path = require('path');
const https = require('https');

const ROOT = path.resolve(__dirname, '..');
const readme = fs.readFileSync(path.join(ROOT, 'README.md'), 'utf8');
const urls = [...readme.matchAll(/https:\/\/img\.shields\.io\/badge\/[^)\s]+/g)].map((m) => m[0]);

function fetchOnce(url, depth) {
  depth = depth || 0;
  return new Promise((resolve) => {
    const req = https.get(url, { headers: { 'User-Agent': 'curl/7.0' } }, (r) => {
      const loc = r.headers.location;
      if (r.statusCode >= 300 && r.statusCode < 400 && loc && depth < 5) {
        r.resume();
        resolve(fetchOnce(/^https?:/.test(loc) ? loc : new URL(loc, url).toString(), depth + 1));
        return;
      }
      const chunks = [];
      r.on('data', (c) => chunks.push(c));
      r.on('end', () => {
        const buf = Buffer.concat(chunks);
        resolve({
          status: r.statusCode,
          type: r.headers['content-type'],
          size: buf.length,
          png: buf.slice(0, 8).toString('hex') === '89504e470d0a1a0a'
        });
      });
    });
    req.on('error', (e) => resolve({ err: e.message }));
    req.setTimeout(20000, () => { req.destroy(new Error('timeout')); });
  });
}

(async () => {
  let bad = 0;
  for (const u of urls) {
    const r = await fetchOnce(u);
    const ok = r.status === 200 && r.png;
    if (!ok) { bad += 1; }
    console.log((ok ? 'OK  ' : 'BAD ') + (r.type || r.err || '') + ' ' + (r.size || 0) + 'B  ' + u.replace('https://img.shields.io/badge/', ''));
  }
  console.log('\n' + (urls.length - bad) + '/' + urls.length + ' badges are real PNG');
  if (bad) { process.exitCode = 1; }
})();
