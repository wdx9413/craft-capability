#!/usr/bin/env node
/**
 * coverage-gate.mjs — changed-line coverage gate.
 *
 * Parses lcov (JS/TS), Cobertura XML (Python/other), or JaCoCo XML (Java),
 * intersects the coverage map with lines added by a git diff, and fails when
 * changed-line coverage is below the threshold.
 *
 * Usage:
 *   node scripts/coverage-gate.mjs --coverage FILE [--root DIR] [--base REF]
 *                                  [--diff FILE] [--threshold 100]
 *                                  [--json] [--help]
 *
 * Exit codes: 0 pass, 1 below threshold, 2 usage/IO/parse error.
 */
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";

class UsageError extends Error {}

function usage() {
  return `coverage-gate.mjs — changed-line coverage gate

Usage:
  node scripts/coverage-gate.mjs --coverage FILE [options]

Options:
  --coverage FILE   lcov / Cobertura XML / JaCoCo XML
  --root DIR        Project root (default: current directory)
  --base REF        Git base for the diff (default: HEAD~1)
  --diff FILE       Read a unified diff from FILE instead of git
  --threshold N     Required changed-line coverage percent (default: 100)
  --json            Print a JSON report
  --help            Show this help

Exit codes: 0 pass, 1 below threshold, 2 usage/IO/parse error.`;
}

function parseArgs(argv) {
  const args = { coverage: null, root: process.cwd(), base: "HEAD~1", diff: null, threshold: 100, json: false, help: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    switch (arg) {
      case "--coverage": args.coverage = argv[++i]; if (!args.coverage) throw new UsageError("--coverage requires a value"); break;
      case "--root": args.root = argv[++i]; if (!args.root) throw new UsageError("--root requires a value"); break;
      case "--base": args.base = argv[++i]; if (!args.base) throw new UsageError("--base requires a value"); break;
      case "--diff": args.diff = argv[++i]; if (!args.diff) throw new UsageError("--diff requires a value"); break;
      case "--threshold": {
        const value = Number(argv[++i]);
        if (!Number.isFinite(value) || value < 0 || value > 100) throw new UsageError("--threshold must be 0..100");
        args.threshold = value;
        break;
      }
      case "--json": args.json = true; break;
      case "--help": case "-h": args.help = true; break;
      default:
        if (arg.startsWith("-")) throw new UsageError(`unknown option: ${arg}`);
        throw new UsageError(`unexpected argument: ${arg}`);
    }
  }
  return args;
}

function addHit(map, file, line, hits) {
  const normalized = String(file).split(path.sep).join("/");
  let lines = map.get(normalized);
  if (!lines) {
    lines = new Map();
    map.set(normalized, lines);
  }
  const previous = lines.get(line) || 0;
  lines.set(line, previous + hits);
}

export function parseLcov(text) {
  const map = new Map();
  let file = null;
  for (const line of String(text).split(/\r?\n/)) {
    if (line.startsWith("SF:")) file = line.slice(3).trim();
    else if (line.startsWith("DA:") && file) {
      const [lineNo, hits] = line.slice(3).split(",");
      const number = Number(lineNo);
      const count = Number(hits);
      if (Number.isFinite(number) && Number.isFinite(count)) addHit(map, file, number, count);
    } else if (line === "end_of_record") file = null;
  }
  return map;
}

export function parseCobertura(xml) {
  const map = new Map();
  const classRe = /<class\b[^>]*\bfilename="([^"]+)"[^>]*>([\s\S]*?)<\/class>/g;
  let match;
  while ((match = classRe.exec(String(xml))) !== null) {
    const file = match[1];
    const body = match[2];
    const lineRe = /<line\b[^>]*\bnumber="(\d+)"[^>]*\bhits="(\d+)"/g;
    let lineMatch;
    while ((lineMatch = lineRe.exec(body)) !== null) {
      addHit(map, file, Number(lineMatch[1]), Number(lineMatch[2]));
    }
  }
  return map;
}

export function parseJacoco(xml) {
  const map = new Map();
  const packageRe = /<package\b[^>]*\bname="([^"]*)"[^>]*>([\s\S]*?)<\/package>/g;
  let packageMatch;
  while ((packageMatch = packageRe.exec(String(xml))) !== null) {
    const packageName = packageMatch[1];
    const body = packageMatch[2];
    const sourceRe = /<sourcefile\b[^>]*\bname="([^"]+)"[^>]*>([\s\S]*?)<\/sourcefile>/g;
    let sourceMatch;
    while ((sourceMatch = sourceRe.exec(body)) !== null) {
      const file = packageName ? `${packageName}/${sourceMatch[1]}` : sourceMatch[1];
      const lineRe = /<line\b[^>]*\bnr="(\d+)"[^>]*\bmi="(\d+)"[^>]*\bci="(\d+)"/g;
      let lineMatch;
      while ((lineMatch = lineRe.exec(sourceMatch[2])) !== null) {
        addHit(map, file, Number(lineMatch[1]), Number(lineMatch[3]));
      }
    }
  }
  return map;
}

export function parseUnifiedDiff(diff) {
  const changed = new Map();
  let current = null;
  for (const line of String(diff).split(/\r?\n/)) {
    if (line.startsWith("+++ ")) {
      const value = line.slice(4).trim();
      current = value === "/dev/null" ? null : value.replace(/^b\//, "");
      continue;
    }
    if (!current) continue;
    const hunk = line.match(/^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/);
    if (!hunk) continue;
    const start = Number(hunk[1]);
    const count = hunk[2] === undefined ? 1 : Number(hunk[2]);
    let lines = changed.get(current);
    if (!lines) {
      lines = new Set();
      changed.set(current, lines);
    }
    for (let offset = 0; offset < count; offset += 1) lines.add(start + offset);
  }
  return changed;
}

function lookupCoverage(map, file) {
  if (map.has(file)) return map.get(file);
  for (const [key, lines] of map) {
    if (key.endsWith(`/${file}`) || file.endsWith(`/${key}`) || path.basename(key) === path.basename(file)) return lines;
  }
  return null;
}

export function evaluateCoverage(coverage, changed, threshold = 100) {
  const uncovered = [];
  let total = 0;
  let covered = 0;
  for (const [file, lines] of changed) {
    const fileCoverage = lookupCoverage(coverage, file);
    for (const line of [...lines].sort((a, b) => a - b)) {
      total += 1;
      const hits = fileCoverage ? fileCoverage.get(line) : undefined;
      if (hits && hits > 0) covered += 1;
      else uncovered.push({ file, line });
    }
  }
  const rate = total === 0 ? 100 : (covered / total) * 100;
  return {
    threshold,
    total,
    covered,
    uncovered,
    rate: Math.round(rate * 100) / 100,
    ok: rate >= threshold,
  };
}

function detectFormat(text) {
  const head = String(text).trimStart().slice(0, 200);
  if (head.startsWith("TN:") || /^SF:/m.test(text)) return "lcov";
  if (/<coverage\b/.test(head)) return "cobertura";
  if (/<report\b/.test(head)) return "jacoco";
  return "unknown";
}

function readDiff(options, root) {
  if (options.diff) return fs.readFileSync(path.resolve(options.diff), "utf8");
  return execFileSync("git", ["-C", root, "diff", "--unified=0", "--no-color", options.base], {
    encoding: "utf8",
    maxBuffer: 16 * 1024 * 1024,
  });
}

function main() {
  let options;
  try {
    options = parseArgs(process.argv.slice(2));
  } catch (err) {
    if (err instanceof UsageError) {
      console.error(`coverage-gate: ${err.message}\n`);
      console.error(usage());
      process.exit(2);
    }
    throw err;
  }
  if (options.help) {
    console.log(usage());
    return;
  }
  if (!options.coverage) throw new UsageError("--coverage is required");

  const root = path.resolve(options.root);
  const coveragePath = path.resolve(options.coverage);
  if (!fs.existsSync(coveragePath)) {
    console.error(`coverage-gate: coverage file not found: ${coveragePath}`);
    process.exit(2);
  }
  const text = fs.readFileSync(coveragePath, "utf8");
  const format = detectFormat(text);
  let coverage;
  if (format === "lcov") coverage = parseLcov(text);
  else if (format === "cobertura") coverage = parseCobertura(text);
  else if (format === "jacoco") coverage = parseJacoco(text);
  else {
    console.error("coverage-gate: unsupported coverage format (expected lcov, Cobertura XML, or JaCoCo XML)");
    process.exit(2);
  }

  let diff;
  try {
    diff = readDiff(options, root);
  } catch (err) {
    console.error(`coverage-gate: cannot read git diff: ${err && err.message ? err.message : err}`);
    process.exit(2);
  }
  const changed = parseUnifiedDiff(diff);
  const result = evaluateCoverage(coverage, changed, options.threshold);
  const report = {
    schema: "super-code.coverage.v1",
    root,
    coverage: path.relative(root, coveragePath).split(path.sep).join("/"),
    format,
    base: options.diff ? null : options.base,
    ...result,
  };

  if (options.json) console.log(JSON.stringify(report, null, 2));
  else {
    console.log(`coverage-gate: ${format} changed-line coverage ${report.rate}% (${report.covered}/${report.total}), threshold ${report.threshold}%`);
    for (const item of report.uncovered.slice(0, 50)) console.log(`  UNCOVERED ${item.file}:${item.line}`);
    if (report.uncovered.length > 50) console.log(`  … ${report.uncovered.length - 50} more`);
    console.log(`Summary: ${report.ok ? "PASS" : "FAIL"}`);
  }
  process.exitCode = report.ok ? 0 : 1;
}

try {
  main();
} catch (err) {
  if (err instanceof UsageError) {
    console.error(`coverage-gate: ${err.message}\n`);
    console.error(usage());
    process.exit(2);
  }
  console.error(`coverage-gate: unexpected error: ${err && err.stack ? err.stack : err}`);
  process.exit(2);
}