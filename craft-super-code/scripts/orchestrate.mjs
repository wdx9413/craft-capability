#!/usr/bin/env node
/**
 * orchestrate.mjs — deterministic scheduler for a ticket graph.
 *
 * Host-agnostic: it does not spawn agents. It validates the plan, leases
 * runnable tasks to a host, records handoffs, gates dependencies on their
 * verifiers, and renders status. The host (Claude Code Task/Workflow, Codex,
 * or a human) does the spawning. That split keeps the state machine testable
 * and avoids locking the pack to one vendor's agent SDK.
 *
 * `validate`/`init` enforce the ultracode-style opt-in in
 * `plan.eligibility` (spec/seam/ticket graph confirmed, independent work,
 * accepted cost, integration branch, final review owned by a human).
 *
 * Workspace layout:
 *   <workspace>/plan.json
 *   <workspace>/state.json
 *   <workspace>/handoffs/<task-id>.md
 *
 * Commands:
 *   validate --plan <path>
 *   init     --plan <path> --workspace <dir>
 *   next     --workspace <dir> [--limit N]
 *   spawn-plan (alias: next --spawn-plan) --workspace <dir> [--limit N] [--root WORKTREE]
 *            [--host codex|claude|antigravity|auto]
 *            Resolves each runnable task's host (task.host, else --host, else
 *            `auto`) and prints claim/record argv plus a craft-handoff argv for
 *            that host. Tasks whose resolved host is `human` are listed under
 *            `humanTasks`, never handed to an agent.
 *   claim    --workspace <dir> --task <id> --owner <name> [--ttl-seconds N]
 *   heartbeat--workspace <dir> --task <id> --owner <name> [--ttl-seconds N]
 *   release  --workspace <dir> --task <id> --owner <name>
 *   record   --workspace <dir> --task <id> --status running|done|failed
 *            [--owner NAME] [--handoff PATH] [--changed-files a,b,c]
 *            [--note TEXT] [--expected-version N] [--force]
 *            [--blocked-by capability|quota|credential|authorization|environment|other]
 *            [--resolve-block]
 *   status   --workspace <dir>
 *   render   --workspace <dir>
 *
 * Blocked tasks:
 *   `--blocked-by` needs `--note` and stores a structured reason. `credential`
 *   and `authorization` hold the task for a person: it leaves `next` and
 *   `spawn-plan`, `claim` refuses it, and only
 *   `record --status failed --resolve-block --owner human` releases it. An
 *   agent cannot retry a held task by claiming it on another host.
 *
 * State machine (enforced):
 *   pending -> running (claim / record running)
 *   running -> done (requires handoff file; pathsAllowed requires changed files)
 *   running -> failed
 *   failed  -> running (retry; claim)   [refused while held for a person]
 *   failed  -> pending (record --resolve-block as owner human)
 *   done    -> terminal (no reopen)
 *
 * A dependency is satisfied only when it is `done` AND every verifier that
 * declares `verifies` for it is also `done`. This prevents a worker's
 * dependents from starting before the independent check.
 *
 * Exit codes: 0 ok, 1 validation/refused, 2 usage/IO.
 */

import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { parsePorcelainZ } from './lib/diff-fingerprint.mjs';
import { wrapUntrustedBlock, wrapUntrustedDocument } from '../../shared/untrusted.mjs';
import { hasBlockReleaseGrant } from '../../shared/trust.mjs';
import { resolveRuntimeStatePath } from './lib/runtime-paths.mjs';
import { createHash, randomUUID } from 'node:crypto';

const STATE_SCHEMA = 2;
const PLAN_SCHEMA = 2;
const TASK_TYPES = new Set(['worker', 'verifier', 'planner', 'merger']);
// Who runs a task. Agent hosts get a handoff; `human` is done by a person and
// is never dispatched to an agent.
const TASK_HOSTS = new Set(['codex', 'claude', 'antigravity', 'human', 'auto']);
const AGENT_HOSTS = new Set(['codex', 'claude', 'antigravity']);
const CLI_HOSTS = new Set(['claude', 'codex', 'antigravity', 'auto']);
// Why a task stopped. Reasons a person must settle (a credential to use, an
// action to authorize) hold the task until that person releases it; an agent
// cannot retry its way past them on another host.
const BLOCK_REASONS = new Set(['capability', 'quota', 'credential', 'authorization', 'environment', 'other']);
const HUMAN_HELD_REASONS = new Set(['credential', 'authorization']);
const HUMAN_OWNER = 'human';
const DEFAULT_LEASE_SECONDS = 900;
const LOCK_STALE_MS = 30_000;
const LOCK_WAIT_MS = 5_000;

class UsageError extends Error {}
class RefusedError extends Error {}

function usage() {
  return `orchestrate.mjs — deterministic scheduler for a ticket graph

Usage:
  node scripts/orchestrate.mjs validate --plan plan.json
  node scripts/orchestrate.mjs init --plan plan.json --workspace DIR
  node scripts/orchestrate.mjs next [--workspace DIR] [--limit N] [--spawn-plan] [--root WORKTREE] [--host NAME]
  node scripts/orchestrate.mjs claim --workspace DIR --task ID --owner NAME [--ttl-seconds N]
  node scripts/orchestrate.mjs heartbeat --workspace DIR --task ID --owner NAME [--ttl-seconds N]
  node scripts/orchestrate.mjs release --workspace DIR --task ID --owner NAME
  node scripts/orchestrate.mjs record --workspace DIR --task ID --status running|done|failed
       [--owner NAME] [--handoff PATH] [--changed-files a,b,c] [--note TEXT]
       [--expected-version N] [--force]
       [--blocked-by capability|quota|credential|authorization|environment|other]
       [--resolve-block]   (with --status failed --owner human; releases a held task)
  node scripts/orchestrate.mjs status --workspace DIR
  node scripts/orchestrate.mjs render --workspace DIR

Exit codes: 0 ok, 1 validation/refused, 2 usage/IO.`;
}

function readJson(p) {
  return JSON.parse(fs.readFileSync(p, 'utf8'));
}

function writeJsonAtomic(p, value) {
  fs.mkdirSync(path.dirname(p), { recursive: true, mode: 0o700 });
  const temp = `${p}.${process.pid}.${randomUUID()}.tmp`;
  fs.writeFileSync(temp, JSON.stringify(value, null, 2) + '\n', { mode: 0o600, flag: 'wx', flush: true });
  fs.renameSync(temp, p);
}

/**
 * Serialize state mutations with a lock file. The state file itself is written
 * atomically (temp + rename), so readers never observe a half-written file.
 */
function withLock(workspace, fn) {
  const lockPath = path.join(workspace, '.state.lock');
  fs.mkdirSync(workspace, { recursive: true });
  const deadline = Date.now() + LOCK_WAIT_MS;
  let fd = null;
  while (fd === null) {
    try {
      fd = fs.openSync(lockPath, 'wx');
    } catch (err) {
      if (err.code !== 'EEXIST') throw err;
      try {
        const stat = fs.statSync(lockPath);
        if (Date.now() - stat.mtimeMs > LOCK_STALE_MS) {
          fs.rmSync(lockPath, { force: true });
          continue;
        }
      } catch {
        // Lock disappeared between open and stat: retry immediately.
        continue;
      }
      if (Date.now() > deadline) throw new RefusedError('state.lock is held by another process');
      const spinUntil = Date.now() + 25;
      while (Date.now() < spinUntil) { /* short busy wait; CLI only */ }
    }
  }
  try {
    return fn();
  } finally {
    try { fs.closeSync(fd); } catch { /* ignore */ }
    try { fs.rmSync(lockPath, { force: true }); } catch { /* ignore */ }
  }
}

function validatePlan(plan) {
  const errors = [];
  const warnings = [];
  if (!plan || typeof plan !== 'object' || Array.isArray(plan)) {
    return { errors: ['plan must be an object'], warnings };
  }
  if (plan.schema !== PLAN_SCHEMA) errors.push(`plan.schema must be ${PLAN_SCHEMA}`);
  if (typeof plan.goal !== 'string' || !plan.goal.trim()) errors.push('plan.goal is required');
  if (plan.baseBranch !== undefined && (typeof plan.baseBranch !== 'string' || !plan.baseBranch.trim())) {
    errors.push('plan.baseBranch must be a non-empty string when present');
  }
  if (plan.integrationBranch !== undefined && (typeof plan.integrationBranch !== 'string' || !plan.integrationBranch.trim())) {
    errors.push('plan.integrationBranch must be a non-empty string when present');
  }
  if (plan.maxConcurrency !== undefined && (!Number.isInteger(plan.maxConcurrency) || plan.maxConcurrency < 1)) {
    errors.push('plan.maxConcurrency must be an integer >= 1 when present');
  }
  // Ultracode-style orchestration is opt-in. These are the machine-checkable
  // part of design §11; human decisions still remain human gates.
  const eligibility = plan.eligibility && typeof plan.eligibility === 'object' && !Array.isArray(plan.eligibility)
    ? plan.eligibility
    : {};
  if (eligibility.userOptedIn !== true) {
    errors.push('plan.eligibility.userOptedIn must be true (orchestration is opt-in)');
  }
  if (eligibility.specConfirmed !== true) errors.push('plan.eligibility.specConfirmed must be true');
  if (eligibility.seamConfirmed !== true) errors.push('plan.eligibility.seamConfirmed must be true');
  if (eligibility.ticketGraphConfirmed !== true) errors.push('plan.eligibility.ticketGraphConfirmed must be true');
  if (eligibility.independentWork !== true) errors.push('plan.eligibility.independentWork must be true');
  if (eligibility.acceptHigherCost !== true) errors.push('plan.eligibility.acceptHigherCost must be true');
  if (eligibility.finalReviewOwner !== 'human') {
    errors.push('plan.eligibility.finalReviewOwner must be "human"');
  }
  if (typeof plan.integrationBranch !== 'string' || !plan.integrationBranch.trim()) {
    errors.push('plan.integrationBranch is required for orchestration');
  }
  if (!Array.isArray(plan.tasks) || plan.tasks.length === 0) {
    return { errors: [...errors, 'plan.tasks must be a non-empty array'], warnings };
  }

  const ids = new Set();
  for (const [index, task] of plan.tasks.entries()) {
    const label = `tasks[${index}]`;
    if (!task || typeof task !== 'object') {
      errors.push(`${label} must be an object`);
      continue;
    }
    if (typeof task.id !== 'string' || !task.id.trim()) errors.push(`${label}.id is required`);
    else if (task.id.length > 128 || /[\x00-\x1f/\\]/u.test(task.id) || Object.hasOwn(Object.prototype, task.id)) errors.push(`${label}.id must be a safe task identifier`);
    else if (ids.has(task.id)) errors.push(`${label}.id "${task.id}" is duplicated`);
    else ids.add(task.id);

    if (!TASK_TYPES.has(task.type)) {
      errors.push(`${label}.type must be ${[...TASK_TYPES].join('|')}`);
    }
    if (typeof task.scopedGoal !== 'string' || !task.scopedGoal.trim()) {
      errors.push(`${label}.scopedGoal is required`);
    }
    if (!Array.isArray(task.acceptance) || task.acceptance.length === 0) {
      errors.push(`${label}.acceptance must be a non-empty array`);
    }
    if (task.acceptanceCommands !== undefined && (!Array.isArray(task.acceptanceCommands) ||
        !task.acceptanceCommands.every(cmd => typeof cmd === 'string' && cmd.trim()))) {
      errors.push(`${label}.acceptanceCommands must be an array of non-empty strings`);
    }
    if (task.worktreePath !== undefined && (typeof task.worktreePath !== 'string' || !task.worktreePath.trim())) {
      errors.push(`${label}.worktreePath must be a non-empty string`);
    }
    if (task.blockedBy !== undefined && !Array.isArray(task.blockedBy)) {
      errors.push(`${label}.blockedBy must be an array`);
    }
    if (task.pathsAllowed !== undefined) {
      if (!Array.isArray(task.pathsAllowed) || task.pathsAllowed.some((p) => typeof p !== 'string' || !p.trim())) {
        errors.push(`${label}.pathsAllowed must be an array of non-empty strings`);
      }
    }
    if (task.host !== undefined) {
      if (!TASK_HOSTS.has(task.host)) errors.push(`${label}.host must be ${[...TASK_HOSTS].join('|')}`);
    }
    if (task.model !== undefined) {
      if (typeof task.model !== 'string' || !task.model.trim() || task.model.trim() !== task.model || task.model.length > 128) {
        errors.push(`${label}.model must be a trimmed non-empty string of at most 128 characters`);
      } else if (task.host === 'human' || task.host === undefined || task.host === 'auto') {
        errors.push(`${label}.model requires an explicit agent host (codex|claude|antigravity)`);
      }
    }
    if (task.type === 'verifier' && typeof task.verifies !== 'string') {
      errors.push(`${label}.verifies is required for a verifier`);
    }
    if (task.type === 'merger' && !Array.isArray(task.merges)) {
      errors.push(`${label}.merges must be an array for a merger`);
    }
  }

  for (const [index, task] of plan.tasks.entries()) {
    for (const dep of task.blockedBy || []) {
      if (!ids.has(dep)) errors.push(`tasks[${index}].blockedBy references unknown task "${dep}"`);
      if (dep === task.id) errors.push(`tasks[${index}] cannot block itself`);
    }
    if (task.type === 'verifier' && typeof task.verifies === 'string' && !ids.has(task.verifies)) {
      errors.push(`tasks[${index}].verifies references unknown task "${task.verifies}"`);
    }
    if (task.type === 'verifier' && task.verifies === task.id) {
      errors.push(`tasks[${index}] cannot verify itself`);
    }
    for (const merged of task.merges || []) {
      if (!ids.has(merged)) errors.push(`tasks[${index}].merges references unknown task "${merged}"`);
      if (merged === task.id) errors.push(`tasks[${index}] cannot merge itself`);
    }
  }

  // Cycle detection via DFS.
  const byId = new Map(plan.tasks.map((t) => [t.id, t]));
  const visiting = new Set();
  const visited = new Set();
  const visit = (id, stack) => {
    if (visited.has(id)) return;
    if (visiting.has(id)) {
      errors.push(`dependency cycle: ${[...stack, id].join(' -> ')}`);
      return;
    }
    visiting.add(id);
    for (const dep of byId.get(id)?.blockedBy || []) visit(dep, [...stack, id]);
    visiting.delete(id);
    visited.add(id);
  };
  for (const task of plan.tasks) visit(task.id, []);

  const workers = plan.tasks.filter((t) => t.type === 'worker');
  const verifiers = plan.tasks.filter((t) => t.type === 'verifier');
  if (workers.length > 0 && verifiers.length === 0) {
    warnings.push('no verifier task; every worker should have a verifier unless the change is trivial');
  }
  for (const worker of workers) {
    if (!verifiers.some((v) => v.verifies === worker.id)) {
      warnings.push(`worker "${worker.id}" has no verifier; its dependents will not wait for an independent check`);
    }
  }
  for (const merger of plan.tasks.filter((t) => t.type === 'merger')) {
    if (!Array.isArray(merger.merges) || merger.merges.length === 0) {
      warnings.push(`merger "${merger.id}" has no merges list`);
    }
  }
  return { errors, warnings };
}

function initialState(plan, root) {
  const tasks = {};
  for (const task of plan.tasks) {
    tasks[task.id] = {
      status: 'pending',
      handoff: null,
      changedFiles: [],
      lease: null,
      attempts: 0,
      note: null,
      updatedAt: null,
    };
  }
  return { schema: STATE_SCHEMA, version: 1, goal: plan.goal, root, tasks };
}

function normalizeTaskState(raw) {
  return {
    status: typeof raw?.status === 'string' ? raw.status : 'pending',
    handoff: typeof raw?.handoff === 'string' ? raw.handoff : null,
    changedFiles: Array.isArray(raw?.changedFiles) ? raw.changedFiles : [],
    baseline: raw?.baseline,
    evidence: raw?.evidence,
    lease: raw?.lease && typeof raw.lease === 'object' && !Array.isArray(raw.lease) ? raw.lease : null,
    attempts: Number.isInteger(raw?.attempts) ? raw.attempts : 0,
    note: typeof raw?.note === 'string' ? raw.note : null,
    blockedBy: normalizeBlock(raw?.blockedBy),
    updatedAt: typeof raw?.updatedAt === 'string' ? raw.updatedAt : null,
  };
}

function normalizeBlock(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw) || !BLOCK_REASONS.has(raw.reason)) return null;
  return { reason: raw.reason, human: HUMAN_HELD_REASONS.has(raw.reason), ...(Number.isInteger(raw.attempts) ? { attempts: raw.attempts } : {}) };
}

function heldForHuman(taskState) {
  return taskState.blockedBy?.human === true;
}

function loadWorkspace(workspace) {
  const planPath = path.join(workspace, 'plan.json');
  const statePath = path.join(workspace, 'state.json');
  if (!fs.existsSync(planPath)) throw new UsageError(`plan.json not found in ${workspace}`);
  const plan = readJson(planPath);
  let state;
  if (fs.existsSync(statePath)) {
    const raw = readJson(statePath);
    state = {
      schema: STATE_SCHEMA,
      version: Number.isInteger(raw?.version) ? raw.version : 1,
      goal: typeof raw?.goal === 'string' ? raw.goal : plan.goal,
      root: raw?.root,
      tasks: {},
    };
    for (const task of plan.tasks) state.tasks[task.id] = normalizeTaskState(raw?.tasks?.[task.id]);
  } else {
    state = initialState(plan);
  }
  return { plan, state, statePath };
}

function activeLease(taskState, now) {
  if (!taskState.lease || typeof taskState.lease.expires_at !== 'string') return false;
  const expires = Date.parse(taskState.lease.expires_at);
  return Number.isFinite(expires) && expires > now;
}

function verifiersFor(plan, taskId) {
  return plan.tasks.filter((task) => task.type === 'verifier' && task.verifies === taskId);
}

/** A dependency is satisfied only when it AND all its verifiers are done. */
function taskDone(plan, state, taskId, now) {
  if (state.tasks[taskId]?.status !== 'done') return false;
  return verifiersFor(plan, taskId).every((verifier) => state.tasks[verifier.id]?.status === 'done');
}

function dependenciesSatisfied(plan, state, task, now) {
  return (task.blockedBy || []).every((dep) => {
    // A verifier must be able to run as soon as its target is done; it is the
    // check that makes the target's dependents wait, not a prerequisite of it.
    if (task.type === 'verifier' && dep === task.verifies) {
      return state.tasks[dep]?.status === 'done';
    }
    return taskDone(plan, state, dep, now);
  });
}

function activeRunningCount(plan, state, now, excludeId = null) {
  return plan.tasks.filter((task) => {
    if (task.id === excludeId) return false;
    const taskState = state.tasks[task.id];
    return taskState.status === 'running' && activeLease(taskState, now);
  }).length;
}

function runnable(plan, state, now, limit) {
  const slots = Math.max(0, Math.min(limit ?? Infinity, (plan.maxConcurrency ?? Infinity) - activeRunningCount(plan, state, now)));
  return plan.tasks
    .filter((task) => {
      const taskState = state.tasks[task.id];
      if (taskState.status === 'done') return false;
      if (heldForHuman(taskState)) return false;
      if (taskState.status === 'running') return !activeLease(taskState, now); // stale lease
      if (taskState.status === 'failed') return false;
      return dependenciesSatisfied(plan, state, task, now);
    })
    .slice(0, slots)
    .map((task) => {
      const taskState = state.tasks[task.id];
      return {
        id: task.id,
        type: task.type,
        scopedGoal: task.scopedGoal,
        acceptance: task.acceptance,
        blockedBy: task.blockedBy ?? [],
        acceptanceCommands: task.acceptanceCommands ?? [],
        worktreePath: task.worktreePath,
        pathsAllowed: task.pathsAllowed || [],
        verifies: task.verifies || null,
        merges: task.merges || [],
        host: task.host || 'auto',
        ...(task.model ? { model: task.model } : {}),
        staleLease: taskState.status === 'running',
      };
    });
}

function globToRegExp(glob) {
  const escaped = String(glob)
    .replace(/[.+^${}()|[\]\\]/g, '\\$&')
    .replace(/\*\*/g, '\u0000')
    .replace(/\*/g, '[^/]*')
    .replace(/\u0000/g, '.*');
  return new RegExp(`^${escaped}$`);
}

const shellQuote = (part) => `'${String(part).replace(/'/gu, "'\"'\"'")}'`;

function filesOutsideAllowed(changedFiles, globs) {
  return changedFiles.filter((file) => {
    const normalized = file.split(path.sep).join('/');
    return !globs.some((glob) => globToRegExp(glob).test(normalized));
  });
}

function parseArgs(argv) {
  const [command, ...rest] = argv;
  const args = {
    command: command === '--spawn-plan' ? 'spawn-plan' : command,
    plan: null,
    workspace: null,
    root: null,
    task: null,
    status: null,
    handoff: null,
    owner: null,
    ttlSeconds: DEFAULT_LEASE_SECONDS,
    changedFiles: null,
    note: null,
    blockedBy: null,
    expectedVersion: null,
    force: false,
    resolveBlock: false,
    limit: null,
  };
  for (let i = 0; i < rest.length; i += 1) {
    const arg = rest[i];
    switch (arg) {
      case '--plan':
        args.plan = rest[++i];
        if (!args.plan) throw new UsageError('--plan requires a value');
        break;
      case '--workspace':
        args.workspace = rest[++i];
        if (!args.workspace) throw new UsageError('--workspace requires a value');
        break;
      case '--spawn-plan':
        if (args.command !== 'next') throw new UsageError('Use next --spawn-plan');
        args.command = 'spawn-plan';
        break;
      case '--host':
        args.host = rest[++i];
        if (!CLI_HOSTS.has(args.host)) throw new UsageError('Unknown host');
        break;
      case '--root':
        args.root = rest[++i];
        if (!args.root) throw new UsageError('--root requires a value');
        break;
      case '--task':
        args.task = rest[++i];
        if (!args.task) throw new UsageError('--task requires a value');
        break;
      case '--status':
        args.status = rest[++i];
        if (!args.status) throw new UsageError('--status requires a value');
        break;
      case '--handoff':
        args.handoff = rest[++i];
        if (!args.handoff) throw new UsageError('--handoff requires a value');
        break;
      case '--owner':
        args.owner = rest[++i];
        if (!args.owner) throw new UsageError('--owner requires a value');
        break;
      case '--ttl-seconds': {
        const value = Number(rest[++i]);
        if (!Number.isInteger(value) || value < 1) throw new UsageError('--ttl-seconds must be an integer >= 1');
        args.ttlSeconds = value;
        break;
      }
      case '--changed-files':
        args.changedFiles = rest[++i];
        if (!args.changedFiles) throw new UsageError('--changed-files requires a value');
        args.changedFiles = args.changedFiles.split(',').map((f) => f.trim()).filter(Boolean);
        break;
      case '--note':
        args.note = rest[++i];
        if (!args.note) throw new UsageError('--note requires a value');
        break;
      case '--blocked-by':
        args.blockedBy = rest[++i];
        if (!BLOCK_REASONS.has(args.blockedBy)) throw new UsageError(`--blocked-by must be ${[...BLOCK_REASONS].join('|')}`);
        break;
      case '--resolve-block':
        args.resolveBlock = true;
        break;
      case '--expected-version': {
        const value = Number(rest[++i]);
        if (!Number.isInteger(value) || value < 1) throw new UsageError('--expected-version must be an integer >= 1');
        args.expectedVersion = value;
        break;
      }
      case '--limit': {
        const value = Number(rest[++i]);
        if (!Number.isInteger(value) || value < 1) throw new UsageError('--limit must be an integer >= 1');
        args.limit = value;
        break;
      }
      case '--force':
        args.force = true;
        break;
      case '--help':
      case '-h':
        args.command = 'help';
        break;
      default:
        if (arg.startsWith('-')) throw new UsageError(`unknown option: ${arg}`);
        throw new UsageError(`unexpected argument: ${arg}`);
    }
  }
  if (args.command === 'record' && args.status === 'running') args.command = 'claim';
  if (!args.workspace) {
    args.root ??= process.cwd();
    args.workspace = resolveRuntimeStatePath(args.root, 'orchestration');
  }
  return args;
}

function gitAt(root, ...args) {
  // gitChangedFiles recognises "not a git repository" by its English text, so the
  // caller's locale must not localise git's messages.
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_')));
  env.LC_ALL = 'C';
  return execFileSync('git', ['-C', root, ...args], { encoding: 'utf8', timeout: 10000, env,
    stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true, maxBuffer: 8 * 1024 * 1024 });
}

/** Return real git-changed files (uncommitted + untracked) relative to root, or null if not a git repo. */
export function gitChangedFiles(root) {
  const cwd = path.resolve(root);
  try {
    const out = gitAt(cwd, 'status', '--porcelain=v1', '-z', '--untracked-files=all');
    return [...new Set(parsePorcelainZ(out).flatMap(row => row.origPath && row.xy.includes('R') ? [row.path, row.origPath] : [row.path]))];
  } catch (error) {
    if (!fs.existsSync(path.join(cwd, '.git')) && /not a git repository/i.test(String(error.stderr))) return null;
    throw new RefusedError('Unable to verify Git changes; inspect the worktree before recording completion');
  }
}

const sha = data => createHash('sha256').update(data).digest('hex');

function checkpoint(root, task, changes = gitChangedFiles(root)) {
  const physical = fs.realpathSync.native(root);
  const identity = sha(JSON.stringify([physical, task]));
  if (changes === null) return { identity, git: false, head: null, branch: null };
  try {
    const [top, gitDir] = gitAt(root, 'rev-parse', '--show-toplevel', '--absolute-git-dir').trimEnd().split(/\r?\n/u);
    if (fs.realpathSync.native(top) !== physical) throw Error('Not at repository root');
    const head = gitAt(root, 'rev-parse', '--revs-only', '--verify', '--end-of-options', 'HEAD^{commit}').trim();
    const branch = gitAt(root, 'rev-parse', '--abbrev-ref', 'HEAD').trim();
    return { identity, git: true, head, branch, gitDir: sha(fs.realpathSync.native(gitDir)) };
  } catch {
    // A new repository has a symbolic HEAD but not yet a commit.
    try {
      const branch = gitAt(root, 'symbolic-ref', '--short', 'HEAD').trim();
      const top = gitAt(root, 'rev-parse', '--show-toplevel').trim();
      if (fs.realpathSync.native(top) === physical && !gitAt(root, 'rev-parse', '--revs-only', 'HEAD').trim()) {
        return { identity, git: true, head: null, branch, gitDir: sha(fs.realpathSync.native(gitAt(root, 'rev-parse', '--absolute-git-dir').trim())) };
      }
    } catch { /* refuse a missing or damaged repository */ }
    throw new RefusedError('Unable to verify Git worktree identity');
  }
}

function inspectWork(root, task, baseline) {
  const pending = gitChangedFiles(root);
  const current = checkpoint(root, task, pending);
  if (!baseline || baseline.identity !== current.identity || baseline.gitDir !== current.gitDir || baseline.branch !== current.branch) {
    throw new RefusedError('Task plan or worktree changed; verify the original assignment');
  }
  const committed = [];
  if (baseline.head !== current.head) {
    try {
      if (baseline.head) gitAt(root, 'merge-base', '--is-ancestor', baseline.head, current.head);
      const range = baseline.head ? `${baseline.head}..${current.head}` : current.head;
      // Include intermediate commits and both rename endpoints, even for changes later reverted.
      committed.push(...gitAt(root, 'log', '--format=', '-z', '-m', '--name-only', '--no-renames', range, '--').split('\0').filter(Boolean));
    } catch { throw new RefusedError('Commit history changed or cannot be verified'); }
  }
  const kind = !current.git ? 'declared' : committed.length ? pending.length ? 'mixed' : 'committed' : pending.length ? 'workspace' : 'clean';
  return { actual: pending && [...new Set([...pending, ...committed])], evidence: { kind, base: baseline.head, head: current.head,
    worktree: current.gitDir, taskDigest: current.identity, acceptance: 'unverified' } };
}

function taskRoot(state, task, requested) {
  const base = state.root || requested || process.cwd();
  const root = path.resolve(base, task.worktreePath || '.');
  if (requested && state.root && path.relative(base, requested) && path.relative(root, requested)) {
    throw new RefusedError('Worktree differs from the initialized plan');
  }
  return root;
}

function taskOrThrow(plan, taskId) {
  if (!taskId) throw new UsageError('--task is required');
  const task = plan.tasks.find((t) => t.id === taskId);
  if (!task) throw new UsageError(`unknown task: ${taskId}`);
  return task;
}

function stateTask(state, taskId) {
  return state.tasks[taskId];
}

function saveState(statePath, state) {
  state.version += 1;
  writeJsonAtomic(statePath, state);
}

function main(argv = process.argv.slice(2)) {
  const args = parseArgs(argv);
  if (!args.command || args.command === 'help') {
    console.log(usage());
    return 0;
  }

  switch (args.command) {
    case 'validate': {
      if (!args.plan) throw new UsageError('validate requires --plan');
      const plan = readJson(path.resolve(args.plan));
      const result = validatePlan(plan);
      console.log(JSON.stringify(result, null, 2));
      return result.errors.length === 0 ? 0 : 1;
    }
    case 'init': {
      if (!args.plan) throw new UsageError('init requires --plan');
      const plan = readJson(path.resolve(args.plan));
      const result = validatePlan(plan);
      if (result.errors.length) {
        console.log(JSON.stringify(result, null, 2));
        return 1;
      }
      const workspace = path.resolve(args.workspace);
      fs.mkdirSync(path.join(workspace, 'handoffs'), { recursive: true });
      writeJsonAtomic(path.join(workspace, 'plan.json'), plan);
      writeJsonAtomic(path.join(workspace, 'state.json'), initialState(plan, path.resolve(args.root || process.cwd())));
      console.log(JSON.stringify({ ok: true, workspace, tasks: plan.tasks.length, warnings: result.warnings }, null, 2));
      return 0;
    }
    case 'next': {
      const workspace = path.resolve(args.workspace);
      const { plan, state } = loadWorkspace(workspace);
      const tasks = runnable(plan, state, Date.now(), args.limit);
      console.log(JSON.stringify({ runnable: tasks, count: tasks.length, version: state.version }, null, 2));
      return 0;
    }
    case 'claim': {
      if (!args.task || !args.owner) throw new UsageError('claim requires --task and --owner');
      const workspace = path.resolve(args.workspace);
      return withLock(workspace, () => {
        const { plan, state, statePath } = loadWorkspace(workspace);
        const task = taskOrThrow(plan, args.task);
        const taskState = stateTask(state, task.id);
        const now = Date.now();
        if (args.expectedVersion !== null && state.version !== args.expectedVersion) {
          throw new RefusedError(`state version is ${state.version}, expected ${args.expectedVersion}`);
        }
        if (taskState.status === 'done') throw new RefusedError(`task ${task.id} is already done`);
        if (heldForHuman(taskState)) {
          throw new RefusedError(`task ${task.id} is held for a person (${taskState.blockedBy.reason}: ${taskState.note || 'no explanation'}). ` +
            'Record --resolve-block as owner "human" before it can run again.');
        }
        if (taskState.status === 'running' && activeLease(taskState, now)) {
          if (taskState.lease.owner === args.owner) {
            console.log(JSON.stringify({ ok: true, task: task.id, lease: taskState.lease, baseline: taskState.baseline, idempotent: true }, null, 2));
            return 0;
          }
          throw new RefusedError(`task ${task.id} is leased by ${taskState.lease.owner} until ${taskState.lease.expires_at}`);
        }
        if (taskState.status === 'pending' && !dependenciesSatisfied(plan, state, task, now)) {
          throw new RefusedError(`task ${task.id} dependencies are not complete`);
        }
        if (taskState.status === 'failed') {
          // Retrying a failed task is allowed after its dependencies are complete.
          if (!dependenciesSatisfied(plan, state, task, now)) {
            throw new RefusedError(`task ${task.id} dependencies are not complete`);
          }
        }
        const max = Number.isInteger(plan.maxConcurrency) ? plan.maxConcurrency : Infinity;
        if (activeRunningCount(plan, state, now) >= max) {
          throw new RefusedError(`plan.maxConcurrency=${max} reached`);
        }
        if (task.type === 'worker') taskState.baseline ??= checkpoint(taskRoot(state, task, args.root), task);
        taskState.status = 'running';
        taskState.attempts += 1;
        taskState.lease = {
          owner: args.owner,
          expires_at: new Date(now + args.ttlSeconds * 1000).toISOString(),
        };
        taskState.updatedAt = new Date(now).toISOString();
        saveState(statePath, state);
        console.log(JSON.stringify({ ok: true, task: task.id, lease: taskState.lease, baseline: taskState.baseline, version: state.version }, null, 2));
        return 0;
      });
    }
    case 'heartbeat': {
      if (!args.task || !args.owner) throw new UsageError('heartbeat requires --task and --owner');
      const workspace = path.resolve(args.workspace);
      return withLock(workspace, () => {
        const { state, statePath } = loadWorkspace(workspace);
        const taskState = stateTask(state, args.task);
        if (!taskState) throw new UsageError(`unknown task: ${args.task}`);
        if (taskState.status !== 'running' || !taskState.lease) {
          throw new RefusedError(`task ${args.task} is not running with a lease`);
        }
        if (taskState.lease.owner !== args.owner) {
          throw new RefusedError(`task ${args.task} lease is owned by ${taskState.lease.owner}`);
        }
        const now = Date.now();
        if (!activeLease(taskState, now)) throw new RefusedError('Lease expired; claim the task again');
        taskState.lease.expires_at = new Date(now + args.ttlSeconds * 1000).toISOString();
        taskState.updatedAt = new Date(now).toISOString();
        saveState(statePath, state);
        console.log(JSON.stringify({ ok: true, task: args.task, lease: taskState.lease, version: state.version }, null, 2));
        return 0;
      });
    }
    case 'release': {
      if (!args.task || !args.owner) throw new UsageError('release requires --task and --owner');
      const workspace = path.resolve(args.workspace);
      return withLock(workspace, () => {
        const { state, statePath } = loadWorkspace(workspace);
        const taskState = stateTask(state, args.task);
        if (!taskState) throw new UsageError(`unknown task: ${args.task}`);
        if (taskState.status !== 'running' || !taskState.lease) {
          throw new RefusedError(`task ${args.task} is not running with a lease`);
        }
        if (taskState.lease.owner !== args.owner) {
          throw new RefusedError(`task ${args.task} lease is owned by ${taskState.lease.owner}`);
        }
        taskState.status = 'pending';
        taskState.lease = null;
        taskState.updatedAt = new Date().toISOString();
        saveState(statePath, state);
        console.log(JSON.stringify({ ok: true, task: args.task, status: 'pending', version: state.version }, null, 2));
        return 0;
      });
    }
    case 'record': {
      if (!args.task || !args.status) throw new UsageError('record requires --task and --status');
      if (!['running', 'done', 'failed'].includes(args.status)) {
        throw new UsageError('--status must be running|done|failed');
      }
      const workspace = path.resolve(args.workspace);
      return withLock(workspace, () => {
        const { plan, state, statePath } = loadWorkspace(workspace);
        const task = taskOrThrow(plan, args.task);
        const taskState = stateTask(state, task.id);
        const now = Date.now();
        if (args.expectedVersion !== null && state.version !== args.expectedVersion) {
          throw new RefusedError(`state version is ${state.version}, expected ${args.expectedVersion}`);
        }

        if (args.resolveBlock && args.status !== 'failed') throw new UsageError('--resolve-block is used with --status failed');
        if (args.resolveBlock && args.blockedBy) throw new UsageError('Choose either --resolve-block or --blocked-by');
        if (args.blockedBy && !(args.note || '').trim()) {
          throw new RefusedError('--blocked-by requires --note explaining what stopped the task');
        }
        if (taskState.lease && (taskState.lease.owner !== args.owner || !activeLease(taskState, now))) {
          throw new RefusedError(`task ${task.id} requires the current lease owner; claim again if expired`);
        }
        if (args.resolveBlock) {
          // Only the person who settled the underlying credential or authorization releases a held task.
          if (args.owner !== HUMAN_OWNER) throw new RefusedError(`only owner "${HUMAN_OWNER}" can release a held task`);
          if (!heldForHuman(taskState)) throw new RefusedError(`task ${task.id} is not held`);
          if (taskState.status === 'done') throw new RefusedError(`task ${task.id} is already done`);
          const hasGrant = hasBlockReleaseGrant(workspace, { dataDir: process.env.CRAFT_DATA_DIR });
          if (!hasGrant) {
            throw new RefusedError(
              `task ${task.id} requires user terminal authorization to release: run "craft-trust approve-block --root ${workspace}" in your terminal before --resolve-block`,
            );
          }
          taskState.blockedBy = null;
          taskState.lease = null;
          taskState.status = 'pending';
          taskState.note = args.note || null;
          taskState.updatedAt = new Date(now).toISOString();
          saveState(statePath, state);
          console.log(JSON.stringify({ ok: true, task: task.id, status: 'pending', releasedBy: HUMAN_OWNER, version: state.version }, null, 2));
          return 0;
        }
        if (args.status === 'done') {
          if (taskState.status !== 'running' || !args.owner || !activeLease(taskState, now)) {
            throw new RefusedError(`task ${task.id} must be claimed before it can be marked done`);
          }
          if (!args.handoff) throw new RefusedError('--handoff is required when marking a task done');
          const handoffPath = path.resolve(args.handoff);
          const handoff = fs.lstatSync(handoffPath, { throwIfNoEntry: false });
          if (!handoff?.isFile() || !handoff.size || handoff.size > 512 * 1024) throw new RefusedError('handoff file not found, empty or too large');
          const handoffDigest = sha(fs.readFileSync(handoffPath));
          taskState.evidence = { kind: 'declaration', handoffDigest, acceptance: 'unverified' };
          const declared = (args.changedFiles || []).map(file => file.replace(/\\/gu, '/'));
          if (declared.some(file => path.isAbsolute(file) || path.win32.isAbsolute(file) || file.split('/').some(p => !p || p === '.' || p === '..'))) {
            throw new RefusedError('Expected repository-relative changed files');
          }
          if (task.pathsAllowed?.length && !declared.length) throw new RefusedError(`--changed-files is required because task ${task.id} declares pathsAllowed`);
          if (declared.length || task.type === 'worker') {
            const root = taskRoot(state, task, args.root);
            const { actual, evidence } = task.type === 'worker' ? inspectWork(root, task, taskState.baseline)
              : { actual: gitChangedFiles(root), evidence: taskState.evidence };
            const outside = task.pathsAllowed?.length ? filesOutsideAllowed([...new Set([...declared, ...(actual || [])])], task.pathsAllowed) : [];
            if (outside.length) throw new RefusedError(`changed files outside pathsAllowed: ${outside.join(', ')}`);
            taskState.evidence = { ...evidence, handoffDigest, changedFiles: actual ?? declared };
            if (actual !== null) {
              const absent = declared.filter(file => !actual.includes(file));
              const omitted = actual.filter(file => !declared.includes(file));
              if (absent.length || omitted.length) throw new RefusedError(`Git changes mismatch: not present [${absent}], not declared [${omitted}]`);
            }
          }
          taskState.status = 'done';
          taskState.handoff = path.relative(workspace, handoffPath).split(path.sep).join('/');
          taskState.changedFiles = declared;
          taskState.lease = null;
          taskState.note = args.note || null;
        } else {
          if (heldForHuman(taskState)) {
            throw new RefusedError(
              `task ${task.id} is held for a person (${taskState.blockedBy.reason}: ${taskState.note || 'no explanation'}); ` +
              '--force cannot overwrite a human-held block. Release it via --resolve-block after user terminal authorization.',
            );
          }
          if (taskState.status !== 'running' && taskState.status !== 'pending' && !args.force) {
            throw new RefusedError(`task ${task.id} must be running (or pending with --force) before it can fail`);
          }
          // The same reason reported again counts as another attempt; a new one starts over.
          const previous = taskState.blockedBy?.reason === args.blockedBy ? taskState.blockedBy.attempts ?? 1 : 0;
          taskState.blockedBy = args.blockedBy ? { reason: args.blockedBy, human: HUMAN_HELD_REASONS.has(args.blockedBy), attempts: previous + 1 } : taskState.blockedBy;
          taskState.status = 'failed';
          taskState.lease = null;
          taskState.note = args.note || null;
        }

        taskState.updatedAt = new Date(now).toISOString();
        saveState(statePath, state);
        console.log(JSON.stringify({ ok: true, task: task.id, status: taskState.status, version: state.version, evidence: taskState.evidence }, null, 2));
        return 0;
      });
    }
    case 'spawn-plan': {
      const workspace = path.resolve(args.workspace);
      const { plan, state } = loadWorkspace(workspace);
      const ready = runnable(plan, state, Date.now(), args.limit);
      const defaultHost = args.host || 'auto';
      // A person runs `human` tasks from the printed instructions; no agent is addressed.
      const dispatched = ready.filter((task) => (task.host === 'auto' ? defaultHost : task.host) !== 'human');
      const handoffScript = path.join(path.dirname(fileURLToPath(import.meta.url)), 'craft-handoff.mjs');
      const humanSteps = ['核对工作树与授权范围', '按 acceptance 逐条执行并留下证据', '写 handoffs/<task-id>.md 后按 recordDoneArgv 回填'];
      const instructions = dispatched.map(task => {
        const root = taskRoot(state, task, args.root);
        const host = task.host === 'auto' ? defaultHost : task.host;
        const common = ['--root', root, '--workspace', workspace, '--task', task.id, '--owner', `subagent-${task.id}`];
        const handoffArgv = [process.execPath, handoffScript, 'rollover', '--root', root, '--host', host,
          '--from-session', '<session-id>', '--focus', task.scopedGoal];
        if (task.model) handoffArgv.push('--model', task.model);
        return {
          taskId: task.id, role: task.type, host, ...(task.model ? { model: task.model } : {}), scopedGoal: task.scopedGoal, worktreePath: root,
          pathsAllowed: task.pathsAllowed, acceptance: task.acceptance, acceptanceCommands: task.acceptanceCommands,
          blockedBy: task.blockedBy, verifies: task.verifies, merges: task.merges,
          prompt: wrapUntrustedDocument([wrapUntrustedBlock('task description', JSON.stringify(task), { source: 'orchestration-plan' })]),
          claimArgv: [process.execPath, process.argv[1], 'claim', ...common],
          recordDoneArgv: [process.execPath, process.argv[1], 'record', ...common, '--status', 'done', '--handoff', '<handoff-file>', '--changed-files', '<files>'],
          handoffArgv,
          handoffCommand: handoffArgv.map(shellQuote).join(' '),
          humanSteps,
        };
      });
      const humanTasks = ready.filter((task) => !dispatched.includes(task)).map((task) => ({
        taskId: task.id, role: task.type, scopedGoal: task.scopedGoal, acceptance: task.acceptance, worktreePath: taskRoot(state, task, args.root),
        claimArgv: [process.execPath, process.argv[1], 'claim', '--workspace', workspace, '--task', task.id, '--owner', 'human'],
        recordDoneArgv: [process.execPath, process.argv[1], 'record', '--workspace', workspace, '--task', task.id, '--owner', 'human',
          '--status', 'done', '--handoff', '<handoff-file>', '--changed-files', '<files>'],
        steps: humanSteps,
      }));
      console.log(JSON.stringify({
        goal: plan.goal,
        host: defaultHost,
        orchestrationMode: 'host-native-subagents',
        note: 'Craft does not spawn agents itself. Dispatch the items below through the host\'s native subagent/Task tool (or run serially when subagents are unavailable).',
        items: instructions,
        humanTasks,
        count: instructions.length,
        version: state.version,
      }, null, 2));
      return 0;
    }
    case 'status': {
      const workspace = path.resolve(args.workspace);
      const { plan, state } = loadWorkspace(workspace);
      const now = Date.now();
      const stale = plan.tasks
        .filter((task) => state.tasks[task.id].status === 'running'
          && !activeLease(state.tasks[task.id], now))
        .map((task) => task.id);
      const needsHuman = plan.tasks
        .filter((task) => heldForHuman(state.tasks[task.id]))
        .map((task) => ({ id: task.id, reason: state.tasks[task.id].blockedBy.reason, note: state.tasks[task.id].note }));
      const counts = { pending: 0, running: 0, done: 0, failed: 0, blocked: 0 };
      for (const task of plan.tasks) {
        const taskState = state.tasks[task.id];
        counts[heldForHuman(taskState) ? 'blocked' : taskState.status] += 1;
        if (taskState.status === 'pending' && !dependenciesSatisfied(plan, state, task, now)) {
          counts.blocked += 1;
        }
      }
      const leases = plan.tasks
        .map((task) => ({ id: task.id, lease: state.tasks[task.id].lease }))
        .filter((entry) => entry.lease && activeLease(state.tasks[entry.id], now));
      const verificationPending = plan.tasks
        .filter((task) => state.tasks[task.id].status === 'done'
          && verifiersFor(plan, task.id).some((v) => state.tasks[v.id].status !== 'done'))
        .map((task) => ({
          id: task.id,
          waitingFor: verifiersFor(plan, task.id)
            .filter((v) => state.tasks[v.id].status !== 'done')
            .map((v) => v.id),
        }));
      console.log(JSON.stringify({
        goal: plan.goal,
        baseBranch: plan.baseBranch ?? null,
        integrationBranch: plan.integrationBranch ?? null,
        version: state.version,
        tasks: plan.tasks.length,
        counts,
        runnable: runnable(plan, state, now, args.limit).map((t) => t.id),
        leases,
        verificationPending,
        staleLeases: stale,
        needsHuman,
      }, null, 2));
      return 0;
    }
    case 'render': {
      const { plan, state } = loadWorkspace(path.resolve(args.workspace));
      const mermaidId = (id) => {
        const cleaned = String(id).replace(/[^A-Za-z0-9_]/g, '_');
        return /^[0-9]/.test(cleaned) ? `_${cleaned}` : cleaned;
      };
      const label = (id) => String(id).replace(/"/g, "'");
      const lines = ['```mermaid', 'flowchart TD'];
      for (const task of plan.tasks) {
        const status = state.tasks[task.id]?.status || 'pending';
        lines.push(`  ${mermaidId(task.id)}["${label(task.id)}: ${task.type} (${status})"]`);
        for (const dep of task.blockedBy || []) lines.push(`  ${mermaidId(dep)} --> ${mermaidId(task.id)}`);
      }
      lines.push('```');
      console.log(lines.join('\n'));
      return 0;
    }
    default:
      throw new UsageError(`unknown command: ${args.command}`);
  }
}

import { fileURLToPath } from 'node:url';
const invokedDirectly =
  Boolean(process.argv[1]) && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (invokedDirectly) {
  try {
    process.exitCode = main();
  } catch (err) {
    if (err instanceof UsageError) {
      console.error(`orchestrate: ${err.message}\n`);
      console.error(usage());
      process.exit(2);
    }
    if (err instanceof RefusedError) {
      console.error(`orchestrate: refused: ${err.message}`);
      process.exit(1);
    }
    if (err instanceof SyntaxError) {
      console.error(`orchestrate: invalid JSON: ${err.message}`);
      process.exit(2);
    }
    console.error(`orchestrate: unexpected error: ${err && err.stack ? err.stack : err}`);
    process.exit(2);
  }
}