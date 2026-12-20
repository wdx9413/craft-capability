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

test('compare scopes each case by environment and service and verifies both builds', (t) => {
  const { run, write } = fixture(t);
  const args = ['runtime', 'compare', '--before', 'old', '--log', 'new', '--before-revision', 'a', '--revision', 'b'];
  const row = { id: 'same', environment: 'private-value', service: 'api', revision: 'a', outcome: 'failure' };
  const fixed = { ...row, revision: 'b', outcome: 'success' };
  write('old', line(row));
  write('new', line({ ...fixed, environment: 'other' }));
  assert.equal(run(args).recovered, 0);
  write('new', line({ ...fixed, environment: undefined }));
  assert.equal(run(args).comparable, false);
  write('old', line(row) + line({ ...row, service: 'db' }));
  write('new', line(fixed) + line({ ...fixed, service: 'db' }));
  const result = run(args);
  assert.equal(result.before.revision, 'match');
  assert.equal(result.recovered, 2);
  assert.equal(result.verifiedRecovery, true);
  assert.equal(run(args.slice(0, 6)).verifiedRecovery, false);
  assert.equal(run([...args.slice(0, -1), 'stale']).verifiedRecovery, false);
  write('new', line(fixed) + line({ ...fixed, service: 'db', outcome: 'failure' }));
  assert.equal(run(args).verifiedRecovery, false);
  assert.equal(run(['runtime', 'observe'], line({ ...row, environment: ' ' })).invalid, 1);
  write('old', line(row));
  write('new', line({ ...fixed, revision: 'a' }));
  assert.equal(run([...args.slice(0, -1), 'a']).verifiedRecovery, false);
  for (const field of ['service', 'environment']) {
    write('old', line({ ...row, [field]: undefined }));
    write('new', line({ ...fixed, [field]: undefined }));
    const unscoped = run(args);
    assert.equal(unscoped.recovered, 1);
    assert.equal(unscoped.verifiedRecovery, false);
  }
});

test('reject padded revisions and malformed UTF-8 before comparing cohorts', (t) => {
  const { run, write } = fixture(t);
  const args = ['runtime', 'compare', '--before', 'old', '--log', 'new', '--before-revision', 'a', '--revision'];
  const row = { id: '#', environment: 'test', service: 'api', revision: 'a', outcome: 'failure' };
  write('old', line(row));
  write('new', line({ ...row, revision: 'a ', outcome: 'success' }));
  run([...args, 'a '], '', 2);
  assert.equal(run([...args, 'b']).current.invalid, 1);
  const invalid = (event, byte) => {
    const buffer = Buffer.from(line(event));
    buffer[buffer.indexOf('#')] = byte;
    return buffer;
  };
  const old = invalid(row, 0xff);
  write('old', old);
  write('new', invalid({ ...row, revision: 'b', outcome: 'success' }, 0xfe));
  assert.equal(run([...args, 'b'], '', 3).status, 'invalid');
  assert.equal(run(['runtime', 'observe'], old, 3).status, 'invalid');
  assert.match(run(['--help']).text, /compare --before FILE --log FILE .*--before-revision OLD --revision NEW/u);
});

test('environment pairs need stable input and service, never infer deployment recovery', t => {
  const { run, write } = fixture(t);
  const compare = ['runtime', 'environments', '--before', 'dev', '--log', 'pre'];
  const base = { id: 'a',
    environment: 'dev',
    service: 'private-value',
    inputDigest: 'private-value',
    revision: 'one',
    configDigest: 'private-value',
    dependencyDigest: 'up',
    outcome: 'failure',
    durationMs: 60 };
  const next = { ...base, environment: 'pre', revision: 'two', outcome: 'success', durationMs: 10, configDigest: 'changed' };
  write('dev', line(base));
  write('pre', line(next));
  const report = run(compare);
  assert.equal(report.paired, 1);
  assert.equal(report.verifiedRecovery, false);
  assert.equal(report.meanDurationDeltaMs, -50);
  assert.deepEqual(report.changed, { revision: 1, configDigest: 1, dependencyDigest: 0 });
  assert.equal(report.current.successRate, 1);
  assert.equal(report.before.failureRate, 1);
  assert.match(run(['--help']).text, /runtime environments --before FILE --log FILE/u);
  for (const omitted of [{ environment: 'dev' }, { environment: undefined }, { inputDigest: undefined }]) {
    write('pre', line({ ...next, ...omitted }));
    assert.equal(run(compare).paired, 0);
  }
  write('pre', line({ ...next, inputDigest: 'other' }));
  assert.equal(run(compare).paired, 0);
  write('pre', line({ ...next, durationMs: -1 }));
  assert.equal(run(compare).current.invalid, 1);
  write('pre', line(next) + line({ ...next, environment: 'test' }));
  assert.equal(run(compare).paired, 0);
});
