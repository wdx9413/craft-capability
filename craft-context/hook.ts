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
import { existsSync, realpathSync, lstatSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from "node:url";
import { createHash } from 'node:crypto';
import { recordTrace } from "craft-common-base/trace";
import { wrapUntrustedBlock } from '../shared/untrusted.mjs';
import { computeRepoIdentity, collectionPaused, automaticBlocks, CraftContextStore, fitUntrustedBlocks, storeRecallBlock, type ContextSearchResponse } from './context-cli-store.ts';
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

// Only a host-selected, direct Git child may supply a parent workspace's context.
// Never select by prompt text, a repository file or the last active sibling.
function selectedProject(directory: string | undefined, target: string) {
  if (!directory || !path.isAbsolute(target)) return;
  try {
    const parent = realpathSync(directory);
    if (realpathSync(target) !== target || !lstatSync(path.join(target, '.git')).isDirectory()) return;
    if (target !== parent && (path.dirname(target) !== parent || computeRepoIdentity(parent).gitCommonDir)) return;
    if (computeRepoIdentity(target).gitCommonDir === path.join(target, '.git')) return target;
  } catch { /* A moved or missing project is not a fallback to the workspace. */ }
}

export function handleContextHookPayload(
  payload: Record<string, unknown>,
  globalDir?: string,
  hostHint?: string,
  maxInjectChars = MAX_INJECT_CHARS,
): Record<string, unknown> {
  const directory = typeof payload.cwd==='string' && payload.cwd.trim() ? payload.cwd :
    Array.isArray(payload.workspacePaths) && typeof payload.workspacePaths[0]==='string' ? payload.workspacePaths[0] : undefined;
  const target = process.env.CRAFT_CTX_HOOK_ROOT;
  const selected = target === undefined ? undefined : selectedProject(directory, target);
  if (target !== undefined && !selected) return {};
  const readOnly = payload.readOnly===true || collectionPaused(directory || process.cwd())
    || Boolean(selected && collectionPaused(selected))
    || Boolean(!directory && process.env.CRAFT_CTX_PRIVATE_DIRS);
  if (Array.isArray(payload.workspacePaths) && payload.workspacePaths.length > 1 && !(typeof payload.cwd==="string" && payload.cwd.trim())) return {};
  if (payload.hook_event_name === 'SessionStart' || payload.hookEventName === 'SessionStart') {
    if (readOnly || process.env.CRAFT_CTX_PRIVATE_DIRS) return {};
    try { maybeThrottledHostSync(); } catch { /* fail open */ }
    return {};
  }
  // The final verification may have no subsequent user turn. Never emit text or request another turn here.
  if (payload.hook_event_name === 'Stop' || payload.hookEventName === 'Stop') {
    if (readOnly || payload.agent_id || payload.stop_hook_active || process.env.CRAFT_CTX_AUTO_LEARN==='off') return {};
    const cwd=selected ?? payload.cwd ?? (Array.isArray(payload.workspacePaths) && payload.workspacePaths.length===1 ? payload.workspacePaths[0] : undefined);
    if (typeof cwd!=='string' || !cwd.trim()) return {};
    const session=String(payload.session_id ?? payload.sessionId ?? payload.conversationId ?? '');
    if (!session && !process.env.SC_TASK_ID) return {};
    try {
      const store=new CraftContextStore(cwd,{globalDir});
      const host=hostHint || (payload.hookEventName ? 'antigravity' : process.env.CODEX_THREAD_ID ? 'codex' : 'claude');
      const {task}=store.hookBinding(session,host);
      if (task) store.captureAtStop(task);
    } catch { /* A missing or stale receipt must not block Stop. */ }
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
  const cwd = selected ?? (typeof payload.cwd === 'string' && payload.cwd.trim() ? payload.cwd
    : typeof workspace === 'string' && workspace.trim() ? workspace : undefined);
  const host = ag ? 'antigravity' : hostHint === 'codex' || (!hostHint && process.env.CODEX_THREAD_ID) ? 'codex' : 'claude';
  const prefix = ag ? '[craft-context]\n' : '';
  const started = performance.now();
  const store = new CraftContextStore(cwd ?? process.cwd(), { globalDir, readOnly });
  const sessionId = String(payload.session_id ?? payload.sessionId ?? payload.conversationId ?? '');
  const {task:taskId,capture:canCapture} = cwd ? store.hookBinding(sessionId,host) : {task:undefined,capture:false};
  const capture = !readOnly && canCapture ? captureForRecall(store, taskId) : 'disabled';
  const events = sessionId ? store.readLocalEvents().filter(e => e.type === 'display' && e.sessionId === sessionId
    && e.host === host && e.taskId === taskId) : [];
  const seen = new Set(events.flatMap(e => (e.entries ?? []).map(row => row.id + '@' + row.revision)));
  for (const event of events) for (const pointer of event.pointers ?? []) seen.add(pointer);
  const hostSeen = new Set(events.flatMap(e => [...(e.hostBodyHashes ?? []), ...(e.storeBodyHashes ?? [])]));
  const visible = [payload.nativeMemory, payload.projectRules].filter((s): s is string => typeof s === 'string');
  const res = store.search(prompt, { currentPath: cwd, limit: 3, recordRecall: false, reconciled: true, taskId,
    automatic: {seen, visible, globalOnly: !cwd} });
  const notes = res.items.filter(({entry,body}) => !seen.has(entry.id + '@' + (entry.revision ?? 1))
    && !hostSeen.has(hostBodyHash(body)));
  const hits = appendHostRecall(prompt, cwd, host, res.items.map(i => i.body), hostSeen)
    .filter(hit => !visible.some(text => text.includes(hit.body)));
  const pct = payload.context_usage_pct;
  const pressured = typeof pct === 'number' && Number.isFinite(pct) && pct >= 70;
  const budget = Math.min(maxInjectChars, pressured ? 800 : MAX_INJECT_CHARS);
  const prepared = automaticBlocks(notes,budget-prefix.length);
  const blocks = [...prepared.blocks, ...hits.map(hostRecallBlock)];
  const trial = readOnly ? undefined : store.usageTrial(taskId, true);
  if (trial) blocks.push(wrapUntrustedBlock('试用建议',
    '试用建议：本任务近一天展开 ' + trial.expansions + ' 次，共 ' + trial.expandedChars + ' 字符。可扩大首次读取范围，核对回读量与正确性后再决定是否保留。',
    { source: 'craft-usage' }));
  const fitted = fitUntrustedBlocks(blocks, budget - prefix.length, pressured ? 1 : 3);
  const pointers = prepared.pointer && fitted.indices.includes(0) ? [notes[0].entry.id+'@'+(notes[0].entry.revision ?? 1)] : [];
  const full = notes.filter((_, i) => fitted.indices.includes(i) && !(prepared.pointer && i===0));
  const displayed = full.map(({ entry }) => ({ id: entry.id, revision: entry.revision ?? 1 }));
  const hostBodyHashes = hits.filter((_, i) => fitted.indices.includes(notes.length + i)).map(hit => hostBodyHash(hit.body));
  const advised = Boolean(trial) && fitted.indices.includes(blocks.length - 1);
  const text = fitted.text ? prefix + fitted.text : '';
  let recall: string | null = null;
  if (!readOnly && (displayed.length || hostBodyHashes.length || pointers.length)) {
    const storeBodyHashes = full.map(note=>hostBodyHash(note.body));
    recall = store.recordDisplayEvent({ query: prompt, items: displayed, pointers, hostBodyHashes, storeBodyHashes, taskId, sessionId, host,
      truncated: notes.length > displayed.length || hits.length > hostBodyHashes.length });
  }
  if (!readOnly) recordTrace({
    plugin: 'craft-context', cmd: 'hook-recall', host, sessionId, taskId:taskId ?? null, outcome: text ? 'ok' : 'skipped',
    durationMs: performance.now() - started, repoRoot: store.repoRoot,
    metrics: { ...(recall && {recall_ref:createHash('sha256').update(recall).digest('hex')}), task_bound: Boolean(taskId), recall_stage: displayed.length || hostBodyHashes.length ? 'displayed' : pointers.length ? 'pointer' :
        !res.globalAccessible ? 'unavailable' : res.items.length || hits.length ? 'filtered' : res.automaticReason ?? 'unknown',
      expansion_advice: advised, capture, scan_truncated: res.scanTruncated === true,
      hit_count: res.items.length, host_hit_count: hostBodyHashes.length,
      pointer_count: pointers.length, displayed_count: displayed.length, displayed_ids: displayed.map(d => d.id + '@r' + d.revision),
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
