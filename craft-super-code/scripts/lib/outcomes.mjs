// One sample per task and plan. Repeated measurements replace cumulative totals.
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
  all[key] ||= { tier: task.recommendedTier, attempts: 0, failures: 0, uses: [], recalled: false };
  return { row: all[key], save: () => atomic(file, JSON.stringify(all)) };
}

export function recordAttempt(root, taskId, receipt) {
  if (!taskId || !receipt.commands.length) return;
  try {
    const { row, save } = sample(root, taskId);
    row.attempts++;
    row.passed = receipt.ok && receipt.status === 'pass';
    row.firstPass ??= row.passed;
    if (!row.passed) row.failures++;
    if (receipt.ctxSessionIds?.length) row.recalled = true;
    if (receipt.ctxUseId) row.uses = [...new Set([...row.uses, digest(receipt.ctxUseId)])];
    delete row.tokens;
    delete row.source;
    save();
  } catch (error) {
    process.stderr.write('Outcome unavailable: ' + error.message + '\n');
  }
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
      const key = [row.tier, host, use].join('/');
      const bucket = groups.get(key) || { tier: row.tier, host, use, tasks: 0, passed: 0, firstPass: 0, retries: 0, measured: 0, tokens: 0 };
      bucket.tasks++;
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
    firstPassRate: b.firstPass / b.tasks,
    retriesPerTask: b.retries / b.tasks,
    tokensPerTask: b.measured ? b.tokens / b.measured : null }));
}
