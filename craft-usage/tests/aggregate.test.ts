import assert from "node:assert/strict";
import { test } from "node:test";
import {
  addUsage,
  aggregateCodebaseCost,
  aggregateContextCost,
  aggregateCraftCodebase,
  aggregateCraftContext,
  aggregateCraftSuperCode,
  aggregateInstructions,
  aggregateOverview,
  bucketKey,
  dedupeClaude,
  dedupeCodex,
  emptyTotals,
  METRIC_KEYS,
} from "../aggregate.ts";
import type { ClaudeUsageBlock, CodexUsageBlock } from "../transcripts.ts";
import type { ContextCostEvent, InstructionInjection, UsageRecord } from "../types.ts";

function claudeBlock(overrides: Partial<ClaudeUsageBlock> & { id: string; at: string }): ClaudeUsageBlock {
  return {
    model: "group/free",
    usage: { input_tokens: 10, output_tokens: 2, cache_read_tokens: 50, cache_write_tokens: 1, reasoning_tokens: 1 },
    craftToolCallIds: [],
    ...overrides,
  };
}

function codexBlock(overrides: Partial<CodexUsageBlock> & { id: string; at: string }): CodexUsageBlock {
  return {
    turnId: "t",
    model: "group/free",
    usage: { input_tokens: 100, output_tokens: 5, cache_read_tokens: 80, cache_write_tokens: 0, reasoning_tokens: 2 },
    craftTurn: false,
    ...overrides,
  };
}

test("dedupeClaude keeps attribution that appears on a later duplicate block", () => {
  const records = dedupeClaude([
    claudeBlock({ id: "r1", at: "2026-12-06T10:00:00Z" }),
    claudeBlock({ id: "r1", at: "2026-12-06T10:05:00Z", plugin: "craft-context" }),
  ]);
  assert.equal(records.length, 1);
  assert.equal(records[0].plugin, "craft-context");
  assert.equal(records[0].at, "2026-12-06T10:00:00Z");
});

test("dedupeClaude keeps a legacy plugin name when no craft bucket applies", () => {
  const records = dedupeClaude([
    claudeBlock({ id: "legacy", at: "2026-12-06T10:00:00Z", plugin: "other-plugin", craftBuckets: [] }),
  ]);
  assert.deepEqual(records[0]?.plugins, ["other-plugin"]);
});

test("dedupeClaude carries per-response craftBuckets into plugins", () => {
  const records = dedupeClaude([
    claudeBlock({ id: "cb", at: "2026-12-06T10:00:00Z", craftBuckets: ["craft-codebase"] }),
    claudeBlock({ id: "both", at: "2026-12-06T10:00:00Z", craftBuckets: ["craft-context", "craft-codebase"] }),
    claudeBlock({ id: "plain", at: "2026-12-06T10:00:00Z", craftBuckets: [] }),
  ]);
  const byId = new Map(records.map((r) => [r.id, r]));
  assert.deepEqual(byId.get("cb")?.plugins, ["craft-codebase"]);
  assert.deepEqual(byId.get("both")?.plugins, ["craft-context", "craft-codebase"]);
  assert.equal(byId.get("plain")?.plugins, undefined);
});

test("dedupeClaude keeps native attribution alongside per-tool detected buckets", () => {
  // A craft-context session that calls a craft-codebase MCP tool must keep
  // BOTH buckets; tool detection must not erase session-level attribution.
  const records = dedupeClaude([
    claudeBlock({
      id: "mixed", at: "2026-12-06T10:00:00Z",
      plugin: "craft-context", craftBuckets: ["craft-codebase"],
    }),
    claudeBlock({
      id: "context-tool", at: "2026-12-06T10:00:00Z",
      plugin: "craft-context", craftBuckets: ["craft-context"],
    }),
    claudeBlock({
      id: "codebase-tool", at: "2026-12-06T10:00:00Z",
      plugin: "craft-codebase", craftBuckets: ["craft-codebase"],
    }),
  ]);
  const byId = new Map(records.map((r) => [r.id, r]));
  assert.deepEqual(byId.get("mixed")?.plugins?.sort(), ["craft-codebase", "craft-context"]);
  assert.deepEqual(byId.get("context-tool")?.plugins, ["craft-context"]);
  assert.deepEqual(byId.get("codebase-tool")?.plugins, ["craft-codebase"]);
});

test("dedupeCodex derives plugins from craftBuckets or the legacy codebase flag", () => {
  const records = dedupeCodex([
    codexBlock({ id: "cb", at: "2026-12-06T10:00:00Z", craftBuckets: ["craft-codebase"] }),
    codexBlock({ id: "flag", at: "2026-12-06T10:00:00Z", craftCodebaseTurn: true }),
    codexBlock({ id: "both", at: "2026-12-06T10:00:00Z", craftTurn: true, craftCodebaseTurn: true }),
    codexBlock({ id: "plain", at: "2026-12-06T10:00:00Z" }),
  ]);
  const byId = new Map(records.map((r) => [r.id, r]));
  assert.deepEqual(byId.get("cb")?.plugins, ["craft-codebase"]);
  assert.deepEqual(byId.get("flag")?.plugins, ["craft-codebase"]);
  assert.deepEqual(byId.get("both")?.plugins, ["craft-codebase", "craft-context"]);
  assert.equal(byId.get("both")?.plugin, "craft-context");
  assert.equal(byId.get("plain")?.plugins, undefined);
});

test("naive summation of duplicate blocks inflates usage and dedupe converges to the true total", () => {
  const blocks = [
    claudeBlock({ id: "r1", at: "2026-12-06T10:05:00Z" }),
    claudeBlock({ id: "r1", at: "2026-12-06T10:00:00Z" }),
    claudeBlock({ id: "r1", at: "2026-12-06T10:03:00Z" }),
    claudeBlock({ id: "r2", at: "2026-12-06T11:00:00Z" }),
  ];
  const naive = blocks.reduce((sum, block) => sum + (block.usage.input_tokens ?? 0), 0);
  const deduped = dedupeClaude(blocks).reduce((sum, record) => sum + (record.usage.input_tokens ?? 0), 0);
  assert.equal(naive, 40); // 4 blocks × 10
  assert.equal(deduped, 20); // 2 real responses × 10
  assert.equal(naive / deduped, 2); // the naive path overcounts by 100%
});

test("dedupeClaude collapses repeated usage blocks to the earliest timestamp", () => {
  const blocks = [
    claudeBlock({ id: "r1", at: "2026-12-06T10:05:00Z" }),
    claudeBlock({ id: "r1", at: "2026-12-06T10:00:00Z" }),
    claudeBlock({ id: "r1", at: "2026-12-06T10:03:00Z" }),
    // A lexically earlier timestamp can be a later instant.
    claudeBlock({ id: "r1", at: "2026-12-06T05:01:00-05:00" }),
    claudeBlock({ id: "r2", at: "2026-12-06T11:00:00Z", plugin: "craft-context" }),
  ];
  const records = dedupeClaude(blocks);
  assert.equal(records.length, 2);
  const first = records.find((r) => r.id === "r1");
  assert.equal(first?.at, "2026-12-06T10:00:00Z");
  assert.ok(!("plugin" in (first as object)));
  const second = records.find((r) => r.id === "r2");
  assert.equal(second?.plugin, "craft-context");
});

test('a repeated Claude block can fill a missing counter but contradictory values stay unknown',()=>{
  const block=claudeBlock({id:'one',at:'2026-12-06T10:00:00Z',logRole:'subagent'});
  assert.equal(dedupeClaude([block,{...block,logRole:'main'}])[0].logRole,undefined);
  assert.equal(dedupeClaude([block,block])[0].logRole,'subagent');
  const [result]=dedupeClaude([{...block,usage:{}},
    {...block,usage:{output_tokens:5,input_tokens:0}},
    {...block,usage:{output_tokens:9,input_tokens:0,cache_read_tokens:1}},
    {...block,usage:{output_tokens:5,cache_read_tokens:1}}]);
  assert.equal(result.at,block.at);assert.equal(result.usage.input_tokens,0);
  assert.equal(result.usage.cache_read_tokens,1);assert.equal(result.usage.output_tokens,undefined);
});

test("dedupeClaude survives an empty list", () => {
  assert.deepEqual(dedupeClaude([]), []);
});

test("dedupeCodex keeps the first row per response_id", () => {
  const records = dedupeCodex([
    codexBlock({ id: "a", at: "2026-12-06T10:00:00Z" }),
    codexBlock({ id: "a", at: "2026-12-06T10:01:00Z", model: "other" }),
    codexBlock({ id: "b", at: "2026-12-06T10:02:00Z", craftTurn: true }),
  ]);
  assert.equal(records.length, 2);
  assert.equal(records[0].model, "group/free");
  assert.equal(records[1].plugin, "craft-context");
});

test("attributionFor requires one consistent attribution across duplicate blocks", () => {
  const attribution = { task: "t", stage: "dev", agent: "a" };
  const consistent = dedupeClaude([
    claudeBlock({ id: "r", at: "2026-12-06T10:00:00Z", attribution }),
    claudeBlock({ id: "r", at: "2026-12-06T10:01:00Z", attribution }),
  ]);
  assert.deepEqual(consistent[0]?.attribution, attribution);
  const conflicting = dedupeClaude([
    claudeBlock({ id: "r", at: "2026-12-06T10:00:00Z", attribution }),
    claudeBlock({ id: "r", at: "2026-12-06T10:01:00Z", attribution: { ...attribution, stage: "rework" } }),
  ]);
  assert.equal(conflicting[0]?.attribution, undefined);
});

test("dedupeCodex on empty input yields empty output", () => {
  assert.deepEqual(dedupeCodex([]), []);
});

test("addUsage accumulates present metrics and leaves unknown ones null", () => {
  const totals = emptyTotals();
  addUsage(totals, { input_tokens: 5, output_tokens: 1 });
  addUsage(totals, { input_tokens: 2, cache_read_tokens: 7 });
  assert.deepEqual(totals, {
    input_tokens: 7,
    output_tokens: 1,
    cache_read_tokens: 7,
    cache_write_tokens: null,
    reasoning_tokens: null,
  });
});

test("emptyTotals and METRIC_KEYS expose the five dimensions", () => {
  assert.deepEqual(Object.keys(emptyTotals()), [...METRIC_KEYS]);
});

test("bucketKey truth table fixes the JS getTimezoneOffset() sign convention", () => {
  // UTC+8 => -480, UTC-5 => +300 (Date#getTimezoneOffset() = minutes WEST of UTC).
  // 2026-12-26T16:30:00Z is 2026-12-27 00:30 in UTC+8 and 11:30 in UTC-5.
  assert.equal(bucketKey("2026-12-26T16:30:00Z", -480, "day"), "2026-12-27");
  assert.equal(bucketKey("2026-12-26T16:30:00Z", -480, "hour"), "2026-12-27T00");
  assert.equal(bucketKey("2026-12-26T16:30:00Z", 300, "day"), "2026-12-26");
  assert.equal(bucketKey("2026-12-26T16:30:00Z", 300, "hour"), "2026-12-26T11");
  // 2026-12-26T05:30:00Z is 13:30 in UTC+8 and 00:30 in UTC-5.
  assert.equal(bucketKey("2026-12-26T05:30:00Z", -480, "day"), "2026-12-26");
  assert.equal(bucketKey("2026-12-26T05:30:00Z", -480, "hour"), "2026-12-26T13");
  assert.equal(bucketKey("2026-12-26T05:30:00Z", 300, "day"), "2026-12-26");
  assert.equal(bucketKey("2026-12-26T05:30:00Z", 300, "hour"), "2026-12-26T00");
});

test("bucketKey buckets by local wall clock, not raw UTC", () => {
  // UTC+8: 2026-12-06T16:30Z is already 2026-12-07 locally.
  assert.equal(bucketKey("2026-12-06T16:30:00Z", -480, "day"), "2026-12-07");
  assert.equal(bucketKey("2026-12-06T16:30:00Z", -480, "hour"), "2026-12-07T00");
  assert.equal(bucketKey("2026-12-06T15:59:00Z", -480, "day"), "2026-12-06");
  assert.equal(bucketKey("2026-12-06T15:59:00Z", -480, "hour"), "2026-12-06T23");
  // UTC-5: same instant is still the previous local day.
  assert.equal(bucketKey("2026-12-06T16:30:00Z", 300, "day"), "2026-12-06");
  assert.equal(bucketKey("2026-12-06T16:30:00Z", 0, "day"), "2026-12-06");
});

test("aggregateOverview groups per bucket and model", () => {
  const records: UsageRecord[] = [
    { host: "claude", id: "1", at: "2026-12-06T10:00:00Z", model: "group/free", usage: { input_tokens: 10 } },
    { host: "claude", id: "2", at: "2026-12-06T10:30:00Z", model: "group/free", usage: { input_tokens: 5 } },
    { host: "codex", id: "3", at: "2026-12-06T11:00:00Z", model: "openai/gpt-6-astra", usage: {} },
  ];
  const rows = aggregateOverview(records, { tzOffsetMinutes: -480, granularity: "day", charsPerToken: 3.5 });
  assert.equal(rows.length, 2);
  assert.deepEqual(rows[0], {
    bucket: "2026-12-06",
    model: "group/free",
    requests: 2,
    tokens: { input_tokens: 15, output_tokens: null, cache_read_tokens: null, cache_write_tokens: null, reasoning_tokens: null },
  });
  assert.deepEqual(rows[1].tokens, emptyTotals());
  assert.equal(rows[1].model, "openai/gpt-6-astra");
});

test("aggregateCraftContext only keeps craft-attributed records", () => {
  const records: UsageRecord[] = [
    { host: "claude", id: "1", at: "2026-12-06T10:00:00Z", model: "m", usage: { output_tokens: 3 } },
    { host: "claude", id: "2", at: "2026-12-06T10:00:00Z", model: "m", usage: { output_tokens: 4 }, plugin: "craft-context" },
    { host: "claude", id: "3", at: "2026-12-06T10:00:00Z", model: "m", usage: {}, plugin: "other" },
  ];
  const rows = aggregateCraftContext(records, { tzOffsetMinutes: 0, granularity: "hour", charsPerToken: 3.5 });
  assert.equal(rows.length, 1);
  assert.equal(rows[0].requests, 1);
  assert.equal(rows[0].tokens.output_tokens, 4);
});

test("aggregateCraftCodebase keeps codebase-attributed records and honors plugins over legacy plugin", () => {
  const records: UsageRecord[] = [
    { host: "claude", id: "plain", at: "2026-12-06T10:00:00Z", model: "m", usage: { output_tokens: 3 } },
    { host: "claude", id: "codebase", at: "2026-12-06T10:00:00Z", model: "m", usage: { output_tokens: 4 }, plugin: "craft-codebase" },
    { host: "codex", id: "codex-codebase", at: "2026-12-06T10:30:00Z", model: "m", usage: { output_tokens: 5 }, plugins: ["craft-codebase"] },
    // plugins is authoritative: legacy plugin says context, plugins says codebase.
    { host: "codex", id: "authoritative", at: "2026-12-06T11:00:00Z", model: "m", usage: { output_tokens: 6 }, plugin: "craft-context", plugins: ["craft-codebase"] },
    { host: "claude", id: "other", at: "2026-12-06T10:00:00Z", model: "m", usage: {}, plugin: "other" },
  ];
  const rows = aggregateCraftCodebase(records, { tzOffsetMinutes: 0, granularity: "hour", charsPerToken: 3.5 });
  const byBucket = new Map(rows.map((row) => [row.bucket, row]));
  assert.equal(byBucket.get("2026-12-06T10")?.requests, 2);
  assert.equal(byBucket.get("2026-12-06T10")?.tokens.output_tokens, 9);
  assert.equal(byBucket.get("2026-12-06T11")?.requests, 1);
  assert.equal(byBucket.get("2026-12-06T11")?.tokens.output_tokens, 6);
  // craft-context records never leak into the codebase bucket.
  assert.ok(!rows.some((row) => row.bucket === "2026-12-06T09"));
});

test("a both-attributed record appears in both craft buckets", () => {
  const shared: UsageRecord = {
    host: "claude",
    id: "shared",
    at: "2026-12-06T10:00:00Z",
    model: "m",
    usage: { input_tokens: 7, output_tokens: 3 },
    plugins: ["craft-context", "craft-codebase"],
  };
  const options = { tzOffsetMinutes: 0, granularity: "day" as const, charsPerToken: 3.5 };
  const contextRows = aggregateCraftContext([shared], options);
  const codebaseRows = aggregateCraftCodebase([shared], options);
  assert.equal(contextRows.length, 1);
  assert.equal(codebaseRows.length, 1);
  assert.deepEqual(contextRows[0].tokens, codebaseRows[0].tokens);
  assert.equal(contextRows[0].requests, 1);
  assert.equal(codebaseRows[0].requests, 1);
  assert.equal(contextRows[0].tokens.input_tokens, 7);
});

test("aggregateCodebaseCost routes plugin-tagged events only and groups by bucket, kind and host", () => {
  const events: ContextCostEvent[] = [
    { host: "claude", at: "2026-12-06T10:00:00Z", kind: "injection", chars: 70, plugin: "craft-codebase" },
    { host: "claude", at: "2026-12-06T10:10:00Z", kind: "injection", chars: 7, plugin: "craft-codebase" },
    { host: "codex", at: "2026-12-06T10:20:00Z", kind: "tool_result", chars: 350, plugin: "craft-codebase" },
    { host: "claude", at: "2026-12-06T10:30:00Z", kind: "injection", chars: 700 },
    { host: "claude", at: "2026-12-06T10:40:00Z", kind: "injection", chars: 700, plugin: "craft-context" },
    { host: "claude", at: "2026-12-07T10:00:00Z", kind: "injection", chars: 35, plugin: "craft-codebase" },
  ];
  const rows = aggregateCodebaseCost(events, { tzOffsetMinutes: 0, granularity: "day", charsPerToken: 3.5 });
  assert.equal(rows.length, 3);
  const injection = rows.find((r) => r.kind === "injection" && r.bucket === "2026-12-06");
  assert.deepEqual(injection, { bucket: "2026-12-06", kind: "injection", host: "claude", count: 2, chars: 77, tokens: 22 });
  const toolResult = rows.find((r) => r.kind === "tool_result");
  assert.deepEqual(toolResult, { bucket: "2026-12-06", kind: "tool_result", host: "codex", count: 1, chars: 350, tokens: 100 });
  assert.deepEqual(rows.find((r) => r.bucket === "2026-12-07"), {
    bucket: "2026-12-07", kind: "injection", host: "claude", count: 1, chars: 35, tokens: 10,
  });
});

test("aggregateContextCost estimates tokens from chars per kind and host", () => {
  const events: ContextCostEvent[] = [
    { host: "claude", at: "2026-12-06T10:00:00Z", kind: "injection", chars: 70 },
    { host: "claude", at: "2026-12-06T10:10:00Z", kind: "injection", chars: 7 },
    { host: "codex", at: "2026-12-06T10:20:00Z", kind: "tool_result", chars: 350 },
    { host: "claude", at: "2026-12-07T10:00:00Z", kind: "injection", chars: 35 },
  ];
  const rows = aggregateContextCost(events, { tzOffsetMinutes: 0, granularity: "day", charsPerToken: 3.5 });
  const injection = rows.find((r) => r.kind === "injection" && r.bucket === "2026-12-06");
  assert.deepEqual(injection, { bucket: "2026-12-06", kind: "injection", host: "claude", count: 2, chars: 77, tokens: 22 });
  const toolResult = rows.find((r) => r.kind === "tool_result");
  assert.equal(toolResult?.tokens, 100);
  assert.equal(rows.filter((r) => r.bucket === "2026-12-07").length, 1);
});

test("aggregateInstructions groups per bucket, path and kind", () => {
  const injections: InstructionInjection[] = [
    { host: "claude", at: "2026-12-06T10:00:00Z", path: "A", kind: "Project", chars: 35 },
    { host: "claude", at: "2026-12-06T11:00:00Z", path: "A", kind: "Project", chars: 36 },
    { host: "claude", at: "2026-12-06T11:00:00Z", path: "B", kind: "AutoMem", chars: 10 },
  ];
  const rows = aggregateInstructions(injections, { tzOffsetMinutes: 0, granularity: "day", charsPerToken: 3.5 });
  assert.equal(rows.length, 2);
  const a = rows.find((r) => r.path === "A");
  assert.deepEqual(a, { bucket: "2026-12-06", path: "A", kind: "Project", count: 2, chars: 71, tokens: 21 });
});

test("hourly aggregation splits same-day responses into hour buckets", () => {
  const records: UsageRecord[] = [
    { host: "claude", id: "1", at: "2026-12-06T09:30:00Z", model: "m", usage: { input_tokens: 1 } },
    { host: "claude", id: "2", at: "2026-12-06T10:30:00Z", model: "m", usage: { input_tokens: 1 } },
  ];
  const rows = aggregateOverview(records, { tzOffsetMinutes: 0, granularity: "hour", charsPerToken: 3.5 });
  assert.deepEqual(rows.map((r) => r.bucket), ["2026-12-06T09", "2026-12-06T10"]);
});




test("dedupeClaude promotes a native craft-context plugin attribution", () => {
  const records = dedupeClaude([
    claudeBlock({ id: "ctx-native", at: "2026-12-06T10:00:00Z", plugin: "craft-context", craftBuckets: [] }),
  ]);
  assert.deepEqual(records[0]?.plugins, ["craft-context"]);
});

test("dedupeClaude promotes a native craft-super-code plugin attribution", () => {
  const records = dedupeClaude([
    claudeBlock({ id: "sc-native", at: "2026-12-06T10:00:00Z", plugin: "craft-super-code", craftBuckets: [] }),
  ]);
  assert.deepEqual(records[0]?.plugins, ["craft-super-code"]);
});

test("dedupeClaude keeps craft-super-code skill attribution alongside other buckets", () => {
  const records = dedupeClaude([
    claudeBlock({ id: "sc", at: "2026-12-06T10:00:00Z", plugin: "craft-super-code", craftBuckets: [] }),
    claudeBlock({ id: "sc-mixed", at: "2026-12-06T10:00:00Z", plugin: "craft-super-code", craftBuckets: ["craft-context"] }),
  ]);
  const byId = new Map(records.map((record) => [record.id, record]));
  assert.deepEqual(byId.get("sc")?.plugins?.sort(), ["craft-super-code"]);
  assert.deepEqual(byId.get("sc-mixed")?.plugins?.sort(), ["craft-context", "craft-super-code"]);
});

test("aggregateCraftSuperCode keeps only super-code-attributed response tokens", () => {
  const options = { tzOffsetMinutes: 0, granularity: "daily" as const };
  const rows = aggregateCraftSuperCode([
    { host: "claude", id: "a", at: "2026-12-06T10:00:00Z", model: "m", usage: { input_tokens: 1 }, plugins: ["craft-super-code"] },
    { host: "claude", id: "b", at: "2026-12-06T10:00:00Z", model: "m", usage: { input_tokens: 1 }, plugins: ["craft-context"] },
    { host: "claude", id: "c", at: "2026-12-06T10:00:00Z", model: "m", usage: { input_tokens: 1 }, plugin: "craft-super-code" },
  ], options);
  assert.equal(rows[0]?.tokens.input_tokens, 2);
});
