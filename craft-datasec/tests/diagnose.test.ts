import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { runDataSecCli } from '../cli.ts';
import { containsRedaction } from '../structured.ts';

test('recognize masks and expose partial or failed contact probes', () => {
  assert.ok(containsRedaction('f*@example.invalid'));
  assert.ok(containsRedaction('[REDACTED]'));
  assert.ok(!containsRedaction('plain'));
  const probe = (disabled: string) => runDataSecCli(['diagnose', 'claude', 'PreToolUse'], '', { CRAFT_DATASEC_DISABLED_RULES: disabled });
  assert.equal(JSON.parse(probe('phone').stdout!).fields[0].observed, 'partial');
  assert.equal(JSON.parse(probe('email').stdout!).fields[0].observed, 'partial');
  const failure = probe('phone,email');
  assert.equal(failure.exitCode, 1);
  assert.equal(JSON.parse(failure.stdout!).fields[0].observed, 'failed');
});

test('diagnose probes the three local hook protocols without claiming host adoption or reading stdin', t => {
  const root = mkdtempSync(join(tmpdir(), 'probe-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const env = { ...process.env, CRAFT_DATASEC_DIR: root, CRAFT_DATA_DIR: root, CRAFT_DATASEC_STDIN_DEADLINE_MS: '0' };
  const probe = spawnSync(process.execPath, [join(import.meta.dirname, '../cli.ts'), 'diagnose'], { env, encoding: 'utf8' });
  assert.equal(probe.status, 0, probe.stderr);
  const report = JSON.parse(probe.stdout);
  assert.deepEqual(report.rules, ['phone', 'email']);
  assert.equal(report.hostObservation, 'unobserved');
  assert.equal(report.releaseAuthorized, false);
  const row = (host: string, event: string, field: string) => report.fields.find((r: Record<string,string>) => r.host === host && r.event === event && r.field === field);
  for (const host of ['claude', 'codex', 'antigravity']) {
    const pre = row(host, 'PreToolUse', host === 'antigravity' ? 'toolCall.args' : 'tool_input');
    assert.equal(pre.capability, 'rewrite');
    assert.equal(pre.observed, 'rewritten');
    assert.equal(pre.mayChangeSemantics, true);
    assert.equal(row(host, 'PreToolUse', 'scriptBody').capability, 'unchecked');
    assert.equal(row(host, 'PostToolUse', 'attachments').observed, 'unobserved');
    assert.equal(row(host, 'PostToolUse', 'persistentCopy').capability, 'unchecked');
    assert.equal(row(host, 'PostToolUse', 'tool_response').observed, host === 'antigravity' ? 'unobserved' : 'rewritten');
  }
  assert.equal(row('claude', 'UserPromptSubmit', 'prompt').capability, 'advisory');
  assert.equal(row('claude', 'UserPromptSubmit', 'prompt').inspection, 'unchecked');
  assert.equal(row('codex', 'PostToolUseFailure', 'error').capability, 'unchecked');
  assert.doesNotMatch(probe.stdout, /example\.invalid|\d{11}|\[CRAFT_|\[REDACTED\]/u);
  assert.deepEqual(readdirSync(root), []);
});

test('advisories, log-only mode, disabled contacts and pause are distinguished from a replacement', t => {
  const root = mkdtempSync(join(tmpdir(), 'probe-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const env = { CRAFT_DATASEC_DIR: root, CRAFT_DATA_DIR: root };
  const run = (args: string[], extra = {}) => runDataSecCli(['diagnose', ...args], 'ignored', { ...env, ...extra });
  const fields = (args: string[], extra = {}) => JSON.parse(run(args, extra).stdout!).fields;
  const scan = { CRAFT_DATASEC_SCAN_FAILURES: 'on' };
  for (const event of ['PostToolUseFailure', 'PostToolUse', 'UserPromptSubmit']) {
    const rows = fields(['claude', event], scan);
    assert.ok(rows.some((r: { observed: string }) => r.observed === 'advised'));
    assert.ok(rows.every((r: { event: string }) => r.event === event));
  }
  assert.equal(fields(['codex', 'UserPromptSubmit'], { CRAFT_DATASEC_MODE: 'notify' })[0].observed, 'logged');
  assert.equal(fields(['codex', 'PreToolUse'], { CRAFT_DATASEC_DISABLED_RULES: 'phone,email', CRAFT_DATASEC_RULES: 'password' })[0].observed, 'unchanged');
  assert.equal(run(['unknown']).exitCode, 2);
  assert.equal(run(['claude', 'Unknown']).exitCode, 2);
  assert.equal(run([], { CRAFT_DATASEC_RULES: 'invalid' }).exitCode, 2);
  assert.deepEqual(readdirSync(root), []);
  runDataSecCli(['pause'], '', env);
  const paused = fields(['claude', 'PreToolUse'])[0];
  assert.equal(paused.inspection, 'paused');
  assert.equal(paused.observed, 'unobserved');
  assert.deepEqual(JSON.parse(runDataSecCli(['claude', 'PreToolUse'], '{}', env).stdout!), {});
});
