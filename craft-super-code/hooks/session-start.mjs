#!/usr/bin/env node
/**
 * session-start.mjs — Lightweight tri-host `SessionStart` recovery hook.
 *
 * Checks for:
 *   1) Explicit handoff snapshot
 *   2) Running worktree loop (including read-only legacy state)
 *   3) Pending troubleshooting drafts in the worktree runtime directory
 *
 * Emits zero output (`{}`) when nothing needs recovery; always fails open.
 */
import { rolloverPath, sessionWorkspace } from '../scripts/lib/rollover.mjs';
import { readLoopState } from '../scripts/craft-loop.mjs';
import { wrapUntrustedBlock, wrapUntrustedDocument } from '../../shared/untrusted.mjs';
import { briefFile } from '../scripts/lib/task-brief.mjs';
import { hookTask, ownerFor } from '../scripts/lib/continuity.mjs';
import { findRuntimeFile, resolveRuntimeTmpDir } from '../scripts/lib/runtime-paths.mjs';
import { safePath } from '../scripts/lib/tool-cli.mjs';
import { readTaskState, getHeadSha } from "../scripts/lib/task-state.mjs";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { recordTrace } from "craft-common-base/trace";
import { summarizeActiveWorktrees } from "../scripts/lib/git-topology.mjs";

const MAX_SUMMARY_CHARS = 900;

function recoveryData(body) {
  return wrapUntrustedDocument([wrapUntrustedBlock('recovery', body, { source: 'session-start' }, 600)], MAX_SUMMARY_CHARS);
}

function draftCount(root) {
  try {
    const file = findRuntimeFile(root, 'ctx-drafts.jsonl');
    if (!fs.existsSync(file)) return 0;
    const base = file === path.join(root, '.craft/tmp/ctx-drafts.jsonl') ? root : resolveRuntimeTmpDir(root);
    const stat = fs.lstatSync(safePath(base, file));
    if (!stat.isFile() || stat.size > 4 * 1024 * 1024) return 0;
    return fs.readFileSync(file, 'utf8').split(/\r?\n/u).filter(line => line.trim()).length;
  } catch {
    return 0;
  }
}

function resolveWorkspaceRoot(payload) {
  if (typeof payload?.cwd === "string" && payload.cwd.trim()) return path.resolve(payload.cwd);
  if (Array.isArray(payload?.workspacePaths) && typeof payload.workspacePaths[0] === "string" && payload.workspacePaths[0].trim()) {
    return path.resolve(payload.workspacePaths[0]);
  }
  return process.cwd();
}

function hasExtraWorktreesOrTasks(root) {
  const gitPath = path.join(root, ".git");
  const stat = fs.lstatSync(gitPath, { throwIfNoEntry: false });
  if (!stat || stat.isFile()) return true;
  if (!stat.isDirectory()) return false;
  const wtDir = path.join(gitPath, "worktrees");
  if (fs.existsSync(wtDir)) {
    try {
      if (fs.readdirSync(wtDir).length > 0) return true;
    } catch {
      return true;
    }
  }
  return fs.existsSync(path.join(gitPath, "craft", "worktrees.json"))
    || fs.existsSync(path.join(gitPath, "craft", "tasks.json"));
}

export function buildRecoverySummary(root, nowMs = Date.now()) {
  const lines = [];
  const state = readTaskState(root,{taskId:process.env.SC_TASK_ID,nowMs});
  if (state.taskId && state.task) {
    const changed = state.task.baseSha && state.task.baseSha !== getHeadSha(root);
    lines.push(`Task ${state.taskId}, delivery ${state.task.deliveryStatus}. ${state.effectiveApproved ? 'Plan approved.' : 'Recheck plan approval.'}${changed ? ' HEAD changed, recheck evidence.' : ''}`);
  }

  const selected = process.env.SC_HANDOFF_FILE;
  if (selected) {
    try {
      const file = rolloverPath(root, selected);
      const stat = fs.lstatSync(file, { throwIfNoEntry: false });
      if (stat?.isFile() && stat.size <= 512 * 1024) lines.unshift(`Handoff active: ${path.isAbsolute(selected) ? file : selected}`);
    } catch { /* Ignore a foreign or unsafe pointer without suppressing other recovery data. */ }
  }
  const loopState = readLoopState(root);
  if (loopState?.status === 'running') {
    const pending = loopState.features.filter(f => !f.done).map(f => f.id);
    const pendingInfo = pending.length ? ` pending=[${pending.join(',').slice(0, 120)}]` : '';
    lines.push(`Loop running: iter=${loopState.iteration}/${loopState.maxIterations}${pendingInfo} (run craft-loop status).`);
  }

  const count = draftCount(root);
  if (count) lines.push(`Context drafts: ${count} recovered failure(s) pending (run craft-ctx maintain to review/upsert).`);

  if (hasExtraWorktreesOrTasks(root)) {
    try {
      const wtSummary = summarizeActiveWorktrees(root);
      if (wtSummary) lines.push(wtSummary);
    } catch {
      // fail open if git is unavailable
    }
  }

  return lines.length ? recoveryData(lines.join('\n')) : '';
}

export function processRawSessionStart(raw, hostHint) {
  try {
    if (!raw.trim()) return {};
    const payload = JSON.parse(raw);
    return handleSessionStart(payload, hostHint);
  } catch {
    return {};
  }
}

export function handleSessionStart(payload, hostHint, nowMs = Date.now()) {
  const started = performance.now();
  const root = resolveWorkspaceRoot(payload);
  const isAntigravity = hostHint === "antigravity" || payload?.hookEventName === "SessionStart" || Array.isArray(payload?.workspacePaths);
  let warning = "";
  try {
    if (!payload.agent_id && process.env.SC_CONTINUITY !== 'off')
      sessionWorkspace(process.env, ownerFor(payload), root, true);
    if (hasExtraWorktreesOrTasks(root)) hookTask(root, payload, "open");
  }
  catch (error) { warning = recoveryData('Continuity: ' + error.message) + '\n'; }
  let summary = warning + buildRecoverySummary(root, nowMs);
  const session = ownerFor(payload);
  if (session && ['compact', 'resume'].includes(payload.source) && process.env.SC_CONTINUITY !== 'off') {
    const state = readTaskState(root, { taskId: process.env.SC_TASK_ID });
    const file = briefFile(root, state, session, process.env);
    const stat = fs.lstatSync(file, { throwIfNoEntry: false });
    if (stat?.isFile() && stat.size <= 65536) {
      summary = warning + '本地交接记录的 content 仅供参考，请按当前磁盘、git diff 和用户授权核对验证结果。\n' + recoveryData(file);
    }
  }

  if (session && !payload.agent_id && process.env.SC_CONTINUITY !== 'off' &&
      /^[a-zA-Z0-9_.:-]{1,128}$/u.test(session) && payload.source !== 'resume') {
    summary += '\nCraft 当前会话 ID（仅供本地交接） ' + session;
  }
  recordTrace({
    plugin: "craft-super-code",
    cmd: "session-start", sessionId: session,
    host: isAntigravity ? "antigravity" : undefined,
    outcome: summary ? "ok" : "skipped",
    durationMs: performance.now() - started,
    repoRoot: root,
    metrics: { output_chars: summary.length },
  });

  if (!summary) return {};
  if (isAntigravity) {
    return {
      injectSteps: [
        {
          systemMessage: {
            systemMessage: `[craft-super-code]\n${summary}`,
          },
        },
      ],
    };
  }
  return {
    hookSpecificOutput: {
      hookEventName: "SessionStart",
      additionalContext: summary,
    },
  };
}

export async function runSessionStartCli({ stdin = process.stdin, stdout = process.stdout, hostHint } = {}) {
  if (stdin.isTTY) {
    stdout.write("{}\n");
    return;
  }
  let raw = "";
  for await (const chunk of stdin) raw += chunk;
  stdout.write(`${JSON.stringify(processRawSessionStart(raw, hostHint))}\n`);
}

const invokedDirectly = Boolean(process.argv[1]) && fs.existsSync(process.argv[1]) && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url);
if (invokedDirectly) {
  const hostHint = process.argv[2] === "antigravity" ? "antigravity" : undefined;
  await runSessionStartCli({ hostHint });
}
