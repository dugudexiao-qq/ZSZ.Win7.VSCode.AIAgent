'use strict';
/*
 * 只补 GitCode 上确实缺失的 release（v1.15.6）。
 *
 * 为什么不用 --backfill：它会拿 dist/ 里每个包去比对，而 dist/ 里连 1.0.0
 * 这种早期包都有（那些 GitCode 早就发过），分页又只读了 100 条，容易误判。
 * 这里只针对一段明确的版本区间，逐个判断，不猜。
 *
 *   node scripts/backfill-gitcode.js --since 1.13.2 --dry-run
 *   node scripts/backfill-gitcode.js --since 1.13.2
 */
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const DIST = path.join(ROOT, 'dist');
const OWNER = 'dugudexiao';
const REPO = 'zsz.Win7.AIAgent';

const argv = process.argv.slice(2);
const dry = argv.includes('--dry-run');
const sinceIdx = argv.indexOf('--since');
const SINCE = sinceIdx >= 0 ? argv[sinceIdx + 1] : '1.13.2';

const cmp = (a, b) => {
  const pa = a.split('.').map(Number);
  const pb = b.split('.').map(Number);
  for (let i = 0; i < 3; i++) {
    if ((pa[i] || 0) !== (pb[i] || 0)) { return (pa[i] || 0) - (pb[i] || 0); }
  }
  return 0;
};

/* 读出 GitCode 上全部 release 的 tag（翻页直到空页）。 */
function remoteTags() {
  const script = `
    const https=require('https');
    function get(u){return new Promise(r=>{https.get(u,{headers:{'User-Agent':'win7-agent',Accept:'application/json'}},res=>{let b='';res.on('data',c=>b+=c);res.on('end',()=>{try{r(JSON.parse(b))}catch(e){r(null)}});}).on('error',()=>r(null));});}
    (async()=>{const all=new Set();for(let p=1;p<=10;p++){const d=await get('https://gitcode.com/api/v5/repos/${OWNER}/${REPO}/releases?page='+p+'&per_page=100');if(!Array.isArray(d)||!d.length)break;d.forEach(x=>all.add(x.tag_name));}console.log([...all].join('\\n'));})();
  `;
  const out = execFileSync(process.execPath, ['-e', script], { encoding: 'utf8', timeout: 120000 });
  return new Set(out.split(/\r?\n/).map((s) => s.trim()).filter(Boolean));
}

function localPackages() {
  const map = new Map();
  if (!fs.existsSync(DIST)) { return map; }
  for (const f of fs.readdirSync(DIST)) {
    const m = /^zsz-win7-vscode-aiagent-(\d+\.\d+\.\d+)\.vsix$/.exec(f);
    if (m) { map.set(m[1], path.join(DIST, f)); }
  }
  return map;
}

const have = localPackages();
const remote = remoteTags();

/* 需要存在的版本：从 SINCE 起、本地有包的都算。 */
const want = [...have.keys()].filter((v) => cmp(v, SINCE) >= 0).sort(cmp);
const missing = want.filter((v) => !remote.has('v' + v));

console.log('GitCode 已有 release: ' + remote.size + ' 个');
console.log('本地有包且 >= v' + SINCE + ': ' + want.length + ' 个');
console.log('GitCode 缺失: ' + missing.length + ' 个');
missing.forEach((v) => console.log('  v' + v));

if (!missing.length) {
  console.log('\n无需补发');
} else if (dry) {
  console.log('\n[dry-run] 不实际发布');
} else {
  console.log('\n=== 开始补发（只推 GitCode） ===');
  for (const v of missing) {
    try {
      const out = execFileSync(process.execPath, [
        path.join(ROOT, 'scripts', 'publish-release.js'),
        '--tag', 'v' + v, '--hosts', 'gitcode'
      ], { cwd: ROOT, encoding: 'utf8', timeout: 300000, stdio: ['ignore', 'pipe', 'pipe'] });
      console.log('v' + v + ' OK   ' + String(out).trim().split('\n').filter(Boolean).slice(-1)[0]);
    } catch (e) {
      const msg = String((e.stdout || '') + (e.stderr || '') + (e.message || '')).trim().split('\n').slice(-1)[0];
      console.log('v' + v + ' FAILED  ' + msg);
    }
    /* 限速：GitCode 是 50 次/分钟，每个 release 至少 3 次调用。 */
    execFileSync(process.execPath, ['-e', 'setTimeout(()=>{},2000)']);
  }
}
