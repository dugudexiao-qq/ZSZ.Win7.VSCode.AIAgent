'use strict';
/*
 * 离线校验 README 徽章（v1.22.0）：
 *   1. README 里不允许再出现远程 shields.io 图片 —— 内网 Win7 连不上，必破图；
 *   2. 三枚徽章都指向本地 media/badge-*.png；
 *   3. 本地文件是真 PNG（Win7/Chromium 98 渲染 SVG 会崩坏）；
 *   4. badge-version.txt 与 package.json 版本一致 —— 防止改了版本忘记刷新图。
 * 全程不发网络请求，联网机与内网机都能跑。
 */
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const readme = fs.readFileSync(path.join(ROOT, 'README.md'), 'utf8');
const version = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')).version;
const PNG_MAGIC = '89504e470d0a1a0a';

let bad = 0;
function fail(msg) { bad += 1; console.error('BAD  ' + msg); }
function ok(msg) { console.log('OK   ' + msg); }

/* 只拦「作为图片显示」的远程 URL（![...](https://...)）；正文里解释历史
 * 时提到 shields.io 这个词是允许的，不该误报。 */
const remoteImg = [...readme.matchAll(/!\[[^\]]*\]\(\s*https?:\/\/[^)]*img\.shields\.io[^)]*\)/g)];
if (remoteImg.length) {
  fail('README still displays ' + remoteImg.length + ' remote badge image(s) (intranet Win7 cannot load them)');
} else {
  ok('README displays no remote badge images');
}

const refs = [...readme.matchAll(/!\[[^\]]*\]\((media\/badge-[^)]+\.png)\)/g)].map(function (m) { return m[1]; });
const expected = ['media/badge-version.png', 'media/badge-license.png', 'media/badge-platform.png'];
expected.forEach(function (rel) {
  if (refs.indexOf(rel) === -1) { fail('README is missing badge ' + rel); return; }
  const full = path.join(ROOT, rel);
  if (!fs.existsSync(full)) { fail('badge file missing: ' + rel); return; }
  const magic = fs.readFileSync(full).slice(0, 8).toString('hex');
  if (magic !== PNG_MAGIC) { fail('badge is not a real PNG: ' + rel + ' (' + magic + ')'); return; }
  ok(rel + ' is a real local PNG');
});

const sentinel = path.join(ROOT, 'media', 'badge-version.txt');
if (!fs.existsSync(sentinel)) {
  fail('badge-version.txt sentinel missing');
} else {
  const recorded = fs.readFileSync(sentinel, 'utf8').trim();
  if (recorded !== version) {
    fail('badge version mismatch: image says ' + recorded + ', package.json is ' + version + ' (run npm run badges:refresh)');
  } else {
    ok('badge version matches package.json (' + version + ')');
  }
}

console.log('\n' + (bad ? bad + ' badge problem(s)' : 'all badges OK (offline)'));
if (bad) { process.exitCode = 1; }
