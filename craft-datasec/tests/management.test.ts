import assert from 'node:assert/strict';
import test from 'node:test';
import { runDataSecCli } from '../cli.ts';

const strict = { CRAFT_DATASEC_PROFILE: 'strict', CRAFT_DATASEC_ATTACHMENTS: 'on' };

test('management output avoids revealing credentials and preserves opt outs', () => {
  const value = 'password=synthetic-private';
  for (const cmd of ['doctor', 'check', 'explain', 'rules', 'audit', 'protect']) {
    const result = runDataSecCli([cmd], value, strict);
    assert.equal(result.exitCode, 0);
    assert.doesNotMatch(result.stdout!, /synthetic-private/);
  }
  const result = runDataSecCli(['doctor'], value, { CRAFT_DATASEC_DISABLED_RULES: 'password', CRAFT_DATASEC_PROFILE: 'strict' });
  assert.equal(result.exitCode, 1);
  assert.ok(JSON.parse(result.stdout!).rules.includes('identity'));
});

test('Antigravity prompt and result hooks never block or echo secrets', () => {
  for (const event of ['PreInvocation', 'PostToolUse']) {
    const check = (value: string) => JSON.parse(runDataSecCli(['antigravity', event], value, strict).stdout!);
    assert.deepEqual(check('{}'), {});
    assert.deepEqual(check('{'), {});
    const output = check(JSON.stringify({ lastUserInput: 'password=synthetic', error: 'password=synthetic' }));
    assert.deepEqual(output, {});
    assert.ok(!JSON.stringify(output).includes('synthetic'));
  }
});

test('unknown host event is rejected', () => {
  assert.equal(runDataSecCli(['antigravity', 'Unknown'], '{}', {}).exitCode, 2);
});

test('Claude tool failures never stop execution or echo errors', () => {
  const call = (raw: string) => JSON.parse(runDataSecCli(['claude', 'PostToolUseFailure'], raw, strict).stdout!);
  assert.deepEqual(call('{"error":"build failed"}'), {});
  for (const raw of ['{', '{}', '{"error":"password=synthetic"}']) {
    const result = call(raw);
    assert.deepEqual(result, {});
    assert.doesNotMatch(JSON.stringify(result), /synthetic/);
  }
  assert.equal(runDataSecCli(['codex', 'PostToolUseFailure'], '{}', {}).exitCode, 2);
});

test('unreadable or mismatched prompts continue without blocking', () => {
  for (const raw of ['{', '{}', '{"prompt":"safe","hook_event_name":"wrong"}']) {
    assert.deepEqual(JSON.parse(runDataSecCli(['codex', 'UserPromptSubmit'], raw, {}).stdout!), {});
  }
});

test('local checks inspect index blobs, reject unsafe inputs and never show detected values', async (t) => {
  const fs = await import('node:fs');
  const { execFileSync } = await import('node:child_process');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const cwd = process.cwd();
  const dir = fs.mkdtempSync(join(tmpdir(), 'staged-'));
  t.after(() => {
    process.chdir(cwd);
    fs.rmSync(dir, { recursive: true, force: true });
  });
  process.chdir(dir);
  const check = (...args: string[]) => runDataSecCli(['check', ...args], '', strict);
  const file = (name: string) => check('--file', name).exitCode;
  assert.equal(check('--staged').exitCode, 2);
  execFileSync('git', ['init', '-q']);
  assert.equal(check('--staged').exitCode, 0);
  fs.writeFileSync('data.txt', 'password=synthetic-secret');
  assert.equal(file('data.txt'), 1);
  assert.doesNotMatch(runDataSecCli(['protect', '--file', 'data.txt'], '', strict).stdout!, /synthetic-secret/);
  const stage = () => execFileSync('git', ['add', '.']);
  stage();
  fs.writeFileSync('data.txt', 'safe');
  assert.equal(file('data.txt'), 0);
  assert.equal(check('--staged').exitCode, 1);
  assert.doesNotMatch(check('--staged').stdout!, /synthetic-secret/);
  assert.equal(check('--unknown').exitCode, 2);
  assert.equal(check('--file').exitCode, 2);
  assert.equal(runDataSecCli(['protect', '--staged'], '', {}).exitCode, 2);
  assert.equal(file('.'), 2);
  assert.equal(file(join(cwd, 'README.md')), 2);
  fs.writeFileSync('a.png', 'binary');
  assert.equal(file('a.png'), 2);
  stage();
  assert.equal(check('--staged').exitCode, 2);
  fs.unlinkSync('a.png');
  fs.writeFileSync('a.txt', 'bad\0');
  assert.equal(file('a.txt'), 2);
  for (const name of ['a.txt', 'b.txt']) fs.writeFileSync(name, 'a'.repeat(2200000));
  stage();
  assert.equal(check('--staged').exitCode, 2);
  fs.writeFileSync('a.txt', 'a'.repeat(4300000));
  assert.equal(file('a.txt'), 2);
  for (let i = 0; i < 101; i++) fs.writeFileSync(`entry${i}`, 'ok');
  stage();
  assert.equal(check('--staged').exitCode, 2);
});

test('PreToolUse never denies shell tools even when CRAFT_DATASEC_BLOCK_SHELL is set', () => {
  const env = { CRAFT_DATASEC_BLOCK_SHELL: '1' };
  const check = (host: string, name: string) => JSON.parse(runDataSecCli([host, 'PreToolUse'], JSON.stringify({
    hook_event_name: 'PreToolUse', tool_name: name, toolCall: { name },
  }), env).stdout!);
  for (const host of ['claude', 'codex', 'antigravity']) assert.deepEqual(check(host, 'Read'), {});
  assert.deepEqual(check('claude', 'Bash'), {});
  assert.deepEqual(check('codex', 'exec_command'), {});
  assert.deepEqual(check('antigravity', 'run_command'), {});
  assert.equal(JSON.parse(runDataSecCli(['doctor'], '', env).stdout!).shellBlockConfigured, true);
});

test('explicit command inspection preserves completed exits and suppresses both streams on detection', () => {
  const run = (...args: string[]) => runDataSecCli(['protect', '--', ...args], '', strict);
  const node = (source: string) => run(process.execPath, '-e', source);
  assert.deepEqual(node('console.log("ok");console.error("warn");process.exit(7)'), { exitCode: 7, stdout: 'ok\n', stderr: 'warn\n' });
  const blocked = node('console.log("safe");console.error("pass"+"word="+"synthetic");process.exit(7)');
  assert.equal(blocked.exitCode, 7);
  assert.doesNotMatch(JSON.stringify(blocked), /synthetic|safe/);
  assert.equal(node('process.stdout.write("pass"+"word=");process.stderr.write("synthetic")').stdout, undefined);
  assert.equal(node('process.stdout.write(Buffer.from([0]))').stdout, undefined);
  // Platform semantics of self-termination via process.kill(pid):
  // - POSIX delivers SIGTERM: child.status is null and signal is "SIGTERM", so protect
  //   withholds the truncated output and exits 2.
  // - Windows terminates the process (ExitProcess/TerminateProcess semantics) and Node
  //   reports a completed exit with status 1 and signal null; protect preserves that
  //   exit code 1 with empty output rather than misclassifying it as a POSIX signal.
  const killed = node('process.kill(process.pid)');
  if (process.platform === 'win32') {
    assert.equal(killed.exitCode, 1);
    assert.equal(killed.stdout, '');
    assert.equal(killed.stderr, '');
  } else {
    assert.equal(killed.exitCode, 2);
    assert.equal(killed.stdout, undefined);
    assert.match(killed.stderr!, /withheld/u);
  }
  assert.equal(run('missing-fixture-035').exitCode, 2);
  assert.equal(run().exitCode, 2);
  assert.equal(run('echo', 'password=synthetic').exitCode, 2);
});

test('opaque prompt attachments and shell reads never block hooks', () => {
  const check = (host: string, event: string, data: object) => JSON.parse(runDataSecCli([host, event],
    JSON.stringify({ hook_event_name: event, ...data }), strict).stdout!);
  for (const host of ['claude', 'codex']) {
    assert.deepEqual(check(host, 'UserPromptSubmit', { prompt: 'ok', attachments: [] }), {});
    for (const key of ['attachments', 'images', 'files']) {
      assert.deepEqual(check(host, 'UserPromptSubmit', { prompt: 'ok', [key]: ['private'] }), {});
    }
  }
  assert.deepEqual(check('antigravity', 'PreInvocation', { attachments: ['private'] }), {});
  assert.deepEqual(check('claude', 'PreToolUse', { tool_name: 'Bash', tool_input: { command: 'set -e; git status' } }), {});
  assert.deepEqual(check('claude', 'PreToolUse', { tool_name: 'Bash' }), {});
  for (const command of ['env | sort', 'cat .env.local', 'printenv', 'cat ~/.codex/auth.json', 'node -p process.env']) {
    assert.deepEqual(check('claude', 'PreToolUse', { tool_name: 'Bash', tool_input: { command } }), {});
  }
});
