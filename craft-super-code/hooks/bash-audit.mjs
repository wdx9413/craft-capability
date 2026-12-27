#!/usr/bin/env node
/**
 * bash-audit.mjs — PostToolUse(Bash) hook。
 *
 * 把已执行的敏感 Bash 命令（脱敏后）追加到任务账本（~/.craft_data/.../tmp/ledger.tsv），供事后追责。
 * 只记"值得审计"的命令（版本库写操作、删除/移动/改权限、破坏性 SQL、发布部署），
 * 不记 ls/git status/npm test 这类日常命令，避免账本噪声。
 *
 * 命令已经执行（PostToolUse 不能阻止），所以这里只记录、不判定。
 * 任何错误 fail-open，绝不影响会话。
 */

import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, writeSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import process from "node:process";
import { Sanitizer, EXTENDED_RULES } from "@craft/capability-datasec/rules";

const HERE = dirname(fileURLToPath(import.meta.url));
const PLUGIN_ROOT = resolve(HERE, "..");

const AUDIT_PATTERNS = [
  { name: "vcs-write", re: /\bgit\s+(commit|push|merge|rebase|reset|clean|revert|tag|checkout\s+--|restore)\b/i },
  { name: "file-mutate", re: /\b(rm|rmdir|mv|chmod|chown|truncate|shred)\b/i },
  { name: "sql-destructive", re: /\b(drop\s+(table|database)|truncate|delete\s+from)\b/i },
  { name: "publish-deploy", re: /\b(npm|pnpm|yarn)\s+publish\b|\bdeploy\b|kubectl\s+(apply|delete)|docker\s+(push|rm|prune)/i },
  { name: "network-write", re: /\bcurl\b.*(-X\s*(POST|PUT|DELETE|PATCH)|--data)/i },
];

function log(message) {
  try { writeSync(2, `[super-code bash-audit] ${message}\n`); } catch { /* stderr 不可用 */ }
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

function classify(command) {
  return AUDIT_PATTERNS.filter((p) => p.re.test(command)).map((p) => p.name);
}

async function main() {
  const input = await readInput(process.argv);
  if (input.hook_event_name && input.hook_event_name !== "PostToolUse") {
    emit({ continue: true });
    return;
  }
  const command = String(input.tool_input?.command || "");
  if (!command) {
    emit({ continue: true });
    return;
  }
  const kinds = classify(command);
  if (kinds.length === 0) {
    emit({ continue: true });
    return;
  }
  const root = resolve(input.cwd || process.cwd());
  const ledger = resolve(PLUGIN_ROOT, "scripts", "task-ledger.mjs");
  if (!existsSync(ledger)) {
    log("未找到 scripts/task-ledger.mjs，跳过记录");
    emit({ continue: true });
    return;
  }
  const scan = new Sanitizer(EXTENDED_RULES, () => "[REDACTED]");
  const safeCommand = scan.text(command.slice(0, 200));
  const result = spawnSync(process.execPath, [
    ledger, "add", "--root", root, "--kind", "evidence",
    "--what", `bash: ${safeCommand}`,
    "--why", `敏感命令类别: ${kinds.join(",")}`,
    "--evidence", `exit=${input.tool_response?.exit_code ?? "unknown"}`,
  ], { encoding: "utf8", timeout: 10000, windowsHide: true, cwd: root });
  if (result.status !== 0) log(`账本写入失败：${(result.stderr || "").slice(0, 200)}`);
  emit({ continue: true });
}

main().catch((error) => {
  log(`hook 错误，fail-open：${error && error.message ? error.message : error}`);
  emit({ continue: true });
});
