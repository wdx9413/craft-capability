import { createHash } from 'node:crypto';

function reference(...values) {
  return createHash('sha256').update(JSON.stringify(values)).digest('hex').slice(0, 24);
}

function span(service, raw) {
  const { traceId, spanId, parentSpanId, startTimeUnixNano, endTimeUnixNano } = raw;
  if (![traceId, spanId].every((id) => typeof id === 'string' && id.trim()) ||
      ![startTimeUnixNano, endTimeUnixNano].every((n) => typeof n === 'string' && /^\d{1,20}$/u.test(n))) return null;
  const duration = BigInt(endTimeUnixNano) - BigInt(startTimeUnixNano);
  if (duration < 0n || parentSpanId === spanId) return null;
  const status = new Map([[1, 'success'], [2, 'failure'], ['STATUS_CODE_OK', 'success'], ['STATUS_CODE_ERROR', 'failure']]);
  return {
    trace: reference(traceId),
    span: reference(traceId, spanId),
    parent: parentSpanId ? reference(traceId, parentSpanId) : null,
    service: reference(service),
    startMs: Number(BigInt(startTimeUnixNano) / 1000000n),
    durationMs: Number(duration) / 1e6,
    outcome: status.get(raw.status?.code) ?? 'unknown',
  };
}

// OTLP JSON, supplied by file or stdin. Drop bodies, attributes, exception texts and raw identifiers.
export function spans(input) {
  if (input.status) return { status: input.status, code: 3 };
  const index = new Map();
  let duplicates = 0;
  let conflicts = 0;
  let invalid = 0;
  let seen = 0;
  try {
    for (const resource of JSON.parse(input.text).resourceSpans) {
      const service = resource.resource.attributes.find((a) => a.key === 'service.name').value.stringValue;
      for (const scope of resource.scopeSpans) {
        for (const raw of scope.spans) {
          if (++seen > 5000) return { status: 'truncated', code: 3 };
          const item = span(service, raw);
          if (!item) { invalid++; continue; }
          if (!index.has(item.span)) index.set(item.span, item);
          else if (JSON.stringify(index.get(item.span)) === JSON.stringify(item)) duplicates++;
          else { index.set(item.span, null); conflicts++; }
        }
      }
    }
  } catch { return { status: 'invalid', code: 3 }; }
  const ordered = [...index.values()].filter(Boolean).sort((a, b) => a.startMs - b.startMs);
  const durations = ordered.map((s) => s.durationMs).sort((a, b) => a - b);
  const orphans = ordered.filter((s) => s.parent && !index.get(s.parent)).length;
  const failures = ordered.filter((s) => s.outcome === 'failure').length;
  const unknown = ordered.filter((s) => s.outcome === 'unknown').length;
  let status = seen ? 'observed' : 'no-match';
  if (conflicts || invalid || orphans || unknown) status = 'partial';
  return { status,
    spans: ordered.length,
    failures,
    unknown,
    invalid,
    orphans,
    conflicts,
    duplicates,
    p95Ms: durations[Math.ceil(durations.length * 0.95) - 1] ?? null,
    timeline: ordered.slice(0, 50),
    omitted: Math.max(0, ordered.length - 50) };
}
