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

import { contradiction } from '../scripts/lib/handoff-check.mjs';
import { productStatus } from '../scripts/lib/delivery.mjs';
import { briefFile, updateBrief } from '../scripts/lib/task-brief.mjs';
import { collectSnapshot } from '../scripts/handoff.mjs';
import { hookTask, ownerFor } from '../scripts/lib/continuity.mjs';
import { findRuntimeFile } from '../scripts/lib/runtime-paths.mjs';
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { recordTrace } from "craft-common-base/trace";
import { handleContextMonitor } from './context-monitor.mjs';
import { readLoopState, tickLoop } from "../scripts/craft-loop.mjs";
import { decideQualityGate } from "./quality-gate.mjs";
import { wrapUntrustedBlock, wrapUntrustedDocument } from "../../shared/untrusted.mjs";
import { readTaskEvidence, evaluateDeliveryEvidence, updateDeliveryStatus, readTaskState, bumpTaskReworkCounter, clearTaskReworkCounter } from "../scripts/lib/task-state.mjs";

import { repairPause } from '../scripts/lib/repair-budget.mjs';

const DEFAULT_MAX_REWORK_ROUNDS = 2;

export function decideStopGate(input, options = {}) {
  const env = options.env || process.env;
  const nowMs = options.nowMs ?? Date.now();
  const isAntigravity = options.host === "antigravity" || input?.hookEventName === "Stop" || typeof input?.terminationReason === "string";
  const allow = () => (isAntigravity ? {} : { continue: true });
  const block = (reason) => (isAntigravity ? { decision: "continue", reason } : { decision: "block", reason });

  if (String(env.SC_STOP_GATE || "").trim().toLowerCase() === "off") return allow();
  if (isAntigravity && input?.terminationReason && input.terminationReason !== "NO_TOOL_CALL") return allow();

  const started = performance.now();
  const root = path.resolve(input?.cwd || options.root || (Array.isArray(input?.workspacePaths) ? input.workspacePaths[0] : "") || process.cwd());
  const host = isAntigravity ? "antigravity" : options.host;
  const maxRework = Math.max(1, Number(env.SC_MAX_REWORK_ROUNDS || DEFAULT_MAX_REWORK_ROUNDS));

  const state = readTaskState(root, { taskId: env.SC_TASK_ID, nowMs });
  const identity = { taskId: state.taskId };
  const session = ownerFor(input, env);
  const hasLoopFile = Boolean(readLoopState(root));
  const hasVerifyFile = fs.existsSync(findRuntimeFile(root, "verify-last.json"));
  const hasBreakerFile = fs.existsSync(findRuntimeFile(root, "circuit-breaker.json")) || fs.existsSync(findRuntimeFile(root, "verify-strikes.json"));
  const hasExistingBrief = Boolean(session && env.SC_CONTINUITY !== 'off' && fs.existsSync(briefFile(root, state, session, env)));
  const activeWorkflow = Boolean(state.exists || env.SC_TASK_ID || hasLoopFile || hasVerifyFile || hasBreakerFile || hasExistingBrief);

  const snapshot = (input?.cwd || input?.workspacePaths?.length || options.root) ? collectSnapshot(root) : null;
  const hasDirty = Boolean(snapshot && snapshot.uncommitted !== '(clean)' && snapshot.uncommitted !== 'unavailable');
  const shouldTrack = activeWorkflow || hasDirty;

  let managed;
  if (shouldTrack && (input?.cwd || input?.workspacePaths?.length || options.root)) {
    try { managed = hookTask(root, input, 'stop', env, [], host); } catch (error) { process.stderr.write('[craft] checkpoint failed: ' + error.message + '\n'); }
  }
  let signal;
  if (shouldTrack && session && !input.agent_id && env.SC_CONTINUITY !== 'off') {
    try {
      const brief = updateBrief({ root, session, state, env, managed, snapshot: snapshot || collectSnapshot(root), save: true });
      if (brief.rollback) signal = '改动大幅减少，请核对回滚范围';
      if (brief.repeated) signal = '相同错误已连续出现，请更换排查方向';
    } catch (error) {
      process.stderr.write('[craft] brief unavailable: ' + error.message + '\n');
    }
  }
  // A budget stop ends automatic retries, never the outstanding acceptance check.
  const paused = state.effectiveApproved && repairPause(state.task, env);
  if (paused) {
    updateDeliveryStatus(root, 'handed_off', identity);
    return isAntigravity ? { reason:paused.text } : { ...allow(), systemMessage:paused.text };
  }
  const artifactWarning = contradiction(input?.last_assistant_message ?? input?.lastAssistantMessage)
    ? '交付内容可能与目标清单或数量冲突。核对原始清单并直接修正命令，无法核实时移除可执行内容并说明缺口。'
    : undefined;
  const warn = () => isAntigravity ? { reason:artifactWarning } : { ...allow(), systemMessage:artifactWarning };
  // 2) Active bounded loop -> advance tick and continue.
  const loopTick = tickLoop(root);
  if (loopTick.action === "continue") {
    const goalData = wrapUntrustedBlock("loop goal", loopTick.state.prompt, { source: "loop-state" }, 1200);
    const reason = `Super Code stop-gate: 有界循环迭代 ${loopTick.state.iteration}/${loopTick.state.maxIterations} 进行中。\n${wrapUntrustedDocument([goalData])}\n请继续推进未完成项，完成后运行 craft-loop.mjs done --evidence ... 或 --verify-cmd ...。`;
    recordTrace({ plugin: "craft-super-code", cmd: "stop-gate", sessionId: input?.session_id || input?.sessionId || input?.conversationId, host, outcome: "denied", durationMs: performance.now() - started, repoRoot: root, metrics: { reason: "loop_continue", iteration: loopTick.state.iteration } }, { env });
    return block(reason);
  }

  // Leave time for the host's 15 s Stop hook deadline. Other events cannot trigger shell execution.
  const quality = (input?.hook_event_name || input?.hookEventName) === "Stop"
    ? decideQualityGate(root, env, 10000) : null;
  if (quality?.decision === "block") return block(quality.reason);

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
      const autoFixAction = (name, reasonKey) => {
        if (name === "verify") return "无需询问用户，请立即修复报错（如有）并运行 craft-verify.mjs --anti-gaming 验证";
        if (name === "coverage") return "无需询问用户，请补充未覆盖行/分支单测、重跑测试并运行 craft-coverage.mjs 校验";
        if (name === "review") {
          return reasonKey === "review_findings"
            ? "无需询问用户，请先修复高优 FINDINGS、重跑验证并刷新评审回执"
            : "无需询问用户，请启动 1 次独立只读子代理（craft-code-review）审查增量 diff 并用 craft-review.mjs 记录回执";
        }
        if (name === "scope" || name === "acceptance" || name === "requirements_source") return "请运行 craft-classify.mjs 对齐范围或验收项";
        return "请运行 craft-delivery.mjs 推进当前交付阶段";
      };
      const reason = reasons[issue.reason] || issue.reason;
      recordTrace({ plugin: "craft-super-code", cmd: "stop-gate", sessionId: input?.session_id || input?.sessionId || input?.conversationId, host, outcome: "denied",
        durationMs: performance.now() - started, repoRoot: root, metrics: { reason: issue.reason } }, { env });
      const suggestion = signal ? ` ${signal}。可先准备交接，保留未通过的检查。` : '';
      return block(`Super Code [AUTO-FIX]: ${reason}。${autoFixAction(issue.name, issue.reason)}。${suggestion}`);
    }
    // A clean diff can still be waiting for manual acceptance.
    const pending = report.deliveryStatus === 'passed' && (state.task?.mode === 'manual' ||
      (state.task?.acceptanceItems?.length && !productStatus(root, state.taskId, report.fingerprint).ready));
    const status = pending ? 'pending' : report.deliveryStatus;
    updateDeliveryStatus(root, issue ? 'handed_off' : status, identity);
    if (issue) return artifactWarning ? warn() : allow();
  }
  // Only one rework key can consume the budget per turn.
  if (artifactWarning) {
    const active = input.stop_hook_active ?? input.stopHookActive;
    if (active !== true && (state.exists ? bumpTaskReworkCounter(root,'artifact',maxRework,identity) : active === false)) {
      return block(artifactWarning);
    }
    return warn();
  }
  clearTaskReworkCounter(root, identity);
  recordTrace({ plugin: "craft-super-code", cmd: "stop-gate", sessionId: input?.session_id || input?.sessionId || input?.conversationId, host, outcome: "ok", durationMs: performance.now() - started, repoRoot: root, metrics: { decision: "allow" } }, { env });
  const advice = handleContextMonitor(input, { root, host, env, state, signal, stop: true });
  if (quality?.systemMessage) {
    const message = [quality?.systemMessage, advice?.systemMessage].filter(Boolean).join("\n");
    return isAntigravity ? { reason: message } : { ...allow(), ...advice, systemMessage: message };
  }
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
