import { createHash } from 'node:crypto';
import { DEFAULT_PRICING_TABLE, requestCostEvidence, type PricingTable } from './pricing.ts';
import { loadPriceHistory } from './price-history.ts';
import { addUsage, emptyTotals } from './aggregate.ts';
import { count, summarizeMetering } from './metering.ts';
import type { RequestAttribution, UsageRecord } from './types.ts';

// craft-delivery uses a cumulative host counter. Never replace that counter with partial request logs.
export function deliveryBudget(env: Record<string, string | undefined>) {
  if (env.SC_TOKEN_LIMIT === undefined) return undefined;
  const tokenLimit = Number(env.SC_TOKEN_LIMIT);
  if (!Number.isSafeInteger(tokenLimit) || tokenLimit <= 0) throw Error('Invalid SC_TOKEN_LIMIT');
  const used = Number(env.SC_TOKEN_USED);
  if (!env.SC_TOKEN_USED?.trim() || !Number.isSafeInteger(used) || used < 0) return { tokenLimit, used: null, state: 'unknown' };
  return { tokenLimit, used, state: used >= tokenLimit ? 'reached' : 'within' };
}

export function reconcileTask(task: string, records: readonly UsageRecord[], links: unknown, pricing: PricingTable = DEFAULT_PRICING_TABLE, historyFile?: string, tokenLimit?: number) {
  if (tokenLimit !== undefined && (!Number.isSafeInteger(tokenLimit) || tokenLimit <= 0)) throw Error('Invalid token limit');
  const history = loadPriceHistory(historyFile);
  const ledger = !Array.isArray(links) && links ? links as Record<string, unknown> : undefined;
  if (ledger) {
    if (ledger.schema !== 'craft.requests.v1' || ledger.task !== task || ledger.closed !== true ||
        !Array.isArray(ledger.requests) || !ledger.requests.length) throw Error('Expected closed request list');
    links = ledger.requests;
  }
  if (!task || !Array.isArray(links)) throw new Error('Expected task ID and request links');
  const key = (host: string, id: string) => JSON.stringify([host, id]);
  const index = new Map<string, UsageRecord>();
  for (const row of records) {
    const id = key(row.host, row.id);
    const prior = index.get(id);
    if (prior && (prior.model !== row.model || (history.length && prior.at !== row.at) || JSON.stringify(prior.usage) !== JSON.stringify(row.usage))) {
      throw new Error('Conflicting request usage');
    }
    index.set(id, row);
  }
  const declared = new Map<string, number>();
  let billed = 0;
  if (ledger) {
    for (const item of links) {
      const id = key(item.host, item.id);
      if (item.task !== task || declared.has(id) || !Number.isSafeInteger(item.usdMicros) ||
          item.usdMicros < 0 || !Number.isSafeInteger(billed + item.usdMicros)) throw Error('Invalid request bill');
      billed += item.usdMicros;
      declared.set(id, item.usdMicros);
    }
  }
  const hosts = new Map<string, ReturnType<typeof emptyTotals>>();
  let priced = 0;
  let estimate = 0;
  const versions = new Map<string, { requests: number; priced: number; rates: Map<string, PricingTable[string]> }>();
  const unassignedTokens = emptyTotals();
  const reworkTokens = emptyTotals();
  const assignments = new Map<string, RequestAttribution>();
  const selected: UsageRecord[] = [];
  const requests: (ReturnType<typeof requestCostEvidence> & { actualUsd: number | null; usdMicros: number | null; priceVersion: string })[] = [];
  const automatic = records.filter(row => row.attribution).map(row => ({ id: row.id, host: row.host, ...row.attribution }));
  for (const link of [...automatic, ...links]) {
    if (!link || !['codex', 'claude', 'antigravity'].includes(link.host)
      || ![link.task, link.id, link.stage, link.agent].every((s) => typeof s === 'string' && s.trim())) {
      throw new Error('Invalid request link');
    }
    const id = key(link.host, link.id);
    const previous = assignments.get(id);
    if (link.retry !== undefined && count(link.retry) === null) throw Error('Invalid retry');
    const retry = link.retry ?? previous?.retry;
    const value = { task: link.task, stage: link.stage, agent: link.agent, ...(retry !== undefined && { retry }) };
    if (previous && (previous.task !== link.task || previous.stage !== link.stage || previous.agent !== link.agent ||
        (previous.retry !== undefined && previous.retry !== retry))) {
      throw new Error('Conflicting request attribution');
    }
    assignments.set(id, value);
  }
  for (const [id, row] of index) if (!assignments.has(id)) addUsage(unassignedTokens, row.usage);
  const tokens = emptyTotals();
  const models = new Map<string, ReturnType<typeof emptyTotals>>();
  const stages = new Map<string, ReturnType<typeof emptyTotals>>();
  const agents = new Map<string, ReturnType<typeof emptyTotals>>();
  let complete = Boolean(ledger);
  let matched = 0;
  let missing = 0;
  for (const [id, link] of assignments) {
    if (link.task !== task) continue;
    const row = index.get(id);
    if (!row) { missing++; continue; }
    if (!declared.has(id) || ![row.usage.input_tokens, row.usage.output_tokens].every(n =>
      Number.isSafeInteger(n) && n! >= 0)) complete = false;
    matched++;
    const snapshot = history.findLast(item => Date.parse(item.effective) <= Date.parse(row.at));
    const version = snapshot?.effective ?? (history.length ? 'unknown' : 'current');
    const rates = snapshot?.rates ?? (history.length ? {} : pricing);
    const group = versions.get(version) ?? { requests: 0, priced: 0, rates: new Map() };
    versions.set(version, group);
    group.requests++;
    selected.push(row);
    const cost = requestCostEvidence({ ...row, attribution: link }, rates);
    const micros = declared.get(id);
    requests.push({ ...cost, priceVersion: version, usdMicros: micros ?? null, actualUsd: micros === undefined ? null : micros / 1e6 });
    if (cost.matched !== null) group.rates.set(cost.matched, rates[cost.matched]);
    if (link.stage === 'rework') addUsage(reworkTokens, row.usage);
    if (cost.estimatedUsd !== null) {
      group.priced++;
      estimate += cost.estimatedUsd;
      priced++;
    }
    models.set(row.model, addUsage(models.get(row.model) ?? emptyTotals(), row.usage));
    hosts.set(row.host, addUsage(hosts.get(row.host) ?? emptyTotals(), row.usage));
    addUsage(tokens, row.usage);
    stages.set(link.stage, addUsage(stages.get(link.stage) ?? emptyTotals(), row.usage));
    agents.set(link.agent, addUsage(agents.get(link.agent) ?? emptyTotals(), row.usage));
  }
  const observedCoverage = matched ? 'partial' : 'unknown';
  const metering = summarizeMetering(selected, missing);
  const { value: normalizedTotal, observed: observedLowerBound } = metering.total_tokens;
  // These two v1 comparison fields are raw counters only, never budget inputs.
  const inputOutput = matched && selected.every(r => count(r.usage.input_tokens) !== null && count(r.usage.output_tokens) !== null)
    ? tokens.input_tokens! + tokens.output_tokens! : null;
  const withCacheRead = inputOutput !== null && selected.every(r => count(r.usage.cache_read_tokens) !== null)
    ? inputOutput + tokens.cache_read_tokens! : null;
  const budgetTokens = { inputOutput, withCacheRead };
  let state = 'unknown';
  if (tokenLimit === undefined) state = 'disabled';
  else if (observedLowerBound !== null && observedLowerBound >= tokenLimit) state = 'reached';
  else if (complete && normalizedTotal !== null) state = 'within';
  const closed = complete && !missing;
  const rework = requests.filter(r => r.attribution!.stage === 'rework');
  const retries = requests.filter(r => r.attribution!.retry !== undefined && r.attribution!.retry > 0);
  function costs(rows: typeof requests) {
    const estimates = rows.flatMap(r => r.estimatedUsd === null ? [] : [r.estimatedUsd]);
    return { requests: rows.length,
      estimatedUsd: estimates.length ? estimates.reduce((a, b) => a + b) : null,
      estimateState: !estimates.length ? 'unknown' : rows.every(r => r.estimateState === 'known') ? 'known' : 'partial',
      actualUsd: closed && rows.length ? rows.reduce((n, r) => n + r.usdMicros!, 0) / 1e6 : null };
  }
  function breakdown(key: 'stage' | 'agent' | 'retry') {
    const groups = Map.groupBy(requests, r => r.attribution![key] ?? 'unknown');
    return Object.fromEntries([...groups].map(([label, rows]) => [label, costs(rows)]));
  }
  const diagnostics = { advisory: true, byStage: breakdown('stage'), byAgent: breakdown('agent'), byRetry: breakdown('retry'),
    rework: costs(rework), retries: costs(retries),
    reworkOrRetry: costs([...new Set([...rework, ...retries])]),
    unknownRetries: requests.filter(r => r.attribution!.retry === undefined).length,
    unknownStage: requests.filter(r => r.attribution!.stage === 'unknown').length,
    measuredDurations: requests.filter(r => r.timing.kind === 'measured').length };
  return { task, metering, requests, diagnostics,
    models: Object.fromEntries(models),
    budget: { state, advisory: true, enforced: false, tokenLimit,
      basis: 'total_input_tokens+total_output_tokens', normalizedTotal, observedLowerBound,
      observedInputOutput: closed ? normalizedTotal : null,
      cache_read_tokens: tokens.cache_read_tokens, budgetTokens },
    matched,
    missing,
    tokens,
    hosts: Object.fromEntries(hosts),
    billing: { source: 'local-api-pricing',
      rates: Object.fromEntries(versions.get('current')?.rates ?? []),
      versions: [...versions].map(([effective, group]) => ({ effective,
        requests: group.requests,
        priced: group.priced,
        rates: Object.fromEntries(group.rates) })),
      tableDigest: createHash('sha256').update(JSON.stringify(history.length ? history : pricing)).digest('hex'),
      estimateState: costs(requests).estimateState,
      estimatedUsd: priced ? Number(estimate.toFixed(12)) : null,
      actualUsd: complete && !missing ? billed / 1000000 : null,
      billSource: ledger ? 'user-supplied-request-list' : null,
      billDigest: ledger ? createHash('sha256').update(JSON.stringify(ledger)).digest('hex') : null,
      unpriced: matched - priced },
    stages: Object.fromEntries(stages),
    agents: Object.fromEntries(agents),
    unassignedTokens,
    reworkTokens,
    unattributed: [...index.keys()].filter((id) => !assignments.has(id)).length,
    coverageScope: ledger ? 'declared-requests' : 'observed-logs',
    coverage: complete && !missing ? 'complete' : observedCoverage };
}
