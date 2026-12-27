import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { isolatedState } from './fixtures/isolated-state.mjs';
import { recordTrace } from 'craft-common-base/trace';
import { writeTaskState, readTaskEvidence } from './lib/task-state.mjs';

test('run proposes scoped tests without executing them and surfaces measured rereads', (t) => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'collaboration-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const git = (...args) => execFileSync('git', args, { cwd: root });
  const write = (file, value) => fs.writeFileSync(path.join(root, file), value);
  git('init', '-q', '-b', 'feature');
  write('calc.ts', 'export function price() { return 1; }');
  write('order.ts', 'export function total() { return price(); }\nexport function other() { return 1; }');
  write('order.test.ts', 'total();');
  write('other.test.ts', 'other(); const message = "price()"; // total()');
  write('test_notes.py', '# price()');
  write('out.test.ts', 'price();');
  git('add', '.');
  git('-c', 'user.name=test', '-c', 'user.email=test-local', 'commit', '-qm', 'base');
  const scopeFiles = ['calc.ts', 'order.ts', 'order.test.ts', 'other.test.ts', 'calc.test.ts', 'notes.md', 'test_notes.py'];
  writeTaskState(root, { taskId: 'demo', mode: 'manual', scopeFiles, acceptanceItems: ['price'] }, { approvePlan: true });
  const env = { ...isolatedState, PATH: process.env.PATH, SC_TASK_ID: 'demo' };
  const run = (...args) => JSON.parse(execFileSync(process.execPath,
    [path.join(import.meta.dirname, 'craft-delivery.mjs'), 'run', '--json', ...args], { cwd: root, env }));
  assert.equal(run().action, 'implement');
  write('calc.ts', 'export function price() { return 2; }');
  write('calc.test.ts', 'price(); throw Error("never run");');
  const first = run();
  assert.equal(first.action, 'map');
  assert.deepEqual(first.impact.candidates, ['calc.test.ts', 'order.test.ts']);
  assert.deepEqual(first.impact.indirect, ['order.test.ts']);
  assert.equal(first.impact.advisory, true);
  assert.equal(fs.existsSync(path.join(root, '.craft')), false);
  fs.mkdirSync(path.join(root, '.craft'));
  const plan = { task: 'demo', revision: first.revision, nodes: [] };
  write('.craft/plan.json', JSON.stringify(plan));
  assert.deepEqual(run('--file', '.craft/plan.json').planning.steps, []);
  write('.craft/plan.json', JSON.stringify({ ...plan, revision: 'old' }));
  assert.throws(() => run('--file', '.craft/plan.json'));
  assert.throws(() => run('--file', '.craft/plan.json', '--run-mapped', 'old'));
  assert.equal(readTaskEvidence(root, 'verify'), null);
  assert.equal(first.optimization, undefined);
  for (let i = 0; i < 2; i++) {
    recordTrace({ plugin: 'craft-slim',
      cmd: 'expand',
      repoRoot: root,
      outcome: 'ok',
      durationMs: 1,
      metrics: { expanded_chars: 200 } }, { env });
  }
  const second = run();
  assert.equal(second.stop, 'no_progress');
  assert.equal(second.recommendation, 'inspect_blocker');
  assert.equal(second.optimization.expansions, 2);
  assert.equal(second.optimization.expandedChars, 400);
  assert.equal(second.optimization.advisory, true);
  env.SC_USAGE_ADVICE = 'off';
  env.SC_TEST_IMPACT = 'off';
  assert.equal(run().optimization, undefined);
  assert.equal(run().impact.status, 'disabled');
  delete env.SC_TEST_IMPACT;
  write('calc.ts', 'x'.repeat(300000));
  assert.equal(run().impact.status, 'partial');
  write('calc.ts', 'export function renamed() {}');
  assert.deepEqual(run().impact.candidates, []);
  fs.unlinkSync(path.join(root, 'order.ts'));
  assert.equal(run().impact.status, 'partial');
});
