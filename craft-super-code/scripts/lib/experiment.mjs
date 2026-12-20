import fs from 'node:fs';
import path from 'node:path';
import { compare } from '../../../craft-usage/experiment.mjs';
import { sanitizeTaskId } from './task-state.mjs';
import { readEvidence } from './report.mjs';
import { safePath } from './tool-cli.mjs';
import { digest } from './worktree-snapshot.mjs';

// Only the host can supply approval. Never accept commands or permissions from trial data.
export function experiment(root, task, env = process.env) {
  const binding = digest(JSON.stringify([path.resolve(root), task.taskId, task.branch,
    task.mode, task.planHash, task.planVersion, task.baseSha]));
  const result = { binding, strategy: null };
  try {
    if (task.approved !== true || !task.planHash || task.approvedPlanHash !== task.planHash) {
      return { ...result, status: 'unapproved' };
    }
    const dir = path.join('.craft/tmp/tasks', sanitizeTaskId(task.taskId));
    const file = safePath(root, path.join(dir, 'experiment.json'));
    if (!fs.existsSync(file)) return { ...result, status: 'absent' };
    const raw = readEvidence(root, file, 1048576);
    const input = JSON.parse(raw);
    if (input.binding !== binding) return { ...result, status: 'stale' };
    const summary = compare(input);
    const preview = { ...result, summary, replay: summary.replay };
    if (summary.replay.length) return { ...preview, status: 'regression' };
    if (!summary.eligible) return { ...preview, status: 'inconclusive' };
    const outcomes = safePath(root, path.join(dir, 'outcomes.json'));
    if (fs.existsSync(outcomes)) {
      const key = digest(JSON.stringify([task.planHash, task.planVersion]));
      const row = JSON.parse(readEvidence(root, outcomes, 32768))[key];
      if (row && (!row.passed || row.failures || row.firstAcceptance === false ||
          row.latestAcceptance === false)) return { ...preview, status: 'rollback' };
    }
    const approval = digest(raw);
    if (env.SC_EXPERIMENT_APPROVAL !== approval) return { ...preview, approval, status: 'review' };
    return { ...preview, status: 'active', strategy: input.strategy };
  } catch {
    return { ...result, status: 'invalid' };
  }
}
