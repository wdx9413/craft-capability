#!/usr/bin/env node
/**
 * Lightweight zero-LLM `UserPromptSubmit` / `PreInvocation` hook for `craft-context`.
 *
 * Automatically injects the Top 2-3 most relevant active context notes (<= 1,200 chars)
 * at prompt start. After truncating to `MAX_INJECT_CHARS`, records ONLY the actually
 * displayed `(entryId, revision)` list to the local event log (NEVER mutating team files).
 * Always fails open (`{}`) so a hook error never blocks a user prompt.
 */
import path from "node:path";
import { fileURLToPath } from "node:url";
import { recordTrace } from "craft-common-base/trace";
import { CraftContextStore, formatSearchResults, type ContextSearchResult } from "./context-cli-store.ts";

export const MAX_INJECT_CHARS = 1_200;

function extractDisplayedItems(
  items: readonly ContextSearchResult[],
  truncatedText: string,
): Array<{ id: string; revision: number }> {
  const displayed: Array<{ id: string; revision: number }> = [];
  for (const item of items) {
    if (truncatedText.includes(item.entry.id)) {
      displayed.push({ id: item.entry.id, revision: item.entry.revision ?? 1 });
    }
  }
  return displayed;
}

export function handleContextHookPayload(
  payload: Record<string, unknown>,
  globalDir?: string,
  hostHint?: string,
  maxInjectChars = MAX_INJECT_CHARS,
): Record<string, unknown> {
  // Antigravity native PreInvocation hook (camelCase protojson; only fire on invocationNum === 0).
  const isAntigravity = hostHint === "antigravity" || payload.hookEventName === "PreInvocation";
  if (isAntigravity) {
    if (payload.hookEventName !== undefined && payload.hookEventName !== "PreInvocation") return {};
    if (typeof payload.invocationNum === "number" && payload.invocationNum !== 0) return {};
    const prompt = typeof payload.lastUserInput === "string" ? payload.lastUserInput.trim() : "";
    const workspacePaths = Array.isArray(payload.workspacePaths) ? payload.workspacePaths : [];
    const fallbackWorkspace = typeof workspacePaths[0] === "string" ? workspacePaths[0] : "";
    const cwd = typeof payload.cwd === "string" && payload.cwd.trim()
      ? payload.cwd
      : (fallbackWorkspace || process.cwd());
    if (!prompt) return {};
    const started = performance.now();
    const store = new CraftContextStore(cwd, { globalDir });
    const taskId = process.env.SC_TASK_ID;
  try { store.capturePending(taskId); } catch { /* Retry on next invocation, preserving recall. */ }
  const res = store.search(prompt, { currentPath: cwd, limit: 3, recordRecall: false });
    const fullText = res.items.length > 0 ? formatSearchResults(res) : "";
    const text = fullText.slice(0, maxInjectChars);
    const displayed = res.items.length > 0 ? extractDisplayedItems(res.items, text) : [];
    if (displayed.length > 0) {
      store.recordDisplayEvent({
        query: prompt,
        items: displayed, taskId,
        host: "antigravity",
        truncated: fullText.length > maxInjectChars,
      });
    }
    recordTrace({
      plugin: "craft-context",
      cmd: "hook-recall",
      host: "antigravity",
      outcome: displayed.length > 0 ? "ok" : "skipped",
      durationMs: performance.now() - started,
      repoRoot: cwd,
      metrics: {
        hit_count: res.items.length,
        displayed_count: displayed.length,
        displayed_ids: displayed.map((d) => `${d.id}@r${d.revision}`),
        top_score: res.items[0]?.score ?? 0,
        output_chars: text.length,
      },
    });
    if (displayed.length === 0) return {};
    return {
      injectSteps: [
        {
          systemMessage: {
            systemMessage: `[craft-context]\n${text}`,
          },
        },
      ],
    };
  }

  // Claude Code / Codex UserPromptSubmit hook.
  const eventName = typeof payload.hook_event_name === "string" ? payload.hook_event_name : "UserPromptSubmit";
  if (eventName !== "UserPromptSubmit") return {};
  const prompt = typeof payload.prompt === "string" ? payload.prompt.trim() : "";
  const cwd = typeof payload.cwd === "string" && payload.cwd.trim() ? payload.cwd : process.cwd();
  if (!prompt) return {};

  const started = performance.now();
  const store = new CraftContextStore(cwd, { globalDir });
  const taskId = process.env.SC_TASK_ID;
  try { store.capturePending(taskId); } catch { /* Retry on next invocation, preserving recall. */ }
  const res = store.search(prompt, { currentPath: cwd, limit: 3, recordRecall: false });
  const fullText = res.items.length > 0 ? formatSearchResults(res) : "";
  const text = fullText.slice(0, maxInjectChars);
  const displayed = res.items.length > 0 ? extractDisplayedItems(res.items, text) : [];
  if (displayed.length > 0) {
    store.recordDisplayEvent({
      query: prompt,
      items: displayed, taskId,
      host: hostHint ?? "claude-codex",
      truncated: fullText.length > maxInjectChars,
    });
  }
  recordTrace({
    plugin: "craft-context",
    cmd: "hook-recall",
    outcome: displayed.length > 0 ? "ok" : "skipped",
    durationMs: performance.now() - started,
    repoRoot: cwd,
    metrics: {
      hit_count: res.items.length,
      displayed_count: displayed.length,
      displayed_ids: displayed.map((d) => `${d.id}@r${d.revision}`),
      top_score: res.items[0]?.score ?? 0,
      output_chars: text.length,
    },
  });
  if (displayed.length === 0) return {};

  return {
    hookSpecificOutput: {
      hookEventName: "UserPromptSubmit",
      additionalContext: text,
    },
  };
}

async function main(): Promise<void> {
  if (process.stdin.isTTY) {
    process.stdout.write("{}\n");
    return;
  }
  const hostHint = process.argv[2] === "antigravity" ? "antigravity" : undefined;
  let raw = "";
  for await (const chunk of process.stdin) raw += chunk;
  try {
    const payload = JSON.parse(raw.trim() || "{}") as Record<string, unknown>;
    const out = handleContextHookPayload(payload, undefined, hostHint);
    process.stdout.write(`${JSON.stringify(out)}\n`);
  } catch {
    process.stdout.write("{}\n");
  }
}

const invokedDirectly = Boolean(process.argv[1]) && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (invokedDirectly) {
  await main();
}
