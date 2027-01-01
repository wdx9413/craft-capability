/**
 * Operational trace analyzer for `craft-usage trace`.
 *
 * Reads `craft.trace.v1` events emitted by `craft-codebase`, `craft-super-code`,
 * `craft-context`, and `craft-datasec` to surface latency, compression ratio,
 * breaker trips, recall hit rate, feedback closure rate, and datasec blocks.
 */
import { readTraces, type TraceEvent, type TracePlugin as BasePlugin } from "craft-common-base/trace";

type TracePlugin = BasePlugin | "craft-slim";

export interface PluginTraceSummary {
  readonly plugin: TracePlugin;
  readonly calls: number;
  readonly p50_ms: number;
  readonly p95_ms: number;
  readonly outcomes: Readonly<Record<string, number>>;
  readonly highlights: Readonly<Record<string, number | string>>;
}

export interface TraceHealthReport {
  readonly tasks: readonly TaskTotals[];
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

// Only the plugin's fixed command names may become report keys. Trace cmd can contain free text.
function commandHighlights(events: readonly TraceEvent[], commands: readonly string[]): Record<string, number> {
  const result: Record<string, number> = {};
  for (const cmd of commands) {
    const calls = events.filter(e => e.cmd === cmd);
    if (!calls.length) continue;
    const key = cmd.replaceAll('-', '_').replace(/([a-z])([A-Z])/gu, '$1_$2').toLowerCase();
    result[`${key}_calls`] = calls.length;
    // An already-open breaker records a zero placeholder without running verify commands.
    const timed = cmd === 'verify' ? calls.filter(e => e.outcome !== 'tripped' || e.duration_ms > 0 ||
      typeof e.metrics.compression_pct === 'number') : calls;
    if (timed.length !== calls.length) result.verify_measured_calls = timed.length;
    if (!timed.length) continue;
    const durations = timed.map(e => e.duration_ms).sort((a, b) => a - b);
    result[`${key}_sum_ms`] = durations.reduce((sum, ms) => sum + ms, 0);
    result[`${key}_p95_ms`] = percentile(durations, 95);
  }
  return result;
}

function summarizeHighlights(plugin: TracePlugin, events: readonly TraceEvent[]): Record<string, number | string> {
  if (plugin === "craft-slim") {
    const raw = events.reduce((n, e) => n + numMetric(e, "raw_chars"), 0);
    const saved = raw - events.reduce((n, e) => n + numMetric(e, 'slim_chars') + numMetric(e, 'expanded_chars'), 0);
    return { ...commandHighlights(events, ['slim', 'compress', 'expand']),
      total_raw_chars: raw,
      total_saved_chars: saved,
      expansions: events.filter(e => e.cmd === 'expand').length,
      expanded_chars: events.reduce((n, e) => n + numMetric(e, 'expanded_chars'), 0),
      est_saved_tokens: Math.trunc(saved / 3),
      avg_saved_pct: raw ? Number((saved * 100 / raw).toFixed(2)) : 0 };
  }
  if (plugin === "craft-codebase") {
    const truncated = events.filter((e) => boolMetric(e, "truncated")).length;
    const escalated = events.filter((e) => boolMetric(e, "escalated_gt5")).length;
    const lspUsed = events.filter((e) => boolMetric(e, "lsp_used")).length;
    const lspFallback = events.filter((e) => boolMetric(e, "lsp_fallback")).length;
    const totalLines = events.reduce((acc, e) => acc + numMetric(e, "output_lines"), 0);
    return {
      ...commandHighlights(events, ['outline', 'symbol', 'read', 'impact', 'deps', 'diff-impact', 'hotspots']),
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
    const deliveryExits: Record<string, number> = {};
    for (const event of events) {
      if (event.cmd !== 'delivery') continue;
      // Exit 3 covers both a pending delivery and caught exceptions. Keep the original outcome.
      const code = event.metrics.exit_code;
      const exit = typeof code === 'number' && Number.isInteger(code) && code >= 0 && code <= 255 ? code : 'unknown';
      const key = `delivery_exit_${exit}`;
      deliveryExits[key] = (deliveryExits[key] ?? 0) + 1;
    }
    return {
      ...commandHighlights(events, ['write-guard', 'bash-guard', 'stop-gate', 'verify', 'delivery']),
      ...deliveryExits,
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
    const hooks = recalls.filter(e=>e.cmd==='hook-recall');
    const measured = hooks.filter(e=>typeof e.metrics.displayed_count==='number');
    const recallHits = recalls.filter((e) => numMetric(e, "hit_count") > 0).length;
    const feedbacks = events.filter((e) => e.cmd === "feedback" && e.outcome !== "skipped");
    const staleDemotions = feedbacks.reduce((acc, e) => acc + numMetric(e, "demoted_stale"), 0);
    const upserts = events.filter((e) => e.cmd === "upsert" || e.cmd === "note");
    const redlineRejects = upserts.filter((e) => e.outcome === "denied").length;
    const dupBlocks = upserts.filter((e) => e.outcome === "duplicate").length;
    const conflicts = upserts.reduce((acc, e) => acc + numMetric(e, "conflict_count"), 0);
    return {
      ...commandHighlights(events, ['hook-recall', 'search']),
      recalls: recalls.length,
      automatic: hooks.length,
      measured_hooks: measured.length,
      shown_hooks: measured.filter(e=>numMetric(e,'displayed_count')>0 || numMetric(e,'host_hit_count')>0).length,
      store_shown_hooks: measured.filter(e=>numMetric(e,'displayed_count')>0).length,
      host_shown_hooks: measured.filter(e=>numMetric(e,'host_hit_count')>0).length,
      bound_hooks: hooks.filter(e=>e.metrics.task_bound===true).length,
      unknown_binding: hooks.filter(e=>typeof e.metrics.task_bound!=='boolean').length,
      ...Object.fromEntries(['no_active','out_of_scope','needs_review','seen','no_match','filtered','unavailable']
        .map(stage=>['miss_'+stage,hooks.filter(e=>e.metrics.recall_stage===stage).length])),
      adoptions: events.filter(e=>e.cmd==="use" && e.outcome==="ok").length,
      effective: feedbacks.filter(e=>e.metrics.feedback_outcome==="hit" && e.outcome==="ok").length,
      misleading: feedbacks.filter(e=>e.metrics.feedback_outcome==="misleading").length,
      unknown: feedbacks.filter(e=>e.metrics.feedback_outcome==="unknown").length,
      recall_hit_rate: recalls.length ? `${Math.round((recallHits / recalls.length) * 100)}%` : "n/a",
      feedbacks: feedbacks.length,
      // Unlinked event counts cannot establish a conversion rate. Use craft-ctx quality for bound evidence.
      feedback_closure_rate: 'n/a',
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
    const allowed = events.filter(e => e.outcome === 'ok' && e.metrics.decision === 'allow').length;
    const errors = events.filter(e => e.outcome === 'error');
    return {
      ...commandHighlights(events, ['PreToolUse', 'PostToolUse', 'PostToolUseFailure', 'PreInvocation', 'UserPromptSubmit', 'SessionEnd', 'Stop']),
      denied, asked, redacted, allowed, errors: errors.length,
      error_allow: errors.filter(e => e.metrics.decision === 'allow').length,
    };
  }
  return {};
}

// Expansion cost is an observation. It does not establish that compression caused a failure.
export function expansionAdvice(expansions?: number, expandedChars?: number | null) {
  if (expansions === undefined || expansions < 2) return undefined;
  return { advisory: true, strategy: 'retain_more_context', expansions, expandedChars: expandedChars ?? null };
}

interface TaskTotals {
  optimization?: ReturnType<typeof expansionAdvice>;
  task_hash: string;
  calls: number;
  duration_ms: number;
  net_saved_chars: number | null;
  estimated_saved_tokens: number | null;
  measured_tokens: number | null;
  retries: number | null;
  cost_usd: number | null;
}

function summarizeTasks(events: readonly TraceEvent[]): TaskTotals[] {
  const groups = new Map<string, TraceEvent[]>();
  for (const event of events) {
    const key = event.metrics.task_hash;
    if (typeof key !== "string" || !/^[a-f0-9]{24}$/.test(key)) continue;
    const group = groups.get(key) ?? [];
    group.push(event);
    groups.set(key, group);
  }
  return Array.from(groups, ([task_hash, group]) => {
    const slim = group.filter(e => String(e.plugin) === "craft-slim");
    const sum = (key: string, rows = group) =>
      rows.length && rows.every(e => Number.isFinite(e.metrics[key]) && numMetric(e,key) >= 0)
        ? rows.reduce((n,e) => n + numMetric(e,key), 0) : null;
    const sumPresent = (key: string, rows = group) => {
      const matched = rows.filter(e => e.metrics[key] !== undefined);
      return matched.length && matched.every(e => Number.isFinite(e.metrics[key]) && numMetric(e, key) >= 0)
        ? matched.reduce((n, e) => n + numMetric(e, key), 0) : null;
    };
    const compressed = slim.filter(e => e.cmd !== 'expand');
    const expanded = slim.filter(e => e.cmd === 'expand');
    const raw = sum('raw_chars', compressed);
    const output = sum('slim_chars', compressed);
    const reread = expanded.length ? sum('expanded_chars', expanded) : 0;
    const saved = raw === null || output === null || reread === null ? null : raw - output - reread;
    return {
      optimization: expansionAdvice(expanded.length, reread),
      task_hash, calls: group.length,
      duration_ms: group.reduce((n,e) => n + e.duration_ms, 0),
      net_saved_chars: saved,
      estimated_saved_tokens: saved === null ? null : Math.trunc(saved / 3),
      measured_tokens: sumPresent("measured_tokens"), retries: sumPresent("retries"), cost_usd: sumPresent("cost_usd"),
    };
  });
}

export function buildTraceHealthReport(options: {
  readonly days?: number;
  readonly plugin?: TracePlugin | "all";
  readonly repoRoot?: string;
  readonly traceDir?: string;
  readonly nowMs?: number;
  readonly repoName?: string;
  readonly host?: string;
} = {}): TraceHealthReport {
  const days = Math.max(1, options.days ?? 7);
  const rawEvents = readTraces({
    days,
    plugin: options.plugin === "craft-slim" ? "all" : options.plugin ?? "all",
    repoRoot: options.repoRoot,
    traceDir: options.traceDir,
    nowMs: options.nowMs,
  });

  const events = rawEvents.filter(e=>(options.plugin !== 'craft-slim' || String(e.plugin)==='craft-slim')
    && (!options.repoName || options.repoName===e.repo)
    && (!options.host || options.host==='all' || options.host===e.host));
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

  return { days, total_events: events.length, plugins, tasks: summarizeTasks(events) };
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
  for (const task of report.tasks) {
    lines.push(Object.entries(task).map(([k,v]) => k + "=" + (v ?? "unknown")).join(" "));
  }
  return lines.join("\n");
}
