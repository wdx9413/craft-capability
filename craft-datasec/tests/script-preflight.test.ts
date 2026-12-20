import assert from 'node:assert/strict';
import fs from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { runDataSecCli } from '../cli.ts';

test('Claude PreToolUse inspects local scripts without executing them or retaining source', (t) => {
  const base = fs.mkdtempSync(path.join(tmpdir(), 'preflight-'));
  t.after(() => fs.rmSync(base, { recursive: true, force: true, maxRetries: 5 }));
  const cwd = path.join(base, 'project');
  fs.mkdirSync(cwd);
  const marker = 'synthetic-local-probe';
  const fixture = `touch sentinel\necho password=${marker} >&2\nexit 7\n`;
  const write = (file: string, data = fixture) => fs.writeFileSync(path.join(cwd, file), data);
  const check = (command: string | undefined, tool = 'Bash', dir = cwd, host = 'claude') => {
    const payload = { cwd: dir, hook_event_name: 'PreToolUse', tool_name: tool, tool_input: { command } };
    const result = runDataSecCli([host, 'PreToolUse'], JSON.stringify(payload), {
      CRAFT_DATASEC_DIR: path.join(base, 'private'), CRAFT_TRACE: 'off', CRAFT_DATASEC_PROFILE: 'strict',
    });
    assert.equal(result.exitCode, 0);
    assert.ok(!JSON.stringify(result).includes(marker));
    return JSON.parse(result.stdout!).hookSpecificOutput;
  };
  const direct = (command: string) => JSON.parse(runDataSecCli(['claude', 'PreToolUse'], JSON.stringify({
    cwd, hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command },
  }), { CRAFT_TRACE: 'off' }).stdout!);
  assert.deepEqual(direct('bash not-present.sh'), {});
  write('contact.sh', 'echo ' + ['fixture', 'example.invalid'].join('@'));
  assert.equal(direct('bash contact.sh').hookSpecificOutput.permissionDecision, 'deny');
  write('fixture.sh');
  write('a file.sh');
  write('environment.sh', 'set -e\nprintenv >&2\nexit 3');
  assert.equal(check('sh environment.sh').permissionDecision, 'deny');
  write('safe.sh', 'echo safe\nexit 7');
  write('debug.py', `raise RuntimeError("password=${marker}")`);
  write('problem.js', `console.error("password=${marker}"); process.exit(1);`);
  write('failure.ps1', `Write-Error "password=${marker}"`);
  for (const cmd of ['bash fixture.sh', 'env CI=1 sh fixture.sh', 'bash -eu ./fixture.sh', './fixture.sh', 'sh "a file.sh"',
    'bash safe.sh && bash fixture.sh', 'python3 -u debug.py', 'node problem.js', 'source fixture.sh',
    `bash ${path.join(cwd, 'fixture.sh')}`]) {
    assert.equal(check(cmd)?.permissionDecision, 'deny', cmd);
  }
  assert.equal(check('pwsh -File failure.ps1', 'PowerShell').permissionDecision, 'deny');
  assert.equal(check('bash fixture.sh', 'Bash', cwd, 'codex'), undefined);
  assert.equal(check('bash fixture.sh', 'Read'), undefined);
  for (const cmd of [undefined, 'git status', 'pnpm test', 'node --version', 'node -e "console.log(1)"', 'bash safe.sh', 'echo clear']) {
    assert.equal(check(cmd), undefined, cmd);
  }
  assert.equal(fs.existsSync(path.join(cwd, 'sentinel')), false);
  assert.equal(fs.existsSync(path.join(base, 'private', 'notify-log.jsonl')), false);
  write('../outside.sh');
  fs.symlinkSync('fixture.sh', path.join(cwd, 'link.sh'));
  fs.mkdirSync(path.join(cwd, 'dir'));
  fs.symlinkSync('dir', path.join(cwd, 'alias'));
  write('huge.sh', ' '.repeat(262145));
  write('binary.sh', 'hello\0');
  fs.linkSync(path.join(cwd, 'safe.sh'), path.join(cwd, 'hard.sh'));
  for (const cmd of ['sh .', 'sh /outside.sh', 'sh missing.sh', 'sh ../outside.sh', 'sh link.sh', 'sh dir', 'sh alias/other.sh',
    'sh huge.sh', 'sh binary.sh', 'sh hard.sh', 'bash "$FILE"', 'cd dir && sh nested.sh']) {
    const decision = check(cmd);
    assert.equal(decision.permissionDecision, 'ask', cmd);
    assert.match(decision.permissionDecisionReason, /无法/);
  }
  assert.equal(check('bash fixture.sh', 'Bash', '').permissionDecision, 'ask');
  const original = fs.fstatSync;
  const changed = t.mock.method(fs, 'fstatSync', (fd: number) => ({ ...original(fd),
    isFile: () => true,
    ino: -1 }));
  assert.equal(check('bash fixture.sh').permissionDecision, 'ask');
  changed.mock.restore();
});

test('native shells preflight failing scripts locally and preserve host-specific controls', t => {
  const cwd = fs.mkdtempSync(path.join(tmpdir(), 'native-script-'));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  const marker = ['138', '1234', '5678'].join('');
  fs.writeFileSync(path.join(cwd, 'contact.sh'), ['echo person', 'example.org'].join('@'));
  fs.writeFileSync(path.join(cwd, 'fail.sh'), ['echo password', marker + ' >&2; exit 2'].join('='));
  fs.writeFileSync(path.join(cwd, 'safe.sh'), 'echo failed >&2; exit 1');
  for (const host of ['antigravity', 'codex']) {
    const check = (command: unknown, mode = '', dir = cwd, name = 'exec_command', profile = '') => {
      const tool = host === 'codex'
        ? { cwd, tool_name: name, tool_input: { cmd: command, workdir: dir } }
        : { workspacePaths: [cwd], toolCall: { name: 'run_command', args: { CommandLine: command, Cwd: dir } } };
      const result = runDataSecCli([host, 'PreToolUse'], JSON.stringify({ hook_event_name: 'PreToolUse', ...tool }), {
        CRAFT_DATASEC_DIR: cwd, CRAFT_TRACE: 'off', CRAFT_DATASEC_SCRIPT_PREFLIGHT: mode, CRAFT_DATASEC_PROFILE: profile,
      });
      assert.equal(result.exitCode, 0);
      assert.ok(!JSON.stringify(result).includes(marker));
      const output = JSON.parse(result.stdout!);
      return output.decision ?? output.hookSpecificOutput?.permissionDecision;
    };
    assert.equal(check('sh fail.sh'), 'deny');
    assert.equal(check('sh fail.sh', 'off'), undefined);
    assert.equal(check('sh safe.sh'), undefined);
    assert.equal(check('sh missing.sh'), undefined);
    assert.equal(check('sh missing.sh', 'strict'), 'deny');
    assert.equal(check('sh fail.sh', 'strict', '/other'), 'deny');
    assert.equal(check('git status', 'strict'), undefined);
    assert.equal(check('sh contact.sh'), 'deny');
    assert.equal(check('printenv'), undefined);
    assert.equal(check('printenv', '', cwd, 'exec_command', 'strict'), 'deny');
    assert.equal(check(['sh', '-c', 'sh fail.sh']), 'deny');
    assert.equal(check('node -e "console.error(process.env)"'), undefined);
    assert.equal(check('python -c "print(os.environ)"'), undefined);
    assert.equal(check('echo $SERVICE_TOKEN'), undefined);
    assert.equal(check('echo $PATH'), undefined);
    assert.equal(check('echo process.env.NODE_ENV'), undefined);
    assert.equal(check('git ls-files .env.example'), undefined);
    assert.equal(check(undefined), undefined);
    if (host === 'codex') {
      assert.equal(check('sh fail.sh', '', cwd, 'shell_command'), 'deny');
      assert.equal(check('sh fail.sh', '', cwd, 'read_file'), undefined);
    }
  }
});

test('failure details outside tool_response request a stop without copying companion fields', () => {
  for (const host of ['claude', 'codex']) {
    const check = (stderr: string) => JSON.parse(runDataSecCli([host, 'PostToolUse'],
      JSON.stringify({ hook_event_name: 'PostToolUse', tool_response: { exit: 1 }, stderr }),
      { CRAFT_TRACE: 'off' }).stdout!);
    assert.deepEqual(check('test failed'), {});
    const result = check(['companion-sample', 'example.org'].join('@'));
    assert.equal(result.continue, false);
    assert.ok(!JSON.stringify(result).includes('companion-sample'));
  }
});
