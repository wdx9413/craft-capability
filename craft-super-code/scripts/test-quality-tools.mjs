#!/usr/bin/env node
/**
 * test-quality-tools.mjs — fixture tests for the executable quality gates.
 *
 * Covers: quality-gates, quality-budget, coverage-gate, flaky-quarantine,
 * test-quality-check, mutation-gate, architecture-check, docs-drift,
 * review-report, quality-trend and install-quality-ci. Also covers the
 * agent-text-audit inventory / blinded-ablation scorecard.
 */
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const scripts = {
  gates: path.join(here, "quality-gates.mjs"),
  budget: path.join(here, "quality-budget.mjs"),
  coverage: path.join(here, "coverage-gate.mjs"),
  flaky: path.join(here, "flaky-quarantine.mjs"),
  testQuality: path.join(here, "test-quality-check.mjs"),
  mutation: path.join(here, "mutation-gate.mjs"),
  architecture: path.join(here, "architecture-check.mjs"),
  docs: path.join(here, "docs-drift.mjs"),
  review: path.join(here, "review-report.mjs"),
  trend: path.join(here, "quality-trend.mjs"),
  learnings: path.join(here, "learnings-aggregate.mjs"),
  calibration: path.join(here, "reviewer-calibration.mjs"),
  affected: path.join(here, "affected-packages.mjs"),
  textAudit: path.join(here, "agent-text-audit.mjs"),
  usage: path.join(here, "usage-report.mjs"),
  specReview: path.join(here, "spec-review-check.mjs"),
  install: path.join(here, "install-quality-ci.mjs"),
};

function run(script, args, cwd) {
  try {
    const stdout = execFileSync(process.execPath, [script, ...args], {
      cwd,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      timeout: 120000,
    });
    return { code: 0, stdout, stderr: "" };
  } catch (err) {
    return {
      code: typeof err.status === "number" ? err.status : 2,
      stdout: String(err.stdout || ""),
      stderr: String(err.stderr || ""),
    };
  }
}

function write(file, content) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
}

function main() {
  if (process.argv.includes("--help") || process.argv.includes("-h")) {
    console.log("test-quality-tools.mjs — fixture tests for the executable quality gates");
    return;
  }
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "sc-quality-"));
  const results = [];
  const record = (name, ok, detail) => {
    results.push({ name, ok });
    console.log(`${ok ? "PASS" : "FAIL"}  ${name}${ok ? "" : ` — ${detail || ""}`}`);
  };

  try {
    // --- quality-gates -----------------------------------------------------
    const gateRoot = path.join(tmp, "gates");
    write(path.join(gateRoot, ".super-code", "policy.json"), JSON.stringify({
      checks: {
        fast: ['node -e "process.exit(0)"', 'node -e "process.exit(3)"'],
        full: ['node -e "process.exit(0)"'],
        docs: ["# TODO: wire docs"],
      },
    }));
    const fast = run(scripts.gates, ["--root", gateRoot, "--mode", "fast", "--json", "--report", path.join(gateRoot, "report.json")], gateRoot);
    record("quality-gates fails on a failing command", fast.code === 1, `exit ${fast.code}`);
    const fastJson = JSON.parse(fast.stdout);
    record("quality-gates records summary", fastJson.summary.total === 2 && fastJson.summary.failed === 1, JSON.stringify(fastJson.summary));
    record("quality-gates writes report", fs.existsSync(path.join(gateRoot, "report.json")));
    const full = run(scripts.gates, ["--root", gateRoot, "--mode", "full", "--json"], gateRoot);
    record("quality-gates passes the full mode", full.code === 0, `exit ${full.code}`);
    const all = JSON.parse(run(scripts.gates, ["--root", gateRoot, "--mode", "all", "--json"], gateRoot).stdout);
    record("quality-gates skips TODO placeholders", all.summary.skipped === 1, JSON.stringify(all.skipped));

    // --- quality-budget ----------------------------------------------------
    const budgetRoot = path.join(tmp, "budget");
    write(path.join(budgetRoot, ".super-code", "quality-budget.json"), JSON.stringify({
      schema: "super-code.quality-budget.v1",
      metrics: [
        { id: "lines", command: 'node -e "console.log(\'Lines: 80\')"', extract: { kind: "regex", pattern: "Lines: (\\d+)" }, direction: "higher_is_better", baseline: 80 },
        { id: "warnings", command: 'node -e "console.log(\'Warnings: 2\')"', extract: { kind: "regex", pattern: "Warnings: (\\d+)" }, direction: "lower_is_better", baseline: 2 },
      ],
    }));
    const budgetPass = run(scripts.budget, ["--root", budgetRoot, "--json"], budgetRoot);
    record("quality-budget passes at baseline", budgetPass.code === 0, budgetPass.stderr);
    const budgetFile = path.join(budgetRoot, ".super-code", "quality-budget.json");
    const budget = JSON.parse(fs.readFileSync(budgetFile, "utf8"));
    budget.metrics[0].baseline = 90;
    write(budgetFile, JSON.stringify(budget));
    const budgetFail = run(scripts.budget, ["--root", budgetRoot, "--json"], budgetRoot);
    record("quality-budget fails on regression", budgetFail.code === 1, `exit ${budgetFail.code}`);
    const budgetUpdate = run(scripts.budget, ["--root", budgetRoot, "--update", "--json"], budgetRoot);
    record("quality-budget --update rewrites baseline", budgetUpdate.code === 0 && JSON.parse(fs.readFileSync(budgetFile, "utf8")).metrics[0].baseline === 80);

    // --- coverage-gate -----------------------------------------------------
    const coverageRoot = path.join(tmp, "coverage");
    write(path.join(coverageRoot, "lcov.info"), "TN:\nSF:src/a.ts\nDA:1,1\nDA:2,0\nend_of_record\n");
    write(path.join(coverageRoot, "change.diff"), "+++ b/src/a.ts\n@@ -0,0 +1,3 @@\n+one\n+two\n+three\n");
    const coverage = run(scripts.coverage, ["--root", coverageRoot, "--coverage", path.join(coverageRoot, "lcov.info"), "--diff", path.join(coverageRoot, "change.diff"), "--threshold", "100", "--json"], coverageRoot);
    record("coverage-gate fails on uncovered changed lines", coverage.code === 1, `exit ${coverage.code}`);
    const coverageJson = JSON.parse(coverage.stdout);
    record("coverage-gate reports uncovered lines", coverageJson.uncovered.length === 2 && coverageJson.total === 3, JSON.stringify(coverageJson.uncovered));
    write(path.join(coverageRoot, "cobertura.xml"), '<coverage><packages><package><classes><class filename="src/a.ts"><lines><line number="1" hits="1"/><line number="2" hits="1"/></lines></class></classes></package></packages></coverage>');
    const cobertura = run(scripts.coverage, ["--root", coverageRoot, "--coverage", path.join(coverageRoot, "cobertura.xml"), "--diff", path.join(coverageRoot, "change.diff"), "--threshold", "60", "--json"], coverageRoot);
    record("coverage-gate parses Cobertura", cobertura.code === 0 && JSON.parse(cobertura.stdout).covered === 2, cobertura.stdout.slice(0, 200));

    // --- flaky-quarantine --------------------------------------------------
    const flakyRoot = path.join(tmp, "flaky");
    write(path.join(flakyRoot, "alternate.mjs"), "import fs from 'node:fs';\nconst f = new URL('./counter.txt', import.meta.url);\nlet n = 0;\ntry { n = Number(fs.readFileSync(f, 'utf8')); } catch {}\nfs.writeFileSync(f, String(n + 1));\nprocess.exit(n % 2 === 0 ? 0 : 1);\n");
    const flaky = run(scripts.flaky, ["--root", flakyRoot, "--command", "node alternate.mjs", "--runs", "4", "--json"], flakyRoot);
    record("flaky-quarantine detects alternating runs", flaky.code === 1 && JSON.parse(flaky.stdout).flaky === true, flaky.stdout.slice(0, 200));
    const recordFlaky = run(scripts.flaky, ["--root", flakyRoot, "--command", "node alternate.mjs", "--runs", "4", "--record", "--owner", "desean", "--json"], flakyRoot);
    record("flaky-quarantine records with owner", recordFlaky.code === 1 && JSON.parse(recordFlaky.stdout).recorded?.owner === "desean", recordFlaky.stdout.slice(0, 200));
    const checkFlaky = run(scripts.flaky, ["--root", flakyRoot, "--check", "--json"], flakyRoot);
    record("flaky-quarantine check passes for unexpired", checkFlaky.code === 0 && JSON.parse(checkFlaky.stdout).active === 1, checkFlaky.stdout.slice(0, 200));

    // --- test-quality-check ------------------------------------------------
    const testRoot = path.join(tmp, "test-quality");
    write(path.join(testRoot, "src", "a.test.ts"), "it.skip('x', () => {});\nassert.ok(true);\n");
    const testQuality = run(scripts.testQuality, ["--root", testRoot, "--files", "src/a.test.ts", "--strict", "--json"], testRoot);
    record("test-quality-check flags weak tests", testQuality.code === 1 && JSON.parse(testQuality.stdout).findings.length >= 2, testQuality.stdout.slice(0, 200));

    // --- mutation-gate -----------------------------------------------------
    const mutationRoot = path.join(tmp, "mutation");
    write(path.join(mutationRoot, "stryker.json"), JSON.stringify({ mutationScore: 75 }));
    const mutation = run(scripts.mutation, ["--root", mutationRoot, "--report", path.join(mutationRoot, "stryker.json"), "--threshold", "80", "--json"], mutationRoot);
    record("mutation-gate fails below threshold", mutation.code === 1 && JSON.parse(mutation.stdout).score === 75, mutation.stdout.slice(0, 200));
    write(path.join(mutationRoot, "pit.xml"), '<mutations><mutation detected="true"/><mutation detected="false"/></mutations>');
    const pit = run(scripts.mutation, ["--root", mutationRoot, "--report", path.join(mutationRoot, "pit.xml"), "--threshold", "40", "--json"], mutationRoot);
    record("mutation-gate parses PIT XML", pit.code === 0 && JSON.parse(pit.stdout).score === 50, pit.stdout.slice(0, 200));

    // --- architecture-check ------------------------------------------------
    const archRoot = path.join(tmp, "architecture");
    write(path.join(archRoot, ".super-code", "architecture.json"), JSON.stringify({
      schema: "super-code.architecture.v1",
      rules: [{ id: "ui-must-not-import-db", from: ["src/ui/**"], to: ["src/db/**"] }],
    }));
    write(path.join(archRoot, "src", "db", "b.ts"), "export const b = 1;\n");
    write(path.join(archRoot, "src", "ui", "a.ts"), "import { b } from '../db/b';\n");
    const architecture = run(scripts.architecture, ["--root", archRoot, "--json"], archRoot);
    record("architecture-check finds a forbidden edge", architecture.code === 1 && JSON.parse(architecture.stdout).violations.length === 1, architecture.stdout.slice(0, 300));

    // --- docs-drift --------------------------------------------------------
    const docsRoot = path.join(tmp, "docs");
    write(path.join(docsRoot, "docs", "a.md"), "# A\n\nStatus: current\nLast verified: 2020-01-01\nOwner: @desean\n\n[missing](b.md)\n");
    const docs = run(scripts.docs, ["--root", docsRoot, "--strict", "--json"], docsRoot);
    record("docs-drift finds broken links", docs.code === 1 && JSON.parse(docs.stdout).summary.errors === 1, docs.stdout.slice(0, 300));
    record("docs-drift finds stale docs", JSON.parse(docs.stdout).summary.stale === 1, docs.stdout.slice(0, 300));

    // --- review-report -----------------------------------------------------
    const reviewRoot = path.join(tmp, "review");
    write(path.join(reviewRoot, "findings.json"), JSON.stringify([
      { file: "src/a.ts", line: 3, severity: "major", trigger: "null deref", consequence: "crash", axis: "standards", evidence: "node --test tests/a.test.ts: FAIL TypeError" },
      { file: "src/a.ts", line: 3, severity: "minor", trigger: "null deref", consequence: "crash", axis: "standards", evidence: "node --test tests/a.test.ts: FAIL TypeError" },
      { file: "src/b.ts", severity: "blocker", trigger: "auth bypass", consequence: "data leak", axis: "security", evidence: "npm test -- auth: FAIL 1 test" },
    ]));
    const review = run(scripts.review, ["--input", path.join(reviewRoot, "findings.json"), "--json"], reviewRoot);
    const reviewJson = JSON.parse(review.stdout);
    record("review-report dedupes and keeps highest severity", reviewJson.summary.deduped === 2 && reviewJson.summary.counts.major === 1, JSON.stringify(reviewJson.summary));
    record("review-report validates required fields", reviewJson.summary.errors === 0, JSON.stringify(reviewJson.errors));
    write(path.join(reviewRoot, "bad.json"), JSON.stringify([{ file: "x", severity: "major" }]));
    record("review-report rejects missing trigger/consequence", run(scripts.review, ["--input", path.join(reviewRoot, "bad.json")], reviewRoot).code === 1);

    const guardBase = { file: "src/a.ts", line: 1, severity: "major", trigger: "null deref", consequence: "crash", evidence: "node --test: FAIL" };
    write(path.join(reviewRoot, "guard-ok.json"), JSON.stringify([{ ...guardBase, disposition: "fixed", recurrence_guard: "added test tests/a.test.ts:42" }]));
    const guardOk = JSON.parse(run(scripts.review, ["--input", path.join(reviewRoot, "guard-ok.json"), "--json"], reviewRoot).stdout);
    record("review-report accepts a fixed finding with a recurrence guard", guardOk.ok === true && guardOk.summary.recurrence_guards.present === 1, JSON.stringify(guardOk.summary));
    write(path.join(reviewRoot, "guard-na.json"), JSON.stringify([{ ...guardBase, disposition: "fixed", recurrence_guard: "N/A: one-off data backfill" }]));
    const guardNa = JSON.parse(run(scripts.review, ["--input", path.join(reviewRoot, "guard-na.json"), "--json"], reviewRoot).stdout);
    record("review-report accepts an explained N/A recurrence guard", guardNa.ok === true && guardNa.summary.recurrence_guards.explained_na === 1, JSON.stringify(guardNa.summary));
    write(path.join(reviewRoot, "guard-missing.json"), JSON.stringify([{ ...guardBase, disposition: "fixed" }]));
    const guardMissing = run(scripts.review, ["--input", path.join(reviewRoot, "guard-missing.json"), "--json"], reviewRoot);
    record("review-report rejects fixed without a recurrence guard", guardMissing.code === 1 && guardMissing.stdout.includes("recurrence_guard"), guardMissing.stdout.slice(0, 200));
    write(path.join(reviewRoot, "guard-bare-na.json"), JSON.stringify([{ ...guardBase, disposition: "fixed", recurrence_guard: "N/A" }]));
    record("review-report rejects a bare N/A recurrence guard", run(scripts.review, ["--input", path.join(reviewRoot, "guard-bare-na.json")], reviewRoot).code === 1);
    write(path.join(reviewRoot, "guard-skipped.json"), JSON.stringify([{ ...guardBase, disposition: "skipped" }]));
    const guardSkipped = JSON.parse(run(scripts.review, ["--input", path.join(reviewRoot, "guard-skipped.json"), "--json"], reviewRoot).stdout);
    record("review-report does not require a guard for non-fixed findings", guardSkipped.ok === true && guardSkipped.summary.recurrence_guards.missing === 1, JSON.stringify(guardSkipped.summary));

    // --- quality-trend -----------------------------------------------------
    const trendRoot = path.join(tmp, "trend");
    write(path.join(trendRoot, "report.json"), JSON.stringify({
      schema: "super-code.quality.v1", mode: "all", ok: true, generated_at: "2026-12-07T00:00:00Z",
      summary: { total: 2, passed: 2, failed: 0, skipped: 0 }, commands: [],
    }));
    const trend1 = run(scripts.trend, ["--report", path.join(trendRoot, "report.json"), "--json"], trendRoot);
    record("quality-trend appends history", trend1.code === 0 && JSON.parse(trend1.stdout).trend.entries === 1, trend1.stdout.slice(0, 200));
    const trend2 = run(scripts.trend, ["--report", path.join(trendRoot, "report.json"), "--json"], trendRoot);
    record("quality-trend reads existing history", JSON.parse(trend2.stdout).trend.entries === 2, trend2.stdout.slice(0, 200));

    // --- learnings-aggregate -----------------------------------------------
    const learnA = path.join(tmp, "learn-a");
    const learnB = path.join(tmp, "learn-b");
    const recordYaml = (id) => `schema_version: "learn.v1"\nid: "${id}"\nfingerprint: "same-fingerprint"\ntitle: "t"\nstatus: candidate\nttl_days: 1\ncreated_at: "2020-01-01T00:00:00Z"\n`;
    write(path.join(learnA, '.tmp/craft', 'super-code-learnings', 'a.yaml'), recordYaml('a'));
    write(path.join(learnB, '.tmp/craft', 'super-code-learnings', 'b.yaml'), recordYaml('b'));
    const learnings = run(scripts.learnings, ["--roots", `${learnA},${learnB}`, "--json"], tmp);
    const learningsJson = JSON.parse(learnings.stdout);
    record("learnings-aggregate finds cross-project duplicates", learningsJson.duplicates.length === 1 && learningsJson.promotion_candidates.length === 1, JSON.stringify(learningsJson.duplicates));
    record("learnings-aggregate finds expired records", learningsJson.expired.length === 2, JSON.stringify(learningsJson.expired));
    record("learnings-aggregate --strict fails on debt", run(scripts.learnings, ["--roots", `${learnA},${learnB}`, "--strict"], tmp).code === 1);

    // --- reviewer-calibration ---------------------------------------------
    const calibrationRoot = path.join(tmp, "calibration");
    write(path.join(calibrationRoot, "gold.json"), JSON.stringify({ cases: [{ id: "c1", findings: [{ file: "a.ts", line: 1, rule: "r1" }, { file: "a.ts", line: 2, rule: "r2" }] }] }));
    write(path.join(calibrationRoot, "reviewer.json"), JSON.stringify({ cases: [{ id: "c1", findings: [{ file: "a.ts", line: 1, rule: "r1" }, { file: "a.ts", line: 3, rule: "r3" }] }] }));
    const calibration = run(scripts.calibration, ["--gold", path.join(calibrationRoot, "gold.json"), "--reviewer", path.join(calibrationRoot, "reviewer.json"), "--min-recall", "0.4", "--min-precision", "0.4", "--json"], calibrationRoot);
    const calibrationJson = JSON.parse(calibration.stdout);
    record("reviewer-calibration computes recall/precision", calibration.code === 0 && calibrationJson.recall === 0.5 && calibrationJson.precision === 0.5, calibration.stdout.slice(0, 200));
    record("reviewer-calibration fails below threshold", run(scripts.calibration, ["--gold", path.join(calibrationRoot, "gold.json"), "--reviewer", path.join(calibrationRoot, "reviewer.json"), "--min-recall", "0.9"], calibrationRoot).code === 1);

    // --- affected-packages -------------------------------------------------
    const monoRoot = path.join(tmp, "affected");
    write(path.join(monoRoot, "package.json"), JSON.stringify({ workspaces: ["packages/*"] }));
    write(path.join(monoRoot, "packages", "a", "package.json"), JSON.stringify({ name: "a" }));
    write(path.join(monoRoot, "packages", "b", "package.json"), JSON.stringify({ name: "b", dependencies: { a: "1" } }));
    write(path.join(monoRoot, "packages", "c", "package.json"), JSON.stringify({ name: "c", dependencies: { b: "1" } }));
    write(path.join(monoRoot, "packages", "a", "x.ts"), "export const x = 1;\n");
    const affected = run(scripts.affected, ["--root", monoRoot, "--changed", "packages/a/x.ts", "--json"], monoRoot);
    const affectedJson = JSON.parse(affected.stdout);
    record("affected-packages maps a changed file", affectedJson.changed_packages.some((entry) => entry.name === "a"), affected.stdout.slice(0, 300));
    record("affected-packages includes transitive dependents", ["a", "b", "c"].every((name) => affectedJson.affected_packages.includes(name)), JSON.stringify(affectedJson.affected_packages));

    // --- agent-text-audit --------------------------------------------------
    const textRoot = path.join(tmp, "agent-text");
    write(path.join(textRoot, "AGENTS.md"), "Status: current\nOwner: test\n\n## Navigation\nSee docs.\n");
    write(path.join(textRoot, "README.md"), "# Project\n- one\n- two\n");
    write(path.join(textRoot, "skills", "a", "SKILL.md"), "---\nname: a\ndescription: Test skill\n---\n\n# a\n\n## Overview\nUse it.\n\n## Verification\n- [ ] run tests\n");
    write(path.join(textRoot, "node_modules", "ignored.md"), "- must be ignored\n");
    write(path.join(textRoot, '.tmp/craft', 'notes.md'), '- scratch note\n');
    write(path.join(textRoot, "docs", "README.md"), "# Docs\n");
    const inventory = run(scripts.textAudit, ["--mode", "inventory", "--root", textRoot, "--json"], textRoot);
    const inventoryJson = JSON.parse(inventory.stdout);
    record('agent-text-audit inventory normalizes paths and ignores vendored dirs', inventory.code === 0 && inventoryJson.summary.scanned === 4 && inventoryJson.items.every((item) => !item.file.includes('\\') && !item.file.includes('node_modules') && !item.file.includes('.tmp/craft')), inventory.stdout.slice(0, 300));

    const globAll = run(scripts.textAudit, ["--mode", "inventory", "--root", textRoot, "--include", "**/*.md", "--json"], textRoot);
    const globAllJson = JSON.parse(globAll.stdout);
    record('agent-text-audit **/*.md matches root and nested, honors excludes', globAllJson.items.some((item) => item.file === 'README.md') && globAllJson.items.some((item) => item.file === 'docs/README.md') && !globAllJson.items.some((item) => item.file.includes('.tmp/craft')), globAll.stdout.slice(0, 300));
    const windowsGlob = run(scripts.textAudit, ["--mode", "inventory", "--root", textRoot, "--include", ".\\skills\\**\\SKILL.md", "--json"], textRoot);
    record("agent-text-audit normalizes Windows-style include globs", JSON.parse(windowsGlob.stdout).summary.scanned === 1, windowsGlob.stdout.slice(0, 300));
    const noTrailing = path.join(textRoot, "no-newline.md");
    fs.writeFileSync(noTrailing, "## Verification\n- [ ] run tests");
    const noTrailingRun = JSON.parse(run(scripts.textAudit, ["--mode", "inventory", "--root", textRoot, "--include", "no-newline.md", "--json"], textRoot).stdout);
    record("agent-text-audit keeps the final block without a trailing newline", noTrailingRun.items[0]?.blocks === 1 && noTrailingRun.items[0]?.lines === 2, JSON.stringify(noTrailingRun.items[0]));
    record("agent-text-audit emits a host-run ablation protocol", inventoryJson.ablation_protocol?.executed_by === "host" && inventoryJson.ablation_protocol.stage_range === "2-4" && inventoryJson.ablation_protocol.steps.length >= 4, JSON.stringify(inventoryJson.ablation_protocol));
    const rulesFile = path.join(textRoot, "rules.md");
    write(rulesFile, "- 必须用 lint 检查 import 顺序\n- 禁止直接修改 schema 字段类型；类型必须用 TypeScript 约束\n");
    const rulesRun = JSON.parse(run(scripts.textAudit, ["--mode", "inventory", "--root", textRoot, "--include", "rules.md", "--json"], textRoot).stdout);
    record("agent-text-audit emits deterministic rule candidates with check kinds", rulesRun.deterministic_rule_candidates.length === 2 && rulesRun.deterministic_rule_candidates.some((candidate) => candidate.check_kind === "lint") && rulesRun.deterministic_rule_candidates.some((candidate) => candidate.check_kind === "type"), JSON.stringify(rulesRun.deterministic_rule_candidates));
    const scoresPath = path.join(textRoot, "scores.json");
    write(scoresPath, JSON.stringify({ observations: [
      { item: "AGENTS.md", with_text: { samples: 3, successes: 3, tokens: 100 }, without_text: { samples: 3, successes: 2, tokens: 90 } },
      { item: "README.md", with_text: { samples: 3, successes: 2, tokens: 200 }, without_text: { samples: 3, successes: 2, tokens: 200 } },
      { item: "skills/a/SKILL.md", with_text: { samples: 2, successes: 2, tokens: 50 }, without_text: { samples: 2, successes: 2, tokens: 50 } },
    ] }));
    const scorecard = run(scripts.textAudit, ["--mode", "scorecard", "--input", scoresPath, "--json"], textRoot);
    const scorecardJson = JSON.parse(scorecard.stdout);
    record("agent-text-audit scorecard keeps/ablates/deletes by gain and samples", scorecard.code === 1 && scorecardJson.items.find((item) => item.item === "AGENTS.md").recommendation === "keep" && scorecardJson.items.find((item) => item.item === "README.md").recommendation === "delete" && scorecardJson.items.find((item) => item.item === "skills/a/SKILL.md").recommendation === "ablate", scorecard.stdout.slice(0, 300));
    write(scoresPath, JSON.stringify({ observations: [{ item: "x", with_text: { samples: 3, successes: 4, tokens: 1 }, without_text: { samples: 3, successes: 1, tokens: 1 } }] }));
    record("agent-text-audit rejects invalid observation shapes", run(scripts.textAudit, ["--mode", "scorecard", "--input", scoresPath, "--json"], textRoot).code === 1);
    write(scoresPath, JSON.stringify({ observations: [
      { item: "spoof", with_text: { samples: 10, successes: 6, tokens: 100, success_rate: 0 }, without_text: { samples: 10, successes: 3, tokens: 100, success_rate: 1 } },
    ] }));
    const spoof = JSON.parse(run(scripts.textAudit, ["--mode", "scorecard", "--input", scoresPath, "--json"], textRoot).stdout);
    record("agent-text-audit computes success_rate instead of trusting input", spoof.items[0].with_text.success_rate === 0.6 && spoof.items[0].without_text.success_rate === 0.3 && spoof.items[0].gain === 0.3, JSON.stringify(spoof.items[0]));
    write(scoresPath, JSON.stringify({ observations: [
      { item: "round", with_text: { samples: 1000000, successes: 269999, tokens: 1 }, without_text: { samples: 1000000, successes: 250000, tokens: 1 } },
    ] }));
    const rounding = JSON.parse(run(scripts.textAudit, ["--mode", "scorecard", "--input", scoresPath, "--json"], textRoot).stdout);
    record("agent-text-audit compares raw gain before rounding", rounding.items[0].recommendation === "delete" && rounding.items[0].gain === 0.02, JSON.stringify(rounding.items[0]));
    write(scoresPath, JSON.stringify({ observations: [
      { item: "dup", with_text: { samples: 3, successes: 3, tokens: 1 }, without_text: { samples: 3, successes: 2, tokens: 1 } },
      { item: "dup", with_text: { samples: 3, successes: 3, tokens: 1 }, without_text: { samples: 3, successes: 2, tokens: 1 } },
    ] }));
    const duplicate = JSON.parse(run(scripts.textAudit, ["--mode", "scorecard", "--input", scoresPath, "--json"], textRoot).stdout);
    record("agent-text-audit drops duplicate observations from counts", duplicate.summary.scored === 0 && duplicate.summary.counts.keep === 0 && duplicate.errors.length === 1, JSON.stringify(duplicate.summary));
    write(scoresPath, JSON.stringify({ observations: [
      { item: "delete-me", with_text: { samples: 3, successes: 2, tokens: 1 }, without_text: { samples: 3, successes: 3, tokens: 1 } },
    ] }));
    record("agent-text-audit --advisory keeps a delete scorecard advisory", run(scripts.textAudit, ["--mode", "scorecard", "--input", scoresPath, "--advisory", "--json"], textRoot).code === 0);
    record("agent-text-audit requires --input for scorecard mode", run(scripts.textAudit, ["--mode", "scorecard", "--json"], textRoot).code === 2);
    const outputPath = path.join(textRoot, "audit.json");
    record("agent-text-audit --output writes a normalized report", run(scripts.textAudit, ["--mode", "inventory", "--root", textRoot, "--output", outputPath], textRoot).code === 0 && JSON.parse(fs.readFileSync(outputPath, "utf8")).schema === "super-code.agent-text-audit.v1");

    // --- usage-report ------------------------------------------------------
    const usageRoot = path.join(tmp, "usage");
    const bs = String.fromCharCode(92);
    const usageFixture = {
      schema: "craft.usage-host.v1",
      tz_offset_minutes: -480,
      chars_per_token: 3.5,
      coverage: {
        claude: { from: "2026-12-08T00:00:00Z", to: "2026-12-09T00:00:00Z", requests: 4, days: 2 },
        codex: { from: null, to: null, requests: 0, days: 0 },
      },
      overview: {
        daily: [
          { bucket: "2026-12-08", model: "model-a", requests: 2, tokens: { input_tokens: 100, output_tokens: 50, cache_read_tokens: 1000, cache_write_tokens: 200, reasoning_tokens: null } },
          { bucket: "2026-12-09", model: "model-b", requests: 2, tokens: { input_tokens: 200, output_tokens: 80, cache_read_tokens: null, cache_write_tokens: null, reasoning_tokens: 10 } },
        ],
        hourly: [],
      },
      instructions: {
        daily: [
          { bucket: "2026-12-08", path: "C:/work/craft-super-code/skills/sc-tdd/SKILL.md", kind: "Skills", count: 1, chars: 700, tokens: 200 },
          { bucket: "2026-12-08", path: `C:${bs}work${bs}craft-super-code${bs}references${bs}quality-gates.md`, kind: "Skills", count: 1, chars: 350, tokens: 100 },
          { bucket: "2026-12-08", path: "C:/work/project/AGENTS.md", kind: "Project", count: 1, chars: 700, tokens: 200 },
        ],
        hourly: [],
      },
      unavailable_metrics: [],
      unavailable_sources: [],
    };
    const usagePath = path.join(usageRoot, "usage-host.json");
    write(usagePath, JSON.stringify(usageFixture));
    const usage = run(scripts.usage, ["--input", usagePath, "--json"], usageRoot);
    const usageJson = JSON.parse(usage.stdout);
    record("usage-report aggregates totals, models, and super-code instruction cost", usage.code === 0 && usageJson.summary.total_tokens === 1640 && usageJson.summary.requests === 4 && usageJson.summary.by_model.length === 2 && usageJson.instructions.super_code.tokens === 300 && usageJson.instructions.super_code.files.length === 2, usage.stdout.slice(0, 300));
    record("usage-report --metric prints one number", run(scripts.usage, ["--input", usagePath, "--metric", "total_tokens"], usageRoot).stdout.trim() === "1640");
    record("usage-report filters by bucket range", run(scripts.usage, ["--input", usagePath, "--from", "2026-12-09", "--metric", "total_tokens"], usageRoot).stdout.trim() === "290");
    record("usage-report fails a budget and --advisory keeps it advisory", run(scripts.usage, ["--input", usagePath, "--max-total-tokens", "1000"], usageRoot).code === 1 && run(scripts.usage, ["--input", usagePath, "--max-total-tokens", "1000", "--advisory"], usageRoot).code === 0);
    write(path.join(usageRoot, "bad.json"), JSON.stringify({ schema: "wrong" }));
    record("usage-report rejects an invalid schema", run(scripts.usage, ["--input", path.join(usageRoot, "bad.json")], usageRoot).code === 2);
    record("usage-report requires --input", run(scripts.usage, [], usageRoot).code === 2);
    const usageOutput = path.join(usageRoot, "normalized.json");
    record("usage-report --output writes a normalized report", run(scripts.usage, ["--input", usagePath, "--output", usageOutput], usageRoot).code === 0 && JSON.parse(fs.readFileSync(usageOutput, "utf8")).schema === "super-code.usage.v1");

    // --- spec-review-check -------------------------------------------------
    const specRoot = path.join(tmp, "spec-review");
    const specPath = path.join(specRoot, "spec.md");
    const reviewsDir = path.join(specRoot, "reviews", "spec-review");
    const writeReviews = (approved, decision) => {
      write(specPath, `# Spec\n\nStatus: confirmed\n${approved ? "Spec approval: approved\n" : "Spec approval: pending\n"}\n`);
      write(path.join(reviewsDir, "spec-comprehension.md"), "# Comprehension\n\n## Goal\nx\n\n## Scope\nx\n\n## Architecture intent\nx\n\n## Acceptance\nx\n");
      write(path.join(reviewsDir, "spec-gaps.md"), "# Gaps\n\n## Findings\n- none\n\n## Evidence\n- none\n");
      write(path.join(reviewsDir, "spec-readiness.md"), `# Readiness\n\n## Checks\n- [x] seam\n\n## Decision\n\nDecision: ${decision}\n`);
    };
    writeReviews(true, "go");
    record("spec-review-check passes on approved go artifacts", run(scripts.specReview, ["--spec", specPath, "--reviews", reviewsDir, "--json"], specRoot).code === 0);
    writeReviews(false, "go");
    record("spec-review-check rejects unapproved spec", run(scripts.specReview, ["--spec", specPath, "--reviews", reviewsDir], specRoot).code === 1);
    writeReviews(true, "no-go");
    record("spec-review-check rejects no-go decision", run(scripts.specReview, ["--spec", specPath, "--reviews", reviewsDir], specRoot).code === 1);
    writeReviews(true, "go");
    fs.rmSync(path.join(reviewsDir, "spec-gaps.md"));
    record("spec-review-check rejects missing reports", run(scripts.specReview, ["--spec", specPath, "--reviews", reviewsDir], specRoot).code === 1);
    record("spec-review-check requires --spec and --reviews", run(scripts.specReview, [], specRoot).code === 2);

    // --- install-quality-ci ------------------------------------------------
    const installRoot = path.join(tmp, "install");
    fs.mkdirSync(path.join(installRoot, ".git", "hooks"), { recursive: true });
    const install = run(scripts.install, ["--root", installRoot, "--json"], installRoot);
    record("install-quality-ci writes vendored scripts", install.code === 0 && fs.existsSync(path.join(installRoot, ".super-code", "ci", "quality-gates.mjs")));
    record("install-quality-ci writes workflow", fs.existsSync(path.join(installRoot, ".github", "workflows", "super-code.yml")));
    record(
      "CI workflow runs DDL check as an authoritative gate",
      fs.readFileSync(path.join(installRoot, ".github", "workflows", "super-code.yml"), "utf8").includes("ddl-check.mjs"),
    );
    record("install-quality-ci writes hooks", fs.existsSync(path.join(installRoot, ".git", "hooks", "pre-commit")) && fs.existsSync(path.join(installRoot, ".git", "hooks", "pre-push")));
    record(
      "pre-commit hook runs staged DDL check",
      fs.readFileSync(path.join(installRoot, ".git", "hooks", "pre-commit"), "utf8").includes("ddl-check.mjs"),
    );
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }

  const failed = results.filter((result) => !result.ok).length;
  console.log(`\n${results.length - failed}/${results.length} passed`);
  process.exitCode = failed === 0 ? 0 : 1;
}

try {
  main();
} catch (err) {
  console.error(`test-quality-tools: unexpected error: ${err && err.stack ? err.stack : err}`);
  process.exit(2);
}