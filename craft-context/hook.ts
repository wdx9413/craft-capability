#!/usr/bin/env node
/**
 * Lightweight zero-LLM `UserPromptSubmit` hook for `craft-context`.
 *
 * On hosts supporting hooks (Claude Code / Codex), automatically injects the
 * Top 2-3 most relevant active context notes (<= 1,200 chars) at prompt start.
 * Always fails open (`{}`) so a hook error never blocks a user prompt.
 */
import path from "node:path";
import { fileURLToPath } from "node:url";
import { CraftContextStore, formatSearchResults } from "./context-cli-store.ts";

const MAX_INJECT_CHARS = 1_200;

export function handleContextHookPayload(
  payload: Record<string, unknown>,
  globalDir?: string,
  hostHint?: string,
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
    const store = new CraftContextStore(cwd, { globalDir });
    const res = store.search(prompt, { currentPath: cwd, limit: 3 });
    if (res.items.length === 0) return {};
    const text = formatSearchResults(res).slice(0, MAX_INJECT_CHARS);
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

  const store = new CraftContextStore(cwd, { globalDir });
  const res = store.search(prompt, { currentPath: cwd, limit: 3 });
  if (res.items.length === 0) return {};

  const text = formatSearchResults(res).slice(0, MAX_INJECT_CHARS);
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
