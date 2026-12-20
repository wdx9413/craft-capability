import fs from 'node:fs';
import assert from 'node:assert/strict';
import test from 'node:test';
import { runDataSecCli } from '../cli.ts';

test('inspect each boundary without persisting matched data', () => {
  const inspect = (target: string, raw: string) => runDataSecCli(['flow', target], raw, { CRAFT_DATASEC_RULES: 'password', CRAFT_DATASEC_ATTACHMENTS: 'on' });
  for (const target of ['input', 'arguments', 'success', 'failure', 'timeout', 'attachment', 'temporary', 'memory', 'report']) {
    const marker = 'synthetic-private';
    const result = inspect(target, JSON.stringify({ password: marker }));
    assert.equal(result.exitCode, 1);
    assert.ok(!result.stdout!.includes(marker));
    assert.equal(JSON.parse(result.stdout!).decision, 'block');
  }
  assert.equal(inspect('unknown', 'text').exitCode, 2);
  assert.equal(inspect('attachment', '\0').exitCode, 2);
  assert.equal(inspect('report', 'clear').exitCode, 0);
  const personal = ['test', 'example.org'].join('@');
  assert.equal(JSON.parse(inspect('success', personal).stdout!).decision, 'redact');
  assert.equal(JSON.parse(inspect('report', personal).stdout!).decision, 'block');
});

test('inspect encoded structured fields and reject uninspectable payloads', () => {
  const flow = (raw: string) => runDataSecCli(['flow', 'report'], raw, { CRAFT_DATASEC_RULES: 'password' });
  const encoded = JSON.stringify({ password: 'synthetic-private' }).replace('p', '\\u0070');
  for (const input of [encoded, JSON.stringify(encoded), JSON.stringify({ body: [encoded] })]) {
    const result = flow(input);
    assert.equal(result.exitCode, 1);
    assert.equal(JSON.parse(result.stdout!).count, 1);
    assert.ok(!result.stdout!.includes('synthetic-private'));
  }
  assert.equal(flow('{').exitCode, 2);
  let layered = '{}';
  for (let i = 0; i < 5; i++) layered = JSON.stringify(layered);
  assert.equal(flow(layered).exitCode, 2);
  let deep = encoded;
  for (let i = 0; i < 6; i++) deep = JSON.stringify(deep);
  assert.equal(flow(deep).exitCode, 2);
  assert.equal(flow('['.repeat(70) + ']'.repeat(70)).exitCode, 2);
  assert.equal(flow(JSON.stringify({ value: 'plain' })).exitCode, 0);
  assert.equal(flow(JSON.stringify({ password: 'synthetic-private' })).exitCode, 1);
});

test('inspect retained text and JSON lines, refuse inaccessible files', () => {
  const file = 'flow-inspection-' + process.pid + '.jsonl';
  const check = () => runDataSecCli(['flow', 'memory', '--file', file], '', { CRAFT_DATASEC_RULES: 'password' });
  assert.equal(check().exitCode, 2);
  fs.writeFileSync(file, ['{}', JSON.stringify({ password: 'fixture-only' })].join('\n'), { flag: 'wx' });
  try {
    assert.equal(check().exitCode, 1);
    assert.equal(runDataSecCli(['flow', 'report', '--unknown'], '', {}).exitCode, 2);
    fs.writeFileSync(file, '{}\n{');
    assert.equal(check().exitCode, 2);
  } finally {
    fs.unlinkSync(file);
  }
});

test('a retained file is inspected without waiting for piped input', async (t) => {
  const { spawn } = await import('node:child_process');
  const { once } = await import('node:events');
  const { fileURLToPath } = await import('node:url');
  const file = 'flow-stdin-' + process.pid + '.jsonl';
  fs.writeFileSync(file, '{"sample":true}', { flag: 'wx' });
  t.after(() => fs.unlinkSync(file));
  const probe = spawn(process.execPath, [fileURLToPath(new URL('../cli.ts', import.meta.url)),
    'flow', 'memory', '--file', file], {
    env: { ...process.env, CRAFT_DATASEC_STDIN_DEADLINE_MS: '1' }, timeout: 5000,
  });
  const [code] = await once(probe, 'close');
  assert.equal(code, 0);
});

test('external and persistent targets fail closed without reflecting input', () => {
  for (const target of ['external', 'cache', 'subagent', 'context', 'evaluation', 'handoff']) {
    const inspect = (raw: string) => runDataSecCli(['flow', target], raw, { CRAFT_DATASEC_RULES: 'password', CRAFT_DATASEC_ATTACHMENTS: 'on' });
    assert.equal(JSON.parse(inspect(['user', 'example.org'].join('@')).stdout!).decision, 'block');
    const opaque = inspect('{"mimeType":"application/zip","bytes":"private"}');
    assert.equal(opaque.exitCode, 2);
    assert.deepEqual(JSON.parse(opaque.stdout!), { target, decision: 'uninspectable', recommendation: 'block', enforced: false });
    assert.equal(inspect('safe').exitCode, 0);
    assert.equal(inspect('\0').exitCode, 2);
  }
});
