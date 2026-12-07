import assert from "node:assert/strict";
import { test } from "node:test";
import {
  addUsage,
  aggregateContextCost,
  aggregateCraftContext,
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
