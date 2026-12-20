// One sample per task and plan. Repeated measurements replace cumulative totals.
import { parseClaudeLines, parseCodexLines } from '../../../craft-usage/transcripts.ts';
import { parseAntigravityLines } from '../../../craft-usage/antigravity-transcripts.ts';
import { dedupeClaude, dedupeCodex } from '../../../craft-usage/aggregate.ts';
import { reconcileTask } from '../../../craft-usage/task.ts';
import { loadPricingTable } from '../../../craft-usage/pricing.ts';
import path from 'node:path';
import fs from 'node:fs';
import { atomic, digest } from './worktree-snapshot.mjs';
import { readTaskState, getTaskDir } from './task-state.mjs';
import { requireInput, safePath } from './tool-cli.mjs';

function sample(root, taskId) {
  const { task } = readTaskState(root, { taskId });
  requireInput(task?.taskId, 'No current task');
  const file = safePath(root, path.join(getTaskDir(root, task.taskId), 'outcomes.json'));
  const all = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : {};
  const key = digest(JSON.stringify([task.planHash, task.planVersion]));
  all[key] ||= { mode: task.mode, attempts: 0, failures: 0, uses: [], recalled: false };
  // Keep one sample per plan. Mixed attempts cannot be attributed to a single mode.
  if (all[key].mode !== task.mode) all[key].mode = 'unknown';
  return { row: all[key], save: () => atomic(file, JSON.stringify(all)) };
}

export function usageObservation(root, taskId) {
  try { return sample(root, taskId).row.usage; } catch { return undefined; }
}

export function recordAttempt(root, taskId, receipt) {
  if (!taskId || !receipt.commands.length) return;
  try {
    const { row, save } = sample(root, taskId);
    row.attempts++;
    row.passed = receipt.ok && receipt.status === 'pass';
    row.verifiedAt = receipt.at;
    row.firstPass ??= row.passed;
    if (!row.passed) row.failures++;
    if (receipt.ctxSessionIds?.length) row.recalled = true;
    if (receipt.ctxUseId) row.uses = [...new Set([...row.uses, digest(receipt.ctxUseId)])];
    delete row.usage;
    delete row.tokens;
    delete row.source;
    save();
  } catch (error) {
    process.stderr.write('Outcome unavailable: ' + error.message + '\n');
  }
}

export function recordAcceptance(root, taskId, rows) {
  const { row, save } = sample(root, taskId);
  row.firstAcceptance ??= rows.every(item => item.result === 'pass');
  save();
}

export function measureUsage(root, taskId, file, host) {
  const { row, save } = sample(root, taskId);
  const source = safePath(root, file);
  const stat = fs.lstatSync(source);
  requireInput(row.attempts && stat.isFile() && stat.size <= 8388608 &&
    ['claude', 'codex', 'antigravity'].includes(host), 'Expected a verified task and a bounded host transcript');
  const content = fs.readFileSync(source, 'utf8');
  const lines = content.split(/\r?\n/u);
  let records;
  if (host === 'claude') records = dedupeClaude(parseClaudeLines(lines).usage);
  else if (host === 'codex') records = dedupeCodex(parseCodexLines(lines).usage);
  else records = parseAntigravityLines(lines).usage;
  const report = reconcileTask(taskId, records, [], loadPricingTable(), process.env.CRAFT_PRICING_HISTORY);
  requireInput(report.matched && Object.values(report.tokens).some(Number.isSafeInteger), 'No attributed usage for this task');
  // A single host file cannot establish full coverage of the task.
  row.usage = { host, digest: digest(content), tokens: report.tokens, matched: report.matched, coverage: report.coverage, billing: report.billing, reworkTokens: report.reworkTokens };
  save();
  return row;
}

export function measure(root, taskId, tokens, source) {
  const { row, save } = sample(root, taskId);
  requireInput(row.attempts && Number.isSafeInteger(tokens) && tokens >= 0 &&
    ['codex', 'claude', 'antigravity'].includes(source), 'Need verification and measured task tokens with host');
  row.tokens = tokens;
  row.source = source;
  save();
  return row;
}

export function metrics(root, useId) {
  const dir = safePath(root, '.craft/tmp/tasks');
  const groups = new Map();
  for (const id of fs.existsSync(dir) ? fs.readdirSync(dir) : []) {
    const file = safePath(root, path.join(dir, id, 'outcomes.json'));
    if (!fs.existsSync(file)) continue;
    for (const row of Object.values(JSON.parse(fs.readFileSync(file, 'utf8')))) {
      if (useId && !row.uses.includes(digest(useId))) continue;
      let use = row.recalled ? 'recalled' : 'unrecorded';
      if (row.uses.length) use = 'used';
      const host = row.source || 'unknown';
      const mode = ['manual', 'auto'].includes(row.mode) ? row.mode : 'unknown';
      const key = [mode, host, use].join('/');
      const bucket = groups.get(key) || { mode, host, use, tasks: 0, passed: 0, firstPass: 0, retries: 0, measured: 0, tokens: 0 };
      bucket.tasks++;
      if (typeof row.firstAcceptance === 'boolean') {
        bucket.acceptedFirst = (bucket.acceptedFirst || 0) + Number(row.firstAcceptance);
        bucket.assessed = (bucket.assessed || 0) + 1;
      }
      bucket.passed += Number(row.passed);
      bucket.firstPass += Number(row.firstPass);
      bucket.retries += row.failures - Number(!row.passed);
      if (row.tokens !== undefined) {
        bucket.measured++;
        bucket.tokens += row.tokens;
      }
      groups.set(key, bucket);
    }
  }
  return [...groups.values()].map(b => ({ ...b,
    firstAcceptanceRate: b.assessed ? b.acceptedFirst / b.assessed : null,
    firstPassRate: b.firstPass / b.tasks,
    retriesPerTask: b.retries / b.tasks,
    tokensPerTask: b.measured ? b.tokens / b.measured : null }));
}
