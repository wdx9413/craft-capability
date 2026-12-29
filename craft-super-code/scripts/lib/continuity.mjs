import { loadGitTopologyConfig, protectedBranch } from './git-topology.mjs';
import path from 'node:path';
import os from 'node:os';
import fs from 'node:fs';
import { randomUUID } from 'node:crypto';
import { git, directory, atomic, digest, capture, recover, sensitive } from './worktree-snapshot.mjs';
import { resolveRuntimeTmpDir } from './runtime-paths.mjs';
import { settleTaskContext } from './context-settlement.mjs';

const now = () => new Date().toISOString();
const text = (value) => (sensitive(String(value)) ? '[redacted]' : String(value || '').replace(/[\r\n\x00-\x1f]+/gu, ' ').trim().slice(0, 320));
const active = (tasks, branch) => tasks.find((t) => t.branch === branch && !t.archivedAt);
const ownerKey = (owner) => (owner ? digest(String(owner)).slice(0, 24) : null);
const occupied = (task, owner) => task?.lease && Date.parse(task.lease.until) > Date.now() && task.lease.key !== ownerKey(owner);
const branchOf = (root) => git(root, 'branch', '--show-current');
// Windows: fs.realpathSync leaves 8.3 short names (ADMINI~1) unexpanded while
// git and fs.realpathSync.native return long names; canonicalize before comparing.
export const canon = (p) => { try { return fs.realpathSync.native(p); } catch { return fs.realpathSync(p); } };
export function sameWorktree(a, b) {
  return Boolean(a && b && fs.existsSync(a) && fs.existsSync(b) && canon(a) === canon(b));
}
const common = (root) => canon(git(root, 'rev-parse', '--path-format=absolute', '--git-common-dir'));
const storePath = (root, write) => directory(common(root), 'craft', write);

function load(dir) {
  const file = path.join(dir, 'worktrees.json');
  const stat = fs.lstatSync(file, { throwIfNoEntry: false });
  if (!stat) return [];
  if (!stat.isFile()) throw Error('Unsafe registry');
  const data = JSON.parse(fs.readFileSync(file, 'utf8'));
  if (data.version !== 1 || !Array.isArray(data.tasks)) throw Error('Unsupported registry');
  return data.tasks;
}

export function currentTaskId(root, branch) {
  if (!branch || !fs.existsSync(path.join(root, '.git'))) return null;
  const task = active(registry(root), branch);
  return sameWorktree(task?.worktreePath, root) ? task.taskId : null;
}

export function registry(root) {
  return load(storePath(root, false));
}

const LOCK_STALE_MS = 15_000;
const LOCK_RETRIES = 5;
const LOCK_BACKOFF_MS = 30;
const SLEEP_BUF = new Int32Array(new SharedArrayBuffer(4));

function sleepSync(ms) {
  Atomics.wait(SLEEP_BUF, 0, 0, ms);
}

function isPidAlive(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === 'EPERM';
  }
}

function acquireLock(lock) {
  const token = `${process.pid}:${Date.now()}:${randomUUID().slice(0, 8)}`;
  let lastError;
  for (let attempt = 0; attempt <= LOCK_RETRIES; attempt += 1) {
    try {
      fs.writeFileSync(lock, token, { flag: 'wx', mode: 0o600 });
      return token;
    } catch (err) {
      if (err?.code !== 'EEXIST') throw err;
      lastError = err;
      let recovered = false;
      try {
        const stat = fs.lstatSync(lock);
        const raw = fs.readFileSync(lock, 'utf8').trim();
        const pid = Number(raw.split(':')[0]);
        const ageMs = Date.now() - stat.mtimeMs;
        if (ageMs > LOCK_STALE_MS || (Number.isSafeInteger(pid) && pid > 0 && !isPidAlive(pid))) {
          fs.unlinkSync(lock);
          recovered = true;
        }
      } catch (inspectErr) {
        if (inspectErr?.code === 'ENOENT') recovered = true;
      }
      if (recovered) {
        try {
          fs.writeFileSync(lock, token, { flag: 'wx', mode: 0o600 });
          return token;
        } catch (retryErr) {
          if (retryErr?.code !== 'EEXIST') throw retryErr;
          lastError = retryErr;
        }
      }
      if (attempt < LOCK_RETRIES) sleepSync(LOCK_BACKOFF_MS * (attempt + 1));
    }
  }
  throw lastError || Error(`Failed to acquire lock: ${lock}`);
}

function releaseLock(lock, token) {
  try {
    if (fs.readFileSync(lock, 'utf8').trim() === token) fs.unlinkSync(lock);
  } catch { /* already released or replaced */ }
}

function transaction(root, fn) {
  const dir = storePath(root, true);
  const lock = path.join(dir, 'writer.lock');
  const token = acquireLock(lock);
  try {
    const tasks = load(dir);
    const save = () => atomic(path.join(dir, 'worktrees.json'), JSON.stringify({ version: 1, tasks }));
    const value = fn(tasks, dir, save);
    save();
    return value;
  } finally {
    releaseLock(lock, token);
  }
}

function event(task, kind) {
  task.updatedAt = now();
  task.events.push({ kind,
    at: task.updatedAt,
    head: task.head,
    point: task.snapshot?.id,
    verification: task.verification,
    review: task.review,
    progress: task.progress,
    next: task.next });
}
function fresh(root, branch, worktreePath, opts) {
  const head = git(root, 'rev-parse', '--verify', `refs/heads/${branch}`);
  const taskId = `task-${randomUUID().slice(0, 12)}`;
  return { taskId,
    branch,
    worktreePath,
    topic: text(opts.topic || branch),
    demandType: opts.demandType || 'feature',
    baseSha: head,
    head,
    createdAt: now(),
    events: [],
    points: [],
    decisions: [],
    contextIds: [] };
}

function update(task, opts) {
  if (occupied(task, opts.owner)) throw Error(`Task occupied by another session until ${task.lease.until}`);
  if (opts.owner) task.lease = { key: ownerKey(opts.owner), host: text(opts.host || 'cli'), until: new Date(Date.now() + 30 * 60 * 1000).toISOString() };
  for (const key of ['progress', 'next', 'ticket', 'topic']) if (opts[key]) task[key] = text(opts[key]);
  if (opts.decision && !task.decisions.includes(text(opts.decision))) task.decisions.push(text(opts.decision));
  if (opts.context) task.contextIds = [...new Set([...task.contextIds, ...opts.context.split(',').filter((id) => /^[\w-]{1,80}$/u.test(id))])];
}

function verifyPath(root, task) {
  const wt = task.worktreePath;
  if (!wt || !fs.existsSync(wt) || common(root) !== common(wt) || branchOf(wt) !== task.branch ||
      canon(wt) !== canon(git(wt, 'rev-parse', '--show-toplevel'))) throw Error('Worktree missing or branch changed; use doctor');
  return wt;
}

function observe(root, task) {
  const wt = verifyPath(root, task);
  task.head = git(wt, 'rev-parse', 'HEAD');
  task.lastCommitAt = git(wt, 'log', '-1', '--format=%cI');
  task.dirtyCount = git(wt, 'status', '--porcelain', '--untracked-files=all', '-z').split('\0').filter(Boolean).length;
  const tmp = resolveRuntimeTmpDir(wt);
  const read = (name) => {
    try {
      const file = name + '.json';
      const runtime = path.join(tmp, file);
      const current = fs.existsSync(runtime);
      const target = current ? runtime : path.join(wt, '.craft', 'tmp', file);
      const expected = current ? canon(tmp) : path.join(canon(wt), '.craft', 'tmp');
      if (canon(target) !== path.join(expected, file)) return {};
      const stat = fs.lstatSync(target, { throwIfNoEntry: false });
      if (!stat?.isFile() || stat.size > 512 * 1024) return {};
      return JSON.parse(fs.readFileSync(target, 'utf8')) ?? {};
    } catch { return {}; }
  };
  const gate = read('task-gate');
  if (gate.taskId && gate.branch === task.branch) {
    task.gateId = text(gate.taskId);
    task.delivery = text(gate.deliveryStatus);
    const state = /^[a-zA-Z0-9_-][a-zA-Z0-9_.-]{0,127}$/u.test(gate.taskId) ? read(`tasks/${gate.taskId}/state`) : {};
    if (!task.progress) task.progress = text(state.planSummary);
    if (!task.next && Array.isArray(state.acceptanceItems)) task.next = text(state.acceptanceItems.join(', '));
    const verify = read('verify-last');
    const review = read('review-last');
    if (verify.taskId === gate.taskId && verify.planHash === gate.planHash) {
      task.verification = verify.ok === true ? 'pass' : 'fail';
      task.verifiedAt = text(verify.at);
    }
    if (review.taskId === gate.taskId && review.planHash === gate.planHash) task.review = text(review.verdict);
  }
  return wt;
}

function checkpoint(root, dir, task, kind) {
  const wt = observe(root, task);
  if (kind === 'switch' && process.env.SC_SNAPSHOT === 'off') {
    event(task, kind);
    return;
  }
  const point = capture(wt, dir, task);
  task.snapshot = point;
  if (!task.points.some((p) => p.id === point.id)) task.points.push(point);
  event(task, kind);
}

export function startTask(root, plan, opts) {
  return transaction(root, (tasks, dir, save) => {
    if (tasks.some((t) => !t.archivedAt && (t.topic === text(opts.topic) || (opts.ticket && t.ticket === opts.ticket)))) {
      throw Error('Existing task; inspect doctor before starting');
    }
    const base = git(root, 'rev-parse', '--verify', '--end-of-options', `${plan.baseBranch}^{commit}`);
    git(root, 'worktree', 'add', '-q', '-b', plan.branch, plan.worktreePath, base);
    const task = fresh(root, plan.branch, canon(plan.worktreePath), opts);
    update(task, opts);
    event(task, 'start');
    tasks.push(task);
    save();
    observe(root, task);
    return task;
  });
}

export function register(root, opts) {
  return transaction(root, (tasks) => {
    const wt = canon(path.resolve(root, opts.worktreePath || '.'));
    const task = active(tasks, opts.branch) ?? fresh(root, opts.branch, wt, opts);
    if (fs.existsSync(task.worktreePath) && canon(task.worktreePath) !== wt) throw Error('Branch is already registered elsewhere');
    update(task, opts);
    task.worktreePath = wt;
    observe(root, task);
    event(task, 'register');
    if (!tasks.includes(task)) tasks.push(task);
    return task;
  });
}

export function ownerFor(input, env = process.env) {
  return env.SC_SESSION_ID || input?.session_id || input?.sessionId || input?.conversationId;
}

export function rolloverDir(env) {
  return path.join(env.XDG_STATE_HOME || path.join(os.homedir(), '.local/state'), 'craft', 'rollover');
}

// Session-scoped markers live outside observed repositories. An explicit claim
// changes the lease fingerprint, so a previous observation cannot block its owner.
export function observationFile(env, owner, root, fingerprint) {
  const key = digest(JSON.stringify([owner, canon(root), fingerprint]));
  return path.join(rolloverDir(env), key + '.readonly');
}

function checkObservation(env, owner, root, task) {
  if (!owner || !task?.lease || task.lease.key === ownerKey(owner)) return;
  const file = observationFile(env, owner, root, digest(JSON.stringify([task.taskId, task.lease])));
  if (fs.lstatSync(file, {throwIfNoEntry:false})) throw Error('Handoff is read-only for this repository. Review the original task before claiming it.');
}

export function checkOwner(root, owner, renew = false, env = process.env) {
  if (!fs.existsSync(path.join(root, '.git'))) return;
  const tasks = registry(root);
  if (!tasks.length) return;
  const task = active(tasks, branchOf(root));
  if (renew) checkObservation(env, owner, root, task);
  if (occupied(task, owner)) throw Error(`Worktree occupied by another session until ${task.lease.until}`);
  if (renew && owner && task && (!task.lease || Date.parse(task.lease.until) - Date.now() < 15 * 60 * 1000)) {
    transaction(root, (rows) => update(active(rows, task.branch), { owner }));
  }
}

export function hookTask(root, input, kind, env = process.env, protectedBranches = [], hostHint) {
  if (env.SC_CONTINUITY === 'off' || !fs.existsSync(path.join(root, '.git'))) return;
  const branch = branchOf(root);
  if (!branch || protectedBranches.includes(branch)) return;
  if (protectedBranch(loadGitTopologyConfig(root), branch)) return;
  const owner = ownerFor(input, env);
  return transaction(root, (tasks, dir) => {
    const wt = canon(root);
    const task = active(tasks, branch) ?? fresh(root, branch, wt, {});
    if (!fs.existsSync(task.worktreePath) || canon(task.worktreePath) !== wt) throw Error('Worktree path changed; check doctor');
    task.worktreePath = wt;
    checkObservation(env, owner, root, task);
    // A hook must not silently transfer a live lease to a different host
    // that happens to reuse the same session ID. Check before renewing it.
    let host = hostHint;
    if (!host && input?.hookEventName) host = 'antigravity';
    if (!host && (env.CLAUDE_PLUGIN_ROOT || env.CLAUDECODE || env.CLAUDE_SESSION_ID)) host = 'claude';
    if (!host && (env.CODEX_HOME || env.CODEX_THREAD_ID)) host = 'codex';
    const existing = task.lease?.key === ownerKey(owner) && Date.parse(task.lease.until) > Date.now();
    if (existing && host && task.lease.host !== 'cli' && task.lease.host !== host) return;
    update(task, { owner, host: host || (existing && task.lease.host) || 'cli' });
    if (kind === 'open' || env.SC_SNAPSHOT === 'off') {
      observe(root, task);
      event(task, kind);
    } else checkpoint(root, dir, task, kind);
    if (!tasks.includes(task)) tasks.push(task);
    if (kind === 'stop') settleTaskContext(wt, task.gateId, owner, { env, input, managed: task });
    return task;
  });
}

export function taskList(root, worktrees = [], days = 14) {
  return registry(root).map((task) => {
    const wt = task.archivedAt ? undefined : worktrees.find((w) => w.branch === task.branch);
    const missing = !task.archivedAt && (!wt || !wt.available);
    const changed = !!wt && !task.archivedAt && !task.head.startsWith(wt.head);
    const expiredLease = !!task.lease && !occupied(task);
    const dormant = !task.archivedAt && Date.now() - Date.parse(task.updatedAt) > days * 86400000;
    return { ...task,
      missing,
      dormant,
      changed,
      expiredLease,
      dirtyCount: wt?.dirtyCount ?? task.dirtyCount,
      merged: wt?.mergedToMain ?? Boolean(task.mergedAt),
      livePath: wt?.path,
      occupied: !!occupied(task),
      moved: !!wt?.available && !sameWorktree(wt.path, task.worktreePath) };
  }).sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
}

// Retire only the registry entry. Keep all checkpoints, including unfinished drafts.
function retire(root, tasks, opts, state) {
  if (!opts.task) throw Error('Specify --task');
  const task = tasks.find(t => t.taskId === opts.task && !t.archivedAt);
  if (!task) throw Error('Active task not found');
  if (occupied(task)) throw Error('Task occupied');
  if (state.worktrees.some(w => w.branch === task.branch) ||
      fs.lstatSync(task.worktreePath, {throwIfNoEntry:false})) throw Error('Task worktree still exists');
  git(root, 'check-ref-format', '--branch', task.branch);
  if (git(root, 'for-each-ref', '--format=%(refname)', 'refs/heads/'+task.branch)) throw Error('Local branch exists');
  const proof = opts.equivalent ?? task.head;
  for (const ref of [task.head, proof]) {
    if (!/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/u.test(ref) || git(root,'cat-file','-t',ref)!=='commit')
      throw Error('Expected a full commit ID');
  }
  const main = git(root,'rev-parse','refs/heads/'+state.config.mainBranch);
  git(root,'merge-base','--is-ancestor',proof,main);
  if (git(root,'rev-parse',proof+'^{tree}') !== git(root,'rev-parse',task.head+'^{tree}'))
    throw Error('Commit has a different tree');
  if (opts.apply) {
    task.retiredAgainst = proof;
    task.archivedAt = now();
    delete task.lease;
    event(task,'retired');
  }
  return {taskId:task.taskId,branch:task.branch,head:task.head,proof,main,snapshot:task.snapshot,applied:opts.apply};
}

export function taskCommand(root, cmd, opts, state) {
  if (['list', 'recent', 'doctor', 'history'].includes(cmd)) {
    let rows = taskList(root, state.worktrees, opts.days);
    if (cmd === 'list' || cmd === 'doctor') {
      for (const wt of state.worktrees) {
        if (wt.branch && !wt.isMainBranch && !wt.isEnvBranch && !wt.taskId) {
          rows.push({ branch: wt.branch, worktreePath: wt.path, unregistered: true, dirtyCount: wt.dirtyCount, missing: !wt.available });
        }
      }
    }
    if (opts.task || opts.branch) rows = rows.filter((t) => (opts.task ? t.taskId === opts.task : t.branch === opts.branch));
    if (cmd === 'history') return opts.task ? rows[0] ?? null : rows;
    if (cmd === 'doctor') rows = rows.filter((t) => t.unregistered || t.dormant || t.missing || t.moved || t.changed || t.expiredLease || t.snapshot?.skipped || t.occupied);
    else if (!opts.all) rows = rows.filter((t) => !t.archivedAt);
    return rows.slice(0, cmd === 'recent' ? 10 : undefined).map(({ events, points, ...info }) => info);
  }
  if (cmd === 'retire') {
    if (!opts.apply) return retire(root, registry(root), opts, state);
    return transaction(root, tasks => retire(root, tasks, opts, state));
  }
  if (cmd === 'recover' && !opts.apply) {
    const tasks = registry(root);
    const task = opts.task ? tasks.find((t) => t.taskId === opts.task) : active(tasks, opts.branch || state.currentBranch);
    if (!task) throw Error('Task not found');
    return recover(root, storePath(root, false), task, opts);
  }
  return transaction(root, (tasks, dir) => {
    const current = active(tasks, state.currentBranch);
    let task = opts.branch ? active(tasks, opts.branch) : current;
    if (opts.task) task = tasks.find((t) => t.taskId === opts.task);
    if (cmd === 'resume' && !opts.task && !opts.branch) {
      const candidates = tasks.filter((t) => !t.archivedAt && (!opts.topic || t.topic.includes(opts.topic)));
      if (candidates.length !== 1) throw Error(`Specify --task from recent; candidate count ${candidates.length}`);
      task = candidates[0];
    }
    if (!task) throw Error('Task not found');
    if (cmd === 'recover') return recover(root, dir, task, opts);
    if (cmd === 'archive') {
      if (task.archivedAt) return task;
      if (occupied(task)) throw Error('Task occupied; release before archive');
      if (state.worktrees.some((w) => w.branch === task.branch && w.available)) throw Error('Use cleanup for a live worktree');
      if (!task.snapshot || task.head !== task.snapshot.head) throw Error('Missing current checkpoint, refusing to archive');
      const ref = `refs/heads/${task.branch}`;
      if (git(root, 'for-each-ref', '--format=%(refname)', ref).split('\n').includes(ref) && git(root, 'rev-parse', ref) !== task.head) {
        throw Error('Branch advanced since checkpoint');
      }
      task.mergedInto = git(root, 'rev-parse', `refs/heads/${state.config.mainBranch}`);
      git(root, 'merge-base', '--is-ancestor', task.head, task.mergedInto);
      task.mergedAt = now();
      task.archivedAt = task.mergedAt;
      event(task, 'archived');
      return task;
    }
    if (task.archivedAt) throw Error('Task archived; use recover');
    if (['claim', 'resume'].includes(cmd) && !opts.owner) throw Error('--owner or SC_SESSION_ID required');
    // Git updates the worktree list on move. Never infer a handoff to a different session.
    const relocated = cmd === 'resume' && opts.task === task.taskId && current === task &&
      task.lease?.key === ownerKey(opts.owner) && task.worktreePath && !fs.existsSync(task.worktreePath) &&
      state.worktrees.some(w => w.available && w.branch === task.branch && sameWorktree(w.path, root)) &&
      git(root, 'rev-parse', 'HEAD') === task.head;
    update(task, opts);
    if (relocated) {
      task.worktreePath = canon(root);
      verifyPath(root, task);
      event(task, 'relocated');
    }
    if (cmd === 'checkpoint' || cmd === 'release') {
      checkpoint(root, dir, task, cmd);
      if (cmd === 'release') {
        settleTaskContext(task.worktreePath, task.gateId, opts.owner, { managed: task });
        delete task.lease;
      }
    } else {
      if (current && current !== task && cmd === 'resume') {
        update(current, { owner: opts.owner });
        checkpoint(root, dir, current, 'switch');
        settleTaskContext(current.worktreePath, current.gateId, opts.owner, { managed: current });
        delete current.lease;
      }
      observe(root, task);
      event(task, cmd);
    }
    return task;
  });
}

export function archiveBeforeRemoval(root, branch, wt, main, remove) {
  return transaction(root, (tasks, dir, save) => {
    const task = active(tasks, branch) ?? fresh(root, branch, wt?.path ?? null, {});
    if (occupied(task)) throw Error('Task occupied; release before cleanup');
    if (wt) {
      checkpoint(root, dir, task, 'archive_pending');
      if (task.dirtyCount || task.snapshot.files || task.snapshot.skipped) throw Error('Workspace changed');
      const ignored = git(wt.path, 'ls-files', '--others', '--ignored', '--exclude-standard', '-z');
      if (ignored.split('\0').some((f) => f && !/^\.craft\/tmp\/(?:tasks\/[\w.-]+\/)?(?:task-gate|active-task|state|coverage-last|verify-last|review-last|stop-rework|ctx-session|ctx-waterline)\.json$/u.test(f))) throw Error('Ignored files present; preserve before cleanup');
    } else {
      task.head = git(root, 'rev-parse', `refs/heads/${branch}`);
      git(root, 'update-ref', `refs/craft/archive/${task.taskId}`, task.head);
    }
    task.mergedInto = git(root, 'rev-parse', `refs/heads/${main}`);
    git(root, 'merge-base', '--is-ancestor', task.head, task.mergedInto);
    task.mergedAt = now();
    if (!tasks.includes(task)) tasks.push(task);
    save();
    const result = remove();
    if (result.ok) {
      task.archivedAt = now();
      event(task, 'archived');
    }
    return result;
  });
}

// Lock each shared Git registry once, including sibling worktrees. Recheck
// evidence inside the locks and undo earlier writes on a later failure.
export function transferLeases(repos, source, owner, host, validate, consume) {
  const stores = new Map();
  for (const repo of repos.filter(r => r.taskId)) {
    const dir = storePath(repo.root, true);
    if (!stores.has(dir)) stores.set(dir, []);
    stores.get(dir).push(repo);
  }
  const locks = [];
  const originals = new Map();
  try {
    for (const dir of [...stores.keys()].sort()) {
      const lock = path.join(dir, 'writer.lock');
      locks.push([lock, acquireLock(lock)]);
    }
    validate();
    for (const [dir, entries] of stores) {
      const tasks = load(dir);
      const file = path.join(dir, 'worktrees.json');
      const original = fs.readFileSync(file);
      for (const repo of entries) {
        const task = active(tasks, repo.branch);
        if (task.lease && task.lease.key !== ownerKey(source)) throw Error('Lease changed');
        checkpoint(repo.root, dir, task, 'handoff');
        delete task.lease;
        update(task, {owner, host});
      }
      atomic(file, JSON.stringify({version:1, tasks}));
      originals.set(file, original);
    }
    consume();
  } catch (error) {
    for (const [file, original] of originals) atomic(file, original);
    throw error;
  } finally {
    for (const [lock, token] of locks) releaseLock(lock, token);
  }
}
