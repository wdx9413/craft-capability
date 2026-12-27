import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { loadPriceHistory } from '../price-history.ts';

test('historical snapshots preserve pricing provenance and reject non-string metadata', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'price-history-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'rates.json');
  const effective = '2026-01-01T00:00:00.000Z';
  const rates = { demo: { input: 1, output: 2, source: 'fixture', effective_from: effective } };
  fs.writeFileSync(file, JSON.stringify([{ effective, rates }]));
  assert.deepEqual(loadPriceHistory(file), [{ effective, rates }]);
  fs.writeFileSync(file, JSON.stringify([{ effective, rates: { demo: { ...rates.demo, source: 1 } } }]));
  assert.throws(() => loadPriceHistory(file), /Invalid rate metadata/);
});
import {
  DEFAULT_PRICING_TABLE,
  estimateCostUsd,
  getPricingSourceInfo,
  loadPricingTable,
  matchModelPrice,
  PRICING_NOTE,
} from "../pricing.ts";

test("estimateCostUsd charges reasoning/thinking tokens once for both Claude and OpenAI", () => {
  // Claude: thinking_tokens (20) is a subset of output_tokens (100).
  // Without a separate reasoning rate, total = 1M input * 5 + 1M output * 25 (NOT 26!).
  const opus = { input_tokens: 1_000_000, output_tokens: 1_000_000, reasoning_tokens: 1_000_000 };
  assert.equal(estimateCostUsd("claude-opus-4-6", opus).usd, 5 + 25);
  // Claude thinking charged at same output rate -> exact rawOutput * output, zero double charge.
  assert.deepEqual(estimateCostUsd("claude-sonnet-5-5", { output_tokens: 100, reasoning_tokens: 40 }),
    { usd: (60 * 10 + 40 * 10) / 1e6, matched: "claude-sonnet-5-5" });
  // Explicit separate reasoning rate splits billable output vs reasoning.
  const custom = { "my-model": { input: 2, output: 10, reasoning: 20 } };
  assert.equal(estimateCostUsd("my-model", { input_tokens: 1_000_000, output_tokens: 1_000_000, reasoning_tokens: 400_000 }, custom).usd,
    2 + 0.6 * 10 + 0.4 * 20);
  // OpenAI reasoning_output_tokens is also a subset of output_tokens:
  // (100*1.25 + 50*10 + 50*10) / 1e6 = 0.001125.
  assert.deepEqual(estimateCostUsd("gpt-5", { input_tokens: 100, output_tokens: 100, reasoning_tokens: 50 }),
    { usd: 0.001125, matched: "gpt-5" });
});

test("estimateCostUsd handles input/cache overlap and cache fallback rates per family", () => {
  // OpenAI: cached_input_tokens is inside input_tokens -> bill 200k non-cached input, 800k output, 200k reasoning.
  const openai = estimateCostUsd("openai/gpt-5", {
    input_tokens: 1_000_000,
    output_tokens: 1_000_000,
    cache_read_tokens: 800_000,
    reasoning_tokens: 200_000,
  });
  // 200k*1.25 + 800k*10 + 800k*0.125 + 200k*10 = 0.25 + 8 + 0.1 + 2 = 10.35
  assert.equal(openai.usd, 10.35);

  // Claude: input_tokens excludes cache_read and cache_write -> do NOT subtract cacheRead from input.
  const claude = estimateCostUsd("anthropic/claude-opus-5-5", {
    input_tokens: 1_000_000,
    output_tokens: 1_000_000,
    cache_read_tokens: 1_000_000,
    cache_write_tokens: 1_000_000,
    reasoning_tokens: 300_000,
  });
  assert.equal(claude.usd, 4 + 20 + 0.2 + 5);

  // Missing cache_read/cache_write prices fall back to input*0.25 / input*1.25.
  const fallback = estimateCostUsd("m", {
    input_tokens: 1_000_000, output_tokens: 1_000_000, cache_read_tokens: 1_000_000, cache_write_tokens: 1_000_000, reasoning_tokens: 2_000_000,
  }, { m: { input: 4, output: 20 } });
  // Reasoning cannot account for more than the measured output, even with a separate rate.
  assert.equal(fallback.usd, 4 + 20 + 1 + 5);
  assert.equal(estimateCostUsd("m", { output_tokens: 1_000_000, reasoning_tokens: 2_000_000 },
    { m: { input: 4, output: 20, reasoning: 8 } }).usd, 8);
  assert.equal(estimateCostUsd("gpt-5", { input_tokens: 1_000_000, cache_read_tokens: 2_000_000 }).usd, 0.125);
  assert.equal(estimateCostUsd("gpt-5", {}).usd, null);
  // Invalid counters cannot establish a measured zero price.
  assert.equal(estimateCostUsd("m", { input_tokens: -50, output_tokens: -5 }, { m: { input: 4, output: 20 } }).usd, null);
});

test("estimateCostUsd preserves the optional options argument and unpriced return shape", () => {
  assert.deepEqual(estimateCostUsd("claude-opus-5-5", { input_tokens: 1_000_000 }, DEFAULT_PRICING_TABLE, { at: "2026-12-26T00:00:00Z" }),
    { usd: 4, matched: "claude-opus-5-5" });
  assert.deepEqual(estimateCostUsd("unknown-model-xyz", { input_tokens: 1_000_000 }),
    { usd: null, matched: null });
});

test("matchModelPrice strips brackets and provider prefixes and refuses cross-version fallbacks", () => {
  assert.equal(matchModelPrice(" [1m] anthropic/Claude-Sonnet-5-5[1m] ", DEFAULT_PRICING_TABLE)?.key, "claude-sonnet-5-5");
  assert.equal(matchModelPrice("claude-sonnet-4-5-20250929", DEFAULT_PRICING_TABLE)?.key, "claude-sonnet-4-5");
  assert.equal(matchModelPrice("claude-opus-5-5-high", DEFAULT_PRICING_TABLE), null);
  assert.equal(matchModelPrice("claude-sonnet-5-5.2", DEFAULT_PRICING_TABLE)?.key, "claude-sonnet-5-5");
  assert.equal(matchModelPrice("gpt-5-mini-2026-01", DEFAULT_PRICING_TABLE)?.key, "gpt-5-mini");
  assert.equal(matchModelPrice("gpt-5-mini-2026-01-15", DEFAULT_PRICING_TABLE)?.key, "gpt-5-mini");
  assert.equal(matchModelPrice("gpt-5-20260230", DEFAULT_PRICING_TABLE), null);
  assert.equal(matchModelPrice("private/gpt-5", DEFAULT_PRICING_TABLE), null);
  assert.equal(matchModelPrice("local.2", { local: { input: 2, output: 3 } })?.key, "local");
  assert.equal(matchModelPrice("claude-opus-5-5-v1", DEFAULT_PRICING_TABLE)?.key, "claude-opus-5-5");

  // Must NOT match across versions or cheaper tiers:
  assert.equal(matchModelPrice("claude-sonnet-5-5", { "claude-sonnet-4": { input: 3, output: 15 }, "claude-sonnet-4-5": { input: 3, output: 15 } }), null);
  assert.equal(matchModelPrice("gpt-5.1", { "gpt-5": DEFAULT_PRICING_TABLE["gpt-5"]! }), null);
  assert.equal(matchModelPrice("gpt-5.1-codex-mini", DEFAULT_PRICING_TABLE), null);
  assert.equal(matchModelPrice("gpt-5.5", { "gpt-5": DEFAULT_PRICING_TABLE["gpt-5"]! }), null);
  assert.equal(matchModelPrice("(unknown)", DEFAULT_PRICING_TABLE), null);
  assert.equal(matchModelPrice("", DEFAULT_PRICING_TABLE), null);
  assert.equal(matchModelPrice("[1m]", DEFAULT_PRICING_TABLE), null);

  // Longest matching key wins when both a short key and a longer key match.
  const table = { m: { input: 1, output: 1 }, "m-20260101": { input: 2, output: 2 } };
  assert.equal(matchModelPrice("m-20260101", table)?.key, "m-20260101");
  const versioned = { "m-v1": table.m, m: table.m };
  assert.equal(matchModelPrice("m-v1.2", versioned)?.key, "m-v1");
  assert.equal(matchModelPrice("m-v1.2", { m: table.m, "m-v1": table.m })?.key, "m-v1");
});

test("Claude 5.x reference entries are explicit and unverified model families remain unpriced", () => {
  assert.equal(estimateCostUsd("claude-opus-5-5", { input_tokens: 1_000_000, output_tokens: 1_000_000 }).usd, 24);
  assert.equal(estimateCostUsd("claude-sonnet-5-5", { input_tokens: 1_000_000, output_tokens: 1_000_000 }).usd, 12);
  assert.equal(estimateCostUsd("claude-haiku-5-5", { input_tokens: 1_000_000, output_tokens: 1_000_000 }).usd, 0.6);
  assert.equal(estimateCostUsd("claude-fable-5-2", { input_tokens: 1_000_000, output_tokens: 1_000_000 }).usd, 48);
  for (const model of ["gpt-5.1", "gpt-5.1-codex", "gpt-5-codex", "gpt-5-codex-mini", "gemini-3-pro", "gemini-4-carbon", "gemini-4-neon"]) {
    assert.equal(estimateCostUsd(model, { input_tokens: 1_000_000 }).usd, null, `${model} must stay unpriced`);
  }
});

test("custom pricing files preserve metadata, validate finite non-negative rates and report provenance", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "craft-pricing-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, "pricing.json");
  const env = { CRAFT_PRICING_FILE: file };

  assert.equal(getPricingSourceInfo({ CRAFT_PRICING_FILE: path.join(dir, "missing.json") }).source, "built-in");
  fs.writeFileSync(file, JSON.stringify({
    "my-new-model": { input: 1, output: 2, cache_read: 0.1, cache_write: 1.25, reasoning: 3, effective_from: "2026-12-01", source: "user-contract" },
    "bad-negative": { input: -1, output: 5 },
    "bad-nan": { input: null, output: 5 },
    "bad-string": { input: "1", output: 5 },
    "only-input": { input: 1 },
    "not-object": 42,
  }));
  const table = loadPricingTable(env);
  assert.equal(table["my-new-model"]?.input, 1);
  assert.equal(table["my-new-model"]?.source, "user-contract");
  assert.equal(table["my-new-model"]?.effective_from, "2026-12-01");
  assert.equal("bad-negative" in table, false);
  assert.equal("bad-nan" in table, false);
  assert.equal("bad-string" in table, false);
  assert.equal("only-input" in table, false);
  assert.equal("not-object" in table, false);
  // Built-ins are preserved alongside custom entries.
  assert.ok(table["claude-opus-5-5"]);

  const info = getPricingSourceInfo(env);
  assert.equal(info.source, "custom-file");
  assert.equal(info.path, file);
  assert.equal(info.effective_from, "2026-12-01");
  assert.equal(info.note, PRICING_NOTE);

  // A rejected override must not change the provenance or silently assume cache rates.
  fs.writeFileSync(file, JSON.stringify({ bad: { input: 1, output: 1, cache_read: -1, effective_from: "2026-01-01" } }));
  assert.equal(getPricingSourceInfo(env).source, "built-in");
  assert.deepEqual(loadPricingTable(env), DEFAULT_PRICING_TABLE);
  fs.writeFileSync(file, JSON.stringify({ m: { input: 1, output: 1 } }));
  assert.equal(getPricingSourceInfo(env).effective_from, undefined);

  // Invalid JSON or non-object top level falls back safely to built-in.
  fs.writeFileSync(file, "{broken");
  assert.equal(getPricingSourceInfo(env).source, "built-in");
  assert.deepEqual(loadPricingTable(env), DEFAULT_PRICING_TABLE);
  fs.writeFileSync(file, "[1,2]");
  assert.equal(getPricingSourceInfo(env).source, "built-in");
  assert.deepEqual(loadPricingTable(env), DEFAULT_PRICING_TABLE);
});
