'use strict';
const fs = require('fs');
const p = 'scripts/smoke-host.js';
let s = fs.readFileSync(p, 'utf8');

const oldBlock = `  /* 关掉无人值守：定时任务就该像手动那一轮一样弹窗等确认，没人点就超时不动。 */
  settings['win7Agent.scheduledUnattended'] = false;
  settings['win7Agent.confirmTimeoutMs'] = 300;
  scriptedResponses.length = 0;
  scriptedResponses.push('{"tool":"createFile","args":{"path":"guarded.txt","text":"不该被写"}}');
  scriptedResponses.push('没等到确认，先停。');
  events.length = 0;
  neverResolveWarning = true;
  const guarded = await Promise.race([
    registeredProvider.runScheduled('这条要人确认', { at: Date.now() }),
    new Promise(function (r) { setTimeout(function () { r('__HUNG__'); }, 8000); })
  ]);
  neverResolveWarning = false;
  assert.notStrictEqual(guarded, '__HUNG__');
  assert.ok(events.some(function (e) { return e.type === 'awaiting'; }),
    'with scheduledUnattended=false the run must still ask');
  assert.ok(!fsmod.existsSync(path.join(schedRoot, 'guarded.txt')),
    'the write must wait for a human when unattended mode is off');`;

const newBlock = `  /* 关掉无人值守：定时任务就该像手动那一轮一样弹窗等确认，没人点就超时不动。
   * v1.15.3 起写入不再单独确认，所以这里改用「命令确认」验证同一条路径——
   * 无人值守要覆盖的是所有确认弹窗，不只是写入那一种。 */
  settings['win7Agent.scheduledUnattended'] = false;
  settings['win7Agent.confirmTimeoutMs'] = 300;
  settings['win7Agent.constraints.allowShell'] = true;
  scriptedResponses.length = 0;
  scriptedResponses.push('{"tool":"runCommand","args":{"shell":"powershell","command":"echo guarded"}}');
  scriptedResponses.push('没等到确认，先停。');
  events.length = 0;
  neverResolveWarning = true;
  const guarded = await Promise.race([
    registeredProvider.runScheduled('这条要人确认', { at: Date.now() }),
    new Promise(function (r) { setTimeout(function () { r('__HUNG__'); }, 8000); })
  ]);
  neverResolveWarning = false;
  assert.notStrictEqual(guarded, '__HUNG__');
  assert.ok(events.some(function (e) { return e.type === 'awaiting'; }),
    'with scheduledUnattended=false the run must still ask before running a command');
  assert.ok(!events.some(function (e) { return e.type === 'tool' && /guarded/.test(String(e.text || '')); }),
    'the command must wait for a human when unattended mode is off');
  delete settings['win7Agent.constraints.allowShell'];`;

if (s.indexOf(oldBlock) < 0) { throw new Error('block not found'); }
s = s.replace(oldBlock, newBlock);
fs.writeFileSync(p, s);
console.log('ok');
