import { strict as assert } from 'node:assert';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { runCraftCb } from '../cli.ts';

function ref(value: string) {
  return createHash('sha256').update(JSON.stringify([value])).digest('hex').slice(0, 24);
}

test('runtime-path uses committed declarations and scoped trace parents', (t) => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'cb-trace-'));
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 3 }));
  const write = (name: string, text: string | Buffer) => writeFileSync(path.join(root, name), text);
  const git = (...args: string[]) => execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim();
  git('init', '-q');
  write('api.ts', 'function charge() {\n  return 1;\n}\n');
  write('db.py', 'def lookup():\n    return 2\n');
  write('wide.py', 'a'.repeat(4097));
  write('README.md', 'not a declaration');
  git('add', '.');
  git('-c', 'user.name=Test', '-c', 'user.email=test', 'commit', '-qm', 'sample');
  const revision = ref(git('rev-parse', 'HEAD'));
  write('db.py', 'def changed():\n    return 3\n');
  const parent = {
    trace: ref('request'),
    environment: ref('env'),
    revision,
    service: ref('web'),
    span: ref('parent'),
    parent: null,
    source: { path: ref('api.ts'), line: 2 },
  };
  const child = {
    ...parent,
    service: ref('db'),
    span: ref('child'),
    parent: parent.span,
    source: { path: ref('db.py'), line: 2 },
  };
  assert.match(runCraftCb(['--help'], root).output, /runtime-path/u);
  assert.match(runCraftCb([], root).output, /runtime-path/u);
  const cli = () => runCraftCb(['runtime-path', 'report'], root);
  const run = (timeline: unknown[], omitted = 0) => {
    write('report', JSON.stringify({ status: 'observed', timeline, omitted }));
    const result = cli();
    assert.equal(result.exitCode, 0, result.output);
    return JSON.parse(result.output);
  };
  const mapped = run([parent, child]);
  assert.equal(mapped.status, 'mapped');
  assert.equal(mapped.nodes[1].declarations[0].name, 'lookup');
  assert.equal(mapped.nodes[0].language, 'typescript');
  assert.deepEqual(mapped.edges, [{ from: parent.span, to: child.span, crossService: true }]);
  for (const patch of [{ trace: ref('other') }, { environment: ref('other') }, { revision: ref('old') },
    { source: null }, { environment: undefined }, { source: { path: ref('api.ts'), line: 500 } },
    { source: { path: ref('wide.py'), line: 1 } }, { source: { path: ref('unknown'), line: 1 } }]) {
    const partial = run([parent, { ...child, ...patch }]);
    assert.equal(partial.status, 'partial');
    assert.equal(partial.edges.length, 0);
  }
  assert.equal(run([child]).status, 'partial');
  assert.equal(run([parent], 1).status, 'partial');
  write('report', JSON.stringify({ timeline: [parent, parent] }));
  assert.equal(cli().exitCode, 1);
  write('report', JSON.stringify({ timeline: [{ ...parent, parent: child.span }, child] }));
  assert.equal(cli().exitCode, 1);
  write('report', Buffer.from([255]));
  assert.equal(cli().exitCode, 1);
  write('report', 'a'.repeat(1048577));
  assert.equal(cli().exitCode, 1);
});
