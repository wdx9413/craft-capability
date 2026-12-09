#!/usr/bin/env node
/**
 * test-quality-tools.mjs — fixture tests for the executable quality gates.
 *
 * Covers: quality-gates, quality-budget, coverage-gate, flaky-quarantine,
 * test-quality-check, mutation-gate, architecture-check, docs-drift,
 * review-report, quality-trend and install-quality-ci.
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
    write(path.join(learnA, ".scratch", "super-code-learnings", "a.yaml"), recordYaml("a"));
    write(path.join(learnB, ".scratch", "super-code-learnings", "b.yaml"), recordYaml("b"));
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

    // --- install-quality-ci ------------------------------------------------
    const installRoot = path.join(tmp, "install");
    fs.mkdirSync(path.join(installRoot, ".git", "hooks"), { recursive: true });
    const install = run(scripts.install, ["--root", installRoot, "--json"], installRoot);
    record("install-quality-ci writes vendored scripts", install.code === 0 && fs.existsSync(path.join(installRoot, ".super-code", "ci", "quality-gates.mjs")));
    record("install-quality-ci writes workflow", fs.existsSync(path.join(installRoot, ".github", "workflows", "super-code.yml")));
    record("install-quality-ci writes hooks", fs.existsSync(path.join(installRoot, ".git", "hooks", "pre-commit")) && fs.existsSync(path.join(installRoot, ".git", "hooks", "pre-push")));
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