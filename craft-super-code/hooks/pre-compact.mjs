#!/usr/bin/env node
/**
 * pre-compact.mjs — PreCompact hook。
 *
 * 在上下文即将被压缩【之前】就把交接清单落盘，而不是压缩之后才提醒。
 * 压缩意味着上下文已满，这是最可靠的触发信号（不依赖宿主是否暴露用量）。
 * 已有 active 且新鲜的交接时不重复生成。任何错误 fail-open，不阻断压缩。
 */

import {hookTask} from "../scripts/lib/continuity.mjs";
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, writeSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import process from "node:process";

const HERE = dirname(fileURLToPath(import.meta.url));
const PLUGIN_ROOT = resolve(HERE, "..");

function log(message) {
  try { writeSync(2, `[super-code pre-compact] ${message}\n`); } catch { /* stderr 不可用 */ }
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

/** 已有 active 且 24h 内新鲜的交接时返回 true。 */
function hasFreshHandoff(root) {
  try {
    const indexPath = resolve(root, ".super-code", "handoff-index.json");
    if (!existsSync(indexPath)) return false;
    const index = JSON.parse(readFileSync(indexPath, "utf8"));
    if (!index || index.status !== "active" || !index.path) return false;
    if (!existsSync(resolve(root, index.path))) return false;
    const generated = Date.parse(index.generated_at || "");
    return Number.isFinite(generated) && Date.now() - generated < 24 * 60 * 60 * 1000;
  } catch {
    return false;
  }
}

async function main() {
  const input = await readInput(process.argv);
  const root = resolve(input.cwd || process.cwd());
  try { hookTask(root,input,"compact"); }
  catch (error) { log("Checkpoint failed: "+error.message); }
  if (hasFreshHandoff(root)) {
    log(`${root}: 已有新鲜交接，跳过`);
    emit({ continue: true });
    return;
  }
  const script = resolve(PLUGIN_ROOT, "scripts", "handoff.mjs");
  if (!existsSync(script)) {
    emit({ continue: true });
    return;
  }
  const result = spawnSync(process.execPath, [script, "generate", "--root", root, "--reason", "compact", "--json"], {
    encoding: "utf8",
    timeout: 10000,
    windowsHide: true,
    cwd: root,
  });
  if (result.status === 0) {
    log(`已生成交接清单（压缩前）`);
    emit({
      continue: true,
      systemMessage:
        "Super Code: 压缩前已生成交接清单 .scratch/super-code-handoff/handoff.md。压缩后先读它再继续，不要从零重做。",
    });
  } else {
    log(`生成交接失败（fail-open）：${(result.stderr || "").slice(0, 200)}`);
    emit({ continue: true });
  }
}

main().catch((error) => {
  log(`hook 错误，fail-open：${error && error.message ? error.message : error}`);
  emit({ continue: true });
});
