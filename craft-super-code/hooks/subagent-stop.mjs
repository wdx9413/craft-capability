#!/usr/bin/env node
/**
 * subagent-stop.mjs — SubagentStop hook。
 *
 * 在编排（sc-orchestrate）运行期间，子代理结束时核对：状态为 running 的任务
 * 是否已经有真实交接文件。默认只提示 + 记账（advisory）；项目设
 * SC_SUBAGENT_STOP_STRICT=true 时才 block，要求 worker 先补交接。
 *
 * 状态目录：--workspace 参数或 env SC_ORCH_WORKSPACE，默认 <root>/.super-code/orchestration。
 * 任何错误 fail-open。
 */

import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, writeSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import process from "node:process";
import { resolveRuntimeStatePath } from "../scripts/lib/runtime-paths.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const PLUGIN_ROOT = resolve(HERE, "..");

function log(message) {
  try { writeSync(2, `[super-code subagent-stop] ${message}\n`); } catch { /* stderr 不可用 */ }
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
  if (input.hook_event_name && input.hook_event_name !== "SubagentStop") {
    emit({ continue: true });
    return;
  }
  const root = resolve(input.cwd || process.cwd());
  const workspace = resolve(
    process.env.SC_ORCH_WORKSPACE || input.workspace || resolveRuntimeStatePath(root, "orchestration"),
  );
  const state = readJson(resolve(workspace, "state.json"));
  if (!state || !state.tasks || typeof state.tasks !== "object") {
    emit({ continue: true });
    return;
  }

  const problems = [];
  for (const [id, task] of Object.entries(state.tasks)) {
    if (!task || task.status !== "running") continue;
    const handoff = typeof task.handoff === "string" ? task.handoff : "";
    if (!handoff) {
      problems.push(`任务 ${id} 仍在 running 但没有交接文件`);
    } else if (!existsSync(resolve(workspace, handoff)) && !existsSync(resolve(root, handoff))) {
      problems.push(`任务 ${id} 的交接文件不存在: ${handoff}`);
    }
  }
  if (problems.length === 0) {
    emit({ continue: true });
    return;
  }

  const detail = problems.join("；");
  log(detail);

  const ledger = resolve(PLUGIN_ROOT, "scripts", "task-ledger.mjs");
  if (existsSync(ledger)) {
    spawnSync(process.execPath, [
      ledger, "add", "--root", root, "--kind", "deferred",
      "--what", `subagent stop: ${detail}`,
      "--why", "编排任务缺交接，需 worker 补齐或 planner 裁决",
    ], { encoding: "utf8", timeout: 10000, windowsHide: true, cwd: root });
  }

  const strict = String(process.env.SC_SUBAGENT_STOP_STRICT || "").toLowerCase() === "true";
  if (strict) {
    emit({
      decision: "block",
      reason: `Super Code: ${detail}。先写交接文件（orchestrate.mjs record --handoff <path>）再结束。`,
    });
  } else {
    emit({ continue: true, reason: detail });
  }
}

main().catch((error) => {
  log(`hook 错误，fail-open：${error && error.message ? error.message : error}`);
  emit({ continue: true });
});
