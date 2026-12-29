import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';
import { execFileSync } from 'node:child_process';
import { handleContextMonitor } from '../hooks/context-monitor.mjs';
import { writeTaskState, readTaskState, getTaskDir } from './lib/task-state.mjs';
import { learning, notice, toolEvent } from './lib/events.mjs';
import { runDelivery } from './lib/advance.mjs';
import { dispatch, taskGoal } from './lib/dispatch.mjs';
import { isolatedState } from './fixtures/isolated-state.mjs';

function workspace(t) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'events-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 }));
  const env = { ...isolatedState, SC_TASK_ID: 'job', CRAFT_TRACE: 'off', PATH: process.env.PATH };
  const git = (...args) => execFileSync('git', args, { cwd: root, env });
  git('init', '-q', '-b', 'feature');
  git('-c', 'user.name=test', '-c', 'user.email=test', 'commit', '--allow-empty', '-qm', 'base');
  const scopeFiles = ['api.mjs', 'order.test.mjs', 'schema.sql', 'docs/adr/a.md', 'deploy.yaml', 'branch.md'];
  const task = { taskId: 'job', mode: 'manual', scopeFiles, acceptanceItems: ['order'], planSummary: '只读' };
  writeTaskState(root, task, { approvePlan: true });
  fs.writeFileSync(path.join(root, 'api.mjs'), 'function order() {}');
  fs.writeFileSync(path.join(root, 'order.test.mjs'), 'order();');
  const state = readTaskState(root, { taskId: 'job' });
  const fire = (name, data, options = {}) => handleContextMonitor({ hook_event_name: name,
    session_id: 'session',
    ...data }, { root, env, state, ...options });
  return { root, task: state.task, env, state, fire };
}

test('events respect binding, tool choice, denial and compaction', (t) => {
  const { root, state, env, fire } = workspace(t);
  const post = 'PostToolUse';
  assert.match(fire(post, { tool_name: 'Write' }).systemMessage, /call/u);
  assert.deepEqual(fire(post, { tool_name: 'Edit' }), {});
  assert.ok(fire('PostToolUseFailure', {}).systemMessage);
  assert.equal(toolEvent({ tool_response: { exit_code: 1 } }), 'failure');
  assert.deepEqual(fire(post, { tool_name: 'Read' }), {});
  assert.equal(toolEvent({ tool_name: 'Read' }), '');
  assert.ok(fire(post, { tool_input: { command: 'git switch beta' } }).systemMessage);
  assert.deepEqual(fire(post, { tool_name: 'Write' }, { state: {} }), {});
  assert.deepEqual(fire(post, { tool_name: 'Write' }, { env: { ...env, SC_DISPATCH: 'off' } }), {});
  const submit = 'UserPromptSubmit';
  const ask = () => fire(submit, { prompt: '修复代码' }).hookSpecificOutput.additionalContext;
  assert.match(ask(), /call/u);
  assert.deepEqual(fire(submit, { prompt:'修复代码' }), {}); // suppress identical routine routing too
  fire('PostCompact', {});
  assert.match(ask(), /call/u);
  const check = (s, vars, signals = {}) => notice(root, s, 'failure', signals, vars);
  for (const vars of [{}, { SC_TASK_ID: 'another' }, { ...env, SC_TEST_IMPACT: 'off' },
    { ...env, SC_DISCOVERY: 'off' }, { ...env, CRAFT_DATASEC_BLOCK_SHELL: '1' }]) {
    assert.equal(check(state, vars), '');
  }
  assert.equal(check(state, env, { protection: { counts: { stopRequests: 1 } } }), '');
  assert.equal(check({ ...state, effectiveApproved: false }, env), '');
  assert.equal(check(state, env, { impact: { source: 'external' } }), '');
  const active = { ...state, task: { ...state.task, mode: 'auto' } };
  assert.ok(check(active, {}));
  assert.equal(check({ ...active, source: 'other' }, {}), '');
  assert.equal(check({ ...active, taskId: 'other' }, {}), '');
  assert.deepEqual(fire(submit, { prompt: '纠正：schema' }, { state: {} }), {});
});

test('only correction category persists, delivery refreshes scoped facts and blocks read-only execution', (t) => {
  const { root, task, fire, env } = workspace(t);
  const dir = getTaskDir(root, task.taskId);
  const correction = fire('UserPromptSubmit', { prompt: '更正：预发分支 privateMarker' });
  const high = fire('UserPromptSubmit', { prompt: '更正：预发分支 privateMarker', context_usage_pct:88 },
    {env:{...env,SC_ROLLOVER_MODE:'off'}});
  assert.match(high.hookSpecificOutput.additionalContext,/纠正/u);
  assert.match(correction.hookSpecificOutput.additionalContext, /纠正/u);
  assert.doesNotMatch(fs.readFileSync(path.join(dir, 'correction.json'), 'utf8'), /privateMarker/u);
  const run = () => runDelivery(root, task.taskId);
  const result = run();
  assert.equal(result.learning.pending, 'branch');
  assert.equal(result.learning.refresh, true);
  assert.equal(run().learning.refresh, false);
  const from = { repo: 0, index: 0, line: 1 };
  const runtime = { edges: [{ from, to: { ...from, index: 1 }, count: 7 }] };
  const file = '.craft/runtime.json';
  assert.equal(fs.existsSync(path.join(root, '.craft')), false);
  fs.mkdirSync(path.join(root, '.craft'));
  fs.writeFileSync(path.join(root, file), JSON.stringify({ task: 'job', revision: result.revision, nodes: [], runtime }));
  const observed = runDelivery(root, task.taskId, undefined, undefined, file);
  assert.ok(observed.impact.business.intelligence.services.some((edge) => edge.count === 7));
  assert.ok(result.efficiency.usage);
  assert.equal(result.assurance.resume.action, 'check_read_only');
  const options = { revision: 'next', files: task.scopeFiles, validateOwner() {}, analysis: {} };
  assert.deepEqual(learning(root, task, options).topics.map((row) => row.topic),
    ['contract', 'project', 'schema', 'architecture', 'delivery', 'branch']);
  const params = { signals: {}, action: 'map', budget: { warning: true, limit: 800, used: 50 }, files: [] };
  assert.ok(dispatch(root, task, params, env).event.selected.includes('quick'));
  assert.ok(dispatch(root, task, { ...params, strategy: 'focus' }, env).event.conserve);
  assert.ok(dispatch(root, task, { ...params, action: 'verify' }, env).impact);
  assert.ok(dispatch(root, task, { ...params, action: 'repair' }, env).event.selected.includes('deep'));
  const row = { item: 'order', files: ['api.mjs'], tests: ['order.test.mjs'], entry: 'order', expected: 'one' };
  execFileSync(process.execPath, [path.join(import.meta.dirname, 'craft-delivery.mjs'),
    'map', '--actor', 'dev', '--data', JSON.stringify([row])], { cwd: root, env });
  assert.equal(run().action, 'check_read_only');
  fs.writeFileSync(path.join(dir, 'correction.json'), '{}');
  assert.equal(learning(root, task, options).pending, null);
  fs.writeFileSync(path.join(dir, 'learning.json'), 'invalid');
  assert.equal(learning(root, task, options).status, 'unavailable');
});

test('read-only constraints apply before implementation and corrections respect leases', (t) => {
  const { root, task, fire } = workspace(t);
  for (const file of task.scopeFiles.slice(0, 2)) fs.unlinkSync(path.join(root, file));
  const plan = { taskId: 'job',
    mode: 'manual',
    scopeFiles: task.scopeFiles,
    acceptanceItems: ['order'],
    planSummary: '实现只读页面' };
  assert.deepEqual(taskGoal(plan).constraints, []);
  assert.deepEqual(taskGoal({ ...plan, planSummary: '核对', constraints: ['read_only'] }).constraints, ['read_only']);
  writeTaskState(root, { ...plan, constraints: ['只读'] }, { approvePlan: true });
  assert.equal(runDelivery(root, 'job').action, 'check_read_only');
  const dir = path.join(root, '.git/craft');
  fs.mkdirSync(dir, { recursive: true });
  const row = { branch: 'feature',
    taskId: 'job',
    worktreePath: root,
    lease: { key: 'foreign', until: new Date(Date.now() + 60000).toISOString() } };
  fs.writeFileSync(path.join(dir, 'worktrees.json'), JSON.stringify({ version: 1, tasks: [row] }));
  fire('UserPromptSubmit', { prompt: '纠正：接口' }, { state: readTaskState(root, { taskId: 'job' }) });
  assert.equal(fs.existsSync(path.join(getTaskDir(root, 'job'), 'correction.json')), false);
});
