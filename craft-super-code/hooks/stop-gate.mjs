#!/usr/bin/env node
/**
 * stop-gate.mjs — Unified tri-host Stop gate coordinator.
 *
 * Context advice is optional and only runs after quality checks.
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

import { productStatus } from '../scripts/lib/delivery.mjs';
import { updateBrief } from '../scripts/lib/task-brief.mjs';
import { collectSnapshot } from '../scripts/handoff.mjs';
import { hookTask, ownerFor } from '../scripts/lib/continuity.mjs';
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { recordTrace } from "craft-common-base/trace";
import { handleContextMonitor } from './context-monitor.mjs';
import { tickLoop } from "../scripts/craft-loop.mjs";
import { readTaskEvidence, evaluateDeliveryEvidence, updateDeliveryStatus, readTaskState, bumpTaskReworkCounter, clearTaskReworkCounter } from "../scripts/lib/task-state.mjs";

const DEFAULT_MAX_REWORK_ROUNDS = 3;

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
  let managed;
  if (input?.cwd || input?.workspacePaths?.length || options.root) {
    try { managed = hookTask(root, input, 'stop', env); } catch (error) { process.stderr.write('[craft] checkpoint failed: ' + error.message + '\n'); }
  }
  const maxRework = Math.max(1, Number(env.SC_MAX_REWORK_ROUNDS || DEFAULT_MAX_REWORK_ROUNDS));

  const state = readTaskState(root, { taskId: env.SC_TASK_ID, nowMs });
  const identity = { taskId: state.taskId };
  const session = ownerFor(input, env);
  let signal;
  if (session && !input.agent_id && env.SC_CONTINUITY !== 'off') {
    try {
      const brief = updateBrief({ root, session, state, env, managed, snapshot: collectSnapshot(root), save: true });
      if (brief.rollback) signal = '改动大幅减少，请核对回滚范围';
      if (brief.repeated) signal = '相同错误已连续出现，请更换排查方向';
    } catch (error) {
      process.stderr.write('[craft] brief unavailable: ' + error.message + '\n');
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
      const commandForIssue = (name) => {
        if (name === "verify") return "craft-verify.mjs";
        if (name === "coverage") return "craft-coverage.mjs";
        if (name === "review") return "craft-review.mjs";
        if (name === "scope" || name === "acceptance" || name === "requirements_source") return "craft-classify.mjs";
        return "craft-delivery.mjs";
      };
      const reason = reasons[issue.reason] || issue.reason;
      recordTrace({ plugin: "craft-super-code", cmd: "stop-gate", host, outcome: "denied",
        durationMs: performance.now() - started, repoRoot: root, metrics: { reason: issue.reason } }, { env });
      const suggestion = signal ? ` ${signal}。可先准备交接，保留未通过的检查。` : '';
      return block(`Super Code: ${reason}。请重新运行 ${commandForIssue(issue.name)}。${suggestion}`);
    }
    // A clean diff can still be waiting for manual acceptance.
    const pending = report.deliveryStatus === 'passed' && (state.task?.mode === 'manual' ||
      (state.task?.acceptanceItems?.length && !productStatus(root, state.taskId, report.fingerprint).ready));
    const status = pending ? 'pending' : report.deliveryStatus;
    updateDeliveryStatus(root, issue ? 'handed_off' : status, identity);
    if (issue) return allow();
  }
  clearTaskReworkCounter(root, identity);
  recordTrace({ plugin: "craft-super-code", cmd: "stop-gate", host, outcome: "ok", durationMs: performance.now() - started, repoRoot: root, metrics: { decision: "allow" } }, { env });
  const advice = handleContextMonitor(input, { root, host, env, state, signal, stop: true });
  return { ...allow(), ...advice };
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
