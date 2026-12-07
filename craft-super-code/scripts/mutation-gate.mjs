#!/usr/bin/env node
/**
 * mutation-gate.mjs — mutation-score gate and ratchet.
 *
 * The pack does not bundle a mutation engine. This script reads the report
 * produced by Stryker (JSON) or PIT (XML), applies a threshold and an optional
 * baseline ratchet, and fails the gate when the score regresses.
 *
 * Usage:
 *   node scripts/mutation-gate.mjs --report FILE [--threshold 80]
 *                                  [--baseline FILE] [--update]
 *                                  [--root DIR] [--json] [--help]
 *
 * Exit codes: 0 pass/updated, 1 below threshold or baseline, 2 usage/IO.
 */
import fs from "node:fs";
import path from "node:path";
import { nowIso, readJson, writeJson } from "./lib/quality.mjs";

class UsageError extends Error {}

function usage() {
  return `mutation-gate.mjs — mutation score threshold and ratchet

Usage:
  node scripts/mutation-gate.mjs --report FILE [options]

Options:
  --report FILE     Stryker JSON or PIT XML report
  --threshold N     Minimum score 0..100 (default: 80)
  --baseline FILE   Baseline file (default: <root>/.super-code/mutation-baseline.json)
  --root DIR        Project root (default: current directory)
  --update          Record the current score as the baseline
  --json            Print JSON
  --help            Show this help

Exit codes: 0 pass/updated, 1 below threshold/baseline, 2 usage/IO.`;
}

function parseArgs(argv) {
  const args = { report: null, threshold: 80, baseline: null, root: process.cwd(), update: false, json: false, help: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    switch (arg) {
      case "--report": args.report = argv[++i]; if (!args.report) throw new UsageError("--report requires a value"); break;
      case "--threshold": {
        const value = Number(argv[++i]);
        if (!Number.isFinite(value) || value < 0 || value > 100) throw new UsageError("--threshold must be 0..100");
        args.threshold = value;
        break;
      }
      case "--baseline": args.baseline = argv[++i]; if (!args.baseline) throw new UsageError("--baseline requires a value"); break;
      case "--root": args.root = argv[++i]; if (!args.root) throw new UsageError("--root requires a value"); break;
      case "--update": args.update = true; break;
      case "--json": args.json = true; break;
      case "--help": case "-h": args.help = true; break;
      default:
        if (arg.startsWith("-")) throw new UsageError(`unknown option: ${arg}`);
        throw new UsageError(`unexpected argument: ${arg}`);
    }
  }
  return args;
}

export function parseStryker(text) {
  const value = JSON.parse(text);
  if (typeof value.mutationScore === "number") return { score: value.mutationScore, source: "stryker" };
  if (typeof value.metrics?.mutationScore === "number") return { score: value.metrics.mutationScore, source: "stryker" };
  throw new Error("Stryker JSON has no mutationScore");
}

export function parsePit(xml) {
  const text = String(xml);
  const mutations = [...text.matchAll(/<mutation\b[^>]*>/g)].map((match) => match[0]);
  if (mutations.length === 0) throw new Error("PIT XML has no <mutation> elements");
  const detected = mutations.filter((tag) => /detected\s*=\s*["']true["']/i.test(tag)).length;
  return { score: (detected / mutations.length) * 100, source: "pit", total: mutations.length, detected };
}

function parseReport(file) {
  const text = fs.readFileSync(file, "utf8");
  const trimmed = text.trimStart();
  if (trimmed.startsWith("{")) return parseStryker(text);
  if (trimmed.startsWith("<")) return parsePit(text);
  throw new Error("unsupported mutation report format");
}

function main() {
  let options;
  try {
    options = parseArgs(process.argv.slice(2));
  } catch (err) {
    if (err instanceof UsageError) {
      console.error(`mutation-gate: ${err.message}\n`);
      console.error(usage());
      process.exit(2);
    }
    throw err;
  }
  if (options.help) {
    console.log(usage());
    return;
  }
  if (!options.report) throw new UsageError("--report is required");

  const root = path.resolve(options.root);
  const reportPath = path.resolve(options.report);
  if (!fs.existsSync(reportPath)) {
    console.error(`mutation-gate: report not found: ${reportPath}`);
    process.exit(2);
  }
  let parsed;
  try {
    parsed = parseReport(reportPath);
  } catch (err) {
    console.error(`mutation-gate: ${err.message}`);
    process.exit(2);
  }
  const score = Math.round(parsed.score * 100) / 100;
  const baselinePath = options.baseline
    ? path.resolve(options.baseline)
    : path.join(root, ".super-code", "mutation-baseline.json");
  const baseline = fs.existsSync(baselinePath) ? readJson(baselinePath) : null;

  if (options.update) {
    writeJson(baselinePath, { schema: "super-code.mutation-baseline.v1", score, updated_at: nowIso() });
  }

  const baselineScore = typeof baseline?.score === "number" ? baseline.score : null;
  const belowThreshold = score < options.threshold;
  const belowBaseline = baselineScore !== null && score < baselineScore;
  const ok = !belowThreshold && !belowBaseline;
  const report = {
    schema: "super-code.mutation.v1",
    root,
    report: path.relative(root, reportPath).split(path.sep).join("/"),
    source: parsed.source,
    score,
    threshold: options.threshold,
    baseline: baselineScore,
    updated: options.update,
    ok,
    below_threshold: belowThreshold,
    below_baseline: belowBaseline,
  };

  if (options.json) console.log(JSON.stringify(report, null, 2));
  else {
    console.log(`mutation-gate: ${parsed.source} score=${score}% threshold=${options.threshold}% baseline=${baselineScore ?? "none"}`);
    console.log(`Summary: ${ok ? "PASS" : "FAIL"}${belowThreshold ? " (below threshold)" : ""}${belowBaseline ? " (below baseline)" : ""}`);
  }
  process.exitCode = ok ? 0 : 1;
}

try {
  main();
} catch (err) {
  if (err instanceof UsageError) {
    console.error(`mutation-gate: ${err.message}\n`);
    console.error(usage());
    process.exit(2);
  }
  console.error(`mutation-gate: unexpected error: ${err && err.stack ? err.stack : err}`);
  process.exit(2);
}