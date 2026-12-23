#!/usr/bin/env node
/**
 * Lightweight zero-LLM `UserPromptSubmit` / `PreInvocation` hook for `craft-context`.
 *
 * Automatically injects the Top 2-3 most relevant active context notes (<= 1,200 chars)
 * at prompt start. After fitting whole entries within `MAX_INJECT_CHARS`, records ONLY the actually
 * displayed `(entryId, revision)` list to the local event log (NEVER mutating team files).
 * Always fails open (`{}`) so a hook error never blocks a user prompt.
 */
import { existsSync, realpathSync } from 'node:fs';
import { fileURLToPath } from "node:url";
import { recordTrace } from "craft-common-base/trace";
import { CraftContextStore, formatSearchResults, type ContextSearchResult } from "./context-cli-store.ts";

export const MAX_INJECT_CHARS = 1_200;

function fitRecall(store: CraftContextStore, res: ReturnType<CraftContextStore['search']>, sessionId: string, budget: number, visible: unknown[], taskId?: string) {
  const seen = new Set(sessionId ? store.readLocalEvents()
    .filter(event => event.type === 'display' && event.sessionId === sessionId)
    .flatMap(event => (event.entries ?? []).map(row => row.id + '@' + row.revision)) : []);
  const items: ContextSearchResult[] = [];
  let text = '';
  for (const item of res.items) {
    if (seen.has(item.entry.id + '@' + (item.entry.revision ?? 1))) continue;
    if (item.body && visible.some(value => typeof value === 'string' && value.includes(item.body))) continue;
    const next = formatSearchResults({ ...res, items: [...items, item] });
    if (next.length > budget) continue;
    items.push(item);
    text = next;
  }
  const trial = store.usageTrial(taskId, true);
  const hint = trial ? `试用建议：本任务近一天展开 ${trial.expansions} 次，共 ${trial.expandedChars} 字符。可扩大首次读取范围，核对回读量与正确性后再决定是否保留。` : '';
  const combined = [text, hint].filter(Boolean).join('\n');
  const advised = Boolean(hint) && combined.length <= budget;
  if (advised) text = combined;
  return { text, advised, displayed: items.map(({ entry }) => ({ id: entry.id, revision: entry.revision ?? 1 })) };
}

function captureForRecall(store: CraftContextStore, taskId?: string) {
  // Fast read-only guard: skip write-lock acquisition unless a pending draft/handoff/verify receipt actually exists.
  if (process.env.CRAFT_CTX_AUTO_LEARN === 'off') return 'disabled';
  try {
    return store.capturePending(taskId);
  } catch {
    return 'unavailable';
  }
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
    const capture = captureForRecall(store, taskId);
    const res = store.search(prompt, { currentPath: cwd, limit: 3, recordRecall: false, reconciled: true, taskId });
    const fullText = res.items.length > 0 ? formatSearchResults(res) : "";
    const sessionId = String(payload.session_id ?? payload.conversationId ?? '');
    const { text, advised, displayed } = fitRecall(store, res, sessionId, maxInjectChars, [payload.nativeMemory, payload.projectRules], taskId);
    if (displayed.length > 0) {
      store.recordDisplayEvent({
        query: prompt,
        items: displayed,
        taskId,
        sessionId,
        host: "antigravity",
        truncated: fullText.length > maxInjectChars,
      });
    }
    recordTrace({
      plugin: "craft-context",
      cmd: "hook-recall",
      host: "antigravity",
      outcome: text ? 'ok' : 'skipped',
      durationMs: performance.now() - started,
      repoRoot: cwd,
      metrics: {
        expansion_advice: advised,
        capture,
        hit_count: res.items.length,
        displayed_count: displayed.length,
        displayed_ids: displayed.map((d) => `${d.id}@r${d.revision}`),
        top_score: res.items[0]?.score ?? 0,
        output_chars: text.length,
      },
    });
    if (!text) return {};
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
  const capture = captureForRecall(store, taskId);
  const res = store.search(prompt, { currentPath: cwd, limit: 3, recordRecall: false, reconciled: true, taskId });
  const fullText = res.items.length > 0 ? formatSearchResults(res) : "";
  const sessionId = String(payload.session_id ?? payload.conversationId ?? '');
  const { text, advised, displayed } = fitRecall(store, res, sessionId, maxInjectChars, [payload.nativeMemory, payload.projectRules], taskId);
  if (displayed.length > 0) {
    store.recordDisplayEvent({
      query: prompt,
      items: displayed,
      taskId,
      sessionId,
      host: hostHint ?? "claude-codex",
      truncated: fullText.length > maxInjectChars,
    });
  }
  recordTrace({
    plugin: "craft-context",
    cmd: "hook-recall",
    outcome: text ? 'ok' : 'skipped',
    durationMs: performance.now() - started,
    repoRoot: cwd,
    metrics: {
      expansion_advice: advised,
      capture,
      hit_count: res.items.length,
      displayed_count: displayed.length,
      displayed_ids: displayed.map((d) => `${d.id}@r${d.revision}`),
      top_score: res.items[0]?.score ?? 0,
      output_chars: text.length,
    },
  });
  if (!text) return {};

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

const invokedDirectly = Boolean(process.argv[1]) && existsSync(process.argv[1]) && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url);
if (invokedDirectly) {
  await main();
}
