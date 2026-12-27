import assert from 'node:assert/strict';
import fs from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { runDataSecCli } from '../cli.ts';
import { nativeShellRisk, preflight } from '../script-preflight.ts';
import { DEFAULT_RULES, EXTENDED_RULES } from '../rules.ts';

test('preflight helper inspects local scripts without executing them while PreToolUse hooks never block', (t) => {
  const base = fs.mkdtempSync(path.join(tmpdir(), 'preflight-'));
  t.after(() => fs.rmSync(base, { recursive: true, force: true, maxRetries: 5 }));
  const cwd = path.join(base, 'project');
  fs.mkdirSync(cwd);
  const marker = 'synthetic-local-probe';
  const fixture = `touch sentinel\necho password=${marker} >&2\nexit 7\n`;
  const write = (file: string, data = fixture) => fs.writeFileSync(path.join(cwd, file), data);
  write('contact.sh', 'echo ' + ['fixture', 'example.invalid'].join('@'));
  write('fixture.sh');
  write('safe.sh', 'echo safe\nexit 7');

  assert.equal(preflight('Bash', { command: 'bash contact.sh' }, cwd, DEFAULT_RULES, false), 'sensitive');
  assert.equal(preflight('Bash', { command: 'bash fixture.sh' }, cwd, EXTENDED_RULES, true), 'sensitive');
  assert.equal(preflight('Bash', { command: 'bash safe.sh' }, cwd, EXTENDED_RULES, true), undefined);
  assert.equal(preflight('Bash', { command: 'bash missing.sh' }, cwd, EXTENDED_RULES, true), 'unknown');
  assert.equal(nativeShellRisk('exec_command', { cmd: 'sh fixture.sh', workdir: cwd }, cwd, EXTENDED_RULES, { CRAFT_DATASEC_PROFILE: 'strict' }) !== undefined, true);
  assert.equal(fs.existsSync(path.join(cwd, 'sentinel')), false);

  // Runtime hooks never deny or ask even when scripts contain sensitive content
  for (const host of ['claude', 'codex', 'antigravity']) {
    const payload = host === 'antigravity'
      ? { workspacePaths: [cwd], toolCall: { name: 'run_command', args: { CommandLine: 'bash fixture.sh', Cwd: cwd } } }
      : { cwd, hook_event_name: 'PreToolUse', tool_name: host === 'codex' ? 'exec_command' : 'Bash', tool_input: host === 'codex' ? { cmd: 'bash fixture.sh', workdir: cwd } : { command: 'bash fixture.sh' } };
    const result = runDataSecCli([host, 'PreToolUse'], JSON.stringify(payload), {
      CRAFT_DATASEC_DIR: path.join(base, 'private'), CRAFT_TRACE: 'off', CRAFT_DATASEC_PROFILE: 'strict',
    });
    assert.equal(result.exitCode, 0);
    assert.deepEqual(JSON.parse(result.stdout!), {});
  }
});

test('opt-in PostToolUse companion scans never echo values or override response redaction', t => {
  const root = fs.mkdtempSync(path.join(tmpdir(), 'companion-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const email = ['companion-address', 'example.invalid'].join('@');
  const env = { CRAFT_DATASEC_DIR: root, CRAFT_TRACE: 'off', CRAFT_DATASEC_SCAN_FAILURES: 'on' };
  for (const host of ['claude', 'codex']) {
    const run = (fields: object) => JSON.parse(runDataSecCli([host, 'PostToolUse'],
      JSON.stringify({ hook_event_name: 'PostToolUse', ...fields }), env).stdout!);
    assert.deepEqual(run({ stderr: 'ordinary', tool_response: 'ok' }), {});
    const warning = run({ stderr: email, error_message: email });
    assert.deepEqual(Object.keys(warning), ['systemMessage']);
    assert.match(warning.systemMessage, /2 处.*email/u);
    assert.doesNotMatch(warning.systemMessage, /companion-address|example.invalid/u);
    const both = run({ error: email, tool_response: { stdout: email } });
    assert.match(both.systemMessage, /1 处.*email/u);
    const safe = host === 'claude' ? both.hookSpecificOutput.updatedToolOutput : JSON.parse(both.reason);
    assert.equal(safe.stdout, 'c*@example.invalid');
    assert.ok(!JSON.stringify(both).includes(email));
    assert.equal(both.permissionDecision, undefined);
    assert.deepEqual(run({ hook_event_name: email, stderr: email }), {});
  }
  const invalid = '\\'.repeat(64) + 'u0041';
  const bothFail = () => JSON.parse(runDataSecCli(['claude', 'PostToolUse'],
    JSON.stringify({ session_id: 'both', stderr: invalid, tool_response: invalid }), env).stdout!);
  assert.match(bothFail().systemMessage, /脱敏失败/u);
  assert.deepEqual(bothFail(), {});
  const partial = runDataSecCli(['claude', 'PostToolUse'], JSON.stringify({ stderr: invalid, tool_response: email }), env);
  assert.match(JSON.parse(partial.stdout!).systemMessage, /脱敏失败/u);
  assert.equal(JSON.parse(partial.stdout!).hookSpecificOutput.updatedToolOutput, 'c*@example.invalid');
  const entries = fs.readFileSync(path.join(root, 'notify-log.jsonl'), 'utf8');
  assert.doesNotMatch(entries, /companion-address|example.invalid/u);
  assert.deepEqual(entries.trim().split('\n').map(entry => JSON.parse(entry).count), [2, 1, 2, 1]);
});

test('PostToolUse companion fields never stop execution while tool_response still auto-redacts', () => {
  const replyEmail = ['reply', 'example.org'].join('@');
  for (const host of ['claude', 'codex']) {
    const check = (stderr: string, tool_response: object = { exit: 1 }) => JSON.parse(runDataSecCli([host, 'PostToolUse'],
      JSON.stringify({ hook_event_name: 'PostToolUse', tool_response, stderr }),
      { CRAFT_TRACE: 'off' }).stdout!);
    assert.deepEqual(check('test failed'), {});
    const result = check(['companion-sample', 'example.org'].join('@'));
    assert.deepEqual(result, {});
    assert.ok(!JSON.stringify(result).includes('companion-sample'));

    const withResp = check(['companion-sample', 'example.org'].join('@'), { stdout: replyEmail });
    assert.equal(withResp.continue, undefined);
    assert.ok(!JSON.stringify(withResp).includes(replyEmail));
  }
});
