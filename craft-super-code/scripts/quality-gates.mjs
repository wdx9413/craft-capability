#!/usr/bin/env node
/**
 * quality-gates.mjs — execute the project's declared fast/full/docs checks.
 *
 * This closes the biggest gap in the pack: `policy.checks` used to be prose
 * that only an agent might run. This script runs the exact commands the
 * project declared and records a machine-readable report.
 *
 * Usage:
 *   node scripts/quality-gates.mjs [--root DIR] [--policy FILE]
 *                                   [--mode fast|full|docs|all]
 *                                   [--timeout MS] [--report FILE]
 *                                   [--check] [--json] [--help]
 *
 * Exit codes: 0 all selected commands passed, 1 any command failed,
 * 2 usage/IO/policy error.
 */
import fs from "node:fs";
import path from "node:path";
import { isPlaceholder, nowIso, readJson, readPolicy, runShell, writeJson } from "./lib/quality.mjs";

class UsageError extends Error {}

function usage() {
  return `quality-gates.mjs — run policy.checks.fast/full/docs

Usage:
  node scripts/quality-gates.mjs [options]

Options:
  --root DIR      Project root (default: current directory)
  --policy FILE   Policy file (default: <root>/.super-code/policy.json)
  --mode MODE     fast | full | docs | all (default: all)
  --timeout MS    Per-command timeout (default: 120000)
  --report FILE   Write the JSON report to FILE
  --check         Explicit CI mode (same exit semantics; no prompt)
  --json          Print the JSON report
  --help          Show this help

The commands are trusted project configuration from .super-code/policy.json.
Missing commands and "# TODO" placeholders are reported as skipped, not run.

Exit codes: 0 pass, 1 failure, 2 usage/IO/policy error.`;
}

function parseArgs(argv) {
  const args = {
    root: process.cwd(),
    policy: null,
    mode: "all",
    timeout: 120000,
    report: null,
    check: false,
    json: false,
    help: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    switch (arg) {
      case "--root": args.root = argv[++i]; if (!args.root) throw new UsageError("--root requires a value"); break;
      case "--policy": args.policy = argv[++i]; if (!args.policy) throw new UsageError("--policy requires a value"); break;
      case "--mode": {
        args.mode = argv[++i];
        if (!["fast", "full", "docs", "all"].includes(args.mode)) throw new UsageError("--mode must be fast|full|docs|all");
        break;
      }
      case "--timeout": {
        const value = Number(argv[++i]);
        if (!Number.isInteger(value) || value < 1000) throw new UsageError("--timeout must be an integer >= 1000");
        args.timeout = value;
        break;
      }
      case "--report": args.report = argv[++i]; if (!args.report) throw new UsageError("--report requires a value"); break;
      case "--check": args.check = true; break;
      case "--json": args.json = true; break;
      case "--help": case "-h": args.help = true; break;
      default:
        if (arg.startsWith("-")) throw new UsageError(`unknown option: ${arg}`);
        throw new UsageError(`unexpected argument: ${arg}`);
    }
  }
  return args;
}

function selectedModes(mode) {
  return mode === "all" ? ["fast", "full", "docs"] : [mode];
}

function main() {
  let options;
  try {
    options = parseArgs(process.argv.slice(2));
  } catch (err) {
    if (err instanceof UsageError) {
      console.error(`quality-gates: ${err.message}\n`);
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
  if (!fs.existsSync(root) || !fs.statSync(root).isDirectory()) {
    console.error(`quality-gates: project root not found: ${root}`);
    process.exit(2);
  }
  const policyPath = options.policy ? path.resolve(options.policy) : path.join(root, ".super-code", "policy.json");
  const policy = fs.existsSync(policyPath) ? readJson(policyPath) : readPolicy(root);
  if (!policy || !policy.checks) {
    console.error(`quality-gates: no checks found in ${policyPath}`);
    console.error("Run: node scripts/init-policy.mjs --dir . --detect --tier L1");
    process.exit(2);
  }

  const commands = [];
  const skipped = [];
  for (const mode of selectedModes(options.mode)) {
    const list = Array.isArray(policy.checks[mode]) ? policy.checks[mode] : [];
    for (const [index, command] of list.entries()) {
      if (isPlaceholder(command)) {
        skipped.push({ mode, index, command: String(command ?? "") });
        continue;
      }
      commands.push({ id: `${mode}:${index}`, mode, command });
    }
  }

  const results = [];
  for (const entry of commands) {
    const result = runShell(entry.command, { cwd: root, timeout: options.timeout });
    results.push({ ...entry, ...result });
  }

  const failed = results.filter((entry) => entry.exit_code !== 0);
  const report = {
    schema: "super-code.quality.v1",
    root,
    mode: options.mode,
    generated_at: nowIso(),
    ok: failed.length === 0,
    summary: {
      total: results.length,
      passed: results.length - failed.length,
      failed: failed.length,
      skipped: skipped.length,
    },
    commands: results,
    skipped,
  };

  if (options.report) {
    const reportPath = path.resolve(options.report);
    writeJson(reportPath, report);
  }

  if (options.json) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    console.log(`quality-gates: root=${root} mode=${options.mode}`);
    for (const entry of results) {
      const status = entry.exit_code === 0 ? "PASS" : "FAIL";
      console.log(`${status} ${entry.id} (${entry.duration_ms}ms) ${entry.command}`);
      if (entry.exit_code !== 0) {
        const combined = [entry.stdout, entry.stderr].filter(Boolean).join("\n").trim();
        if (combined) console.log(combined.split(/\r?\n/).slice(-12).map((line) => `  ${line}`).join("\n"));
      }
    }
    for (const entry of skipped) console.log(`SKIP ${entry.mode}:${entry.index} ${entry.command || "(empty)"}`);
    console.log(`\nSummary: ${report.summary.passed}/${report.summary.total} passed, ${report.summary.failed} failed, ${report.summary.skipped} skipped — ${report.ok ? "PASS" : "FAIL"}`);
  }

  process.exitCode = report.ok ? 0 : 1;
}

try {
  main();
} catch (err) {
  console.error(`quality-gates: unexpected error: ${err && err.stack ? err.stack : err}`);
  process.exit(2);
}