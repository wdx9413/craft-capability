#!/usr/bin/env node
/**
 * ddl-post.mjs — PostToolUse hook（Write|Edit|MultiEdit）。
 *
 * 写完 .sql 文件后立刻跑 DDL 规范扫描，把违规作为 additionalContext 反馈给
 * agent。PostToolUse 不能阻断写入，所以这里只提示、不拦截；真正的硬拦截在
 * pre-commit hook（install-quality-ci 生成）与交付门。
 *
 * 非 .sql 写入、扫描器缺失、任何错误都 fail-open。
 */

import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, writeSync } from "node:fs";
import { dirname, extname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import process from "node:process";

const HERE = dirname(fileURLToPath(import.meta.url));
const PLUGIN_ROOT = resolve(HERE, "..");

function log(message) {
  try { writeSync(2, `[super-code ddl-post] ${message}\n`); } catch { /* stderr 不可用 */ }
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

async function main() {
  const input = await readInput(process.argv);
  if (input.hook_event_name && input.hook_event_name !== "PostToolUse") {
    emit({ continue: true });
    return;
  }
  const toolInput = input.tool_input || {};
  const filePath = toolInput.file_path || toolInput.path || "";
  if (!filePath || extname(filePath).toLowerCase() !== ".sql") {
    emit({ continue: true });
    return;
  }
  const checker = resolve(PLUGIN_ROOT, "scripts", "ddl-check.mjs");
  if (!existsSync(checker)) {
    log("未找到 scripts/ddl-check.mjs（单独拷走 hook 时需同时带该脚本），本次不扫描");
    emit({ continue: true });
    return;
  }
  const root = resolve(input.cwd || process.cwd());
  const result = spawnSync(process.execPath, [checker, "--root", root, "--files", filePath, "--json"], {
    encoding: "utf8",
    timeout: 10000,
    windowsHide: true,
    cwd: root,
  });
  if (result.status === 0) {
    emit({ continue: true });
    return;
  }
  let summary = (result.stdout || "").trim();
  try {
    const report = JSON.parse(summary);
    const items = (report.violations || []).slice(0, 8)
      .map((v) => `- ${v.file}:${v.line ?? 0} [${v.severity}] ${v.rule}: ${v.message}`);
    summary = items.join("\n");
  } catch { /* 原文输出 */ }
  emit({
    hookSpecificOutput: {
      hookEventName: "PostToolUse",
      additionalContext:
        `Super Code DDL 规范扫描发现问题（${filePath}）：\n${summary.slice(0, 1500)}\n` +
        "提交前会被 pre-commit 硬拦截，请先修复。规则见 references/skill-tools.md「DDL / 数据库规范」。",
    },
  });
}

main().catch((error) => {
  log(`hook 错误，fail-open：${error && error.message ? error.message : error}`);
  emit({ continue: true });
});
