'use strict';
/*
 * 按当前 package.json 版本刷新 README 顶部的纯文本徽章（v1.22.1）。
 *
 * 为什么不用图片：v1.22.0 曾把徽章内置为 media/badge-*.png，VSIX 里文件
 * 齐全，但 VS Code 1.70.2 的扩展详情页渲染 README 时不从扩展本地目录
 * 解析相对路径图片，内网又连不上 gallery/CDN —— 图必裂，只剩 alt 文字。
 * 纯文本徽章零网络、零资源依赖，任何 markdown 渲染器都能显示。
 *
 * 本脚本完全离线：只把徽章行里的版本号改成 package.json 的版本，
 * 不动正文里其它版本号（那些要么由脚本另行维护，要么是历史沿革）。
 */
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const README = path.join(ROOT, 'README.md');
const version = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')).version;

const text = fs.readFileSync(README, 'utf8');

/* 只匹配徽章行开头的 `Version x.y.z`，替换其中版本号；m 标志锚定行首，
 * 避免误伤正文里出现的版本号。 */
const badgeLine = /^`Version \d+\.\d+\.\d+`/m;
if (!badgeLine.test(text)) {
  console.error('FAIL: README badge line not found (expected a line starting with `Version x.y.z`)');
  process.exitCode = 1;
} else {
  const updated = text.replace(
    /^(`Version )\d+\.\d+\.\d+(`)/m,
    function (_all, head, tail) { return head + version + tail; }
  );
  /* 已是目标版本时替换前后相同，属正常幂等，不算失败。 */
  if (updated !== text) { fs.writeFileSync(README, updated); }
  console.log('OK   README text badge version -> ' + version);
}
