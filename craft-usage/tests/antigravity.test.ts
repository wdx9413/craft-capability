import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { parseAntigravityLines, readAntigravityLogs, resolveAntigravityLogRoots } from "../antigravity-transcripts.ts";
import { runCraftUsage } from "../cli.ts";

test("Antigravity transcript parser attributes CLI & MCP buckets and deduplicates responses", async () => {
  const roots = resolveAntigravityLogRoots({ ANTIGRAVITY_DATA_DIR: "/tmp/agy" });
  assert.deepEqual(roots, ["/tmp/agy/brain"]);

  const lines = [
    "",
    "not-json",
    JSON.stringify({ id: "r1", timestamp: "2026-12-16T08:00:00Z", model: "gemini-4-neon", command: "craft-cb outline src/App.java", usage: { input_tokens: 1200, output_tokens: 300, cache_read_tokens: 800 } }),
    JSON.stringify({ id: "r1", timestamp: "2026-12-16T08:00:01Z", model: "gemini-4-neon", usage: { input_tokens: 1200, output_tokens: 300 } }),
    JSON.stringify({ id: "r2", timestamp: "2026-12-16T08:01:00Z", model: "gemini-4-carbon", command: "craft-verify --mode test", usageMetadata: { promptTokenCount: 500, candidatesTokenCount: 100, thoughtsTokenCount: 200 } }),
    JSON.stringify({ type: "tool_result", timestamp: "2026-12-16T08:01:05Z", command: "craft-ctx search spring", output: "做法结论：拆 Bean" }),
    JSON.stringify({ type: "instruction", timestamp: "2026-12-16T08:00:00Z", path: "/repo/AGENTS.md", kind: "Project", chars: 900 }),
  ];

  const parsed = parseAntigravityLines(lines);
  assert.equal(parsed.usage.length, 2);
  assert.equal(parsed.usage[0]?.host, "antigravity");
  assert.equal(parsed.usage[0]?.plugin, "craft-codebase");
  assert.equal(parsed.usage[1]?.plugin, "craft-super-code");
  assert.equal(parsed.usage[1]?.usage.reasoning_tokens, 200);
  assert.equal(parsed.contextCosts.length, 1);
  assert.equal(parsed.contextCosts[0]?.plugin, "craft-context");
  assert.equal(parsed.instructions.length, 1);

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "agy-usage-"));
  try {
    const logDir = path.join(tmp, "conv-1", ".system_generated", "logs");
    fs.mkdirSync(logDir, { recursive: true });
    fs.writeFileSync(path.join(logDir, "transcript.jsonl"), `${lines.join("\n")}\n`, "utf8");
    const loaded = await readAntigravityLogs([tmp, path.join(tmp, "missing")]);
    assert.equal(loaded.parsed.usage.length, 2);
    assert.equal(loaded.unavailable.length, 1);

    // CLI smoke for antigravity host
    assert.equal((await runCraftUsage(["--help"])).exitCode, 0);
    assert.equal((await runCraftUsage(["--host", "bad"])).exitCode, 2);
    const cliRes = await runCraftUsage(["--days", "30", "--host", "antigravity", "--json"], { ANTIGRAVITY_DATA_DIR: path.dirname(tmp) });
    assert.equal(cliRes.exitCode, 0);
    assert.equal(JSON.parse(cliRes.output).host, "antigravity");
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
