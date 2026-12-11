'use strict';
/*
 * 离线校验 README 徽章（v1.22.1）：
 *   1. 顶部徽章必须是纯文本 `Version x.y.z` · `License ...` · `Platform ...`；
 *   2. 徽章里的版本号与 package.json 一致 —— 防止改了版本忘记刷新；
 *   3. README 里不允许再出现任何图片徽章（远程 shields.io 也好，本地
 *      media/badge-*.png 也好）—— VS Code 1.70.2 详情页都加载不到，必破图。
 * 全程不发网络请求，联网机与内网机都能跑。
 */
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const readme = fs.readFileSync(path.join(ROOT, 'README.md'), 'utf8');
const version = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')).version;

let bad = 0;
function fail(msg) { bad += 1; console.error('BAD  ' + msg); }
function ok(msg) { console.log('OK   ' + msg); }

/* 徽章行锚定行首：`Version x.y.z` · `License MIT` · `Platform ...` */
const badge = readme.match(/^(`Version )(\d+\.\d+\.\d+)(`\s*·\s*`License)/m);
if (!badge) {
  fail('README top badge line is missing or not plain text');
} else if (badge[2] !== version) {
  fail('badge version mismatch: text says ' + badge[2] + ', package.json is ' + version + ' (run npm run badges:refresh)');
} else {
  ok('README text badge version matches package.json (' + version + ')');
}

/* 只拦「作为图片显示」的徽章：远程 shields.io 与本地 media/badge-*.png。
 * 正文里解释历史时提到这些词是允许的，不该误报。 */
const imgBadge = readme.match(/!\[[^\]]*\]\(\s*(?:https?:\/\/[^)]*img\.shields\.io|(?:media\/)?badge-[^)]+\.png)[^)]*\)/g);
if (imgBadge) {
  fail('README still displays ' + imgBadge.length + ' image badge(s) (VS Code 1.70.2 detail page cannot load them): ' + imgBadge.join(' '));
} else {
  ok('README displays no image badges (plain text only)');
}

/* 清理检查：旧徽章素材不该继续留在仓库里。 */
['media/badge-version.png', 'media/badge-license.png', 'media/badge-platform.png', 'media/badge-version.txt'].forEach(function (rel) {
  if (fs.existsSync(path.join(ROOT, rel))) { fail('obsolete badge asset still present: ' + rel); }
});
if (!bad) { ok('no obsolete badge PNG / sentinel files'); }

console.log('\n' + (bad ? bad + ' badge problem(s)' : 'all badges OK (offline, plain text)'));
if (bad) { process.exitCode = 1; }
