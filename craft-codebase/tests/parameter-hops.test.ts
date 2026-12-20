import { strict as assert } from 'node:assert';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { runCraftCb } from '../cli.ts';

function fixture(t: import('node:test').TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'hops-'));
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 5 }));
  execFileSync('git', ['init', '-q', root]);
  const write = (file: string, code: string) => writeFileSync(join(root, file), code);
  const trace = (limit = 50) => {
    const result = runCraftCb(['dataflow', 'req.value', '--max', String(limit)], root);
    assert.equal(result.exitCode, 0, result.output);
    return JSON.parse(result.output).graph;
  };
  return { write, trace };
}

test('dataflow crosses argument positions and local aliases, ends cycles, and never follows overwritten names', (t) => {
  const { write, trace } = fixture(t);
  write('api.ts', 'first(req.value)');
  write('layer.ts', 'function first(input) {\n const local = input;\n second(ctx, local);\n}');
  write('store.ts', 'function second(ctx, cost) {\n db.save(cost);\n third(cost);\n}');
  write('bus.ts', 'function third(msg) {\n first(msg);\n publish(msg);\n msg = other;\n ignored(msg);\n}');
  const graph = trace();
  assert.deepEqual(graph.hops.map((h: any) => [h.to, h.parameter, h.parent]), [
    ['layer.ts', 'input', null], ['store.ts', 'cost', 0], ['bus.ts', 'msg', 1],
  ]);
  assert.equal(graph.hops[1].sinks[0].kind, 'storage');
  assert.equal(graph.hops[2].sinks[0].kind, 'message');
  assert.deepEqual(graph.unresolved, ['first']);
  assert.equal(graph.boundaries[0].reason, 'cycle');
  assert.equal(graph.boundaries[0].parent, 2);
  assert.equal(graph.truncated, false);
  assert.equal(trace(2).truncated, true);
  write('store.ts', 'function second(ctx, cost) {\n next(cost);\n}');
  assert.deepEqual(trace().unresolved, ['next']);
});

test('ambiguous dispatch never silently chooses an implementation or a different language', (t) => {
  const { write, trace } = fixture(t);
  write('entry.java', 'service.charge(req.value);');
  write('other.py', 'def charge(value):\n    send(value)');
  assert.equal(trace().boundaries[0].reason, 'language');
  for (const name of ['Local', 'Remote']) {
    write(`${name}.java`, `class ${name} implements Payment {\n public void charge(int fee) {\n save(fee);\n }\n}`);
  }
  const graph = trace();
  assert.equal(graph.hops.length, 0);
  assert.equal(graph.boundaries[0].reason, 'ambiguous');
  assert.deepEqual(graph.boundaries[0].candidates.map((c: any) => c.path), ['Local.java', 'Remote.java']);
  assert.equal(trace(1).truncated, true);
  write('entry.java', 'service.unknown(req.value);');
  assert.equal(trace().boundaries[0].reason, 'missing');
});

test('unsupported parameters, indirect calls and traversal budgets are visible', (t) => {
  const { write, trace } = fixture(t);
  write('entry.ts', 'start(req.value)');
  write('mid.ts', 'function start({x}) {}');
  assert.equal(trace().boundaries[0].reason, 'parameter');
  write('mid.ts', 'function start(x) {\n invoke(x);\n}');
  assert.equal(trace().boundaries[0].reason, 'dynamic');
  write('mid.ts', `function start(x) {\n step1(x);\n}\n${Array.from({ length: 10 }, (_, i) =>
    `function step${i + 1}(x) {\n step${i + 2}(x);\n}`).join('\n')}`);
  const graph = trace();
  assert.equal(graph.hops.length, 8);
  assert.equal(graph.boundaries[0].reason, 'depth');
  assert.equal(graph.truncated, true);
});

test('sibling argument positions and single-line bodies remain distinct', (t) => {
  const { write, trace } = fixture(t);
  write('root.py', 'submit(req.value, req.value)');
  write('worker.py', 'def submit(a, b):\n    # skipped(a)\n    persist(b)\n    log(a)');
  write('disk.py', 'def persist(cost): db.save(cost)');
  const graph = trace();
  assert.deepEqual(graph.hops.map((h: any) => h.parameter), ['a', 'b', 'cost']);
  assert.equal(graph.hops[2].parent, 1);
  assert.equal(graph.hops[2].sinks[0].line, 1);
  assert.deepEqual(graph.unresolved, ['log']);
  write('root.py', 'submit(req.value, req.value, req.value, unrelated)');
  assert.equal(trace(1).truncated, true);
});
