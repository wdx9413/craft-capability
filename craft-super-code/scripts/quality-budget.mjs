#!/usr/bin/env node
/**
 * quality-budget.mjs — ratchet on project quality metrics.
 *
 * A budget file declares how to measure each metric and its baseline. The
 * default mode fails when a metric regresses. `--update` records the current
 * values as the new baseline (only after a human reviews the diff).
 *
 * Usage:
 *   node scripts/quality-budget.mjs [--root DIR] [--budget FILE]
 *                                    [--timeout MS] [--update] [--json] [--help]
 *
 * Budget schema (super-code.quality-budget.v1):
 * {
 *   "schema": "super-code.quality-budget.v1",
 *   "metrics": [{
 *     "id": "coverage-lines",
 *     "command": "pnpm test -- --coverage",
 *     "extract": {"kind": "regex", "pattern": "Lines\\s*:\\s*([0-9.]+)"},
 *     "direction": "higher_is_better",
 *     "baseline": 85,
 *     "tolerance": 0,
 *     "owner": null,
 *     "expires_at": null
 *   }]
 * }
 *
 * extract.kind: regex (first capture/number), json (dot path), number (first number)
 *
 * Exit codes: 0 pass/updated, 1 regression or command failure, 2 usage/IO.
 */
import fs from "node:fs";
import path from "node:path";
import { nowIso, readJson, runShell, writeJson } from "./lib/quality.mjs";

class UsageError extends Error {}

const DIRECTIONS = new Set(["higher_is_better", "lower_is_better"]);

function usage() {
  return `quality-budget.mjs — ratchet on project quality metrics

Usage:
  node scripts/quality-budget.mjs [options]

Options:
  --root DIR      Project root (default: current directory)
  --budget FILE   Budget file (default: <root>/.super-code/quality-budget.json)
  --timeout MS    Per-command timeout (default: 120000)
  --update        Write current values as the new baseline
  --json          Print a JSON report
  --help          Show this help

Exit codes: 0 pass/updated, 1 regression or command failure, 2 usage/IO.`;
}

function parseArgs(argv) {
  const args = { root: process.cwd(), budget: null, timeout: 120000, update: false, json: false, help: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    switch (arg) {
      case "--root": args.root = argv[++i]; if (!args.root) throw new UsageError("--root requires a value"); break;
      case "--budget": args.budget = argv[++i]; if (!args.budget) throw new UsageError("--budget requires a value"); break;
      case "--timeout": {
        const value = Number(argv[++i]);
        if (!Number.isInteger(value) || value < 1000) throw new UsageError("--timeout must be an integer >= 1000");
        args.timeout = value;
        break;
      }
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

function jsonPath(value, dotted) {
  let current = value;
  for (const key of String(dotted).split(".")) {
    if (current === null || typeof current !== "object" || !(key in current)) return undefined;
    current = current[key];
  }
  return current;
}

function extractMetric(text, extract) {
  if (!extract || typeof extract !== "object") return undefined;
  if (extract.kind === "json") {
    let parsed;
    try {
      parsed = JSON.parse(text);
    } catch {
      return undefined;
    }
    const value = jsonPath(parsed, extract.path);
    return typeof value === "number" && Number.isFinite(value) ? value : undefined;
  }
  if (extract.kind === "number") {
    const match = String(text).match(/-?\d+(?:\.\d+)?/);
    return match ? Number(match[0]) : undefined;
  }
  // regex is the default
  const regex = new RegExp(extract.pattern || "(\\d+(?:\\.\\d+)?)");
  const match = regex.exec(text);
  if (!match) return undefined;
  const raw = match[1] !== undefined ? match[1] : match[0];
  const value = Number(raw);
  return Number.isFinite(value) ? value : undefined;
}

function exceptionValid(metric, now) {
  if (!metric.owner || !metric.expires_at) return false;
  const expires = Date.parse(metric.expires_at);
  return Number.isFinite(expires) && expires > now;
}

function main() {
  let options;
  try {
    options = parseArgs(process.argv.slice(2));
  } catch (err) {
    if (err instanceof UsageError) {
      console.error(`quality-budget: ${err.message}\n`);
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
  const budgetPath = options.budget ? path.resolve(options.budget) : path.join(root, ".super-code", "quality-budget.json");
  const budget = fs.existsSync(budgetPath) ? readJson(budgetPath) : null;
  if (!budget || !Array.isArray(budget.metrics)) {
    console.error(`quality-budget: budget file not found or invalid: ${budgetPath}`);
    console.error("Create .super-code/quality-budget.json (see references/quality-gates.md).");
    process.exit(2);
  }

  const now = Date.now();
  const results = [];
  for (const metric of budget.metrics) {
    if (!metric || typeof metric.id !== "string" || typeof metric.command !== "string") {
      results.push({ id: metric?.id ?? "(invalid)", status: "invalid", message: "metric needs id and command" });
      continue;
    }
    if (!DIRECTIONS.has(metric.direction)) {
      results.push({ id: metric.id, status: "invalid", message: "direction must be higher_is_better or lower_is_better" });
      continue;
    }
    const run = runShell(metric.command, { cwd: root, timeout: options.timeout });
    if (run.exit_code !== 0) {
      results.push({ id: metric.id, status: "command_failed", command: metric.command, exit_code: run.exit_code, stderr: run.stderr });
      continue;
    }
    const current = extractMetric(`${run.stdout}\n${run.stderr}`, metric.extract);
    if (current === undefined) {
      results.push({ id: metric.id, status: "unmeasured", command: metric.command, message: "extract did not match" });
      continue;
    }

    if (options.update) {
      results.push({ id: metric.id, status: "updated", baseline: metric.baseline ?? null, current });
      metric.baseline = current;
      continue;
    }

    if (typeof metric.baseline !== "number") {
      results.push({ id: metric.id, status: "no_baseline", current, message: "run --update to record a baseline" });
      continue;
    }

    const tolerance = Number(metric.tolerance || 0);
    const regressed =
      metric.direction === "higher_is_better"
        ? current < metric.baseline - tolerance
        : current > metric.baseline + tolerance;
    if (!regressed) {
      results.push({ id: metric.id, status: "pass", baseline: metric.baseline, current });
      continue;
    }
    if (exceptionValid(metric, now)) {
      results.push({ id: metric.id, status: "exception", baseline: metric.baseline, current, owner: metric.owner, expires_at: metric.expires_at });
    } else {
      results.push({ id: metric.id, status: "regressed", baseline: metric.baseline, current, direction: metric.direction });
    }
  }

  const failed = results.filter((entry) => ["command_failed", "unmeasured", "no_baseline", "regressed", "invalid"].includes(entry.status));

  // Never persist a partial baseline: a failed/unmeasured metric would silently
  // erase its previous value.
  if (options.update && failed.length === 0) {
    budget.schema = "super-code.quality-budget.v1";
    budget.updated_at = nowIso();
    writeJson(budgetPath, budget);
  }
  const report = {
    schema: "super-code.quality-budget.v1",
    root,
    budget: budgetPath,
    updated: options.update,
    wrote_baseline: options.update && failed.length === 0,
    generated_at: nowIso(),
    ok: failed.length === 0,
    summary: {
      total: results.length,
      passed: results.filter((entry) => entry.status === "pass").length,
      exceptions: results.filter((entry) => entry.status === "exception").length,
      failed: failed.length,
      updated: results.filter((entry) => entry.status === "updated").length,
    },
    metrics: results,
  };

  if (options.json) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    console.log(`quality-budget: ${budgetPath}${options.update ? " (update)" : ""}`);
    for (const entry of results) {
      const detail = entry.current !== undefined ? ` current=${entry.current} baseline=${entry.baseline ?? "null"}` : "";
      console.log(`${entry.status.toUpperCase().padEnd(14)} ${entry.id}${detail}${entry.message ? ` — ${entry.message}` : ""}`);
    }
    console.log(`\nSummary: ${report.summary.passed} pass, ${report.summary.exceptions} exception, ${report.summary.failed} failed — ${report.ok ? "PASS" : "FAIL"}`);
  }

  process.exitCode = report.ok ? 0 : 1;
}

try {
  main();
} catch (err) {
  console.error(`quality-budget: unexpected error: ${err && err.stack ? err.stack : err}`);
  process.exit(2);
}