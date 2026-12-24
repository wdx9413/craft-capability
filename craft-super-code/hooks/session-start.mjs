#!/usr/bin/env node
/**
 * session-start.mjs — Lightweight tri-host `SessionStart` recovery hook.
 *
 * Checks for:
 *   1) Explicit handoff snapshot
 *   2) Active `running` `.super-code/loop/state.json`
 *   3) Pending troubleshooting drafts in `.craft/tmp/ctx-drafts.jsonl`
 *
 * Emits zero output (`{}`) when nothing needs recovery; always fails open.
 */
import { sessionWorkspace } from '../scripts/lib/rollover.mjs';
import { briefFile } from '../scripts/lib/task-brief.mjs';
import { hookTask, ownerFor } from '../scripts/lib/continuity.mjs';
import { findRuntimeFile } from "../scripts/lib/runtime-paths.mjs";
import { readTaskState, getHeadSha } from "../scripts/lib/task-state.mjs";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { recordTrace } from "craft-common-base/trace";
import { summarizeActiveWorktrees } from "../scripts/lib/git-topology.mjs";

const MAX_SUMMARY_CHARS = 900;

function readJsonSafe(filePath) {
  if (!fs.existsSync(filePath)) return null;
  try {
    return JSON.parse(fs.readFileSync(filePath, "utf8"));
  } catch {
    return null;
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
  const validRelHandoff = selected && /^\.tmp\/craft\/super-code-handoff\/[a-f0-9]{24}\/[a-f0-9-]{36}\.md$/u.test(selected);
  const validDataHandoff = selected && /[/\\]handoff[/\\][a-f0-9]{24}[/\\][a-f0-9-]{36}\.md$/u.test(selected);
  const selectedFile = validRelHandoff ? path.join(root, selected) : (validDataHandoff ? selected : null);
  if (selectedFile && fs.existsSync(selectedFile)) {
    lines.push(`Handoff active: read ${selected} before restarting work.`);
  }
  const loopState = readJsonSafe(path.join(root, ".super-code", "loop", "state.json"));
  if (loopState && loopState.status === "running") {
    const pending = Array.isArray(loopState.features)
      ? loopState.features.filter((f) => !f.done).map((f) => f.id)
      : [];
    const pendingInfo = pending.length > 0 ? ` pending=[${pending.join(",")}]` : "";
    lines.push(`Loop running: iter=${loopState.iteration}/${loopState.maxIterations}${pendingInfo} (run craft-loop status).`);
  }

  const draftsPath = findRuntimeFile(root, "ctx-drafts.jsonl");
  if (fs.existsSync(draftsPath)) {
    const count = fs.readFileSync(draftsPath, "utf8").split(/\r?\n/u).filter((l) => l.trim()).length;
    if (count > 0) {
      lines.push(`Context drafts: ${count} recovered failure(s) pending (run craft-ctx maintain to review/upsert).`);
    }
  }

  if (hasExtraWorktreesOrTasks(root)) {
    try {
      const wtSummary = summarizeActiveWorktrees(root);
      if (wtSummary) lines.push(wtSummary);
    } catch {
      // fail open if git is unavailable
    }
  }

  return lines.length > 0 ? lines.join("\n").slice(0, MAX_SUMMARY_CHARS) : "";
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
  catch (error) { warning = "Continuity: "+error.message+"\n"; }
  let summary = warning + buildRecoverySummary(root, nowMs);
  const session = ownerFor(payload);
  if (session && ['compact', 'resume'].includes(payload.source) && process.env.SC_CONTINUITY !== 'off') {
    const state = readTaskState(root, { taskId: process.env.SC_TASK_ID });
    const file = briefFile(root, state, session, process.env);
    if (fs.existsSync(file)) {
      summary = warning + '读取当前任务的本地交接记录 ' + file +
        ' 中的 content。以当前磁盘、git diff 和用户授权为准，重新核对验证结果。';
    }
  }

  if (session && !payload.agent_id && process.env.SC_CONTINUITY !== 'off' &&
      /^[a-zA-Z0-9_.:-]{1,128}$/u.test(session) && payload.source !== 'resume') {
    summary += '\nCraft 当前会话 ID（仅供本地交接） ' + session;
  }
  recordTrace({
    plugin: "craft-super-code",
    cmd: "session-start",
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
