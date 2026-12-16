#!/usr/bin/env node
/**
 * contract-check.mjs — 声明式完成契约校验。
 *
 * 读取可选的 <root>/.super-code/contract.json（schema super-code.contract.v1），
 * 逐项校验 requires 声明；无契约文件视为无契约（skip）。
 * 示例：
 *   {
 *     "schema": "super-code.contract.v1",
 *     "requires": [
 *       {"file": "dist/app.js", "exists": true},
 *       {"command": "node --test", "timeout_ms": 60000},
 *       {"pattern": "src/**" + "/ *.ts", "exists": true}   // 简单 glob：* 与 **
 *     ]
 *   }
 *
 * requires 项类型（按字段自动判定）：
 *   - file 存在性：{"file": "PATH", "exists": true|false}（exists 默认 true）
 *   - command：{"command": "CMD", "timeout_ms": N}（spawnSync shell，timeout 默认 60s，退出码 0 视为通过）
 *   - pattern：{"pattern": "GLOB", "exists": true|false}（简单 glob：* 与 **）
 *
 * 用法：
 *   node scripts/contract-check.mjs [--root DIR] [--json] [--help]
 *
 * --json 时 stdout 输出单行 JSON：
 *   无契约 → {ok:true, skipped:true}
 *   有契约 → {ok, unmet:[...], checked:N}
 *
 * 退出码：0 = 通过或跳过，1 = 存在未满足项，2 = 用法/IO/schema 错误。
 */

import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const SCHEMA = "super-code.contract.v1";
const DEFAULT_TIMEOUT_MS = 60000;

class UsageError extends Error {}

function log(message) {
  try {
    process.stderr.write(`[super-code contract-check] ${message}\n`);
  } catch {
    // stderr 不可用时无需处理
  }
}

function usage() {
  return `contract-check.mjs — 声明式完成契约校验

用法：
  node scripts/contract-check.mjs [--root DIR] [--json] [--help]

契约文件：<root>/.super-code/contract.json（schema super-code.contract.v1）
  {"schema":"super-code.contract.v1","requires":[
    {"file":"dist/app.js","exists":true},
    {"command":"node --test","timeout_ms":60000},
    {"pattern":"src/**" + "/ *.ts","exists":true}
  ]}

requires 项类型（按字段判定）：
  file      检查文件存在性（exists 默认 true，false 表示必须不存在）
  command   shell 执行，退出码 0 视为通过（timeout_ms 默认 60000）
  pattern   简单 glob（* 与 **），要求至少匹配一个文件（exists:false 要求一个都不匹配）

无契约文件时 exit 0 并输出 {ok:true, skipped:true}。

退出码：0 通过或跳过，1 存在未满足项，2 用法/IO/schema 错误。`;
}

function parseArgs(argv) {
  const args = { root: process.cwd(), json: false, help: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    switch (arg) {
      case "--root":
        args.root = argv[++i];
        if (!args.root) throw new UsageError("--root 需要一个值");
        break;
      case "--json":
        args.json = true;
        break;
      case "--help":
      case "-h":
        args.help = true;
        break;
      default:
        if (arg.startsWith("-")) throw new UsageError(`未知选项: ${arg}`);
        throw new UsageError(`多余参数: ${arg}`);
    }
  }
  return args;
}

// 简单 glob → RegExp：双星号跨目录（后跟斜杠时可匹配零层目录），单星号不跨目录，? 单字符。
function globToRegExp(glob) {
  const escaped = String(glob)
    .replace(/[.+^${}()|[\]\\]/g, "\\$&")
    .replace(/\?/g, "[^/]")
    .replace(/\*\*\//g, "\u0000")
    .replace(/\*\*/g, "\u0001")
    .replace(/\*/g, "[^/]*")
    .replace(/\u0000/g, "(?:.*/)?")
    .replace(/\u0001/g, ".*");
  return new RegExp(`^${escaped}$`);
}

function walkFiles(root, current = root, out = []) {
  let entries;
  try {
    entries = fs.readdirSync(current, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const entry of entries) {
    if (entry.name === ".git" || entry.name === "node_modules") continue;
    const full = path.join(current, entry.name);
    if (entry.isDirectory()) walkFiles(root, full, out);
    else if (entry.isFile()) out.push(full);
  }
  return out;
}

function toPosix(p) {
  return p.split(path.sep).join("/");
}

/** 校验单个 requires 项；返回 unmet 描述（null 表示满足）。 */
function checkRequire(entry, index, root) {
  if (typeof entry.file === "string") {
    const target = path.resolve(root, entry.file);
    const exists = fs.existsSync(target);
    const wantExists = entry.exists === undefined ? true : Boolean(entry.exists);
    if (exists !== wantExists) {
      return {
        index,
        type: "file",
        reason: `文件 ${entry.file} ${wantExists ? "应存在但缺失" : "不应存在但存在"}`,
      };
    }
    return null;
  }
  if (typeof entry.pattern === "string") {
    const regex = globToRegExp(entry.pattern);
    const matches = walkFiles(root)
      .map((file) => toPosix(path.relative(root, file)))
      .filter((rel) => regex.test(rel));
    const wantExists = entry.exists === undefined ? true : Boolean(entry.exists);
    if (wantExists && matches.length === 0) {
      return { index, type: "pattern", reason: `模式 ${entry.pattern} 未匹配到任何文件` };
    }
    if (!wantExists && matches.length > 0) {
      return { index, type: "pattern", reason: `模式 ${entry.pattern} 仍匹配 ${matches.length} 个文件（要求不存在）：${matches.slice(0, 3).join(", ")}` };
    }
    return null;
  }
  if (typeof entry.command === "string") {
    const timeout = typeof entry.timeout_ms === "number" && Number.isFinite(entry.timeout_ms) && entry.timeout_ms > 0
      ? entry.timeout_ms
      : DEFAULT_TIMEOUT_MS;
    const result = spawnSync(entry.command, {
      shell: true,
      cwd: root,
      encoding: "utf8",
      timeout,
      maxBuffer: 8 * 1024 * 1024,
      windowsHide: true,
    });
    const exitCode = result.error ? 1 : result.status === null ? 1 : result.status;
    if (exitCode !== 0) {
      const detail = String(result.stderr || result.stdout || "").trim().split(/\r?\n/).slice(0, 3).join(" | ").slice(0, 200);
      return {
        index,
        type: "command",
        reason: `命令失败 (exit ${exitCode}): ${entry.command}${detail ? ` — ${detail}` : ""}`,
      };
    }
    return null;
  }
  return null;
}

/** 逐项预检 requires 结构；结构性非法属于 schema 错误（exit 2）。 */
function validateRequireShape(entry, index) {
  if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
    return `requires[${index}] 必须是对象`;
  }
  if (typeof entry.file !== "string" && typeof entry.pattern !== "string" && typeof entry.command !== "string") {
    return `requires[${index}] 缺少 file/pattern/command 字段`;
  }
  if (entry.exists !== undefined && typeof entry.exists !== "boolean") {
    return `requires[${index}].exists 必须是布尔值`;
  }
  if (entry.timeout_ms !== undefined && (!Number.isFinite(entry.timeout_ms) || entry.timeout_ms <= 0)) {
    return `requires[${index}].timeout_ms 必须是正数`;
  }
  return null;
}

function main(argv = process.argv.slice(2)) {
  let args;
  try {
    args = parseArgs(argv);
  } catch (err) {
    if (err instanceof UsageError) {
      log(`${err.message}\n`);
      log(usage());
      return 2;
    }
    throw err;
  }
  if (args.help) {
    process.stdout.write(`${usage()}\n`);
    return 0;
  }

  const root = path.resolve(args.root);
  if (!fs.existsSync(root) || !fs.statSync(root).isDirectory()) {
    log(`项目根目录不存在: ${root}`);
    return 2;
  }

  const contractPath = path.join(root, ".super-code", "contract.json");
  if (!fs.existsSync(contractPath)) {
    if (args.json) process.stdout.write(`${JSON.stringify({ ok: true, skipped: true })}\n`);
    else console.log(`contract-check: 无契约文件 ${contractPath}，跳过 — PASS`);
    return 0;
  }

  let contract;
  try {
    contract = JSON.parse(fs.readFileSync(contractPath, "utf8"));
  } catch (err) {
    log(`契约文件不是合法 JSON: ${err.message}`);
    return 2;
  }
  if (!contract || typeof contract !== "object" || contract.schema !== SCHEMA) {
    log(`契约 schema 必须为 "${SCHEMA}"`);
    return 2;
  }
  if (!Array.isArray(contract.requires)) {
    log("契约 requires 必须是数组");
    return 2;
  }

  const unmet = [];
  for (const [index, entry] of contract.requires.entries()) {
    const shapeError = validateRequireShape(entry, index);
    if (shapeError) {
      log(shapeError);
      return 2;
    }
    const result = checkRequire(entry, index, root);
    if (result) unmet.push(result);
  }

  const ok = unmet.length === 0;
  if (args.json) {
    process.stdout.write(`${JSON.stringify({ ok, unmet, checked: contract.requires.length })}\n`);
  } else {
    console.log(`contract-check: 共校验 ${contract.requires.length} 项，${unmet.length} 项未满足`);
    for (const item of unmet) console.log(`  UNMET #${item.index} [${item.type}] ${item.reason}`);
    console.log(`结论: ${ok ? "PASS" : "FAIL"}`);
  }
  return ok ? 0 : 1;
}

const invokedDirectly =
  Boolean(process.argv[1]) && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (invokedDirectly) {
  try {
    process.exitCode = main();
  } catch (err) {
    if (err instanceof UsageError) {
      log(`${err.message}\n`);
      log(usage());
      process.exitCode = 2;
    } else {
      log(`意外错误：${err && err.stack ? err.stack : err}`);
      process.exitCode = 2;
    }
  }
}
