import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { parseAntigravityLines, readAntigravityLogs, resolveAntigravityLogRoots } from "../antigravity-transcripts.ts";
import { parseClaudeLine, parseCodexLines } from "../transcripts.ts";
import { estimateCostUsd, loadPricingTable } from "../pricing.ts";
import { runCraftUsage } from "../cli.ts";
import { recordTrace } from "craft-common-base/trace";

test("Antigravity transcript parser attributes CLI & MCP buckets and deduplicates responses", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-12-18T00:00:00Z") });
  const roots = resolveAntigravityLogRoots({ ANTIGRAVITY_DATA_DIR: "/tmp/agy" });
  assert.deepEqual(roots, [path.join("/tmp/agy", "brain")]);
  assert.equal(resolveAntigravityLogRoots({}).length, 3);

  const lines = [
    "",
    "not-json",
    JSON.stringify({ id: "r1", timestamp: "2026-12-16T08:00:00Z", model: "gemini-4-neon", command: "craft-cb outline src/App.java", usage: { input_tokens: 1200, output_tokens: 300, cache_read_tokens: 800, cache_write_tokens: 0 } }),
    JSON.stringify({ id: "r1", timestamp: "2026-12-16T08:00:01Z", model: "gemini-4-neon", usage: { input_tokens: 1200, output_tokens: 300 } }),
    JSON.stringify({ id: "r2", timestamp: "2026-12-16T08:01:00Z", model: "gemini-4-carbon", command: "craft-verify --mode test", usageMetadata: { promptTokenCount: 500, candidatesTokenCount: 100, thoughtsTokenCount: 200 } }),
    // Real Antigravity PLANNER_RESPONSE format: top-level token fields + created_at + step_index
    JSON.stringify({ step_index: 3, type: "PLANNER_RESPONSE", created_at: "2026-12-17T04:00:00Z", model: "gemini-4-neon-xhigh", input_tokens: 19598, cache_read_tokens: 17382, output_tokens: 522, content: "run craft-ctx.mjs search spring" }),
    JSON.stringify({ type: "tool_result", timestamp: "2026-12-16T08:01:05Z", command: "craft-ctx search spring", output: "做法结论：拆 Bean" }),
    JSON.stringify({ type: "instruction", timestamp: "2026-12-16T08:00:00Z", path: "/repo/AGENTS.md", kind: "Project", chars: 900 }),
  ];

  const parsed = parseAntigravityLines(lines, "conv-a");
  assert.equal(parsed.usage.length, 3);
  assert.equal(parsed.usage[0]?.host, "antigravity");
  assert.equal(parsed.usage[0]?.plugin, "craft-codebase");
  assert.equal(parsed.usage[1]?.plugin, "craft-super-code");
  assert.equal(parsed.usage[1]?.usage.reasoning_tokens, 200);
  assert.equal(parsed.usage[2]?.id, "agy-conv-a-3");
  assert.equal(parsed.usage[2]?.at, "2026-12-17T04:00:00Z");
  assert.equal(parsed.usage[2]?.usage.input_tokens, 19598);
  assert.equal(parsed.usage[2]?.usage.cache_read_tokens, 17382);
  assert.equal(parsed.usage[2]?.plugin, "craft-context");
  assert.equal(parsed.contextCosts.length, 1);
  assert.equal(parsed.contextCosts[0]?.plugin, "craft-context");
  assert.equal(parsed.instructions.length, 1);

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "agy-usage-"));
  try {
    const brainDir = path.join(tmp, "brain");
    const logDir = path.join(brainDir, "conv-1", ".system_generated", "logs");
    fs.mkdirSync(logDir, { recursive: true });
    const file = path.join(logDir, "transcript.jsonl");
    fs.writeFileSync(file, `${lines.join("\n")}\n`, "utf8");
    fs.utimesSync(file, new Date(), new Date());
    const env = { ANTIGRAVITY_DATA_DIR: tmp, CRAFT_PRICING_FILE: path.join(tmp, "pricing.json") };
    fs.writeFileSync(env.CRAFT_PRICING_FILE, JSON.stringify({ "gemini-4-neon": { input: 1, output: 2 } }));
    const loaded = await readAntigravityLogs([brainDir, path.join(tmp, "missing")]);
    assert.equal(loaded.parsed.usage.length, 3);
    assert.equal(loaded.unavailable.length, 1);

    // CLI smoke for antigravity host with pricing estimate
    assert.equal((await runCraftUsage(["--help"])).exitCode, 0);
    assert.equal((await runCraftUsage(["--host", "bad"])).exitCode, 2);
    const cliRes = await runCraftUsage(["--days", "30", "--host", "antigravity", "--json"], env);
    assert.equal(cliRes.exitCode, 0);
    const parsedCli = JSON.parse(cliRes.output);
    assert.equal(parsedCli.host, "antigravity");
    assert.equal(parsedCli.antigravity.responses, 3);
    assert.ok(parsedCli.estimated_usd_total > 0);
    assert.ok(parsedCli.by_model.length >= 2);
    assert.equal(parsedCli.by_model.every((m: { host: string }) => m.host === "antigravity"), true);

    const cliText = await runCraftUsage(["--days", "30", "--host", "antigravity"], env);
    assert.equal(cliText.exitCode, 0);
    assert.equal(cliText.output.includes("undefined |"), false);
    assert.match(cliText.output, /antigravity \| gemini-4-neon/);
    assert.match(cliText.output, /cache_w=0/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('missing AGY transcripts stay empty and linked or non-directory log locations are not counted', async t => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-layout-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const root = path.join(tmp, 'brain');
  const target = path.join(tmp, 'outside');
  fs.mkdirSync(target);
  const raw = path.join(target, 'transcript.jsonl');
  fs.writeFileSync(raw, JSON.stringify({ type: 'PLANNER_RESPONSE', input_tokens: 234, step_index: 1 }));
  fs.mkdirSync(path.join(root, 'empty'), { recursive: true });
  fs.writeFileSync(path.join(root, 'index'), '');
  assert.deepEqual((await readAntigravityLogs([root])).unavailable, []);
  const generated = (id: string) => path.join(root, id, '.system_generated');
  fs.mkdirSync(path.join(root, 'bad'));
  fs.writeFileSync(generated('bad'), '');
  fs.mkdirSync(generated('linked'), { recursive: true });
  fs.symlinkSync(target, path.join(generated('linked'), 'logs'), 'junction');
  const logs = path.join(generated('aliased'), 'logs');
  fs.mkdirSync(logs, { recursive: true });
  fs.linkSync(raw, path.join(logs, 'transcript.jsonl'));
  const result = await readAntigravityLogs([root]);
  assert.equal(result.unavailable.length, 3);
  assert.deepEqual(result.parsed.usage, []);
});

test("Claude and Codex parsers attribute short CLI plugin calls and pricing/trace CLI work end-to-end", async () => {
  // Claude Bash tool_use invoking craft-cb.mjs + craft-verify.mjs
  const claudeLine = JSON.stringify({
    type: "assistant",
    timestamp: "2026-12-17T04:00:00Z",
    message: {
      id: "msg_1",
      model: "claude-sonnet-4-20250514",
      usage: { input_tokens: 2000, output_tokens: 400, cache_read_input_tokens: 1000 },
      content: [
        { type: "tool_use", id: "tu_1", name: "Bash", input: { command: "node bin/craft-cb.mjs impact createOrder && node bin/craft-verify.mjs" } },
      ],
    },
  });
  const clParsed = parseClaudeLine(claudeLine);
  assert.equal(clParsed?.kind, "usage");
  if (clParsed?.kind === "usage") {
    assert.deepEqual([...clParsed.block.craftBuckets].sort(), ["craft-codebase", "craft-super-code"]);
  }

  // Codex function_call invoking craft-ctx.mjs
  const codexLines = [
    JSON.stringify({ type: "turn_context", timestamp: "2026-12-17T04:00:00Z", payload: { turn_id: "t1", model: "gpt-5-codex" } }),
    JSON.stringify({ type: "response_item", timestamp: "2026-12-17T04:00:01Z", payload: { type: "function_call", name: "exec_command", arguments: "{\"cmd\":\"node bin/craft-ctx.mjs search spring\"}" } }),
    JSON.stringify({ type: "token_usage_record", timestamp: "2026-12-17T04:00:02Z", payload: { response_id: "resp_1", turn_id: "t1", model: "gpt-5-codex", usage: { input_tokens: 3000, output_tokens: 500, cached_input_tokens: 1500 } } }),
  ];
  const cxParsed = parseCodexLines(codexLines);
  assert.equal(cxParsed.usage.length, 1);
  assert.deepEqual(cxParsed.usage[0]?.craftBuckets, ["craft-context"]);

  // Pricing table: prefix match, custom override, and unpriced model
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "craft-usage-pricing-trace-"));
  try {
    const customPricing = path.join(tmp, "pricing.json");
    fs.writeFileSync(customPricing, JSON.stringify({ "custom-model": { input: 10, output: 20 } }), "utf8");
    const table = loadPricingTable({ CRAFT_PRICING_FILE: customPricing });
    assert.equal(estimateCostUsd("custom-model-v1", { input_tokens: 1_000_000, output_tokens: 500_000 }, table).usd, 20);
    assert.equal(estimateCostUsd("unknown-local-llm", { input_tokens: 1000 }, table).usd, null);

    // Unified trace report across all 4 plugins
    const traceDir = path.join(tmp, "traces");
    const now = new Date();
    recordTrace({ plugin: "craft-codebase", cmd: "impact", outcome: "ok", durationMs: 12, metrics: { output_lines: 10, truncated: true, escalated_gt5: true, lsp_fallback: true }, now }, { traceDir, env: {} });
    recordTrace({ plugin: "craft-super-code", cmd: "verify", outcome: "fail", durationMs: 120, metrics: { compression_pct: 85, breaker_tripped: true }, now }, { traceDir, env: {} });
    recordTrace({ plugin: "craft-context", cmd: "search", outcome: "ok", durationMs: 5, metrics: { hit_count: 2 }, now }, { traceDir, env: {} });
    recordTrace({ plugin: "craft-context", cmd: "feedback", outcome: "stale", durationMs: 3, metrics: { demoted_stale: 1 }, now }, { traceDir, env: {} });
    recordTrace({ plugin: "craft-datasec", cmd: "PreToolUse", outcome: "denied", durationMs: 4, metrics: { decision: "deny" }, now }, { traceDir, env: {} });

    const trJson = await runCraftUsage(["trace", "--days", "7", "--trace-dir", traceDir, "--root", tmp, "--json"]);
    assert.equal(trJson.exitCode, 0);
    const report = JSON.parse(trJson.output);
    assert.equal(report.total_events, 5);
    assert.equal(report.plugins.length, 4);

    const trText = await runCraftUsage(["trace", "--days", "7", "--trace-dir", traceDir, "--root", tmp]);
    assert.equal(trText.exitCode, 0);
    assert.match(trText.output, /craft-codebase \| calls=1/);
    assert.match(trText.output, /craft-super-code \| calls=1/);
    assert.match(trText.output, /craft-context \| calls=2/);
    assert.match(trText.output, /craft-datasec \| calls=1/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("usage rejects invalid periods and unknown trace plugins", async () => {
  for (const days of ["0", "NaN", "1.5", "999999999999"]) {
    assert.equal((await runCraftUsage(["--days", days])).exitCode, 2);
  }
  assert.equal((await runCraftUsage(["--days"])).exitCode, 2);
  assert.equal((await runCraftUsage(["trace", "--plugin", "typo"])).exitCode, 2);
  assert.equal((await runCraftUsage(["trace", "--plugin", "craft-super-code", "--trace-dir", "/nonexistent"])).exitCode, 0);
});
