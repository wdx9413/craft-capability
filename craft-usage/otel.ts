/**
 * OpenTelemetry GenAI OTLP/HTTP JSON exporter for `craft-usage`.
 *
 * Maps host-neutral `UsageRecord`s to CLIENT spans using OTel GenAI semantic
 * conventions. Only explicit opt-in can include a supplied prompt. Host log
 * readers do not collect this content.
 */
import { createHash } from "node:crypto";
import { METRIC_KEYS, type MetricKey } from "./aggregate.ts";
import { normalizeTokens, rawTokens } from './metering.ts';
import { requestMetadata, requestTiming, isIsoTimestamp, providerEvidence } from './request-metadata.ts';
export { isIsoTimestamp };
import type { UsageRecord } from "./types.ts";

type OtelUsageRecord = UsageRecord & { readonly prompt?: string };

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/** Validate the entire file before filtering. Never forward arbitrary input fields. */
export function parseOtelRecords(input: unknown): OtelUsageRecord[] {
  const rows = isObject(input) ? input.records : input;
  if (!Array.isArray(rows)) throw new Error("Expected usage records");
  const records = new Map<string, OtelUsageRecord>();
  for (const row of rows) {
    if (!isObject(row)) throw new Error("Invalid usage record");
    const { host, id, at, model, usage, prompt } = row;
    if ((host !== "claude" && host !== "codex" && host !== "antigravity")
      || typeof id !== "string" || !id.trim() || typeof model !== "string" || !model.trim()
      || typeof at !== "string" || !isIsoTimestamp(at) || !isObject(usage)
      || (prompt !== undefined && typeof prompt !== "string")) throw new Error("Invalid usage record");
    const tokens: Partial<Record<MetricKey, number>> = {};
    for (const metric of METRIC_KEYS) {
      const value = usage[metric];
      if (value == null) continue;
      if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) throw new Error("Invalid token count");
      tokens[metric] = value;
    }
    const metadata = requestMetadata(row);
    for (const name of ['provider', 'traceId', 'spanId', 'parentSpanId', 'durationMs', 'startedAt', 'endedAt', 'attribution'] as const) {
      if (row[name] !== undefined && metadata[name] === undefined) throw new Error('Invalid request metadata');
    }
    if (isObject(row.attribution) && row.attribution.retry !== undefined && metadata.attribution?.retry === undefined) {
      throw new Error('Invalid retry');
    }
    if (row.outputKind !== undefined && (host !== 'antigravity' || row.outputKind !== 'visible')) throw new Error('Invalid output kind');
    if (row.inputKind !== undefined && (host !== 'antigravity' || row.inputKind !== 'separate')) throw new Error('Invalid input kind');
    const record: OtelUsageRecord = { host, id, at, model, usage: tokens, prompt, ...metadata,
      ...(row.inputKind === 'separate' && { inputKind: 'separate' }),
      ...(row.outputKind === 'visible' && { outputKind: 'visible' }) };
    if ((metadata.durationMs !== undefined || metadata.startedAt || metadata.endedAt) && requestTiming(record).kind !== 'measured') {
      throw new Error('Invalid request interval');
    }
    const key = `${host}|${id}`;
    const prior = records.get(key);
    if (prior && (prior.model !== model || prior.inputKind !== record.inputKind || prior.outputKind !== record.outputKind ||
        JSON.stringify(requestMetadata({ ...prior })) !== JSON.stringify(metadata) || METRIC_KEYS.some(metric => prior.usage[metric] !== tokens[metric]))) {
      throw new Error("Conflicting usage records");
    }
    if (!prior || Date.parse(at) < Date.parse(prior.at)) records.set(key, record);
  }
  return [...records.values()];
}

export interface OtlpAttribute {
  readonly key: string;
  readonly value: { readonly stringValue: string } | { readonly intValue: number };
}

export interface OtlpSpan {
  readonly traceId: string;
  readonly spanId: string;
  readonly parentSpanId?: string;
  readonly name: string;
  readonly kind: number;
  readonly startTimeUnixNano: string;
  readonly endTimeUnixNano: string;
  readonly attributes: readonly OtlpAttribute[];
}

export interface BuildGenAiOtlpPayloadOptions {
  readonly resourceAttributes?: Record<string, string>;
  readonly includePrompt?: boolean;
}

function stringAttr(key: string, value: string): OtlpAttribute {
  return { key, value: { stringValue: value } };
}

function intAttr(key: string, value: number): OtlpAttribute {
  return { key, value: { intValue: value } };
}

function hashHex(input: string, length: number): string {
  return createHash("sha256").update(input).digest("hex").slice(0, length);
}

function nanos(ms: number | null): string {
  return String(BigInt(ms ?? 0) * 1_000_000n);
}

/** ProtoJSON encodes int64 as decimal strings. Keep numeric counters in the in-memory API. */
export function serializeOtel(records: readonly OtelUsageRecord[], options?: BuildGenAiOtlpPayloadOptions): string {
  return JSON.stringify(buildGenAiOtlpPayload(records, options), (key, value) => key === "intValue" ? String(value) : value, 2);
}

/** Build a deterministic OTLP/HTTP JSON payload from usage records. */
export function buildGenAiOtlpPayload(
  records: readonly OtelUsageRecord[],
  options: BuildGenAiOtlpPayloadOptions = {},
): unknown {
  const resourceAttributes: OtlpAttribute[] = [
    stringAttr("service.name", "craft-usage"),
    ...Object.entries(options.resourceAttributes ?? {}).map(([key, value]) => stringAttr(key, value)),
  ];
  const spans: OtlpSpan[] = records.map((record) => {
    const seed = `${record.host}|${record.id}`;
    const context = requestMetadata({ ...record });
    const traceId = context.traceId ?? hashHex(seed, 32);
    const spanId = context.spanId ?? hashHex(`${seed}|span`, 16);
    const timing = requestTiming({ at: record.at, ...context });
    const measured = timing.kind === 'measured';
    const { provider, providerSource } = providerEvidence({ ...context, model: record.model });
    const attributes: OtlpAttribute[] = [
      stringAttr('gen_ai.operation.name', 'chat'), stringAttr('gen_ai.request.model', record.model),
      stringAttr('craft.timing', timing.kind), stringAttr('craft.provider.source', providerSource),
    ];
    if (provider) attributes.push(stringAttr('gen_ai.provider.name', provider));
    if (measured) attributes.push(intAttr('craft.duration_ms', timing.durationMs));
    const a = context.attribution;
    if (a) {
      for (const key of ['task', 'stage', 'agent'] as const) {
        if (a[key] !== 'unknown') attributes.push(stringAttr(`craft.${key}.hash`, hashHex(a[key], 24)));
      }
      if (a.retry !== undefined) attributes.push(intAttr('craft.retry', a.retry));
    }
    if (options.includePrompt && record.prompt) {
      const messages = [{ role: "user", parts: [{ type: "text", content: record.prompt }] }];
      attributes.push(stringAttr("gen_ai.input.messages", JSON.stringify(messages)));
    }
    const t = normalizeTokens(record);
    const counters: Record<string, number | null> = {
      'gen_ai.usage.input_tokens': t.total_input_tokens,
      'gen_ai.usage.output_tokens': t.total_output_tokens,
      'gen_ai.usage.cache_read.input_tokens': t.cache_read_tokens,
      'gen_ai.usage.cache_creation.input_tokens': t.cache_write_tokens,
      'gen_ai.usage.reasoning.output_tokens': t.reasoning_tokens,
      'craft.usage.uncached_input_tokens': t.uncached_input_tokens,
      'craft.usage.visible_output_tokens': t.visible_output_tokens,
    };
    for (const [key, value] of Object.entries(rawTokens(record.usage))) counters[`craft.usage.raw.${key}`] = value;
    for (const [key, value] of Object.entries(counters)) if (value !== null) attributes.push(intAttr(key, value));
    if (record.id) attributes.push(stringAttr("gen_ai.response.id", record.id));
    attributes.push(stringAttr("craft.host", record.host));
    return {
      traceId,
      spanId,
      ...(context.parentSpanId && context.parentSpanId !== spanId && { parentSpanId: context.parentSpanId }),
      name: measured ? 'gen_ai.chat' : 'gen_ai.usage.snapshot',
      kind: measured ? 3 : 1, // Only measured requests are CLIENT spans.
      startTimeUnixNano: nanos(timing.startMs),
      endTimeUnixNano: nanos(timing.endMs),
      attributes,
    };
  });
  return {
    resourceSpans: [{
      resource: { attributes: resourceAttributes },
      scopeSpans: [{
        scope: { name: "craft-usage", version: "0.28.0" },
        spans,
      }],
    }],
  };
}
