export function select(protection, failures, budget, usage = {}) {
  let route = 'standard';
  if (protection.denials || protection.stopRequests) route = 'check_protection';
  else if (failures >= 2) route = 'change_hypothesis';
  else if (budget?.warning || pressure(usage).reworkShare > 0.5) route = 'focus';
  return { route, metered: Number.isSafeInteger(usage.inputTokens) };
}

const valid = (n) => Number.isSafeInteger(n) && n >= 0;

// Keep unobserved adoption separate and never count a shared charge twice.
export function summarize(history) {
  const groups = new Map();
  const owners = new Map();
  for (const row of history) {
    const { usage } = row;
    const host = ['codex', 'claude', 'antigravity'].includes(usage?.host) ? usage.host : 'unknown';
    const adopted = row.uses?.length ? 'recorded' : 'unobserved';
    const key = [host, adopted].join('/');
    const group = groups.get(key) ?? { host,
      adopted,
      tasks: 0,
      accepted: 0,
      first: 0,
      tokens: 0,
      micros: 0,
      complete: true,
      observations: {} };
    groups.set(key, group);
    group.tasks++;
    const roles = ['verification', 'impact', 'compression', 'protection', 'recall', 'usage'];
    for (const role of roles) {
      if (!row.observed?.includes(role)) continue;
      const count = group.observations[role] ?? { tasks: 0, accepted: 0 };
      count.tasks++;
      if (row.passed && row.latestAcceptance) count.accepted++;
      group.observations[role] = count;
    }
    if (row.firstAcceptance) group.first++;
    if (row.passed && row.latestAcceptance) group.accepted++;
    if (usage?.coverage !== 'complete' || !usage.charges?.length) {
      group.complete = false;
      continue;
    }
    for (const [id, amount] of usage.charges) {
      if (owners.has(id)) {
        group.complete = false;
        owners.get(id).complete = false;
      }
      owners.set(id, group);
      group.complete &&= valid(amount);
      group.micros += amount;
    }
    const { input_tokens: input, output_tokens: output } = usage.tokens;
    group.complete &&= valid(input) && valid(output);
    group.tokens += input + output;
  }
  return [...groups.values()].map((group) => {
    const { host, adopted, tasks, accepted, first, complete, tokens, micros, observations } = group;
    const measured = complete && accepted && valid(tokens) && valid(micros);
    return { observations,
      host,
      contextUse: adopted,
      tasks,
      accepted,
      firstAcceptanceRate: first / tasks,
      tokensPerSuccess: measured ? tokens / accepted : null,
      usdMicrosPerSuccess: measured ? micros / accepted : null };
  });
}

export function pressure(usage = {}) {
  const { inputTokens: total, reworkInputTokens: rework } = usage;
  const known = valid(total) && total > 0 && valid(rework) && rework <= total;
  return { reworkShare: known ? rework / total : null };
}
