#!/usr/bin/env node
/**
 * pr-evidence.mjs — 绑定 commit/tree 的证据回执（PR evidence receipt）。
 *
 * 用途：把「在哪个 commit/tree 上跑了哪些命令、结果如何」固化成可校验的 JSON
 * 回执（schema: super-code.pr-evidence.v1）。回执里的命令由人显式传入
 * （可重复 --command），脚本只负责执行、计时并哈希输出，不做任何推断。
 * --verify 时会重算当前仓库的 head/tree 并与回执比对，不一致即失败。
 *
 * 用法：
 *   node scripts/pr-evidence.mjs --root DIR [--base REF] [--head HEAD] [--out FILE]
 *                                [--command "cmd"]... [--verify FILE] [--json]
 *   node scripts/pr-evidence.mjs --help
 *
 * 说明：
 *   - base 默认 HEAD~1（仓库只有一个 commit 时退回空树；无 commit 则报错）；
 *     head 默认 HEAD。
 *   - 每个 --command 通过平台 shell 在 --root 下执行，记录
 *     { command, exit_code, duration_ms, stdout_sha256, stderr_sha256 }。
 *   - --out 默认 .super-code/pr-evidence.json，必须位于 --root 内。
 *   - 有任何命令非零退出时仍然写回执（回执是证据），但进程退出 1。
 *
 * 退出码：0 成功/pass，1 检查失败或拒绝（命令失败或 --verify 不一致），2 用法/IO 错误。
 */

import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";

const SCHEMA = "super-code.pr-evidence.v1";
const DEFAULT_OUT = path.join(".super-code", "pr-evidence.json");
const EMPTY_TREE = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";
const GIT_TIMEOUT_MS = 60000;
const COMMAND_TIMEOUT_MS = 300000;
const COMMAND_MAX_BUFFER = 64 * 1024 * 1024;

class UsageError extends Error {}

function usage() {
  return `pr-evidence.mjs — 绑定 commit/tree 的证据回执

用法：
  node scripts/pr-evidence.mjs --root DIR [--base REF] [--head HEAD] [--out FILE]
                               [--command "cmd"]... [--verify FILE] [--json]
  node scripts/pr-evidence.mjs --help

选项：
  --root DIR       项目根目录（默认当前目录）
  --base REF       对比基线（默认 HEAD~1；单 commit 仓库用空树）
  --head REF       回执绑定的终点（默认 HEAD）
  --out FILE       回执输出（默认 .super-code/pr-evidence.json，必须在 --root 内）
  --command "cmd"  要执行并记录的命令，可重复；由人显式传入
  --verify FILE    重算当前 head/tree 并与 FILE 中的回执比对，不一致退出 1
  --json           在 stdout 输出单行 JSON
  --help           显示本帮助

schema: ${SCHEMA}

退出码：0 成功/pass，1 检查失败或拒绝，2 用法/IO 错误。`;
}

function log(message) {
  try {
    process.stderr.write(`[super-code pr-evidence] ${message}\n`);
  } catch {
    // stderr 不可用时无需处理
  }
}

function printJson(value) {
  process.stdout.write(`${JSON.stringify(value)}\n`);
}

function parseArgs(argv) {
  const args = {
    root: process.cwd(),
    base: null,
    head: "HEAD",
    out: null,
    commands: [],
    verify: null,
    json: false,
    help: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    switch (arg) {
      case "--root":
        args.root = argv[++i];
        if (!args.root) throw new UsageError("--root 需要一个值");
        break;
      case "--base":
        args.base = argv[++i];
        if (args.base === undefined) throw new UsageError("--base 需要一个值");
        break;
      case "--head":
        args.head = argv[++i];
        if (args.head === undefined) throw new UsageError("--head 需要一个值");
        break;
      case "--out":
        args.out = argv[++i];
        if (args.out === undefined) throw new UsageError("--out 需要一个值");
        break;
      case "--command": {
        const command = argv[++i];
        if (command === undefined) throw new UsageError("--command 需要一个值");
        if (!command.trim()) throw new UsageError("--command 不能为空");
        args.commands.push(command);
        break;
      }
      case "--verify":
        args.verify = argv[++i];
        if (args.verify === undefined) throw new UsageError("--verify 需要一个值");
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

/** --out 相对路径按 root 解析；最终必须落在 root 内。 */
function resolveOut(root, raw) {
  const resolved = raw ? path.resolve(root, raw) : path.join(root, DEFAULT_OUT);
  if (!isWithin(resolved, root)) {
    throw new UsageError("--out 必须位于 --root 目录内");
  }
  return resolved;
}

function git(root, args) {
  const result = spawnSync("git", args, {
    cwd: root,
    encoding: "utf8",
    timeout: GIT_TIMEOUT_MS,
    maxBuffer: 16 * 1024 * 1024,
    windowsHide: true,
  });
  return {
    ok: !result.error && result.status === 0,
    status: result.status,
    stdout: String(result.stdout || ""),
    stderr: String(result.stderr || ""),
    error: result.error ? String(result.error.message) : null,
  };
}

function ensureGitRepo(root) {
  const probe = git(root, ["rev-parse", "--is-inside-work-tree"]);
  if (probe.error) throw new UsageError(`无法执行 git：${probe.error}`);
  if (!probe.ok || probe.stdout.trim() !== "true") {
    throw new UsageError(`不是 git 仓库：${root}`);
  }
}

function resolveCommit(root, ref, label) {
  const result = git(root, ["rev-parse", "--verify", "--quiet", `${ref}^{commit}`]);
  if (result.error) throw new UsageError(`无法执行 git：${result.error}`);
  if (!result.ok || !result.stdout.trim()) {
    throw new UsageError(`${label} 不存在：${ref}`);
  }
  return result.stdout.trim();
}

function requireGitOutput(root, args, label) {
  const result = git(root, args);
  if (result.error) throw new UsageError(`无法执行 git：${result.error}`);
  if (!result.ok) {
    throw new UsageError(`${label} 失败（git ${args.join(" ")}）：${result.stderr.trim() || `exit ${result.status}`}`);
  }
  return result.stdout;
}

function sha256(text) {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

/** 执行一条人给定的命令；always 返回记录，不抛异常。 */
function runCommand(root, command) {
  const started = Date.now();
  const result = spawnSync(command, {
    shell: true,
    cwd: root,
    encoding: "utf8",
    timeout: COMMAND_TIMEOUT_MS,
    maxBuffer: COMMAND_MAX_BUFFER,
    windowsHide: true,
  });
  const duration = Date.now() - started;
  const stdout = String(result.stdout || "");
  const stderr = String(result.stderr || "");
  const exitCode = result.error ? 1 : result.status === null ? 1 : result.status;
  return {
    command,
    exit_code: exitCode,
    duration_ms: duration,
    stdout_sha256: sha256(stdout),
    stderr_sha256: sha256(stderr),
    ...(result.error ? { error: String(result.error.message) } : {}),
  };
}

/** base 的兜底：默认 HEAD~1，单 commit 仓库用空树。 */
function resolveBase(root, raw) {
  if (raw) return resolveCommit(root, raw, "--base");
  const parent = resolveCommitSafe(root, "HEAD~1");
  if (parent) return parent;
  const count = git(root, ["rev-list", "--count", "HEAD"]);
  if (!count.ok) throw new UsageError("仓库还没有任何 commit，无法确定 --base");
  return EMPTY_TREE;
}

function resolveCommitSafe(root, ref) {
  const result = git(root, ["rev-parse", "--verify", "--quiet", `${ref}^{commit}`]);
  return result.ok && result.stdout.trim() ? result.stdout.trim() : null;
}

function buildReceipt(root, args) {
  ensureGitRepo(root);
  const headSha = resolveCommit(root, args.head, "--head");
  const baseSha = resolveBase(root, args.base);
  const treeSha = requireGitOutput(root, ["rev-parse", `${headSha}^{tree}`], "git rev-parse tree").trim();
  const changedText = requireGitOutput(
    root,
    ["diff", "--name-only", `${baseSha}..${headSha}`],
    "git diff --name-only",
  );
  const changedFiles = changedText.split(/\r?\n/).filter((line) => line.trim() !== "");
  const commands = args.commands.map((command) => runCommand(root, command));
  return {
    schema: SCHEMA,
    head: headSha,
    tree: treeSha,
    base: baseSha,
    changed_files: changedFiles,
    generated_at: new Date().toISOString(),
    commands: commands.map(({ error, ...rest }) => (error ? { ...rest, error } : rest)),
    ok: commands.every((entry) => entry.exit_code === 0),
  };
}

function readReceipt(filePath) {
  if (!fs.existsSync(filePath)) throw new UsageError(`回执文件不存在：${filePath}`);
  let parsed;
  try {
    parsed = JSON.parse(fs.readFileSync(filePath, "utf8"));
  } catch (err) {
    throw new UsageError(`回执不是合法 JSON：${err.message}`);
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new UsageError("回执必须是 JSON 对象");
  }
  if (parsed.schema !== SCHEMA) {
    throw new UsageError(`回执 schema 不是 ${SCHEMA}`);
  }
  return parsed;
}

function cmdVerify(root, args) {
  const receiptPath = path.resolve(root, args.verify);
  const receipt = readReceipt(receiptPath);
  ensureGitRepo(root);
  const currentHead = resolveCommit(root, "HEAD", "HEAD");
  const currentTree = requireGitOutput(root, ["rev-parse", "HEAD^{tree}"], "git rev-parse tree").trim();
  const problems = [];
  if (receipt.head !== currentHead) {
    problems.push(`head 不一致：回执 ${receipt.head}，当前 ${currentHead}`);
  }
  if (receipt.tree !== currentTree) {
    problems.push(`tree 不一致：回执 ${receipt.tree}，当前 ${currentTree}`);
  }
  const result = { ok: problems.length === 0, path: path.relative(root, receiptPath).split(path.sep).join("/"), head: currentHead, tree: currentTree, problems };
  if (args.json) printJson(result);
  else if (result.ok) process.stdout.write(`pr-evidence: 回执与当前仓库一致（head=${currentHead}, tree=${currentTree}）\n`);
  else for (const problem of problems) log(problem);
  return result.ok ? 0 : 1;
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
    if (args.verify) return cmdVerify(root, args);

    const receipt = buildReceipt(root, args);
    const outPath = resolveOut(root, args.out);
    fs.mkdirSync(path.dirname(outPath), { recursive: true });
    fs.writeFileSync(outPath, `${JSON.stringify(receipt, null, 2)}\n`, "utf8");
    const relative = path.relative(root, outPath).split(path.sep).join("/");

    if (args.json) {
      printJson({ ok: receipt.ok, path: relative, head: receipt.head, tree: receipt.tree, base: receipt.base, changed_files: receipt.changed_files.length, commands: receipt.commands.length });
    } else {
      process.stdout.write(
        `pr-evidence: 已写入 ${relative}（head=${receipt.head.slice(0, 12)}, tree=${receipt.tree.slice(0, 12)}, base=${receipt.base.slice(0, 12)}, files=${receipt.changed_files.length}, commands=${receipt.commands.length}）\n`,
      );
    }
    if (!receipt.ok) {
      for (const entry of receipt.commands.filter((item) => item.exit_code !== 0)) {
        log(`命令失败（exit ${entry.exit_code}）：${entry.command}`);
      }
    }
    return receipt.ok ? 0 : 1;
  } catch (err) {
    if (err instanceof UsageError) {
      log(err.message);
      log(usage());
      return 2;
    }
    log(`意外错误：${err && err.stack ? err.stack : err}`);
    return 2;
  }
}

const invokedDirectly =
  Boolean(process.argv[1]) && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (invokedDirectly) {
  process.exitCode = main();
}
