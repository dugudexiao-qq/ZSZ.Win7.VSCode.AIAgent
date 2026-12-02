'use strict';

/*
 * 边界与对抗测试（v1.16.1）。
 *
 * eval-skills.js 测的是"典型场景对不对"，这个脚本专门找反例：
 *   - 看似相关但实际不该注入的（误判）
 *   - 多技能同时命中的（会不会叠加过多）
 *   - 触发词被别的词误伤（如 join 命中 joining）
 *   - 中英混写、标点、全角的边界情况
 *
 *   node scripts/eval-skills-edge.js
 */

const skills = require('../src/skills');

let fails = 0;
function expect(name, text, want, note) {
  const got = skills.renderSkills({ text: text }).ids;
  const ok = JSON.stringify(got.slice().sort()) === JSON.stringify(want.slice().sort());
  if (!ok) { fails += 1; }
  const shown = text.length > 40 ? text.slice(0, 40) + '…(' + text.length + ')' : text;
  console.log((ok ? '  OK   ' : '  FAIL ') + name.padEnd(34) + ' "' + shown + '"');  
  if (!ok) {
    console.log('         期望 [' + want.join(',') + ']  实际 [' + got.join(',') + ']' +
      (note ? '  (' + note + ')' : ''));
  }
}

console.log('=== A) 反向：看似相关但不该注入 ===');
/* "改名"不一定是批量操作：改一个函数名不需要"先 grep 全量再改"。 */
expect('单个函数改名', '把这个函数改名成 parseConfig', [], '不是批量');
expect('改一个变量名', '变量名拼错了，改一下', [], '不是批量');
/* "索引"在代码语境里是数组下标，不是数据库索引。 */
expect('数组索引越界', '数组索引越界了', [], '代码语境');
/* "上下文"在代码里也可能是别的意思，但这是可接受的命中。 */
expect('文档上下文', '看看这段文档的上下文', [], '文档语境');

console.log('');
console.log('=== B) 多技能同时命中：会不会叠加过多 ===');
expect('数据库迁移 + 批量改', '数据库要迁移，批量改所有文件里的表名',
  ['sql-review', 'batch-edit'], '两条都相关，允许叠加');
expect('Win7 + 命令', 'Win7 的 cmd 命令怎么写', ['win7-shell'], '只有一条');

console.log('');
console.log('=== C) 触发词被别的词误伤 ===');
/* \b 边界如果配错了，join 会命中 joining、joining 之外的东西。 */
expect('joining 不该算 JOIN', 'this is joining two lists', [], '英文单词边界');
expect('reindex 不该算索引', 'call reindex() first', [], '英文前缀');
/* SQL 全大写要命中。 */
/* 原样本 'SELECT * FROM t' 不含任何关键词，是测试写错了；换成带 SQL_ 前缀的
 * 标识符，专门验证 \b 把下划线当 word character 导致失配的那一类。 */
expect('全大写 SQL 前缀', 'SELECT * FROM t WHERE SQL_NOTE IS NULL', ['sql-review'], '下划线边界');
/* 孤立的 SELECT 不算 SQL 场景：正则要求 SELECT ... FROM 的完整结构，
 * 避免'选中这一行'之类的日常说法误命中。 */
expect('孤立的 SELECT', 'SELECT 这一行', [], '不完整结构不注入');

console.log('');
console.log('=== D) 中英混写、标点、全角 ===');
expect('中英混写', '帮我看下这个SQL', ['sql-review'], '无空格');
expect('全角括号', '（慢查询优化）', ['sql-review'], '全角标点');
expect('中文句号', '数据库建表。', ['sql-review'], '句号结尾');
expect('英文句号紧贴', 'index.sql', ['sql-review'], '文件名带 sql');

console.log('');
console.log('=== E) 超长文本不会崩 ===');
const long = '这是一段很长的文本。'.repeat(2000);
expect('2000 次重复', long, [], '不该命中');
const longWithHit = long + '慢查询';
expect('长文本末尾命中', longWithHit, ['sql-review'], '要能命中');
console.log('  长文本长度: ' + long.length + ' 字符，处理正常');

console.log('');
console.log('=== F) 病态输入不抛异常 ===');
[{}, { text: null }, { text: 123 }, { text: '' }].forEach(function (input, i) {
  try {
    const r = skills.renderSkills(input);
    console.log('  OK   输入 #' + i + ' -> ' + JSON.stringify(r.ids));
  } catch (e) {
    fails += 1;
    console.log('  FAIL 输入 #' + i + ' 抛异常: ' + e.message);
  }
});

console.log('');
if (fails === 0) {
  console.log('全部通过');
} else {
  console.log(fails + ' 项未通过');
}
process.exitCode = fails === 0 ? 0 : 1;
