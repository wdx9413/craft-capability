import { localProof, provenTests } from './lib/progress.mjs';
import { digest } from './lib/worktree-snapshot.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { scanDiffAntiGaming, scanRepoAntiGaming } from './gate-edit-check.mjs';
import { getTaskDir, writeTaskState, readTaskState, readTaskEvidence, recordTaskEvidence } from './lib/task-state.mjs';
import { resolveRuntimeTmpDir } from './lib/runtime-paths.mjs';
import { computeTargetFingerprint } from './lib/diff-fingerprint.mjs';
import { recordAttempt, metrics } from './lib/outcomes.mjs';
import { reviewedRetirement } from './lib/delivery.mjs';
import { runVerify } from './craft-verify.mjs';
import './fixtures/isolated-state.mjs';

function fixture(t, parent = os.tmpdir()) {
  const root = fs.mkdtempSync(path.join(parent, 'delivery-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 }));
  const git = (...args) => execFileSync('git', args, { cwd: root });
  git('init', '-q', '-b', 'feature');
  const write = (name, s) => {
    const file = path.join(root, name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, s);
  };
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
  const review = () => recordTaskEvidence(root, 'review', { diffHash: computeTargetFingerprint(root).digest, status: 'pass', verdict: 'LGTM', actor: 'reviewer' });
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
  assert.equal(cli('status').stages.productAcceptance, 'pass');
  assert.equal(cli('metrics').groups[0].firstAcceptanceRate, 1);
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
  const proof = (files) => localProof(root, readTaskState(root).task, computeTargetFingerprint(root),
    { files }, readTaskEvidence(root, 'verify', { taskId: 'task' }));
  const files = ['app.mjs', 'test-old.mjs'];
  assert.equal(provenTests(root, proof(files), row.tests), false);
  const findings = cli('status', null, 'dev', 3).findings;
  assert.equal(findings[0].file, 'test-old.mjs');
  const request = [{ ids: findings.map(f => f.id), item: row.item, replacement: row.tests[0], reason: 'old switch retired, new setting observed instead' }];
  cli('retire', request, 'reviewer', 2);
  review();
  cli('retire', request, 'dev', 2);
  cli('retire', request, 'reviewer');
  assert.equal(verify().exitCode, 0);
  assert.equal(cli('status', null, 'dev', 3).verification.reviewedRemovals, findings.length);
  assert.deepEqual(proof(['app.mjs']).tests, []);
  assert.equal(provenTests(root, proof(files), row.tests), true);
  assert.equal(provenTests(root, proof(files), ['test-other.mjs']), false);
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

for (const mode of ['manual', 'auto']) {
  test(mode + ' acceptance waits for product evidence after verified code', (t) => {
    const { root, cli, verify, review, row, observation } = fixture(t);
    function gate(...args) {
      const result = spawnSync(process.execPath, [path.join(import.meta.dirname, 'classify.mjs'), '--root', root, '--json', '--mode', mode, '--task-id', 'task', '--acceptance', 'switch', '--files', 'app.mjs,test-app.mjs', '--gate', ...args], { cwd: root, env: { ...process.env, SC_AUTO_REVIEW: 'always' }, encoding: 'utf8' });
      return JSON.parse(result.stdout);
    }
    assert.equal(gate('plan').action, 'WAIT_PLAN');
    assert.equal(gate('plan', '--approve-plan').action, 'IMPLEMENT');
    const complete = (name) => {
      const { stage } = cli('advance');
      assert.equal(stage.stage, name);
      cli('stage', { stage: name, binding: stage.binding, result: 'pass', evidence: stage.criteria.map((c) => c + ' 设置页开关显示已开启') });
    };
    complete('requirements');
    complete('design');
    complete('outcomes');
    cli('map', [row]);
    verify();
    assert.equal(gate('acceptance', '--verify-exit', '0').blockingReason, 'missing_coverage');
    recordTaskEvidence(root, 'coverage', { diffHash: computeTargetFingerprint(root).digest,
      ok: true,
      lines: { total: 2, covered: 2 },
      branches: { total: 0, covered: 0 } });
    assert.equal(gate('acceptance', '--verify-exit', '0').blockingReason, 'missing_review');
    review();
    assert.equal(gate('acceptance', '--verify-exit', '0').blockingReason, 'documentation');
    cli('qa', [observation], 'qa', 2);
    complete('documentation');
    const pending = gate('acceptance', '--verify-exit', '0');
    assert.equal(pending.blockingReason, 'product_acceptance_pending', JSON.stringify(pending));
    cli('qa', [observation], 'reviewer', 2);
    cli('qa', [{ ...observation, observed: '通过' }], 'qa', 2);
    cli('qa', [observation], 'qa');
    complete('retro');
    assert.equal(gate('acceptance', '--verify-exit', '0').action, mode === 'manual' ? 'WAIT_ACCEPTANCE' : 'READY');
  });
}

test('missing evidence fails closed, recall alone is not use', t => {
  const { root, cli, row } = fixture(t);
  assert.deepEqual(metrics(os.tmpdir() + '/absent-' + path.basename(root)), []);
  assert.deepEqual(metrics(root), []);
  const at = new Date().toISOString();
  recordAttempt(root, 'task', { commands: ['test'], status: 'pass', ok: true, ctxSessionIds: ['sample'], at });
  const history = JSON.parse(fs.readFileSync(path.join(getTaskDir(root, 'task'), 'outcomes.json'), 'utf8'));
  assert.equal(Object.values(history)[0].verifiedAt, at);
  assert.equal(metrics(root)[0].use, 'recalled');
  writeTaskState(root, { taskId: 'task', mode: 'auto', planHash: readTaskState(root).task.planHash });
  recordAttempt(root, 'task', { commands: ['test'], status: 'pass', ok: true, at });
  assert.equal(metrics(root)[0].mode, 'unknown');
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

test('portable task brief carries objectives but no authority, stale diff is read-only', t => {
  const { root, cli, write, plan } = fixture(t);
  writeTaskState(root, { ...plan, planSummary: 'first', constraints: ['local only'] });
  writeTaskState(root, { ...plan, planSummary: 'latest' });
  const file = path.join(os.tmpdir(), path.basename(root) + '.json');
  t.after(() => fs.rmSync(file, { force: true }));
  const args = ['--file', file];
  const read = () => cli('import', null, 'dev', 0, args);
  assert.equal(cli('export', null, 'dev', 0, args).exported, true);
  const payload = JSON.parse(JSON.parse(fs.readFileSync(file, 'utf8')).payload);
  assert.equal(payload.original, 'first');
  assert.equal(payload.approved, undefined);
  assert.equal(payload.lease, undefined);
  assert.deepEqual(read().constraints, ['local only']);
  assert.equal(read().objectiveMatches, true);
  assert.equal(read().workspaceMatches, true);
  assert.equal(read().planMatches, true);
  assert.equal(read().lease, 'unregistered');
  recordTaskEvidence(root, 'review', { diffHash: computeTargetFingerprint(root).digest, status: 'pass' });
  assert.equal(read().evidence.review, 'pass');
  const dir = path.join(root, '.git/craft');
  fs.mkdirSync(dir, { recursive: true });
  const set = task => fs.writeFileSync(path.join(dir, 'worktrees.json'), JSON.stringify({ version: 1,
    tasks: [{ branch: 'feature', taskId: 'task', worktreePath: fs.realpathSync(root), ...task }] }));
  set({});
  assert.equal(read().lease, 'available');
  set({ lease: { until: new Date(Date.now() + 60000).toISOString() } });
  assert.equal(read().lease, 'occupied');
  set({ taskId: 'other' });
  assert.equal(read().lease, 'mismatch');
  write('app.mjs', 'export default 2;');
  assert.equal(read().workspaceMatches, false);
  assert.equal(read().evidence.review, 'unverified');
  assert.equal(read().readOnly, true);
  fs.writeFileSync(file, '{}');
  cli('import', null, 'dev', 2, args);
});

test('task export refuses incomplete objectives and constraints', t => {
  const { root, cli } = fixture(t);
  const file = path.join(getTaskDir(root, 'task'), 'state.json');
  const state = JSON.parse(fs.readFileSync(file, 'utf8'));
  delete state.constraints;
  delete state.originalObjective;
  fs.writeFileSync(file, JSON.stringify(state));
  const brief = path.join(root, 'legacy.json');
  assert.match(cli('export', null, 'dev', 2, ['--file', brief]), /Invalid task brief/);
  assert.equal(fs.existsSync(brief), false);
});

test('measure derives partial evidence from bound host records without claiming a full task', t => {
  const { cli, verify, write } = fixture(t);
  verify();
  const args = ['--host', 'codex', '--usage', '.craft/usage.jsonl'];
  const record = { type: 'token_usage_record',
    timestamp: new Date().toISOString(),
    payload: { task_id: 'task', response_id: 'a', usage: { input_tokens: 7, output_tokens: 2 } } };
  write('.craft/usage.jsonl', JSON.stringify(record));
  assert.equal(cli('measure', null, 'dev', 0, args).usage.tokens.input_tokens, 7);
  assert.equal(cli('metrics').groups[0].tokensPerTask, null);
  const summary = () => cli('status', null, 'dev', 3).collaboration;
  assert.equal(summary().signals.usage.counts.inputTokens, 7);
  assert.equal(summary().advisory, true);
  const { usage } = record.payload;
  for (const host of ['claude', 'antigravity']) {
    const row = host === 'claude' ? { type: 'assistant', message: { id: 'r', model: 'x', usage } } : { id: 'r', usage };
    write(args[3], JSON.stringify({ ...row, task_id: 'task', timestamp: record.timestamp }));
    assert.equal(cli('measure', null, 'dev', 0, ['--host', host, '--usage', args[3]]).usage.tokens.input_tokens, 7);
  }
  write('.craft/usage.jsonl', JSON.stringify({ ...record, payload: { ...record.payload, task_id: 'other' } }));
  cli('measure', null, 'dev', 2, args);
  cli('measure', null, 'dev', 2, ['--usage', 'app.mjs']);
});

test('downstream observations stay separate from approval and expire on diff drift', t => {
  const { cli, write } = fixture(t);
  const status = () => cli('status', null, 'dev', 3);
  const row = { stage: 'runtime', target: 'demo', result: 'pass', evidence: 'synthetic health check 200' };
  cli('observe', [row, row], 'qa', 2);
  cli('observe', [{ ...row, stage: 'codeReview' }], 'qa', 2);
  cli('observe', [{ ...row, result: 'approved' }], 'qa', 2);
  cli('observe', [row, { ...row, stage: 'deployment', result: 'unknown' }], 'qa');
  assert.equal(status().stages.runtime, 'reported:pass');
  assert.equal(status().observations.runtime.actor, 'qa');
  assert.equal(status().ready, false);
  cli('observe', [{ ...row, result: 'fail' }], 'ops');
  assert.equal(status().stages.runtime, 'reported:fail');
  write('app.mjs', 'export default 5;');
  assert.deepEqual(status().observations, {});
});

test('broken optional outcome data cannot change the delivery decision', t => {
  const { root, cli } = fixture(t);
  fs.writeFileSync(path.join(getTaskDir(root, 'task'), 'outcomes.json'), '{');
  const status = cli('status', null, 'dev', 3);
  assert.equal(status.ready, false);
  assert.equal(status.collaboration.signals.usage.source, 'unknown');
});

test('third party verification counts cannot pass a local gate', t => {
  const { root, cli } = fixture(t);
  const hash = cli('status', null, 'dev', 3).collaboration.task_hash;
  const file = path.join(process.env.CRAFT_DATA_DIR, 'foreign.json');
  fs.writeFileSync(file, JSON.stringify({ schema: 'craft.observation.v1',
    role: 'verification',
    task_hash: hash,
    at: new Date().toISOString(),
    counts: { passes: 42 } }));
  const result = spawnSync(process.execPath, [path.join(import.meta.dirname, 'craft-delivery.mjs'), 'status', '--root', root, '--json'], {
    cwd: root, encoding: 'utf8', env: { ...process.env, CRAFT_TASK_PROVIDERS: JSON.stringify({ verification: file }) },
  });
  assert.equal(result.status, 3);
  const status = JSON.parse(result.stdout);
  assert.equal(status.collaboration.signals.verification.counts.passes, 42);
  assert.equal(status.ready, false);
  assert.equal(status.stages.localVerification, 'unverified');
});

test('checkpoint across hosts and independent clones remains advisory', t => {
  const { root, cli, verify, row, observation, write, plan } = fixture(t);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'handoff-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'brief');
  const args = ['--file', file];
  const note = { decisions: ['keep local'], completed: ['implemented'], pending: ['review'], blockers: [] };
  cli('map', [row]);
  verify({ ctxUseId: 'private-context-reference' });
  cli('qa', [observation], 'qa');
  write('.craft/usage.jsonl', JSON.stringify({ type: 'token_usage_record',
    timestamp: new Date().toISOString(),
    payload: { task_id: 'task', response_id: 'a', usage: { input_tokens: 7, output_tokens: 2 } } }));
  cli('measure', null, 'dev', 0, ['--host', 'codex', '--usage', '.craft/usage.jsonl']);
  cli('checkpoint', { completed: ['password=synthetic'] }, 'dev', 2);
  cli('checkpoint', { approved: true }, 'dev', 2);
  cli('checkpoint', { blockers: ['/Users/example/file'] }, 'dev', 2);
  cli('checkpoint', { pending: ['draft'] });
  const env = process.env.SC_SESSION_ID;
  try {
    process.env.SC_SESSION_ID = 'private-session';
    cli('checkpoint', note, 'dev', 0, ['--host', 'claude']);
  } finally {
    if (env === undefined) delete process.env.SC_SESSION_ID;
    else process.env.SC_SESSION_ID = env;
  }
  cli('export', null, 'dev', 0, args);
  const raw = fs.readFileSync(file, 'utf8');
  assert.doesNotMatch(raw, /private-|approved|lease|\/Users/u);
  const read = () => cli('import', null, 'dev', 0, args);
  const local = read();
  assert.deepEqual(local.reported.note.progress, note);
  assert.equal(local.reported.note.host, 'claude');
  assert.deepEqual(Object.keys(local.reported.refs).sort(), ['acceptance', 'context', 'usage', 'verify']);
  assert.deepEqual(local.refChecks, { acceptance: 'matched', context: 'matched', usage: 'matched', verify: 'matched' });
  write('.craft/usage.jsonl', JSON.stringify({ type: 'token_usage_record',
    timestamp: new Date().toISOString(),
    payload: { task_id: 'task', response_id: 'b', usage: { input_tokens: 8, output_tokens: 2 } } }));
  cli('measure', null, 'dev', 0, ['--host', 'codex', '--usage', '.craft/usage.jsonl']);
  assert.equal(read().refChecks.usage, 'changed');
  const clone = path.join(dir, 'clone');
  const linked = path.join(dir, 'linked');
  execFileSync('git', ['clone', '-q', root, clone]);
  execFileSync('git', ['-C', root, 'worktree', 'add', '-qb', 'second', linked]);
  const preview = cwd => JSON.parse(execFileSync(process.execPath,
    [path.join(import.meta.dirname, 'craft-delivery.mjs'), 'import', ...args, '--json'], { cwd, encoding: 'utf8' }));
  assert.equal(preview(linked).projectMatches, true);
  assert.equal(preview(linked).workspaceMatches, false);
  assert.equal(preview(clone).planMatches, false);
  assert.equal(fs.existsSync(getTaskDir(clone, 'task')), false);
  assert.equal(fs.existsSync(path.join(root, '.craft/tmp')), false);
  for (const f of ['app.mjs', 'test-app.mjs']) fs.copyFileSync(path.join(root, f), path.join(clone, f));
  fs.cpSync(resolveRuntimeTmpDir(root), resolveRuntimeTmpDir(clone), { recursive: true });
  const copy = preview(clone);
  assert.equal(copy.planMatches, true);
  assert.equal(copy.projectMatches, false);
  assert.equal(copy.workspaceMatches, false);
  assert.equal(copy.evidence.verify, 'unverified');
  assert.equal(copy.refChecks.context, 'unavailable');
  const data = JSON.parse(JSON.parse(raw).payload);
  const save = value => {
    const payload = JSON.stringify(value);
    fs.writeFileSync(file, JSON.stringify({ payload, checksum: digest(payload) }));
  };
  save({ ...data, refs: { approved: true } });
  cli('import', null, 'dev', 2, args);
  save({ ...data, note: { ...data.note, at: 'invalid' } });
  cli('import', null, 'dev', 2, args);
  fs.writeFileSync(file, '{');
  cli('import', null, 'dev', 2, args);
  assert.doesNotMatch(cli('checkpoint', null, 'dev', 2, ['--data', 'private-invalid-json']), /private-invalid/u);
  save({ ...data, schema: 'craft.task.brief.v1' });
  assert.match(cli('import', null, 'dev', 2, args), /Invalid task brief/);
  assert.equal(readTaskState(root).task.taskId, 'task');
  save(data);
  writeTaskState(root, { ...plan, planSummary: 'changed' });
  assert.equal(read().planMatches, false);
  writeTaskState(root, { ...plan, planSummary: '' });
  fs.writeFileSync(path.join(getTaskDir(root, 'task'), 'delivery.json'), '{');
  const next = ['--file', file + '-next'];
  cli('export', null, 'dev', 0, next);
  assert.equal(cli('import', null, 'dev', 0, next).reported.note, null);
  const folder = path.join(root, '.git/craft');
  fs.mkdirSync(folder, { recursive: true });
  const register = (until, key = 'elsewhere') => fs.writeFileSync(path.join(folder, 'worktrees.json'), JSON.stringify({ version: 1,
    tasks: [{ branch: 'feature', taskId: 'task', worktreePath: fs.realpathSync(root), lease: { key, until } }] }));
  register(new Date(Date.now() + 60000).toISOString());
  cli('checkpoint', note, 'dev', 3);
  try {
    process.env.SC_SESSION_ID = 'current-session';
    register(new Date(Date.now() + 60000).toISOString(), digest('current-session').slice(0, 24));
    cli('checkpoint', note);
  } finally {
    if (env === undefined) delete process.env.SC_SESSION_ID;
    else process.env.SC_SESSION_ID = env;
  }
  register('unknown');
  cli('checkpoint', note, 'dev', 2);
  register(new Date(0).toISOString());
  assert.equal(read().lease, 'available');
  cli('checkpoint', note);
  const stateFile = path.join(getTaskDir(root, 'task'), 'state.json');
  const expired = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
  expired.approvedAt = new Date(0).toISOString();
  fs.writeFileSync(stateFile, JSON.stringify(expired));
  assert.equal(cli('import', null, 'dev', 0, next).planMatches, false);
  cli('checkpoint', note, 'dev', 2);
});

test('optional contract impact suggests existing local tests without executing provider strings', t => {
  const { root, cli, write } = fixture(t);
  const report = '.craft/impact.json';
  const read = () => cli('status', null, 'dev', 3, ['--impact', report]);
  assert.equal(read().impact.unavailable, true);
  write(report, JSON.stringify({ consumers: [{ peer: fs.realpathSync(root), tests: ['test-app.mjs', 'missing', 'x/../app.mjs', 'run;echo bad'] },
    { peer: path.dirname(root), tests: ['app.mjs'] }],
  ready: true }));
  const result = read();
  assert.equal(result.ready, false);
  assert.deepEqual(result.impact, { advisory: true, candidates: ['test-app.mjs'] });
});

test('joint acceptance requires every repository and current contract QA', (t) => {
  const parent = fs.mkdtempSync(path.join(os.tmpdir(), 'joint-'));
  t.after(() => fs.rmSync(parent, { recursive: true, force: true }));
  const a = fixture(t, parent);
  const b = fixture(t, parent);
  const name = (f) => path.basename(f.root);
  const plan = { repositories: [{ name: name(a), task: 'task', needs: [] }, { name: name(b), task: 'task', needs: [name(a)] }],
    contract: { repository: name(b), item: 'switch' } };
  function check(code, extra = []) {
    const result = spawnSync(process.execPath, [path.join(import.meta.dirname, 'craft-delivery.mjs'), 'joint', '--json',
      '--data', JSON.stringify(plan), ...extra], { cwd: parent, encoding: 'utf8' });
    assert.equal(result.status, code, result.stdout + result.stderr);
    return result.stdout && JSON.parse(result.stdout);
  }
  assert.equal(check(3).repositories[1].state, 'blocked');
  for (const repo of [a, b]) {
    repo.cli('map', [repo.row]);
    assert.equal(repo.verify().exitCode, 0);
    repo.review();
    repo.cli('qa', [repo.observation], 'qa');
  }
  const current = check(3);
  assert.equal(current.ready, false);
  b.cli('qa', [{ ...b.observation, evidence: `joint-${current.binding} integration report` }], 'qa');
  assert.equal(check(0).ready, true);
  // A plan with named integration tests also needs a complete, reviewed run.
  const tests = [{ runner: 'jest', item: 'api returns status' }, { runner: 'go', item: 'client::TestRead' }];
  plan.contract.tests = tests;
  const strict = check(3);
  assert.equal(strict.contract.status, 'missing_report');
  assert.notEqual(strict.binding, current.binding);
  const assertion = { fullName: tests[0].item, status: 'passed', numPassingAsserts: 1 };
  const jest = { success: true,
    numFailedTests: 0,
    numTotalTests: 1,
    testResults: [{ assertionResults: [assertion] }] };
  const go = ['start', 'run', 'output', 'pass', 'pass'].map((Action, index) => ({
    Package: 'client', Action, Test: index > 0 && index < 4 ? 'TestRead' : undefined, Output: 'craft-assertion:passed',
  }));
  const runsByTest = [{ ...tests[0], report: jest }, { ...tests[1], report: go }];
  const run = { binding: strict.binding, runs: runsByTest };
  const withReport = (data, code = 3) => {
    fs.writeFileSync(path.join(parent, 'run.json'), JSON.stringify(data));
    return check(code, ['--file', 'run.json']);
  };
  for (const invalid of [Buffer.from([34, 255, 34]), ' '.repeat(1048577)]) {
    fs.writeFileSync(path.join(parent, 'run.json'), invalid);
    check(2, ['--file', 'run.json']);
  }
  const checked = withReport(run);
  assert.equal(checked.contract.status, 'awaiting_qa');
  assert.equal(checked.ready, false);
  assert.doesNotMatch(JSON.stringify(checked), /TestRead|api returns status/);
  b.cli('qa', [{ ...b.observation, evidence: checked.contract.qaReference }], 'qa');
  assert.equal(withReport(run, 0).contract.status, 'verified');
  assert.equal(check(3).ready, false);
  assert.equal(withReport({ ...run, note: 'changed' }).contract.status, 'awaiting_qa');
  assert.equal(withReport({ ...run, binding: current.binding }).contract.status, 'stale_report');
  for (const runs of [null, [], [run.runs[0], run.runs[0]], [run.runs[0], null],
    [run.runs[0], { ...run.runs[1], runner: 'pytest' }]]) {
    assert.equal(withReport({ ...run, runs }).contract.status, 'incomplete_report');
  }
  const skipped = structuredClone(run);
  skipped.runs[0].report.testResults[0].assertionResults[0].numPassingAsserts = 0;
  assert.deepEqual(withReport(skipped).contract.unverified, [0]);
  assert.equal(withReport(null).contract.status, 'stale_report');
  for (const invalid of [[], [tests[0], tests[0]], [null], [{ runner: 'go' }], [{ ...tests[0], item: '' }]]) {
    plan.contract.tests = invalid;
    check(2);
  }
  delete plan.contract.tests;
  check(2, ['--file', 'run.json']);
  b.cli('qa', [{ ...b.observation, evidence: `joint-${current.binding} integration report` }], 'qa');
  plan.contract.item = 'not verified';
  assert.equal(check(3).ready, false);
  plan.contract.item = 'switch';
  a.write('app.mjs', 'export default false;');
  assert.equal(check(3).ready, false);
  plan.repositories[0].task = 'unknown';
  assert.equal(check(3).repositories[0].state, 'unverified');
  plan.repositories[0].name = 'absent';
  plan.repositories[1].needs = ['absent'];
  assert.equal(check(3).repositories[0].state, 'missing');
  plan.repositories[0].needs.push(name(b));
  check(2);
});

test('joint schedules independent work and invalidates dependent checks across four repositories', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'execution-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const repos = Array.from({ length: 4 }, () => fixture(t, root));
  const [api, client, other, ui] = repos;
  const [a, b, c, d] = repos.map((repo) => path.basename(repo.root));
  const entry = (name, needs) => ({ name, needs, task: 'task' });
  const plan = {
    repositories: [entry(d, [b]), entry(a, []), entry(b, [a]), entry(c, [])],
    contract: { repository: d, item: 'switch' },
  };
  function check(code = 3) {
    const result = spawnSync(process.execPath, [path.join(import.meta.dirname, 'craft-delivery.mjs'),
      'joint', '--json', '--root', root, '--data', JSON.stringify(plan)], { encoding: 'utf8' });
    assert.equal(result.status, code, result.stdout + result.stderr);
    if (code !== 2) return JSON.parse(result.stdout);
    return null;
  }
  const start = check();
  assert.deepEqual(start.waves, [[a, c], [b], [d]]);
  plan.repositories[1].resources = ['db'];
  plan.repositories[3].resources = ['DB'];
  const serial = check();
  assert.deepEqual(serial.waves, [[a], [c], [b], [d]]);
  assert.notEqual(start.binding, serial.binding);
  plan.repositories[3].resources = ['other'];
  assert.deepEqual(check().waves, start.waves);
  plan.repositories[3].resources = ['bad key'];
  check(2);
  delete plan.repositories[1].resources;
  delete plan.repositories[3].resources;
  assert.deepEqual(start.execution.map((step) => step.name), [a, c]);
  assert.equal(start.execution[0].action, 'advance');
  function accept(repo) {
    repo.cli('map', [repo.row]);
    assert.equal(repo.verify().exitCode, 0);
    repo.review();
    repo.cli('qa', [repo.observation], 'qa');
  }
  [api, client, other, ui].forEach(accept);
  const current = check();
  assert.equal(current.execution[0].action, 'joint');
  ui.cli('qa', [{ ...ui.observation, evidence: `joint-${current.binding} integration` }], 'qa');
  ui.cli('observe', [{
    stage: 'push',
    result: 'fail',
    target: 'demo',
    evidence: 'synthetic push failure',
  }]);
  const passed = check(0);
  assert.deepEqual(passed.execution, []);
  const { stages } = passed.repositories.at(-1);
  assert.equal(stages.local, 'accepted');
  assert.equal(stages.commit, 'uncommitted');
  assert.equal(stages.push, 'reported:fail');
  assert.equal(stages.merge, 'unknown');
  assert.equal(stages.deployment, 'unknown');
  assert.equal(stages.runtime, 'unknown');
  other.cli('qa', [{ ...other.observation, result: 'fail' }], 'qa');
  const failed = check();
  assert.deepEqual(failed.repositories.at(-1).blockedBy, [c]);
  assert.equal(failed.execution[0].name, c);
  other.cli('qa', [other.observation], 'qa');
  api.write('app.mjs', 'export default true; // new contract');
  const changed = check();
  assert.notEqual(changed.binding, passed.binding);
  assert.notEqual(changed.repositories.at(-1).inputs, passed.repositories.at(-1).inputs);
  assert.deepEqual(changed.repositories[1], passed.repositories[1]);
  assert.deepEqual(changed.repositories.at(-1).blockedBy, [b]);
  accept(api);
  const stale = check();
  assert.equal(stale.execution[0].action, 'reverify');
  assert.equal(stale.execution[0].name, b);
  assert.equal(stale.repositories.at(-1).state, 'blocked');
  execFileSync('git', ['-C', api.root, 'restore', 'app.mjs']);
  fs.unlinkSync(path.join(api.root, 'test-app.mjs'));
  const clean = check();
  assert.equal(clean.repositories[0].stages.commit, 'clean_tree');
  assert.equal(clean.execution[0].action, 'resolve');
  plan.repositories[0].needs.push(b);
  check(2);
  plan.repositories[0].needs.pop();
  plan.repositories[1].needs.push(d);
  check(2);
});

test('mapped verification uses the approved baseline and binds the clean HEAD', t => {
  const { cli, root, row } = fixture(t);
  const git = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim();
  const base = git('rev-parse', 'HEAD');
  for (const ref of ['HEAD~1', '--help', base.slice(0, 8)]) {
    assert.equal(scanRepoAntiGaming(root, ref).error, 'Expected a resolved commit');
  }
  git('add', 'app.mjs', 'test-app.mjs');
  git('-c', 'user.name=test', '-c', 'user.email=test-local', 'commit', '-qm', 'fixture');
  const head = git('rev-parse', 'HEAD');
  cli('status', null, 'dev', 2, ['--commit', head]);
  cli('map', [row], 'dev', 0, ['--commit', head]);
  const step = cli('advance');
  assert.equal(step.action, 'verify');
  assert.equal(cli('advance', null, 'dev', 0, ['--run-mapped', step.binding]).verificationExit, 0);
  const receipt = readTaskEvidence(root, 'verify', { taskId: 'task' });
  assert.equal(receipt.scope, 'commit');
  assert.equal(receipt.baseSha, base);
  assert.equal(receipt.cleanHead, head);
  assert.equal(git('status', '--porcelain'), '');
});

test('joint rechecks a clean commit pair and refuses stale workspace evidence and mixed versions', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'joint-commit-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 }));
  const api = fixture(t, root);
  const ui = fixture(t, root);
  const names = [api, ui].map(repo => path.basename(repo.root));
  const plan = { repositories: names.map((name, i) => ({ name, task: 'task', needs: names.slice(0, i) })),
    contract: { repository: names[1], item: 'switch' } };
  const check = (code = 3) => {
    const out = spawnSync(process.execPath, [path.join(import.meta.dirname, 'craft-delivery.mjs'),
      'joint', '--json', '--root', root, '--data', JSON.stringify(plan)], { encoding: 'utf8' });
    assert.equal(out.status, code, out.stdout + out.stderr);
    return JSON.parse(out.stdout);
  };
  const pair = [];
  for (const repo of [api, ui]) {
    const git = (...args) => execFileSync('git', args, { cwd: repo.root, encoding: 'utf8' }).trim();
    const base = git('rev-parse', 'HEAD');
    repo.cli('map', [repo.row]);
    git('add', 'app.mjs', 'test-app.mjs');
    git('-c', 'user.name=test', '-c', 'user.email=test-local', 'commit', '-qm', 'fixture');
    const head = git('rev-parse', 'HEAD');
    pair.push(head);
    const commit = ['--commit', head];
    repo.cli('map', [repo.row], 'dev', 2, ['--commit', base]);
    repo.cli('qa', [repo.observation], 'qa', 2, commit);
    repo.cli('map', [repo.row], 'dev', 0, commit);
    const fp = computeTargetFingerprint(repo.root, { scope: 'commit', baseRef: base });
    const extra = path.join(repo.root, 'local-setup.mjs');
    repo.write('local-setup.mjs', 'export const fixture = true;');
    assert.equal(repo.verify({ scope: 'commit', base }).exitCode, 2);
    fs.unlinkSync(extra);
    repo.cli('qa', [repo.observation], 'qa', 2, commit);
    assert.equal(repo.verify({ scope: 'commit', base }).exitCode, 0);
    recordTaskEvidence(repo.root, 'review', { diffHash: fp.digest, baseSha: base, scope: 'commit',
      status: 'pass', verdict: 'LGTM', actor: 'reviewer' });
    repo.cli('qa', [repo.observation], 'qa', 0, commit);
  }
  const before = check();
  assert.equal(before.execution[0].action, 'joint');
  ui.cli('qa', [{ ...ui.observation, evidence: `joint-${before.binding} both committed versions` }], 'qa', 0, ['--commit', pair[1]]);
  const accepted = check(0);
  assert.deepEqual(accepted.repositories.map(row => row.head), pair);
  assert.ok(accepted.repositories.every(row => row.stages.commit === 'clean_tree' && row.stages.runtime === 'unknown'));
  api.write('app.mjs', 'export default false;');
  api.cli('map', [api.row], 'dev', 2, ['--commit', pair[0]]);
  assert.notEqual(check().binding, accepted.binding);
});

test('joint executes only a preflighted mapped wave, stops on failure or drift and resumes', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'joint-run-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const repos = Array.from({ length: 3 }, () => fixture(t, root));
  const [first, second, last] = repos;
  const repositories = repos.map((repo) => ({
    name: path.basename(repo.root),
    task: 'task',
    needs: [],
  }));
  const plan = { repositories, contract: { repository: repositories[2].name, item: 'switch' } };
  function check(code, binding, env = {}) {
    const args = [path.join(import.meta.dirname, 'craft-delivery.mjs'), 'joint', '--json',
      '--root', root, '--data', JSON.stringify(plan)];
    if (binding) args.push('--run-mapped', binding);
    const result = spawnSync(process.execPath, args, { encoding: 'utf8', env: { ...process.env, ...env } });
    assert.equal(result.status, code, result.stdout + result.stderr);
    return result.stdout && JSON.parse(result.stdout);
  }
  function map(repo) {
    repo.cli('map', [repo.row]);
    return { name: path.basename(repo.root), binding: repo.cli('advance').binding };
  }
  const empty = spawnSync(process.execPath, [path.join(import.meta.dirname, 'craft-delivery.mjs'),
    'joint', '--root', root, '--run-mapped', 'invalid']);
  assert.equal(empty.status, 2);
  const secondStep = map(second);
  const firstStep = map(first);
  const initial = check(3).binding;
  check(2, initial);
  plan.mapped = [firstStep, secondStep];
  check(2, 'wrong');
  plan.mapped[1] = { ...secondStep, binding: 'wrong' };
  check(2, initial);
  plan.mapped.pop();
  check(2, initial);
  plan.mapped.push(secondStep);
  check(2, initial, { SC_DELIVERY_RUN: 'off' });
  const paused = check(3, initial, { SC_TOKEN_LIMIT: '1', SC_TOKEN_USED: '1' });
  assert.equal(paused.stop, 'budget');
  assert.equal(readTaskEvidence(first.root, 'verify'), null);
  first.write('test-app.mjs', 'import assert from "node:assert"; assert.equal(1, 2);');
  plan.mapped[0] = map(first);
  const failed = check(3, check(3).binding);
  assert.equal(failed.stop, 'repair');
  assert.equal(failed.runs[0].verificationExit, 1);
  assert.equal(readTaskEvidence(second.root, 'verify'), null);
  check(2, failed.binding);
  const body = 'import assert from "node:assert"; import app from "./app.mjs"; assert.equal(app,true);';
  first.write('test-app.mjs', `${body}
    import fs from 'node:fs';
    fs.appendFileSync('../${secondStep.name}/app.mjs', ' // modified');`);
  plan.mapped[0] = map(first);
  const drift = check(3, check(3).binding);
  assert.equal(drift.stop, 'drift');
  assert.equal(readTaskEvidence(second.root, 'verify'), null);
  plan.mapped = [map(second)];
  const receipt = readTaskEvidence(first.root, 'verify');
  const resumed = check(3, check(3).binding);
  assert.equal(resumed.runs.length, 1);
  assert.equal(resumed.runs[0].name, secondStep.name);
  assert.deepEqual(readTaskEvidence(first.root, 'verify'), receipt);
  check(2, resumed.binding);
  first.write('test-app.mjs', body);
  second.write('app.mjs', 'export default true; // changed again');
  plan.mapped = [map(first), map(second)];
  const ready = check(3, check(3).binding);
  assert.deepEqual(ready.runs.map((row) => row.verificationExit), [0, 0]);
  assert.equal(ready.ready, false);
  assert.equal(readTaskEvidence(last.root, 'verify'), null);
});

test('a passing sibling or an empty file cannot prove the mapped assertion', (t) => {
  const { cli, row, observation, verify, write } = fixture(t);
  for (const body of [
    '// assert(false);',
    'import assert from "node:assert"; if (false) assert.equal(1, 2);',
    'import assert from "node:assert"; const f = () => assert.equal(1, 2); assert.equal(1, 1);',
    'import assert from "node:assert"; assert(true);',
    ...['only', 'skip', 'todo'].map((mode) =>
      `import test from "node:test"; import assert from "node:assert";
       import app from "./app.mjs";
       test("other", () => assert.equal(app, true));
       test.${mode}("target", () => assert.equal(app, true));`),
    'export const message = "assert(false)";',
    "console.log('assert(false)');",
    'const s = `assert(false)`;',
    'export const n = 1; // assert(false);',
    'export const n = 1; /* assert(false); */',
    `import assert from "node:assert"; assert(true); /*${'x'.repeat(1024 * 1024)}*/`,
  ]) {
    write('test-app.mjs', body);
    cli('map', [row]);
    const result = verify();
    assert.equal(result.exitCode, /test\.(?:skip|todo)\(/u.test(body) ? 2 : 0, result.text);
    assert.notEqual(result.checks.behavior, 'pass');
    cli('qa', [observation], 'qa', 2);
  }
});

test('measure binds a closed request bill to a complete transcript and rejects conflicting evidence', (t) => {
  const { root, cli, verify, write } = fixture(t);
  verify();
  const file = '.craft/usage.jsonl';
  const links = '.craft/requests.json';
  const args = ['--host', 'codex', '--usage', file, '--links', links];
  assert.match(cli('--help').text, /--links FILE/u);
  const record = (task) => JSON.stringify({
    type: 'token_usage_record',
    timestamp: new Date().toISOString(),
    payload: { task_id: task, response_id: 'a', usage: { input_tokens: 7, output_tokens: 2 } } });
  const bill = { task: 'task', host: 'codex', id: 'a', stage: 'unknown', agent: 'unknown', usdMicros: 125000 };
  const ledger = { schema: 'craft.requests.v1', task: 'task', closed: true, requests: [bill] };
  const measure = (code) => cli('measure', null, 'dev', code, args).usage;
  const valid = record('task');
  write(file, `${valid}\n`);
  write(links, JSON.stringify(ledger));
  const result = measure(0);
  assert.equal(result.coverage, 'complete');
  assert.equal(result.billing.actualUsd, 0.125);
  assert.deepEqual(result.charges, [[digest(JSON.stringify(['codex', 'a'])), 125000]]);
  const completeMetrics = cli('metrics').groups[0];
  assert.equal(completeMetrics.host, 'codex');
  assert.equal(completeMetrics.tokensPerTask, 9);
  write(links, JSON.stringify({ ...ledger, requests: [{ ...bill, usdMicros: 0 }] }));
  assert.notEqual(measure(0).digest, result.digest);
  write(links, JSON.stringify({ ...ledger, requests: [bill, { ...bill, id: 'missing' }] }));
  const partial = measure(0);
  assert.equal(partial.coverage, 'partial');
  assert.equal(partial.billing.actualUsd, null);
  assert.equal(partial.charges, undefined);
  const partialMetrics = cli('metrics').groups[0];
  assert.equal(partialMetrics.host, 'codex');
  assert.equal(partialMetrics.tokensPerTask, null);
  for (const invalid of [[], null, { ...ledger, task: 'wrong' }, { ...ledger, closed: false }]) {
    write(links, JSON.stringify(invalid));
    measure(2);
  }
  for (const text of ['{"private-marker":', ' '.repeat(1048577), Buffer.from([255])]) {
    write(links, text);
    assert.doesNotMatch(cli('measure', null, 'dev', 2, args), /private-marker/u);
  }
  write(links, JSON.stringify(ledger));
  for (const text of [`${valid}\n{`, `${valid}\n${record('other')}`]) {
    write(file, text);
    measure(2);
  }
  fs.symlinkSync(path.join(root, links), path.join(root, 'alias'));
  cli('measure', null, 'dev', 2, [...args.slice(0, -1), 'alias']);
  cli('measure', null, 'dev', 2, ['--tokens', '9', '--host', 'codex', '--links', links]);
  const stored = JSON.parse(fs.readFileSync(path.join(getTaskDir(root, 'task'), 'outcomes.json'), 'utf8'));
  assert.deepEqual(Object.values(stored)[0].usage, partial);
  const manual = cli('measure', null, 'dev', 0, ['--tokens', '99', '--host', 'claude']);
  assert.equal(manual.tokens, 99);
  assert.equal(manual.usage, undefined);
  measure(2);
  const manualMetrics = cli('metrics').groups[0];
  assert.equal(manualMetrics.host, 'claude');
  assert.equal(manualMetrics.tokensPerTask, 99);
  write(file, valid);
  const replaced = cli('measure', null, 'dev', 0, args);
  assert.equal(replaced.usage.billing.actualUsd, 0.125);
  assert.equal(replaced.tokens, undefined);
  assert.equal(replaced.source, undefined);
});

test('advance selects one action, checks mapped tests and never grants final approval', (t) => {
  const { root, plan, cli, row, observation, review, write } = fixture(t);
  fs.mkdirSync(path.join(root, '.super-code'), { recursive: true });
  fs.writeFileSync(path.join(root, '.super-code/policy.json'), JSON.stringify({ review: { mode: 'always' } }), 'utf8');
  const next = (binding, code = 0) => cli('advance', null, 'dev', code,
    binding === undefined ? [] : ['--run-mapped', binding]);
  const evidence = (kind, receipt) => recordTaskEvidence(root, kind, {
    diffHash: computeTargetFingerprint(root).digest, ...receipt,
  });
  assert.equal(next().action, 'map');
  writeTaskState(root, { ...plan, approved: false });
  assert.equal(next().action, 'plan');
  writeTaskState(root, { ...plan, acceptanceItems: [] });
  assert.equal(next().action, 'define_acceptance');
  writeTaskState(root, plan);
  cli('map', [row]);
  const pending = next();
  assert.equal(pending.action, 'verify');
  assert.deepEqual(pending.tests, row.tests);
  assert.equal(next('wrong', 2).includes('binding'), true);
  assert.equal(readTaskEvidence(root, 'verify', { taskId: 'task' }), null);
  write('app.mjs', 'export default 0;');
  next(pending.binding, 2);
  cli('map', [row]);
  assert.equal(next(next().binding).action, 'repair');
  assert.equal(next().reason, 'verify_failed');
  write('app.mjs', 'export default true; // repaired');
  assert.equal(next().action, 'map');
  cli('map', [row]);
  const checked = cli('advance', null, 'dev', 0, ['--task-id', 'task', '--run-mapped', next().binding,
    '--ctx-use-id', 'adopted']);
  assert.equal(readTaskEvidence(root, 'verify', { taskId: 'task' }).ctxUseId, 'adopted');
  assert.equal(checked.action, 'coverage');
  assert.equal(checked.verificationExit, 0);
  next(checked.binding, 2);
  evidence('coverage', { ok: true, lines: { total: 1, covered: 1 }, branches: { total: 0, covered: 0 } });
  assert.equal(next().action, 'review');
  evidence('review', { status: 'fail', verdict: 'FINDINGS' });
  assert.equal(next().action, 'repair');
  review();
  assert.equal(next().action, 'qa');
  cli('qa', [{ ...observation, result: 'blocked' }], 'qa');
  assert.equal(next().action, 'resolve_blocker');
  cli('qa', [{ ...observation, result: 'fail' }], 'qa');
  assert.equal(next().reason, 'qa_failed');
  cli('qa', [observation], 'qa');
  assert.equal(next().action, 'acceptance_gate');
  assert.equal(next().mode, 'manual');
  assert.equal(readTaskState(root).task.approved, true);
  evidence('verify', { exitCode: 3 });
  assert.equal(next().action, 'hand_off');
});

test('advance never executes unsafe paths or adopts unapproved changes', (t) => {
  const { root, write, row, cli, plan } = fixture(t);
  const advance = () => cli('advance');
  writeTaskState(root, { ...plan, mode: 'auto', scopeFiles: ['app.mjs'] });
  assert.equal(advance().action, 'revise_scope');
  const odd = 'test-danger;echo.mjs';
  write(odd, 'throw Error("not run")');
  writeTaskState(root, { ...plan, mode: 'auto', scopeFiles: [...plan.scopeFiles, odd] });
  cli('map', [{ ...row, tests: [odd] }]);
  const step = advance();
  assert.equal(step.action, 'verify_external');
  assert.equal(step.mode, 'auto');
  cli('advance', null, 'dev', 2, ['--run-mapped', step.binding]);
  cli('status', null, 'dev', 2, ['--run-mapped', step.binding]);
  assert.equal(readTaskEvidence(root, 'verify', { taskId: 'task' }), null);
  const receipt = path.join(getTaskDir(root, 'task'), 'state.json');
  assert.match(cli('run', null, 'dev', 2, ['--file', receipt]), /readable JSON/u);
  write('app.mjs', 'export default false;');
  fs.unlinkSync(path.join(root, odd));
  fs.unlinkSync(path.join(root, 'test-app.mjs'));
  assert.equal(advance().action, 'implement');
  write('app.mjs', 'export default 12;');
  execFileSync('git', ['-c', 'user.name=test', '-c', 'user.email=test-local', 'commit', '-am', 'first'], { cwd: root });
  write('app.mjs', 'export default 13;');
  assert.equal(advance().reason, 'unknown_target');
});

test('run resumes trusted verification, stops unchanged work and distrusts modified targets', t => {
  const { cli, row, write, root } = fixture(t);
  const run = (...args) => cli('run', null, 'dev', 0, args);
  assert.equal(run().action, 'map');
  const cursor = readTaskEvidence(root, 'run');
  assert.equal(run().stop, 'no_progress');
  assert.deepEqual(readTaskEvidence(root, 'run'), cursor);
  cli('map', [row]);
  const pending = run();
  assert.equal(pending.action, 'verify');
  write('app.mjs', 'export default true; // new');
  cli('run', null, 'dev', 2, ['--run-mapped', pending.binding]);
  cli('map', [row]);
  const result = run('--run-mapped', run().binding);
  assert.equal(result.verificationExit, 0);
  assert.equal(result.action, 'coverage');
  assert.equal(run().stop, 'no_progress');
  const verified = readTaskEvidence(root, 'verify');
  recordTaskEvidence(root, 'verify', { ...verified, at: new Date().toISOString() });
  assert.equal(run().stop, 'host');
  write('other', 'external');
  assert.equal(run().action, 'revise_scope');
});

test('run stops repeating the same repair strategy across changed attempts', t => {
  const { cli, row, write } = fixture(t);
  for (let i = 1; i <= 3; i++) {
    write('app.mjs', 'export default false; // ' + i);
    cli('map', [row]);
    const result = cli('run', null, 'dev', 0, ['--run-mapped', cli('run').binding]);
    assert.equal(result.failures, i);
    assert.equal(result.stop, i === 3 ? 'rediagnose' : 'host');
  }
  assert.equal(cli('run').stop, 'rediagnose');
});

test('run respects the active lease and refuses expired worktree ownership', t => {
  const { root, cli, plan, write } = fixture(t);
  const env = { ...process.env };
  t.after(() => { process.env = env; });
  process.env.SC_DELIVERY_RUN = 'off';
  cli('run', null, 'dev', 2);
  delete process.env.SC_DELIVERY_RUN;
  writeTaskState(root, { ...plan, approved: false });
  assert.equal(cli('run').action, 'plan');
  writeTaskState(root, plan);
  process.env.SC_SESSION_ID = 'owner';
  fs.mkdirSync(path.join(root, '.git', 'craft'), { recursive: true });
  const register = (until, branch = 'feature') => write('.git/craft/worktrees.json', JSON.stringify({ version: 1,
    tasks: [{
      branch,
      taskId: 'task',
      worktreePath: fs.realpathSync(root),
      lease: { key: digest('owner').slice(0, 24), until: new Date(until).toISOString() },
    }] }));
  register(Date.now() + 60000, 'other');
  cli('run', null, 'dev', 2);
  register(0);
  cli('run', null, 'dev', 2);
  register(Date.now() + 60000);
  assert.equal(cli('run').action, 'map');

  write('test-app.mjs', `import fs from 'node:fs';
    import assert from 'node:assert/strict';
    import app from './app.mjs';
    fs.writeFileSync('.git/craft/worktrees.json', '{"version":1,"tasks":[]}');
    assert.equal(app, true);`);
  cli('map', [{ item: 'switch', files: ['app.mjs'], tests: ['test-app.mjs'], entry: 'settings', expected: 'enabled' }]);
  const binding = cli('run').binding;
  assert.match(cli('run', null, 'dev', 2, ['--run-mapped', binding]), /registration changed/);
  assert.equal(readTaskEvidence(root, 'verify'), null);
});

test('coverage repeats trigger diagnosis even without a verification breaker', t => {
  const { cli, row, root, verify } = fixture(t);
  cli('map', [row]);
  assert.equal(verify().exitCode, 0);
  for (let i = 1; i <= 3; i++) {
    recordTaskEvidence(root, 'coverage', {
      diffHash: computeTargetFingerprint(root).digest,
      lines: { covered: i, total: 4 },
      branches: { covered: 1, total: 1 },
      ok: false,
    });
    const step = cli('run');
    assert.equal(step.action, 'repair');
    assert.equal(step.failures, i);
    assert.equal(step.stop, i === 3 ? 'rediagnose' : 'host');
  }
});

test('host limits checkpoint before mapped tests and never treat missing metering as zero', t => {
  const { root, cli, row } = fixture(t);
  const env = { ...process.env };
  t.after(() => { process.env = env; });
  process.env = { ...env, SC_TOKEN_LIMIT: '100', CRAFT_TASK_PROVIDERS: '{"impact":false}' };
  delete process.env.SC_TOKEN_USED;
  cli('map', [row]);
  const binding = cli('advance').binding;
  const stop = () => cli('run', null, 'dev', 3, ['--run-mapped', binding]);
  assert.equal(stop().stop, 'usage_unknown');
  const saved = readTaskEvidence(root, 'budget');
  assert.equal(saved.limit, 100);
  assert.equal(stop().stop, 'usage_unknown');
  assert.deepEqual(readTaskEvidence(root, 'budget'), saved);
  process.env.SC_TOKEN_USED = '100';
  assert.equal(stop().stop, 'budget');
  assert.equal(readTaskEvidence(root, 'verify'), null);
  process.env.SC_TOKEN_USED = '90';
  const next = cli('run');
  assert.equal(next.budget.warning, true);
  assert.equal(next.collaboration.signals.impact.source, 'disabled');
  assert.equal(next.action, 'verify');
  process.env.SC_TOKEN_LIMIT = '-1';
  cli('run', null, 'dev', 2);
});

test('runtime observations require the same deployment and never authorize release', t => {
  const {cli} = fixture(t);
  const status = () => cli('status',null,'dev',3).followUp;
  const record = (stage, patch={}) => ({stage,target:'sample',result:'pass',evidence:'checked '+stage,...patch});
  const chain = ['deployment','runtime','reproduction','followUp'].map(stage => record(stage));
  assert.equal(status().state,'unobserved');
  cli('observe',chain,'ops');
  assert.equal(status().state,'reported');
  assert.equal(status().authorized,false);
  cli('observe',[record('deployment')],'ops');
  assert.deepEqual(status().missing,['runtime','reproduction','followUp']);
  cli('observe',[record('runtime',{target:'elsewhere'})],'ops');
  assert.equal(status().state,'mixed-targets');
  cli('observe',[record('runtime',{result:'fail'})],'ops');
  assert.equal(status().state,'failed');
  cli('observe',[record('runtime',{result:'paused'})],'ops');
  assert.equal(status().state,'paused');
  cli('observe',[record('runtime',{level:'L9'})],'ops',2);
});

test('snapshot hides content and binds checked dependencies, scope and session', t => {
  const {cli,write}=fixture(t);
  const snapshot=()=>cli('snapshot',null,'someone',0,['--file','app.mjs']);
  const first=snapshot();
  assert.doesNotMatch(JSON.stringify(first),/someone|app\.mjs|switch/);
  assert.equal(first.followUp,'unobserved');
  assert.equal(first.files.length,2);
  assert.deepEqual(snapshot().basis,first.basis);
  write('app.mjs','export default 42;');
  assert.notEqual(snapshot().basis,first.basis);
  cli('snapshot',null,'someone',2,['--file','../escape']);
});

test('artifact CLI checks original reference, stale dependencies cannot certify themselves', t=>{
  const {cli,write}=fixture(t);
  const file='.super-code/test.json';
  const before='.super-code/before.json';
  write(file,'UPDATE sample SET flag=1 WHERE id IN (1,2)');
  write(before,JSON.stringify({template:'UPDATE sample SET flag=1 WHERE id IN ({{ids}})',ids:['2','1'],count:2}));
  const options=['--before',before,'--file',file];
  assert.equal(cli('check-artifact',null,'qa',0,options).missing,0);
  write(file,'UPDATE sample SET flag=1 WHERE id IN (1,3)');
  assert.equal(cli('check-artifact',null,'qa',1,options).extra,1);
  cli('check-artifact',null,'qa',2);
  write(before,'null');
  cli('snapshot',null,'qa',2,options);
  const first=cli('snapshot',null,'qa',0,['--file',file]);
  write(before,JSON.stringify(first));
  assert.equal(cli('snapshot',null,'qa',0,options).stale,false);
  write(file,'environment changed');
  const stale=cli('snapshot',null,'qa',3,options);
  assert.equal(stale.stale,true);
  write(before,JSON.stringify(stale));
  assert.equal(cli('snapshot',null,'qa',3,options).accepted,false);
  assert.equal(cli('snapshot',null,'qa').followUp,'unobserved');
});

test('a target mismatch and missing verification cannot reset each other forever', async t => {
  const {root}=fixture(t);
  const {decideStopGate}=await import('../hooks/stop-gate.mjs');
  const input={cwd:root,last_assistant_message:'预计修改 2 行\n~~~sql\nUPDATE sample SET flag=1 WHERE id IN (1,1);\n~~~'};
  const env={...process.env,SC_STOP_GATE:'on',SC_MAX_REWORK_ROUNDS:'2',SC_CONTINUITY:'off',SC_TASK_ID:'task'};
  const outcomes=Array.from({length:6},()=>decideStopGate(input,{root,env}));
  assert.equal(outcomes.filter(r=>r.decision==='block').length,2);
  assert.match(outcomes.at(-1).systemMessage,/清单/);
});

test('timeline links actual delivery receipts to the verified artifact, not actor labels',t=>{
  const {cli,row,observation,verify}=fixture(t,fs.realpathSync(os.tmpdir()));
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'delivery-traces-'));
  const prior=process.env;
  process.env={...prior,CRAFT_TRACE_DIR:dir,CRAFT_TRACE_HOST:'codex',CODEX_THREAD_ID:'thread',
    SC_SESSION_ID:'thread',SC_TASK_ID:'task',CRAFT_RUN_ID:'round',CRAFT_ENV_DIGEST:'f'.repeat(64)};
  t.after(()=>{process.env=prior;fs.rmSync(dir,{recursive:true,force:true});});
  cli('map',[row]);
  assert.equal(verify().exitCode,0);
  cli('qa',[observation],'qa');
  const stages=['deployment','runtime','reproduction','followUp'];
  cli('observe',stages.map(stage=>({stage,target:'demo',result:'pass',evidence:'checked '+stage})),'ops');
  const report=()=>JSON.parse(execFileSync(process.execPath,[path.resolve(import.meta.dirname,'../../craft-usage/cli.ts'),'timeline','1'],{encoding:'utf8'}));
  const first=report();
  assert.equal(first.quality.chains,1,JSON.stringify(first.runs.map(r=>r.rows.map(x=>[x.cmd,x.artifact]))));
  cli('observe',[{stage:'deployment',target:'demo',result:'pass',evidence:'changed'}],'ops');
  assert.equal(report().quality.chains,0);
});
