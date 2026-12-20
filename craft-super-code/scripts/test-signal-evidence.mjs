import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

function fixture(t) {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'signals-'));
  t.after(() => fs.rmSync(cwd, { force: true, recursive: true }));
  const write = (name, data) => fs.writeFileSync(path.join(cwd, name), JSON.stringify(data));
  const cli = (tool, args, code) => {
    const file = path.join(import.meta.dirname, `craft-${tool}.mjs`);
    const result = spawnSync(process.execPath, [file, '--json', ...args], { cwd, encoding: 'utf8' });
    assert.equal(result.status, code, result.stderr + result.stdout);
    assert.doesNotMatch(result.stderr + result.stdout, /sensitive-example/u);
    return JSON.parse(result.stdout);
  };
  const trace = (spans, metrics, code = 0) => {
    write('spans', spans);
    write('metrics', metrics);
    return cli('diagnose', ['runtime', 'trace', '--log', 'spans', '--evidence', 'metrics'], code);
  };
  const replay = (runner, item, before, after, code = 3) => {
    const base = { runner, trigger: 'sensitive-example', isolated: true, fixture: [1] };
    write('before', { ...base, revision: 'a', report: before });
    write('after', { ...base, revision: 'b', report: after });
    return cli('delivery', ['replay', '--item', item, '--before', 'before', '--file', 'after'], code);
  };
  return { trace, replay };
}

test('OTLP metric exemplars require matching trace, span and service', (t) => {
  const { trace } = fixture(t);
  const resource = { attributes: [{ key: 'service.name', value: { stringValue: 'sensitive-example' } }] };
  const sample = { traceId: 't', spanId: 's', timeUnixNano: '3000000', asDouble: 0.03 };
  const raw = { ...sample,
    startTimeUnixNano: '1000000',
    endTimeUnixNano: '5000000',
    status: { code: 1 } };
  const spans = { resourceSpans: [{ resource, scopeSpans: [{ spans: [raw] }] }] };
  const metric = (exemplars) => ({ name: 'http.server.request.duration', unit: 's', histogram: { dataPoints: [{ exemplars }] } });
  const packageMetrics = (...metrics) => ({
    resourceMetrics: [{ resource, scopeMetrics: [{ metrics }] }],
  });
  const matched = trace(spans, packageMetrics(metric([sample, sample])));
  assert.equal(matched.metrics.linked, 1);
  assert.equal(matched.metrics.duplicates, 1);
  assert.equal(matched.metrics.links[0].durationMs, 30);
  assert.equal(matched.metrics.links[0].span, matched.timeline[0].span);
  const a = { ...raw, startTimeUnixNano: '1000000', endTimeUnixNano: '1000005' };
  const b = { ...raw, startTimeUnixNano: '1000500', endTimeUnixNano: '1000505' };
  const nanos = packageMetrics(metric([{ ...sample, timeUnixNano: '1000003' }]));
  for (const records of [[a, b], [b, a]]) {
    const resourceSpans = [{ resource, scopeSpans: [{ spans: records }] }];
    const report = trace({ resourceSpans }, nanos);
    assert.equal(report.status, 'partial');
    assert.equal(report.conflicts, 1);
    assert.equal(report.metrics.linked, 0);
    assert.equal(report.metrics.unmatched, 1);
  }
  const badNumbers = trace(spans, packageMetrics(metric([{ ...sample, asInt: '-21' },
    { ...sample, asDouble: undefined, asInt: '9007199254740992' }])));
  assert.equal(badNumbers.metrics.invalid, 2);
  assert.equal(badNumbers.metrics.linked, 0);
  const mixed = trace(spans, packageMetrics(metric([sample, { ...sample, traceId: 'missing' },
    { ...sample, timeUnixNano: '6000000' }, { ...sample, asDouble: -1 }, {}]), { name: 'sensitive-example' }));
  assert.equal(mixed.metrics.unmatched, 2);
  assert.equal(mixed.metrics.invalid, 2);
  assert.equal(mixed.metrics.unsupported, 1);
  assert.equal(mixed.status, 'partial');
  assert.equal(trace(spans, packageMetrics(metric([]))).metrics.status, 'no-match');
  const gauge = { ...metric([]),
    unit: 'ms',
    histogram: undefined,
    gauge: { dataPoints: [
      {}, { exemplars: [{ ...sample, asDouble: undefined, asInt: '35' }] },
    ] } };
  assert.equal(trace(spans, packageMetrics(gauge)).metrics.links[0].durationMs, 35);
  const other = packageMetrics(metric([sample]));
  other.resourceMetrics[0].resource = { attributes: [{ key: 'service.name', value: { stringValue: 'another' } }] };
  assert.equal(trace(spans, other).metrics.unmatched, 1);
  assert.equal(trace(spans, {}, 3).metrics.status, 'invalid');
  assert.equal(trace(spans, { huge: 'x'.repeat(1024 * 1024) }, 3).metrics.status, 'truncated');
});

test('pytest-json-report pairs only a complete call assertion and actual pass evidence', (t) => {
  const { replay } = fixture(t);
  const id = 'test_api.py::test_status';
  const build = (passed) => {
    const outcome = passed ? 'passed' : 'failed';
    const tests = [{
      nodeid: id,
      outcome,
      setup: { outcome: 'passed' },
      teardown: { outcome: 'passed' },
      call: passed ? { outcome, stdout: 'craft-assertion:passed\n' } : { outcome, crash: { message: 'AssertionError: sensitive-example' } },
    }];
    return { exitcode: Number(!passed), tests, summary: { total: 1, collected: 1, [outcome]: 1 } };
  };
  const verify = (old, fixed, code) => replay('pytest', id, old, fixed, code);
  const old = build(false);
  const fixed = build(true);
  assert.equal(verify(old, fixed, 0).source, 'reported-pytest');
  for (const key of ['failed', 'skipped', 'deselected', 'xfailed', 'xpassed', 'error', 'filtered']) {
    const broken = build(true);
    broken.summary[key] = 1;
    assert.equal(verify(old, broken).current, 'unknown');
  }
  for (const stdout of [['craft-assertion:passed'], 'craft-assertion:failed\ncraft-assertion:passed',
    'craft-assertion:passed\ncraft-assertion:passed']) {
    const broken = build(true);
    broken.tests[0].call.stdout = stdout;
    assert.equal(verify(old, broken).current, 'unknown');
  }
  const crash = build(true);
  crash.tests[0].call.crash = { message: 'unexpected' };
  assert.equal(verify(old, crash).current, 'unknown');
  const contradicted = build(false);
  contradicted.tests[0].call.stdout = 'craft-assertion:passed';
  assert.equal(verify(contradicted, fixed).previous, 'unknown');
  const inconsistent = build(false);
  inconsistent.summary.passed = 1;
  assert.equal(verify(inconsistent, fixed).previous, 'unknown');
  const sibling = { ...fixed.tests[0], nodeid: 'sibling' };
  const pair = (report) => ({ ...report,
    tests: [...report.tests, sibling],
    summary: { ...report.summary,
      total: 2,
      collected: 2,
      passed: report.exitcode === 0 ? 2 : 1,
      skipped: 0 } });
  assert.equal(verify(pair(old), pair(fixed), 0).reproduced, true);
  assert.equal(verify({ ...old, tests: null }, fixed).previous, 'unknown');
  old.tests[0].call.crash.message = 'ValueError: setup';
  assert.equal(verify(old, fixed).previous, 'unknown');
  fixed.tests[0].call.stdout = '';
  assert.equal(verify(build(false), fixed).current, 'unknown');
  fixed.tests[0].teardown.outcome = 'failed';
  assert.equal(verify(build(false), fixed).current, 'unknown');
  const extra = build(true);
  extra.tests.push({ ...extra.tests[0], nodeid: 'sibling', outcome: 'skipped', call: { outcome: 'skipped' } });
  extra.summary.collected = 2;
  extra.summary.total = 2;
  assert.equal(verify(build(false), extra).current, 'unknown');
  const filtered = build(true);
  filtered.summary.collected = 2;
  assert.equal(verify(build(false), filtered).reproduced, false);
});

test('Go JSON events bind exact package, method, assertion and final runner result', (t) => {
  const { replay } = fixture(t);
  const item = 'demo/pkg::TestLookup';
  const build = (passed) => {
    const terminal = passed ? 'pass' : 'fail';
    const pkg = { Package: 'demo/pkg' };
    const target = { ...pkg, Test: 'TestLookup' };
    return [{ ...pkg, Action: 'start' }, { ...target, Action: 'run' },
      { ...target, Action: 'output', Output: `    api_test.go:15: craft-assertion:${terminal}ed\n` },
      { ...target, Action: terminal }, { ...pkg, Action: terminal }];
  };
  const run = (old, fixed, code) => replay('go', item, old, fixed, code);
  const old = build(false);
  const fixed = build(true);
  assert.equal(run(old, fixed, 0).source, 'reported-go');
  assert.equal(run(old, fixed.slice(0, -1)).current, 'unknown');
  assert.equal(run(old, []).current, 'unknown');
  assert.equal(run(old, {}).current, 'unknown');
  const cached = build(true);
  cached.splice(-1, 0, { Package: 'demo/pkg', Action: 'output', Output: 'ok demo/pkg (cached)' });
  assert.equal(run(old, cached).current, 'unknown');
  const inconsistent = build(true);
  inconsistent[2].Output = 'craft-assertion:failed';
  assert.equal(run(old, inconsistent).current, 'unknown');
  inconsistent[2].Output = 'craft-assertion:failed\ncraft-assertion:passed';
  assert.equal(run(old, inconsistent).current, 'unknown');
  inconsistent[2].Output = 'not-craft-assertion:passed';
  assert.equal(run(old, inconsistent).current, 'unknown');
  const skip = build(true);
  skip[3].Action = 'skip';
  assert.equal(run(old, skip).current, 'unknown');
  assert.equal(run(old, fixed.filter((row) => row.Action !== 'output')).current, 'unknown');
  assert.equal(replay('go', 'other::TestLookup', old, fixed).previous, 'unknown');
  assert.equal(replay('unknown', item, old, fixed).source, 'unsupported');
});

test('OTLP parent and metric associations cannot cross deployment environments', (t) => {
  const { trace } = fixture(t);
  const attr = (key, stringValue) => ({ key, value: { stringValue } });
  const env = attr('deployment.environment.name', 'sensitive-example');
  const legacy = attr('deployment.environment', 'sensitive-example');
  const other = attr('deployment.environment.name', 'other');
  const resource = (service, ...tags) => ({ attributes: [attr('service.name', service), ...tags] });
  const root = { traceId: 't', spanId: 'root', startTimeUnixNano: '1', endTimeUnixNano: '3', status: { code: 1 } };
  const child = { ...root, spanId: 'child', parentSpanId: 'root' };
  const group = (name, item, ...tags) => ({
    resource: resource(name, ...tags),
    scopeSpans: [{ spans: [item] }],
  });
  const report = { resourceSpans: [group('api', root, env), group('db', child, legacy), group('db', child, other)] };
  const sample = { traceId: 't', spanId: 'child', timeUnixNano: '2', asDouble: 1 };
  const metric = { name: 'rpc.server.duration', unit: 'ms', gauge: { dataPoints: [{ exemplars: [sample] }] } };
  const metrics = (...tags) => ({ resourceMetrics: [{ resource: resource('db', ...tags), scopeMetrics: [{ metrics: [metric] }] }] });
  const result = trace(report, metrics(env));
  assert.equal(result.spans, 3);
  assert.equal(result.orphans, 1);
  assert.equal(result.timeline[1].parent, result.timeline[0].span);
  assert.equal(result.metrics.links[0].span, result.timeline[1].span);
  assert.notEqual(result.timeline[2].trace, result.timeline[0].trace);
  assert.equal(trace(report, metrics()).metrics.unmatched, 1);
  assert.equal(trace(report, metrics(other, legacy), 3).metrics.status, 'invalid');
  assert.equal(trace({ resourceSpans: [group('api', root, attr('deployment.environment', ''))] }, metrics(), 3).status, 'invalid');
});

test('Jest rejects conflicting suite counts, interrupted runs and empty assertions', async () => {
  const { checkRun, replay } = await import('./lib/replay.mjs');
  const target = { fullName: 'answer', status: 'passed', numPassingAsserts: 1 };
  const suite = { status: 'passed', assertionResults: [target] };
  const report = {
    success: true,
    numFailedTests: 0,
    numTotalTests: 1,
    numPassedTests: 1,
    numPassedTestSuites: 1,
    wasInterrupted: false,
    testResults: [suite],
  };
  const check = (patch) => checkRun({ runner: 'jest', report: { ...report, ...patch } }, target.fullName);
  assert.equal(check({}), 'passed');
  for (const patch of [{ wasInterrupted: true },
    { numPendingTests: 1 }, { numPendingTestSuites: 1 },
    { numFailedTestSuites: 1 }, { numTodoTests: 1 }, { numRuntimeErrorTestSuites: 1 },
    { numPassedTests: 0 },
    { numTotalTestSuites: 2 }, { numPassedTestSuites: 0 }]) {
    assert.equal(check(patch), 'unknown');
  }
  for (const patch of [{ status: 'failed' }, { skipped: true }, { assertionResults: target },
    { assertionResults: [] }, { testExecError: {} }]) {
    assert.equal(check({ testResults: [{ ...suite, ...patch }] }), 'unknown');
  }
  for (const patch of [{ failureMessages: ['error'] }, { failureDetails: [{}] }, { failureMessages: '' },
    { numPassingAsserts: 0 }, { status: 'pending' }]) {
    assert.equal(check({ testResults: [{ assertionResults: [{ ...target, ...patch }] }] }), 'unknown');
  }
  const failed = {
    fullName: target.fullName,
    status: 'failed',
    failureMessages: ['assertion failed'],
    failureDetails: [{ matcherResult: { pass: false } }],
  };
  const after = { revision: 'b', fixture: [1], trigger: 'request', isolated: true, report };
  const before = {
    ...after,
    revision: 'a',
    report: {
      numFailedTests: 1,
      numTotalTests: 1,
      success: false,
      testResults: [{ status: 'failed', assertionResults: [failed] }],
    },
  };
  assert.equal(replay(before, after, target.fullName).reproduced, true);
  assert.equal(replay(before, { ...after, revision: 'a ' }, target.fullName).current, 'unknown');
  failed.failureMessages = ['  '];
  assert.equal(replay(before, after, target.fullName).previous, 'unknown');
});
