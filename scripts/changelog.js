'use strict';

/*
 * Pull one version's changelog entry out of README.md so release notes carry
 * the real highlights instead of the generic install template.
 *
 * README stores the history as markdown bullets:
 *
 *   <details>
 *   <summary>各版本更新内容</summary>
 *
 *   - **v1.23.0**：**一句话亮点**。
 *     - 细节一
 *     - 细节二
 *   - **v1.22.1**：**上一版亮点**。
 *     ...
 *   </details>
 *
 * `extract(readme, version)` returns the matching bullet plus its indented
 * sub-bullets, de-indented to top level so it renders as release markdown:
 *
 *   **v1.23.0**：**一句话亮点**。
 *   - 细节一
 *   - 细节二
 *
 * Returns null when the version has no entry (e.g. a hotfix tagged without a
 * README line) so callers can fall back to their old behaviour.
 */

/* Match only the top-level version bullet, never an indented mention of a
 * version inside somebody else's text. Version numbers are dotted digits. */
function bulletFor(readme, version) {
  const lines = String(readme || '').split(/\r?\n/);
  const head = new RegExp('^-\\s+\\*\\*v' + version + '\\*\\*');
  const anyVersion = /^-\s+\*\*v\d+\.\d+\.\d+\*\*/;

  let start = -1;
  for (let i = 0; i < lines.length; i++) {
    if (head.test(lines[i])) { start = i; break; }
  }
  if (start < 0) return null;

  const out = [lines[start]];
  for (let i = start + 1; i < lines.length; i++) {
    const line = lines[i];
    /* next version's bullet, or the end of the <details> block, ends ours. */
    if (anyVersion.test(line)) break;
    if (/^\s*<\/details>/.test(line)) break;
    if (/^##\s/.test(line)) break;
    /* A non-indented, non-blank line can't belong to this bullet either. */
    if (line.trim() && !/^\s+/.test(line)) break;
    out.push(line);
  }

  /* Drop trailing blank lines, then de-indent sub-bullets to top level. */
  while (out.length && !out[out.length - 1].trim()) out.pop();
  return out.map(function (line) { return line.replace(/^\s{2,}/, ''); }).join('\n');
}

module.exports = { extract: bulletFor };
