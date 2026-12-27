import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { execFileSync } from 'node:child_process';
import { handleContextMonitor } from '../hooks/context-monitor.mjs';
import { decideStopGate } from '../hooks/stop-gate.mjs';
import { runRollover } from './craft-handoff.mjs';
import { validateContent } from './handoff.mjs';
import { resolveRuntimeTmpDir } from './lib/runtime-paths.mjs';

function fixture(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'task-brief-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const root = path.join(home, 'repo');
  fs.mkdirSync(root);
  const env = { XDG_STATE_HOME: home, SC_SESSION_ID: 'case' };
  const input = { cwd: root, session_id: 'case' };
  const prompt = text => handleContextMonitor({ ...input, hook_event_name: 'UserPromptSubmit', prompt: text }, { env });
  return { root, home, env, input, prompt };
}

test('task boundaries recommend a blank session without copying new instructions into prior work', async t => {
  const { root, env, prompt, input } = fixture(t);
  assert.deepEqual(prompt('不要换任务，继续'), {});
  prompt('目标：修复工单查询。禁止改接口签名。');
  assert.match(prompt('换个需求，处理账单').systemMessage, /空白会话/);
  assert.equal(decideStopGate(input, { env }).continue, true);
  const result = await runRollover({ root }, { env });
  const brief = fs.readFileSync(path.resolve(root, result.handoffPath), 'utf8');
  assert.equal(brief.match(/^## /gm).length, 4);
  assert.match(brief, /修复工单查询/);
  assert.match(brief, /禁止改接口签名/);
  assert.doesNotMatch(brief, /处理账单/);
  assert.ok(validateContent(brief).ok);
});

test('manual and automatic summaries use disk and only keep this task’s constraints', async t => {
  const { root, env, input, prompt } = fixture(t);
  const git = (...args) => execFileSync('git', args, { cwd: root });
  git('init', '-q', '-b', 'feat/test');
  git('-c', 'user.name=test', '-c', 'user.email=test-local', 'commit', '-qm', 'base', '--allow-empty');
  fs.writeFileSync(path.join(root, 'core.ts'), 'no code in brief');
  prompt('不能修改协议。');
  decideStopGate(input, { env });
  const auto = await runRollover({ root, brief: true }, { env });
  assert.match(auto.content, /core.ts/);
  assert.match(auto.content, /不能修改协议/);
  assert.doesNotMatch(auto.content, /no code in brief/);
  assert.equal(fs.existsSync(path.join(root, '.tmp/craft')), false);
});

test('repeated diagnostics and rollbacks offer continuation without bypassing verification', async t => {
  const { root, env, input, prompt } = fixture(t);
  const { updateBrief, validBrief, parseRequest, savedBrief } = await import('./lib/task-brief.mjs');
  const { recordBreakerFailure } = await import('./lib/circuit-breaker.mjs');
  const { handleSessionStart } = await import('../hooks/session-start.mjs');
  const { writeTaskState } = await import('./lib/task-state.mjs');
  const { briefFile } = await import('./lib/task-brief.mjs');
  const snapshot = { head: 'abc', branch: 'main', uncommitted: ' M a\n M b\n M c\n M d' };
  const opts = { root, session: 'case', env, state: { taskId: null, currentBranch: null }, snapshot, save: true };
  assert.deepEqual(parseRequest('换任务？'), {});
  assert.deepEqual(parseRequest('换任务'), { fresh: true });
  assert.match(prompt('刚回滚了，重新看').systemMessage, /准备交接/);
  const preview = text => handleContextMonitor({ ...input, hookEventName: 'PreInvocation', invocationNum: 0, lastUserInput: text }, { env });
  assert.ok(preview('开始新任务').injectSteps);
  assert.deepEqual(preview('切到前端'), {});
  assert.deepEqual(preview('目标：前端联调'), {});
  const before = updateBrief({ ...opts, data: { constraints: ['不能改签名'], watch_out: ['保留时区'], next: ['恢复测试'] } });
  assert.equal(path.relative(env.XDG_STATE_HOME, before.file).split(path.sep).slice(0, 2).join('/'), 'craft/briefs');
  assert.ok(fs.lstatSync(before.file).isFile());
  if (process.platform !== 'win32') assert.equal(fs.statSync(before.file).mode & 0o777, 0o600);
  const after = updateBrief({ ...opts, snapshot: { ...snapshot, uncommitted: '(clean)' }, data: { constraints: ['生产只读'] } });
  assert.match(after.content, /回滚/);
  assert.match(after.content, /不能改签名/);
  assert.match(after.content, /生产只读/);
  assert.match(after.content, /恢复测试/);
  assert.ok(!validBrief('## 目标与进度\n- 无'));
  const fakeSecret = 'sk-' + 'secretvalue1234567890abcdef';
  const other = updateBrief({ ...opts, session: 'other', data: { done: [`fixed token_utils.py with https://example.invalid/doc and ${fakeSecret}`] } });
  assert.doesNotMatch(other.content, /不能改签名|secretvalue1234567890abcdef/);
  assert.match(other.content, /token_utils\.py/);
  assert.match(other.content, /https:\/\/example\.invalid\/doc/);
  const signature = { hash: 'same', file: 'a', errorType: 'test', headline: 'test' };
  recordBreakerFailure(root, signature);
  recordBreakerFailure(root, signature);
  const receipt = path.join(resolveRuntimeTmpDir(root), 'verify-last.json');
  fs.mkdirSync(path.dirname(receipt), { recursive: true });
  fs.writeFileSync(receipt, JSON.stringify({ ok: false, signature, exitCode: 3 }));
  assert.match(decideStopGate(input, { env, host: 'codex' }).systemMessage, /连续出现/);
  assert.match(updateBrief(opts).content, /复现失败/);
  fs.writeFileSync(receipt, JSON.stringify({ ok: true }));
  assert.match(updateBrief(opts).content, /验证证据待复验/);
  assert.doesNotMatch(updateBrief(opts).content, /最近验证通过/);
  const state = writeTaskState(root, { taskId: 'one', mode: 'manual', approved: true, approvePlan: true });
  assert.throws(() => updateBrief({ ...opts,
    state: { ...opts.state, taskId: 'one' },
    data: { files: Array(13).fill('item') } }), /12 条/);
  const scoped = updateBrief({ ...opts, state: { ...opts.state, taskId: 'one', task: state, effectiveApproved: true } });
  assert.match(scoped.content, /不能改签名/);
  assert.match(scoped.content, /人工验收/);
  const second = updateBrief({ ...opts, state: { taskId: 'two', currentBranch: null, stale: true } });
  assert.doesNotMatch(second.content, /不能改签名/);
  assert.match(second.content, /重新确认目标/);
  assert.throws(() => updateBrief({ ...opts, data: { files: Array(13).fill('item') } }), /12 条/);
  assert.throws(() => updateBrief({ ...opts,
    data: { watch_out: Array.from({ length: 12 }, (_, i) => 'x'.repeat(170) + i),
      open: Array.from({ length: 12 }, (_, i) => 'y'.repeat(170) + i),
      decided: Array.from({ length: 12 }, (_, i) => 'z'.repeat(170) + i),
      files: ['f'.repeat(170), 'g'.repeat(170)] } }), /过长/);
  const old = process.env;
  try {
    process.env = { ...old, XDG_STATE_HOME: env.XDG_STATE_HOME };
    process.env.SC_HANDOFF_FILE = '.tmp/craft/super-code-handoff/' + 'a'.repeat(24) + '/' + 'b'.repeat(36) + '.md';
    const resumed = handleSessionStart({ ...input, source: 'compact' });
    assert.match(resumed.hookSpecificOutput.additionalContext, /交接记录/);
  } finally {
    process.env = old;
  }
  const unsafe = briefFile(root, opts.state, 'unsafe', env);
  fs.symlinkSync(before.file, unsafe);
  assert.throws(() => savedBrief(unsafe), /Unsafe/);
});

test('brief command updates semantic facts and never launches a session', async t => {
  const { root, env } = fixture(t);
  const { main } = await import('./craft-handoff.mjs');
  assert.equal(await main(['brief', '--root', root, '--data', JSON.stringify({ goal: 'test', done: ['A'], next: ['B'] })], { env }), 0);
  assert.equal(await main(['brief', '--root', root], { env: {} }), 2);
  assert.equal(fs.existsSync(path.join(root, '.tmp/craft')), false);
  const brief = await runRollover({ root, brief: true, data: JSON.stringify({ done: ['C'] }) }, { env });
  assert.match(brief.content, /- C/);
  assert.doesNotMatch(brief.content, /- A/);
  assert.match(brief.content, /- B/);
});

test('private brief preview never writes, unsafe clauses are omitted and switch advice is deduplicated', async t => {
  const { root, env, input, prompt } = fixture(t);
  const preview = () => runRollover({ root, brief: true }, { env });
  const initial = await preview();
  assert.equal(fs.existsSync(initial.briefPath), false);
  const state = { task: { deliveryStatus: 'completed' }, taskId: null, currentBranch: null };
  const event = { ...input, hook_event_name: 'UserPromptSubmit', prompt: '禁止写入线上。目标：验证码示例应当省略。必须' + '长'.repeat(200) };
  assert.deepEqual(handleContextMonitor(event, { env, state }), {});
  const persisted = fs.readFileSync(initial.briefPath, 'utf8');
  assert.match(persisted, /禁止写入线上/);
  assert.doesNotMatch(persisted, /验证码示例|长长/);
  await preview();
  assert.equal(fs.readFileSync(initial.briefPath, 'utf8'), persisted);
  assert.match(prompt('切换需求').systemMessage, /空白/);
  assert.deepEqual(prompt('切换需求'), {});
  const { handleSessionStart } = await import('../hooks/session-start.mjs');
  assert.deepEqual(handleSessionStart({ ...input, source: 'resume' }), {});
});

test('pre-compact writes only the scoped private brief and fails open for unavailable storage', t => {
  const { root, env, input } = fixture(t);
  const hook = path.resolve(import.meta.dirname, '../hooks/pre-compact.mjs');
  const run = (payload, extra) => JSON.parse(execFileSync(process.execPath, [hook], {
    cwd: root, input: JSON.stringify(payload), env: { ...process.env, ...env, ...extra }, encoding: 'utf8',
  }));
  assert.equal(run(input).continue, true);
  const dir = path.join(env.XDG_STATE_HOME, 'craft', 'briefs');
  assert.equal(fs.readdirSync(dir).length, 1);
  assert.equal(run({ ...input, agent_id: 'sub' }).continue, true);
  assert.equal(run(input, { SC_CONTINUITY: 'off' }).continue, true);
  assert.equal(run(input, { XDG_STATE_HOME: hook }).continue, true);
  assert.equal(fs.existsSync(path.join(root, '.tmp/craft')), false);
  assert.equal(decideStopGate(input, { env: { ...env, XDG_STATE_HOME: hook } }).continue, true);
});

test('first checkpoint carries plan, corrections and scoped recovery across interruptions', async t => {
  const { root, env, input, prompt } = fixture(t);
  const { updateBrief } = await import('./lib/task-brief.mjs');
  const base = { root,
    env,
    session: 'case',
    save: true,
    snapshot: { branch: 'main', head: 'abc', uncommitted: '(clean)' },
    state: { task: { planSummary: '计划目标', acceptanceItems: ['通过回归'] } } };
  assert.match(updateBrief(base).content, /计划目标/);
  assert.match(updateBrief({ ...base, state: {}, managed: { topic: '页面', progress: '已实现', next: '验收' } }).content, /页面/);
  const edit = data => runRollover({ root, brief: true, data: JSON.stringify(data) }, { env });
  await edit({ constraints: ['原约束'] });
  const changed = await edit({ constraints: ['新约束'], replaceConstraints: true });
  assert.doesNotMatch(changed.content, /原约束/);
  assert.match(changed.content, /新约束/);
  await assert.rejects(edit([]), /JSON object/);
  assert.match(prompt('本任务已完成').systemMessage, /空白会话/);
  const git = (...args) => execFileSync('git', args, { cwd: root });
  git('init', '-q', '-b', 'feat/another');
  assert.equal(decideStopGate(input, { env }).continue, true);
});

test('a large rollback produces one nonblocking suggestion and persists its warning', async t => {
  const { root, input, env } = fixture(t);
  const git = (...args) => execFileSync('git', args, { cwd: root });
  git('init', '-q', '-b', 'main');
  git('-c', 'user.name=test', '-c', 'user.email=test-local', 'commit', '-qm', 'base', '--allow-empty');
  const files = ['a.ts', 'b.ts', 'c.ts', 'd.ts'].map(name => path.join(root, name));
  for (const file of files) fs.writeFileSync(file, 'test');
  assert.deepEqual(decideStopGate(input, { env }), { continue: true });
  for (const file of files) fs.unlinkSync(file);
  const advice = decideStopGate(input, { env });
  assert.equal(advice.continue, true);
  assert.match(advice.systemMessage, /核对回滚/);
  assert.deepEqual(decideStopGate(input, { env }), { continue: true });
  const brief = await runRollover({ root, brief: true }, { env });
  assert.match(brief.content, /是否回滚/);
});
