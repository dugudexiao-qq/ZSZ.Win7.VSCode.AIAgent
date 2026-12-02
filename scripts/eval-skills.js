'use strict';

/*
 * 技能分层的效果评测（v1.16.1）。
 *
 * 这个脚本回答三个问题，全部用真实代码跑，不猜：
 *   1. 该命中的对话，技能有没有命中？（召回率 —— 漏了技能等于没写）
 *   2. 不该命中的对话，会不会误注入？（精确率 —— 误注入比不注入更糟）
 *   3. 提示词到底省了多少字？（分层的实际收益）
 *
 *   node scripts/eval-skills.js
 */

const skills = require('../src/skills');
const lessons = require('../src/lessons');
const rules = require('../src/rules');

/* 样本：每类给 3 条，涵盖正式说法、口语说法、带上下文的追问。 */
const CASES = [
  { expect: 'sql-review', texts: [
    '帮我看看这条慢查询怎么优化',
    '这个 JOIN 是不是没走索引',
    '数据库表要加个字段，迁移脚本怎么写'
  ] },
  { expect: 'win7-shell', texts: [
    '这个 dmp 文件怎么打开',
    '批处理里中文全乱码了',
    'cmd 下这个命令报错'
  ] },
  { expect: 'batch-edit', texts: [
    '批量重命名所有文件',
    '我要重构一下这个模块',
    '把所有文件里的旧名字都换掉'
  ] },
  { expect: 'context-budget', texts: [
    '上下文预算调到多少合适',
    'maxContextChars 设成多少',
    '历史条数上限是多少'
  ] }
];

/* 不该命中任何领域技能的样本 —— 这些是"闲聊/无关任务"。 */
const NEGATIVE = [
  '今天天气不错',
  '帮我写个 README',
  '这段代码的空格格式不对',
  '你好',
  '继续',
  '把这个函数改名成 parseConfig'
];

function pct(a, b) { return b === 0 ? '—' : ((a / b) * 100).toFixed(0) + '%'; }

let hit = 0;
let total = 0;
console.log('=== 1) 召回率：该命中的有没有命中 ===');
CASES.forEach(function (c) {
  c.texts.forEach(function (t) {
    total += 1;
    const got = skills.renderSkills({ text: t }).ids;
    const ok = got.indexOf(c.expect) !== -1;
    if (ok) { hit += 1; }
    console.log((ok ? '  OK   ' : '  MISS ') + '[' + c.expect + '] ' + t +
      (ok ? '' : '   -> 实际: ' + (got.length ? got.join(',') : '(无)')));
  });
});
console.log('召回率: ' + hit + '/' + total + ' = ' + pct(hit, total));

console.log('');
console.log('=== 2) 精确率：无关对话会不会误注入领域技能 ===');
let falsePos = 0;
NEGATIVE.forEach(function (t) {
  const got = skills.renderSkills({ text: t }).ids;
  if (got.length) {
    falsePos += 1;
    console.log('  FALSE+ "' + t + '" -> ' + got.join(','));
  } else {
    console.log('  OK     "' + t + '" -> (无)');
  }
});
console.log('误注入: ' + falsePos + '/' + NEGATIVE.length);

console.log('');
console.log('=== 3) 提示词体积：分层前后对比 ===');
const base = {
  basePrompt: '你是内网编程助手。',
  constraints: { readOnly: false, planMode: 'off', deniedTools: [], allowedReadGlobs: ['**/*'], subtaskMode: true },
  rules: []
};
const bare = rules.compileSystemPrompt(base).length;
const withSql = rules.compileSystemPrompt(Object.assign({}, base, {
  skillSection: skills.renderSkills({ text: '这个慢查询怎么优化' }).text
})).length;
const withAll = rules.compileSystemPrompt(Object.assign({}, base, {
  /* 模拟"不分层"的老做法：把全部技能都塞进去。 */
  skillSection: skills.SKILLS.map(function (s) { return s.text; }).join('\n\n')
})).length;

console.log('  基础提示（不含技能）        : ' + bare + ' 字符');
console.log('  分层后（只注入 SQL 技能）   : ' + withSql + ' 字符  (+' + (withSql - bare) + ')');
console.log('  不分层（全部技能）          : ' + withAll + ' 字符  (+' + (withAll - bare) + ')');
console.log('  单轮节省                    : ' + (withAll - withSql) + ' 字符');

console.log('');
console.log('=== 4) 经验召回：注入条数与节省 ===');
const LIST = lessons.normalizeLessons([
  { id: 'not-found', text: '目标文件不存在时改用 createFile（自动建父目录），saveText 只改写已有文件。' },
  { id: 'is-directory', text: 'path 指向了目录：写文件要给到具体文件名，列目录用 listFiles。' },
  { id: 'binary', text: '读不了二进制：改用 runCommand 的 Get-Content / certutil / Copy-Item。' },
  { id: 'outside-workspace', text: '文件工具只接受工作区内相对路径，工作区外改用 runCommand。' },
  { id: 'encoding', text: '命令输出中文乱码是编码问题：加 -Encoding UTF8，或先 chcp 65001。' },
  { id: 'ps-quote', text: 'PowerShell 字符串拼接一律用单引号，不要用反斜杠转义双引号。' },
  { id: 'command-not-found', text: '命令不存在先用 where / Get-Command 确认可执行名。' },
  { id: 'arg-missing', text: '工具调用必须带 args.xxx，空参数会被直接拒绝。' },
  { id: 'unknown-tool', text: '工具名只能取已有清单里的，不能自造。' },
  { id: 'hand-1', text: '这个项目一律用 pnpm，不要用 npm。' }
]);
const scenarios = [
  ['读文件报错', '帮我读一下 config/settings.json，报错了'],
  ['命令乱码', '这个命令输出全是乱码'],
  ['闲聊', '你好'],
  ['无上下文', '']
];
scenarios.forEach(function (s) {
  const r = lessons.recallLessons(LIST, { text: s[1] });
  console.log('  ' + s[0].padEnd(8) + ': 注入 ' + r.list.length + '/' + LIST.length +
    ' 条  [' + r.ids.join(', ') + ']');
});

console.log('');
console.log('=== 5) 模糊措辞检查 ===');
const vague = skills.findVagueWording();
console.log(vague.length ? '  发现: ' + JSON.stringify(vague) : '  无（全部技能文本都是明确指令）');

process.exitCode = (hit === total && falsePos === 0) ? 0 : 1;
