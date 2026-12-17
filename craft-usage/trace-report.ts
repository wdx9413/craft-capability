/**
 * Operational trace analyzer for `craft-usage trace`.
 *
 * Reads `craft.trace.v1` events emitted by `craft-codebase`, `craft-super-code`,
 * `craft-context`, and `craft-datasec` to surface latency, compression ratio,
 * breaker trips, recall hit rate, feedback closure rate, and datasec blocks.
 */
import { readTraces, type TraceEvent, type TracePlugin } from "craft-common-base/trace";

export interface PluginTraceSummary {
  readonly plugin: TracePlugin;
  readonly calls: number;
  readonly p50_ms: number;
  readonly p95_ms: number;
  readonly outcomes: Readonly<Record<string, number>>;
  readonly highlights: Readonly<Record<string, number | string>>;
}

export interface TraceHealthReport {
  readonly days: number;
  readonly total_events: number;
  readonly plugins: readonly PluginTraceSummary[];
}

function percentile(sorted: readonly number[], pct: number): number {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((pct / 100) * sorted.length) - 1));
  return sorted[idx]!;
}

function numMetric(e: TraceEvent, key: string): number {
  const v = e.metrics[key];
  return typeof v === "number" && Number.isFinite(v) ? v : 0;
}

function boolMetric(e: TraceEvent, key: string): boolean {
  return e.metrics[key] === true;
}

function summarizeHighlights(plugin: TracePlugin, events: readonly TraceEvent[]): Record<string, number | string> {
  if (plugin === "craft-codebase") {
    const truncated = events.filter((e) => boolMetric(e, "truncated")).length;
    const escalated = events.filter((e) => boolMetric(e, "escalated_gt5")).length;
    const lspUsed = events.filter((e) => boolMetric(e, "lsp_used")).length;
    const lspFallback = events.filter((e) => boolMetric(e, "lsp_fallback")).length;
    const totalLines = events.reduce((acc, e) => acc + numMetric(e, "output_lines"), 0);
    return {
      avg_output_lines: events.length ? Number((totalLines / events.length).toFixed(1)) : 0,
      truncated,
      escalated_gt5: escalated,
      lsp_used: lspUsed,
      lsp_fallback: lspFallback,
    };
  }
  if (plugin === "craft-super-code") {
    const verifies = events.filter((e) => e.cmd === "verify");
    const verifyPass = verifies.filter((e) => e.outcome === "ok").length;
    const failVerifies = verifies.filter((e) => e.outcome === "fail" || e.outcome === "tripped");
    const avgComp = failVerifies.length
      ? Math.round(failVerifies.reduce((acc, e) => acc + numMetric(e, "compression_pct"), 0) / failVerifies.length)
      : 0;
    const breakerTrips = verifies.filter((e) => boolMetric(e, "breaker_tripped")).length;
    const guardDenies = events.filter((e) => e.cmd === "bash-guard" && (e.outcome === "denied" || e.outcome === "asked")).length;
    const reviewFindings = events.filter((e) => e.cmd === "review" && e.outcome === "fail").length;
    return {
      verify_calls: verifies.length,
      verify_pass_rate: verifies.length ? `${Math.round((verifyPass / verifies.length) * 100)}%` : "n/a",
      avg_dehydrate_pct: `${avgComp}%`,
      breaker_trips: breakerTrips,
      bash_guard_blocks: guardDenies,
      review_findings: reviewFindings,
    };
  }
  if (plugin === "craft-context") {
    const recalls = events.filter((e) => e.cmd === "search" || e.cmd === "hook-recall");
    const recallHits = recalls.filter((e) => numMetric(e, "hit_count") > 0).length;
    const feedbacks = events.filter((e) => e.cmd === "feedback" && e.outcome !== "skipped");
    const staleDemotions = feedbacks.reduce((acc, e) => acc + numMetric(e, "demoted_stale"), 0);
    const upserts = events.filter((e) => e.cmd === "upsert" || e.cmd === "note");
    const redlineRejects = upserts.filter((e) => e.outcome === "denied").length;
    const dupBlocks = upserts.filter((e) => e.outcome === "duplicate").length;
    const conflicts = upserts.reduce((acc, e) => acc + numMetric(e, "conflict_count"), 0);
    return {
      recalls: recalls.length,
      recall_hit_rate: recalls.length ? `${Math.round((recallHits / recalls.length) * 100)}%` : "n/a",
      feedbacks: feedbacks.length,
      feedback_closure_rate: recallHits ? `${Math.min(100, Math.round((feedbacks.length / recallHits) * 100))}%` : "n/a",
      stale_demotions: staleDemotions,
      redline_rejects: redlineRejects,
      dup_blocks: dupBlocks,
      conflict_warnings: conflicts,
    };
  }
  if (plugin === "craft-datasec") {
    const denied = events.filter((e) => e.outcome === "denied").length;
    const asked = events.filter((e) => e.outcome === "asked").length;
    const redacted = events.filter((e) => e.metrics.decision === "redacted").length;
    const errors = events.filter((e) => e.outcome === "error").length;
    return { denied, asked, redacted, errors };
  }
  return {};
}

export function buildTraceHealthReport(options: {
  readonly days?: number;
  readonly plugin?: TracePlugin | "all";
  readonly repoRoot?: string;
  readonly traceDir?: string;
  readonly nowMs?: number;
} = {}): TraceHealthReport {
  const days = Math.max(1, options.days ?? 7);
  const events = readTraces({
    days,
    plugin: options.plugin ?? "all",
    repoRoot: options.repoRoot,
    traceDir: options.traceDir,
    nowMs: options.nowMs,
  });

  const byPlugin = new Map<TracePlugin, TraceEvent[]>();
  for (const e of events) {
    const list = byPlugin.get(e.plugin) ?? [];
    list.push(e);
    byPlugin.set(e.plugin, list);
  }

  const plugins: PluginTraceSummary[] = [];
  for (const [plugin, list] of [...byPlugin.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
    const durations = list.map((e) => e.duration_ms).sort((a, b) => a - b);
    const outcomes: Record<string, number> = {};
    for (const e of list) outcomes[e.outcome] = (outcomes[e.outcome] ?? 0) + 1;
    plugins.push({
      plugin,
      calls: list.length,
      p50_ms: percentile(durations, 50),
      p95_ms: percentile(durations, 95),
      outcomes,
      highlights: summarizeHighlights(plugin, list),
    });
  }

  return { days, total_events: events.length, plugins };
}

export function formatTraceHealthReport(report: TraceHealthReport): string {
  const lines = [`craft-usage trace (${report.days}d, events=${report.total_events})`];
  if (report.plugins.length === 0) {
    lines.push("(no trace events recorded yet)");
    return lines.join("\n");
  }
  for (const p of report.plugins) {
    const hl = Object.entries(p.highlights).map(([k, v]) => `${k}=${v}`).join(" ");
    lines.push(`${p.plugin} | calls=${p.calls} p50=${p.p50_ms}ms p95=${p.p95_ms}ms | ${hl}`);
  }
  return lines.join("\n");
}
