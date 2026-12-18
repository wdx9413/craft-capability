import fs from "node:fs";
import path from "node:path";

export type AuditHost = "codex" | "antigravity" | "claude" | "unknown";
export type SubagentVerdict = "UNDERUSED" | "OVERUSED" | "BALANCED";

export interface SessionAuditReport {
  readonly file: string;
  readonly host: AuditHost;
  readonly lines: number;
  readonly toolCalls: number;
  readonly subagentCalls: number;
  readonly compactions: number;
  readonly truncatedOutputs: number;
  readonly hookEvents: number;
  readonly peakTokens: number;
  readonly contextWindow: number;
  readonly peakUsagePct: number;
  readonly cacheHitRatePct: number;
  readonly subagentVerdict: SubagentVerdict;
  readonly recommendations: readonly string[];
}

const SUBAGENT_TOOL_RE = /\b(?:spawn_agent|invoke_subagent|agent|task)\b/iu;
const TRUNCATED_RE = /Warning: truncated output|output was truncated|\[diff truncated/iu;
const HOOK_SIGNAL_RE = /\[craft-context\]|Super Code (?:stop-gate|write-guard|bash-guard)|\[craft-slim\]|PreInvocation hook|Stop hook blocked/u;

function toNum(val: unknown): number {
  const n = Number(val);
  return Number.isFinite(n) ? n : 0;
}

function toStr(val: unknown): string {
  return typeof val === "string" ? val : "";
}

export function auditSessionContent(raw: string, fileLabel = "(memory)"): SessionAuditReport {
  const lines = raw.split(/\r?\n/u).filter((l) => l.trim().length > 0);
  let host: AuditHost = "unknown";
  let toolCalls = 0;
  let subagentCalls = 0;
  let compactions = 0;
  let truncatedOutputs = 0, unmarked = 0;
  let hookEvents = 0;
  let peakTokens = 0;
  let contextWindow = 200_000;
  let totalInput = 0;
  let totalCacheRead = 0;

  for (const line of lines) {
    let obj: Record<string, unknown>;
    try {
      obj = JSON.parse(line) as Record<string, unknown>;
    } catch {
      continue;
    }

    const type = toStr(obj.type);
    const payload = (obj.payload && typeof obj.payload === "object" ? obj.payload : null) as Record<string, unknown> | null;
    const payloadType = toStr(payload?.type);

    if (host === "unknown") {
      if (type === "session_meta" || type === "token_usage_record" || payloadType === "token_count") host = "codex";
      else if (type === "PLANNER_RESPONSE" || type === "USER_INPUT") host = "antigravity";
      else if (obj.message && typeof obj.message === "object") host = "claude";
    }

    if (type === "compacted" || toStr(obj.content).includes("<CONTEXT_SUMMARY>")) {
      compactions += 1;
    }

    if (payloadType === "token_count" && payload?.info && typeof payload.info === "object") {
      const info = payload.info as Record<string, unknown>;
      const last = (info.last_token_usage && typeof info.last_token_usage === "object" ? info.last_token_usage : {}) as Record<string, unknown>;
      const tot = toNum(last.total_tokens);
      const inp = toNum(last.input_tokens);
      const cached = toNum(last.cached_input_tokens);
      if (tot > peakTokens) peakTokens = tot;
      const win = toNum(info.model_context_window);
      if (win > 0) contextWindow = win;
      totalInput += Math.max(0, inp - cached);
      totalCacheRead += cached;
    } else if (typeof obj.input_tokens === "number" || typeof obj.cache_read_tokens === "number") {
      const inp = toNum(obj.input_tokens);
      const cached = toNum(obj.cache_read_tokens);
      const tot = inp + cached + toNum(obj.output_tokens);
      if (tot > peakTokens) peakTokens = tot;
      totalInput += inp;
      totalCacheRead += cached;
    } else if (obj.message && typeof obj.message === "object") {
      const msg = obj.message as Record<string, unknown>;
      const usage = (msg.usage && typeof msg.usage === "object" ? msg.usage : null) as Record<string, unknown> | null;
      if (usage) {
        const inp = toNum(usage.input_tokens) + toNum(usage.cache_creation_input_tokens);
        const cached = toNum(usage.cache_read_input_tokens);
        const tot = inp + cached + toNum(usage.output_tokens);
        if (tot > peakTokens) peakTokens = tot;
        totalInput += inp;
        totalCacheRead += cached;
      }
    }

    if (payloadType === "function_call" || payloadType === "custom_tool_call") {
      toolCalls += 1;
      const toolName = toStr(payload?.name);
      const bodyStr = toStr(payload?.input) || toStr(payload?.arguments);
      if (SUBAGENT_TOOL_RE.test(toolName) || /spawn_agent\(/u.test(bodyStr)) subagentCalls += 1;
    } else if (Array.isArray(obj.tool_calls)) {
      for (const tc of obj.tool_calls as Array<Record<string, unknown>>) {
        toolCalls += 1;
        if (SUBAGENT_TOOL_RE.test(toStr(tc?.name))) subagentCalls += 1;
      }
    } else if (obj.message && typeof obj.message === "object") {
      const content = (obj.message as Record<string, unknown>).content;
      if (Array.isArray(content)) {
        for (const block of content as Array<Record<string, unknown>>) {
          if (block?.type === "tool_use") {
            toolCalls += 1;
            if (SUBAGENT_TOOL_RE.test(toStr(block.name))) subagentCalls += 1;
          }
        }
      }
    }

    const rawText = toStr(obj.content) || (payloadType.endsWith("_output") ? toStr(payload?.output) : "");
    if (rawText) {
      if (TRUNCATED_RE.test(rawText)) { truncatedOutputs++; if (!rawText.includes("[craft-slim]")) unmarked++; }
      if (HOOK_SIGNAL_RE.test(rawText)) hookEvents += 1;
    }
  }

  const peakUsagePct = Math.round((peakTokens / contextWindow) * 100);
  const cacheDenom = totalInput + totalCacheRead;
  const cacheHitRatePct = cacheDenom > 0 ? Number(((totalCacheRead / cacheDenom) * 100).toFixed(1)) : 0;

  let subagentVerdict: SubagentVerdict = "BALANCED";
  if (subagentCalls === 0 && (toolCalls >= 60 || compactions > 0 || peakUsagePct >= 75)) {
    subagentVerdict = "UNDERUSED";
  } else if (subagentCalls >= 4 && toolCalls <= 15) {
    subagentVerdict = "OVERUSED";
  }

  const recommendations: string[] = [];
  if (unmarked) recommendations.push(`${unmarked} truncated outputs without [craft-slim] marker. Check hook activity.`);
  if (cacheDenom > 0 && cacheHitRatePct < 20) recommendations.push("Cache hit rate below 20%. Check prompt stability.");
  if (peakUsagePct >= 75 || compactions > 0) {
    recommendations.push(`Context peaked at ${peakUsagePct}% (${compactions} compactions): trigger craft-handoff.mjs rollover at 75% to avoid compaction dilution.`);
  }
  if (subagentVerdict === "UNDERUSED") {
    recommendations.push("Subagents UNDERUSED (0 calls on heavy session): delegate noisy multi-repo exploration and independent Verifier review to read-only subagents.");
  } else if (subagentVerdict === "OVERUSED") {
    recommendations.push("Subagents OVERUSED on a small task: keep L1/simple single-repo work in the main loop to save 3-10x tokens.");
  }
  if (truncatedOutputs >= 5) {
    recommendations.push(`${truncatedOutputs} truncated tool outputs detected: enable craft-slim and prefer craft-cb outline/read for large files.`);
  }
  if (host === "codex" && hookEvents === 0 && toolCalls >= 10) {
    recommendations.push("0 Craft hook signals detected in Codex: run /hooks inside Codex to trust installed plugin hooks.");
  }

  return {
    file: fileLabel,
    host,
    lines: lines.length,
    toolCalls,
    subagentCalls,
    compactions,
    truncatedOutputs,
    hookEvents,
    peakTokens,
    contextWindow,
    peakUsagePct,
    cacheHitRatePct,
    subagentVerdict,
    recommendations,
  };
}

export function auditSessionFile(filePath: string): SessionAuditReport {
  const abs = path.resolve(filePath);
  const raw = fs.readFileSync(abs, "utf8");
  return auditSessionContent(raw, abs);
}

export function formatSessionAudit(report: SessionAuditReport): string {
  const out = [
    `SESSION AUDIT | host=${report.host} | lines=${report.lines} | tools=${report.toolCalls} | subagents=${report.subagentCalls} (${report.subagentVerdict})`,
    `CONTEXT | peak=${report.peakTokens}/${report.contextWindow} (${report.peakUsagePct}%) | compactions=${report.compactions} | cache_hit=${report.cacheHitRatePct}% | truncated=${report.truncatedOutputs} | hooks=${report.hookEvents}`,
  ];
  for (const rec of report.recommendations) out.push(`  REC | ${rec}`);
  if (report.recommendations.length === 0) out.push("  REC | healthy session; no action needed");
  return out.join("\n");
}
