import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { EXTENDED_RULES, Sanitizer } from '@craft/capability-datasec/rules';
import type { VerifyReceipt } from './context-cli-store.ts';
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
  const title = recoveryHeadline(headline).replace(/"/gu, "'").trim().slice(0, 100);
  return 'failure_' + hash(JSON.stringify([file, errorType, title])).slice(0,12);
}

// Only host-owned settings can disable collection. Never accept a project file as permission.
export function collectionPaused(cwd: string) {
  if (process.env.CRAFT_CTX_READ_ONLY === '1') return true;
  const configured = process.env.CRAFT_CTX_PRIVATE_DIRS;
  if (!configured) return false;
  try {
    const current = fs.realpathSync(cwd);
    return configured.split(path.delimiter).some(dir => {
      if (!path.isAbsolute(dir)) return true;
      const rel = path.relative(fs.realpathSync(dir), current);
      return !path.isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + path.sep);
    });
  } catch { return true; }
}

export interface PendingVerification extends VerifyReceipt {
  at: string;
  taskId: string;
  failureKey?: string;
  runKey: string;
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
    taskId, ctxUseId, at, runKey, ok, status, exitCode, antiGaming, mutatedDuringRun,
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
