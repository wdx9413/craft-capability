import { createHash } from 'node:crypto';
import { DEFAULT_PRICING_TABLE, estimateCostUsd, type PricingTable } from './pricing.ts';
import { loadPriceHistory } from './price-history.ts';
import { addUsage, emptyTotals } from './aggregate.ts';
import type { UsageRecord } from './types.ts';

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
  const declared = new Set<string>();
  let billed = 0;
  if (ledger) {
    for (const item of links) {
      const id = key(item.host, item.id);
      if (item.task !== task || declared.has(id) || !Number.isSafeInteger(item.usdMicros) ||
          item.usdMicros < 0 || !Number.isSafeInteger(billed + item.usdMicros)) throw Error('Invalid request bill');
      billed += item.usdMicros;
      declared.add(id);
    }
  }
  const hosts = new Map<string, ReturnType<typeof emptyTotals>>();
  let priced = 0;
  let estimate = 0;
  const versions = new Map<string, { requests: number; priced: number; rates: Map<string, PricingTable[string]> }>();
  const unassignedTokens = emptyTotals();
  const reworkTokens = emptyTotals();
  const assignments = new Map<string, { task: string; stage: string; agent: string }>();
  const automatic = records.filter(row => row.attribution).map(row => ({ id: row.id, host: row.host, ...row.attribution }));
  for (const link of [...automatic, ...links]) {
    if (!link || !['codex', 'claude', 'antigravity'].includes(link.host)
      || ![link.task, link.id, link.stage, link.agent].every((s) => typeof s === 'string' && s.trim())) {
      throw new Error('Invalid request link');
    }
    const id = key(link.host, link.id);
    const value = { task: link.task, stage: link.stage, agent: link.agent };
    if (assignments.has(id) && JSON.stringify(assignments.get(id)) !== JSON.stringify(value)) {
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
    const cost = estimateCostUsd(row.model, row.usage, rates);
    if (cost.matched !== null) group.rates.set(cost.matched, rates[cost.matched]);
    if (link.stage === 'rework') addUsage(reworkTokens, row.usage);
    if (cost.usd !== null) {
      group.priced++;
      estimate += cost.usd;
      priced++;
    }
    models.set(row.model, addUsage(models.get(row.model) ?? emptyTotals(), row.usage));
    hosts.set(row.host, addUsage(hosts.get(row.host) ?? emptyTotals(), row.usage));
    addUsage(tokens, row.usage);
    stages.set(link.stage, addUsage(stages.get(link.stage) ?? emptyTotals(), row.usage));
    agents.set(link.agent, addUsage(agents.get(link.agent) ?? emptyTotals(), row.usage));
  }
  const observedCoverage = matched ? 'partial' : 'unknown';
  const observed = (tokens.input_tokens ?? 0) + (tokens.output_tokens ?? 0);
  let state = 'unknown';
  if (tokenLimit === undefined) state = 'disabled';
  else if (observed >= tokenLimit) state = 'reached';
  else if (complete && !missing) state = 'within';
  return { task,
    models: Object.fromEntries(models),
    budget: { state, tokenLimit, observedInputOutput: matched && complete && !missing ? observed : null },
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
      estimatedUsd: priced ? Number(estimate.toFixed(6)) : null,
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
