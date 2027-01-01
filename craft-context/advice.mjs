import { govern } from './knowledge.mjs';
import { check, rows, token, resolveClaims } from '../../craft-common/craft-common-base/advice.mjs';
import { assessGoal } from '../shared/goal.mjs';

export function advise(input) {
  if (input.kind === 'goal') return assessGoal(input, { check, rows, token });
  const claims = resolveClaims(input);
  const valid = new Set(claims.filter((c) => ['supported', 'observed'].includes(c.state)).map((c) => c.id));
  const candidates = new Map();
  const project = token(input.project);
  for (const row of rows(input.lessons)) {
    const id = token(row.rule);
    if (row.scope === 'once' || row.task === input.task) continue;
    const local = token(row.project) === project;
    if (!local && row.portable !== true) continue;
    const candidate = candidates.get(id) ?? { projects: new Set(),
      tasks: new Set(),
      failures: new Set(),
      values: new Set(),
      explicit: new Set(),
      stale: false };
    candidates.set(id, candidate);
    const supported = rows(row.needs).length && row.needs.every((key) => valid.has(key));
    if (!supported) {
      candidate.stale = true;
      continue;
    }
    const value = token(row.value);
    if (row.scope === 'preference') {
      if (local && row.confirmed === true) candidate.explicit.add(value);
      continue;
    }
    if (row.verified !== true) continue;
    check(typeof row.ok === 'boolean');
    const task = token(row.task);
    if (!row.ok) candidate.failures.add(task);
    else {
      candidate.tasks.add(task);
      candidate.projects.add(row.project);
      candidate.values.add(value);
    }
  }
  const suggestions = [];
  for (const [rule, group] of candidates) {
    const { explicit, values, tasks, projects, failures, stale } = group;
    let action = 'observe';
    if (failures.size) action = 'suspend';
    else if (stale) action = 'refresh';
    else if (explicit.size > 1) action = 'resolve_conflict';
    else if (explicit.size) action = 'preference';
    else if (values.size > 1) action = 'resolve_conflict';
    else if (tasks.size >= 2 && projects.size >= 2) action = 'review_transfer';
    else if (tasks.size >= 2 && projects.has(project)) action = 'trial';
    const value = explicit.size ? [...explicit][0] : [...values][0];
    suggestions.push({ rule,
      action,
      independent: tasks.size,
      value: ['preference', 'trial', 'review_transfer'].includes(action) ? value : undefined });
  }
  const result = { claims, suggestions };
  if (input.knowledge) {
    const { layers, now, scopeFiles = [], acceptanceItems = [], planSummary } = input.knowledge;
    const task = { taskId: input.task, scopeFiles, acceptanceItems, planSummary };
    result.knowledge = govern(layers, task, now);
  }
  return result;
}
