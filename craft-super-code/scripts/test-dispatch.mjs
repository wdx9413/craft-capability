import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { execFileSync } from 'node:child_process';
import { recordTrace, taskHash } from 'craft-common-base/trace';
import { runDataSecCli } from '../../craft-datasec/cli.ts';
import { extractErrorSignature } from './lib/log-dehydrate.mjs';
import { sessionHealth } from './lib/session-health.mjs';
import { readTaskState, writeTaskState } from './lib/task-state.mjs';
import { handleContextMonitor } from '../hooks/context-monitor.mjs';
import { dispatch, objective, promptAnalysis } from './lib/dispatch.mjs';
import { isolatedState } from './fixtures/isolated-state.mjs';

function workspace(t) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'dispatch-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 }));
  return root;
}

test('only fresh observations for this exact host, session and checkout count', (t) => {
  const root = workspace(t);
  const id = 'fixtureRootMarker';
  const env = { CRAFT_TRACE_DIR: root, CRAFT_DATASEC_DIR: root, CODEX_THREAD_ID: id };
  const get = (extra = {}) => sessionHealth(root, { ...env, ...extra });
  assert.equal(get().status, 'unknown');
  const fire = (cmd, session = id) => runDataSecCli(['codex', cmd],
    JSON.stringify({ cwd: root, session_id: session, hook_event_name: cmd, prompt: 'fixturePromptMarker' }), env);
  const missing = path.join(root, 'absent');
  for (const data of [{}, { cwd: missing, session_id: id }]) {
    const raw = JSON.stringify({ ...data, prompt: 'ok', hook_event_name: 'UserPromptSubmit' });
    assert.equal(runDataSecCli(['codex', 'UserPromptSubmit'], raw, env).exitCode, 0);
    assert.equal(get().status, 'unknown');
  }
  const alias = path.join(root, 'alias');
  fs.symlinkSync(root, alias);
  const raw = JSON.stringify({ cwd: alias, session_id: id, hook_event_name: 'PreToolUse' });
  runDataSecCli(['codex', 'PreToolUse'], raw, env);
  assert.equal(get().events.PreToolUse, 'ok');
  fire('UserPromptSubmit');
  assert.equal(get().status, 'observed');
  assert.equal(get().events.UserPromptSubmit, 'ok');
  assert.equal(get({ CRAFT_TRACE_HOST: 'claude' }).status, 'unknown');
  assert.equal(get({ CODEX_THREAD_ID: 'other' }).status, 'unknown');
  assert.equal(get({ CRAFT_TRACE: 'off' }).status, 'unknown');
  assert.equal(get({ CODEX_THREAD_ID: '' }).status, 'unknown');
  assert.equal(sessionHealth(os.tmpdir(), env).status, 'unknown');
  const file = path.join(root, fs.readdirSync(root).find((name) => name.endsWith('.jsonl')));
  assert.doesNotMatch(fs.readFileSync(file, 'utf8'), /fixtureRootMarker|fixturePromptMarker/u);
  const now = Date.now();
  assert.equal(sessionHealth(root, env, now + 900001).status, 'unknown');
  assert.equal(sessionHealth(root, env, now - 30000).status, 'unknown');
  const pause = path.join(root, 'pause-state.json');
  fs.writeFileSync(pause, JSON.stringify({ paused: true, expiresAt: new Date(now + 60000) }));
  assert.equal(get().status, 'paused');
  fs.writeFileSync(pause, '{}');
  fire('PreToolUse');
  assert.ok(get().events.PreToolUse);
  fire('SessionEnd');
  assert.equal(get().status, 'ended');
  fs.writeFileSync(file, 'invalid');
  assert.equal(get().status, 'unknown');
  const add = (cmd, outcome, offset) => recordTrace({ plugin: 'craft-datasec',
    cmd,
    host: 'codex',
    metrics: { session_hash: taskHash(root, id) },
    outcome,
    durationMs: 1,
    now: new Date(now + offset) }, { env });
  fs.writeFileSync(file, '');
  add('Other', 'denied', -5);
  add('UserPromptSubmit', 'denied', -1);
  add('UserPromptSubmit', 'ok', -3);
  assert.equal(get().events.UserPromptSubmit, 'denied');
  assert.equal(get().enforcement, 'unknown');
});

const task = { taskId: 'trial',
  mode: 'manual',
  scopeFiles: ['app.ts', 'app.test.ts'],
  planSummary: '只读排查接口故障',
  acceptanceItems: ['保护隐私'] };
const fact = { kind: 'workflow', key: 'checks', value: 'unit', evidence: 'verified', verifiedAt: Date.now() };

test('bounded prompt looks up approved task facts and applies no repository commands', (t) => {
  const root = workspace(t);
  const state = { task, effectiveApproved: true };
  const env = { HOME: root, XDG_STATE_HOME: root, SC_TASK_ID: 'trial', CRAFT_TRACE: 'off' };
  const ask = (options, signals = {}) => promptAnalysis(root, state, signals, options);
  assert.equal(ask(env), '');
  fs.writeFileSync(path.join(root, 'craft-knowledge.json'), JSON.stringify([fact]));
  assert.match(ask(env), /repository\/0\/consult/u);
  assert.equal(ask({}), '');
  assert.equal(ask({ ...env, SC_DISPATCH: 'off' }), '');
  assert.equal(ask(env, { recall: { source: 'external' } }), '');
  const submit = () => handleContextMonitor({ hook_event_name: 'UserPromptSubmit',
    session_id: 'fixture',
    prompt: '修复代码' }, { root, env, state }).hookSpecificOutput.additionalContext;
  assert.match(submit(), /repository/u);
  assert.deepEqual(handleContextMonitor({ hook_event_name:'UserPromptSubmit', session_id:'fixture',
    prompt:'修复代码' }, {root,env,state}), {});
  fs.writeFileSync(path.join(root, 'app.ts'), 'function load() { return 1; }');
  fs.writeFileSync(path.join(root, 'app.test.ts'), 'load();');
  assert.match(submit(), /call\/1\/1/u);
  const auto = { source: 'task', taskId: 'trial', task: { ...task, mode: 'auto' }, effectiveApproved: true };
  assert.match(promptAnalysis(root, auto, {}, {}, '代码'), /call/u);
  assert.equal(promptAnalysis(root, auto, {}, { SC_TASK_ID: 'other' }), '');
  assert.equal(promptAnalysis(root, auto, { protection: { counts: { denials: 1 } } }, {}), '');
  assert.equal(promptAnalysis(root, auto, { protection: { counts: { stopRequests: 1 } } }, {}), '');
  assert.equal(ask({ ...env, CRAFT_DATASEC_BLOCK_SHELL: '1' }), '');
  assert.doesNotMatch(promptAnalysis(root, auto, {}, { SC_TEST_IMPACT: 'off' }, '代码'), /call/u);
  assert.doesNotMatch(promptAnalysis(root, auto, { impact: { source: 'disabled' } }, {}, '代码'), /call/u);
  state.task = { ...task, deliveryStatus: 'completed' };
  assert.doesNotMatch(submit(), /repository/u);
  state.effectiveApproved = false;
  assert.equal(ask(env), '');
  assert.deepEqual(objective('review migration and deploy').constraints, ['confirm_destination', 'check_recovery']);
  assert.deepEqual(objective('更新文字'), { intents: [], constraints: [] });
});

test('delivery runs selected local analyses, records observations and leaves tests to the mapped gate', (t) => {
  const root = workspace(t);
  const env = { PATH: process.env.PATH,
    ...isolatedState,
    CRAFT_TRACE_DIR: path.join(isolatedState.CRAFT_DATA_DIR, 'events'),
    SC_TASK_ID: task.taskId,
    CODEX_THREAD_ID: 'probe' };
  const git = (...args) => execFileSync('git', args, { cwd: root, env });
  git('init', '-q', '-b', 'feature');
  git('-c', 'user.name=test', '-c', 'user.email=test', 'commit', '--allow-empty', '-qm', 'base');
  const invoke = (cmd, vars = {}) => JSON.parse(execFileSync(process.execPath,
    [path.join(import.meta.dirname, 'craft-delivery.mjs'), cmd, '--json'], { cwd: root, env: { ...env, ...vars } }));
  assert.equal(invoke('session').status, 'unknown');
  writeTaskState(root, task, { approvePlan: true });
  assert.equal(readTaskState(root).taskId, task.taskId);
  fs.writeFileSync(path.join(root, 'app.ts'), 'function load() { return 1; }');
  fs.writeFileSync(path.join(root, 'app.test.ts'), 'load(); throw Error("privateMarker");');
  const mapped = invoke('run');
  assert.equal(mapped.action, 'check_read_only');
  assert.deepEqual(mapped.analysis.performed, ['knowledge', 'experiment', 'impact', 'focus']);
  assert.deepEqual(mapped.analysis.goal.constraints, ['read_only', 'verify_consumers', 'check_protection']);
  assert.equal(mapped.analysis.experiment.status, 'absent');
  assert.ok(mapped.impact.business.focus.used > 0);
  assert.doesNotMatch(JSON.stringify(mapped), /privateMarker/u);
  const traces = fs.readdirSync(env.CRAFT_TRACE_DIR).filter((file) => file.endsWith('.jsonl')).sort().flatMap((file) =>
    fs.readFileSync(path.join(env.CRAFT_TRACE_DIR, file), 'utf8').trim().split('\n').map(JSON.parse));
  assert.deepEqual(traces.at(-1).metrics.local_analyses, mapped.analysis.performed);
  const disabled = invoke('run', { CRAFT_TASK_PROVIDERS: JSON.stringify({ usage: false, impact: false, recall: false }) });
  assert.deepEqual(disabled.analysis.performed, []);
  assert.equal(disabled.impact, undefined);
  assert.equal(invoke('run', { SC_TEST_IMPACT: 'off' }).impact.status, 'disabled');
});

test('repair changes its search roots, budget and strategy without expanding scope', (t) => {
  const root = workspace(t);
  fs.writeFileSync(path.join(root, 'app.ts'), 'function parse() {}');
  fs.writeFileSync(path.join(root, 'app.test.ts'), 'parse();');
  const call = (options = {}, env = {}) => dispatch(root, task, {
    signals: {}, action: 'repair', files: ['app.ts'], strategy: 'standard', failures: 1, ...options,
  }, env);
  assert.equal(call().route, 'inspect_diff');
  assert.equal(call({ reason: 'qa_failed' }).route, 'replay_acceptance');
  assert.equal(call({ signature: { file: 'app.ts', errorType: 'SyntaxError' } }).route, 'isolate_compile');
  const signature = { file: path.join(root, 'app.test.ts'), errorType: 'AssertionError' };
  assert.equal(call({ signature }).route, 'isolate_failure');
  assert.equal(extractErrorSignature('bad.ts').line, undefined);
  assert.equal(extractErrorSignature('Error').line, undefined);
  const trace = extractErrorSignature('AssertionError at app.test.ts:1:3');
  const isolated = call({ signature: trace }).impact.business;
  assert.deepEqual(isolated.focus.failures, [{ repo: 0, index: 1, line: 1 }]);
  assert.equal(isolated.semantic.nodes.find((row) => row.index === 1).changed, false);
  assert.ok(isolated.semantic.nodes.some((row) => row.changed && row.depth === undefined));
  const retry = call({ failures: 2, signature: trace }).impact.business;
  assert.ok(retry.semantic.nodes.some((row) => row.changed && row.depth === 0));
  assert.equal(call({ failures: 2 }).route, 'trace_dependencies');
  assert.equal(call({ failures: 2, signature }).impact.business.history.length, 0);
  assert.equal(call({ action: 'hand_off' }).status, 'deferred');
  assert.equal(call({ blocked: true }).status, 'deferred');
  assert.equal(call({ strategy: 'check_protection' }).status, 'deferred');
  assert.equal(call({}, { SC_DISPATCH: 'off' }).status, 'disabled');
  assert.deepEqual(call({ action: 'implement' }).performed, ['knowledge', 'experiment']);
  assert.deepEqual(call({}, { SC_USAGE_ADVICE: 'off', CRAFT_SLIM: 'off' }).performed, ['knowledge', 'impact']);
  assert.equal(call({ signals: { compression: { source: 'external' } } }).impact.business.focus, undefined);
  const focused = call({ action: 'verify', strategy: 'focus', budget: { limit: 20000, used: 200 } });
  assert.equal(focused.impact.business.focus.limit, 1024);
  assert.equal(focused.route, 'verify');
  assert.equal(call({ action: 'review', failures: 0 }).impact.business.focus.limit, 4096);
});

test('Claude failure and redaction traces keep non-blocking failures distinct from redaction', (t) => {
  const root = workspace(t);
  const env = { CRAFT_TRACE_DIR: root, CRAFT_DATASEC_DIR: root };
  const id = 'claudeFixture';
  const invoke = (cmd, input) => {
    const data = JSON.stringify({ hook_event_name: cmd, ...input });
    return JSON.parse(runDataSecCli(['claude', cmd], data, env).stdout);
  };
  assert.deepEqual(invoke('PostToolUseFailure', { session_id: id }), {});
  const output = invoke('PostToolUse', { session_id: id,
    tool_name: 'Read',
    tool_response: { stdout: ['sample', 'example.invalid'].join('@') } });
  assert.ok(output.hookSpecificOutput.updatedToolOutput);
  const traces = fs.readdirSync(root).filter((file) => file.endsWith('.jsonl')).flatMap((file) =>
    fs.readFileSync(path.join(root, file), 'utf8').trim().split('\n').map(JSON.parse));
  assert.deepEqual(traces.map((row) => row.metrics.decision), ['allow', 'redacted']);
  const help = execFileSync(process.execPath, [path.join(import.meta.dirname, 'craft-delivery.mjs'), '--help'],
    { cwd: root, env: { ...isolatedState, ...env, PATH: process.env.PATH }, encoding: 'utf8' });
  assert.match(help, /session/u);
});
