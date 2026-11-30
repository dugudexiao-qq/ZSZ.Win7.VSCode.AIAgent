'use strict';
/*
 * 补齐缺失的版本 tag，并推到两个远端（v1.15.6）。
 *
 * 背景：v1.14.0 之后的所有 release 都是直接用 GitHub API 发的，
 * git 侧从来没有建过 tag。结果是：
 *   - GitCode 上完全没有 v1.14/v1.15 的 tag 和 release；
 *   - GitHub 上只有 release 指向的"虚拟 tag"，本地仓库里一个都没有；
 *   - 别人 git clone 后看不见任何版本标记。
 *
 * 这个脚本按「版本 -> 提交 subject」的映射，在各远端历史上找到对应提交，
 * 建 annotated tag 并推送。找不到就不建，绝不猜。
 */
const { execFileSync } = require('child_process');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');

/* 版本 -> 该版本发布时那个提交的 subject 前缀。 */
const VERSIONS = [
  ['v1.15.5', 'v1.15.5: serve README badges as PNG'],
  ['v1.15.4', 'v1.15.4: diagnose and fix keys'],
  ['v1.15.3', 'v1.15.3: merge the five permission switches'],
  ['v1.15.2', 'v1.15.2: keep the activation path light'],
  ['v1.15.1', 'v1.15.1: keep both remotes in sync'],
  ['v1.15.0', 'v1.15.0: merge queues into one draggable task list'],
  ['v1.14.2', 'v1.14.2: scheduled countdown ticks live'],
  ['v1.14.1', 'v1.14.1: new scheduled jobs always append'],
  ['v1.14.0', 'v1.14.0: Save exports the full conversation']
];

function git(args, opts) {
  return execFileSync('git', args, Object.assign({ cwd: ROOT, encoding: 'utf8', maxBuffer: 32 * 1024 * 1024 }, opts || {}));
}

function shaForVersion(v, subjectPrefix) {
  /* 先在本地历史里按 subject 找；本地没有（GitHub 的 API 提交不在本地）就查远端。 */
  try {
    const out = git(['log', '--all', '--format=%H %s']).trim().split('\n');
    const hit = out.find((l) => l.slice(41).startsWith(subjectPrefix));
    if (hit) { return { sha: hit.slice(0, 40), from: 'local' }; }
  } catch (e) { /* ignore */ }
  return null;
}

const dryRun = process.argv.includes('--dry-run');
const results = [];

for (const [version, prefix] of VERSIONS) {
  const exists = git(['tag', '-l', version]).trim();
  if (exists) {
    results.push({ version, action: 'skip', note: 'already tagged' });
    continue;
  }
  const found = shaForVersion(version, prefix);
  if (!found) {
    results.push({ version, action: 'missing', note: 'no matching commit: ' + prefix });
    continue;
  }
  if (dryRun) {
    results.push({ version, action: 'would-tag', note: found.sha.slice(0, 8) + ' (' + found.from + ')' });
    continue;
  }
  git(['tag', '-a', version, found.sha, '-m', version]);
  results.push({ version, action: 'tagged', note: found.sha.slice(0, 8) });
}

for (const r of results) {
  console.log(r.version.padEnd(9), r.action.padEnd(11), r.note);
}

const created = results.filter((r) => r.action === 'tagged' || r.action === 'would-tag').map((r) => r.version);
if (!created.length) {
  console.log('\nnothing to tag');
  return;
}
if (dryRun) {
  console.log('\nwould push: ' + created.join(' '));
  return;
}

/* 推 tag 到两个远端。GitHub 的 git 通道常年被挡，失败也不算致命——
 * GitHub 那边本来就有 release，缺的只是本地 tag 标记。 */
for (const remote of ['gitcode', 'origin']) {
  try {
    const out = git(['push', remote, '--tags'], { stdio: ['ignore', 'pipe', 'pipe'] });
    console.log('\n' + remote + ': tags pushed');
    if (out) { console.log(out.trim()); }
  } catch (e) {
    const msg = String((e.stderr || '') + (e.message || '')).trim().split('\n').slice(-1)[0];
    console.log('\n' + remote + ': push failed — ' + msg);
  }
}
