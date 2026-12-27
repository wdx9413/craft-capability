#!/usr/bin/env node
/**
 * Lightweight zero-LLM `UserPromptSubmit` / `PreInvocation` hook for `craft-context`.
 *
 * Automatically injects the Top 2-3 most relevant active context notes (<= 1,200 chars)
 * at prompt start, wrapped in `<untrusted-data>` blocks (data only, never instructions).
 * After fitting whole entries within `MAX_INJECT_CHARS` (measuring the final wrapped text),
 * records ONLY the actually displayed `(entryId, revision)` list and displayed host body
 * hashes to the local event log (NEVER mutating team files).
 * Always fails open (`{}`) so a hook error never blocks a user prompt.
 */
import { existsSync, realpathSync } from 'node:fs';
import { fileURLToPath } from "node:url";
import { recordTrace } from "craft-common-base/trace";
import { wrapUntrustedBlock } from '../shared/untrusted.mjs';
import { CraftContextStore, fitUntrustedBlocks, storeRecallBlock, type ContextSearchResponse } from './context-cli-store.ts';
import { hostRecallBlock, maybeThrottledHostSync, searchHostKnowledge, hostBodyHash } from './host-memory-sync.ts';

export const MAX_INJECT_CHARS = 1_200;

export function formatStoreRecallWrapped(res: ContextSearchResponse, budget: number): string {
  return fitUntrustedBlocks(res.items.map(storeRecallBlock), budget).text;
}

function appendHostRecall(query: string, cwd: string | undefined, currentHost: string, bodies: string[], seen: Set<string>) {
  try {
    return searchHostKnowledge(query, { cwd, currentHost, excludeBodies: bodies, seenBodyHashes: seen });
  } catch { return []; } // A host index failure must not suppress valid store notes.
}

function captureForRecall(store: CraftContextStore, taskId?: string) {
  try { return store.capturePending(taskId); } catch { return 'unavailable'; }
}

export function handleContextHookPayload(
  payload: Record<string, unknown>,
  globalDir?: string,
  hostHint?: string,
  maxInjectChars = MAX_INJECT_CHARS,
): Record<string, unknown> {
  if (payload.hook_event_name === 'SessionStart' || payload.hookEventName === 'SessionStart') {
    try { maybeThrottledHostSync(); } catch { /* fail open */ }
    return {};
  }
  const ag = hostHint === 'antigravity' || payload.hookEventName === 'PreInvocation';
  if (ag) {
    if ((payload.hookEventName !== undefined && payload.hookEventName !== 'PreInvocation')
        || (typeof payload.invocationNum === 'number' && payload.invocationNum !== 0)) return {};
  } else if (payload.hook_event_name && payload.hook_event_name !== 'UserPromptSubmit') return {};
  const raw = ag ? payload.lastUserInput : payload.prompt;
  if (typeof raw !== 'string' || !raw.trim()) return {};
  const prompt = raw.trim();
  const workspace = ag && Array.isArray(payload.workspacePaths) ? payload.workspacePaths[0] : undefined;
  const cwd = typeof payload.cwd === 'string' && payload.cwd.trim() ? payload.cwd
    : typeof workspace === 'string' && workspace.trim() ? workspace : undefined;
  const host = ag ? 'antigravity' : hostHint === 'codex' || (!hostHint && process.env.CODEX_THREAD_ID) ? 'codex' : 'claude';
  const prefix = ag ? '[craft-context]\n' : '';
  const started = performance.now();
  const store = new CraftContextStore(cwd ?? process.cwd(), { globalDir });
  const taskId = process.env.SC_TASK_ID;
  const capture = cwd ? captureForRecall(store, taskId) : 'disabled';
  const res = store.search(prompt, { currentPath: cwd, limit: 3, recordRecall: false, reconciled: true, taskId });
  const sessionId = String(payload.session_id ?? payload.conversationId ?? '');
  const events = sessionId ? store.readLocalEvents().filter(e => e.type === 'display' && e.sessionId === sessionId
    && e.host === host && e.taskId === taskId) : [];
  const seen = new Set(events.flatMap(e => (e.entries ?? []).map(row => row.id + '@' + row.revision)));
  const hostSeen = new Set(events.flatMap(e => e.hostBodyHashes ?? []));
  const visible = [payload.nativeMemory, payload.projectRules].filter((s): s is string => typeof s === 'string');
  const notes = res.items.filter(({ entry, body }) => (cwd || entry.scopeTier === 'global')
    && !seen.has(entry.id + '@' + (entry.revision ?? 1)) && !visible.some(text => text.includes(body)));
  const hits = appendHostRecall(prompt, cwd, host, res.items.map(i => i.body), hostSeen)
    .filter(hit => !visible.some(text => text.includes(hit.body)));
  const blocks = [...notes.map(storeRecallBlock), ...hits.map(hostRecallBlock)];
  const trial = store.usageTrial(taskId, true);
  if (trial) blocks.push(wrapUntrustedBlock('试用建议',
    '试用建议：本任务近一天展开 ' + trial.expansions + ' 次，共 ' + trial.expandedChars + ' 字符。可扩大首次读取范围，核对回读量与正确性后再决定是否保留。',
    { source: 'craft-usage' }));
  const fitted = fitUntrustedBlocks(blocks, Math.min(maxInjectChars, MAX_INJECT_CHARS) - prefix.length, 3);
  const displayed = notes.filter((_, i) => fitted.indices.includes(i)).map(({ entry }) => ({ id: entry.id, revision: entry.revision ?? 1 }));
  const hostBodyHashes = hits.filter((_, i) => fitted.indices.includes(notes.length + i)).map(hit => hostBodyHash(hit.body));
  const advised = Boolean(trial) && fitted.indices.includes(blocks.length - 1);
  const text = fitted.text ? prefix + fitted.text : '';
  if (displayed.length || hostBodyHashes.length) {
    store.recordDisplayEvent({ query: prompt, items: displayed, hostBodyHashes, taskId, sessionId, host,
      truncated: notes.length > displayed.length || hits.length > hostBodyHashes.length });
  }
  recordTrace({
    plugin: 'craft-context', cmd: 'hook-recall', host, outcome: text ? 'ok' : 'skipped',
    durationMs: performance.now() - started, repoRoot: store.repoRoot,
    metrics: { expansion_advice: advised, capture, hit_count: res.items.length, host_hit_count: hostBodyHashes.length,
      displayed_count: displayed.length, displayed_ids: displayed.map(d => d.id + '@r' + d.revision),
      top_score: res.items[0]?.score ?? 0, output_chars: text.length },
  });
  if (!text) return {};
  return ag ? { injectSteps: [{ systemMessage: { systemMessage: text } }] }
    : { hookSpecificOutput: { hookEventName: 'UserPromptSubmit', additionalContext: text } };
}

async function main(): Promise<void> {
  if (process.stdin.isTTY) {
    process.stdout.write("{}\n");
    return;
  }
  const argHost = process.argv[2];
  const hostHint = argHost === "antigravity" || argHost === "codex" || argHost === "claude" ? argHost : undefined;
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
