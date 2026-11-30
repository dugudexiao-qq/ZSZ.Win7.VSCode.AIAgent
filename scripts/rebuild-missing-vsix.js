'use strict';
/*
 * 从历史 tag 重新打包缺失的 vsix（v1.15.6）。
 *
 * 1.14.1 ~ 1.15.4 这 7 个版本的安装包当初打完就删了，但源码都在 git 里。
 * 做法：git archive 导出该 tag → 解到临时目录 → 跑它自带的 pack-vsix.js。
 *
 * Windows 上的坑：系统 tar（bsdtar）会把 "C:" 当成远程主机名（必须
 * --force-local），加了这个之后又对绝对路径挑剔。所以改成：
 * git 自己把 tar 写进临时目录，tar 只解相对文件名（cwd 已在临时目录）。
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const DIST = path.join(ROOT, 'dist');
const VERSIONS = ['1.14.1', '1.14.2', '1.15.0', '1.15.1', '1.15.2', '1.15.3', '1.15.4'];
const dry = process.argv.includes('--dry-run');

function git(args, opts) {
  return execFileSync('git', args, Object.assign({ cwd: ROOT, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 }, opts || {}));
}

for (const v of VERSIONS) {
  const tag = 'v' + v;
  const outName = 'zsz-win7-vscode-aiagent-' + v + '.vsix';
  const target = path.join(DIST, outName);
  if (fs.existsSync(target)) {
    console.log(v.padEnd(8) + '已存在，跳过');
    continue;
  }
  try {
    git(['rev-parse', '--verify', '--quiet', tag + '^{commit}']);
  } catch (e) {
    console.log(v.padEnd(8) + '缺少 tag，跳过');
    continue;
  }
  if (dry) {
    console.log(v.padEnd(8) + '将从 ' + tag + ' 重新打包 -> ' + outName);
    continue;
  }

  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'rb-'));
  try {
    git(['archive', '--format=tar', '--output=' + path.join(work, 'src.tar'), tag]);
    execFileSync('tar', ['--force-local', '-xf', 'src.tar'], {
      cwd: work, stdio: ['ignore', 'pipe', 'pipe'], timeout: 120000
    });
    fs.unlinkSync(path.join(work, 'src.tar'));

    const built = path.join(work, outName);
    execFileSync(process.execPath, [path.join(work, 'scripts', 'pack-vsix.js')], {
      cwd: work, encoding: 'utf8', timeout: 240000, stdio: ['ignore', 'pipe', 'pipe']
    });
    if (!fs.existsSync(built)) { throw new Error('打包完成但没有产物 ' + outName); }
    fs.copyFileSync(built, target);
    console.log(v.padEnd(8) + '已重建 ' + (fs.statSync(target).size / 1024).toFixed(0) + ' KB');
  } catch (e) {
    const msg = String((e.stdout || '') + (e.stderr || '') + (e.message || '')).trim().split('\n').slice(-1)[0];
    console.log(v.padEnd(8) + '失败：' + msg);
  } finally {
    fs.rmSync(work, { recursive: true, force: true });
  }
}
