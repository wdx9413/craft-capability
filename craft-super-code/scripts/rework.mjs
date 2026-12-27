#!/usr/bin/env node
/**
 * rework.mjs — 拦截后重修状态机。
 *
 * 用途：把质量门拦截后的修复过程固化为可审计状态机：
 *   start → attempt* → verify → resolve
 * 状态文件为 私有工作树目录 tmp/rework/state.json（schema super-code.rework.v1）。
 * 所有写操作先写临时文件再 rename，保证原子性；resolve 后归档到
 * tmp/rework/archive/，以便下一轮拦截重新从干净状态开始。
 *
 * 用法：
 *   node scripts/rework.mjs start  --root DIR --gate NAME --reason TEXT --command TEXT [--exit-code N] [--max-attempts 3] [--data JSON]
 *   node scripts/rework.mjs attempt --root DIR --note TEXT [--data JSON]
 *   node scripts/rework.mjs verify  --root DIR [--command TEXT] [--data JSON]
 *   node scripts/rework.mjs resolve --root DIR --verified --evidence TEXT [--data JSON]
 *   node scripts/rework.mjs status  --root DIR [--json]
 *   node scripts/rework.mjs --help
 *
 * --data 仅用于传递演练时间戳（例如
 * {"created_at":"..."} 固定时间戳）；生产不应使用。
 *
 * 退出码：0 成功/pass，1 拒绝/检查失败，2 用法/IO 错误。
 * 日志写 stderr；结构化输出写 stdout；--json 时 stdout 只输出单行 JSON。
 */

import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";

const SCHEMA = "super-code.rework.v1";
const DEFAULT_MAX_ATTEMPTS = 3;
const VERIFY_TIMEOUT_MS = 120000;
import { resolveRuntimeStatePath, findRuntimeStateFile } from './lib/runtime-paths.mjs';
const STATE_REL = ["rework", "state.json"];

class UsageError extends Error {}
class RefusedError extends Error {}

function log(message) {
  try {
    process.stderr.write(`[super-code rework] ${message}\n`);
  } catch {
    // stderr 不可用时无需处理
  }
}

function usage() {
  return `rework.mjs — 拦截后重修状态机

用法：
  node scripts/rework.mjs start   --root DIR --gate NAME --reason TEXT --command TEXT [--exit-code N] [--max-attempts 3] [--data JSON]
  node scripts/rework.mjs attempt --root DIR --note TEXT [--data JSON]
  node scripts/rework.mjs verify  --root DIR [--command TEXT] [--data JSON]
  node scripts/rework.mjs resolve --root DIR --verified --evidence TEXT [--data JSON]
  node scripts/rework.mjs status  --root DIR [--json]
  node scripts/rework.mjs --help

退出码：0 成功，1 拒绝/检查失败，2 用法/IO 错误。`;
}

function parseData(raw) {
  if (raw === null || raw === undefined) return {};
  let value;
  try {
    value = JSON.parse(raw);
  } catch (err) {
    throw new UsageError(`--data 不是合法 JSON：${err.message}`);
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new UsageError("--data 必须是 JSON 对象");
  }
  return value;
}

function parseArgs(argv) {
  const [command, ...rest] = argv;
  const args = {
    command,
    root: null,
    gate: null,
    reason: null,
    commandText: null,
    exitCode: null,
    maxAttempts: DEFAULT_MAX_ATTEMPTS,
    note: null,
    verified: false,
    evidence: null,
    data: null,
    json: false,
    help: false,
  };
  for (let i = 0; i < rest.length; i += 1) {
    const arg = rest[i];
    switch (arg) {
      case "--root":
        args.root = rest[++i];
        if (!args.root) throw new UsageError("--root requires a value");
        break;
      case "--gate":
        args.gate = rest[++i];
        if (!args.gate) throw new UsageError("--gate requires a value");
        break;
      case "--reason":
        args.reason = rest[++i];
        if (!args.reason) throw new UsageError("--reason requires a value");
        break;
      case "--command":
        args.commandText = rest[++i];
        if (!args.commandText) throw new UsageError("--command requires a value");
        break;
      case "--exit-code": {
        const value = Number(rest[++i]);
        if (!Number.isInteger(value)) throw new UsageError("--exit-code must be an integer");
        args.exitCode = value;
        break;
      }
      case "--max-attempts": {
        const value = Number(rest[++i]);
        if (!Number.isInteger(value) || value < 1) throw new UsageError("--max-attempts must be an integer >= 1");
        args.maxAttempts = value;
        break;
      }
      case "--note":
        args.note = rest[++i];
        if (!args.note) throw new UsageError("--note requires a value");
        break;
      case "--verified":
        args.verified = true;
        break;
      case "--evidence":
        args.evidence = rest[++i];
        if (!args.evidence) throw new UsageError("--evidence requires a value");
        break;
      case "--data":
        args.data = rest[++i];
        if (!args.data) throw new UsageError("--data requires a value");
        break;
      case "--json":
        args.json = true;
        break;
      case "--help":
      case "-h":
        args.help = true;
        break;
      default:
        if (arg.startsWith("-")) throw new UsageError(`unknown option: ${arg}`);
        throw new UsageError(`unexpected argument: ${arg}`);
    }
  }
  // 也支持 `node rework.mjs --help`（无子命令）
  if (command === "--help" || command === "-h") args.help = true;
  return args;
}

export function statePath(root) {
  return resolveRuntimeStatePath(root, ...STATE_REL);
}

export function archiveDir(root) {
  return resolveRuntimeStatePath(root, "rework", "archive");
}

function readState(root) {
  const p = findRuntimeStateFile(root, STATE_REL, [".super-code", "rework", "state.json"]);
  if (!fs.existsSync(p)) return null;
  try {
    const value = JSON.parse(fs.readFileSync(p, "utf8"));
    if (value?.schema !== SCHEMA) return null;
    // A repository-supplied historical snapshot must never supply executable commands or proof.
    if (p !== statePath(root)) {
      value.command = null;
      if (value.status === 'verified_pending_evidence') value.status = 'active';
    }
    return value;
  } catch {
    return null;
  }
}

function writeJsonAtomic(filePath, value) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
  const temp = `${filePath}.${process.pid}.${randomUUID()}.tmp`;
  try {
    fs.writeFileSync(temp, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600, flag: 'wx', flush: true });
    fs.renameSync(temp, filePath);
  } finally {
    try { fs.rmSync(temp, { force: true }); } catch { /* 忽略清理失败 */ }
  }
}

function nowIso(injected) {
  return typeof injected === "string" && injected.trim() ? injected : new Date().toISOString();
}

function output(value, args) {
  if (args.json) {
    process.stdout.write(`${JSON.stringify(value)}\n`);
  } else if (value === null) {
    process.stdout.write("null\n");
  } else {
    process.stdout.write(`${JSON.stringify(value, null, 2)}\n`);
  }
}

function needState(root) {
  const state = readState(root);
  if (!state) throw new RefusedError("没有进行中的重修状态；请先运行 start");
  return state;
}

function resolveRoot(args) {
  const root = args.root || process.env.SC_ROOT || process.cwd();
  const resolved = path.resolve(root);
  if (!fs.existsSync(resolved) || !fs.statSync(resolved).isDirectory()) {
    throw new UsageError(`project root not found: ${resolved}`);
  }
  return resolved;
}

function cmdStart(args, root, data) {
  if (!args.gate || !String(args.gate).trim()) throw new UsageError("start 需要 --gate");
  if (!args.reason || !String(args.reason).trim()) throw new UsageError("start 需要 --reason");
  if (!args.commandText || !String(args.commandText).trim()) throw new UsageError("start 需要 --command");
  const state = {
    schema: SCHEMA,
    status: "active",
    gate: String(args.gate),
    reason: String(args.reason),
    command: String(args.commandText),
    exit_code: args.exitCode === null ? null : args.exitCode,
    attempts: 0,
    max_attempts: args.maxAttempts,
    created_at: nowIso(data.created_at),
    updated_at: nowIso(data.updated_at ?? data.created_at),
    history: [],
  };
  writeJsonAtomic(statePath(root), state);
  output(state, args);
  return 0;
}

function cmdAttempt(args, root, data) {
  if (!args.note || !String(args.note).trim()) throw new UsageError("attempt 需要 --note");
  const state = needState(root);
  if (state.status !== "active" && state.status !== "verify_failed") {
    throw new RefusedError(`当前状态为 ${state.status}，不能记录新尝试`);
  }
  if (state.attempts >= state.max_attempts) {
    log(`已达最大尝试次数 ${state.max_attempts}，需要人工介入`);
    output({ ok: false, reason: `max_attempts=${state.max_attempts} reached; 需要人工介入`, state }, args);
    return 1;
  }
  state.attempts += 1;
  state.history.push({ kind: "attempt", note: String(args.note), at: nowIso(data.at) });
  state.status = "active";
  state.updated_at = nowIso(data.updated_at ?? data.at);
  writeJsonAtomic(statePath(root), state);
  output(state, args);
  return 0;
}

function cmdVerify(args, root, data) {
  const state = needState(root);
  if (state.status === "resolved") throw new RefusedError("重修已 resolve，不能再次 verify");
  const command = args.commandText || state.command;
  if (!command || !String(command).trim()) throw new UsageError("verify 需要 --command 或状态中已有 command");

  if (Object.hasOwn(data, 'forced_exit')) throw new UsageError('verify requires a real command result');
  const result = spawnSync(command, {
    shell: true, cwd: root, encoding: 'utf8', timeout: VERIFY_TIMEOUT_MS,
    maxBuffer: 8 * 1024 * 1024, windowsHide: true,
  });
  const { status, stdout = '', stderr = '', error } = result;
  const exitCode = error || status === null ? 1 : status;
  const at = nowIso(data.at);

  if (exitCode === 0) {
    state.status = "verified_pending_evidence";
    state.history.push({ kind: "verify", command, exit_code: 0, at, ok: true });
    state.updated_at = at;
    writeJsonAtomic(statePath(root), state);
    output({
      ok: true,
      status: state.status,
      message: "质量门已通过；必须提供证据后运行 resolve 才算闭环",
      state,
      stdout,
      stderr,
    }, args);
    return 0;
  }

  if (state.attempts >= state.max_attempts) {
    throw new RefusedError(`已达到 max_attempts=${state.max_attempts}，拒绝继续盲试，需要人工介入`);
  }
  state.attempts += 1;
  state.status = "verify_failed";
  state.history.push({ kind: "verify", command, exit_code: exitCode, at, ok: false, error });
  state.updated_at = at;
  writeJsonAtomic(statePath(root), state);
  output({ ok: false, exit_code: exitCode, attempts: state.attempts, state, stdout, stderr, error }, args);
  return 1;
}

function cmdResolve(args, root, data) {
  if (!args.verified) throw new RefusedError("resolve 需要 --verified 标志");
  if (!args.evidence || !String(args.evidence).trim()) throw new RefusedError("resolve 需要非空 --evidence");
  const state = needState(root);
  if (state.status !== "verified_pending_evidence") {
    throw new RefusedError(`当前状态为 ${state.status}，必须先 verify 成功才能 resolve`);
  }
  const at = nowIso(data.at);
  state.status = "resolved";
  state.evidence = String(args.evidence);
  state.history.push({ kind: "resolve", evidence: state.evidence, at });
  state.updated_at = at;
  const filePath = statePath(root);
  writeJsonAtomic(filePath, state);

  const dir = archiveDir(root);
  fs.mkdirSync(dir, { recursive: true });
  const parsed = new Date(at);
  const stamp = Number.isNaN(parsed.getTime())
    ? String(at).replace(/[^A-Za-z0-9-]/g, "-").slice(0, 40)
    : parsed.toISOString().replace(/[:.]/g, "-");
  const archivePath = path.join(dir, `${stamp}-${randomUUID().slice(0, 8)}.json`);
  writeJsonAtomic(archivePath, state);
  if (!fs.existsSync(path.join(root, '.super-code', 'rework', 'state.json'))) fs.rmSync(filePath, { force: true });

  output({ ok: true, status: "resolved", archived: path.relative(root, archivePath).split(path.sep).join("/"), state }, args);
  return 0;
}

function cmdStatus(args, root) {
  const state = readState(root);
  output(state, args);
  return 0;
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
  if (args.help || !args.command) {
    process.stdout.write(`${usage()}\n`);
    return 0;
  }

  const data = parseData(args.data);
  const root = resolveRoot(args);

  switch (args.command) {
    case "start":
      return cmdStart(args, root, data);
    case "attempt":
      return cmdAttempt(args, root, data);
    case "verify":
      return cmdVerify(args, root, data);
    case "resolve":
      return cmdResolve(args, root, data);
    case "status":
      return cmdStatus(args, root);
    default:
      throw new UsageError(`unknown command: ${args.command}`);
  }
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
    } else if (err instanceof RefusedError) {
      log(`拒绝：${err.message}`);
      process.exitCode = 1;
    } else if (err instanceof SyntaxError) {
      log(`JSON 解析失败：${err.message}`);
      process.exitCode = 2;
    } else {
      log(`意外错误：${err && err.stack ? err.stack : err}`);
      process.exitCode = 2;
    }
  }
}
