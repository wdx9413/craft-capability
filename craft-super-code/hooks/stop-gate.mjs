#!/usr/bin/env node
/**
 * stop-gate.mjs — Unified tri-host Stop gate coordinator.
 *
 * Enforces three deterministic guardrails before an agent ends a turn:
 *   1) Context threshold guard: monitors transcript usage (Antigravity `transcriptPath`
 *      byte ratio or Claude/Codex `transcript_path` token usage) and forces
 *      `craft-handoff rollover` before context compaction dilutes attention.
 *   2) Bounded loop continuation: ticks `.super-code/loop/state.json` while `running`.
 *   3) Acceptance meter & rework interception: when an approved task has source edits,
 *      blocks completion if `verify-last.json` is missing/failed (except 3-strike
 *      circuit breaker) or `coverage-last.json` failed (<100% diff line/branch coverage).
 *
 * Anti-infinite-loop guarantees:
 *   - Non-normal Antigravity terminations (`USER_CANCELED`, `ERROR`, `MAX_*`) always pass.
 *   - Caps consecutive automated rework interceptions at `MAX_REWORK_ROUNDS` (default 3).
 *   - Escape hatch: `SC_STOP_GATE=off`. Always fails open on unexpected errors.
 */

import {hookTask} from "../scripts/lib/continuity.mjs";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { recordTrace } from "craft-common-base/trace";
import { hasFreshHandoff } from "../scripts/handoff.mjs";
import { tickLoop } from "../scripts/craft-loop.mjs";
import { readTaskEvidence, evaluateDeliveryEvidence, updateDeliveryStatus, readTaskState, bumpTaskReworkCounter, clearTaskReworkCounter } from "../scripts/lib/task-state.mjs";

const DEFAULT_THRESHOLD = 0.75;
const DEFAULT_CONTEXT_WINDOW = 200_000;
const DEFAULT_TRANSCRIPT_MAX_BYTES = 1_200_000;
const DEFAULT_MAX_REWORK_ROUNDS = 3;
const TAIL_BYTES = 256 * 1024;

function toRatio(value) {
  const num = Number(value);
  if (!Number.isFinite(num) || num < 0) return null;
  if (num <= 1) return num;
  if (num <= 100) return num / 100;
  return null;
}

export function estimateContextUsage(input, env = process.env) {
  if (input?.context_usage_pct !== undefined) {
    const ratio = toRatio(input.context_usage_pct);
    if (ratio !== null) return { ratio, source: "payload.context_usage_pct" };
  }
  const transcriptPath = input?.transcriptPath || input?.transcript_path;
  if (typeof transcriptPath === "string" && fs.existsSync(transcriptPath)) {
    const stat = fs.statSync(transcriptPath);
    const fd = fs.openSync(transcriptPath, "r");
    try {
      const len = Math.min(stat.size, TAIL_BYTES);
      const buf = Buffer.alloc(len);
      fs.readSync(fd, buf, 0, len, stat.size - len);
      const lines = buf.toString("utf8").split(/\r?\n/u);
      for (let i = lines.length - 1; i >= 0; i -= 1) {
        const line = lines[i].trim();
        if (!line) continue;
        try {
          const parsed = JSON.parse(line);
          const usage = parsed?.message?.usage;
          const codexInfo = parsed?.payload?.type === "token_count" ? parsed?.payload?.info : null;
          let tokens = 0;
          let windowSize = Number(env.SC_CONTEXT_WINDOW || DEFAULT_CONTEXT_WINDOW);
          if (usage && typeof usage === "object") {
            tokens = Number(usage.input_tokens || 0)
              + Number(usage.cache_creation_input_tokens || 0)
              + Number(usage.cache_read_input_tokens || 0)
              + Number(usage.output_tokens || 0);
          } else if (codexInfo?.last_token_usage) {
            tokens = Number(codexInfo.last_token_usage.total_tokens || 0);
            if (codexInfo.model_context_window > 0) windowSize = Number(codexInfo.model_context_window);
          } else {
            tokens = Number(parsed?.input_tokens || 0)
              + Number(parsed?.cache_read_tokens || 0)
              + Number(parsed?.output_tokens || 0);
          }
          if (tokens > 0 && windowSize > 0) return { ratio: tokens / windowSize, source: "transcript.usage" };
        } catch {
          // ignore partial tail line
        }
      }
    } finally {
      fs.closeSync(fd);
    }
    const maxBytes = Number(env.SC_TRANSCRIPT_MAX_BYTES || DEFAULT_TRANSCRIPT_MAX_BYTES);
    if (stat.size > 0 && maxBytes > 0) {
      return { ratio: stat.size / maxBytes, source: "transcript.bytes" };
    }
  }
  return null;
}

export function decideStopGate(input, options = {}) {
  const env = options.env || process.env;
  const nowMs = options.nowMs ?? Date.now();
  const isAntigravity = options.host === "antigravity" || input?.hookEventName === "Stop" || typeof input?.terminationReason === "string";
  const allow = () => (isAntigravity ? {} : { continue: true });
  const block = (reason) => (isAntigravity ? { decision: "continue", reason } : { decision: "block", stopReason: reason, reason });

  if (String(env.SC_STOP_GATE || "").trim().toLowerCase() === "off") return allow();
  if (isAntigravity && input?.terminationReason && input.terminationReason !== "NO_TOOL_CALL") return allow();

  const started = performance.now();
  const root = path.resolve(input?.cwd || options.root || (Array.isArray(input?.workspacePaths) ? input.workspacePaths[0] : "") || process.cwd());
  const host = isAntigravity ? "antigravity" : options.host;
  if (input?.cwd || input?.workspacePaths?.length || options.root) {
    try { hookTask(root,input,"stop",env); }
    catch (error) { process.stderr.write("[craft] checkpoint failed: "+error.message+"\n"); }
  }
  const maxRework = Math.max(1, Number(env.SC_MAX_REWORK_ROUNDS || DEFAULT_MAX_REWORK_ROUNDS));

  const state = readTaskState(root, { taskId: env.SC_TASK_ID, nowMs });
  const identity = { taskId: state.taskId };
  // 1) Context threshold guard -> trigger handoff rollover before compaction dilutes attention.
  const threshold = toRatio(env.SC_CONTEXT_THRESHOLD) ?? DEFAULT_THRESHOLD;
  const usage = estimateContextUsage(input, env);
  if (usage && usage.ratio >= threshold && !hasFreshHandoff(root, nowMs)) {
    const pct = Math.round(usage.ratio * 100);
    if (bumpTaskReworkCounter(root, "context_threshold", 2, identity)) {
      const reason = `Super Code stop-gate: 上下文水位已达 ${pct}%（阈值 ${Math.round(threshold * 100)}%，来源 ${usage.source}）。请立即运行 craft-handoff.mjs rollover --root . --reason context-threshold 生成交接清单并在同工作区开启新会话继续，避免上下文压缩稀释。`;
      recordTrace({ plugin: "craft-super-code", cmd: "stop-gate", host, outcome: "denied", durationMs: performance.now() - started, repoRoot: root, metrics: { reason: "context_threshold", usage_pct: pct } }, { env });
      return block(reason);
    }
  }

  // 2) Active bounded loop -> advance tick and continue.
  const loopTick = tickLoop(root);
  if (loopTick.action === "continue") {
    const reason = `Super Code stop-gate: 有界循环迭代 ${loopTick.state.iteration}/${loopTick.state.maxIterations} 进行中（goal: ${loopTick.state.prompt}）。请继续推进未完成项，完成后运行 craft-loop.mjs done。`;
    recordTrace({ plugin: "craft-super-code", cmd: "stop-gate", host, outcome: "denied", durationMs: performance.now() - started, repoRoot: root, metrics: { reason: "loop_continue", iteration: loopTick.state.iteration } }, { env });
    return block(reason);
  }

  if (!state.exists && !env.SC_TASK_ID && (input?.cwd || options.root || input?.workspacePaths?.length)) {
    const last = readTaskEvidence(root, "verify");
    if (last?.ok === false && !last.taskId && last.exitCode !== 3) {
      const report = evaluateDeliveryEvidence(root, { env, nowMs });
      if (report.fileClasses.executableFiles.length && bumpTaskReworkCounter(root, "unfixed_verify_softstart", maxRework, identity)) {
        return block("Super Code: 源码有改动且最近一次验证失败，即使未开启 task-gate 也请修复后重跑 craft-verify。");
      }
    }
  }
  if (state.effectiveApproved && (input?.cwd || options.root || input?.workspacePaths?.length || state.source === "task")) {
    const report = evaluateDeliveryEvidence(root, { ...identity, env, nowMs });
    const issue = report.blockingCheck;
    if (issue && !report.breakerTripped && bumpTaskReworkCounter(root, issue.name, maxRework, identity)) {
      const reasons = {
        missing_verify: "尚未执行 craft-verify", verify_failed: "最近一次验证失败",
        coverage_below_threshold: "增量覆盖率量具未达标", missing_coverage: "缺少增量覆盖率",
        missing_review: "尚未对当前增量改动执行子代理 Code Review",
        review_findings: "FINDINGS", stale_diff_hash: "有新改动，需重新验证",
      };
      const reason = reasons[issue.reason] || issue.reason;
      recordTrace({ plugin: "craft-super-code", cmd: "stop-gate", host, outcome: "denied",
        durationMs: performance.now() - started, repoRoot: root, metrics: { reason: issue.reason } }, { env });
      return block(`Super Code: ${reason}。请重新运行 craft-${issue.name}.mjs。`);
    }
    updateDeliveryStatus(root, issue ? "handed_off" : report.deliveryStatus, identity);
    if (issue) return allow();
  }
  clearTaskReworkCounter(root, identity);
  recordTrace({ plugin: "craft-super-code", cmd: "stop-gate", host, outcome: "ok", durationMs: performance.now() - started, repoRoot: root, metrics: { decision: "allow" } }, { env });
  return allow();
}

export function processRawStopGate(raw, options = {}) {
  try {
    if (!raw.trim()) return options.host === "antigravity" ? {} : { continue: true };
    const payload = JSON.parse(raw);
    return decideStopGate(payload, options);
  } catch {
    return options.host === "antigravity" ? {} : { continue: true };
  }
}

export async function runStopGateCli({ stdin = process.stdin, stdout = process.stdout, host } = {}) {
  if (stdin.isTTY) {
    stdout.write(`${JSON.stringify(host === "antigravity" ? {} : { continue: true })}\n`);
    return;
  }
  let raw = "";
  for await (const chunk of stdin) raw += chunk;
  stdout.write(`${JSON.stringify(processRawStopGate(raw, { host }))}\n`);
}

const invokedDirectly =
  Boolean(process.argv[1])
  && fs.existsSync(process.argv[1])
  && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)
  && path.basename(process.argv[1]) === "stop-gate.mjs";
if (invokedDirectly) {
  const hostIdx = process.argv.indexOf("--host");
  const host = hostIdx >= 0 ? process.argv[hostIdx + 1] : undefined;
  await runStopGateCli({ host });
}
