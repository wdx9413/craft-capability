import { createHash } from 'node:crypto';
import { count } from './metering.ts';
import type { RequestMetadata, UsageRecord } from './types.ts';

export function isIsoTimestamp(value: string): boolean {
  return /^\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2}))?$/u.test(value)
    && Number.isFinite(Date.parse(value)) && new Date(value.slice(0, 10)).toISOString().startsWith(value.slice(0, 10));
}

function text(value: unknown) {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

function hex(value: unknown, length: number) {
  return typeof value === 'string' && value.length === length && /^[a-f\d]+$/iu.test(value) && !/^0+$/u.test(value)
    ? value.toLowerCase() : undefined;
}

export function privateKey(value: string) {
  return createHash('sha256').update(value).digest('hex').slice(0, 16);
}

/** Only explicit request fields are admissible. No prompt, path or turn proximity inference. */
export function requestMetadata(row: Record<string, unknown>): RequestMetadata {
  const a = row.attribution;
  const fields = a && typeof a === 'object' ? a as Record<string, unknown> : row;
  const task = text(row.craft_task_id) ?? text(row.task_id) ?? text(a && fields.task);
  const retry = count(fields.retry ?? fields.retry_count);
  const provider = text(row.provider ?? row.provider_name ?? row.model_provider);
  const traceId = hex(row.traceId ?? row.trace_id, 32);
  const spanId = hex(row.spanId ?? row.span_id, 16);
  const parentSpanId = hex(row.parentSpanId ?? row.parent_span_id, 16);
  const startedAt = text(row.startedAt ?? row.started_at);
  const endedAt = text(row.endedAt ?? row.ended_at);
  const durationMs = count(row.durationMs ?? row.duration_ms);
  return {
    ...(hex(row.sessionKey, 16) && { sessionKey: hex(row.sessionKey, 16) }),
    ...(hex(row.turnKey, 16) && { turnKey: hex(row.turnKey, 16) }),
    ...(task && { attribution: { task, stage: text(fields.stage) ?? 'unknown',
      agent: text(fields.agent_id ?? fields.agent) ?? 'unknown', ...(retry !== null && { retry }) } }),
    ...(provider && /^[a-z][a-z\d._-]{0,63}$/iu.test(provider) && { provider: provider.toLowerCase() }),
    ...(traceId && { traceId, ...(spanId && { spanId }), ...(parentSpanId && parentSpanId !== spanId && { parentSpanId }) }),
    ...(startedAt && isIsoTimestamp(startedAt) && { startedAt }),
    ...(endedAt && isIsoTimestamp(endedAt) && { endedAt }),
    ...(durationMs !== null && { durationMs }),
  };
}

export function requestTiming(row: Pick<UsageRecord, 'at' | 'durationMs' | 'startedAt' | 'endedAt'>) {
  const at = Date.parse(row.at);
  const duration = count(row.durationMs);
  const start = row.startedAt ? Date.parse(row.startedAt) : null;
  const end = row.endedAt ? Date.parse(row.endedAt) : null;
  // Host usage is observed at completion. Elapsed time must come from this request itself.
  const to = end ?? (start !== null && duration !== null ? start + duration : at);
  const from = start ?? (duration === null ? NaN : to - duration);
  if ((duration !== null || end !== null) && from >= 0 && to >= from && Number.isSafeInteger(to)
      && (duration === null || to - from === duration)) {
    return { kind: 'measured', startMs: from, endMs: to, durationMs: to - from } as const;
  }
  const timestamp = count(at);
  return { kind: 'snapshot', startMs: timestamp, endMs: timestamp, durationMs: null } as const;
}

export function providerEvidence(row: Pick<UsageRecord, 'provider' | 'model'>) {
  if (row.provider) return { provider: row.provider, providerSource: 'explicit' };
  const model = row.model.toLowerCase();
  const families = [
    ['anthropic', /^(?:anthropic\/|claude-)/u], ['openai', /^(?:openai\/|gpt-|o[134](?:$|-))/u],
    ['google', /^(?:google\/|gemini-)/u], ['deepseek', /^deepseek[-/]/u],
  ] as const;
  for (const [provider, pattern] of families) {
    if (pattern.test(model)) return { provider, providerSource: 'model' };
  }
  return { provider: null, providerSource: 'unknown' };
}
