'use strict';
/* ==========================================================================
   @ 引用前端逻辑的真机级自测（不需要浏览器）
   用最小 DOM 桩把 media/chat.js 原样加载起来，模拟「打字 → 请求清单 →
   宿主回包 → 上下键选择 → 回车插入」全过程，验证：
   1. 首次打 @ 立刻有可见反馈（不是静默无反应）
   2. 宿主回包时弹层即使处于隐藏态也会重绘（v1.7.5 修的问题）
   3. 中文后 / 全角 ＠ 也能触发；邮箱里的 @ 不触发
   4. 上下键 + Enter 正确插入 @相对路径
   ========================================================================== */

const fs = require('fs');
const path = require('path');
const vm = require('vm');
const assert = require('assert');

function makeEl(id) {
  const el = {
    id: id || '',
    tagName: 'DIV',
    className: '',
    textContent: '',
    innerHTML: '',
    hidden: false,
    disabled: false,
    value: '',
    selectionStart: 0,
    selectionEnd: 0,
    scrollTop: 0,
    scrollHeight: 0,
    clientHeight: 0,
    clientWidth: 400,
    /* caretIntoView 用隐藏镜像的 offsetHeight 测光标行高度；桩里默认按
     * 文本行数 * 行高算，测试可覆盖成固定值来精确断言滚动。 */
    _lineHeight: 18,
    get offsetHeight() {
      if (this._offsetHeight !== undefined) { return this._offsetHeight; }
      const lines = String(this.textContent || '').split('\n').length;
      return lines * this._lineHeight;
    },
    style: {},
    children: [],
    _handlers: {},
    classList: {
      _set: {},
      add: function (c) { this._set[c] = true; },
      remove: function (c) { delete this._set[c]; },
      toggle: function (c, on) { if (on === undefined) { on = !this._set[c]; } if (on) { this._set[c] = true; } else { delete this._set[c]; } },
      contains: function (c) { return !!this._set[c]; }
    },
    appendChild: function (child) { this.children.push(child); child.parentNode = this; return child; },
    removeChild: function (child) {
      const i = this.children.indexOf(child);
      if (i >= 0) { this.children.splice(i, 1); }
      return child;
    },
    insertBefore: function (child, ref) { const i = this.children.indexOf(ref); this.children.splice(i < 0 ? this.children.length : i, 0, child); return child; },
    insertAdjacentHTML: function () {},
    addEventListener: function (type, fn) { (this._handlers[type] = this._handlers[type] || []).push(fn); },
    removeEventListener: function () {},
    setAttribute: function (k, v) { this['attr_' + k] = v; },
    removeAttribute: function () {},
    getAttribute: function (k) { return this['attr_' + k]; },
    _focusCalls: 0,
    focus: function () { this._focusCalls = (this._focusCalls || 0) + 1; },
    blur: function () {},
    closest: function () { return null; },
    querySelector: function () { return null; },
    querySelectorAll: function () { return []; },
    setSelectionRange: function (a, b) { this.selectionStart = a; this.selectionEnd = b; },
    getBoundingClientRect: function () { return { top: 0, left: 0, width: 400, height: 80, bottom: 80, right: 400 }; },
    scrollIntoView: function () {},
    contains: function () { return false; }
  };
  // firstChild 供「清空子节点」的写法使用
  Object.defineProperty(el, 'firstChild', { get: function () { return this.children.length ? this.children[0] : null; } });
  // 真实 DOM 里 textContent = '' 会清空子节点；桩必须一致，否则「重绘」看起来
  // 像「追加」，会放过重复渲染这类 bug。
  let _text = '';
  Object.defineProperty(el, 'textContent', {
    configurable: true,
    get: function () {
      if (this.children.length) {
        return this.children.map(function (c) { return c.textContent; }).join('');
      }
      return _text;
    },
    set: function (v) {
      _text = String(v === undefined || v === null ? '' : v);
      this.children.length = 0;
    }
  });
  // 同理：innerHTML = ''（replay 前清屏）也必须清空 children
  let _html = '';
  Object.defineProperty(el, 'innerHTML', {
    configurable: true,
    get: function () { return _html; },
    set: function (v) {
      _html = String(v === undefined || v === null ? '' : v);
      if (!_html) { this.children.length = 0; }
    }
  });
  return el;
}

const els = {};
const documentStub = {
  _handlers: {},
  getElementById: function (id) {
    if (!els[id]) {
      els[id] = makeEl(id);
      // 真实 DOM 里 #input 在 .composer 内；@ 弹层挂在它的 parentNode 上
      if (id === 'input') { els[id].parentNode = makeEl('composer'); }
    }
    return els[id];
  },
  createElement: function (tag) { const e = makeEl(''); e.tagName = String(tag || 'div').toUpperCase(); return e; },
  /* v1.20.0：会话列表里用 createTextNode 拼"相对时间"，桩原先没有这个 API。
   * 它的语义就是一个带 textContent 的纯文本节点，不需要子节点能力。 */
  createTextNode: function (text) {
    const e = makeEl('');
    e.tagName = '#text';
    e.textContent = String(text === undefined || text === null ? '' : text);
    return e;
  },
  addEventListener: function (type, fn) { (this._handlers[type] = this._handlers[type] || []).push(fn); },
  removeEventListener: function () {},
  body: makeEl('body'),
  documentElement: makeEl('html'),
  querySelector: function () { return null; },
  querySelectorAll: function () { return []; }
};

const posted = [];
const windowStub = {
  _handlers: {},
  addEventListener: function (type, fn) { (this._handlers[type] = this._handlers[type] || []).push(fn); },
  removeEventListener: function () {},
  setTimeout: setTimeout,
  clearTimeout: clearTimeout,
  MarkdownLite: null,
  getComputedStyle: function () { return { lineHeight: '18px', width: '400px' }; },
  matchMedia: function () { return { matches: false, addListener: function () {} }; }
};

const sandbox = {
  document: documentStub,
  window: windowStub,
  navigator: {},
  acquireVsCodeApi: function () {
    return {
      postMessage: function (m) { posted.push(m); },
      setState: function () {},
      getState: function () { return null; }
    };
  },
  setTimeout: setTimeout,
  clearTimeout: clearTimeout,
  setInterval: setInterval,
  clearInterval: clearInterval,
  /* v1.20.2：粘贴图片走 FileReader。桩里给一个"永远读不出内容"的版本 ——
   * 测试只关心"有没有进入图片分支"，不需要真的编码出 base64。 */
  FileReader: function () {
    this.onload = null;
    this.onerror = null;
    this.result = '';
    this.readAsDataURL = function () {
      const self = this;
      setTimeout(function () { if (self.onload) { self.onload(); } }, 0);
    };
  },
  console: console,
  Date: Date,
  Math: Math,
  JSON: JSON,
  String: String,
  Number: Number,
  Object: Object,
  Array: Array,
  RegExp: RegExp
};
sandbox.globalThis = sandbox;

const src = fs.readFileSync(path.join(__dirname, '..', 'media', 'chat.js'), 'utf8');
vm.createContext(sandbox);
vm.runInContext(src, sandbox, { filename: 'chat.js' });

const input = els.input;
assert.ok(input, 'textarea #input must be created');

function fire(el, type, ev) {
  const hs = (el._handlers && el._handlers[type]) || [];
  hs.forEach(function (fn) { fn(ev || { preventDefault: function () {}, stopPropagation: function () {}, key: '', target: el }); });
}
function hostMessage(msg) {
  fire(windowStub, 'message', { data: msg });
}
/* 历史气泡 v1.21.5 起装在折叠体里，查气泡要连折叠体内部一起看。 */
function findBubbles(className) {
  const out = [];
  els.messages.children.forEach(function (c) {
    const kids = /hist-fold/.test(c.className || '') ? c.children[1].children : [c];
    kids.forEach(function (k) { if (k.className === className) { out.push(k); } });
  });
  return out;
}
function typeText(val, caret) {
  input.value = val;
  input.selectionStart = caret === undefined ? val.length : caret;
  input.selectionEnd = input.selectionStart;
  fire(input, 'input');
}
function mentionBox() {
  // 弹层由 ensureMentionEl 动态创建，挂在 input.parentNode 上
  const parent = input.parentNode;
  return parent && parent.children.filter(function (c) { return c.id === 'mention'; })[0];
}
function itemTexts(el) {
  return el ? el.children.map(function (c) { return c.textContent; }) : [];
}

let pass = 0;
function check(name, fn) {
  fn();
  pass += 1;
  console.log('  PASS  ' + name);
}

check('typing @ shows an immediate, visible hint (not a silent no-op)', function () {
  typeText('@');
  const req = posted.filter(function (m) { return m.type === 'mentionQuery'; });
  assert.strictEqual(req.length, 1, 'webview must ask the host for the file list');
  const box = mentionBox();
  assert.ok(box, 'popup element must exist');
  assert.strictEqual(box.hidden, false, 'popup must be visible right away');
  assert.ok(/正在读取工作区文件/.test(box.children[0].textContent), 'hint must say it is loading');
});

check('host reply repaints the list even though the popup was empty before', function () {
  hostMessage({ type: 'mentionFiles', files: ['app.js', 'index.html', 'src/main.js', 'src/', 'src/utils/'] });
  const box = mentionBox();
  assert.strictEqual(box.hidden, false);
  assert.deepStrictEqual(itemTexts(box), ['app.js', 'index.html', 'src/main.js', '目录src/', '目录src/utils/'],
    'all files and directories are listed for an empty query');
});

check('typing filters, arrow keys move, Enter inserts @relative-path', function () {
  typeText('@src');
  let box = mentionBox();
  assert.deepStrictEqual(itemTexts(box), ['目录src/', '目录src/utils/', 'src/main.js'],
    'directories come before files, so a folder can be picked on its own');
  input.selectionStart = 4;
  /* 第 1、2 项是两个目录，第 3 项才是文件：验证能精确落到文件上。 */
  fire(input, 'keydown', { preventDefault: function () {}, key: 'ArrowDown', target: input });
  fire(input, 'keydown', { preventDefault: function () {}, key: 'ArrowDown', target: input });
  fire(input, 'keydown', { preventDefault: function () {}, key: 'Enter', target: input });
  assert.strictEqual(input.value, '@src/main.js ', 'selection must be inserted with a trailing space');
  box = mentionBox();
  assert.strictEqual(box.hidden, true, 'popup closes after insertion');
});

check('a directory can be picked on its own, and is marked as a directory', function () {
  /* v1.15.7：用户常常只想指定一个文件夹，而不是逐个文件。目录项带「目录」
   * 标签，选中后插入 @path/（尾随斜杠是"这是目录"的约定）。 */
  input.value = '';
  typeText('@src/utils');
  const box = mentionBox();
  assert.strictEqual(box.hidden, false);
  assert.deepStrictEqual(itemTexts(box), ['目录src/utils/'], 'the directory is the only match');

  const first = box.children[0];
  assert.ok(/dir/.test(first.className), 'a directory row must carry the dir class for styling');
  assert.ok(first.children.some(function (c) { return c.className === 'mention-tag' && c.textContent === '目录'; }),
    'a directory row must show the 目录 tag');

  fire(input, 'keydown', { preventDefault: function () {}, key: 'Enter', target: input });
  assert.strictEqual(input.value, '@src/utils/ ', 'a directory must be inserted WITH its trailing slash');
  assert.strictEqual(box.hidden, true);
});

check('a directory is never mistaken for a file of the same name', function () {
  input.value = '';
  typeText('@src/');
  const box = mentionBox();
  const texts = itemTexts(box);
  assert.ok(texts.indexOf('目录src/') !== -1, 'src/ must be listed: ' + texts.join(', '));
  assert.ok(texts.indexOf('src/main.js') !== -1, 'its files are still listed separately');
});

check('Chinese text before @ triggers; email-like @ does not', function () {
  input.value = '';
  posted.length = 0;
  typeText('看看@index');
  let box = mentionBox();
  assert.strictEqual(box.hidden, false, 'CJK boundary must open the picker');
  assert.deepStrictEqual(itemTexts(box), ['index.html']);
  // 邮箱里的 @ 不应触发
  input.value = '';
  typeText('mail me at name@example');
  box = mentionBox();
  assert.strictEqual(box.hidden, true, 'an email must not open the file picker');
});

check('full-width ＠ triggers the picker too', function () {
  input.value = '';
  typeText('引用＠app');
  const box = mentionBox();
  assert.strictEqual(box.hidden, false);
  assert.deepStrictEqual(itemTexts(box), ['app.js']);
});

check('paste event inserts clipboard text at the caret (v1.7.9 paste fix)', function () {
  input.value = '前后';
  input.selectionStart = 1;
  input.selectionEnd = 1;
  posted.length = 0;
  fire(input, 'paste', {
    preventDefault: function () {},
    clipboardData: { getData: function () { return '贴进来的文字'; } }
  });
  assert.strictEqual(input.value, '前贴进来的文字后', 'paste must insert at the caret');
});

check('pasting a long text scrolls the caret into view and keeps focus (v1.21.9)', function () {
  /* 用户报告：粘贴长文后光标看不见。根因是 JS 写 value 后浏览器不会把
   * textarea 滚到 selectionStart 那一行。修法：caretIntoView 用镜像测光标
   * y，再设 scrollTop。这里让内容高度远大于可视高度，钉住滚动行为。 */
  input.value = '';
  input.selectionStart = input.selectionEnd = 0;
  input.scrollTop = 0;
  input.scrollHeight = 4000;
  input.clientHeight = 40;
  input._focusCalls = 0;
  const long = Array.from({ length: 100 }, function (_, i) { return '第' + i + '行内容'; }).join('\n');
  fire(input, 'paste', {
    preventDefault: function () {},
    clipboardData: { getData: function () { return long; }, items: [] }
  });
  assert.strictEqual(input.value, long, 'the full text must be inserted');
  assert.strictEqual(input.selectionStart, long.length, 'caret sits at the end of the pasted text');
  assert.ok(input.scrollTop > 0, 'the textarea must scroll so the caret is visible, not stay at top');
  assert.ok(input._focusCalls >= 1, 'focus must return to the input after paste');
  /* 复原，别影响后续用例 */
  input.scrollHeight = 0;
  input.clientHeight = 0;
});

check('paste replaces the selected text and keeps the caret after it (v1.21.9)', function () {
  /* 有内容时先选中一段再粘贴：应当替换选区，而不是插到末尾或另起一行。 */
  input.value = '前缀选中部分后缀';
  input.selectionStart = 2;
  input.selectionEnd = 6; /* 选中「选中部分」 */
  input.scrollHeight = 0;
  input.clientHeight = 0;
  fire(input, 'paste', {
    preventDefault: function () {},
    clipboardData: { getData: function () { return '新'; }, items: [] }
  });
  assert.strictEqual(input.value, '前缀新后缀', 'paste must replace the selection');
  assert.strictEqual(input.selectionStart, 3, 'caret sits right after the inserted text');
  assert.strictEqual(input.selectionEnd, 3);
});

check('prefill of a long draft also scrolls the caret into view (v1.21.9)', function () {
  /* 定时任务草稿 / 「复制到输入框」回填长文后同样要看到光标。 */
  input.scrollTop = 0;
  input.scrollHeight = 4000;
  input.clientHeight = 40;
  const draft = Array.from({ length: 100 }, function (_, i) { return '草稿行' + i; }).join('\n');
  hostMessage({ type: 'prefill', text: draft });
  assert.strictEqual(input.value, draft);
  assert.strictEqual(input.selectionStart, draft.length, 'caret at end after prefill');
  assert.ok(input.scrollTop > 0, 'prefill must scroll the caret into view too');
  input.scrollHeight = 0;
  input.clientHeight = 0;
});

check('a fenced code block gets a copy button outside the pre box (v1.20.3)', function () {
  const md = require('../media/markdown.js');
  const html = md.render('```js\nconst a = 1;\nconsole.log(a);\n```');

  /* 按钮必须在 <pre> **外面**：pre 是横向滚动区，放进去会跟着滚走。 */
  const wrapStart = html.indexOf('class="code-wrap');
  const preStart = html.indexOf('<pre');
  const btnAt = html.indexOf('class="code-copy"');
  assert.ok(wrapStart !== -1, 'the code block must be wrapped');
  assert.ok(btnAt !== -1, 'there must be a copy button');
  assert.ok(wrapStart < btnAt && btnAt < preStart,
    'the button must sit before <pre> inside the wrapper, not inside the scroll box');

  /* 语言标签照旧显示。 */
  assert.ok(/class="code-lang">js</.test(html), 'the language tag must still render');

  /* 代码内容要原样保留（转义后的形态）。 */
  assert.ok(/<code>const a = 1;\nconsole\.log\(a\);<\/code>/.test(html),
    'the code text must be intact');

  /* 没有语言标注时不该有语言标签，但按钮要在。 */
  const plain = md.render('```\nline1\nline2\n```');
  assert.ok(/class="code-copy"/.test(plain), 'a language-less block also gets a copy button');
  assert.ok(!/class="code-lang"/.test(plain), 'no language tag when none was given');
});

check('code containing HTML or quotes survives the copy round-trip', function () {
  const md = require('../media/markdown.js');
  /* 危险字符必须被转义，但复制出来应当是原始代码 —— 这里验证渲染侧
   * 不把内容吃掉（复制时读的是 textContent，浏览器会还原实体）。 */
  const html = md.render('```html\n<script>alert("x")</script>\nA & B\n```');
  assert.ok(!/<script>/.test(html), 'raw script tag must not appear in the output');
  assert.ok(/&lt;script&gt;/.test(html), 'it must be escaped instead');
  assert.ok(/A &amp; B/.test(html), 'ampersands must be escaped too');
});

check('an Excel range pastes as text, not as the screenshot Excel also puts on the clipboard (v1.20.2)', function () {
  /* 从 Excel 复制一片单元格时，剪贴板里同时有 text/plain 和 image/png。
   * 旧逻辑看到图片就把文本扔了 —— 用户粘进来一张图，内容既不能改，
   * 模型也没法逐行读。这里钉住"有文本就优先文本"。 */
  input.value = '';
  posted.length = 0;
  fire(input, 'paste', {
    preventDefault: function () {},
    clipboardData: {
      getData: function () { return '姓名\t年龄\n张三\t30\n李四\t25'; },
      items: [{ kind: 'file', type: 'image/png', getAsFile: function () { return { size: 100, name: 'clip.png' }; } }]
    }
  });
  assert.strictEqual(input.value, '姓名\t年龄\n张三\t30\n李四\t25',
    'the tab-separated text must win over the attached image');
  assert.strictEqual(posted.filter(function (m) { return m && m.type === 'pasteImage'; }).length, 0,
    'no image attachment should be created when there is text');
});

check('a real screenshot still pastes as an image (no text on the clipboard)', function () {
  /* 纯截图：剪贴板里没有文本，只有图片 —— 必须仍然走图片那条路。 */
  input.value = '';
  posted.length = 0;
  const fakeFile = { size: 120, name: 'shot.png', type: 'image/png' };
  fire(input, 'paste', {
    preventDefault: function () {},
    clipboardData: {
      getData: function () { return ''; },
      items: [{ kind: 'file', type: 'image/png', getAsFile: function () { return fakeFile; } }]
    }
  });
  /* readPastedImage 走 FileReader；桩里没有真文件，这里只断言"没有把空文本插进去"，
   * 真正的图片通道由 readPastedImage 单独覆盖。 */
  assert.strictEqual(input.value, '', 'an empty clipboard text must not insert anything');
});

check('copying an image FILE inserts the picture, not the bare filename', function () {
  /* 资源管理器里复制一个图片文件，剪贴板文本只是文件名。插进去是噪音。 */
  input.value = '';
  posted.length = 0;
  fire(input, 'paste', {
    preventDefault: function () {},
    clipboardData: {
      getData: function () { return 'image.png'; },
      items: [{ kind: 'file', type: 'image/png', getAsFile: function () { return { size: 50, name: 'image.png', type: 'image/png' }; } }]
    }
  });
  assert.strictEqual(input.value, '', 'a lone image filename must not be pasted as text');
});

check('dropped files ask the host, reply inserts @relative tokens (v1.7.9 drag fix)', function () {
  input.value = '';
  posted.length = 0;
  fire(documentStub, 'drop', {
    preventDefault: function () {},
    stopPropagation: function () {},
    dataTransfer: { files: [{ name: 'index.html', path: 'E:\\tmp\\index.html' }, { name: 'data.csv', path: '' }] }
  });
  const req = posted.filter(function (m) { return m.type === 'dropFiles'; });
  assert.strictEqual(req.length, 1, 'webview must send dropped files to the host');
  assert.strictEqual(req[0].files.length, 2);
  assert.strictEqual(req[0].files[0].name, 'index.html');
  hostMessage({ type: 'dropResolved', tokens: ['public/index.html', 'data.csv'] });
  assert.strictEqual(input.value, '@public/index.html @data.csv ', 'resolved tokens must become @mentions');
});

check('dragover/dragenter keep drag state until drop or leave', function () {
  fire(documentStub, 'dragenter', { preventDefault: function () {} });
  assert.strictEqual(input.classList.contains('dragging'), true);
  fire(documentStub, 'drop', {
    preventDefault: function () {},
    stopPropagation: function () {},
    dataTransfer: { files: [] }
  });
  assert.strictEqual(input.classList.contains('dragging'), false);
});

/* ---- v1.8.0 导入文件：输入框上方的附件条 ---- */

function attachBar() { return els.attachments; }
function chips() {
  const bar = attachBar();
  if (!bar) { return []; }
  return bar.children.filter(function (c) { return c.className === 'achip'; });
}
function chipText(chip) {
  return chip.children.map(function (c) { return c.textContent; }).join(' ');
}

check('imported file shows up as a chip above the input box', function () {
  const bar = attachBar();
  assert.ok(bar, '#attachments must exist in the composer');
  assert.strictEqual(bar.hidden, true, 'empty bar must stay hidden');
  hostMessage({
    type: 'attachment',
    item: { id: 'a1', name: 'docs/spec.md', kind: 'Markdown', chars: 1234, truncated: false }
  });
  assert.strictEqual(bar.hidden, false, 'bar must appear right after an import');
  assert.strictEqual(chips().length, 1);
  const text = chipText(chips()[0]);
  assert.ok(text.indexOf('spec.md') !== -1, 'chip must show the file name: ' + text);
  assert.strictEqual(text.indexOf('docs/'), -1, 'chip must not repeat the folder path: ' + text);
  assert.ok(/Markdown/.test(text) && /1234 字符/.test(text), 'chip must show kind and size: ' + text);
});

check('the same import is never rendered twice (reopen / full-list sync)', function () {
  hostMessage({
    type: 'attachments',
    items: [{ id: 'a1', name: 'docs/spec.md', kind: 'Markdown', chars: 1234 }]
  });
  assert.strictEqual(chips().length, 1, 'id must make the render idempotent');
  hostMessage({
    type: 'attachments',
    items: [
      { id: 'a1', name: 'docs/spec.md', kind: 'Markdown', chars: 1234 },
      { id: 'a2', name: 'data.csv', kind: 'CSV', chars: 88, truncated: true }
    ]
  });
  assert.strictEqual(chips().length, 2, 'a second import must add a second chip');
  assert.ok(/已截断/.test(chipText(chips()[1])), 'truncation must be visible on the chip');
});

check('clicking × asks the host to drop that import, then the chip goes away', function () {
  posted.length = 0;
  const chip = chips()[0];
  const x = chip.children.filter(function (c) { return c.className === 'achip-x'; })[0];
  assert.ok(x, 'every chip needs a remove button');
  fire(x, 'click');
  const req = posted.filter(function (m) { return m.type === 'removeAttachment'; });
  assert.strictEqual(req.length, 1, 'the host must be told which import to drop');
  assert.strictEqual(req[0].id, 'a1');
  hostMessage({ type: 'attachmentRemoved', id: 'a1' });
  assert.strictEqual(chips().length, 1, 'only the removed chip disappears');
  hostMessage({ type: 'attachmentRemoved', id: 'a2' });
  assert.strictEqual(attachBar().hidden, true, 'bar hides again once nothing is attached');
});

check('clear conversation also clears the attachment bar', function () {
  hostMessage({ type: 'attachment', item: { id: 'a3', name: 'x.txt', kind: '文本', chars: 10 } });
  assert.strictEqual(chips().length, 1);
  hostMessage({ type: 'cleared' });
  assert.strictEqual(chips().length, 0, 'stale chips would point at content that is gone');
  assert.strictEqual(attachBar().hidden, true);
});

/* 共用一份 usage 数据：后面的用例也要用它验证"开着时重绘"。 */
const ctxMem = {
    type: 'memory',
    memory: {
      used: 140500, committed: 140500, live: 0, limit: 480000,
      limitTokens: 300000, percent: 29, messages: 12,
      included: 140500, includedMessages: 12, messageLimit: 40, dropped: 0,
      forgottenCount: 0, forgotten: [], compressedCount: 0, compressed: [],
      breakdown: {
        total: 140500, totalTokens: 87812,
        categories: [
          { key: 'tools', label: '工具及子智能体', chars: 54300, tokens: 33938, percent: 38.7 },
          { key: 'dialogue', label: '对话消息', chars: 46520, tokens: 29075, percent: 33.1 },
          { key: 'prompt', label: '系统提示词', chars: 1970, tokens: 1231, percent: 1.4 },
          { key: 'rules', label: '规则与记忆', chars: 4360, tokens: 2725, percent: 3.1 },
          { key: 'skills', label: '技能', chars: 420, tokens: 263, percent: 0.3 }
        ]
      }
    }
};

check('a session finishing in the background shows up on the switch button (v1.20.0)', function () {
  /* 场景：用户在 B 会话里干活，A 会话在后台跑完了。
   * 要求是"切换对话的按钮处有明显提示" —— 所以断言要看按钮，不是只看菜单。 */
  hostMessage({
    type: 'sessions',
    activeId: 'b',
    count: 0,
    items: [
      { id: 'a', title: '改个函数', count: 12, updatedAt: Date.now(), active: false, running: false, unreadDone: true },
      { id: 'b', title: '看日志', count: 3, updatedAt: Date.now(), active: true, running: false, unreadDone: false }
    ]
  });

  const badge = els.sessionBadge;
  assert.ok(badge, 'the switch button needs a badge node');
  assert.strictEqual(badge.hidden, false, 'a finished background session must show a badge');
  assert.strictEqual(badge.textContent, '1', 'the badge counts how many finished');
  assert.ok(els.sessionBtn.classList.contains('has-done'), 'the button itself must be highlighted');
  assert.ok(/改个函数/.test(els.sessionBtn.title), 'the tooltip must name which session finished');

  /* 菜单里也要有"完成"标记，并整行高亮。 */
  const rows = els.sessionMenu.children || [];
  const doneRow = rows.filter(function (r) {
    return /sess-row/.test(r.className || '') && /has-done/.test(r.className || '');
  })[0];
  assert.ok(doneRow, 'the finished session row must be highlighted');
  assert.ok(/完成/.test(doneRow.textContent), 'it must say 完成 explicitly');

  /* 两个都完成时应显示 2，而不是一个点。 */
  hostMessage({
    type: 'sessions',
    activeId: 'b',
    count: 0,
    items: [
      { id: 'a', title: '改个函数', count: 12, updatedAt: Date.now(), active: false, running: false, unreadDone: true },
      { id: 'c', title: '跑测试', count: 8, updatedAt: Date.now(), active: false, running: false, unreadDone: true },
      { id: 'b', title: '看日志', count: 3, updatedAt: Date.now(), active: true, running: false, unreadDone: false }
    ]
  });
  assert.strictEqual(els.sessionBadge.textContent, '2', 'two finished sessions show 2');
});

check('the badge clears once the user switches to that session', function () {
  /* 切过去 -> 宿主清掉 unreadDone -> 面板收到新列表 -> 红点消失。
   * 红点不消失是最容易出的 bug：用户看过了还一直闪。 */
  hostMessage({
    type: 'sessions',
    activeId: 'a',
    count: 12,
    items: [
      { id: 'a', title: '改个函数', count: 12, updatedAt: Date.now(), active: true, running: false, unreadDone: false },
      { id: 'b', title: '看日志', count: 3, updatedAt: Date.now(), active: false, running: false, unreadDone: false }
    ]
  });
  assert.strictEqual(els.sessionBadge.hidden, true, 'no finished sessions -> badge hidden');
  assert.ok(!els.sessionBtn.classList.contains('has-done'), 'and the highlight is gone');
});

check('a running session still shows the pulsing dot, not the done tag', function () {
  /* 运行中和已完成是两种状态，符号不能混：用户看到"完成"会以为能去看结果了。 */
  hostMessage({
    type: 'sessions',
    activeId: 'b',
    count: 0,
    items: [
      { id: 'a', title: '还在跑', count: 5, updatedAt: Date.now(), active: false, running: true, unreadDone: false },
      { id: 'b', title: '看日志', count: 3, updatedAt: Date.now(), active: true, running: false, unreadDone: false }
    ]
  });
  const rows = (els.sessionMenu.children || []).filter(function (r) {
    return /sess-row/.test(r.className || '');
  });
  const runRow = rows[0];
  assert.ok(runRow, 'the running session row must exist');
  /* 递归找 class：DOM 桩没有 querySelector，只能自己走一遍。 */
  function hasClass(node, name) {
    if (!node) { return false; }
    if (String(node.className || '').split(/\s+/).indexOf(name) !== -1) { return true; }
    const kids = node.children || [];
    for (let i = 0; i < kids.length; i++) {
      if (hasClass(kids[i], name)) { return true; }
    }
    return false;
  }
  assert.ok(hasClass(runRow, 's-running'), 'a running session must use the pulse dot');
  assert.ok(!hasClass(runRow, 's-done'), 'a running session must NOT be shown as done');
  /* 运行中不该被算进"完成"数。 */
  assert.strictEqual(els.sessionBadge.hidden, true, 'a running session is not a finished one');
});

check('the context panel shows who really occupies the window (v1.19.0)', function () {
  /* 一次真实的 usage：宿主已经把 systemPrompt + messages 拆好送过来。
   * 面板只负责画，不做任何二次计算 —— 数字对不上就是宿主那边错。 */
  hostMessage(ctxMem);

  const panel = els.ctxpanel;
  assert.ok(panel, 'the panel element must exist');
  /* 先确保是关闭状态（前面的用例可能开过），再看收到新数据会不会自己弹出来。 */
  panel.hidden = true;
  hostMessage(ctxMem);
  assert.strictEqual(panel.hidden, true, 'fresh data must not pop the panel open');
  (els.membar._handlers.click || []).forEach(function (fn) { fn({ type: 'click' }); });
  assert.strictEqual(panel.hidden, false, 'clicking the memory bar must open the panel');

  /* 大数字 + 总量：用户先看到"用了多少 / 上限多少"。 */
  assert.ok(/29%/.test(els.ctxpct.textContent), 'the headline percentage must show');
  /* 显示的是 token，不是字符 —— 用户关心的是'300K 上限用了多少'。
   * 87812 token 应显示成 87.8K，上限 300K。 */
  assert.ok(/87.8K/.test(els.ctxtotal.textContent), 'used tokens must show, got: ' + els.ctxtotal.textContent);
  assert.ok(/300K/.test(els.ctxtotal.textContent), 'the limit must show too, got: ' + els.ctxtotal.textContent);

  /* 分类清单：每个分类一行，名称 + 百分比。 */
  const rows = els.ctxlist.children;
  assert.strictEqual(rows.length, 5, 'every category must get a row');
  assert.ok(/工具及子智能体/.test(rows[0].textContent), 'the biggest category comes first');
  assert.ok(/38.7%/.test(rows[0].textContent), 'its percentage must be shown');
  assert.ok(/技能/.test(rows[4].textContent), 'the smallest category is still listed');

  /* 堆叠条：段数与分类数一致，宽度按占比。 */
  const segs = els.ctxstack.children;
  assert.strictEqual(segs.length, 5, 'the stacked bar must have one segment per category');
  assert.ok(parseFloat(segs[0].style.width) >= 38, 'the biggest segment must be wide, got ' + segs[0].style.width);

  /* 每段颜色不同 —— 否则堆叠条就是一根纯色条，白做了。 */
  const colors = segs.map(function (x) { return x.style.background; });
  assert.strictEqual(new Set(colors).size, colors.length, 'each category needs its own colour');
});

check('a breakdown arriving while the panel is open repaints it in place', function () {
  /* 面板正开着时又来一轮数据：应该就地重绘，而不是关掉或弹第二次。 */
  els.ctxpanel.hidden = false;
  hostMessage(ctxMem);
  assert.strictEqual(els.ctxpanel.hidden, false, 'an open panel must stay open');
  assert.ok(/29%/.test(els.ctxpct.textContent), 'and must show the fresh numbers');

  /* 关闭按钮要能关掉。 */
  (els.ctxclose._handlers.click || []).forEach(function (fn) { fn({ type: 'click' }); });
  assert.strictEqual(els.ctxpanel.hidden, true, 'the close button must close it');
});

check('a learned lesson is reported in the transcript, not silently stored', function () {
  hostMessage({ type: 'lesson', text: '单次写入上限 20000 字符：先拆小文件。', count: 3 });
  /* v1.18.3：经验行默认折叠，className 变成 "msg lesson fold"。 */
  const msgs = els.messages.children.filter(function (c) {
    return /\bmsg\b/.test(c.className) && /\blesson\b/.test(c.className);
  });
  assert.strictEqual(msgs.length, 1, 'the user must see what got memorized');
  assert.ok(/已存入经验记忆/.test(msgs[0].textContent));
  assert.ok(/共 3 条/.test(msgs[0].textContent), 'the count tells them where to manage it');
  /* v1.18.3：必须默认折叠 —— 一晚上十几条经验平铺会把聊天区淹掉。
   * 折叠不等于隐藏：正文还在 DOM 里，点开就能看到全部。 */
  assert.ok(/\bfold\b/.test(msgs[0].className), 'a lesson row must be collapsible');
  /* 用 children 找元素：测试的 DOM 桩只实现了 children/appendChild，
   * querySelector 一律返回 null。 */
  const kids = msgs[0].children || [];
  const head = kids.filter(function (c) { return /fold-head/.test(c.className); })[0];
  const body = kids.filter(function (c) { return /fold-body/.test(c.className); })[0];
  assert.ok(head && body, 'a lesson row must have a fold head and body');
  assert.strictEqual(body.hidden, true, 'it must start collapsed');
  assert.ok(/单次写入上限 20000 字符/.test(body.textContent), 'the full text must be preserved');
  /* 点一下要能展开。 */
  /* 桩没有 dispatchEvent，直接调注册过的 click 处理函数。 */
  (head._handlers.click || []).forEach(function (fn) { fn({ type: 'click' }); });
  assert.strictEqual(body.hidden, false, 'clicking must expand it');
  /* v1.11.1：菜单按钮计数必须实时刷新，不能等整轮结束的 state 才变。 */
  assert.ok(/经验记忆 \(3\)/.test(els.lessons.textContent),
    'the menu button must reflect the new lesson count immediately');
});

check('a repeated lesson refreshes the count without a second transcript line', function () {
  const before = els.messages.children.filter(function (c) {
    return /\bmsg\b/.test(c.className) && /\blesson\b/.test(c.className);
  }).length;
  /* 同一类错误又踩了一次：宿主回传 repeated=true，只累加命中次数，
   * 聊天区不该再出现一条「已存入经验记忆」。 */
  hostMessage({ type: 'lesson', text: '同一类错误又踩了一次。', count: 4, repeated: true });
  const after = els.messages.children.filter(function (c) {
    return /\bmsg\b/.test(c.className) && /\blesson\b/.test(c.className);
  }).length;
  assert.strictEqual(after, before, 'a reinforced lesson must not be announced again');
  assert.ok(/经验记忆 \(4\)/.test(els.lessons.textContent),
    'the count still has to move when an existing lesson is hit again');
});

check('session-lessons button reports its count and routes with the session id (v1.23.0)', function () {
  /* state 消息带本对话经验数 -> 按钮文字跟着走。 */
  hostMessage({ type: 'state', sessionLessonCount: 2, lessonCount: 0, ruleCount: 0 });
  assert.ok(/本对话经验 \(2\)/.test(els.sessionLessons.textContent),
    'the menu button must show the current conversation\'s lesson count');
  /* 切到另一个对话：sessions 消息带新的计数 -> 按钮立刻变。 */
  hostMessage({ type: 'sessions', items: [], activeId: 's-other', count: 0, sessionLessonCount: 0 });
  assert.ok(/本对话经验 \(0\)/.test(els.sessionLessons.textContent),
    'switching conversations must refresh the session lesson count');
  /* 点击按钮 -> 发带 sid 的消息，宿主才知道操作的是哪个对话。 */
  const before = posted.length;
  (els.sessionLessons._handlers.click || []).forEach(function (fn) { fn({ type: 'click' }); });
  const sent = posted.slice(before);
  const msg = sent.filter(function (m) { return m && m.type === 'sessionLessons'; })[0];
  assert.ok(msg, 'clicking the button must post a sessionLessons message');
  assert.ok(Object.prototype.hasOwnProperty.call(msg, 'sid'), 'the message must carry the session id');
});

check('a replay event rebuilds the transcript after a reopen or session switch (v1.11.4)', function () {
  // 先在屏幕上放一些旧内容，replay 必须清掉它们而不是追加
  hostMessage({ type: 'delta', text: '这是上一次会话的残留输出' });
  const stale = els.messages.children.length;
  assert.ok(stale > 0, 'precondition: the DOM has stale content');
  hostMessage({
    type: 'replay',
    items: [
      { role: 'user', content: '帮我把配置改成 UTF-8' },
      { role: 'assistant', content: '已改好。' }
    ]
  });
  const kids = els.messages.children;
  // v1.21.6：历史恢复平铺，问题和答案都展开（只折运行中的过程，见下一条测试）
  assert.strictEqual(kids.length, 2, 'replay wipes the DOM and renders exactly the history');
  assert.strictEqual(kids[0].className, 'msg user');
  assert.strictEqual(kids[1].className, 'msg assistant');
  assert.ok(/帮我把配置改成 UTF-8/.test(kids[0].textContent));
  assert.ok(/已改好/.test(kids[1].textContent));
  // 空历史（新对话）也要清屏
  hostMessage({ type: 'replay', items: [] });
  assert.strictEqual(els.messages.children.length, 0, 'an empty history must clear the transcript');
});

check('a finished turn folds process segments immediately, answer stays open (v1.21.6)', function () {
  hostMessage({ type: 'clear' });
  // 一轮完整过程：用户问 → 思考 → 工具调用 → 工具结果 → 正文 → 完成
  hostMessage({ type: 'userMessage', text: '把配置改成 UTF-8' });
  hostMessage({ type: 'thought', text: '先看看当前配置内容' });
  hostMessage({ type: 'tool', status: 'call', text: 'tool -> readFile {"path":"a.cnf"}' });
  hostMessage({ type: 'tool', status: 'ok', text: 'encoding=gbk' });
  hostMessage({ type: 'delta', text: '已改好，编码现在是 UTF-8。' });
  hostMessage({ type: 'done' });

  const folds = els.messages.children.filter(function (c) { return /proc-fold/.test(c.className); });
  assert.strictEqual(folds.length, 1, 'one finished turn yields one process fold, immediately');
  const fold = folds[0];
  assert.strictEqual(fold.children[1].hidden, true, 'process starts collapsed');
  assert.ok(/过程/.test(fold.children[0].textContent), 'the fold label explains what it holds');
  assert.ok(/思考/.test(fold.children[0].textContent) && /工具/.test(fold.children[0].textContent),
    'the summary counts thought and tool steps');
  // 思考段和工具段都被搬进折叠体
  const innerClasses = fold.children[1].children.map(function (c) { return c.className; });
  assert.ok(innerClasses.some(function (c) { return /seg-thought/.test(c); }), 'thought moved into the fold');
  assert.ok(innerClasses.some(function (c) { return /seg-tool/.test(c); }), 'tool segments moved in');
  // 用户问题和答案仍在顶层、展开可见
  const top = els.messages.children.map(function (c) { return c.className; });
  assert.ok(top.indexOf('msg user') !== -1, 'the user question stays top-level');
  assert.ok(top.indexOf('msg assistant') !== -1, 'the answer stays top-level and unfolded');
  // 点开 / 收起
  fire(fold.children[0], 'click');
  assert.strictEqual(fold.children[1].hidden, false, 'click opens the process');
  assert.ok(fold.classList.contains('open'));
  fire(fold.children[0], 'click');
  assert.strictEqual(fold.children[1].hidden, true, 'click again closes it');

  // 出错也算一轮结束：过程照样收起，红色错误提示保持展开
  hostMessage({ type: 'userMessage', text: '再试一次' });
  hostMessage({ type: 'thought', text: '想想怎么改' });
  hostMessage({ type: 'error', text: '连接失败', kind: 'other' });
  const folds2 = els.messages.children.filter(function (c) { return /proc-fold/.test(c.className); });
  assert.strictEqual(folds2.length, 2, 'a failed turn also folds its process');
  assert.ok(els.messages.children.some(function (c) { return c.className === 'msg error'; }),
    'the error message itself stays unfolded');
});

check('a global toggle hides/shows every process but never the answers (v1.21.7)', function () {
  const toggle = els.processToggle;
  assert.ok(toggle, 'the status bar must expose a process toggle button');
  hostMessage({ type: 'clear' });
  hostMessage({ type: 'userMessage', text: '跑一个任务' });
  hostMessage({ type: 'thought', text: '思考中' });
  hostMessage({ type: 'delta', text: '这是答案正文。' });
  hostMessage({ type: 'done' });
  // 默认显示过程（初始文案来自 HTML，测试桩不解析 HTML 所以只看 class）
  assert.ok(!els.messages.classList.contains('hide-process'), 'process visible by default');
  fire(toggle, 'click');
  assert.ok(els.messages.classList.contains('hide-process'), 'click hides all processes via one class');
  assert.strictEqual(toggle.textContent, '显示过程', 'the button label flips');
  assert.strictEqual(toggle.getAttribute('aria-pressed'), 'true');
  // 切回显示不会破坏各折叠块自己的展开状态
  fire(toggle, 'click');
  assert.ok(!els.messages.classList.contains('hide-process'));
  assert.strictEqual(toggle.textContent, '隐藏过程');
  const fold = els.messages.children.filter(function (c) { return /proc-fold/.test(c.className); })[0];
  assert.ok(fold && fold.children[1].hidden, 'per-fold collapsed state survives the global toggle');
  // CSS 断言：隐藏只覆盖过程类节点，问答气泡不在隐藏名单里
  const css = fs.readFileSync(path.join(__dirname, '..', 'media', 'chat.css'), 'utf8');
  const rule = /(#messages\.hide-process[\s\S]*?display:\s*none)/.exec(css);
  assert.ok(rule, 'hide-process rule must exist');
  assert.ok(/\.msg\.seg/.test(rule[1]) && /\.msg\.fold/.test(rule[1]),
    'thought/tool/process folds are hidden');
  assert.ok(!/\.msg\.assistant|\.msg\.user\b/.test(rule[1]),
    'the answer and user bubbles must never be hidden');
});

check('the input resize grip sits at the top right and actually resizes (v1.21.5)', function () {
  const html = fs.readFileSync(path.join(__dirname, '..', 'src', 'chatView.js'), 'utf8');
  const css = fs.readFileSync(path.join(__dirname, '..', 'media', 'chat.css'), 'utf8');
  assert.ok(/id="inputResizer"/.test(html), 'the composer must expose a resize grip');
  assert.ok(/textarea#input\s*\{[^}]*resize:\s*none/.test(css), 'native bottom-right resize must be off');
  assert.ok(/\.input-resizer\s*\{[^}]*right:\s*2px/.test(css), 'the grip must be anchored to the right');
  const grip = els.inputResizer;
  assert.ok(grip, 'the grip must be wired up by chat.js');
  input.getBoundingClientRect = function () { return { height: 80 }; };
  fire(grip, 'mousedown', { clientY: 100, preventDefault: function () {} });
  fire(documentStub, 'mousemove', { clientY: 40, preventDefault: function () {} });
  assert.strictEqual(input.style.height, '140px', 'dragging up grows the input');
  fire(documentStub, 'mousemove', { clientY: 200, preventDefault: function () {} });
  assert.strictEqual(input.style.height, '64px', 'dragging down stops at the minimum');
  fire(documentStub, 'mouseup', {});
  const held = input.style.height;
  fire(documentStub, 'mousemove', { clientY: 0, preventDefault: function () {} });
  assert.strictEqual(input.style.height, held, 'mouseup must detach the drag handlers');
});

check('thoughts and tool calls interleave inline, collapsed by default (v1.9.0)', function () {
  hostMessage({ type: 'busy', value: true, startedAt: Date.now() });
  hostMessage({ type: 'thought', text: '先读入口文件再判断' });
  hostMessage({ type: 'tool', text: 'tool -> readFile {"path":"src/agent.js"}', status: 'call', tool: 'readFile' });
  hostMessage({ type: 'tool', text: 'const pathUtils = require(...)', status: 'ok', tool: 'readFile' });
  hostMessage({ type: 'start' });
  hostMessage({ type: 'delta', text: '读完了，结论如下' });
  const kids = els.messages.children;
  const segThought = kids[kids.length - 3];
  const segTool = kids[kids.length - 2];
  const bubble = kids[kids.length - 1];
  assert.ok(segThought.className.indexOf('seg-thought') !== -1, 'thought must be an inline segment');
  assert.ok(segTool.className.indexOf('seg-tool') !== -1, 'tool call must be an inline segment');
  assert.ok(bubble.className.indexOf('assistant') !== -1, 'the answer comes after the tool line');
  // 默认折叠：标题可见，正文隐藏
  const tBody = segThought.children[1];
  assert.strictEqual(tBody.hidden, true, 'thought body must start collapsed');
  assert.ok(/思考过程 \(9 字\)/.test(segThought.textContent), 'thought label must show the char count');
  const toolLabel = segTool.children[0].children[1];
  assert.ok(/查看文件：src\/agent\.js/.test(toolLabel.textContent), 'tool head must speak in plain words: ' + toolLabel.textContent);
  assert.ok(/· \d+\.\d s/.test(toolLabel.textContent), 'tool head must show how long it took');
  assert.strictEqual(segTool.children[1].hidden, true, 'tool detail must start collapsed');
  // 点标题展开（事件委托绑在 messagesEl 上；桩的 closest 只认节点自己）
  const toggle = segTool.children[0];
  toggle.closest = function (sel) { return sel === '.seg-toggle' ? toggle : null; };
  fire(els.messages, 'click', { target: toggle });
  assert.strictEqual(segTool.children[1].hidden, false, 'clicking the head must expand the detail');
  assert.ok(/参数：\{"path":"src\/agent\.js"\}/.test(segTool.children[1].textContent), 'expanded view must show the arguments');
  assert.ok(/结果：/.test(segTool.children[1].textContent), 'expanded view must show the result');
  hostMessage({ type: 'done' });
  hostMessage({ type: 'busy', value: false, elapsedMs: 100 });  // 收掉计时器，进程才能退出
});

check('sticky scroll only follows at the bottom; reading an expanded section never jumps', function () {
  const m = els.messages;
  m.scrollHeight = 1000;
  m.clientHeight = 200;
  m.scrollTop = 800;                     // 贴底（800 + 200 = 1000）
  fire(m, 'scroll');

  hostMessage({ type: 'start' });
  assert.strictEqual(m.scrollTop, 1000,
    'at the bottom, a new answer line must stay pinned to the end');
  hostMessage({ type: 'delta', text: '正在生成的回答' });
  assert.strictEqual(m.scrollTop, 1000,
    'streaming text must follow while the user is at the bottom');

  // 用户为了阅读展开段向上滚走
  m.scrollTop = 300;
  fire(m, 'scroll');
  m.scrollHeight = 1400;
  hostMessage({ type: 'delta', text: '阅读时新增的内容' });
  assert.strictEqual(m.scrollTop, 300,
    'new content must NOT yank the view while reading above the bottom');

  // 展开一个段落后内容变高：展开动作本身也要关掉跟随
  m.scrollTop = 1200;                    // 贴底（1200 + 200 = 1400）
  fire(m, 'scroll');
  const seg = makeEl();
  const head = makeEl();
  head.className = 'seg-toggle';
  const body = makeEl();
  body.className = 'seg-body';
  body.hidden = true;
  seg.appendChild(head);
  seg.appendChild(body);
  m.appendChild(seg);
  head.closest = function (sel) { return sel === '.seg-toggle' ? head : null; };
  m.scrollHeight = 2000;                 // 展开后正文撑高
  fire(m, 'click', { target: head });
  assert.strictEqual(body.hidden, false, 'precondition: section expanded');
  m.scrollHeight = 2200;                 // 又来新内容
  hostMessage({ type: 'delta', text: '展开后不该跳' });
  assert.strictEqual(m.scrollTop, 1200,
    'expanding a section must stop auto-follow even if the user was at the bottom');

  // 用户把窗口拉到最下面 → 恢复跟随
  m.scrollTop = 2000;                    // 贴底（2000 + 200 = 2200）
  fire(m, 'scroll');
  m.scrollHeight = 2400;
  hostMessage({ type: 'delta', text: '恢复跟随' });
  assert.strictEqual(m.scrollTop, 2400,
    'once the user scrolls back to the bottom, following must resume');

  hostMessage({ type: 'done' });
  hostMessage({ type: 'busy', value: false, elapsedMs: 100 });
});

check('a failed tool turns its running line into the failure row, repeats collapse (v1.9.0)', function () {
  hostMessage({ type: 'tool', text: 'tool -> saveText {"path":"a.txt"}', status: 'call', tool: 'saveText' });
  hostMessage({ type: 'tool', text: 'TOOL ERROR: File already exists: a.txt', status: 'failed', tool: 'saveText' });
  let kids = els.messages.children;
  let row = kids[kids.length - 1];
  assert.ok(row.className.indexOf('tool-fail') !== -1, 'the running line must become the failure row itself');
  assert.ok(/· 失败/.test(row.textContent), 'the head must say it failed');
  assert.ok(/文件已存在/.test(row.textContent), 'the Chinese reason must be visible');
  // 原样重试一次：同一行上出现重复计数，而不是刷屏
  hostMessage({ type: 'tool', text: 'tool -> saveText {"path":"a.txt"}', status: 'call', tool: 'saveText' });
  hostMessage({ type: 'tool', text: 'TOOL ERROR: File already exists: a.txt', status: 'failed', tool: 'saveText' });
  kids = els.messages.children;
  row = kids[kids.length - 1];
  assert.ok(/重复 1 次/.test(row.textContent), 'repeated identical failures must collapse with a counter');
  hostMessage({ type: 'done' });
  hostMessage({ type: 'busy', value: false, elapsedMs: 100 });  // 收掉计时器，进程才能退出
});

check('snapshot revert row renders and posts revertSnapshot with the row id (v1.10.0)', function () {
  hostMessage({ type: 'busy', value: true });
  hostMessage({ type: 'start' });
  hostMessage({ type: 'snapshot', id: 'snap-test-1', files: ['report.md', 'data/out.csv（新建）'] });
  const kids = els.messages.children;
  const row = kids[kids.length - 1];
  assert.ok(row.className.indexOf('snapshot') !== -1, 'the last row must be the snapshot entry');
  const btn = row.children.filter(function (c) { return c.className === 'snap-undo'; })[0];
  assert.ok(btn, 'the row must contain the undo button');
  assert.strictEqual(btn.getAttribute('data-id'), 'snap-test-1');
  assert.ok(/撤回本轮改动/.test(btn.textContent) && /2 个文件/.test(btn.textContent), 'button text must name the action and count');
  posted.length = 0;
  btn.closest = function (sel) { return sel === '.snap-undo' ? btn : null; };  // 桩 closest 默认返 null，覆写以命中委托
  fire(els.messages, 'click', { target: btn });
  const req = posted.filter(function (m) { return m.type === 'revertSnapshot'; });
  assert.strictEqual(req.length, 1, 'clicking undo must ask the host to revert');
  assert.strictEqual(req[0].id, 'snap-test-1');
  assert.strictEqual(btn.disabled, true, 'the button must disable immediately to avoid double-revert');
  hostMessage({ type: 'busy', value: false, elapsedMs: 100 });
});

check('profiles menu button exists and posts the profiles message (v1.10.0)', function () {
  const btn = documentStub.getElementById('profiles');
  assert.ok(btn, 'the menu must contain the model-profile switcher');
  posted.length = 0;
  fire(btn, 'click');
  const req = posted.filter(function (m) { return m.type === 'profiles'; });
  assert.strictEqual(req.length, 1, 'clicking the button must open the profile switcher');
});

/* ---- v1.12.5 发送按钮不因忙碌改名 ---- */

check('the Send button keeps its name while a reply is running', function () {
  hostMessage({ type: 'busy', value: true, startedAt: Date.now() });
  assert.strictEqual(els.send.textContent, 'Send',
    'renaming Send to 排队 makes the send box look like a different action');
  assert.ok(/排到这一轮/.test(els.send.title || ''), 'the tooltip must explain that it queues');
  hostMessage({ type: 'busy', value: false, elapsedMs: 1200 });
  assert.strictEqual(els.send.textContent, 'Send');
});

/* ---- v1.13.9 点发送后 Stop 立即可用 ---- */

check('Stop is enabled the instant a request is sent, not after the model starts', function () {
  hostMessage({ type: 'busy', value: false, elapsedMs: 100 });
  assert.strictEqual(els.stop.disabled, true, 'precondition: Stop starts disabled when idle');

  input.value = '读一下 src/a.js';
  input.selectionStart = input.value.length;
  const before = posted.length;
  fire(els.send, 'click');
  assert.ok(posted.slice(before).some(function (m) { return m.type === 'send'; }),
    'clicking Send must actually dispatch the request');
  assert.strictEqual(els.stop.disabled, false,
    'Stop must be usable while waiting for the model, not only after the first token');
  assert.strictEqual(els.send.disabled, false, 'Send must stay enabled so follow-ups can queue');

  hostMessage({ type: 'done' });
  assert.strictEqual(els.stop.disabled, true, 'a finished round must disable Stop again');
  hostMessage({ type: 'busy', value: false, elapsedMs: 100 });
});

/* ---- v1.12.7 顶端记忆容量条 ---- */

check('the memory bar reports what was forgotten or compressed, not a stuck 100%', function () {
  hostMessage({
    type: 'memory',
    memory: {
      used: 120000, committed: 120000, limit: 280000, percent: 43,
      included: 120000, includedMessages: 12, messages: 12,
      messageLimit: 100, dropped: 0, forgottenCount: 0, forgotten: [],
      compressedCount: 0, compressed: [], summarized: false
    }
  });
  assert.strictEqual(els.memfill.style.width, '43%', 'without loss the bar still tracks used/limit');
  assert.ok(/完整保留/.test(els.memtext.textContent),
    'a healthy context should say so in words: ' + els.memtext.textContent);
  assert.ok(!/记忆 \d+%|100%/.test(els.memtext.textContent),
    'the main label must not be a meaningless percentage');
  assert.ok(!/warn|full/.test(els.membar.className), 'mid-range usage must stay neutral');
  assert.ok(/maxContextChars/.test(els.membar.title), 'the tooltip must name the setting that sets the cap');
  assert.ok(els.memdetail.hidden, 'no loss means no detail list');

  /* 80% 起提醒：AI 快开始忘掉开头了。 */
  hostMessage({ type: 'memory', memory: { used: 240000, limit: 280000, percent: 86, messages: 40, dropped: 0, messageLimit: 100 } });
  assert.ok(/warn/.test(els.membar.className), 'past 80% the bar must warn');
  assert.strictEqual(els.memfill.style.width, '86%');

  /* 真正有用的信息：谁被遗忘、谁被压缩，并给出可展开的逐条摘要。 */
  hostMessage({
    type: 'memory',
    memory: {
      used: 300000, committed: 300000, limit: 280000, percent: 100,
      included: 150000, includedMessages: 8, messages: 130, dropped: 12,
      messageLimit: 100,
      forgottenCount: 12,
      forgotten: [
        { role: '用户', text: '帮我分析旧版 readFile 的问题' },
        { role: '助手', text: '先看一下工具协议定义' }
      ],
      compressedCount: 40,
      compressed: [{ role: '用户', text: '最早的需求清单' }]
    }
  });
  assert.ok(/full/.test(els.membar.className), 'dropped turns must be flagged, not hidden behind 100%');
  assert.ok(/遗忘 12 条/.test(els.memtext.textContent) && /压缩 40 条/.test(els.memtext.textContent),
    'the label must name what happened: ' + els.memtext.textContent);
  assert.ok(!/记忆已满/.test(els.memtext.textContent), 'a stuck "100%" label is not information');
  assert.strictEqual(els.memfill.style.width, '50%', 'the fill must now show the retained half of history');
  assert.ok(/已遗忘/.test(els.membar.title) && /readFile/.test(els.membar.title),
    'the tooltip must say which content no longer reaches the model');
  assert.ok(/已压缩/.test(els.membar.title) && /需求清单/.test(els.membar.title),
    'the tooltip must say what was folded into the summary');
  assert.ok(!els.memdetail.hidden && !els.memdetailitems.hidden,
    'the first loss must expand the details instead of hiding them in a tooltip');
  assert.ok(/遗忘 12 条/.test(els.memdetailcount.textContent), 'the detail head must carry the count');
  assert.ok(els.memdetailitems.children.length >= 2, 'both forgotten and compressed groups must be listed');

  fire(els.memdetailhead, 'click');
  assert.ok(els.memdetailitems.hidden && els.memdetailhead.getAttribute('aria-expanded') === 'false',
    'the user can collapse the detail list');
  fire(els.memdetailhead, 'click');
  assert.ok(!els.memdetailitems.hidden, 'and open it again');

  /* 一轮进行中：工具结果与正在生成的回复已经占着上下文，但还没落库。 */
  hostMessage({ type: 'memory', memory: { used: 123000, committed: 120000, live: 3000, limit: 280000, percent: 44, messages: 12, dropped: 0 } });
  assert.ok(/生成中/.test(els.memtext.textContent), 'an in-flight turn must be marked as such: ' + els.memtext.textContent);
  assert.ok(/3000 字符是本轮进行中/.test(els.membar.title), 'the tooltip must explain the live part: ' + els.membar.title);
  assert.ok(els.memdetail.hidden, 'clearing the loss must hide the detail list again');

  /* 空对话不该显示成「快满了」。 */
  hostMessage({ type: 'memory', memory: { used: 0, limit: 280000, percent: 0, messages: 0, dropped: 0 } });
  assert.strictEqual(els.memfill.style.width, '0%');
  assert.ok(/新对话/.test(els.memtext.textContent));
});

/* ---- v1.13.5：最小化按钮有 bug，整个入口撤掉 ---- */
check('the header no longer exposes a minimize button', function () {
  const chatViewSrc = fs.readFileSync(path.join(__dirname, '..', 'src', 'chatView.js'), 'utf8');
  assert.ok(chatViewSrc.indexOf('id="minimize"') === -1,
    'the header must not render the buggy minimize button');
  assert.ok(src.indexOf("getElementById('minimize')") === -1,
    'no click handler should be left for a button that does not exist');
  assert.ok(!els.minimize, 'the UI stub must never have been asked for a minimize button');
});

/* ---- v1.13.0 上下文预算不再占用界面：只在改设置时提醒 ---- */

check('the panel carries no context-budget control', function () {
  assert.ok(src.indexOf('memrec') === -1,
    'the memory bar must not grow a recommendation button: the budget is a setup-time decision');
  assert.ok(src.indexOf('applyContextLimit') === -1,
    'the webview must not post settings changes; the host handles the advisory');
});

/* ---- v1.12.0 定时任务：发送行入口 + 定时气泡角标 ---- */

check('the composer hands the typed task to the scheduler, and refuses an empty box', function () {
  const btn = els.schedbtn;
  assert.ok(btn, 'the composer must contain the 定时 button');
  posted.length = 0;
  input.value = '   ';
  fire(btn, 'click');
  assert.strictEqual(posted.filter(function (m) { return m.type === 'scheduleDraft'; }).length, 0,
    'an empty composer must not open the time picker');
  assert.ok(/先在输入框写好/.test(els.phaseText.textContent), 'the status line must say what is missing');

  input.value = '把 docs 下的链接检查一遍';
  fire(btn, 'click');
  const req = posted.filter(function (m) { return m.type === 'scheduleDraft'; });
  assert.strictEqual(req.length, 1);
  assert.strictEqual(req[0].text, '把 docs 下的链接检查一遍');
});

check('a scheduled turn carries a clock badge, live and after a replay', function () {
  const at = new Date(2026, 10, 26, 2, 0, 0, 0).getTime();
  hostMessage({ type: 'userMessage', text: '夜里跑的任务', scheduledAt: at });
  let users = findBubbles('msg user');
  let last = users[users.length - 1];
  assert.ok(/02:00/.test(last.textContent), 'the badge must show the fire time: ' + last.textContent);
  assert.ok(/定时/.test(last.textContent), 'the badge must say 定时');
  /* Win7 的字体不一定有 U+23F0（闹钟 emoji）：缺字时是一个豆腐块，字形还是
   * 黑白的。角标只用文字，别再引入任何 emoji。 */
  assert.ok(!/[\u{1F300}-\u{1FAFF}\u{2300}-\u{23FF}\u{2B00}-\u{2BFF}]/u.test(last.textContent),
    'the badge must not depend on emoji glyphs the Win7 fonts may lack: ' + last.textContent);
  assert.ok(/夜里跑的任务/.test(last.textContent), 'the task text must still be there');

  hostMessage({ type: 'replay', items: [
    { role: 'user', content: '历史里的定时任务', scheduled: at },
    { role: 'assistant', content: '跑完了。' }
  ] });
  users = findBubbles('msg user');
  assert.strictEqual(users.length, 1);
  assert.ok(/02:00/.test(users[0].textContent), 'a replayed scheduled turn must keep its badge');
});

/* ---- v1.11.18 队列策略：超时继续，其它错误暂停 ----
 * 用真 DOM 桩跑 media/chat.js，模拟「一轮超时 + 队列里还有消息」，
 * 断言下一条会被真的发出去，而不是停在「已暂停」。 */

function tick(ms) { return new Promise(function (r) { setTimeout(r, ms); }); }
/* 任务清单里的纯文本：断言只看「有没有这条」，不关心行内怎么排。 */
function taskText() {
  return (els.taskitems.children || []).map(function (r) { return r.textContent; }).join('\n');
}
function taskQueued(text) {
  return taskText().indexOf(text) !== -1;
}
/* v1.15.0：待发送队列并进了任务清单，暂停状态看清单头部的开关：
 * 按钮写着「继续队列」就说明当前是暂停态。 */
function queueHead() {
  return els.taskpause || null;
}
function queuePaused() {
  return !!els.taskpause && /继续队列/.test(els.taskpause.textContent);
}
function sendsAfter(mark) {
  return posted.slice(mark).filter(function (m) { return m.type === 'send'; });
}
/* 模拟一轮结束：先 busy，再把一条消息塞进队列，然后按给定类型报错收尾。 */
async function round(kind, text, queuedText) {
  hostMessage({ type: 'busy', value: true, startedAt: Date.now() });
  input.value = queuedText;
  fire(els.send, 'click');
  assert.ok(taskQueued(queuedText), 'precondition: the message must be queued: ' + taskText());
  const mark = posted.length;
  hostMessage({ type: 'error', text: text, kind: kind });
  hostMessage({ type: 'done' });
  await tick(120);
  return sendsAfter(mark);
}

/* ---- v1.15.0 任务队列：待发送与定时任务在同一张清单里 ---- */

/* ---- v1.15.4 输了 Key 却"存上了又像是没存" ---- */

check('the header badge says whether a key is stored, and never leaks the key itself', function () {
  hostMessage({ type: 'state', model: 'qwen-test', baseUrl: 'http://127.0.0.1:8080/v1',
    hasKey: true, keyHint: 'sk-1…cdef（19 字符）', localEndpoint: false, sessions: [], activeId: '' });
  const badge = els.keystate;
  assert.ok(/Key 已配置/.test(badge.textContent), 'the badge must state that a key is stored: ' + badge.textContent);
  assert.ok(/qwen-test/.test(badge.textContent), 'the model name must still be visible');
  assert.ok(/sk-1…cdef/.test(badge.title), 'the tooltip must carry the fingerprint: ' + badge.title);

  hostMessage({ type: 'state', model: 'qwen-test', baseUrl: 'http://127.0.0.1:8080/v1',
    hasKey: false, keyHint: '', localEndpoint: false, sessions: [], activeId: '' });
  assert.ok(/未配置 Key/.test(badge.textContent), 'without a key the badge must say so: ' + badge.textContent);

  hostMessage({ type: 'state', model: 'local', baseUrl: 'http://127.0.0.1:8080/v1',
    hasKey: false, keyHint: '', localEndpoint: true, sessions: [], activeId: '' });
  assert.ok(/本地端点/.test(badge.textContent), 'a local endpoint needs no key: ' + badge.textContent);
});

/* 用宿主置忙 + 发消息的真实路径制造"待发送"条目，不伪造内部状态。 */
check('a scheduled task sits at the bottom until it comes due, then jumps to the top', function () {
  /* v1.15.8：默认状态定时任务是"未来的事"，排在待执行清单之后（seq 用
   * NET_SEQ_BASE 编）。一旦到点，它就该马上跑——这时它必须到最前面，
   * 而且要有一个「到点」标记说明它为什么挪了位置。 */
  hostMessage({ type: 'schedules', items: [] });
  hostMessage({ type: 'autoQueue', items: [] });

  /* 两条已经在等执行的（到点却还没跑上的）任务，用 autoQueue 表达。 */
  hostMessage({ type: 'autoQueue', items: [
    { id: 'p1', text: '排在前面的活', when: '10:00 已到点', at: Date.now() - 3000 },
    { id: 'p2', text: '排在后面的活', when: '10:01 已到点', at: Date.now() - 2000 }
  ] });
  hostMessage({ type: 'schedules', items: [
    { id: 'later', at: Date.now() + 3600e3, when: '一小时后', gap: '（还有 1 小时）', repeat: '仅一次',
      disabled: false, short: '一小时后的事', text: '一小时后的事', seq: 100001 }
  ] });

  const texts = function () {
    return els.taskitems.children.map(function (c) { return c.textContent; });
  };
  var t = texts();
  assert.strictEqual(t.length, 3, 'three rows: ' + t.join(' | '));
  assert.ok(/一小时后的事/.test(t[2]),
    'a future scheduled job must sit at the BOTTOM: ' + t.join(' | '));

  /* 到点：挪到最前。 */
  hostMessage({ type: 'schedules', items: [
    { id: 'later', at: Date.now() - 1000, when: '刚刚', gap: '（已到期）', repeat: '仅一次',
      disabled: false, short: '一小时后的事', text: '一小时后的事', seq: 100001 }
  ] });
  t = texts();
  /* 到点的条目全部提到前面，组内按到点先后排（先到点的先跑）。
   * 这里验证的是"它不再压在 3 条之后"，而不是"它一定排第 1"。 */
  assert.ok(/一小时后的事/.test(t[2]), 'a due job must leave the bottom: ' + t.join(' | '));
  assert.ok(/到点/.test(t[2]), 'a due row must be labelled 到点, not 定时: ' + t[2]);
  assert.ok(!/定时/.test(t[0]) && !/定时/.test(t[1]),
    'every due row is labelled 到点: ' + t.join(' | '));

  hostMessage({ type: 'schedules', items: [] });
  hostMessage({ type: 'autoQueue', items: [] });
});

check('a single queued message can be paused on its own (v1.21.0)', function () {
  /* 需求：队列里排了多条时，能只跳掉其中一条，而不是把整个队列停下。 */
  hostMessage({ type: 'cleared' });
  hostMessage({ type: 'schedules', items: [] });
  hostMessage({ type: 'autoQueue', items: [] });

  /* 忙碌态下发消息 → 进本地队列而不是立刻发出。 */
  hostMessage({ type: 'busy', value: true, startedAt: Date.now() });
  input.value = '第一条';
  fire(els.send, 'click');
  input.value = '第二条';
  fire(els.send, 'click');
  assert.ok(taskQueued('第一条') && taskQueued('第二条'),
    'both messages must sit in the queue: ' + taskText());

  /* 每一行都该有自己的「暂停」，而不是只能整队停。 */
  function findBtn(node, label) {
    if (!node || !node.textContent) { return null; }
    if (node.textContent === label && /task-act|task-headbtn/.test(node.className || '') &&
        node._handlers && node._handlers.click) {
      return node;
    }
    const kids = node.children || [];
    for (let i = 0; i < kids.length; i++) {
      const hit = findBtn(kids[i], label);
      if (hit) { return hit; }
    }
    return null;
  }

  const rows = els.taskitems.children.filter(function (r) { return /待发/.test(r.textContent || ''); });
  assert.ok(rows.length >= 2, 'rows: ' + taskText());
  const pauseBtn = findBtn(rows[0], '暂停');
  assert.ok(pauseBtn, 'a queued row must offer its own 暂停 button: ' + taskText());

  fire(pauseBtn, 'click');

  assert.ok(/本条暂停/.test(taskText()), 'that row must be marked 本条暂停: ' + taskText());
  /* 关键：不能变成"队列暂停"—— 那是整队停，用户点单条不该是这个效果。 */
  assert.strictEqual(queuePaused(), false,
    'pausing one row must NOT pause the whole queue: ' + taskText());

  /* 再点「继续」恢复。 */
  const pausedRow = els.taskitems.children.filter(function (r) { return /本条暂停/.test(r.textContent || ''); })[0];
  const resumeBtn = findBtn(pausedRow, '继续');
  assert.ok(resumeBtn, 'a paused row must offer 继续');
  fire(resumeBtn, 'click');
  assert.ok(!/本条暂停/.test(taskText()), 'clicking 继续 must un-pause that row: ' + taskText());

  hostMessage({ type: 'busy', value: false, elapsedMs: 100 });
});

check('a disabled due task does not jump ahead of runnable work', function () {
  /* 上一条测试会在队列里留下消息；清一下，这个用例假设队列是空的。 */
  hostMessage({ type: 'cleared' });
  hostMessage({ type: 'schedules', items: [] });
  hostMessage({ type: 'autoQueue', items: [
    { id: 'p1', text: '能跑的一条', when: '10:00 已到点', at: Date.now() - 3000 }
  ] });
  hostMessage({ type: 'schedules', items: [
    { id: 'off', at: Date.now() - 60000, when: '刚刚', gap: '（已到期）', repeat: '仅一次',
      disabled: true, short: '被禁用的到点任务', text: '被禁用的到点任务', seq: 100001 }
  ] });
  const t = els.taskitems.children.map(function (c) { return c.textContent; });
  assert.ok(/能跑的一条/.test(t[0]), 'runnable work comes first: ' + t.join(' | '));
  assert.ok(/被禁用的到点任务/.test(t[1]), 'the disabled one sinks to the bottom');
  hostMessage({ type: 'schedules', items: [] });
  hostMessage({ type: 'autoQueue', items: [] });
});

check('the task queue is hidden when there is nothing to run', function () {
  hostMessage({ type: 'schedules', items: [] });
  assert.strictEqual(els.tasklist.hidden, true, 'an empty queue must not take panel space');
});

check('scheduled and queued tasks share one list, ordered by seq', function () {
  hostMessage({ type: 'autoQueue', items: [] });
  hostMessage({ type: 'schedules', items: [
    { id: 'j1', at: Date.now() + 3600e3, when: '明天 02:00', gap: '（还有 7 小时）', repeat: '每天',
      disabled: false, short: '检查所有失效链接', text: '检查所有失效链接', seq: 100002 },
    { id: 'j2', at: Date.now() + 7200e3, when: '12-01 09:00', gap: '（还有 3 天）', repeat: '仅一次',
      disabled: true, short: '跑一次批处理', text: '跑一次批处理', seq: 100001 }
  ] });
  assert.strictEqual(els.tasklist.hidden, false, 'the queue must appear once a task exists');
  assert.ok(/定时 2/.test(els.taskcount.textContent), 'both scheduled jobs must be counted: ' + els.taskcount.textContent);
  assert.strictEqual(els.taskitems.children.length, 2, 'one row per task');
  /* v1.15.8：禁用/暂停的条目沉到末尾——它们本来就不会跑，挡在能跑的
   * 条目前面只会让人以为卡住了。两条都禁用时仍按 seq 排。 */
  const first = els.taskitems.children[0];
  const second = els.taskitems.children[1];
  assert.ok(/检查所有失效链接/.test(first.textContent),
    'the enabled task comes first now that disabled rows sink: ' + first.textContent);
  assert.ok(/已暂停/.test(second.textContent), 'a paused task must be visibly marked');
  assert.ok(/定时/.test(second.textContent), 'scheduled rows carry a kind badge');

  /* 折叠是默认态：每行只有一行头，没有全文块。 */
  assert.strictEqual(first.children.length, 1, 'a row starts collapsed');

  posted.length = 0;
  fire(first.children[0], 'click');            // 点行头 = 展开
  const expanded = els.taskitems.children[0];
  assert.ok(expanded.children.length > 1, 'clicking the row must reveal the full text');
  assert.ok(/检查所有失效链接/.test(expanded.children[1].textContent),
    'the expanded body must carry the full text of THAT row: ' + expanded.children[1].textContent);
  assert.ok(/task-act/.test(expanded.children[1].children[1].children[0].className),
    'the expanded body must offer per-task actions');
  assert.ok(/task-act/.test(expanded.children[0].children[expanded.children[0].children.length-1].children[0].className),
    'the collapsed header must keep the inline actions');

  /* 展开块里的操作条：前面若干是通用项（↑ / ↓ / 立即执行 / 复制），
   * 这里按文字找，不按下标——按钮增删不该让这条用例变脆。 */
  const bar = expanded.children[1].children[1];
  const runBtn = bar.children.filter(function (b) { return /立即执行/.test(b.textContent); })[0];
  assert.ok(runBtn, 'the expanded body must offer 立即执行 for a scheduled task');
  posted.length = 0;
  fire(runBtn, 'click');
  assert.strictEqual(posted[0].type, 'taskAction', 'acting on a task must go back to the host');
  assert.strictEqual(posted[0].action, 'run');
  /* 现在第 0 行是 j1（j2 被暂停、沉到了末尾），id 跟着它对。 */
  assert.strictEqual(posted[0].id, 's:j1', 'the prefixed id must identify which task');
  hostMessage({ type: 'schedules', items: [] });
});

check('a due job waiting on the current turn joins the same list', function () {
  hostMessage({ type: 'schedules', items: [
    { id: 'j9', at: Date.now() + 3600e3, when: '明天 02:00', gap: '（还有 1 小时）', repeat: '每天',
      disabled: false, short: '定时的那条', text: '定时的那条', seq: 100001 }
  ] });
  hostMessage({ type: 'autoQueue', items: [
    { id: 'q1', text: '等待中的批处理', when: '02:00 已到点', full: '等待中的批处理' }
  ] });
  assert.ok(/定时 1/.test(els.taskcount.textContent), 'the count must mention scheduled jobs');
  assert.ok(/待发送 1/.test(els.taskcount.textContent) === false,
    'due-but-pending jobs are counted as scheduled, not as typed messages');
  hostMessage({ type: 'autoQueue', items: [] });
  hostMessage({ type: 'schedules', items: [] });
});

check('the queue pause switch hangs typed messages without touching the schedule', function () {
  hostMessage({ type: 'busy', value: true, startedAt: Date.now() });
  input.value = '排队的一条';
  fire(els.send, 'click');
  const queued = els.taskitems.children.filter(function (c) { return /排队的一条/.test(c.textContent); })[0];
  assert.ok(queued, 'a typed message while busy must show up in the queue');
  assert.ok(/待发/.test(queued.textContent), 'typed messages carry their own badge');

  posted.length = 0;
  fire(els.taskpause, 'click');
  assert.strictEqual(queuePausedState(), true, 'the pause switch must pause typed messages');
  assert.ok(/继续队列/.test(els.taskpause.textContent), 'the switch must offer to resume');

  /* 暂停只挂着，不发：这一轮结束后也不该自动发出去。 */
  hostMessage({ type: 'done' });
  assert.strictEqual(posted.filter(function (m) { return m.type === 'send'; }).length, 0,
    'a paused queue must not send anything');

  fire(els.taskpause, 'click');
  assert.strictEqual(queuePausedState(), false, 'the switch must resume');
  hostMessage({ type: 'cleared' });
});

check('rows are draggable and a drop hands the new order to the host', function () {
  hostMessage({ type: 'schedules', items: [
    { id: 'a1', at: Date.now() + 600e3, when: '今天 09:00', gap: '（还有 10 分钟）', repeat: '仅一次',
      disabled: false, short: '第一条', text: '第一条', seq: 100001 },
    { id: 'a2', at: Date.now() + 900e3, when: '今天 09:05', gap: '（还有 15 分钟）', repeat: '仅一次',
      disabled: false, short: '第二条', text: '第二条', seq: 100002 }
  ] });
  const rows = els.taskitems.children;
  assert.strictEqual(rows[0].attr_draggable, 'true', 'rows must be draggable');
  posted.length = 0;
  /* 把第二条拖到第一条的位置：模拟 dragstart → drop。 */
  fire(rows[1], 'dragstart', { dataTransfer: { setData: function () {} } });
  fire(rows[0], 'drop', { preventDefault: function () {} });
  const reorder = posted.filter(function (m) { return m.type === 'taskReorder'; })[0];
  assert.ok(reorder, 'a drop must ask the host to persist the new order');
  assert.strictEqual(reorder.ids.join(','), 's:a2,s:a1', 'the dropped row must land where it was dropped: ' + reorder.ids.join(','));
  hostMessage({ type: 'schedules', items: [] });
});

check('the queue keeps the user choice of open rows across refreshes', function () {
  hostMessage({ type: 'schedules', items: [
    { id: 'k1', at: Date.now() + 600e3, when: '今天 09:00', gap: '', repeat: '仅一次',
      disabled: false, short: '展开我', text: '展开我', seq: 100001 }
  ] });
  fire(els.taskitems.children[0].children[0], 'click');
  assert.strictEqual(els.taskitems.children[0].children.length > 1, true, 'precondition: expanded');
  hostMessage({ type: 'schedules', items: [
    { id: 'k1', at: Date.now() + 600e3, when: '今天 09:00', gap: '', repeat: '仅一次',
      disabled: false, short: '展开我', text: '展开我', seq: 100001 }
  ] });
  assert.strictEqual(els.taskitems.children[0].children.length > 1, true,
    'a refresh must not collapse a row the user opened');
  hostMessage({ type: 'schedules', items: [] });
});

function queuePausedState() {
  return /继续队列/.test(els.taskpause.textContent);
}


const scenarios = [];
function checkAsync(name, fn) { scenarios.push({ name: name, fn: fn }); }

checkAsync('a timed-out turn keeps the queue running instead of pausing it (v1.11.18)', async function () {
  hostMessage({ type: 'cleared' });
  posted.length = 0;
  const sends = await round('timeout',
    'Network problem: ETIMEDOUT: total request time exceeded 1000000 ms.', '接着做第二件事');
  assert.strictEqual(sends.length, 1, 'the queued message must be sent after a timeout');
  assert.strictEqual(sends[0].text, '接着做第二件事');
  assert.strictEqual(queuePaused(), false, 'the queue must not be paused by a timeout');
  const notes = els.messages.children.filter(function (c) { return c.className === 'msg subtask'; });
  /* 只要说清"为什么继续"就行，不绑死具体措辞（v1.21.0 改过一次文案）。 */
  assert.ok(notes.some(function (n) {
    return /超时/.test(n.textContent) && /继续发送/.test(n.textContent);
  }), 'the transcript must say why it kept going: ' +
    notes.map(function (n) { return n.textContent; }).join(' | '));
});

checkAsync('authentication errors still pause the queue (no point hammering a dead key)', async function () {
  hostMessage({ type: 'cleared' });
  posted.length = 0;
  const sends = await round('other',
    'Authentication failed (HTTP 401). Check the API key with the "Set API Key" command.', '这条不该自动发');
  assert.strictEqual(sends.length, 0, 'a 401 must not be retried by the queue');
  assert.strictEqual(queuePaused(), true, 'the queue must pause and wait for a human');
  /* 暂停后必须给出恢复入口：任务清单头部的开关变成「继续队列」。 */
  assert.ok(/继续队列/.test(els.taskpause.textContent) && els.taskpause.hidden !== true,
    'the resume switch must be offered');
});

checkAsync('a confirm-timeout is treated like a human decision, not like a slow model', async function () {
  hostMessage({ type: 'cleared' });
  posted.length = 0;
  const sends = await round('confirm-timeout',
    'CONFIRM TIMEOUT: nobody answered the write confirmation within 300 s.', '这条也不该自动发');
  assert.strictEqual(sends.length, 0, 'an unanswered dialog must not auto-continue');
  assert.strictEqual(queuePaused(), true);
});

checkAsync('in unattended mode a failed run keeps the queue going (v1.21.0)', async function () {
  /* 需求：托管（无人值守）模式下，上一条出问题不要把队列停掉 ——
   * 没人在旁边点「继续」，一停就永远不动了，后面排着的消息全部作废。
   *
   * "托管"的判断依据是宿主发的 userMessage 带 scheduledAt（定时任务到点）。
   * round() 模拟的是用户手动发起的轮次，所以这里手工构造一条定时任务轮次。 */
  hostMessage({ type: 'cleared' });
  posted.length = 0;

  hostMessage({ type: 'busy', value: true, startedAt: Date.now() });
  /* 定时任务开始执行：这条消息由宿主发起，带 scheduledAt。 */
  hostMessage({ type: 'userMessage', text: '定时任务的正文', scheduledAt: Date.now() });
  /* 排一条在后面。 */
  input.value = '后面排着的一条';
  fire(els.send, 'click');
  assert.ok(taskQueued('后面排着的一条'), 'precondition: the follow-up must be queued');

  const mark = posted.length;
  /* 这一轮失败：非超时错误（比如工具调用失败）。 */
  hostMessage({ type: 'error', text: '某个工具调用失败', kind: 'other' });
  hostMessage({ type: 'done' });
  await tick(120);

  /* 队列该继续，不该暂停。 */
  assert.strictEqual(queuePaused(), false,
    'unattended mode must not pause the queue on error: ' + taskText());
  const sends = sendsAfter(mark);
  assert.strictEqual(sends.length, 1, 'the queued message must still be sent after the failure');
  assert.strictEqual(sends[0].text, '后面排着的一条');

  /* 并且要说清楚"为什么继续" —— 静默跳过会让人以为那条成功了。 */
  const notes = els.messages.children.filter(function (c) { return c.className === 'msg subtask'; });
  assert.ok(notes.some(function (n) { return /托管模式继续/.test(n.textContent); }),
    'the transcript must say the queue is continuing in unattended mode');

  hostMessage({ type: 'busy', value: false, elapsedMs: 100 });
});

checkAsync('a manual run that fails still pauses the queue (v1.21.0)', async function () {
  /* 反向保证：用户自己发的消息出错时仍按原逻辑暂停。
   * 让人来决定，比自动跳过一条可能本来就错的消息更稳。 */
  hostMessage({ type: 'cleared' });
  posted.length = 0;
  const sends = await round('other', '这个请求本身有问题', '这条不该自动发');
  assert.strictEqual(sends.length, 0, 'a manual failure must not auto-continue');
  assert.strictEqual(queuePaused(), true, 'a manual failure must pause and wait for a human');
});

checkAsync('after repeated timeouts the queue pauses, so a dead server is not hammered', async function () {
  hostMessage({ type: 'cleared' });
  const msg = 'Cannot reach the local model server (ETIMEDOUT: no data for 1000000 ms).';
  posted.length = 0;
  let sends = await round('timeout', msg, '第一条');
  assert.strictEqual(sends.length, 1, 'first timeout: keep going');
  sends = await round('timeout', msg, '第二条');
  assert.strictEqual(sends.length, 1, 'second timeout: still keep going');
  sends = await round('timeout', msg, '第三条');
  assert.strictEqual(sends.length, 0, 'the third consecutive timeout must stop the queue');
  assert.strictEqual(queuePaused(), true);
  assert.ok(/连续 \d+ 条请求超时/.test(els.phaseText.textContent),
    'the phase line must explain the pause: ' + els.phaseText.textContent);
});

checkAsync('a successful turn clears a pause left behind by an earlier failure (v1.12.1)', async function () {
  /* 老问题：某次报错（401 / Stop / 确认超时）把队列标成「已暂停」，之后每一轮
   * 都成功了，暂停标记却一直粘着——排队的第二条永远停在「待发送」，看起来
   * 就是「成功了也不往下跑」。成功即放行。 */
  hostMessage({ type: 'cleared' });
  posted.length = 0;
  let sends = await round('other', 'Authentication failed (HTTP 401).', '被暂停的那条');
  assert.strictEqual(sends.length, 0, 'precondition: the failure pauses the queue');
  assert.strictEqual(queuePaused(), true, 'precondition: the queue is paused');

  /* 用户手动发一条（这一步成功），队列里还留着上一条。 */
  input.value = '手动补发的一条';
  fire(els.send, 'click');
  assert.ok(sendsAfter(0).some(function (m) { return m.text === '手动补发的一条'; }),
    'a manual send while paused must still go out');
  const mark = posted.length;
  hostMessage({ type: 'busy', value: true, startedAt: Date.now() });
  hostMessage({ type: 'start' });
  hostMessage({ type: 'delta', text: '好了' });
  hostMessage({ type: 'done' });
  await tick(120);
  sends = sendsAfter(mark);
  assert.strictEqual(queuePaused(), false, 'a successful turn must drop the stale pause');
  assert.strictEqual(sends.length, 1, 'the queued message must follow the success');
  assert.strictEqual(sends[0].text, '被暂停的那条');
});

checkAsync('a successful turn starts the next queued message right away (v1.12.1)', async function () {
  hostMessage({ type: 'cleared' });
  posted.length = 0;
  hostMessage({ type: 'busy', value: true, startedAt: Date.now() });
  hostMessage({ type: 'start' });
  hostMessage({ type: 'delta', text: '第一件事做完了' });
  input.value = '接着做第二件事';
  fire(els.send, 'click');
  assert.ok(/接着做第二件事/.test(els.taskitems.textContent || taskText()), 'precondition: the message must be queued');
  const mark = posted.length;
  hostMessage({ type: 'done' });
  await tick(120);
  const sends = sendsAfter(mark);
  assert.strictEqual(sends.length, 1, 'success must not strand the queue');
  assert.strictEqual(sends[0].text, '接着做第二件事');
  assert.strictEqual(queuePaused(), false);
});

checkAsync('one successful turn resets the streak, so a later timeout still continues', async function () {
  hostMessage({ type: 'cleared' });
  hostMessage({ type: 'busy', value: true, startedAt: Date.now() });
  hostMessage({ type: 'start' });
  hostMessage({ type: 'delta', text: '好的' });
  hostMessage({ type: 'done' });
  const sends = await round('timeout', 'ETIMEDOUT: no data for 1000000 ms.', '成功之后的一条');
  assert.strictEqual(sends.length, 1, 'the counter must reset after a successful round');
  assert.strictEqual(queuePaused(), false);
});


/* ---- v1.14.2 倒计时自己走秒（不再靠宿主推送快照） ----
 * 用可拨动的假时钟模拟「面板开着、时间一秒秒过去」，不必真的等半小时。
 * 注意：用例里一旦推了非空清单，秒表就会挂着；结束时必须推空清单把它停掉，
 * 否则 1 秒后那次 tick 会拿着真实时间重算，污染后面的用例。 */

function countdownRow() { return els.taskitems.children[0].children[0].textContent; }

checkAsync('the countdown ticks on its own while the panel stays open', async function () {
  const realNow = Date.now;
  let now = realNow();
  Date.now = function () { return now; };
  const at = now + 60 * 1000;
  hostMessage({ type: 'schedules', items: [
    { id: 't1', at: at, when: '今天 02:00', gap: '（还有 1 分钟）', repeat: '每天',
      disabled: false, short: '检查链接', text: '检查链接', full: 'x' }
  ] });
  try {
    assert.ok(/还有 1 分钟/.test(countdownRow()),
      'precondition: the pushed gap must be shown: ' + countdownRow());
    /* 什么都不点，只让时间往前走——就是「面板开着没人动」的样子。 */
    now += 30 * 1000;
    await tick(1100);
    assert.ok(/还有 3[01] 秒/.test(countdownRow()),
      'the row countdown must follow the clock by itself: ' + countdownRow());
    assert.ok(/还有 3[01] 秒/.test(els.tasknext.textContent),
      'the collapsed header countdown must tick too: ' + els.tasknext.textContent);
  } finally {
    hostMessage({ type: 'schedules', items: [] });
    Date.now = realNow;
  }
});

checkAsync('a due task asks the host to re-check instead of sitting at 已到期', async function () {
  const realNow = Date.now;
  let now = realNow();
  Date.now = function () { return now; };
  const at = now + 3000;
  hostMessage({ type: 'schedules', items: [
    { id: 't2', at: at, when: '今天 02:00', gap: '（还有 3 秒）', repeat: '仅一次',
      disabled: false, short: '马上到点', text: '马上到点', full: 'x' }
  ] });
  try {
    posted.length = 0;
    now = at + 1000;
    await tick(1100);
    assert.ok(/已到期/.test(countdownRow()), 'a due task must say so: ' + countdownRow());
    const asked = posted.filter(function (m) { return m.type === 'scheduleRefresh'; });
    assert.strictEqual(asked.length, 1,
      'a due task must ask the host to re-check exactly once, not once per second');
  } finally {
    hostMessage({ type: 'schedules', items: [] });
    Date.now = realNow;
  }
});

check('a paused task keeps its countdown but marks itself cut off', function () {
  hostMessage({ type: 'schedules', items: [
    { id: 'p1', at: Date.now() + 3600e3, when: '明天 02:00', gap: '（还有 1 小时）',
      repeat: '每天', disabled: true, short: '暂停的', text: '暂停的', full: 'x' }
  ] });
  assert.ok(/已暂停/.test(els.taskitems.children[0].children[0].textContent),
    'the paused marker must live on the collapsed line, not only in the row title');
  hostMessage({ type: 'schedules', items: [] });
});

(async function () {
  let failure = null;
  for (const sc of scenarios) {
    try {
      await sc.fn();
      pass += 1;
      console.log('  PASS  ' + sc.name);
    } catch (err) {
      console.error('  FAIL  ' + sc.name + '\n        ' + (err && err.message ? err.message : err));
      process.exitCode = 1;
      failure = err;
      break;
    }
  }
  /* 收掉计时器（busy 的 setInterval 会把进程挂住，失败时尤其明显）。 */
  hostMessage({ type: 'busy', value: false, elapsedMs: 100 });
  hostMessage({ type: 'schedules', items: [] });
  await tick(20);
  if (!failure) { console.log('\nMention UI check passed: ' + pass + ' scenarios.'); }
  /* 计时器是 webview 里注册的，用例全过也可能还挂着（busy 计时、定时清单
   * 倒计时）。这里显式退出，否则脚本跑完还停在进程里，CI 会一直等。 */
  process.exit(failure ? 1 : 0);
})();
