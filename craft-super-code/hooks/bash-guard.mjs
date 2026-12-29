#!/usr/bin/env node
/**
 * bash-guard.mjs — PreToolUse(Bash|PowerShell) 破坏性命令闸口 hook。
 *
 * 背景：hooks/guard.mjs 只拦 Write/Edit 等写文件的工具，Bash 完全不设防；
 * 本 hook 补上命令行一侧的红线，借鉴 gstack 的两档判定（deny / ask）。
 *
 * 输入与 hooks/guard.mjs 一致：Claude Code 的 PreToolUse JSON 来自 stdin，
 * 或 argv 里的 JSON 字符串 / JSON 文件路径。工具名取 tool_name（Bash 或
 * PowerShell），命令取 tool_input.command（PowerShell 兼容 tool_input.script）。
 *
 * 判定分两档：
 *   - deny（catastrophic，硬拒绝）：rm -rf 指向 /、~、$HOME、系统目录或盘根；
 *     mkfs.*、dd of=/dev/、重定向到块设备、diskutil eraseDisk、format C:；
 *     git push --force 到 main/master；fork bomb、shutdown/reboot/halt/poweroff；
 *     PowerShell Remove-Item -Recurse -Force 指向盘根/$HOME、Stop-Computer 等。
 *   - ask：批量删除、丢弃工作区、改写历史、破坏性 SQL、集群及数据卷操作等。
 *     Codex 在本机 macOS 上单次交互确认，其他宿主沿用 ask。
 *     下载、解析、常规清理和单文件恢复由宿主处理。
 *
 * 命令按 ; && || | 换行 切成语句逐段判定；${IFS} 等简单混淆先还原再判；
 * 不做完整 shell 解析（引号内容只做简单处理）。
 *
 * 环境变量：
 *   SC_BASH_GUARD=off        全部放行（{continue:true}）。
 *   SC_BASH_GUARD=deny-only  把 ask 降级为放行，只保留 deny。
 *
 * 输出：PreToolUse 决策 JSON（单行）到 stdout；日志写 stderr。
 *   拒绝/询问：{"hookSpecificOutput":{"hookEventName":"PreToolUse",
 *              "permissionDecision":"deny"|"ask","permissionDecisionReason":"..."}}
 *   放行：{"continue":true}
 * 任何异常 fail-open（{continue:true}），hook 故障永不卡死会话。
 *
 * Usage:
 *   node hooks/bash-guard.mjs [--root DIR] [--json] [hook-payload-json | payload-file]
 *   echo '<json>' | node hooks/bash-guard.mjs
 *   node hooks/bash-guard.mjs --help
 *
 * Exit codes:
 *   0  正常（deny/ask 通过 JSON 表达，不靠退出码；宿主不会因 hook 而中止）
 *   2  用法错误（如 --root 缺值、未知参数）
 */

import { confirmCommand } from "./confirm-command.mjs";
import { loadGitTopologyConfig, protectedBranch } from '../scripts/lib/git-topology.mjs';
import { credentialWriteDenial, policyWriteDenial, policyProtectedPathDenial, normalizeRelPath } from "../scripts/lib/policy-guard.mjs";
import { existsSync, lstatSync, readFileSync, realpathSync, writeSync } from "node:fs";
import { spawnSync } from "node:child_process";
import os from "node:os";
import path from 'node:path';
import process from "node:process";
import { fileURLToPath } from "node:url";
import { recordTrace } from "craft-common-base/trace";

const STDIN_TIMEOUT_MS = 5000;
const GUARDED_TOOLS = new Set(["bash", "powershell", "run_command", "exec", "exec_command", "shell"]);

// 两档判定的权重：deny 永远压过 ask。
const DENY = 2;
const ASK = 1;

const SHELLS = new Set(["sh", "bash", "zsh", "dash", "ksh", "fish", "powershell", "pwsh"]);

// 系统关键目录：精确命中 → deny；其子路径 → ask（确认后仍可执行）。
const SYSTEM_DIRS = [
  "/etc", "/usr", "/bin", "/var", "/boot", "/System", "/Library",
  "/sbin", "/lib", "/lib64", "/opt", "/root", "/home", "/dev", "/proc", "/sys",
];

// 命令前常见的包装器：跳过它们和它们的选项，找到真正的命令词。
const WRAPPERS = new Set([
  "sudo", "doas", "command", "builtin", "exec", "nohup", "time", "env",
  "xargs", "watch", "nice", "ionice", "stdbuf", "timeout", "setsid", "chronic",
]);

// 形如 >/dev/sda 的重定向（块设备，不是 /dev/null）。
const REDIRECT_BLOCK_DEVICE = />{1,2}\s*\/dev\/(?:sd|hd|vd|xvd|nvme|disk|mmcblk|da)\w*/i;

// SQL 客户端：出现这些命令词时才把整段当 SQL 语境，避免误伤提交信息里的
// "drop table" 之类字样。
const SQL_CLIENTS = new Set([
  "psql", "mysql", "mariadb", "sqlite3", "sqlcmd", "mongosh", "mongo",
  "clickhouse-client", "snowsql", "duckdb",
]);

class UsageError extends Error {}

function log(message) {
  try {
    writeSync(2, `[super-code bash-guard] ${message}\n`);
  } catch {
    // stderr 不可用：无需处理
  }
}

function emit(payload) {
  try {
    writeSync(1, `${JSON.stringify(payload)}\n`);
  } catch {
    // stdout 关闭：无法再做处理
  }
}

function readStdin() {
  return new Promise((settle) => {
    if (process.stdin.isTTY) {
      settle("");
      return;
    }
    let data = "";
    const timer = setTimeout(() => settle(data), STDIN_TIMEOUT_MS);
    process.stdin.setEncoding("utf8");
    process.stdin.on("data", (chunk) => {
      data += chunk;
    });
    process.stdin.on("end", () => {
      clearTimeout(timer);
      settle(data);
    });
    process.stdin.on("error", () => {
      clearTimeout(timer);
      settle(data);
    });
  });
}

async function readInput(payloadArg) {
  const arg = String(payloadArg || "").trim();
  if (arg) {
    if (arg.startsWith("{")) return JSON.parse(arg);
    if (existsSync(arg)) return JSON.parse(readFileSync(arg, "utf8"));
    log("payload 既不是 JSON 也不是存在的文件；回退到 stdin");
  }
  const raw = (await readStdin()).trim();
  return raw ? JSON.parse(raw) : {};
}

function parseArgs(argv) {
  const options = { root: "", host: "", json: false, help: false, payload: "" };
  const args = argv.slice(2);
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === "--help" || arg === "-h") {
      options.help = true;
      continue;
    }
    if (arg === "--json") {
      options.json = true;
      continue;
    }
    if (arg === "--host") {
      const value = args[i + 1];
      if (!value || value.startsWith("--")) throw new UsageError("--host 需要一个宿主参数");
      options.host = value.toLowerCase();
      i++;
      continue;
    }
    if (arg === "--root") {
      const value = args[i + 1];
      if (!value || value.startsWith("--")) throw new UsageError("--root 需要一个目录参数");
      options.root = value;
      i++;
      continue;
    }
    if (arg.startsWith("--root=")) {
      options.root = arg.slice("--root=".length);
      continue;
    }
    if (!options.payload) {
      options.payload = arg;
      continue;
    }
    throw new UsageError(`未知参数: ${arg}`);
  }
  return options;
}

function printUsage() {
  const text = [
    "bash-guard.mjs — PreToolUse(Bash|PowerShell) 破坏性命令闸口 hook",
    "",
    "用法：",
    "  node hooks/bash-guard.mjs [--root DIR] [--json] [hook-payload-json | payload-file]",
    "  echo '<json>' | node hooks/bash-guard.mjs",
    "",
    "选项：",
    "  --root DIR   项目根目录（默认 process.cwd()；payload.cwd 优先）",
    "  --json       结构化输出（本 hook 始终输出单行 JSON，此参数为兼容保留）",
    "  --help, -h   显示本帮助",
    "",
    "环境变量：",
    "  SC_BASH_GUARD=off        全部放行",
    "  SC_BASH_GUARD=deny-only  只保留 deny，ask 降级为放行",
    "",
    "退出码：0 正常（决策在 JSON 中）；2 用法错误。",
  ].join("\n");
  writeSync(1, `${text}\n`);
}

function makeVerdict(level, reason) {
  return { level, reason };
}

function rank(level) {
  return level === "deny" ? DENY : ASK;
}

function pickWorst(verdicts) {
  if (!verdicts.length) return null;
  return verdicts.reduce((worst, item) => (rank(item.level) > rank(worst.level) ? item : worst));
}

/** 简单混淆还原：${IFS} / $IFS 等价于空格。 */
function deobfuscate(command) {
  return String(command)
    .replace(/\$\{IFS\}/g, " ")
    .replace(/\$IFS\b/g, " ");
}

/**
 * 按 ; && || | 换行 切分语句。引号内的分隔符不切；2>&1 这类重定向不切。
 * 只做简单解析，不做完整 shell 语法。
 */
function splitSegments(command) {
  const segments = [];
  let current = "";
  let quote = null;
  for (let i = 0; i < command.length; i++) {
    const ch = command[i];
    if (quote) {
      current += ch;
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      current += ch;
      continue;
    }
    if (ch === "\\" && i + 1 < command.length && /[\s"'\\]/.test(command[i + 1])) {
      current += ch + command[++i];
      continue;
    }
    if (ch === "\n" || ch === ";") {
      segments.push(current);
      current = "";
      continue;
    }
    if (ch === "&") {
      const prev = current.trimEnd().slice(-1);
      if (prev === ">" || prev === "<") {
        current += ch; // 2>&1 之类的重定向
        continue;
      }
      if (command[i + 1] === "&") i++;
      segments.push(current);
      current = "";
      continue;
    }
    if (ch === "|") {
      if (command[i + 1] === "|") i++;
      segments.push(current);
      current = "";
      continue;
    }
    current += ch;
  }
  segments.push(current);
  return segments.map((segment) => segment.trim()).filter(Boolean);
}

/** 简单的 shell 词法切分：引号内容保持为一个 token，引号外支持反斜杠转义。 */
function tokenize(segment) {
  const tokens = [];
  let current = "";
  let started = false;
  let quote = null;
  for (let i = 0; i < segment.length; i++) {
    const ch = segment[i];
    if (quote) {
      if (ch === quote) quote = null;
      else current += ch;
      started = true;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      started = true;
      continue;
    }
    if (/\s/.test(ch)) {
      if (started) {
        tokens.push(current);
        current = "";
        started = false;
      }
      continue;
    }
    if (ch === "\\" && i + 1 < segment.length && /[\s"'\\]/.test(segment[i + 1])) {
      // 只对空白/引号/反斜杠做转义；Windows 路径里的反斜杠按字面保留。
      current += segment[++i];
      started = true;
      continue;
    }
    current += ch;
    started = true;
  }
  if (started) tokens.push(current);
  return tokens;
}

/** 跳过包装器、选项与环境变量赋值，返回真正命令词的下标。 */
function commandIndex(tokens) {
  let index = 0;
  while (index < tokens.length) {
    const token = tokens[index];
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(token)) {
      index++;
      continue;
    }
    const cmdBase = baseName(token);
    if (/(?:^|[\\/])(?:craft-)?slim(?:\.mjs)?$/i.test(token)) {
      const sep = tokens.indexOf("--", index + 1);
      if (sep !== -1 && sep + 1 < tokens.length) {
        index = sep + 1;
        continue;
      }
    }
    if (cmdBase === "node" || cmdBase === "node.exe") {
      let scriptIdx = index + 1;
      while (scriptIdx < tokens.length && tokens[scriptIdx].startsWith("-")) {
        const flag = tokens[scriptIdx];
        scriptIdx++;
        if (/^(?:-r|--require|--import|--loader|--conditions|-C|--env-file)$/i.test(flag) && scriptIdx < tokens.length) {
          scriptIdx++;
        }
      }
      if (
        /^(?:craft-trust|trust-cli|craft-ctx|craft-orchestrate|orchestrate)\.mjs$/u.test(baseName(tokens[scriptIdx]))
        || /(?:^|[\\/])craft-context[\\/]cli\.[jt]s$/iu.test(tokens[scriptIdx])
      ) return scriptIdx;
      if (scriptIdx < tokens.length && /(?:^|[\\/])(?:craft-)?slim(?:\.mjs)?$/i.test(tokens[scriptIdx])) {
        const sep = tokens.indexOf("--", scriptIdx + 1);
        if (sep !== -1 && sep + 1 < tokens.length) {
          index = sep + 1;
          continue;
        }
      }
    }
    if (WRAPPERS.has(token.toLowerCase())) {
      index++;
      while (index < tokens.length && tokens[index].startsWith("-")) {
        const flag = tokens[index];
        index++;
        if (
          /^(-u|-g|-p|-C|-h|-r|-t|-n|-d|--user|--group|--chdir|--host|--prompt|--signal|--kill-after)$/i.test(flag) &&
          index < tokens.length
        ) {
          index++;
        }
      }
      // timeout 的时长参数
      if (index < tokens.length && /^\d+(\.\d+)?[smhd]?$/.test(tokens[index])) index++;
      continue;
    }
    break;
  }
  return index;
}

function baseName(token) {
  const cleaned = String(token || "").replace(/^["']+|["']+$/g, "");
  const parts = cleaned.split(/[\\/]/);
  const last = parts[parts.length - 1] || "";
  return last.toLowerCase().replace(/\.(exe|cmd|bat|ps1)$/i, "");
}

function currentBranch(cwd) {
  const run = (args) => {
    try {
      const result = spawnSync("git", args, {
        cwd: cwd || process.cwd(),
        encoding: "utf8",
        timeout: 3000,
        windowsHide: true,
      });
      return result.status === 0 ? String(result.stdout || "").trim() : "";
    } catch {
      return "";
    }
  };
  // 空仓库还没有 HEAD 提交，rev-parse 会失败，退回 symbolic-ref。
  const branch = run(["rev-parse", "--abbrev-ref", "HEAD"]) || run(["symbolic-ref", "--short", "HEAD"]);
  return branch === "HEAD" ? "" : branch;
}

/**
 * 判定删除目标有多危险：
 *   root        /、/* 等文件系统根
 *   home        ~、$HOME 等用户主目录
 *   drive-root  C: 之类的 Windows 盘根
 *   system      系统关键目录本身
 *   system-sub  系统目录的子路径（只需确认）
 */
function targetDanger(target) {
  let value = String(target || "").trim();
  value = value.replace(/^["']+|["']+$/g, "");
  value = value.replace(/\\/g, "/");
  const original = value;
  value = value.replace(/\/+$/, "");
  value = value.replace(/\/?\*+$/, "");
  value = value.replace(/\/+$/, "");
  if (value === "") {
    // "/"、"/*" 是根目录；"*"、"./*" 只是当前目录内容，交给 ask。
    return original.startsWith("/") ? "root" : null;
  }
  if (
    value === "~" || value === process.env.HOME ||
    /^\$(?:\{)?HOME(?:\})?$/i.test(value) ||
    /^%USERPROFILE%$/i.test(value) ||
    /^\$env:USERPROFILE$/i.test(value)
  ) {
    return "home";
  }
  if (/^[a-zA-Z]:$/.test(value)) return "drive-root";
  const lower = value.toLowerCase();
  for (const dir of SYSTEM_DIRS) {
    const normalized = dir.toLowerCase();
    if (lower === normalized) return "system";
    if (lower.startsWith(`${normalized}/`)) return "system-sub";
  }
  return null;
}

// Only named disposable directories, never arbitrary relative trees or globs.
function routineRemoval(targets) {
  if (targets.length !== 1) return false;
  const target = targets[0].replaceAll("\\", "/").replace(/^\.\//, "");
  return /^(?:(?:~|\$HOME)\/\.cache\/[\w-]+|tmp|build|dist|node_modules|\.cache|__pycache__)\/?$/u.test(target);
}

function singleFile(paths, cwd) {
  if (paths.length !== 1 || /[:*?\[\]{}$~`]/u.test(paths[0])) return false;
  try {
    return lstatSync(path.resolve(cwd, paths[0])).isFile();
  } catch {
    // A missing or unreadable path must not abort inspection of the remaining commands.
    return false;
  }
}

function isForkBomb(command) {
  if (/([A-Za-z_:][\w:]*)\s*\(\s*\)\s*\{[^}]*\1\s*\|\s*\1[^}]*&[^}]*\}\s*;\s*\1/.test(command)) {
    return true;
  }
  return /:\s*\(\s*\)\s*\{\s*:\s*\|\s*:\s*&\s*\}\s*;\s*:/.test(command);
}

function checkRm(tokens, start) {
  const verdicts = [];
  const args = tokens.slice(start);
  let recursive = false;
  let force = false;
  let preserveRoot = false;
  const targets = [];
  let flagsDone = false;
  for (const arg of args) {
    if (/^(?:\d+)?[<>]/.test(arg)) continue; // 重定向 token
    if (!flagsDone && arg === "--") {
      flagsDone = true;
      continue;
    }
    if (!flagsDone && arg.startsWith("-") && arg !== "-") {
      const lower = arg.toLowerCase();
      if (lower === "--recursive") recursive = true;
      else if (lower === "--force") force = true;
      else if (lower === "--no-preserve-root") preserveRoot = true;
      else if (/^-[a-z]+$/.test(lower)) {
        if (lower.includes("r")) recursive = true;
        if (lower.includes("f")) force = true;
      }
      continue;
    }
    targets.push(arg);
  }
  if (!recursive) return verdicts; // 普通 rm 文件 / rm -f 不拦
  if (preserveRoot) {
    verdicts.push(makeVerdict("deny", "rm --no-preserve-root 表明目标是文件系统根"));
  }
  for (const target of targets) {
    const danger = targetDanger(target);
    if (danger === "root" || danger === "home" || danger === "drive-root" || danger === "system") {
      verdicts.push(makeVerdict("deny", `rm 递归删除关键目录（${target}）`));
    }
  }
  if (!verdicts.length && !routineRemoval(targets)) {
    const label = force ? "rm -rf" : "rm -r";
    verdicts.push(
      makeVerdict("ask", `${label} 递归删除 ${targets.join(" ") || "（目标由管道/xargs 提供，无法静态判定）"}`),
    );
  }
  return verdicts;
}

function checkDd(tokens, start) {
  const args = tokens.slice(start);
  if (args.some((arg) => /^of=\/dev\//i.test(arg))) {
    return [makeVerdict("deny", "dd 直接写块设备（of=/dev/...）")];
  }
  return [];
}

function protectedRef(ctx, ref) {
  const dest = ref.trim().replace(/^refs\/heads\//iu, '');
  if (/^(main|master)$/iu.test(dest)) return true;
  try {
    const result = spawnSync('git', ['rev-parse', '--show-toplevel'], {
      cwd: ctx.cwd, encoding: 'utf8', timeout: 3000,
    });
    const root = result.stdout.trim() || ctx.cwd;
    return protectedBranch(loadGitTopologyConfig(root), dest);
  } catch {
    return true;
  }
}

function refDestination(arg) {
  const value = String(arg || "").replace(/^\+/, "");
  return value.includes(":") ? value.split(":").pop() : value;
}

function checkGit(tokens, start, context) {
  let ctx = context;
  const verdicts = [];
  let index = start;
  while (index < tokens.length && tokens[index].startsWith("-")) {
    const flag = tokens[index];
    index++;
    if (flag.startsWith('-C')) {
      const dir = flag.slice(2) || tokens[index++];
      const cwd = dir ? path.resolve(ctx.cwd, dir) : ctx.cwd;
      ctx = { cwd, branchOf: () => currentBranch(cwd) };
      continue;
    }
    if (/^(-c|--git-dir|--work-tree|--namespace|--exec-path|--config-env)$/.test(flag) && index < tokens.length) {
      index++;
    }
  }
  const sub = (tokens[index] || "").toLowerCase();
  const args = tokens.slice(index + 1);

  if (sub === "push") {
    const forceFlag = args.some(
      (arg) =>
        /^(?:-f|--force|--force-with-lease(?:=.*)?|--force-if-includes)$/i.test(arg) ||
        (/^-[a-z]+$/i.test(arg) && !arg.startsWith("--") && /f/i.test(arg)),
    );
    const forceRefspec = args.some((arg) => /^\+/.test(arg));
    if (forceFlag || forceRefspec) {
      const refspecs = args.filter((arg) => !arg.startsWith("-"));
      // 第一个非选项参数通常是远端名；没有第二个参数时只能看当前分支。
      const explicit = refspecs.length >= 2 ? refspecs.slice(1) : [];
      const destination = (arg) => (/^\+?HEAD$/u.test(arg) ? ctx.branchOf() : refDestination(arg));
      if (explicit.some((arg) => protectedRef(ctx, destination(arg)))) {
        verdicts.push(makeVerdict('deny', 'git push --force 覆盖受保护分支'));
      } else if (explicit.length > 0) {
        verdicts.push(makeVerdict("ask", "git push --force 会改写远端历史"));
      } else {
        const branch = ctx.branchOf();
        if (protectedRef(ctx, branch)) {
          verdicts.push(makeVerdict("deny", `在 ${branch} 上 git push --force`));
        } else {
          verdicts.push(makeVerdict("ask", "git push --force 会改写远端历史"));
        }
      }
    }
  } else if (sub === "clean") {
    if (args.some((arg) => /^(?:-[a-z]*f[a-z]*|--force)$/i.test(arg))) {
      verdicts.push(makeVerdict("ask", "git clean 会删除未跟踪文件"));
    }
  } else if (sub === "reset") {
    if (args.includes("--hard")) {
      const branch = ctx.branchOf();
      if (protectedRef(ctx, branch)) {
        verdicts.push(makeVerdict("deny", `在 ${branch} 上 git reset --hard`));
      } else {
        verdicts.push(makeVerdict("ask", "git reset --hard 会丢弃未提交改动"));
      }
    }
  } else if (sub === "checkout") {
    const dash = args.indexOf("--");
    if (dash >= 0 && !singleFile(args.slice(dash + 1), ctx.cwd)) {
      verdicts.push(makeVerdict("ask", "git checkout -- <path> 会丢弃本地改动"));
    } else if (args.length === 1 && args[0] === ".") {
      verdicts.push(makeVerdict("ask", "git checkout . 会丢弃本地改动"));
    }
  } else if (sub === "restore") {
    const paths = args.filter((arg) => !arg.startsWith("-"));
    if ((!args.includes("--staged") || args.includes("--worktree")) && !singleFile(paths, ctx.cwd)) {
      verdicts.push(makeVerdict("ask", "git restore 会丢弃工作区改动"));
    }
  }
  return verdicts;
}

function checkDocker(tokens, start) {
  const verdicts = [];
  const args = tokens.slice(start).map((token) => token.toLowerCase());
  if (args.includes("system") && args.includes("prune") && args.includes("--volumes")) {
    verdicts.push(makeVerdict("ask", "docker system prune 会清理镜像/容器/网络"));
  }
  if (args.includes("volume") && args.includes("rm")) {
    verdicts.push(makeVerdict("ask", "docker volume rm 会删除数据卷"));
  }
  return verdicts;
}

function checkChmod(tokens, start) {
  const args = tokens.slice(start);
  const recursive = args.some(
    (arg) => (/^-[a-z]*r/i.test(arg) && !arg.startsWith("--")) || arg === "--recursive",
  );
  const mode = args.find((arg) => /^[0-7]{3,4}$/.test(arg));
  if (!recursive || (mode !== "777" && mode !== "0777")) return [];
  const targets = args.filter((arg) => !arg.startsWith("-") && arg !== mode);
  const dangerous = targets.some((target) =>
    ["root", "system", "drive-root", "home"].includes(targetDanger(target)),
  );
  return dangerous ? [makeVerdict("ask", `chmod -R ${mode} 作用于关键目录`)] : [];
}

function checkChown(tokens, start) {
  const args = tokens.slice(start);
  const recursive = args.some(
    (arg) => (/^-[a-z]*r/i.test(arg) && !arg.startsWith("--")) || arg === "--recursive",
  );
  if (!recursive) return [];
  const pathLike = (arg) => /^(\/|~|\$|\.{1,2}(\/|$)|[a-zA-Z]:)/.test(arg);
  const targets = args.filter((arg) => !arg.startsWith("-") && pathLike(arg));
  const dangerous = targets.some((target) => ["root", "system", "drive-root"].includes(targetDanger(target)));
  return dangerous ? [makeVerdict("ask", "chown -R 作用于根目录/系统目录")] : [];
}

function checkRemoveItem(tokens, start) {
  const args = tokens.slice(start);
  const recurse = args.some((arg) => /^-(recurse|r)$/i.test(arg));
  if (!recurse) return [];
  const force = args.some((arg) => /^-(force|fo|f)$/i.test(arg));
  const targets = args.filter((arg) => !arg.startsWith("-"));
  const dangerous = targets.some(
    (target) => ["root", "home", "drive-root", "system"].includes(targetDanger(target)),
  );
  if (dangerous) {
    return [makeVerdict("deny", `Remove-Item -Recurse 指向关键目录（${targets.join(" ")}）`)];
  }
  if (routineRemoval(targets)) return [];
  return [makeVerdict("ask", `Remove-Item -Recurse${force ? " -Force" : ""} 递归删除`)];
}

function checkSql(segment, base, ctx) {
  const looksLikeSql =
    SQL_CLIENTS.has(base) ||
    Boolean(ctx && ctx.sqlClient) ||
    /^\s*(drop|truncate|delete)\b/i.test(segment);
  if (!looksLikeSql) return null;
  if (/\bdrop\s+(table|database|schema)\b/i.test(segment)) {
    return makeVerdict("ask", "SQL DROP TABLE/DATABASE");
  }
  if (/\btruncate\s+(table\s+)?\S/i.test(segment)) {
    return makeVerdict("ask", "SQL TRUNCATE");
  }
  if (/\bdelete\s+from\b/i.test(segment) && !/\bwhere\b/i.test(segment)) {
    return makeVerdict("ask", "DELETE FROM 没有 WHERE 条件");
  }
  return null;
}

/** 提取 shell 包装器 -c / -Command 后面的内联脚本；编码命令尝试解码。 */
function shellInline(tokens, index) {
  const base = baseName(tokens[index]);
  const args = tokens.slice(index + 1);
  for (let i = 0; i < args.length; i++) {
    const flag = args[i];
    if (base === "powershell" || base === "pwsh") {
      if (/^-(e|ec|enc|encodedcommand)$/i.test(flag)) {
        try {
          return Buffer.from(args[i + 1] || "", "base64").toString("utf16le");
        } catch {
          return "";
        }
      }
      if (/^-(c|command)$/i.test(flag)) return args[i + 1] || "";
    } else if (/^-[a-z]*c[a-z]*$/i.test(flag) && !flag.startsWith("--")) {
      return args[i + 1] || "";
    }
  }
  return "";
}

const SENSITIVE_INLINE_FILE_RE = /(?:^|[^a-z0-9_])(?:trust\.(?:json|mjs)|policy\.json|context-sources\.json|settings(?:\.local)?\.json|config\.toml|hooks\.json|document-sync|orchestration\/state\.json|(?:datasec|security)-rules[^"'`\s]*\.md|\.craft\/config\.(?:yaml|yml|json))/iu;
const INLINE_WRITE_OP_RE = /\b(?:writeFile(?:Sync)?|writeSync|openSync|appendFile(?:Sync)?|createWriteStream|rename(?:Sync)?|copyFile(?:Sync)?|cpSync|linkSync|symlinkSync|unlink(?:Sync)?|rm(?:Sync)?|truncate(?:Sync)?|open\s*\(|write_text|write_bytes|Path\s*\(|dump\s*\(|shutil\.(?:copy|move)|os\.(?:replace|remove|unlink)|approvePolicyEdit|approveBlockRelease|approveCredentialWrite|recordTrust)\b/u;
const SCRIPT_RUNTIMES = new Set(["node", "python", "python3", "python2", "ruby", "perl", "php"]);

function expandShellPath(raw, env = process.env) {
  let value = String(raw || "").trim().replace(/^["']+|["']+$/gu, "");
  if (!value) return "";
  const home = env.HOME || env.USERPROFILE || os.homedir();
  if (value === "~") value = home;
  else if (value.startsWith("~/") || value.startsWith("~\\")) value = path.join(home, value.slice(2));
  value = value.replace(/\$(?:\{([A-Za-z_][A-Za-z0-9_]*)\}|([A-Za-z_][A-Za-z0-9_]*))/gu, (match, braced, bare) => {
    const key = braced || bare;
    if (key === "HOME" || key === "USERPROFILE") return home;
    return typeof env[key] === "string" && env[key].length > 0 ? env[key] : match;
  });
  return value;
}

function isDiscardRedirTarget(target) {
  return !target || target === "/dev/null" || target === "NUL" || target === "nul" || /^&\d+$/u.test(target) || target === "-";
}

/**
 * Scan unquoted characters of `segment` to extract ALL output redirection targets
 * including attached forms with no preceding whitespace (`echo '{}'>policy.json`,
 * `3>>file`, `&>file`, `<>file`).
 */
function extractRedirectTargets(segment) {
  const targets = [];
  const src = String(segment || "");
  let quote = null;
  for (let i = 0; i < src.length; i += 1) {
    const ch = src[i];
    if (quote) {
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      continue;
    }
    if (ch === "\\" && i + 1 < src.length) {
      i += 1;
      continue;
    }
    // Check redirection operators: >, >>, >|, &>, &>>, <> (optionally preceded by fd digits)
    const isAmpRedir = ch === "&" && src[i + 1] === ">";
    const isReadWriteRedir = ch === "<" && src[i + 1] === ">";
    const isOutRedir = ch === ">";
    if (!isAmpRedir && !isReadWriteRedir && !isOutRedir) continue;
    let pos = i + (isAmpRedir || isReadWriteRedir ? 2 : 1);
    if (src[pos] === ">" || src[pos] === "|") pos += 1;
    // Skip >&1 / >&2 fd duplications
    if (src[pos] === "&" && /\d/u.test(src[pos + 1] || "")) {
      i = pos + 1;
      continue;
    }
    while (pos < src.length && /[ \t]/u.test(src[pos])) pos += 1;
    if (pos >= src.length) break;
    let target = "";
    let tq = null;
    while (pos < src.length) {
      const c = src[pos];
      if (tq) {
        if (c === tq) tq = null;
        else target += c;
        pos += 1;
        continue;
      }
      if (c === "'" || c === '"') {
        tq = c;
        pos += 1;
        continue;
      }
      if (c === "\\" && pos + 1 < src.length) {
        target += src[pos + 1];
        pos += 2;
        continue;
      }
      if (/[\s;|&<>]/u.test(c)) break;
      target += c;
      pos += 1;
    }
    if (target && !isDiscardRedirTarget(target)) targets.push(target);
    i = pos - 1;
  }
  return targets;
}

function stripRedirectTokens(tokens) {
  const out = [];
  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i];
    if (/^(?:\d*>>?|\d*>\||&>>?|<>|<|<<|<<<)$/u.test(tok)) {
      i++;
      continue;
    }
    if (/^(?:\d*>>?|\d*>\||&>>?|<>|<).+$/u.test(tok)) continue;
    out.push(tok);
  }
  return out;
}

function extractInlineScript(tokens, index) {
  const args = tokens.slice(index + 1);
  for (let i = 0; i < args.length; i++) {
    const flag = args[i];
    if (/^(?:-e|-p|-c|--eval|--print)$/iu.test(flag) && args[i + 1]) return args[i + 1];
    if (/^--eval=(.+)$/iu.test(flag)) return flag.slice("--eval=".length);
  }
  return "";
}

function checkShellWrites(segment, tokens, index, base, ctx) {
  const env = ctx.env || process.env;
  const verdicts = [];
  const rawTargets = [...extractRedirectTargets(segment)];
  const cmdTokens = stripRedirectTokens(tokens.slice(index + 1));

  if (base === "tee" || base === "rm" || base === "unlink") {
    let flagsDone = false;
    for (const arg of cmdTokens) {
      if (!flagsDone && arg === "--") { flagsDone = true; continue; }
      if (!flagsDone && arg.startsWith("-") && arg !== "-") continue;
      if (!isDiscardRedirTarget(arg)) rawTargets.push(arg);
    }
  } else if (base === "cp" || base === "mv" || base === "install" || base === "ln") {
    let targetDir = "";
    const positionals = [];
    for (let i = 0; i < cmdTokens.length; i++) {
      const arg = cmdTokens[i];
      if (arg === "-t" || arg === "--target-directory") {
        targetDir = cmdTokens[++i] || "";
        continue;
      }
      if (arg.startsWith("--target-directory=")) {
        targetDir = arg.slice("--target-directory=".length);
        continue;
      }
      if (arg === "--") {
        positionals.push(...cmdTokens.slice(i + 1));
        break;
      }
      if (arg.startsWith("-")) continue;
      positionals.push(arg);
    }
    if (base === "mv") {
      // Moving a protected policy/trust/state file away also removes its protection.
      for (const src of positionals.slice(0, targetDir ? positionals.length : -1)) {
        if (!isDiscardRedirTarget(src)) rawTargets.push(src);
      }
    }
    if (targetDir) {
      for (const src of positionals) rawTargets.push(path.join(targetDir, path.basename(src)));
      rawTargets.push(targetDir);
    } else if (positionals.length >= 2) {
      const dest = positionals[positionals.length - 1];
      rawTargets.push(dest);
      const expandedDest = expandShellPath(dest, env);
      try {
        if (existsSync(path.resolve(ctx.cwd, expandedDest)) && lstatSync(path.resolve(ctx.cwd, expandedDest)).isDirectory()) {
          for (const src of positionals.slice(0, -1)) rawTargets.push(path.join(dest, path.basename(src)));
        }
      } catch { /* ignore stat errors */ }
    }
  } else if (base === "sed" || base === "perl") {
    const inPlace = cmdTokens.some((arg) => /^-i(?:\S*)?$|^--in-place(?:=.*)?$/u.test(arg));
    if (inPlace) {
      let skipNext = false;
      const positionals = [];
      for (const arg of cmdTokens) {
        if (skipNext) { skipNext = false; continue; }
        if (arg === "-e" || arg === "-f") { skipNext = true; continue; }
        if (arg.startsWith("-")) continue;
        positionals.push(arg);
      }
      const hasExprFlag = cmdTokens.some((arg) => arg === "-e" || arg === "-f");
      const files = hasExprFlag ? positionals : positionals.slice(1);
      rawTargets.push(...files);
    }
  } else if (base === "dd") {
    for (const arg of cmdTokens) {
      if (/^of=/iu.test(arg) && !/^of=\/dev\//iu.test(arg)) rawTargets.push(arg.slice(3));
    }
  }

  let inlineWrites = false;
  if (SCRIPT_RUNTIMES.has(base)) {
    const inlineCode = extractInlineScript(tokens, index);
    const hasStdinScript = /<<|<<</u.test(segment) || cmdTokens.includes("-");
    const codeSurface = inlineCode || (hasStdinScript ? (ctx.rawCommand || segment) : "");
    if (codeSurface && (INLINE_WRITE_OP_RE.test(codeSurface) || (hasStdinScript && SENSITIVE_INLINE_FILE_RE.test(codeSurface)))) {
      inlineWrites = true;
      if (SENSITIVE_INLINE_FILE_RE.test(codeSurface) || /\b(?:approvePolicyEdit|approveBlockRelease|approveCredentialWrite|recordTrust)\b/u.test(codeSurface)) {
        verdicts.push(makeVerdict("deny", "禁止通过内联/stdin 脚本改写守卫策略、信任库或编排状态"));
      }
    }
  }

  const dataDir = env.CRAFT_DATA_DIR;
  for (const rawTarget of rawTargets) {
    const expanded = expandShellPath(rawTarget, env);
    if (!expanded || isDiscardRedirTarget(expanded)) continue;
    const policyDeny = policyWriteDenial(expanded, ctx.cwd, { dataDir });
    if (policyDeny) {
      verdicts.push(makeVerdict("deny", policyDeny));
      continue;
    }
    const rel = normalizeRelPath(expanded, ctx.cwd);
    const protectedDeny = policyProtectedPathDenial(rel, ctx.cwd, env);
    if (protectedDeny) verdicts.push(makeVerdict("deny", protectedDeny));
  }

  if (rawTargets.length > 0 || inlineWrites) {
    const textToScan = ctx.rawCommand || segment;
    const credDeny = credentialWriteDenial(ctx.cwd, textToScan, { dataDir });
    if (credDeny) verdicts.push(makeVerdict("deny", credDeny));
  }

  return verdicts;
}

function checkProtectedCliTokens(tokens) {
  const hasDataDirOverride = tokens.some((tok) => /^CRAFT_DATA_DIR=/u.test(tok));
  for (let i = 0; i < tokens.length; i += 1) {
    const tokBase = baseName(tokens[i]);
    if (/^(?:craft-trust(?:\.mjs)?|trust-cli\.mjs)$/u.test(tokBase)) {
      const rest = tokens.slice(i + 1);
      if (hasDataDirOverride) {
        return makeVerdict("deny", "禁止 agent 覆写 CRAFT_DATA_DIR 调用 craft-trust");
      }
      if (rest.some((arg) => ["trust", "approve-policy", "approve-credential", "approve-block"].includes(arg))) {
        return makeVerdict("deny", "信任仓库、批准策略编辑、放行明文凭据写入和解除人工持有门需要用户在终端亲自授权");
      }
    }
    if (/^(?:craft-orchestrate(?:\.mjs)?|orchestrate\.mjs)$/u.test(tokBase)) {
      const rest = tokens.slice(i + 1);
      if (hasDataDirOverride) {
        return makeVerdict("deny", "禁止 agent 覆写 CRAFT_DATA_DIR 调用 orchestrate 绕过信任库授权");
      }
      if (rest.includes("--resolve-block")) {
        return makeVerdict("deny", "解除人工持有任务门禁（--resolve-block）需要用户在终端亲自授权并执行");
      }
      if ((rest.includes("record") || rest.includes("claim")) && rest.includes("--force")) {
        return makeVerdict("deny", "禁止 agent 对编排任务使用 --force 覆盖状态或人工持有门");
      }
    }
  }
  return null;
}

function inspectSegment(segment, ctx) {
  const tokens = tokenize(segment);
  if (!tokens.length) return null;
  const index = commandIndex(tokens);
  const base = baseName(tokens[index]);
  const verdicts = [];

  const sql = checkSql(segment, base, ctx);
  if (sql) verdicts.push(sql);

  if (SHELLS.has(base)) {
    const inner = shellInline(tokens, index);
    if (inner.trim()) {
      const nested = inspect(inner, ctx.cwd, ctx.env);
      if (nested) verdicts.push(nested);
    }
  }

  const protectedCli = checkProtectedCliTokens(tokens);
  if (protectedCli) return protectedCli;
  verdicts.push(...checkShellWrites(segment, tokens, index, base, ctx));
  if (/^(?:craft-ctx(?:\.mjs)?|cli\.[jt]s)$/u.test(base)) {
    const op = tokens[index + 1];
    const args = tokens.slice(index + 2);
    if ((['sync', 'restore', 'publish', 'curate'].includes(op) && args.includes('apply')) ||
        (op === 'documents-git' && args.some(word => ['commit', 'push'].includes(word)))) {
      verdicts.push(makeVerdict('ask', '请核对知识来源、写入目录、公开范围、提交或推送目标以及计划摘要后再确认执行'));
    }
  }
  if (base === "rm") verdicts.push(...checkRm(tokens, index + 1));
  else if (/^mkfs(\..*)?$/.test(base) || base === "mke2fs") {
    verdicts.push(makeVerdict("deny", `格式化文件系统（${base}）`));
  } else if (base === "dd") verdicts.push(...checkDd(tokens, index + 1));
  else if (base === "diskutil") {
    if (tokens.slice(index + 1).some((token) => /^(erase|zero|secureerase)/i.test(token))) {
      verdicts.push(makeVerdict("deny", "diskutil 擦除磁盘/卷"));
    }
  } else if (base === "format") {
    if (/^[a-zA-Z]:$/.test(tokens[index + 1] || "")) {
      verdicts.push(makeVerdict("deny", `格式化 Windows 盘符 ${tokens[index + 1]}`));
    }
  } else if (["shutdown", "reboot", "halt", "poweroff"].includes(base)) {
    verdicts.push(makeVerdict("deny", `关机/重启命令（${base}）`));
  } else if (base === "stop-computer" || base === "restart-computer") {
    verdicts.push(makeVerdict("deny", `PowerShell 关机/重启（${base}）`));
  } else if (base === "systemctl") {
    const args = tokens.slice(index + 1).map((token) => token.toLowerCase());
    if (args.some((arg) => ["reboot", "poweroff", "halt", "kexec"].includes(arg))) {
      verdicts.push(makeVerdict("deny", "systemctl 关机/重启"));
    }
  } else if (base === "git") verdicts.push(...checkGit(tokens, index + 1, ctx));
  else if (base === "kubectl") {
    if (tokens.slice(index + 1).some((token) => token.toLowerCase() === "delete")) {
      verdicts.push(makeVerdict("ask", "kubectl delete 会删除集群资源"));
    }
  } else if (base === "docker") verdicts.push(...checkDocker(tokens, index + 1));
  else if (base === "chmod") verdicts.push(...checkChmod(tokens, index + 1));
  else if (base === "chown") verdicts.push(...checkChown(tokens, index + 1));
  else if (base === "remove-item" || base === "ri") verdicts.push(...checkRemoveItem(tokens, index + 1));

  if (!verdicts.some((item) => item.level === "deny") && REDIRECT_BLOCK_DEVICE.test(segment)) {
    verdicts.push(makeVerdict("deny", "重定向到块设备"));
  }

  return pickWorst(verdicts);
}

/** Extract unquoted command/process substitutions ($(...), =(...), <(...), >(...), `...`) for recursive inspection. */
function extractSubstitutions(command) {
  const subs = [];
  const src = String(command || "");
  let singleQuoted = false;
  for (let i = 0; i < src.length; i += 1) {
    const ch = src[i];
    if (ch === "'" && (i === 0 || src[i - 1] !== "\\")) {
      singleQuoted = !singleQuoted;
      continue;
    }
    if (singleQuoted) continue;
    if (ch === "`") {
      const end = src.indexOf("`", i + 1);
      if (end > i + 1) {
        subs.push(src.slice(i + 1, end));
        i = end;
      }
      continue;
    }
    if ((ch === "$" || ch === "=" || ch === "<" || ch === ">") && src[i + 1] === "(") {
      let depth = 1;
      let j = i + 2;
      while (j < src.length && depth > 0) {
        if (src[j] === "(") depth += 1;
        else if (src[j] === ")") depth -= 1;
        j += 1;
      }
      if (depth === 0) {
        subs.push(src.slice(i + 2, j - 1));
        i = j - 1;
      }
    }
  }
  return subs;
}

/** 核心判定：返回最严重的 verdict，或 null（安全）。 */
export function inspect(rawCommand, cwd, env = process.env, depth = 0) {
  const command = deobfuscate(rawCommand);
  const verdicts = [];
  if (isForkBomb(command)) verdicts.push(makeVerdict("deny", "疑似 fork bomb"));
  if (depth < 4) {
    for (const sub of extractSubstitutions(command)) {
      if (!sub.trim()) continue;
      const nested = inspect(sub, cwd, env, depth + 1);
      if (nested) verdicts.push(nested);
    }
  }
  const ctx = {
    cwd,
    env,
    rawCommand: command,
    branch: undefined,
    sqlClient: false,
    branchOf() {
      if (this.branch === undefined) this.branch = currentBranch(this.cwd);
      return this.branch;
    },
  };
  const segments = splitSegments(command);
  // 管道里出现 SQL 客户端时（echo "DELETE FROM t" | sqlite3 db），整条命令按 SQL 语境判定。
  ctx.sqlClient = segments.some((segment) => {
    const tokens = tokenize(segment);
    return SQL_CLIENTS.has(baseName(tokens[commandIndex(tokens)] || ""));
  });
  for (const segment of segments) {
    const verdict = inspectSegment(segment, ctx);
    if (verdict) verdicts.push(verdict);
  }
  return pickWorst(verdicts);
}

function commandOf(toolInput, toolName) {
  if (!toolInput || typeof toolInput !== "object") return "";
  const command = typeof toolInput.command === "string"
    ? toolInput.command
    : (typeof toolInput.CommandLine === "string"
      ? toolInput.CommandLine
      : (typeof toolInput.cmd === "string" ? toolInput.cmd : ""));
  if (command.trim()) return command;
  if (toolName.toLowerCase() === "powershell" && typeof toolInput.script === "string") {
    return toolInput.script;
  }
  return "";
}

export function decide(input, options = {}) {
  const env = options.env || process.env;
  const isAntigravity = options.host === "antigravity" || input?.hookEventName === "PreToolUse" || Boolean(input?.toolCall);
  const isCodex = !isAntigravity && (
    options.host === "codex"
    || (!options.host && !env.CLAUDE_PLUGIN_ROOT && !env.CLAUDECODE && Boolean(env.CODEX_SANDBOX || env.CODEX_THREAD_ID))
  );
  const allowPayload = () => (isAntigravity ? {} : { continue: true });
  const mode = String(env.SC_BASH_GUARD ?? "").trim().toLowerCase();
  if (mode === "off") {
    log("SC_BASH_GUARD=off，放行全部命令");
    return allowPayload();
  }
  const event = input?.hook_event_name || input?.hookEventName || "Unknown";
  if (event !== "PreToolUse") {
    log(`${event}: 非 PreToolUse，放行`);
    return allowPayload();
  }
  const toolName = String(input?.tool_name || input?.toolCall?.name || "");
  if (!GUARDED_TOOLS.has(toolName.toLowerCase())) {
    log(`PreToolUse ${toolName || "(未知工具)"}: 非 Bash/PowerShell/run_command，放行`);
    return allowPayload();
  }
  const toolInput = input?.tool_input || input?.toolCall?.args;
  const command = commandOf(toolInput, toolName);
  if (!command.trim()) {
    log(`${toolName}: 无命令内容，放行`);
    return allowPayload();
  }
  const started = performance.now();
  const root = typeof input.cwd === "string" ? input.cwd : options.root || process.cwd();
  const cwd = path.resolve(root, typeof toolInput.workdir === "string" ? toolInput.workdir : ".");
  const verdict = inspect(command, cwd, env);
  const host = isAntigravity ? "antigravity" : (isCodex ? "codex" : undefined);
  if (!verdict) {
    log(`${toolName}: 命令安全，放行`);
    recordTrace({ plugin: "craft-super-code", cmd: "bash-guard", sessionId: input?.session_id || input?.sessionId || input?.conversationId, host, outcome: "ok", durationMs: performance.now() - started, repoRoot: cwd, metrics: { decision: "allow", tool: toolName.toLowerCase() } }, { env });
    return allowPayload();
  }
  if (verdict.level === "ask" && mode === "deny-only") {
    log(`SC_BASH_GUARD=deny-only：ask 降级放行（${verdict.reason}）`);
    recordTrace({ plugin: "craft-super-code", cmd: "bash-guard", sessionId: input?.session_id || input?.sessionId || input?.conversationId, host, outcome: "ok", durationMs: performance.now() - started, repoRoot: cwd, metrics: { decision: "allow_deny_only", tool: toolName.toLowerCase() } }, { env });
    return allowPayload();
  }
  if (isCodex && verdict.level === "ask" && input.session_id &&
      confirmCommand({ cwd, command, reason: verdict.reason })) {
    recordTrace({ plugin: "craft-super-code", cmd: "bash-guard", sessionId: input?.session_id || input?.sessionId || input?.conversationId, host, outcome: "ok",
      durationMs: performance.now() - started, repoRoot: cwd, metrics: { decision: "confirmed_once" } }, { env });
    return allowPayload();
  }
  const label = verdict.level === "deny" ? "已拒绝高危命令"
    : isCodex ? "未获得本次确认，已取消执行" : "请确认是否执行";
  const reason = `Super Code bash-guard: ${label}（${verdict.reason}）。`;
  log(label);
  recordTrace({
    plugin: "craft-super-code",
    cmd: "bash-guard", sessionId: input?.session_id || input?.sessionId || input?.conversationId,
    host,
    outcome: isCodex || verdict.level === "deny" ? "denied" : "asked",
    durationMs: performance.now() - started,
    repoRoot: cwd,
    metrics: { decision: isCodex && verdict.level === "ask" ? "deny" : verdict.level, tool: toolName.toLowerCase() },
  }, { env });
  if (isAntigravity) {
    return { decision: verdict.level, reason };
  }
  // Codex PreToolUse only accepts "allow" or "deny" (returning "ask" triggers a hook error).
  const permissionDecision = isCodex && verdict.level === "ask" ? "deny" : verdict.level;
  return {
    hookSpecificOutput: {
      hookEventName: "PreToolUse",
      permissionDecision,
      permissionDecisionReason: reason,
    },
  };
}

async function main() {
  let options;
  try {
    options = parseArgs(process.argv);
  } catch (error) {
    log(error instanceof UsageError ? error.message : String(error));
    process.exitCode = 2;
    return;
  }
  if (options.help) {
    printUsage();
    return;
  }
  try {
    const input = await readInput(options.payload);
    emit(decide(input || {}, { root: options.root, host: options.host }));
  } catch (error) {
    log(`hook 错误，fail-open: ${error && error.message ? error.message : error}`);
    emit(options.host === "antigravity" ? {} : { continue: true });
  }
}

const invokedDirectly =
  Boolean(process.argv[1])
  && existsSync(process.argv[1])
  && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)
  && path.basename(process.argv[1]) === "bash-guard.mjs";
if (invokedDirectly) {
  main();
}
