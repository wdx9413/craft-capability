#!/usr/bin/env node
/**
 * test-orchestrate.mjs — fixture tests for scripts/orchestrate.mjs.
 *
 * Covers: plan validation (duplicate/cycle/missing fields, baseBranch,
 * verifier/merger references), init, next (frontier + limit), claim /
 * heartbeat / release leases, legal transitions, handoff existence,
 * pathsAllowed enforcement, the verifier gate, expected-version conflicts,
 * status and render.
 */

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const script = path.join(here, 'orchestrate.mjs');

class UsageError extends Error {}

function run(args, env) {
  try {
    const stdout = execFileSync(process.execPath, [script, ...args], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      ...(env ? { env } : {}),
    });
    return { code: 0, stdout, stderr: '' };
  } catch (err) {
    return {
      code: typeof err.status === 'number' ? err.status : 2,
      stdout: String(err.stdout || ''),
      stderr: String(err.stderr || ''),
    };
  }
}

function writePlan(dir, plan, overrides) {
  fs.mkdirSync(dir, { recursive: true });
  const p = path.join(dir, 'plan.json');
  fs.writeFileSync(p, JSON.stringify(withEligibility({ ...plan, ...(overrides || {}) }), null, 2));
  return p;
}

const ELIGIBILITY = {
  userOptedIn: true,
  specConfirmed: true,
  seamConfirmed: true,
  ticketGraphConfirmed: true,
  independentWork: true,
  acceptHigherCost: true,
  finalReviewOwner: 'human',
};

function withEligibility(plan) {
  return { schema: 2, ...plan, eligibility: { ...ELIGIBILITY, ...(plan.eligibility || {}) } };
}

function writeHandoff(ws, id) {
  const file = path.join(ws, 'handoffs', `${id}.md`);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `# ${id} handoff\n\nDone.\n`);
  return file;
}

function main() {
  const args = process.argv.slice(2);
  if (args.includes('--help') || args.includes('-h')) {
    console.log('test-orchestrate.mjs — fixture tests for orchestrate.mjs');
    return;
  }
  for (const arg of args) if (arg !== '--verbose') throw new UsageError(`unknown argument: ${arg}`);

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sc-orch-'));
  const results = [];
  const record = (name, ok, detail) => {
    results.push({ name, ok });
    console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${ok ? '' : ` — ${detail || ''}`}`);
  };

  const goodPlan = {
    schema: 2,
    goal: '加退款状态',
    baseBranch: 'main',
    integrationBranch: 'feature/refund',
    maxConcurrency: 2,
    tasks: [
      { id: 'T1', type: 'worker', scopedGoal: '实现退款', pathsAllowed: ['src/refund/**'], acceptance: ['测试通过'], blockedBy: [] },
      { id: 'T2', type: 'worker', scopedGoal: '实现 UI', pathsAllowed: ['src/ui/**'], acceptance: ['页面可用'], blockedBy: [] },
      { id: 'T3', type: 'verifier', verifies: 'T1', scopedGoal: '核对 T1', acceptance: ['逐条核对'], blockedBy: ['T1'] },
      { id: 'T4', type: 'worker', scopedGoal: '接线退款入口', pathsAllowed: ['src/checkout/**'], acceptance: ['入口可用'], blockedBy: ['T1'] },
      { id: 'T5', type: 'merger', merges: ['T1', 'T2'], scopedGoal: '合并到集成分支', acceptance: ['合并无冲突'], blockedBy: ['T1', 'T2', 'T3'] },
    ],
  };

  try {
    const dir = path.join(tmp, 'good');
    const planPath = writePlan(dir, goodPlan);
    const valid = run(['validate', '--plan', planPath]);
    record('valid plan passes', valid.code === 0, valid.stderr);
    const validJson = JSON.parse(valid.stdout);
    record('valid plan has no errors', validJson.errors.length === 0, JSON.stringify(validJson.errors));

    const ws = path.join(dir, 'ws');
    const repo = path.join(tmp, 'repo with spaces');
    fs.mkdirSync(repo);
    execFileSync('git', ['init', '-q', repo]);
    const init = run(['init', '--plan', planPath, '--workspace', ws, '--root', repo]);
    record('init succeeds', init.code === 0, init.stderr);
    record('init writes plan and state', fs.existsSync(path.join(ws, 'plan.json')) && fs.existsSync(path.join(ws, 'state.json')));
    record('init creates handoffs dir', fs.existsSync(path.join(ws, 'handoffs')));
    const initialState = JSON.parse(fs.readFileSync(path.join(ws, 'state.json'), 'utf8'));
    record('state uses schema 2 and version 1', initialState.schema === 2 && initialState.version === 1, JSON.stringify(initialState));

    const next1 = JSON.parse(run(['next', '--workspace', ws]).stdout);
    record('next lists independent workers', next1.count === 2 && next1.runnable.every((t) => t.type === 'worker'), JSON.stringify(next1));
    record('next respects maxConcurrency', next1.runnable.length <= 2);
    record('next excludes dependents before deps', !next1.runnable.some((t) => ['T3', 'T4', 'T5'].includes(t.id)));

    const spawned = run(['next', '--spawn-plan', '--host', 'codex', '--workspace', ws, '--limit', '99']);
    const dispatch = JSON.parse(spawned.stdout);
    record('spawn plan caps host concurrency', dispatch.count === 2 && dispatch.host === 'codex');
    const [work] = dispatch.items;
    record('spawn plan preserves structured paths, scope and acceptance', work.worktreePath === repo && work.pathsAllowed[0] === 'src/refund/**' && work.acceptance[0] === '测试通过' && work.recordDoneArgv.includes(repo) && work.prompt.includes('<untrusted-data'));
    record('direct spawn-plan alias', JSON.parse(run(['--spawn-plan', '--workspace', ws, '--limit', '1']).stdout).count === 1);
    record('invalid host rejected', run(['spawn-plan', '--host', 'unknown', '--workspace', ws]).code === 2);

    // Claim / lease lifecycle.
    const claimT1 = run(['claim', '--workspace', ws, '--task', 'T1', '--owner', 'worker-a', '--ttl-seconds', '60']);
    record('claim leases a runnable task', claimT1.code === 0, claimT1.stderr);
    const claimSame = run(['claim', '--workspace', ws, '--task', 'T1', '--owner', 'worker-a']);
    record('claim by same owner is idempotent', claimSame.code === 0 && JSON.parse(claimSame.stdout).idempotent === true, claimSame.stdout || claimSame.stderr);
    const claimOther = run(['claim', '--workspace', ws, '--task', 'T1', '--owner', 'worker-b']);
    record('claim by another owner is refused', claimOther.code === 1, `exit ${claimOther.code}`);
    const nextAfterClaim = JSON.parse(run(['next', '--workspace', ws]).stdout);
    record('next excludes a leased task', !nextAfterClaim.runnable.some((t) => t.id === 'T1'), JSON.stringify(nextAfterClaim.runnable));

    const oldVersion = run(['claim', '--workspace', ws, '--task', 'T2', '--owner', 'worker-b', '--expected-version', '1']);
    record('claim refuses stale state version', oldVersion.code === 1 && oldVersion.stderr.includes('expected 1'));
    const heartbeat = run(['heartbeat', '--workspace', ws, '--task', 'T1', '--owner', 'worker-a', '--ttl-seconds', '120']);
    record('heartbeat renews the lease', heartbeat.code === 0 && JSON.parse(heartbeat.stdout).lease, heartbeat.stderr);
    const release = run(['release', '--workspace', ws, '--task', 'T1', '--owner', 'worker-a']);
    record('release returns the task to pending', release.code === 0 && JSON.parse(release.stdout).status === 'pending', release.stderr);
    const nextAfterRelease = JSON.parse(run(['next', '--workspace', ws]).stdout);
    record('released task is runnable again', nextAfterRelease.runnable.some((t) => t.id === 'T1'), JSON.stringify(nextAfterRelease.runnable));

    // Done requires a real handoff and changed files within pathsAllowed.
    run(['claim', '--workspace', ws, '--task', 'T1', '--owner', 'worker-a']);
    const doneNoHandoff = run(['record', '--workspace', ws, '--task', 'T1', '--status', 'done', '--owner', 'worker-a']);
    record('done without handoff is refused', doneNoHandoff.code === 1, `exit ${doneNoHandoff.code}`);

    const handoffT1 = writeHandoff(ws, 'T1');
    const doneNoFiles = run(['record', '--workspace', ws, '--task', 'T1', '--status', 'done', '--owner', 'worker-a', '--handoff', handoffT1]);
    record('done without changed-files is refused when pathsAllowed is set', doneNoFiles.code === 1, `exit ${doneNoFiles.code}`);

    const outside = run(['record', '--workspace', ws, '--task', 'T1', '--status', 'done', '--owner', 'worker-a', '--handoff', handoffT1, '--changed-files', 'src/other/x.ts']);
    record('done with a file outside pathsAllowed is refused', outside.code === 1, `exit ${outside.code}`);

    const finish = ['record', '--workspace', ws, '--root', repo, '--task', 'T1', '--status', 'done', '--handoff', handoffT1];
    fs.mkdirSync(path.join(repo, 'src/refund'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'src/refund/refund.ts'), 'export const refund = true;');
    record('a missing lease owner cannot settle work', run([...finish, '--changed-files', 'src/refund/refund.ts']).code === 1);
    fs.writeFileSync(handoffT1, '');
    record('a zero-byte handoff cannot settle work', run([...finish, '--owner', 'worker-a', '--changed-files', 'src/refund/refund.ts']).code === 1);
    writeHandoff(ws, 'T1');
    const report = files => run([...finish, '--owner', 'worker-a', '--changed-files', files]);
    record('fabricated change refused', report('src/refund/fake.ts').code === 1);
    for (const file of ['../outside', 'src/refund/../x', 'src/refund//x', '/absolute', 'D:/absolute']) {
      record('relative path is checked for ' + file, report(file).stderr.includes('repository-relative'));
    }
    const gitDir = path.join(repo, '.git');
    const savedGitDir = path.join(tmp, 'saved-git');
    fs.renameSync(gitDir, savedGitDir);
    fs.writeFileSync(gitDir, 'invalid fixture');
    record('an invalid Git worktree is never treated as a non-Git directory', report('src/refund/refund.ts').stderr.includes('Unable to verify Git changes'));
    fs.unlinkSync(gitDir);
    fs.renameSync(savedGitDir, gitDir);
    const fromWorkspace = ['record', '--workspace', ws, '--task', 'T1', '--status', 'done', '--handoff', handoffT1,
      '--owner', 'worker-a', '--changed-files', 'src/refund/fake.ts'];
    record('omitting root still verifies the initialized worktree', run(fromWorkspace).code === 1);
    record('cannot substitute a non-repository at settlement', run([...fromWorkspace, '--root', dir]).code === 1);
    record('force cannot bypass the worker lease', run(['record', '--workspace', ws, '--task', 'T3', '--status', 'done', '--force', '--handoff', handoffT1]).code === 1);
    fs.writeFileSync(path.join(repo, 'other.ts'), 'outside scope');
    record('omitted out-of-scope change refused', report('src/refund/refund.ts').code === 1);
    fs.unlinkSync(path.join(repo, 'other.ts'));
    const doneT1 = report('src/refund/refund.ts');
    record('done with allowed files succeeds', doneT1.code === 0, doneT1.stderr);

    // Verifier gate: T4 depends on T1 but must wait for T3.
    const nextAfterT1 = JSON.parse(run(['next', '--workspace', ws]).stdout);
    record('verifier becomes runnable after worker done', nextAfterT1.runnable.some((t) => t.id === 'T3'), JSON.stringify(nextAfterT1.runnable));
    record('dependent waits for the verifier, not just the worker', !nextAfterT1.runnable.some((t) => t.id === 'T4'), JSON.stringify(nextAfterT1.runnable));

    const statusMid = JSON.parse(run(['status', '--workspace', ws]).stdout);
    record('status reports verification pending', statusMid.verificationPending.some((v) => v.id === 'T1' && v.waitingFor.includes('T3')), JSON.stringify(statusMid));

    const handoffT3 = writeHandoff(ws, 'T3');
    const claimT3 = run(['claim', '--workspace', ws, '--task', 'T3', '--owner', 'verifier-a']);
    record('verifier can be claimed', claimT3.code === 0, claimT3.stderr);
    const verifierPath = run(['record', '--workspace', ws, '--task', 'T3', '--status', 'done', '--owner', 'verifier-a', '--handoff', handoffT3, '--changed-files', 'missing.ts']);
    record('verifier cannot declare a nonexistent edit either', verifierPath.code === 1);
    const doneT3 = run(['record', '--workspace', ws, '--task', 'T3', '--status', 'done', '--owner', 'verifier-a', '--handoff', handoffT3]);
    record('verifier can be marked done', doneT3.code === 0, doneT3.stderr);
    const nextAfterT3 = JSON.parse(run(['next', '--workspace', ws]).stdout);
    record('dependent becomes runnable after verifier done', nextAfterT3.runnable.some((t) => t.id === 'T4'), JSON.stringify(nextAfterT3.runnable));

    // Transition guard: done is terminal.
    const reopen = run(['record', '--workspace', ws, '--task', 'T1', '--status', 'running', '--owner', 'worker-a', '--force']);
    record('done task cannot be reopened', reopen.code === 1, `exit ${reopen.code}`);

    // Failed -> running retry.
    run(['claim', '--workspace', ws, '--task', 'T2', '--owner', 'worker-b']);
    const failed = run(['record', '--workspace', ws, '--task', 'T2', '--status', 'failed', '--owner', 'worker-b', '--note', 'flaky test']);
    record('running task can fail with a note', failed.code === 0, failed.stderr);
    const retry = run(['claim', '--workspace', ws, '--task', 'T2', '--owner', 'worker-b']);
    record('failed task can be retried by claim', retry.code === 0, retry.stderr);

    // expected-version conflict.
    const version = JSON.parse(run(['status', '--workspace', ws]).stdout).version;
    const conflict = run(['record', '--workspace', ws, '--task', 'T2', '--status', 'failed', '--owner', 'worker-b', '--expected-version', '1']);
    record('stale expected-version is refused', conflict.code === 1 && version > 1, `exit ${conflict.code}`);

    // Unknown task.
    record('record unknown task refused', run(['record', '--workspace', ws, '--task', 'NOPE', '--status', 'failed']).code === 2);

    // The worktree can already be clean when a host agent returns a committed result.
    const committed = path.join(tmp, 'committed');
    fs.mkdirSync(committed);
    const gitAt = (...args) => execFileSync('git', ['-C', committed, '-c', 'user.name=fixture', '-c', 'user.email=fixture@local', '-c', 'commit.gpgSign=false', ...args], { encoding: 'utf8' }).trim();
    gitAt('init', '-q');
    gitAt('commit', '--allow-empty', '-qm', 'fixture');
    const base = gitAt('rev-parse', 'HEAD');
    const committedWs = path.join(tmp, 'committed-state');
    run(['init', '--root', committed, '--plan', planPath, '--workspace', committedWs]);
    const job = ['--workspace', committedWs, '--task', 'T1', '--owner', 'editor'];
    const claimCommit = JSON.parse(run(['claim', ...job]).stdout);
    record('claim pins the commit before execution', claimCommit.baseline?.head === base);
    fs.mkdirSync(path.join(committed, 'src/refund'), { recursive: true });
    fs.writeFileSync(path.join(committed, 'src/refund/done.ts'), 'export const ok = true;');
    gitAt('add', 'src/refund/done.ts');
    gitAt('commit', '-qm', 'work');
    const close = ['record', ...job, '--status', 'done', '--handoff', writeHandoff(committedWs, 'T1'), '--changed-files'];
    record('a clean checkout cannot mask fabricated committed work', run([...close, 'src/refund/fake.ts']).code === 1);
    const accepted = run([...close, 'src/refund/done.ts']);
    const proof = JSON.parse(accepted.stdout || '{}').evidence;
    record('return an independently inspectable commit range and handoff hash', accepted.code === 0 && proof?.base === base &&
      proof.head === gitAt('rev-parse', 'HEAD') && proof.kind === 'committed' && proof.handoffDigest.length === 64 && proof.acceptance === 'unverified');
    const otherJob = ['--workspace', committedWs, '--task', 'T2', '--owner', 'editor2'];
    run(['claim', ...otherJob]);
    fs.writeFileSync(path.join(committed, 'foreign.ts'), 'wrong scope');
    gitAt('add', 'foreign.ts');
    gitAt('commit', '-qm', 'foreign');
    record('an undeclared committed file outside the assigned paths is rejected', run(['record', ...otherJob, '--status', 'done', '--handoff', writeHandoff(committedWs, 'T2'), '--changed-files', 'src/ui/main.ts']).code === 1);

    gitAt('revert', '--no-edit', 'HEAD');
    record('a later revert cannot conceal out-of-scope history', run(['record', ...otherJob, '--status', 'done', '--handoff', writeHandoff(committedWs, 'T2'), '--changed-files', 'src/ui/main.ts']).stderr.includes('foreign.ts'));
    const mixWs = path.join(tmp, 'mixed-state');
    run(['init', '--root', committed, '--plan', planPath, '--workspace', mixWs]);
    const mix = ['--workspace', mixWs, '--task', 'T1', '--owner', 'editor'];
    const pinned = JSON.parse(run(['claim', ...mix]).stdout).baseline;
    const finishMix = workspace => run(['record', '--workspace', workspace, '--task', 'T1', '--owner', 'editor', '--status', 'done',
      '--handoff', writeHandoff(workspace, 'T1'), '--changed-files', 'src/refund/first.ts,src/refund/second.ts']);
    gitAt('switch', '-qc', 'unrelated');
    record('switching branch requires a new assignment', finishMix(mixWs).code === 1);
    gitAt('switch', '-q', pinned.branch);
    gitAt('commit', '--amend', '-qm', 'rewritten history');
    record('rewritten history is rejected', finishMix(mixWs).stderr.includes('Commit history changed'));
    gitAt('switch', '-q', 'unrelated');
    const nextWs = path.join(tmp, 'mixed-scope');
    run(['init', '--root', committed, '--plan', planPath, '--workspace', nextWs]);
    run(['claim', '--workspace', nextWs, '--task', 'T1', '--owner', 'editor']);
    fs.writeFileSync(path.join(committed, 'src/refund/first.ts'), 'first');
    gitAt('add', 'src/refund/first.ts');
    gitAt('commit', '-qm', 'first part');
    fs.writeFileSync(path.join(committed, 'src/refund/second.ts'), 'second');
    const mixed = finishMix(nextWs);
    record('mixed pending and committed paths are both required', mixed.code === 0 && JSON.parse(mixed.stdout).evidence.kind === 'mixed', mixed.stderr);

    // A rename must declare both endpoints, including the removed path.
    const moved = path.join(tmp, 'renamed');
    const renameWs = path.join(tmp, 'rename-state');
    fs.mkdirSync(moved);
    const git = (...args) => execFileSync('git', ['-C', moved, ...args], { stdio: 'pipe' });
    git('init', '-q');
    fs.writeFileSync(path.join(moved, 'old.ts'), 'export const old = 42;');
    git('add', 'old.ts');
    git('-c', 'user.name=fixture', '-c', 'user.email=fixture@example.invalid', '-c', 'commit.gpgSign=false', 'commit', '-qm', 'fixture');
    git('mv', 'old.ts', 'new.ts');
    const renamePlan = writePlan(path.join(tmp, 'rename-plan'), { goal: 'rename', integrationBranch: 'feature/edit',
      tasks: [{ id: 'A', type: 'worker', scopedGoal: 'rename file', acceptance: ['paths match'] }] });
    record('initialize uncapped task graph', run(['init', '--plan', renamePlan, '--root', moved, '--workspace', renameWs]).code === 0);
    const planned = JSON.parse(run(['spawn-plan', '--workspace', renameWs]).stdout);
    record('optional dependencies default to an empty list', planned.items[0].blockedBy.length === 0);
    const claim = ['--workspace', renameWs, '--task', 'A', '--owner', 'editor'];
    record('worker claims rename', run(['claim', ...claim]).code === 0);
    const rename = ['record', ...claim, '--status', 'done', '--handoff', writeHandoff(renameWs, 'A'), '--changed-files'];
    record('renamed source must be declared', run([...rename, 'new.ts']).code === 1);
    record('matching rename succeeds', run([...rename, 'old.ts,new.ts']).code === 0);

    const subfolder = path.join(committed, 'src');
    const subWs = path.join(tmp, 'sub-scope');
    run(['init', '--root', subfolder, '--plan', planPath, '--workspace', subWs]);
    const subClaim = ['claim', '--workspace', subWs, '--task', 'T1', '--owner', 'worker'];
    record('a subdirectory cannot impersonate an entire task worktree', run(subClaim).code === 1);
    gitAt('switch', '-q', '--detach');
    record('detached subdirectories are refused as well', run(subClaim).code === 1);
    const initial = path.join(tmp, 'initial-repository');
    const initialWs = path.join(tmp, 'initial-work');
    const fresh = (...args) => execFileSync('git', ['-C', initial, '-c', 'user.name=fixture', '-c', 'user.email=test-local', '-c', 'commit.gpgSign=false', ...args]);
    fs.mkdirSync(initial);
    fresh('init', '-q');
    run(['init', '--root', initial, '--plan', renamePlan, '--workspace', initialWs]);
    const initialJob = ['--workspace', initialWs, '--task', 'A', '--owner', 'worker'];
    run(['claim', ...initialJob]);
    fs.writeFileSync(path.join(initial, 'first.ts'), 'first');
    fresh('add', 'first.ts');
    fresh('commit', '-qm', 'root commit');
    const initialResult = run(['record', ...initialJob, '--status', 'done', '--handoff', writeHandoff(initialWs, 'A'), '--changed-files', 'first.ts']);
    record('a first commit has an explicit null starting point', initialResult.code === 0 && JSON.parse(initialResult.stdout).evidence.base === null, initialResult.stderr);

    const plain = path.join(tmp, 'non-git');
    const plainWs = path.join(tmp, 'plain-state');
    fs.mkdirSync(plain);
    run(['init', '--root', plain, '--plan', renamePlan, '--workspace', plainWs]);
    const plainJob = ['--workspace', plainWs, '--task', 'A', '--owner', 'operator'];
    run(['claim', ...plainJob]);
    const plainResult = run(['record', ...plainJob, '--status', 'done', '--handoff', writeHandoff(plainWs, 'A'), '--changed-files', 'declared.js']);
    const plainEvidence = JSON.parse(plainResult.stdout || '{}').evidence;
    record('non-Git tasks are declarations without independent acceptance', plainEvidence?.kind === 'declared' &&
      plainEvidence.changedFiles[0] === 'declared.js' && plainEvidence.acceptance === 'unverified', plainResult.stderr);

    // Render sanitizes ids.
    const renderPlan = writePlan(path.join(tmp, 'render'), {
      schema: 2,
      goal: 'x',
      integrationBranch: 'feature/render',
      tasks: [{ id: 'T1 weird"id', type: 'worker', scopedGoal: 'x', acceptance: ['y'], blockedBy: [] }],
    });
    const renderWs = path.join(tmp, 'render', 'ws');
    run(['init', '--plan', renderPlan, '--workspace', renderWs]);
    const render = run(['render', '--workspace', renderWs]);
    record('render emits mermaid', render.stdout.includes('flowchart TD'), render.stdout);
    record('render sanitizes unsafe ids', !render.stdout.includes('T1 weird"id') && render.stdout.includes("weird'id"), render.stdout);

    const leaseArgs = ['--workspace', renderWs, '--task', 'T1 weird"id', '--owner', 'worker'];
    record('record running uses the normal claim gate', run(['record', ...leaseArgs, '--status', 'running']).code === 0);
    const leaseState = path.join(renderWs, 'state.json');
    const expired = JSON.parse(fs.readFileSync(leaseState, 'utf8'));
    expired.tasks['T1 weird"id'].lease.expires_at = new Date(0).toISOString();
    fs.writeFileSync(leaseState, JSON.stringify(expired));
    record('heartbeat cannot revive an expired lease', run(['heartbeat', ...leaseArgs]).code === 1);
    record('expired lease can be reclaimed', run(['claim', ...leaseArgs]).code === 0);

    // Each task names the host that should run it; a missing host inherits --host.
    const hostPlan = writePlan(path.join(tmp, 'hosts'), {
      goal: 'x',
      integrationBranch: 'feature/hosts',
      tasks: [
        { id: 'H1', type: 'worker', host: 'codex', model: 'gpt-x', scopedGoal: 'a', acceptance: ['y'], blockedBy: [] },
        { id: 'H2', type: 'worker', host: 'antigravity', scopedGoal: 'b', acceptance: ['y'], blockedBy: [] },
        { id: 'H3', type: 'verifier', host: 'human', verifies: 'H1', scopedGoal: 'c', acceptance: ['y'], blockedBy: ['H1'] },
        { id: 'H4', type: 'worker', scopedGoal: 'd', acceptance: ['y'], blockedBy: [] },
      ],
    });
    record('task host and model validate', run(['validate', '--plan', hostPlan]).code === 0);
    for (const [patch, field] of [[{ host: 'cursor' }, 'host'], [{ host: '' }, 'host'], [{ model: ' ' }, 'model'], [{ model: 7 }, 'model'],
      [{ host: 'human', model: 'gpt-x' }, 'model'], [{ model: 'gpt-x' }, 'model']]) {
      const invalid = writePlan(path.join(tmp, 'bad-host'), { goal: 'x', integrationBranch: 'feature/bad',
        tasks: [{ id: 'A', type: 'worker', scopedGoal: 'x', acceptance: ['y'], blockedBy: [], ...patch }] });
      const refused = run(['validate', '--plan', invalid]);
      record('bad field is rejected: ' + JSON.stringify(patch), refused.code === 1 && refused.stdout.includes(`tasks[0].${field} `));
    }
    const hostWs = path.join(tmp, 'hosts', 'ws');
    run(['init', '--plan', hostPlan, '--workspace', hostWs]);
    const plan = run(['spawn-plan', '--workspace', hostWs, '--host', 'claude']);
    record('spawn plan is valid JSON', plan.code === 0, plan.stderr);
    const byId = Object.fromEntries(JSON.parse(plan.stdout).items.map((item) => [item.taskId, item]));
    record('declared host wins over the --host default', byId.H1.host === 'codex' && byId.H2.host === 'antigravity');
    record('a task without host inherits the --host default', byId.H4.host === 'claude');
    record('declared model is passed through and not invented', byId.H1.model === 'gpt-x' && byId.H2.model === undefined && byId.H4.model === undefined);
    record('unrunnable host tasks stay out of the plan', byId.H3 === undefined);
    record('each item carries a handoff command for its own host', byId.H1.handoffCommand.includes("'codex'") && byId.H2.handoffCommand.includes("'antigravity'") &&
      byId.H4.handoffCommand.includes("'claude'") && !byId.H1.handoffCommand.includes('antigravity'));
    record('handoff arguments are passed as an argv array, not shell text', Array.isArray(byId.H1.handoffArgv) && byId.H1.handoffArgv.every((part) => typeof part === 'string'));
    record('without --host a task that declares no host is reported as auto, never guessed', JSON.parse(run(['spawn-plan', '--workspace', hostWs]).stdout).items.every((item) => item.host === (byId[item.taskId].host === 'claude' ? 'auto' : byId[item.taskId].host)));
    record('a human-hosted task is listed for a person, not dispatched', byId.H3 === undefined && run(['status', '--workspace', hostWs]).code === 0);

    // A failure carries a structured reason; credential and authorization blocks wait for a person.
    const blockPlan = writePlan(path.join(tmp, 'blocks'), {
      goal: 'x', integrationBranch: 'feature/blocks',
      tasks: [
        { id: 'B1', type: 'worker', host: 'codex', scopedGoal: 'a', acceptance: ['y'], blockedBy: [] },
        { id: 'B2', type: 'worker', scopedGoal: 'b', acceptance: ['y'], blockedBy: [] },
        { id: 'B3', type: 'worker', scopedGoal: 'c', acceptance: ['y'], blockedBy: [] },
        { id: 'B4', type: 'worker', scopedGoal: 'd', acceptance: ['y'], blockedBy: [] },
      ],
    });
    const blockWs = path.join(tmp, 'blocks', 'ws');
    run(['init', '--plan', blockPlan, '--workspace', blockWs]);
    const block = (task, extra) => run(['record', '--workspace', blockWs, '--task', task, '--status', 'failed', '--owner', 'w', ...extra]);
    run(['claim', '--workspace', blockWs, '--task', 'B1', '--owner', 'w']);
    record('an unknown block reason is refused', run(['record', '--workspace', blockWs, '--task', 'B1', '--status', 'failed', '--owner', 'w', '--blocked-by', 'mood']).code === 2);
    record('a block reason without an explanation is refused', block('B1', ['--blocked-by', 'capability']).code === 1);
    record('a block reason is stored with its explanation', block('B1', ['--blocked-by', 'capability', '--note', 'no apply_patch here']).code === 0 &&
      JSON.parse(fs.readFileSync(path.join(blockWs, 'state.json'), 'utf8')).tasks.B1.blockedBy?.reason === 'capability');
    record('a reason may also be recorded on a pending task', block('B2', ['--blocked-by', 'quota', '--note', 'rate limited', '--force']).code === 0);
    run(['claim', '--workspace', blockWs, '--task', 'B3', '--owner', 'w']);
    record('a credential block is recorded', block('B3', ['--blocked-by', 'credential', '--note', 'asked to write a live key']).code === 0);
    run(['claim', '--workspace', blockWs, '--task', 'B4', '--owner', 'w']);
    record('an authorization block is recorded', block('B4', ['--blocked-by', 'authorization', '--note', 'push not approved']).code === 0);
    const blockedState = JSON.parse(fs.readFileSync(path.join(blockWs, 'state.json'), 'utf8'));
    const held = (task) => blockedState.tasks[task].blockedBy?.human === true;
    record('credential and authorization blocks are flagged for a person', held('B3') && held('B4'));
    record('other blocks are not', !held('B1') && !held('B2'));
    for (const task of ['B3', 'B4']) {
      record(`a ${task === 'B3' ? 'credential' : 'authorization'} block cannot be re-claimed by an agent: ` + task,
        run(['claim', '--workspace', blockWs, '--task', task, '--owner', 'agent-2']).code === 1 &&
          !JSON.parse(run(['next', '--workspace', blockWs]).stdout).runnable.some((item) => item.id === task));
    }
    record('a non-human block can be retried by an agent', run(['claim', '--workspace', blockWs, '--task', 'B1', '--owner', 'agent-2']).code === 0);
    const forced = run(['claim', '--workspace', blockWs, '--task', 'B3', '--owner', 'agent-2', '--force']);
    record('--force does not release a human-held block', forced.code !== 0 && forced.stderr.includes('held for a person'));
    const forceOverwrite = run(['record', '--workspace', blockWs, '--task', 'B3', '--status', 'failed', '--owner', 'agent-2', '--force', '--blocked-by', 'other', '--note', 'bypass attempt']);
    record('record --force cannot overwrite a human-held block', forceOverwrite.code === 1 && forceOverwrite.stderr.includes('held for a person'));
    const waiting = JSON.parse(run(['status', '--workspace', blockWs]).stdout).needsHuman ?? [];
    record('status lists what is waiting for a person, with the reason', JSON.stringify(waiting.map((entry) => entry.id).sort()) === JSON.stringify(['B3', 'B4']) &&
      waiting.every((entry) => typeof entry.reason === 'string' && typeof entry.note === 'string'));
    const unapprovedResolve = run(['record', '--workspace', blockWs, '--task', 'B3', '--status', 'failed', '--owner', 'human', '--resolve-block', '--note', 'self-claimed human']);
    record('self-claimed --owner human without terminal authorization is refused', unapprovedResolve.code === 1 && unapprovedResolve.stderr.includes('approve-block'));
    const trustScript = path.resolve(here, '../../shared/trust-cli.mjs');
    const trustEnv = { ...process.env, CRAFT_DATA_DIR: path.join(tmp, 'trust-data') };
    let grantOk = false;
    try {
      execFileSync(process.execPath, [trustScript, 'approve-block', '--root', blockWs], { encoding: 'utf8', env: trustEnv, stdio: ['ignore', 'pipe', 'pipe'] });
      grantOk = true;
    } catch { /* recorded below */ }
    record('user terminal approve-block grant succeeds', grantOk);
    const resolved = run(['record', '--workspace', blockWs, '--task', 'B3', '--status', 'failed', '--owner', 'human', '--resolve-block', '--note', 'owner granted use of this key'], trustEnv);
    record('a person with terminal grant resolves a human-held block', resolved.code === 0, resolved.stderr);
    record('an agent cannot resolve a human-held block', run(['record', '--workspace', blockWs, '--task', 'B4', '--status', 'failed', '--owner', 'agent-9', '--resolve-block'], trustEnv).code === 1);
    record('a released task is claimable again', run(['claim', '--workspace', blockWs, '--task', 'B3', '--owner', 'agent-2']).code === 0);

    for (const patch of [{ worktreePath: '' }, { acceptanceCommands: ['  '] }, { id: '../escape' }, { id: 'constructor' }, { id: 'a'.repeat(129) }]) {
      const invalid = writePlan(path.join(tmp, 'bad-task'), { ...goodPlan, tasks: [{ ...goodPlan.tasks[0], ...patch }] });
      record('bad task field is rejected: ' + Object.keys(patch)[0], run(['validate', '--plan', invalid]).code === 1);
    }
    // Invalid plans.
    const dupPath = writePlan(path.join(tmp, 'dup'), {
      goal: 'x',
      tasks: [
        { id: 'A', type: 'worker', scopedGoal: 'x', acceptance: ['y'], blockedBy: [] },
        { id: 'A', type: 'worker', scopedGoal: 'x', acceptance: ['y'], blockedBy: [] },
      ],
    });
    record('duplicate id rejected', run(['validate', '--plan', dupPath]).code === 1);

    const cyclePath = writePlan(path.join(tmp, 'cycle'), {
      goal: 'x',
      tasks: [
        { id: 'A', type: 'worker', scopedGoal: 'x', acceptance: ['y'], blockedBy: ['B'] },
        { id: 'B', type: 'worker', scopedGoal: 'x', acceptance: ['y'], blockedBy: ['A'] },
      ],
    });
    const cycle = run(['validate', '--plan', cyclePath]);
    record('dependency cycle rejected', cycle.code === 1 && cycle.stdout.includes('cycle'), cycle.stdout);

    const missingPath = writePlan(path.join(tmp, 'missing'), {
      goal: 'x',
      tasks: [{ id: 'A', type: 'worker', scopedGoal: 'x', blockedBy: [] }],
    });
    record('missing acceptance rejected', run(['validate', '--plan', missingPath]).code === 1);

    const badVerifierPath = writePlan(path.join(tmp, 'badverifier'), {
      goal: 'x',
      tasks: [{ id: 'A', type: 'verifier', verifies: 'NOPE', scopedGoal: 'x', acceptance: ['y'], blockedBy: [] }],
    });
    record('verifier referencing unknown task rejected', run(['validate', '--plan', badVerifierPath]).code === 1);

    const badBasePath = writePlan(path.join(tmp, 'badbase'), {
      goal: 'x',
      baseBranch: '',
      tasks: [{ id: 'A', type: 'worker', scopedGoal: 'x', acceptance: ['y'], blockedBy: [] }],
    });
    record('empty baseBranch rejected', run(['validate', '--plan', badBasePath]).code === 1);

    // Eligibility gates (ultracode-style opt-in).
    const badEligibilityPath = writePlan(path.join(tmp, 'badeligibility'), {
      goal: 'x',
      integrationBranch: 'feature/x',
      tasks: [{ id: 'A', type: 'worker', scopedGoal: 'x', acceptance: ['y'], blockedBy: [] }],
    }, { eligibility: { userOptedIn: false } });
    const badEligibility = run(['validate', '--plan', badEligibilityPath]);
    record('orchestration eligibility is opt-in', badEligibility.code === 1 && badEligibility.stdout.includes('userOptedIn'), badEligibility.stdout);
    const noIntegrationPath = writePlan(path.join(tmp, 'nointegration'), {
      goal: 'x',
      tasks: [{ id: 'A', type: 'worker', scopedGoal: 'x', acceptance: ['y'], blockedBy: [] }],
    });
    record('integrationBranch is required', run(['validate', '--plan', noIntegrationPath]).code === 1);

    const legacySchemaPath = writePlan(path.join(tmp, 'legacyschema'), {
      schema: 1,
      goal: 'x',
      integrationBranch: 'feature/x',
      tasks: [{ id: 'A', type: 'worker', scopedGoal: 'x', acceptance: ['y'], blockedBy: [] }],
    });
    record('legacy schema-1 plans are rejected', run(['validate', '--plan', legacySchemaPath]).code === 1 && run(['validate', '--plan', legacySchemaPath]).stdout.includes('plan.schema'), legacySchemaPath);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }

  const failed = results.filter((r) => !r.ok).length;
  console.log(`\n${results.length - failed}/${results.length} passed`);
  process.exitCode = failed === 0 ? 0 : 1;
}

try {
  main();
} catch (err) {
  if (err instanceof UsageError) {
    console.error(`test-orchestrate: ${err.message}`);
    process.exit(2);
  }
  console.error(`test-orchestrate: unexpected error: ${err && err.stack ? err.stack : err}`);
  process.exit(2);
}