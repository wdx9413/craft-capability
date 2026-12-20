import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { businessImpact, proposeTests } from './lib/scoped-impact.mjs';
import { intelligence } from '../../craft-codebase/intelligence.mjs';

test('infer only scoped evidence and correlate state, types, lineage and observed service calls', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'knowledge-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const write = (file, source) => fs.writeFileSync(path.join(root, file), source);
  const secret = 'privateMarker';
  write('package.json', JSON.stringify({ scripts: { build: secret, test: secret }, dependencies: { react: secret } }));
  write('Dockerfile', 'FROM node');
  write('pom.xml', '<dependency>spring-boot</dependency>');
  write('unapproved.ts', secret);
  write('orders.ts', [
    'export interface Order {',
    '  privateMarker: number;',
    '}',
    'export function accept() {',
    '  const request = load();',
    '  const copy = request;',
    "  if (status === 'PENDING') {",
    "    status = 'CLOSED';",
    "    publish('privateMarker', copy);",
    '  }',
    '}',
  ].join('\n'));
  write('consumer.ts', [
    'interface Order {',
    '  privateMarker?: string;',
    '}',
    'export function consume() {',
    "  subscribe('privateMarker');",
    '  const q = "select * from orders";',
    '}',
  ].join('\n'));
  write('consumer.test.ts', 'consume();');
  write('worker.py', 'def worker():\n  return 1');
  const scopes = [['orders.ts', 'package.json', 'Dockerfile'], ['consumer.ts', 'consumer.test.ts', 'pom.xml'], ['worker.py']];
  const repos = scopes.map((scope, i) => ({ scope, root, changed: i ? [] : ['orders.ts'] }));
  const from = { repo: 1, index: 0, line: 5 };
  const to = { repo: 2, index: 0, line: 2 };
  const runtime = { edges: [{ from, to, count: 2, secret }] };
  const info = businessImpact(repos, { runtime }).intelligence;
  assert.ok(!JSON.stringify(info).includes(secret));
  assert.ok(info.projects[0].build.includes('node'));
  assert.ok(info.projects[0].environment.includes('container'));
  assert.ok(info.projects[0].stack.includes('react'));
  assert.ok(info.projects[1].stack.includes('spring'));
  assert.ok(info.types.some((row) => row.conflict));
  assert.equal(info.transitions[0].to.line, 8);
  assert.ok(info.lineage.some((row) => row.from.line === 5 && row.to.line === 6));
  assert.ok(info.services.some((row) => row.kind === 'message'));
  assert.ok(info.services.some((row) => row.kind === 'runtime' && row.count === 2));
  assert.ok(info.gaps.some((row) => row.repo === 2));
  assert.ok(info.tests.some((row) => row.repo === 1));
  assert.ok(!businessImpact(repos).intelligence.affected.some((row) => row.repo === 2));
  assert.ok(!fs.existsSync(path.join(root, secret)));
  const invalid = { edges: [{ from, to: { ...to, line: 90 }, count: 1 }] };
  assert.ok(businessImpact(repos, { runtime: invalid }).intelligence.partial);
  assert.ok(intelligence([], { runtime: {} }).partial);
});

test('manifest and file budgets share one read without widening the permitted set', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'manifest-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const write = (file, source) => fs.writeFileSync(path.join(root, file), source);
  write('package.json', '{"scripts":{"test":"never execute"}}');
  write('users.ts', 'export function user() {}');
  write('users.test.ts', 'user();');
  const spy = t.mock.method(fs, 'openSync');
  const files = ['package.json', 'users.ts', 'users.test.ts'];
  const input = proposeTests(root, files, ['package.json', 'users.ts'], { history: false });
  const calls = spy.mock.calls.filter((call) => String(call.arguments[0]).endsWith('users.ts'));
  assert.equal(calls.length, 1);
  assert.equal(input.business.history.length, 0);
  assert.equal(input.business.intelligence.affected.length, 3);
  write('package.json', ' '.repeat(262144));
  const large = Array.from({ length: 8 }, (_, i) => `service${i}.ts`);
  for (const name of large) write(name, ' '.repeat(262144));
  const capped = proposeTests(root, ['package.json', ...large], []);
  assert.ok(capped.business.partial);
  write('missing.sql', 'select 1');
  const scope = ['missing.sql'];
  const sql = businessImpact([{ root, scope, changed: [] }]);
  assert.ok(sql.intelligence.projects[0].stack.includes('sql'));
});

test('invalid runtime counts and unbounded paths are not accepted', () => {
  const from = { repo: 0, index: 0, line: 1 };
  const events = [{ from, to: from, count: -1 }, null, { from, to: from, count: '1' }];
  const files = [{ ...from, source: '# disabled', language: 'python' }];
  assert.ok(intelligence(files, { runtime: { edges: events } }).partial);
  assert.ok(intelligence(files, { runtime: { edges: Array(129).fill({}) } }).partial);
  const source = Array(300).fill('status = "a"; status = "b";').join('\n');
  const bounded = intelligence([{ ...from, source, language: 'typescript' }]);
  assert.equal(bounded.transitions.length, 256);
  assert.ok(bounded.partial);
});

test('Java declarations and Go serialization tags link equivalent wire types', () => {
  const java = 'class Order {\n private String item;\n}';
  const go = 'type Order struct {\n Item string \x60json:"item"\x60\n}';
  const report = intelligence([
    { repo: 0, index: 0, source: java, language: 'java', changed: true },
    { repo: 1, index: 0, source: go, language: 'go', changed: false },
  ]);
  assert.equal(report.types.length, 1);
  assert.equal(report.types[0].conflict, false);
  assert.equal(report.affected.length, 2);
});
