'use strict';
const fs = require('fs');
const p = 'scripts/mention-ui-check.js';
let s = fs.readFileSync(p, 'utf8');

const anchor = "check('the task queue is hidden when there is nothing to run'";
if (s.indexOf(anchor) < 0) { throw new Error('anchor missing'); }

const block = `check('a scheduled task sits at the bottom until it comes due, then jumps to the top', function () {
  /* v1.15.8：默认状态定时任务是"未来的事"，排在待发送队列之后（seq 用
   * NET_SEQ_BASE 编）。一旦到点，它就该马上跑——这时它必须到最前面，
   * 而且要有一个「到点」标记说明它为什么挪了位置。 */
  const soon = Date.now() + 3600e3;
  hostMessage({ type: 'autoQueue', items: [] });
  hostMessage({ type: 'schedules', items: [
    { id: 'later', at: soon, when: '一小时后', gap: '（还有 1 小时）', repeat: '仅一次',
      disabled: false, short: '一小时后的事', text: '一小时后的事', seq: 100001 }
  ] });
  /* 先放两条待发送的（seq 从 1 开始）。 */
  const texts = function () {
    return els.taskitems.children.map(function (c) { return c.textContent; });
  };
  hostMessage({ type: 'queueList', items: [
    { id: 1, text: '手填的第一条', seq: 1 },
    { id: 2, text: '手填的第二条', seq: 2 }
  ] });
  let t = texts();
  assert.strictEqual(t.length, 3, 'three rows: ' + t.join(' | '));
  assert.ok(/一小时后的事/.test(t[2]),
    'a future scheduled job must sit at the BOTTOM, behind the queued sends: ' + t.join(' | '));

  /* 到点：把它挪到最前。 */
  hostMessage({ type: 'schedules', items: [
    { id: 'later', at: Date.now() - 1000, when: '刚刚', gap: '（已到期）', repeat: '仅一次',
      disabled: false, short: '一小时后的事', text: '一小时后的事', seq: 100001 }
  ] });
  t = texts();
  assert.ok(/一小时后的事/.test(t[0]),
    'a due scheduled job must jump to the FRONT of the queue: ' + t.join(' | '));
  assert.ok(/到点/.test(t[0]), 'a due row must be labelled 到点, not 定时: ' + t[0]);
  assert.ok(/手填的第一条/.test(t[1]), 'the queued sends keep their relative order behind it');

  hostMessage({ type: 'schedules', items: [] });
  hostMessage({ type: 'queueList', items: [] });
});

check('a disabled due task does not jump ahead of runnable work', function () {
  /* 暂停/禁用的条目即使"到点"也不该插到能跑的条目前面。 */
  hostMessage({ type: 'autoQueue', items: [] });
  hostMessage({ type: 'queueList', items: [{ id: 1, text: '能跑的一条', seq: 1 }] });
  hostMessage({ type: 'schedules', items: [
    { id: 'off', at: Date.now() - 60000, when: '刚刚', gap: '（已到期）', repeat: '仅一次',
      disabled: true, short: '被禁用的到点任务', text: '被禁用的到点任务', seq: 100001 }
  ] });
  const t = els.taskitems.children.map(function (c) { return c.textContent; });
  assert.ok(/能跑的一条/.test(t[0]), 'runnable work comes first: ' + t.join(' | '));
  assert.ok(/被禁用的到点任务/.test(t[1]), 'the disabled one sinks to the bottom');
  hostMessage({ type: 'schedules', items: [] });
  hostMessage({ type: 'queueList', items: [] });
});

`;
s = s.replace(anchor, block + anchor);
fs.writeFileSync(p, s);
console.log('ok');
