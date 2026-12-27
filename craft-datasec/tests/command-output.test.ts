import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtempSync, rmSync } from 'node:fs';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { FAILURE } from '../hook.ts';

const cli = path.resolve(import.meta.dirname, '../cli.ts');

test('direct DataSec CLI protects failed output and retains the child status', (t) => {
  const cwd = mkdtempSync(path.join(tmpdir(), 'local-cli-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const run = (args: string[], input = '') => spawnSync(process.execPath, [cli, ...args], {
    input, cwd, env: { CRAFT_DATASEC_RULES: 'password', CRAFT_DATASEC_ATTACHMENTS: 'on', HOME: cwd, USERPROFILE: cwd, CRAFT_DATA_DIR: cwd, CRAFT_DATASEC_DIR: cwd, PATH: process.env.PATH }, encoding: 'utf8',
  });
  const p = run(['protect', '--', process.execPath, '-e', 'console.error("pass"+"word="+"synthetic");process.exit(7)']);
  assert.equal(p.status, 7);
  assert.doesNotMatch(p.stderr + p.stdout, /synthetic/);
  assert.match(p.stderr, /withheld/);
  const plain = run(['protect'], 'password=synthetic');
  assert.equal(plain.status, 0);
  assert.doesNotMatch(plain.stdout, /synthetic/);
  const result = run(['protect', '--', process.execPath, '-e', 'console.log("ok")']);
  assert.equal(result.status, 0);
  assert.equal(result.stdout, 'ok\n');
  for (const input of [Buffer.from([255]), Buffer.alloc(8388609, 65)]) {
    const rejected = spawnSync(process.execPath, [cli, 'protect'], { input, cwd, env: { HOME: cwd } });
    assert.equal(rejected.status, 2);
    assert.equal(rejected.stdout.length, 0);
  }
});

test('a partial payload cannot be accepted as complete on deadline', { timeout: 10000 }, async (t) => {
  const cwd = mkdtempSync(path.join(tmpdir(), 'deadline-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  for (const args of [['protect'], ['claude', 'UserPromptSubmit'], ['antigravity', 'PreToolUse']]) {
    const child = spawn(process.execPath, [cli, ...args], { cwd, env: { CRAFT_DATASEC_RULES: 'password', CRAFT_DATASEC_ATTACHMENTS: 'on', HOME: cwd, USERPROFILE: cwd, CRAFT_TRACE: 'off', CRAFT_DATA_DIR: cwd, CRAFT_DATASEC_DIR: cwd, CRAFT_DATASEC_STDIN_DEADLINE_MS: '50' } });
    t.after(() => child.kill());
    let text = '';
    child.stdout.on('data', (chunk) => { text += chunk; });
    child.stdin.write('{"prompt":"incomplete"}');
    const [code] = await once(child, 'close');
    if (args[0] === 'protect') {
      assert.equal(code, 2);
      assert.equal(text, '');
    } else {
      assert.equal(code, 0);
      assert.deepEqual(JSON.parse(text), args[1] === 'PreToolUse' ? { systemMessage: FAILURE } : {});
    }
  }
});
