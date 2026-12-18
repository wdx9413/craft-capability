import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { auditSessionContent, formatSessionAudit } from "../session-audit.ts";
import { collectGitReceipt, sanitizeRepoLabel } from "../git-receipt.ts";
import { renderUsageHtmlReport, writeUsageHtmlReport } from "../html-report.ts";
import { runCraftUsage } from "../cli.ts";

test("session audit detects cache breaks, top expensive prompts, and subagent token breakdown", () => {
  const lines = [
    JSON.stringify({ type: "USER_INPUT", text: "refactor billing module across 3 services" }),
    JSON.stringify({ type: "PLANNER_RESPONSE", input_tokens: 1000, cache_read_tokens: 9000, output_tokens: 500 }),
    // Cache hit plunges from 90% to 10% -> cache break!
    JSON.stringify({
      type: "PLANNER_RESPONSE",
      input_tokens: 9000,
      cache_read_tokens: 1000,
      output_tokens: 500,
      tool_calls: [{ name: "invoke_subagent", args: { TypeName: "research" } }],
    }),
    JSON.stringify({ type: "PLANNER_RESPONSE", input_tokens: 1_100_000, cache_read_tokens: 0, output_tokens: 1000 }),
    JSON.stringify({ type: "USER_INPUT", text: "quick typo fix" }),
    JSON.stringify({ type: "PLANNER_RESPONSE", input_tokens: 200, cache_read_tokens: 800, output_tokens: 100 }),
  ].join("\n");

  const report = auditSessionContent(lines, "session.jsonl");
  assert.equal(report.cacheBreaks.length, 1);
  assert.equal(report.cacheBreaks[0]!.turnIndex, 2);
  assert.equal(report.topPrompts.length, 2);
  assert.match(report.topPrompts[0]!.preview, /refactor billing/);
  assert.ok(report.topPrompts[0]!.pctOfSession > 95);
  assert.equal(report.subagentTypes.research?.calls, 1);
  assert.ok(report.recommendations.some((r) => r.includes("cache hit rate")));
  assert.ok(report.recommendations.some((r) => r.includes('Expensive subagent type "research"')));
  assert.match(formatSessionAudit(report), /cache_breaks=1/);
  assert.match(formatSessionAudit(report), /TOP_PROMPT/);
});

test("git receipt cross-references commits with touched files and distinguishes non-repo vs unavailable", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "craft-usage-git-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  // Non-repo directory -> isRepo=false, gitUnavailable=false (honest dash, not ?)
  const nonRepo = collectGitReceipt(dir, { days: 7 });
  assert.equal(nonRepo.isRepo, false);
  assert.equal(nonRepo.gitUnavailable, false);
  assert.equal(nonRepo.commitsWithOurWork, null);

  // Missing directory -> gitUnavailable=true
  const missing = collectGitReceipt(path.join(dir, "does-not-exist"), { days: 7 });
  assert.equal(missing.gitUnavailable, true);

  // Real repo with two commits; only one intersects touchedFiles
  execFileSync("git", ["init", "-q"], { cwd: dir });
  execFileSync("git", ["config", "user.name", "Tester"], { cwd: dir });
  execFileSync("git", ["config", "user.email", "tester-local"], { cwd: dir });
  fs.writeFileSync(path.join(dir, "a.ts"), "export const a = 1;\n", "utf8");
  execFileSync("git", ["add", "a.ts"], { cwd: dir });
  execFileSync("git", ["commit", "-q", "-m", "feat a"], { cwd: dir });
  fs.writeFileSync(path.join(dir, "b.ts"), "export const b = 2;\n", "utf8");
  execFileSync("git", ["add", "b.ts"], { cwd: dir });
  execFileSync("git", ["commit", "-q", "-m", "feat b"], { cwd: dir });

  const matched = collectGitReceipt(dir, { days: 7, touchedFiles: ["a.ts"] });
  assert.equal(matched.isRepo, true);
  assert.equal(matched.gitUnavailable, false);
  assert.equal(matched.commitsWithOurWork, 1);
  assert.equal(matched.totalAuthorCommits, 2);
  assert.equal(sanitizeRepoLabel("/tmp/bad<tag>\nname"), "bad tag name");
});

test("craft-usage CLI generates self-contained HTML report with git receipt and CSV export", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "craft-usage-html-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const htmlFile = path.join(dir, "usage.html");
  const res = await runCraftUsage(
    ["summary", "--days", "7", "--host", "antigravity", "--with-git", "--root", dir, "--html", htmlFile],
    { ANTIGRAVITY_LOG_DIRS: path.join(dir, "empty-logs") },
  );
  assert.equal(res.exitCode, 0);
  assert.match(res.output, /git_receipt/);
  assert.ok(fs.existsSync(htmlFile));
  const html = fs.readFileSync(htmlFile, "utf8");
  assert.match(html, /id="report-data"/);
  assert.match(html, /Export CSV/);

  // Standalone HTML renderer escapes script tags safely
  const safeHtml = renderUsageHtmlReport({
    title: "Test <script>",
    subtitle: "Sub",
    data: { note: "</script><img src=x>" },
  });
  assert.doesNotMatch(safeHtml, /<\/script><img/);
  const written = writeUsageHtmlReport(path.join(dir, "sub", "out.html"), safeHtml);
  assert.ok(fs.existsSync(written));
});
