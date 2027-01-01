import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import './fixtures/isolated-state.mjs';
import { runVerify, parseVerifyArgs } from './craft-verify.mjs';
import { readTaskEvidence, recordTaskEvidence, writeTaskState } from './lib/task-state.mjs';
import { productStatus, recordDelivery } from './lib/delivery.mjs';
import { computeTargetFingerprint } from './lib/diff-fingerprint.mjs';
import { metrics } from './lib/outcomes.mjs';
import { linkedAssertions, scanQuality, projectFile } from './test-quality-check.mjs';
import { observeAssertions, runSelective, mutationReport, parsePit, parseStryker } from './mutation-gate.mjs';
import { assertionOffsets, collectAssertions } from './lib/assertion-evidence.mjs';

const command = 'node --test test-limit.mjs';
const imports = `import assert from 'node:assert/strict';
import test from 'node:test';
import {allowed} from './limit.mjs';\n`;
const correct = 'export function allowed(n) { return n >= 1; }\n';
const regression = `test('boundary', () => assert.equal(allowed(1), true));`;

function fixture(t, previous = 'export function allowed(n) { return n > 1; }\n') {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'behavior-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 }));
  const write = (name, body) => {
    const file = path.join(root, name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, body);
    return file;
  };
  const git = (...args) => execFileSync('git', args, { cwd: root, stdio: 'pipe' });
  git('init', '-q');
  write('limit.mjs', previous);
  git('add', 'limit.mjs');
  git('-c', 'user.name=test', '-c', 'user.email=test@local', '-c', 'commit.gpgsign=false', 'commit', '-qm', 'old');
  writeTaskState(root, { taskId: 'behavior', approved: true, scopeFiles: ['limit.mjs', 'test-limit.mjs'] }, { approvePlan: true });
  const source = write('limit.mjs', correct);
  const file = write('test-limit.mjs', imports + regression);
  function cli(name, ...args) {
    const result = spawnSync(process.execPath, [path.join(import.meta.dirname, `${name}.mjs`), '--json', ...args],
      { cwd: root, encoding: 'utf8', timeout: 20000 });
    return { code: result.status, error: result.stderr, report: result.stdout && JSON.parse(result.stdout) };
  }
  const verify = (options, deps) => runVerify({ root, command, mode: 'test', taskId: 'behavior', ...options }, deps);
  const receipt = () => readTaskEvidence(root, 'verify', { taskId: 'behavior' });
  return { root, git, write, source, file, cli, verify, receipt };
}

test('normal verify binds the measured assertion to the changed source, including same-run coverage', t => {
  const { root, verify, receipt, write, cli } = fixture(t);
  let proof;
  const result = verify({ coverage: 'cov.info' }, { coverageGate: options => {
    proof = options.verifyReceipt;
    return { exitCode: 0 };
  } });
  assert.equal(result.checks.behavior, 'pass', result.text);
  assert.equal(proof.taskId, 'behavior');
  assert.equal(proof.diffHash, receipt().diffHash);
  assert.equal(proof.status, 'pass');
  assert.equal(proof.checks.behavior, 'pass');
  assert.equal(receipt().checks.tests, 'pass');
  assert.equal(receipt().checks.behavior, 'pass');
  write('test-limit.mjs', imports + `const answer = allowed(1); assert.strictEqual(answer, true);`);
  const actual = cli('craft-verify', '--root', root, '--cmd', command);
  assert.equal(actual.code, 0, actual.error);
  assert.equal(actual.report.checks.behavior, 'pass');
  write('test-limit.mjs', imports + `allowed(2); assert.ok(process.cwd().length > 0);`);
  const unrelated = verify({ coverage: 'cov.info' }, { coverageGate: options => {
    assert.equal(options.verifyReceipt, undefined);
    return { exitCode: 0 };
  } });
  assert.equal(unrelated.checks.behavior, 'unverified');
  assert.equal(receipt().checks.behavior, 'unverified');
  assert.equal(verify({ command: 'node --version' }).ok, true);
  assert.equal(receipt().checks.behavior, 'unverified');
});

test('weak assertions, mocks and unexecuted callbacks cannot substitute for a result', t => {
  const { file, write, verify, receipt } = fixture(t);
  for (const text of [
    'assert.ok(x === x)', 'assert.ok(x || true)', 'assert.ok(true || x)', 'assert.equal(a, /*same*/ a)',
    'assert.doesNotThrow(() => allowed(1))', 'assert.ifError(null)', 'expect(result)', 'expect(x).not.toThrow()',
    'const x = true; assert.equal(x, true)', 'assert.deepEqual({key:1}, {key:2})',
    'const run = jest.fn().mockReturnValue(1); expect(run()).toBe(1)',
    'expect(fake).toHaveBeenCalledTimes(1)', 'assert.equal(mock.mock.calls.length, 1)',
  ]) {
    write('test-limit.mjs', text);
    assert.deepEqual(assertionOffsets(file), [], text);
  }
  for (const body of [
    'function never() { assert.ok(allowed(1)); }', 'assert.equal(allowed(1), allowed(1));',
    'const fake = { equal() {} }; fake.equal(allowed(1), true);',
    'assert.equal(true, true);', 'assert.ok(allowed(1) || true);',
  ]) {
    write('test-limit.mjs', imports + body);
    verify();
    assert.notEqual(receipt().checks.behavior, 'pass', body);
  }
});

test('quality CLI detects duplicate bodies, mock-only tests, vacuous assertions and production bypasses without trusting comments', t => {
  const { write, cli, verify, receipt } = fixture(t);
  write('test-limit.mjs', imports + regression + `
test('another name', () => assert.equal(allowed(1), true));
const stub = jest.fn().mockReturnValue(7);
expect(stub()).toBe(7);
assert.ok(stub === stub);
// assert.ok(true);
`);
  write('limit.mjs', `// if (isTest) return 0;
export function allowed(n) { if (process.env.NODE_ENV === 'test') return true; return n >= 1; }`);
  const check = cli('test-quality-check', '--files', 'limit.mjs,test-limit.mjs', '--strict');
  assert.equal(check.code, 1, check.error);
  assert.deepEqual(check.report.findings.map(f => f.rule).sort(), ['duplicate-test', 'mock-only', 'production-test-branch', 'vacuous-assertion']);
  write('test-limit.mjs', imports + regression);
  verify();
  assert.equal(receipt().checks.behavior, 'fail');
  assert.equal(receipt().quality.findings[0].rule, 'production-test-branch');
});

test('replays the same boundary assertion against real Git base and fixed source, never overwriting the worktree', t => {
  const { source, file, cli, write, receipt } = fixture(t);
  const replay = () => cli('craft-verify', '--task-id', 'behavior', '--cmd', command, '--regression', 'limit.mjs');
  const result = replay();
  assert.equal(result.code, 0, result.error || result.report.text);
  assert.equal(result.report.regression.status, 'pass');
  assert.equal(result.report.regression.previous, 'assertion_failed');
  assert.equal(result.report.regression.current, 'passed');
  assert.equal(receipt().checks.behavior, 'pass');
  assert.equal(fs.readFileSync(source, 'utf8'), correct);
  assert.equal(fs.readFileSync(file, 'utf8'), imports + regression);
  write('test-limit.mjs', imports + `assert.equal(allowed(2), true);`);
  const missed = replay();
  assert.notEqual(missed.code, 0);
  assert.equal(missed.report.regression.previous, 'passed');
  assert.notEqual(receipt().checks.behavior, 'pass');
});

function mappedTests(t, setup) {
  const env = fixture(t);
  const { root, write, verify, receipt } = env;
  write('test-upper.mjs', imports + `test('above', () => assert.equal(allowed(2), true));`);
  const tests = ['test-limit.mjs', 'test-upper.mjs'];
  const files = ['limit.mjs'];
  setup?.(env, files);
  const task = { taskId: 'behavior', lifecycle: true, approved: true, scopeFiles: [...files, ...tests], acceptanceItems: ['bounds'] };
  writeTaskState(root, task);
  recordDelivery(root, task.taskId, 'map', process.env.SC_SESSION_ID || 'author', [
    { item: 'bounds', files, tests, entry: 'allowed(n)', expected: 'accept one and above' },
  ]);
  const status = () => productStatus(root, task.taskId, computeTargetFingerprint(root)).stages.localVerification;
  const normal = verify({ command: `node --test ${tests.join(' ')}`, antiGaming: true });
  assert.equal(normal.ok, true, normal.text);
  assert.equal(status(), 'pass');
  const replay = (options, deps) => verify({ regression: 'limit.mjs', antiGaming: true, ...options }, deps);
  return { ...env, task, normal: receipt(), status, replay };
}

test('anti-gaming regression of A keeps the real A+B run intact and records only A in the replay', t => {
  const { root, cli, normal, status, receipt } = mappedTests(t);
  const result = cli('craft-verify', '--task-id', 'behavior', '--cmd', command, '--regression', 'limit.mjs', '--anti-gaming');
  assert.equal(result.code, 0, result.error || result.report.text);
  assert.equal(result.report.regression.status, 'pass');
  assert.equal(status(), 'pass');
  assert.deepEqual(receipt(), normal);
  const replay = readTaskEvidence(root, 'regression', { taskId: 'behavior' });
  assert.deepEqual(replay.regression, result.report.regression);
  assert.deepEqual(replay.commands, [command]);
  assert.deepEqual(replay.nodeExecution, []);
  assert.deepEqual(replay.executed.map(run => run.command), [command]);
});

function separateSource({ write }, files) {
  files.push('upper.mjs');
  write('upper.mjs', 'export function upper(n) { return n <= 2; }');
  write('test-upper.mjs', imports.replace('./limit.mjs', './upper.mjs').replace('allowed', 'upper') +
    `test('upper', () => assert.equal(upper(2), true));`);
}

test('anti-gaming regression keeps B coverage separate when A and B exercise different sources', t => {
  const { normal, receipt, status, replay } = mappedTests(t, separateSource);
  const result = replay();
  assert.equal(result.ok, true, result.text);
  assert.equal(result.checks.behavior, 'unverified');
  assert.deepEqual(result.quality.missing, ['upper.mjs']);
  assert.deepEqual(receipt(), normal);
  assert.equal(status(), 'pass');
});

function bothSources(env, files) {
  separateSource(env, files);
  env.write('test-upper.mjs', imports + `import { upper } from './upper.mjs';
    test('bounds', () => { assert.equal(upper(2), true); assert.equal(allowed(2), true); });`);
}

for (const [lost, setup] of [['shared source link'], ['separate source link', separateSource],
  ['only link to upper', bothSources], ['worker source', bothSources]]) {
  test(`anti-gaming regression rejects A when B loses its ${lost}`, t => {
    const { root, normal, replay, receipt, status } = mappedTests(t, setup);
    const file = setup ? 'upper.mjs' : 'limit.mjs';
    const sibling = 'test-upper.mjs';
    const link = normal.behaviorLinks.find(row => row.test === sibling && row.file === file);
    assert.ok(link);
    if (lost === 'worker source') normal.nodeExecution[0].workers.find(worker => worker.test === sibling).files = ['limit.mjs'];
    else normal.behaviorLinks = normal.behaviorLinks.filter(row => row !== link);
    recordTaskEvidence(root, 'verify', normal, { taskId: 'behavior' });
    const result = replay();
    assert.equal(result.regression.status, 'pass');
    assert.equal(result.exitCode, 2);
    assert.equal(result.reason, 'regression_without_matching_verification');
    assert.equal(receipt().status, 'unverified');
    assert.equal(status(), 'unverified');
  });
}

test('anti-gaming regression allows an additional worker that never loaded a changed source', t => {
  const { normal, receipt, replay } = mappedTests(t, ({ write }) => {
    write('test-upper.mjs', `import assert from 'node:assert/strict'; import { basename } from 'node:path';
      assert.equal(basename('lib/name'), 'name');`);
  });
  assert.deepEqual(normal.behaviorLinks.map(link => link.test), ['test-limit.mjs']);
  assert.equal(replay().ok, true);
  assert.deepEqual(receipt(), normal);
});

test('anti-gaming regression rejects an unexecuted sibling on the same diff', t => {
  const { replay, receipt, status } = mappedTests(t, ({ write }) => {
    write('test-other.mjs', imports + `test('other', () => assert.strictEqual(allowed(1), true));`);
  });
  const result = replay({ command: 'node --test test-other.mjs' });
  assert.equal(result.regression.status, 'pass');
  assert.equal(receipt().status, 'unverified');
  assert.equal(status(), 'unverified');
});

test('anti-gaming regression cannot substitute a successful isolated mutation for a measured worker', t => {
  const { verify, receipt } = fixture(t);
  const mutation = verify({ mutate: 'limit.mjs', antiGaming: true, maxMutants: 1 });
  assert.equal(mutation.ok, true, mutation.text);
  assert.deepEqual(mutation.nodeExecution, []);
  const replay = verify({ regression: 'limit.mjs', antiGaming: true });
  assert.equal(replay.regression.status, 'pass');
  assert.equal(receipt().status, 'unverified');
});

test('anti-gaming regression checks the original A+B test contents even outside the Git diff', t => {
  const { root, replay, normal, write, status } = mappedTests(t, ({ write }) => write('.gitignore', 'test-upper.mjs\n'));
  write('test-upper.mjs', imports + `test('above', () => assert.equal(allowed(3), true));`);
  assert.equal(computeTargetFingerprint(root).digest, normal.diffHash);
  assert.equal(replay().regression.status, 'pass');
  assert.equal(status(), 'unverified');
});

test('anti-gaming regression failure blocks A+B even after a later green replay', t => {
  const { root, replay, receipt, status } = mappedTests(t);
  const missed = replay({ command: 'node --test test-upper.mjs' });
  assert.equal(missed.exitCode, 1);
  assert.equal(receipt().regression.previous, 'passed');
  assert.equal(readTaskEvidence(root, 'regression', { taskId: 'behavior' }).status, 'fail');
  assert.equal(status(), 'unverified');
  assert.equal(replay().regression.status, 'pass');
  assert.equal(receipt().status, 'fail');
  assert.equal(status(), 'unverified');
  assert.equal(metrics(root)[0].passed, 0);
});

test('anti-gaming regression cannot promote a different task or plan to a normal run', t => {
  const { root, task, replay, normal, receipt } = mappedTests(t);
  writeTaskState(root, { ...task, taskId: 'another' });
  assert.equal(replay({ taskId: 'another' }).regression.status, 'pass');
  assert.notEqual(readTaskEvidence(root, 'verify', { taskId: 'another' })?.status, 'pass');
  assert.deepEqual(receipt(), normal);
  writeTaskState(root, { ...task, planSummary: 'replanned' });
  assert.equal(replay().regression.status, 'pass');
  assert.notEqual(receipt()?.status, 'pass');
});

test('anti-gaming regression cannot credit a plan changed during the replay', t => {
  const { root, task, replay, receipt } = mappedTests(t);
  const result = replay({}, { beforePersist() { writeTaskState(root, { ...task, planSummary: 'replanned' }); } });
  assert.equal(result.regression.status, 'pass');
  assert.equal(result.status, 'unverified');
  assert.notEqual(receipt()?.status, 'pass');
  assert.notEqual(readTaskEvidence(root, 'regression', { taskId: task.taskId })?.status, 'pass');
});

test('anti-gaming regression rejects a different scope even with the same files staged', t => {
  const { git, verify, receipt } = fixture(t);
  git('add', 'limit.mjs', 'test-limit.mjs');
  assert.equal(verify({ antiGaming: true }).checks.behavior, 'pass');
  const result = verify({ antiGaming: true, regression: 'limit.mjs', scope: 'staged' });
  assert.equal(result.regression.status, 'pass');
  assert.equal(receipt().status, 'unverified');
});

test('anti-gaming regression cannot reuse A+B after diff drift', t => {
  const { replay, write, receipt, status } = mappedTests(t);
  write('test-upper.mjs', imports + `test('above', () => assert.equal(allowed(3), true));`);
  assert.equal(replay().regression.status, 'pass');
  assert.notEqual(receipt()?.status, 'pass');
  assert.equal(status(), 'unverified');
});

test('selective mutations report kills and survivors; runtime errors do not kill a mutant', t => {
  const { source, write, cli } = fixture(t);
  const mutate = () => cli('mutation-gate', '--cmd', command, '--mutate', 'limit.mjs', '--max-mutants', '1');
  const killed = mutate();
  assert.equal(killed.code, 0, killed.error);
  assert.equal(killed.report.mutants[0].status, 'killed');
  assert.equal(killed.report.total, 1);
  assert.equal(fs.readFileSync(source, 'utf8'), correct);
  write('test-limit.mjs', imports + `assert.equal(allowed(2), true);`);
  const survived = mutate();
  assert.equal(survived.code, 1, survived.error);
  assert.equal(survived.report.mutants[0].status, 'survived');
  write('test-limit.mjs', imports + `if (!allowed(1)) throw Error('environment error'); assert.equal(allowed(1), true);`);
  const invalid = mutate();
  assert.notEqual(invalid.code, 0);
  assert.equal(invalid.report.mutants[0].status, 'unverified');
  assert.equal(invalid.report.detected, 0);
});

test('no implicit execution, path aliases, shell syntax, links, or writes outside the isolated test', t => {
  const { root, write, file, cli } = fixture(t);
  const marker = path.join(root, 'executed');
  write('test-limit.mjs', imports + `import fs from 'node:fs'; fs.writeFileSync(${JSON.stringify(marker)}, 'bad'); ` + regression);
  write('package.json', JSON.stringify({ scripts: { test: command } }));
  const link = path.join(root, 'link');
  fs.symlinkSync(root, link, 'junction');
  for (const args of [[], ['--cmd', command + ' && node --version'], ['--cmd', `node --test ${file}`],
    ['--cmd', 'node --test a/../test-limit.mjs'], ['--cmd', 'node --test link/test-limit.mjs'],
    ['--cmd', command, '--max-mutants', '99'], ['--cmd', command]]) {
    const result = cli('mutation-gate', '--mutate', 'limit.mjs', ...args);
    assert.notEqual(result.code, 0);
    assert.equal(fs.existsSync(marker), false);
  }
  for (const args of [['--trust-commands'], ['--cmd', command + ' && node --version'], ['--cmd', command]]) {
    assert.notEqual(cli('craft-verify', '--mutate', 'limit.mjs', ...args).code, 0);
    assert.equal(fs.existsSync(marker), false);
  }
});

test('external gates validate status, reject inflated scores, and cannot upgrade missing behavior', t => {
  const { write, cli } = fixture(t);
  const report = data => write('mutants.json', JSON.stringify(data));
  const stryker = (...statuses) => ({ mutationScore: 100, files: { 'limit.mjs': { mutants: statuses.map(status => ({ status, location: { start: { line: 1 } } })) } } });
  const check = file => cli('mutation-gate', '--report', file);
  assert.equal(check(report({ mutationScore: 101 })).code, 2);
  assert.equal(check(report(stryker('Killed', 'Survived'))).report.score, 50);
  assert.notEqual(check(report(stryker('CompileError', 'Timeout'))).code, 0);
  assert.notEqual(check(write('pit.xml', '<mutations><mutation detected="true" status="TIMED_OUT"/></mutations>')).code, 0);
  const file = report(stryker('Killed'));
  const verify = () => cli('craft-verify', '--cmd', command, '--mutation-report', file);
  assert.equal(verify().report.mutation.status, 'pass');
  write('test-limit.mjs', imports + `assert.ok(process.cwd());`);
  assert.notEqual(verify().report.checks.behavior, 'pass');
});

test('the isolated observer attributes only native assertion errors from the selected file, not throw strings or setup', async () => {
  const binding = { ...assert, strict: { ...assert } };
  function* events() {
    binding.strict.equal(2, 2);
    yield { type: 'test:pass', data: { name: 'pass' } };
    for (const [name, invoke] of [
      ['direct', () => binding.equal(1, 0)],
      ['nested', () => binding.strict.deepEqual(['x'], [])],
      ['environment', () => { throw Object.assign(Error('ERR_ASSERTION'), { code: 'ERR_ASSERTION' }); }],
    ]) {
      try { invoke(); }
      catch (cause) {
        yield { type: 'test:fail', data: { name, details: { error: name === 'direct' ? cause : { cause } } } };
      }
    }
    yield { type: 'test:summary', data: { file: 'other' } };
    yield { type: 'test:summary', data: { success: false } };
  }
  const observed = await observeAssertions(import.meta.filename, binding, events, () => {});
  assert.deepEqual(observed.cases, ['pass', 'direct', 'nested', 'environment']);
  assert.equal(observed.calls[0].method, 'equal');
  assert.deepEqual(observed.failed.map(f => f?.method), ['equal', 'deepEqual', undefined]);
  assert.deepEqual(observed.summary, { success: false });
  const external = await observeAssertions('other.mjs', binding, events, () => {});
  assert.deepEqual(external.calls, []);
  assert.deepEqual(external.failed, [undefined, undefined, undefined]);
});

test('literal aliases, fake imports, shadowing, mock substitutions and computed comparisons are not source links', t => {
  const { root, file, write } = fixture(t);
  const links = body => linkedAssertions('test-limit.mjs', body, ['limit.mjs']);
  for (const code of [
    `"import assert from 'node:assert';"; import {allowed} from './limit.mjs'; assert.ok(allowed(1))`,
    `// import {allowed} from './limit.mjs';\nimport assert from 'node:assert'; assert.ok(allowed(1))`,
    imports + 'function fake(allowed) { assert.ok(allowed(1)); }',
    imports + 'const fake = assert => assert.ok(allowed(1));',
    imports + 'function fake() { const allowed = () => true; assert.ok(allowed(1)); }',
    imports + 'assert.ok = () => {}; assert.ok(allowed(1));',
    imports + 'let result = allowed(1); result = true; assert.ok(result);',
    imports + 'assert.ok(allowed(1) ? true : true);',
    imports + 'assert.equal(allowed(1), allowed(2));',
    imports + 'const result = allowed(1; assert.ok(result);',
    imports + 'expect(allowed(1)).toBe(true);',
  ]) assert.deepEqual(links(code), [], code);
  const cjs = `const assert = require('node:assert/strict'); const allowed = require('./limit'); assert.ok(allowed(1));`;
  assert.equal(links(cjs)[0].file, 'limit.mjs');
  assert.equal(links(imports + 'assert.equal(true, allowed(1));')[0].method, 'equal');
  assert.equal(links(imports + 'assert.throws(() => allowed(0));')[0].method, 'throws');
  for (const bad of ['../limit.mjs', 'a/./x', 'x//a', '/outside', 'C:/outside', '.git/index', 'z:stream', 'COM1', 'x.']) {
    assert.throws(() => projectFile(root, bad), /unsafe/u);
  }
  write('test-limit.mjs', 'assert.ok('.repeat(50));
  assert.deepEqual(assertionOffsets(file), []);
  write('test-limit.mjs', 'assert.ok(x);'.repeat(2050));
  assert.deepEqual(assertionOffsets(file), []);
});

test('scan limits, policy switches, unchanged bypasses and CLI input forms are explicit', t => {
  const { root, write, cli } = fixture(t);
  const files = ['test-limit.mjs', 'limit.mjs', 'test_demo.py', 'gone.js', 'note.md'];
  write('test_demo.py', 'assert True\n');
  write('test-limit.mjs', `test.skip('x', f);\n${regression}\n${regression}\nsetTimeout(1));\ntest(`);
  write('limit.mjs', 'if (isTest) return 1;\nif (x) return 2;');
  const disabled = scanQuality(root, files, { detectRedundantTests: false, protectProductionCode: false });
  assert.deepEqual(disabled.findings.map(f => f.rule), ['disabled-test', 'sleep-in-test', 'vacuous-assertion']);
  const changed = scanQuality(root, files, {}, new Map([['limit.mjs', new Set([2])]]));
  assert.equal(changed.findings.filter(row => row.rule === 'duplicate-test').length, 1);
  assert.equal(changed.findings.some(row => row.rule === 'production-test-branch'), false);
  const diff = write('tests.patch', '+++ b/test_demo.py\n');
  assert.equal(cli('test-quality-check', '--diff', diff).report.findings[0].rule, 'vacuous-assertion');
  assert.equal(cli('test-quality-check', '--files', ',').code, 2);
  assert.equal(cli('test-quality-check', '--base', 'HEAD', '--strict').code, 1);
  assert.equal(cli('test-quality-check').code, 2); // this fixture has no HEAD~1
  fs.truncateSync(path.join(root, 'test-limit.mjs'), 1024 * 1024 + 1);
  assert.deepEqual(scanQuality(root, files).incomplete, ['test-limit.mjs']);
  const text = (name, ...args) => spawnSync(process.execPath, [path.join(import.meta.dirname, name + '.mjs'), ...args], { cwd: root, encoding: 'utf8' });
  for (const name of ['test-quality-check', 'mutation-gate']) assert.match(text(name, '--help').stdout, /--root/);
  assert.match(text('test-quality-check', '--files', 'limit.mjs').stdout, /WARN/);
  assert.match(text('test-quality-check', '--files', 'limit.mjs', '--strict').stdout, /FAIL/);
  assert.match(text('test-quality-check', '--files', 'gone.js').stdout, /PASS/);
  assert.match(text('mutation-gate', '--report', write('score.json', '{"mutationScore":80}')).stdout, /PASS/);
  write('test-limit.mjs', imports + regression);
  write('limit.mjs', correct);
  assert.match(text('mutation-gate', '--regression', 'limit.mjs', '--cmd', command).stdout, /PASS/);
});

test('PIT and Stryker reports keep the ratchet and only score selected, fresh changed lines', t => {
  const { root, write } = fixture(t);
  const pit = (status, detected) => `<mutation status="${status}" detected="${detected}"><sourceFile>limit.mjs</sourceFile><lineNumber>1</lineNumber></mutation>`;
  assert.equal(parsePit(`<mutations>${pit('KILLED', true)}${pit('SURVIVED', false)}${pit('RUN_ERROR', false)}</mutations>`).unverified, 1);
  assert.equal(parsePit('<mutations><mutation detected="true"/><mutation detected="false"/></mutations>').score, 50);
  for (const xml of ['<mutations/>', '<mutation status="KILLED">', '<!DOCTYPE bad>']) assert.throws(() => parsePit(xml));
  assert.throws(() => parseStryker('{}'));
  assert.throws(() => parseStryker('{"files":{}}'));
  const summary = write('score.json', '{"metrics":{"mutationScore":90}}');
  const baseline = path.join(root, 'floor.json');
  assert.equal(mutationReport(root, summary, { baseline, update: true }).updated, true);
  write('score.json', '{"mutationScore":89.999}');
  assert.equal(mutationReport(root, summary, { baseline }).below_baseline, true);
  write('floor.json', 'not valid');
  assert.throws(() => mutationReport(root, summary, { baseline }), /baseline/);
  const match = { targets: ['limit.mjs'], lines: new Map([['limit.mjs', new Set([1])]]) };
  assert.equal(mutationReport(root, summary, match).reason, 'missing_mutation_targets');
  assert.equal(mutationReport(root, summary, { targets: [] }).status, 'unverified');
  const detailed = write('pit.xml', `<mutations>${pit('KILLED', true)}</mutations>`);
  assert.equal(mutationReport(root, detailed, match).status, 'pass');
  const outside = { ...match, lines: new Map([['limit.mjs', new Set([2])]]) };
  assert.equal(mutationReport(root, detailed, outside).status, 'unverified');
  fs.utimesSync(detailed, 1, 1);
  assert.equal(mutationReport(root, detailed, match).reason, 'stale_mutation_report');
  const mixed = write('pit.xml', `<mutations>${pit('SURVIVED', false)}${pit('KILLED', true).replace('limit.mjs', 'other.mjs').repeat(10)}</mutations>`);
  assert.equal(mutationReport(root, mixed, match).status, 'fail');
});

test('bounded execution does not count syntax failures, unrelated exceptions, timeouts, changed test identities or missing assertions', t => {
  const { root, write, verify } = fixture(t, 'export function allowed( { syntax error\n');
  const run = options => runSelective({ root, command, mutate: 'limit.mjs', ...options });
  assert.equal(verify({ regression: 'limit.mjs' }).regression.status, 'unverified');
  const deadline = runSelective({ root, command, regression: 'limit.mjs', timeoutMs: 1 });
  assert.equal(deadline.current, 'timeout');
  assert.equal(deadline.status, 'unverified');
  assert.throws(() => run({ lines: new Set([99]) }), /mutation points/);
  assert.throws(() => run({ timeoutMs: 0 }), /timeout/);
  assert.throws(() => run({ maxMutants: -1 }), /max-mutants/);
  write('test-limit.mjs', imports + `while(true) {} ${regression}`);
  assert.equal(run({ timeoutMs: 250 }).current, 'timeout');
  write('test-limit.mjs', imports + `test('skipped', { skip: true }, () => assert.equal(allowed(1), true));`);
  assert.equal(run().current, 'incomplete');
  write('test-limit.mjs', imports + `process.exit(8); ${regression}`);
  assert.equal(run().current, 'runner_error');
  write('test-limit.mjs', imports + `console.log('not a report'); ${regression}`);
  assert.equal(run().current, 'runner_error');
  write('test-limit.mjs', imports + `test(allowed(1) ? 'a' : 'b', () => assert.equal(allowed(1),true));`);
  assert.equal(run().mutants[0].status, 'unverified');
  write('test-limit.mjs', imports + `assert.equal(allowed(2), true); if (!allowed(1)) assert.equal(process.platform, 'not-a-platform');`);
  assert.equal(run().mutants[0].status, 'unverified');
  write('test-limit.mjs', imports + `assert.equal(allowed(1),false);`);
  assert.equal(verify({ mutate: 'limit.mjs' }).checks.tests, 'fail');
  write('test-limit.mjs', imports + 'assert.equal(process.version, "x");');
  assert.throws(() => run(), /associated assertion/);
});

test('mutation policy selects only relevant paths, is not authorization, and cannot silently lower a mandatory gate', t => {
  const { verify, receipt, write, root } = fixture(t);
  const policy = (mutationTesting, risk) => write('.super-code/policy.json', JSON.stringify({ testStrategy: { mutationTesting }, coverage: { risk } }));
  policy('high-risk', 'high');
  assert.equal(verify().mutation.reason, 'no_authorized_mutation');
  assert.deepEqual(receipt().quality.selected, ['limit.mjs']);
  policy('off');
  assert.equal(verify().mutation, undefined);
  assert.equal(verify({ mutate: 'limit.mjs' }).exitCode, 2);
  policy('always');
  assert.equal(verify().status, 'unverified');
  const selected = verify({ mutate: 'limit.mjs', maxMutants: 1 });
  assert.equal(selected.checks.behavior, 'pass', selected.text);
  assert.equal(receipt().mutation.detected, 1);
  write('test-limit.mjs', imports + 'assert.equal(allowed(2), true);');
  assert.equal(verify({ mutate: 'limit.mjs' }).checks.behavior, 'fail');
  const args = parseVerifyArgs(['--root', root, '--mutate', 'limit.mjs', '--max-mutants', '2']);
  assert.equal(args.maxMutants, 2);
  for (const bad of [['--mutate'], ['--max-mutants', '0']]) assert.throws(() => parseVerifyArgs(bad));
  assert.equal(verify({ maxMutants: 1 }).exitCode, 2);
  assert.equal(verify({ mutate: 'absent.mjs' }).exitCode, 2);
  assert.equal(verify({ mutationReport: 'absent.json' }).exitCode, 2);
  assert.equal(verify({ command: 'node --version', mutationReport: 'absent.json' }).exitCode, 2);
  policy('invalid');
  assert.equal(verify().exitCode, 2);
});

test('unchanged export, staged drift and failed coverage cannot grant behavior or duplicate the repair charge', t => {
  const stable = 'export const active = true;\n';
  const { root, verify, receipt, write, git } = fixture(t, stable);
  write('limit.mjs', stable + 'export function allowed(n) {\n  return n >= 1;\n}\n');
  write('test-limit.mjs', `import assert from 'node:assert';import {active} from './limit.mjs';assert.equal(active,true);`);
  assert.equal(verify({ ctxUseId: 'no-credit' }).checks.behavior, 'unverified');
  assert.equal(receipt().ctxUseId, undefined);
  assert.deepEqual(receipt().testCommands, []);
  write('test-limit.mjs', imports + regression);
  git('add', 'limit.mjs', 'test-limit.mjs');
  assert.equal(verify({ scope: 'staged' }).checks.behavior, 'pass');
  write('limit.mjs', correct);
  assert.equal(verify({ scope: 'staged' }).checks.behavior, 'unverified');
  const failure = verify({ coverage: 'bad' }, { coverageGate: () => ({ exitCode: 1, report: { status: 'fail' } }) });
  assert.equal(failure.exitCode, 1);
  assert.equal(receipt().coverageFailure, true);
  assert.equal(verify({ base: 'missing-revision' }).exitCode, 2);
  git('add', 'limit.mjs');
  git('-c', 'user.name=test', '-c', 'user.email=test@local', 'commit', '-qm', 'fix');
  assert.equal(verify({ scope: 'commit', base: 'HEAD~1' }).checks.behavior, 'pass');
  assert.equal(verify({ scope: 'commit', base: 'absent' }).checks.behavior, 'unverified');
  write('limit.mjs', 'export function allowed(n) { return n >= 1 && n < 100; }\n');
  git('add', 'limit.mjs');
  const summaryOnly = verify({ command: 'pytest test_limit.py' }, { exec: () => ({ exitCode: 0, durationMs: 2, stdout: '1 passed' }) });
  assert.equal(summaryOnly.checks.behavior, 'unverified');
  assert.equal(verify({ base: 'HEAD~0' }).checks.behavior, 'pass');
  for (const scope of ['workspace', 'staged']) {
    let invoked = false;
    const mismatched = verify({ scope, base: 'HEAD~1', coverage: 'cov.info' }, { coverageGate: options => {
      invoked = true;
      assert.ok(Object.hasOwn(options, 'verifyReceipt'));
      assert.equal(options.verifyReceipt, undefined);
      return { exitCode: 0 };
    } });
    assert.equal(invoked, true);
    assert.equal(mismatched.checks.behavior, 'unverified');
    assert.equal(receipt().checks.behavior, 'unverified');
    assert.deepEqual(receipt().testCommands, []);
  }
});

test('a deleted-only hunk or truncated link budget cannot certify a behavior', t => {
  const { root, write } = fixture(t);
  function collect(cmd, lines) {
    return collectAssertions(cmd, root, directory => {
      execFileSync(process.execPath, cmd.split(' ').slice(1), { cwd: root,
        env: { ...process.env, NODE_TEST_CONTEXT: undefined, NODE_V8_COVERAGE: directory } });
      return { exitCode: 0 };
    }, new Map([['limit.mjs', lines]]));
  }
  assert.deepEqual(collect(command, new Set()).behaviorLinks, []);
  for (const name of ['test-limit.mjs', 'test-second.mjs']) write(name, imports + 'assert.equal(allowed(1),true);'.repeat(1025));
  const over = collect(command + ' test-second.mjs', new Set([1]));
  assert.equal(over.nodeExecution.truncated, true);
  assert.deepEqual(over.behaviorLinks, []);
});
