import { execFileSync } from 'node:child_process';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { businessImpact, proposeTests } from './lib/scoped-impact.mjs';

test('calls, data, state, transitive contracts and tests retain scoped evidence only', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'semantic-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 4 }));
  const write = (file, text) => fs.writeFileSync(path.join(root, file), text);
  const marker = 'hiddenBusinessValue';
  write('a.ts', 'export function load() { return 1; }');
  write('b.ts', [
    'export function sendOrder() {',
    '  const row = load();',
    '  const payload = row;',
    "  status = 'PAID';",
    "  if (status === 'PAID') {",
    "    emit('hiddenBusinessValue', payload);",
    '  }',
    '}',
    'export function other() { return 2; }',
  ].join('\n'));
  write('c.ts', [
    'export function receive() {',
    "  subscribe('hiddenBusinessValue');",
    '  fetch("/orders");',
    '}',
  ].join('\n'));
  write('d.py', '@get("/orders")\ndef refresh():\n  return 1');
  write('test_orders.py', 'refresh()');
  write('unrelated.test.ts', 'other();');
  write('service.test.ts', 'sendOrder();');
  const scope = ['a.ts', 'b.ts', 'service.test.ts', 'unrelated.test.ts'];
  const changed = ['a.ts'];
  const repos = [{ root, scope, changed }, { root, scope: ['c.ts'], changed: [] },
    { root, scope: ['d.py', 'test_orders.py'], changed: [] }];
  const git = (...args) => execFileSync('git', args, { cwd: root });
  git('init', '-q', '-b', 'work');
  git('-c', 'user.name=t', '-c', 'user.email=t', 'commit', '--allow-empty', '-qm', 'base');
  const result = businessImpact(repos);
  assert.ok(!JSON.stringify(result).includes(marker));
  const { nodes, edges, tests, partial } = result.semantic;
  assert.equal(partial, false);
  assert.deepEqual(new Set(edges.map((edge) => edge.kind)), new Set(['call', 'message', 'api']));
  assert.ok(nodes.some((node) => node.flows.some((flow) => flow.kind === 'state')));
  assert.ok(nodes.some((node) => node.flows.some((flow) => flow.kind === 'data')));
  assert.deepEqual(tests.map((row) => row.repo), [0, 2]);
  assert.equal(result.focus.stage, 'joint');
  const local = proposeTests(root, scope, changed);
  assert.equal(local.business.focus.stage, 'map');
  assert.deepEqual(local.business.semantic.tests.map((row) => row.index), [2]);
  const failures = [{ repo: 0, index: 1, line: 4 }, { repo: 9, index: 99, line: 1 }, null];
  const repair = businessImpact(repos, { stage: 'repair', budget: { limit: 1, used: 1 }, failures });
  assert.equal(repair.focus.used, 0);
  assert.ok(repair.focus.deferred > 0);
  assert.deepEqual(repair.focus.failures, [failures[0]]);
  const verify = businessImpact(repos, { stage: 'verify', budget: { limit: 500, used: 0 }, failures });
  assert.equal(verify.focus.selected[0].line, 4);
  assert.ok(verify.focus.used <= verify.focus.limit);
});

test('large files, ambiguous calls and malformed budgets remain bounded', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'semantic-caps-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 4 }));
  const write = (file, text) => fs.writeFileSync(path.join(root, file), text);
  write('many.ts', 'function load() { return load(); }\n'.repeat(300));
  write('test.ts', 'load();');
  const scope = ['many.ts', 'test.ts'];
  const plan = businessImpact([{ root, scope, changed: scope }], { budget: { limit: NaN } });
  assert.equal(plan.semantic.nodes.length, 256);
  assert.equal(plan.semantic.edges.length, 1024);
  assert.ok(plan.semantic.partial);
  assert.equal(plan.focus.limit, 0);
  write('many.ts', `let x = 1;\n${'call(x);\n'.repeat(600)}`);
  write('test.ts', "fetch('/abc')\n".repeat(40));
  write('db.sql', ' '.repeat(33000));
  const limited = businessImpact([{ root, scope: [...scope, 'db.sql'], changed: ['many.ts'] }]);
  assert.ok(limited.semantic.partial);
  assert.equal(limited.semantic.nodes[0].flows.length, 16);
  write('junk.js', 'a();'.repeat(5000));
  const huge = businessImpact([{ root, scope: ['junk.js'], changed: [] }]);
  assert.ok(huge.semantic.partial);
  write('fresh.ts', 'function run() {}');
  const missing = businessImpact([{ root, scope: ['fresh.ts'], changed: ['fresh.ts'] }]);
  assert.equal(missing.historyPartial, true);
  assert.equal(missing.partial, true);
  assert.equal(missing.semantic.partial, false);
  const clean = businessImpact([{ root, scope: ['test.ts'], changed: [] }]);
  assert.ok(clean.semantic.partial);
});
