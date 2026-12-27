import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { collectAssertions, readAssertions } from './lib/assertion-evidence.mjs';
import { runVerify } from './craft-verify.mjs';

import { resolveRuntimeTmpDir } from './lib/runtime-paths.mjs';
import './fixtures/isolated-state.mjs';

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'proof-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const source = path.join(root, 'test-code.mjs');
  fs.writeFileSync(source, "import assert from 'node:assert/strict'; assert.equal(process.argv.length, 2);");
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
  const commands = () => JSON.parse(fs.readFileSync(path.join(resolveRuntimeTmpDir(root), 'tasks/proof/verify-last.json'), 'utf8')).testCommands;
  const verify = () => runVerify({ root, taskId: 'proof', mode: 'test', command: cmd, antiGaming: true });
  const pass = verify();
  assert.equal(pass.ok, true, pass.text);
  assert.deepEqual(commands(), [cmd]);
  assert.equal(pass.nodeExecution[0].workers[0].test, 'test-code.mjs');
  assert.equal(pass.assertionEvidence[0].reason, 'verified');
  fs.writeFileSync(source, "import assert from 'node:assert/strict'; function never() { assert.equal(process.argv.length, 2); }");
  const missing = verify();
  assert.equal(missing.assertionEvidence[0].reason, 'missing_assertions');
  assert.deepEqual(commands(), []);
  assert.match(missing.text, /断言/);
});

test('ignores constant or self-equal assertions while keeping dynamic comparisons', async (t) => {
  const { source } = fixture(t);
  const { assertionOffsets } = await import('./lib/assertion-evidence.mjs');
  for (const bad of ['assert.equal(2+2,4)', 'assert.ok(3 > 2)', 'assert.strictEqual(x.value, x.value)',
    'assert.deepEqual([1,2], [1,2])', 'assert.equal("a", "a")', 'expect(4).toBe(4)', 'expect(x).toEqual(x)',
    'assert.equal(thing.foo(1, 2), thing.foo(1, 2))']) {
    fs.writeFileSync(source, bad);
    assert.deepEqual(assertionOffsets(source), [], bad);
  }
  for (const good of ['/* note */assert.equal(a, 1)', 'assert.equal(1, getValue())', 'expect(actual).toBe(2)',
    'assert.ok(fn(true))', 'assert.equal(obj["a"], obj["b"])', 'assert.throws(() => parse(1))',
    'assert.deepEqual(call(a,b), {out: [1,2]})', `assert.equal(\`hi \${${'x'}}\`, "hi x")`]) {
    fs.writeFileSync(source, good);
    assert.equal(assertionOffsets(source).length, 1, good);
  }
});

test('links test worker sources separately from real CLI subprocess activity', (t) => {
  const { root, source, cmd } = fixture(t);
  fs.writeFileSync(path.join(root, 'app.mjs'), 'export const value = 7;');
  fs.writeFileSync(path.join(root, 'cli.mjs'), 'console.log(7);');
  fs.writeFileSync(source, `
    import assert from 'node:assert/strict';
    import {execFileSync} from 'node:child_process';
    import {value} from './app.mjs';
    assert.equal(value, Number(execFileSync(process.execPath, ['cli.mjs'])));
  `);
  const result = collectAssertions(cmd, root, (directory) => {
    execFileSync(process.execPath, ['--test', 'test-code.mjs'], {
      cwd: root, env: { ...process.env, NODE_TEST_CONTEXT: undefined, NODE_V8_COVERAGE: directory },
    });
    return { exitCode: 0 };
  });
  assert.deepEqual(result.nodeExecution, { workers: [{ test: 'test-code.mjs', files: ['app.mjs'] }],
    unassigned: ['cli.mjs'],
    truncated: false });
});

test('unmapped workers exclude external, zero-count and repeated paths and bound source lists', (t) => {
  const { root, cmd, script } = fixture(t);
  const source = (name) => ({ ...script, url: new URL(name, script.url).href });
  const result = collectAssertions(cmd, root, (dir) => {
    const data = [source('../other.mjs'), source('node_modules/library.js'), source('index.css'),
      source('.tmp/craft/private.js'), source('.tmp/other.js'),
      { ...source('unhit.js'), functions: [{ ranges: [{ count: 0 }] }] }, source('cli.mjs')];
    fs.writeFileSync(path.join(dir, 'one'), JSON.stringify({ result: data }));
    fs.writeFileSync(path.join(dir, 'two'), JSON.stringify({ result: data }));
    fs.writeFileSync(path.join(dir, 'worker'), JSON.stringify({ result: [script, source(`${'a'.repeat(66000)}.js`)] }));
    return { exitCode: 0 };
  });
  assert.deepEqual(result.nodeExecution.unassigned, ['.tmp/other.js', 'cli.mjs']);
  assert.equal(result.nodeExecution.truncated, true);
});

test('a setup import followed by an unrelated assertion cannot prove implementation execution', (t) => {
  const { root, source, cmd } = fixture(t);
  fs.writeFileSync(path.join(root, 'setup.mjs'), 'export const number = 1;');
  fs.writeFileSync(path.join(root, 'app.js'), 'module.exports = 7;');
  fs.writeFileSync(source, `
    import assert from 'node:assert/strict';
    import {createRequire} from 'node:module';
    import path from 'node:path';
    import './setup.mjs';
    const require = createRequire(import.meta.url);
    require('./app');
    assert.equal(path.basename('x/y'), 'y');
  `);
  const result = collectAssertions(cmd, root, (directory) => {
    execFileSync(process.execPath, ['--test', 'test-code.mjs'], {
      cwd: root, env: { ...process.env, NODE_TEST_CONTEXT: undefined, NODE_V8_COVERAGE: directory },
    });
    return { exitCode: 0 };
  });
  assert.deepEqual(result.nodeExecution.workers[0].files, []);
});
