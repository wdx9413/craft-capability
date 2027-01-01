import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { auditSessionContent, formatSessionAudit } from "../session-audit.ts";
import { collectGitReceipt, sanitizeRepoLabel } from "../git-receipt.ts";
import { renderUsageHtmlReport, writeUsageHtmlReport } from "../html-report.ts";
import { readHostLogs } from "../transcripts.ts";
import { readAntigravityLogs } from "../antigravity-transcripts.ts";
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
  assert.match(report.topPrompts[0]!.preview, /prompt 41 chars/);
  assert.doesNotMatch(JSON.stringify(report), /refactor billing/);
  assert.ok(report.topPrompts[0]!.pctOfSession > 95);
  assert.equal(report.subagentTypes.research?.calls, 1);
  assert.ok(report.recommendations.some((r) => r.includes("cache hit rate")));
  assert.equal(report.subagentTypes.research?.tokens, null);
  assert.ok(!report.recommendations.some(r => r.includes('Expensive subagent type')),
    'a large parent response after a delegation has no proven child attribution');
  assert.match(formatSessionAudit(report), /cache_breaks=1/);
  assert.match(formatSessionAudit(report), /TOP_PROMPT/);
});

test('audit output distinguishes missing cache coverage from an observed zero', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'audit-coverage-'));
  t.after(() => fs.rmSync(dir, { recursive:true, force:true }));
  const file=path.join(dir,'example.jsonl'), html=path.join(dir,'audit.html');
  for (const cached of [undefined, 0]) {
    fs.writeFileSync(file, JSON.stringify({type:'assistant', message:{usage:{input_tokens:5000,
      cache_creation_input_tokens:0,cache_read_input_tokens:cached,output_tokens:1}}}));
    const result=await runCraftUsage(['audit',file,'--html',html]);
    const label=cached===undefined?'cache_hit=unknown':'cache_hit=0%';
    assert.equal(result.exitCode,0);
    assert.ok(result.output.includes(label));
    assert.ok(fs.readFileSync(html,'utf8').includes(label));
  }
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

test("readHostLogs and readAntigravityLogs fast-path prune stale transcript files by mtimeMs", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "craft-usage-prune-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const claudeRoot = path.join(dir, "claude");
  const codexRoot = path.join(dir, "codex");
  const agyRoot = path.join(dir, "agy");
  fs.mkdirSync(claudeRoot, { recursive: true });
  fs.mkdirSync(codexRoot, { recursive: true });
  fs.mkdirSync(path.join(agyRoot, "conv-old", ".system_generated", "logs"), { recursive: true });
  fs.mkdirSync(path.join(agyRoot, "conv-new", ".system_generated", "logs"), { recursive: true });

  const oldTs = new Date("2025-01-01T00:00:00Z");
  const nowIso = new Date().toISOString();

  // Put invalid/new-timestamp content in old-mtime files to verify they are skipped by mtime BEFORE parsing
  const oldClaude = path.join(claudeRoot, "old.jsonl");
  fs.writeFileSync(
    oldClaude,
    JSON.stringify({ type: "assistant", timestamp: nowIso, message: { id: "m-old", model: "claude-sonnet-4", usage: { input_tokens: 999, output_tokens: 10 } } }) + "\n",
    "utf8",
  );
  fs.utimesSync(oldClaude, oldTs, oldTs);

  const newClaude = path.join(claudeRoot, "new.jsonl");
  fs.writeFileSync(
    newClaude,
    JSON.stringify({ type: "assistant", timestamp: nowIso, message: { id: "m-new", model: "claude-sonnet-4", usage: { input_tokens: 123, output_tokens: 7 } } }) + "\n",
    "utf8",
  );

  const logs = await readHostLogs(
    { claude: [claudeRoot], codex: [codexRoot] },
    { from: new Date(Date.now() - 7 * 86_400_000).toISOString() },
  );
  assert.equal(logs.claude.usage.length, 1);
  assert.equal(logs.claude.usage[0]?.id, "m-new");

  const oldAgy = path.join(agyRoot, "conv-old", ".system_generated", "logs", "transcript.jsonl");
  fs.writeFileSync(oldAgy, JSON.stringify({ created_at: nowIso, model: "gemini-2.5-pro", input_tokens: 999 }) + "\n", "utf8");
  fs.utimesSync(oldAgy, oldTs, oldTs);

  const newAgy = path.join(agyRoot, "conv-new", ".system_generated", "logs", "transcript.jsonl");
  fs.writeFileSync(newAgy, JSON.stringify({ created_at: nowIso, model: "gemini-2.5-pro", input_tokens: 55 }) + "\n", "utf8");

  const agy = await readAntigravityLogs([agyRoot], { from: new Date(Date.now() - 7 * 86_400_000).toISOString() });
  assert.equal(agy.parsed.usage.length, 1);
  assert.equal(agy.parsed.usage[0]?.usage.input_tokens, 55);
});
