#!/usr/bin/env node
/**
 * craft-usage — Read-only tri-host token usage CLI (Claude Code, Codex, and
 * Google Antigravity). Zero external dependencies, zero MCP schema tax.
 */
import path from "node:path";
import { fileURLToPath } from "node:url";
import { readHostLogs, resolveHostLogRoots } from "./transcripts.ts";
import { buildUsageReport, totalTokens } from "./report.ts";
import { readAntigravityLogs, resolveAntigravityLogRoots } from "./antigravity-transcripts.ts";
import { aggregateOverview, aggregateCraftContext, aggregateCraftCodebase, aggregateCraftSuperCode } from "./aggregate.ts";

export interface CraftUsageCliOptions {
  readonly days?: number;
  readonly host?: "all" | "claude" | "codex" | "antigravity";
  readonly json?: boolean;
  readonly env?: Record<string, string | undefined>;
}

export async function runCraftUsage(argv: readonly string[], env: Record<string, string | undefined> = process.env): Promise<{ exitCode: number; output: string }> {
  let days = 7;
  let host: "all" | "claude" | "codex" | "antigravity" = "all";
  let json = false;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    if (arg === "--help" || arg === "-h") {
      return { exitCode: 0, output: "Usage: craft-usage [--days N] [--host all|claude|codex|antigravity] [--json]" };
    } else if (arg === "--days") {
      days = Math.max(1, Number(argv[++i] ?? 7));
    } else if (arg === "--host") {
      const h = argv[++i] ?? "all";
      if (h !== "all" && h !== "claude" && h !== "codex" && h !== "antigravity") {
        return { exitCode: 2, output: `craft-usage: invalid host ${h}` };
      }
      host = h;
    } else if (arg === "--json") {
      json = true;
    } else if (arg === "summary") {
      continue;
    } else {
      return { exitCode: 2, output: `craft-usage: unknown option ${arg}` };
    }
  }

  const from = new Date(Date.now() - days * 86_400_000).toISOString();
  const tzOffsetMinutes = -new Date().getTimezoneOffset();
  const roots = resolveHostLogRoots(env);
  const logs = host === "antigravity"
    ? { claude: { usage: [], contextCosts: [], toolResults: [], instructions: [] }, codex: { usage: [], instructions: [] }, unavailable: [] }
    : await readHostLogs(roots, { from });
  const agy = host === "claude" || host === "codex"
    ? { parsed: { usage: [], contextCosts: [], instructions: [] }, unavailable: [] }
    : await readAntigravityLogs(resolveAntigravityLogRoots(env));

  const ccReport = buildUsageReport({
    logs,
    host: host === "claude" || host === "codex" ? host : "both",
    tzOffsetMinutes,
  });

  const agyUsage = agy.parsed.usage.filter((r) => r.at >= from);
  const aggOpts = { tzOffsetMinutes, granularity: "day" as const, charsPerToken: 3.5 };
  const agyOverview = aggregateOverview(agyUsage, aggOpts);
  const agyContext = aggregateCraftContext(agyUsage, aggOpts);
  const agyCodebase = aggregateCraftCodebase(agyUsage, aggOpts);
  const agySuperCode = aggregateCraftSuperCode(agyUsage, aggOpts);

  const summary = {
    days,
    host,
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
  };

  if (json) return { exitCode: 0, output: JSON.stringify(summary, null, 2) };

  const fmt = (t: { input_tokens: number | null; output_tokens: number | null }) =>
    `in=${t.input_tokens ?? 0} out=${t.output_tokens ?? 0}`;
  const lines = [
    `craft-usage (${days}d, host=${host})`,
    `claude+codex | total: ${fmt(summary.claude_codex.total)} | ctx: ${fmt(summary.claude_codex.craft_context)} | cb: ${fmt(summary.claude_codex.craft_codebase)} | sc: ${fmt(summary.claude_codex.craft_super_code)}`,
    `antigravity  | responses=${summary.antigravity.responses} | total: ${fmt(summary.antigravity.total)} | ctx: ${fmt(summary.antigravity.craft_context)} | cb: ${fmt(summary.antigravity.craft_codebase)} | sc: ${fmt(summary.antigravity.craft_super_code)}`,
  ];
  return { exitCode: 0, output: lines.join("\n") };
}

const invokedDirectly = Boolean(process.argv[1]) && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (invokedDirectly) {
  const res = await runCraftUsage(process.argv.slice(2));
  process.stdout.write(`${res.output}\n`);
  process.exitCode = res.exitCode;
}
