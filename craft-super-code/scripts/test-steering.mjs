import { steer } from './lib/steering.mjs';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { getTaskDir, writeTaskState } from './lib/task-state.mjs';
import { learn } from '../../craft-context/learning.mjs';
import { lineage } from '../../craft-codebase/lineage.mjs';
import { allocate } from '../../craft-slim/allocation.mjs';
import { select } from '../../craft-usage/selection.mjs';
import { isolatedState } from './fixtures/isolated-state.mjs';

test('bounded observations preserve uncertainty and rank historical failures before successes', () => {
  const win = { passed: true, firstAcceptance: true, attempts: 1, failures: 0 };
  const lost = { ...win, firstAcceptance: false };
  assert.equal(learn([win]).policy, 'observe');
  assert.equal(learn([win, win]).policy, 'reuse');
  assert.equal(learn([win, lost]).policy, 'challenge');
  assert.equal(learn([{ ...win, failures: 1 }]).policy, 'reproduce');
  assert.equal(select({}, 1).route, 'standard');
  assert.equal(select({ denials: 1 }, 1).route, 'check_protection');
  assert.equal(select({ stopRequests: 1 }, 1).route, 'check_protection');
  assert.equal(select({}, 2).route, 'change_hypothesis');
  assert.equal(select({}, 0, { warning: true }).route, 'focus');
  const plan = allocate({ expansions: 2 }, { limit: 100, used: 80 });
  assert.equal(plan.total, 20);
  assert.equal(plan.sources + plan.tests + plan.reserve, 20);
  assert.equal(allocate({}, null).total, null);
});

test('field links span Java, Go, Python and TypeScript without returning source', () => {
  const files = ['@JsonProperty("order_id")', 'Order string `json:"order_id,omitempty"`',
    'id = Field(alias="order_id")', 'order_id: string', 'other: string']
    .map((source, index) => ({ source, index, changed: index === 0 }));
  const result = lineage(files);
  assert.deepEqual(result.consumers[0].map((row) => row.index), [0, 1, 2, 3]);
  assert.equal(result.truncated, false);
  assert.ok(!JSON.stringify(result).includes('order_id'));
  for (const source of ['\n'.repeat(2049), 'value: int\n'.repeat(33),
    Array.from({ length: 513 }, (_, i) => `id${i}: int`).join('\n')]) {
    assert.equal(lineage([{ source, index: 0, changed: true }]).truncated, true);
  }
});

test('drive checks explicit bindings and carries forward verified history only', (t) => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'steering-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const git = (...args) => execFileSync('git', args, { cwd: root });
  const write = (name, body) => fs.writeFileSync(path.join(root, name), body);
  git('init', '-q', '-b', 'feature');
  write('calc.mjs', 'export default 0;');
  git('add', '.');
  git('-c', 'user.name=test', '-c', 'user.email=test-local', 'commit', '-qm', 'base');
  write('calc.mjs', 'export default 1;');
  write('test-calc.mjs', 'import assert from "node:assert";import n from "./calc.mjs";assert.equal(n,1);');
  /** @type {NodeJS.ProcessEnv} */
  const env = { ...isolatedState, PATH: process.env.PATH, CRAFT_TRACE: 'off' };
  const scopeFiles = ['calc.mjs', 'test-calc.mjs'];
  const task = (taskId, mode = 'auto') => {
    env.SC_TASK_ID = taskId;
    writeTaskState(root, { taskId, mode, scopeFiles, acceptanceItems: ['price'] }, { approvePlan: true });
  };
  const cli = (code, ...args) => {
    const cmd = path.join(import.meta.dirname, 'craft-delivery.mjs');
    const response = spawnSync(process.execPath, [cmd, ...args, '--json'], { cwd: root, env, encoding: 'utf8' });
    assert.equal(response.status, code, response.stderr + response.stdout);
    return response.stdout ? JSON.parse(response.stdout) : response.stderr;
  };
  const map = () => cli(0, 'map', '--actor', 'dev', '--data', JSON.stringify([{ item: 'price',
    files: ['calc.mjs'],
    tests: ['test-calc.mjs'],
    entry: 'price',
    expected: 'one' }]));
  const signals = { compression: {}, protection: {}, usage: {} };
  const example = { taskId: 'future', mode: 'auto', scopeFiles, acceptanceItems: ['price'] };
  const route = () => steer(root, example, { signals }, 0, { limit: 100, used: 10 });
  signals.protection.counts = { stopRequests: 1 };
  assert.deepEqual(route().tools, ['craft-doctor']);
  signals.protection.counts = {};
  assert.equal(route().allocation.sources, 27);
  assert.deepEqual(steer(root, example, { signals }, 2).tools, ['craft-diagnose']);
  signals.usage.counts = { inputTokens: 100, reworkInputTokens: 60 };
  assert.deepEqual(route().tools, ['craft-usage audit']);
  assert.match(cli(0, '--help').text, /drive/u);
  task('manual', 'manual');
  assert.match(cli(2, 'drive'), /auto/u);
  fs.mkdirSync(path.join(root, '.craft'));
  for (const id of ['first', 'second', 'third']) {
    task(id);
    env.SC_TOKEN_LIMIT = '1';
    assert.equal(cli(3, 'drive').action, 'pause');
    delete env.SC_TOKEN_LIMIT;
    const start = cli(0, 'drive');
    assert.equal(start.action, 'map');
    if (id === 'third') {
      assert.equal(start.steering.history.policy, 'reuse');
      assert.ok(start.steering.tools.includes('craft-ctx'));
    }
    map();
    const preview = cli(0, 'drive');
    assert.equal(preview.action, 'verify');
    assert.match(cli(2, 'drive', '--run-mapped', 'wrong'), /binding/u);
    const evidence = { task: id,
      revision: preview.revision,
      nodes: [{ id: 'step',
        roles: ['datasec'],
        claims: [],
        needs: [],
        resources: [],
        done: false }] };
    write('.craft/step.json', JSON.stringify(evidence));
    env.SC_TOKEN_LIMIT = '1';
    assert.equal(cli(3, 'drive', '--file', '.craft/step.json').action, 'pause');
    delete env.SC_TOKEN_LIMIT;
    assert.match(cli(2, 'drive'), /binding/u);
    assert.equal(cli(3, 'drive', '--file', '.craft/step.json').action, 'resolve_plan');
    const reviewed = { ...evidence, nodes: [] };
    write('.craft/step.json', JSON.stringify(reviewed));
    const approved = cli(0, 'drive', '--file', '.craft/step.json');
    assert.notEqual(approved.binding, preview.binding);
    assert.match(cli(2, 'drive', '--run-mapped', approved.binding), /binding/u);
    write('.craft/step.json', JSON.stringify({ ...reviewed, ignored: true }));
    assert.match(cli(2, 'drive', '--file', '.craft/step.json', '--run-mapped', approved.binding), /binding/u);
    write('.craft/step.json', JSON.stringify(reviewed));
    const advanced = cli(0, 'drive', '--file', '.craft/step.json', '--run-mapped', approved.binding);
    assert.equal(advanced.verificationExit, 0);
    assert.equal(advanced.action, 'coverage');
    cli(0, 'qa', '--actor', 'independent', '--data', JSON.stringify([{ item: 'price',
      observed: 'one',
      evidence: 'calc fixture',
      result: id === 'third' ? 'fail' : 'pass' }]));
  }
  task('last');
  assert.equal(cli(0, 'drive').steering.history.policy, 'challenge');
  task('third');
  map();
  task('last');
  assert.equal(cli(0, 'drive').steering.history.policy, 'reuse');
  env.CRAFT_CTX_AUTO_LEARN = 'off';
  assert.equal(cli(0, 'drive').steering.history.policy, 'disabled');
  delete env.CRAFT_CTX_AUTO_LEARN;
  fs.writeFileSync(path.join(getTaskDir(root, 'first'), 'outcomes.json'), '{');
  assert.equal(cli(0, 'drive').steering.history.policy, 'unavailable');
  for (let i = 0; i < 65; i++) fs.mkdirSync(getTaskDir(root, String(i)));
  assert.equal(cli(0, 'drive').steering.history.policy, 'partial');
});

test('guard receipts remain separate from native prompt interception', async () => {
  const { advise } = await import('../../craft-datasec/advice.mjs');
  const results = { control: 'received', extra: 'received', email: 'blocked', phone: 'blocked' };
  const probe = { host: 'codex', at: 100, scope: 'isolated-guard', results };
  const input = { host: 'codex', probe, now: 200 };
  const guarded = advise(input);
  assert.equal(guarded.guardedPrompt, 'observed_block');
  assert.equal(guarded.isolatedPrompt, 'unknown');
  assert.equal(advise({ ...input, now: 90000000 }).guardedPrompt, 'unknown');
  assert.equal(advise({ ...input, host: 'claude' }).guardedPrompt, 'unknown');
  assert.equal(advise({ ...input, probe: { ...probe, scope: 'isolated-default' } }).isolatedPrompt,
    'observed_block');
});
