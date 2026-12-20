import { compare } from './experiment.mjs';
import { check, count, rows, token } from '../../craft-common/craft-common-base/advice.mjs';

// Compare only matched workloads. Include failed attempts in every numerator.
export function advise({ attempts, budget, workload, paired }) {
  if (paired !== undefined) {
    check(attempts === undefined);
    return { paired: compare(paired), reconsider: [], trial: null };
  }
  const groups = new Map();
  const failures = new Map();
  const seen = new Set();
  let spent = 0;
  for (const row of rows(attempts)) {
    check(!seen.has(token(row.id)) && typeof row.ok === 'boolean');
    seen.add(row.id);
    if (token(row.workload) !== token(workload)) continue;
    const strategy = token(row.strategy);
    const group = groups.get(strategy) ??
      { strategy, tasks: new Set(), passed: new Set(), tokens: 0, ms: 0 };
    const task = token(row.task);
    check(!group.passed.has(task));
    group.tasks.add(task);
    group.tokens = count(group.tokens + count(row.tokens));
    group.ms = count(group.ms + count(row.ms));
    spent = count(spent + row.tokens);
    if (row.ok) {
      group.passed.add(task);
      failures.delete(task);
    } else {
      const last = failures.get(task);
      const reason = token(row.reason);
      failures.set(task, { reason, count: last?.reason === reason ? last.count + 1 : 1 });
    }
    groups.set(strategy, group);
  }
  const summaries = [...groups.values()].map(({ strategy, tasks, passed, tokens, ms }) => ({
    strategy,
    sample: [...tasks].sort(),
    successes: passed.size,
    tokens,
    ms,
    perSuccess: passed.size ? tokens / passed.size : null,
  }));
  const comparable = summaries.length > 1 && summaries.every((row) =>
    row.sample.length >= 2 && JSON.stringify(row.sample) === JSON.stringify(summaries[0].sample));
  const ranking = summaries.filter((row) => row.successes > 0).sort((a, b) =>
    b.successes - a.successes || a.perSuccess - b.perSuccess || a.ms - b.ms);
  const remaining = count(budget) - spent;
  const reconsider = [...failures].filter(([, row]) => row.count >= 2).map(([task]) => task);
  const best = ranking[0];
  return { summaries,
    spent,
    remaining,
    reconsider,
    comparable,
    trial: comparable && best && best.perSuccess <= remaining ? best.strategy : null };
}
