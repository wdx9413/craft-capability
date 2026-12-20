import fs from 'node:fs';
import path from 'node:path';
import { learn } from '../../../craft-context/learning.mjs';
import { allocate } from '../../../craft-slim/allocation.mjs';
import { select } from '../../../craft-usage/selection.mjs';
import { readEvidence } from './report.mjs';
import { safePath } from './tool-cli.mjs';
import { digest } from './worktree-snapshot.mjs';

export function cohort(task) {
  return digest(JSON.stringify([
    task.mode, [...task.scopeFiles].sort(), [...task.acceptanceItems].sort(),
  ]));
}

export function priorTasks(root, task) {
  if (process.env.CRAFT_CTX_AUTO_LEARN === 'off') return { policy: 'disabled' };
  const history = [];
  try {
    const directory = safePath(root, '.craft/tmp/tasks');
    const group = cohort(task);
    const ids = fs.readdirSync(directory);
    if (ids.length > 64) return { policy: 'partial' };
    for (const id of ids) {
      if (id === task.taskId) continue;
      const file = safePath(root, path.join(directory, id, 'outcomes.json'));
      if (!fs.existsSync(file)) continue;
      const data = JSON.parse(readEvidence(root, file, 32768));
      const matching = Object.values(data).filter((row) => row.cohort === group &&
        typeof row.latestAcceptance === 'boolean' && typeof row.firstAcceptance === 'boolean');
      if (matching.length) {
        const rejected = matching.find((row) => !row.latestAcceptance || !row.firstAcceptance);
        history.push(rejected ?? matching[0]);
      }
    }
  } catch {
    return { policy: 'unavailable' };
  }
  return learn(history);
}

export function steer(root, task, collaboration, failures, budget) {
  const { signals } = collaboration;
  const history = priorTasks(root, task);
  const allocation = allocate(signals.compression.counts ?? {}, budget);
  const strategy = select(signals.protection.counts ?? {}, failures, budget, signals.usage.counts);
  const tools = [];
  if (strategy.route === 'check_protection') tools.push('craft-doctor');
  if (strategy.route === 'change_hypothesis') tools.push('craft-diagnose');
  if (history.policy === 'reuse') tools.push('craft-ctx');
  if (history.policy === 'challenge' || history.policy === 'reproduce') tools.push('craft-delivery replay');
  if (allocation.view === 'targeted_source') tools.push('craft-slim --expand');
  if (strategy.route === 'focus') tools.push('craft-usage audit');
  return { history, allocation, strategy, tools, advisory: true };
}
