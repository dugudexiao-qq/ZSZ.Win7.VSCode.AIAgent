const fs = require('fs');
const p = 'scripts/mention-ui-check.js';
let s = fs.readFileSync(p, 'utf8');

const oldBlock = `  const rows = (els.sessionMenu.children || []).filter(function (r) {
    return /sess-row/.test(r.className || '');
  });
  const runRow = rows[0];
  assert.ok(runRow, 'the running session row must exist');
  assert.ok(/s-running/.test(runRow.textContent) || runRow.children.some(function (c) {
    return /\\bs-running\\b/.test((c.className || '') + ' ' + (c.children || []).map(function (x) { return x.className; }).join(' '));
  }), 'a running session must use the pulse dot');
  /* 运行中不该被算进"完成"数。 */
  assert.strictEqual(els.sessionBadge.hidden, true, 'a running session is not a finished one');`;

const newBlock = `  const rows = (els.sessionMenu.children || []).filter(function (r) {
    return /sess-row/.test(r.className || '');
  });
  const runRow = rows[0];
  assert.ok(runRow, 'the running session row must exist');

  /* 递归找 s-running：DOM 桩没有 querySelector，只能自己走一遍。 */
  function hasClass(node, name) {
    if (!node) { return false; }
    if (new RegExp('\\\\b' + name + '\\\\b').test(node.className || '')) { return true; }
    const kids = node.children || [];
    for (let i = 0; i < kids.length; i++) {
      if (hasClass(kids[i], name)) { return true; }
    }
    return false;
  }
  assert.ok(hasClass(runRow, 's-running'), 'a running session must use the pulse dot');
  assert.ok(!hasClass(runRow, 's-done'), 'a running session must NOT be shown as done');
  /* 运行中不该被算进"完成"数。 */
  assert.strictEqual(els.sessionBadge.hidden, true, 'a running session is not a finished one');`;

if (s.indexOf(oldBlock) < 0) throw new Error('block missing');
s = s.replace(oldBlock, newBlock);
fs.writeFileSync(p, s);
console.log('ok');
