#!/usr/bin/env node
/**
 * spec-converge.mjs — 为未满足的 spec 验收项生成收敛 ticket（append-only）。
 *
 * 借鉴 OpenSpec / spec-kit 的 converge 思路：已批准的 spec 绝不改写；每条
 * 未满足验收（unmet）生成一个新 ticket NN-converge-<slug>.md，编号接续
 * issues 目录中现有最大 NN。ticket 通过 seam 指回原 spec，not-do 固定为
 * “不改写已批准的 spec”。生成的 ticket 必须能通过 tickets-check.mjs 校验。
 *
 * 用法：
 *   node scripts/spec-converge.mjs --root DIR --spec PATH --issues DIR
 *                                   [--unmet "文本"]... [--unmet-file FILE]
 *                                   [--blocked-by REFS] [--json] [--help]
 *
 * 选项：
 *   --root DIR        项目根目录（默认：当前目录）
 *   --spec PATH       原 spec 路径（相对路径按 --root 解析；必填）
 *   --issues DIR      ticket 目录（相对路径按 --root 解析；必填；须在 root 内）
 *   --unmet TEXT      一条未满足验收；可重复传多次
 *   --unmet-file FILE 未满足验收清单文件（每行一条，空行忽略）
 *   --blocked-by REFS blocked-by 引用（如 "01, 02"；默认 none/无）
 *   --json            stdout 仅输出单行 JSON
 *   --help            显示本帮助
 *
 * 行为：unmet 为空时 exit 0 且输出 {ok:true, created:[]}；按 slug 查重，
 * 已存在同 slug 的 converge ticket 不重复创建。不修改、不删除任何已批准
 * spec 或既有 ticket（append-only）。
 *
 * 退出码：0 成功（含空 unmet）；1 生成的 ticket 未通过 tickets-check 校验
 * 或编号超上限；2 用法/IO 错误（spec 缺失、issues 越界等）。
 * 错误与日志写 stderr；结构化输出写 stdout；--json 时 stdout 只输出单行 JSON。
 */

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { checkTickets } from "./tickets-check.mjs";

const FAILURE_ITEM =
  "失败路径：对应场景失败时返回明确 error 并拒绝合入，可复现可观测";
const REGRESSION_ITEM = "回归验证：相关测试与质量门全绿（pass），不引入新告警";
const NOT_DO_TEXT = "不改写已批准的 spec";
const MAX_NN = 99;

class UsageError extends Error {}
class RefusedError extends Error {}

function log(message) {
  try {
    process.stderr.write(`[super-code spec-converge] ${message}\n`);
  } catch {
    // stderr 不可用时无需处理
  }
}

function usage() {
  return `spec-converge.mjs — 为未满足的 spec 验收项生成收敛 ticket（append-only）

用法：
  node scripts/spec-converge.mjs --root DIR --spec PATH --issues DIR [--unmet "文本"]... [--unmet-file FILE] [--blocked-by REFS] [--json]

选项：
  --root DIR        项目根目录（默认：当前目录）
  --spec PATH       原 spec 路径（必填）
  --issues DIR      ticket 目录（必填；须在 root 内）
  --unmet TEXT      一条未满足验收；可重复
  --unmet-file FILE 未满足验收清单（每行一条）
  --blocked-by REFS blocked-by 引用（默认 none/无）
  --json            stdout 仅输出单行 JSON
  --help            显示本帮助

退出码：0 成功（含空 unmet），1 校验失败/拒绝，2 用法/IO 错误。`;
}

function parseArgs(argv) {
  const args = {
    root: process.cwd(),
    spec: null,
    issues: null,
    unmet: [],
    unmetFile: null,
    blockedBy: null,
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
      case "--issues":
        args.issues = argv[++i];
        if (!args.issues) throw new UsageError("--issues 需要一个值");
        break;
      case "--unmet": {
        const value = argv[++i];
        if (value === undefined || !String(value).trim()) throw new UsageError("--unmet 需要非空文本");
        args.unmet.push(String(value).trim());
        break;
      }
      case "--unmet-file":
        args.unmetFile = argv[++i];
        if (!args.unmetFile) throw new UsageError("--unmet-file 需要一个值");
        break;
      case "--blocked-by":
        args.blockedBy = argv[++i];
        if (!args.blockedBy) throw new UsageError("--blocked-by 需要一个值");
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

function flatten(text) {
  return String(text || "").replace(/\r?\n/g, " ").replace(/\s+/g, " ").trim();
}

/** 从 unmet 文本派生文件名安全 slug（保留 ASCII 词、数字与中文）。 */
function slugify(text) {
  const slug = flatten(text)
    .toLowerCase()
    .replace(/[^a-z0-9一-鿿]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48)
    .replace(/-+$/g, "");
  return slug || "item";
}

function readUnmetFile(filePath) {
  let text;
  try {
    text = fs.readFileSync(filePath, "utf8");
  } catch (err) {
    throw new UsageError(`无法读取 --unmet-file: ${filePath}（${err && err.message ? err.message : err}）`);
  }
  return text
    .split(/\r?\n/)
    .map((line) => flatten(line))
    .filter(Boolean);
}

function existingMaxNn(issuesDir) {
  let max = 0;
  let entries = [];
  try {
    entries = fs.readdirSync(issuesDir, { withFileTypes: true });
  } catch {
    return max;
  }
  for (const entry of entries) {
    if (!entry.isFile()) continue;
    const match = entry.name.match(/^(\d{2})-/);
    if (!match) continue;
    max = Math.max(max, Number(match[1]));
  }
  return max;
}

function renderTicket({ nn, slug, unmet, specRel, blockedBy }) {
  const lines = [
    `# Ticket ${nn} — converge: ${slug}`,
    "",
    `target: 满足原 spec 未验收项：${unmet}`,
    "",
    "acceptance:",
    `  - 完成并验证：${unmet}`,
    `  - ${REGRESSION_ITEM}`,
    `  - ${FAILURE_ITEM}`,
    "",
    `seam: 原 spec ${specRel}（已批准，只读收敛入口）`,
    "",
    `blocked-by: ${blockedBy}`,
    "",
    `not-do: ${NOT_DO_TEXT}`,
    "",
  ];
  return lines.join("\n");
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
  if (!args.issues) throw new UsageError("--issues 需要一个值");

  const root = path.resolve(args.root);
  if (!fs.existsSync(root) || !fs.statSync(root).isDirectory()) {
    throw new UsageError(`项目根目录不存在或不是目录: ${root}`);
  }

  const specPath = path.isAbsolute(args.spec) ? path.resolve(args.spec) : path.resolve(root, args.spec);
  if (!fs.existsSync(specPath) || !fs.statSync(specPath).isFile()) {
    throw new UsageError(`spec 不存在: ${specPath}`);
  }
  const specRel = isWithin(specPath, root) ? toRel(root, specPath) : String(specPath);

  const issuesDir = path.isAbsolute(args.issues) ? path.resolve(args.issues) : path.resolve(root, args.issues);
  if (!isWithin(issuesDir, root)) {
    throw new UsageError(`--issues 必须位于 root 内: ${issuesDir}`);
  }
  if (fs.existsSync(issuesDir) && !fs.statSync(issuesDir).isDirectory()) {
    throw new UsageError(`--issues 不是目录: ${issuesDir}`);
  }

  // 收集 unmet：命令行可重复 + 清单文件每行一条。
  let unmetItems = [...args.unmet];
  if (args.unmetFile) {
    const filePath = path.isAbsolute(args.unmetFile) ? path.resolve(args.unmetFile) : path.resolve(root, args.unmetFile);
    unmetItems.push(...readUnmetFile(filePath));
  }
  unmetItems = unmetItems.map(flatten).filter(Boolean);

  if (unmetItems.length === 0) {
    const result = { ok: true, created: [], skipped: [], issues: toRel(root, issuesDir), spec: specRel };
    if (args.json) process.stdout.write(`${JSON.stringify(result)}\n`);
    else console.log("spec-converge: 无未满足验收项（unmet 为空），未创建 ticket");
    return 0;
  }

  if (!args.blockedBy || /^none$/i.test(args.blockedBy.trim()) || args.blockedBy.trim() === "无") {
    var blockedBy = "无";
  } else {
    blockedBy = flatten(args.blockedBy);
  }

  const maxNn = existingMaxNn(issuesDir);
  // 既有 converge ticket 的 slug 集合（按 slug 查重）。
  const existingSlugs = new Set(
    fs.existsSync(issuesDir)
      ? fs.readdirSync(issuesDir)
          .map((name) => { const match = name.match(/^\d{2}-converge-(.+)\.md$/); return match ? match[1] : null; })
          .filter(Boolean)
      : []
  );
  const usedSlugs = new Set();
  const created = [];
  const skipped = [];
  let nn = maxNn;

  for (const unmet of unmetItems) {
    let slug = slugify(unmet);
    if (existingSlugs.has(slug)) {
      skipped.push({ slug, unmet, reason: "已存在同 slug 的 converge ticket，按 slug 查重跳过" });
      continue;
    }
    // 本次 run 内不同 unmet 撞同名 slug 时加序号区分。
    let candidate = slug;
    let suffix = 2;
    while (usedSlugs.has(candidate)) {
      candidate = `${slug}-${suffix}`;
      suffix += 1;
    }
    slug = candidate;
    usedSlugs.add(slug);

    nn += 1;
    if (nn > MAX_NN) {
      throw new RefusedError(`ticket 编号超过上限 ${MAX_NN}，拒绝继续生成`);
    }
    const nnText = String(nn).padStart(2, "0");
    const fileName = `${nnText}-converge-${slug}.md`;
    const body = renderTicket({ nn: nnText, slug, unmet, specRel, blockedBy });

    fs.mkdirSync(issuesDir, { recursive: true });
    fs.writeFileSync(path.join(issuesDir, fileName), body, "utf8");
    created.push({ file: fileName, slug, unmet, nn: nnText });
  }

  // 写后自检：生成的 ticket 必须通过 tickets-check（复用其导出的 checkTickets）。
  const report = checkTickets(issuesDir);
  const ownErrors = report.errors.filter((error) => created.some((item) => item.file === error.file));
  if (ownErrors.length > 0) {
    const message = `生成的 ticket 未通过 tickets-check 校验: ${ownErrors.map((error) => `${error.file}:${error.field} ${error.message}`).join("; ")}`;
    log(message);
    const result = { ok: false, error: message, created, skipped, errors: ownErrors };
    if (args.json) process.stdout.write(`${JSON.stringify(result)}\n`);
    else console.error(`spec-converge: ${message}`);
    return 1;
  }
  const foreignErrors = report.errors.length - ownErrors.length;
  if (foreignErrors > 0) {
    log(`issues 目录中既有 ticket 存在 ${foreignErrors} 个校验错误（非本次生成，未处理）`);
  }

  const result = { ok: true, issues: toRel(root, issuesDir), spec: specRel, created, skipped };
  if (args.json) process.stdout.write(`${JSON.stringify(result)}\n`);
  else {
    for (const item of created) console.log(`spec-converge: 已创建 ${toRel(root, path.join(issuesDir, item.file))}`);
    for (const item of skipped) console.log(`spec-converge: 跳过（重复）${item.slug}`);
    if (created.length === 0 && skipped.length === 0) console.log("spec-converge: 未创建 ticket");
  }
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
    } else if (err instanceof RefusedError) {
      log(`拒绝：${err.message}`);
      process.exitCode = 1;
    } else {
      log(`意外错误：${err && err.stack ? err.stack : err}`);
      process.exitCode = 2;
    }
  }
}
