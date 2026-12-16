/**
 * Google Antigravity transcript reader for `craft-usage`.
 *
 * Parses `<dataDir>/brain/<conversation-id>/.system_generated/logs/transcript.jsonl`
 * into the host-neutral `UsageRecord`, `ContextCostEvent`, and
 * `InstructionInjection` shapes, attributing both MCP calls and the short CLI
 * commands (`craft-cb`, `craft-verify`, `craft-review`, `craft-ctx`) to their
 * Craft plugin buckets.
 */
import { readdir, readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import type {
  ContextCostEvent,
  CraftPlugin,
  InstructionInjection,
  TokenUsage,
  UnavailableReason,
  UsageRecord,
} from "./types.ts";

export interface ParsedAntigravity {
  readonly usage: readonly UsageRecord[];
  readonly contextCosts: readonly ContextCostEvent[];
  readonly instructions: readonly InstructionInjection[];
}

export function resolveAntigravityLogRoots(env: Record<string, string | undefined> = process.env): readonly string[] {
  const base = env.ANTIGRAVITY_DATA_DIR || join(homedir(), ".gemini", "antigravity-cli");
  return [join(base, "brain")];
}

function detectPluginBucket(text: string): CraftPlugin | null {
  if (/\bcraft-cb\b|craft_codebase|craft-codebase/iu.test(text)) return "craft-codebase";
  if (/\bcraft-(?:verify|review)\b|craft-super-code|super-code/iu.test(text)) return "craft-super-code";
  if (/\bcraft-ctx\b|craft_context|craft-context/iu.test(text)) return "craft-context";
  return null;
}

function asNum(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;
}

function extractUsage(raw: Record<string, unknown>): TokenUsage | null {
  const u = (raw.usage && typeof raw.usage === "object" ? raw.usage : raw.usageMetadata) as Record<string, unknown> | undefined;
  if (!u || typeof u !== "object") return null;
  const usage: TokenUsage = {
    ...(asNum(u.input_tokens ?? u.promptTokenCount) !== undefined ? { input_tokens: asNum(u.input_tokens ?? u.promptTokenCount) } : {}),
    ...(asNum(u.output_tokens ?? u.candidatesTokenCount) !== undefined ? { output_tokens: asNum(u.output_tokens ?? u.candidatesTokenCount) } : {}),
    ...(asNum(u.cache_read_tokens ?? u.cachedContentTokenCount) !== undefined ? { cache_read_tokens: asNum(u.cache_read_tokens ?? u.cachedContentTokenCount) } : {}),
    ...(asNum(u.reasoning_tokens ?? u.thoughtsTokenCount) !== undefined ? { reasoning_tokens: asNum(u.reasoning_tokens ?? u.thoughtsTokenCount) } : {}),
  };
  return Object.keys(usage).length > 0 ? usage : null;
}

/** Parse Antigravity JSONL transcript lines into host-neutral usage/cost records. */
export function parseAntigravityLines(lines: readonly string[]): ParsedAntigravity {
  const usageById = new Map<string, UsageRecord>();
  const contextCosts: ContextCostEvent[] = [];
  const instructions: InstructionInjection[] = [];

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

    const at = typeof obj.timestamp === "string" ? obj.timestamp : typeof obj.at === "string" ? obj.at : new Date(0).toISOString();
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

    if ((obj.type === "tool_result" || obj.type === "command_result") && bucket) {
      const output = typeof obj.output === "string" ? obj.output : typeof obj.content === "string" ? obj.content : "";
      const chars = asNum(obj.chars) ?? output.length;
      if (chars > 0) {
        contextCosts.push({ host: "antigravity", at, kind: "tool_result", chars, plugin: bucket });
      }
      continue;
    }

    const usage = extractUsage(obj);
    if (usage) {
      const id = typeof obj.id === "string" ? obj.id : typeof obj.response_id === "string" ? obj.response_id : `agy-${i}`;
      const model = typeof obj.model === "string" && obj.model.trim() ? obj.model.trim() : "(unknown)";
      if (!usageById.has(id)) {
        usageById.set(id, {
          host: "antigravity",
          id,
          at,
          model,
          usage,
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
export async function readAntigravityLogs(roots: readonly string[]): Promise<{ parsed: ParsedAntigravity; unavailable: readonly UnavailableReason[] }> {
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
        const content = await readFile(logPath, "utf8");
        const parsed = parseAntigravityLines(content.split(/\r?\n/u));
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
