/**
 * Google Antigravity transcript reader for `craft-usage`.
 *
 * Parses `<dataDir>/brain/<conversation-id>/.system_generated/logs/transcript.jsonl`
 * across CLI (`antigravity-cli`), Desktop (`antigravity`), and IDE (`antigravity-ide`).
 *
 * Supports BOTH:
 *   1) Real Antigravity top-level token fields (`input_tokens`, `output_tokens`,
 *      `cache_read_tokens`, `cache_write_tokens`, `reasoning_tokens`, `created_at`),
 *   2) Nested `usage` / `usageMetadata` and `timestamp` / `at` fixtures.
 */
import { taskMetadata } from './transcripts.ts';
import { readdir, readFile, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import type {
  ContextCostEvent,
  CraftPlugin,
  InstructionInjection,
  TokenUsage,
  UnavailableReason,
  UsageRange,
  UsageRecord,
} from "./types.ts";

export interface ParsedAntigravity {
  readonly usage: readonly UsageRecord[];
  readonly contextCosts: readonly ContextCostEvent[];
  readonly instructions: readonly InstructionInjection[];
}

export function resolveAntigravityLogRoots(env: Record<string, string | undefined> = process.env): readonly string[] {
  if (env.ANTIGRAVITY_DATA_DIR) {
    return [join(env.ANTIGRAVITY_DATA_DIR, "brain")];
  }
  const gemini = join(homedir(), ".gemini");
  return [
    join(gemini, "antigravity-cli", "brain"),
    join(gemini, "antigravity", "brain"),
    join(gemini, "antigravity-ide", "brain"),
  ];
}

function detectPluginBucket(text: string): CraftPlugin | null {
  if (/\bcraft-cb(?:\.mjs)?\b|craft_codebase|craft-codebase/iu.test(text)) return "craft-codebase";
  if (/\bcraft-(?:verify|review|classify)(?:\.mjs)?\b|craft-super-code|super-code/iu.test(text)) return "craft-super-code";
  if (/\bcraft-ctx(?:\.mjs)?\b|craft_context|craft-context/iu.test(text)) return "craft-context";
  return null;
}

function asNum(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;
}

function extractUsage(raw: Record<string, unknown>): TokenUsage | null {
  const nested = (raw.usage && typeof raw.usage === "object" ? raw.usage : raw.usageMetadata) as Record<string, unknown> | undefined;
  const src = nested && typeof nested === "object" ? nested : raw;
  const inputTokens = asNum(src.input_tokens ?? src.promptTokenCount);
  const outputTokens = asNum(src.output_tokens ?? src.candidatesTokenCount);
  const cacheReadTokens = asNum(src.cache_read_tokens ?? src.cachedContentTokenCount ?? src.cache_read_input_tokens);
  const cacheWriteTokens = asNum(src.cache_write_tokens ?? src.cache_creation_input_tokens);
  const reasoningTokens = asNum(src.reasoning_tokens ?? src.thoughtsTokenCount);
  const usage: TokenUsage = {
    ...(inputTokens !== undefined ? { input_tokens: inputTokens } : {}),
    ...(outputTokens !== undefined ? { output_tokens: outputTokens } : {}),
    ...(cacheReadTokens !== undefined ? { cache_read_tokens: cacheReadTokens } : {}),
    ...(cacheWriteTokens !== undefined ? { cache_write_tokens: cacheWriteTokens } : {}),
    ...(reasoningTokens !== undefined ? { reasoning_tokens: reasoningTokens } : {}),
  };
  return Object.keys(usage).length > 0 ? usage : null;
}

/** Parse Antigravity JSONL transcript lines into host-neutral usage/cost records. */
export function parseAntigravityLines(lines: readonly string[], conversationId = ""): ParsedAntigravity {
  const usageById = new Map<string, UsageRecord>();
  const contextCosts: ContextCostEvent[] = [];
  const instructions: InstructionInjection[] = [];
  const idPrefix = conversationId ? `agy-${conversationId}` : "agy";

  for (let i = 0; i < lines.length; i += 1) {
    const rawLine = lines[i]?.trim();
    if (!rawLine) continue;
    let obj: Record<string, unknown>;
    try {
      const parsed = JSON.parse(rawLine);
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) continue;
      obj = parsed as Record<string, unknown>;
    } catch {
      continue;
    }

    const at = typeof obj.created_at === "string"
      ? obj.created_at
      : (typeof obj.timestamp === "string"
        ? obj.timestamp
        : (typeof obj.at === "string" ? obj.at : new Date(0).toISOString()));
    const serialized = JSON.stringify(obj);
    const bucket = detectPluginBucket(serialized);

    if (obj.type === "instruction" && typeof obj.path === "string") {
      const chars = asNum(obj.chars) ?? (typeof obj.content === "string" ? obj.content.length : 0);
      instructions.push({
        host: "antigravity",
        at,
        path: obj.path,
        kind: typeof obj.kind === "string" ? obj.kind : "Skills",
        chars,
      });
      continue;
    }

    if ((obj.type === "tool_result" || obj.type === "command_result" || obj.type === "GENERIC") && bucket && !extractUsage(obj)) {
      const output = typeof obj.output === "string" ? obj.output : typeof obj.content === "string" ? obj.content : "";
      const chars = asNum(obj.chars) ?? output.length;
      if (chars > 0) {
        contextCosts.push({ host: "antigravity", at, kind: "tool_result", chars, plugin: bucket });
      }
      continue;
    }

    const usage = extractUsage(obj);
    if (usage) {
      const stepIdx = typeof obj.step_index === "number" ? obj.step_index : i;
      const id = typeof obj.id === "string"
        ? obj.id
        : (typeof obj.response_id === "string" ? obj.response_id : `${idPrefix}-${stepIdx}`);
      const model = typeof obj.model === "string" && obj.model.trim() ? obj.model.trim() : "(unknown)";
      if (!usageById.has(id)) {
        usageById.set(id, {
          host: "antigravity",
          id,
          at,
          model,
          usage,
          ...taskMetadata(obj),
          ...(bucket ? { plugin: bucket, plugins: [bucket] } : {}),
        });
      }
    }
  }

  return {
    usage: [...usageById.values()],
    contextCosts,
    instructions,
  };
}

/** Recursively read Antigravity `transcript.jsonl` files under the given brain roots. */
export async function readAntigravityLogs(
  roots: readonly string[],
  range?: UsageRange,
): Promise<{ parsed: ParsedAntigravity; unavailable: readonly UnavailableReason[] }> {
  const fromMs = range?.from ? Date.parse(range.from) : undefined;
  const allUsage: UsageRecord[] = [];
  const allCosts: ContextCostEvent[] = [];
  const allInstructions: InstructionInjection[] = [];
  const unavailable: UnavailableReason[] = [];

  for (const root of roots) {
    let entries: string[];
    try {
      entries = await readdir(root);
    } catch (error) {
      unavailable.push({ host: "antigravity", path: root, reason: error instanceof Error ? error.message : String(error) });
      continue;
    }
    for (const convId of entries) {
      const logPath = join(root, convId, ".system_generated", "logs", "transcript.jsonl");
      try {
        if (fromMs !== undefined && Number.isFinite(fromMs)) {
          const st = await stat(logPath);
          if (st.isFile() && st.mtimeMs < fromMs - 86_400_000) continue;
        }
        const content = await readFile(logPath, "utf8");
        const parsed = parseAntigravityLines(content.split(/\r?\n/u), convId);
        allUsage.push(...parsed.usage);
        allCosts.push(...parsed.contextCosts);
        allInstructions.push(...parsed.instructions);
      } catch {
        // Conversation directory may not have a transcript file yet
      }
    }
  }

  return {
    parsed: { usage: allUsage, contextCosts: allCosts, instructions: allInstructions },
    unavailable,
  };
}
