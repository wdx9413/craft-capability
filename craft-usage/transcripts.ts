import { createReadStream, existsSync } from "node:fs";
import { readdir, readFile, lstat } from "node:fs/promises";
import { homedir } from "node:os";
import { count } from './metering.ts';
import { privateKey, requestMetadata as taskMetadata } from './request-metadata.ts';
export { taskMetadata };
import { join, relative, sep } from "node:path";
import type {
  ContextCostEvent,
  HostLogRoots,
  InstructionInjection,
  RequestMetadata,
  TokenUsage,
  UnavailableReason,
  UsageRange,
} from "./types.ts";

const CRAFT_CONTEXT = "craft-context";
export const CRAFT_CODEBASE = "craft-codebase";
const CRAFT_SUPER_CODE = "craft-super-code";

/** Which craft capability bucket a signal belongs to. */
export type CraftBucket = typeof CRAFT_CONTEXT | typeof CRAFT_CODEBASE | typeof CRAFT_SUPER_CODE;

/**
 * A context-cost event carrying its craft bucket. The optional `bucket` keeps
 * existing `{ host, at, kind, chars }` events structurally unchanged.
 */
export interface CraftContextCostEvent extends ContextCostEvent {
  readonly bucket?: CraftBucket;
}

/**
 * One assistant content block's usage, before de-duplication.
 *
 * `plugin` is Claude's native `attributionPlugin`; `craftToolCallIds` lists the
 * `tool_use` ids of craft-context MCP calls made by this response, so the
 * matching `tool_result` can later be charged back. `craftCodebaseToolCallIds`
 * does the same for craft-codebase MCP calls.
 */
export interface ClaudeUsageBlock extends RequestMetadata {
  readonly id: string;
  readonly at: string;
  readonly model: string;
  readonly usage: TokenUsage;
  readonly plugin?: string;
  readonly craftToolCallIds: readonly string[];
  readonly craftCodebaseToolCallIds: readonly string[];
  /** Craft buckets this response made MCP calls to. */
  readonly craftBuckets: readonly CraftBucket[];
}

export interface ParsedClaude {
  readonly usage: readonly ClaudeUsageBlock[];
  /** craft-context hook injections; observed at the injection instant. */
  readonly contextCosts: readonly ContextCostEvent[];
  /** Tool-result blocks keyed by the tool_use id they answer. */
  readonly toolResults: readonly { readonly toolUseId: string; readonly at: string; readonly chars: number }[];
  readonly instructions: readonly InstructionInjection[];
}

/** One per-response Codex usage row, before de-duplication. */
export interface CodexUsageBlock extends RequestMetadata {
  readonly id: string;
  readonly at: string;
  readonly turnId: string;
  readonly model: string;
  readonly usage: TokenUsage;
  /** True when this response's turn called any craft MCP server (legacy signal). */
  readonly craftTurn: boolean;
  /** True when this response's turn called the craft-codebase MCP server. */
  readonly craftCodebaseTurn: boolean;
  /** Craft buckets this turn called; empty when none. */
  readonly craftBuckets: readonly CraftBucket[];
}

export interface ParsedCodex {
  readonly usage: readonly CodexUsageBlock[];
  readonly instructions: readonly InstructionInjection[];
}

/**
 * Resolve the log roots for both hosts.
 *
 * Claude transcripts live under `<config>/projects`; Codex rollouts under
 * `<home>/sessions`. Both honour the host's own override env var.
 */
export function resolveHostLogRoots(env: Record<string, string | undefined> = process.env): HostLogRoots {
  const claudeBase = env.CLAUDE_CONFIG_DIR || join(homedir(), ".claude");
  const codexBase = env.CODEX_HOME || join(homedir(), ".codex");
  return {
    claude: [join(claudeBase, "projects")],
    codex: [join(codexBase, "sessions"), ...[join(codexBase,'archived_sessions')].filter(f=>existsSync(f))],
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function asString(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function asNumber(value: unknown): number | undefined {
  return count(value) ?? undefined;
}

/** Normalise a model slug: `group/free[1m]` → `group/free`. */
export function normalizeModel(model: string): string {
  return model.replace(/\[[^\[\]]*\]/gu, "").trim();
}

export function claudeRequestId(obj: Record<string, unknown>, message: Record<string, unknown>) {
  return asString(obj.requestRef) ?? asString(message.id) ?? asString(obj.requestId) ?? asString(obj.requestID) ?? asString(obj.uuid);
}

export function claudeUsage(raw: unknown): TokenUsage | undefined {
  if (!isRecord(raw)) return undefined;
  const details = isRecord(raw.output_tokens_details) ? raw.output_tokens_details : {};
  return {
    input_tokens: asNumber(raw.input_tokens),
    output_tokens: asNumber(raw.output_tokens),
    cache_read_tokens: asNumber(raw.cache_read_input_tokens),
    cache_write_tokens: asNumber(raw.cache_creation_input_tokens),
    reasoning_tokens: asNumber(details.thinking_tokens),
  };
}

function codexUsage(raw: unknown): TokenUsage | undefined {
  if (!isRecord(raw)) return undefined;
  return {
    input_tokens: asNumber(raw.input_tokens),
    output_tokens: asNumber(raw.output_tokens),
    cache_read_tokens: asNumber(raw.cached_input_tokens),
    cache_write_tokens: asNumber(raw.cache_write_input_tokens),
    reasoning_tokens: asNumber(raw.reasoning_output_tokens),
  };
}

function parseJsonLine(line: string): Record<string, unknown> | undefined {
  if (line.trim().length === 0) return undefined;
  try {
    const value: unknown = JSON.parse(line);
    return isRecord(value) ? value : undefined;
  } catch {
    return undefined;
  }
}

/** Is this MCP server the craft-context plugin's server? */
export function isCraftContextServer(server: string): boolean {
  return server === CRAFT_CONTEXT || server.startsWith(`plugin:${CRAFT_CONTEXT}:`) || server.includes(CRAFT_CONTEXT);
}

/** Is this MCP server the craft-codebase plugin's server? */
export function isCraftCodebaseServer(server: string): boolean {
  return server === CRAFT_CODEBASE || server.startsWith(`plugin:${CRAFT_CODEBASE}:`);
}

/** Detect Craft CLI plugin invocations inside shell commands. */
export function detectCraftCliBuckets(commandText: string): CraftBucket[] {
  const buckets: CraftBucket[] = [];
  if (/\bcraft-cb(?:\.mjs)?\b/iu.test(commandText)) buckets.push(CRAFT_CODEBASE);
  if (/\bcraft-(?:verify|review|classify|delivery|worktree|security|coverage|handoff|ddl-check|loop|git|contract|diagnose|tools)(?:\.mjs)?\b/iu.test(commandText)) buckets.push(CRAFT_SUPER_CODE);
  if (/\bcraft-ctx(?:\.mjs)?\b/iu.test(commandText)) buckets.push(CRAFT_CONTEXT);
  return buckets;
}

function contentChars(content: unknown): number {
  if (typeof content === "string") return content.length;
  if (!Array.isArray(content)) return 0;
  let chars = 0;
  for (const item of content) {
    if (typeof item === "string") chars += item.length;
    else if (isRecord(item)) {
      if (typeof item.text === "string") chars += item.text.length;
      else if (typeof item.content === "string") chars += item.content.length;
    }
  }
  return chars;
}

/** Did this hook payload come from craft-context? */
function injectionFromCraftContext(attachment: Record<string, unknown>): boolean {
  if (!Array.isArray(attachment.content)) return false;
  for (const item of attachment.content) {
    if (typeof item !== "string") continue;
    const source = /"source"\s*:\s*"([^"]+)"/.exec(item);
    if (source) return source[1] === CRAFT_CONTEXT;
    if (item.includes(CRAFT_CONTEXT)) return true;
  }
  return false;
}

/**
 * Parse one Claude transcript line into a usage / context-cost / instruction
 * event. Unknown or unusable lines return `undefined`.
 *
 * `instructions` lines carry a hidden `extra` array when one attachment lists
 * several instruction files; `parseClaudeLines` expands it.
 */
export function parseClaudeLine(
  line: string,
):
  | { kind: "usage"; block: ClaudeUsageBlock }
  | { kind: "context"; event: ContextCostEvent }
  | { kind: "tool_results"; results: readonly { toolUseId: string; at: string; chars: number }[] }
  | { kind: "instructions"; instructions: InstructionInjection; extra?: InstructionInjection[] }
  | undefined {
  const obj = parseJsonLine(line);
  if (!obj) return undefined;

  if (obj.type === "assistant") {
    const message = isRecord(obj.message) ? obj.message : {};
    const model = asString(message.model);
    if (!model || model === "<synthetic>") return undefined;
    const usage = claudeUsage(message.usage);
    if (!usage) return undefined;
    const id = claudeRequestId(obj, message);
    const at = asString(obj.timestamp);
    if (!id || !at) return undefined;

    const plugin = asString(obj.attributionPlugin);
    const attributionSkill = asString(obj.attributionSkill);
    const craftToolCallIds: string[] = [];
    const craftCodebaseToolCallIds: string[] = [];
    const cliBuckets = new Set<CraftBucket>();
    if (Array.isArray(message.content)) {
      for (const block of message.content) {
        if (!isRecord(block) || block.type !== "tool_use") continue;
        const name = asString(block.name) ?? "";
        const callId = asString(block.id);
        if (!callId) continue;
        if (name.includes(CRAFT_CONTEXT)) craftToolCallIds.push(callId);
        if (name.startsWith(`mcp__plugin_${CRAFT_CODEBASE}_${CRAFT_CODEBASE}__`)) craftCodebaseToolCallIds.push(callId);
        if (/^(?:Bash|PowerShell|shell|run_command)$/iu.test(name) && block.input !== undefined) {
          for (const b of detectCraftCliBuckets(JSON.stringify(block.input))) {
            cliBuckets.add(b);
            if (b === CRAFT_CONTEXT) craftToolCallIds.push(callId);
            if (b === CRAFT_CODEBASE) craftCodebaseToolCallIds.push(callId);
          }
        }
      }
    }

    const craftBuckets: CraftBucket[] = [];
    if (craftToolCallIds.length > 0 || cliBuckets.has(CRAFT_CONTEXT)) craftBuckets.push(CRAFT_CONTEXT);
    if (craftCodebaseToolCallIds.length > 0 || cliBuckets.has(CRAFT_CODEBASE)) craftBuckets.push(CRAFT_CODEBASE);
    // Super Code Skill/subagent turns are attributed by the host through
    // attributionSkill even though they call no craft MCP server.
    if (plugin === CRAFT_SUPER_CODE || (attributionSkill && attributionSkill.startsWith("craft-super-code")) || cliBuckets.has(CRAFT_SUPER_CODE)) {
      craftBuckets.push(CRAFT_SUPER_CODE);
    }
    const result: { -readonly [K in keyof ClaudeUsageBlock]: ClaudeUsageBlock[K] } = {
      id,
      at,
      model: normalizeModel(model),
      usage,
      ...taskMetadata(obj),
      craftToolCallIds,
      craftCodebaseToolCallIds,
      craftBuckets,
    };
    if (plugin) result.plugin = plugin;
    return { kind: "usage", block: result };
  }

  if (obj.type === "user") {
    const message = isRecord(obj.message) ? obj.message : {};
    const at = asString(obj.timestamp);
    if (!at || !Array.isArray(message.content)) return undefined;
    // Emit tool_results so the reader can join them to craft MCP tool_use ids;
    // real transcripts do not carry an MCP server on the block.
    const results: { toolUseId: string; at: string; chars: number }[] = [];
    for (const block of message.content) {
      if (!isRecord(block) || block.type !== "tool_result") continue;
      const toolUseId = asString(block.tool_use_id);
      if (!toolUseId) continue;
      results.push({ toolUseId, at, chars: contentChars(block.content) });
    }
    return results.length > 0 ? { kind: "tool_results", results } : undefined;
  }

  if (obj.type !== "attachment" || !isRecord(obj.attachment)) return undefined;
  const attachment = obj.attachment;
  const at = asString(obj.timestamp);
  if (!at) return undefined;

  if (attachment.type === "hook_additional_context") {
    if (!injectionFromCraftContext(attachment)) return undefined;
    return { kind: "context", event: { host: "claude", at, kind: "injection", chars: contentChars(attachment.content) } };
  }

  if (attachment.type === "instructions" && Array.isArray(attachment.files)) {
    const parsed: InstructionInjection[] = [];
    for (const raw of attachment.files) {
      if (!isRecord(raw)) continue;
      const path = asString(raw.path);
      if (!path) continue;
      parsed.push({
        host: "claude",
        at,
        path,
        kind: asString(raw.type) ?? "Unknown",
        chars: typeof raw.content === "string" ? raw.content.length : 0,
      });
    }
    if (parsed.length === 0) return undefined;
    const rest = parsed.slice(1);
    return rest.length > 0
      ? ({ kind: "instructions", instructions: parsed[0], extra: rest } as never)
      : { kind: "instructions", instructions: parsed[0] };
  }

  return undefined;
}

function claudeTranscript() {
  const usage: ClaudeUsageBlock[] = [];
  const contextCosts: ContextCostEvent[] = [];
  const toolResults: { toolUseId: string; at: string; chars: number }[] = [];
  const instructions: InstructionInjection[] = [];
  function add(line: string) {
    const event = parseClaudeLine(line);
    if (!event) return;
    if (event.kind === "usage") usage.push(event.block);
    else if (event.kind === "context") contextCosts.push(event.event);
    else if (event.kind === "tool_results") toolResults.push(...event.results);
    else {
      instructions.push(event.instructions);
      for (const extra of event.extra ?? []) instructions.push(extra);
    }
  }
  return { add, parsed: { usage, contextCosts, toolResults, instructions } };
}

export function parseClaudeLines(lines: readonly string[]): ParsedClaude {
  const { add, parsed } = claudeTranscript();
  for (const line of lines) add(line);
  return parsed;
}

function messageText(payload: Record<string, unknown>): string {
  if (!Array.isArray(payload.content)) return "";
  const parts: string[] = [];
  for (const item of payload.content) {
    if (isRecord(item) && typeof item.text === "string") parts.push(item.text);
  }
  return parts.join("\n");
}

function turnIdOf(payload: Record<string, unknown>): string | undefined {
  const meta = isRecord(payload.internal_chat_message_metadata_passthrough)
    ? payload.internal_chat_message_metadata_passthrough
    : {};
  return asString(meta.turn_id);
}

/**
 * Parse a whole Codex rollout file's lines.
 *
 * Model resolution is two-pass: `token_usage_record` often omits `model`, so
 * turn ids are first mapped from `turn_context` and then used as a fallback.
 * Craft signals are observed at their own instants: a craft MCP tool call
 * contributes its turn's tool-result characters (B), an injected receipt
 * developer message contributes its own characters (B), and the usage rows of
 * a turn that called a craft server are attributed to it (A). The legacy
 * `craftTurn` flag still means "any craft_* call"; `craftCodebaseTurn` and
 * `craftBuckets` provide the distinct codebase attribution.
 */
export function parseCodexLines(lines: readonly string[], sessionKey = ""): ParsedCodex {
  const records: Record<string, unknown>[] = [];
  const turnModels = new Map<string, string>();
  for (const line of lines) {
    const obj = parseJsonLine(line);
    if (!obj) continue;
    records.push(obj);
    if (obj.type === "turn_context" && isRecord(obj.payload)) {
      const turnId = asString(obj.payload.turn_id);
      const model = asString(obj.payload.model);
      if (turnId && model) turnModels.set(turnId, model);
    }
  }

  const usage: CodexUsageBlock[] = [];
  const instructions: InstructionInjection[] = [];
  /** Legacy "any craft_* call" flag; usage rows inherit this. */
  const craftTurns = new Set<string>();
  /** Turns that called craft-context specifically. */
  const craftContextTurns = new Set<string>();
  /** Turns that called craft-codebase specifically. */
  const craftCodebaseTurns = new Set<string>();
  /** Turns that called craft-super-code specifically (e.g. via CLI). */
  const craftSuperCodeTurns = new Set<string>();
  const hasTokenUsageRecord = records.some(
    (obj) => obj.type === "token_usage_record" && isRecord(obj.payload) && codexUsage(obj.payload.usage) !== undefined,
  );
  const seenTokenCountSnapshots = new Set<string>();
  let currentTurn = "";

  for (const obj of records) {
    if (obj.type === "turn_context" && isRecord(obj.payload)) {
      currentTurn = asString(obj.payload.turn_id) ?? currentTurn;
      continue;
    }

    if (obj.type === "session_meta" && isRecord(obj.payload)) {
      const base = isRecord(obj.payload.base_instructions) ? obj.payload.base_instructions : {};
      const text = typeof base.text === "string" ? base.text : "";
      if (text.length > 0) {
        instructions.push({
          host: "codex",
          at: asString(obj.timestamp) ?? "",
          path: "(base_instructions)",
          kind: "System",
          chars: text.length,
        });
      }
      continue;
    }

    if (obj.type === "token_usage_record" && isRecord(obj.payload)) {
      const payload = obj.payload;
      const usageRaw = codexUsage(payload.usage);
      const id = asString(payload.response_id);
      const at = asString(obj.timestamp);
      if (!usageRaw || !id || !at) continue;
      const turnId = asString(payload.turn_id) ?? currentTurn;
      const rawModel = asString(payload.model) ?? turnModels.get(turnId);
      usage.push({
        id,
        at,
        turnId,
        model: rawModel === undefined ? "(unknown)" : normalizeModel(rawModel),
        usage: usageRaw,
        ...taskMetadata(payload),
        craftTurn: false,
        craftCodebaseTurn: false,
        craftBuckets: [],
      });
      continue;
    }

    // Fallback for upstream Codex CLI `event_msg:token_count` only when `token_usage_record` is absent in the session.
    if (!hasTokenUsageRecord && obj.type === "event_msg" && isRecord(obj.payload) && obj.payload.type === "token_count" && isRecord(obj.payload.info)) {
      const lastUsage = codexUsage(obj.payload.info.last_token_usage);
      const at = asString(obj.timestamp);
      if (!lastUsage || !at) continue;
      const turnId = asString(obj.payload.turn_id) ?? currentTurn;
      const snapshotSig = obj.payload.info.total_token_usage
        ? JSON.stringify(obj.payload.info.total_token_usage)
        : `${turnId}:${JSON.stringify(lastUsage)}`;
      if (seenTokenCountSnapshots.has(snapshotSig)) continue;
      seenTokenCountSnapshots.add(snapshotSig);
      const rawModel = asString(obj.payload.model) ?? turnModels.get(turnId);
      const id = asString(obj.payload.response_id) ?? `codex-tc-${turnId || "turn"}-${seenTokenCountSnapshots.size}${sessionKey ? "-" + sessionKey : ""}`;
      usage.push({
        id,
        at,
        turnId,
        model: rawModel === undefined ? "(unknown)" : normalizeModel(rawModel),
        usage: lastUsage,
        ...taskMetadata(obj.payload),
        craftTurn: false,
        craftCodebaseTurn: false,
        craftBuckets: [],
      });
      continue;
    }

    if (obj.type === "event_msg" && isRecord(obj.payload) && obj.payload.type === "item_completed") {
      const item = isRecord(obj.payload.item) ? obj.payload.item : {};
      const server = asString(item.server) ?? "";
      const contextCall = isCraftContextServer(server);
      const codebaseCall = isCraftCodebaseServer(server);
      if (item.type !== "McpToolCall" || (!contextCall && !codebaseCall)) continue;
      const turnId = asString(obj.payload.turn_id) ?? currentTurn;
      if (turnId.length > 0) {
        craftTurns.add(turnId);
        if (contextCall) craftContextTurns.add(turnId);
        if (codebaseCall) craftCodebaseTurns.add(turnId);
      }
      const result = isRecord(item.result) ? item.result : {};
      const text = Array.isArray(result.content)
        ? result.content.map((part) => (isRecord(part) && typeof part.text === "string" ? part.text : "")).join("\n")
        : "";
      const at = asString(obj.timestamp);
      if (text.length > 0 && at) {
        // Stamp the tool result at its OWN completion instant, not at the
        // turn's first response: a turn can span hour/day buckets.
        instructions.push({
          host: "codex",
          at,
          path: codebaseCall ? "(craft-codebase tool_result)" : "(craft-context tool_result)",
          kind: "ToolResult",
          chars: text.length,
        });
      }
      continue;
    }

    if (obj.type !== "response_item" || !isRecord(obj.payload)) continue;
    const payload = obj.payload;

    if (payload.type === "function_call" || payload.type === "custom_tool_call") {
      const name = asString(payload.name) ?? "";
      const turnId = turnIdOf(payload) ?? currentTurn;
      if (name.startsWith("craft_")) {
        if (turnId.length > 0) {
          craftTurns.add(turnId);
          if (name.startsWith("craft_codebase_")) craftCodebaseTurns.add(turnId);
          else craftContextTurns.add(turnId);
        }
      } else if (turnId.length > 0) {
        const rawArgs = typeof payload.arguments === "string"
          ? payload.arguments
          : (typeof payload.input === "string" ? payload.input : JSON.stringify(payload.arguments ?? payload.input ?? ""));
        const detected = detectCraftCliBuckets(rawArgs);
        if (detected.length > 0) {
          craftTurns.add(turnId);
          for (const b of detected) {
            if (b === CRAFT_CONTEXT) craftContextTurns.add(turnId);
            if (b === CRAFT_CODEBASE) craftCodebaseTurns.add(turnId);
            if (b === CRAFT_SUPER_CODE) craftSuperCodeTurns.add(turnId);
          }
        }
      }
      continue;
    }

    if (payload.type === "message") {
      const text = messageText(payload);
      const at = asString(obj.timestamp) ?? "";
      if (payload.role === "developer") {
        if (text.includes("context_resolution_")) {
          instructions.push({
            host: "codex",
            at,
            path: "(craft-context receipt)",
            kind: "Injection",
            chars: text.length,
          });
        }
        if (text.includes("<skills_instructions>")) {
          instructions.push({
            host: "codex",
            at,
            path: "(skills_instructions)",
            kind: "Skills",
            chars: text.length,
          });
        }
      } else if (payload.role === "user" && text.startsWith("# AGENTS.md instructions")) {
        const header = text.slice(0, text.indexOf("\n") === -1 ? text.length : text.indexOf("\n"));
        const match = /^# AGENTS\.md instructions(?: for (.+))?$/.exec(header);
        instructions.push({
          host: "codex",
          at,
          path: match?.[1] ?? "(AGENTS.md)",
          kind: "Project",
          chars: text.length,
        });
      }
    }
  }

  // Turn-level attribution (semantic A): every response of a turn that called
  // a craft MCP server counts, regardless of when in the turn the call
  // happened. This is the documented Codex approximation. `craftTurn` keeps
  // its legacy "any craft_* call" meaning; the new fields carry bucket identity.
  return {
    usage: usage.map((block) => {
      const hasContext = craftContextTurns.has(block.turnId);
      const hasCodebase = craftCodebaseTurns.has(block.turnId);
      const hasSuperCode = craftSuperCodeTurns.has(block.turnId);
      const craftBuckets: CraftBucket[] = [];
      if (hasContext) craftBuckets.push(CRAFT_CONTEXT);
      if (hasCodebase) craftBuckets.push(CRAFT_CODEBASE);
      if (hasSuperCode) craftBuckets.push(CRAFT_SUPER_CODE);
      return {
        ...block,
        craftTurn: craftTurns.has(block.turnId),
        craftCodebaseTurn: hasCodebase,
        craftBuckets,
      };
    }),
    instructions,
  };
}

async function collectJsonlFiles(
  root: string,
  unavailable: UnavailableReason[],
  host: "claude" | "codex",
): Promise<string[]> {
  const found: string[] = [];
  let entries;
  try {
    entries = await readdir(root, { withFileTypes: true });
  } catch (error) {
    unavailable.push({ host, path: root, reason: `unreadable: ${(error as Error).message}` });
    return found;
  }
  for (const entry of entries) {
    const path = join(root, entry.name);
    if (entry.isDirectory()) {
      if (entry.name.endsWith(".jsonl")) {
        // A transcript half-materialised as a directory is not readable as a
        // file; let readTranscript surface the failure instead of recursing.
        found.push(path);
        continue;
      }
      found.push(...(await collectJsonlFiles(path, unavailable, host)));
    } else if (entry.name.endsWith(".jsonl")) {
      found.push(path);
    } else if (entry.name.endsWith(".jsonl.zst")) {
      unavailable.push({ host, path, reason: "compressed rollout (.jsonl.zst) is not read" });
    }
  }
  return found;
}

async function readTranscript<T>(path: string, unavailable: UnavailableReason[], host: 'claude' | 'codex',
  fromMs: number | undefined, read: (size: number) => Promise<T>): Promise<T | undefined> {
  try {
    const st = await lstat(path);
    if (!st.isFile() || st.nlink !== 1) throw Error('Expected a single regular transcript');
    if (fromMs !== undefined && st.mtimeMs < fromMs - 86_400_000) return;
    return await read(st.size);
  } catch (error) {
    unavailable.push({ host, path, reason: `unreadable: ${(error as Error).message}` });
    return undefined;
  }
}

// Parse large, growing Claude transcripts one chunk at a time up to the observed file size.
async function readClaude(path: string, size: number) {
  if (size < 1024 * 1024) return parseClaudeLines((await readFile(path, 'utf8')).split('\n'));
  const { add, parsed } = claudeTranscript();
  const stream = createReadStream(path, { encoding: 'utf8', highWaterMark: 256 * 1024, end: size - 1 });
  let remaining = '';
  for await (const chunk of stream) {
    const lines = (chunk as string).split('\n');
    if (lines.length === 1) { remaining += chunk; continue; }
    add(remaining + lines[0]);
    for (let i = 1; i < lines.length - 1; i++) add(lines[i]);
    remaining = lines[lines.length - 1];
  }
  add(remaining);
  return parsed;
}

function rangeBound(value: string | undefined, field: "from" | "to"): number | undefined {
  if (value === undefined) return undefined;
  const ms = Date.parse(value);
  if (Number.isNaN(ms)) throw new RangeError(`usage range ${field} must be an ISO timestamp`);
  return ms;
}

function inRange(at: string, fromMs: number | undefined, toMs: number | undefined): boolean {
  const ms = Date.parse(at);
  if (Number.isNaN(ms)) return false;
  if (fromMs !== undefined && ms < fromMs) return false;
  if (toMs !== undefined && ms > toMs) return false;
  return true;
}

export interface HostLogs {
  readonly claude: ParsedClaude;
  readonly codex: ParsedCodex;
  readonly unavailable: readonly UnavailableReason[];
}

/** Read and parse every host log under the given roots. */
export async function readHostLogs(roots: HostLogRoots, range?: UsageRange): Promise<HostLogs> {
  const fromMs = rangeBound(range?.from, "from");
  const toMs = rangeBound(range?.to, "to");
  const unavailable: UnavailableReason[] = [];

  const claudeUsage: ClaudeUsageBlock[] = [];
  // A repeated block inside the window still belongs to the original request instant.
  const earlierClaudeIds = new Set<string>();
  const claudeContext: CraftContextCostEvent[] = [];
  const claudeInstructions: InstructionInjection[] = [];
  const claudeToolResults: { toolUseId: string; at: string; chars: number }[] = [];
  const craftToolIds = new Set<string>();
  const craftCodebaseToolIds = new Set<string>();
  for (const root of roots.claude) {
    for (const path of await collectJsonlFiles(root, unavailable, "claude")) {
      const parsed = await readTranscript(path, unavailable, 'claude', fromMs, size => readClaude(path, size));
      if (!parsed) continue;
      const sessionKey = privateKey(path);
      const logRole = relative(root, path).split(sep).includes('subagents') ? 'subagent' : 'main';
      for (const block of parsed.usage) {
        for (const callId of block.craftToolCallIds) craftToolIds.add(callId);
        for (const callId of block.craftCodebaseToolCallIds) craftCodebaseToolIds.add(callId);
        if (inRange(block.at, fromMs, toMs)) claudeUsage.push({ ...block, sessionKey, logRole });
        else if (fromMs !== undefined && Date.parse(block.at) < fromMs) earlierClaudeIds.add(block.id);
      }
      for (const event of parsed.contextCosts) if (inRange(event.at, fromMs, toMs)) claudeContext.push(event);
      for (const result of parsed.toolResults) claudeToolResults.push(result);
      for (const instruction of parsed.instructions) {
        if (inRange(instruction.at, fromMs, toMs)) claudeInstructions.push(instruction);
      }
    }
  }
  // Join tool results with craft MCP tool_use ids into the tool-result signal.
  // Existing craft-context events keep their exact shape; codebase events carry
  // a `plugin` marker (matching ContextCostEvent) so downstream aggregation can
  // separate the two buckets.
  for (const result of claudeToolResults) {
    if (craftCodebaseToolIds.has(result.toolUseId) && inRange(result.at, fromMs, toMs)) {
      claudeContext.push({
        host: "claude",
        at: result.at,
        kind: "tool_result",
        chars: result.chars,
        plugin: CRAFT_CODEBASE,
      });
    } else if (craftToolIds.has(result.toolUseId) && inRange(result.at, fromMs, toMs)) {
      claudeContext.push({ host: "claude", at: result.at, kind: "tool_result", chars: result.chars });
    }
  }

  const codexUsage: CodexUsageBlock[] = [];
  const seenResponses = new Set<string>();
  const activeCopies = new Set<string>();
  const codexInstructions: InstructionInjection[] = [];
  for (const root of roots.codex) {
    for (const path of await collectJsonlFiles(root, unavailable, "codex")) {
      const lines = await readTranscript(path, unavailable, 'codex', fromMs, async () => (await readFile(path, 'utf8')).split('\n'));
      if (!lines) continue;
      let nativeId: string | undefined;
      for (const line of lines.slice(0,4)) {
        try {
          const meta=JSON.parse(line);
          if (meta?.type==='session_meta' && asString(meta.payload?.id)) { nativeId=meta.payload.id; break; }
        } catch { /* malformed lines handled by the transcript reader */ }
      }
      const sessionKey = privateKey(nativeId || path);
      if (!nativeId && roots.codex.length>1) {
        const copy=privateKey(lines.join('\n'));
        if (root===roots.codex[0]) activeCopies.add(copy);
        else if (activeCopies.has(copy)) continue;
      }
      const parsed = parseCodexLines(lines, sessionKey);
      for (const block of parsed.usage) if (inRange(block.at, fromMs, toMs)) {
        const identity = JSON.stringify([block.id,block.at]);
        if (seenResponses.has(identity)) continue;
        seenResponses.add(identity);
        codexUsage.push({ ...block, sessionKey, turnKey: block.turnId && privateKey(block.turnId) });
      }
      for (const instruction of parsed.instructions) {
        if (inRange(instruction.at, fromMs, toMs)) codexInstructions.push(instruction);
      }
    }
  }

  return {
    claude: { usage: claudeUsage.filter(block => !earlierClaudeIds.has(block.id)),
      contextCosts: claudeContext, toolResults: claudeToolResults, instructions: claudeInstructions },
    codex: { usage: codexUsage, instructions: codexInstructions },
    unavailable,
  };
}
