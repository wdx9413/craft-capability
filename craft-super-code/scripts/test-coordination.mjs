import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { execFileSync } from 'node:child_process';
import { writeTaskState } from './lib/task-state.mjs';
import { joint } from './lib/joint.mjs';
import { canVerify, coordinate } from './lib/coordination.mjs';

const hash = 'a'.repeat(64);
const worker = (id, skills, state = 'idle') => ({ id, state, skills });
const workers = [worker('all', ['ui', 'api']), worker('web', ['ui']), worker('qa', ['test'], 'busy')];
const repositories = ['screen', 'service', 'check', 'next'].map((name, i) => ({
  name, task: 'sample', needs: [], skills: [['ui'], ['api'], ['test'], []][i],
}));
const scopes = new Map(repositories.map(({ name }) => [name, { scope: ['privateMarker'] }]));
const execution = repositories.map(({ name, task }) => ({ name, task, action: 'advance' }));
const waves = [['screen', 'service', 'check'], ['next']];
const sharedFacts = [{ key: 'schema', digest: hash }];
const plan = { workers, repositories, sharedFacts };
const schedule = (opts = {}, steps = execution, available = scopes) =>
  coordinate({ ...plan, ...opts }, hash, waves, steps, available);

test('joint only proposes approved work, respects shared resources and cannot credit agent claims', (t) => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'coordination-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 4 }));
  for (const name of ['screen', 'service']) {
    const cwd = path.join(root, name);
    fs.mkdirSync(cwd);
    const git = (...args) => execFileSync('git', args, { cwd });
    git('init', '-q', '-b', 'work');
    git('-c', 'user.name=fixture', '-c', 'user.email=fixture', 'commit', '--allow-empty', '-qm', 'initial');
    writeTaskState(cwd, { taskId: 'sample',
      mode: 'manual',
      scopeFiles: ['privateMarker'],
      acceptanceItems: ['joint'] }, { approvePlan: true });
    fs.writeFileSync(path.join(cwd, 'privateMarker'), 'initial');
  }
  const base = { contract: { repository: 'next', item: 'joint' },
    repositories: repositories.map((row) => ({ ...row, resources: ['port'] })) };
  const before = joint(root, base);
  assert.ok(!('coordination' in before));
  const current = joint(root, { ...base, workers });
  assert.equal(current.binding, before.binding);
  const occupied = joint(root, { ...base,
    workers: [...workers, { id: 'busy', state: 'busy', held: ['port'] }] });
  assert.equal(occupied.coordination.deferred[0].reason, 'resource_busy');
  assert.equal(current.coordination.assignments.length, 1, JSON.stringify(current.execution));
  const assignment = current.coordination.assignments[0];
  assert.equal(assignment.name, 'screen');
  assert.ok(!JSON.stringify(current.coordination).includes('privateMarker'));
  const result = { ...assignment, status: 'complete', evidenceHash: hash };
  assert.throws(() => joint(root, { ...base,
    workers,
    mapped: [{}],
    agentResults: [{ ...result, status: 'blocked' }] }, undefined, current.binding), /Resolve coordination/u);
  const withResult = () => joint(root, { ...base, workers, agentResults: [result] });
  assert.equal(withResult().coordination.results[0].action, 'verify_locally');
  assert.equal(withResult().ready, false);
  fs.writeFileSync(path.join(root, 'screen', 'privateMarker'), 'change');
  assert.equal(withResult().coordination.results[0].action, 'stale');
  assert.throws(() => joint(root, { ...base, agentResults: [] }));
});

test('assign idle specialists and handle stale, conflicting and failed handoffs conservatively', () => {
  const first = schedule();
  const job = first.assignments.find((row) => row.name === 'screen');
  assert.equal(job.worker, 'web');
  assert.equal(first.assignments.find((row) => row.name === 'service').worker, 'all');
  assert.equal(first.deferred.find((row) => row.name === 'next').reason, 'later_wave');
  assert.equal(first.deferred.find((row) => row.name === 'check').reason, 'no_available_worker');
  const receipt = { ...job, status: 'blocked', evidenceHash: hash };
  const agentResults = [receipt];
  assert.equal(schedule({ agentResults }).results[0].action, 'investigate');
  const duplicate = schedule({ agentResults: [receipt, { ...receipt, status: 'complete' }] });
  assert.deepEqual(duplicate.results.map((row) => row.action), ['resolve_conflict', 'resolve_conflict']);
  const stale = schedule({ sharedFacts: [], agentResults });
  assert.equal(stale.results[0].action, 'stale');
  assert.equal(schedule({ agentResults }, []).results[0].action, 'stale');
  const blocked = schedule({}, execution, new Map());
  assert.equal(blocked.deferred[0].reason, 'inspect_scope');
  const offline = schedule({ workers: [worker('web', [], 'offline')] });
  assert.equal(offline.assignments.length, 0);
  const single = schedule({ workers: [workers[0]] });
  assert.equal(single.assignments.length, 1);
  const idle = schedule({ workers: [{ id: 'other', state: 'idle' }] },
    [{ name: 'next', action: 'resolve' }]);
  assert.equal(idle.assignments.length, 0);
  assert.throws(() => schedule({ workers: [workers[0], workers[0]] }));
  assert.throws(() => schedule({ workers: [worker('bad worker', ['api'])] }));
  assert.throws(() => schedule({ workers: [worker('bad', ['api', 'api'])] }));
  assert.throws(() => schedule({ workers: [worker('bad', ['api'], 'lost')] }));
  assert.throws(() => schedule({ sharedFacts: [...sharedFacts, ...sharedFacts] }));
  assert.throws(() => schedule({ sharedFacts: [{ key: 'bad', digest: 'text' }] }));
  assert.throws(() => schedule({ agentResults: [{ ...receipt, status: 'approved' }] }));
  assert.throws(() => schedule({ agentResults: Array(65).fill(receipt) }));
});

test('mapped verification needs the whole current wave and consistent results', () => {
  const wave = execution.slice(0, 2);
  const current = schedule();
  const record = { ...current.assignments[0], evidenceHash: hash, status: 'complete' };
  const approved = (agentResults) => canVerify(schedule({ agentResults }), wave);
  assert.ok(canVerify(undefined, execution));
  assert.ok(canVerify(current, wave));
  assert.ok(!canVerify(current, execution));
  assert.ok(!canVerify(schedule({ workers: [] }), wave));
  assert.ok(!canVerify(schedule({ workers: [...workers, { id: 'lock', state: 'busy', held: ['port'] }],
    repositories: repositories.map((repo) => ({ ...repo, resources: ['PORT'] })) }), wave));
  assert.ok(approved([record]));
  assert.ok(!approved([record, record]));
  assert.ok(!approved([{ ...record, status: 'findings' }]));
  assert.ok(!approved([{ ...record, binding: hash }]));
  assert.ok(!canVerify(schedule({}, [{ ...wave[0], action: 'joint' }]), wave.slice(0, 1)));
});

test('joint respects configured analysis providers without opening external files', (t) => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'joint-settings-')));
  const { env } = process;
  process.env = { ...env, SC_TEST_IMPACT: 'on', CRAFT_SLIM: 'on' };
  t.after(() => {
    process.env = env;
    fs.rmSync(root, { recursive: true, force: true });
  });
  const inspect = (settings) => {
    process.env.CRAFT_TASK_PROVIDERS = settings;
    return joint(root, { repositories, contract: { repository: 'next', item: 'joint' } }).business;
  };
  for (const settings of ['[', 'null', '[]', '1', '{"impact":false}', '{"impact":"external.json"}']) {
    assert.deepEqual(inspect(settings), { status: 'disabled' });
  }
  for (const settings of ['{"compression":false}', '{"compression":"external.json"}']) {
    const business = inspect(settings);
    assert.ok(business.semantic);
    assert.equal(business.focus, undefined);
  }
  assert.ok(inspect('{}').focus);
  process.env.CRAFT_SLIM = 'off';
  assert.equal(inspect('{}').focus, undefined);
});

test('a refreshed joint binding invalidates agent receipts before another mapped run', (t) => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'joint-wave-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 4 }));
  const mapped = repositories.slice(0, 2).map(({ name }) => {
    const cwd = path.join(root, name);
    fs.mkdirSync(cwd);
    const git = (...args) => execFileSync('git', args, { cwd });
    git('init', '-q', '-b', 'work');
    git('-c', 'user.name=fixture', '-c', 'user.email=fixture', 'commit', '--allow-empty', '-qm', 'base');
    fs.writeFileSync(path.join(cwd, 'app.mjs'), 'export default true;');
    fs.writeFileSync(path.join(cwd, 'test-app.mjs'),
      'import assert from "node:assert"; import app from "./app.mjs"; assert.equal(app,true);');
    writeTaskState(cwd, { taskId: 'sample',
      mode: 'manual',
      scopeFiles: ['app.mjs', 'test-app.mjs'],
      acceptanceItems: ['joint'] }, { approvePlan: true });
    const row = { item: 'joint',
      files: ['app.mjs'],
      tests: ['test-app.mjs'],
      entry: 'open settings',
      expected: 'switch is enabled' };
    const cli = (cmd, ...args) => JSON.parse(execFileSync(process.execPath,
      [path.join(import.meta.dirname, 'craft-delivery.mjs'), cmd, '--root', cwd, '--json',
        '--actor', 'dev', ...args], { cwd, encoding: 'utf8' }));
    cli('map', '--data', JSON.stringify([row]));
    return { name, binding: cli('advance').binding };
  });
  const data = { ...plan,
    repositories: [...repositories.slice(0, 2), repositories[3]],
    contract: { repository: 'next', item: 'joint' },
    mapped };
  const current = joint(root, data);
  const receipt = { ...current.coordination.assignments[0], status: 'complete', evidenceHash: hash };
  const after = joint(root, { ...data, agentResults: [receipt] }, undefined, current.binding);
  assert.equal(after.stop, 'coordination');
  assert.equal(after.runs.length, 1);
  assert.equal(after.coordination.results[0].action, 'stale');
});
