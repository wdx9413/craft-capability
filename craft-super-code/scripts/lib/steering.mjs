import fs from 'node:fs';
import path from 'node:path';
import { learn, lessons } from '../../../craft-context/learning.mjs';
import { allocate } from '../../../craft-slim/allocation.mjs';
import { select, pressure, summarize } from '../../../craft-usage/selection.mjs';
import { readEvidence } from './report.mjs';
import { safePath, safeRuntimePath } from './tool-cli.mjs';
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
    const directory = safeRuntimePath(root, 'tasks');
    const group = cohort(task);
    const ids = fs.readdirSync(directory);
    if (ids.length > 64) return { policy: 'partial' };
    for (const id of ids) {
      if (id === task.taskId) continue;
      const file = safePath(directory, path.join(id, 'outcomes.json'));
      if (!fs.existsSync(file)) continue;
      const data = JSON.parse(readEvidence(directory, file, 32768));
      const state = safePath(directory, path.join(id, 'state.json'));
      if (!fs.existsSync(state)) continue;
      const plan = JSON.parse(readEvidence(directory, state, 65536));
      if (!plan.approved || plan.planHash !== plan.approvedPlanHash || plan.taskId !== id) continue;
      if (plan.mode !== task.mode || cohort(plan) !== group) continue;
      const row = data[digest(JSON.stringify([plan.planHash, plan.planVersion]))];
      if (row?.cohort === group && row.mode === task.mode && typeof row.passed === 'boolean' &&
        typeof row.latestAcceptance === 'boolean' && typeof row.firstAcceptance === 'boolean') {
        history.push(row);
      }
    }
    const keys = task.acceptanceItems.map((item) => digest(item));
    return { ...learn(history), lessons: lessons(history, keys), attribution: summarize(history) };
  } catch {
    return { policy: 'unavailable' };
  }
}

function feedback({ lessons: items = [], attribution = [], rejected }, signals) {
  const proposals = [];
  const propose = (reason, trial, regression) => proposals.push({ reason, trial, regression });
  const cost = pressure(signals.usage.counts);
  if (rejected) propose('qa_regression', 'replay_rejected', 'verify_first_acceptance');
  if (cost.reworkShare > 0.5) propose('rework', 'narrow_scope', 'compare_tokens_per_success');
  if (signals.compression.counts?.expansions >= 2) {
    propose('repeat_expansion', 'targeted_source', 'preserve_failure_lines');
  }
  const recall = signals.recall?.counts;
  if (recall?.displayed && recall.adoptions === 0) {
    propose('unused_recall', 'inspect_relevance', 'compare_adoption');
  }
  if (signals.protection.counts?.denials >= 2) {
    propose('repeat_denial', 'review_policy', 'replay_controls_and_contacts');
  }
  return { causal: false,
    transfer: 'review_required',
    lessons: items,
    attribution,
    pressure: cost,
    proposals };
}

export function steer(root, task, collaboration, failures, budget) {
  const { signals } = collaboration;
  const { lessons: items, attribution, ...history } = priorTasks(root, task);
  const allocation = allocate(signals.compression.counts ?? {}, budget);
  const strategy = select(signals.protection.counts ?? {}, failures, budget, signals.usage.counts);
  const tools = [];
  if (strategy.route === 'check_protection') tools.push('craft-doctor');
  if (strategy.route === 'change_hypothesis') tools.push('craft-diagnose');
  if (history.policy === 'reuse') tools.push('craft-ctx');
  if (history.policy === 'challenge' || history.policy === 'reproduce') tools.push('craft-delivery replay');
  if (allocation.view === 'targeted_source') tools.push('craft-slim --expand');
  if (strategy.route === 'focus') tools.push('craft-usage audit');
  const report = feedback({ lessons: items, attribution, rejected: history.rejected }, signals);
  return { history, allocation, strategy, tools, feedback: report, advisory: true };
}
