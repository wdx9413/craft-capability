import { createHash } from 'node:crypto';
import fs from "node:fs";
import path from "node:path";
import { automatedRow, claudeUserText } from './behavior.ts';
import { claudeRequestId, claudeUsage } from './transcripts.ts';
import { mergeClaudeUsage } from './aggregate.ts';
import type { TokenUsage } from './types.ts';

export type AuditHost = "codex" | "antigravity" | "claude" | "unknown";
export type SubagentVerdict = "UNDERUSED" | "OVERUSED" | "BALANCED";

export interface CacheBreakEvent {
  readonly turnIndex: number;
  readonly hitRatePct: number;
  readonly previousHitRatePct: number;
  readonly uncachedInputTokens: number;
}

export interface ExpensivePromptEntry {
  readonly promptIndex: number;
  readonly preview: string;
  readonly totalTokens: number;
  readonly pctOfSession: number;
}

export interface SubagentTypeStats {
  readonly calls: number;
  /** A parent transcript alone does not establish the cost of a child. */
  readonly tokens: number | null;
}

export interface SessionAuditReport {
  readonly file: string;
  readonly host: AuditHost;
  readonly lines: number;
  readonly toolCalls: number;
  readonly repeatedInjections: number;
  readonly repeatedCalls: number;
  readonly repeatedDelegations: number;
  readonly expansionRequests: number;
  readonly repeatedReads: number;
  readonly readEvidence: { requests: number; measured: number; bytes: number; unchangedBytes: number; rate: number | null };
  readonly repeatedSearches: number;
  readonly repeatedOutputs: number;
  readonly repeatedChars: number;
  readonly failedOutputs: number;
  readonly repeatedFailures: number;
  readonly unattributedFailures: number;
  readonly subagentResults: { adopted: number; unused: number; unknown: number };
  readonly subagentCalls: number;
  readonly compactions: number;
  readonly truncatedOutputs: number;
  readonly hookEvents: number;
  readonly peakTokens: number;
  readonly contextWindow: number;
  readonly peakUsagePct: number;
  readonly cacheHitRatePct: number | null;
  readonly cacheBreaks: readonly CacheBreakEvent[];
  readonly topPrompts: readonly ExpensivePromptEntry[];
  readonly subagentTypes: Readonly<Record<string, SubagentTypeStats>>;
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
  let repeatedInjections = 0;
  let repeatedCalls = 0;
  let repeatedDelegations = 0;
  let expansionRequests = 0;
  let repeatedReads = 0;
  let readRequests = 0;
  const readCalls = new Map<string, { key: string; bytes?: number; digest?: string }>();
  let repeatedSearches = 0;
  let repeatedOutputs = 0;
  let repeatedChars = 0;
  let failedOutputs = 0;
  const fingerprints = new Set<string>();
  const repeated = (category: string, item: unknown) => {
    const key = createHash('sha256').update(JSON.stringify([category, item])).digest('hex');
    if (fingerprints.has(key)) return true;
    fingerprints.add(key);
    return false;
  };
  const calls = new Map<string, { fingerprint: string; agent: boolean; decision?: boolean | null; failure?: string; matchedFailures: number } | null>();
  let repeatedFailures = 0;
  let unattributedFailures = 0;
  const track = (name: string, input: unknown, id: string, agent: boolean) => {
    const reading = /^(read|read_file|readfile)$/iu.test(name);
    if (reading) readRequests++;
    if (id) {
      const fingerprint = name && input ? createHash('sha256').update(JSON.stringify([name, input])).digest('hex') : '';
      if (calls.has(id)) readCalls.delete(id);
      else if (reading && fingerprint) readCalls.set(id, { key: fingerprint });
      unattributedFailures += calls.get(id)?.matchedFailures ?? 0;
      calls.set(id, calls.has(id) ? null : { fingerprint, agent, matchedFailures: 0 });
    }
    if (/^(?:exec_command|bash|shell|run_command)$/iu.test(name) &&
        /\bcraft-slim(?:\.mjs)?\s+[^\n]{0,256}--expand\b/u.test(JSON.stringify(input))) expansionRequests++;
    if (name && input && repeated('call', [name, input])) {
      repeatedCalls++;
      if (agent) repeatedDelegations++;
      if (reading) repeatedReads++;
      if (/^(grep|search|glob|web_search|search_file)$/i.test(name)) repeatedSearches++;
    }
  };
  const output = (value: string, id: string, result: Record<string, unknown>) => {
    const call = calls.get(id);
    if (call?.agent && typeof result.adopted === 'boolean') {
      if (call.decision === undefined) call.decision = result.adopted;
      else if (call.decision !== result.adopted) call.decision = null;
    }
    if (value.length > 2000 && repeated('output', value)) {
      repeatedOutputs++;
      repeatedChars += value.length;
    }
    const failed = result.is_error === true || /^(?:error:|exit code [1-9]|fatal:)/im.test(value);
    const reading = readCalls.get(id);
    if (reading) {
      if (reading.digest || failed || !value || TRUNCATED_RE.test(value)) readCalls.delete(id);
      else {
        reading.bytes = Buffer.byteLength(value);
        reading.digest = createHash('sha256').update(value).digest('hex');
      }
    }
    if (failed) {
      failedOutputs++;
      if (!call?.fingerprint || !value) unattributedFailures++;
      else {
        call.matchedFailures++;
        if (!call.failure) call.failure = createHash('sha256').update(value).digest('hex');
      }
    }
  };
  let subagentCalls = 0;
  let compactions = 0;
  let truncatedOutputs = 0, unmarked = 0;
  let hookEvents = 0;
  let peakTokens = 0;
  let contextWindow = 200_000;
  let totalInput = 0;
  let totalCacheRead = 0;
  let totalAllTokens = 0;
  let turnIndex = 0;
  let prevTurnHitRate: number | null = null;
  const cacheBreaks: CacheBreakEvent[] = [];
  const promptBuckets: Array<{ promptIndex: number; preview: string; totalTokens: number }> = [];
  const subagentTypes: Record<string, SubagentTypeStats> = Object.create(null);
  const currentPrompt = () => {
    if (!promptBuckets.length) promptBuckets.push({ promptIndex: 1, preview: '(initial turn)', totalTokens: 0 });
    return promptBuckets[promptBuckets.length - 1]!;
  };
  const claudeTurns = new Map<string | number, { prompt: ReturnType<typeof currentPrompt>; blocks: { usage: TokenUsage }[] }>();

  let completeCache = true;
  const recordTurnUsage = (uncachedInput: number, cachedInput: number, totalTurnTokens: number, prompt = currentPrompt(), measured = true) => {
    totalInput += uncachedInput;
    totalCacheRead += cachedInput;
    peakTokens = Math.max(peakTokens, totalTurnTokens);
    turnIndex += 1;
    totalAllTokens += totalTurnTokens;
    const denom = uncachedInput + cachedInput;
    if (!measured) {
      completeCache = false;
      prevTurnHitRate = null;
    } else if (denom >= 2000) {
      const hitPct = Number(((cachedInput / denom) * 100).toFixed(1));
      if (prevTurnHitRate !== null && prevTurnHitRate >= 70 && hitPct < prevTurnHitRate - 25) {
        cacheBreaks.push({
          turnIndex,
          hitRatePct: hitPct,
          previousHitRatePct: prevTurnHitRate,
          uncachedInputTokens: uncachedInput,
        });
      }
      prevTurnHitRate = hitPct;
    }
    prompt.totalTokens += totalTurnTokens;
  };

  const trackSubagentType = (rawName: string, extra?: string) => {
    const name = extra || rawName;
    const key = /^[\w.-]{1,60}$/u.test(name) ? name : 'subagent';
    subagentTypes[key] = { calls: (subagentTypes[key]?.calls ?? 0) + 1, tokens: null };
  };

  for (const line of lines) {
    let obj: Record<string, unknown>;
    try {
      obj = JSON.parse(line) as Record<string, unknown>;
    } catch {
      continue;
    }

    if (!obj || typeof obj !== 'object') continue;
    const injection = toStr(obj.additionalContext) || toStr((obj.hookSpecificOutput as Record<string, unknown>)?.additionalContext);
    if (injection && repeated('injection', injection)) repeatedInjections++;
    const type = toStr(obj.type);
    const payload = (obj.payload && typeof obj.payload === "object" ? obj.payload : null) as Record<string, unknown> | null;
    const payloadType = toStr(payload?.type);

    if (host === "unknown") {
      if (type === "session_meta" || type === "token_usage_record" || payloadType === "token_count") host = "codex";
      else if (type === "PLANNER_RESPONSE" || type === "USER_INPUT") host = "antigravity";
      else if (obj.message && typeof obj.message === "object") host = "claude";
    }

    const message = obj.message as Record<string, unknown> | undefined;
    if ((type === 'USER_INPUT' || type === 'user' || message?.role === 'user') && !automatedRow(obj)) {
      const content = obj.text ?? obj.content ?? message?.content;
      const text = Array.isArray(content) ? content.filter(b => b?.type === 'text').map(b => toStr(b.text)).join(' ') : toStr(content);
      const userText = type === 'USER_INPUT' ? text : claudeUserText(text.trim());
      if (userText.trim() && !userText.startsWith('<CONTEXT_SUMMARY>')) {
        promptBuckets.push({
          promptIndex: promptBuckets.length + 1,
          preview: '[prompt ' + userText.length + ' chars]',
          totalTokens: 0,
        });
      }
    }

    if (type === "compacted" || (type === 'system' && obj.subtype === 'compact_boundary') || toStr(obj.content).includes("<CONTEXT_SUMMARY>")) {
      compactions += 1;
    }

    if (payloadType === "token_count" && payload?.info && typeof payload.info === "object") {
      const info = payload.info as Record<string, unknown>;
      const last = (info.last_token_usage && typeof info.last_token_usage === "object" ? info.last_token_usage : {}) as Record<string, unknown>;
      const tot = toNum(last.total_tokens);
      const inp = toNum(last.input_tokens);
      const cached = toNum(last.cached_input_tokens);
      const win = toNum(info.model_context_window);
      if (win > 0) contextWindow = win;
      if (info.last_token_usage) recordTurnUsage(Math.max(0, inp - cached), cached, tot, currentPrompt(),
        Number.isSafeInteger(last.input_tokens) && Number.isSafeInteger(last.cached_input_tokens) && cached >= 0 && inp >= cached);
    } else if (typeof obj.input_tokens === "number" || typeof obj.cache_read_tokens === "number") {
      const inp = toNum(obj.input_tokens) + toNum(obj.cache_write_tokens);
      const cached = toNum(obj.cache_read_tokens);
      recordTurnUsage(inp, cached, inp + cached + toNum(obj.output_tokens), currentPrompt(),
        Number.isSafeInteger(obj.input_tokens) && Number.isSafeInteger(obj.cache_read_tokens) && cached >= 0 && inp >= 0);
    } else if (message && message.model !== '<synthetic>') {
      const usage = claudeUsage(message.usage);
      if (usage) {
        const key = claudeRequestId(obj, message) ?? claudeTurns.size;
        const turn = claudeTurns.get(key);
        if (turn) turn.blocks.push({ usage });
        else claudeTurns.set(key, { prompt: currentPrompt(), blocks: [{ usage }] });
      }
    }

    if (payloadType === "function_call" || payloadType === "custom_tool_call") {
      toolCalls += 1;
      const toolName = toStr(payload?.name);
      const bodyStr = toStr(payload?.input) || toStr(payload?.arguments);
      const agent = SUBAGENT_TOOL_RE.test(toolName) || /spawn_agent\(/u.test(bodyStr);
      track(toolName, bodyStr, toStr(payload!.call_id), agent);
      if (agent) {
        subagentCalls += 1;
        trackSubagentType(toolName);
      }
    } else if (Array.isArray(obj.tool_calls)) {
      for (const tc of obj.tool_calls as Array<Record<string, unknown>>) {
        toolCalls += 1;
        const name = toStr(tc?.name);
        track(name, tc?.args, toStr(tc?.id), SUBAGENT_TOOL_RE.test(name));
        if (SUBAGENT_TOOL_RE.test(name)) {
          subagentCalls += 1;
          const args = tc?.args && typeof tc.args === "object" ? (tc.args as Record<string, unknown>) : null;
          trackSubagentType(name, toStr(args?.TypeName) || toStr(args?.subagent_type));
        }
      }
    } else if (obj.message && typeof obj.message === "object") {
      const content = (obj.message as Record<string, unknown>).content;
      if (Array.isArray(content)) {
        for (const block of content as Array<Record<string, unknown>>) {
          if (block?.type === 'tool_result') output(toStr(block.content), toStr(block.tool_use_id), block);
          if (block?.type === "tool_use") {
            toolCalls += 1;
            const name = toStr(block.name);
            track(name, block.input, toStr(block.id), SUBAGENT_TOOL_RE.test(name));
            if (SUBAGENT_TOOL_RE.test(name)) {
              subagentCalls += 1;
              const inp = block.input && typeof block.input === "object" ? (block.input as Record<string, unknown>) : null;
              trackSubagentType(name, toStr(inp?.subagent_type) || toStr(inp?.TypeName));
            }
          }
        }
      }
    }

    const rawText = toStr(obj.content) || (payloadType.endsWith("_output") ? toStr(payload?.output) : "");
    if (payloadType.endsWith('_output')) output(rawText, toStr(payload!.call_id), payload!);
    else if (type === 'TOOL_RESULT') output(rawText, toStr(obj.tool_call_id), obj);
    if (rawText) {
      if (TRUNCATED_RE.test(rawText)) { truncatedOutputs++; if (!rawText.includes("[craft-slim]")) unmarked++; }
      if (HOOK_SIGNAL_RE.test(rawText)) hookEvents += 1;
    }
  }

  // One prompt may own many content blocks. Only usage is collapsed, never the tool observations.
  for (const { prompt, blocks } of claudeTurns.values()) {
    const usage = mergeClaudeUsage(blocks);
    const input = toNum(usage.input_tokens) + toNum(usage.cache_write_tokens);
    const cached = toNum(usage.cache_read_tokens);
    recordTurnUsage(input, cached, input + cached + toNum(usage.output_tokens), prompt,
      usage.input_tokens !== undefined && usage.cache_write_tokens !== undefined && usage.cache_read_tokens !== undefined);
  }
  const peakUsagePct = Math.round((peakTokens / contextWindow) * 100);
  const cacheDenom = totalInput + totalCacheRead;
  const cacheHitRatePct = completeCache && cacheDenom > 0 ? Number(((totalCacheRead / cacheDenom) * 100).toFixed(1)) : null;

  let subagentVerdict: SubagentVerdict = "BALANCED";
  if (subagentCalls === 0 && (toolCalls >= 60 || compactions > 0 || peakUsagePct >= 75)) {
    subagentVerdict = "UNDERUSED";
  } else if (subagentCalls >= 4 && toolCalls <= 15) {
    subagentVerdict = "OVERUSED";
  }

  const topPrompts: ExpensivePromptEntry[] = promptBuckets
    .filter((b) => b.totalTokens > 0)
    .map((b) => ({
      promptIndex: b.promptIndex,
      preview: b.preview,
      totalTokens: b.totalTokens,
      pctOfSession: totalAllTokens > 0 ? Number(((b.totalTokens / totalAllTokens) * 100).toFixed(1)) : 0,
    }))
    .sort((a, b) => b.totalTokens - a.totalTokens)
    .slice(0, 10);

  const subagentResults = { adopted: 0, unused: 0, unknown: subagentCalls };
  for (const call of calls.values()) {
    if (call?.failure && repeated('failure', [call.fingerprint, call.failure])) repeatedFailures++;
    if (typeof call?.decision === 'boolean') {
      subagentResults[call.decision ? 'adopted' : 'unused']++;
      subagentResults.unknown--;
    }
  }
  // Only compare consecutive complete responses for an identical read request.
  const lastRead = new Map<string, string>();
  let measured = 0;
  let bytes = 0;
  let unchangedBytes = 0;
  for (const read of readCalls.values()) {
    if (!read.digest) continue;
    measured++;
    bytes += read.bytes!;
    if (lastRead.get(read.key) === read.digest) unchangedBytes += read.bytes!;
    lastRead.set(read.key, read.digest);
  }
  const readEvidence = { requests: readRequests,
    measured,
    bytes,
    unchangedBytes,
    rate: measured === readRequests && bytes > 0 ? unchangedBytes / bytes : null };
  const recommendations: string[] = [];
  if (repeatedDelegations) recommendations.push(`${repeatedDelegations} repeated delegation requests. Compare the earlier agent evidence before dispatch.`);
  if (expansionRequests > 1) recommendations.push(`${expansionRequests} Slim expansion requests. Check omitted evidence and widen the initial selection.`);
  if (repeatedFailures) recommendations.push(repeatedFailures + ' identical failed retries. Check prerequisites before retrying.');
  if (subagentResults.unused) recommendations.push(subagentResults.unused + ' explicitly unused agent results. Review delegation scope.');
  if (repeatedInjections) recommendations.push(repeatedInjections + ' repeated context injections. Check duplicate hooks.');
  if (repeatedCalls) recommendations.push(repeatedCalls + ' identical requests including ' + repeatedReads + ' reads and ' + repeatedSearches + ' searches. Check changes before repeating.');
  if (repeatedOutputs) recommendations.push(repeatedChars + ' repeated output characters. Reuse the earlier evidence or expand only changed lines.');
  if (failedOutputs > 1) recommendations.push(failedOutputs + ' possible failures. Compare failure signatures before retrying.');
  if (unmarked) recommendations.push(`${unmarked} truncated outputs without [craft-slim] marker. Check hook activity.`);
  if (cacheHitRatePct !== null && cacheHitRatePct < 20) recommendations.push("Cache hit rate below 20%. Check prompt stability.");
  if (peakUsagePct >= 75 || compactions > 0) {
    recommendations.push(`Context peaked at ${peakUsagePct}% (${compactions} compactions): trigger craft-handoff.mjs rollover at 75% to avoid compaction dilution.`);
  }
  if (cacheDenom >= 5000 && cacheHitRatePct !== null && cacheHitRatePct < 85) {
    recommendations.push(`Low prompt cache hit rate (${cacheHitRatePct}%, ${cacheBreaks.length} cache breaks): avoid mutating historical turns or prefix prompts mid-session.`);
  }
  if (subagentVerdict === "UNDERUSED") {
    recommendations.push('Subagents UNDERUSED signal: no calls observed in a long session. Delegate only independent work with a defined result.');
  } else if (subagentVerdict === "OVERUSED") {
    recommendations.push('Subagents OVERUSED signal: check repeated assignments and whether the results were used.');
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
    repeatedInjections,
    repeatedCalls,
    repeatedReads,
    readEvidence,
    repeatedDelegations,
    expansionRequests,
    repeatedSearches,
    repeatedOutputs,
    repeatedChars,
    failedOutputs,
    repeatedFailures,
    unattributedFailures,
    subagentResults,
    subagentCalls,
    compactions,
    truncatedOutputs,
    hookEvents,
    peakTokens,
    contextWindow,
    peakUsagePct,
    cacheHitRatePct,
    cacheBreaks: cacheBreaks.slice(0, 100),
    topPrompts,
    subagentTypes,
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
    `READS | measured=${report.readEvidence.measured}/${report.readEvidence.requests} unchanged_bytes=${report.readEvidence.unchangedBytes} bytes=${report.readEvidence.bytes} rate=${report.readEvidence.rate ?? 'unknown'}`,
    `RESULTS | repeated_failures=${report.repeatedFailures} unattributed_failures=${report.unattributedFailures} agents_adopted=${report.subagentResults.adopted} agents_unused=${report.subagentResults.unused} agents_unknown=${report.subagentResults.unknown}`,
    `CONTEXT | peak=${report.peakTokens}/${report.contextWindow} (${report.peakUsagePct}%) | compactions=${report.compactions} | cache_hit=${report.cacheHitRatePct === null ? 'unknown' : report.cacheHitRatePct + '%'} | cache_breaks=${report.cacheBreaks.length} | truncated=${report.truncatedOutputs} | hooks=${report.hookEvents}`,
  ];
  if (report.topPrompts.length > 0) {
    const top = report.topPrompts[0]!;
    out.push(`TOP_PROMPT | #${top.promptIndex} ${top.pctOfSession}% (${top.totalTokens} tok): ${top.preview}`);
  }
  for (const rec of report.recommendations) out.push(`  REC | ${rec}`);
  if (report.recommendations.length === 0) out.push("  REC | no warning from observed signals");
  return out.join("\n");
}
