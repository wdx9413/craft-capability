/**
 * Configurable per-million-token pricing table for `craft-usage` cost estimates.
 *
 * Output is always explicitly labeled as an estimate (`est_usd`). Unknown models
 * yield `usd: null` (`unpriced`) rather than guessing. Users can override or
 * extend prices via `~/.craft/pricing.json` (or `CRAFT_PRICING_FILE`).
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { MetricTotals } from "./aggregate.ts";

export interface ModelPricePerMillion {
  readonly input: number;
  readonly output: number;
  readonly cache_read?: number;
  readonly cache_write?: number;
  readonly reasoning?: number;
}

export type PricingTable = Readonly<Record<string, ModelPricePerMillion>>;

/** Built-in reference USD / 1M token prices (longest-prefix matched). */
export const DEFAULT_PRICING_TABLE: PricingTable = {
  "claude-opus-4-6": { input: 5.0, output: 25.0, cache_read: 0.5, cache_write: 6.25 },
  "claude-opus-4-5": { input: 5.0, output: 25.0, cache_read: 0.5, cache_write: 6.25 },
  "claude-opus-4": { input: 15.0, output: 75.0, cache_read: 1.5, cache_write: 18.75 },
  "claude-sonnet-4-6": { input: 3.0, output: 15.0, cache_read: 0.3, cache_write: 3.75 },
  "claude-sonnet-4-5": { input: 3.0, output: 15.0, cache_read: 0.3, cache_write: 3.75 },
  "claude-sonnet-4": { input: 3.0, output: 15.0, cache_read: 0.3, cache_write: 3.75 },
  "claude-3-7-sonnet": { input: 3.0, output: 15.0, cache_read: 0.3, cache_write: 3.75 },
  "claude-3-5-sonnet": { input: 3.0, output: 15.0, cache_read: 0.3, cache_write: 3.75 },
  "claude-haiku-4-5": { input: 1.0, output: 5.0, cache_read: 0.1, cache_write: 1.25 },
  "claude-haiku-4": { input: 0.8, output: 4.0, cache_read: 0.08, cache_write: 1.0 },
  "claude-3-5-haiku": { input: 0.8, output: 4.0, cache_read: 0.08, cache_write: 1.0 },
  "gpt-5-mini": { input: 0.25, output: 2.0, cache_read: 0.025 },
  "gpt-5-nano": { input: 0.05, output: 0.4, cache_read: 0.005 },
  "gpt-5-codex": { input: 1.25, output: 10.0, cache_read: 0.125 },
  "gpt-5": { input: 1.25, output: 10.0, cache_read: 0.125 },
  "gpt-4.1-mini": { input: 0.4, output: 1.6, cache_read: 0.1 },
  "gpt-4.1": { input: 2.0, output: 8.0, cache_read: 0.5 },
  "o3-mini": { input: 1.1, output: 4.4, cache_read: 0.55 },
  "o3": { input: 2.0, output: 8.0, cache_read: 0.5 },
  "o4-mini": { input: 1.1, output: 4.4, cache_read: 0.275 },
  "gemini-2.5-pro": { input: 1.25, output: 10.0, cache_read: 0.3125 },
  "gemini-2.5-flash": { input: 0.15, output: 0.6, cache_read: 0.0375 },
  "gemini-4-carbon": { input: 2.5, output: 15.0, cache_read: 0.625 },
  "gemini-4-neon": { input: 0.5, output: 3.0, cache_read: 0.125 },
  "deepseek-reasoner": { input: 0.55, output: 2.19, cache_read: 0.14 },
  "deepseek-r1": { input: 0.55, output: 2.19, cache_read: 0.14 },
  "deepseek-chat": { input: 0.27, output: 1.1, cache_read: 0.07 },
  "deepseek-v3": { input: 0.27, output: 1.1, cache_read: 0.07 },
};

export function loadPricingTable(env: Record<string, string | undefined> = process.env): PricingTable {
  const customPath = env.CRAFT_PRICING_FILE || path.join(os.homedir(), ".craft", "pricing.json");
  try {
    if (!fs.existsSync(customPath)) return DEFAULT_PRICING_TABLE;
    const raw = JSON.parse(fs.readFileSync(customPath, "utf8")) as Record<string, unknown>;
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return DEFAULT_PRICING_TABLE;
    const merged: Record<string, ModelPricePerMillion> = { ...DEFAULT_PRICING_TABLE };
    for (const [k, v] of Object.entries(raw)) {
      if (!v || typeof v !== "object" || Array.isArray(v)) continue;
      const rec = v as Record<string, unknown>;
      if (typeof rec.input === "number" && typeof rec.output === "number") {
        merged[k.toLowerCase()] = {
          input: rec.input,
          output: rec.output,
          ...(typeof rec.cache_read === "number" ? { cache_read: rec.cache_read } : {}),
          ...(typeof rec.cache_write === "number" ? { cache_write: rec.cache_write } : {}),
          ...(typeof rec.reasoning === "number" ? { reasoning: rec.reasoning } : {}),
        };
      }
    }
    return merged;
  } catch {
    return DEFAULT_PRICING_TABLE;
  }
}

export function matchModelPrice(model: string, table: PricingTable): { key: string; price: ModelPricePerMillion } | null {
  const normalized = model.trim().toLowerCase().replace(/^[^/]+\//u, "");
  if (!normalized || normalized === "(unknown)") return null;
  if (Object.hasOwn(table, normalized)) return { key: normalized, price: table[normalized]! };
  let bestKey: string | null = null;
  for (const key of Object.keys(table)) {
    const k = key.toLowerCase();
    // Require a segment boundary after prefix so e.g. `o3-mini` or `gpt-5-mini` never silently falls back to `o3`/`gpt-5`
    // unless that suffix is purely a date/version/effort tag.
    if (normalized === k || normalized.startsWith(`${k}-`) || normalized.startsWith(`${k}.`) || normalized.startsWith(`${k}_`)) {
      const suffix = normalized.slice(k.length + 1);
      // Do not match a base model key onto a distinct smaller/cheaper tier suffix (mini/nano/flash/lite/haiku) if not in key.
      if (suffix && /^(?:mini|nano|flash|lite|haiku)(?:$|[-._])/u.test(suffix) && !/(?:mini|nano|flash|lite|haiku)/u.test(k)) {
        continue;
      }
      if (!bestKey || k.length > bestKey.length) bestKey = key;
    }
  }
  return bestKey ? { key: bestKey, price: table[bestKey]! } : null;
}

export function estimateCostUsd(
  model: string,
  totals: Partial<MetricTotals>,
  table: PricingTable = DEFAULT_PRICING_TABLE,
): { readonly usd: number | null; readonly matched: string | null } {
  const hit = matchModelPrice(model, table);
  if (!hit) return { usd: null, matched: null };
  const p = hit.price;
  const rawInput = Math.max(0, totals.input_tokens ?? 0);
  const rawOutput = Math.max(0, totals.output_tokens ?? 0);
  const cacheRead = Math.max(0, totals.cache_read_tokens ?? 0);
  const cacheWrite = Math.max(0, totals.cache_write_tokens ?? 0);
  const reasoning = Math.max(0, totals.reasoning_tokens ?? 0);
  // OpenAI/Codex reports `cached_input_tokens` inside `input_tokens` and `reasoning_output_tokens` inside `output_tokens`.
  // Avoid double-charging those overlapping subsets for OpenAI-family models.
  const isOpenAiFamily = /^(?:gpt-|o[134](?:$|[-._]))/u.test(hit.key);
  const billableInput = isOpenAiFamily && cacheRead <= rawInput ? rawInput - cacheRead : rawInput;
  const billableOutput = isOpenAiFamily && reasoning <= rawOutput ? rawOutput - reasoning : rawOutput;

  const usd =
    (billableInput * p.input
      + billableOutput * p.output
      + cacheRead * (p.cache_read ?? p.input * 0.25)
      + cacheWrite * (p.cache_write ?? p.input * 1.25)
      + reasoning * (p.reasoning ?? p.output)) / 1_000_000;
  return { usd: Number(usd.toFixed(6)), matched: hit.key };
}
