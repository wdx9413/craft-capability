export function select(protection, failures, budget, usage = {}) {
  let route = 'standard';
  if (protection.denials || protection.stopRequests) route = 'check_protection';
  else if (failures >= 2) route = 'change_hypothesis';
  else if (budget?.warning || usage.reworkInputTokens > usage.inputTokens / 2) route = 'focus';
  return { route, metered: Number.isSafeInteger(usage.inputTokens) };
}
