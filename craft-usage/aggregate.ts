import type { CodexUsageBlock, ClaudeUsageBlock } from "./transcripts.ts";
import { requestMetadata } from './request-metadata.ts';
import type { RequestMetadata } from './types.ts';
import type {
  ContextCostEvent,
  HostName,
  InstructionInjection,
  TokenUsage,
  UsageRecord,
} from "./types.ts";

const CRAFT_CONTEXT = "craft-context";
const CRAFT_CODEBASE = "craft-codebase";
const CRAFT_SUPER_CODE = "craft-super-code";

/**
 * Is this record attributed to a given Craft bucket?
 *
 * `plugins` (when present) is authoritative and may contain multiple
 * identities: one response can be attributed to both craft-context and
 * craft-codebase, so bucket membership is non-exclusive. Legacy records fall
 * back to the single `plugin` field.
 */
function attributedTo(record: UsageRecord, identity: string): boolean {
  if (record.plugins) return record.plugins.includes(identity);
  return record.plugin === identity;
}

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

/** Only a single, consistent observation can supply a missing counter. */
export function mergeClaudeUsage(group: readonly { usage: TokenUsage }[]): TokenUsage {
  const usage = { ...group[0].usage };
  if (group.length > 1) for (const key of METRIC_KEYS) {
    const values = new Set(group.map(block => block.usage[key]).filter(v => v !== undefined));
    if (values.size === 1) usage[key] = values.values().next().value;
    else if (values.size > 1) delete usage[key];
  }
  return usage;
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
    for (const block of group) if (Date.parse(block.at) < Date.parse(first.at)) first = block;
    // Attribution can sit on any block of the same response (usually all of
    // them); keep the first non-empty value instead of only the earliest one.
    const plugin = group.find((block) => block.plugin)?.plugin;
    const buckets = new Set<string>();
    for (const block of group) for (const bucket of block.craftBuckets ?? []) buckets.add(bucket);
    // Native host attribution is a baseline, not a replacement for per-tool
    // detection: a response can belong to craft-context AND call a craft-codebase
    // tool, and both buckets must keep it. Legacy records without tool-derived
    // buckets fall back to `plugin`.
    if (plugin === CRAFT_CONTEXT || plugin === CRAFT_CODEBASE || plugin === CRAFT_SUPER_CODE) buckets.add(plugin);
    if (buckets.size === 0 && plugin) buckets.add(plugin);
    const record: { -readonly [K in keyof UsageRecord]: UsageRecord[K] } = {
      host: "claude",
      id,
      at: first.at,
      model: first.model,
      usage: mergeClaudeUsage(group),
      ...attributionFor(group),
    };
    if (first.logRole && group.every(b => b.logRole === first.logRole)) record.logRole = first.logRole;
    if (plugin) record.plugin = plugin;
    if (buckets.size > 0) record.plugins = [...buckets];
    records.push(record);
  }
  return records;
}

/** Preserve explicit metadata from repeated content blocks, dropping disputed fields. */
function attributionFor(group: readonly RequestMetadata[]): RequestMetadata {
  const fields = new Map<string, Set<string>>();
  for (const block of group) {
    for (const [key, value] of Object.entries(requestMetadata({ ...block }))) {
      const values = fields.get(key) ?? new Set<string>();
      values.add(JSON.stringify(value));
      fields.set(key, values);
    }
  }
  const result: Record<string, unknown> = {};
  for (const [key, values] of fields) if (values.size === 1) result[key] = JSON.parse([...values][0]);
  return requestMetadata(result);
}

export function dedupeCodex(blocks: readonly CodexUsageBlock[]): UsageRecord[] {
  const seen = new Map<string, CodexUsageBlock[]>();
  for (const block of blocks) {
    const group = seen.get(block.id) ?? [];
    group.push(block);
    seen.set(block.id, group);
  }
  const records: UsageRecord[] = [];
  for (const [id, group] of seen) {
    const block = group[0];
    const record: { -readonly [K in keyof UsageRecord]: UsageRecord[K] } = {
      host: "codex",
      id,
      at: block.at,
      model: block.model,
      usage: block.usage,
      ...attributionFor(group),
    };
    const typedBuckets = block.craftBuckets ?? [];
    const buckets = new Set<string>(typedBuckets);
    if (buckets.size === 0) {
      if (block.craftCodebaseTurn) buckets.add(CRAFT_CODEBASE);
      if (block.craftTurn) buckets.add(CRAFT_CONTEXT);
    }
    if (buckets.size > 0) record.plugins = [...buckets];
    // Legacy single-attribution field. Only claim craft-context when context is
    // one of the attributed buckets; a codebase-only turn must not be labelled
    // context merely because `craft_codebase_*` also matches the legacy
    // `craft_*` prefix that sets `craftTurn`.
    if (buckets.has(CRAFT_CONTEXT)) record.plugin = CRAFT_CONTEXT;
    else if (buckets.has(CRAFT_CODEBASE)) record.plugin = CRAFT_CODEBASE;
    records.push(record);
  }
  return records;
}

/**
 * Compute the local bucket key for an instant.
 *
 * `tzOffsetMinutes` follows JavaScript `Date#getTimezoneOffset()`: minutes
 * WEST of UTC, so UTC+8 is `-480` and UTC-5 is `+300`. Timestamps are UTC;
 * subtracting the offset shifts them onto the local wall clock before slicing,
 * so `2026-12-26T16:30:00Z` at UTC+8 (`-480`) lands on `2026-12-27T00`.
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
  readonly host: HostName;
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
    if (!attributedTo(record, CRAFT_CONTEXT)) continue;
    addToTokenRow(rows, bucketKey(record.at, options.tzOffsetMinutes, options.granularity), record.model, record.usage);
  }
  return rows;
}

/** Aggregate craft-codebase RESPONSE tokens per bucket and model (semantic A). */
export function aggregateCraftCodebase(records: readonly UsageRecord[], options: AggregateOptions): TokenRow[] {
  const rows: MutableTokenRow[] = [];
  for (const record of records) {
    if (!attributedTo(record, CRAFT_CODEBASE)) continue;
    addToTokenRow(rows, bucketKey(record.at, options.tzOffsetMinutes, options.granularity), record.model, record.usage);
  }
  return rows;
}


/** Aggregate craft-super-code RESPONSE tokens per bucket and model (semantic A). */
export function aggregateCraftSuperCode(records: readonly UsageRecord[], options: AggregateOptions): TokenRow[] {
  const rows: MutableTokenRow[] = [];
  for (const record of records) {
    if (!attributedTo(record, CRAFT_SUPER_CODE)) continue;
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
    // An event explicitly attributed to craft-codebase is not a craft-context
    // cost; legacy events without a plugin keep their craft-context default.
    if (event.plugin === CRAFT_CODEBASE) continue;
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

/**
 * Aggregate craft-codebase injection/tool-result cost per bucket (semantics B/C).
 *
 * Same character-to-token estimate as `aggregateContextCost`, but only for
 * events explicitly attributed to craft-codebase. Legacy events without a
 * `plugin` stay in the craft-context bucket, so existing numbers are unchanged.
 */
export function aggregateCodebaseCost(
  events: readonly ContextCostEvent[],
  options: AggregateOptions,
): ContextRow[] {
  const rows: MutableContextRow[] = [];
  for (const event of events) {
    if (event.plugin !== CRAFT_CODEBASE) continue;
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
