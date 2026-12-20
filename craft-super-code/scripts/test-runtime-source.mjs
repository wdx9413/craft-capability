import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

test('failed traces use only matching committed source and expose no repository names', (t) => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'runtime-source-'));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  const git = (...args) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
  const attr = (key, stringValue) => ({ key, value: { stringValue } });
  const run = (groups, enabled = 'on') => {
    const output = execFileSync(process.execPath, [path.join(import.meta.dirname, 'craft-diagnose.mjs'),
      'runtime', 'trace', '--json'], {
      cwd,
      encoding: 'utf8',
      env: { PATH: process.env.PATH, HOME: cwd, SC_RUNTIME_SOURCE: enabled },
      input: JSON.stringify({ resourceSpans: groups }),
    });
    assert.doesNotMatch(output, /private/iu);
    return JSON.parse(output);
  };
  const frame = (file, service, revision, spanId, parentSpanId, code = 2) => ({
    resource: { attributes: [attr('service.name', service), attr('service.version', revision),
      attr('deployment.environment.name', 'private-production')] },
    scopeSpans: [{ spans: [{
      traceId: 'private-request',
      spanId,
      parentSpanId,
      startTimeUnixNano: '1',
      endTimeUnixNano: '3',
      status: { code },
      attributes: [attr('code.file.path', file), { key: 'code.line.number', value: { intValue: '2' } }],
    }] }],
  });
  const api = (revision, code) => frame('private.ts', 'web', revision, 'a', undefined, code);
  const stale = api('old');
  assert.equal(run([stale]).sourceMap.status, 'unavailable');
  assert.equal(run([stale], 'off').sourceMap.status, 'disabled');
  assert.equal(run([api('old', 1)]).sourceMap, undefined);
  git('init', '-q');
  const write = (file, text) => fs.writeFileSync(path.join(cwd, file), text);
  write('private.ts', 'function privateCharge() {\n  return 1;\n}\n');
  write('private.py', 'def private_lookup():\n    return 2\n');
  git('add', 'private.ts', 'private.py');
  git('-c', 'user.name=Test', '-c', 'user.email=test', 'commit', '-qm', 'fixture');
  const commit = git('rev-parse', 'HEAD');
  write('private.py', 'print(3)');
  const child = frame('private.py', 'db', commit, 'b', 'a');
  const result = run([api(commit), child]);
  assert.equal(result.failures, 2);
  const { sourceMap } = result;
  assert.equal(sourceMap.status, 'mapped');
  assert.deepEqual(sourceMap.nodes.map(node => node.language), ['typescript', 'python']);
  assert.deepEqual(sourceMap.nodes[1].declarations, [{ startLine: 1, endLine: 2 }]);
  assert.equal(sourceMap.nodes[0].path, result.timeline[0].source.path);
  assert.equal(sourceMap.edges[0].crossService, true);
  assert.equal(run([stale]).sourceMap.status, 'revision_mismatch');
  const mixed = run([stale, child]).sourceMap;
  assert.equal(mixed.unresolved, 1);
  assert.equal(mixed.status, 'partial');
  assert.equal(mixed.edges.length, 0);
  const absent = api(commit);
  absent.scopeSpans[0].spans[0].attributes = [];
  assert.equal(run([absent]).sourceMap.status, 'missing_evidence');
});
