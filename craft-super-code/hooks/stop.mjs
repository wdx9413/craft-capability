#!/usr/bin/env node
/**
 * stop.mjs — Stop 事件单一协调器。
 *
 * 背景：loop.mjs 与 quality-gate.mjs 都可能在 Stop 时返回 decision:"block"，
 * 两个不同原因同时出现会让宿主与用户无法判断该按哪条指令行动，而且 loop
 * 的 tick 会先推进状态机。本协调器按优先级只输出一个 block：
 *   1) loop.mjs（有界循环正在推进时优先，它已 tick 图状态）
 *   2) quality-gate.mjs（质量门失败时要求重修）
 * 两段的 reason 都保留：主指令来自优先者，另一条作为「另需处理」补充。
 *
 * 两个脚本都是 fail-open；本协调器 likewise 永不因为脚本异常卡死会话。
 * stdout 只输出一个 JSON 决策；日志写 stderr。
 */

import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, writeSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import process from "node:process";

const HERE = dirname(fileURLToPath(import.meta.url));
const LOOP_TIMEOUT_MS = 15_000;
const QUALITY_TIMEOUT_MS = 125_000;

function log(message) {
  try { writeSync(2, `[super-code stop] ${message}\n`); } catch { /* stderr 不可用 */ }
}

function emit(payload) {
  try { writeSync(1, `${JSON.stringify(payload)}\n`); } catch { /* stdout 关闭 */ }
}

async function readInput(argv) {
  const arg = (argv[2] || "").trim();
  if (arg) {
    try {
      if (arg.startsWith("{")) return JSON.parse(arg);
      if (existsSync(arg)) return JSON.parse(readFileSync(arg, "utf8"));
    } catch { /* 回退 stdin */ }
  }
  if (process.stdin.isTTY) return {};
  let data = "";
  for await (const chunk of process.stdin) data += chunk;
  try { return JSON.parse(data.trim() || "{}"); } catch { return {}; }
}

/** 运行一个 hook 脚本并返回其 JSON 决策；任何异常返回 continue。 */
function runHook(script, payload, timeoutMs = LOOP_TIMEOUT_MS) {
  if (!existsSync(script)) return { continue: true, reason: `hook 不存在: ${script}` };
  try {
    const result = spawnSync(process.execPath, [script], {
      input: JSON.stringify(payload),
      encoding: "utf8",
      timeout: timeoutMs,
      maxBuffer: 8 * 1024 * 1024,
      windowsHide: true,
    });
    if (result.error) return { continue: true, reason: `hook 执行出错: ${result.error.message}` };
    const raw = (result.stdout || "").trim();
    return raw ? JSON.parse(raw) : { continue: true };
  } catch (error) {
    return { continue: true, reason: `hook 解析失败: ${error && error.message ? error.message : error}` };
  }
}

/** 是否为阻断决策（兼容两种 hook 的形状）。 */
function isBlock(decision) {
  if (!decision || typeof decision !== "object") return false;
  return decision.decision === "block" || decision.hookSpecificOutput?.permissionDecision === "deny";
}

function blockReason(decision) {
  if (!decision || typeof decision !== "object") return "";
  return String(decision.stopReason || decision.reason || decision.hookSpecificOutput?.permissionDecisionReason || "");
}

async function main() {
  const input = await readInput(process.argv);
  if (input.hook_event_name && input.hook_event_name !== "Stop") {
    emit({ continue: true });
    return;
  }

  // 可由测试注入假脚本（SC_STOP_LOOP_SCRIPT / SC_STOP_QUALITY_SCRIPT）。
  const loopScript = process.env.SC_STOP_LOOP_SCRIPT || resolve(HERE, "loop.mjs");
  const qualityScript = process.env.SC_STOP_QUALITY_SCRIPT || resolve(HERE, "quality-gate.mjs");
  // 顺序执行：loop 先 tick 图状态，quality 只读取质量报告。
  const loopDecision = runHook(loopScript, input, LOOP_TIMEOUT_MS);
  const qualityDecision = runHook(qualityScript, input, QUALITY_TIMEOUT_MS);

  const primary = isBlock(loopDecision) ? loopDecision : isBlock(qualityDecision) ? qualityDecision : null;
  if (!primary) {
    const systemMessage = [loopDecision.systemMessage, qualityDecision.systemMessage].filter(Boolean).join("\n");
    emit(systemMessage ? { continue: true, systemMessage } : { continue: true });
    return;
  }

  const primaryLabel = primary === loopDecision ? "sc-loop 迭代" : "质量门";
  const primaryReason = blockReason(primary);
  const other = primary === loopDecision ? qualityDecision : loopDecision;
  const otherReason = isBlock(other) ? blockReason(other) : "";
  const reason = `[Stop 协调器：${primaryLabel}]\n${primaryReason}` +
    (otherReason ? `\n\n另需处理（${primary === loopDecision ? "质量门" : "sc-loop 迭代"}）：\n${otherReason}` : "");

  log(`输出单一 block（主：${primaryLabel}）`);
  emit({ decision: "block", reason });
}

await main();
