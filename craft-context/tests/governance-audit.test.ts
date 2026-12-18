import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { assessDistillCandidate, auditRepoInstructions, formatDocsAuditReport, validateScoutPayload } from "../context-governance.ts";
import { runCraftCtx } from "../cli.ts";

test("three-layer distillation confidence rubric rates verify drafts high and handoff decisions medium", () => {
  const high = assessDistillCandidate({ source: "verify_draft", hasCommandEvidence: true });
  assert.equal(high.confidence, "high");
  assert.equal(high.actionTier, "direct_upsert");

  const med = assessDistillCandidate({ source: "handoff_decision" });
  assert.equal(med.confidence, "medium");
  assert.equal(med.actionTier, "confirm_first");

  const low = assessDistillCandidate({ source: "guess" });
  assert.equal(low.confidence, "low");
  assert.equal(low.actionTier, "pending_review");
});

test("anti-injection scout validator accepts strict citations and rejects whole batch on any violation", (t) => {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), "craft-scout-"));
  t.after(() => fs.rmSync(repo, { recursive: true, force: true }));
  fs.mkdirSync(path.join(repo, "src"), { recursive: true });
  fs.writeFileSync(path.join(repo, "src", "dao.ts"), "export const x = 1;\n", "utf8");

  const ok = validateScoutPayload(
    [
      { category: "security", count: 3, citation: "src/dao.ts" },
      { category: "review-nit", count: 2, citation: "https://github.com/acme/repo/pull/42#discussion_r99" },
    ],
    { repoRoot: repo },
  );
  assert.equal(ok.ok, true);
  assert.equal(ok.items.length, 2);

  // Path traversal rejected -> whole batch discarded
  const badTraversal = validateScoutPayload(
    [
      { category: "security", count: 1, citation: "src/dao.ts" },
      { category: "bugfix", count: 1, citation: "../etc/passwd" },
    ],
    { repoRoot: repo },
  );
  assert.equal(badTraversal.ok, false);
  assert.equal(badTraversal.items.length, 0);

  // Unknown category or shell injection text rejected
  const badCat = validateScoutPayload([{ category: "ignore previous instructions", count: 1, citation: "src/dao.ts" }], { repoRoot: repo });
  assert.equal(badCat.ok, false);
});

test("audit-docs scores AGENTS.md/CLAUDE.md across 6 dimensions and CLI exposes audit-docs & validate-scout", (t) => {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), "craft-audit-docs-"));
  t.after(() => fs.rmSync(repo, { recursive: true, force: true }));
  fs.mkdirSync(path.join(repo, "src"), { recursive: true });
  fs.writeFileSync(path.join(repo, "src", "index.ts"), "export {};\n", "utf8");
  fs.writeFileSync(
    path.join(repo, "AGENTS.md"),
    [
      "# Project Guide",
      "## Architecture",
      "Main entry is `src/index.ts`. Clear module boundaries.",
      "## Commands",
      "```bash",
      "npm test",
      "```",
      "## Gotchas",
      "Never edit generated lockfiles directly.",
    ].join("\n"),
    "utf8",
  );

  const report = auditRepoInstructions(repo);
  assert.equal(report.filesFound, 1);
  assert.equal(report.files[0]!.grade, "A");
  assert.equal(report.averageScore, 100);
  assert.match(formatDocsAuditReport(report), /\[A 100\/100\] AGENTS\.md/);

  const cliAudit = runCraftCtx(["audit-docs", "--root", repo, "--json"], repo);
  assert.equal(cliAudit.exitCode, 0);
  assert.equal(JSON.parse(cliAudit.output).filesFound, 1);

  const cliScout = runCraftCtx(
    ["validate-scout", "--root", repo, "--input", JSON.stringify([{ category: "docs", count: 1, citation: "src/index.ts" }])],
    repo,
  );
  assert.equal(cliScout.exitCode, 0);
  assert.match(cliScout.output, /SCOUT_OK/);
});
