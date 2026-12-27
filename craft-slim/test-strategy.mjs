import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { compressOutput, main, parseSlimArgs, runWrappedCommand } from './slim.mjs';
import { decideSlimHook } from './hook.mjs';
import { runDataSecCli } from '../craft-datasec/cli.ts';

const noSave = { saveRaw: false, env: { CRAFT_TRACE: 'off' } };

test('explicit retries, scalar JSON, focus and compact omission notices', () => {
  const args = parseSlimArgs(['--strategy', 'hard-budget', '--retry', '--no-save']);
  assert.equal(args.retry, true);
  assert.throws(() => parseSlimArgs(['--cluster', '1']), /--expand/u);
  const options = { ...args, env: { CRAFT_TRACE: 'off', CRAFT_SLIM_FOCUS: 'target' }, maxChars: 190 };
  const ordinary = compressOutput(['start', ...Array(200).fill('normal'), 'target', 'end'].join('\n'), options);
  assert.equal(ordinary.clusters, 0);
  assert.equal(ordinary.omittedRecords, 200);
  assert.match(ordinary.text, /L202 target/u);
  const data = JSON.stringify(['a'.repeat(300), 'target', 'ERROR failed', 5]);
  const result = compressOutput(data, options);
  assert.match(result.text, /target/u);
  assert.match(result.text, /ERROR failed/u);
  assert.equal(result.omittedRecords, 1);
  const compact = compressOutput(data, { ...options, maxChars: 40, maxLines: 1 });
  assert.ok(compact.text.length <= 40);
  assert.equal(compact.errors, 1);
  const omitted = compressOutput('ERROR ' + 'x'.repeat(90), { ...options, maxChars: 40 });
  assert.match(omitted.text, /omitted=1 expand=unavailable/u);
});
const raw = ['start', ...Array(60).fill('ERROR module=core file.ts:23 exit 7'), 'ERROR module=api exit 2', 'done'].join('\n');

test('hard CLI counts its entire text, protects opt-in DataSec fields and reports clipped caches', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'slim-hard-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const env = { CRAFT_DATA_DIR: root, CRAFT_TRACE: 'off', CRAFT_DATASEC_RULES: 'ipv4' };
  const options = { root, env, maxChars: 90, strategy: 'hard' };
  const hidden = compressOutput({ error: '192.0.2.10', padding: 'x'.repeat(200) }, options);
  assert.equal(hidden.rawPath, null);
  assert.doesNotMatch(hidden.text, /192\.0\.2\.10/u);
  const limited = compressOutput(raw, { ...options, maxRawBytes: 128 });
  assert.equal(limited.expansion, 'partial');
  assert.match(limited.text, /file.ts:23/u);
  assert.equal(compressOutput(raw, { ...options, maxBytes: 1024 }).unavailableReason, 'pruned');
  const sensitive = runWrappedCommand(['rg', 'password'], options, () => ({ status: 1, stdout: raw }));
  assert.equal(sensitive.result.rawPath, null);
  for (const strategy of ['fidelity', 'hard']) {
    const error = runWrappedCommand(['test'], { ...options, strategy, maxChars: 2 }, () => ({ signal: 'SIGINT' }));
    assert.equal(error.exitCode, 1);
    assert.equal(error.result.text.length <= 2, strategy === 'hard');
  }
  const bad = compressOutput('safe', { ...options, maxChars: 3, env: { ...env, CRAFT_DATASEC_RULES: 'unknown' } });
  assert.equal(bad.reason, 'scan-failed');
  assert.ok(bad.text.length <= 3);
  let stdout = '';
  assert.equal(await main(['--strategy', 'hard', '--max-chars', '2', '--no-save'], { env, stdin: [raw], stdout: { write(s) { stdout += s; } } }), 0);
  assert.equal(stdout.length, 2);
});
test('fidelity stays default, layered keeps first witnesses and hard bounds include notices', () => {
  const budget = { ...noSave, maxChars: 90, maxLines: 2 };
  assert.equal(compressOutput(raw, budget).strategy, 'fidelity');
  const layered = compressOutput(raw, { ...budget, strategy: 'layered' });
  assert.match(layered.text, /L2.*core.*file.ts:23.*exit 7/u);
  assert.match(layered.text, /L62.*api.*exit 2/u);
  assert.equal(layered.errors, 61);
  assert.equal(layered.clusters, 2);
  assert.equal(layered.omittedErrors, 59);
  assert.equal(layered.omittedRecords, 61);
  assert.equal(layered.expansion, 'unavailable');
  for (const maxChars of [1, 9, 64, 90, 220, 1000]) {
    for (const maxLines of [1, 2, 4]) {
      const out = compressOutput(raw, { ...budget, maxLines, maxChars, strategy: 'hard' });
      assert.ok(out.text.length <= maxChars && out.text.split('\n').length <= maxLines);
      assert.equal(out.omittedErrors, 59 + out.omittedClusters);
      assert.equal(out.rawPath, null);
    }
  }
  assert.throws(() => parseSlimArgs(['--strategy', 'bogus']), /strategy/u);
  assert.throws(() => parseSlimArgs(['--strategy', 'hard', '--max-lines', '0']), /positive/u);
  const cmd = runWrappedCommand(['test'], { ...budget, env: { CRAFT_SLIM_STRATEGY: 'hard', CRAFT_TRACE: 'off' } }, () => ({ status: 19, stdout: raw }));
  assert.equal(cmd.exitCode, 19);
  assert.equal(cmd.result.exitCode, 19);
  assert.ok(cmd.result.text.length <= 90);
});

test('nested JSON and NDJSON use record evidence and expand only the selected cluster', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'slim-layer-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const env = { CRAFT_DATA_DIR: root, CRAFT_TRACE_DIR: root, SC_TASK_ID: 'fixture' };
  const rows = [...Array(50).fill({ ok: true }), { exitCode: 9, message: 'worker stopped' }, { exitCode: 9, message: 'worker stopped' }, { status: 503, message: 'gateway' }];
  for (const data of [JSON.stringify({ rows }), rows.map(x => JSON.stringify(x)).join('\n')]) {
    const result = compressOutput(data, { root, env, maxChars: 550, strategy: 'hard', retry: true });
    assert.equal(result.errors, 3);
    assert.equal(result.clusters, 2);
    assert.equal(result.expansion, 'full');
    assert.match(result.text, /worker stopped/u);
    assert.match(result.text, /gateway/u);
    assert.match(result.text, /L51|rows\[50\]/u);
    assert.ok(result.text.length <= 550);
    let output = '';
    const io = { env, stdout: { write(s) { output += s; } } };
    const args = ['--root', root, '--expand', result.rawPath, '--cluster', '1', '--json'];
    assert.equal(await main(args, io), 0);
    const read = JSON.parse(output);
    assert.equal(read.expandedChars, read.text.length);
    assert.equal(read.text.match(/worker stopped/gu).length, 2);
    assert.doesNotMatch(read.text, /gateway/u);
  }
  const trace = fs.readFileSync(path.join(root, fs.readdirSync(root).find(n => n.endsWith('.jsonl'))), 'utf8');
  assert.match(trace, /"retry":true/u);
  assert.match(trace, /expanded_chars/u);
  assert.doesNotMatch(trace, /gateway|worker stopped/u);
});

test('sensitive results and DataSec rewrites never become expandable or rewrapped', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'slim-safe-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const env = { CRAFT_DATA_DIR: root, CRAFT_DATASEC_DIR: root, CRAFT_TRACE: 'off', CRAFT_SLIM_SAVE_RAW: '1' };
  const contact = ['fixture', 'example.invalid'].join('@');
  const payload = { tool_name: 'Bash', tool_input: { command: `rg ${contact}` } };
  const changed = JSON.parse(runDataSecCli(['claude', 'PreToolUse'], JSON.stringify(payload), env).stdout);
  assert.deepEqual(decideSlimHook({ ...payload, ...changed }, { env }), {});
  assert.deepEqual(decideSlimHook({ tool_input: changed.hookSpecificOutput.updatedInput }, { env }), {});
  for (const item of [contact, 'f*@example.invalid', '[REDACTED]', JSON.stringify({ attachments: [{ data: 'blob' }] }), '{"bad":"fragment"']) {
    const out = compressOutput(`${raw}\n${item}`, { root, env, strategy: 'hard', maxChars: 160 });
    assert.equal(out.rawPath, null);
    assert.equal(out.expansion, 'unavailable');
    assert.doesNotMatch(JSON.stringify(out), /fixture@|fragment|blob|--expand/u);
  }
});
