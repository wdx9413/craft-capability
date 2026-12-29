import type { TokenUsage, UsageRecord } from './types.ts';

export function count(value: unknown): number | null {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : null;
}

function sum(...parts: (number | null)[]): number | null {
  let total = 0;
  for (const part of parts) {
    if (part === null) return null;
    total += part;
    if (!Number.isSafeInteger(total)) throw new RangeError('Unsafe token total');
  }
  return total;
}

function observed(...parts: (number | null)[]) {
  const values = parts.filter(n => n !== null);
  return values.length ? sum(...values) : null;
}

/** Only copy counters, even for a structurally wider record supplied by a caller. */
export function rawTokens(usage: TokenUsage) {
  return {
    input_tokens: count(usage.input_tokens), output_tokens: count(usage.output_tokens),
    cache_read_tokens: count(usage.cache_read_tokens), cache_write_tokens: count(usage.cache_write_tokens),
    reasoning_tokens: count(usage.reasoning_tokens),
  };
}

export type TokenRecord = Pick<UsageRecord, 'host' | 'usage' | 'inputKind' | 'outputKind'>;

/** Normalize before grouping. A model slug does not determine the host wire format. */
export function normalizeTokens(record: TokenRecord) {
  const { input_tokens: input, output_tokens: output, cache_read_tokens: read,
    cache_write_tokens: write, reasoning_tokens: reasoning } = rawTokens(record.usage);
  const separateCache = record.host === 'claude' || record.inputKind === 'separate';
  const totalInput = separateCache ? sum(input, read, write) : input;
  // Inclusive hosts report a cached subset. Deduct a distinct write subset only when reported.
  const cached = write === null ? read : sum(read, write);
  const uncached = separateCache ? input : input === null || cached === null ? null : count(input - cached);
  const visibleOnly = record.outputKind === 'visible';
  const totalOutput = visibleOnly ? sum(output, reasoning) : output;
  const visible = visibleOnly ? output : output === null || reasoning === null ? null : count(output - reasoning);
  return {
    total_input_tokens: totalInput, uncached_input_tokens: uncached,
    cache_read_tokens: read, cache_write_tokens: write,
    total_output_tokens: totalOutput, reasoning_tokens: reasoning, visible_output_tokens: visible,
    total_tokens: sum(totalInput, totalOutput),
  };
}

export type NormalizedTokens = ReturnType<typeof normalizeTokens>;
export type MeasurementState = 'known' | 'partial' | 'unknown';
export interface Measurement {
  state: MeasurementState;
  /** Exact value across all expected requests. */
  value: number | null;
  /** Sum of independently observed components, including incomplete requests. */
  observed: number | null;
  known: number;
  unknown: number;
}
export type Metering = Record<keyof NormalizedTokens, Measurement>;

const dimensions = Object.keys(normalizeTokens({ host: 'codex', usage: {} })) as (keyof NormalizedTokens)[];

/** Missing links count against completeness. Never pair fragments from different requests. */
export function summarizeMetering(records: readonly TokenRecord[], missing = 0): Metering {
  const result = {} as Metering;
  for (const key of dimensions) {
    result[key] = { state: 'unknown', known: 0, unknown: missing, observed: null, value: null };
  }
  for (const row of records) {
    const tokens = normalizeTokens(row);
    const input = tokens.total_input_tokens ?? observed(tokens.uncached_input_tokens, tokens.cache_read_tokens, tokens.cache_write_tokens);
    const output = tokens.total_output_tokens ?? observed(tokens.visible_output_tokens, tokens.reasoning_tokens);
    const lowerBounds = { ...tokens, total_input_tokens: input, total_output_tokens: output, total_tokens: observed(input, output) };
    for (const key of dimensions) {
      const m = result[key];
      if (tokens[key] === null) m.unknown++;
      else m.known++;
      const value = lowerBounds[key];
      if (value !== null) m.observed = m.observed === null ? value : sum(m.observed, value);
    }
  }
  for (const m of Object.values(result)) {
    if (m.observed === null) continue;
    m.state = m.unknown ? 'partial' : 'known';
    if (!m.unknown) m.value = m.observed;
  }
  return result;
}
