// Token ceilings for the next host step. Never equate trace characters with tokens.
export function allocate(compression, budget) {
  const expanded = compression.expansions >= 2;
  const view = expanded ? 'targeted_source' : 'summary';
  if (!budget) return { total: null, view };
  const total = Math.min(16384, budget.limit - budget.used);
  const sources = Math.floor(total * (expanded ? 0.5 : 0.3));
  const tests = Math.floor(total * 0.3);
  return { total, sources, tests, reserve: total - sources - tests, view };
}
