// Token ceilings for the next host step. Never equate trace characters with tokens.
export function allocate(compression, budget) {
  const expanded = compression.expansions >= 2;
  const view = expanded ? 'targeted_source' : 'summary';
  if (!budget) return { total: null, view };
  const total = Math.max(0, Math.min(16384, budget.limit - budget.used));
  const churn = compression.expandedChars > compression.savedChars;
  let sourceShare = budget.warning ? 0.2 : 0.3;
  if (expanded) sourceShare = churn && !budget.warning ? 0.6 : 0.5;
  const sources = Math.floor(total * sourceShare);
  const tests = Math.floor(total * (budget.warning ? 0.4 : 0.3));
  return { total, sources, tests, reserve: total - sources - tests, view };
}
