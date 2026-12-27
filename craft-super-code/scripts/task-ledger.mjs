#!/usr/bin/env node
/**
 * task-ledger.mjs — append-only 任务账本（TSV）。
 *
 * 用途：把裁决（ruling）、决定（decision）、证据（evidence）、暂缓（deferred）
 * 逐条追加到 <CRAFT_DATA_DIR>/.../worktrees/<wt>/tmp/ledger.tsv，供后续 session / reviewer 审计。
 * 账本只追加、永不改写历史：每次 add 写一行，列固定为
 *   ts  kind  ticket  what  why  evidence  result
 * 字段内的 tab / 换行会被替换为空格，保证一行一条、可安全解析。
 *
 * 用法：
 *   node scripts/task-ledger.mjs add  --root DIR --kind ruling|decision|evidence|deferred
 *                                     --what TEXT --why TEXT [--evidence TEXT] [--result TEXT]
 *                                     [--ticket ID] [--file PATH] [--json]
 *   node scripts/task-ledger.mjs list --root DIR [--file PATH] [--json]
 *   node scripts/task-ledger.mjs show --root DIR --last N [--file PATH] [--json]
 *   node scripts/task-ledger.mjs --help
 *
 * --file 可指定账本路径，但必须位于 --root 目录内（默认 .super-code/ledger.tsv）。
 *
 * 退出码：0 成功，1 检查失败/拒绝，2 用法或 IO 错误。
 */

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { resolveRuntimeStatePath, resolveRuntimeTmpDir } from "./lib/runtime-paths.mjs";

const KINDS = ["ruling", "decision", "evidence", "deferred"];
const COLUMNS = ["ts", "kind", "ticket", "what", "why", "evidence", "result"];
const DEFAULT_FILE = "ledger.tsv"; // resolved under the runtime state dir (~/.craft_data/.../tmp)

class UsageError extends Error {}

function usage() {
  return `task-ledger.mjs — append-only 任务账本（TSV）

用法：
  node scripts/task-ledger.mjs add  --root DIR --kind ruling|decision|evidence|deferred
                                    --what TEXT --why TEXT [--evidence TEXT] [--result TEXT]
                                    [--ticket ID] [--file PATH] [--json]
  node scripts/task-ledger.mjs list --root DIR [--file PATH] [--json]
  node scripts/task-ledger.mjs show --root DIR --last N [--file PATH] [--json]
  node scripts/task-ledger.mjs --help

说明：
  账本默认位于 <CRAFT_DATA_DIR>/.../worktrees/<wt>/tmp/ledger.tsv，列为
  ts / kind / ticket / what / why / evidence / result。
  --file 可指定其他路径，但必须位于 --root 目录内。

退出码：0 成功，1 检查失败/拒绝，2 用法或 IO 错误。`;
}

function log(message) {
  try {
    process.stderr.write(`[super-code task-ledger] ${message}\n`);
  } catch {
    // stderr 不可用时无需处理
  }
}

function printJson(value) {
  process.stdout.write(`${JSON.stringify(value)}\n`);
}

function parseArgs(argv) {
  const [command, ...rest] = argv;
  const args = {
    command: command || null,
    root: process.cwd(),
    kind: null,
    what: null,
    why: null,
    evidence: null,
    result: null,
    ticket: null,
    file: null,
    last: null,
    json: false,
    help: false,
  };
  if (!command || command === "--help" || command === "-h") {
    args.help = true;
    args.command = null;
    return args;
  }
  for (let i = 0; i < rest.length; i += 1) {
    const arg = rest[i];
    switch (arg) {
      case "--root":
        args.root = rest[++i];
        if (!args.root) throw new UsageError("--root 需要一个值");
        break;
      case "--kind":
        args.kind = rest[++i];
        if (!args.kind) throw new UsageError("--kind 需要一个值");
        break;
      case "--what":
        args.what = rest[++i];
        if (args.what === undefined) throw new UsageError("--what 需要一个值");
        break;
      case "--why":
        args.why = rest[++i];
        if (args.why === undefined) throw new UsageError("--why 需要一个值");
        break;
      case "--evidence":
        args.evidence = rest[++i];
        if (args.evidence === undefined) throw new UsageError("--evidence 需要一个值");
        break;
      case "--result":
        args.result = rest[++i];
        if (args.result === undefined) throw new UsageError("--result 需要一个值");
        break;
      case "--ticket":
        args.ticket = rest[++i];
        if (args.ticket === undefined) throw new UsageError("--ticket 需要一个值");
        break;
      case "--file":
        args.file = rest[++i];
        if (args.file === undefined) throw new UsageError("--file 需要一个值");
        break;
      case "--last": {
        const raw = rest[++i];
        if (raw === undefined) throw new UsageError("--last 需要一个值");
        const value = Number(raw);
        if (!Number.isInteger(value) || value < 1) throw new UsageError("--last 必须是 >= 1 的整数");
        args.last = value;
        break;
      }
      case "--json":
        args.json = true;
        break;
      case "--help":
      case "-h":
        args.help = true;
        break;
      default:
        if (arg.startsWith("-")) throw new UsageError(`未知选项: ${arg}`);
        throw new UsageError(`多余的参数: ${arg}`);
    }
  }
  return args;
}

function resolveRoot(raw) {
  const resolved = path.resolve(raw);
  if (!fs.existsSync(resolved) || !fs.statSync(resolved).isDirectory()) {
    throw new UsageError(`项目根目录不存在: ${resolved}`);
  }
  return resolved;
}

function isWithin(target, dir) {
  const rel = path.relative(dir, target);
  return rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
}

/** 账本路径必须在 root 或 craft 运行时状态目录内；--file 可为相对 root 或绝对路径。 */
function resolveLedgerFile(root, raw) {
  const resolved = raw ? path.resolve(root, raw) : resolveRuntimeStatePath(root, DEFAULT_FILE);
  if (!isWithin(resolved, root) && !isWithin(resolved, resolveRuntimeTmpDir(root))) {
    throw new UsageError("--file 必须位于 --root 或 craft 运行时状态目录内");
  }
  return resolved;
}

/** 字段内不允许 tab / 换行，否则 TSV 无法一行一条。 */
function cleanField(value) {
  if (value === null || value === undefined) return "";
  return String(value).replace(/[\t\r\n]+/g, " ").trim();
}

function readEntries(filePath) {
  if (!fs.existsSync(filePath)) return [];
  const text = fs.readFileSync(filePath, "utf8");
  const entries = [];
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim()) continue;
    const parts = line.split("\t");
    const entry = {};
    for (let i = 0; i < COLUMNS.length; i += 1) entry[COLUMNS[i]] = parts[i] ?? "";
    // 手改过的行可能有额外列：并入 result，避免丢数据。
    if (parts.length > COLUMNS.length) {
      entry.result = parts.slice(COLUMNS.length - 1).join("\t");
    }
    entries.push(entry);
  }
  return entries;
}

function formatEntry(entry) {
  const lines = [`${entry.ts}  ${entry.kind}${entry.ticket ? `  (${entry.ticket})` : ""}  ${entry.what}`];
  if (entry.why) lines.push(`    why: ${entry.why}`);
  if (entry.evidence) lines.push(`    evidence: ${entry.evidence}`);
  if (entry.result) lines.push(`    result: ${entry.result}`);
  return lines.join("\n");
}

function cmdAdd(args, root) {
  if (!KINDS.includes(args.kind)) {
    throw new UsageError(`--kind 必须是 ${KINDS.join(" | ")} 之一`);
  }
  if (!args.what || !String(args.what).trim()) throw new UsageError("add 需要 --what");
  if (!args.why || !String(args.why).trim()) throw new UsageError("add 需要 --why");
  const file = resolveLedgerFile(root, args.file);
  const entry = {
    ts: new Date().toISOString(),
    kind: args.kind,
    ticket: cleanField(args.ticket),
    what: cleanField(args.what),
    why: cleanField(args.why),
    evidence: cleanField(args.evidence),
    result: cleanField(args.result),
  };
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.appendFileSync(file, `${COLUMNS.map((column) => entry[column]).join("\t")}\n`, "utf8");
  const relative = path.relative(root, file).split(path.sep).join("/");
  if (args.json) {
    printJson({ ok: true, file: relative, entry });
  } else {
    process.stdout.write(`task-ledger: 已追加 ${relative} [${entry.kind}] ${entry.what}\n`);
  }
  return 0;
}

function cmdList(args, root) {
  const entries = readEntries(resolveLedgerFile(root, args.file));
  if (args.json) {
    printJson(entries);
    return 0;
  }
  if (entries.length === 0) {
    process.stdout.write("task-ledger: 账本为空\n");
    return 0;
  }
  process.stdout.write(`${entries.map(formatEntry).join("\n")}\n`);
  return 0;
}

function cmdShow(args, root) {
  if (args.last === null) throw new UsageError("show 需要 --last N");
  const entries = readEntries(resolveLedgerFile(root, args.file)).slice(-args.last);
  if (args.json) {
    printJson(entries);
    return 0;
  }
  if (entries.length === 0) {
    process.stdout.write("task-ledger: 没有可显示的条目\n");
    return 0;
  }
  process.stdout.write(`${entries.map(formatEntry).join("\n")}\n`);
  return 0;
}

function main(argv = process.argv.slice(2)) {
  let args;
  try {
    args = parseArgs(argv);
  } catch (err) {
    if (err instanceof UsageError) {
      log(err.message);
      log(usage());
      return 2;
    }
    throw err;
  }
  if (args.help) {
    process.stdout.write(`${usage()}\n`);
    return 0;
  }
  try {
    const root = resolveRoot(args.root);
    switch (args.command) {
      case "add":
        return cmdAdd(args, root);
      case "list":
        return cmdList(args, root);
      case "show":
        return cmdShow(args, root);
      default:
        throw new UsageError(`未知子命令: ${args.command}`);
    }
  } catch (err) {
    if (err instanceof UsageError) {
      log(err.message);
      log(usage());
      return 2;
    }
    log(`意外错误: ${err && err.stack ? err.stack : err}`);
    return 2;
  }
}

const invokedDirectly =
  Boolean(process.argv[1]) && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (invokedDirectly) {
  process.exitCode = main();
}
