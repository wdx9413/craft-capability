#!/usr/bin/env node
/**
 * session-start.mjs — Lightweight tri-host `SessionStart` recovery hook.
 *
 * Checks for:
 *   1) Fresh (<24h) active `.super-code/handoff-index.json`
 *   2) Active `running` `.super-code/loop/state.json`
 *   3) Pending troubleshooting drafts in `.craft/tmp/ctx-drafts.jsonl`
 *
 * Emits zero output (`{}`) when nothing needs recovery; always fails open.
 */
import {hookTask} from "../scripts/lib/continuity.mjs";
import { readTaskState, getHeadSha } from "../scripts/lib/task-state.mjs";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { recordTrace } from "craft-common-base/trace";
import { summarizeActiveWorktrees } from "../scripts/lib/git-topology.mjs";

const FRESHNESS_MS = 24 * 60 * 60 * 1000;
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

export function buildRecoverySummary(root, nowMs = Date.now()) {
  const lines = [];
  const state = readTaskState(root,{taskId:process.env.SC_TASK_ID,nowMs});
  if (state.taskId && state.task) {
    const changed = state.task.baseSha && state.task.baseSha !== getHeadSha(root);
    lines.push(`Task ${state.taskId}, plan v${state.task.planVersion}, delivery ${state.task.deliveryStatus}. ${state.effectiveApproved ? "Plan approved." : "Recheck plan approval."}${changed ? " HEAD changed, recheck evidence." : ""}`);
  }

  const handoffIdx = readJsonSafe(path.join(root, ".super-code", "handoff-index.json"));
  if (handoffIdx && handoffIdx.status === "active" && typeof handoffIdx.path === "string") {
    const absHandoff = path.resolve(root, handoffIdx.path);
    const ts = Date.parse(String(handoffIdx.generated_at));
    if (absHandoff.startsWith(path.resolve(root) + path.sep) && !state.stale && fs.existsSync(absHandoff) && Number.isFinite(ts) && nowMs - ts >= 0 && nowMs - ts <= FRESHNESS_MS) {
      lines.push(`Handoff active: read ${handoffIdx.path} before restarting work.`);
    }
  }

  const loopState = readJsonSafe(path.join(root, ".super-code", "loop", "state.json"));
  if (loopState && loopState.status === "running") {
    const pending = Array.isArray(loopState.features)
      ? loopState.features.filter((f) => !f.done).map((f) => f.id)
      : [];
    const pendingInfo = pending.length > 0 ? ` pending=[${pending.join(",")}]` : "";
    lines.push(`Loop running: iter=${loopState.iteration}/${loopState.maxIterations}${pendingInfo} (run craft-loop status).`);
  }

  const draftsPath = path.join(root, ".craft", "tmp", "ctx-drafts.jsonl");
  if (fs.existsSync(draftsPath)) {
    const count = fs.readFileSync(draftsPath, "utf8").split(/\r?\n/u).filter((l) => l.trim()).length;
    if (count > 0) {
      lines.push(`Context drafts: ${count} recovered failure(s) pending (run craft-ctx maintain to review/upsert).`);
    }
  }

  try {
    const wtSummary = summarizeActiveWorktrees(root);
    if (wtSummary) lines.push(wtSummary);
  } catch {
    // fail open if git is unavailable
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
  try { hookTask(root,payload,"open"); }
  catch (error) { warning = "Continuity: "+error.message+"\n"; }
  const summary = warning + buildRecoverySummary(root, nowMs);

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

const invokedDirectly = fs.existsSync(process.argv[1]) && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url);
if (invokedDirectly) {
  const hostHint = process.argv[2] === "antigravity" ? "antigravity" : undefined;
  await runSessionStartCli({ hostHint });
}
