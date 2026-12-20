#!/usr/bin/env node
/**
 * craft-usage — Read-only tri-host token usage, cost estimation, and plugin
 * trace health CLI (Claude Code, Codex, and Google Antigravity).
 *
 * Commands:
 *   craft-usage [summary] [--days N] [--host all|claude|codex|antigravity] [--json]
 *   craft-usage trace [--days N] [--plugin all|craft-codebase|craft-super-code|craft-context|craft-datasec|craft-usage] [--root DIR] [--trace-dir DIR] [--json]
 */
import { outcomes, forecast, billing } from './outcomes.ts';
import { reconcileTask } from './task.ts';
import { findLatestSessionFile } from "./latest.ts";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { taskSignals, type TracePlugin } from 'craft-common-base/trace';
import { auditSessionFile, formatSessionAudit } from "./session-audit.ts";
import { readHostLogs, resolveHostLogRoots } from "./transcripts.ts";
import { buildUsageReport, recordsFromLogs, totalTokens } from "./report.ts";
import { readAntigravityLogs, resolveAntigravityLogRoots } from "./antigravity-transcripts.ts";
import {
  addUsage,
  aggregateOverview,
  aggregateCraftContext,
  aggregateCraftCodebase,
  aggregateCraftSuperCode,
  emptyTotals,
  METRIC_KEYS,
  type MetricTotals,
  type TokenRow,
} from "./aggregate.ts";
import { estimateCostUsd, loadPricingTable, type PricingTable } from "./pricing.ts";
import { buildTraceHealthReport, formatTraceHealthReport } from "./trace-report.ts";
import { collectGitReceipt, type GitReceiptSummary } from "./git-receipt.ts";
import { renderUsageHtmlReport, writeUsageHtmlReport, type HtmlFindingItem } from "./html-report.ts";

export interface ModelSummaryRow {
  readonly host: string;
  readonly model: string;
  readonly requests: number;
  readonly tokens: MetricTotals;
  readonly est_usd: number | null;
}

function summarizeByModel(
  groups: readonly { readonly host: "claude" | "codex" | "antigravity"; readonly rows: readonly TokenRow[] }[],
  pricing: PricingTable,
): ModelSummaryRow[] {
  const grouped = new Map<string, { host: string; model: string; requests: number; tokens: MetricTotals }>();
  for (const { host, rows } of groups) {
    for (const row of rows) {
      const key = `${host}|${row.model}`;
      let acc = grouped.get(key);
      if (!acc) {
        acc = { host, model: row.model, requests: 0, tokens: emptyTotals() };
        grouped.set(key, acc);
      }
      acc.requests += row.requests;
      for (const m of METRIC_KEYS) {
        const v = row.tokens[m];
        if (v !== null) acc.tokens[m] = (acc.tokens[m] ?? 0) + v;
      }
    }
  }
  return [...grouped.values()]
    .map((g) => ({ ...g, est_usd: estimateCostUsd(g.model, g.tokens, pricing).usd }))
    .sort((a, b) => (b.est_usd ?? -1) - (a.est_usd ?? -1) || ((b.tokens.input_tokens ?? 0) - (a.tokens.input_tokens ?? 0)));
}

function sumEstimatedUsd(rows: readonly ModelSummaryRow[]): { total_est_usd: number; unpriced_models: string[] } {
  let sum = 0;
  const unpriced: string[] = [];
  for (const r of rows) {
    if (r.est_usd === null) unpriced.push(r.model);
    else sum += r.est_usd;
  }
  return { total_est_usd: Number(sum.toFixed(4)), unpriced_models: [...new Set(unpriced)] };
}

function fmtTokens(t: MetricTotals): string {
  const parts = [
    `in=${t.input_tokens ?? 0}`,
    `out=${t.output_tokens ?? 0}`,
    `cache_r=${t.cache_read_tokens ?? 0}`,
  ];
  if (t.cache_write_tokens) parts.push(`cache_w=${t.cache_write_tokens}`);
  if (t.reasoning_tokens) parts.push(`reason=${t.reasoning_tokens}`);
  return parts.join(" ");
}

export async function runCraftUsage(argv: readonly string[], env: Record<string, string | undefined> = process.env): Promise<{ exitCode: number; output: string }> {
  if (argv[0] === 'outcomes' || argv[0] === 'billing') {
    try {
      const report = outcomes(argv.length > 1 ? argv.slice(1) : [process.cwd()]);
      return { exitCode: 0, output: JSON.stringify(argv[0] === 'billing' ? billing(report) : report) };
    } catch {
      return { exitCode: 2, output: 'Cannot inspect selected delivery histories' };
    }
  }
  const task = argv[0] === 'task' ? argv[1] : undefined;
  if (argv[0] === 'task') {
    if (!task || task.startsWith('-') || (argv[2] === '--links' && !argv[3])) return { exitCode: 2, output: 'Usage: task ID [--links FILE]' };
  }
  const links = task && argv[2] === '--links' ? argv[3] : undefined;
  if (task) argv = argv.slice(links ? 4 : 2);
  const periodReport = argv[0] === 'report' || argv[0] === 'efficiency';
  if (periodReport) argv = argv.slice(1);
  let period = 'day';
  let start = '';
  let end = '';
  if (argv[0] === 'diagnose') argv = ['audit', ...argv.slice(1)];
  let subcmd: "summary" | "trace" | "audit" = "summary";
  let auditFile = "";
  let latest = false;
  let days = 7;
  let host: "all" | "claude" | "codex" | "antigravity" = "all";
  let plugin: TracePlugin | "all" = "all";
  let root: string | undefined;
  let traceDir: string | undefined;
  let htmlPath: string | undefined;
  let withGit = false;
  let json = false;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    if (arg === "--help" || arg === "-h") {
      return {
        exitCode: 0,
        output: 'Usage: craft-usage [summary|trace|outcomes [DIR ...]|task ID [--links FILE]|efficiency|report [--period day|week|month --from DATE --to DATE]|diagnose|audit <session.jsonl|--latest>] [--days N] [--host all|claude|codex|antigravity] [--plugin all|craft-codebase|craft-super-code|craft-context|craft-datasec|craft-slim|craft-usage] [--root DIR] [--with-git] [--html FILE] [--json]',
      };
    } else if (arg === "summary" || arg === "trace" || arg === "audit") {
      subcmd = arg;
    } else if (arg === "--latest" && subcmd === "audit") {
      latest = true;
    } else if (periodReport && arg === '--period') {
      period = argv[++i] ?? '';
    } else if (periodReport && arg === '--from') {
      start = argv[++i] ?? 'invalid';
    } else if (periodReport && arg === '--to') {
      end = argv[++i] ?? 'invalid';
    } else if (arg === "--days") {
      days = Number(argv[++i]);
      if (!Number.isSafeInteger(days) || days < 1 || !Number.isFinite(new Date(Date.now() - days * 86_400_000).getTime())) {
        return { exitCode: 2, output: "craft-usage: --days requires a positive integer within the date range" };
      }
    } else if (arg === "--host") {
      const h = argv[++i] ?? "all";
      if (h !== "all" && h !== "claude" && h !== "codex" && h !== "antigravity") {
        return { exitCode: 2, output: `craft-usage: invalid host ${h}` };
      }
      host = h;
    } else if (arg === "--plugin") {
      const value = argv[++i];
      const supported: readonly string[] = ["all", "craft-codebase", "craft-super-code", "craft-context", "craft-datasec", "craft-slim", "craft-usage"];
      if (!supported.includes(value)) return { exitCode: 2, output: "craft-usage: invalid --plugin" };
      plugin = value as TracePlugin | "all";
    } else if (arg === "--root") {
      root = argv[++i] ?? "";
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
      const findings: HtmlFindingItem[] = report.recommendations.map((rec) => ({
        kind: rec.includes("healthy") ? "good" : "bad",
        figure: `${report.cacheHitRatePct}%`,
        text: rec,
      }));
      writeUsageHtmlReport(
        htmlPath,
        renderUsageHtmlReport({
          title: `Craft Session Audit — ${path.basename(report.file)}`,
          subtitle: `host=${report.host} | peak=${report.peakUsagePct}% | cache_hit=${report.cacheHitRatePct}% | cache_breaks=${report.cacheBreaks.length}`,
          data: report as unknown as Record<string, unknown>,
          findings,
        }),
      );
    }
    return { exitCode: 0, output: json ? JSON.stringify(report, null, 2) : formatSessionAudit(report) + (selected ? "\nSelected by " + selected.source : "") };
  }

  if (subcmd === "trace") {
    const report = buildTraceHealthReport({ days, plugin, repoRoot: root ?? process.cwd(), traceDir });
    return { exitCode: 0, output: json ? JSON.stringify(report, null, 2) : formatTraceHealthReport(report) };
  }

  const date = (s: string) => /^\d{4}-\d{2}-\d{2}$/u.test(s) && Number.isFinite(Date.parse(s)) &&
    new Date(s).toISOString().startsWith(s);
  if (!['day', 'week', 'month'].includes(period) || ((start || end) && (!date(start) || !date(end) || start >= end))) {
    return { exitCode: 2, output: 'Expected --period day|week|month and paired UTC --from YYYY-MM-DD --to YYYY-MM-DD (exclusive)' };
  }
  const from = new Date(start || Date.now() - days * 86_400_000).toISOString();
  const to = new Date(end || Date.now()).toISOString();
  const tzOffsetMinutes = -new Date().getTimezoneOffset();
  const pricing = loadPricingTable(env);
  const roots = resolveHostLogRoots(env);
  const logs = host === "antigravity"
    ? { claude: { usage: [], contextCosts: [], toolResults: [], instructions: [] }, codex: { usage: [], instructions: [] }, unavailable: [] }
    : await readHostLogs(roots, { from, to });
  const agy = host === "claude" || host === "codex"
    ? { parsed: { usage: [], contextCosts: [], instructions: [] }, unavailable: [] }
    : await readAntigravityLogs(resolveAntigravityLogRoots(env), { from });

  const ccReport = buildUsageReport({
    logs,
    host: host === "claude" || host === "codex" ? host : "both",
    tzOffsetMinutes,
  });

  const agyUsage = agy.parsed.usage.filter((r) => r.at >= from);
  const aggOpts = { tzOffsetMinutes, granularity: "day" as const, charsPerToken: 3.5 };
  const allCcRecords = recordsFromLogs(logs);
  if (periodReport) {
    const records = [...allCcRecords, ...agyUsage].filter(row => (host === 'all' || row.host === host) &&
      Date.parse(row.at) >= Date.parse(from) && Date.parse(row.at) < Date.parse(to));
    const groups = new Map<string, typeof records>();
    for (const row of records) {
      const day = new Date(row.at);
      if (period === 'week') day.setUTCDate(day.getUTCDate() - ((day.getUTCDay() + 6) % 7));
      const key = day.toISOString().slice(0, period === 'month' ? 7 : 10);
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
        buckets }, null, 2) };
  }
  if (task) {
    try {
      const records = [...allCcRecords, ...agyUsage].filter(row => host === 'all' || row.host === host);
      const result = reconcileTask(task, records, links ? JSON.parse(fs.readFileSync(links, 'utf8')) : [], pricing, env.CRAFT_PRICING_HISTORY,
        env.CRAFT_TASK_TOKEN_LIMIT === undefined ? undefined : Number(env.CRAFT_TASK_TOKEN_LIMIT));
      const collaboration = taskSignals(root ?? process.cwd(), task, { env, traceDir }, result);
      return { exitCode: 0,
        output: JSON.stringify({ ...result,
          collaboration,
          forecast: forecast(result.budget.observedInputOutput, env.CRAFT_TASK_PROGRESS_PCT, result.budget.tokenLimit) }, null, 2) };
    } catch { return { exitCode: 2, output: 'Invalid, missing or conflicting request links or pricing history' }; }
  }
  const claudeOverview = host === "codex" || host === "antigravity"
    ? []
    : aggregateOverview(allCcRecords.filter((r) => r.host === "claude"), aggOpts);
  const codexOverview = host === "claude" || host === "antigravity"
    ? []
    : aggregateOverview(allCcRecords.filter((r) => r.host === "codex"), aggOpts);
  const agyOverview = aggregateOverview(agyUsage, aggOpts);
  const agyContext = aggregateCraftContext(agyUsage, aggOpts);
  const agyCodebase = aggregateCraftCodebase(agyUsage, aggOpts);
  const agySuperCode = aggregateCraftSuperCode(agyUsage, aggOpts);

  const byModel = summarizeByModel(
    [
      { host: "claude", rows: claudeOverview },
      { host: "codex", rows: codexOverview },
      { host: "antigravity", rows: agyOverview },
    ],
    pricing,
  );
  const costTotals = sumEstimatedUsd(byModel);

  const permissionDenied = [...logs.unavailable, ...agy.unavailable].filter((u) => /EPERM|EACCES|operation not permitted|permission denied/iu.test(u.reason));

  const gitReceipt: GitReceiptSummary | null = withGit
    ? collectGitReceipt(root ?? process.cwd(), { days })
    : null;

  const summary = {
    days,
    host,
    estimated_usd_total: costTotals.total_est_usd,
    unpriced_models: costTotals.unpriced_models,
    by_model: byModel,
    claude_codex: {
      total: totalTokens(ccReport.overview.daily),
      craft_context: totalTokens(ccReport.craft_context.daily.by_model),
      craft_codebase: totalTokens(ccReport.craft_codebase.daily.by_model),
      craft_super_code: totalTokens(ccReport.craft_super_code.daily.by_model),
    },
    antigravity: {
      responses: agyUsage.length,
      total: totalTokens(agyOverview),
      craft_context: totalTokens(agyContext),
      craft_codebase: totalTokens(agyCodebase),
      craft_super_code: totalTokens(agySuperCode),
    },
    ...(gitReceipt ? { git_receipt: gitReceipt } : {}),
    ...(permissionDenied.length > 0 ? { permission_denied_roots: permissionDenied.map((u) => u.path) } : {}),
  };

  if (htmlPath) {
    const csvRows: string[][] = [
      ["host", "model", "requests", "input_tokens", "output_tokens", "cache_read_tokens", "est_usd"],
      ...byModel.map((m) => [
        m.host,
        m.model,
        String(m.requests),
        String(m.tokens.input_tokens ?? 0),
        String(m.tokens.output_tokens ?? 0),
        String(m.tokens.cache_read_tokens ?? 0),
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
        subtitle: `Models=${byModel.length} | Est USD=$${summary.estimated_usd_total.toFixed(4)} | Self-contained local report (zero network calls)`,
        data: summary as unknown as Record<string, unknown>,
        findings: htmlFindings,
        csvRows,
      }),
    );
  }

  if (json) return { exitCode: 0, output: JSON.stringify(summary, null, 2) };

  const lines = [
    `craft-usage (${days}d, host=${host}, est_usd=$${summary.estimated_usd_total.toFixed(4)})`,
    `claude+codex | total: ${fmtTokens(summary.claude_codex.total)} | ctx: in=${summary.claude_codex.craft_context.input_tokens ?? 0} cb: in=${summary.claude_codex.craft_codebase.input_tokens ?? 0} sc: in=${summary.claude_codex.craft_super_code.input_tokens ?? 0}`,
    `antigravity  | responses=${summary.antigravity.responses} | total: ${fmtTokens(summary.antigravity.total)} | ctx: in=${summary.antigravity.craft_context.input_tokens ?? 0} cb: in=${summary.antigravity.craft_codebase.input_tokens ?? 0} sc: in=${summary.antigravity.craft_super_code.input_tokens ?? 0}`,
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
  if (permissionDenied.length > 0) {
    lines.push(`note: log roots blocked by sandbox/permissions (${permissionDenied.map((u) => u.path).join(", ")})`);
  }
  return { exitCode: 0, output: lines.join("\n") };
}

const invokedDirectly = Boolean(process.argv[1]) && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (invokedDirectly) {
  const res = await runCraftUsage(process.argv.slice(2));
  process.stdout.write(`${res.output}\n`);
  process.exitCode = res.exitCode;
}
