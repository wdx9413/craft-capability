#!/usr/bin/env node
/**
 * reviewer-calibration.mjs — measure a reviewer against a gold finding set.
 *
 * Recall = gold findings the reviewer found. Precision = reviewer findings
 * that match gold. A reviewer that has not been calibrated must not be used as
 * a hard gate; this script produces the evidence for that decision.
 *
 * Usage:
 *   node scripts/reviewer-calibration.mjs --gold FILE --reviewer FILE
 *                                         [--min-recall 0.8]
 *                                         [--min-precision 0.8]
 *                                         [--json] [--help]
 *
 * Input shape: {"cases":[{"id":"case-1","findings":[{"file":"a.ts","line":3,"rule":"null-deref"}]}]}
 *
 * Exit codes: 0 thresholds met, 1 below threshold/invalid, 2 usage/IO.
 */
import fs from "node:fs";
import path from "node:path";
import { readJson } from "./lib/quality.mjs";

class UsageError extends Error {}

function usage() {
  return `reviewer-calibration.mjs — measure reviewer recall/precision

Usage:
  node scripts/reviewer-calibration.mjs --gold FILE --reviewer FILE [options]

Options:
  --gold FILE         Gold findings ({"cases":[...]})
  --reviewer FILE     Reviewer findings ({"cases":[...]})
  --min-recall N      Required recall 0..1 (default: 0.8)
  --min-precision N   Required precision 0..1 (default: 0.8)
  --json              Print JSON
  --help              Show this help

Exit codes: 0 thresholds met, 1 below threshold/invalid, 2 usage/IO.`;
}

function parseArgs(argv) {
  const args = { gold: null, reviewer: null, minRecall: 0.8, minPrecision: 0.8, json: false, help: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    switch (arg) {
      case "--gold": args.gold = argv[++i]; if (!args.gold) throw new UsageError("--gold requires a value"); break;
      case "--reviewer": args.reviewer = argv[++i]; if (!args.reviewer) throw new UsageError("--reviewer requires a value"); break;
      case "--min-recall": {
        const value = Number(argv[++i]);
        if (!Number.isFinite(value) || value < 0 || value > 1) throw new UsageError("--min-recall must be 0..1");
        args.minRecall = value;
        break;
      }
      case "--min-precision": {
        const value = Number(argv[++i]);
        if (!Number.isFinite(value) || value < 0 || value > 1) throw new UsageError("--min-precision must be 0..1");
        args.minPrecision = value;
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

function keyOf(finding) {
  const rule = finding.rule || finding.trigger || "";
  return `${finding.file}:${finding.line ?? 0}:${rule}`;
}

function casesOf(value, label) {
  if (!value) throw new UsageError(`cannot read ${label}`);
  const cases = Array.isArray(value) ? value : value.cases;
  if (!Array.isArray(cases)) throw new UsageError(`${label} must contain a cases array`);
  const map = new Map();
  for (const item of cases) {
    if (!item || typeof item.id !== "string") throw new UsageError(`${label} case needs an id`);
    map.set(item.id, Array.isArray(item.findings) ? item.findings : []);
  }
  return map;
}

function main() {
  let options;
  try {
    options = parseArgs(process.argv.slice(2));
  } catch (err) {
    if (err instanceof UsageError) {
      console.error(`reviewer-calibration: ${err.message}\n`);
      console.error(usage());
      process.exit(2);
    }
    throw err;
  }
  if (options.help) {
    console.log(usage());
    return;
  }
  if (!options.gold || !options.reviewer) throw new UsageError("--gold and --reviewer are required");

  const goldPath = path.resolve(options.gold);
  const reviewerPath = path.resolve(options.reviewer);
  let gold;
  let reviewer;
  try {
    gold = casesOf(readJson(goldPath), "gold");
    reviewer = casesOf(readJson(reviewerPath), "reviewer");
  } catch (err) {
    console.error(`reviewer-calibration: ${err.message}`);
    process.exit(2);
  }

  const cases = [];
  let goldTotal = 0;
  let reviewerTotal = 0;
  let matchedTotal = 0;
  for (const [id, goldFindings] of gold) {
    const reviewerFindings = reviewer.get(id) || [];
    const goldKeys = new Set(goldFindings.map(keyOf));
    const reviewerKeys = new Set(reviewerFindings.map(keyOf));
    const matched = [...goldKeys].filter((key) => reviewerKeys.has(key));
    const misses = [...goldKeys].filter((key) => !reviewerKeys.has(key));
    const falsePositives = [...reviewerKeys].filter((key) => !goldKeys.has(key));
    goldTotal += goldKeys.size;
    reviewerTotal += reviewerKeys.size;
    matchedTotal += matched.length;
    cases.push({
      id,
      gold: goldKeys.size,
      reviewer: reviewerKeys.size,
      matched: matched.length,
      recall: goldKeys.size === 0 ? 1 : matched.length / goldKeys.size,
      precision: reviewerKeys.size === 0 ? 1 : matched.length / reviewerKeys.size,
      misses,
      false_positives: falsePositives,
    });
  }
  const recall = goldTotal === 0 ? 1 : matchedTotal / goldTotal;
  const precision = reviewerTotal === 0 ? 1 : matchedTotal / reviewerTotal;
  const ok = recall >= options.minRecall && precision >= options.minPrecision;
  const report = {
    schema: "super-code.reviewer-calibration.v1",
    gold: options.gold,
    reviewer: options.reviewer,
    thresholds: { recall: options.minRecall, precision: options.minPrecision },
    recall: Math.round(recall * 10000) / 10000,
    precision: Math.round(precision * 10000) / 10000,
    matched: matchedTotal,
    gold_total: goldTotal,
    reviewer_total: reviewerTotal,
    ok,
    cases,
  };

  if (options.json) console.log(JSON.stringify(report, null, 2));
  else {
    console.log(`reviewer-calibration: recall=${report.recall} precision=${report.precision} (thresholds ${options.minRecall}/${options.minPrecision})`);
    for (const item of cases) console.log(`  ${item.id}: recall=${item.recall.toFixed(2)} precision=${item.precision.toFixed(2)} misses=${item.misses.length} false_positives=${item.false_positives.length}`);
    console.log(`Summary: ${report.ok ? "PASS" : "FAIL"}`);
  }
  process.exitCode = report.ok ? 0 : 1;
}

try {
  main();
} catch (err) {
  if (err instanceof UsageError) {
    console.error(`reviewer-calibration: ${err.message}\n`);
    console.error(usage());
    process.exit(2);
  }
  console.error(`reviewer-calibration: unexpected error: ${err && err.stack ? err.stack : err}`);
  process.exit(2);
}