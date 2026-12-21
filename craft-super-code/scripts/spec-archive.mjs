#!/usr/bin/env node
/**
 * spec-archive.mjs — 把已交付 spec（.tmp/craft/<effort>/spec.md）归档到
 * docs/specs/archive/<date>-<slug>/spec.md（借鉴 OpenSpec 的 delta 归档思路）。
 *
 * 归档为复制而非移动：不删除源 spec。同目录写 meta.json
 * （schema: super-code.spec-archive.v1），并向 docs/specs/archive/INDEX.md
 * 追加一行 markdown 表（date | slug | source | summary）。
 * summary 取 spec 标题首行（首个标题行，否则首个非空行）。
 *
 * 用法：
 *   node scripts/spec-archive.mjs --root DIR --spec PATH [--slug NAME]
 *                                  [--date YYYY-MM-DD] [--yes] [--json] [--help]
 *
 * 选项：
 *   --root DIR      项目根目录（默认：当前目录）
 *   --spec PATH     源 spec 路径（相对路径按 --root 解析；必填）
 *   --slug NAME     归档 slug（默认取 spec 所在 effort 目录名）
 *   --date DATE     归档日期（默认今天；格式 YYYY-MM-DD）
 *   --yes           真正写盘；不带 --yes 只输出计划（dry run），不写任何文件
 *   --json          stdout 仅输出单行 JSON
 *   --help          显示本帮助
 *
 * 退出码：0 成功/计划输出；1 拒绝（归档目录已存在，不覆盖）；2 用法/IO 错误
 * （spec 缺失、日期非法、输出越界出 root 等）。
 * 错误与日志写 stderr；结构化输出写 stdout；--json 时 stdout 只输出单行 JSON。
 */

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const SCHEMA = "super-code.spec-archive.v1";
const INDEX_NAME = "INDEX.md";

class UsageError extends Error {}
class RefusedError extends Error {}

function log(message) {
  try {
    process.stderr.write(`[super-code spec-archive] ${message}\n`);
  } catch {
    // stderr 不可用时无需处理
  }
}

function usage() {
  return `spec-archive.mjs — 归档已交付 spec 到 docs/specs/archive/

用法：
  node scripts/spec-archive.mjs --root DIR --spec PATH [--slug NAME] [--date YYYY-MM-DD] [--yes] [--json]

选项：
  --root DIR    项目根目录（默认：当前目录）
  --spec PATH   源 spec 路径（相对路径按 --root 解析；必填）
  --slug NAME   归档 slug（默认取 spec 所在 effort 目录名）
  --date DATE   归档日期 YYYY-MM-DD（默认今天）
  --yes         真正写盘；不带 --yes 只输出计划（dry run）
  --json        stdout 仅输出单行 JSON
  --help        显示本帮助

归档目标：docs/specs/archive/<date>-<slug>/spec.md + meta.json，
并追加 docs/specs/archive/INDEX.md 表行；不删除源 spec；
已存在的归档目录不会被覆盖（exit 1）。

退出码：0 成功/计划，1 拒绝覆盖，2 用法/IO 错误。`;
}

function parseArgs(argv) {
  const args = {
    root: process.cwd(),
    spec: null,
    slug: null,
    date: null,
    yes: false,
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
      case "--spec":
        args.spec = argv[++i];
        if (!args.spec) throw new UsageError("--spec 需要一个值");
        break;
      case "--slug":
        args.slug = argv[++i];
        if (!args.slug) throw new UsageError("--slug 需要一个值");
        break;
      case "--date":
        args.date = argv[++i];
        if (!args.date) throw new UsageError("--date 需要一个值");
        break;
      case "--yes":
        args.yes = true;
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

function isWithin(target, dir) {
  const rel = path.relative(dir, target);
  return rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
}

function toRel(root, target) {
  return path.relative(root, target).split(path.sep).join("/");
}

function validDate(value) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const parsed = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
}

/** 取 spec 标题首行：首个标题行（# ..），否则首个非空行；压平并截断。 */
function summaryOf(text) {
  const lines = String(text || "").replace(/\r\n/g, "\n").split("\n");
  const heading = lines.find((line) => /^#{1,6}\s+\S/.test(line));
  const raw = heading ? heading.replace(/^#{1,6}\s+/, "") : lines.find((line) => line.trim());
  return String(raw || "")
    .trim()
    .replace(/\|/g, "/")
    .replace(/\s+/g, " ")
    .slice(0, 80);
}

const INDEX_HEADER = ["# Archived specs", "", "| date | slug | source | summary |", "| --- | --- | --- | --- |"];

function appendIndex(indexPath, row) {
  fs.mkdirSync(path.dirname(indexPath), { recursive: true });
  if (!fs.existsSync(indexPath)) {
    fs.writeFileSync(indexPath, `${INDEX_HEADER.join("\n")}\n`, "utf8");
  } else {
    const current = fs.readFileSync(indexPath, "utf8");
    if (current && !current.endsWith("\n")) fs.appendFileSync(indexPath, "\n", "utf8");
  }
  fs.appendFileSync(indexPath, `${row}\n`, "utf8");
}

export function main(argv = process.argv.slice(2)) {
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

  if (!args.spec) throw new UsageError("--spec 需要一个值");

  const root = path.resolve(args.root);
  if (!fs.existsSync(root) || !fs.statSync(root).isDirectory()) {
    throw new UsageError(`项目根目录不存在或不是目录: ${root}`);
  }

  const specPath = path.isAbsolute(args.spec) ? path.resolve(args.spec) : path.resolve(root, args.spec);
  if (!fs.existsSync(specPath) || !fs.statSync(specPath).isFile()) {
    throw new UsageError(`spec 不存在: ${specPath}`);
  }

  const slug = args.slug || path.basename(path.dirname(specPath));
  if (/[\\/]/.test(slug) || slug === "." || slug === ".." || slug.includes("..")) {
    throw new UsageError(`slug 含非法路径片段，拒绝: ${slug}`);
  }

  const date = args.date || new Date().toISOString().slice(0, 10);
  if (!validDate(date)) {
    throw new UsageError(`--date 必须是合法的 YYYY-MM-DD: ${date}`);
  }

  const archiveDir = path.join(root, "docs", "specs", "archive", `${date}-${slug}`);
  if (!isWithin(archiveDir, root)) {
    throw new UsageError(`归档输出路径越界（必须在 root 内）: ${archiveDir}`);
  }
  const indexPath = path.join(root, "docs", "specs", "archive", INDEX_NAME);

  const sourceRel = isWithin(specPath, root) ? toRel(root, specPath) : String(specPath);
  const summary = summaryOf(fs.readFileSync(specPath, "utf8"));
  const archiveRel = `${toRel(root, archiveDir)}/spec.md`;

  if (fs.existsSync(archiveDir)) {
    const message = `归档目录已存在，拒绝覆盖: ${toRel(root, archiveDir)}`;
    log(message);
    if (args.json) process.stdout.write(`${JSON.stringify({ ok: false, error: message })}\n`);
    else console.error(`spec-archive: ${message}`);
    return 1;
  }

  if (!args.yes) {
    // dry run：只输出计划，不写任何文件。
    const plan = { ok: true, dry_run: true, archive: archiveRel, index: toRel(root, indexPath), slug, date, source: sourceRel, summary };
    if (args.json) process.stdout.write(`${JSON.stringify(plan)}\n`);
    else {
      console.log(`spec-archive: 计划（未写盘，需 --yes）`);
      console.log(`  archive: ${archiveRel}`);
      console.log(`  index:   ${toRel(root, indexPath)}`);
      console.log(`  source:  ${sourceRel}`);
      console.log(`  summary: ${summary}`);
    }
    return 0;
  }

  const meta = {
    schema: SCHEMA,
    slug,
    date,
    source_path: sourceRel,
    archived_at: new Date().toISOString(),
    status: "archived",
  };

  fs.mkdirSync(archiveDir, { recursive: true });
  fs.writeFileSync(path.join(archiveDir, "spec.md"), fs.readFileSync(specPath, "utf8"), "utf8");
  fs.writeFileSync(path.join(archiveDir, "meta.json"), `${JSON.stringify(meta, null, 2)}\n`, "utf8");
  appendIndex(indexPath, `| ${date} | ${slug} | ${sourceRel} | ${summary} |`);

  const result = { ok: true, archive: archiveRel, index: toRel(root, indexPath), slug, date, source: sourceRel, summary, meta };
  if (args.json) process.stdout.write(`${JSON.stringify(result)}\n`);
  else console.log(`spec-archive: 已归档 ${archiveRel}（date=${date} slug=${slug}）并追加 ${toRel(root, indexPath)}`);
  return 0;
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
