#!/usr/bin/env node
/**
 * session-end.mjs — SessionEnd hook。
 *
 * 会话结束时往任务账本记一行收尾摘要（结束原因、是否仍有活动交接、是否有未闭环重修），
 * 让下一次会话/复盘能看到上一段工作是怎么结束的。
 *
 * 刻意【不】清理活动交接清单：它是新会话续作的输入。
 * 任何错误 fail-open。
 */

import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, writeSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import process from "node:process";
import { findRuntimeStateFile } from "../scripts/lib/runtime-paths.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const PLUGIN_ROOT = resolve(HERE, "..");

function log(message) {
  try { writeSync(2, `[super-code session-end] ${message}\n`); } catch { /* stderr 不可用 */ }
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

function readJson(file) {
  try { return JSON.parse(readFileSync(file, "utf8")); } catch { return null; }
}

async function main() {
  const input = await readInput(process.argv);
  if (input.hook_event_name && input.hook_event_name !== "SessionEnd") {
    emit({ continue: true });
    return;
  }
  const root = resolve(input.cwd || process.cwd());
  const reason = String(input.reason || input.source || "unknown");

  const index = readJson(findRuntimeStateFile(root, ["handoff-index.json"], [".super-code", "handoff-index.json"]));
  const handoffActive = Boolean(index && index.status === "active");
  const rework = readJson(findRuntimeStateFile(root, ["rework", "state.json"], [".super-code", "rework", "state.json"]));
  const reworkActive = Boolean(rework && rework.status && rework.status !== "resolved");

  const ledger = resolve(PLUGIN_ROOT, "scripts", "task-ledger.mjs");
  if (existsSync(ledger)) {
    const summary = [
      `session end (${reason})`,
      handoffActive ? "活动交接保留供续作" : "无活动交接",
      reworkActive ? `未闭环重修: ${rework.gate || "unknown"}` : "无未闭环重修",
    ].join("; ");
    const result = spawnSync(process.execPath, [
      ledger, "add", "--root", root, "--kind", "decision",
      "--what", summary,
      "--why", "SessionEnd 收尾摘要",
    ], { encoding: "utf8", timeout: 10000, windowsHide: true, cwd: root });
    if (result.status !== 0) log(`账本写入失败：${(result.stderr || "").slice(0, 200)}`);
  } else {
    log("未找到 scripts/task-ledger.mjs，跳过记录");
  }
  emit({ continue: true });
}

main().catch((error) => {
  log(`hook 错误，fail-open：${error && error.message ? error.message : error}`);
  emit({ continue: true });
});
