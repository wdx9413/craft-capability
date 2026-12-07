import type { CodexUsageBlock, ClaudeUsageBlock } from "./transcripts.ts";
import type {
  ContextCostEvent,
  InstructionInjection,
  TokenUsage,
  UsageRecord,
} from "./types.ts";

const CRAFT_CONTEXT = "craft-context";

/** The five token dimensions, in report column order. */
export const METRIC_KEYS = [
  "input_tokens",
  "output_tokens",
  "cache_read_tokens",
  "cache_write_tokens",
  "reasoning_tokens",
] as const;

export type MetricKey = (typeof METRIC_KEYS)[number];

/** A bucket's token totals. `null` means "no record carried this metric". */
export type MetricTotals = Record<MetricKey, number | null>;

export function emptyTotals(): MetricTotals {
  return {
    input_tokens: null,
    output_tokens: null,
    cache_read_tokens: null,
    cache_write_tokens: null,
    reasoning_tokens: null,
  };
}

/** Add one usage into totals, preserving "unknown ≠ zero". */
export function addUsage(totals: MetricTotals, usage: TokenUsage): MetricTotals {
  for (const key of METRIC_KEYS) {
    const value = usage[key];
    if (value === undefined) continue;
    totals[key] = (totals[key] ?? 0) + value;
  }
  return totals;
}

/**
 * De-duplicate Claude content blocks that repeat one API response's usage.
 *
 * Returns one record per `id`, attributed to the EARLIEST timestamp in the
 * group so a single response can never straddle two hour/day buckets.
 */
export function dedupeClaude(blocks: readonly ClaudeUsageBlock[]): UsageRecord[] {
  const groups = new Map<string, ClaudeUsageBlock[]>();
  for (const block of blocks) {
    const group = groups.get(block.id);
    if (group) group.push(block);
    else groups.set(block.id, [block]);
  }
  const records: UsageRecord[] = [];
  for (const [id, group] of groups) {
    let first = group[0];
    for (const block of group) if (block.at < first.at) first = block;
    // Attribution can sit on any block of the same response (usually all of
    // them); keep the first non-empty value instead of only the earliest one.
    const plugin = group.find((block) => block.plugin)?.plugin;
    const record: { -readonly [K in keyof UsageRecord]: UsageRecord[K] } = {
      host: "claude",
      id,
      at: first.at,
      model: first.model,
      usage: first.usage,
    };
    if (plugin) record.plugin = plugin;
    records.push(record);
  }
  return records;
}

/** De-duplicate Codex per-response rows by `response_id`. */
export function dedupeCodex(blocks: readonly CodexUsageBlock[]): UsageRecord[] {
  const seen = new Map<string, CodexUsageBlock>();
  for (const block of blocks) if (!seen.has(block.id)) seen.set(block.id, block);
  const records: UsageRecord[] = [];
  for (const [id, block] of seen) {
    const record: { -readonly [K in keyof UsageRecord]: UsageRecord[K] } = {
      host: "codex",
      id,
      at: block.at,
      model: block.model,
      usage: block.usage,
    };
    if (block.craftTurn) record.plugin = CRAFT_CONTEXT;
    records.push(record);
  }
  return records;
}

/**
 * Compute the local bucket key for an instant.
 *
 * Timestamps are UTC; subtracting the local offset shifts them onto the local
 * wall clock before slicing, so a 23:30Z instant lands on the next local day.
 */
export function bucketKey(iso: string, tzOffsetMinutes: number, granularity: "day" | "hour"): string {
  const local = new Date(Date.parse(iso) - tzOffsetMinutes * 60_000).toISOString();
  return granularity === "day" ? local.slice(0, 10) : `${local.slice(0, 10)}T${local.slice(11, 13)}`;
}

export interface TokenRow {
  readonly bucket: string;
  readonly model: string;
  readonly requests: number;
  readonly tokens: MetricTotals;
}

export interface ContextRow {
  readonly bucket: string;
  readonly kind: "injection" | "tool_result";
  readonly host: "claude" | "codex";
  readonly count: number;
  readonly chars: number;
  readonly tokens: number;
}

export interface InstructionsRow {
  readonly bucket: string;
  readonly path: string;
  readonly kind: string;
  readonly count: number;
  readonly chars: number;
  readonly tokens: number;
}

export interface AggregateOptions {
  readonly tzOffsetMinutes: number;
  readonly granularity: "day" | "hour";
  /** Characters per token used to estimate instruction/context cost. */
  readonly charsPerToken: number;
}

interface MutableTokenRow {
  bucket: string;
  model: string;
  requests: number;
  tokens: MetricTotals;
}

function addToTokenRow(rows: MutableTokenRow[], bucket: string, model: string, usage: TokenUsage): void {
  const existing = rows.find((row) => row.bucket === bucket && row.model === model);
  if (existing) {
    addUsage(existing.tokens, usage);
    existing.requests += 1;
    return;
  }
  rows.push({ bucket, model, requests: 1, tokens: addUsage(emptyTotals(), usage) });
}

/** Aggregate overview totals per bucket and model. */
export function aggregateOverview(records: readonly UsageRecord[], options: AggregateOptions): TokenRow[] {
  const rows: MutableTokenRow[] = [];
  for (const record of records) {
    addToTokenRow(rows, bucketKey(record.at, options.tzOffsetMinutes, options.granularity), record.model, record.usage);
  }
  return rows;
}

/** Aggregate craft-context RESPONSE tokens per bucket and model (semantic A). */
export function aggregateCraftContext(records: readonly UsageRecord[], options: AggregateOptions): TokenRow[] {
  const rows: MutableTokenRow[] = [];
  for (const record of records) {
    if (record.plugin !== CRAFT_CONTEXT) continue;
    addToTokenRow(rows, bucketKey(record.at, options.tzOffsetMinutes, options.granularity), record.model, record.usage);
  }
  return rows;
}

interface MutableContextRow {
  bucket: string;
  kind: ContextCostEvent["kind"];
  host: ContextCostEvent["host"];
  count: number;
  chars: number;
  tokens: number;
}

/**
 * Aggregate craft-context injection/tool-result cost per bucket (semantics B/C).
 *
 * These events have no billed usage row, so tokens are estimated from
 * characters (`ceil(chars / charsPerToken)`).
 */
export function aggregateContextCost(
  events: readonly ContextCostEvent[],
  options: AggregateOptions,
): ContextRow[] {
  const rows: MutableContextRow[] = [];
  for (const event of events) {
    const bucket = bucketKey(event.at, options.tzOffsetMinutes, options.granularity);
    const tokens = Math.ceil(event.chars / options.charsPerToken);
    const existing = rows.find(
      (row) => row.bucket === bucket && row.kind === event.kind && row.host === event.host,
    );
    if (existing) {
      existing.count += 1;
      existing.chars += event.chars;
      existing.tokens += tokens;
    } else {
      rows.push({ bucket, kind: event.kind, host: event.host, count: 1, chars: event.chars, tokens });
    }
  }
  return rows;
}

/** Aggregate instruction-file injections per bucket and file. */
export function aggregateInstructions(
  instructions: readonly InstructionInjection[],
  options: AggregateOptions,
): InstructionsRow[] {
  const rows: InstructionsRow[] = [];
  for (const instruction of instructions) {
    const bucket = bucketKey(instruction.at, options.tzOffsetMinutes, options.granularity);
    const tokens = Math.ceil(instruction.chars / options.charsPerToken);
    const existing = rows.find(
      (row) => row.bucket === bucket && row.path === instruction.path && row.kind === instruction.kind,
    );
    if (existing) {
      const mutable = existing as { -readonly [K in keyof InstructionsRow]: InstructionsRow[K] };
      mutable.count += 1;
      mutable.chars += instruction.chars;
      mutable.tokens += tokens;
    } else {
      rows.push({ bucket, path: instruction.path, kind: instruction.kind, count: 1, chars: instruction.chars, tokens });
    }
  }
  return rows;
}
