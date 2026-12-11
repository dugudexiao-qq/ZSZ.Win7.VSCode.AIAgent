'use strict';
/*
 * 按当前 package.json 版本重新生成 README 徽章的本地 PNG（v1.22.0）。
 *
 * 为什么本地化：README 原来用 img.shields.io 远程图片。内网 Win7 机器连不上
 * 外网，徽章永远是破图；把 SVG 换成 .png 只解决了"能连上时 SVG 渲染崩坏"，
 * 解决不了"根本连不上"。本地 PNG 同时覆盖三种场景：
 *   · VSIX 详情页 —— README 在扩展根，media/ 也打进包，相对路径成立；
 *   · GitHub / GitCode 网页 —— 相对仓库根；
 *   · 内网离线 —— 完全不依赖网络。
 *
 * 需要外网（仅发版 / 手动维护时在联网机上运行）。下载失败保留旧文件，
 * 不破坏已有徽章；同时写 badge-version.txt 记录图片里的版本号，供离线
 * 审计核对，防止改了版本却忘记刷新图片。
 */
const fs = require('fs');
const path = require('path');
const https = require('https');

const ROOT = path.resolve(__dirname, '..');
const MEDIA = path.join(ROOT, 'media');
const VERSION = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')).version;

const BADGES = [
  { file: 'badge-version.png', spec: 'version-' + VERSION + '-blue' },
  { file: 'badge-license.png', spec: 'license-MIT-green' },
  { file: 'badge-platform.png', spec: 'platform-Windows%207%20SP1%20%2B%20VS%20Code%201.70.2-lightgrey' }
];

const PNG_MAGIC = '89504e470d0a1a0a';

function download(url, depth) {
  depth = depth || 0;
  return new Promise(function (resolve, reject) {
    const req = https.get(url, { headers: { 'User-Agent': 'curl/7.0' } }, function (r) {
      const loc = r.headers.location;
      if (r.statusCode >= 300 && r.statusCode < 400 && loc && depth < 5) {
        r.resume();
        resolve(download(/^https?:/.test(loc) ? loc : new URL(loc, url).toString(), depth + 1));
        return;
      }
      const chunks = [];
      r.on('data', function (c) { chunks.push(c); });
      r.on('end', function () {
        const buf = Buffer.concat(chunks);
        if (r.statusCode !== 200 || buf.slice(0, 8).toString('hex') !== PNG_MAGIC) {
          reject(new Error('bad response: ' + r.statusCode + ' ' + (r.headers['content-type'] || '')));
          return;
        }
        resolve(buf);
      });
    });
    req.on('error', reject);
    req.setTimeout(20000, function () { req.destroy(new Error('timeout')); });
  });
}

(async function () {
  let failed = 0;
  let versionRefreshed = false;
  for (const badge of BADGES) {
    const url = 'https://img.shields.io/badge/' + badge.spec + '.png';
    try {
      const buf = await download(url);
      fs.writeFileSync(path.join(MEDIA, badge.file), buf);
      if (badge.file === 'badge-version.png') { versionRefreshed = true; }
      console.log('OK   ' + badge.file + '  ' + buf.length + 'B');
    } catch (e) {
      failed += 1;
      console.error('FAIL ' + badge.file + ': ' + e.message + ' (kept existing file)');
    }
  }
  /* 只有版本徽章本次真的刷新成功才更新哨兵；否则保留旧哨兵，
   * 绝不出现"图里是旧版本、哨兵却报新版本"这种掩盖问题的状态。 */
  if (versionRefreshed) {
    fs.writeFileSync(path.join(MEDIA, 'badge-version.txt'), VERSION + '\n');
    console.log('badge version sentinel -> ' + VERSION);
  } else {
    console.error('version sentinel NOT updated (version badge download failed)');
  }
  if (failed) { process.exitCode = 1; }
})();
