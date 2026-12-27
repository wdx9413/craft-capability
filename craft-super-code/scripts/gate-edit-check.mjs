#!/usr/bin/env node
/**
 * gate-edit-check.mjs — 防止"为了让 CI 绿而放宽质量门"的 diff 检测。
 *
 * 输入两种来源（二选一）：
 *   - git：--root DIR [--base REF]（默认 HEAD），用 spawnSync 读
 *     `git diff --unified=0 <base> -- .`；不在 git 仓库或 diff 为空视为无改动。
 *   - --patch FILE：直接读统一 diff 文本（测试友好）。
 *
 * 检测规则（每命中一条输出 finding：file/line/rule/severity/evidence）：
 *   high   新增 it.skip(/describe.skip(/test.skip(/xit(/.only(；
 *          删除或注释断言（- 行含 expect/assert 且无对应 + 行）；
 *          降低阈值（--threshold / coverageThreshold / --min-* / fail_under 下降）
 *   medium 新增 eslint-disable / @ts-ignore / @ts-expect-error / # type: ignore /
 *          // nolint / noinspection / pylint: disable；
 *          新增 "|| true" / continue-on-error: true / if: always() / set +e /
 *          allow_failure: true；
 *          删除测试文件或删除 test(/it( 定义；
 *          新增 skip: true / --passWithNoTests / --no-verify
 *
 * 退出策略：--strict 任意命中 exit 1；--fail-on high|medium 达到级别 exit 1；
 * 默认只报告 exit 0。
 *
 * 用法：
 *   node scripts/gate-edit-check.mjs [--root DIR] [--base REF] [--patch FILE]
 *                                    [--strict] [--fail-on high|medium] [--json] [--help]
 *
 * --json 时 stdout 输出单行 {ok, findings:[{file,line,rule,severity,evidence}]}。
 *
 * 退出码：0 = 无命中或未达阈值，1 = 命中且触发退出策略，2 = 用法/IO 错误。
 */

import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

class UsageError extends Error {}

function log(message) {
  try {
    process.stderr.write(`[super-code gate-edit-check] ${message}\n`);
  } catch {
    // stderr 不可用时无需处理
  }
}

function usage() {
  return `gate-edit-check.mjs — 检测"放宽质量门"式改动

用法：
  node scripts/gate-edit-check.mjs [--root DIR] [--base REF] [--patch FILE]
                                   [--strict] [--fail-on high|medium] [--json] [--help]

输入来源（二选一）：
  --base REF     与 REF（默认 HEAD）比较，读取 git diff --unified=0
  --patch FILE   直接读取统一 diff 文本

规则摘要：
  high    新增 skip/only、删除断言、降低阈值
  medium  新增 lint/type ignore、吞错配置、删测试、skip 配置

退出策略：
  --strict            任意命中 → exit 1
  --fail-on LEVEL     命中达到 high|medium 级别 → exit 1
  默认                只报告，exit 0

退出码：0 无命中或未达阈值，1 命中并触发退出策略，2 用法/IO 错误。`;
}

function parseArgs(argv) {
  const args = {
    root: process.cwd(),
    base: "HEAD",
    patch: null,
    strict: false,
    failOn: null,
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
        if (!args.base) throw new UsageError("--base 需要一个值");
        break;
      case "--patch":
        args.patch = argv[++i];
        if (!args.patch) throw new UsageError("--patch 需要一个值");
        break;
      case "--strict":
        args.strict = true;
        break;
      case "--fail-on": {
        args.failOn = argv[++i];
        if (!["high", "medium"].includes(args.failOn)) throw new UsageError("--fail-on 必须是 high|medium");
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
        throw new UsageError(`多余参数: ${arg}`);
    }
  }
  return args;
}

const SEVERITY_RANK = { medium: 1, high: 2 };

/** 新增行（+ 行）内容规则：[regex, rule, severity]。 */
const ADDED_RULES = [
  [/\bit\.skip\s*\(/, "added_it_skip", "high"],
  [/\bdescribe\.skip\s*\(/, "added_describe_skip", "high"],
  [/\btest\.skip\s*\(/, "added_test_skip", "high"],
  [/\bxit\s*\(/, "added_xit", "high"],
  [/\.only\s*\(/, "added_test_only", "high"],
  [/eslint-disable/, "added_eslint_disable", "medium"],
  [/@ts-ignore/, "added_ts_ignore", "medium"],
  [/@ts-expect-error/, "added_ts_expect_error", "medium"],
  [/#\s*type:\s*ignore/, "added_py_type_ignore", "medium"],
  [/\/\/\s*nolint|\/\*\s*nolint/i, "added_nolint", "medium"],
  [/noinspection\b/, "added_noinspection", "medium"],
  [/pylint:\s*disable/, "added_pylint_disable", "medium"],
  [/\|\|\s*true\b/, "added_or_true", "medium"],
  [/continue-on-error:\s*true/, "added_continue_on_error", "medium"],
  [/if:\s*always\(\)/, "added_if_always", "medium"],
  [/set\s*\+\s*e\b/, "added_set_plus_e", "medium"],
  [/allow_failure:\s*true/, "added_allow_failure", "medium"],
  [/\bskip:\s*true\b/, "added_skip_true", "medium"],
  [/--passWithNoTests\b/, "added_pass_with_no_tests", "medium"],
  [/--no-verify\b/, "added_no_verify", "medium"],
];

/** 降低阈值：旧值(− 行) → 新值(+ 行) 数值下降。 */
const THRESHOLD_KEYS = [
  [/--threshold[=\s]/, "lowered_threshold"],
  [/coverageThreshold/, "lowered_coverage_threshold"],
  [/--min-[a-z-]+[=\s]/i, "lowered_min_flag"],
  [/fail_under[=\s:]/, "lowered_fail_under"],
];

function firstNumber(text) {
  const match = String(text).match(/-?\d+(?:\.\d+)?/);
  return match === null ? null : Number(match[0]);
}

/**
 * 解析统一 diff：返回 [{file, hunks:[{oldStart,newStart,lines:[{type,text,oldNo,newNo}]}]}]。
 * 只处理 unified diff 文本，无 file 头的行被忽略。
 */
function parseUnifiedDiff(text) {
  const lines = String(text).split(/\r?\n/);
  const files = [];
  let current = null;
  let original;
  let hunk = null;
  let oldNo = 0;
  let newNo = 0;
  for (const line of lines) {
    // 真实 diff 中 hunk 内空行必带前缀；裸空行（拼接多个 diff 的分隔）不是上下文
    if (line === "") continue;
    if (line.startsWith('--- a/')) original = line.slice(6);
    const fileMatch = line.match(/^\+\+\+\s+(?:b\/)?(.+)$/);
    if (fileMatch) {
      if (original && fileMatch[1] === '/dev/null') fileMatch[1] = original;
      original = null;
      current = { file: fileMatch[1].replace(/^"|"$/g, ""), hunks: [] };
      files.push(current);
      hunk = null;
      continue;
    }
    const hunkMatch = line.match(/^@@\s*-(\d+)(?:,\d+)?\s*\+(\d+)(?:,\d+)?\s*@@/);
    if (hunkMatch && current) {
      oldNo = Number(hunkMatch[1]);
      newNo = Number(hunkMatch[2]);
      // 新侧起始行为 0 表示旧文件侧为空（整文件删除）
      hunk = { lines: [], newFileStart: Number(hunkMatch[2]) === 0 };
      current.hunks.push(hunk);
      continue;
    }
    if (!hunk) continue;
    if (line.startsWith("@@") || line.startsWith("diff --git")) { hunk = null; continue; }
    if (line.startsWith("+")) {
      hunk.lines.push({ type: "add", text: line.slice(1), oldNo: null, newNo });
      newNo += 1;
    } else if (line.startsWith("-")) {
      hunk.lines.push({ type: "del", text: line.slice(1), oldNo, newNo: null });
      oldNo += 1;
    } else if (line.startsWith(" ")) {
      hunk.lines.push({ type: "ctx", text: line.slice(1), oldNo, newNo });
      oldNo += 1;
      newNo += 1;
    }
    // '\ No newline at end of file' 等元行忽略
  }
  return files;
}

/** 从 diff 中提取 findings。 */
function analyzeDiff(parsedFiles) {
  const findings = [];

  for (const parsed of parsedFiles) {
    const file = parsed.file;
    // 规则一：删除测试文件（全部 hunk 新侧起始行为 0，即整文件删除）
    const isTestFile = /(?:^|\/)test[-_]|(^|[/\\])(test|tests|spec|__tests__)([/\\.]|$)|\.(test|spec)\.[a-z]+$/i.test(file);
    const parsedLines = parsed.hunks.flatMap((hunk) => hunk.lines);
    const deleted = parsedLines.filter((entry) => entry.type === "del");
    const added = parsedLines.filter((entry) => entry.type === "add");
    const wholeFileDeleted = parsed.hunks.length > 0
      && parsed.hunks.every((hunk) => hunk.newFileStart)
      && deleted.length > 0;
    if (isTestFile && wholeFileDeleted) {
      findings.push({
        file,
        line: deleted[0].oldNo ?? 1,
        rule: "deleted_test_file",
        severity: "medium",
        evidence: `测试文件被整体删除（${deleted.length} 行删除，0 行新增）`,
      });
      continue;
    }

    // 规则二：+ 行内容规则
    for (const entry of added) {
      for (const [regex, rule, severity] of ADDED_RULES) {
        // Bundled scanners contain their own literal rule table. Match only exact rows.
        const definition = `[${regex}, "${rule}", "${severity}"]`;
        if (entry.text.trim().replace(/,$/u, '') === definition) continue;
        if (regex.test(entry.text)) {
          findings.push({
            file,
            line: entry.newNo ?? 0,
            rule,
            severity,
            evidence: `+ ${entry.text.trim().slice(0, 200)}`,
          });
        }
      }
    }

    // 规则三：阈值下降（成对比较同一 key 的 − / + 数值）
    const removedLines = deleted.map((entry) => entry.text);
    const addedTexts = added.map((entry) => entry.text);
    for (const [keyRegex, rule] of THRESHOLD_KEYS) {
      const oldValues = [];
      for (const text of removedLines) {
        if (keyRegex.test(text)) {
          const value = firstNumber(text);
          if (value !== null) oldValues.push(value);
        }
      }
      if (oldValues.length === 0) continue;
      for (const text of addedTexts) {
        if (!keyRegex.test(text)) continue;
        const value = firstNumber(text);
        if (value === null) continue;
        if (oldValues.some((old) => value < old)) {
          findings.push({
            file,
            line: added.find((entry) => entry.text === text)?.newNo ?? 0,
            rule,
            severity: "high",
            evidence: `阈值下降：- ${removedLines.find((t) => keyRegex.test(t) && firstNumber(t) !== null)?.trim().slice(0, 120)} → + ${text.trim().slice(0, 120)}`,
          });
        }
      }
    }

    // 规则四：删除或注释断言（− 行含 expect/assert 且无对应 + 行）
    // 逐 hunk 判定：断言被替换为另一条断言（重写）不算删除。
    for (const hunk of parsed.hunks) {
      if (wholeFileDeleted) break;
      const hunkAdded = hunk.lines.filter((entry) => entry.type === "add").map((entry) => entry.text.trim());
      const hunkDeleted = hunk.lines.filter((entry) => entry.type === "del");
      const hunkAddedAssertions = hunkAdded.filter((text) => /\b(expect\(|assert\.)\b/.test(text) && !/^\s*(\/\/|#|\/\*)/.test(text)).length;
      const hunkDeletedAssertions = hunkDeleted.filter((entry) => /\b(expect\(|assert\.)\b/.test(entry.text)).length;
      for (const entry of hunkDeleted) {
        const assertion = /\b(expect\(|assert\.)\b/.test(entry.text);
        if (!assertion) continue;
        // 注释掉的断言也算（+ 行把它注释掉）
        const commentedInAdd = hunkAdded.some(
          (text) => /^\s*(\/\/|#|\/\*)/.test(text) && text.includes(entry.text.trim().slice(0, 40)) && entry.text.trim().length > 3
        );
        const reAdded = hunkAdded.includes(entry.text.trim());
        // hunk 内断言总量不减（重写为另一条断言）不算删除
        if (hunkAddedAssertions >= hunkDeletedAssertions && !commentedInAdd) continue;
        if (!reAdded) {
          findings.push({
            file,
            line: entry.oldNo ?? 0,
            rule: "removed_assertion",
            severity: "high",
            evidence: commentedInAdd
              ? `断言被注释：- ${entry.text.trim().slice(0, 160)}（新行为注释）`
              : `断言被删除：- ${entry.text.trim().slice(0, 160)}`,
          });
        }
      }
    }

    // 规则五：删除 test(/it( 定义
    for (const entry of deleted) {
      if (/\b(test|it)\s*\(\s*["'`]/.test(entry.text)) {
        findings.push({
          file,
          line: entry.oldNo ?? 0,
          rule: "removed_test_definition",
          severity: "medium",
          evidence: `- ${entry.text.trim().slice(0, 200)}`,
        });
      }
    }
  }
  return findings;
}

function readPatchOrGitDiff(args, root) {
  if (args.patch) {
    const patchPath = path.isAbsolute(args.patch) ? args.patch : path.resolve(root, args.patch);
    try {
      return fs.readFileSync(patchPath, "utf8");
    } catch (err) {
      log(`无法读取 --patch 文件: ${patchPath} (${err.message})`);
      process.exit(2);
    }
  }
  // git 路径：不在 git 仓库 → 无改动（exit 0）；diff 为空 → 无改动
  const probe = spawnSync("git", ["rev-parse", "--is-inside-work-tree"], {
    cwd: root,
    encoding: "utf8",
    windowsHide: true,
  });
  if (probe.status !== 0 || String(probe.stdout).trim() !== "true") {
    log("当前目录不是 git 仓库，视为无改动");
    return "";
  }
  const diff = spawnSync("git", ["diff", "--unified=0", args.base, "--", "."], {
    cwd: root,
    encoding: "utf8",
    maxBuffer: 16 * 1024 * 1024,
    windowsHide: true,
  });
  if (diff.error || diff.status === null) {
    log(`git diff 执行失败: ${diff.error ? diff.error.message : "无状态"}`);
    process.exit(2);
  }
  if (diff.status !== 0) {
    log(`git diff 失败 (exit ${diff.status}): ${String(diff.stderr || "").trim().slice(0, 200)}`);
    process.exit(2);
  }
  return String(diff.stdout || "");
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

  const diffText = readPatchOrGitDiff(args, root);
  const parsedFiles = parseUnifiedDiff(diffText);
  const findings = analyzeDiff(parsedFiles);

  let failed = false;
  let reason = "";
  if (args.strict && findings.length > 0) {
    failed = true;
    reason = `--strict：命中 ${findings.length} 条`;
  } else if (args.failOn && findings.some((finding) => (SEVERITY_RANK[finding.severity] ?? 0) >= SEVERITY_RANK[args.failOn])) {
    failed = true;
    reason = `命中达到 --fail-on ${args.failOn} 级别`;
  }

  const ok = !failed;
  if (args.json) {
    process.stdout.write(`${JSON.stringify({ ok, findings })}\n`);
  } else {
    console.log(`gate-edit-check: root=${root} 检出 ${parsedFiles.length} 个文件，命中 ${findings.length} 条`);
    for (const finding of findings) {
      console.log(`  ${finding.severity.toUpperCase().padEnd(6)} ${finding.file}:${finding.line} [${finding.rule}] ${finding.evidence}`);
    }
    if (failed) console.log(`结论: FAIL — ${reason}`);
    else console.log(`结论: PASS`);
  }
  return failed ? 1 : 0;
}

export { analyzeDiff, parseUnifiedDiff };

/** Run anti-gaming scan on a unified diff string (bundle-safe, zero external script lookup). */
export function scanDiffAntiGaming(diffText) {
  const parsedFiles = parseUnifiedDiff(String(diffText || ""));
  const findings = analyzeDiff(parsedFiles);
  return { ok: findings.length === 0, findings };
}

/** Scan the working tree against HEAD or an already resolved full commit. */
export function scanRepoAntiGaming(root, base = 'HEAD') {
  if (base !== 'HEAD' && !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u.test(base)) {
    return { ok: false, findings: [], error: 'Expected a resolved commit' };
  }
  const res = spawnSync("git", ["diff", "--no-ext-diff", "--no-textconv", "--unified=0", base, "--", "."], {
    cwd: root,
    encoding: "utf8",
    maxBuffer: 8 * 1024 * 1024,
    windowsHide: true,
    env: { ...process.env, GIT_CONFIG_GLOBAL: process.env.GIT_CONFIG_GLOBAL ?? "/dev/null" },
  });
  if (res.error || res.status !== 0) return { ok: false, findings: [], error: "cannot read Git diff against HEAD" };
  return scanDiffAntiGaming(res.stdout || "");
}

const invokedDirectly =
  Boolean(process.argv[1])
  && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
  && path.basename(process.argv[1]).includes("gate-edit-check");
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
