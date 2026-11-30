'use strict';
/*
 * 把 README 顶部徽章从 SVG 换成 PNG（v1.15.5）。
 *
 * 为什么：Win7 上的 VS Code 1.70.2（Electron 17，Chromium 98）与旧 Edge/IE
 * 模式下，<img> 指向 image/svg+xml 的远程图片经常渲染成破图——文字（alt）
 * 还在、图像本体空着。位图没有这个问题。
 *
 * shields.io 上的正确写法是在【路径末尾】加 .png：
 *   https://img.shields.io/badge/version-1.0.0-blue.png      -> image/png
 * 注意 ?format=png 是无效的（实测仍返回 SVG），第一版就是踩了这个坑。
 */
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const file = path.join(ROOT, 'README.md');
let text = fs.readFileSync(file, 'utf8');

/* 先清掉上一轮误加的 ?format=png */
text = text.split('?format=png').join('');

/* badge/<spec> 后面直接跟 .png；已经带后缀的不重复加。 */
text = text.replace(/https:\/\/img\.shields\.io\/badge\/([A-Za-z0-9_\-%.,+]+)(?=[)\s])/g, function (all, spec) {
  if (/\.png$/i.test(spec)) { return all; }
  return 'https://img.shields.io/badge/' + spec + '.png';
});

fs.writeFileSync(file, text);
const total = (text.match(/img\.shields\.io\/badge\//g) || []).length;
const png = (text.match(/img\.shields\.io\/badge\/[^)\s]+\.png/g) || []).length;
console.log('shields.io badges: ' + total + ', as .png: ' + png);
if (total !== png) {
  console.error('WARNING: some badges are not .png yet');
  process.exitCode = 1;
}
