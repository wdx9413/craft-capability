#!/usr/bin/env node
/**
 * handoff.mjs — 跨 session 交接清单工具（上下文压缩 / 换人 / 跨天续作）。
 *
 * 交接清单只描述"此刻到哪了"，不替代需求说明。生成的 Markdown 带固定 frontmatter
 * 与六个固定节，外加自动采集的工作区上下文快照；未提供的正文内容写占位符，
 * 绝不编造。活动索引与归档在工作树私有状态目录下，兼容读取旧仓库索引。
 *
 * Usage:
 *   node scripts/handoff.mjs generate --root DIR [--reason context-threshold|compact|manual|handover]
 *                                     [--data '<json>'] [--output PATH] [--json]
 *   node scripts/handoff.mjs validate --root DIR [--input PATH] [--json]
 *   node scripts/handoff.mjs resume --root DIR [--json]
 *   node scripts/handoff.mjs clear --root DIR [--json]
 *   node scripts/handoff.mjs --help
 *
 * Exit codes: 0 = 成功/pass（resume 无有效交接也返回 0 并输出 null）,
 * 1 = 检查失败或拒绝, 2 = 用法/IO 错误。
 */

import { atomic } from './lib/worktree-snapshot.mjs';
import { findRuntimeFile, resolveRuntimeStatePath } from './lib/runtime-paths.mjs';
import { readLoopState } from './craft-loop.mjs';
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";

import { validBrief } from './lib/task-brief.mjs';

const SCHEMA = "super-code.handoff.v1";
const DEFAULT_REASON = "manual";
export const VALID_REASONS = ['context-threshold', 'compact', 'manual', 'handover'];
const LEGACY_INDEX_PATH = path.join(".super-code", "handoff-index.json");
function defaultOutputPath(root) { return resolveRuntimeStatePath(root, "handoff", "handoff.md"); }
function indexFilePathFor(root) { return resolveRuntimeStatePath(root, "handoff-index.json"); }
function archiveDirFor(root) { return resolveRuntimeStatePath(root, "handoff", "archive"); }
const FRESHNESS_MS = 24 * 60 * 60 * 1000; // 24 小时
const PLACEHOLDER = "- (待补充)";
const SECTION_KEYS = ["goal", "done", "next", "decided", "open", "watch_out"];
const SECTION_HEADINGS = {
  goal: "Goal",
  done: "Done",
  next: "Next",
  decided: "Decided",
  open: "Open",
  watch_out: "Watch out",
};
const SECTION_ORDER = ["goal", "done", "next", "decided", "open", "watch_out"];
const REQUIRED_SECTIONS = ["Goal", "Done", "Next", "Decided", "Open", "Watch out", "Context snapshot"];
const FRONTMATTER_FIELDS = ['schema', 'reason', 'status', 'generated_at', 'branch', 'head'];

class UsageError extends Error {}

function usage() {
  return `handoff.mjs — 跨 session 交接清单工具

Usage:
  node scripts/handoff.mjs generate --root DIR [--reason REASON] [--data '<json>'] [--output PATH] [--json]
  node scripts/handoff.mjs validate --root DIR [--input PATH] [--json]
  node scripts/handoff.mjs resume --root DIR [--json]
  node scripts/handoff.mjs clear --root DIR [--json]
  node scripts/handoff.mjs --help

REASON: context-threshold | compact | manual | handover（默认 manual）
默认输出: <CRAFT_DATA_DIR>/projects/<slug>/worktrees/<wt>/tmp/handoff/handoff.md
索引:     <CRAFT_DATA_DIR>/projects/<slug>/worktrees/<wt>/tmp/handoff-index.json

Exit codes: 0 成功/pass, 1 检查失败或拒绝, 2 用法/IO 错误。`;
}

function parseArgs(argv) {
  // --help / -h 可出现在任意位置（含首个参数，此时没有子命令）。
  if (argv.length === 0 || argv[0] === "--help" || argv[0] === "-h") {
    return { command: null, root: process.cwd(), reason: DEFAULT_REASON, data: null, output: null, input: null, json: false, help: true };
  }
  const [command, ...rest] = argv;
  const args = { command, root: process.cwd(), reason: DEFAULT_REASON, data: null, output: null, input: null, json: false, help: false };
  for (let i = 0; i < rest.length; i += 1) {
    const arg = rest[i];
    switch (arg) {
      case "--root":
        args.root = rest[++i];
        if (!args.root) throw new UsageError("--root 需要一个值");
        break;
      case "--reason":
        args.reason = rest[++i];
        if (!args.reason) throw new UsageError("--reason 需要一个值");
        if (!VALID_REASONS.includes(args.reason)) {
          throw new UsageError(`--reason 必须是 ${VALID_REASONS.join(" | ")} 之一`);
        }
        break;
      case "--data":
        args.data = rest[++i];
        if (args.data === undefined) throw new UsageError("--data 需要一个值");
        break;
      case "--output":
        args.output = rest[++i];
        if (!args.output) throw new UsageError("--output 需要一个值");
        break;
      case "--input":
        args.input = rest[++i];
        if (!args.input) throw new UsageError("--input 需要一个值");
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

function log(message) {
  try {
    process.stderr.write(`[super-code handoff] ${message}\n`);
  } catch {
    // stderr 不可用时无需处理
  }
}

function parseData(raw) {
  if (!raw) return {};
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    throw new UsageError(`--data 不是合法 JSON: ${err.message}`);
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new UsageError("--data 必须是一个 JSON 对象");
  }
  return parsed;
}

function readJsonFile(filePath) {
  try {
    const parsed = JSON.parse(fs.readFileSync(filePath, "utf8"));
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function writeJsonFile(filePath, value) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
  atomic(filePath, `${JSON.stringify(value, null, 2)}\n`);
}

/** 在 root 下运行 git 子命令；失败或不可用时返回 null（调用方写 unavailable）。 */
function gitValue(root, args) {
  try {
    const result = spawnSync("git", args, {
      cwd: root,
      encoding: "utf8",
      timeout: 5000,
      windowsHide: true,
      maxBuffer: 2 * 1024 * 1024,
    });
    if (result.error || result.status !== 0) return null;
    return String(result.stdout || "").trim();
  } catch {
    return null;
  }
}

/** 自动采集工作区上下文快照；每个来源失败都写 unavailable，绝不编造。 */
export function collectSnapshot(root) {
  let branch = "unavailable";
  let head = "unavailable";
  let uncommitted = "unavailable";
  // Single git call via porcelain v2 returns branch, HEAD OID, and dirty entries in 1 subprocess instead of 3.
  const v2 = gitValue(root, ["status", "--porcelain=v2", "--branch"]);
  if (v2 !== null) {
    const dirtyLines = [];
    for (const line of v2.split(/\r?\n/u)) {
      if (!line) continue;
      if (line.startsWith("# branch.oid ")) {
        const oid = line.slice("# branch.oid ".length).trim();
        head = oid === "(initial)" ? "unavailable" : oid;
      } else if (line.startsWith("# branch.head ")) {
        const b = line.slice("# branch.head ".length).trim();
        branch = b === "(detached)" ? "HEAD" : b;
      } else if (line.startsWith("# ")) {
        continue;
      } else if (line.startsWith("? ")) {
        dirtyLines.push(`?? ${line.slice(2)}`);
      } else if (line.startsWith("1 ") || line.startsWith("2 ")) {
        const parts = line.split(" ");
        const xy = (parts[1] || "??").replace(/\./gu, " ");
        const filePath = line.startsWith("2 ") ? parts.slice(9).join(" ").split("\t")[0] : parts.slice(8).join(" ");
        dirtyLines.push(`${xy} ${filePath}`);
      } else if (line.startsWith("u ")) {
        const parts = line.split(" ");
        const xy = parts[1] || "UU";
        dirtyLines.push(`${xy} ${parts.slice(10).join(" ")}`);
      }
    }
    uncommitted = dirtyLines.length === 0 ? "(clean)" : dirtyLines.join("\n");
  }

  const loopState = readLoopState(root);
  const loop = loopState
    ? {
        status: loopState.status ?? "unavailable",
        iteration: loopState.iteration ?? "unavailable",
        promise: loopState.completionPromise ?? loopState.promise ?? "unavailable",
      }
    : { status: "unavailable", iteration: "unavailable", promise: "unavailable" };

  const task = readJsonFile(findRuntimeFile(root, 'task-gate.json'));
  const mode = task?.mode === 'manual' ? 'manual' : 'auto';

  return {
    branch,
    head,
    uncommitted,
    loop,
    mode,
  };
}

function yamlScalar(value) {
  const text = value === null || value === undefined ? "" : String(value);
  return `"${text.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/\r?\n/g, " ")}"`;
}

function renderSection(key) {
  const heading = SECTION_HEADINGS[key];
  return `## ${heading}\n\n${PLACEHOLDER}`;
}

/** 把 data 中覆盖的正文值渲染成列表；未提供的节写占位符。 */
function bodyFromData(data = {}) {
  const sections = [];
  for (const key of SECTION_ORDER) {
    const value = data[key];
    if (value === undefined || value === null || value === "" || (Array.isArray(value) && value.length === 0)) {
      sections.push(renderSection(key));
      continue;
    }
    const items = Array.isArray(value) ? value : [value];
    const lines = items
      .filter((item) => item !== null && item !== undefined && String(item).trim() !== "")
      .map((item) => String(item).replace(/\r?\n/g, " ").trim());
    // 字符串作为正文段落；数组作为列表项。
    const body = Array.isArray(value) ? lines.map((line) => `- ${line}`).join("\n") : lines.join("\n");
    sections.push(`## ${SECTION_HEADINGS[key]}\n\n${body || PLACEHOLDER}`);
  }
  return sections.join("\n\n");
}

function renderSnapshot(snapshot) {
  const lines = [
    `- Git 分支: ${snapshot.branch}`,
    `- Git HEAD: ${snapshot.head}`,
    `- 未提交文件 (git status --porcelain): ${snapshot.uncommitted}`,
    `- Loop 状态: ${snapshot.loop.status}; 迭代: ${snapshot.loop.iteration}; promise: ${snapshot.loop.promise}`,
    `- Mode: ${snapshot.mode}`,
  ];
  return `## Context snapshot\n\n${lines.join("\n")}`;
}

/** 生成交接文档文本。generated_at 可由 data 提供以保证测试确定性。 */
export function renderHandoff({ root, reason, data = {}, now = () => new Date().toISOString() }) {
  const snapshot = collectSnapshot(root);
  const generatedAt = data.generated_at ? String(data.generated_at) : now();
  const frontmatter = [
    "---",
    `schema: ${yamlScalar(SCHEMA)}`,
    `reason: ${yamlScalar(reason)}`,
    `status: ${yamlScalar("active")}`,
    `generated_at: ${yamlScalar(generatedAt)}`,
    `mode: ${yamlScalar(snapshot.mode)}`,
    `branch: ${yamlScalar(data.branch ?? snapshot.branch)}`,
    `head: ${yamlScalar(data.head ?? snapshot.head)}`,
    "---",
  ];
  return {
    content: `${frontmatter.join("\n")}\n\n${bodyFromData(data)}\n\n${renderSnapshot(snapshot)}\n`,
    generatedAt,
    snapshot,
  };
}

function parseFrontmatter(content) {
  const lines = String(content || "").split(/\r?\n/);
  if (lines[0] !== "---") return null;
  const end = lines.indexOf("---", 1);
  if (end === -1) return null;
  const result = {};
  for (const line of lines.slice(1, end)) {
    const match = /^([A-Za-z0-9_]+):\s*(.*)$/.exec(line);
    if (!match) continue;
    let value = match[2].trim();
    if (value.startsWith('"') && value.endsWith('"')) {
      value = value.slice(1, -1).replace(/\\"/g, '"').replace(/\\\\/g, "\\");
    }
    result[match[1]] = value;
  }
  return result;
}

/** 校验交接文档结构。返回 { ok, errors }，不抛异常。 */
export function validateContent(content) {
  const errors = [];
  const text = String(content || "");
  if (validBrief(text)) return { ok: true, errors: [] };
  // Accept rich Markdown handoff format (with `# ` heading, timestamp/drift header, and `## ` section(s))
  if (/^#\s+\S/u.test(text.trim()) && /生成时间|Timestamp/iu.test(text) && /^##\s+\S/mu.test(text)) {
    return { ok: true, errors: [] };
  }
  const frontmatter = parseFrontmatter(text);
  if (!frontmatter) {
    errors.push("缺少 frontmatter（必须以 --- 包裹）");
  } else {
    for (const field of FRONTMATTER_FIELDS) {
      if (frontmatter[field] === undefined || frontmatter[field] === "") {
        errors.push(`frontmatter 缺少字段: ${field}`);
      }
    }
    if (frontmatter.schema !== SCHEMA) errors.push(`frontmatter.schema 必须为 ${SCHEMA}`);
    if (frontmatter.status !== "active") errors.push('frontmatter.status 必须为 "active"');
    if (frontmatter.generated_at && Number.isNaN(Date.parse(frontmatter.generated_at))) {
      errors.push("frontmatter.generated_at 不是合法 ISO 时间");
    }
  }
  for (const section of REQUIRED_SECTIONS) {
    const match = new RegExp(`^##\\s+${section.replace(/ /g, "\\s+")}\\s*$`, "m").exec(text);
    if (!match) {
      errors.push(`缺少必需节: ## ${section}`);
      continue;
    }
    const after = text.slice(match.index + match[0].length);
    const body = after.split(/^##\s+/m)[0].trim();
    if (!body) errors.push(`节内容为空: ## ${section}`);
  }
  return { ok: errors.length === 0, errors };
}

function safeInside(baseDir, target) {
  const base = path.resolve(baseDir);
  const abs = path.resolve(target);
  if (!isWithin(abs, base)) return null;
  const rel = path.relative(base, abs);
  let cursor = base;
  for (const part of rel.split(path.sep).filter(Boolean)) {
    cursor = path.join(cursor, part);
    if (fs.lstatSync(cursor, { throwIfNoEntry: false })?.isSymbolicLink()) return null;
  }
  return abs;
}

function resolveHandoffTarget(root, target) {
  const inside = safeInside(resolveRuntimeStatePath(root), target);
  if (inside) return inside;
  if (!safeInside(root, target)) return null;
  return safeInside(path.join(root, '.tmp', 'craft'), target) || safeInside(path.join(root, '.super-code'), target);
}

function indexFilePath(index, root) {
  const raw = index?.path;
  const target = raw ? (path.isAbsolute(raw) ? path.resolve(raw) : path.resolve(root, raw)) : defaultOutputPath(root);
  return resolveHandoffTarget(root, target);
}

function readIndex(root) {
  const primary = indexFilePathFor(root);
  const file = fs.lstatSync(primary, { throwIfNoEntry: false }) ? primary : safeInside(root, path.join(root, LEGACY_INDEX_PATH));
  const stat = file && fs.lstatSync(file, { throwIfNoEntry: false });
  return stat?.isFile() && stat.size <= 64 * 1024 ? readJsonFile(file) : null;
}

function writeIndex(root, entry) {
  writeJsonFile(indexFilePathFor(root), entry);
}

/** Older bootstrap pointers may have headings without structured frontmatter. */
export function readIndexedHandoff(root) {
  const index = readIndex(root);
  if (index?.status !== 'active' || typeof index.path !== 'string' || !index.path) return null;
  const filePath = indexFilePath(index, root);
  const stat = filePath && fs.lstatSync(filePath, { throwIfNoEntry: false });
  if (!stat?.isFile() || stat.size > 512 * 1024) return null;
  return { filePath, content: fs.readFileSync(filePath, 'utf8'), index };
}

export function readActiveHandoff(root) {
  const active = readIndexedHandoff(root);
  if (!active) return null;
  const frontmatter = parseFrontmatter(active.content);
  if (frontmatter?.status !== 'active') return null;
  return { ...active, frontmatter };
}

function isFresh(generatedAt, nowMs = Date.now()) {
  const timestamp = Date.parse(String(generatedAt || ""));
  if (Number.isNaN(timestamp)) return false;
  return nowMs - timestamp >= 0 && nowMs - timestamp <= FRESHNESS_MS;
}

/** 交接文档是否 active 且新鲜（24h 内），供 context-guard 使用。 */
export function hasFreshHandoff(root, nowMs = Date.now()) {
  const active = readActiveHandoff(root);
  return Boolean(active && isFresh(active.frontmatter.generated_at, nowMs));
}

function emit(result, asJson) {
  if (asJson) {
    process.stdout.write(`${JSON.stringify(result)}\n`);
    return;
  }
  if (result && result.ok === false) {
    for (const error of result.errors || []) console.error(`handoff: ${error}`);
    return;
  }
  if (result === null) {
    process.stdout.write("null\n");
    return;
  }
  process.stdout.write(`${result.text || JSON.stringify(result)}\n`);
}

function cmdGenerate(args) {
  const data = parseData(args.data);
  const root = path.resolve(args.root);
  if (!fs.existsSync(root) || !fs.statSync(root).isDirectory()) {
    console.error(`handoff: 项目根目录不存在: ${root}`);
    return 2;
  }
  const outputPath = args.output
    ? path.resolve(args.output)
    : defaultOutputPath(root);
  // 写操作仅允许落在运行时状态目录（~/.craft_data/...）或显式兼容的旧元数据目录。
  if (!resolveHandoffTarget(root, outputPath)) {
    console.error('handoff: --output 必须位于 craft 运行时状态目录（~/.craft_data）或 <root>/.tmp/craft|.super-code 元数据目录下');
    return 2;
  }

  const { content, generatedAt } = renderHandoff({ root, reason: args.reason, data });
  // 先校验再写盘：避免校验失败时留下 active 索引与非法交接，被 context-guard
  // 当作新鲜交接放行。
  const check = validateContent(content);
  if (!check.ok) {
    console.error(`handoff: 生成结果内部校验失败: ${check.errors.join("; ")}`);
    return 2;
  }

  fs.mkdirSync(path.dirname(outputPath), { recursive: true, mode: 0o700 });
  atomic(outputPath, content);
  const insideRoot = isWithin(outputPath, path.resolve(root));
  writeIndex(root, {
    schema: SCHEMA,
    path: insideRoot ? path.relative(root, outputPath).split(path.sep).join("/") : outputPath,
    status: "active",
    generated_at: generatedAt,
    reason: args.reason,
  });

  const relative = path.relative(root, outputPath).split(path.sep).join("/");
  if (args.json) {
    emit({ ok: true, path: relative, generated_at: generatedAt, reason: args.reason, validation: check }, true);
  } else {
    console.log(`handoff: 已生成 ${relative}（generated_at=${generatedAt}, reason=${args.reason}）`);
  }
  return 0;
}

function isWithin(target, dir) {
  const rel = path.relative(dir, target);
  return rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
}

function cmdValidate(args) {
  const root = path.resolve(args.root);
  const inputPath = args.input
    ? path.resolve(args.input)
    : indexFilePath(readIndex(root), root);
  if (!inputPath || !fs.existsSync(inputPath)) {
    const result = { ok: false, path: inputPath, errors: ["交接文件不存在"] };
    emit(result, args.json);
    if (!args.json) console.error(`handoff: 交接文件不存在: ${inputPath}`);
    return 1;
  }
  const content = fs.readFileSync(inputPath, "utf8");
  const check = validateContent(content);
  const result = { ok: check.ok, path: path.relative(root, inputPath).split(path.sep).join("/"), errors: check.errors };
  if (args.json) {
    emit(result, true);
  } else if (check.ok) {
    console.log(`handoff: 校验通过 ${result.path}`);
  } else {
    for (const error of check.errors) console.error(`handoff: ${error}`);
  }
  return check.ok ? 0 : 1;
}

function cmdResume(args) {
  const root = path.resolve(args.root);
  const active = readActiveHandoff(root);
  if (!active) {
    emit(null, args.json);
    return 0;
  }
  const text = String(active.content);
  const goal = sectionBody(text, "Goal");
  const next = sectionBody(text, "Next");
  const open = sectionBody(text, "Open");
  const done = sectionBody(text, "Done");
  const nextLines = next.split(/\r?\n/).filter((line) => line.trim()).slice(0, 3);
  const doneLines = done === PLACEHOLDER ? [] : done.split(/\r?\n/).filter((line) => /^\s*[-*]\s+/.test(line));
  const openCount = open === PLACEHOLDER
    ? 0
    : open.split(/\r?\n/).filter((line) => /^\s*[-*]\s+/.test(line)).length;
  const resumePoint = String(nextLines[0] || "待定").replace(/^\s*[-*]\s+/, "");
  // resume 输出契约（对齐 pstack session-pickup）：已完成的工作是权威输入，
  // 不要重跑；下一步只有一个具体动作；声明哪些是继承的、哪些需要重新验证。
  const relPath = path.relative(root, active.filePath).split(path.sep).join("/");
  const instruction = [
    `先读取 ${relPath} 再继续工作。`,
    `Goal: ${goal.replace(/\r?\n/g, " ")}`,
    `Done（继承，不要重做）: ${doneLines.length} 项${doneLines.length ? "：" + doneLines.join(" ").replace(/\r?\n/g, " ") : ""}`,
    "Next:",
    ...nextLines.map((line) => `  ${line}`),
    `Open 数量: ${openCount}`,
    `Resume point: ${resumePoint}`,
    "继承的声明需在真实产物上再验证，不能只信前一会话的自报。",
  ].join("\n");
  if (args.json) {
    emit({
      instruction,
      path: relPath,
      goal,
      next: nextLines,
      done_inherited: doneLines,
      resume_point: nextLines[0] || null,
      open_count: openCount,
      generated_at: active.frontmatter.generated_at,
      reason: active.frontmatter.reason,
    }, true);
  } else {
    process.stdout.write(`${instruction}\n`);
  }
  return 0;
}

function sectionBody(content, heading) {
  const match = new RegExp(`^##\\s+${heading}\\s*$`, "m").exec(content);
  if (!match) return PLACEHOLDER;
  const after = content.slice(match.index + match[0].length);
  return after.split(/^##\s+/m)[0].trim() || PLACEHOLDER;
}

function cmdClear(args) {
  const root = path.resolve(args.root);
  const active = readActiveHandoff(root);
  if (!active) {
    const result = { ok: false, errors: ["没有活动交接清单可归档"] };
    emit(result, args.json);
    if (!args.json) console.error("handoff: 没有活动交接清单可归档");
    return 1;
  }
  const generatedAt = active.frontmatter.generated_at || new Date().toISOString();
  const safeStamp = generatedAt.replace(/[^A-Za-z0-9._-]/g, "-");
  const archivePath = path.join(archiveDirFor(root), `${safeStamp}.md`);
  fs.mkdirSync(path.dirname(archivePath), { recursive: true, mode: 0o700 });
  atomic(archivePath, active.content);
  if (fs.readFileSync(archivePath, 'utf8') !== active.content) throw new Error('Archive readback failed');
  // A runtime marker shadows the read-only legacy index so it cannot reappear after clear.
  if (fs.existsSync(path.join(root, LEGACY_INDEX_PATH))) writeIndex(root, { status: 'archived', generated_at: generatedAt });
  else fs.rmSync(indexFilePathFor(root), { force: true });
  if (readActiveHandoff(root)) {
    console.error("handoff: 清除索引失败");
    return 2;
  }
  const insideRoot = isWithin(archivePath, path.resolve(root));
  const relative = insideRoot ? path.relative(root, archivePath).split(path.sep).join("/") : archivePath;
  if (args.json) {
    emit({ ok: true, archived: relative }, true);
  } else {
    console.log(`handoff: 已归档至 ${relative} 并清除活动索引`);
  }
  return 0;
}

export function main(argv = process.argv.slice(2)) {
  let args;
  try {
    args = parseArgs(argv);
  } catch (err) {
    if (err instanceof UsageError) {
      console.error(`handoff: ${err.message}\n`);
      console.error(usage());
      return 2;
    }
    throw err;
  }
  if (args.help || !args.command) {
    console.log(usage());
    return 0;
  }
  try {
    switch (args.command) {
      case "generate": return cmdGenerate(args);
      case "validate": return cmdValidate(args);
      case "resume": return cmdResume(args);
      case "clear": return cmdClear(args);
      default:
        throw new UsageError(`未知子命令: ${args.command}`);
    }
  } catch (err) {
    if (err instanceof UsageError) {
      console.error(`handoff: ${err.message}\n`);
      console.error(usage());
      return 2;
    }
    console.error(`handoff: 意外错误: ${err && err.stack ? err.stack : err}`);
    return 2;
  }
}

import { fileURLToPath } from "node:url";
const invokedDirectly =
  Boolean(process.argv[1])
  && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
  && path.basename(process.argv[1]) === "handoff.mjs";
if (invokedDirectly) {
  process.exitCode = main();
}
