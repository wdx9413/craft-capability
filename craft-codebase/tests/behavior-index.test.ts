import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { runCraftCb } from '../cli.ts';
import { resolveProjectAnchor } from '../../shared/project-anchor.mjs';

test('behavior index follows named parameter edges, routes, implementations, clones and history', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'behavior-index-'));
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 5 }));
  const git = (...args: string[]) => execFileSync('git', args, { cwd: root });
  const save = () => {
    git('add', '*.ts');
    git('-c', 'user.name=fixture', '-c', 'user.email=test@local', 'commit', '-qm', 'fixture');
  };
  git('init', '-q');
  const write = (name: string, content: string) => writeFileSync(join(root, name), content);
  const query = (...args: string[]) => {
    const result = runCraftCb([...args, '--json'], root);
    assert.equal(result.exitCode, 0, result.output);
    return JSON.parse(result.output);
  };
  write('app.ts', 'function charge(req) {\n const fee = req.amount;\n persist(fee);\n}');
  write('db.ts', 'function persist(price: number) {\n db.save(price);\n emit(price);\n}');
  save();
  write('app.ts', 'function charge(req) {\n const fee = req.amount;\n if (fee) persist(fee);\n}\nfunction debug() {}');
  save();
  write('worker.py', '@app.route("/private-route")\ndef submit(x):\n    return charge(x)');
  write('Gateway.java', 'class Gateway implements Payment {\n @Autowired\n private Payment service;\n}');
  write('worker.go', 'func handle(input int) {\n send(input)\n}');
  const graph = () => query('dataflow', 'req.amount').graph;
  const first = graph();
  assert.equal(first.parsed, 5);
  assert.ok(first.hops.some((h: any) => h.to === 'db.ts' && h.parameter === 'price' && h.sinks[0].kind === 'storage'));
  assert.equal(graph().reused, 5);
  assert.ok(query('flow', 'submit').behavior.graph.symbols[0].route);
  assert.ok(query('flow', 'handle').behavior.graph.symbols[0].name === 'handle');
  assert.ok(query('flow', 'Payment').behavior.graph.links.some((r: any) => r.kind === 'implements'));
  assert.ok(query('flow', 'Payment').behavior.graph.links.some((r: any) => r.kind === 'injection'));
  const cache = new DatabaseSync(resolveProjectAnchor(root).codeIndexDb);
  try {
    assert.doesNotMatch(JSON.stringify(cache.prepare('SELECT body FROM behavior_units').all()), /private-route/);
  } finally { cache.close(); }
  write('db.ts', 'function persist(price: number) {\n send(price);\n emit(price);\n}');
  const fresh = graph();
  assert.equal(fresh.parsed, 1);
  assert.equal(fresh.hops[0].sinks[0].kind, 'message');
  write('args.ts', 'function unpack({ key }) {}');
  write('other.ts', 'function persist(price: number) {\n send(price);\n emit(price);\n}');
  assert.equal(graph().hops.length, 0);
  assert.ok(graph().unresolved.includes('persist'));
  assert.ok(query('flow', 'persist').behavior.graph.duplicates.length);
  const history = query('history', 'app.ts')[0];
  assert.equal(history.result.length, 2);
  assert.deepEqual(history.evolution.changes[0].added, ['debug']);
  assert.deepEqual(history.evolution.changes[0].modified, ['charge']);
  const prior = process.env.CRAFT_CB_GRAPH;
  try {
    process.env.CRAFT_CB_GRAPH = 'off';
    assert.equal(graph().disabled, true);
    assert.equal(query('history', 'app.ts')[0].evolution.status, 'disabled');
  } finally {
    if (prior === undefined) delete process.env.CRAFT_CB_GRAPH;
    else process.env.CRAFT_CB_GRAPH = prior;
  }
});

test('budget, corrupt records, transactional failure and snapshot deletion are explicit', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'behavior-budget-'));
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 5 }));
  const git = (...args: string[]) => execFileSync('git', args, { cwd: root });
  git('init', '-q');
  const save = (content: string) => {
    writeFileSync(join(root, 'bulk.ts'), content);
    git('add', 'bulk.ts');
    git('-c', 'user.name=test', '-c', 'user.email=test@local', 'commit', '-qm', 'fixture');
  };
  save('x'.repeat(4097));
  save(Array.from({ length: 513 }, (_, i) => `function f${i}() {}`).join('\n') + '\nReflect.invoke(x)\n'.repeat(270));
  const history = (file: string) => JSON.parse(runCraftCb(['history', file, '--json'], root).output)[0].evolution;
  assert.equal(history('bulk.ts').skipped, 2);
  assert.equal(history('missing.rb').status, 'unsupported');
  const graph = () => JSON.parse(runCraftCb(['dataflow', 'x'], root).output).graph;
  assert.equal(graph().truncated, true);
  rmSync(join(root, 'bulk.ts'));
  writeFileSync(join(root, 'source.ts'), `accept(x)\nfunction accept(y) {\n${'  db.save(y)\n'.repeat(12)}}`);
  assert.equal(graph().hops[0].sinks.length, 10);
  const db = new DatabaseSync(resolveProjectAnchor(root).codeIndexDb);
  try {
    assert.equal(db.prepare('SELECT count(*) AS n FROM behavior_units').get()?.n, 1);
    db.exec("UPDATE behavior_units SET checksum='broken'");
    assert.equal(graph().parsed, 1);
    db.exec("CREATE TRIGGER refuse BEFORE INSERT ON behavior_units BEGIN SELECT RAISE(ABORT,'denied'); END");
    writeFileSync(join(root, 'other.ts'), 'const unrelated = 3;');
    assert.equal(runCraftCb(['dataflow', 'x'], root).exitCode, 1);
    assert.equal(db.prepare('SELECT count(*) AS n FROM behavior_units').get()?.n, 1);
  } finally { db.close(); }
});
