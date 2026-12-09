#!/usr/bin/env node
/**
 * spec-review-check.mjs — validate the Goldfish spec-review artifacts.
 *
 * This is a shape/approval gate, not a judge of review quality and not proof
 * that reviewers had fresh contexts. That property is a host discipline.
 *
 * Usage:
 *   node scripts/spec-review-check.mjs --spec FILE --reviews DIR [options]
 *
 * Exit codes: 0 pass/help, 1 missing/incomplete/no-go/unapproved, 2 usage/IO.
 */
import fs from "node:fs";
import path from "node:path";
import { nowIso, readJson, writeJson } from "./lib/quality.mjs";

class UsageError extends Error {}

const SCHEMA = "super-code.spec-review.v1";
const REQUIRED = [
  { file: "spec-comprehension.md", sections: ["## Goal", "## Scope", "## Architecture intent", "## Acceptance"] },
  { file: "spec-gaps.md", sections: ["## Findings", "## Evidence"] },
  { file: "spec-readiness.md", sections: ["## Checks", "## Decision"] },
];

function usage() {
  return `spec-review-check.mjs — validate Goldfish spec-review artifacts

Usage:
  node scripts/spec-review-check.mjs --spec FILE --reviews DIR [options]

Options:
  --spec FILE       spec.md path
  --reviews DIR     directory holding the three review reports
  --output FILE     Write the normalized report
  --json            Print JSON
  --help            Show this help

Exit codes: 0 pass/help, 1 missing/incomplete/no-go/unapproved, 2 usage/IO.`;
}

function parseArgs(argv) {
  const args = { spec: null, reviews: null, output: null, json: false, help: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    switch (arg) {
      case "--spec": args.spec = argv[++i]; if (!args.spec) throw new UsageError("--spec requires a value"); break;
      case "--reviews": args.reviews = argv[++i]; if (!args.reviews) throw new UsageError("--reviews requires a value"); break;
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

function main() {
  let options;
  try {
    options = parseArgs(process.argv.slice(2));
  } catch (err) {
    if (err instanceof UsageError) {
      console.error(`spec-review-check: ${err.message}\n`);
      console.error(usage());
      process.exit(2);
    }
    throw err;
  }
  if (options.help) {
    console.log(usage());
    return;
  }
  if (!options.spec || !options.reviews) throw new UsageError("--spec and --reviews are required");

  const specPath = path.resolve(options.spec);
  const reviewsDir = path.resolve(options.reviews);
  const spec = fs.existsSync(specPath) ? fs.readFileSync(specPath, "utf8") : null;
  const errors = [];
  if (spec === null) errors.push(`spec not found: ${specPath}`);

  const reports = [];
  if (spec !== null && !/^Spec approval:\s*approved\s*$/m.test(spec)) {
    errors.push("spec.md is missing 'Spec approval: approved'");
  }
  for (const required of REQUIRED) {
    const file = path.join(reviewsDir, required.file);
    if (!fs.existsSync(file)) {
      errors.push(`missing report: ${required.file}`);
      reports.push({ file: required.file, exists: false, missing_sections: required.sections, ok: false });
      continue;
    }
    const text = fs.readFileSync(file, "utf8");
    const missing = required.sections.filter((section) => !text.includes(section));
    if (missing.length) errors.push(`${required.file} missing sections: ${missing.join(", ")}`);
    reports.push({ file: required.file, exists: true, missing_sections: missing, ok: missing.length === 0 });
  }

  const readinessPath = path.join(reviewsDir, "spec-readiness.md");
  let decision = null;
  if (fs.existsSync(readinessPath)) {
    const match = /^Decision:\s*(go|no-go)\s*$/im.exec(fs.readFileSync(readinessPath, "utf8"));
    decision = match ? match[1] : null;
    if (!decision) errors.push("spec-readiness.md must contain 'Decision: go' or 'Decision: no-go'");
    else if (decision === "no-go") errors.push("readiness decision is no-go");
  }

  const report = {
    schema: SCHEMA,
    ok: errors.length === 0,
    generated_at: nowIso(),
    spec: specPath,
    reviews: reviewsDir,
    decision,
    reports,
    errors,
    caveats: [
      "This gate verifies artifact shape and approval only; it does not judge review quality.",
      "Fresh-context review cannot be proven by a script; the host must start independent reviewers.",
    ],
  };
  if (options.output) writeJson(path.resolve(options.output), report);
  if (options.json) console.log(JSON.stringify(report, null, 2));
  else {
    console.log(`spec-review-check: ${report.ok ? "PASS" : "FAIL"} (decision=${decision ?? "n/a"})`);
    for (const item of reports) console.log(`  ${item.ok ? "PASS" : "FAIL"} ${item.file}${item.missing_sections.length ? ` missing ${item.missing_sections.join(", ")}` : ""}`);
    for (const error of errors) console.log(`  ERROR ${error}`);
  }
  process.exitCode = report.ok ? 0 : 1;
}

try {
  main();
} catch (err) {
  if (err instanceof UsageError) {
    console.error(`spec-review-check: ${err.message}\n`);
    console.error(usage());
    process.exit(2);
  }
  console.error(`spec-review-check: unexpected error: ${err && err.stack ? err.stack : err}`);
  process.exit(2);
}
