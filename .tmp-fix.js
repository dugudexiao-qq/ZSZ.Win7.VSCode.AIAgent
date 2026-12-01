const fs = require('fs');
const p = 'scripts/mention-ui-check.js';
let s = fs.readFileSync(p, 'utf8');
const old = `function enqueueItems(list) {
  /* 用真实路径制造待发送条目：先让宿主置忙（面板会进入 busy 态），
   * 再按 Ctrl+Enter——send() 发现 busy 就会入队。 */
  hostMessage({ type: 'busy', value: true });
  list.forEach(function (text) {
    input.value = text;
    fire(input, 'keydown', { preventDefault: function () {}, key: 'Enter', ctrlKey: true, target: input });
  });
}`;
const neu = `function enqueueItems(list) {
  /* 用真实路径制造待发送条目：先让宿主置忙（面板会进入 busy 态），
   * 再按 Ctrl+Enter——send() 发现 busy 就会入队。
   * 注意：面板在收到第一条数据前不渲染清单，所以必须先让 schedules 到过一次。 */
  hostMessage({ type: 'busy', value: true });
  list.forEach(function (text) {
    input.value = text;
    input.selectionStart = text.length;
    input.selectionEnd = text.length;
    fire(input, 'keydown', { preventDefault: function () {}, key: 'Enter', ctrlKey: true, target: input });
  });
}`;
if (s.indexOf(old) < 0) throw new Error('helper');
s = s.replace(old, neu);
fs.writeFileSync(p, s);
console.log('ok');
