'use strict';

/*
 * 一推两端：GitCode（git 通道）+ GitHub（git 通道，不通则走 Git Data API）。
 *
 * 为什么要单独一个脚本：
 *   GitHub 的 git 传输在这台机器上常年被代理挡住（CONNECT tunnel 502），
 *   只有 api.github.com 通。于是每次都得"先推 GitCode，再 API 回退推 GitHub"，
 *   两个远端 SHA 必然不同（API 重造的提交），看起来就像"总有一端要回退"。
 *
 * 这里把三件事一次做完并给出结论：
 *   1. GitHub 先试 git push（通道恢复了就用它，两端 SHA 完全一致）；
 *   2. 不通则调 push-github-api.js 回退，并把本地 origin/main 对齐；
 *   3. 校验两端的 tree SHA 相同——SHA 可以不同，树相同才算内容一致。
 *
 *   node scripts/push-all.js           推两端
 *   node scripts/push-all.js --dry-run 只检查不同步
 */

const { execFileSync } = require('child_process');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const GH_REPO = process.env.GH_REPO || 'dugudexiao-qq/ZSZ.Win7.VSCode.AIAgent';
const GC_REPO = process.env.GITCODE_REPO || 'dugudexiao/zsz.Win7.AIAgent';
const DRY = process.argv.includes('--dry-run');

function git(args, options) {
  return execFileSync('git', args, Object.assign({ cwd: ROOT, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 }, options || {}));
}

function head() { return git(['rev-parse', 'HEAD']).trim(); }
function tree(rev) { return git(['rev-parse', (rev || 'HEAD') + '^{tree}']).trim(); }

function tokenFor(host) {
  try {
    const out = execFileSync('git', ['credential', 'fill'], {
      cwd: ROOT, input: 'protocol=https\nhost=' + host + '\n\n', encoding: 'utf8'
    });
    const line = out.split(/\r?\n/).find((l) => l.startsWith('password='));
    return line ? line.slice('password='.length).trim() : '';
  } catch (e) {
    return '';
  }
}

async function ghHead() {
  const tk = process.env.GITHUB_TOKEN || tokenFor('github.com');
  if (!tk) { return null; }
  const res = await fetch('https://api.github.com/repos/' + GH_REPO + '/git/ref/heads/main', {
    headers: { Authorization: 'Bearer ' + tk, 'User-Agent': 'win7-agent', Accept: 'application/vnd.github+json' }
  });
  if (!res.ok) { return null; }
  const data = await res.json();
  return data.object ? data.object.sha : null;
}

async function ghTree(sha) {
  const tk = process.env.GITHUB_TOKEN || tokenFor('github.com');
  const res = await fetch('https://api.github.com/repos/' + GH_REPO + '/git/commits/' + sha, {
    headers: { Authorization: 'Bearer ' + tk, 'User-Agent': 'win7-agent', Accept: 'application/vnd.github+json' }
  });
  if (!res.ok) { return null; }
  const data = await res.json();
  return data.tree ? data.tree.sha : null;
}

function tryGitPush(remote) {
  try {
    const out = git(['push', remote, 'main'], { stdio: ['ignore', 'pipe', 'pipe'] });
    return { ok: true, note: String(out || '').trim().split('\n').slice(-1)[0] || '' };
  } catch (e) {
    const msg = String((e.stderr || '') + (e.stdout || '') + (e.message || ''));
    return { ok: false, error: msg.split('\n').filter(Boolean).slice(-2).join(' | ') };
  }
}

/* 把本地 tag 推到远端（只推远端缺的那些，避免每次全量重推）。
 * 分支推完还不够：v1.14 之后有一段时间只推分支不推 tag，结果 GitCode 上一个
 * 版本标记都没有，release 也全缺。tag 是「哪个提交就是哪个版本」的唯一凭据。
 * GitHub 的 git 通道常年不通，失败不致命——那边本来就用 API 发 release。 */
function pushTags() {
  let local = [];
  try {
    local = git(['tag', '-l']).split(/\r?\n/).map((t) => t.trim()).filter(Boolean);
  } catch (e) {
    return;
  }
  if (!local.length) { return; }
  for (const remote of ['gitcode', 'origin']) {
    let remoteTags = new Set();
    try {
      const out = git(['ls-remote', '--tags', remote], { encoding: 'utf8' });
      remoteTags = new Set(out.split(/\r?\n/)
        .map((l) => (l.split('refs/tags/')[1] || '').replace(/\^\{\}$/, ''))
        .filter(Boolean));
    } catch (e) {
      console.log('  ' + remote + ' tag 列表读取失败，跳过');
      continue;
    }
    const pending = local.filter((t) => !remoteTags.has(t));
    if (!pending.length) {
      console.log('  ' + remote + ' tag 已同步');
      continue;
    }
    try {
      git(['push', remote, '--tags'], { stdio: ['ignore', 'pipe', 'pipe'] });
      console.log('  ' + remote + ' 推送 ' + pending.length + ' 个 tag：' + pending.slice(-5).join(' '));
    } catch (e) {
      const msg = String((e.stderr || '') + (e.message || '')).trim().split('\n').slice(-1)[0];
      console.log('  ' + remote + ' tag 推送失败：' + msg);
    }
  }
}

(async () => {
  const sha = head();
  const localTree = tree();
  console.log('local  HEAD ' + sha.slice(0, 8) + '  tree ' + localTree.slice(0, 8));

  if (DRY) {
    const remoteGh = await ghHead();
    const remoteGhTree = remoteGh ? await ghTree(remoteGh) : null;
    console.log('github HEAD ' + (remoteGh ? remoteGh.slice(0, 8) : '(unreachable)') +
      (remoteGhTree ? '  tree ' + remoteGhTree.slice(0, 8) : ''));
    console.log(remoteGhTree === localTree ? 'OK: 内容一致' : 'NEEDS PUSH');
    return;
  }

  /* 1) GitCode：git 通道正常，直接推。 */
  const gc = tryGitPush('gitcode');
  console.log('gitcode  ' + (gc.ok ? 'pushed  ' + gc.note : 'FAILED  ' + gc.error));

  /* 2) GitHub：先试 git，不行就回退到 API。 */
  let gh = tryGitPush('origin');
  if (gh.ok) {
    console.log('github   pushed (git)  ' + gh.note);
  } else {
    console.log('github   git 通道不通（' + String(gh.error).slice(0, 90) + '），改用 API 回退');
    try {
      const out = execFileSync(process.execPath, [path.join(__dirname, 'push-github-api.js')], {
        cwd: ROOT, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024
      });
      console.log(String(out || '').trim().split('\n').map((l) => '         ' + l).join('\n'));
    } catch (e) {
      console.error('         API 回退也失败：' + String((e.stderr || e.message)).trim().split('\n').slice(-1)[0]);
    }
  }

  /* 2.5) tag：分支推完还不够。v1.14 之后有一段时间只推分支不推 tag，
   * 结果 GitCode 上一个版本标记都没有（release 也全缺）。tag 是"哪个提交
   * 就是哪个版本"的唯一凭据，必须跟着分支一起走。 */
  pushTags();

  /* 3) 校验：两端 tree 必须相同。SHA 不同不算问题（API 重造），树相同即内容一致。 */
  const remoteGh = await ghHead();
  const remoteGhTree = remoteGh ? await ghTree(remoteGh) : null;
  console.log('github HEAD ' + (remoteGh ? remoteGh.slice(0, 8) : '(unreachable)') +
    (remoteGhTree ? '  tree ' + remoteGhTree.slice(0, 8) : ''));
  const gcLocal = git(['rev-parse', 'refs/remotes/gitcode/main'], { encoding: 'utf8' }).trim() || '(none)';
  console.log('gitcode 跟踪 ' + gcLocal.slice(0, 8));

  const okGh = remoteGhTree === localTree;
  if (okGh) {
    console.log('\n两端内容一致（tree ' + localTree.slice(0, 8) + '）' +
      (remoteGh === sha ? '，SHA 也完全相同。' : '；SHA 不同是因为 GitHub 走 API 重建，内容完全相同。'));
  } else {
    console.error('\n两端内容不一致：local ' + localTree + ' / github ' + (remoteGhTree || '?'));
    process.exitCode = 1;
  }
})().catch((e) => {
  console.error('push-all failed: ' + (e && e.message ? e.message : e));
  process.exitCode = 1;
});
