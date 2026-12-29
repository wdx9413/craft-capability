/**
 * Configurable per-million-token pricing table for `craft-usage` cost estimates.
 *
 * All built-in entries are REFERENCE LIST-PRICE ESTIMATES in USD / 1M tokens,
 * NOT authoritative billing truth. Source labels identify the reference, not a
 * live price check. Unlisted models yield `usd: null` (`unpriced`). Override via
 * `~/.craft/pricing.json` (or `CRAFT_PRICING_FILE`).
 *
 * Cost formula (see `estimateCostUsd`):
 *   billableInput  = rawInput  - min(rawInput, cacheRead) [OpenAI family only]
 *   billableOutput = rawOutput - min(rawOutput, reasoning) [all families]
 *   usd = (billableInput * input + billableOutput * output
 *          + cacheRead * (cache_read ?? input * 0.25)
 *          + cacheWrite * (cache_write ?? input * 1.25)
 *          + reasoning * (reasoning_rate ?? output)) / 1_000_000
 *
 * Anthropic's `input_tokens` excludes `cache_read_input_tokens` and
 * `cache_creation_input_tokens`, so cacheRead is NOT subtracted from rawInput
 * for Claude; OpenAI/Codex reports `cached_input_tokens` inside `input_tokens`,
 * so it IS subtracted there. For both families `reasoning_tokens` /
 * `thinking_tokens` is a subset of `output_tokens`, so it is subtracted from
 * rawOutput before charging; if no separate `reasoning` rate is set, reasoning
 * is charged at the output rate with no double charge.
 */
import { createHash } from 'node:crypto';
import { normalizeTokens, rawTokens, type MeasurementState } from './metering.ts';
import { requestTiming, providerEvidence } from './request-metadata.ts';
import type { UsageRecord, HostName } from './types.ts';
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { MetricTotals } from "./aggregate.ts";
import { normalizeModel } from "./transcripts.ts";

export interface ModelPricePerMillion {
  readonly input: number;
  readonly output: number;
  readonly cache_read?: number;
  readonly cache_write?: number;
  readonly reasoning?: number;
  /** Optional provenance: ISO date from which this reference price applies. */
  readonly effective_from?: string;
  /** Optional provenance: source URL or label. */
  readonly source?: string;
}

export type PricingTable = Readonly<Record<string, ModelPricePerMillion>>;

const ANTHROPIC_PRICING = "https://claude.com/pricing#api";

/** Local reference estimates in USD / 1M tokens. No live verification or billing authority. */
export const DEFAULT_PRICING_TABLE: PricingTable = {
  // Claude 5.5 / 5.6 / Fable 5.2 reference list prices.
  "claude-opus-5-6": { input: 4.0, output: 20.0, cache_read: 0.2, cache_write: 5.0, source: ANTHROPIC_PRICING },
  "claude-opus-5-5": { input: 4.0, output: 20.0, cache_read: 0.2, cache_write: 5.0, source: ANTHROPIC_PRICING },
  "claude-sonnet-5-6": { input: 2.0, output: 10.0, cache_read: 0.1, cache_write: 2.5, source: ANTHROPIC_PRICING },
  "claude-sonnet-5-5": { input: 2.0, output: 10.0, cache_read: 0.1, cache_write: 2.5, source: ANTHROPIC_PRICING },
  "claude-haiku-5-5": { input: 0.1, output: 0.5, cache_read: 0.01, cache_write: 0.125, source: ANTHROPIC_PRICING },
  "claude-fable-5-2": { input: 8.0, output: 40.0, cache_read: 0.2, cache_write: 10.0, source: ANTHROPIC_PRICING },
  // Claude 5 / 4 / 3 legacy reference tiers.
  "claude-sonnet-5": { input: 2.0, output: 10.0, cache_read: 0.2, cache_write: 2.5, source: ANTHROPIC_PRICING },
  "claude-opus-5": { input: 5.0, output: 25.0, cache_read: 0.5, cache_write: 6.25, source: ANTHROPIC_PRICING },
  "claude-fable-5": { input: 10.0, output: 50.0, cache_read: 1.0, cache_write: 12.5, source: ANTHROPIC_PRICING },
  "claude-opus-4-8": { input: 5.0, output: 25.0, cache_read: 0.5, cache_write: 6.25, source: ANTHROPIC_PRICING },
  "claude-opus-4-7": { input: 5.0, output: 25.0, cache_read: 0.5, cache_write: 6.25, source: ANTHROPIC_PRICING },
  "claude-opus-4-6": { input: 5.0, output: 25.0, cache_read: 0.5, cache_write: 6.25, source: ANTHROPIC_PRICING },
  "claude-opus-4-5": { input: 5.0, output: 25.0, cache_read: 0.5, cache_write: 6.25, source: ANTHROPIC_PRICING },
  "claude-opus-4": { input: 15.0, output: 75.0, cache_read: 1.5, cache_write: 18.75 },
  "claude-sonnet-4-6": { input: 3.0, output: 15.0, cache_read: 0.3, cache_write: 3.75, source: ANTHROPIC_PRICING },
  "claude-sonnet-4-5": { input: 3.0, output: 15.0, cache_read: 0.3, cache_write: 3.75, source: ANTHROPIC_PRICING },
  "claude-sonnet-4": { input: 3.0, output: 15.0, cache_read: 0.3, cache_write: 3.75 },
  "claude-3-7-sonnet": { input: 3.0, output: 15.0, cache_read: 0.3, cache_write: 3.75 },
  "claude-3-5-sonnet": { input: 3.0, output: 15.0, cache_read: 0.3, cache_write: 3.75 },
  "claude-haiku-4-5": { input: 1.0, output: 5.0, cache_read: 0.1, cache_write: 1.25, source: ANTHROPIC_PRICING },
  "claude-haiku-4": { input: 0.8, output: 4.0, cache_read: 0.08, cache_write: 1.0 },
  "claude-3-5-haiku": { input: 0.8, output: 4.0, cache_read: 0.08, cache_write: 1.0 },
  // OpenAI / DeepSeek / Gemini reference tiers. Unverified newer families are left unpriced.
  "gpt-5-mini": { input: 0.25, output: 2.0, cache_read: 0.025 },
  "gpt-5-nano": { input: 0.05, output: 0.4, cache_read: 0.005 },
  "gpt-5": { input: 1.25, output: 10.0, cache_read: 0.125 },
  "gpt-4.1-mini": { input: 0.4, output: 1.6, cache_read: 0.1 },
  "gpt-4.1": { input: 2.0, output: 8.0, cache_read: 0.5 },
  "o3-mini": { input: 1.1, output: 4.4, cache_read: 0.55 },
  "o3": { input: 2.0, output: 8.0, cache_read: 0.5 },
  "o4-mini": { input: 1.1, output: 4.4, cache_read: 0.275 },
  "gemini-2.5-pro": { input: 1.25, output: 10.0, cache_read: 0.3125 },
  "gemini-2.5-flash": { input: 0.15, output: 0.6, cache_read: 0.0375 },
  "deepseek-reasoner": { input: 0.55, output: 2.19, cache_read: 0.14 },
  "deepseek-r1": { input: 0.55, output: 2.19, cache_read: 0.14 },
  "deepseek-chat": { input: 0.27, output: 1.1, cache_read: 0.07 },
  "deepseek-v3": { input: 0.27, output: 1.1, cache_read: 0.07 },
};

export interface PricingSourceInfo {
  readonly source: "built-in" | "custom-file";
  readonly path: string | null;
  readonly note: string;
  readonly effective_from?: string;
}

export const PRICING_NOTE =
  "Costs are reference list-price estimates (USD), not authoritative provider bills. " +
  "Unverified models remain unpriced (usd: null); override rates via CRAFT_PRICING_FILE or ~/.craft/pricing.json.";

/** Provenance of the active pricing table (built-in or custom file). */
export function getPricingSourceInfo(env: Record<string, string | undefined> = process.env): PricingSourceInfo {
  return readPricing(env).info;
}

export function loadPricingTable(env: Record<string, string | undefined> = process.env): PricingTable {
  return readPricing(env).table;
}

function nonNegativeRate(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;
}

/** Only accepted overrides contribute to the source reported for this snapshot. */
export function readPricing(env: Record<string, string | undefined>): { table: PricingTable; info: PricingSourceInfo } {
  const builtIn = { table: DEFAULT_PRICING_TABLE, info: { source: "built-in", path: null, note: PRICING_NOTE } } as const;
  const customPath = env.CRAFT_PRICING_FILE || path.join(os.homedir(), ".craft", "pricing.json");
  try {
    if (!fs.existsSync(customPath)) return builtIn;
    const raw: unknown = JSON.parse(fs.readFileSync(customPath, "utf8"));
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return builtIn;
    const custom: Record<string, ModelPricePerMillion> = Object.create(null);
    for (const [k, v] of Object.entries(raw)) {
      if (!v || typeof v !== "object" || Array.isArray(v)) continue;
      const rec = v as Record<string, unknown>;
      const input = nonNegativeRate(rec.input);
      const output = nonNegativeRate(rec.output);
      if (input === undefined || output === undefined) continue;
      if (["cache_read", "cache_write", "reasoning"].some(key => key in rec && nonNegativeRate(rec[key]) === undefined)) continue;
      const cacheRead = nonNegativeRate(rec.cache_read);
      const cacheWrite = nonNegativeRate(rec.cache_write);
      const reasoning = nonNegativeRate(rec.reasoning);
      custom[k.trim().toLowerCase()] = {
        input,
        output,
        ...(cacheRead !== undefined ? { cache_read: cacheRead } : {}),
        ...(cacheWrite !== undefined ? { cache_write: cacheWrite } : {}),
        ...(reasoning !== undefined ? { reasoning } : {}),
        ...(typeof rec.effective_from === "string" ? { effective_from: rec.effective_from } : {}),
        ...(typeof rec.source === "string" ? { source: rec.source } : {}),
      };
    }
    const entries = Object.values(custom);
    if (!entries.length) return builtIn;
    const [effective_from] = entries.map(entry => entry.effective_from).filter(Boolean).sort();
    return { table: { ...DEFAULT_PRICING_TABLE, ...custom },
      info: { source: "custom-file", path: customPath, note: PRICING_NOTE, ...(effective_from ? { effective_from } : {}) } };
  } catch {
    return builtIn;
  }
}

function isVersionSuffix(key: string, suffix: string): boolean {
  if (/^-v\d+(?:\.\d+)*$/u.test(suffix)) return true;
  // GPT and Gemini minor versions can be different products with different rates.
  if (/^\.\d+$/u.test(suffix)) return !/^(?:gpt|gemini)-/u.test(key);
  const date = suffix.replace(/^-(\d{4})(\d{2})(\d{2})$/u, "-$1-$2-$3");
  if (!/^-\d{4}-\d{2}(?:-\d{2})?$/u.test(date)) return false;
  const parsed = new Date(date.slice(1));
  return Number.isFinite(parsed.getTime()) && parsed.toISOString().startsWith(date.slice(1));
}

/** Only strip recognized provider prefixes and explicit revision tags. */
export function matchModelPrice(model: string, table: PricingTable): { key: string; price: ModelPricePerMillion } | null {
  const normalized = normalizeModel(model).toLowerCase().replace(/^(?:anthropic|openai|google)\//u, "");
  if (!normalized || normalized === "(unknown)") return null;
  if (Object.hasOwn(table, normalized)) return { key: normalized, price: table[normalized]! };
  let bestKey: string | null = null;
  for (const key of Object.keys(table)) {
    const k = key.toLowerCase();
    if (!normalized.startsWith(k) || !isVersionSuffix(k, normalized.slice(k.length))) continue;
    if (!bestKey || k.length > bestKey.length) bestKey = key;
  }
  return bestKey ? { key: bestKey, price: table[bestKey]! } : null;
}

export function estimateCostUsd(
  model: string,
  totals: Partial<MetricTotals>,
  table: PricingTable = DEFAULT_PRICING_TABLE,
  options?: { readonly at?: string; readonly host?: HostName },
): { readonly usd: number | null; readonly matched: string | null } {
  // Legacy callers without a host only have the model family to disambiguate cache semantics.
  const host = options?.host ?? (/^(?:(?:openai|google)\/)?(?:gpt-|gemini-|o[134](?:$|[-._]))/iu.test(model) ? 'codex' : 'claude');
  const usage = Object.fromEntries(Object.entries(totals).filter(([, n]) => n != null));
  const { estimatedUsd, matched } = estimateRequest({ host, model, usage }, table);
  return { usd: estimatedUsd === null ? null : Number(estimatedUsd.toFixed(6)), matched };
}

export function estimateRequest(row: Pick<UsageRecord, 'host' | 'model' | 'usage' | 'inputKind' | 'outputKind'>, table: PricingTable) {
  const normalized = normalizeTokens(row);
  const hit = matchModelPrice(row.model, table);
  const unknown = { normalized, estimatedUsd: null, matched: hit?.key ?? null, estimateState: 'unknown' as const };
  if (!hit) return unknown;
  const p = hit.price;
  const t = normalized;
  let micros: number | null = null;
  function charge(tokens: number | null, rate: number) {
    if (tokens !== null) micros = (micros ?? 0) + tokens * rate;
  }
  const inclusive = row.host !== 'claude' && row.inputKind !== 'separate' && t.total_input_tokens !== null;
  let remaining = inclusive ? t.total_input_tokens! : Infinity;
  for (const [tokens, rate] of [[t.cache_read_tokens, p.cache_read ?? p.input * 0.25],
    [t.cache_write_tokens, p.cache_write ?? p.input * 1.25]] as const) {
    if (tokens === null) continue;
    const billed = Math.min(tokens, remaining);
    charge(billed, rate);
    remaining -= billed;
  }
  // Unsplit observed totals use the ordinary rate, with partial pricing explicitly marked.
  charge(inclusive ? remaining : t.uncached_input_tokens, p.input);
  const output = t.total_output_tokens;
  const reasoning = t.reasoning_tokens === null ? null : Math.min(output ?? Infinity, t.reasoning_tokens);
  charge(reasoning, p.reasoning ?? p.output);
  charge(output === null ? t.visible_output_tokens : reasoning === null ? output : output - reasoning, p.output);
  if (micros === null || !Number.isFinite(micros)) return unknown;
  const estimateState: MeasurementState = t.total_tokens === null || t.uncached_input_tokens === null ||
    (p.reasoning !== undefined && t.visible_output_tokens === null) ? 'partial' : 'known';
  return { normalized, matched: hit.key, estimatedUsd: micros / 1e6, estimateState };
}

export function requestCostEvidence(row: UsageRecord, table: PricingTable = DEFAULT_PRICING_TABLE) {
  const requestHash = createHash('sha256').update(JSON.stringify([row.host, row.id])).digest('hex');
  return { requestHash, host: row.host, model: row.model, at: row.at, raw: rawTokens(row.usage),
    ...providerEvidence(row), timing: requestTiming(row), attribution: row.attribution ?? null,
    ...estimateRequest(row, table) };
}
