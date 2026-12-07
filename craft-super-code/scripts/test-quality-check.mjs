#!/usr/bin/env node
/**
 * test-quality-check.mjs — static heuristics for weak tests in changed files.
 *
 * This is a hint tool, not a proof: it catches common patterns that make tests
 * look green without asserting behavior. Use --strict to make findings fail.
 *
 * Usage:
 *   node scripts/test-quality-check.mjs [--root DIR] [--base REF]
 *                                       [--diff FILE] [--files a,b]
 *                                       [--strict] [--json] [--help]
 *
 * Exit codes: 0 pass (or findings without --strict), 1 findings with
 * --strict, 2 usage/IO.
 */
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";

class UsageError extends Error {}

const RULES = [
  { id: "disabled-test", severity: "major", re: /(?:\.skip\s*\(|\bxit\s*\(|\bxdescribe\s*\(|@pytest\.mark\.skip|unittest\.skip)/ },
  { id: "vacuous-assertion", severity: "minor", re: /(?:assert\.ok\s*\(\s*true\s*\)|expect\s*\(\s*true\s*\)\s*\.\s*toBe\s*\(\s*true\s*\)|assert\s+True\b|assertEqual\s*\(\s*1\s*,\s*1\s*\))/ },
  { id: "sleep-in-test", severity: "minor", re: /(?:\bThread\.sleep\s*\(|\btime\.sleep\s*\(|\bawait\s+sleep\s*\(|\bsetTimeout\s*\(\s*\d+\s*\)\s*\))/ },
  { id: "snapshot-only", severity: "minor", re: /toMatchSnapshot\s*\(/ },
];

function usage() {
  return `test-quality-check.mjs — weak-test heuristics for changed files

Usage:
  node scripts/test-quality-check.mjs [options]

Options:
  --root DIR    Project root (default: current directory)
  --base REF    Git base for changed files (default: HEAD~1)
  --diff FILE   Read a unified diff from FILE
  --files a,b   Check these files instead of a git diff
  --strict      Exit 1 when any finding exists
  --json        Print JSON
  --help        Show this help

Exit codes: 0 pass, 1 findings with --strict, 2 usage/IO.`;
}

function parseArgs(argv) {
  const args = { root: process.cwd(), base: "HEAD~1", diff: null, files: null, strict: false, json: false, help: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    switch (arg) {
      case "--root": args.root = argv[++i]; if (!args.root) throw new UsageError("--root requires a value"); break;
      case "--base": args.base = argv[++i]; if (!args.base) throw new UsageError("--base requires a value"); break;
      case "--diff": args.diff = argv[++i]; if (!args.diff) throw new UsageError("--diff requires a value"); break;
      case "--files": args.files = argv[++i].split(",").map((f) => f.trim()).filter(Boolean); if (!args.files.length) throw new UsageError("--files requires a value"); break;
      case "--strict": args.strict = true; break;
      case "--json": args.json = true; break;
      case "--help": case "-h": args.help = true; break;
      default:
        if (arg.startsWith("-")) throw new UsageError(`unknown option: ${arg}`);
        throw new UsageError(`unexpected argument: ${arg}`);
    }
  }
  return args;
}

function isTestFile(file) {
  const base = path.basename(file);
  const normalized = file.split(path.sep).join("/");
  return /\.(?:test|spec)\.[^.]+$/.test(base)
    || /(?:^|\/)__tests__\//.test(normalized)
    || /(?:^|\/)tests?\//.test(normalized)
    || /_test\.py$/.test(base)
    || /^test_.*\.py$/.test(base)
    || /(?:Test|Tests)\.java$/.test(base);
}

function changedFiles(options, root) {
  if (options.files) return options.files;
  if (options.diff) {
    const diff = fs.readFileSync(path.resolve(options.diff), "utf8");
    return [...diff.matchAll(/^\+\+\+ b\/(.+)$/gm)].map((match) => match[1]);
  }
  const diff = execFileSync("git", ["-C", root, "diff", "--name-only", "--no-color", options.base], {
    encoding: "utf8",
    maxBuffer: 16 * 1024 * 1024,
  });
  return diff.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
}

function scanFile(root, file) {
  const full = path.resolve(root, file);
  if (!fs.existsSync(full)) return [];
  const findings = [];
  const lines = fs.readFileSync(full, "utf8").split(/\r?\n/);
  for (const [index, line] of lines.entries()) {
    for (const rule of RULES) {
      if (rule.re.test(line)) {
        findings.push({
          file: file.split(path.sep).join("/"),
          line: index + 1,
          rule: rule.id,
          severity: rule.severity,
          excerpt: line.trim().slice(0, 160),
        });
      }
    }
  }
  return findings;
}

function main() {
  let options;
  try {
    options = parseArgs(process.argv.slice(2));
  } catch (err) {
    if (err instanceof UsageError) {
      console.error(`test-quality-check: ${err.message}\n`);
      console.error(usage());
      process.exit(2);
    }
    throw err;
  }
  if (options.help) {
    console.log(usage());
    return;
  }

  const root = path.resolve(options.root);
  let files;
  try {
    files = changedFiles(options, root);
  } catch (err) {
    console.error(`test-quality-check: cannot determine changed files: ${err && err.message ? err.message : err}`);
    process.exit(2);
  }
  const testFiles = files.filter(isTestFile);
  const findings = testFiles.flatMap((file) => scanFile(root, file));
  const report = {
    schema: "super-code.test-quality.v1",
    root,
    scanned: testFiles,
    findings,
    ok: findings.length === 0,
  };

  if (options.json) console.log(JSON.stringify(report, null, 2));
  else {
    console.log(`test-quality-check: ${testFiles.length} test file(s)`);
    for (const finding of findings) {
      console.log(`  ${finding.severity.toUpperCase().padEnd(6)} ${finding.file}:${finding.line} ${finding.rule} — ${finding.excerpt}`);
    }
    console.log(`Summary: ${findings.length} finding(s) — ${report.ok ? "PASS" : options.strict ? "FAIL" : "WARN"}`);
  }
  process.exitCode = options.strict && findings.length > 0 ? 1 : 0;
}

try {
  main();
} catch (err) {
  if (err instanceof UsageError) {
    console.error(`test-quality-check: ${err.message}\n`);
    console.error(usage());
    process.exit(2);
  }
  console.error(`test-quality-check: unexpected error: ${err && err.stack ? err.stack : err}`);
  process.exit(2);
}