import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { collectAssertions, readAssertions } from './lib/assertion-evidence.mjs';
import { runVerify } from './craft-verify.mjs';

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'proof-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const source = path.join(root, 'test-code.mjs');
  fs.writeFileSync(source, "import assert from 'node:assert/strict'; assert.equal(2 + 2, 4);");
  const script = { url: pathToFileURL(fs.realpathSync(source)).href,
    functions: [{ ranges: [{ startOffset: 0, endOffset: 80, count: 1 }] }] };
  const cmd = 'node --test test-code.mjs';
  return { root, source, cmd, script };
}

test('worker reports are consumed in bounded batches, never rerunning the test command', (t) => {
  const { root, cmd, script } = fixture(t);
  const original = fs.lstatSync;
  t.mock.method(fs, 'lstatSync', (name, ...args) => {
    const stat = original(name, ...args);
    if (name.endsWith('.json')) stat.size = 24 * 1024 * 1024;
    return stat;
  });
  let runs = 0;
  function collect(count, last) {
    return collectAssertions(cmd, root, (directory) => {
      runs++;
      for (let i = 0; i < count; i++) {
        fs.writeFileSync(path.join(directory, `${i}.json`), JSON.stringify({ result: i === count - 1 ? [last] : [] }));
      }
      return { exitCode: 0 };
    });
  }
  const result = collect(7, script);
  assert.equal(runs, 1);
  assert.equal(result.assertionsRun, true);
  assert.equal(result.assertionEvidence.batches, 7);
  assert.equal(collect(30, script).assertionEvidence.reason, 'budget_exceeded');
  script.functions[0].ranges[0].count = 0;
  assert.equal(collect(7, script).assertionEvidence.reason, 'missing_assertions');
});

test('invalid, missing and partial reports cannot certify assertions', (t) => {
  const { root, cmd } = fixture(t);
  assert.equal(readAssertions(root, root, 'node --test'), false);
  const tooMany = t.mock.method(fs, 'readdirSync', () => Array(8193));
  assert.equal(readAssertions(root, root, cmd), false);
  tooMany.mock.restore();
  const invalid = (make) => collectAssertions(cmd, root, (directory) => {
    make(path.join(directory, 'report'));
    return { exitCode: 0 };
  });
  assert.equal(invalid((name) => fs.mkdirSync(name)).assertionEvidence.reason, 'invalid_report');
  assert.equal(invalid((name) => fs.writeFileSync(name, '{')).assertionEvidence.reason, 'unreadable_report');
  assert.equal(invalid((name) => {
    fs.writeFileSync(name, '');
    fs.truncateSync(name, 32 * 1024 * 1024 + 1);
  }).assertionsRun, false);
});

test('actual node verification records assertion proof separately from the exit code', (t) => {
  const { root, source, cmd } = fixture(t);
  execFileSync('git', ['init', '-q'], { cwd: root });
  execFileSync('git', ['-c', 'user.name=test', '-c', 'user.email=fixture', 'commit', '--allow-empty', '-qm', 'base'], { cwd: root });
  const commands = () => JSON.parse(fs.readFileSync(path.join(root, '.craft/tmp/tasks/proof/verify-last.json'), 'utf8')).testCommands;
  const verify = () => runVerify({ root, taskId: 'proof', mode: 'test', command: cmd, antiGaming: true });
  const pass = verify();
  assert.equal(pass.ok, true, pass.text);
  assert.deepEqual(commands(), [cmd]);
  assert.equal(pass.assertionEvidence[0].reason, 'verified');
  fs.writeFileSync(source, "import assert from 'node:assert/strict'; function never() { assert.equal(1, 2); }");
  const missing = verify();
  assert.equal(missing.assertionEvidence[0].reason, 'missing_assertions');
  assert.deepEqual(commands(), []);
  assert.match(missing.text, /断言/);
});
