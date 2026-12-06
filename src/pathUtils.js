'use strict';

const path = require('path');

function isPathInside(root, target) {
  if (!root || !target) { return false; }
  const resolvedRoot = path.resolve(root);
  const resolvedTarget = path.resolve(resolvedRoot, String(target));
  const rel = path.relative(resolvedRoot, resolvedTarget);
  if (path.isAbsolute(rel)) { return false; }
  if (rel === '..' || rel.indexOf('..' + path.sep) === 0) { return false; }
  return true;
}

/* v1.19.3：按"码位"安全截断。
 *
 * 原来的实现是 value.slice(0, limit)，按 UTF-16 码元切 —— 只要切点正好落在
 * 一个 emoji 或其它增补平面字符（都是代理对，占 2 个码元）中间，就会留下
 * 一个孤立的 \uD83D 之类。这种字符：
 *   · 界面上渲染成 �；
 *   · 写进文件就是实打实的乱码；
 *   · 拼进 JSON 再发给模型，有些网关会直接判为非法编码。
 *
 * 中文不会踩到（BMP 内字符占 1 个码元），所以这个问题平时不显形，
 * 一旦用户在代码/日志里带 emoji 就会冒出来 —— 典型的"偶发乱码"来源。
 *
 * 修法：切点若落在代理对的下半区（\uDC00-\uDFFF），退一个码元。
 * 只在必要时退，不影响正常长度。 */
function safeSliceEnd(text, end) {
  const s = String(text);
  if (end <= 0) { return 0; }
  if (end >= s.length) { return s.length; }
  const code = s.charCodeAt(end - 1);
  /* 0xD800-0xDBFF 是高代理：说明切点正好在高代理之后、低代理之前，
   * 把高代理留在前半段就会孤立它，退回去。 */
  if (code >= 0xD800 && code <= 0xDBFF) { return end - 1; }
  return end;
}

function safeSliceStart(text, start) {
  const s = String(text);
  if (start <= 0) { return 0; }
  if (start >= s.length) { return s.length; }
  const code = s.charCodeAt(start);
  /* 起点落在低代理上：它会失去前面那个高代理，往后挪一个。 */
  if (code >= 0xDC00 && code <= 0xDFFF) { return start + 1; }
  return start;
}

function truncate(text, maxChars) {
  const value = String(text === undefined || text === null ? '' : text);
  const limit = Number(maxChars) || 12000;
  if (value.length <= limit) { return value; }
  const cut = safeSliceEnd(value, limit);
  return value.slice(0, cut) + '\n[...truncated ' + (value.length - cut) + ' chars]';
}

/* Keep the head AND the tail. A source file's first lines carry imports and
 * declarations, its last lines carry the closing structure; cutting only the
 * tail told a small model nothing about how the file ends. 70/30 split keeps
 * the beginning readable and still shows where the file stops. */
function truncateMiddle(text, maxChars) {
  const value = String(text === undefined || text === null ? '' : text);
  const limit = Number(maxChars) || 4000;
  if (value.length <= limit) { return value; }
  const marker = '\n[...truncated ';
  const tailLen = Math.max(200, Math.floor(limit * 0.3));
  const headLen = Math.max(200, limit - tailLen - 40);
  /* 头尾两边都可能切在代理对中间，各让一格（v1.19.3）。 */
  const headEnd = safeSliceEnd(value, headLen);
  const tailStart = safeSliceStart(value, value.length - tailLen);
  const dropped = tailStart - headEnd;
  return value.slice(0, headEnd) + marker + dropped + ' chars...]\n' + value.slice(tailStart);
}

/* v1.19.3：截断到 N 个字符，但不留"已截断"标记、不加提示。
 *
 * 用于界面上的预览、日志、报错摘要 —— 这些地方只要"前 N 个字"，
 * 不需要告诉读者"后面还有"。但同样不能切在代理对中间，
 * 否则界面会冒出 �。 */
function clip(text, maxChars) {
  const value = String(text === undefined || text === null ? '' : text);
  const limit = Number(maxChars) || 0;
  if (limit <= 0 || value.length <= limit) { return value; }
  return value.slice(0, safeSliceEnd(value, limit));
}

module.exports = {
  isPathInside: isPathInside,
  truncate: truncate,
  truncateMiddle: truncateMiddle,
  clip: clip,
  safeSliceEnd: safeSliceEnd,
  safeSliceStart: safeSliceStart
};
