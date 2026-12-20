import { logLinks, metricLinks, resourceIdentity } from './metric-links.mjs';
import { createHash } from 'node:crypto';

function reference(...values) {
  return createHash('sha256').update(JSON.stringify(values)).digest('hex').slice(0, 24);
}

function scopedTrace(traceId, environment) {
  return environment === undefined ? traceId : [environment, traceId];
}

function sourceLocation(attributes = []) {
  const paths = attributes.filter((attr) => attr.key === 'code.file.path');
  const lines = attributes.filter((attr) => attr.key === 'code.line.number');
  const file = paths[0]?.value.stringValue;
  const line = lines[0]?.value.intValue;
  if (paths.length !== 1 || lines.length !== 1 || typeof file !== 'string' ||
      typeof line !== 'string' || !/^[1-9]\d{0,6}$/u.test(line)) return null;
  return { path: reference(file), line: Number(line) };
}

function span({ service, revision, environment }, raw) {
  const { traceId, spanId, parentSpanId, startTimeUnixNano, endTimeUnixNano } = raw;
  if (![traceId, spanId].every((id) => typeof id === 'string' && id.trim()) ||
      ![startTimeUnixNano, endTimeUnixNano].every((n) => typeof n === 'string' && /^\d{1,20}$/u.test(n))) return null;
  const scope = scopedTrace(traceId, environment);
  const duration = BigInt(endTimeUnixNano) - BigInt(startTimeUnixNano);
  if (duration < 0n || parentSpanId === spanId) return null;
  const status = new Map([[1, 'success'], [2, 'failure'], ['STATUS_CODE_OK', 'success'], ['STATUS_CODE_ERROR', 'failure']]);
  return {
    trace: reference(scope),
    span: reference(scope, spanId),
    parent: parentSpanId ? reference(scope, parentSpanId) : null,
    service: reference(service),
    environment: environment && reference(environment),
    revision: revision && reference(revision),
    source: sourceLocation(raw.attributes),
    startMs: Number(BigInt(startTimeUnixNano) / 1000000n),
    durationMs: Number(duration) / 1e6,
    outcome: status.get(raw.status?.code) ?? 'unknown',
  };
}

// OTLP JSON, supplied by file or stdin. Drop bodies, attributes, exception texts and raw identifiers.
export function spans(input, evidence, records) {
  if (input.status) return { status: input.status, code: 3 };
  const index = new Map();
  const windows = new Map();
  const variants = new Set();
  let duplicates = 0;
  let conflicts = 0;
  let invalid = 0;
  let seen = 0;
  try {
    for (const resource of JSON.parse(input.text).resourceSpans) {
      const identity = resourceIdentity(resource.resource);
      for (const scope of resource.scopeSpans) {
        for (const raw of scope.spans) {
          if (++seen > 5000) return { status: 'truncated', code: 3 };
          const item = span(identity, raw);
          if (!item) { invalid++; continue; }
          const start = BigInt(raw.startTimeUnixNano);
          const end = BigInt(raw.endTimeUnixNano);
          const variant = reference(item, String(start), String(end));
          if (variants.has(variant)) {
            duplicates++;
            continue;
          }
          variants.add(variant);
          if (index.has(item.span)) {
            index.set(item.span, null);
            conflicts++;
          } else {
            index.set(item.span, item);
            windows.set(item.span, [start, end]);
          }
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
  function lookup(traceId, spanId, { service, revision, environment }, time) {
    if (typeof traceId !== 'string' || typeof spanId !== 'string') return null;
    const entry = index.get(reference(scopedTrace(traceId, environment), spanId));
    const build = revision && reference(revision);
    if (!entry || entry.service !== reference(service) || entry.revision !== build) return null;
    const [start, end] = windows.get(entry.span);
    if (time < start || time > end) return null;
    return { trace: entry.trace, span: entry.span, service: entry.service };
  }
  const metrics = evidence && metricLinks(evidence, lookup);
  const logs = records && logLinks(records, lookup);
  let code;
  for (const signal of [metrics, logs].filter(Boolean)) {
    if (signal.status !== 'observed') status = 'partial';
    if (['invalid', 'truncated'].includes(signal.status)) code = 3;
  }
  return { status,
    metrics,
    logs,
    code,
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
