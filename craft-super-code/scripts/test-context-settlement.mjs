import './fixtures/isolated-state.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { CraftContextStore } from '../../craft-context/context-cli-store.ts';
import { handleContextHookPayload } from '../../craft-context/hook.ts';
import { register, hookTask, taskCommand } from './lib/continuity.mjs';
import { settleTaskContext } from './lib/context-settlement.mjs';
import { settle } from './settle-context.mjs';
import { recordTaskEvidence, updateDeliveryStatus, writeTaskState } from './lib/task-state.mjs';
import { computeTargetFingerprint } from './lib/diff-fingerprint.mjs';
import { main as classify } from './classify.mjs';
import { decideStopGate } from '../hooks/stop-gate.mjs';

function fixture(t, plan) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'settle-')));
  const original = process.env;
  process.env = { ...original, SC_SNAPSHOT: 'off', SC_SESSION_ID: 'lead', CRAFT_TRACE: 'off' };
  for (const key of ['SC_TASK_ID', 'CODEX_THREAD_ID', 'CLAUDE_SESSION_ID', 'ANTIGRAVITY_CONVERSATION_ID',
    'SC_AGENT_ID', 'CODEX_AGENT_ID', 'CLAUDE_CODE_AGENT_ID']) delete process.env[key];
  t.after(() => { process.env = original; fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 }); });
  const git = (...args) => execFileSync('git', args, { cwd: root });
  git('init', '-qb', 'feature');
  git('-c', 'user.name=test', '-c', 'user.email=test-local', 'commit', '--allow-empty', '-qm', 'fixture');
  const owner = { branch: 'feature', owner: 'lead', host: 'codex' };
  const managed = register(root, owner);
  const taskId = plan ? managed.taskId : 'repair';
  if (plan) plan(root, taskId);
  else writeTaskState(root, { taskId, planSummary: 'check quantities', approved: true });
  const store = new CraftContextStore(root);
  const entry = store.upsert({ member: 'knowledge',
    concept: 'rule',
    summary: 'Double the quantity',
    scopeTier: 'local',
    scopeTag: store.defaultRepoScope,
    tags: [],
    verified: true,
    confirmedByUser: true,
    sections: { conclusion: 'Double the quantity', boundary: 'one order', verification: 'check twice' } }).entry;
  const use = store.use({ id: entry.id, revision: 1, taskId, actionId: 'count' });
  const tmp = store.runtimeTmpDir();
  const queue = path.join(tmp, 'tasks', taskId, 'ctx-verifications.json');
  const input = { cwd: root, session_id: owner.owner, hook_event_name: 'Stop' };
  const verify = (expression, expected, useId) => {
    fs.writeFileSync(path.join(root, 'twice.js'), 'module.exports=x=>' + expression + ';');
    const result = spawnSync(process.execPath, [path.join(import.meta.dirname, 'craft-verify.mjs'),
      '--root', root, '--mode', 'test', '--anti-gaming', '--task-id', taskId, '--cmd', 'node --test twice.test.js',
      '--json', ...(useId ? ['--ctx-use-id', useId] : [])], { cwd: root, encoding: 'utf8' });
    assert.equal(result.status, expected, result.stdout + result.stderr);
  };
  fs.writeFileSync(path.join(root, 'twice.test.js'), [
    "const test = require('node:test'); const assert = require('node:assert/strict');",
    "const twice = require('./twice.js'); test('twice', () => { assert.equal(twice(3), 6); });",
  ].join('\n'));
  return { root, store, input, taskId, queue, owner, verify, use, tmp };
}

test('the managed Stop settles only the queued recovery and use when Context ran before the gate was observed', (t) => {
  const { store, input, taskId, queue, verify, use, tmp } = fixture(t);
  verify('x', 1);
  verify('x * 2', 0, use.useId);
  verify('x * 2', 0);
  assert.equal(fs.existsSync(queue), true);
  assert.equal(store.hookBinding('lead', 'codex').capture, false);
  handleContextHookPayload(input, undefined, 'codex');
  assert.equal(store.pipeline(taskId).pending.length, 1);
  fs.mkdirSync(path.join(tmp, 'handoff'), { recursive: true });
  fs.writeFileSync(path.join(tmp, 'handoff/handoff.md'), '## Decisions\n- Do not collect this decision');
  fs.writeFileSync(path.join(tmp, 'ctx-corrections.jsonl'), JSON.stringify({ summary: 'unrelated preference' }));
  const drafts = path.join(tmp, 'ctx-drafts.jsonl');
  const recovery = JSON.parse(fs.readFileSync(drafts, 'utf8').trim());
  for (const changes of [{ taskId: 'other' }, { evidenceId: 'other' }, { source: 'user_correction' }]) {
    fs.appendFileSync(drafts, JSON.stringify({ ...recovery, headline: 'unrelated', ...changes }) + '\n');
  }
  decideStopGate(input);
  assert.equal(store.pipeline().events.verifiedPass, 1);
  assert.equal(store.pipeline().states.trial, 1);
  assert.equal(fs.existsSync(queue), false);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(tmp, 'ctx-distill-state.json'))).candidates, {});
  decideStopGate(input);
  assert.equal(store.pipeline().events.feedback, 1);
});

test('releasing a worktree settles the original gate before removing its lease', (t) => {
  const { store, root, owner, queue, verify, use } = fixture(t);
  verify('x * 2', 0, use.useId);
  const released = taskCommand(root, 'release', owner, { currentBranch: 'feature' });
  assert.equal(released.lease, undefined);
  assert.equal(store.sessionTask('lead', 'codex'), undefined);
  assert.equal(store.pipeline().events.verifiedPass, 1);
  assert.equal(fs.existsSync(queue), false);
});

test('a completed gate can settle its own queue without restoring permission to recall', (t) => {
  const { store, root, owner, queue, verify, use, taskId } = fixture(t);
  verify('x * 2', 0, use.useId);
  assert.equal(settle(root, taskId, owner.owner), 0);
  process.env.SC_SESSION_ID = 'foreign';
  updateDeliveryStatus(root, 'completed', { taskId });
  assert.equal(store.pipeline().events.verifiedPass, 0);
  process.env.SC_SESSION_ID = owner.owner;
  assert.equal(updateDeliveryStatus(root, 'completed', { taskId }).deliveryStatus, 'completed');
  assert.equal(store.hookBinding(owner.owner, 'codex').capture, false);
  assert.equal(store.pipeline().events.verifiedPass, 1);
  assert.equal(fs.existsSync(queue), false);
});

test('explicit READY acceptance settles the queue, while ordinary passed, read-only and child sessions do not', (t) => {
  const gate = ['--mode', 'auto', '--files', 'twice.js,twice.test.js', '--acceptance', 'quantity', '--json'];
  const { root, store, taskId, verify, use, queue } = fixture(t, (dir, id) => {
    process.env.SC_AUTO_REVIEW = 'always';
    gate.push('--root', dir, '--task-id', id);
    const plan = execFileSync(process.execPath, [path.join(import.meta.dirname, 'classify.mjs'),
      ...gate, '--gate', 'plan', '--approve-plan'], { cwd: dir });
    assert.equal(JSON.parse(plan).action, 'IMPLEMENT');
  });
  const delivery = (cmd, data, actor = 'lead') => {
    const args = [path.join(import.meta.dirname, 'craft-delivery.mjs'), cmd, '--root', root, '--task-id', taskId,
      '--actor', actor, '--json', ...(data ? ['--data', JSON.stringify(data)] : [])];
    const result = spawnSync(process.execPath, args, { cwd: root, env: { ...process.env, SC_SESSION_ID: actor }, encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr + result.stdout);
    return JSON.parse(result.stdout);
  };
  const complete = (name) => {
    const { stage } = delivery('advance');
    assert.equal(stage.stage, name);
    delivery('stage', { stage: name,
      binding: stage.binding,
      result: 'pass',
      evidence: stage.criteria.map((c) => c + ' Quantity changed from three to six') });
  };
  complete('requirements');
  complete('design');
  complete('outcomes');
  fs.writeFileSync(path.join(root, 'twice.js'), 'module.exports=x=>x * 2;');
  delivery('map', [{ item: 'quantity',
    files: ['twice.js'],
    tests: ['twice.test.js'],
    entry: 'change order quantity',
    expected: 'quantity doubles' }]);
  verify('x * 2', 0, use.useId);
  const diffHash = computeTargetFingerprint(root).digest;
  recordTaskEvidence(root, 'coverage', { diffHash, ok: true, lines: { total: 1, covered: 1 }, branches: { total: 0, covered: 0 } });
  recordTaskEvidence(root, 'review', { diffHash, status: 'pass', verdict: 'LGTM', actor: 'reviewer' });
  complete('documentation');
  delivery('qa', [{ item: 'quantity',
    result: 'pass',
    observed: 'quantity doubled from three to six',
    evidence: 'checked order line quantity after applying the order update' }], 'qa');
  if (delivery('advance').stage?.stage === 'retro') complete('retro');
  assert.equal(updateDeliveryStatus(root, 'passed', { taskId }).deliveryStatus, 'passed');
  const accept = [...gate, '--gate', 'acceptance', '--verify-exit', '0'];
  for (const env of [{ CRAFT_CTX_READ_ONLY: '1' }, { SC_AGENT_ID: 'worker' }, { CODEX_THREAD_ID: 'child' },
    { CLAUDE_SESSION_ID: 'lead', SC_SESSION_ID: '' }, { ANTIGRAVITY_CONVERSATION_ID: 'lead', SC_SESSION_ID: '' }]) {
    const result = execFileSync(process.execPath, [path.join(import.meta.dirname, 'classify.mjs'), ...accept],
      { cwd: root, env: { ...process.env, ...env } });
    assert.equal(JSON.parse(result).action, 'READY');
    assert.equal(fs.existsSync(queue), true);
    assert.equal(store.pipeline().events.verifiedPass, 0);
  }
  const log = console.log;
  let report;
  delete process.env.SC_SESSION_ID;
  process.env.CODEX_THREAD_ID = 'lead';
  try {
    console.log = (raw) => { report = JSON.parse(raw); };
    assert.equal(classify(accept), 0);
  } finally { console.log = log; }
  assert.equal(report.action, 'READY');
  assert.equal(report.deliveryStatus, 'passed');
  assert.equal(fs.existsSync(queue), false);
  assert.equal(store.pipeline().events.verifiedPass, 1);
});

test('the settlement entry requires the same observed task, lease and gate before acknowledging a receipt', (t) => {
  const { root, owner, store, verify, use, taskId, tmp, queue } = fixture(t);
  verify('x * 2', 0, use.useId);
  const task = register(root, owner);
  assert.equal(settle(root, taskId, 'foreign'), 0);
  assert.equal(settle(root, 'other', owner.owner), 0);
  assert.equal(settle(root, taskId, owner.owner, { ...task, worktreePath: root + '/other' }), 0);
  assert.equal(settle(root, taskId, owner.owner, { ...task, archivedAt: new Date().toISOString() }), 0);
  assert.equal(settle(root, taskId, owner.owner, { ...task, lease: { ...task.lease, until: '2000-01-01' } }), 0);
  const gate = path.join(tmp, 'task-gate.json');
  const saved = fs.readFileSync(gate);
  fs.unlinkSync(gate);
  assert.equal(settle(root, taskId, owner.owner), 0);
  fs.writeFileSync(gate, JSON.stringify({ ...JSON.parse(saved), branch: 'other' }));
  assert.equal(settle(root, taskId, owner.owner), 0);
  assert.equal(fs.existsSync(queue), true);
  assert.equal(store.pipeline().events.verifiedPass, 0);
  fs.writeFileSync(gate, saved);
  assert.equal(settle(root, taskId, owner.owner), 1);
  assert.equal(settle(root, taskId, owner.owner), 0);
  assert.equal(store.pipeline().events.verifiedPass, 1);
  taskCommand(root, 'release', owner, { currentBranch: 'feature' });
  assert.equal(settle(root, taskId, owner.owner), 0);
});

test('a missing recovery draft defers its receipt while the adopted rule receives feedback once', (t) => {
  const { root, owner, store, verify, use, taskId, tmp, queue } = fixture(t);
  verify('x', 1);
  verify('x * 2', 0, use.useId);
  register(root, owner);
  const drafts = path.join(tmp, 'ctx-drafts.jsonl');
  const saved = fs.readFileSync(drafts);
  fs.unlinkSync(drafts);
  assert.equal(settleTaskContext(root, taskId, owner.owner, { input: { readOnly: true } }), 0);
  assert.equal(store.pipeline().events.verifiedPass, 0);
  assert.equal(settleTaskContext(root, taskId, owner.owner), 0);
  assert.equal(store.pipeline().events.verifiedPass, 1);
  assert.equal(fs.existsSync(queue), true);
  fs.writeFileSync(drafts, saved);
  assert.equal(settleTaskContext(root, taskId, owner.owner), 1);
  assert.equal(store.pipeline().states.trial, 1);
  assert.equal(settleTaskContext(root, taskId, owner.owner), 0);
  assert.equal(store.pipeline().events.feedback, 1);
  assert.equal(fs.existsSync(queue), false);
});

test('private, unbound and recursive stops preserve the queue and a malformed queue cannot block Stop', (t) => {
  const { store, root, queue, input, verify, use } = fixture(t);
  verify('x * 2', 0, use.useId);
  const stop = (payload, extra) => hookTask(root, { ...input, ...payload }, 'stop', { ...process.env, ...extra });
  for (const payload of [{ agent_id: 'worker' }, { readOnly: true }, { stop_hook_active: true }, { session_id: 'other' }]) { stop(payload); }
  for (const env of [{ SC_TASK_ID: 'other' }, { CRAFT_CTX_READ_ONLY: '1' }, { CRAFT_CTX_AUTO_LEARN: 'off' },
    { CRAFT_CTX_PRIVATE_DIRS: root }, { CRAFT_CTX_HOOK_ROOT: root + '/other' }]) stop({}, env);
  assert.equal(store.pipeline().events.verifiedPass, 0);
  const snapshot = fs.readFileSync(queue);
  fs.writeFileSync(queue, '{');
  assert.equal(stop({}).gateId, 'repair');
  assert.equal(store.pipeline().events.verifiedPass, 0);
  fs.writeFileSync(queue, snapshot);
  stop({});
  assert.equal(store.pipeline().events.verifiedPass, 1);
});

test('a Stop from another host with the same session ID cannot claim a live lease or settle its queue', (t) => {
  const { store, root, queue, input, verify, use } = fixture(t);
  verify('x * 2', 0, use.useId);
  delete process.env.SC_SESSION_ID;
  const foreign = { workspacePaths: [root], conversationId: input.session_id, hookEventName: 'Stop' };
  assert.equal(store.hookBinding(input.session_id, 'antigravity').capture, false);
  handleContextHookPayload(foreign, undefined, 'antigravity');
  assert.equal(hookTask(root, foreign, 'stop'), undefined);
  assert.ok(decideStopGate(foreign));
  assert.ok(decideStopGate(input, { host: 'claude' }));
  assert.equal(fs.existsSync(queue), true);
  assert.equal(store.pipeline().events.verified, 0);
  assert.ok(decideStopGate(input, { host: 'codex' }));
  assert.equal(store.pipeline().events.verifiedPass, 1);
  assert.equal(fs.existsSync(queue), false);
});
