#!/usr/bin/env node
/**
 * review-report.mjs — validate, deduplicate and summarize review findings.
 *
 * A review report is evidence only when every finding names a location,
 * a trigger, an observable consequence, and a reproducible evidence anchor.
 * This script enforces that shape, keeps duplicate findings from inflating
 * the count, and tracks disposition counts / false-positive rate so noisy
 * reviewers can be downgraded instead of blocking every merge.
 *
 * Usage:
 *   node scripts/review-report.mjs --input FILE [--output FILE]
 *                                  [--fail-on blocker|major|minor]
 *                                  [--json] [--help]
 *
 * Input: an array or {"findings": [...]} with:
 *   file (required), line?, axis?, severity (blocker|major|minor),
 *   trigger (required), consequence (required), evidence (required),
 *   attribution?, disposition? (fixed|skipped|no_change_needed|false_positive),
 *   recurrence_guard? (required when disposition=fixed; a check, or "N/A: <reason>"),
 *   owner?, rule?
 *
 * Exit codes: 0 valid, 1 invalid or threshold reached, 2 usage/IO.
 */
import fs from "node:fs";
import path from "node:path";
import { readJson, writeJson } from "./lib/quality.mjs";

class UsageError extends Error {}

const SEVERITIES = ["blocker", "major", "minor"];
const SEVERITY_RANK = { blocker: 0, major: 1, minor: 2 };
const AXES = new Set(["standards", "spec", "security", "model-drift", "health", "risk"]);
const ATTRIBUTIONS = new Set(["introduced", "triggered", "legacy"]);
const DISPOSITIONS = new Set(["fixed", "skipped", "no_change_needed", "false_positive"]);

function usage() {
  return `review-report.mjs — validate and summarize review findings

Usage:
  node scripts/review-report.mjs --input FILE [options]

Options:
  --input FILE       Findings JSON (array or {"findings": [...]})
  --output FILE      Write the normalized report
  --fail-on LEVEL    Exit 1 when a finding at this severity or higher exists
  --json             Print JSON
  --help             Show this help

Exit codes: 0 valid, 1 invalid or threshold reached, 2 usage/IO.`;
}

function parseArgs(argv) {
  const args = { input: null, output: null, failOn: null, json: false, help: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    switch (arg) {
      case "--input": args.input = argv[++i]; if (!args.input) throw new UsageError("--input requires a value"); break;
      case "--output": args.output = argv[++i]; if (!args.output) throw new UsageError("--output requires a value"); break;
      case "--fail-on": {
        args.failOn = argv[++i];
        if (!SEVERITIES.includes(args.failOn)) throw new UsageError("--fail-on must be blocker|major|minor");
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

function validateFinding(finding, index) {
  const errors = [];
  if (!finding || typeof finding !== "object" || Array.isArray(finding)) {
    return { errors: [`findings[${index}] must be an object`] };
  }
  if (typeof finding.file !== "string" || !finding.file.trim()) errors.push(`findings[${index}].file is required`);
  if (finding.line !== undefined && (!Number.isInteger(finding.line) || finding.line < 1)) errors.push(`findings[${index}].line must be a positive integer`);
  if (!SEVERITIES.includes(finding.severity)) errors.push(`findings[${index}].severity must be blocker|major|minor`);
  if (typeof finding.trigger !== "string" || !finding.trigger.trim()) errors.push(`findings[${index}].trigger is required`);
  if (typeof finding.consequence !== "string" || !finding.consequence.trim()) errors.push(`findings[${index}].consequence is required`);
  if (finding.axis !== undefined && !AXES.has(finding.axis)) errors.push(`findings[${index}].axis is unsupported`);
  if (finding.attribution !== undefined && !ATTRIBUTIONS.has(finding.attribution)) errors.push(`findings[${index}].attribution is unsupported`);
  // Evidence-driven review (对抗只是意见，证据才是结论): a finding without an
  // observable verification anchor is an opinion, not a reportable finding.
  if (typeof finding.evidence !== "string" || !finding.evidence.trim()) {
    errors.push(`findings[${index}].evidence is required (command + observed result, or file digest)`);
  }
  if (finding.disposition !== undefined && !DISPOSITIONS.has(finding.disposition)) {
    errors.push(`findings[${index}].disposition must be fixed|skipped|no_change_needed|false_positive`);
  }
  // Every correction should become a check. A "fixed" finding must name the
  // guard that prevents recurrence, or explain why no mechanical guard exists.
  if (finding.recurrence_guard !== undefined && (typeof finding.recurrence_guard !== "string" || !finding.recurrence_guard.trim())) {
    errors.push(`findings[${index}].recurrence_guard must be a non-empty string when present`);
  }
  if (finding.disposition === "fixed") {
    const guard = typeof finding.recurrence_guard === "string" ? finding.recurrence_guard.trim() : "";
    if (!guard) {
      errors.push(`findings[${index}].recurrence_guard is required when disposition is fixed (add a check, or "N/A: <reason>")`);
    } else if (/^n\/a\b/i.test(guard) && !/^n\/a\s*:\s*\S/i.test(guard)) {
      errors.push(`findings[${index}].recurrence_guard "N/A" requires a reason ("N/A: <reason>")`);
    }
  }
  return { errors };
}

function isMechanicalGuard(guard) {
  return typeof guard === "string" && guard.trim() && !/^n\/a\b/i.test(guard.trim());
}

function isExplainedNa(guard) {
  return typeof guard === "string" && /^n\/a\s*:\s*\S/i.test(guard.trim());
}

function keyOf(finding) {
  return `${finding.file}:${finding.line ?? 0}:${finding.trigger}`;
}

function main() {
  let options;
  try {
    options = parseArgs(process.argv.slice(2));
  } catch (err) {
    if (err instanceof UsageError) {
      console.error(`review-report: ${err.message}\n`);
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

  const inputPath = path.resolve(options.input);
  const parsed = fs.existsSync(inputPath) ? readJson(inputPath) : null;
  if (parsed === null) {
    console.error(`review-report: cannot read input: ${inputPath}`);
    process.exit(2);
  }
  const rawFindings = Array.isArray(parsed) ? parsed : Array.isArray(parsed.findings) ? parsed.findings : null;
  if (!rawFindings) {
    console.error('review-report: input must be an array or {"findings": [...]}');
    process.exit(2);
  }

  const errors = [];
  const valid = [];
  for (const [index, finding] of rawFindings.entries()) {
    const checked = validateFinding(finding, index);
    if (checked.errors.length) errors.push(...checked.errors);
    else valid.push(finding);
  }

  const byKey = new Map();
  for (const finding of valid) {
    const key = keyOf(finding);
    const existing = byKey.get(key);
    if (!existing || SEVERITY_RANK[finding.severity] < SEVERITY_RANK[existing.severity]) byKey.set(key, finding);
  }
  const findings = [...byKey.values()].sort((left, right) =>
    SEVERITY_RANK[left.severity] - SEVERITY_RANK[right.severity]
    || left.file.localeCompare(right.file)
    || (left.line ?? 0) - (right.line ?? 0)
  );

  const counts = Object.fromEntries(SEVERITIES.map((severity) => [severity, findings.filter((finding) => finding.severity === severity).length]));
  const dispositions = Object.fromEntries([...DISPOSITIONS].map((d) => [d, findings.filter((finding) => finding.disposition === d).length]));
  const falsePositiveRate = findings.length
    ? dispositions.false_positive / findings.length
    : 0;
  const thresholdHit = options.failOn
    ? findings.some((finding) => SEVERITY_RANK[finding.severity] <= SEVERITY_RANK[options.failOn] && finding.disposition !== "false_positive" && finding.disposition !== "fixed")
    : false;
  const report = {
    schema: "super-code.review.v1",
    ok: errors.length === 0 && !thresholdHit,
    input: options.input,
    summary: {
      raw: rawFindings.length,
      valid: valid.length,
      deduped: findings.length,
      dropped_duplicates: valid.length - findings.length,
      counts,
      dispositions,
      false_positive_rate: Number(falsePositiveRate.toFixed(3)),
      recurrence_guards: {
        present: findings.filter((finding) => isMechanicalGuard(finding.recurrence_guard)).length,
        explained_na: findings.filter((finding) => isExplainedNa(finding.recurrence_guard)).length,
        missing: findings.filter((finding) => !isMechanicalGuard(finding.recurrence_guard) && !isExplainedNa(finding.recurrence_guard)).length,
      },
      errors: errors.length,
      fail_on: options.failOn,
    },
    findings,
    errors,
  };

  if (options.output) writeJson(path.resolve(options.output), report);
  if (options.json) console.log(JSON.stringify(report, null, 2));
  else {
    console.log(`review-report: ${rawFindings.length} raw finding(s), ${findings.length} after dedupe`);
    for (const finding of findings) console.log(`  ${finding.severity.toUpperCase().padEnd(7)} ${finding.file}${finding.line ? `:${finding.line}` : ""} — ${finding.trigger}`);
    for (const error of errors) console.log(`  ERROR ${error}`);
    console.log(`Summary: ${counts.blocker} blocker, ${counts.major} major, ${counts.minor} minor — ${report.ok ? "PASS" : "FAIL"}`);
  }
  process.exitCode = report.ok ? 0 : 1;
}

try {
  main();
} catch (err) {
  if (err instanceof UsageError) {
    console.error(`review-report: ${err.message}\n`);
    console.error(usage());
    process.exit(2);
  }
  console.error(`review-report: unexpected error: ${err && err.stack ? err.stack : err}`);
  process.exit(2);
}