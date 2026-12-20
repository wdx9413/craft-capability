import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { execFileSync, spawnSync } from 'node:child_process';
import { writeTaskState, readTaskState, getTaskDir, recordTaskEvidence } from './lib/task-state.mjs';
import { recordDelivery } from './lib/delivery.mjs';
import { computeTargetFingerprint } from './lib/diff-fingerprint.mjs';
import { assurance } from './lib/assurance.mjs';
import { coordinate, canVerify } from './lib/coordination.mjs';

function fixture(t) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'assurance-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 4 }));
  const write = (file, text) => fs.writeFileSync(path.join(root, file), text);
  const git = (...args) => execFileSync('git', args, { cwd: root });
  git('init', '-q', '-b', 'work');
  git('-c', 'user.name=fixture', '-c', 'user.email=fixture', 'commit', '--allow-empty', '-qm', 'base');
  const taskId = 'demo';
  const scopeFiles = ['app.mjs', 'test-app.mjs', 'test-other.py', 'extra.mjs'];
  writeTaskState(root, { taskId, scopeFiles, acceptanceItems: ['first', 'second'] },
    { approvePlan: true });
  const { task } = readTaskState(root, { taskId });
  write('app.mjs', 'export default false;');
  write('test-app.mjs', 'import assert from "node:assert"; import app from "./app.mjs"; assert.ok(app);');
  write('test-other.py', 'assert True');
  write('extra.mjs', 'export const extra = 3;');
  const dir = getTaskDir(root, taskId);
  const map = () => recordDelivery(root, taskId, 'map', 'dev',
    task.acceptanceItems.map((item, i) => ({ item,
      entry: 'opening screen',
      expected: 'shows switch',
      files: ['app.mjs'],
      tests: [scopeFiles[i + 1]] })));
  const run = (params = {}, current = task) => {
    const fingerprint = computeTargetFingerprint(root);
    return assurance(root, current, {
      fingerprint,
      files: fingerprint.files,
      approved: true,
      revision: fingerprint.digest,
      action: 'map',
      checks: { verify: { status: 'unverified' } },
      validateOwner: () => assert.ok(fs.existsSync(dir)),
      ...params,
    });
  };
  return { root, taskId, task, dir, write, map, run, git };
}

test('restore across days and sessions, compare requirements and avoid stale grants', (t) => {
  const { run, task, root, taskId, dir } = fixture(t);
  const analysis = { goal: { constraints: ['read_only'] } };
  assert.equal(run({ analysis }).resume.action, 'check_read_only');
  assert.equal(run({ approved: false }).resume.action, 'renew_plan');
  assert.equal(run({ blocked: true }).resume.action, 'inspect_artifacts');
  const file = path.join(dir, 'assurance.json');
  assert.ok(!fs.existsSync(file));
  const clean = run({ fingerprint: { clean: true }, files: [] });
  assert.equal(clean.requirements.items.length, 2);
  fs.unlinkSync(file);
  const now = Date.now();
  const first = run({ now });
  assert.equal(first.resume.action, 'start');
  assert.equal(first.requirements.original.status, 'unknown');
  assert.deepEqual(first.authority.grants, []);
  assert.equal(run({ now }).resume.action, 'resume');
  const { env } = process;
  process.env = { ...env, SC_SESSION_ID: 'another-session' };
  t.after(() => {
    process.env = env;
  });
  const later = run({ now: now + 86400000, budget: { warning: true } });
  assert.ok(later.resume.crossDay && later.resume.crossSession);
  const spec = path.join(dir, 'requirements.json');
  fs.writeFileSync(spec, '{}');
  assert.equal(run().requirements.original.status, 'stale');
  fs.writeFileSync(spec, JSON.stringify({ planHash: task.planHash,
    requirements: [
      { acceptance: ['first'], scopeFiles: ['app.mjs'] },
      { acceptance: [], scopeFiles: [] },
      { acceptance: ['private-obligation'], scopeFiles: ['outside'] },
    ] }));
  const compared = run({ files: ['outside'] });
  assert.ok(compared.resume.changed);
  assert.equal(compared.resume.action, 'revalidate');
  assert.equal(compared.requirements.outside, 1);
  assert.deepEqual(compared.requirements.original.extra, [1]);
  assert.equal(compared.requirements.original.gaps.length, 2);
  assert.ok(!JSON.stringify(compared).includes('private-obligation'));
  fs.unlinkSync(spec);
  const observed = ['configuration', 'deployment', 'runtime'].map((stage, index) => ({
    stage, result: ['pass', 'blocked', 'fail'][index], target: 'preview', evidence: 'private-marker',
  }));
  recordDelivery(root, taskId, 'observe', 'ops', observed);
  const tracked = run();
  assert.equal(tracked.rollout[2].status, 'reported_pass');
  assert.equal(tracked.rollout[4].next, 'investigate');
  assert.equal(tracked.rollout[5].status, 'reported_fail');
  assert.ok(!JSON.stringify(tracked).includes('private-marker'));
  assert.ok(run({ now: now + 172800000 }).rollout.every((row) => row.status === 'unknown'));
  assert.equal(run({}, { ...task, acceptanceItems: [] }).requirements.items.length, 0);
  fs.writeFileSync(file, '{"changes":["invalid"]}');
  assert.equal(run().resume.action, 'inspect_checkpoint');
  fs.unlinkSync(file);
  fs.symlinkSync('state.json', file);
  assert.equal(run().resume.action, 'inspect_checkpoint');
});

test('prioritize scoped reproductions and compare fresh mapped verification after a fix', (t) => {
  const { run, root, taskId, task, write, map } = fixture(t);
  const failure = { action: 'repair', failures: 1 };
  assert.equal(run(failure).regression.steps[0], 'add_reproducer');
  map();
  const diffHash = computeTargetFingerprint(root).digest;
  const checks = { verify: { status: 'fail', receipt: { diffHash } } };
  const failed = run({ ...failure,
    checks,
    signature: { file: path.join(root, 'test-other.py'), line: 12 } });
  assert.equal(failed.regression.selected[0].runner, 'external');
  assert.equal(failed.regression.line, 12);
  assert.equal(failed.resume.replay, 'failed_run');
  assert.deepEqual(failed.requirements.orphaned, [3]);
  const expanded = run({ ...failure, failures: 2, impact: { candidates: ['test-other.py'] } });
  assert.equal(expanded.regression.selected.length, 2);
  assert.equal(expanded.regression.selected[0].priority, 2);
  assert.equal(expanded.resume.replay, 'replay_required');
  const [flag, ref] = expanded.regression.selected[1].argv;
  const replay = () => spawnSync(process.execPath, [flag, task.scopeFiles[ref.scopeIndex]],
    { cwd: root, env: { ...process.env, NODE_TEST_CONTEXT: undefined } }).status;
  assert.equal(replay(), 1);
  write('app.mjs', 'export default true;');
  assert.equal(replay(), 0);
  assert.equal(run().resume.replay, 'remap');
  map();
  recordTaskEvidence(root, 'verify', { status: 'pass',
    antiGaming: true,
    ok: true,
    testCommands: ['node --test test-app.mjs', 'pytest test-other.py'],
    diffHash: computeTargetFingerprint(root).digest }, { taskId });
  recordDelivery(root, taskId, 'qa', 'qa', ['first', 'second'].map((item) => ({
    item, result: 'pass', observed: 'switch shown', evidence: 'screen checked',
  })));
  const fixed = run({ checks: { verify: { status: 'pass' } } });
  assert.equal(fixed.resume.replay, 'mapped_suite_passed');
  assert.deepEqual(fixed.requirements.items[0].missing, []);
  assert.ok(fixed.resume.progressChanged);
});

test('scale down under a cap and reserve a distinct qualified replacement for failure', () => {
  const names = ['screen', 'service', 'suite'];
  const repositories = names.map((name) => ({ name, skills: [name] }));
  const workers = ['screen', 'screen', 'service', 'ops'].map((tag, index) =>
    ({ id: `agent${index}`, skills: [tag], state: 'idle' }));
  const schedule = (params) => coordinate({ workers, repositories, ...params }, 'hash', [names],
    names.map((name) => ({ name, action: 'advance' })),
    new Map(names.map((name) => [name, { scope: [] }])));
  assert.throws(() => schedule({ maxParallel: 0 }));
  const limited = schedule({ maxParallel: 1 });
  assert.equal(limited.capacity.active, 1);
  assert.equal(limited.capacity.add.length, 2);
  const full = schedule({});
  const agentResults = full.assignments.map((job) => ({ ...job,
    status: 'blocked',
    evidenceHash: 'a'.repeat(64) }));
  const failed = schedule({ agentResults });
  assert.deepEqual(failed.capacity.release, ['agent3']);
  assert.equal(failed.capacity.takeovers[0].to, 'agent1');
  assert.equal(failed.capacity.takeovers[1].action, 'escalate');
  assert.ok(!canVerify(failed, full.assignments));
  const next = schedule({ workers: workers.slice(1) });
  assert.equal(next.assignments[0].worker, 'agent1');
  assert.notEqual(next.assignments[0].binding, full.assignments[0].binding);
});

test('observe and run bind the same committed diff without extending map or QA', (t) => {
  const { root, taskId, task, git, write, map } = fixture(t);
  const rows = [{ stage: 'deployment', target: 'preview', result: 'pass', evidence: 'receipt' }];
  const observe = () => recordDelivery(root, taskId, 'observe', 'ops', rows);
  const before = observe();
  git('add', '--', ...task.scopeFiles);
  git('-c', 'user.name=fixture', '-c', 'user.email=fixture', 'commit', '-qm', 'release');
  assert.ok(computeTargetFingerprint(root).clean);
  const run = () => {
    const cli = path.join(import.meta.dirname, 'craft-delivery.mjs');
    const out = spawnSync(process.execPath, [cli, 'run', '--root', root, '--task-id', taskId,
      '--json'], { cwd: root, encoding: 'utf8' });
    assert.ok([0, 3].includes(out.status), out.stderr);
    return JSON.parse(out.stdout).assurance.rollout[4].status;
  };
  assert.equal(run(), 'unknown');
  assert.notEqual(observe().diff, before.diff);
  assert.equal(run(), 'reported_pass');
  assert.throws(map, /readable diff/u);
  assert.throws(() => recordDelivery(root, taskId, 'qa', 'qa', rows), /readable diff/u);
  write('app.mjs', 'export default true;');
  assert.throws(observe, /readable diff/u);
  git('restore', 'app.mjs');
  writeTaskState(root, { taskId, approved: false });
  assert.throws(observe, /approved/u);
});
