import assert from "node:assert/strict";
import { test } from "node:test";
import { emptyTotals } from "../aggregate.ts";
import { buildUsageReport, recordsFromLogs, totalTokens, USAGE_REPORT_SCHEMA } from "../report.ts";
import type { HostLogs, ParsedClaude, ParsedCodex } from "../transcripts.ts";
import type { ClaudeUsageBlock, CodexUsageBlock } from "../transcripts.ts";
import type { ContextCostEvent, InstructionInjection } from "../types.ts";

function claudeBlock(overrides: Partial<ClaudeUsageBlock> & { id: string; at: string }): ClaudeUsageBlock {
  return {
    model: "group/free",
    usage: { input_tokens: 100, output_tokens: 10, cache_read_tokens: 500, cache_write_tokens: 5, reasoning_tokens: 4 },
    craftToolCallIds: [],
    ...overrides,
  };
}

function codexBlock(overrides: Partial<CodexUsageBlock> & { id: string; at: string }): CodexUsageBlock {
  const block: { -readonly [K in keyof CodexUsageBlock]: CodexUsageBlock[K] } = {
    turnId: "t",
    model: "group/free",
    usage: { input_tokens: 200, output_tokens: 20, cache_read_tokens: 150, cache_write_tokens: 0, reasoning_tokens: 6 },
    craftTurn: false,
    ...overrides,
  };
  return block;
}

function logs(overrides?: {
  readonly claudeUsage?: readonly ClaudeUsageBlock[];
  readonly codexUsage?: readonly CodexUsageBlock[];
  readonly claudeContext?: readonly ContextCostEvent[];
  readonly claudeInstructions?: readonly InstructionInjection[];
  readonly codexInstructions?: readonly InstructionInjection[];
  readonly unavailable?: HostLogs["unavailable"];
}): HostLogs {
  const claude: ParsedClaude = {
    usage: overrides?.claudeUsage ?? [claudeBlock({ id: "c1", at: "2026-12-06T10:00:00Z" })],
    contextCosts: overrides?.claudeContext ?? [],
    toolResults: [],
    instructions: overrides?.claudeInstructions ?? [],
  };
  const codex: ParsedCodex = {
    usage: overrides?.codexUsage ?? [codexBlock({ id: "x1", at: "2026-12-06T11:00:00Z" })],
    instructions: overrides?.codexInstructions ?? [],
  };
  return { claude, codex, unavailable: overrides?.unavailable ?? [] };
}

test("buildUsageReport crosses local day and hour boundaries at UTC+8 and UTC-5", () => {
  const records = [
    claudeBlock({ id: "c1", at: "2026-12-26T16:30:00Z" }),
    claudeBlock({ id: "c2", at: "2026-12-26T05:30:00Z" }),
  ];
  const logsWith = (usage: readonly ClaudeUsageBlock[]) => logs({ claudeUsage: usage, codexUsage: [] });
  const utcPlus8 = buildUsageReport({ logs: logsWith(records), tzOffsetMinutes: -480 });
  assert.deepEqual(utcPlus8.overview.daily.map((row) => [row.bucket, row.requests]), [
    ["2026-12-27", 1],
    ["2026-12-26", 1],
  ]);
  assert.deepEqual(utcPlus8.overview.hourly.map((row) => row.bucket), ["2026-12-27T00", "2026-12-26T13"]);
  assert.equal(utcPlus8.coverage.claude.days, 2);

  const utcMinus5 = buildUsageReport({ logs: logsWith(records), tzOffsetMinutes: 300 });
  assert.deepEqual(utcMinus5.overview.daily.map((row) => row.bucket), ["2026-12-26"]);
  assert.deepEqual(utcMinus5.overview.hourly.map((row) => row.bucket), ["2026-12-26T11", "2026-12-26T00"]);
  assert.equal(utcMinus5.coverage.claude.days, 1);

  const mixed = buildUsageReport({ logs: logsWith([records[0],
    claudeBlock({ id: "early", at: "2026-12-26T17:30:00+12:00" }),
    claudeBlock({ id: "late", at: "2026-12-26T12:30:00-05:00" }),
  ]), tzOffsetMinutes: 0 });
  assert.equal(mixed.coverage.claude.from, "2026-12-26T17:30:00+12:00");
  assert.equal(mixed.coverage.claude.to, "2026-12-26T12:30:00-05:00");
});

test("recordsFromLogs merges both hosts with craft attribution", () => {
  const records = recordsFromLogs(
    logs({
      codexUsage: [codexBlock({ id: "x1", at: "2026-12-06T11:00:00Z", craftTurn: true })],
    }),
  );
  assert.equal(records.length, 2);
  const codex = records.find((r) => r.host === "codex");
  assert.equal(codex?.plugin, "craft-context");
});

test("buildUsageReport computes coverage, overview, craft context and instructions", () => {
  const report = buildUsageReport({
    logs: logs({
      claudeUsage: [
        claudeBlock({ id: "c1", at: "2026-12-06T10:00:00Z", plugin: "craft-context" }),
        claudeBlock({ id: "c2", at: "2026-12-06T10:00:00Z", plugin: "craft-context" }),
      ],
      claudeContext: [{ host: "claude", at: "2026-12-06T10:00:00Z", kind: "injection", chars: 70 }],
      claudeInstructions: [{ host: "claude", at: "2026-12-06T10:00:00Z", path: "AGENTS.md", kind: "Project", chars: 35 }],
      codexInstructions: [
        { host: "codex", at: "2026-12-06T11:00:00Z", path: "(base_instructions)", kind: "System", chars: 700 },
      ],
      codexUsage: [
        codexBlock({ id: "x1", at: "2026-12-06T11:00:00Z", craftTurn: true }),
        codexBlock({ id: "x2", at: "2026-12-06T11:30:00Z" }),
      ],
    }),
    tzOffsetMinutes: -480,
  });

  assert.equal(report.schema, USAGE_REPORT_SCHEMA);
  assert.equal(report.tz_offset_minutes, -480);
  assert.equal(report.chars_per_token, 3.5);
  assert.equal(report.coverage.claude.requests, 2);
  assert.equal(report.coverage.claude.days, 1);
  assert.equal(report.coverage.codex.requests, 2);

  assert.equal(report.overview.daily.length, 1);
  assert.equal(report.overview.daily[0].requests, 4);
  assert.equal(report.overview.hourly.length, 2);

  assert.equal(report.craft_context.daily.by_model.length, 1);
  assert.equal(report.craft_context.daily.by_model[0].requests, 3);
  assert.deepEqual(report.craft_context.daily.by_cost, [
    { bucket: "2026-12-06", kind: "injection", host: "claude", count: 1, chars: 70, tokens: 20 },
  ]);

  const instructionPaths = report.instructions.daily.map((r) => r.path).sort();
  assert.deepEqual(instructionPaths, ["(base_instructions)", "AGENTS.md"]);
  assert.equal(report.instructions.daily[0].tokens, 10);

  assert.deepEqual(report.unavailable_metrics, []);
  assert.deepEqual(report.unavailable_sources, []);
});

test("buildUsageReport routes Codex craft-codebase MCP tool results to craft_codebase, not craft_context", () => {
  // Real Codex transcripts mark craft-codebase results with this synthetic
  // instructions-channel path; the codex-tool paths feed contextCosts only.
  const report = buildUsageReport({
    logs: logs({
      claudeUsage: [], codexUsage: [],
      codexInstructions: [
        { host: "codex", at: "2026-12-06T09:00:00Z", path: "(craft-codebase tool_result)", kind: "ToolResult", chars: 700 },
        { host: "codex", at: "2026-12-06T09:01:00Z", path: "(craft-context tool_result)", kind: "ToolResult", chars: 350 },
      ],
    }),
    tzOffsetMinutes: 0,
  });

  const contextCost = report.craft_context.daily.by_cost;
  const codebaseCost = report.craft_codebase.daily.by_cost;
  assert.equal(contextCost.some((row) => row.chars === 700 && row.host === "codex"), false);
  assert.equal(codebaseCost.some((row) => row.chars === 700 && row.kind === "tool_result" && row.host === "codex"), true);
  // Legacy craft-context routing for ordinary Codex tool results is unchanged.
  assert.equal(contextCost.some((row) => row.chars === 350 && row.kind === "tool_result" && row.host === "codex"), true);
  assert.equal(codebaseCost.some((row) => row.chars === 350), false);
});

test("buildUsageReport separates craft_codebase from craft_context while preserving craft_context values", () => {
  const claudeContextPlugin = claudeBlock({ id: "c1", at: "2026-12-06T10:00:00Z", plugin: "craft-context" });
  const claudeCodebase = claudeBlock({ id: "c2", at: "2026-12-06T10:00:00Z", plugin: "craft-codebase" });
  const codexBoth = codexBlock({ id: "x1", at: "2026-12-06T11:00:00Z", craftCodebaseTurn: true, craftTurn: true });
  const codexPlain = codexBlock({ id: "x2", at: "2026-12-06T11:30:00Z" });
  const report = buildUsageReport({
    logs: logs({
      claudeUsage: [claudeContextPlugin, claudeCodebase],
      claudeContext: [
        { host: "claude", at: "2026-12-06T10:00:00Z", kind: "injection", chars: 70, plugin: "craft-context" },
        { host: "claude", at: "2026-12-06T10:05:00Z", kind: "injection", chars: 35, plugin: "craft-codebase" },
        { host: "codex", at: "2026-12-06T11:00:00Z", kind: "tool_result", chars: 700, plugin: "craft-codebase" },
      ],
      codexUsage: [codexBoth, codexPlain],
    }),
    tzOffsetMinutes: -480,
  });

  assert.equal(report.schema, USAGE_REPORT_SCHEMA);
  // craft_context keeps its own response plus the dual-attributed Codex response;
  // the codebase-only response and codebase-tagged cost events stay out of it.
  assert.equal(report.craft_context.daily.by_model.length, 1);
  assert.equal(report.craft_context.daily.by_model[0].requests, 2);
  assert.equal(report.craft_context.daily.by_model[0].tokens.input_tokens, 300);
  assert.deepEqual(report.craft_context.daily.by_cost, [
    { bucket: "2026-12-06", kind: "injection", host: "claude", count: 1, chars: 70, tokens: 20 },
  ]);
  assert.equal(report.craft_context.hourly.by_model.length, 2);
  assert.deepEqual(report.craft_context.hourly.by_model.map((row) => [row.bucket, row.requests]), [
    ["2026-12-06T18", 1],
    ["2026-12-06T19", 1],
  ]);
  assert.deepEqual(report.craft_context.hourly.by_cost, [
    { bucket: "2026-12-06T18", kind: "injection", host: "claude", count: 1, chars: 70, tokens: 20 },
  ]);

  // craft_codebase: Claude codebase response + the dual-attributed Codex response.
  assert.equal(report.craft_codebase.daily.by_model.length, 1);
  assert.equal(report.craft_codebase.daily.by_model[0].requests, 2);
  assert.equal(report.craft_codebase.daily.by_model[0].tokens.input_tokens, 100 + 200);
  assert.equal(report.craft_codebase.hourly.by_model.length, 2);
  assert.deepEqual(report.craft_codebase.hourly.by_model.map((row) => [row.bucket, row.requests]), [
    ["2026-12-06T18", 1],
    ["2026-12-06T19", 1],
  ]);
  assert.deepEqual(report.craft_codebase.daily.by_cost, [
    { bucket: "2026-12-06", kind: "injection", host: "claude", count: 1, chars: 35, tokens: 10 },
    { bucket: "2026-12-06", kind: "tool_result", host: "codex", count: 1, chars: 700, tokens: 200 },
  ]);
  assert.equal(report.craft_codebase.hourly.by_cost.length, 2);
});

test("buildUsageReport supports host filtering and unknown-model Codex rows", () => {
  const report = buildUsageReport({
    logs: logs({
      claudeUsage: [],
      codexUsage: [codexBlock({ id: "x1", at: "2026-12-06T11:00:00Z", model: "(unknown)", usage: { input_tokens: 1 } })],
    }),
    tzOffsetMinutes: 0,
    charsPerToken: 3,
    host: "codex",
  });
  assert.equal(report.coverage.claude.requests, 0);
  assert.equal(report.coverage.claude.from, null);
  assert.equal(report.overview.daily.length, 1);
  assert.equal(report.overview.daily[0].model, "(unknown)");
  assert.equal(report.chars_per_token, 3);
  assert.deepEqual(report.unavailable_metrics, [
    { host: "codex", metric: "output_tokens", records: 1 },
    { host: "codex", metric: "cache_read_tokens", records: 1 },
    { host: "codex", metric: "cache_write_tokens", records: 1 },
    { host: "codex", metric: "reasoning_tokens", records: 1 },
  ]);
});

test("buildUsageReport surfaces unavailable sources and empty logs", () => {
  const report = buildUsageReport({
    logs: logs({ claudeUsage: [], codexUsage: [], unavailable: [{ host: "claude", path: "p", reason: "unreadable: x" }] }),
    tzOffsetMinutes: 0,
  });
  assert.deepEqual(report.coverage.claude, { from: null, to: null, requests: 0, days: 0 });
  assert.deepEqual(report.overview.daily, []);
  assert.deepEqual(report.craft_context.daily.by_model, []);
  assert.deepEqual(report.craft_context.daily.by_cost, []);
  assert.deepEqual(report.instructions.daily, []);
  assert.deepEqual(report.unavailable_sources, [{ host: "claude", path: "p", reason: "unreadable: x" }]);
});

test("totalTokens sums rows across models preserving unknown semantics", () => {
  const totals = totalTokens([
    { bucket: "d", model: "a", requests: 1, tokens: { ...emptyTotals(), input_tokens: 5 } },
    { bucket: "d", model: "b", requests: 1, tokens: { ...emptyTotals(), input_tokens: 2, output_tokens: 1 } },
    { bucket: "d", model: "c", requests: 1, tokens: emptyTotals() },
  ]);
  assert.deepEqual(totals, { input_tokens: 7, output_tokens: 1, cache_read_tokens: null, cache_write_tokens: null, reasoning_tokens: null });
  assert.deepEqual(totalTokens([]), emptyTotals());
});

test("buildUsageReport excludes other-host context costs when filtered", () => {
  const report = buildUsageReport({
    logs: logs({
      claudeContext: [{ host: "claude", at: "2026-12-06T10:00:00Z", kind: "injection", chars: 70 }],
      claudeInstructions: [{ host: "claude", at: "2026-12-06T10:00:00Z", path: "AGENTS.md", kind: "Project", chars: 35 }],
      codexInstructions: [
        { host: "codex", at: "2026-12-06T11:00:00Z", path: "(craft-context tool_result)", kind: "ToolResult", chars: 700 },
      ],
    }),
    tzOffsetMinutes: 0,
    host: "claude",
  });
  assert.deepEqual(report.craft_context.daily.by_cost, [
    { bucket: "2026-12-06", kind: "injection", host: "claude", count: 1, chars: 70, tokens: 20 },
  ]);
  assert.deepEqual(report.instructions.daily.map((r) => r.path), ["AGENTS.md"]);

  const codexReport = buildUsageReport({
    logs: logs({
      claudeContext: [{ host: "claude", at: "2026-12-06T10:00:00Z", kind: "injection", chars: 70 }],
      claudeInstructions: [{ host: "claude", at: "2026-12-06T10:00:00Z", path: "AGENTS.md", kind: "Project", chars: 35 }],
      codexInstructions: [
        { host: "codex", at: "2026-12-06T11:00:00Z", path: "(base)", kind: "System", chars: 100 },
      ],
    }),
    tzOffsetMinutes: 0,
    host: "codex",
  });
  assert.deepEqual(codexReport.craft_context.daily.by_cost, []);
  assert.deepEqual(codexReport.instructions.daily.map((r) => r.path), ["(base)"]);
});

test("buildUsageReport honours explicit bounds and Codex tool-result hoisting", () => {
  const report = buildUsageReport({
    logs: logs({
      codexInstructions: [
        { host: "codex", at: "2026-12-06T11:00:00Z", path: "(craft-context tool_result)", kind: "ToolResult", chars: 700 },
        { host: "codex", at: "2026-12-06T11:00:00Z", path: "(craft-context receipt)", kind: "Injection", chars: 70 },
      ],
      codexUsage: [
        codexBlock({ id: "x1", at: "2026-12-06T11:00:00Z" }),
        codexBlock({ id: "x0", at: "2026-12-06T10:00:00Z" }),
      ],
    }),
    tzOffsetMinutes: 0,
    charsPerToken: 10,
    host: "both",
  });
  assert.deepEqual(report.craft_context.daily.by_cost, [
    { bucket: "2026-12-06", kind: "tool_result", host: "codex", count: 1, chars: 700, tokens: 70 },
    { bucket: "2026-12-06", kind: "injection", host: "codex", count: 1, chars: 70, tokens: 7 },
  ]);
  assert.deepEqual(report.instructions.daily, []);
  assert.equal(report.coverage.codex.from, "2026-12-06T10:00:00Z");
  assert.equal(report.coverage.codex.to, "2026-12-06T11:00:00Z");
  assert.equal(report.coverage.codex.days, 1);
});

test('cross-host totals include cache and reasoning exactly once and expose missing measurements', () => {
  const at = '2026-12-06T10:00:00Z';
  const shared = { output_tokens: 20, cache_read_tokens: 50, cache_write_tokens: 10, reasoning_tokens: 4 };
  const report = buildUsageReport({ tzOffsetMinutes: 0, logs: logs({
    claudeUsage: [claudeBlock({ at, id: 'a', usage: { ...shared, input_tokens: 40 } })],
    codexUsage: [codexBlock({ at, id: 'b', usage: { ...shared, input_tokens: 100 } })],
  }) });
  assert.equal(report.overview.daily[0].tokens.input_tokens, 140);
  assert.deepEqual(report.metering.total_tokens, { state: 'known', value: 240, observed: 240, known: 2, unknown: 0 });
  assert.equal(report.metering.total_input_tokens.value, 200);
  assert.equal(report.metering.uncached_input_tokens.value, 80);
  assert.equal(report.metering.visible_output_tokens.value, 32);
  assert.equal(report.metering.reasoning_tokens.value, 8);
});

test("buildUsageReport keeps empty-token rows distinct", () => {
  const report = buildUsageReport({
    logs: logs({
      claudeUsage: [],
      claudeInstructions: [
        { host: "claude", at: "2026-12-06T10:00:00Z", path: "AGENTS.md", kind: "Project", chars: 30 },
        { host: "claude", at: "2026-12-06T10:00:00Z", path: "MEMORY.md", kind: "AutoMem", chars: 7 },
      ],
      codexUsage: [
        codexBlock({ id: "x1", at: "2026-12-06T11:00:00Z", usage: {} }),
        codexBlock({ id: "x2", at: "2026-12-06T11:00:00Z", usage: { input_tokens: 4 } }),
      ],
    }),
    tzOffsetMinutes: 0,
    charsPerToken: 10,
  });
  assert.equal(report.instructions.daily.length, 2);
  assert.deepEqual(report.metering.total_input_tokens, { state: 'partial', known: 1, unknown: 1, observed: 4, value: null });
  assert.equal(report.metering.total_output_tokens.state, 'unknown');
  assert.deepEqual(report.overview.daily[0].tokens, {
    input_tokens: 4,
    output_tokens: null,
    cache_read_tokens: null,
    cache_write_tokens: null,
    reasoning_tokens: null,
  });
});
