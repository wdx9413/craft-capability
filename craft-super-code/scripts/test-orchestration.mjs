import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { readTaskEvidence, writeTaskState } from './lib/task-state.mjs';
import { artifacts } from './lib/artifacts.mjs';
import { isolatedState } from './fixtures/isolated-state.mjs';

function workspace(t) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'craft-flow-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 4 }));
  const git = (...args) => execFileSync('git', args, { cwd: root });
  const write = (name, data) => fs.writeFileSync(path.join(root, name), data);
  git('init', '-q', '-b', 'feature');
  write('order.mjs', 'export default 0;');
  git('add', '.');
  git('-c', 'user.email=dev-local', '-c', 'user.name=dev', 'commit', '-qm', 'base');
  /** @type {NodeJS.ProcessEnv} */
  const env = { ...isolatedState, PATH: process.env.PATH, SC_TASK_ID: 'job', CRAFT_TRACE: 'off' };
  const cli = (code, ...args) => {
    const file = path.join(import.meta.dirname, 'craft-delivery.mjs');
    const result = spawnSync(process.execPath, [file, ...args, '--json'], { cwd: root, env, encoding: 'utf8' });
    assert.equal(result.status, code, result.stderr + result.stdout);
    return result.stdout ? JSON.parse(result.stdout) : result.stderr;
  };
  return { root, write, env, cli };
}

const contact = ['fixture', 'example.invalid'].join('@');

test('explicit flow edges track only scoped, readable artifacts and never reveal values', (t) => {
  const { root, write } = workspace(t);
  const scope = ['input.txt', 'cache.jsonl', 'screen.png', 'missing.txt', 'bad.txt'];
  write('input.txt', contact);
  write('cache.jsonl', `${JSON.stringify({ value: contact }).replace('@', '\\u0040')}\n`);
  write('screen.png', 'opaque');
  write('bad.txt', 'text\0');
  const flow = { file: 'input.txt', stages: ['input', 'memory', 'handoff'] };
  const result = artifacts(root, scope, scope, [flow]);
  assert.equal(result.blocked, true);
  assert.deepEqual(result.rows.map((row) => row.status), ['detected', 'detected', 'uninspectable']);
  assert.deepEqual(result.rows[0].stages, flow.stages);
  assert.ok(!JSON.stringify(result).includes('fixture'));
  for (const file of scope.slice(3)) {
    assert.equal(artifacts(root, scope, [], [{ ...flow, file }]).rows[0].status, 'uninspectable');
  }
  assert.throws(() => artifacts(root, scope, [], [{ ...flow, file: 'other' }]));
  assert.throws(() => artifacts(root, scope, [], [{ ...flow, stages: ['unexpected'] }]));
  const many = Array.from({ length: 17 }, (_, i) => `${i}.csv`);
  assert.equal(artifacts(root, many, many).blocked, true);
});

test('drive rechecks artifacts, plan and remaining budget across handoffs', (t) => {
  const { root, write, env, cli } = workspace(t);
  const scopeFiles = ['order.mjs', 'order.test.mjs', '.craft/plan.txt', 'output.csv'];
  writeTaskState(root, { taskId: 'job',
    mode: 'auto',
    scopeFiles,
    planSummary: '修复订单接口',
    acceptanceItems: ['order'] }, { approvePlan: true });
  write('order.mjs', 'export default 1;');
  write('order.test.mjs', 'import assert from "node:assert";import n from "./order.mjs";assert.equal(n,1);');
  write('output.csv', contact);
  const risk = cli(3, 'drive');
  assert.equal(risk.action, 'inspect_artifacts');
  assert.ok(!JSON.stringify(risk).includes(contact));
  write('output.csv', 'safe');
  const start = cli(0, 'drive');
  assert.ok(start.guidance);
  const data = [{ item: 'order',
    files: ['order.mjs', 'output.csv'],
    tests: ['order.test.mjs'],
    entry: 'order',
    expected: 'one' }];
  cli(0, 'map', '--actor', 'dev', '--data', JSON.stringify(data));
  const plain = cli(0, 'run');
  const flows = [{ file: '.craft/plan.txt', stages: ['attachment', 'cache'] }];
  fs.mkdirSync(path.join(root, '.craft'));
  write('.craft/flow.json', JSON.stringify({ task: 'job', revision: plain.revision, nodes: [], flows }));
  const args = ['drive', '--file', '.craft/flow.json'];
  write('.craft/plan.txt', 'safe');
  const anchor = { file: 'source', line: 1, text: 'review' };
  for (const reads of [[], [{ file: 'source', start: 1, lines: ['new'] }]]) {
    const slim = { task: 'job', revision: plain.revision, reads, anchors: [anchor], budget: 20 };
    const evidence = { task: 'job', revision: plain.revision, nodes: [], flows, sources: { slim } };
    write('.craft/flow.json', JSON.stringify(evidence));
    assert.equal(cli(3, ...args).action, 'restore_context');
  }
  write('.craft/flow.json', JSON.stringify({ task: 'job', revision: plain.revision, nodes: [], flows }));
  const approved = cli(0, ...args);
  assert.match(cli(2, 'advance', '--run-mapped', plain.binding), /drive/u);
  write('.craft/plan.txt', contact);
  assert.equal(cli(3, ...args).action, 'inspect_artifacts');
  write('.craft/plan.txt', 'changed');
  assert.match(cli(2, ...args, '--run-mapped', approved.binding), /binding/u);
  assert.equal(readTaskEvidence(root, 'verify', { taskId: 'job' }), null);
  env.SC_TOKEN_LIMIT = '1000';
  env.SC_TOKEN_USED = '850';
  const preview = cli(0, ...args);
  assert.equal(preview.continuation.checkpoint, 'saved');
  assert.equal(cli(0, ...args).continuation.checkpoint, 'current');
  const done = cli(0, ...args, '--run-mapped', preview.binding);
  assert.equal(done.verificationExit, 0);
  assert.equal(done.action, 'coverage');
});

test('reviewed native hook receipts cannot confer ordinary trust', async () => {
  const { advise } = await import('../../craft-datasec/advice.mjs');
  const host = 'codex';
  const results = { phone: 'blocked', email: 'blocked', control: 'received', extra: 'received' };
  const probe = { host, at: 10, scope: 'isolated-reviewed', trust: 'trusted', results };
  const evaluate = () => advise({ host, now: 100, probe });
  assert.equal(evaluate().reviewedPrompt, 'observed_block');
  assert.equal(evaluate().isolatedPrompt, 'unknown');
  assert.equal(evaluate().dailyEnforcement, 'unknown');
  probe.trust = 'untrusted';
  assert.equal(evaluate().reviewedPrompt, 'unknown');
});

test('linked worktrees coordinate only declared resources, and release on failure', async (t) => {
  const { root } = workspace(t);
  const { withResources } = await import('./lib/resource-lock.mjs');
  const other = path.join(root, 'other');
  execFileSync('git', ['worktree', 'add', '--detach', '-q', other], { cwd: root });
  const work = () => 'executed';
  const invoke = () => withResources(other, ['db'], work);
  assert.equal(withResources(root, [], work), 'executed');
  assert.throws(() => withResources(root, ['DB', 'db'], () => {
    assert.throws(invoke, /busy/u);
    assert.equal(withResources(other, ['cache'], work), 'executed');
    throw new Error('test failure');
  }), /test failure/u);
  assert.equal(invoke(), 'executed');
});

test('manual flow plans cannot be dropped when executing a mapped test', (t) => {
  const { root, write, cli } = workspace(t);
  const scopeFiles = ['order.mjs', 'order.test.mjs', '.craft/attachment.txt'];
  writeTaskState(root, { taskId: 'job',
    mode: 'manual',
    scopeFiles,
    acceptanceItems: ['order'] }, { approvePlan: true });
  write('order.mjs', 'export default 1;');
  write('order.test.mjs', 'import assert from "node:assert";import n from "./order.mjs";assert.equal(n,1);');
  const row = { item: 'order', files: ['order.mjs'], tests: ['order.test.mjs'], entry: 'order', expected: 'one' };
  cli(0, 'map', '--actor', 'dev', '--data', JSON.stringify([row]));
  const plain = cli(0, 'run');
  const flows = [{ file: '.craft/attachment.txt', stages: ['attachment', 'memory'] }];
  const plan = { task: 'job', revision: plain.revision, nodes: [], flows };
  fs.mkdirSync(path.join(root, '.craft'));
  write('.craft/plan.json', JSON.stringify(plan));
  const args = ['run', '--file', '.craft/plan.json'];
  write(flows[0].file, contact);
  const blocked = cli(3, ...args);
  assert.equal(blocked.action, 'inspect_artifacts');
  assert.equal(blocked.binding, undefined);
  assert.match(cli(2, 'run', '--run-mapped', plain.binding), /planning file/u);
  write(flows[0].file, 'safe');
  const next = cli(0, ...args);
  assert.equal(cli(0, ...args, '--run-mapped', next.binding).verificationExit, 0);
});
