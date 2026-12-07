#!/usr/bin/env node
/**
 * flaky-quarantine.mjs — detect flaky tests and manage the quarantine ledger.
 *
 * A command is flaky when repeated runs on the same commit both pass and fail.
 * Quarantined entries need an owner and an expiry date; expired entries fail
 * the check so debt cannot disappear silently.
 *
 * Usage:
 *   node scripts/flaky-quarantine.mjs --command "pnpm test" [--runs 10]
 *                                      [--owner NAME] [--record]
 *   node scripts/flaky-quarantine.mjs --check
 *   node scripts/flaky-quarantine.mjs --clear --command "pnpm test"
 *
 * Options:
 *   --root DIR        Project root (default: current directory)
 *   --command CMD     Test command to repeat
 *   --runs N          Repetitions (default: 10)
 *   --owner NAME      Required with --record
 *   --expires-days N  Quarantine TTL (default: 14)
 *   --quarantine FILE Ledger path (default: <root>/.super-code/flaky.json)
 *   --record          Record a detected flaky entry
 *   --check           Fail on expired entries
 *   --clear           Remove the entry for --command
 *   --json            Print JSON
 *   --help            Show this help
 *
 * Exit codes: 0 pass, 1 flaky/expired/command failure, 2 usage/IO.
 */
import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import { nowIso, readJson, runShell, writeJson } from "./lib/quality.mjs";

class UsageError extends Error {}

function usage() {
  return `flaky-quarantine.mjs — detect flaky tests and manage quarantine

Usage:
  node scripts/flaky-quarantine.mjs --command "pnpm test" [--runs 10] [--owner NAME] [--record]
  node scripts/flaky-quarantine.mjs --check
  node scripts/flaky-quarantine.mjs --clear --command "pnpm test"

Exit codes: 0 pass, 1 flaky/expired/command failure, 2 usage/IO.`;
}

function parseArgs(argv) {
  const args = {
    root: process.cwd(), command: null, runs: 10, owner: null, expiresDays: 14,
    quarantine: null, record: false, check: false, clear: false, json: false, help: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    switch (arg) {
      case "--root": args.root = argv[++i]; if (!args.root) throw new UsageError("--root requires a value"); break;
      case "--command": args.command = argv[++i]; if (!args.command) throw new UsageError("--command requires a value"); break;
      case "--runs": {
        const value = Number(argv[++i]);
        if (!Number.isInteger(value) || value < 2 || value > 100) throw new UsageError("--runs must be 2..100");
        args.runs = value;
        break;
      }
      case "--owner": args.owner = argv[++i]; if (!args.owner) throw new UsageError("--owner requires a value"); break;
      case "--expires-days": {
        const value = Number(argv[++i]);
        if (!Number.isInteger(value) || value < 1) throw new UsageError("--expires-days must be >= 1");
        args.expiresDays = value;
        break;
      }
      case "--quarantine": args.quarantine = argv[++i]; if (!args.quarantine) throw new UsageError("--quarantine requires a value"); break;
      case "--record": args.record = true; break;
      case "--check": args.check = true; break;
      case "--clear": args.clear = true; break;
      case "--json": args.json = true; break;
      case "--help": case "-h": args.help = true; break;
      default:
        if (arg.startsWith("-")) throw new UsageError(`unknown option: ${arg}`);
        throw new UsageError(`unexpected argument: ${arg}`);
    }
  }
  return args;
}

function idFor(command) {
  return `flaky_${createHash("sha256").update(command).digest("hex").slice(0, 16)}`;
}

function loadLedger(file) {
  const value = fs.existsSync(file) ? readJson(file) : null;
  if (value && Array.isArray(value.entries)) return value;
  return { schema: "super-code.flaky.v1", entries: [] };
}

function main() {
  let options;
  try {
    options = parseArgs(process.argv.slice(2));
  } catch (err) {
    if (err instanceof UsageError) {
      console.error(`flaky-quarantine: ${err.message}\n`);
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
  const ledgerPath = options.quarantine
    ? path.resolve(options.quarantine)
    : path.join(root, ".super-code", "flaky.json");
  const ledger = loadLedger(ledgerPath);
  const now = Date.now();

  if (options.check) {
    const expired = ledger.entries.filter((entry) => Date.parse(entry.expires_at) <= now);
    const active = ledger.entries.filter((entry) => Date.parse(entry.expires_at) > now);
    const report = {
      schema: "super-code.flaky.v1",
      ok: expired.length === 0,
      active: active.length,
      expired,
      entries: ledger.entries,
    };
    if (options.json) console.log(JSON.stringify(report, null, 2));
    else {
      console.log(`flaky-quarantine: ${active.length} active, ${expired.length} expired`);
      for (const entry of active) console.log(`  ACTIVE  ${entry.id} ${entry.command} owner=${entry.owner} expires=${entry.expires_at}`);
      for (const entry of expired) console.log(`  EXPIRED ${entry.id} ${entry.command} owner=${entry.owner} expired=${entry.expires_at}`);
      console.log(`Summary: ${report.ok ? "PASS" : "FAIL"}`);
    }
    process.exitCode = report.ok ? 0 : 1;
    return;
  }

  if (!options.command) throw new UsageError("--command is required unless --check");

  if (options.clear) {
    const id = idFor(options.command);
    ledger.entries = ledger.entries.filter((entry) => entry.id !== id);
    writeJson(ledgerPath, ledger);
    console.log(`flaky-quarantine: cleared ${id}`);
    return;
  }

  const runs = [];
  for (let i = 0; i < options.runs; i += 1) {
    const result = runShell(options.command, { cwd: root, timeout: 300000 });
    runs.push(result.exit_code === 0);
  }
  const passes = runs.filter(Boolean).length;
  const fails = runs.length - passes;
  const flaky = passes > 0 && fails > 0;

  const report = {
    schema: "super-code.flaky.v1",
    root,
    command: options.command,
    runs: options.runs,
    passes,
    fails,
    flaky,
    ok: !flaky,
  };

  if (flaky && options.record) {
    if (!options.owner) throw new UsageError("--owner is required with --record");
    const id = idFor(options.command);
    const entry = {
      id,
      command: options.command,
      runs: options.runs,
      passes,
      fails,
      owner: options.owner,
      created_at: nowIso(),
      expires_at: new Date(now + options.expiresDays * 86400000).toISOString(),
    };
    ledger.entries = [...ledger.entries.filter((item) => item.id !== id), entry];
    writeJson(ledgerPath, ledger);
    report.recorded = entry;
  }

  if (options.json) console.log(JSON.stringify(report, null, 2));
  else {
    console.log(`flaky-quarantine: ${options.command}`);
    console.log(`  ${passes}/${options.runs} passed, ${fails} failed — ${flaky ? "FLAKY" : "stable"}`);
    if (report.recorded) console.log(`  recorded ${report.recorded.id} owner=${report.recorded.owner} expires=${report.recorded.expires_at}`);
    if (flaky && !options.record) console.log("  add --record --owner NAME to quarantine it");
  }
  process.exitCode = flaky ? 1 : 0;
}

try {
  main();
} catch (err) {
  if (err instanceof UsageError) {
    console.error(`flaky-quarantine: ${err.message}\n`);
    console.error(usage());
    process.exit(2);
  }
  console.error(`flaky-quarantine: unexpected error: ${err && err.stack ? err.stack : err}`);
  process.exit(2);
}