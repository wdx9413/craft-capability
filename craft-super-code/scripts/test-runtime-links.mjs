import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

test('trace joins logs and exemplars only for a matching build and environment', (t) => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'runtime-links-'));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  const attr = (key, stringValue) => ({ key, value: { stringValue } });
  const tags = [attr('service.name', 'private-api'), attr('service.version', 'private-build'),
    attr('deployment.environment.name', 'private-pre')];
  const ids = { traceId: 'private-trace', spanId: 'private-id' };
  const raw = { ...ids,
    attributes: [attr('code.file.path', 'private-api.py'), { key: 'code.line.number', value: { intValue: '3' } }],
    startTimeUnixNano: '1',
    endTimeUnixNano: '3',
    status: { code: 2 } };
  const resource = { attributes: tags };
  const log = { ...ids, body: { stringValue: 'private-error' }, timeUnixNano: '2', severityNumber: 17 };
  const group = (attributes, ...logRecords) => ({
    resource: { attributes },
    scopeLogs: [{ logRecords }],
  });
  const different = [tags[0], tags[2], attr('service.version', 'private-old')];
  const gauge = { dataPoints: [{ exemplars: [{ ...log, asInt: '1' }] }] };
  const metric = { name: 'rpc.server.duration', unit: 'ms', gauge };
  const write = (file, data) => fs.writeFileSync(path.join(cwd, file), JSON.stringify(data));
  const run = (code = 0) => {
    const result = spawnSync(process.execPath, [path.join(import.meta.dirname, 'craft-diagnose.mjs'), 'runtime',
      'trace', '--log', 'spans', '--evidence', 'metrics', '--logs', 'logs', '--json'], { cwd, encoding: 'utf8' });
    assert.equal(result.status, code, result.stderr + result.stdout);
    assert.doesNotMatch(result.stdout, /private-/u);
    return JSON.parse(result.stdout);
  };
  write('spans', { resourceSpans: [{ resource, scopeSpans: [{ spans: [raw] }] }] });
  write('metrics', { resourceMetrics: [tags, different].map((attributes) => ({
    resource: { attributes }, scopeMetrics: [{ metrics: [metric] }],
  })) });
  write('logs', { resourceLogs: [group(tags, log, { ...log, timeUnixNano: '0' }, { ...log, timeUnixNano: '' }),
    group(different, log), group(tags.slice(0, 2), log), group(tags, { ...log, traceId: null })] });
  const result = run();
  assert.equal(result.status, 'partial');
  assert.equal(result.metrics.linked, 1);
  assert.equal(result.metrics.unmatched, 1);
  assert.equal(result.logs.linked, 1);
  assert.equal(result.logs.unmatched, 4);
  assert.equal(result.logs.invalid, 1);
  assert.equal(result.logs.links[0].span, result.timeline[0].span);
  assert.equal(result.logs.links[0].severity, 17);
  assert.equal(result.timeline[0].source.line, 3);
  write('logs', { resourceLogs: [group(tags, { ...log, severityNumber: 32 })] });
  assert.equal(run().logs.links[0].severity, null);
  write('logs', { resourceLogs: [] });
  assert.equal(run().logs.status, 'no-match');
  write('logs', { resourceLogs: [group([...tags, tags[0]], log)] });
  assert.equal(run(3).logs.status, 'invalid');
  write('logs', { resourceLogs: [group([tags[0], attr('service.version', ' ')], log)] });
  assert.equal(run(3).logs.status, 'invalid');
  write('logs', { resourceLogs: [group([], log)] });
  assert.equal(run(3).logs.status, 'invalid');
  write('logs', 'x'.repeat(1048576));
  assert.equal(run(3).logs.status, 'truncated');
});
