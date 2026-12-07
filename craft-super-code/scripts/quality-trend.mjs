#!/usr/bin/env node
/**
 * quality-trend.mjs — append quality reports to a history and show the trend.
 *
 * Usage:
 *   node scripts/quality-trend.mjs --report FILE [--history FILE]
 *                                  [--limit 20] [--read-only] [--json] [--help]
 *
 * Exit codes: 0 ok, 1 invalid report/history, 2 usage/IO.
 */
import fs from "node:fs";
import path from "node:path";
import { nowIso, readJson } from "./lib/quality.mjs";

class UsageError extends Error {}

function usage() {
  return `quality-trend.mjs — append quality reports and show the trend

Usage:
  node scripts/quality-trend.mjs --report FILE [options]

Options:
  --report FILE   quality-gates JSON report
  --history FILE  History JSONL (default: <report dir>/.super-code/quality/history.jsonl)
  --limit N       Show the last N entries (default: 20)
  --read-only     Do not append the report
  --json          Print JSON
  --help          Show this help

Exit codes: 0 ok, 1 invalid report/history, 2 usage/IO.`;
}

function parseArgs(argv) {
  const args = { report: null, history: null, limit: 20, readOnly: false, json: false, help: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    switch (arg) {
      case "--report": args.report = argv[++i]; if (!args.report) throw new UsageError("--report requires a value"); break;
      case "--history": args.history = argv[++i]; if (!args.history) throw new UsageError("--history requires a value"); break;
      case "--limit": {
        const value = Number(argv[++i]);
        if (!Number.isInteger(value) || value < 1) throw new UsageError("--limit must be >= 1");
        args.limit = value;
        break;
      }
      case "--read-only": args.readOnly = true; break;
      case "--json": args.json = true; break;
      case "--help": case "-h": args.help = true; break;
      default:
        if (arg.startsWith("-")) throw new UsageError(`unknown option: ${arg}`);
        throw new UsageError(`unexpected argument: ${arg}`);
    }
  }
  return args;
}

function entryFromReport(report, reportPath) {
  if (!report || report.schema !== "super-code.quality.v1" || !report.summary) {
    throw new Error("not a super-code.quality.v1 report");
  }
  return {
    at: report.generated_at || nowIso(),
    report: path.basename(reportPath),
    mode: report.mode || "all",
    ok: report.ok === true,
    summary: report.summary,
    failed_commands: (report.commands || []).filter((command) => command.exit_code !== 0).map((command) => command.id),
  };
}

function readHistory(file) {
  if (!fs.existsSync(file)) return [];
  const lines = fs.readFileSync(file, "utf8").split(/\r?\n/).filter(Boolean);
  return lines.map((line) => {
    try {
      return JSON.parse(line);
    } catch {
      return null;
    }
  }).filter(Boolean);
}

function main() {
  let options;
  try {
    options = parseArgs(process.argv.slice(2));
  } catch (err) {
    if (err instanceof UsageError) {
      console.error(`quality-trend: ${err.message}\n`);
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

  const reportPath = path.resolve(options.report);
  const report = fs.existsSync(reportPath) ? readJson(reportPath) : null;
  if (!report) {
    console.error(`quality-trend: cannot read report: ${reportPath}`);
    process.exit(2);
  }
  let entry;
  try {
    entry = entryFromReport(report, reportPath);
  } catch (err) {
    console.error(`quality-trend: ${err.message}`);
    process.exit(2);
  }

  const historyPath = options.history
    ? path.resolve(options.history)
    : path.join(path.dirname(reportPath), ".super-code", "quality", "history.jsonl");
  const history = readHistory(historyPath);
  if (!options.readOnly) {
    fs.mkdirSync(path.dirname(historyPath), { recursive: true });
    fs.appendFileSync(historyPath, `${JSON.stringify(entry)}\n`);
    history.push(entry);
  }

  const recent = history.slice(-options.limit);
  const first = recent[0];
  const last = recent[recent.length - 1];
  const rate = (item) => {
    const total = item.summary?.total || 0;
    return total === 0 ? 100 : Math.round(((item.summary.passed || 0) / total) * 10000) / 100;
  };
  const trend = {
    entries: recent.length,
    pass_rate_first: first ? rate(first) : null,
    pass_rate_last: last ? rate(last) : null,
    delta: first && last ? Math.round((rate(last) - rate(first)) * 100) / 100 : null,
    last_ok: last ? last.ok === true : null,
    last_failed_commands: last?.failed_commands || [],
  };
  const result = {
    schema: "super-code.quality-trend.v1",
    history: historyPath,
    appended: !options.readOnly,
    trend,
    recent,
  };

  if (options.json) console.log(JSON.stringify(result, null, 2));
  else {
    console.log(`quality-trend: ${historyPath} (${recent.length} entr${recent.length === 1 ? "y" : "ies"})`);
    for (const item of recent) {
      console.log(`  ${item.at} ${item.ok ? "PASS" : "FAIL"} ${item.summary?.passed ?? "?"}/${item.summary?.total ?? "?"}${item.failed_commands?.length ? ` failed=${item.failed_commands.join(",")}` : ""}`);
    }
    console.log(`Trend: ${trend.pass_rate_first ?? "n/a"}% -> ${trend.pass_rate_last ?? "n/a"}% (delta ${trend.delta ?? "n/a"})`);
  }
}

try {
  main();
} catch (err) {
  if (err instanceof UsageError) {
    console.error(`quality-trend: ${err.message}\n`);
    console.error(usage());
    process.exit(2);
  }
  console.error(`quality-trend: unexpected error: ${err && err.stack ? err.stack : err}`);
  process.exit(2);
}