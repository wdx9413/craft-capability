import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'runtime-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const write = (file, value) => fs.writeFileSync(path.join(root, file), value);
  const run = (args, input = '', code = 0, tool = 'diagnose') => {
    const res = spawnSync(process.execPath, [path.join(import.meta.dirname, `craft-${tool}.mjs`), '--json', ...args],
      { cwd: root, input, encoding: 'utf8' });
    assert.equal(res.status, code, res.stderr + res.stdout);
    assert.doesNotMatch(res.stderr + res.stdout, /private-value/);
    return res.stdout && JSON.parse(res.stdout);
  };
  return { run, write, root };
}
const line = (data) => `${JSON.stringify(data)}\n`;
test('two timeouts do not explain the remaining failures', (t) => {
  const { run, write } = fixture(t);
  write('app.js', 'throw Error()');
  const failure = { outcome: 'failure', cause: 'timeout', service: 'private-value', revision: 'abc', file: 'app.js', line: 1 };
  const log = line({ ...failure, id: 'a' }) + line({ ...failure, id: 'b' }) + line({ ...failure, id: 'a' });
  const result = run(['runtime', 'observe', '--total', '28', '--revision', 'def'], log);
  assert.equal(result.missing, 26);
  assert.equal(result.revision, 'different');
  assert.equal(result.groups[0].count, 2);
  assert.equal(result.groups[0].location, 'app.js:1');
  write('before', log);
  write('after', line({ id: 'a', outcome: 'success', service: 'other' }) + line({ id: 'b', outcome: 'success' }));
  const mismatch = run(['runtime', 'compare', '--before', 'before', '--log', 'after']);
  assert.equal(mismatch.paired, 0);
  assert.equal(mismatch.comparable, false);
  write('after', ['a', 'b'].map((id) => line({ id, outcome: 'success', service: failure.service })).join(''));
  assert.equal(run(['runtime', 'compare', '--before', 'before', '--log', 'after']).recovered, 2);
});

test('runtime bounds, malformed reports, non-comparable cohorts and missing sources', (t) => {
  const { run, write, root } = fixture(t);
  const observe = ['runtime', 'observe'];
  const compare = ['runtime', 'compare', '--before', 'before', '--log', 'after'];
  const a = line({ id: 'a', outcome: 'success', revision: 'one' });
  const b = line({ id: 'b', outcome: 'unknown', revision: 'two' });
  const c = line({ id: 'a', outcome: 'failure', file: 'gone.py', line: 1 });
  assert.equal(run(observe, '').status, 'no-match');
  assert.equal(run(observe, '{\nnull\n{}').invalid, 3);
  assert.equal(run(observe, a + c).groups[0].cause, 'conflict');
  assert.equal(run([...observe, '--revision', 'one'], a + b).revision, 'mixed');
  assert.equal(run([...observe, '--revision', 'one'], a).revision, 'match');
  assert.equal(run([...observe, '--revision', 'one'], c).revision, 'unknown');
  run([...observe, '--total', '0'], a, 2);
  run(['runtime', 'compare'], '', 2);
  assert.equal(run([...observe, '--log', 'absent'], '', 3).status, 'missing');
  fs.symlinkSync(root, path.join(root, 'unsafe'));
  run([...observe, '--log', 'unsafe'], '', 2);
  write('before', 'x'.repeat(1024 * 1024 + 1));
  write('after', b + c);
  assert.equal(run(compare, '', 3).before.status, 'truncated');
  write('before', a);
  const result = run(compare);
  assert.equal(result.comparable, false);
  assert.equal(result.regressed, 1);
  write('after', a);
  assert.equal(run(compare).recovered, 0);
  write('after', Array.from({ length: 5001 }, (_, id) => line({ id: String(id), outcome: 'success' })).join(''));
  assert.equal(run(compare, '', 3).status, 'truncated');
});

test('local probe never exposes or executes script bodies', (t) => {
  const { run, write } = fixture(t);
  const local = ['runtime', 'local'];
  assert.equal(run(local).manifest, 'missing');
  run([...local, '--pid', '-1'], '', 2);
  write('package.json', '{');
  assert.equal(run(local).manifest, 'invalid');
  write('package.json', 'x'.repeat(1024 * 1024 + 1));
  assert.equal(run(local).manifest, 'truncated');
  write('package.json', '{}');
  assert.equal(run([...local, '--pid', '2147483647']).process, 'absent');
  write('package.json', line({ scripts: { dev: 'private-value', test: 'private-value', 'private-value': 'secret' } }));
  const result = run([...local, '--pid', String(process.pid)]);
  assert.equal(result.process, 'present');
  assert.deepEqual(result.scripts, ['test', 'dev']);
});

test('runtime distinguishes pipe overflow, failure and inaccessible local sources', async (t) => {
  const { runtime } = await import('./lib/runtime.mjs');
  const { default: child } = await import('node:child_process');
  const { syncBuiltinESMExports } = await import('node:module');
  const { root, write } = fixture(t);
  const error = (code) => Object.assign(new Error('private-value'), { code });
  const pipe = t.mock.method(child, 'spawnSync', () => ({ status: null, error: error('ENOBUFS') }));
  syncBuiltinESMExports();
  t.after(() => { pipe.mock.restore(); syncBuiltinESMExports(); });
  assert.equal(runtime(root, 'observe', {}).status, 'truncated');
  pipe.mock.mockImplementation(() => ({ status: null, error: error('ETIMEDOUT') }));
  assert.equal(runtime(root, 'observe', {}).status, 'failed');
  t.mock.method(process, 'kill', () => { throw error('EPERM'); });
  assert.equal(runtime(root, 'local', { pid: 1 }).process, 'unknown');
  write('logs', '');
  const open = t.mock.method(fs, 'openSync', () => { throw error('EACCES'); });
  assert.equal(runtime(root, 'observe', { log: 'logs' }).status, 'denied');
  open.mock.mockImplementation(() => { throw error('EIO'); });
  assert.equal(runtime(root, 'observe', { log: 'logs' }).status, 'failed');
  open.mock.restore();
});

test('runtime help advertises local observation and comparison', (t) => {
  const { run } = fixture(t);
  assert.match(run(['--help']).text, /runtime local.*runtime observe.*runtime compare/);
  assert.equal(run(['analyze'], 'TypeError: failed').groups[0].errorSig, 'js:TypeError');
  run(['joint'], '', 2, 'delivery');
});
