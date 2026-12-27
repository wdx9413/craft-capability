import {createHash} from 'node:crypto';
import {defaultTestStrategy} from './project-policy.mjs';

// Count fresh failed checks, never status reads. Failed coverage inside verify is already counted.
export function recordRepair(task, kind, receipt) {
  const last = task.repair;
  if (!['verify','coverage'].includes(kind) || receipt.coverageFailure || !task.configuration?.testStrategy) return last;
  const key = createHash('sha256').update(JSON.stringify([kind,receipt])).digest('hex');
  if (last?.keys[kind] === key) return last;
  const gaps = new Set(last?.gaps);
  let failures = last?.failures ?? 0;
  const failed = receipt.ok === false || receipt.status === 'unverified' || receipt.checks?.behavior === 'fail';
  if (failed) { failures++; gaps.add(kind); }
  else if (receipt.ok === true) gaps.delete(kind);
  const missed = metric => metric ? Math.max(0,metric.total - metric.covered) : null;
  return { failures, gaps:[...gaps], keys:{...last?.keys, [kind]:key},
    uncoveredLines: kind === 'coverage' ? missed(receipt.lines) : last?.uncoveredLines,
    uncoveredBranches: kind === 'coverage' ? missed(receipt.branches) : last?.uncoveredBranches };
}

export function repairBudget(task, env = process.env) {
  const {maxRepairRounds,maxRepairTokens} = task?.configuration?.testStrategy ?? defaultTestStrategy;
  const { failures = 0, gaps = [], uncoveredLines, uncoveredBranches } = task?.repair ?? {};
  const rounds = Math.max(0,failures - 1);
  const raw = env.SC_REPAIR_TOKENS_USED;
  const tokens = /^\d+$/u.test(raw) && Number.isSafeInteger(Number(raw)) ? Number(raw) : null;
  const stop = !gaps.length ? null : rounds >= maxRepairRounds ? 'repair_rounds' : maxRepairTokens === null ? null
    : tokens === null ? 'repair_usage_unknown' : tokens >= maxRepairTokens ? 'repair_tokens' : null;
  return { rounds, maxRepairRounds, remainingRounds:Math.max(0,maxRepairRounds-rounds), tokens, maxRepairTokens,
    estimatedNextTokens: tokens !== null && rounds ? Math.ceil(tokens / rounds) : null, gaps, uncoveredLines, uncoveredBranches, stop };
}

export function repairPause(task, env = process.env) {
  const budget = repairBudget(task,env);
  if (!budget.stop) return;
  return { action:'pause', code:3, stop:budget.stop, repairBudget:budget, pending:budget.gaps[0],
    text:`补测预算已暂停自动执行，未通过项 ${budget.gaps.join(', ')}。保留验收门禁，核对失败原因、可用计量和剩余风险。` };
}
