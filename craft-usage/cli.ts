#!/usr/bin/env node
/**
 * craft-usage — Read-only tri-host token usage, cost estimation, and plugin
 * trace health CLI (Claude Code, Codex, and Google Antigravity).
 *
 * Commands:
 *   craft-usage [summary] [--days N] [--host all|claude|codex|antigravity] [--json]
 *   craft-usage trace [--days N] [--plugin all|craft-codebase|craft-super-code|craft-context|craft-datasec|craft-usage] [--root DIR] [--trace-dir DIR] [--json]
 *   craft-usage otel [--input records.json | --latest] [--days N] [--from ISO] [--to ISO] [--host all|claude|codex|antigravity] [--include-prompt]
 */
import { timeline, traceExport } from './timeline.ts';
import { reviewSessions } from './behavior.ts';
import { summarizePressure } from './pressure.ts';
import { outcomes, forecast, billing } from './outcomes.ts';
import { deliveryBudget, reconcileTask } from './task.ts';
import { findLatestSessionFile } from "./latest.ts";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { taskSignals, type TracePlugin } from 'craft-common-base/trace';
import { auditSessionFile, formatSessionAudit } from "./session-audit.ts";
import { readHostLogs, resolveHostLogRoots } from "./transcripts.ts";
import { recordsFromLogs, totalTokens } from "./report.ts";
import { readAntigravityLogs, resolveAntigravityLogRoots } from "./antigravity-transcripts.ts";
import {
  addUsage,
  aggregateOverview,
  aggregateCraftContext,
  aggregateCraftCodebase,
  aggregateCraftSuperCode,
  emptyTotals,
  type MetricTotals,
} from "./aggregate.ts";
import type { UsageRecord } from './types.ts';
import { summarizeMetering, type Metering, type MeasurementState } from './metering.ts';
import { estimateRequest, readPricing, PRICING_NOTE, type PricingTable } from "./pricing.ts";
import { isIsoTimestamp, parseOtelRecords, serializeOtel } from "./otel.ts";
import { buildTraceHealthReport, formatTraceHealthReport } from "./trace-report.ts";
import { collectGitReceipt, type GitReceiptSummary } from "./git-receipt.ts";
import { renderUsageHtmlReport, writeUsageHtmlReport, type HtmlFindingItem } from "./html-report.ts";

export interface ModelSummaryRow {
  readonly host: string;
  readonly model: string;
  readonly requests: number;
  readonly tokens: MetricTotals;
  readonly est_usd: number | null;
  readonly metering: Metering;
  readonly estimate_state: MeasurementState;
}

function summarizeByModel(records: readonly UsageRecord[], pricing: PricingTable): ModelSummaryRow[] {
  const grouped = Map.groupBy(records, row => `${row.host}|${row.model}`);
  return [...grouped.values()].map((rows): ModelSummaryRow => {
    const { host, model } = rows[0];
    const tokens = emptyTotals();
    let estimated: number | null = null;
    let complete = true;
    for (const row of rows) {
      addUsage(tokens, row.usage);
      const cost = estimateRequest(row, pricing);
      if (cost.estimatedUsd !== null) estimated = (estimated ?? 0) + cost.estimatedUsd;
      if (cost.estimateState !== 'known') complete = false;
    }
    return { host, model, requests: rows.length, tokens, metering: summarizeMetering(rows), est_usd: estimated,
      estimate_state: estimated === null ? 'unknown' : complete ? 'known' : 'partial' };
  })
    .sort((a, b) => (b.est_usd ?? -1) - (a.est_usd ?? -1) || ((b.tokens.input_tokens ?? 0) - (a.tokens.input_tokens ?? 0)));
}

function sumEstimatedUsd(rows: readonly ModelSummaryRow[]) {
  let sum: number | null = null;
  const unpriced = new Set<string>();
  for (const r of rows) {
    if (r.est_usd === null) unpriced.add(r.model);
    else sum = (sum ?? 0) + r.est_usd;
  }
  return { total_est_usd: sum === null ? null : Number(sum.toFixed(12)), unpriced_models: [...unpriced] };
}

function fmtMetric(value: number | null): string {
  return value?.toString() ?? "n/a";
}

function fmtTokens(t: MetricTotals): string {
  const parts = [
    `in=${fmtMetric(t.input_tokens)}`,
    `out=${fmtMetric(t.output_tokens)}`,
    `cache_r=${fmtMetric(t.cache_read_tokens)}`,
  ];
  if (t.cache_write_tokens !== null) parts.push(`cache_w=${t.cache_write_tokens}`);
  if (t.reasoning_tokens !== null) parts.push(`reason=${t.reasoning_tokens}`);
  return parts.join(" ");
}

export async function runCraftUsage(argv: readonly string[], env: Record<string, string | undefined> = process.env): Promise<{ exitCode: number; output: string }> {
  if (argv[0] === 'timeline') {
    try {
      if (argv.length<2 || argv.length>3) throw Error();
      return {exitCode:0,output:JSON.stringify(traceExport(timeline(Number(argv[1]),env),argv[2]))};
    } catch { return {exitCode:2,output:'Expected timeline HOURS (1–720) [quality|cases|otel]'}; }
  }
  if (argv[0] === 'review') {
    try {
      return { exitCode: 0, output: JSON.stringify(await reviewSessions(Number(argv[1]), argv.slice(2))) };
    } catch {
      return { exitCode: 2, output: 'Expected review HOURS SESSION.jsonl [...] within file and size limits' };
    }
  }
  if (argv[0] === 'outcomes' || argv[0] === 'billing') {
    try {
      const report = outcomes(argv.length > 1 ? argv.slice(1) : [process.cwd()]);
      return { exitCode: 0, output: JSON.stringify(argv[0] === 'billing' ? billing(report) : report) };
    } catch {
      return { exitCode: 2, output: 'Cannot inspect selected delivery histories' };
    }
  }
  const task = argv[0] === 'task' ? argv[1] : undefined;
  if (argv[0] === 'task' && (!task || task.startsWith('-'))) return { exitCode: 2, output: 'Usage: task ID [--links FILE] [--enforce-budget]' };
  const periodReport = argv[0] === 'report' || argv[0] === 'efficiency';
  const otelExport = argv[0] === 'otel';
  if (task) argv = argv.slice(2);
  else if (periodReport || otelExport) argv = argv.slice(1);
  let links: string | undefined;
  let inputFile: string | undefined;
  let includePrompt = false;
  let period = 'day';
  let start = '';
  let end = '';
  if (argv[0] === 'diagnose') argv = ['audit', ...argv.slice(1)];
  let subcmd: "summary" | "trace" | "audit" = "summary";
  let auditFile = "";
  let latest = false;
  let days = 7;
  let explicitDays = false;
  let host: "all" | "claude" | "codex" | "antigravity" = "all";
  let plugin: TracePlugin | "all" = "all";
  let root: string | undefined;
  let traceDir: string | undefined;
  let htmlPath: string | undefined;
  let focus = false;
  let withGit = false;
  let enforceBudget = false;
  let json = false;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    if (arg === "--help" || arg === "-h") {
      return {
        exitCode: 0,
        output: 'Usage: craft-usage [summary|timeline HOURS|trace [--focus]|outcomes [DIR ...]|task ID [--links FILE] [--enforce-budget]|efficiency|report [--period day|week|month --from DATE --to DATE]|otel [--input FILE | --latest] [--include-prompt] [--from ISO] [--to ISO] [--days N]|diagnose|audit <session.jsonl|--latest>] [--days N] [--host all|claude|codex|antigravity] [--plugin all|craft-codebase|craft-super-code|craft-context|craft-datasec|craft-slim|craft-usage] [--root DIR] [--with-git] [--html FILE] [--json]',
      };
    } else if (!task && !periodReport && !otelExport && (arg === "summary" || arg === "trace" || arg === "audit")) {
      subcmd = arg;
    } else if (arg === "--latest" && (subcmd === "audit" || otelExport)) {
      latest = true;
    } else if (arg === "--input" && otelExport && !inputFile) {
      inputFile = argv[++i];
      if (!inputFile || inputFile.startsWith("-")) return { exitCode: 2, output: "otel --input requires a records file" };
    } else if (arg === "--include-prompt" && otelExport) {
      includePrompt = true;
    } else if (arg === "--links" && task && !links) {
      links = argv[++i];
      if (!links || links.startsWith("-")) return { exitCode: 2, output: "task --links requires a file" };
    } else if (arg === "--enforce-budget" && task) {
      enforceBudget = true;
    } else if (periodReport && arg === '--period') {
      period = argv[++i] ?? '';
    } else if ((periodReport || otelExport) && arg === '--from') {
      start = argv[++i] || 'invalid';
    } else if ((periodReport || otelExport) && arg === '--to') {
      end = argv[++i] || 'invalid';
    } else if (arg === "--days") {
      explicitDays = true;
      days = Number(argv[++i]);
      if (!Number.isSafeInteger(days) || days < 1 || !Number.isFinite(new Date(Date.now() - days * 86_400_000).getTime())) {
        return { exitCode: 2, output: "craft-usage: --days requires a positive integer within the date range" };
      }
    } else if (arg === "--host") {
      const h = argv[++i];
      if (h !== "all" && h !== "claude" && h !== "codex" && h !== "antigravity") {
        return { exitCode: 2, output: "craft-usage: expected --host all|claude|codex|antigravity" };
      }
      host = h;
    } else if (arg === "--plugin") {
      const value = argv[++i];
      const supported: readonly string[] = ["all", "craft-codebase", "craft-super-code", "craft-context", "craft-datasec", "craft-slim", "craft-usage"];
      if (!supported.includes(value)) return { exitCode: 2, output: "craft-usage: invalid --plugin" };
      plugin = value as TracePlugin | "all";
    } else if (arg === "--root") {
      root = argv[++i] ?? "";
    } else if (arg === "--focus" && subcmd==='trace') {
      focus=true;
    } else if (arg === "--trace-dir") {
      traceDir = argv[++i] ?? "";
    } else if (arg === "--with-git") {
      withGit = true;
    } else if (arg === "--html") {
      htmlPath = argv[++i] ?? "";
      if (!htmlPath) return { exitCode: 2, output: "craft-usage: --html requires an output path" };
    } else if (arg === "--json") {
      json = true;
    } else if (subcmd === "audit" && !arg.startsWith("-") && !auditFile) {
      auditFile = arg;
    } else {
      return { exitCode: 2, output: `craft-usage: unknown option ${arg}` };
    }
  }

  if (subcmd === "audit") {
    if (latest && auditFile) return { exitCode: 2, output: "choose --latest or a session file" };
    const selected = latest ? findLatestSessionFile(host, env, root) : undefined;
    if (selected) auditFile = selected.file;
    if (!auditFile || !fs.existsSync(path.resolve(auditFile))) {
      return { exitCode: 2, output: `craft-usage audit: session file not found: ${auditFile || "(missing)"}` };
    }
    const report = { ...auditSessionFile(auditFile), ...(selected ? { selectedBy: selected.source } : {}) };
    if (htmlPath) {
      const cache = report.cacheHitRatePct === null ? 'unknown' : `${report.cacheHitRatePct}%`;
      const findings: HtmlFindingItem[] = report.recommendations.map((rec) => ({
        kind: rec.includes("healthy") ? "good" : "bad",
        figure: cache,
        text: rec,
      }));
      writeUsageHtmlReport(
        htmlPath,
        renderUsageHtmlReport({
          title: `Craft Session Audit — ${path.basename(report.file)}`,
          subtitle: `host=${report.host} | peak=${report.peakUsagePct}% | cache_hit=${cache} | cache_breaks=${report.cacheBreaks.length}`,
          data: report as unknown as Record<string, unknown>,
          findings,
        }),
      );
    }
    return { exitCode: 0, output: json ? JSON.stringify(report, null, 2) : formatSessionAudit(report) + (selected ? "\nSelected by " + selected.source : "") };
  }

  if (subcmd === "trace") {
    const repoRoot=path.resolve(root || process.cwd());
    const report = buildTraceHealthReport({ days, plugin, repoRoot, traceDir, host,
      repoName: focus ? path.basename(repoRoot) : undefined });
    if (focus) {
      const names=['craft-context','craft-super-code','craft-codebase','craft-datasec','craft-slim','craft-usage'];
      const rows=names.filter(name=>plugin==='all'||name===plugin).map(name=>{
        const row=report.plugins.find(p=>p.plugin===name);
        return {plugin:name,observed:Boolean(row),calls:row?.calls ?? null,errors:row?.outcomes.error ?? (row ? 0 : null),
          p95_ms:row?.p95_ms ?? null,highlights:row?.highlights ?? null};
      });
      const ctx=rows.find(r=>r.plugin==='craft-context')?.highlights;
      const notices=rows.filter(r=>r.errors).map(r=>r.plugin+' 有 '+r.errors+' 次异常，请先核对失败记录');
      if (ctx && Number(ctx.measured_hooks)>0 && !ctx.shown_hooks)
        notices.push('自动召回未展示条目。先用 craft-ctx pipeline --json 核对来源和范围，再用 recall-check 回放。');
      if (ctx && Number(ctx.store_shown_hooks)>0 && !ctx.adoptions)
        notices.push('有展示但未观察到采用。只在实际使用时绑定任务和 useId。');
      const summary={scope:'repository_basename',host,days,observedEvents:report.total_events,plugins:rows,attention:notices.slice(0,3)};
      return {exitCode:0,output:json ? JSON.stringify(summary,null,2) :
        ['按目录名汇总，可能包含同名仓库。无记录不代表未启用。',...summary.attention,
          ...rows.map(r=>r.plugin+' · '+(r.observed ? r.calls+' 次 · P95 '+r.p95_ms+' ms' : '未观测'))].join('\n')};
    }
    return { exitCode: 0, output: json ? JSON.stringify(report, null, 2) : formatTraceHealthReport(report) };
  }

  const date = (s: string) => /^\d{4}-\d{2}-\d{2}$/u.test(s) && Number.isFinite(Date.parse(s)) &&
    new Date(s).toISOString().startsWith(s);
  if (periodReport && (!['day', 'week', 'month'].includes(period) || ((start || end) && (!date(start) || !date(end) || start >= end)))) {
    return { exitCode: 2, output: 'Expected --period day|week|month and paired UTC --from YYYY-MM-DD --to YYYY-MM-DD (exclusive)' };
  }
  const now = Date.now();
  const fromMs = start ? Date.parse(start) : now - days * 86_400_000;
  const toMs = end ? Date.parse(end) : now;
  if (otelExport) {
    if ((inputFile && latest) || (includePrompt && !inputFile)) {
      return { exitCode: 2, output: 'Use otel --input FILE [--include-prompt] or --latest' };
    }
    const lower = inputFile && !start && !explicitDays ? -Infinity : fromMs;
    const upper = inputFile && !end && !explicitDays ? Infinity : toMs;
    if ((start && !isIsoTimestamp(start)) || (end && !isIsoTimestamp(end)) || lower >= upper) {
      return { exitCode: 2, output: 'Expected ISO --from before --to (exclusive), with a timezone for timestamps' };
    }
    if (inputFile) {
      try {
        if (!fs.lstatSync(inputFile).isFile()) throw new Error('Expected a file');
        const records = parseOtelRecords(JSON.parse(fs.readFileSync(inputFile, 'utf8')))
          .filter(row => (host === 'all' || row.host === host) && Date.parse(row.at) >= lower && Date.parse(row.at) < upper);
        return { exitCode: 0, output: serializeOtel(records, { includePrompt }) };
      } catch {
        return { exitCode: 2, output: 'craft-usage otel: invalid or unreadable --input records file' };
      }
    }
  }
  const from = new Date(fromMs).toISOString();
  const to = new Date(toMs).toISOString();
  // JS Date#getTimezoneOffset() convention: UTC+8 = -480, UTC-5 = +300.
  const tzOffsetMinutes = new Date().getTimezoneOffset();
  const roots = resolveHostLogRoots(env);
  const logs = await readHostLogs({
    claude: host === "all" || host === "claude" ? roots.claude : [],
    codex: host === "all" || host === "codex" ? roots.codex : [],
  }, { from, to });
  const agyRoots = resolveAntigravityLogRoots(env);
  const agy = host === "claude" || host === "codex"
    ? { parsed: { usage: [], contextCosts: [], instructions: [] }, unavailable: [] }
    : await readAntigravityLogs(agyRoots, { from });

  const agyUsage = agy.parsed.usage.filter(row => Date.parse(row.at) >= fromMs && Date.parse(row.at) <= toMs);
  const allCcRecords = recordsFromLogs(logs);
  if (periodReport || otelExport) {
    const records = [...allCcRecords, ...agyUsage].filter(row => (host === 'all' || row.host === host) && Date.parse(row.at) < toMs);
    if (otelExport) return { exitCode: 0, output: serializeOtel(records) };
    const groups = new Map<string, typeof records>();
    for (const row of records) {
      // Bucket by LOCAL wall clock using the same JS getTimezoneOffset() convention
      // as aggregate.bucketKey, then rewind to the start of the local week (Monday).
      const local = new Date(Date.parse(row.at) - tzOffsetMinutes * 60_000);
      if (period === 'week') local.setUTCDate(local.getUTCDate() - ((local.getUTCDay() + 6) % 7));
      const key = local.toISOString().slice(0, period === 'month' ? 7 : 10);
      const group = groups.get(key) ?? [];
      group.push(row);
      groups.set(key, group);
    }
    const buckets = [...groups].sort(([a], [b]) => a.localeCompare(b)).map(([bucket, rows]) => {
      const tasks = new Set<string>();
      const tokens = emptyTotals();
      const rework = emptyTotals();
      const byHost = new Map<string, number>();
      let unassigned = 0;
      for (const row of rows) {
        addUsage(tokens, row.usage);
        byHost.set(row.host, (byHost.get(row.host) ?? 0) + 1);
        if (!row.attribution) unassigned++;
        else {
          tasks.add(row.attribution.task);
          if (row.attribution.stage === 'rework') addUsage(rework, row.usage);
        }
      }
      return { bucket,
        metering: summarizeMetering(rows),
        requests: rows.length,
        hosts: Object.fromEntries(byHost),
        tasks: tasks.size,
        unassigned,
        tokens,
        rework,
        attributedPct: 100 * (rows.length - unassigned) / rows.length };
    });
    const unavailable = logs.unavailable.length + agy.unavailable.length;
    return { exitCode: 0,
      output: JSON.stringify({ from,
        to,
        period,
        host,
        unavailable,
        coverage: records.length ? 'partial' : 'unknown',
        tz_offset_minutes: tzOffsetMinutes,
        buckets }, null, 2) };
  }
  const { table: pricing, info: pricingSource } = readPricing(env);
  if (task) {
    const enforced = enforceBudget || env.CRAFT_TASK_TOKEN_ENFORCE === '1';
    try {
      const records = [...allCcRecords, ...agyUsage].filter(row => host === 'all' || row.host === host);
      const result = reconcileTask(task, records, links ? JSON.parse(fs.readFileSync(links, 'utf8')) : [], pricing, env.CRAFT_PRICING_HISTORY,
        env.CRAFT_TASK_TOKEN_LIMIT === undefined ? undefined : Number(env.CRAFT_TASK_TOKEN_LIMIT));
      const collaboration = taskSignals(root ?? process.cwd(), task, { env, traceDir }, result);
      const delivery = enforced ? deliveryBudget(env) : undefined;
      const budget = { ...result.budget, advisory: !enforced, enforced, delivery };
      const stop = enforced && (budget.state === 'reached' || (delivery && delivery.state !== 'within'));
      return { exitCode: stop ? 1 : 0,
        output: JSON.stringify({ ...result, budget, advisory: budget.advisory, enforced,
          collaboration,
          forecast: forecast(budget.observedInputOutput, env.CRAFT_TASK_PROGRESS_PCT, budget.tokenLimit) }, null, 2) };
    } catch { return { exitCode: 2, output: 'Invalid, missing or conflicting request links, budget or pricing history' }; }
  }
  // Summary needs only the four totals, not a second dedupe or per-file/hourly reports.
  const totals = (rows: UsageRecord[]) => {
    const opts = { tzOffsetMinutes, granularity: 'day' as const, charsPerToken: 3.5 };
    return { total: totalTokens(aggregateOverview(rows, opts)),
      craft_context: totalTokens(aggregateCraftContext(rows, opts)),
      craft_codebase: totalTokens(aggregateCraftCodebase(rows, opts)),
      craft_super_code: totalTokens(aggregateCraftSuperCode(rows, opts)) };
  };

  const records = [...allCcRecords, ...agyUsage];
  const byModel = summarizeByModel(records, pricing);
  const costTotals = sumEstimatedUsd(byModel);
  const estimateState = costTotals.total_est_usd === null ? 'unknown' : byModel.every(m => m.estimate_state === 'known') ? 'known' : 'partial';
  const estimateLabel = costTotals.total_est_usd === null ? "unpriced" :
    `$${costTotals.total_est_usd.toFixed(4)}${estimateState === 'partial' ? ' (partial)' : ''}`;

  const failures = [...logs.unavailable, ...agy.unavailable];
  const pressure = summarizePressure(records);
  const sources = Object.fromEntries(Object.entries({ ...roots, antigravity: agyRoots })
    .filter(([name]) => host === 'all' || host === name).map(([name, dirs]) => {
      const issues = failures.filter(issue => issue.host === name);
      const absent = issues.filter(issue => dirs.includes(issue.path) && /\bENOENT\b/u.test(issue.reason)).length;
      const unavailable = issues.filter(issue => dirs.includes(issue.path)).length === dirs.length;
      // Missing alternative installation roots are normal; an unreadable file is not.
      const unreadable = issues.length - (unavailable ? 0 : absent);
      const requests = pressure.hosts[name]?.requests ?? null;
      const state = unavailable ? 'unavailable' : unreadable ? 'partial' : requests ? 'observed' : 'no_samples';
      return [name, { state, requests, unreadable }] as const;
    }));

  const gitReceipt: GitReceiptSummary | null = withGit
    ? collectGitReceipt(root ?? process.cwd(), { days })
    : null;

  const summary = {
    days,
    host,
    metering: summarizeMetering(records),
    pressure, sources,
    estimate_state: estimateState,
    estimated_usd_total: costTotals.total_est_usd,
    unpriced_models: costTotals.unpriced_models,
    pricing_source: pricingSource,
    pricing_note: PRICING_NOTE,
    by_model: byModel,
    claude_codex: totals(allCcRecords),
    antigravity: { responses: agyUsage.length, ...totals(agyUsage) },
    ...(gitReceipt ? { git_receipt: gitReceipt } : {}),
    ...(failures.some(issue => /EACCES|EPERM|permission denied|operation not permitted/iu.test(issue.reason)) && { permission_denied: true }),
  };

  if (htmlPath) {
    const csvRows: string[][] = [
      ["host", "model", "requests", "input_tokens", "output_tokens", "cache_read_tokens", "est_usd"],
      ...byModel.map((m) => [
        m.host,
        m.model,
        String(m.requests),
        fmtMetric(m.tokens.input_tokens),
        fmtMetric(m.tokens.output_tokens),
        fmtMetric(m.tokens.cache_read_tokens),
        m.est_usd === null ? "unpriced" : m.est_usd.toFixed(4),
      ]),
    ];
    const htmlFindings: HtmlFindingItem[] = [];
    if (gitReceipt) {
      const commitLabel = gitReceipt.gitUnavailable ? "?" : (gitReceipt.commitsWithOurWork === null ? "–" : String(gitReceipt.commitsWithOurWork));
      htmlFindings.push({
        kind: gitReceipt.gitUnavailable ? "bad" : "good",
        figure: commitLabel,
        text: `Git receipt for ${gitReceipt.repoLabel}: ${commitLabel} commits in ${days}d window (${gitReceipt.gitActiveDayOverlap ?? "?"} active commit days).`,
      });
    }
    writeUsageHtmlReport(
      htmlPath,
      renderUsageHtmlReport({
        title: `Craft Usage Report (${days}d, host=${host})`,
        subtitle: `Models=${byModel.length} | Est USD=${estimateLabel} | Self-contained local report (zero network calls)`,
        data: summary as unknown as Record<string, unknown>,
        findings: htmlFindings,
        csvRows,
      }),
    );
  }

  if (json) return { exitCode: 0, output: JSON.stringify(summary, null, 2) };

  const lines = [
    `craft-usage (${days}d, host=${host}, est_usd=${estimateLabel})`,
    'sources | ' + Object.entries(sources).map(([name, s]) => `${name}: ${s.state} (req=${fmtMetric(s.requests)}, unreadable=${s.unreadable})`).join(' | '),
    ...Object.entries(pressure.hosts.claude?.byRole ?? {}).map(([role, row]) =>
      `claude ${role} | req=${row.requests} uncached=${fmtMetric(row.uncached)} out=${fmtMetric(row.output)} large=${row.largeInputs}/${row.measuredInputs}`),
    `normalized input | observed=${fmtMetric(summary.metering.total_input_tokens.observed)} (${summary.metering.total_input_tokens.state}) | uncached=${fmtMetric(summary.metering.uncached_input_tokens.observed)} | cache read=${fmtMetric(summary.metering.cache_read_tokens.observed)}`,
    `pressure | large inputs ≥150k: ${summary.pressure.largeInputs} (complete), ${summary.pressure.incompleteLargeInputs} (lower bound) | Codex turns ≥50 requests: ${summary.pressure.longTurns} (${summary.pressure.longTurnRequests} requests)`,
    ...(allCcRecords.length ? [`claude+codex | total: ${fmtTokens(summary.claude_codex.total)} | ctx: in=${fmtMetric(summary.claude_codex.craft_context.input_tokens)} cb: in=${fmtMetric(summary.claude_codex.craft_codebase.input_tokens)} sc: in=${fmtMetric(summary.claude_codex.craft_super_code.input_tokens)}`] : []),
    ...(agyUsage.length ? [`antigravity  | responses=${summary.antigravity.responses} | total: ${fmtTokens(summary.antigravity.total)} | ctx: in=${fmtMetric(summary.antigravity.craft_context.input_tokens)} cb: in=${fmtMetric(summary.antigravity.craft_codebase.input_tokens)} sc: in=${fmtMetric(summary.antigravity.craft_super_code.input_tokens)}`] : []),
  ];
  if (gitReceipt) {
    const commitDisplay = gitReceipt.gitUnavailable ? "?" : (gitReceipt.commitsWithOurWork === null ? "–" : String(gitReceipt.commitsWithOurWork));
    lines.push(`git_receipt  | repo=${gitReceipt.repoLabel} | commits=${commitDisplay} | active_commit_days=${gitReceipt.gitActiveDayOverlap ?? (gitReceipt.gitUnavailable ? "?" : "–")}`);
  }
  if (htmlPath) {
    lines.push(`html_report  | ${path.resolve(htmlPath)}`);
  }
  if (byModel.length > 0) {
    lines.push("by_model:");
    for (const m of byModel.slice(0, 12)) {
      const priceLabel = m.est_usd === null ? "unpriced" : `$${m.est_usd.toFixed(4)}`;
      lines.push(`  ${m.host} | ${m.model} (req=${m.requests}) | ${fmtTokens(m.tokens)} | est=${priceLabel}`);
    }
  }
  if (summary.permission_denied) lines.push('note: log roots blocked by sandbox/permissions');
  return { exitCode: 0, output: lines.join("\n") };
}

const invokedDirectly = Boolean(process.argv[1]) && fs.existsSync(process.argv[1]) && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url);
if (invokedDirectly) {
  const res = await runCraftUsage(process.argv.slice(2));
  process.stdout.write(`${res.output}\n`);
  process.exitCode = res.exitCode;
}
