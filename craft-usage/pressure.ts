import { normalizeTokens, summarizeMetering } from './metering.ts';
import type { UsageRecord } from './types.ts';

const largeInput = 150_000;
const longTurn = 50;

// A plugin may be associated with a whole turn. Never sum those groups as spend.
export function summarizePressure(records: readonly UsageRecord[]) {
  const sessions = new Map<string, UsageRecord[]>();
  const hosts = new Map<string, UsageRecord[]>();
  const turns = new Map<string, number>();
  const associations = new Map<string, number>();
  let incompleteLargeInputs = 0;
  let largeInputs = 0;
  let measuredInputs = 0;
  let measuredTurnRequests = 0;
  for (const row of records) {
    const tokens = normalizeTokens(row);
    const input = tokens.total_input_tokens;
    if (input === null && (tokens.uncached_input_tokens ?? 0) + (tokens.cache_read_tokens ?? 0)
        + (tokens.cache_write_tokens ?? 0) >= largeInput) incompleteLargeInputs++;
    if (input !== null) {
      measuredInputs++;
      if (input >= largeInput) largeInputs++;
    }
    const group = hosts.get(row.host) ?? [];
    group.push(row);
    hosts.set(row.host, group);
    for (const name of row.plugins ?? (row.plugin ? [row.plugin] : [])) {
      if (['craft-codebase','craft-super-code','craft-context'].includes(name)) {
        associations.set(name, (associations.get(name) ?? 0) + 1);
      }
    }
    if (!row.sessionKey) continue;
    const key = row.host + '/' + row.sessionKey;
    const session = sessions.get(key) ?? [];
    session.push(row);
    sessions.set(key, session);
    if (row.host === 'codex' && row.turnKey) {
      const turn = key + '/' + row.turnKey;
      turns.set(turn, (turns.get(turn) ?? 0) + 1);
      measuredTurnRequests++;
    }
  }
  const byRole = (rows: UsageRecord[]) => Object.fromEntries([...Map.groupBy(rows, row => row.logRole ?? 'unknown')]
    .map(([role, group]) => {
      const m = summarizeMetering(group);
      return [role, { requests: group.length, measuredInputs: m.total_input_tokens.known,
        largeInputs: group.filter(row => (normalizeTokens(row).total_input_tokens ?? 0) >= largeInput).length,
        uncached: m.uncached_input_tokens.value, output: m.total_output_tokens.value }];
    }));
  const heavy = [...turns.values()].filter(n => n >= longTurn);
  const ranked = [...sessions].map(([key, rows]) => {
    const m = summarizeMetering(rows);
    return { key, requests: rows.length, input: m.total_input_tokens.observed,
      uncached: m.uncached_input_tokens.observed, output: m.total_output_tokens.observed,
      state: m.total_tokens.state, first: rows.map(r=>r.at).sort()[0] };
  });
  return {
    measuredInputs, largeInputs, incompleteInputs:records.length-measuredInputs, incompleteLargeInputs, measuredTurnRequests, longTurns: heavy.length,
    longTurnRequests: heavy.reduce((sum,n) => sum+n, 0),
    associatedRequests: Object.fromEntries(associations),
    hosts: Object.fromEntries([...hosts].map(([host,rows]) => [host, { requests:rows.length, metering:summarizeMetering(rows),
      ...(host === 'claude' && { byRole: byRole(rows) }) }] as const)),
    sessions: ranked.sort((a,b) => (b.input ?? -1) - (a.input ?? -1)).slice(0,10),
  };
}
