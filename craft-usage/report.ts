import {
  aggregateCodebaseCost,
  aggregateContextCost,
  aggregateCraftCodebase,
  aggregateCraftContext,
  aggregateCraftSuperCode,
  aggregateInstructions,
  aggregateOverview,
  bucketKey,
  dedupeClaude,
  dedupeCodex,
  emptyTotals,
  METRIC_KEYS,
  type ContextRow,
  type InstructionsRow,
  type MetricKey,
  type MetricTotals,
  type TokenRow,
} from "./aggregate.ts";
import type { HostLogs } from "./transcripts.ts";
import type { HostName, UnavailableReason, UsageRecord } from "./types.ts";

import { summarizeMetering, type Metering } from './metering.ts';

export const USAGE_REPORT_SCHEMA = "craft.usage-host.v1";

export interface UsageReportInput {
  readonly logs: HostLogs;
  /** Local offset in minutes, JS convention: UTC+8 → -480. */
  readonly tzOffsetMinutes: number;
  /** Characters per token for instruction/context estimates. Default 3.5. */
  readonly charsPerToken?: number;
  /** Restrict the report to one host; default both. */
  readonly host?: HostName | "both";
}

export interface HostCoverage {
  readonly from: string | null;
  readonly to: string | null;
  readonly requests: number;
  readonly days: number;
}

export interface MissingMetric {
  readonly host: HostName;
  readonly metric: MetricKey;
  /** Number of records whose log did not carry this metric. */
  readonly records: number;
}

export interface UsageReport {
  readonly schema: typeof USAGE_REPORT_SCHEMA;
  readonly metering: Metering;
  readonly tz_offset_minutes: number;
  readonly chars_per_token: number;
  readonly coverage: Readonly<Record<"claude" | "codex", HostCoverage>> & { readonly antigravity?: HostCoverage };
  /** ① Overview + per-model. */
  readonly overview: { readonly daily: readonly TokenRow[]; readonly hourly: readonly TokenRow[] };
  /** ② craft-context: response tokens (A) + injection/tool-result chars→tokens (B/C). */
  readonly craft_context: {
    readonly daily: { readonly by_model: readonly TokenRow[]; readonly by_cost: readonly ContextRow[] };
    readonly hourly: { readonly by_model: readonly TokenRow[]; readonly by_cost: readonly ContextRow[] };
  };
  /** ④ craft-codebase: response tokens (A) + injection/tool-result chars→tokens (B/C). */
  readonly craft_codebase: {
    readonly daily: { readonly by_model: readonly TokenRow[]; readonly by_cost: readonly ContextRow[] };
    readonly hourly: { readonly by_model: readonly TokenRow[]; readonly by_cost: readonly ContextRow[] };
  };
  /** ⑤ craft-super-code: Skill/subagent response tokens (semantic A); no separate injection bucket yet. */
  readonly craft_super_code: {
    readonly daily: { readonly by_model: readonly TokenRow[]; readonly by_cost: readonly ContextRow[] };
    readonly hourly: { readonly by_model: readonly TokenRow[]; readonly by_cost: readonly ContextRow[] };
  };
  /** ③ Instruction files. */
  readonly instructions: { readonly daily: readonly InstructionsRow[]; readonly hourly: readonly InstructionsRow[] };
  readonly unavailable_metrics: readonly MissingMetric[];
  readonly unavailable_sources: readonly UnavailableReason[];
}

/**
 * Turn parsed host logs into de-duplicated usage records. Codex responses in
 * a turn that called the craft-context server carry `plugin: "craft-context"`.
 */
export function recordsFromLogs(logs: HostLogs): UsageRecord[] {
  return [...dedupeClaude(logs.claude.usage), ...dedupeCodex(logs.codex.usage)];
}

function coverageOf(records: readonly UsageRecord[], tzOffsetMinutes: number): HostCoverage {
  if (records.length === 0) return { from: null, to: null, requests: 0, days: 0 };
  let from = records[0].at;
  let to = records[0].at;
  const days = new Set<string>();
  for (const record of records) {
    const at = Date.parse(record.at);
    if (at < Date.parse(from)) from = record.at;
    if (at > Date.parse(to)) to = record.at;
    days.add(bucketKey(record.at, tzOffsetMinutes, "day"));
  }
  return { from, to, requests: records.length, days: days.size };
}

function missingMetrics(records: readonly UsageRecord[]): MissingMetric[] {
  const counts = new Map<string, number>();
  for (const record of records) {
    for (const metric of METRIC_KEYS) {
      if (record.usage[metric] === undefined) {
        const key = `${record.host}:${metric}`;
        counts.set(key, (counts.get(key) ?? 0) + 1);
      }
    }
  }
  const missing: MissingMetric[] = [];
  for (const host of ["claude", "codex"] as const) {
    for (const metric of METRIC_KEYS) {
      const count = counts.get(`${host}:${metric}`);
      if (count !== undefined) missing.push({ host, metric, records: count });
    }
  }
  return missing;
}

/** Totals across token rows, for callers that only want the sum. */
export function totalTokens(rows: readonly TokenRow[]): MetricTotals {
  const totals = emptyTotals();
  for (const row of rows) {
    for (const metric of METRIC_KEYS) {
      const value = row.tokens[metric];
      if (value === null) continue;
      totals[metric] = (totals[metric] ?? 0) + value;
    }
  }
  return totals;
}

/** Build the full three-category usage report. */
export function buildUsageReport(input: UsageReportInput): UsageReport {
  const tz = input.tzOffsetMinutes;
  const charsPerToken = input.charsPerToken ?? 3.5;
  const host = input.host ?? "both";

  const allRecords = recordsFromLogs(input.logs);
  const records = host === "both" ? allRecords : allRecords.filter((record) => record.host === host);

  const contextCosts = [
    ...input.logs.claude.contextCosts,
    // Codex injection/tool-result events ride the instructions channel with
    // kinds "Injection"/"ToolResult"; hoist them into craft_context here.
    ...input.logs.codex.instructions
      .filter((instruction) => instruction.kind === "ToolResult" || instruction.kind === "Injection")
      .map((instruction) => ({
        host: "codex" as const,
        at: instruction.at,
        kind: (instruction.kind === "ToolResult" ? "tool_result" : "injection") as "tool_result" | "injection",
        chars: instruction.chars,
        // The parser marks craft-codebase MCP results with a synthetic path;
        // keep those costs out of the legacy craft-context bucket.
        ...(instruction.path === "(craft-codebase tool_result)" ? { plugin: "craft-codebase" } : {}),
      })),
  ].filter((event) => host === "both" || event.host === host);
  const instructions = [
    ...input.logs.claude.instructions,
    ...input.logs.codex.instructions.filter((instruction) => instruction.kind !== "ToolResult" && instruction.kind !== "Injection"),
  ].filter((instruction) => host === "both" || instruction.host === host);

  const dayOptions = { tzOffsetMinutes: tz, granularity: "day" as const, charsPerToken };
  const hourOptions = { tzOffsetMinutes: tz, granularity: "hour" as const, charsPerToken };

  const unavailableSources: UnavailableReason[] = [...input.logs.unavailable];

  return {
    schema: USAGE_REPORT_SCHEMA,
    metering: summarizeMetering(records),
    tz_offset_minutes: tz,
    chars_per_token: charsPerToken,
    coverage: {
      claude: coverageOf(allRecords.filter((record) => record.host === "claude"), tz),
      codex: coverageOf(allRecords.filter((record) => record.host === "codex"), tz),
    },
    overview: {
      daily: aggregateOverview(records, dayOptions),
      hourly: aggregateOverview(records, hourOptions),
    },
    craft_context: {
      daily: {
        by_model: aggregateCraftContext(records, dayOptions),
        by_cost: aggregateContextCost(contextCosts, dayOptions),
      },
      hourly: {
        by_model: aggregateCraftContext(records, hourOptions),
        by_cost: aggregateContextCost(contextCosts, hourOptions),
      },
    },
    craft_codebase: {
      daily: {
        by_model: aggregateCraftCodebase(records, dayOptions),
        by_cost: aggregateCodebaseCost(contextCosts, dayOptions),
      },
      hourly: {
        by_model: aggregateCraftCodebase(records, hourOptions),
        by_cost: aggregateCodebaseCost(contextCosts, hourOptions),
      },
    },
    craft_super_code: {
      daily: { by_model: aggregateCraftSuperCode(records, dayOptions), by_cost: [] },
      hourly: { by_model: aggregateCraftSuperCode(records, hourOptions), by_cost: [] },
    },
    instructions: {
      daily: aggregateInstructions(instructions, dayOptions),
      hourly: aggregateInstructions(instructions, hourOptions),
    },
    unavailable_metrics: missingMetrics(records),
    unavailable_sources: unavailableSources,
  };
}
