import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  buildAllResumeCommands,
  getHostAdapter,
  listHostAdapters,
  readTailJsonlUsage,
  registerHostAdapter,
  resolveHostAdapter,
  unregisterHostAdapter,
} from "./host-adapter.mjs";

test("tri-host adapters read context usage across Claude, Codex, and Antigravity transcripts", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "craft-host-adapter-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  // 1) Claude transcript with oversized trailing line (> 90KB) that used to break 64KB tail slice
  const claudeTp = path.join(dir, "claude.jsonl");
  const giantBlob = "x".repeat(90_000);
  fs.writeFileSync(
    claudeTp,
    [
      JSON.stringify({ type: "user", content: "start" }),
      JSON.stringify({
        type: "assistant",
        message: {
          role: "assistant",
          content: giantBlob,
          usage: { input_tokens: 1000, cache_creation_input_tokens: 4000, cache_read_input_tokens: 155000 },
        },
      }),
    ].join("\n") + "\n",
  );
  const claude = getHostAdapter("claude");
  const claudeReading = claude.readContextUsage({
    transcript_path: claudeTp,
    context_window: { context_window_size: 200_000 },
  }, {});
  assert.equal(claudeReading.tokens, 160_000);
  assert.equal(claudeReading.pct, 80);
  assert.equal(claudeReading.source, "claude_transcript");

  // 2) Codex rollout transcript discovered via CODEX_HOME + session_id
  const codexHome = path.join(dir, "codex-home");
  const codexDay = path.join(codexHome, "sessions", "2026", "12", "29");
  fs.mkdirSync(codexDay, { recursive: true });
  const codexTp = path.join(codexDay, "rollout-2026-12-29-sess-codex-1.jsonl");
  fs.writeFileSync(
    codexTp,
    JSON.stringify({
      type: "event_msg",
      payload: {
        type: "token_count",
        info: {
          model_context_window: 200_000,
          last_token_usage: { input_tokens: 170_000, cached_input_tokens: 120_000, output_tokens: 1000 },
        },
      },
    }) + "\n",
  );
  const codex = resolveHostAdapter({ session_id: "sess-codex-1" }, { host: "codex", env: { CODEX_HOME: codexHome } });
  const codexReading = codex.readContextUsage({ session_id: "sess-codex-1" }, { CODEX_HOME: codexHome });
  assert.equal(codexReading.tokens, 170_000);
  assert.equal(codexReading.pct, 85);
  assert.equal(codexReading.source, "codex_transcript");

  // 3) Antigravity transcript discovered via ANTIGRAVITY_DATA_DIR + conversationId
  const agData = path.join(dir, "ag-data");
  const agLogs = path.join(agData, "brain", "conv-ag-1", ".system_generated", "logs");
  fs.mkdirSync(agLogs, { recursive: true });
  fs.writeFileSync(
    path.join(agLogs, "transcript.jsonl"),
    JSON.stringify({
      created_at: "2026-12-29T00:00:00Z",
      input_tokens: 200_000,
      cache_read_tokens: 600_000,
      cache_write_tokens: 0,
      context_window_size: 1_000_000,
    }) + "\n",
  );
  const ag = resolveHostAdapter({ conversationId: "conv-ag-1", hookEventName: "PreInvocation" }, { env: { ANTIGRAVITY_DATA_DIR: agData } });
  assert.equal(ag.id, "antigravity");
  const agReading = ag.readContextUsage({ conversationId: "conv-ag-1" }, { ANTIGRAVITY_DATA_DIR: agData });
  assert.equal(agReading.tokens, 800_000);
  assert.equal(agReading.pct, 80);
  assert.equal(agReading.source, "antigravity_transcript");
});

test("pluggable future host adapter registers cleanly without modifying core code", (t) => {
  t.after(() => unregisterHostAdapter("cursor"));
  registerHostAdapter({
    id: "cursor",
    detect: (_input, env) => Boolean(env?.CURSOR_AGENT_SESSION),
    sessionId: (input, env) => input?.session_id || env?.CURSOR_AGENT_SESSION || "",
    rolloverAction: () => "/cursor-rollover",
    buildResumeCommand: (prompt) => `cursor-agent '${prompt}'`,
    readContextUsage: () => ({ pct: 92, tokens: 92_000, capacity: 100_000, source: "cursor_api", diagnostic: null }),
  });
  const resolved = resolveHostAdapter({}, { env: { CURSOR_AGENT_SESSION: "cur-1" } });
  assert.equal(resolved.id, "cursor");
  assert.equal(resolved.readContextUsage({}, {}).pct, 92);
  assert.ok(listHostAdapters().some((a) => a.id === "cursor"));
  const cmds = buildAllResumeCommands("continue task");
  assert.match(cmds.cursor, /^cursor-agent /);
  assert.match(cmds.claude, /^claude /);
  assert.match(cmds.codex, /^codex /);
  assert.match(cmds.antigravity, /^agy /);
});

test("readTailJsonlUsage reports diagnostic instead of crashing when a single line exceeds max window", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "craft-tail-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, "huge.jsonl");
  fs.writeFileSync(file, JSON.stringify({ data: "a".repeat(20_000) }));
  const res = readTailJsonlUsage(file, () => null, { initialBytes: 1024, maxBytes: 4096 });
  assert.equal(res.tokens, null);
  assert.equal(res.error, "line_exceeds_window");
});
