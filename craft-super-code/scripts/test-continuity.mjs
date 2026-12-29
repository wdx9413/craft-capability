import test from 'node:test';
import './fixtures/isolated-state.mjs';
import { slugifyTopic } from './lib/git-topology.mjs';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { runWorktreeCli } from './craft-worktree.mjs';
import { decideWriteGuard } from '../hooks/write-guard.mjs';
import { handleSessionStart } from '../hooks/session-start.mjs';

function fixture(t) {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'continuity-')));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 6 }));
  const root = path.join(tmp, 'repo');
  fs.mkdirSync(root);
  const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
  const cli = (cwd, ...args) => {
    const r = runWorktreeCli([...args, '--root', cwd, '--json']);
    if (r.exitCode) throw Error(r.output);
    return JSON.parse(r.output);
  };
  git(root, 'init', '-q', '-b', 'main');
  git(root, 'config', 'user.name', 'test');
  git(root, 'config', 'user.email', 'test-local');
  fs.writeFileSync(path.join(root, 'a.ts'), 'base');
  git(root, 'add', 'a.ts');
  git(root, 'commit', '-qm', 'base');
  return { tmp, root, cli, git };
}

test('shared identity, lease, partial staging, recovery and secret exclusions', (t) => {
  const { root, tmp, cli, git } = fixture(t);
  const task = cli(root, 'start', '--topic', '任务恢复', '--owner', 'alice');
  const wt = task.worktreePath;
  assert.match(task.branch, /^feat\/csc-\d{8}-任务恢复$/u);
  assert.equal(cli(wt, 'recent')[0].taskId, task.taskId);
  assert.throws(() => cli(root, 'resume', '--task', task.taskId, '--owner', 'bob'), /occupied/);
  const guard = decideWriteGuard({ cwd: wt, session_id: 'bob', hook_event_name: 'PreToolUse', tool_name: 'Write', tool_input: { file_path: path.join(wt, 'a.ts') } });
  assert.match(JSON.stringify(guard), /occupied/);
  fs.writeFileSync(path.join(wt, 'a.ts'), 'index');
  git(wt, 'add', 'a.ts');
  fs.writeFileSync(path.join(wt, 'a.ts'), 'working');
  fs.writeFileSync(path.join(wt, 'new.txt'), 'new');
  fs.writeFileSync(path.join(wt, '.env'), 'private');
  const point = cli(wt, 'checkpoint', '--owner', 'alice', '--next', 'verify recovery');
  assert.equal(point.snapshot.skipped, 1);
  assert.equal(cli(root, 'history', '--task', task.taskId).next, 'verify recovery');
  assert.throws(() => cli(root, 'cleanup', '--branch', task.branch, '--force', '--apply'), /REFUSED|occupied/);
  cli(wt, 'release', '--owner', 'alice');
  fs.rmSync(wt, { recursive: true, force: true, maxRetries: 5 });
  assert.equal(cli(root, 'doctor')[0].missing, true);
  const dest = path.join(tmp, 'recovered');
  const args = ['recover', '--task', task.taskId, '--path', dest];
  cli(root, ...args);
  assert.ok(!fs.existsSync(dest));
  cli(root, ...args, '--apply');
  assert.equal(git(dest, 'show', ':a.ts'), 'index');
  assert.equal(fs.readFileSync(path.join(dest, 'a.ts'), 'utf8'), 'working');
  assert.equal(fs.readFileSync(path.join(dest, 'new.txt'), 'utf8'), 'new');
  assert.ok(!fs.existsSync(path.join(dest, '.env')));
  assert.throws(() => cli(root, ...args, '--apply'), /exist/);
});

test('hooks checkpoint and preserve decisions after cleanup for Context distillation', async (t) => {
  const { root, tmp, cli, git } = fixture(t);
  const { decideStopGate } = await import('../hooks/stop-gate.mjs');
  const { CraftContextStore } = await import('../../craft-context/context-cli-store.ts');
  const a = cli(root, 'start', '--topic', 'cache correctness', '--ticket', 'WS-219');
  assert.match(a.branch, /^feat\/csc-\d{8}-cache-correctness$/u);
  assert.equal(a.ticket, 'WS-219');
  const wt = a.worktreePath;
  const input = { cwd: wt, session_id: 'a' };
  assert.match(JSON.stringify(handleSessionStart(input)), /task-/);
  assert.equal(cli(root, 'resolve', '--ticket', 'WS-219').branch, a.branch);
  assert.throws(() => cli(root, 'claim', '--task', a.taskId, '--owner', 'b'), /occupied/);
  fs.writeFileSync(path.join(wt, 'new.md'), 'draft');
  decideStopGate(input);
  const hist = cli(root, 'history', '--task', a.taskId);
  assert.equal(hist.snapshot.files, 1);
  assert.equal(hist.events.at(-1).kind, 'stop');
  git(wt, 'add', 'new.md');
  git(wt, 'commit', '-qm', 'cache');
  cli(wt, 'release', '--owner', 'a', '--decision', 'Validate cache keys against a stable project identifier');
  assert.throws(() => cli(root, 'cleanup', '--branch', a.branch, '--force', '--apply'), /NOT merged/);
  git(root, 'merge', '--ff-only', a.branch);
  assert.equal(cli(root, 'cleanup', '--branch', a.branch, '--dry-run').action, 'ask');
  assert.equal(cli(root, 'cleanup', '--branch', a.branch, '--apply').action, 'cleaned');
  assert.equal(cli(root, 'recent').length, 0);
  const archived = cli(root, 'list', '--all')[0];
  assert.ok(archived.archivedAt);
  assert.equal(archived.mergedInto, git(root, 'rev-parse', 'HEAD'));
  const store = new CraftContextStore(root, { globalDir: path.join(tmp, 'global') });
  const result = store.distill(undefined, a.taskId);
  assert.equal(result.count, 1);
  assert.equal(result.candidates[0].trustState, 'draft');
  assert.equal(result.candidates[0].evidenceRefs[0].taskId, a.taskId);
  assert.equal(store.distill(undefined, a.taskId).count, 1);
  assert.equal(store.search('cache').items.length, 0);
  assert.equal(cli(root, 'recover', '--task', a.taskId, '--snapshot', hist.snapshot.id).files, 1);
});

test('multiple topics, switching leases, deleted and untracked files, expired leases', (t) => {
  const { root, tmp, cli, git } = fixture(t);
  const a = cli(root, 'start', '--topic', 'billing retry', '--owner', 'first');
  const b = cli(root, 'start', '--topic', 'storage deadline');
  assert.equal(cli(root, 'resolve', '--topic', 'retry deadline').action, 'choose');
  assert.throws(() => cli(root, 'resume', '--owner', 'first'), /candidate count/);
  git(a.worktreePath, 'rm', '-q', 'a.ts');
  fs.writeFileSync(path.join(a.worktreePath, 'a.ts'), 'untracked');
  assert.equal(cli(a.worktreePath, 'resume', '--task', b.taskId, '--owner', 'first').branch, b.branch);
  const point = cli(root, 'history', '--task', a.taskId);
  assert.equal(point.events.at(-1).kind, 'switch');
  const dest = path.join(tmp, 'restored');
  cli(root, 'recover', '--task', a.taskId, '--apply', '--path', dest);
  assert.equal(git(dest, 'ls-files', 'a.ts'), '');
  assert.equal(fs.readFileSync(path.join(dest, 'a.ts'), 'utf8'), 'untracked');
  const file = path.join(root, '.git', 'craft', 'worktrees.json');
  const data = JSON.parse(fs.readFileSync(file, 'utf8'));
  data.tasks[1].lease.until = new Date(0).toISOString();
  data.tasks[1].updatedAt = new Date(0).toISOString();
  fs.writeFileSync(file, JSON.stringify(data));
  assert.ok(cli(root, 'doctor', '--days', '7').find((row) => row.dormant));
  assert.equal(cli(root, 'claim', '--task', b.taskId, '--owner', 'second').taskId, b.taskId);
});

test('manual branch discovery, stale task diagnostics, lease renewal and explicit external archive', async (t) => {
  const { root, tmp, cli, git } = fixture(t);
  const { checkOwner, hookTask, currentTaskId } = await import('./lib/continuity.mjs');
  const wt = path.join(tmp, 'external wt');
  git(root, 'worktree', 'add', '-q', '-b', 'feat/manual', wt);
  assert.equal(cli(root, 'doctor')[0].unregistered, true);
  const task = cli(root, 'register', '--branch', 'feat/manual', '--topic', 'external');
  assert.equal(currentTaskId(wt, task.branch), task.taskId);
  checkOwner(wt, 'alice', true);
  assert.throws(() => checkOwner(wt, 'bob'), /occupied/);
  assert.equal(hookTask(wt, {}, 'stop', { SC_CONTINUITY: 'off' }), undefined);
  assert.ok(!hookTask(wt, { sessionId: 'alice' }, 'compact', { SC_SNAPSHOT: 'off' }).snapshot);
  assert.throws(() => cli(root, 'archive', '--task', task.taskId), /occupied/);
  cli(wt, 'release', '--owner', 'alice');
  assert.throws(() => cli(root, 'archive', '--task', task.taskId), /live worktree/);
  git(root, 'worktree', 'remove', wt);
  git(root, 'branch', '-d', task.branch);
  assert.throws(() => cli(root, 'start', '--topic', 'external'), /Existing task/);
  assert.ok(cli(root, 'archive', '--task', task.taskId).archivedAt);
  assert.match(JSON.stringify(handleSessionStart({ cwd: root })), /Archived/);
  assert.throws(() => cli(root, 'resume', '--task', task.taskId, '--owner', 'a'), /archived/);
  assert.throws(() => cli(root, 'start', '--branch', 'missing', '--topic', 'test'), /no active/);
  assert.throws(() => cli(root, 'doctor', '--days', '0'), /Invalid days/);
  assert.throws(() => cli(root, 'recover', '--dry-run', '--apply'), /combine/);
  assert.throws(() => cli(root, 'start', '--dry-run'), /Unsupported/);
  assert.throws(() => cli(root, 'history', '--task'), /Missing value/);
  assert.throws(() => cli(root, 'recover', '--task', task.taskId, '--snapshot', 'wrong'), /No checkpoint/);
});

test('checkpoint records delivery summaries and blocks damaged snapshots and ignored file cleanup', async (t) => {
  const { root, tmp, cli, git } = fixture(t);
  const { writeTaskState, recordTaskEvidence } = await import('./lib/task-state.mjs');
  const task = cli(root, 'start', '--topic', 'verify changes');
  const wt = task.worktreePath;
  fs.writeFileSync(path.join(wt, '.gitignore'), '.craft/\ncache/\n');
  git(wt, 'add', '.gitignore');
  git(wt, 'commit', '-qm', 'exclude runtime');
  writeTaskState(wt, { taskId: task.taskId, branch: task.branch, planSummary: 'verification', acceptanceItems: ['test'], approved: true });
  recordTaskEvidence(wt, 'verify', { ok: true, at: new Date().toISOString() }, { taskId: task.taskId });
  recordTaskEvidence(wt, 'review', { verdict: 'LGTM' }, { taskId: task.taskId });
  fs.writeFileSync(path.join(wt, 'secret.txt'), 'password=fixture-value');
  fs.symlinkSync('a.ts', path.join(wt, 'link.ts'));
  const point = cli(wt, 'checkpoint', '--context', 'note_a,exp_b', '--decision', 'Review the evidence');
  assert.equal(point.verification, 'pass');
  assert.equal(point.review, 'LGTM');
  assert.equal(point.progress, 'verification');
  assert.equal(point.next, 'test');
  assert.equal(point.snapshot.skipped, 2);
  assert.deepEqual(point.contextIds, ['note_a', 'exp_b']);
  fs.unlinkSync(path.join(wt, 'secret.txt'));
  fs.unlinkSync(path.join(wt, 'link.ts'));
  fs.mkdirSync(path.join(wt, 'cache'));
  fs.writeFileSync(path.join(wt, 'cache', 'saved.txt'), 'keep');
  git(root, 'merge', '--ff-only', task.branch);
  assert.throws(() => cli(root, 'cleanup', '--branch', task.branch, '--apply'), /Ignored files/);
  assert.ok(fs.existsSync(path.join(wt, 'cache', 'saved.txt')));
  fs.writeFileSync(path.join(root, '.git', 'craft', 'objects', point.snapshot.id), 'tampered');
  assert.throws(() => cli(root, 'recover', '--task', task.taskId, '--path', path.join(tmp, 'new'), '--apply'), /Corrupt/);
  assert.equal(fs.existsSync(path.join(tmp, 'new')), false);
});

test('unpublished local merge cannot bypass tracked upstream retention', (t) => {
  const { root, cli, git } = fixture(t);
  git(root, 'branch', 'tracking');
  git(root, 'branch', '--set-upstream-to=tracking', 'main');
  const task = cli(root, 'start', '--topic', 'retain merge');
  git(task.worktreePath, 'commit', '--allow-empty', '-qm', 'ahead');
  git(root, 'merge', '--ff-only', task.branch);
  assert.throws(() => cli(root, 'cleanup', '--apply', '--branch', task.branch), /tracked upstream/);
  assert.ok(fs.existsSync(task.worktreePath));
});

test('short branch names only include tickets by explicit configuration and suffix on collision', (t) => {
  const { root, cli, git } = fixture(t);
  assert.equal(slugifyTopic(''), 'task');
  assert.match(cli(root, 'resolve').branch, /^feat\/csc-\d{8}-feature$/u);
  const args = ['resolve', '--topic', 'Context Evolution', '--ticket', 'WS-219'];
  const first = cli(root, ...args);
  assert.match(first.branch, /^feat\/csc-\d{8}-context-evolution$/u);
  assert.equal(cli(root, ...args).branch, first.branch);
  git(root, 'branch', first.branch);
  assert.equal(cli(root, ...args).branch, first.branch + '-2');
  fs.mkdirSync(first.worktreePath + '-2', { recursive: true });
  assert.equal(cli(root, ...args).branch, first.branch + '-3');
  const config = path.join(root, '.craft');
  fs.mkdirSync(config, { recursive: true });
  fs.writeFileSync(path.join(config, 'config.yaml'), 'git:\n  includeTicketInBranch: true\n');
  assert.match(cli(root, ...args).branch, /^feat\/csc-\d{8}-ws-219-context-evolution$/u);
  fs.writeFileSync(path.join(config, 'config.local.yaml'), 'git:\n  includeTicketInBranch: false\n');
  assert.equal(cli(root, ...args).branch, first.branch + '-3');
});

test('launch alone retains source lease until verified acceptance', async t => {
  const { root, git } = fixture(t);
  git(root, 'checkout', '-qb', 'feat/manual');
  const { hookTask, registry } = await import('./lib/continuity.mjs');
  const { runRollover } = await import('./craft-handoff.mjs');
  hookTask(root, { session_id: 'source' }, 'open', {});
  await assert.rejects(runRollover({ root }, { env: {} }), /from-session/);
  await assert.rejects(runRollover({ root, fromSession: 'other' }, { env: {} }), /occupied/);
  const before = registry(root)[0].lease;
  const { command, handoffPath, ticket } = await runRollover({
    root,
    host: 'codex',
    fromSession: 'source',
    data: JSON.stringify({ completed: ['step'], decisions: ['choice'] }),
  }, { env: {} });
  assert.ok(registry(root)[0].lease);
  const body = fs.readFileSync(path.isAbsolute(handoffPath) ? handoffPath : path.join(root, handoffPath), 'utf8');
  assert.match(body, /step/);
  assert.match(body, /choice/);
  // Shadow the host with a shell function so the test cannot launch a real session.
  const shell = process.platform === 'win32' ? 'sh.exe' : '/bin/sh';
  const result = execFileSync(shell, ['-c', `codex() { printf '%s\\n' "$SC_HANDOFF_FILE" "$1"; }\n${command}`], {
    env: { ...process.env, MSYS2_ARG_CONV_EXCL: '*' }, encoding: 'utf8',
  });
  assert.ok(result.includes(handoffPath));
  assert.ok(command.includes(root));
  assert.deepEqual(registry(root)[0].lease, before);
  assert.ok(result.includes(ticket));
  const accepted = await runRollover({ root, accept: ticket, fromSession: 'target' }, { env: {} });
  assert.equal(accepted.mode, 'accepted');
  assert.notEqual(registry(root)[0].lease.key, before.key);
});

test('explicit resume follows a Git worktree move only for the same owner and unchanged HEAD', t=>{
  const {root,tmp,cli,git}=fixture(t);
  const task=cli(root,'start','--topic','knowledge','--owner','alice');
  const next=path.join(tmp,'relocated');
  git(root,'worktree','move',task.worktreePath,next);
  assert.throws(()=>cli(next,'resume','--task',task.taskId,'--owner','bob'),/occupied/);
  assert.throws(()=>cli(root,'resume','--task',task.taskId,'--owner','alice'),/missing/);
  const updated=cli(next,'resume','--task',task.taskId,'--owner','alice');
  assert.equal(updated.worktreePath, fs.realpathSync.native(next));
  assert.equal(cli(next, 'list').find(t => t.taskId === task.taskId).moved, false);
  assert.equal(updated.taskId,task.taskId);
  const other=path.join(tmp,'other');
  git(root,'worktree','move',next,other);
  git(other,'commit','--allow-empty','-qm','changed');
  assert.throws(()=>cli(other,'resume','--task',task.taskId,'--owner','alice'),/missing/);
});

test('retire only closes a vanished branch with matching mainline content and retains recovery history', t=>{
  const {root,cli,git}=fixture(t);
  const task=cli(root,'start','--topic','retire vanished','--owner','alice');
  const wt=task.worktreePath;
  const args=['retire','--task',task.taskId];
  assert.throws(()=>cli(root,'retire'),/Specify --task/);
  assert.throws(()=>cli(root,...args,'--apply'),/occupied/);
  fs.writeFileSync(path.join(wt,'a.ts'),'next');
  git(wt,'commit','-qam','new content');
  const head=git(wt,'rev-parse','HEAD');
  fs.writeFileSync(path.join(wt,'note.txt'),'retain this local draft');
  const released=cli(wt,'release','--owner','alice');
  assert.throws(()=>cli(root,...args,'--apply'),/worktree/);
  fs.unlinkSync(path.join(wt,'note.txt'));
  git(root,'worktree','remove',wt);
  assert.throws(()=>cli(root,...args,'--apply'),/branch exists/);
  git(root,'branch','-D',task.branch);
  assert.throws(()=>cli(root,...args,'--apply'),/ancestor/);
  assert.throws(()=>cli(root,...args,'--equivalent','main'),/commit/);
  assert.throws(()=>cli(root,...args,'--equivalent',git(root,'rev-parse','HEAD')),/different/);
  fs.writeFileSync(path.join(root,'a.ts'),'next');
  git(root,'commit','-qam','equivalent content');
  const proof=git(root,'rev-parse','HEAD');
  assert.notEqual(proof,head);
  args.push('--equivalent',proof);
  assert.equal(cli(root,...args).applied,false);
  assert.equal(cli(root,'list')[0].taskId,task.taskId);
  assert.equal(cli(root,...args,'--apply').applied,true);
  assert.deepEqual(cli(root,'list'),[]);
  const history=cli(root,'history','--task',task.taskId);
  assert.equal(history.retiredAgainst,proof);
  assert.equal(history.mergedAt,undefined);
  assert.equal(history.snapshot.id,released.snapshot.id);
  assert.deepEqual(cli(root,'recover','--task',task.taskId).paths,['note.txt']);
  assert.equal(git(root,'rev-parse','refs/craft/checkpoints/'+released.snapshot.id),head);
  const restored = path.join(path.dirname(root),'restored');
  cli(root,'recover','--task',task.taskId,'--path',restored,'--apply');
  assert.equal(fs.readFileSync(path.join(restored,'note.txt'),'utf8'),'retain this local draft');
});

test('retire accepts an ancestor without claiming its unobserved files were merged', t=>{
  const {root,cli,git}=fixture(t);
  const task=cli(root,'start','--topic','old record');
  git(root,'worktree','remove',task.worktreePath);
  git(root,'branch','-d',task.branch);
  assert.equal(cli(root,'retire','--task',task.taskId,'--apply').applied,true);
  assert.ok(cli(root,'history','--task',task.taskId).archivedAt);
});
