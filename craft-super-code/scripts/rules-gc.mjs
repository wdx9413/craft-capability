#!/usr/bin/env node
/**
 * rules-gc.mjs — 陈旧/作废规则扫描与受控归档删除。
 *
 * 用途：
 *   scan（默认，dry-run）只读扫描三类候选：
 *     (a) .scratch/super-code-learnings/ 下状态为 revoked/superseded/expired/stale
 *         或 ttl_days + created_at 已过期的 learning record；
 *     (b) 任意文档中含 Deprecated / 已作废 / Status: deprecated / superseded by
 *         的行或章节标题；
 *     (c) .super-code/BRIEF.md / CONSTRAINTS.md 中 Last verified 超过 365 天。
 *   apply 只处理人工确认清单（manifest）里列出的候选：先把整份文件归档到
 *   .super-code/gc-archive/<原相对目录>/<文件名>.<确认日期>.bak，再精确删除对应行/章节；
 *   无法安全删除的条目记入 skipped 且不动原文件。绝不修改 git 历史。
 *
 * 用法：
 *   node scripts/rules-gc.mjs scan [--root DIR] [--json] [--data '<json>']
 *   node scripts/rules-gc.mjs apply --root DIR --manifest FILE [--json] [--data '<json>']
 *   node scripts/rules-gc.mjs --help
 *
 *   --data 可注入基准日期，形如 {"today":"2026-12-15"}，便于测试。
 *   --json 时 stdout 只有一行 JSON：scan 输出候选数组，apply 输出
 *   {"archived":[],"deleted":[],"skipped":[]}；其它输出与日志走 stderr/stdout 文本。
 *
 * 退出码：0 成功；1 检查失败/拒绝（清单缺确认字段、items 为空、无可删除项等）；
 * 2 用法/IO 错误。
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { walkFiles } from "./lib/quality.mjs";

class UsageError extends Error {}
class RefusedError extends Error {}

const REVOKED_STATUSES = new Set(["revoked", "superseded", "expired", "stale"]);
const STALE_VERIFICATION_DAYS = 365;
const DEPRECATED_MARKERS = [
  { label: "Deprecated", re: /\bDeprecated\b/i },
  { label: "已作废", re: /已作废/ },
  { label: "Status: deprecated", re: /Status:\s*deprecated\b/i },
  { label: "superseded by", re: /\bsuperseded\s+by\b/i },
];
const KINDS = new Set(["learning-status", "learning-expired", "deprecated-line", "deprecated-section", "stale-verification"]);
const SCAN_EXTENSIONS = new Set([".md", ".mdx", ".txt", ".yaml", ".yml", ".json"]);
const ARCHIVE_PREFIX = ".super-code/gc-archive";
const LEARNINGS_DIR = ".scratch/super-code-learnings";
const VERIFIED_DOCS = [".super-code/BRIEF.md", ".super-code/CONSTRAINTS.md"];
const DAY_MS = 86_400_000;

function usage() {
  return `rules-gc.mjs — 陈旧/作废规则扫描与受控归档删除

Usage:
  node scripts/rules-gc.mjs scan [--root DIR] [--json] [--data '<json>']
  node scripts/rules-gc.mjs apply --root DIR --manifest FILE [--json] [--data '<json>']
  node scripts/rules-gc.mjs --help

Options:
  --root DIR       项目根目录（默认当前目录）
  --manifest FILE  apply 必填；清单 JSON：{"confirmed_by","confirmed_at","items":[{path,line,kind}]}
  --data JSON      注入基准日期，如 {"today":"2026-12-15"}
  --json           stdout 只输出单行 JSON
  --help           显示本帮助

说明：不带 apply 时只做只读扫描（dry-run）；apply 仅处理清单列出的候选，
归档整份文件后删除对应行/章节，无法安全删除的条目进入 skipped。

Exit codes: 0 成功, 1 检查失败/拒绝, 2 用法/IO 错误.`;
}

function parseArgs(argv) {
  const first = argv[0];
  const command = first === "apply" || first === "scan" ? first : "scan";
  const rest = first === "apply" || first === "scan" ? argv.slice(1) : argv;
  const args = { command, root: process.cwd(), manifest: null, data: null, json: false, help: false };
  for (let i = 0; i < rest.length; i += 1) {
    const arg = rest[i];
    switch (arg) {
      case "--root": args.root = rest[++i]; if (!args.root) throw new UsageError("--root 需要一个值"); break;
      case "--manifest": args.manifest = rest[++i]; if (!args.manifest) throw new UsageError("--manifest 需要一个值"); break;
      case "--data": args.data = rest[++i]; if (args.data === undefined) throw new UsageError("--data 需要一个值"); break;
      case "--json": args.json = true; break;
      case "--help": case "-h": case "help": args.help = true; break;
      default:
        if (arg.startsWith("-")) throw new UsageError(`未知选项: ${arg}`);
        throw new UsageError(`多余参数: ${arg}`);
    }
  }
  return args;
}

function parseData(raw) {
  if (raw === null || raw === undefined || raw === "") return {};
  let value;
  try {
    value = JSON.parse(raw);
  } catch {
    throw new UsageError("--data 不是合法 JSON");
  }
  if (value === null || typeof value !== "object" || Array.isArray(value)) throw new UsageError("--data 必须是 JSON 对象");
  return value;
}

function resolveToday(data) {
  const raw = data.today ?? data.now ?? null;
  if (raw === null || raw === undefined || raw === "") return new Date();
  const time = Date.parse(String(raw));
  if (!Number.isFinite(time)) throw new UsageError("--data.today 无法解析为日期");
  return new Date(time);
}

function ageDays(iso, now) {
  const time = Date.parse(String(iso ?? ""));
  if (!Number.isFinite(time)) return null;
  return (now.getTime() - time) / DAY_MS;
}

/** 按原始换行符拆分，并保留文件末尾是否有换行；删除行后可无损拼接。 */
function splitLines(text) {
  const eol = text.includes("\r\n") ? "\r\n" : "\n";
  const trailing = /\r?\n$/.test(text);
  const lines = text.split(/\r?\n/);
  if (trailing) lines.pop();
  return { lines, eol, trailing };
}

function joinLines(file) {
  return file.lines.join(file.eol) + (file.trailing && file.lines.length > 0 ? file.eol : "");
}

function relOf(root, full) {
  return path.relative(root, full).split(path.sep).join("/");
}

function toRelPath(root, input) {
  if (typeof input !== "string" || !input.trim()) return null;
  const candidate = input.trim().replace(/\\/g, "/");
  if (path.isAbsolute(candidate) || path.posix.isAbsolute(candidate) || /^[A-Za-z]:/.test(candidate)) return null;
  const full = path.resolve(root, candidate);
  const rootAbs = path.resolve(root);
  if (full !== rootAbs && !full.startsWith(rootAbs + path.sep)) return null;
  const rel = relOf(rootAbs, full);
  if (rel.startsWith("..") || rel === ARCHIVE_PREFIX || rel.startsWith(`${ARCHIVE_PREFIX}/`)) return null;
  return rel;
}

function safeFile(root, rel) {
  const full = path.resolve(root, rel);
  try {
    if (!fs.statSync(full).isFile()) return null;
  } catch {
    return null;
  }
  return full;
}

function findLine(lines, re) {
  for (let i = 0; i < lines.length; i += 1) if (re.test(lines[i])) return i + 1;
  return 0;
}

function readField(lines, key) {
  for (let i = 0; i < lines.length; i += 1) {
    const match = lines[i].match(new RegExp(`^\\s*(?:-\\s*)?"?${key}"?\\s*:\\s*(.+)$`, "i"));
    if (match) return { value: match[1].trim().replace(/^["']|["']$/g, ""), line: i + 1 };
  }
  return { value: null, line: 0 };
}

function parseLearning(text, isJson) {
  const { lines } = splitLines(text);
  if (isJson) {
    let value;
    try {
      value = JSON.parse(text);
    } catch {
      return null;
    }
    if (!value || typeof value !== "object" || Array.isArray(value)) return null;
    return {
      status: typeof value.status === "string" ? value.status : null,
      ttl_days: Number(value.ttl_days) || null,
      created_at: typeof value.created_at === "string" ? value.created_at : null,
      statusLine: findLine(lines, /"status"\s*:/i),
      ttlLine: findLine(lines, /"ttl_days"\s*:/i),
      createdLine: findLine(lines, /"created_at"\s*:/i),
    };
  }
  const status = readField(lines, "status");
  const ttl = readField(lines, "ttl_days");
  const created = readField(lines, "created_at");
  if (!status.value && !ttl.value && !created.value) return null;
  return {
    status: status.value,
    ttl_days: Number(ttl.value) || null,
    created_at: created.value,
    statusLine: status.line,
    ttlLine: ttl.line,
    createdLine: created.line,
  };
}

/** 只读扫描；返回按 (path,line,kind) 排序的候选数组。 */
export function scanCandidates(root, { today = new Date() } = {}) {
  const rootAbs = path.resolve(root);
  const candidates = [];

  // (a) learning record 状态作废或 TTL 过期
  for (const learnDir of [path.join(rootAbs, LEARNINGS_DIR), path.join(rootAbs, '.tmp/craft/super-code-learnings')]) {
  if (fs.existsSync(learnDir) && fs.statSync(learnDir).isDirectory()) {
    for (const entry of fs.readdirSync(learnDir, { withFileTypes: true })) {
      if (!entry.isFile() || !/\.(?:json|ya?ml)$/i.test(entry.name)) continue;
      const file = path.join(learnDir, entry.name);
      const record = parseLearning(fs.readFileSync(file, "utf8"), /\.json$/i.test(entry.name));
      if (!record) continue;
      const rel = relOf(rootAbs, file);
      if (record.status && REVOKED_STATUSES.has(record.status.toLowerCase())) {
        candidates.push({
          path: rel,
          line: record.statusLine || 1,
          kind: "learning-status",
          reason: `状态 ${record.status} 属于作废状态`,
        });
        continue;
      }
      if (record.ttl_days > 0 && record.created_at) {
        const age = ageDays(record.created_at, today);
        if (age !== null && age > record.ttl_days) {
          candidates.push({
            path: rel,
            line: record.createdLine || record.ttlLine || 1,
            kind: "learning-expired",
            reason: `创建于 ${record.created_at}，已超过 ttl_days=${record.ttl_days}`,
            age_days: Math.floor(age),
          });
        }
      }
    }
  }

  }
  // (b) 任意文档中的作废标记行或章节标题
  for (const full of walkFiles(rootAbs)) {
    const rel = relOf(rootAbs, full);
    if (rel.startsWith(`${ARCHIVE_PREFIX}/`)) continue;
    if (!SCAN_EXTENSIONS.has(path.extname(full).toLowerCase())) continue;
    const text = fs.readFileSync(full, "utf8");
    const { lines } = splitLines(text);
    for (let i = 0; i < lines.length; i += 1) {
      const matched = DEPRECATED_MARKERS.filter((marker) => marker.re.test(lines[i])).map((marker) => marker.label);
      if (matched.length === 0) continue;
      const isHeading = /^\s*#{1,6}\s/.test(lines[i]);
      candidates.push({
        path: rel,
        line: i + 1,
        kind: isHeading ? "deprecated-section" : "deprecated-line",
        reason: `命中作废标记：${matched.join("、")}`,
      });
    }
  }

  // (c) BRIEF/CONSTRAINTS 的 Last verified 超过 365 天
  for (const rel of VERIFIED_DOCS) {
    const full = safeFile(rootAbs, rel);
    if (!full) continue;
    const { lines } = splitLines(fs.readFileSync(full, "utf8"));
    for (let i = 0; i < lines.length; i += 1) {
      const match = lines[i].match(/\bLast verified\s*:\s*["']?(\d{4}-\d{2}-\d{2})\b/i);
      if (!match) continue;
      const age = ageDays(`${match[1]}T00:00:00Z`, today);
      if (age !== null && age > STALE_VERIFICATION_DAYS) {
        candidates.push({
          path: rel,
          line: i + 1,
          kind: "stale-verification",
          reason: `Last verified ${match[1]} 已超过 ${STALE_VERIFICATION_DAYS} 天`,
          age_days: Math.floor(age),
        });
      }
    }
  }

  candidates.sort((a, b) => a.path.localeCompare(b.path) || a.line - b.line || a.kind.localeCompare(b.kind));
  return candidates;
}

function matchesKind(kind, line) {
  switch (kind) {
    case "learning-status":
      return /^\s*(?:-\s*)?"?status"?\s*:\s*["']?(?:revoked|superseded|expired|stale)\b/i.test(line);
    case "learning-expired":
      return /^\s*"?(?:created_at|ttl_days)"?\s*:/i.test(line);
    case "deprecated-line":
      return DEPRECATED_MARKERS.some((marker) => marker.re.test(line));
    case "deprecated-section":
      return /^\s*#{1,6}\s/.test(line) && DEPRECATED_MARKERS.some((marker) => marker.re.test(line));
    case "stale-verification":
      return /\bLast verified\s*:\s*["']?\d{4}-\d{2}-\d{2}\b/i.test(line);
    default:
      return false;
  }
}

function sectionEndIndex(lines, start) {
  const match = lines[start].match(/^\s*(#{1,6})\s/);
  if (!match) return start;
  const level = match[1].length;
  for (let i = start + 1; i < lines.length; i += 1) {
    const next = lines[i].match(/^\s*(#{1,6})\s/);
    if (next && next[1].length <= level) return i - 1;
  }
  return lines.length - 1;
}

function loadManifest(file) {
  let parsed;
  try {
    parsed = JSON.parse(fs.readFileSync(file, "utf8"));
  } catch (err) {
    throw new UsageError(`无法读取清单 ${file}: ${err && err.message ? err.message : err}`);
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new RefusedError("清单必须是 JSON 对象");
  if (typeof parsed.confirmed_by !== "string" || !parsed.confirmed_by.trim()) throw new RefusedError("清单缺少 confirmed_by");
  if (typeof parsed.confirmed_at !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(parsed.confirmed_at) || !Number.isFinite(Date.parse(parsed.confirmed_at))) {
    throw new RefusedError("清单缺少合法的 confirmed_at（YYYY-MM-DD）");
  }
  if (!Array.isArray(parsed.items) || parsed.items.length === 0) throw new RefusedError("清单 items 不能为空");
  return parsed;
}

/**
 * 按清单受控删除。返回 { report, exitCode }；report 恒含 archived/deleted/skipped 三个数组。
 * 本函数不修改 git 历史，只动工作区文件。
 */
export function applyManifest(root, manifest) {
  const rootAbs = path.resolve(root);
  const report = { archived: [], deleted: [], skipped: [] };
  const groups = new Map();

  for (const item of manifest.items) {
    if (!item || typeof item !== "object" || Array.isArray(item)) {
      report.skipped.push({ path: String(item ?? ""), line: 0, kind: "", reason: "条目不是对象" });
      continue;
    }
    const rel = toRelPath(rootAbs, item.path);
    if (!rel) {
      report.skipped.push({ path: String(item.path ?? ""), line: Number(item.line) || 0, kind: String(item.kind ?? ""), reason: "路径不合法或越出项目根目录" });
      continue;
    }
    const line = Number(item.line);
    if (!Number.isInteger(line) || line < 1) {
      report.skipped.push({ path: rel, line: Number(item.line) || 0, kind: String(item.kind ?? ""), reason: "line 必须是正整数" });
      continue;
    }
    if (!KINDS.has(item.kind)) {
      report.skipped.push({ path: rel, line, kind: String(item.kind ?? ""), reason: `未知 kind: ${item.kind}` });
      continue;
    }
    if (!groups.has(rel)) groups.set(rel, []);
    groups.get(rel).push({ rel, line, kind: item.kind });
  }

  for (const [rel, entries] of groups) {
    const full = safeFile(rootAbs, rel);
    if (!full) {
      for (const entry of entries) report.skipped.push({ ...entry, reason: "文件不存在或不是普通文件" });
      continue;
    }
    const file = splitLines(fs.readFileSync(full, "utf8"));
    entries.sort((a, b) => b.line - a.line || a.kind.localeCompare(b.kind));
    const occupied = [];
    let archived = null;

    for (const entry of entries) {
      const start = entry.line - 1;
      if (start >= file.lines.length) {
        report.skipped.push({ ...entry, reason: `行号 ${entry.line} 超出文件范围` });
        continue;
      }
      if (!matchesKind(entry.kind, file.lines[start])) {
        report.skipped.push({ ...entry, reason: "该行内容与候选不符，疑似已变化，未删除" });
        continue;
      }
      const end = entry.kind === "deprecated-section" ? sectionEndIndex(file.lines, start) : start;
      if (occupied.some(([s, e]) => start <= e && s <= end)) {
        report.skipped.push({ ...entry, reason: "与其他条目范围重叠或重复，未删除" });
        continue;
      }
      if (file.lines.length - (end - start + 1) === 0 || file.lines.slice(0, start).concat(file.lines.slice(end + 1)).join("").trim() === "") {
        report.skipped.push({ ...entry, reason: "删除后文件将为空，未删除" });
        continue;
      }

      if (archived === null) {
        const relDir = path.posix.dirname(rel);
        const base = path.posix.basename(rel);
        const archiveRel = [ARCHIVE_PREFIX, ...(relDir === "." ? [] : [relDir]), `${base}.${manifest.confirmed_at}.bak`].join("/");
        const archiveFull = path.resolve(rootAbs, archiveRel);
        if (fs.existsSync(archiveFull)) {
          for (const pending of entries) report.skipped.push({ ...pending, reason: `归档文件已存在：${archiveRel}` });
          archived = false;
          break;
        }
        try {
          fs.mkdirSync(path.dirname(archiveFull), { recursive: true });
          fs.copyFileSync(full, archiveFull);
          archived = archiveRel;
          report.archived.push({ path: rel, archive: archiveRel });
        } catch (err) {
          for (const pending of entries) report.skipped.push({ ...pending, reason: `归档失败：${err && err.message ? err.message : err}` });
          archived = false;
          break;
        }
      }
      if (archived === false) break;

      file.lines.splice(start, end - start + 1);
      occupied.push([start, end]);
      report.deleted.push({
        path: rel,
        line: entry.line,
        kind: entry.kind,
        ...(end > start ? { end_line: end + 1 } : {}),
      });
    }

    if (archived && report.deleted.some((entry) => entry.path === rel)) {
      try {
        fs.writeFileSync(full, joinLines(file));
      } catch (err) {
        // 写失败时回滚该文件的所有记录，并恢复原内容（归档仍保留）。
        const kept = report.deleted.filter((entry) => entry.path !== rel);
        report.deleted.length = 0;
        report.deleted.push(...kept);
        report.archived = report.archived.filter((entry) => entry.path !== rel);
        for (const entry of entries) {
          if (!report.skipped.some((skip) => skip.path === rel && skip.line === entry.line && skip.kind === entry.kind)) {
            report.skipped.push({ ...entry, reason: `写回文件失败：${err && err.message ? err.message : err}` });
          }
        }
      }
    }
  }

  const exitCode = report.deleted.length > 0 && report.skipped.length === 0 ? 0 : 1;
  return { report, exitCode };
}

function printScan(candidates, root, today) {
  console.log(`rules-gc: 扫描 ${root}（基准日期 ${today.toISOString().slice(0, 10)}，只读）`);
  for (const item of candidates) {
    const age = item.age_days === undefined ? "" : ` age=${item.age_days}d`;
    console.log(`  ${item.path}:${item.line}  ${item.kind}  ${item.reason}${age}`);
  }
  console.log(`总计 ${candidates.length} 个候选（未修改任何文件）`);
}

function printApply(report, manifest) {
  console.log(`rules-gc: 应用清单（确认人 ${manifest.confirmed_by}，确认日期 ${manifest.confirmed_at}）`);
  for (const item of report.archived) console.log(`  归档 ${item.path} -> ${item.archive}`);
  for (const item of report.deleted) console.log(`  删除 ${item.path}:${item.line}${item.end_line ? `-${item.end_line}` : ""} [${item.kind}]`);
  for (const item of report.skipped) console.log(`  跳过 ${item.path}:${item.line} [${item.kind}] — ${item.reason}`);
  console.log(`总计：归档 ${report.archived.length}，删除 ${report.deleted.length}，跳过 ${report.skipped.length}`);
}

export function main(argv = process.argv.slice(2)) {
  const args = parseArgs(argv);
  if (args.help) {
    console.log(usage());
    return 0;
  }
  const data = parseData(args.data);
  const today = resolveToday(data);
  const root = path.resolve(args.root);
  if (!fs.existsSync(root) || !fs.statSync(root).isDirectory()) throw new UsageError(`项目根目录不存在: ${root}`);

  if (args.command === "scan") {
    const candidates = scanCandidates(root, { today });
    if (args.json) console.log(JSON.stringify(candidates));
    else printScan(candidates, root, today);
    return 0;
  }

  if (!args.manifest) throw new UsageError("apply 需要 --manifest FILE");
  const manifest = loadManifest(path.resolve(args.manifest));
  const { report, exitCode } = applyManifest(root, manifest);
  if (args.json) console.log(JSON.stringify(report));
  else printApply(report, manifest);
  return exitCode;
}

const invokedDirectly = Boolean(process.argv[1]) && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (invokedDirectly) {
  try {
    process.exitCode = main();
  } catch (err) {
    if (err instanceof UsageError) {
      console.error(`rules-gc: ${err.message}\n`);
      console.error(usage());
      process.exitCode = 2;
    } else if (err instanceof RefusedError) {
      console.error(`rules-gc: ${err.message}`);
      process.exitCode = 1;
    } else {
      console.error(`rules-gc: 未预期错误: ${err && err.stack ? err.stack : err}`);
      process.exitCode = 2;
    }
  }
}
