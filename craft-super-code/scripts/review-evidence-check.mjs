#!/usr/bin/env node
/**
 * review-evidence-check.mjs — 评审 findings 的「证据锚点」机械校验。
 *
 * review-report.mjs 已做结构校验；本脚本在其之外只回答一个问题：
 * 每条 finding 的 evidence 是否含可复现锚点（对抗只是意见，证据才是结论）。
 * 没有锚点的 finding 无法被第三方复现，不应作为合入决策的依据。
 *
 * 锚点判定（满足其一即可）：
 *   (a) 含 file:line 或 path:行号（形如 src/app.ts:42）
 *   (b) 含命令+输出片段（以 $ 开头，或含 exit / FAIL / passed / Error 等可观察词）
 *   (c) 含 sha256 / 短 hash / digest
 *
 * 额外机械校验：
 *   - trigger 与 consequence 必须非空；
 *   - disposition=fixed 必须有 recurrence_guard（"N/A" 必须带理由）；
 *   - file+line+trigger 相同但 severity 冲突 → 报错（发现重复记录口径不一致）。
 *
 * 用法：
 *   node scripts/review-evidence-check.mjs --root DIR --input FILE [--json] [--help]
 *
 * --json 时 stdout 输出单行 {ok, findings, violations:[{index,field,reason}]}。
 *
 * 退出码：0 = 全部通过，1 = 存在 violation，2 = 用法/IO 错误。
 */

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ANCHOR_KINDS = ["file_line", "command_output", "hash"];

class UsageError extends Error {}

function log(message) {
  try {
    process.stderr.write(`[super-code review-evidence-check] ${message}\n`);
  } catch {
    // stderr 不可用时无需处理
  }
}

function usage() {
  return `review-evidence-check.mjs — 评审 findings 的证据锚点机械校验

用法：
  node scripts/review-evidence-check.mjs --root DIR --input FILE [--json] [--help]

锚点判定（evidence 满足其一即可）：
  (a) file:line 或 path:行号        例：src/app.ts:42
  (b) 命令+输出片段                 例：\$ node --test => 12 passed，或含 exit/FAIL/Error 等可观察词
  (c) sha256 / 短 hash / digest     例：sha256:abcd1234…

额外校验：
  - trigger 与 consequence 非空；
  - disposition=fixed 必须有 recurrence_guard（"N/A" 需带理由）；
  - file+line+trigger 相同但 severity 冲突 → 报错。

退出码：0 全部通过，1 存在 violation，2 用法/IO 错误。`;
}

function parseArgs(argv) {
  const args = { root: process.cwd(), input: null, json: false, help: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    switch (arg) {
      case "--root":
        args.root = argv[++i];
        if (!args.root) throw new UsageError("--root 需要一个值");
        break;
      case "--input":
        args.input = argv[++i];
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
        throw new UsageError(`多余参数: ${arg}`);
    }
  }
  return args;
}

// (a) file:line / path:行号 —— 冒号前需含路径分隔符或扩展名点，避免误匹配纯数字
const RE_FILE_LINE = /[\w.\-/\\]*[./\\][\w.\-/\\]*:\d{1,6}(?!\d)/;
// (b) 命令 + 可观察输出
const RE_COMMAND_PROMPT = /(^|\n)\s*\$\s+\S/;
const RE_OBSERVABLE = /\b(exit(?:\s*code)?|exited|FAIL(?:ED)?|PASSED|passed|failed|Error|errno|timeout|denied|not found)\b/i;
// (c) hash / digest
const RE_HASH_ALGO = /\bsha(?:256|1|512|3)\b|\bmd5\b|\bdigest\b/i;
const RE_HEX_TOKEN = /\b[0-9a-f]{8,}\b/i;

function anchorKind(evidence) {
  const text = String(evidence);
  if (RE_FILE_LINE.test(text)) return "file_line";
  if (RE_COMMAND_PROMPT.test(text) || RE_OBSERVABLE.test(text)) return "command_output";
  if (RE_HASH_ALGO.test(text) || RE_HEX_TOKEN.test(text)) return "hash";
  return null;
}

/** 单条 finding 的机械校验；返回 violation 列表（可能为空）。 */
function checkFinding(finding, index) {
  const violations = [];
  const where = `findings[${index}]`;

  if (!finding || typeof finding !== "object" || Array.isArray(finding)) {
    return [{ index, field: "finding", reason: `${where} 必须是对象` }];
  }

  // 证据锚点：没有锚点的 finding 无法复现
  if (typeof finding.evidence !== "string" || !finding.evidence.trim()) {
    violations.push({ index, field: "evidence", reason: `${where}.evidence 缺失或为空，需要可复现锚点` });
  } else {
    const kind = anchorKind(finding.evidence);
    if (!kind) {
      violations.push({
        index,
        field: "evidence",
        reason: `${where}.evidence 缺少可复现锚点（需要 file:line、命令+输出片段或 hash/digest 之一）`,
      });
    }
  }

  // trigger / consequence 非空
  if (typeof finding.trigger !== "string" || !finding.trigger.trim()) {
    violations.push({ index, field: "trigger", reason: `${where}.trigger 缺失或为空` });
  }
  if (typeof finding.consequence !== "string" || !finding.consequence.trim()) {
    violations.push({ index, field: "consequence", reason: `${where}.consequence 缺失或为空` });
  }

  // disposition=fixed 必须有 recurrence_guard，"N/A" 需带理由
  if (finding.disposition === "fixed") {
    const guard = typeof finding.recurrence_guard === "string" ? finding.recurrence_guard.trim() : "";
    if (!guard) {
      violations.push({
        index,
        field: "recurrence_guard",
        reason: `${where}.disposition=fixed 但缺少 recurrence_guard（补一条检查，或写 "N/A: <理由>"）`,
      });
    } else if (/^n\/a\s*$/i.test(guard) || (/^n\/a\b/i.test(guard) && !/^n\/a\s*:\s*\S/i.test(guard))) {
      violations.push({
        index,
        field: "recurrence_guard",
        reason: `${where}.recurrence_guard 为 "N/A" 时必须带理由（"N/A: <理由>"）`,
      });
    }
  }

  return violations;
}

/** file+line+trigger 相同但 severity 冲突 → 报错。 */
function checkSeverityConflicts(findings) {
  const violations = [];
  const groups = new Map();
  for (const [index, finding] of findings.entries()) {
    if (!finding || typeof finding !== "object" || Array.isArray(finding)) continue;
    if (typeof finding.file !== "string" || !finding.file.trim()) continue;
    if (typeof finding.trigger !== "string" || !finding.trigger.trim()) continue;
    const key = `${finding.file}:${finding.line ?? 0}:${finding.trigger}`;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push({ index, severity: finding.severity });
  }
  for (const [, members] of groups) {
    const severities = new Set(members.map((m) => m.severity));
    if (severities.size > 1) {
      for (const member of members) {
        violations.push({
          index: member.index,
          field: "severity",
          reason: `file/line/trigger 相同的记录严重度冲突（${members.map((m) => `#${m.index}=${String(m.severity)}`).join(", ")}），先统一口径`,
        });
      }
    }
  }
  return violations;
}

function readFindings(inputPath) {
  let raw;
  try {
    raw = fs.readFileSync(inputPath, "utf8");
  } catch (err) {
    log(`无法读取输入文件: ${inputPath} (${err.message})`);
    process.exit(2);
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    log(`输入不是合法 JSON: ${err.message}`);
    process.exit(2);
  }
  const list = Array.isArray(parsed) ? parsed : parsed && Array.isArray(parsed.findings) ? parsed.findings : null;
  if (!list) {
    log('输入必须是数组或 {"findings": [...]}');
    process.exit(2);
  }
  return list;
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
  if (!args.input) throw new UsageError("--input 是必填项");

  const root = path.resolve(args.root);
  if (!fs.existsSync(root) || !fs.statSync(root).isDirectory()) {
    log(`项目根目录不存在: ${root}`);
    return 2;
  }
  const inputPath = path.isAbsolute(args.input) ? args.input : path.resolve(root, args.input);
  const findings = readFindings(inputPath);

  const violations = [];
  for (const [index, finding] of findings.entries()) {
    violations.push(...checkFinding(finding, index));
  }
  violations.push(...checkSeverityConflicts(findings));

  const ok = violations.length === 0;
  if (args.json) {
    process.stdout.write(`${JSON.stringify({ ok, findings: findings.length, violations })}\n`);
  } else {
    console.log(`review-evidence-check: 共 ${findings.length} 条 finding，${violations.length} 条 violation`);
    for (const violation of violations) {
      const finding = findings[violation.index];
      const file = finding && typeof finding === "object" ? String(finding.file ?? "?") : "?";
      console.log(`  VIOLATION #${violation.index} ${file} [${violation.field}] ${violation.reason}`);
    }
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
