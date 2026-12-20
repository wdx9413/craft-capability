import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { auditSessionContent, auditSessionFile, formatSessionAudit } from "../session-audit.ts";
import { runCraftUsage } from "../cli.ts";

test("craft-usage audit analyzes Codex, Antigravity, and Claude sessions with subagent/cache/hook diagnostics", async () => {
  // 1) Heavy Codex session: 0 subagents, compaction, truncated outputs, 0 hooks -> UNDERUSED + all recommendations
  const codexLines = [
    "{bad json line",
    JSON.stringify({ type: "session_meta", payload: { id: "s1" } }),
    JSON.stringify({ type: "compacted", payload: {} }),
    JSON.stringify({
      type: "event_msg",
      payload: {
        type: "token_count",
        info: {
          last_token_usage: { total_tokens: 232000, input_tokens: 230000, cached_input_tokens: 220000 },
          model_context_window: 258400,
        },
      },
    }),
    JSON.stringify({ type: "event_msg", payload: { type: "token_count", info: { last_token_usage: null, model_context_window: "bad" } } }),
    JSON.stringify({ type: "response_item", payload: { type: "function_call", name: "exec", arguments: "spawn_agent('a')" } }),
    ...Array.from({ length: 12 }, () => JSON.stringify({ type: "response_item", payload: { type: "custom_tool_call", name: "exec", input: "git status" } })),
    ...Array.from({ length: 6 }, () => JSON.stringify({ type: "response_item", payload: { type: "custom_tool_call_output", output: "Warning: truncated output (1200 tokens)" } })),
  ].join("\n");
  const codexRep = auditSessionContent(codexLines);
  assert.equal(codexRep.host, "codex");
  assert.equal(codexRep.compactions, 1);
  assert.equal(codexRep.peakUsagePct, 90);
  assert.equal(codexRep.subagentCalls, 1);
  assert.equal(codexRep.subagentVerdict, "BALANCED");
  assert.equal(codexRep.truncatedOutputs, 6);
  assert.equal(codexRep.hookEvents, 0);
  assert.match(formatSessionAudit(codexRep), /BALANCED/);

  // Codex with 0 subagents -> UNDERUSED
  const codexUnder = auditSessionContent(codexLines.replace("spawn_agent('a')", "git diff"));
  assert.equal(codexUnder.subagentVerdict, "UNDERUSED");
  assert.equal(codexUnder.recommendations.length, 6);
  assert.equal(codexUnder.repeatedCalls, 11);
  assert.match(formatSessionAudit(codexUnder), /without \[craft-slim\]/);
  assert.match(formatSessionAudit(codexUnder), /UNDERUSED/);

  // 2) Antigravity session with overused subagents on tiny task + hook signal + CONTEXT_SUMMARY
  const agyLines = [
    JSON.stringify({ type: "USER_INPUT", content: "<CONTEXT_SUMMARY>" }),
    JSON.stringify({
      type: "PLANNER_RESPONSE",
      input_tokens: 5000,
      cache_read_tokens: 45000,
      output_tokens: 500,
      tool_calls: [
        { name: "invoke_subagent" },
        { name: "invoke_subagent" },
        { name: "invoke_subagent" },
        { name: "invoke_subagent" },
      ],
    }),
    JSON.stringify({ type: "GENERIC", content: "[craft-context]\nhello" }),
  ].join("\n");
  const agyRep = auditSessionContent(agyLines, "agy.jsonl");
  assert.equal(agyRep.host, "antigravity");
  assert.equal(agyRep.subagentCalls, 4);
  assert.equal(agyRep.subagentVerdict, "OVERUSED");
  assert.equal(agyRep.hookEvents, 1);
  assert.equal(agyRep.cacheHitRatePct, 90);
  assert.ok(agyRep.recommendations.some((r) => r.includes("OVERUSED")));

  // 3) Healthy Claude session (balanced, zero recommendations)
  const claudeLines = [
    JSON.stringify({
      message: {
        usage: { input_tokens: 1000, cache_creation_input_tokens: 500, cache_read_input_tokens: 8500, output_tokens: 200 },
        content: [{ type: "tool_use", name: "Agent" }, { type: "text", text: "ok" }],
      },
    }),
    JSON.stringify({ message: { content: "plain" } }),
  ].join("\n");
  const claudeRep = auditSessionContent(claudeLines, "cl.jsonl");
  assert.equal(claudeRep.host, "claude");
  assert.equal(claudeRep.subagentCalls, 1);
  assert.equal(claudeRep.subagentVerdict, "BALANCED");
  assert.equal(claudeRep.recommendations.length, 0);
  assert.match(formatSessionAudit(claudeRep), /healthy session/);

  // 4) Empty / unknown session + CLI integration (`craft-usage audit`)
  const emptyRep = auditSessionContent("");
  assert.equal(emptyRep.host, "unknown");
  assert.equal(emptyRep.cacheHitRatePct, 0);

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "craft-audit-"));
  try {
    const file = path.join(tmp, "sess.jsonl");
    fs.writeFileSync(file, codexLines, "utf8");
    const fileRep = auditSessionFile(file);
    assert.equal(fileRep.host, "codex");

    const cliText = await runCraftUsage(["audit", file]);
    assert.equal(cliText.exitCode, 0);
    assert.match(cliText.output, /SESSION AUDIT \| host=codex/);

    const cliJson = await runCraftUsage(["audit", file, "--json"]);
    assert.equal(cliJson.exitCode, 0);
    assert.equal(JSON.parse(cliJson.output).host, "codex");

    const cliMissing = await runCraftUsage(["audit"]);
    assert.equal(cliMissing.exitCode, 2);
    assert.match(cliMissing.output, /session file not found/);

    const cliNoFile = await runCraftUsage(["audit", path.join(tmp, "nope.jsonl")]);
    assert.equal(cliNoFile.exitCode, 2);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('diagnoses repeated reads and results without storing tool text', () => {
  const content = [{ type: 'tool_use', name: 'Grep', input: { query: 'fixture-private' } },
    { type: 'tool_use', name: 'Read', input: { file_path: 'fixture-private' } },
    { type: 'tool_result', content: 'ERROR: ' + 'x'.repeat(2400) }];
  const sample = JSON.stringify({ message: { content } });
  const audit = auditSessionContent(sample + '\n' + sample);
  assert.equal(audit.repeatedReads, 1);
  assert.equal(audit.repeatedSearches, 1);
  assert.equal(audit.repeatedOutputs, 1);
  assert.equal(audit.failedOutputs, 2);
  assert.equal(audit.repeatedChars, 2407);
  assert.doesNotMatch(JSON.stringify(audit), /fixture-private/);
});
