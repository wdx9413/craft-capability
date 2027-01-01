import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { EXTENDED_RULES, Sanitizer } from '@craft/capability-datasec/rules';
import type { ContextDraftRecord, VerifyReceipt } from './context-cli-store.ts';
import { acquireLockDir, atomicWriteWithFsync, releaseLockDir } from './fs-lock.ts';

export const VERIFICATION_QUEUE = 'ctx-verifications.json';
export const VERIFY_FRESHNESS_MS = 24 * 60 * 60 * 1000;
const MAX_RECEIPTS = 20;
const MAX_BYTES = 256 * 1024;
const hash = (v:string) => createHash('sha256').update(v).digest('hex');

// Match the draft writer before hashing. DataSec masks only the local part
// of an email by default, so also remove domains from diagnostic titles.
export function recoveryHeadline(headline:string) {
  const clean = new Sanitizer(EXTENDED_RULES, () => '[REDACTED]');
  return clean.text(headline).replace(/[a-z0-9]\*@[a-z0-9.-]+\.[a-z]{2,}/giu, '[REDACTED_EMAIL]');
}

export function recurrenceKey(file:string, errorType:string, headline:string) {
  const title = recoveryHeadline(headline).replaceAll('"', "'").trim().slice(0, 100);
  return 'failure_' + hash(JSON.stringify([file, errorType, title])).slice(0,12);
}

// Only host-owned settings can disable collection. Never accept a project file as permission.
export function collectionPaused(cwd: string) {
  if (process.env.CRAFT_CTX_READ_ONLY === '1') return true;
  const configured = process.env.CRAFT_CTX_PRIVATE_DIRS;
  if (!configured) return false;
  try {
    const current = fs.realpathSync.native(cwd);
    return configured.split(path.delimiter).some(dir => {
      if (!path.isAbsolute(dir)) return true;
      const rel = path.relative(fs.realpathSync.native(dir), current);
      return !path.isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + path.sep);
    });
  } catch { return true; }
}

// Share the review identity across deliveries, distillation and draft cleanup.
export function retrospectiveKey(row: Partial<ContextDraftRecord>) {
  const type = row.errorType?.toLowerCase();
  return JSON.stringify(['retrospective', type && type !== 'unknown_error' ? type : 'retrospective',
    row.headline?.trim().toLowerCase(), row.scope?.trim() ?? '', row.validation?.trim() ?? '', row.invalidation?.trim() ?? '']);
}

// A retrospective is a candidate for review, never a successful adoption.
export function rememberRetrospective(root: string, file: string, draft: {
  taskId: string; planHash: string; at: string; headline: string; evidence: string[];
}) {
  if (process.env.CRAFT_CTX_AUTO_LEARN === 'off' || collectionPaused(process.cwd()) || collectionPaused(root)) return 'skipped';
  const { taskId, at, headline, evidence: [scope, validation, invalidation] } = draft;
  const row = { at, taskId, headline, command: 'retro', file: 'project', errorType: 'retrospective',
    scope, validation, invalidation, source: 'retrospective' };
  const key = retrospectiveKey(row);
  const evidenceId = hash(JSON.stringify([taskId, key]));
  const lock = acquireLockDir(path.join(path.dirname(file), '.context-writer.lock'));
  try {
    const info = fs.lstatSync(file, { throwIfNoEntry: false });
    if (info && (!info.isFile() || info.size > MAX_BYTES)) throw Error('Invalid draft ledger');
    const previous = info ? fs.readFileSync(file, 'utf8') : '';
    try {
      for (const line of previous.split(/\r?\n/u)) {
        if (!line.trim()) continue;
        const prior = JSON.parse(line) as Partial<ContextDraftRecord>;
        // Older evidence IDs included the plan and omitted the review conditions.
        if (prior.source === 'retrospective' && prior.taskId === taskId && retrospectiveKey(prior) === key) return 'duplicate';
      }
    } catch { throw Error('Invalid draft ledger'); }
    const next = previous.trimEnd() + (previous ? '\n' : '') + JSON.stringify({ ...row, evidenceId }) + '\n';
    if (Buffer.byteLength(next) > MAX_BYTES) throw Error('Maintain the pending draft ledger first');
    atomicWriteWithFsync(file, next);
    return 'queued';
  } finally { releaseLockDir(lock); }
}

export interface TaskScope {
  branchDigest?: string;
  planDigest?: string;
}

export interface PendingVerification extends VerifyReceipt, TaskScope {
  at: string;
  taskId: string;
  failureKey?: string;
  runKey: string;
}

function scope(run: VerifyReceipt) {
  return {
    ...(run.branch && { branchDigest: hash(run.branch) }),
    ...(run.planHash !== undefined || run.planVersion !== undefined
      ? { planDigest: hash(JSON.stringify([run.planHash, run.planVersion])) } : {}),
  };
}

export function sameScope(a: TaskScope, b: TaskScope) {
  return a.planDigest === b.planDigest && a.branchDigest === b.branchDigest;
}

// Store only digests. Reusing a task name across plans must not reuse its actions.
export function currentTaskScope(root: string, dir: string, taskId: string): TaskScope | undefined {
  try {
    const git = spawnSync('git', ['rev-parse', '--abbrev-ref', 'HEAD'], { cwd: root,
      encoding: 'utf8',
      timeout: 1000,
      env: Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_'))) });
    const branch = git.status === 0 ? git.stdout.trim() : undefined;
    const file = path.join(dir, 'state.json');
    const info = fs.lstatSync(file, { throwIfNoEntry: false });
    if (!info) return scope({ branch });
    if (!info.isFile() || info.size > 2 * 1024 * 1024) return;
    const state = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (state.taskId === taskId && typeof state.planHash === 'string' && state.planHash &&
        Number.isSafeInteger(state.planVersion) && branch && state.branch === branch) return scope(state);
  } catch { /* unreadable task state cannot authorize learning */ }
}

export function matchesTaskScope(root: string, dir: string, taskId: string, run: VerifyReceipt, queued?: PendingVerification, use?: TaskScope) {
  const current = currentTaskScope(root, dir, taskId);
  if (!current || (use && !sameScope(current, use))) return false;
  const receipt = queued ?? scope(run);
  // Standalone tasks can have legacy receipts without branch metadata.
  return (!receipt.planDigest && !current.planDigest && !receipt.branchDigest) || sameScope(current, receipt);
}

// Project before writing. Never copy invocation text, failure excerpts, paths or arbitrary runner fields.
function project(run:VerifyReceipt): PendingVerification | undefined {
  const {at, taskId, ctxUseId, recoveredFromFailure, recovery, status, ok, exitCode, antiGaming, mutatedDuringRun,
    diffHash, beforeDigest, afterDigest, implementationDigest, baseSha, checks, signature, testCommands} = run;
  if (typeof at !== 'string' || typeof taskId !== 'string' || mutatedDuringRun !== false || !diffHash ||
      (ctxUseId && !/^use_[a-f0-9]{12}$/u.test(ctxUseId)) || (!ctxUseId && !recovery)) return;
  const commands = ok ? testCommands : run.commands;
  if (!Array.isArray(commands) || !commands.length || !commands.every(c=>typeof c==='string' && c.trim())) return;
  if (ok ? status!=='pass' || exitCode!==0 || !antiGaming || checks?.behavior!=='pass' || checks.tests!=='pass'
         : status!=='fail' || exitCode!==1 || !signature?.file || !signature.errorType || !signature.headline) return;
  const runKey = 'verify_' + hash(JSON.stringify([at,diffHash,testCommands])).slice(0,12);
  return {
    taskId,
    ctxUseId,
    at,
    runKey,
    ok,
    status,
    exitCode,
    antiGaming,
    mutatedDuringRun,
    ...scope(run),
    diffHash, beforeDigest, afterDigest, implementationDigest, baseSha,
    checks:{tests:checks?.tests,behavior:checks?.behavior},
    ...(ok ? {testCommands:commands.map(hash)} : {commands:commands.map(hash),
      failureKey:recurrenceKey(signature!.file!,signature!.errorType!,signature!.headline!)}),
    executed: run.executed?.filter(row=>row.kind==='tests' && row.command===commands[0])
      .map(({command,kind,status,exitCode,caseIds,testSource})=>({command:hash(command),kind,status,exitCode,caseIds,testSource})),
    assertionEvidence: run.assertionEvidence?.map(({reason,expected,missing})=>({reason,expected,missing})),
    recoveredFromFailure,
    ...(recovery && {recovery:{evidenceId:recovery.evidenceId,commandHash:recovery.commandHash,caseIds:recovery.caseIds}}),
  };
}

function load(file:string, task:string): PendingVerification[] {
  const info = fs.lstatSync(file,{throwIfNoEntry:false});
  if (!info) return [];
  if (!info.isFile() || info.size > MAX_BYTES) throw Error('Invalid verification queue');
  const rows = JSON.parse(fs.readFileSync(file,'utf8'));
  if (!Array.isArray(rows) || rows.length>MAX_RECEIPTS) throw Error('Invalid verification queue');
  const now = Date.now();
  return rows.filter(row=>row?.taskId===task && typeof row.at==='string' && Date.parse(row.at)<=now &&
    now-Date.parse(row.at)<=VERIFY_FRESHNESS_MS && /^verify_[a-f0-9]{12}$/u.test(row.runKey));
}

// Writers and acknowledgements share a short lock. The Context writer lock serializes scoring.
export function rememberVerification(dir:string, run:VerifyReceipt) {
  const row = project(run);
  if (!row) return;
  const file = path.join(dir,VERIFICATION_QUEUE);
  const lock = acquireLockDir(file+'.lock');
  try {
    const rows = [...load(file,row.taskId),row].slice(-MAX_RECEIPTS);
    while (rows.length && Buffer.byteLength(JSON.stringify(rows))>MAX_BYTES) rows.shift();
    if (rows.length) atomicWriteWithFsync(file,JSON.stringify(rows));
  } finally { releaseLockDir(lock); }
}

// A manual feedback call may precede Stop. Leave the queue intact for full processing.
export function pendingFailures(dir:string, task:string) {
  return load(path.join(dir,VERIFICATION_QUEUE),task).filter(row=>!row.ok && row.ctxUseId);
}

export function consumeVerifications(dir:string, task:string, accept:(row:PendingVerification)=>boolean|void) {
  const file = path.join(dir,VERIFICATION_QUEUE);
  if (!fs.lstatSync(file,{throwIfNoEntry:false})) return;
  const seen = new Set<string>();
  // Settle recurrences before success can promote a trial and change its revision.
  for (const row of load(file,task).sort((a,b)=>Number(a.ok)-Number(b.ok))) {
    if (accept(row) !== false) seen.add(JSON.stringify(row));
  }
  // A producer can append during scoring. Only acknowledge the snapshot that was processed.
  const lock = acquireLockDir(file+'.lock');
  try {
    const remaining = load(file,task).filter(row=>!seen.has(JSON.stringify(row)));
    if (remaining.length) atomicWriteWithFsync(file,JSON.stringify(remaining));
    else fs.rmSync(file,{force:true});
  } finally { releaseLockDir(lock); }
}
