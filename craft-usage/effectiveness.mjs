const valid = (n) => Number.isSafeInteger(n) && n >= 0;
const value = (n) => (valid(n) ? n : null);

function cost(usage, seen) {
  if (usage?.coverage !== 'complete' || !usage.charges?.length) return null;
  let total = 0;
  for (const [id, amount] of usage.charges) {
    if (seen.has(id) || !valid(amount)) return null;
    seen.add(id);
    total += amount;
  }
  return value(total);
}

// A missing observation is not a zero. Rework and reasoning overlap total usage.
export function indicators(rows) {
  const seen = new Set();
  const assessed = rows.filter((row) => typeof row.firstAcceptance === 'boolean');
  const successes = rows.filter((row) => row.passed && row.latestAcceptance);
  const bills = rows.map((row) => cost(row.usage, seen));
  const sum = (items) => (items.length && items.every(valid)
    ? value(items.reduce((a, b) => a + b, 0)) : null);
  const total = sum(bills);
  const interventions = sum(rows.map((row) => row.usage?.interventions));
  const elapsed = sum(successes.map((row) => {
    const start = row.usage?.requestedAt;
    return valid(start) ? row.acceptedAt - start : null;
  }));
  const failures = sum(rows.map((row) => row.failures));
  const repeats = sum(rows.map((row) => {
    if (!row.failures) return 0;
    if (row.errors?.length !== row.failures) return null;
    return row.failures - new Set(row.errors).size;
  }));
  return {
    firstAcceptanceRate: assessed.length
      ? assessed.filter((r) => r.firstAcceptance).length / assessed.length : null,
    usdMicrosPerSuccess: successes.length && total !== null ? total / successes.length : null,
    interventions,
    repeatErrorRate: failures && repeats !== null ? repeats / failures : null,
    meanAcceptanceMs: elapsed === null ? null : elapsed / successes.length,
  };
}

export function effectiveness(row, signals, analysis) {
  const { usage } = row;
  const tokens = usage?.tokens ?? {};
  const input = value(tokens.input_tokens);
  const cached = value(tokens.cache_read_tokens);
  let ordinaryInput = null;
  if (usage?.host === 'claude') ordinaryInput = input;
  if (usage?.host === 'codex' && cached !== null && input !== null) {
    ordinaryInput = value(input - cached);
  }
  const actualUsdMicros = cost(usage, new Set());
  const recall = signals.recall?.counts;
  return {
    ordinaryInput,
    cachedInput: cached,
    cacheWrite: value(tokens.cache_write_tokens),
    output: value(tokens.output_tokens),
    reasoning: value(tokens.reasoning_tokens),
    reworkInput: value(usage?.reworkTokens?.input_tokens),
    reworkOutput: value(usage?.reworkTokens?.output_tokens),
    actualUsdMicros,
    pluginUsdMicros: actualUsdMicros === null ? null : value(usage.pluginUsdMicros),
    pluginInput: value(usage?.pluginTokens?.input_tokens),
    pluginOutput: value(usage?.pluginTokens?.output_tokens),
    indicators: indicators([row]),
    executed: analysis.performed?.length ?? 0,
    displayed: value(recall?.displayed),
    adopted: value(recall?.adoptions),
    pairedGain: analysis.experiment?.summary?.eligible ?? null,
    causal: false,
  };
}
