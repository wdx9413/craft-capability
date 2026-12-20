import fs from 'node:fs';
import path from 'node:path';

export function forecast(tokens: number | null, progress?: string, limit?: number) {
  const pct = Number(progress);
  if (progress !== undefined && !(pct > 0 && pct <= 100)) throw Error('Expected progress in (0,100]');
  const projectedTokens = tokens === null || !pct ? null : Math.ceil(tokens * 100 / pct);
  return { projectedTokens, warning: limit !== undefined && projectedTokens !== null && projectedTokens >= limit };
}

function empty() {
  return {
    tasks: 0,
    passed: 0,
    firstPass: 0,
    rework: 0,
    unknownRework: 0,
    observedTokens: 0,
    measured: 0,
    billedTasks: 0,
    billedMicros: 0,
    duplicateRequests: 0,
    requests: new Map<string, number>(),
    legacy: 0,
    disputed: false,
    firstPassTotal: 0,
    reworkedTotal: 0,
    firstPasses: 0,
    reworkedPasses: 0,
  };
}

type Charge = [string, number];

function checkedCharges(raw: unknown, count: number, micros: number): Charge[] | null {
  if (!Array.isArray(raw) || !raw.length || raw.length !== count) return null;
  const seen = new Set<string>();
  let sum = 0;
  for (const pair of raw) {
    if (!Array.isArray(pair) || pair.length !== 2) return null;
    const [key, amount] = pair;
    if (typeof key !== 'string' || !/^[a-f0-9]{64}$/u.test(key) || seen.has(key)
      || !Number.isSafeInteger(amount) || amount < 0) return null;
    seen.add(key);
    sum += amount;
  }
  return sum === micros ? raw : null;
}

function summarize(bucket: ReturnType<typeof empty>, incomplete: boolean) {
  const { tasks, passed, measured, observedTokens } = bucket;
  const complete = !incomplete && measured === tasks;
  const { requests, disputed, legacy, ...counts } = bucket;
  const reliable = !disputed && !(legacy && bucket.billedTasks > 1)
    && Number.isSafeInteger(bucket.billedMicros);
  return { ...counts,
    uniqueRequests: legacy || disputed ? null : requests.size,
    billedMicros: reliable ? bucket.billedMicros : null,
    actualUsdPerPass: reliable && !incomplete && passed && bucket.billedTasks === tasks
      ? bucket.billedMicros / 1e6 / passed : null,
    firstPassTokens: complete && bucket.firstPasses
      ? bucket.firstPassTotal / bucket.firstPasses : null,
    reworkedPassTokens: complete && bucket.reworkedPasses
      ? bucket.reworkedTotal / bucket.reworkedPasses : null,
    firstPassRate: tasks ? bucket.firstPass / tasks : null,
    reworkRate: tasks && !bucket.unknownRework ? bucket.rework / tasks : null,
    tokensPerPass: complete && passed ? observedTokens / passed : null };
}

// Read only the project directories explicitly selected for aggregation. Never export identifiers.
export function outcomes(directories: string[]) {
  const roots = new Set(directories.map((dir) => fs.realpathSync(dir)));
  const total = empty();
  let copiedTasks = 0;
  const copies = new Set<string>();
  const months = new Map<string, ReturnType<typeof empty>>();
  let undated = 0;
  const groups = new Map<string, ReturnType<typeof empty>>();
  let remainingBytes = 16 * 1024 * 1024;
  let remainingFiles = 4096;
  let incomplete = false;
  for (const root of roots) {
    const dir = path.join(root, '.craft/tmp/tasks');
    if (!fs.existsSync(dir)) continue;
    if (fs.realpathSync(dir) !== dir) throw Error('Unexpected link');
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (entry.isSymbolicLink()) {
        incomplete = true;
        continue;
      }
      const file = path.join(dir, entry.name, 'outcomes.json');
      if (!fs.existsSync(file)) continue;
      const stat = fs.lstatSync(file);
      remainingBytes -= stat.size;
      if (!stat.isFile() || --remainingFiles < 0 || remainingBytes < 0) throw Error('Unsafe or oversized history');
      const plans = JSON.parse(fs.readFileSync(file, 'utf8'));
      for (const [plan, row] of Object.entries<any>(plans)) {
        if (!Number.isSafeInteger(row?.attempts) || row.attempts < 1 ||
            !Array.isArray(row.uses) ||
            typeof row.passed !== 'boolean' || typeof row.firstPass !== 'boolean') {
          incomplete = true;
          continue;
        }
        const usd = row.usage?.billing?.actualUsd;
        const micros = Math.round(usd * 1e6);
        const billed = row.usage?.coverage === 'complete' && Number.isFinite(usd) && usd >= 0
          && Number.isSafeInteger(micros);
        const items = billed ? checkedCharges(row.usage.charges, row.usage.matched, micros) : null;
        if (items) {
          const copy = JSON.stringify([entry.name, plan, row]);
          if (copies.has(copy)) {
            copiedTasks++;
            continue;
          }
          copies.add(copy);
        }
        const mode = ['manual', 'auto'].includes(row.mode) ? row.mode : 'unknown';
        const key = mode + (row.uses.length ? '/used' : '/unrecorded');
        const group = groups.get(key) ?? empty();
        groups.set(key, group);
        const usage = row.usage?.tokens;
        const parts = [usage?.input_tokens, usage?.output_tokens];
        const tokens = row.tokens ?? (parts.every((n) => Number.isSafeInteger(n) && n >= 0) ? parts[0] + parts[1] : null);
        const buckets = [total, group];
        const at = row.verifiedAt;
        if (typeof at === 'string' && Number.isFinite(Date.parse(at)) && new Date(at).toISOString() === at) {
          const month = at.slice(0, 7);
          const period = months.get(month) ?? empty();
          months.set(month, period);
          buckets.push(period);
        } else {
          undated++;
        }
        for (const bucket of buckets) {
          if (billed) {
            bucket.billedTasks++;
            if (items) {
              for (const [id, amount] of items) {
                const known = bucket.requests.get(id);
                if (known === undefined) {
                  bucket.requests.set(id, amount);
                  bucket.billedMicros += amount;
                } else if (known !== amount) bucket.disputed = true;
                else bucket.duplicateRequests++;
              }
            } else if (row.usage.charges === undefined) {
              bucket.legacy++;
              bucket.billedMicros += micros;
            } else bucket.disputed = true;
          }
          bucket.tasks++;
          bucket.passed += Number(row.passed);
          bucket.firstPass += Number(row.firstPass);
          const terminal = Number(!row.passed);
          if (Number.isSafeInteger(row.failures) && row.failures >= terminal &&
              row.failures <= row.attempts - Number(row.passed)) {
            bucket.rework += Number(row.failures > terminal);
          } else {
            bucket.unknownRework++;
          }
          if (Number.isSafeInteger(tokens) && tokens >= 0 && Number.isSafeInteger(bucket.observedTokens + tokens)) {
            bucket.observedTokens += tokens;
            bucket.measured++;
            if (row.passed && row.failures === 0 && row.firstPass) {
              bucket.firstPasses++;
              bucket.firstPassTotal += tokens;
            } else if (row.passed && Number.isSafeInteger(row.failures)
                && row.failures > 0 && row.failures < row.attempts) {
              bucket.reworkedPasses++;
              bucket.reworkedTotal += tokens;
            }
          }
        }
        if (row.usage && row.usage.coverage !== 'complete') incomplete = true;
      }
    }
  }
  return { advisory: true,
    incomplete,
    copiedTasks,
    disputed: total.disputed,
    ...summarize(total, incomplete),
    undated,
    trend: [...months.keys()].sort().map((month) => ({ month, ...summarize(months.get(month)!, incomplete) })),
    groups: [...groups].map(([cohort, values]) => ({ cohort, ...summarize(values, incomplete) })) };
}

// Only publish a total for a complete, request-level ledger. Never extrapolate missing charges.
export function billing(report: ReturnType<typeof outcomes>) {
  const { tasks, billedTasks, uniqueRequests, duplicateRequests } = report;
  const { billedMicros, copiedTasks, disputed } = report;
  const complete = !report.incomplete && tasks > 0 && billedTasks === tasks
    && uniqueRequests !== null && billedMicros !== null;
  return {
    complete,
    copiedTasks,
    disputed,
    uniqueRequests: complete ? uniqueRequests : null,
    duplicateRequests: complete ? duplicateRequests : null,
    actualUsd: complete ? billedMicros / 1e6 : null };
}
