import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { scanDiffAntiGaming } from './gate-edit-check.mjs';
import { writeTaskState, readTaskEvidence, recordTaskEvidence } from './lib/task-state.mjs';
import { computeTargetFingerprint } from './lib/diff-fingerprint.mjs';
import { recordAttempt, metrics } from './lib/outcomes.mjs';
import { reviewedRetirement } from './lib/delivery.mjs';
import { runVerify } from './craft-verify.mjs';

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'delivery-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 }));
  const git = (...args) => execFileSync('git', args, { cwd: root });
  git('init', '-q', '-b', 'feature');
  const write = (name, s) => fs.writeFileSync(path.join(root, name), s);
  write('app.mjs', 'export default false;');
  write('test-old.mjs', 'import assert from "node:assert";\nassert.ok(true);\n');
  git('add', '.');
  git('-c', 'user.name=test', '-c', 'user.email=test-local', 'commit', '-qm', 'base');
  write('app.mjs', 'export default true;');
  write('test-app.mjs', 'import assert from "node:assert"; import app from "./app.mjs"; assert.equal(app,true);');
  const plan = { taskId: 'task', mode: 'manual', approved: true, approval: true, acceptanceItems: ['switch'], scopeFiles: ['app.mjs', 'test-app.mjs'] };
  writeTaskState(root, plan, { approvePlan: true });
  function cli(cmd, data, actor = 'dev', code = 0, extra = []) {
    const args = [path.join(import.meta.dirname, 'craft-delivery.mjs'), cmd, '--root', root, '--json', '--actor', actor, ...extra];
    if (data) args.push('--data', JSON.stringify(data));
    const result = spawnSync(process.execPath, args, { cwd: root, encoding: 'utf8' });
    assert.equal(result.status, code, cmd + result.stderr + result.stdout);
    return result.stdout ? JSON.parse(result.stdout) : result.stderr;
  }
  const verify = opts => runVerify({ root, mode: 'test', command: 'node --test test-app.mjs', antiGaming: true, ...opts });
  const review = () => recordTaskEvidence(root, 'review', { diffHash: computeTargetFingerprint(root).digest, status: 'pass', verdict: 'LGTM' });
  const row = { item: 'switch', files: ['app.mjs'], tests: ['test-app.mjs'], entry: 'open settings', expected: 'switch is enabled' };
  const observation = { item: 'switch', result: 'pass', observed: 'switch enabled in settings', evidence: 'checked visible label and toggled' };
  return { root, cli, verify, review, row, observation, write, plan };
}

test('maps every acceptance item, separates QA identity and invalidates edited evidence', t => {
  const { cli, verify, row, observation, write } = fixture(t);
  assert.equal(cli('status', null, 'dev', 3).ready, false);
  cli('map', [row]);
  cli('map', [row], 'other', 2);
  cli('qa', [observation], 'qa', 2);
  assert.equal(verify().exitCode, 0);
  cli('qa', [observation], 'dev', 2);
  cli('qa', [observation], 'qa');
  assert.equal(cli('status').ready, true);
  cli('qa', [{ ...observation, result: 'fail' }], 'qa');
  assert.equal(cli('status', null, 'dev', 3).ready, false);
  write('app.mjs', 'export default 42;');
  assert.equal(cli('status', null, 'dev', 3).ready, false);
});

test('test retirement needs an exact reviewed finding and a replacement in the same verified diff', t => {
  const { root, cli, verify, row, review, write } = fixture(t);
  fs.unlinkSync(path.join(root, 'test-old.mjs'));
  cli('map', [row]);
  assert.equal(verify().exitCode, 1);
  const findings = cli('status', null, 'dev', 3).findings;
  assert.equal(findings[0].file, 'test-old.mjs');
  const request = [{ ids: findings.map(f => f.id), item: row.item, replacement: row.tests[0], reason: 'old switch retired, new setting observed instead' }];
  cli('retire', request, 'reviewer', 2);
  review();
  cli('retire', request, 'dev', 2);
  cli('retire', request, 'reviewer');
  assert.equal(verify().exitCode, 0);
  assert.equal(cli('status', null, 'dev', 3).verification.reviewedRemovals, findings.length);
  write('app.mjs', 'export default true; // changed');
  assert.equal(verify().exitCode, 1);
});

test('metrics count retries after failure, separate adoption and discard stale token samples', t => {
  const { cli, verify } = fixture(t);
  const group = (...extra) => cli('metrics', null, 'dev', 0, extra).groups[0];
  const measure = (n, code = 0) => cli('measure', null, 'dev', code, ['--host', 'claude', '--tokens', n]);
  measure('10', 2);
  assert.equal(verify({ command: 'node -e "process.exit(1)"' }).exitCode, 1);
  assert.equal(group().use, 'unrecorded');
  assert.equal(group().retries, 0);
  verify({ ctxUseId: 'entry' });
  measure('-1', 2);
  measure('120');
  measure('180');
  assert.equal(group('--ctx-use-id', 'entry').tokensPerTask, 180);
  assert.equal(group('--ctx-use-id', 'missing'), undefined);
  verify();
  assert.equal(group().tokensPerTask, null);
  assert.equal(group().firstPassRate, 0);
  assert.equal(group().use, 'used');
  assert.equal(group().retries, 1);
});

test('a green shell or filtered run cannot substitute for mapped tests', t => {
  const { cli, row, observation, verify } = fixture(t);
  cli('map', [{ ...row, files: ['test-old.mjs'] }], 'dev', 2);
  cli('map', [row]);
  for (const command of ['echo pass test-app.mjs', 'node --test --test-name-pattern=missing test-app.mjs']) {
    verify({ command });
    cli('qa', [observation], 'qa', 2);
  }
  verify();
  cli('qa', [observation], 'DEV', 2);
  cli('qa', [observation], 'qa');
  verify();
  assert.equal(cli('status', null, 'dev', 3).rows[0].qa, null);
});

test('automatic acceptance waits for product evidence after verified code', t => {
  const { root, cli, verify, row, observation } = fixture(t);
  function gate(...args) {
    const result = spawnSync(process.execPath, [path.join(import.meta.dirname, 'classify.mjs'), '--root', root, '--json', '--mode', 'auto', '--task-id', 'task', '--acceptance', 'switch', '--files', 'app.mjs,test-app.mjs', '--gate', ...args], { cwd: root, encoding: 'utf8' });
    return JSON.parse(result.stdout);
  }
  assert.equal(gate('plan').action, 'IMPLEMENT');
  cli('map', [row]);
  verify();
  const pending = gate('acceptance', '--verify-exit', '0');
  assert.equal(pending.blockingReason, 'product_acceptance_pending', JSON.stringify(pending));
  cli('qa', [observation], 'qa');
  assert.equal(gate('acceptance', '--verify-exit', '0').action, 'READY');
});

test('missing evidence fails closed, recall alone is not use', t => {
  const { root, cli, row } = fixture(t);
  assert.deepEqual(metrics(os.tmpdir() + '/absent-' + path.basename(root)), []);
  assert.deepEqual(metrics(root), []);
  recordAttempt(root, 'task', { commands: ['test'], status: 'pass', ok: true, ctxSessionIds: ['sample'] });
  assert.equal(metrics(root)[0].use, 'recalled');
  cli('measure', null, 'dev', 2);
  const command = path.join(import.meta.dirname, 'craft-delivery.mjs');
  assert.match(execFileSync(process.execPath, [command, '--help'], { encoding: 'utf8' }), /Usage/);
  assert.equal(spawnSync(process.execPath, [command, 'map', '--root', root, '--data', JSON.stringify([row])], { env: { ...process.env, SC_SESSION_ID: 'fixture' } }).status, 0);
  assert.equal(reviewedRetirement(root, 'absent', computeTargetFingerprint(root), [], []), null);
  recordAttempt(root, 'absent', { commands: ['test'] });
});

test('scanner table literals are inert but a real directive beside one still blocks', () => {
  const rule = ['eslint', 'disable'].join('-');
  const literal = `[/${rule}/, "added_eslint_disable", "medium"],`;
  const scan = line => scanDiffAntiGaming('+++ b/scan.mjs\n@@ -0,0 +1 @@\n+' + line);
  assert.equal(scan(literal).ok, true);
  assert.equal(scan(literal + ' // ' + rule).ok, false);
});

test('scanner failures revoke only the explicitly selected task and its measurements', t => {
  const { root, cli, row, plan, observation } = fixture(t);
  cli('map', [row]);
  writeTaskState(root, { ...plan, taskId: 'other' }, { approvePlan: true });
  const opts = { root, taskId: 'task', mode: 'test', command: 'node --test test-app.mjs', antiGaming: true, securityScan: true };
  const args = ['--task-id', 'task'];
  for (const failure of [{ antiGamingScan: () => ({ error: 'unavailable' }) }, { securityScan: () => [{ action: 'block' }] }]) {
    assert.equal(runVerify(opts).exitCode, 0);
    cli('qa', [observation], 'qa', 0, args);
    cli('measure', null, 'dev', 0, [...args, '--tokens', '65', '--host', 'codex']);
    assert.equal(cli('status', null, 'qa', 0, args).ready, true);
    assert.equal(runVerify(opts, failure).ok, false);
    assert.equal(readTaskEvidence(root, 'verify', { taskId: 'other' }), null);
    assert.equal(cli('status', null, 'qa', 3, args).ready, false);
    assert.equal(metrics(root)[0].measured, 0);
  }
});

test('security has its own executable and verification rejects concurrent edits', t => {
  const { root } = fixture(t);
  const help = execFileSync(process.execPath, [path.join(import.meta.dirname, 'craft-security.mjs'), '--help'], { encoding: 'utf8' });
  assert.match(help, /craft-security/);
  const command = "node -e \"require('node:fs').appendFileSync('app.mjs',' // update')\"";
  assert.equal(runVerify({ root, command, mode: 'test' }).ok, false);
  assert.equal(readTaskEvidence(root, 'verify', { taskId: 'task' }).mutatedDuringRun, true);
});
