import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'observe-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const write = (file, data) => fs.writeFileSync(path.join(root, file), data);
  const run = async (args, code = 0, tool = 'diagnose') => {
    const file = path.join(import.meta.dirname, `craft-${tool}.mjs`);
    const res = await promisify(execFile)(process.execPath, [file, '--json', ...args], { cwd: root, timeout: 9000 })
      .catch((error) => error);
    assert.equal(res.code ?? 0, code, res.stderr + res.stdout);
    assert.doesNotMatch(res.stderr + res.stdout, /private-value/u);
    return res.stdout && JSON.parse(res.stdout);
  };
  return { run, write, root };
}

async function serve(t, respond, socket) {
  const server = http.createServer(respond);
  await new Promise((resolve) => server.listen(...(socket ? [socket] : [0, '127.0.0.1']), resolve));
  t.after(() => server.close());
  return server;
}

test('a single loopback destination, no redirects, no bodies, deadline and build mismatch', async (t) => {
  const { run } = fixture(t);
  let requests = 0;
  const server = await serve(t, (req, res) => {
    requests++;
    assert.equal(req.method, 'GET');
    if (req.url === '/healthz') return;
    if (req.url === '/ready') res.writeHead(302, { Location: '/health' });
    if (req.url === '/health') res.setHeader('X-Revision', 'private-value');
    res.end('private-value');
  });
  const port = String(server.address().port);
  const httpArgs = ['runtime', 'http', '--port', port];
  const tcpArgs = ['runtime', 'port', '--port', port];
  assert.equal((await run(tcpArgs)).status, 'open');
  assert.equal((await run([...httpArgs, '--revision', 'old'])).revision, 'different');
  assert.equal((await run([...httpArgs, '--revision', 'private-value'])).revision, 'match');
  assert.equal((await run([...httpArgs, '--path', '/ready'], 3)).httpStatus, 302);
  assert.equal((await run([...httpArgs, '--path', '/healthz', '--timeout-ms', '200'], 3)).status, 'timeout');
  await run([...httpArgs, '--path', '//external'], 2);
  await run(['runtime', 'port', '--port', '0'], 2);
  await run([...httpArgs, '--timeout-ms', '30000'], 2);
  assert.equal(requests, 4);
  await new Promise((resolve) => server.close(resolve));
  assert.equal((await run(tcpArgs, 3)).status, 'closed');
  assert.equal((await run(httpArgs, 3)).status, 'closed');
});

test('Docker inspect uses a local socket or named pipe and returns only container state', async (t) => {
  const { probe } = await import('./lib/local-probe.mjs');
  const { run, root } = fixture(t);
  await run(['runtime', 'container', '--container', '../'], 2);
  const socket = process.platform === 'win32' ? `\\\\.\\pipe\\${path.basename(root)}-docker` : path.join(root, 'docker.sock');
  const id = 'abc123abc123';
  const request = () => probe('container', { container: id }, socket);
  assert.equal((await request()).status, 'missing');
  const responses = [
    [200, JSON.stringify({ State: { Status: 'running' }, Env: 'private-value' })],
    [200, '{}'], [200, 'malformed'], [200, 'a'.repeat(1024 * 1024 + 1)], [403, 'private-value'],
  ];
  await serve(t, (req, res) => {
    assert.equal(req.url, `/containers/${id}/json`);
    const [status, body] = responses.shift();
    res.writeHead(status);
    res.end(body);
  }, socket);
  const result = await request();
  assert.equal(result.state, 'running');
  assert.doesNotMatch(JSON.stringify(result), /private-value/u);
  for (const status of ['invalid', 'failed', 'truncated', 'denied']) assert.equal((await request()).status, status);
});

test('synchronous probe setup errors are anonymized', async (t) => {
  const { probe } = await import('./lib/local-probe.mjs');
  t.mock.method(http, 'get', () => { throw Error('private-value'); });
  assert.equal((await probe('http', { port: 8080 })).status, 'failed');
});

test('OTLP traces link services within one trace, account for missing parents and deduplicate spans', async (t) => {
  const { run, write } = fixture(t);
  const args = ['runtime', 'trace', '--log', 'otel'];
  const root = { traceId: 'private-value', spanId: 'root', startTimeUnixNano: '1000000', endTimeUnixNano: '4000000', status: { code: 1 } };
  const child = { ...root, spanId: 'child', parentSpanId: 'root', startTimeUnixNano: '2000000', status: { code: 2 } };
  const group = (service, spans) => ({
    resource: { attributes: [{ key: 'service.name', value: { stringValue: service } }] },
    scopeSpans: [{ spans }],
  });
  const report = (resourceSpans) => write('otel', JSON.stringify({ resourceSpans }));
  report([group('private-value', [root]), group('db', [child, child])]);
  const result = await run(args);
  assert.equal(result.status, 'observed');
  assert.equal(result.duplicates, 1);
  assert.equal(result.spans, 2);
  assert.equal(result.timeline[1].parent, result.timeline[0].span);
  assert.equal(result.timeline[1].durationMs, 2);
  assert.equal(result.p95Ms, 3);
  assert.equal(result.failures, 1);
  report([group('db', [child, { ...root, traceId: 'other', status: {} }, {}, { ...root, endTimeUnixNano: '0' }])]);
  const partial = await run(args);
  assert.equal(partial.status, 'partial');
  assert.equal(partial.orphans, 1);
  assert.equal(partial.invalid, 2);
  report([group('db', [child, { ...child, status: { code: 1 } }])]);
  assert.equal((await run(args)).conflicts, 1);
  report([]);
  assert.equal((await run(args)).status, 'no-match');
  write('otel', 'private-value');
  assert.equal((await run(args, 3)).status, 'invalid');
  write('otel', 'x'.repeat(1024 * 1024 + 1));
  assert.equal((await run(args, 3)).status, 'truncated');
  report([group('db', Array.from({ length: 5001 }, () => ({})))]);
  assert.equal((await run(args, 3)).status, 'truncated');
});

test('requirements recompute descendants, surface conflicts and hold incomplete designs', async (t) => {
  const { run, write } = fixture(t);
  const args = ['requirements', '--file', 'new', '--before', 'old'];
  const plan = (old, current, code) => {
    write('old', JSON.stringify(old));
    write('new', JSON.stringify(current));
    return run(args, code, 'delivery');
  };
  const design = {
    flow: 'private-value',
    exception: 'retry',
    alternatives: ['wait', 'skip'],
    decision: 'wait',
    risk: 'timeout',
    rollback: 'restore',
  };
  const a = { id: 'api', needs: [], constraints: { transport: 'http' }, acceptance: ['response'], design };
  const b = { id: 'ui', needs: ['api'], constraints: {}, acceptance: ['display'], design };
  const c = { ...b, id: 'qa', needs: ['ui'], acceptance: ['compare'] };
  const old = [a, b, c, { ...a, id: 'legacy' }];
  const current = [{ ...a, acceptance: ['updated'] }, b, c];
  const result = await plan(old, current);
  assert.deepEqual(result.affected, ['api', 'ui', 'qa']);
  assert.deepEqual(result.removed, ['legacy']);
  assert.deepEqual(result.waves, [['api'], ['ui'], ['qa']]);
  assert.deepEqual((await plan(current, current)).affected, []);
  const conflict = await plan([a], [a, { ...b, constraints: { transport: 'grpc' }, acceptance: [], design: {} }], 3);
  assert.deepEqual(conflict.conflicts[0].owners, ['api', 'ui']);
  assert.deepEqual(conflict.missingAcceptance, ['ui']);
  assert.deepEqual(conflict.incompleteDesign, ['ui']);
  await plan([a], [{ ...a, needs: ['ui'] }, b], 2);
  await plan([a], [b], 2);
  await plan([a], [a, a], 2);
  await plan([a], [null], 2);
  await plan([a], [{ ...a, acceptance: ['one', 'one'] }], 2);
  write('new', 'private-value');
  await run(args, 2, 'delivery');
  await run(['requirements'], 2, 'delivery');
  write('new', JSON.stringify([a, { ...b, constraints: { transport: 'http' } }]));
  assert.deepEqual((await run(['requirements', '--file', 'new'], 0, 'delivery')).added, ['api', 'ui']);
});

test('repeat the same local health check against two identified builds', async (t) => {
  const { run } = fixture(t);
  const old = await serve(t, (_, res) => {
    res.writeHead(503, { 'X-Revision': 'old' });
    res.end('private-value');
  });
  const fixed = await serve(t, (_, res) => {
    res.writeHead(200, { 'X-Revision': 'fixed' });
    res.end('private-value');
  });
  const args = ['runtime', 'replay', '--before-port', String(old.address().port),
    '--port', String(fixed.address().port), '--before-revision', 'old', '--revision'];
  assert.equal((await run([...args, 'fixed'])).reproduced, true);
  assert.equal((await run([...args, 'unexpected'], 3)).reproduced, false);
  await run([...args, 'old'], 2);
  await run(['runtime', 'replay'], 2);
});

test('verify distinct isolated Jest runs against the same trigger and assertion case', async (t) => {
  const { run, write } = fixture(t);
  const args = ['replay', '--before', 'old', '--file', 'new', '--item', 'response'];
  const old = {
    revision: 'base',
    isolated: true,
    trigger: 'private-value',
    fixture: { key: 7 },
    report: { numTotalTests: 1,
      numFailedTests: 1,
      success: false,
      testResults: [{ assertionResults: [{ fullName: 'response', status: 'failed', failureMessages: ['private-value'] }] }] },
  };
  const fixed = { ...old,
    revision: 'fixed',
    report: { numTotalTests: 1,
      numFailedTests: 0,
      success: true,
      testResults: [{ assertionResults: [{ fullName: 'response', status: 'passed', numPassingAsserts: 1 }] }] } };
  const verify = (before, after, code = 3) => {
    write('old', JSON.stringify(before));
    write('new', JSON.stringify(after));
    return run(args, code, 'delivery');
  };
  const failure = old.report.testResults[0].assertionResults[0];
  failure.failureMessages = ['beforeEach hook failed to open fixture'];
  assert.equal((await verify(old, fixed)).previous, 'unknown');
  failure.failureDetails = [{}];
  assert.equal((await verify(old, fixed)).previous, 'unknown');
  failure.failureMessages = ['private-value'];
  failure.failureDetails = [{ matcherResult: { pass: false } }];
  assert.equal((await verify(old, fixed, 0)).reproduced, true);
  assert.equal((await verify(old, { ...fixed, revision: 'base' })).reproduced, false);
  assert.equal((await verify(old, { ...fixed, fixture: { key: 8 } })).reproduced, false);
  assert.equal((await verify(fixed, old)).reproduced, false);
  assert.equal((await verify(old, { ...fixed, isolated: false })).reproduced, false);
  assert.equal((await verify(old, { ...fixed, report: {} })).reproduced, false);
  const target = fixed.report.testResults[0].assertionResults[0];
  target.numPassingAsserts = 0;
  assert.equal((await verify(old, fixed)).reproduced, false);
  target.status = 'pending';
  assert.equal((await verify(old, fixed)).reproduced, false);
  fixed.report.testResults[0].assertionResults.push(target);
  assert.equal((await verify(old, fixed)).reproduced, false);
});

test('unreadable, absent and oversized execution proofs never authorize a mapped assertion', async (t) => {
  const { collectAssertions, readAssertions } = await import('./lib/assertion-evidence.mjs');
  const { root, write } = fixture(t);
  const dir = path.join(root, 'coverage');
  fs.mkdirSync(dir);
  const file = 'test-app.mjs';
  write(file, 'assert.equal(x, 2);');
  const cmd = `node --test ${file}`;
  assert.equal(readAssertions(root, dir, 'node --test'), false);
  assert.equal(readAssertions(root, dir, cmd), false);
  fs.mkdirSync(path.join(dir, 'nested'));
  assert.equal(readAssertions(root, dir, cmd), false);
  const result = collectAssertions(cmd, root, (folder) => {
    fs.writeFileSync(path.join(folder, 'broken'), '{');
    return { exitCode: 0 };
  });
  assert.equal(result.assertionsRun, false);
  const { pathToFileURL } = await import('node:url');
  const proof = { url: pathToFileURL(fs.realpathSync(path.join(root, file))).href, functions: [{ ranges: [] }] };
  write(file, 'assert.equal(x, 2);'.repeat(2001));
  proof.functions[0].ranges = Array(2000).fill({ startOffset: 0, endOffset: 5, count: 1 });
  const over = collectAssertions(cmd, root, (folder) => {
    fs.writeFileSync(path.join(folder, 'large'), JSON.stringify({ result: [proof] }));
    return { exitCode: 0 };
  });
  assert.equal(over.assertionsRun, false);
});

test('worker evidence has a per-file cap and a bounded aggregate budget', async (t) => {
  const { readAssertions } = await import('./lib/assertion-evidence.mjs');
  const { pathToFileURL } = await import('node:url');
  const { root, write } = fixture(t);
  const dir = path.join(root, 'workers');
  fs.mkdirSync(dir);
  const names = ['one.mjs', 'two.mjs'];
  const sources = names.map((name) => {
    write(name, 'assert.equal(x, 1);');
    return { url: pathToFileURL(fs.realpathSync(path.join(root, name))).href,
      functions: [{ ranges: [{ startOffset: 0, endOffset: 20, count: 1 }] }] };
  });
  for (const name of names) fs.writeFileSync(path.join(dir, name), JSON.stringify({ result: sources }));
  const command = 'node --test one.mjs two.mjs';
  let size = 18 * 1024 * 1024;
  const original = fs.lstatSync;
  const mock = t.mock.method(fs, 'lstatSync', (file, ...args) => {
    const stat = original(file, ...args);
    if (path.dirname(file) === dir) stat.size = size;
    return stat;
  });
  assert.equal(readAssertions(root, dir, command), true);
  assert.equal(readAssertions(root, dir, 'node --test one.mjs'), false);
  size = 33 * 1024 * 1024;
  assert.equal(readAssertions(root, dir, command), false);
  mock.mock.restore();
});

test('dispatch serializes overlapping owners and unscoped nodes', async t => {
  const { run, write } = fixture(t);
  const node = (id, scopeFiles) => ({ id, scopeFiles, needs: [], constraints: {}, acceptance: [] });
  const schedule = (nodes, code) => {
    write('nodes', JSON.stringify(nodes));
    return run(['requirements', '--file', 'nodes'], code, 'delivery');
  };
  const result = await schedule([node('a'), node('b', ['A.js']), node('c', ['a.js']), node('d', ['b.js'])], 3);
  assert.deepEqual(result.dispatch, [['a'], ['b', 'd'], ['c']]);
  await schedule([node('bad', ['../escape'])], 2);
});
