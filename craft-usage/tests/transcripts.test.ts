import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile, link, rm, chmod } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import {
  isCraftCodebaseServer,
  isCraftContextServer,
  normalizeModel,
  taskMetadata,
  detectCraftCliBuckets,
  parseClaudeLine,  parseClaudeLines,
  parseCodexLines,
  readHostLogs,
  resolveHostLogRoots,
} from "../transcripts.ts";
import {
  claudeAssistantLine,
  claudeHookContextLine,
  claudeInstructionsLine,
  claudeToolResultLine,
} from "./helpers.ts";
import {
  codexDeveloperMessage,
  codexFunctionCall,
  codexMcpToolCall,
  codexSessionMeta,
  codexTokenUsageRecord,
  codexTurnContext,
  codexUserMessage,
} from "./codex-fixtures.ts";

const tempDirs: string[] = [];
after(async () => {
  for (const dir of tempDirs) await rm(dir, { recursive: true, force: true });
});

async function tempRoot(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "craft-usage-test-"));
  tempDirs.push(dir);
  return dir;
}

/** Codex MCP server completion for a craft-codebase call (inline: fixture file is out of scope). */
function codexCodebaseMcpToolCall(timestamp: string, turnId: string, callId: string, resultText: string, server = "craft-codebase"): string {
  return JSON.stringify({
    timestamp,
    type: "event_msg",
    payload: {
      type: "item_completed",
      turn_id: turnId,
      item: {
        type: "McpToolCall",
        id: callId,
        server,
        tool: "craft_codebase_symbol_find",
        status: "completed",
        result: { content: [{ type: "text", text: resultText }] },
      },
    },
  });
}

/** Claude assistant line with a craft-codebase MCP tool_use block. */
function claudeCodebaseAssistantLine(requestRef: string, timestamp: string, toolUseId: string, model = "group/free[1m]"): string {
  return JSON.stringify({
    type: "assistant",
    requestRef,
    uuid: `uuid-${requestRef}`,
    timestamp,
    sessionId: "sess-1",
    message: {
      id: `msg_${requestRef}`,
      model,
      role: "assistant",
      content: [{ type: "tool_use", id: toolUseId, name: "mcp__plugin_craft-codebase_craft-codebase__craft_codebase_symbol_find", input: {} }],
      usage: { input_tokens: 100, output_tokens: 10, cache_read_input_tokens: 500, cache_creation_input_tokens: 5, output_tokens_details: { thinking_tokens: 4 } },
    },
  });
}

test("resolveHostLogRoots honours host env overrides", () => {
  const roots = resolveHostLogRoots({ CLAUDE_CONFIG_DIR: "C:/claude", CODEX_HOME: "C:/codex" });
  assert.deepEqual(roots, { claude: [join("C:/claude", "projects")], codex: [join("C:/codex", "sessions")] });
});

test("resolveHostLogRoots falls back to home directories", () => {
  const roots = resolveHostLogRoots({});
  assert.equal(roots.claude.length, 1);
  assert.ok(roots.claude[0].endsWith(join(".claude", "projects")));
  assert.ok(roots.codex[0].endsWith(join(".codex", "sessions")));
});

test("normalizeModel removes bracket tags without truncating model variants", () => {
  assert.equal(normalizeModel("group/free[1m]"), "group/free");
  assert.equal(normalizeModel("gpt-5[1m].1-codex-mini"), "gpt-5.1-codex-mini");
  assert.equal(normalizeModel("group/free"), "group/free");
  assert.equal(normalizeModel("openai/gpt-6-astra"), "openai/gpt-6-astra");
});

test("isCraftContextServer accepts plugin-prefixed and bare names", () => {
  assert.equal(isCraftContextServer("craft-context"), true);
  assert.equal(isCraftContextServer("plugin:craft-context:craft-context"), true);
  assert.equal(isCraftContextServer("anysearch"), false);
});

test("isCraftCodebaseServer recognizes bare and plugin-prefixed craft-codebase names only", () => {
  assert.equal(isCraftCodebaseServer("craft-codebase"), true);
  assert.equal(isCraftCodebaseServer("plugin:craft-codebase:craft-codebase"), true);
  assert.equal(isCraftCodebaseServer("craft-context"), false);
  assert.equal(isCraftCodebaseServer("plugin:craft-context:craft-context"), false);
  assert.equal(isCraftCodebaseServer("anysearch"), false);
});


test("taskMetadata only accepts explicit host task ids", () => {
  assert.deepEqual(taskMetadata({}), {});
  assert.deepEqual(taskMetadata({ task_id: "t" }), { attribution: { task: "t", stage: "unknown", agent: "unknown" } });
  assert.deepEqual(taskMetadata({ craft_task_id: "t", stage: "dev", agent_id: "a" }), {
    attribution: { task: "t", stage: "dev", agent: "a" },
  });
});

test("detectCraftCliBuckets recognizes all three craft CLI families", () => {
  assert.deepEqual(detectCraftCliBuckets("node craft-cb.mjs impact"), ["craft-codebase"]);
  assert.deepEqual(detectCraftCliBuckets("node craft-verify.mjs"), ["craft-super-code"]);
  assert.deepEqual(detectCraftCliBuckets("node craft-ctx.mjs search"), ["craft-context"]);
  assert.deepEqual(detectCraftCliBuckets("echo plain"), []);
});

test("parseClaudeLine attributes craft-super-code skills and subagents", () => {
  for (const fields of [
    { attributionPlugin: "craft-super-code" },
    { attributionSkill: "craft-super-code:sc-review" },
    { attributionSkill: "craft-super-code" },
  ]) {
    const event = parseClaudeLine(claudeAssistantLine({ requestRef: "req-sc", timestamp: "2026-12-06T10:00:00.000Z", ...fields }));
    assert.equal(event?.kind, "usage");
    if (event?.kind !== "usage") return;
    assert.ok(event.block.craftBuckets.includes("craft-super-code"), JSON.stringify(fields));
  }
});

test("parseClaudeLine detects craft CLI buckets inside Bash tool_use input", () => {
  const line = JSON.stringify({
    type: "assistant",
    timestamp: "2026-12-06T10:00:00Z",
    requestRef: "r-cli",
    message: {
      id: "m-cli",
      model: "group/free",
      usage: { input_tokens: 10 },
      content: [{
        type: "tool_use",
        id: "tu-cli",
        name: "Bash",
        input: { command: "node craft-cb.mjs impact && node craft-verify.mjs && node craft-ctx.mjs search" },
      }],
    },
  });
  const event = parseClaudeLine(line);
  assert.equal(event?.kind, "usage");
  if (event?.kind !== "usage") return;
  assert.deepEqual([...event.block.craftBuckets].sort(), ["craft-codebase", "craft-context", "craft-super-code"]);
  assert.deepEqual(event.block.craftToolCallIds, ["tu-cli"]);
  assert.deepEqual(event.block.craftCodebaseToolCallIds, ["tu-cli"]);
});

test("parseCodexLines falls back to event_msg token_count snapshots", () => {
  const lines = [
    '{"type":"event_msg","timestamp":"2026-12-06T09:00:00Z","payload":{"type":"token_count","turn_id":"t1","info":{"last_token_usage":{"input_tokens":10,"output_tokens":2},"total_token_usage":{"input_tokens":10,"output_tokens":2}}}}',
    '{"type":"event_msg","timestamp":"2026-12-06T09:00:01Z","payload":{"type":"token_count","turn_id":"t1","info":{"last_token_usage":{"input_tokens":20,"output_tokens":4},"total_token_usage":{"input_tokens":10,"output_tokens":2}}}}',
    '{"type":"event_msg","timestamp":"2026-12-06T09:00:02Z","payload":{"type":"token_count","turn_id":"t2","info":{"last_token_usage":{"input_tokens":30,"output_tokens":6}}}}',
    '{"type":"event_msg","timestamp":"2026-12-06T09:00:03Z","payload":{"type":"token_count","turn_id":"t2","info":{"last_token_usage":{"input_tokens":40,"output_tokens":8}}}}',
    // Missing timestamp or last_token_usage skips the snapshot.
    '{"type":"event_msg","payload":{"type":"token_count","turn_id":"t2","info":{"last_token_usage":{"input_tokens":1}}}}',
    '{"type":"event_msg","timestamp":"2026-12-06T09:00:04Z","payload":{"type":"token_count","turn_id":"t2","info":{}}}',
    // turn_id missing -> currentTurn (empty -> "turn" fallback for id) and model provided vs omitted.
    '{"type":"event_msg","timestamp":"2026-12-06T08:59:59Z","payload":{"type":"token_count","info":{"last_token_usage":{"input_tokens":5}}}}',
    '{"type":"turn_context","timestamp":"2026-12-06T09:00:05Z","payload":{"turn_id":"turn-current"}}',
    '{"type":"event_msg","timestamp":"2026-12-06T09:00:06Z","payload":{"type":"token_count","model":"gpt-5","info":{"last_token_usage":{"input_tokens":50}}}}',
    '{"type":"event_msg","timestamp":"2026-12-06T09:00:07Z","payload":{"type":"token_count","turn_id":"","info":{"last_token_usage":{"input_tokens":60}}}}',
  ];
  const parsed = parseCodexLines(lines);
  assert.deepEqual(parsed.usage.map((b) => b.usage.input_tokens), [10, 30, 40, 5, 50, 60]);
  assert.ok(parsed.usage[3]?.id.startsWith("codex-tc-turn-"));
  assert.equal(parsed.usage[4]?.model, "gpt-5");
  assert.equal(parsed.usage[4]?.turnId, "turn-current");
  assert.equal(parsed.usage[5]?.model, "(unknown)");
  assert.ok(parsed.usage[5]?.id.startsWith("codex-tc-"));
});

test("parseCodexLines detects CLI craft tools from non-string arguments and object payloads", () => {
  const parsed = parseCodexLines([
    codexTurnContext("2026-12-06T09:00:00Z", "turn-cli2", "group/free"),
    '{"type":"response_item","timestamp":"2026-12-06T09:00:01Z","payload":{"type":"function_call","name":"exec_command","arguments":{"command":"node craft-ctx.mjs search"},"internal_chat_message_metadata_passthrough":{"turn_id":"turn-cli2"}}}',
    '{"type":"response_item","timestamp":"2026-12-06T09:00:02Z","payload":{"type":"custom_tool_call","name":"run","input":"node craft-cb.mjs impact","internal_chat_message_metadata_passthrough":{"turn_id":"turn-cli2"}}}',
    '{"type":"response_item","timestamp":"2026-12-06T09:00:03Z","payload":{"type":"function_call","name":"run","arguments":null,"internal_chat_message_metadata_passthrough":{"turn_id":"turn-other"}}}',
    codexTokenUsageRecord("2026-12-06T09:00:04Z", { responseId: "resp-cli2", turnId: "turn-cli2" }),
  ]);
  assert.deepEqual([...(parsed.usage[0]?.craftBuckets ?? [])].sort(), ["craft-codebase", "craft-context"]);
});

test("parseCodexLines super-code CLI function calls use input strings and attribute responses", () => {
  const lines = [
    codexTurnContext("2026-12-06T09:00:00Z", "turn-cli", "group/free"),
    '{"type":"response_item","timestamp":"2026-12-06T09:00:01Z","payload":{"type":"function_call","name":"exec_command","input":"node craft-verify.mjs","internal_chat_message_metadata_passthrough":{"turn_id":"turn-cli"}}}',
    codexTokenUsageRecord("2026-12-06T09:00:02Z", { responseId: "resp-cli", turnId: "turn-cli", usage: { input_tokens: 12 } }),
  ];
  const parsed = parseCodexLines(lines);
  assert.deepEqual(parsed.usage[0]?.craftBuckets, ["craft-super-code"]);
});

test("readHostLogs prunes files older than the range lower bound", async () => {
  const root = await tempRoot();
  const oldFile = join(root, "old.jsonl");
  await writeFile(oldFile, claudeAssistantLine({ requestRef: "old", timestamp: "2020-01-01T00:00:00Z" }));
  const logs = await readHostLogs({ claude: [root], codex: [] }, { from: "2099-01-01T00:00:00Z" });
  assert.deepEqual(logs.claude.usage, []);
  assert.deepEqual(logs.unavailable, []);
});

test("parseClaudeLine reads usage, attribution and craft tool_use ids", () => {
  const event = parseClaudeLine(
    claudeAssistantLine({
      requestRef: "req-1",
      timestamp: "2026-12-06T10:00:00.000Z",
      attributionPlugin: "craft-context",
      attributionMcpServer: "plugin:craft-context:craft-context",
      toolUseId: "tool-1",
    }),
  );
  assert.equal(event?.kind, "usage");
  if (event?.kind !== "usage") return;
  assert.equal(event.block.id, "req-1");
  assert.equal(event.block.model, "group/free");
  assert.equal(event.block.plugin, "craft-context");
  assert.deepEqual(event.block.craftToolCallIds, ["tool-1"]);
  assert.deepEqual(event.block.usage, {
    input_tokens: 100,
    output_tokens: 10,
    cache_read_tokens: 500,
    cache_write_tokens: 5,
    reasoning_tokens: 4,
  });
});

test("parseClaudeLine skips synthetic, missing-usage, missing-id and malformed lines", () => {
  assert.equal(parseClaudeLine("not json"), undefined);
  assert.equal(parseClaudeLine(""), undefined);
  assert.equal(parseClaudeLine("[]"), undefined);
  assert.equal(
    parseClaudeLine(claudeAssistantLine({ requestRef: "r", timestamp: "2026-12-06T10:00:00Z", model: "<synthetic>" })),
    undefined,
  );
  const noUsage = JSON.parse(claudeAssistantLine({ requestRef: "r", timestamp: "2026-12-06T10:00:00Z" }));
  delete noUsage.message.usage;
  assert.equal(parseClaudeLine(JSON.stringify(noUsage)), undefined);
  const noId = JSON.parse(claudeAssistantLine({ requestRef: "r", timestamp: "2026-12-06T10:00:00Z" }));
  delete noId.requestRef;
  delete noId.uuid;
  delete noId.message.id;
  assert.equal(parseClaudeLine(JSON.stringify(noId)), undefined);
});

test("parseClaudeLine falls back from requestRef to message.id to uuid", () => {
  const base = JSON.parse(claudeAssistantLine({ requestRef: "req", timestamp: "2026-12-06T10:00:00Z" }));
  delete base.requestRef;
  const byMessage = parseClaudeLine(JSON.stringify(base));
  assert.equal(byMessage?.kind === "usage" ? byMessage.block.id : undefined, "msg_req");
  delete base.message.id;
  const byUuid = parseClaudeLine(JSON.stringify(base));
  assert.equal(byUuid?.kind === "usage" ? byUuid.block.id : undefined, "uuid-req");
});

test("parseClaudeLine reports craft-context hook context with its char count", () => {
  const event = parseClaudeLine(
    claudeHookContextLine("2026-12-06T10:01:00Z", "craft-context", '{"source":"craft-context","receipt_id":"context_resolution_x"}'),
  );
  assert.equal(event?.kind, "context");
  if (event?.kind !== "context") return;
  assert.equal(event.event.kind, "injection");
  assert.equal(event.event.host, "claude");
  assert.ok(event.event.chars > 0);
});

test("parseClaudeLine ignores hook context from other sources and empty attachments", () => {
  assert.equal(parseClaudeLine(claudeHookContextLine("2026-12-06T10:01:00Z", "other", '{"source":"other"}')), undefined);
  assert.equal(parseClaudeLine(JSON.stringify({ type: "attachment", timestamp: "x", attachment: { type: "other" } })), undefined);
  assert.equal(parseClaudeLine(JSON.stringify({ type: "attachment" })), undefined);
});

test("parseClaudeLine expands multi-file instruction attachments", () => {
  const line = claudeInstructionsLine("2026-12-06T10:02:00Z", [
    { path: "D:/AGENTS.md", type: "Project", content: "x".repeat(200) },
    { path: "C:/MEMORY.md", type: "AutoMem", content: "y".repeat(100) },
  ]);
  const parsed = parseClaudeLines([line]);
  assert.equal(parsed.instructions.length, 2);
  assert.equal(parsed.instructions[0].path, "D:/AGENTS.md");
  assert.equal(parsed.instructions[0].chars, 200);
  assert.equal(parsed.instructions[1].kind, "AutoMem");
});

test("parseClaudeLines skips malformed instruction files", () => {
  const line = JSON.stringify({
    type: "attachment",
    timestamp: "2026-12-06T10:02:00Z",
    attachment: { type: "instructions", files: [{ type: "Project" }, null, { path: "A", type: "Project" }] },
  });
  const parsed = parseClaudeLines([line]);
  assert.deepEqual(parsed.instructions, [{ host: "claude", at: "2026-12-06T10:02:00Z", path: "A", kind: "Project", chars: 0 }]);
});

test("parseClaudeLine emits tool results for later craft-id joining", () => {
  const event = parseClaudeLine(
    claudeToolResultLine("2026-12-06T10:03:00Z", "tool-1", "a".repeat(250), "plugin:craft-context:craft-context"),
  );
  assert.equal(event?.kind, "tool_results");
  if (event?.kind !== "tool_results") return;
  assert.deepEqual(event.results, [{ toolUseId: "tool-1", at: "2026-12-06T10:03:00Z", chars: 250 }]);
});

test("readHostLogs joins only craft MCP tool results into the tool-result signal", async () => {
  const root = await tempRoot();
  await writeFile(
    join(root, "s.jsonl"),
    [
      claudeAssistantLine({
        requestRef: "r1",
        timestamp: "2026-12-06T10:00:00Z",
        attributionMcpServer: "plugin:craft-context:craft-context",
        toolUseId: "craft-call",
      }),
      claudeAssistantLine({ requestRef: "r2", timestamp: "2026-12-06T10:00:30Z" }),
      claudeToolResultLine("2026-12-06T10:01:00Z", "craft-call", "a".repeat(111), "plugin:craft-context:craft-context"),
      claudeToolResultLine("2026-12-06T10:02:00Z", "bash-call", "b".repeat(999), "anysearch"),
    ].join("\n"),
  );
  const logs = await readHostLogs({ claude: [root], codex: [] });
  const toolResults = logs.claude.contextCosts.filter((event) => event.kind === "tool_result");
  assert.deepEqual(toolResults, [{ host: "claude", at: "2026-12-06T10:01:00Z", kind: "tool_result", chars: 111 }]);
});

test("readHostLogs filters range-excluded tool results before craft-id joining", async () => {
  const root = await tempRoot();
  await writeFile(
    join(root, "s.jsonl"),
    [
      claudeCodebaseAssistantLine("cb-req", "2026-12-06T10:00:00Z", "cb-call"),
      claudeToolResultLine("2026-12-05T10:00:00Z", "cb-call", "a".repeat(111), "craft-codebase"),
      claudeToolResultLine("2026-12-06T10:01:00Z", "cb-call", "b".repeat(222), "craft-codebase"),
    ].join("\n"),
  );
  const logs = await readHostLogs({ claude: [root], codex: [] }, { from: "2026-12-06T00:00:00Z" });
  assert.deepEqual(logs.claude.contextCosts, [
    { host: "claude", at: "2026-12-06T10:01:00Z", kind: "tool_result", chars: 222, plugin: "craft-codebase" },
  ]);
});

test("parseClaudeLine skips non-tool_use content blocks and unnamed tools", () => {
  const line = JSON.stringify({
    type: "assistant",
    requestRef: "r",
    timestamp: "2026-12-06T10:00:00Z",
    message: {
      id: "m",
      model: "group/free",
      usage: { input_tokens: 1 },
      content: [
        { type: "text", text: "hello" },
        { type: "tool_use" },
        { type: "tool_use", id: "c1" },
        { type: "tool_use", id: "c2", name: "mcp__plugin_craft-context_craft-context__craft_context_open" },
      ],
    },
  });
  const event = parseClaudeLine(line);
  assert.equal(event?.kind, "usage");
  if (event?.kind !== "usage") return;
  assert.deepEqual(event.block.craftToolCallIds, ["c2"]);
});

test("parseClaudeLine returns undefined for user content with no tool_result", () => {
  assert.equal(
    parseClaudeLine(
      JSON.stringify({
        type: "user",
        timestamp: "2026-12-06T10:00:00Z",
        message: { role: "user", content: [{ type: "text", text: "hi" }, { type: "tool_result" }] },
      }),
    ),
    undefined,
  );
});

test("parseCodexLines resolves model from turn_context and carries craft signals", () => {
  const lines = [
    codexSessionMeta("2026-12-06T09:00:00Z", "base instructions"),
    codexTurnContext("2026-12-06T09:00:01Z", "turn-1", "group/free[1m]"),
    codexUserMessage("2026-12-06T09:00:02Z", "# AGENTS.md instructions for D:\\proj\n\n<INSTRUCTIONS>hi</INSTRUCTIONS>"),
    codexMcpToolCall("2026-12-06T09:00:03Z", "turn-1", "call-1", "r".repeat(400)),
    codexTokenUsageRecord("2026-12-06T09:00:04Z", { responseId: "resp-1", turnId: "turn-1" }),
  ];
  const parsed = parseCodexLines(lines);
  assert.equal(parsed.usage.length, 1);
  assert.equal(parsed.usage[0].model, "group/free");
  assert.equal(parsed.usage[0].craftTurn, true);
  const kinds = parsed.instructions.map((i) => i.kind);
  assert.ok(kinds.includes("System"));
  assert.ok(kinds.includes("Project"));
  assert.ok(kinds.includes("ToolResult"));
});

test("parseCodexLines attributes craft_codebase function calls to codebase turns only", () => {
  const lines = [
    codexTurnContext("2026-12-06T09:00:00Z", "turn-codebase", "group/free"),
    // A response before the call still inherits codebase attribution (turn-level approximation).
    codexTokenUsageRecord("2026-12-06T09:00:01Z", { responseId: "resp-before", turnId: "turn-codebase", usage: { input_tokens: 10 } }),
    codexFunctionCall("2026-12-06T09:00:02Z", "craft_codebase_symbol_find", "call-codebase", "turn-codebase"),
    codexTokenUsageRecord("2026-12-06T09:00:03Z", { responseId: "resp-after", turnId: "turn-codebase", usage: { input_tokens: 20 } }),
    codexTurnContext("2026-12-06T09:05:00Z", "turn-plain", "group/free"),
    codexTokenUsageRecord("2026-12-06T09:05:01Z", { responseId: "resp-plain", turnId: "turn-plain", usage: { input_tokens: 5 } }),
  ];
  const parsed = parseCodexLines(lines);
  const byId = new Map(parsed.usage.map((block) => [block.id, block]));
  assert.equal(byId.get("resp-before")?.craftCodebaseTurn, true);
  assert.equal(byId.get("resp-after")?.craftCodebaseTurn, true);
  assert.equal(byId.get("resp-plain")?.craftCodebaseTurn, false);
});

test("parseCodexLines recognizes craft-codebase MCP servers in both name forms", () => {
  const parsed = parseCodexLines([
    codexCodebaseMcpToolCall("2026-12-06T09:00:00Z", "turn-bare", "call-bare", "bare result", "craft-codebase"),
    codexTokenUsageRecord("2026-12-06T09:00:01Z", { responseId: "resp-bare", turnId: "turn-bare", usage: { input_tokens: 10 } }),
    codexCodebaseMcpToolCall("2026-12-06T09:10:00Z", "turn-plugin", "call-plugin", "plugin result", "plugin:craft-codebase:craft-codebase"),
    codexTokenUsageRecord("2026-12-06T09:10:01Z", { responseId: "resp-plugin", turnId: "turn-plugin", usage: { input_tokens: 20 } }),
    codexMcpToolCall("2026-12-06T09:20:00Z", "turn-context", "call-context", "context result"),
    codexTokenUsageRecord("2026-12-06T09:20:01Z", { responseId: "resp-context", turnId: "turn-context", usage: { input_tokens: 5 } }),
  ]);
  const byId = new Map(parsed.usage.map((block) => [block.id, block]));
  assert.equal(byId.get("resp-bare")?.craftCodebaseTurn, true);
  assert.equal(byId.get("resp-plugin")?.craftCodebaseTurn, true);
  // craft-context MCP calls must not leak into the codebase bucket.
  assert.equal(byId.get("resp-context")?.craftTurn, true);
  assert.equal(byId.get("resp-context")?.craftCodebaseTurn, false);
  const toolResults = parsed.instructions.filter((i) => i.kind === "ToolResult");
  assert.equal(toolResults.length, 3);
  assert.deepEqual(toolResults.map((i) => i.path), [
    "(craft-codebase tool_result)",
    "(craft-codebase tool_result)",
    "(craft-context tool_result)",
  ]);
  assert.deepEqual(toolResults.slice(0, 2).map((i) => i.chars), ["bare result".length, "plugin result".length]);
});

test("parseCodexLines exposes per-bucket craftBuckets on each response", () => {
  const parsed = parseCodexLines([
    codexTurnContext("2026-12-06T09:00:00Z", "turn-context", "group/free"),
    codexFunctionCall("2026-12-06T09:00:01Z", "craft_context_open", "call-context", "turn-context"),
    codexTokenUsageRecord("2026-12-06T09:00:02Z", { responseId: "resp-context", turnId: "turn-context", usage: { input_tokens: 1 } }),
    codexTurnContext("2026-12-06T09:05:00Z", "turn-codebase", "group/free"),
    codexFunctionCall("2026-12-06T09:05:01Z", "craft_codebase_symbol_find", "call-codebase", "turn-codebase"),
    codexTokenUsageRecord("2026-12-06T09:05:02Z", { responseId: "resp-codebase", turnId: "turn-codebase", usage: { input_tokens: 2 } }),
    codexTurnContext("2026-12-06T09:10:00Z", "turn-both", "group/free"),
    codexFunctionCall("2026-12-06T09:10:01Z", "craft_context_open", "call-both-context", "turn-both"),
    codexFunctionCall("2026-12-06T09:10:02Z", "craft_codebase_symbol_find", "call-both-codebase", "turn-both"),
    codexTokenUsageRecord("2026-12-06T09:10:03Z", { responseId: "resp-both", turnId: "turn-both", usage: { input_tokens: 3 } }),
    codexTurnContext("2026-12-06T09:15:00Z", "turn-plain", "group/free"),
    codexTokenUsageRecord("2026-12-06T09:15:01Z", { responseId: "resp-plain", turnId: "turn-plain", usage: { input_tokens: 4 } }),
  ]);
  const byId = new Map(parsed.usage.map((block) => [block.id, block]));
  assert.deepEqual(byId.get("resp-context")?.craftBuckets, ["craft-context"]);
  assert.deepEqual(byId.get("resp-codebase")?.craftBuckets, ["craft-codebase"]);
  assert.deepEqual(byId.get("resp-both")?.craftBuckets, ["craft-context", "craft-codebase"]);
  assert.deepEqual(byId.get("resp-plain")?.craftBuckets, []);
});

test("parseCodexLines can attribute one response to both craft buckets", () => {
  const parsed = parseCodexLines([
    codexTurnContext("2026-12-06T09:00:00Z", "turn-both", "group/free"),
    codexTokenUsageRecord("2026-12-06T09:00:01Z", { responseId: "resp-both", turnId: "turn-both", usage: { input_tokens: 42 } }),
    codexFunctionCall("2026-12-06T09:00:02Z", "craft_context_open", "call-context", "turn-both"),
    codexFunctionCall("2026-12-06T09:00:03Z", "craft_codebase_symbol_find", "call-codebase", "turn-both"),
  ]);
  const block = parsed.usage[0];
  assert.equal(block.craftTurn, true);
  assert.equal(block.craftCodebaseTurn, true);
  assert.deepEqual(block.craftBuckets, ["craft-context", "craft-codebase"]);
});

test("parseClaudeLine records craft-codebase tool_use ids separately from craft-context", () => {
  const codebaseEvent = parseClaudeLine(claudeCodebaseAssistantLine("cb-1", "2026-12-06T10:00:00Z", "cb-call"));
  assert.equal(codebaseEvent?.kind, "usage");
  if (codebaseEvent?.kind !== "usage") return;
  assert.deepEqual(codebaseEvent.block.craftCodebaseToolCallIds, ["cb-call"]);
  assert.deepEqual(codebaseEvent.block.craftToolCallIds, []);
  assert.deepEqual(codebaseEvent.block.craftBuckets, ["craft-codebase"]);

  const contextEvent = parseClaudeLine(
    claudeAssistantLine({ requestRef: "ctx-1", timestamp: "2026-12-06T10:01:00Z", toolUseId: "ctx-call" }),
  );
  assert.equal(contextEvent?.kind, "usage");
  if (contextEvent?.kind !== "usage") return;
  assert.deepEqual(contextEvent.block.craftToolCallIds, ["ctx-call"]);
  assert.deepEqual(contextEvent.block.craftCodebaseToolCallIds, []);
  assert.deepEqual(contextEvent.block.craftBuckets, ["craft-context"]);
});

test("readHostLogs joins craft-codebase tool results into codebase-attributed cost events", async () => {
  const root = await tempRoot();
  await writeFile(
    join(root, "s.jsonl"),
    [
      claudeCodebaseAssistantLine("cb-req", "2026-12-06T10:00:00Z", "cb-call"),
      claudeAssistantLine({ requestRef: "ctx-req", timestamp: "2026-12-06T10:00:30Z", toolUseId: "ctx-call" }),
      claudeToolResultLine("2026-12-06T10:01:00Z", "cb-call", "a".repeat(111), "plugin:craft-codebase:craft-codebase"),
      claudeToolResultLine("2026-12-06T10:02:00Z", "ctx-call", "b".repeat(222), "plugin:craft-context:craft-context"),
      claudeToolResultLine("2026-12-06T10:03:00Z", "bash-call", "c".repeat(999), "anysearch"),
    ].join("\n"),
  );
  const logs = await readHostLogs({ claude: [root], codex: [] });
  const codebase = logs.claude.contextCosts.filter((event) => event.plugin === "craft-codebase");
  const context = logs.claude.contextCosts.filter((event) => event.plugin === undefined);
  assert.deepEqual(codebase, [{ host: "claude", at: "2026-12-06T10:01:00Z", kind: "tool_result", chars: 111, plugin: "craft-codebase" }]);
  // Existing craft-context events keep their exact shape (backward compatible).
  assert.deepEqual(context, [{ host: "claude", at: "2026-12-06T10:02:00Z", kind: "tool_result", chars: 222 }]);
});

test("parseCodexLines attributes craft calls only to their own turn", () => {
  const lines = [
    codexTurnContext("2026-12-06T09:00:00Z", "turn-1", "group/free"),
    codexFunctionCall("2026-12-06T09:00:01Z", "craft_context_open", "call-a", "turn-1"),
    codexTokenUsageRecord("2026-12-06T09:00:02Z", { responseId: "resp-1", turnId: "turn-1" }),
    codexTurnContext("2026-12-06T09:05:00Z", "turn-2", "group/free"),
    codexTokenUsageRecord("2026-12-06T09:05:01Z", { responseId: "resp-2", turnId: "turn-2" }),
  ];
  const parsed = parseCodexLines(lines);
  const first = parsed.usage.find((b) => b.id === "resp-1");
  const second = parsed.usage.find((b) => b.id === "resp-2");
  assert.equal(first?.craftTurn, true);
  assert.equal(second?.craftTurn, false);
});

test("parseCodexLines ignores non-craft tool calls and unknown models", () => {
  const lines = [
    codexTurnContext("2026-12-06T09:00:00Z", "turn-1", ""),
    codexFunctionCall("2026-12-06T09:00:01Z", "exec_command", "call-b", "turn-1"),
    codexTokenUsageRecord("2026-12-06T09:00:02Z", { responseId: "resp-1", turnId: "turn-1" }),
    '{"type":"response_item","payload":{"type":"message","role":"user","content":[{"type":"input_text","text":"plain prompt"}]}}',
  ];
  const parsed = parseCodexLines(lines);
  assert.equal(parsed.usage[0].model, "(unknown)");
  assert.equal(parsed.usage[0].craftTurn, false);
});

test("parseCodexLines records craft receipts and skills instruction messages", () => {
  const lines = [
    codexTurnContext("2026-12-06T09:00:00Z", "turn-1", "group/free"),
    codexDeveloperMessage("2026-12-06T09:00:01Z", '{"receipt_id":"context_resolution_abc"}', "turn-1"),
    codexDeveloperMessage("2026-12-06T09:00:02Z", "<skills_instructions>list</skills_instructions>", "turn-1"),
  ];
  const parsed = parseCodexLines(lines);
  const kinds = parsed.instructions.map((i) => i.kind).sort();
  assert.deepEqual(kinds, ["Injection", "Skills"]);
});

test("parseCodexLines survives empty and malformed lines", () => {
  const parsed = parseCodexLines(["", "{}", "nope", '{"type":"turn_context"}', '{"type":"token_usage_record","payload":{}}']);
  assert.deepEqual(parsed, { usage: [], instructions: [] });
});

test("readHostLogs walks nested directories and filters by range", async () => {
  const claudeRoot = await tempRoot();
  const codexBase = await tempRoot();
  const projectDir = join(claudeRoot, "projects", "proj-a");
  await mkdir(projectDir, { recursive: true });
  await writeFile(
    join(projectDir, "session.jsonl"),
    [
      claudeAssistantLine({ requestRef: "a", timestamp: "2026-12-05T10:00:00Z" }),
      claudeAssistantLine({ requestRef: "b", timestamp: "2026-12-06T10:00:00Z" }),
      "",
    ].join("\n"),
  );
  const codexRoot = join(codexBase, "sessions", "2026", "12", "06");
  await mkdir(codexRoot, { recursive: true });
  await writeFile(
    join(codexRoot, "rollout.jsonl"),
    [codexTurnContext("2026-12-06T09:00:00Z", "t", "group/free"), codexTokenUsageRecord("2026-12-06T09:00:01Z", { responseId: "r", turnId: "t" })].join("\n"),
  );

  const logs = await readHostLogs(
    { claude: [join(claudeRoot, "projects")], codex: [join(codexBase, "sessions")] },
    { from: "2026-12-06T00:00:00Z" },
  );
  assert.deepEqual(logs.claude.usage.map((b) => b.id), ["b"]);
  assert.deepEqual(logs.claude.instructions, []);
  assert.equal(logs.claude.contextCosts.length, 0);
  assert.equal(logs.codex.usage.length, 1);
  assert.deepEqual(logs.unavailable, []);
});

test('archive copies with or without a native header and repeated Claude child blocks keep one request identity', async()=>{
  const base=await tempRoot(), active=join(base,'current'),archive=join(base,'archive'),claude=join(base,'projects');
  const nested=join(claude,'repo','session','subagents');
  for(const d of [active,archive,nested])await mkdir(d,{recursive:true});
  const at='2026-12-06T10:05:00Z';
  const row=(key:string)=>JSON.stringify({type:'token_usage_record',timestamp:at,payload:{response_id:key,usage:{input_tokens:9}}});
  const header=JSON.stringify({type:'session_meta',payload:{id:'s'}});
  for(const d of [active,archive]){
    await writeFile(join(d,'legacy.jsonl'),['incomplete',row('without')].join('\n'));
    await writeFile(join(d,'native.jsonl'),[header,row('with')].join('\n'));
  }
  await writeFile(join(archive,'only-here.jsonl'),row('archive-only'));
  await writeFile(join(nested,'worker.jsonl'),claudeAssistantLine({requestRef:'child',timestamp:at}));
  const logs=await readHostLogs({claude:[claude],codex:[active,archive]});
  assert.deepEqual(logs.codex.usage.map(x=>x.id).sort(),['archive-only','with','without']);
  assert.equal(logs.claude.usage[0].logRole,'subagent');
});

test("readHostLogs reports unreadable roots, unreadable files and compressed rollouts", async () => {
  const root = await tempRoot();
  await mkdir(join(root, "x"), { recursive: true });
  await writeFile(join(root, "x", "a.jsonl.zst"), "binary");
  const logs = await readHostLogs({ claude: [join(root, "missing")], codex: [root] });
  const reasons = logs.unavailable.map((u) => u.reason);
  assert.ok(reasons.some((r) => r.startsWith("unreadable:")));
  assert.ok(reasons.some((r) => r.includes("compressed rollout")));
});

test("readHostLogs surfaces per-file read failures", async () => {
  const claudeRoot = await tempRoot();
  const codexRoot = await tempRoot();
  // A root that is a plain file makes readdir fail with ENOTDIR.
  const claudeFile = join(claudeRoot, "plain.txt");
  await writeFile(claudeFile, "hello");
  const logs = await readHostLogs({ claude: [claudeFile], codex: [] });
  assert.equal(logs.unavailable.length, 1);
  assert.match(logs.unavailable[0].reason, /^unreadable:/);
  assert.equal(logs.unavailable[0].host, "claude");
  const codexFile = join(codexRoot, "plain.txt");
  await writeFile(codexFile, "hello");
  const codexLogs = await readHostLogs({ claude: [], codex: [codexFile] });
  assert.equal(codexLogs.unavailable.length, 1);
  assert.equal(codexLogs.unavailable[0].host, "codex");
});

test("readHostLogs reports transcript files that cannot be read", async () => {
  const root = await tempRoot();
  // A session half-written as a directory (some hosts create the path before
  // flushing) surfaces as an unreadable transcript rather than a crash.
  await mkdir(join(root, "half-written.jsonl"), { recursive: true });
  await writeFile(join(root, 'original'), claudeAssistantLine({requestRef:'linked'}));
  await link(join(root, 'original'), join(root, 'alias.jsonl'));
  const logs = await readHostLogs({ claude: [root], codex: [root] });
  assert.equal(logs.claude.usage.length, 0);
  assert.equal(logs.codex.usage.length, 0);
  assert.deepEqual(logs.unavailable.map((u) => u.host), ["claude", "claude", "codex", "codex"]);
});

test('large Claude transcripts retain split Unicode, CRLF, a final partial write and request identity without retaining file text',async()=>{
  const root=await tempRoot(), timestamp='2026-12-06T10:00:00Z';
  const row=(field:string,uuid:string)=>JSON.stringify({type:'assistant',timestamp,[field]:'shared',uuid,
    message:{model:'sample',usage:{input_tokens:8,output_tokens:2}}});
  const lines=[row('requestId','a'),row('requestID','b'),
    JSON.stringify({type:'user',timestamp,message:{content:[{type:'tool_result',tool_use_id:'t',content:'资料🍊'.repeat(550000)}]}}),
    claudeAssistantLine({requestRef:'last',timestamp}),'broken {'];
  const file=join(root,'large.jsonl');
  for(const ending of ['','\r\n']){
    await writeFile(file,lines.join('\r\n')+ending);
    const logs=await readHostLogs({claude:[root],codex:[]});
    assert.deepEqual(logs.unavailable,[]);
    assert.deepEqual(logs.claude.usage.map(x=>x.id),['shared','shared','last']);
    assert.deepEqual(logs.claude.toolResults,[{toolUseId:'t',at:timestamp,chars:2200000}]);
    assert.doesNotMatch(JSON.stringify(logs),/资料|large.jsonl/);
  }
});

test("readHostLogs filters claude usage and context events by range", async () => {
  const claudeRoot = await tempRoot();
  await writeFile(
    join(claudeRoot, "s.jsonl"),
    [
      claudeAssistantLine({ requestRef: "old", timestamp: "2026-12-05T10:00:00Z" }),
      claudeAssistantLine({ requestRef: "new", timestamp: "2026-12-06T10:00:00Z" }),
      JSON.stringify({
        type: "attachment",
        timestamp: "2026-12-05T10:00:00Z",
        sessionId: "sess-1",
        attachment: { type: "hook_additional_context", content: ['{"source":"craft-context","x":1}'] },
      }),
      JSON.stringify({
        type: "attachment",
        timestamp: "2026-12-06T10:00:00Z",
        sessionId: "sess-1",
        attachment: { type: "hook_additional_context", content: ['{"source":"craft-context","x":2}'] },
      }),
    ].join("\n"),
  );
  const logs = await readHostLogs({ claude: [claudeRoot], codex: [] }, { from: "2026-12-06T00:00:00Z" });
  assert.deepEqual(logs.claude.usage.map((b) => b.id), ["new"]);
  assert.equal(logs.claude.contextCosts.length, 1);
  assert.equal(logs.claude.contextCosts[0].at, "2026-12-06T10:00:00Z");
});

test("readHostLogs without a range keeps every record and empty codex instruction lines fall through", async () => {
  const codexRoot = await tempRoot();
  await writeFile(
    join(codexRoot, "rollout.jsonl"),
    [
      '{"type":"token_usage_record","timestamp":"2026-12-06T09:00:00Z","payload":{"response_id":"r","usage":{"input_tokens":1}}}',
      // developer message with no usable timestamp is kept with an empty at
      codexDeveloperMessage("2026-12-06T09:00:01Z", "<skills_instructions>skills</skills_instructions>", "t"),
    ].join("\n"),
  );
  const logs = await readHostLogs({ claude: [], codex: [codexRoot] });
  assert.equal(logs.codex.usage.length, 1);
  assert.equal(logs.codex.instructions.length, 1);
});

test("readHostLogs filters instructions and codex usage by range", async () => {
  const claudeRoot = await tempRoot();
  const codexRoot = await tempRoot();
  await writeFile(
    join(claudeRoot, "a.jsonl"),
    [
      claudeInstructionsLine("2026-12-05T10:00:00Z", [{ path: "old.md", type: "Project", content: "old" }]),
      claudeInstructionsLine("2026-12-06T10:00:00Z", [{ path: "new.md", type: "Project", content: "new" }]),
    ].join("\n"),
  );
  await writeFile(
    join(codexRoot, "rollout.jsonl"),
    [
      codexTokenUsageRecord("2026-12-05T10:00:00Z", { responseId: "old", turnId: "t" }),
      codexTokenUsageRecord("2026-12-06T10:00:00Z", { responseId: "new", turnId: "t" }),
      codexUserMessage("2026-12-05T10:00:00Z", "# AGENTS.md instructions for D:\\old\n<INSTRUCTIONS>o</INSTRUCTIONS>"),
      codexTurnContext("2026-12-06T10:00:00Z", "t2", "group/free"),
      codexTokenUsageRecord("2026-12-06T11:00:00Z", { responseId: "newer", turnId: "t2" }),
    ].join("\n"),
  );
  const logs = await readHostLogs(
    { claude: [claudeRoot], codex: [codexRoot] },
    { from: "2026-12-06T00:00:00Z", to: "2026-12-06T10:30:00Z" },
  );
  assert.deepEqual(logs.claude.instructions.map((i) => i.path), ["new.md"]);
  assert.deepEqual(logs.codex.usage.map((b) => b.id), ["new"]);
  assert.deepEqual(logs.codex.instructions, []);
});

test("parseClaudeLine charges craft tool results with mixed content shapes", () => {
  const line = JSON.stringify({
    type: "user",
    timestamp: "2026-12-06T10:03:00Z",
    sessionId: "s",
    message: {
      role: "user",
      content: [
        { type: "tool_result", tool_use_id: "t", content: "raw", _meta: { mcp_server: "craft-context" } },
        { type: "tool_result", tool_use_id: "t2", content: [{ type: "text", text: "ab" }], _meta: { mcp_server: "craft-context" } },
        { type: "tool_result", tool_use_id: "t3", content: ["x", { content: "cd" }, { other: 1 }], _meta: { mcp_server: "craft-context" } },
        { type: "tool_result", tool_use_id: "t4", content: 42, _meta: { mcp_server: "craft-context" } },
      ],
    },
  });
  const event = parseClaudeLine(line);
  assert.equal(event?.kind, "tool_results");
  if (event?.kind !== "tool_results") return;
  assert.deepEqual(event.results.map((result) => result.chars), [3, 2, 3, 0]);
});

test("parseClaudeLine keeps hook injections whose content mentions craft-context without source JSON", () => {
  const event = parseClaudeLine(
    JSON.stringify({
      type: "attachment",
      timestamp: "2026-12-06T10:01:00Z",
      sessionId: "sess-1",
      attachment: { type: "hook_additional_context", content: ['payload mentioning "craft-context" inline'] },
    }),
  );
  assert.equal(event?.kind, "context");
  if (event?.kind !== "context") return;
  assert.equal(event.event.kind, "injection");
  assert.equal(event.event.host, "claude");
});

test("parseClaudeLine drops hook injections from other sources and non-string content", () => {
  assert.equal(
    parseClaudeLine(
      JSON.stringify({
        type: "attachment",
        timestamp: "2026-12-06T10:01:00Z",
        sessionId: "sess-1",
        attachment: { type: "hook_additional_context", content: ['{"source":"other-plugin"}'] },
      }),
    ),
    undefined,
  );
  assert.equal(
    parseClaudeLine(
      JSON.stringify({
        type: "attachment",
        timestamp: "2026-12-06T10:01:00Z",
        sessionId: "sess-1",
        attachment: { type: "hook_additional_context", content: [42] },
      }),
    ),
    undefined,
  );
  assert.equal(
    parseClaudeLine(
      JSON.stringify({
        type: "attachment",
        timestamp: "2026-12-06T10:01:00Z",
        sessionId: "sess-1",
        attachment: { type: "hook_additional_context", content: "not-an-array" },
      }),
    ),
    undefined,
  );
});

test("parseCodexLines skips usage records missing response id or usage", () => {
  const lines = [
    '{"type":"token_usage_record","timestamp":"2026-12-06T09:00:00Z","payload":{"turn_id":"t"}}',
    '{"type":"token_usage_record","timestamp":"2026-12-06T09:00:01Z","payload":{"response_id":"r"}}',
    '{"type":"token_usage_record","timestamp":"2026-12-06T09:00:02Z","payload":{"response_id":"r2","usage":"bad"}}',
    '{"type":"session_meta","timestamp":"2026-12-06T09:00:03Z","payload":{"base_instructions":{}}}',
  ];
  const parsed = parseCodexLines(lines);
  assert.deepEqual(parsed.usage, []);
  assert.deepEqual(parsed.instructions, []);
});

test("parseCodexLines stamps each craft tool result at its own completion instant", () => {
  const lines = [
    codexMcpToolCall("2026-12-06T09:00:00Z", "turn-1", "call-1", "result"),
    codexTokenUsageRecord("2026-12-06T09:00:01Z", { responseId: "resp-1", turnId: "turn-1" }),
    codexMcpToolCall("2026-12-06T10:05:00Z", "turn-2", "call-2", "orphan result"),
  ];
  const parsed = parseCodexLines(lines);
  assert.equal(parsed.usage[0].craftTurn, true);
  const results = parsed.instructions.filter((i) => i.kind === "ToolResult");
  assert.deepEqual(results.map((i) => i.at), ["2026-12-06T09:00:00Z", "2026-12-06T10:05:00Z"]);
  assert.deepEqual(results.map((i) => i.chars), ["result".length, "orphan result".length]);
});

test("parseCodexLines attributes every response of a craft turn and none of a plain turn", () => {
  const lines = [
    codexTurnContext("2026-12-06T09:00:00Z", "turn-1", "group/free"),
    codexTokenUsageRecord("2026-12-06T09:00:01Z", { responseId: "resp-1", turnId: "turn-1", usage: { input_tokens: 100 } }),
    // The craft call happens mid-turn; the earlier response still belongs to
    // the craft turn (documented turn-level approximation).
    codexFunctionCall("2026-12-06T09:00:02Z", "craft_context_open", "call-a", "turn-1"),
    codexTokenUsageRecord("2026-12-06T09:00:03Z", { responseId: "resp-2", turnId: "turn-1", usage: { input_tokens: 200 } }),
    codexTurnContext("2026-12-06T09:05:00Z", "turn-2", "group/free"),
    codexTokenUsageRecord("2026-12-06T09:05:01Z", { responseId: "resp-3", turnId: "turn-2", usage: { input_tokens: 50 } }),
  ];
  const parsed = parseCodexLines(lines);
  const craft = parsed.usage.filter((block) => block.craftTurn);
  assert.deepEqual(craft.map((block) => block.id), ["resp-1", "resp-2"]);
  assert.equal(craft.reduce((sum, block) => sum + (block.usage.input_tokens ?? 0), 0), 300);
  const plain = parsed.usage.filter((block) => !block.craftTurn);
  assert.deepEqual(plain.map((block) => block.id), ["resp-3"]);
  assert.equal(plain[0].usage.input_tokens, 50);
});

test("parseClaudeLine skips unusable user blocks, attachments and file rows", () => {
  // user line whose content array holds junk rows and one usable tool_result
  const mixed = parseClaudeLine(
    JSON.stringify({
      type: "user",
      timestamp: "2026-12-06T10:00:00Z",
      message: { role: "user", content: [42, null, { type: "tool_result" }, { type: "tool_result", tool_use_id: "t", content: "q" }] },
    }),
  );
  assert.equal(mixed?.kind, "tool_results");
  if (mixed?.kind !== "tool_results") return;
  assert.deepEqual(mixed.results, [{ toolUseId: "t", at: "2026-12-06T10:00:00Z", chars: 1 }]);

  // user line with no content array at all
  assert.equal(parseClaudeLine(JSON.stringify({ type: "user", timestamp: "2026-12-06T10:00:00Z" })), undefined);

  // attachment with a timestamp that is not a usable string
  assert.equal(
    parseClaudeLine(JSON.stringify({ type: "attachment", timestamp: 5, attachment: { type: "instructions", files: [{ path: "p" }] } })),
    undefined,
  );

  // instructions attachment whose files array yields nothing usable
  assert.equal(
    parseClaudeLine(JSON.stringify({ type: "attachment", timestamp: "2026-12-06T10:00:00Z", attachment: { type: "instructions", files: [null, { nope: 1 }] } })),
    undefined,
  );

  // instructions attachment whose files value is not an array
  assert.equal(
    parseClaudeLine(JSON.stringify({ type: "attachment", timestamp: "2026-12-06T10:00:00Z", attachment: { type: "instructions", files: "x" } })),
    undefined,
  );

  // attachment of an unknown type
  assert.equal(
    parseClaudeLine(JSON.stringify({ type: "attachment", timestamp: "2026-12-06T10:00:00Z", attachment: { type: "model" } })),
    undefined,
  );
});

test("parseClaudeLines treats a non-array files field as no instructions", () => {
  const parsed = parseClaudeLines([
    JSON.stringify({ type: "attachment", timestamp: "2026-12-06T10:00:00Z", attachment: { type: "instructions", files: 9 } }),
  ]);
  assert.deepEqual(parsed.instructions, []);
});

test("parseClaudeLine covers non-string attachment content and metadata fallbacks", () => {
  // Hook attachment with non-string content array entries.
  const numeric = parseClaudeLine(
    JSON.stringify({
      type: "attachment",
      timestamp: "2026-12-06T10:01:00Z",
      attachment: { type: "hook_additional_context", content: [7, null] },
    }),
  );
  assert.equal(numeric, undefined);

  // Instructions attachment whose file has no type and numeric content.
  const noType = parseClaudeLines([
    JSON.stringify({
      type: "attachment",
      timestamp: "2026-12-06T10:02:00Z",
      attachment: { type: "instructions", files: [{ path: "p", content: 12 }] },
    }),
  ]);
  assert.deepEqual(noType.instructions, [{ host: "claude", at: "2026-12-06T10:02:00Z", path: "p", kind: "Unknown", chars: 0 }]);

  // Usage block with no message.usage details and missing message object.
  assert.equal(parseClaudeLine(JSON.stringify({ type: "assistant", timestamp: "t", requestRef: "r", message: 5 })), undefined);
  const bare = JSON.parse(claudeAssistantLine({ requestRef: "r9", timestamp: "2026-12-06T10:00:00Z" }));
  delete bare.message.usage.output_tokens_details;
  const bareEvent = parseClaudeLine(JSON.stringify(bare));
  assert.equal(bareEvent?.kind === "usage" ? bareEvent.block.usage.reasoning_tokens : undefined, undefined);

  // A tool_result block without _meta is still emitted for the craft-id join.
  const serverKey = parseClaudeLine(
    JSON.stringify({
      type: "user",
      timestamp: "2026-12-06T10:03:00Z",
      message: { role: "user", content: [{ type: "tool_result", tool_use_id: "t", content: "z".repeat(5) }] },
    }),
  );
  assert.deepEqual(serverKey?.kind === "tool_results" ? serverKey.results : undefined, [{ toolUseId: "t", at: "2026-12-06T10:03:00Z", chars: 5 }]);

  // A user message with no message object and no content array is skipped.
  assert.equal(parseClaudeLine(JSON.stringify({ type: "user", timestamp: "2026-12-06T10:04:00Z" })), undefined);
});

test("parseClaudeLines expands the extra instruction list only when present", () => {
  // Three files in one attachment → first goes to `instructions`, the other
  // two through `extra`.
  const parsed = parseClaudeLines([
    claudeInstructionsLine("2026-12-06T10:00:00Z", [
      { path: "A", type: "Project", content: "1" },
      { path: "B", type: "AutoMem", content: "22" },
      { path: "C", type: "Project", content: "333" },
    ]),
  ]);
  assert.deepEqual(
    parsed.instructions.map((i) => i.path),
    ["A", "B", "C"],
  );
});

test("parseCodexLines covers fallbacks: no payload, no turn id, non-text results", () => {
  const parsed = parseCodexLines([
    // turn_context with a blank turn id keeps the current turn
    '{"type":"turn_context","payload":{}}',
    // session_meta without base_instructions text and without a timestamp
    '{"type":"session_meta","payload":{}}',
    '{"type":"session_meta","payload":{"base_instructions":{"text":"plain-text"}}}',
    '{"type":"session_meta","timestamp":"2026-12-06T09:00:00Z","payload":{"base_instructions":{"text":"stamped"}}}',
    // usage record without turn id (falls back to the empty current turn)
    '{"type":"token_usage_record","timestamp":"2026-12-06T09:00:01Z","payload":{"response_id":"r1","usage":{"input_tokens":1}}}',
    // item_completed without an item object
    '{"type":"event_msg","timestamp":"2026-12-06T09:00:02Z","payload":{"type":"item_completed"}}',
    // craft MCP call with a non-record result and a non-array content list
    '{"type":"event_msg","timestamp":"2026-12-06T09:00:03Z","payload":{"type":"item_completed","turn_id":"t","item":{"type":"McpToolCall","id":"k1","server":"craft-context","result":null}}}',
    '{"type":"event_msg","timestamp":"2026-12-06T09:00:04Z","payload":{"type":"item_completed","turn_id":"t","item":{"type":"McpToolCall","id":"k2","server":"craft-context","result":{"content":"nope"}}}}',
    // craft MCP call whose result carries usable text on the turn of resp r1
    '{"type":"event_msg","timestamp":"2026-12-06T09:00:05Z","payload":{"type":"item_completed","turn_id":"","item":{"type":"McpToolCall","id":"k3","server":"craft-context","result":{"content":[{"text":"abc"},7]}}}}',
    // craft function calls without turn metadata and without call_id
    '{"type":"response_item","timestamp":"2026-12-06T09:00:06Z","payload":{"type":"function_call","id":"only-id","name":"craft_y"}}',
    '{"type":"response_item","timestamp":"2026-12-06T09:00:07Z","payload":{"type":"custom_tool_call","call_id":"cid","name":"craft_z"}}',
    '{"type":"token_usage_record","timestamp":"2026-12-06T09:00:08Z","payload":{"response_id":"r2","usage":{"input_tokens":2}}}',
  ]);
  assert.ok(parsed.usage.length >= 2);
  assert.ok(parsed.instructions.some((i) => i.kind === "System" && i.chars === 10));
  // Craft calls without turn metadata cannot attribute any turn.
  assert.ok(parsed.usage.every((b) => b.craftTurn === false));
});

test("parseCodexLines covers message-text and turn fallbacks", () => {
  // Non-array message content, non-text items, missing timestamp.
  const parsed = parseCodexLines([
    '{"type":"response_item","payload":{"type":"message","role":"developer"}}',
    '{"type":"response_item","timestamp":"2026-12-06T09:00:00Z","payload":{"type":"message","role":"developer","content":"not-array"}}',
    '{"type":"response_item","timestamp":"2026-12-06T09:00:01Z","payload":{"type":"message","role":"user","content":[{"type":"input_text"}]}}',
    '{"type":"response_item","timestamp":"2026-12-06T09:00:02Z","payload":{"type":"message","role":"user","content":[{"type":"input_text","text":"# AGENTS.md instructions"}]}}',
    '{"type":"response_item","timestamp":"2026-12-06T09:00:03Z","payload":{"type":"function_call","call_id":"c","name":"craft_x"}}',
    '{"type":"token_usage_record","timestamp":"2026-12-06T09:00:04Z","payload":{"response_id":"r","usage":{"input_tokens":1}}}',
    '{"type":"response_item","timestamp":"2026-12-06T09:00:06Z","payload":{"type":"message","role":"user","content":[{"type":"input_text","text":"# AGENTS.md instructions for C:\\\\x y"}]}}',
    codexMcpToolCall("2026-12-06T09:00:07Z", "", "call-no-turn", "txt"),
    '{"type":"event_msg","timestamp":"2026-12-06T09:00:08Z","payload":{"type":"item_completed","item":{"type":"McpToolCall","server":"other"}}}',
    '{"type":"event_msg","timestamp":"2026-12-06T09:00:08Z","payload":{"type":"item_completed","item":{"type":"McpToolCall"}}}',
    '{"type":"response_item","timestamp":"2026-12-06T09:00:09Z","payload":{"type":"function_call","call_id":"unnamed"}}',
    '{"type":"token_usage_record","payload":{"response_id":"r3","usage":{"input_tokens":3}}}',
  ]);
  // Usage rows without turn ids fall back to the empty current turn.
  assert.ok(parsed.usage.every((b) => typeof b.id === "string"));
  // craft calls without call ids are tracked by their plain id.
  assert.ok(parsed.instructions.every((i) => i.at.length > 0 || i.chars > 0));
});

test("inRange handles invalid and bounded timestamps", async () => {
  const claudeRoot = await tempRoot();
  const codexRoot = await tempRoot();
  await writeFile(
    join(claudeRoot, "a.jsonl"),
    [
      claudeAssistantLine({ requestRef: "bad", timestamp: "not-a-date" }),
      claudeAssistantLine({ requestRef: "early", timestamp: "2026-12-06T00:00:01Z" }),
      claudeAssistantLine({ requestRef: "early", timestamp: "2026-12-05T23:59:59Z" }),
      claudeAssistantLine({ requestRef: "late", timestamp: "2026-12-07T10:00:00Z" }),
      claudeAssistantLine({ requestRef: "in", timestamp: "2026-12-06T10:00:00Z" }),
    ].join("\n"),
  );
  await writeFile(
    join(codexRoot, "r.jsonl"),
    [codexTokenUsageRecord("2026-12-06T10:00:00Z", { responseId: "in", turnId: "t" })].join("\n"),
  );
  const logs = await readHostLogs(
    { claude: [claudeRoot], codex: [codexRoot] },
    { from: "2026-12-06T00:00:00Z", to: "2026-12-06T23:59:59Z" },
  );
  assert.deepEqual(logs.claude.usage.map((b) => b.id), ["in"]);
  assert.deepEqual(logs.codex.usage.map((b) => b.id), ["in"]);
});

test("readHostLogs rejects invalid range bounds instead of ignoring them", async () => {
  const root = await tempRoot();
  await writeFile(join(root, "a.jsonl"), `${claudeAssistantLine({ requestRef: "r", timestamp: "2026-12-06T10:00:00Z" })}\n`);
  await assert.rejects(() => readHostLogs({ claude: [root], codex: [] }, { from: "bogus" }), /usage range from must be an ISO timestamp/);
  await assert.rejects(() => readHostLogs({ claude: [root], codex: [] }, { to: "bogus" }), /usage range to must be an ISO timestamp/);
});

test("fallback requests include the file scope only for generated identifiers", () => {
  const lines = [JSON.stringify({type:"event_msg",timestamp:"2026-12-23T00:00:00Z",
    payload:{type:"token_count",info:{last_token_usage:{input_tokens:1}}}})];
  assert.equal(parseCodexLines(lines,"scope").usage[0].id,"codex-tc-turn-1-scope");
});
