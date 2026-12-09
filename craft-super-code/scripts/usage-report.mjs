#!/usr/bin/env node
/**
 * usage-report.mjs — normalize a craft.usage-host.v1 report for Super Code.
 *
 * This is a CONSUMER, not a second counter. Host log parsing and token
 * de-duplication stay in craft-usage; Super Code only reads the report that
 * `craft_usage_host_report` returns and turns it into a small, stable view:
 * totals, per-model / per-bucket rows, instruction-injection cost, and an
 * optional budget check.
 *
 * What it cannot do: attribute tokens to individual Super Code skills. Skill
 * invocations are not plugin-attributed responses in host logs, so the only
 * measurable signals are the time window and the instruction channel.
 *
 * Usage:
 *   node scripts/usage-report.mjs --input FILE [options]
 *   ... | node scripts/usage-report.mjs --input - [options]
 *
 * Exit codes: 0 pass/help/metric, 1 budget exceeded, 2 usage/IO/invalid input.
 */
import fs from "node:fs";
import path from "node:path";
import { nowIso, readJson, writeJson } from "./lib/quality.mjs";

class UsageError extends Error {}

const SCHEMA = "super-code.usage.v1";
const HOST_SCHEMA = "craft.usage-host.v1";
const METRICS = ["input_tokens", "output_tokens", "cache_read_tokens", "cache_write_tokens", "reasoning_tokens"];
const METRIC_NAMES = [...METRICS, "total_tokens", "requests", "instruction_tokens", "super_code_instruction_tokens"];
const SUPER_CODE_PATH = /(?:^|\/)craft-super-code(?:\/|$)|(?:^|\/)skills\/sc-[^/]+(?:\/|$)|(?:^|\/)commands\/sc-[^/]+\.md$/;

function usage() {
  return `usage-report.mjs — normalize a craft.usage-host.v1 report for Super Code

Usage:
  node scripts/usage-report.mjs --input FILE [options]
  ... | node scripts/usage-report.mjs --input - [options]

Options:
  --input FILE       craft.usage-host.v1 JSON, or - for stdin (required)
  --granularity G    day|hour (default: day)
  --from BUCKET      Inclusive lower bucket (YYYY-MM-DD or YYYY-MM-DDTHH)
  --to BUCKET        Inclusive upper bucket (YYYY-MM-DD or YYYY-MM-DDTHH)
  --metric NAME      Print one number: ${METRIC_NAMES.join("|")}
  --max-total-tokens N
  --max-output-tokens N
  --max-instruction-tokens N
  --max-super-code-instruction-tokens N
  --advisory         Exit 0 even when a budget is exceeded
  --output FILE      Write the normalized report
  --json             Print JSON
  --help             Show this help

Exit codes: 0 pass/help/metric, 1 budget exceeded, 2 usage/IO/invalid input.`;
}

function parseArgs(argv) {
  const args = {
    input: null, granularity: "day", from: null, to: null, metric: null,
    maxTotal: null, maxOutput: null, maxInstruction: null, maxSuperCodeInstruction: null,
    advisory: false, output: null, json: false, help: false,
  };
  const readNumber = (value, flag) => {
    const number = Number(value);
    if (!Number.isInteger(number) || number < 0) throw new UsageError(`${flag} must be an integer >= 0`);
    return number;
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    switch (arg) {
      case "--input": args.input = argv[++i]; if (!args.input) throw new UsageError("--input requires a value"); break;
      case "--granularity":
        args.granularity = argv[++i];
        if (!["day", "hour"].includes(args.granularity)) throw new UsageError("--granularity must be day|hour");
        break;
      case "--from": args.from = argv[++i]; if (!args.from) throw new UsageError("--from requires a value"); break;
      case "--to": args.to = argv[++i]; if (!args.to) throw new UsageError("--to requires a value"); break;
      case "--metric":
        args.metric = argv[++i];
        if (!METRIC_NAMES.includes(args.metric)) throw new UsageError(`--metric must be ${METRIC_NAMES.join("|")}`);
        break;
      case "--max-total-tokens": args.maxTotal = readNumber(argv[++i], "--max-total-tokens"); break;
      case "--max-output-tokens": args.maxOutput = readNumber(argv[++i], "--max-output-tokens"); break;
      case "--max-instruction-tokens": args.maxInstruction = readNumber(argv[++i], "--max-instruction-tokens"); break;
      case "--max-super-code-instruction-tokens": args.maxSuperCodeInstruction = readNumber(argv[++i], "--max-super-code-instruction-tokens"); break;
      case "--advisory": args.advisory = true; break;
      case "--output": args.output = argv[++i]; if (!args.output) throw new UsageError("--output requires a value"); break;
      case "--json": args.json = true; break;
      case "--help": case "-h": args.help = true; break;
      default:
        if (arg.startsWith("-")) throw new UsageError(`unknown option: ${arg}`);
        throw new UsageError(`unexpected argument: ${arg}`);
    }
  }
  return args;
}

function isRecord(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function validateReport(report) {
  const errors = [];
  if (!isRecord(report)) return ["input must be a JSON object"];
  if (report.schema !== HOST_SCHEMA) errors.push(`schema must be ${HOST_SCHEMA}`);
  for (const section of ["overview", "instructions"]) {
    if (report[section] === undefined) continue;
    if (!isRecord(report[section])) {
      errors.push(`${section} must be an object`);
      continue;
    }
    for (const bucket of ["daily", "hourly"]) {
      if (report[section][bucket] !== undefined && !Array.isArray(report[section][bucket])) {
        errors.push(`${section}.${bucket} must be an array`);
      }
    }
  }
  if (report.overview === undefined && report.instructions === undefined) {
    errors.push("input must contain overview and/or instructions");
  }
  return errors;
}

function normalizePath(value) {
  return String(value).replace(/\\/g, "/");
}

function isSuperCodePath(value) {
  return SUPER_CODE_PATH.test(normalizePath(value));
}

function bucketRows(report, section, granularity) {
  const rows = report[section]?.[granularity === "day" ? "daily" : "hourly"];
  return Array.isArray(rows) ? rows : [];
}

function filterRange(rows, from, to) {
  return rows.filter((row) => {
    if (!row || typeof row.bucket !== "string") return false;
    if (from && row.bucket < from) return false;
    if (to && row.bucket > to) return false;
    return true;
  });
}

function emptyTokenTotals() {
  return Object.fromEntries(METRICS.map((metric) => [metric, null]));
}

function sumTokenRows(rows) {
  const tokens = emptyTokenTotals();
  let requests = 0;
  let total = null;
  for (const row of rows) {
    if (!isRecord(row)) continue;
    if (Number.isFinite(row.requests)) requests += row.requests;
    if (!isRecord(row.tokens)) continue;
    for (const metric of METRICS) {
      const value = row.tokens[metric];
      if (typeof value !== "number" || !Number.isFinite(value)) continue;
      tokens[metric] = (tokens[metric] ?? 0) + value;
      total = (total ?? 0) + value;
    }
  }
  return { requests, tokens, total_tokens: total };
}

function groupTokenRows(rows, keyOf) {
  const groups = new Map();
  for (const row of rows) {
    if (!isRecord(row) || typeof keyOf(row) !== "string") continue;
    const key = keyOf(row);
    const list = groups.get(key) ?? [];
    list.push(row);
    groups.set(key, list);
  }
  return [...groups.entries()]
    .map(([key, list]) => ({ key, ...sumTokenRows(list) }))
    .sort((left, right) => left.key.localeCompare(right.key));
}

function summarizeInstructions(rows) {
  const groups = new Map();
  for (const row of rows) {
    if (!isRecord(row) || typeof row.path !== "string") continue;
    const key = normalizePath(row.path);
    const current = groups.get(key) ?? { path: key, kind: row.kind ?? null, count: 0, chars: 0, tokens: 0 };
    current.count += Number.isFinite(row.count) ? row.count : 0;
    current.chars += Number.isFinite(row.chars) ? row.chars : 0;
    current.tokens += Number.isFinite(row.tokens) ? row.tokens : 0;
    groups.set(key, current);
  }
  const files = [...groups.values()].sort((left, right) => right.tokens - left.tokens || left.path.localeCompare(right.path));
  const totalChars = files.reduce((sum, file) => sum + file.chars, 0);
  const totalTokens = files.reduce((sum, file) => sum + file.tokens, 0);
  const superCodeFiles = files.filter((file) => isSuperCodePath(file.path));
  return {
    total_chars: totalChars,
    total_tokens: totalTokens,
    files,
    super_code: {
      chars: superCodeFiles.reduce((sum, file) => sum + file.chars, 0),
      tokens: superCodeFiles.reduce((sum, file) => sum + file.tokens, 0),
      files: superCodeFiles,
    },
  };
}

function metricValue(name, summary, instructions) {
  if (name === "requests") return summary.requests;
  if (name === "total_tokens") return summary.total_tokens;
  if (name === "instruction_tokens") return instructions ? instructions.total_tokens : null;
  if (name === "super_code_instruction_tokens") return instructions ? instructions.super_code.tokens : null;
  return summary.tokens[name] ?? null;
}

function budgetChecks(summary, instructions, options) {
  const checks = [];
  const add = (id, limit, actual) => {
    if (limit === null || limit === undefined) return;
    checks.push({
      id,
      limit,
      actual,
      ok: typeof actual === "number" && actual <= limit,
      reason: typeof actual === "number" ? null : "metric unavailable",
    });
  };
  add("total_tokens", options.maxTotal, summary.total_tokens);
  add("output_tokens", options.maxOutput, summary.tokens.output_tokens);
  add("instruction_tokens", options.maxInstruction, instructions ? instructions.total_tokens : null);
  add("super_code_instruction_tokens", options.maxSuperCodeInstruction, instructions ? instructions.super_code.tokens : null);
  return checks;
}

function caveats() {
  return [
    "token 数不等于成本：cacheRead 通常约 0.1x 价格，reasoning 与缓存口径也不同。",
    "instructions 与注入成本是 ceil(chars / chars_per_token) 的估算，不是真实 tokenizer 计数。",
    "super-code 的 skill 调用没有独立的 plugin 归因；这里只按时间窗口与指令文件路径统计，不能给出每个 skill 的精确 token。",
    "缺失字段为 null，不填 0；数据覆盖区间见 source.coverage，区间外没有数据，不要外推。",
  ];
}

function emit(report, options) {
  if (options.output) writeJson(path.resolve(options.output), report);
  if (options.json) {
    console.log(JSON.stringify(report, null, 2));
    return;
  }
  const range = report.range;
  const label = range.from || range.to ? `${range.from ?? "…"}..${range.to ?? "…"}` : "all buckets";
  console.log(`usage-report: ${label} (${range.granularity}), ${report.summary.requests} request(s)`);
  const tokens = report.summary.tokens;
  console.log(`  tokens: input=${tokens.input_tokens ?? "n/a"} output=${tokens.output_tokens ?? "n/a"} cache_read=${tokens.cache_read_tokens ?? "n/a"} cache_write=${tokens.cache_write_tokens ?? "n/a"} reasoning=${tokens.reasoning_tokens ?? "n/a"} total=${report.summary.total_tokens ?? "n/a"}`);
  if (report.instructions) {
    console.log(`  instructions: ${report.instructions.files.length} file(s), ~${report.instructions.total_tokens} tokens; super-code: ${report.instructions.super_code.files.length} file(s), ~${report.instructions.super_code.tokens} tokens`);
  }
  for (const check of report.budget.checks) {
    console.log(`  ${check.ok ? "PASS" : "FAIL"} ${check.id}: ${check.actual ?? "n/a"} <= ${check.limit}${check.reason ? ` (${check.reason})` : ""}`);
  }
  console.log(`Summary: ${report.ok ? "PASS" : "FAIL"}`);
}

function main() {
  let options;
  try {
    options = parseArgs(process.argv.slice(2));
  } catch (err) {
    if (err instanceof UsageError) {
      console.error(`usage-report: ${err.message}\n`);
      console.error(usage());
      process.exit(2);
    }
    throw err;
  }
  if (options.help) {
    console.log(usage());
    return;
  }
  if (!options.input) throw new UsageError("--input is required");

  let report;
  if (options.input === "-") {
    try {
      report = JSON.parse(fs.readFileSync(0, "utf8"));
    } catch (err) {
      console.error(`usage-report: cannot parse stdin: ${err.message}`);
      process.exit(2);
    }
  } else {
    const inputPath = path.resolve(options.input);
    report = readJson(inputPath);
    if (report === null) {
      console.error(`usage-report: cannot read input: ${inputPath}`);
      process.exit(2);
    }
  }

  const errors = validateReport(report);
  if (errors.length) {
    console.error(`usage-report: invalid input:\n  ${errors.join("\n  ")}`);
    process.exit(2);
  }

  const tokenRows = filterRange(bucketRows(report, "overview", options.granularity), options.from, options.to);
  const instructionRows = filterRange(bucketRows(report, "instructions", options.granularity), options.from, options.to);
  const summary = sumTokenRows(tokenRows);
  const instructions = report.instructions === undefined ? null : summarizeInstructions(instructionRows);
  const budget = { checks: budgetChecks(summary, instructions, options), exceeded: [] };
  budget.exceeded = budget.checks.filter((check) => !check.ok).map((check) => check.id);
  const ok = errors.length === 0 && budget.exceeded.length === 0;

  const output = {
    schema: SCHEMA,
    ok,
    generated_at: nowIso(),
    source: {
      schema: report.schema,
      coverage: report.coverage ?? null,
      tz_offset_minutes: report.tz_offset_minutes ?? null,
      chars_per_token: report.chars_per_token ?? null,
    },
    range: { from: options.from, to: options.to, granularity: options.granularity },
    summary: {
      requests: summary.requests,
      tokens: summary.tokens,
      total_tokens: summary.total_tokens,
      by_model: groupTokenRows(tokenRows, (row) => row.model).map((entry) => ({ model: entry.key, requests: entry.requests, tokens: entry.tokens, total_tokens: entry.total_tokens })),
      by_bucket: groupTokenRows(tokenRows, (row) => row.bucket).map((entry) => ({ bucket: entry.key, requests: entry.requests, tokens: entry.tokens, total_tokens: entry.total_tokens })),
    },
    instructions,
    budget,
    caveats: caveats(),
    errors,
  };

  if (options.metric) {
    const value = metricValue(options.metric, summary, instructions);
    if (typeof value !== "number" || !Number.isFinite(value)) {
      console.error(`usage-report: metric ${options.metric} is unavailable in this report`);
      process.exit(2);
    }
    console.log(String(value));
    return;
  }

  emit(output, options);
  process.exitCode = ok || options.advisory ? 0 : 1;
}

try {
  main();
} catch (err) {
  if (err instanceof UsageError) {
    console.error(`usage-report: ${err.message}\n`);
    console.error(usage());
    process.exit(2);
  }
  console.error(`usage-report: unexpected error: ${err && err.stack ? err.stack : err}`);
  process.exit(2);
}
