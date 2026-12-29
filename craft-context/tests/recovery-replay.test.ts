import { recordTrace } from 'craft-common-base/trace';
import { handleContextHookPayload } from '../hook.ts';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { runCraftCtx } from '../cli.ts';
import { CraftContextStore } from '../context-cli-store.ts';
import { isolateRecovery, recoveryReceipt } from './recovery-fixture.ts';

test('a second task must adopt and verify a different change with the recovered case', t => {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'recheck-')));
  const root = path.join(home, 'repo');
  isolateRecovery(t, home);
  t.after(() => fs.rmSync(home, { recursive: true, force: true, maxRetries: 5 }));
  execFileSync('git', ['init', '-q', root]);
  execFileSync('git', ['-c', 'user.name=fixture', '-c', 'user.email=test@local', 'commit', '--allow-empty', '-qm', 'fixture'], { cwd: root });
  const store = new CraftContextStore(root, { globalDir: path.join(home, 'local') });
  const entry = path.resolve(import.meta.dirname, '../../craft-super-code/scripts/craft-verify.mjs');
  const verify = (taskId: string, expected: number, useId?: string) => {
    const result = spawnSync(process.execPath, [entry, '--task-id', taskId, '--mode', 'test', '--cmd', 'node --test twice.test.js',
      '--anti-gaming', '--json', ...(useId ? ['--ctx-use-id', useId] : [])], { cwd: root, encoding: 'utf8' });
    assert.equal(result.status, expected, result.stderr + result.stdout);
    if (!expected) assert.equal(JSON.parse(result.stdout).checks.behavior, 'pass');
  };
  const source = (expr: string) => fs.writeFileSync(path.join(root, 'twice.js'), `module.exports = x => ${expr};`);
  const testCase = (name: string, input = 2) => fs.writeFileSync(path.join(root, 'twice.test.js'), `const test = require('node:test');
    const assert = require('node:assert/strict'); const twice = require('./twice.js');
    test('${name}', () => { assert.equal(twice(${input}), ${input * 2}); });`);
  source('x');
  testCase('private double');
  verify('repair', 1);
  source('x * 2');
  verify('repair', 0);
  const trial = store.learn('repair')!;
  assert.equal(trial.trustState, 'trial');
  assert.equal(store.learn('repair'), undefined);
  const recall = (prompt: string) => JSON.stringify(handleContextHookPayload({ prompt, cwd: root }, path.join(home, 'local'), 'codex'));
  for (const prompt of ['文件归档', '请把讲义按日期归档', '其他测试失败', 'another.test.js', 'ReferenceError']) {
    assert.equal(recall(prompt), '{}', prompt);
    assert.deepEqual(store.search(prompt).items, [], prompt);
  }
  for (const prompt of ['twice.test.js', 'private double', 'AssertionError', '回归验证']) {
    assert.ok(recall(prompt).includes(trial.id), prompt);
    assert.deepEqual(store.search(prompt).items.map(item => item.entry.id), [trial.id], prompt);
  }
  assert.doesNotMatch(recall('twice.test.js'), /private double|twice\.test\.js/);
  const adopt = (taskId: string) => store.use({ id: trial.id, taskId, actionId: 'retest' }).useId!;
  const settle = (taskId: string) => store.feedbackFromVerify(undefined, undefined, { taskId });
  const useId = adopt('other');
  verify('other', 0, useId);
  assert.equal(settle('other').skipped, true);
  assert.equal(store.show(trial.id).entry?.hitCount, 0);
  assert.equal(store.show(trial.id).entry?.trustState, 'trial');
  execFileSync('git', ['add', '--', 'twice.js', 'twice.test.js'], { cwd: root });
  verify('other', 0, useId);
  assert.equal(settle('other').skipped, true, 'staging the same source is not another repair');
  fs.writeFileSync(path.join(root, 'README.md'), 'unrelated');
  verify('other', 0, useId);
  assert.equal(settle('other').skipped, true, 'unrelated documentation must not count');
  source('x + x');
  testCase('replacement');
  verify('other', 0, useId);
  assert.equal(settle('other').skipped, true);
  testCase('private double', 1);
  verify('other', 0, useId);
  assert.equal(settle('other').skipped, true, 'a different assertion under the same name is not the original case');
  assert.equal(store.feedbackFromUse(adopt('claim'), 'hit', undefined, { evidenceId: 'manual' }).skipped, true);
  assert.equal(store.promote({ entryId: trial.id }).status, 'insufficient_evidence');
  testCase('private double');
  source('x + x');
  verify('other', 0, useId);
  assert.equal(settle('other').skipped, false);
  assert.equal(settle('other').skipped, true);
  const history = store.history(trial.id);
  assert.equal(history.entry?.trustState, 'active');
  assert.equal(history.entry?.hitCount, 1);
  assert.equal(history.feedbacks.length, 1);
  assert.doesNotMatch(JSON.stringify(history), /private double|twice\.test\.js/);
});

test('learn scores only adopted matching checks and retires repeated independent recurrences', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'replay-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  execFileSync('git', ['init', '-q', root]);
  const globalDir = path.join(root, 'home');
  isolateRecovery(t, root);
  const store = new CraftContextStore(root, { globalDir });
  const tmp = store.runtimeTmpDir();
  const command = 'node --test private-test.mjs';
  const signature = { file: 'private-logic.ts', errorType: 'AssertionError', headline: 'private assertion 123' };
  const cli = (...args: string[]) => {
    const result = runCraftCtx([...args, '--global-dir', globalDir, '--json'], root);
    assert.equal(result.exitCode, 0, result.output);
    return JSON.parse(result.output);
  };
  const write = (task: string, props: object) => {
    const dir = path.join(tmp, 'tasks', task);
    fs.mkdirSync(dir, { recursive: true });
    const receipt = { ...recoveryReceipt(task, command), recoveredFromFailure: false, recovery: undefined, ...props };
    fs.writeFileSync(path.join(dir, 'verify-last.json'), JSON.stringify(receipt));
    return receipt;
  };
  const learn = (task: string) => cli('learn', '--task', task);
  const original = recoveryReceipt('original', command);
  write('original', original);
  const draft = { taskId: 'original', at: original.at, command, evidenceId: original.recovery.evidenceId, ...signature };
  fs.writeFileSync(path.join(tmp, 'ctx-drafts.jsonl'), JSON.stringify(draft));
  write('original', { ...original, testCommands: ['unrelated'] });
  assert.deepEqual(learn('original'), {});
  write('original', original);
  const { trial } = learn('original');
  assert.match(store.show(trial.id).body!, /原断言/u);
  assert.equal(trial.trustState, 'trial');
  assert.doesNotMatch(JSON.stringify(trial), /private/u);
  const current = () => store.show(trial.id).entry!;
  const use = (task: string) => cli('use', '--id', trial.id, '--task', task, '--action', 'replay').useId;
  const ctxUseId = use('adopt');
  write('adopt', { ctxUseId, testCommands: ['node --test unrelated.mjs'] });
  learn('adopt');
  assert.equal(current().trustState, 'trial');
  write('adopt', { ctxUseId, antiGaming: false });
  store.search('回归', { taskId: 'adopt' });
  assert.equal(current().hitCount, 0);
  write('adopt', { ctxUseId, diffHash: original.diffHash });
  learn('adopt');
  assert.equal(current().hitCount, 0, 'same base and diff are not independent');
  write('adopt', { ctxUseId });
  const saved=process.env;
  try {
    process.env={...saved,SC_TASK_ID:'adopt'};
    for (const host of ['claude','codex','antigravity']) {
      const stop=host==='antigravity' ? {hookEventName:'Stop',workspacePaths:[root]} : {hook_event_name:'Stop',cwd:root};
      assert.deepEqual(handleContextHookPayload(stop,globalDir,host),{});
    }
    assert.equal(current().hitCount,1);
  } finally { process.env=saved; }
  learn('adopt');
  assert.equal(current().trustState, 'active');
  const failedTest = { ...original.executed[0], status: 'fail', exitCode: 1 };
  const failure = { ok: false, status: 'fail', exitCode: 1, signature, checks: { tests: 'fail', behavior: 'unverified' },
    executed: [failedTest], testCommands: undefined, antiGaming: undefined };
  const unrelated = store.upsert({
    member: 'experience', confirmedByUser: true,
    concept: 'procedure',
    scopeTier: 'local',
    scopeTag: store.defaultRepoScope,
    summary: 'review manually',
    sections: { conclusion: 'read notes', boundary: 'local', verification: 'read' },
    tags: [],
    verified: true,
    forceNew: true,
  }).entry!;
  const other = store.use({ taskId: 'unrelated', id: unrelated.id, actionId: 'review' });
  write('unrelated', { ...failure, ctxUseId: other.useId });
  learn('unrelated');
  assert.equal(store.show(unrelated.id).entry?.failCount, 0);
  const replay = use('first');
  const fail = (props: object) => {
    write('first', { ...failure, ctxUseId: replay, ...props });
    learn('first');
  };
  for (const invalid of [
    { ctxUseId }, { taskId: 'another' }, { mutatedDuringRun: true }, { commands: [command, 'other'] },
    { commands: ['other'] }, { diffHash: null }, { signature: { ...signature, file: 'other.ts' } },
    { signature: undefined }, { exitCode: 3 }, { commands: null }, { signature: { ...signature, headline: 'other' } },
    { executed: [{ ...failedTest, caseIds: ['0000000000000002'] }] }, { executed: [] },
    { executed: [{ ...failedTest, command: 'node --test other.test.mjs' }] }, { checks: { tests: 'pass' } },
  ]) fail(invalid);
  assert.equal(current().failCount, 0);
  fail({});
  fail({ ctxUseId: use('first') });
  assert.equal(current().failCount, 1);
  assert.equal(current().trustState, 'active');
  write('second', { ...failure, ctxUseId: use('second') });
  store.capturePending('second');
  learn('second');
  assert.equal(current().failCount, 2);
  assert.equal(current().status, 'stale');
  assert.deepEqual(store.search('回归验证').items.map((row) => row.entry.id), [unrelated.id]);
  assert.doesNotMatch(JSON.stringify(store.history(trial.id)), /private-test|private-logic|private assertion/u);
});

test('independent recoveries with a shared template keep separate matching evidence', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'distinct-recovery-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  isolateRecovery(t, root);
  execFileSync('git', ['init', '-q', root]);
  const store = new CraftContextStore(root);
  const tmp = store.runtimeTmpDir();
  const learn = (taskId: string, file: string, errorType: string) => {
    const command = 'node --test ' + file + '.test.js';
    const run = recoveryReceipt(taskId, command);
    const dir = path.join(tmp, 'tasks', taskId);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'verify-last.json'), JSON.stringify(run));
    fs.appendFileSync(path.join(tmp, 'ctx-drafts.jsonl'), JSON.stringify({ taskId, command, file: file + '.js',
      errorType, headline: 'private ' + file, at: run.at, evidenceId: run.recovery.evidenceId }) + '\n');
    return store.learn(taskId);
  };
  const quantity = learn('first', 'quantity', 'AssertionError')!;
  const payment = learn('second', 'payment', 'TypeError')!;
  assert.ok(quantity && payment);
  assert.equal(learn('retry', 'quantity', 'AssertionError'), undefined);
  const ids = (query: string) => store.search(query).items.map(row => row.entry.id);
  assert.deepEqual(ids('再次检查 src/quantity.test.js'), [quantity.id]);
  assert.deepEqual(ids('payment.js'), [payment.id]);
  assert.deepEqual(ids('类型错误'), [payment.id]);
  assert.deepEqual(ids('AssertionError'), [quantity.id]);
  assert.deepEqual(ids('请把讲义按日期归档'), []);
  assert.doesNotMatch(JSON.stringify([quantity, payment]), /quantity|payment|private|node --test/u);
});

test('legacy recovery entries without an original target stay readable and cannot acquire active status', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'legacy-recovery-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  isolateRecovery(t, root);
  execFileSync('git', ['init', '-q', root]);
  const store = new CraftContextStore(root);
  const command = 'node --test legacy.test.mjs';
  const run = recoveryReceipt('retest', command);
  const trial = store.upsert({ member: 'experience', concept: 'procedure', trustState: 'trial', verified: true,
    confirmedByUser: true, scopeTier: 'local', scopeTag: store.defaultRepoScope, tags: ['legacy'],
    summary: 'legacy recovery', sections: { conclusion: 'retry', boundary: 'local', verification: 'test' },
    taskId: 'old', evidenceId: 'legacy', scenarioKey: `recovery:check_${run.recovery.commandHash.slice(0, 12)}:unattributed` }).entry!;
  const ctxUseId = store.use({ id: trial.id, taskId: 'retest', actionId: 'retest' }).useId;
  assert.ok(ctxUseId);
  const dir = path.join(store.runtimeTmpDir(), 'tasks/retest');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'verify-last.json'), JSON.stringify({ ...run, at: new Date().toISOString(), ctxUseId }));
  assert.equal(store.feedbackFromVerify(undefined, undefined, { taskId: 'retest' }).skipped, true);
  assert.equal(store.promote({ entryId: trial.id }).status, 'insufficient_evidence');
  const paused = store.feedback(trial.id, 'misleading', undefined, { counterExample: 'unconfirmed case' });
  assert.equal(paused.entry?.trustState, 'paused');
  assert.equal(store.revoke(trial.id, paused.eventId).entry?.trustState, 'trial');
  assert.equal(store.show(trial.id).entry?.hitCount, 0);
});

test('host reconciles each task independently, skips unchanged inputs and exposes no private bodies', (t) => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'host-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 }));
  execFileSync('git', ['init', '-q', root]);
  const globalDir = path.join(root, 'home');
  isolateRecovery(t, root);
  const store = new CraftContextStore(root, { globalDir });
  const tmp = store.runtimeTmpDir();
  process.env.SC_TASK_ID = 'A';
  const run = () => runCraftCtx(['reconcile', '--global-dir', globalDir], root);
  const check = () => JSON.parse(run().output);
  const hook = () => handleContextHookPayload({ cwd: root, prompt: '回归验证' }, globalDir);
  assert.equal(check().capture, 'empty');
  const command = 'node --test private.test.mjs';
  const file = path.join(tmp, 'tasks/A/verify-last.json');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const receipt = recoveryReceipt('A', command);
  fs.writeFileSync(file, JSON.stringify(receipt));
  fs.writeFileSync(path.join(tmp, 'ctx-drafts.jsonl'), JSON.stringify({ taskId: 'A', at: receipt.at,
    headline: 'private problem', command, evidenceId: receipt.recovery.evidenceId }));
  process.env.SC_TASK_ID = 'B';
  assert.equal(check().capture, 'processed');
  process.env.SC_TASK_ID = 'A';
  process.env.CRAFT_CTX_AUTO_LEARN = 'off';
  hook();
  assert.equal(check().capture, 'disabled');
  delete process.env.CRAFT_CTX_AUTO_LEARN;
  assert.doesNotMatch(JSON.stringify(hook()), /private/u);
  assert.equal(check().capture, 'unchanged');
  const state = () => fs.statSync(path.join(store.runtimeTmpDir(), 'ctx-distill-state.json')).mtimeMs;
  const stamp = state();
  hook();
  assert.equal(state(), stamp);
  const id = store.search('回归验证').items[0].entry.id;
  assert.equal(store.show(id).entry?.trustState, 'trial');
  const useId = store.use({ id, taskId: 'B', actionId: 'match' }).useId;
  process.env.SC_TASK_ID = 'B';
  const other = path.join(tmp, 'tasks/B/verify-last.json');
  fs.mkdirSync(path.dirname(other), { recursive: true });
  const adoption = { ...recoveryReceipt('B', command), recoveredFromFailure: false, recovery: undefined };
  fs.writeFileSync(other, JSON.stringify({ ...adoption, ctxUseId: useId }));
  process.env.CRAFT_CTX_AUTO_LEARN = 'off';
  hook();
  assert.equal(store.show(id).entry?.trustState, 'trial');
  delete process.env.CRAFT_CTX_AUTO_LEARN;
  const ledger = path.join(tmp, 'ctx-corrections.jsonl');
  fs.writeFileSync(ledger, 'x'.repeat(262145));
  hook();
  assert.equal(store.show(id).entry?.hitCount, 1);
  assert.equal(check().capture, 'feedback-only');
  assert.equal(store.capturePending(), 'unavailable');
  assert.equal(state(), stamp);
  fs.unlinkSync(ledger);
  hook();
  assert.equal(store.show(id).entry?.hitCount, 1);
  const general = store.upsert({ member: 'experience', confirmedByUser: true,
    concept: 'procedure',
    scopeTier: 'local',
    scopeTag: store.defaultRepoScope,
    summary: 'manual review',
    tags: [],
    verified: true,
    sections: { conclusion: 'review', boundary: 'local', verification: 'test' } }).entry!;
  const applied = store.use({ id: general.id, taskId: 'B', actionId: 'review' }).useId;
  process.env.CRAFT_CTX_AUTO_PROMOTE = 'off';
  fs.writeFileSync(other, JSON.stringify({ ...adoption, at: new Date().toISOString(), ctxUseId: applied }));
  hook();
  assert.equal(store.show(general.id).entry?.hitCount, 1);
  delete process.env.CRAFT_CTX_AUTO_PROMOTE;
  fs.writeFileSync(other, '{');
  assert.equal(run().exitCode, 1);
  const beforeMalformed = store.pipeline().events.feedback;
  hook();
  assert.equal(store.pipeline().events.feedback, beforeMalformed);
  fs.writeFileSync(other, 'x'.repeat(262145));
  assert.equal(check().capture, 'unavailable');
  delete process.env.SC_TASK_ID;
  assert.equal(run().exitCode, 2);
  const hookAlias = path.join(root, 'prompt.ts');
  fs.symlinkSync(path.resolve(import.meta.dirname, '../hook.ts'), hookAlias);
  const prompt = execFileSync(process.execPath, [hookAlias], { input: '{}', encoding: 'utf8', cwd: root });
  assert.deepEqual(JSON.parse(prompt), {});
  const stdin = execFileSync(process.execPath, ['--input-type=module', '-'], {
    input: "import './cli.ts'; import './hook.ts';",
    cwd: import.meta.dirname + '/..',
    encoding: 'utf8',
  });
  assert.equal(stdin, '');
  const alias = path.join(root, 'context.ts');
  fs.symlinkSync(path.resolve(import.meta.dirname, '../cli.ts'), alias);
  assert.match(execFileSync(process.execPath, [alias, '--help'], { encoding: 'utf8' }), /reconcile/u);
});

test('repeated measured expansions generate one bounded trial suggestion per task', t => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'advice-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 }));
  const globalDir = path.join(root, 'home');
  const traceDir = path.join(root, 'traces');
  const env = process.env;
  t.after(() => { process.env = env; });
  process.env = { ...env,
    SC_TASK_ID: 'A',
    CRAFT_TRACE: 'on',
    CRAFT_TASK_PROVIDERS: '{}',
    CRAFT_TRACE_DIR: traceDir };
  const expand = () => recordTrace({ plugin: 'craft-slim',
    cmd: 'expand',
    repoRoot: root,
    outcome: 'ok',
    durationMs: 10,
    metrics: { expanded_chars: 20 } });
  const read = () => JSON.parse(runCraftCtx(['reconcile', '--global-dir', globalDir], root).output).optimization;
  const hook = (budget = 1200) => handleContextHookPayload({ prompt: 'help', cwd: root }, globalDir, 'codex', budget);
  assert.equal(read(), undefined);
  const first = expand();
  fs.appendFileSync(first.path!, JSON.stringify(first.event) + '\n');
  assert.deepEqual(hook(), {});
  expand();
  assert.deepEqual(read(), {
    advisory: true,
    strategy: 'retain_more_context',
    expansions: 2,
    expandedChars: 40,
    stage: 'trial',
  });
  process.env.SC_TASK_ID = 'B';
  assert.deepEqual(hook(), {});
  process.env.SC_TASK_ID = 'A';
  process.env.CRAFT_CTX_USAGE_ADVICE = 'off';
  assert.deepEqual(hook(), {});
  delete process.env.CRAFT_CTX_USAGE_ADVICE;
  process.env.CRAFT_TASK_PROVIDERS = '{"compression":false}';
  assert.equal(read(), undefined);
  process.env.CRAFT_TASK_PROVIDERS = '{}';
  assert.deepEqual(hook(1), {});
  assert.match(JSON.stringify(hook()), /试用建议/u);
  assert.deepEqual(hook(), {});
  process.env.SC_TASK_ID = 'B';
  expand();
  expand();
  const ag = () => handleContextHookPayload({ lastUserInput: 'question', cwd: root }, globalDir, 'antigravity');
  assert.match(JSON.stringify(ag()), /试用建议/u);
  assert.deepEqual(ag(), {});
  fs.appendFileSync(first.path!, '{\n');
  assert.equal(read(), undefined);
});
