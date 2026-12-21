#!/usr/bin/env node
/**
 * review-package.mjs — 把一个 base..head 的 diff 打包成单文件，供 reviewer 读取。
 *
 * 目的：reviewer 只需要读一个 markdown 文件，不必把完整 diff 塞进主上下文。
 * 内容依次为：git log --oneline、git diff --stat、git diff --unified=10。
 * 超过 --max-bytes 时截断，并在文件头注明原始大小。
 *
 * 用法：
 *   node scripts/review-package.mjs --root DIR --base REF [--head HEAD]
 *                                   [--out FILE] [--max-bytes N] [--json]
 *   node scripts/review-package.mjs --help
 *
 * --out 默认 .tmp/craft/review-package.md；相对路径按 --root 解析，且必须位于 --root 内。
 *
 * 退出码：0 成功，1 检查失败/拒绝，2 用法/IO 错误（含非 git 仓库、base 不存在）。
 */

import { safePath } from './lib/tool-cli.mjs';
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const DEFAULT_MAX_BYTES = 200000;
const DEFAULT_OUT = path.join('.tmp', 'craft', 'review-package.md');
const GIT_TIMEOUT_MS = 60000;
const GIT_MAX_BUFFER = 128 * 1024 * 1024;

class UsageError extends Error {}

function usage() {
  return `review-package.mjs — 把 base..head 的 diff 打包成单文件 markdown

用法：
  node scripts/review-package.mjs --root DIR --base REF [--head HEAD]
                                  [--out FILE] [--max-bytes N] [--json]
  node scripts/review-package.mjs --help

选项：
  --root DIR      项目根目录（默认当前目录）
  --base REF      对比基线（必填，如 main、HEAD~1、某个 sha）
  --head REF      对比终点（默认 HEAD）
  --out FILE      输出文件（默认 .tmp/craft/review-package.md，必须在 --root 内）
  --max-bytes N   内容上限（默认 ${DEFAULT_MAX_BYTES}），超出则截断并在文件头注明
  --json          在 stdout 输出单行 JSON 摘要
  --help          显示本帮助

退出码：0 成功，1 检查失败/拒绝，2 用法/IO 错误（含非 git 仓库、base 不存在）。`;
}

function log(message) {
  try {
    process.stderr.write(`[super-code review-package] ${message}\n`);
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
    maxBytes: DEFAULT_MAX_BYTES,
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
      case "--max-bytes": {
        const raw = argv[++i];
        if (raw === undefined) throw new UsageError("--max-bytes 需要一个值");
        const value = Number(raw);
        if (!Number.isInteger(value) || value < 1) throw new UsageError("--max-bytes 必须是 >= 1 的整数");
        args.maxBytes = value;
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

/** --out 相对路径按 root 解析；最终必须落在 root 内。 */
function resolveOut(root, raw) {
  const resolved = raw ? path.resolve(root, raw) : path.join(root, DEFAULT_OUT);
  if (!isWithin(resolved, root)) {
    throw new UsageError("--out 必须位于 --root 目录内");
  }
  return resolved;
}

/** 在 root 下运行 git；不抛异常，由调用方决定如何处理失败。 */
function git(root, args) {
  const result = spawnSync("git", args, {
    cwd: root,
    encoding: "utf8",
    timeout: GIT_TIMEOUT_MS,
    maxBuffer: GIT_MAX_BUFFER,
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

function countLines(text) {
  return text.split(/\r?\n/).filter((line) => line.trim() !== "").length;
}

/** 反引号围栏长度随内容中最长的反引号串自适应，避免 diff 里的 ``` 提前收尾。 */
function fence(body, lang = "") {
  const longest = Math.max(0, ...(String(body).match(/`+/g) || []).map((run) => run.length));
  const ticks = "`".repeat(Math.max(3, longest + 1));
  const content = String(body).replace(/\s+$/, "");
  return `${ticks}${lang}\n${content}\n${ticks}\n`;
}

/** 按 UTF-8 字节安全截断，不切断多字节字符。 */
function cutUtf8(text, maxBytes) {
  const buffer = Buffer.from(text, "utf8");
  if (buffer.length <= maxBytes) return text;
  let end = maxBytes;
  while (end > 0 && (buffer[end] & 0xc0) === 0x80) end -= 1;
  return buffer.subarray(0, end).toString("utf8");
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
    if (!args.base) throw new UsageError("review-package 需要 --base REF");
    ensureGitRepo(root);
    const baseSha = resolveCommit(root, args.base, "--base");
    const headSha = resolveCommit(root, args.head, "--head");
    const range = `${baseSha}..${headSha}`;

    const logText = requireGitOutput(root, ["log", "--oneline", "--no-color", range], "git log");
    const statText = requireGitOutput(root, ["diff", "--stat", "--no-color", range], "git diff --stat");
    const diffText = requireGitOutput(
      root,
      ["diff", "--unified=10", "--no-color", "--no-ext-diff", "--no-textconv", range],
      "git diff",
    );
    const nameOnly = requireGitOutput(root, ["diff", "--name-only", range], "git diff --name-only");

    const commits = countLines(logText);
    const filesChanged = countLines(nameOnly);

    const header = [
      "# Review package",
      "",
      `- root: ${root}`,
      `- base: ${args.base} (${baseSha})`,
      `- head: ${args.head} (${headSha})`,
      `- generated_at: ${new Date().toISOString()}`,
      `- commits: ${commits}`,
      `- files_changed: ${filesChanged}`,
      "",
    ].join("\n");

    const body = [
      header,
      "## Commits",
      "",
      `\`git log --oneline ${args.base}..${args.head}\``,
      "",
      fence(logText || "(无提交)"),
      "",
      "## Diff stat",
      "",
      fence(statText || "(无改动)"),
      "",
      "## Diff (unified=10)",
      "",
      fence(diffText || "(无改动)", "diff"),
    ].join("\n");

    const originalBytes = Buffer.byteLength(body, "utf8");
    let finalText = body;
    let truncated = false;
    if (originalBytes > args.maxBytes) {
      truncated = true;
      const note = `> 已截断：原始内容 ${originalBytes} 字节，超过 --max-bytes=${args.maxBytes} 上限，下方内容不完整。\n\n`;
      const noteBytes = Buffer.byteLength(note, "utf8");
      finalText = noteBytes >= args.maxBytes
        ? cutUtf8(note, args.maxBytes)
        : note + cutUtf8(body, args.maxBytes - noteBytes);
    }

    const outPath = resolveOut(root, args.out);
    safePath(root, outPath);
    fs.mkdirSync(path.dirname(outPath), { recursive: true });
    fs.writeFileSync(outPath, finalText, "utf8");

    const bytes = Buffer.byteLength(finalText, "utf8");
    const relative = path.relative(root, outPath).split(path.sep).join("/");
    if (args.json) {
      printJson({ ok: true, path: relative, bytes, truncated, commits, files_changed: filesChanged });
    } else {
      process.stdout.write(
        `review-package: 已写入 ${relative}（${bytes} bytes, commits=${commits}, files=${filesChanged}${truncated ? ", 已截断" : ""}）\n`,
      );
    }
    return 0;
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
