import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import './fixtures/isolated-state.mjs';
import { parseVerifyArgs, runVerify } from './craft-verify.mjs';
import { evaluateDiffCoverage, executableChanges, mergeCoverageMaps, parseLcov, parseCoveragePyJson, parseCobertura, parseJacoco, runCoverageGate } from './craft-coverage.mjs';
import { refineCommandsIncrementally } from './lib/incremental-verify.mjs';
import { coverageForPath, projectPolicy } from './lib/project-policy.mjs';
import { checkReceiptFreshness, evaluateDeliveryEvidence, readTaskEvidence, recordTaskEvidence, getTaskDir } from './lib/task-state.mjs';

function fixture(t) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'proof-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 }));
  function write(file, text) {
    const target = path.join(root, file);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, text);
    return target;
  }
  const git = (...args) => execFileSync('git', args, { cwd: root });
  git('init', '-q');
  write('package.json', JSON.stringify({ scripts: { test: 'node --test' } }));
  git('add', 'package.json');
  git('-c', 'user.name=fixture', '-c', 'user.email=test@local', 'commit', '-qm', 'fixture');
  const cli = (name, ...args) => spawnSync(process.execPath, [path.join(import.meta.dirname, `${name}.mjs`), ...args, '--json'], { cwd: root, encoding: 'utf8' });
  return { root, write, cli, git };
}

test('only the failed command and case can settle a pending test failure', t => {
  const { root, write, cli } = fixture(t);
  const taskId = 'retest';
  const verify = (cmd, ...flags) => {
    const result = cli('craft-verify', '--task-id', taskId, '--mode', 'test', '--anti-gaming', '--cmd', cmd, ...flags);
    const receipt = readTaskEvidence(root, 'verify', { taskId });
    assert.equal(result.status, receipt.exitCode, result.stderr + result.stdout);
    return receipt;
  };
  const check = (file, name, input) => write(file, `const test = require('node:test');
    const assert = require('node:assert/strict'); const twice = require('./twice.js');
    test('${name}', () => { assert.equal(twice(${input}), ${input * 2}); });`);
  const a = 'node --test a.test.js';
  const b = 'node --test b.test.js';
  write('twice.js', 'module.exports = x => x + 1;');
  check('a.test.js', 'two', 2);
  check('b.test.js', 'one', 1);
  assert.equal(verify(a).checks.tests, 'fail');
  const unrelated = verify(b);
  assert.equal(unrelated.checks.behavior, 'pass');
  assert.equal(unrelated.recoveredFromFailure, false);
  check('a.test.js', 'one', 1);
  assert.equal(verify(a).recoveredFromFailure, false);
  check('a.test.js', 'two', 1); // Same label, different assertion and input.
  assert.equal(verify(a).recoveredFromFailure, false);
  check('a.test.js', 'two', 2);
  write('twice.js', 'module.exports = x => x * 2;');
  const repaired = verify(a);
  assert.equal(repaired.checks.behavior, 'pass');
  assert.equal(repaired.recoveredFromFailure, true);
  assert.equal(verify(a).recoveredFromFailure, false);
});

test('the second syntax error fails; clean fallback cannot prove tests or delivery', t => {
  const { root, write, cli } = fixture(t);
  write('a.js', 'const ok = true;');
  write('b.mjs', 'const broken = ;');
  const verify = () => cli('craft-verify', '--trust-commands', '--mode', 'test');
  const failed = verify();
  assert.equal(failed.status, 1, failed.stderr + failed.stdout);
  assert.match(failed.stdout, /b\.mjs/);
  write('b.mjs', 'export default 1;');
  const checked = verify();
  assert.equal(checked.status, 2, checked.stderr + checked.stdout);
  const proof = readTaskEvidence(root, 'verify');
  assert.deepEqual(proof.commands, ['node --check a.js', 'node --check b.mjs']);
  assert.equal(proof.status, 'unverified');
  assert.equal(proof.checks.syntax, 'pass');
  assert.equal(proof.checks.tests, 'unverified');
  assert.equal(evaluateDeliveryEvidence(root).checks.verify.status, 'unverified');
});

test('dependency and observed candidates outrank names; sample checks an omitted failing test', t => {
  const { root, write } = fixture(t);
  write('calc.js', 'module.exports = 42;');
  write('a.test.js', "require('./calc.js');");
  write('b.test.js', 'void 0;');
  write('calc.test.js', 'void 0;');
  write('c.test.js', 'throw Error("omitted");');
  const history = [{ workers: [{ test: 'b.test.js', files: ['calc.js'] }] }];
  const options = { changedFiles: ['calc.js'], history };
  const plan = refineCommandsIncrementally(root, ['node --test'], options);
  assert.deepEqual(plan.selection.selected.map(r => [r.test, r.reason]), [['a.test.js', 'dependency'], ['b.test.js', 'observed'], ['calc.test.js', 'name']]);
  assert.equal(plan.commands[0].split(' ').includes('c.test.js'), false);
  assert.throws(() => parseVerifyArgs(['--sample', '0']));
  recordTaskEvidence(root, 'verify', { nodeExecution: history });
  const result = runVerify(parseVerifyArgs(['--root', root, '--mode', 'test', '--trust-commands', '--sample', '1']), options);
  assert.equal(result.exitCode, 1, result.text);
  assert.deepEqual(readTaskEvidence(root, 'verify').selection.selected.at(-1), { test: 'c.test.js', reason: 'sample' });
});

test('opt-in plan binds path tiers and CI floors; a critical miss cannot be diluted', t => {
  const { root, write, cli } = fixture(t);
  for (const [coverageRisk, lineThreshold, branchThreshold] of [['critical',100,100], ['high',95,90], ['normal',90,85], ['low',85,75]]) {
    const config = projectPolicy(root, { coverageRisk });
    assert.deepEqual(config.thresholds, { lineThreshold, branchThreshold });
    assert.deepEqual(projectPolicy(root, {}, config), config);
  }
  assert.throws(() => projectPolicy(root, { coverageRisk: 'other' }));
  assert.equal(cli('init-policy', '--dry-run', '--coverage-risk', 'high').status, 0);
  write('.super-code/policy.json', JSON.stringify({ coverage: { paths: { 'auth/**': 'critical', '**/*.js': 'low' } }, ci: { coverage: { branchThreshold: 88 } } }));
  const res = cli('classify', '--gate', 'plan', '--coverage-risk', 'low', '--task-id', 'risk', '--files', 'auth/pay.js,other.js');
  assert.equal(res.status, 0, res.stdout + res.stderr);
  const plan = JSON.parse(res.stdout);
  assert.deepEqual(plan.coveragePlan.map(p => p.thresholds.branchThreshold), [100,88]);
  assert.equal(plan.coveragePlan[1].sources.branchThreshold, 'ci.coverage');
  write('auth/pay.js', 'module.exports = 1;');
  write('other.js', 'void 0;\n'.repeat(10));
  const other = Array.from({ length: 10 }, (_, i) => `DA:${i+1},1`).join('\n');
  const gate = hits => {
    const coverage = write('.craft/cov.info', `SF:auth/pay.js\nDA:1,${hits}\nBRF:0\nend_of_record\nSF:other.js\n${other}\nBRF:0\nend_of_record`);
    return runCoverageGate({ root, taskId: 'risk', coverage, lineThreshold: 0 }).report;
  };
  const miss = gate(0);
  assert.equal(miss.status, 'fail');
  assert.equal(miss.groups.find(g => g.risk === 'critical').lines.covered, 0);
  assert.equal(miss.lines.total, 11);
  assert.equal(gate(1).ok, true);
  assert.equal(evaluateDeliveryEvidence(root).checks.coverage.status, 'pass');
});

test('unittest requires a positive completed run without skips and never claims behavior evidence', t => {
  const { root, write } = fixture(t);
  const command = `${process.platform === 'win32' ? 'python' : 'python3'} -X utf8 -m unittest`;
  const verify = () => runVerify({ root, command, mode: 'test', ctxUseId: 'adoption' });
  write('.gitignore', '__pycache__/\n');
  const suite = 'import unittest\nclass Arithmetic(unittest.TestCase):\n    def test_double(self):\n        self.assertEqual(2 * 2, 4)\n';
  write('test_double.py', suite);
  const success = verify();
  assert.equal(success.exitCode, 0, success.text);
  assert.equal(success.executed[0].kind, 'tests');
  assert.equal(success.checks.tests, 'pass');
  assert.match(success.text, /1 passed/);
  assert.equal(success.checks.behavior, 'unverified');
  assert.equal(readTaskEvidence(root, 'verify').ctxUseId, undefined);
  for (const contents of ['', suite + '    @unittest.skip("pending")\n    def test_more(self): pass\n']) {
    write('test_double.py', contents);
    const incomplete = verify();
    assert.equal(incomplete.exitCode, 2, incomplete.text);
    assert.equal(incomplete.checks.tests, 'unverified');
    assert.equal(incomplete.reason, 'missing_test_results');
  }
  const run = (command, stderr) => runVerify({ root, command, mode: 'test' }, {
    exec: () => ({ exitCode: 0, durationMs: 1, stdout: '42 passed', stderr }),
  });
  assert.equal(run('python -X utf8 -m unittest', 'Ran 0 tests in 0.000s\n\nOK').checks.tests, 'unverified');
  assert.equal(run('python -m unittest discover', 'Ran 2 tests in 0.1s\r\n\r\nOK\r\n').checks.tests, 'pass');
  assert.equal(run('python3 -m unittest', 'Ran 1 test in 0.1s').checks.tests, 'unverified');
  assert.equal(run('python -m unittest_mock', 'Ran 1 test in 0.1s\nOK').executed[0].kind, 'command');
});

test('no empty runner result or sampled compile is mistaken for verified tests', t => {
  const { root, write, cli } = fixture(t);
  assert.equal(cli('init-policy', '--coverage-risk', 'bad').status, 2);
  assert.equal(cli('classify', '--coverage-risk', 'bad').status, 2);
  assert.equal(cli('craft-coverage', '--coverage', 'none', '--coverage-risk', 'bad').status, 2);
  write('.craft/sample.info', 'SF:example.js\nDA:1,1\nBRF:0\nend_of_record');
  const gate = cli('craft-coverage', '--coverage', '.craft/sample.info', '--coverage-risk', 'normal');
  assert.equal(gate.status, 0, gate.stderr + gate.stdout);
  assert.equal(JSON.parse(gate.stdout).lineThreshold, 90);
  for (const [cmd, file, expected] of [['pytest', 'x.py', 'python3 -m py_compile x.py'], ['go test ./...', 'foo.go', 'go vet .'],
    ['gradle test', 'Calc.java', 'gradle testClasses'], ['node --test', 'App.tsx', 'npx tsc --noEmit']]) {
    write('tsconfig.json', '{}');
    const plan = refineCommandsIncrementally(root, [cmd], { changedFiles: [file] });
    assert.deepEqual(plan.commands, [expected]);
    assert.equal(plan.noMappedTests, true);
  }
  const empty = runVerify({ root, mode: 'test', command: 'node --test' }, { exec: () => ({ exitCode: 0, stdout: '# pass 0', durationMs: 10 }) });
  assert.equal(empty.reason, 'missing_test_results');
  assert.equal(empty.checks.tests, 'unverified');
  const badPolicy = input => {
    write('.super-code/policy.json', JSON.stringify({ coverage: { paths: input } }));
    assert.throws(() => projectPolicy(root));
  };
  for (const input of [[], null, { '../x': 'low' }, { 'src/**': 'bad' }]) badPolicy(input);
});

test('risk changes after plan approval trigger reapproval, stricter explicit floors survive', t => {
  const { root, write, cli } = fixture(t);
  const plan = risk => JSON.parse(cli('classify', '--gate', 'plan', '--task-id', 'pay', '--files', 'payment.js', '--coverage-risk', risk).stdout);
  assert.equal(plan('critical').action, 'IMPLEMENT');
  assert.equal(plan('low').action, 'WAIT_PLAN');
  const legacy = [...['classify', '--gate', 'plan', '--task-id', 'legacy', '--files', 'app.js']];
  assert.equal(JSON.parse(cli(...legacy).stdout).action, 'IMPLEMENT');
  const file = path.join(getTaskDir(root, 'legacy'), 'state.json');
  const state = JSON.parse(fs.readFileSync(file, 'utf8'));
  delete state.configuration;
  delete state.thresholds;
  fs.writeFileSync(file, JSON.stringify(state));
  assert.equal(JSON.parse(cli(...legacy, '--coverage-risk', 'high').stdout).action, 'WAIT_PLAN');
  assert.equal(coverageForPath(projectPolicy(root), 'x.js').thresholds.lineThreshold, 90);
  write('.super-code/policy.json', JSON.stringify({ coverage: { lineThreshold: 98, paths: { 'src/**': 'normal' } } }));
  const config = projectPolicy(root, { branchThreshold: 93 });
  const matched = coverageForPath(config, 'src/app.js');
  assert.deepEqual(matched.sources, { lineThreshold: '.super-code/policy.json', branchThreshold: 'task' });
  assert.equal(coverageForPath(config, 'app.js').thresholds.lineThreshold, 98);
});

test('selection reports bounded scans, broken history, changed tests and full-suite fallback', t => {
  const { root, write } = fixture(t);
  for (let i = 0; i < 122; i++) write(`case-${i}.test.js`, 'void 0;');
  const select = history => refineCommandsIncrementally(root, ['node --test'], { changedFiles: ['case-1.test.js'], history });
  for (const history of [{}, [{ truncated: true }, { invalid: true }]]) {
    const plan = select(history);
    assert.ok(plan.selection.risks.includes('bounded_scan'));
    assert.equal(plan.selection.selected[0].reason, 'changed');
  }
  assert.equal(refineCommandsIncrementally(root, ['pytest'], { changedFiles: ['src/app.js'] }).reason, 'fallback_full');
  const run = (command, stdout) => runVerify({ root, mode: 'test', command }, { exec: () => ({ exitCode: 0, stdout, durationMs: 1 }) });
  assert.equal(run('node --test', '# pass 1\n# skipped 1').checks.tests, 'unverified');
  run('go vet .', '');
  assert.equal(readTaskEvidence(root, 'verify').checks.compile, 'pass');
});

test('small changes need current task-bound behavior and cannot bypass a hard floor', t => {
  const { root, write, cli } = fixture(t);
  const taskId = 'small';
  const source = 'format.js';
  const policy = (contents) => write('.super-code/policy.json', JSON.stringify(contents));
  const plan = (...args) => {
    const res = cli('classify', '--gate', 'plan', '--task-id', taskId, '--coverage-risk', 'low', '--files', source, ...args);
    assert.equal(res.status, 0, res.stderr + res.stdout);
    return JSON.parse(res.stdout);
  };
  const template = JSON.parse(cli('init-policy', '--dry-run').stdout);
  assert.deepEqual(template.policy.coverage, { lineThreshold: 90, branchThreshold: 85 });
  assert.match(cli('init-policy', '--help').stdout, /default normal, 90% lines \/ 85% branches/u);
  assert.equal(plan().coveragePlan[0].risk, 'low');
  write(source, 'const fmt = s => s ? s.trim() : "";\nmodule.exports = fmt;');
  const info = `SF:${source}\nDA:1,1\nDA:2,0\nBRDA:1,0,0,1\nBRDA:1,0,1,0\nBRF:2\nend_of_record`;
  const coverage = write('.craft/coverage.info', info);
  const gate = () => runCoverageGate({ root, coverage, taskId }).report;
  const first = gate();
  assert.equal(first.status, 'fail');
  assert.equal(first.smallChange.reason, 'missing_behavior');
  const verify = (overrides = {}) => recordTaskEvidence(root, 'verify', { ok: true, status: 'pass', exitCode: 0,
    scope: first.scope, baseSha: first.baseSha, diffHash: first.diffHash, checks: { tests: 'pass', behavior: 'pass' }, ...overrides }, { taskId });
  verify({ diffHash: 'stale' });
  assert.equal(gate().ok, false);
  const receipt = verify();
  const sameRun = verifyReceipt => runCoverageGate({ root, taskId, coverage, verifyReceipt }).report;
  assert.equal(sameRun(undefined).smallChange.applied, false);
  assert.equal(sameRun(receipt).smallChange.applied, true);
  const command = cli('craft-coverage', '--coverage', coverage, '--task-id', taskId);
  assert.equal(command.status, 0, command.stdout + command.stderr);
  const report = JSON.parse(command.stdout);
  assert.equal(report.smallChange.applied, true);
  assert.equal(report.thresholdMet, false);
  assert.deepEqual(report.smallChange.items.map(i => [i.file, i.line, i.branch, i.reason]),
    [[source, 2, undefined, 'verified_low_risk'], [source, 1, '0:1', 'verified_low_risk']]);
  assert.equal(report.lines.covered, 1);
  assert.equal(report.branches.total, 2);
  const delivery = () => evaluateDeliveryEvidence(root).checks;
  assert.equal(delivery().coverage.status, 'pass');
  verify({ checks: { tests: 'pass', behavior: 'fail' } });
  const failed = delivery();
  assert.equal(failed.verify.status, 'fail');
  assert.notEqual(failed.coverage.status, 'pass');
  verify({ checks: { tests: 'pass', behavior: 'unverified' } });
  assert.notEqual(delivery().coverage.status, 'pass');
  verify();
  write('.craft/coverage.info', `SF:${source}\nDA:1,1\nDA:2,0\nend_of_record`);
  assert.equal(gate().status, 'unverified');
  write('.craft/coverage.info', info);
  policy({ ci: { coverage: { lineThreshold: 80 } } });
  const revised = plan('--approve-plan');
  assert.deepEqual(template.policy.testStrategy, revised.configuration.testStrategy);
  verify();
  const strict = gate();
  assert.equal(strict.status, 'fail');
  assert.equal(strict.smallChange.reason, 'explicit_floor');
  assert.equal(delivery().coverage.status, 'fail');
});

test('branch counters distinguish zero, unavailable and partial evidence', () => {
  const changed = new Map([['a.js', new Set([1])]]);
  const measure = data => evaluateDiffCoverage(data, changed);
  const lcov = suffix => parseLcov('SF:a.js\nDA:1,1\n' + suffix + '\nend_of_record');
  for (const map of [lcov(''), lcov('BRF:2\nBRDA:1,0,0,1'), parseCoveragePyJson('{"files":{"a.js":{"executed_lines":[1]}}}'),
    parseCobertura('<coverage><class filename="a.js"><line number="1" hits="1"/></class></coverage>')]) {
    assert.equal(measure(map).ok, false);
    assert.equal(measure(map).branches.status, 'unverified');
  }
  for (const map of [lcov('BRF:0'), lcov('BRDA:3,0,0,0'), parseCoveragePyJson('{"files":{"a.js":{"executed_lines":[1],"executed_branches":[],"missing_branches":[]}}}'),
    parseJacoco('<report><package name=""><sourcefile name="a.js"><line nr="1" mi="0" ci="1" mb="0" cb="0"/></sourcefile></package></report>')]) {
    assert.equal(measure(map).ok, true);
    assert.equal(measure(map).branches.status, 'not_applicable');
    assert.equal(measure(map).branches.rate, null);
  }
  assert.equal(measure(lcov('BRDA:1,0,0,0')).branches.status, 'fail');
  assert.equal(measure(lcov('BRDA:1,0,0,1')).branches.status, 'pass');
  assert.deepEqual(measure(new Map()).missingFiles, ['a.js']);
  assert.equal(measure(parseLcov('SF:a.js\nDA:9,1\nBRF:0')).ok, false);
  assert.equal(evaluateDiffCoverage(lcov('BRF:0'), new Map([['a.js', new Set([1,2])]])).lines.status, 'unverified');
  assert.equal(measure(lcov('LF:2\nBRF:0')).lines.status, 'unverified');
  assert.equal(measure(parseCobertura('<coverage branches-valid="1"><class filename="a.js"><line number="1" hits="1" branch="true"/></class></coverage>')).branches.status, 'unverified');
  assert.equal(measure(parseCoveragePyJson('{"meta":{"branch_coverage":false},"files":{"a.js":{"executed_lines":[1]}}}')).branches.status, 'unverified');
});

test('empty diffs are inapplicable, aliases and non-files cannot borrow a source counter', t => {
  const { root, write } = fixture(t);
  const report = 'SF:a.js\nDA:1,1\nLF:1\nBRF:0\nend_of_record';
  const map = parseLcov(report);
  assert.equal(evaluateDiffCoverage(map, new Map([['a.js', new Set()]])).lines.status, 'not_applicable');
  const both = evaluateDiffCoverage(map, new Map([['src/a.js', new Set([1])], ['other/a.js', new Set([1])]]));
  assert.deepEqual(both.missingFiles, ['src/a.js','other/a.js']);
  const coverage = write('.craft/source.info', report);
  fs.mkdirSync(path.join(root, 'directory.js'));
  for (const file of ['directory.js', '../travel.js']) {
    const diff = write('.craft/diff.patch', `+++ b/${file}\n@@ -1 +1 @@\n`);
    assert.equal(runCoverageGate({ root, coverage, diff }).exitCode, 2);
  }
});

test('default Node LCOV measures the production change once and verifies the changed test separately', t => {
  const { root, write, cli } = fixture(t);
  const taskId='behavior-coverage';
  const args=['--task-id',taskId];
  const task=cli('classify','--gate','plan',...args,'--coverage-risk','low','--files','limit.mjs,test-limit.mjs','--acceptance','inclusive threshold');
  assert.equal(JSON.parse(task.stdout).action,'IMPLEMENT');
  write('limit.mjs','export function allowed(n) {\n  if (n >= 1) return true;\n  return false;\n}\n');
  write('test-limit.mjs',`import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport {allowed} from './limit.mjs';\ntest('inclusive', () => assert.equal(allowed(1), true));\n`);
  const coverage=write('.craft/coverage.info','');
  const env={...process.env};
  delete env.NODE_TEST_CONTEXT;
  delete env.NODE_V8_COVERAGE;
  execFileSync(process.execPath,['--test','--experimental-test-coverage','--test-reporter=lcov',`--test-reporter-destination=${coverage}`,'test-limit.mjs'],{cwd:root,env});
  const gate=()=>runCoverageGate({root,coverage,taskId}).report;
  assert.equal(gate().status,'unverified');
  const verified=cli('craft-verify',...args,'--mode','test','--cmd','node --test test-limit.mjs','--coverage',coverage);
  assert.equal(verified.status,0,verified.stdout+verified.stderr);
  const checked=gate();
  assert.deepEqual(checked.executedTests,['test-limit.mjs']);
  assert.equal(checked.smallChange.applied,true);
  assert.equal(checked.thresholdMet,false);
  assert.deepEqual(checked.groups[0].files,['limit.mjs']);
  const receipt=readTaskEvidence(root,'verify',{taskId});
  recordTaskEvidence(root,'verify',{...receipt,checks:{tests:'pass',behavior:'unverified'}},{taskId});
  assert.equal(evaluateDeliveryEvidence(root,{taskId}).checks.coverage.status,'unverified');
  assert.ok(gate().missingFiles.includes('test-limit.mjs'));
});

test('partial TypeScript coverage must account for every statement after type erasure', t => {
  const { root, write, git } = fixture(t);
  const raw = 'type Color = string;\nexport const blue: Color = "blue";\n';
  const report = 'SF:paint.ts\nDA:2,1\nLF:2\nBRF:0\nend_of_record';
  const all = new Set([1, 2]);
  const source = parseLcov(report);
  const rec = source.get('paint.ts');
  assert.equal(rec.lineData, false);
  assert.deepEqual([...executableChanges('paint.ts', raw, all, rec)], [2]);
  assert.equal(rec.lineData, true);
  const merged = mergeCoverageMaps(new Map(), parseLcov(report));
  assert.deepEqual([...executableChanges('paint.ts', 'run();\nexport const red = 1;\n', all, merged.get('paint.ts'))], [1, 2]);
  assert.equal(merged.get('paint.ts').lineData, false);
  assert.deepEqual([...executableChanges('paint.ts', 'enum A { a }', all, merged.get('paint.ts'))], [1,2]);
  assert.deepEqual([...executableChanges('x.py', '# note\nfoo()', all)], [2]);
  write('paint.ts', raw);
  write('empty.js', '// no code\n');
  const coverage = write('.craft/paint.info', report);
  assert.equal(runCoverageGate({ root, coverage }).report.status, 'pass');
  git('add', 'paint.ts');
  assert.equal(runCoverageGate({ root, coverage, scope: 'staged' }).report.status, 'unverified');
  git('-c', 'user.name=fixture', '-c', 'user.email=test-local', 'commit', '-qm', 'typed');
  assert.equal(runCoverageGate({ root, coverage, scope: 'commit', base: 'HEAD~1' }).report.status, 'unverified');
});

test('coverage cannot erase a workspace or staged auth rollback by comparing to an older base', t => {
  const { root, write, git, cli } = fixture(t);
  const commit = message => {
    git('add', 'auth.js');
    git('-c', 'user.name=fixture', '-c', 'user.email=test@local', 'commit', '-qm', message);
    return git('rev-parse', 'HEAD').toString().trim();
  };
  const old = 'module.exports = () => true;\n';
  write('auth.js', old);
  const prior = commit('old');
  write('auth.js', 'module.exports = user => user.isAdmin;\n');
  const head = commit('check permissions');
  write('auth.js', old);
  const coverage = write('.craft/auth.info', 'SF:auth.js\nDA:1,1\nBRF:0\nend_of_record');
  for (const scope of ['workspace', 'staged']) {
    if (scope === 'staged') git('add', 'auth.js');
    const diff = [...(scope === 'staged' ? ['--cached'] : [])];
    assert.equal(git('diff', ...diff, 'HEAD~1', '--', 'auth.js').length, 0);
    assert.match(git('diff', ...diff, 'HEAD', '--', 'auth.js').toString(), /user\.isAdmin/u);
    const result = cli('craft-coverage', '--scope', scope, '--base', 'HEAD~1', '--coverage', coverage);
    assert.equal(result.status, 1, result.stderr + result.stdout);
    const report = JSON.parse(result.stdout);
    assert.equal(report.baseSha, prior);
    assert.equal(report.status, 'unverified');
    assert.equal(report.reason, 'base_mismatch');
    assert.equal(report.excluded.includes('auth.js'), false);
    assert.equal(report.diffHash, null);
    const check = () => evaluateDeliveryEvidence(root, { scope }).checks.coverage;
    const { fingerprint: fp, checks } = evaluateDeliveryEvidence(root, { scope });
    assert.equal(checks.coverage.status, 'unverified');
    assert.equal(checkReceiptFreshness({ base: 'HEAD~1', baseSha: head, diffHash: fp.digest }, { fp }).fresh, false);
    assert.equal(checkReceiptFreshness({ base: head, baseSha: head, diffHash: fp.digest }, { fp }).fresh, true);
    assert.equal(checkReceiptFreshness({ base: null, diffHash: fp.digest }, { fp }).fresh, false);
    // A legacy receipt stored the HEAD fingerprint despite having diffed against another ref.
    recordTaskEvidence(root, 'coverage', { ...report, ok: true, baseSha: head, diffHash: fp.digest, missingDiffFiles: [], status: 'not_applicable', excluded: ['auth.js'] });
    assert.equal(check().reason, 'base_mismatch');
    const valid = runCoverageGate({ root, coverage, scope, base: 'HEAD~0' }).report;
    assert.equal(valid.lines.total, 1);
    assert.equal(valid.baseSha, head);
    assert.equal(valid.risk, 'critical');
    assert.equal(check().status, 'pass');
    recordTaskEvidence(root, 'coverage', { ...valid, base: 'HEAD', baseSha: prior });
    assert.equal(check().reason, 'base_mismatch');
  }
  assert.equal(runCoverageGate({ root, coverage, base: 'not-a-valid-ref' }).exitCode, 2);
});

test('only proven non-executable changes are excluded, with index and workspace separated', t => {
  const { root, write, git } = fixture(t);
  write('auth.js', 'module.exports = true;\n');
  git('add', 'auth.js');
  write('auth.js', '// comment only\n');
  const coverage = write('.craft/comment.info', 'SF:unrelated.js\nDA:1,1\nBRF:0\nend_of_record');
  const check = scope => runCoverageGate({ root, scope, coverage }).report;
  assert.equal(check('staged').status, 'unverified');
  assert.equal(check('workspace').status, 'not_applicable');
  assert.equal(evaluateDeliveryEvidence(root).checks.coverage.status, 'not_applicable');
  git('add', 'auth.js');
  write('auth.js', 'module.exports = true;\n');
  fs.utimesSync(coverage, new Date(), new Date());
  assert.equal(check('workspace').status, 'unverified');
  assert.equal(check('staged').status, 'not_applicable');
  assert.equal(evaluateDeliveryEvidence(root, { scope: 'staged' }).checks.coverage.status, 'not_applicable');
  write('empty.js', '');
  git('add', 'empty.js');
  assert.ok(check('staged').excluded.includes('empty.js'));
});

test('a rename needs no new counters, but a binary or canceled index change cannot disappear', t => {
  const { root, write, git } = fixture(t);
  write('old.js', 'export default true;');
  write('auth.js', 'export default false;');
  git('add', 'old.js', 'auth.js');
  git('-c', 'user.name=fixture', '-c', 'user.email=test@local', 'commit', '-qm', 'two files');
  git('mv', 'old.js', 'new.js');
  write('auth.js', 'export default true;');
  write('binary.js', Buffer.from([0, 1, 2]));
  git('add', 'auth.js', 'binary.js');
  write('auth.js', 'export default false;');
  const coverage = write('.craft/rename.info', 'SF:auth.js\nDA:1,1\nBRF:0\nend_of_record');
  const workspace = runCoverageGate({ root, coverage }).report;
  assert.equal(workspace.status, 'unverified');
  assert.deepEqual(workspace.missingDiffFiles, ['auth.js', 'binary.js']);
  assert.deepEqual(workspace.excluded, ['new.js']);
  const staged = runCoverageGate({ root, coverage, scope: 'staged' }).report;
  assert.equal(staged.status, 'unverified');
  assert.deepEqual(staged.missingDiffFiles, ['binary.js']);
  assert.deepEqual(staged.excluded, ['new.js']);
});

test('single stale report, missing source, empty evidence and docs do not masquerade as pass', t => {
  const { root, write } = fixture(t);
  const coverage = '.craft/cov.info';
  const run = () => runCoverageGate({ root, coverage, includeUntracked: true });
  write('notes.md', 'doc');
  const report = write(coverage, 'SF:a.js\nDA:1,1\nBRF:0\nend_of_record');
  assert.equal(run().report.status, 'not_applicable');
  write('a.js', 'export default 1;');
  fs.utimesSync(report, 1, 1);
  const stale = run().report;
  assert.equal(stale.status, 'unverified');
  assert.deepEqual(stale.staleReports, [coverage]);
  write(coverage, 'SF:a.js\nDA:1,1\nBRF:0\nend_of_record');
  assert.equal(run().report.status, 'pass');
  write('b.js', 'export default 2;');
  write(coverage, 'SF:a.js\nDA:1,1\nBRF:0\nend_of_record');
  const missing = run().report;
  assert.equal(missing.status, 'unverified');
  assert.deepEqual(missing.missingFiles, ['b.js']);
  assert.equal(evaluateDeliveryEvidence(root).checks.coverage.status, 'unverified');
});
