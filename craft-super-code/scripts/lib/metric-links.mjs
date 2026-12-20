const durations = new Set([
  'http.server.request.duration', 'http.client.request.duration', 'rpc.server.duration',
  'rpc.client.duration', 'db.client.operation.duration', 'http.server.duration', 'http.client.duration',
]);

export function metricLinks(input, lookup) {
  if (input.status) return { status: input.status };
  const result = { linked: 0, unmatched: 0, unsupported: 0, invalid: 0, duplicates: 0, links: [] };
  const seen = new Set();
  function collect(metric, service) {
    const series = metric.histogram ?? metric.exponentialHistogram ?? metric.gauge;
    if (!durations.has(metric.name) || !['s', 'ms'].includes(metric.unit) || !Array.isArray(series?.dataPoints)) {
      result.unsupported++;
      return;
    }
    for (const point of series.dataPoints) {
      for (const sample of point.exemplars ?? []) {
        const { traceId, spanId, timeUnixNano } = sample;
        const integer = Object.hasOwn(sample, 'asInt');
        const value = integer ? Number(sample.asInt) : sample.asDouble;
        if (integer === Object.hasOwn(sample, 'asDouble') || !Number.isFinite(value) ||
            (integer && (!Number.isSafeInteger(value) || !/^\d{1,20}$/u.test(sample.asInt)))) {
          result.invalid++;
          continue;
        }
        const durationMs = value * (metric.unit === 's' ? 1000 : 1);
        if (![traceId, spanId].every((id) => typeof id === 'string' && id.trim()) ||
            typeof timeUnixNano !== 'string' || !/^\d{1,20}$/u.test(timeUnixNano) || !Number.isFinite(durationMs) || durationMs < 0) {
          result.invalid++;
          continue;
        }
        const link = lookup(traceId, spanId, service, BigInt(timeUnixNano));
        if (!link) {
          result.unmatched++;
          continue;
        }
        const key = JSON.stringify([link.span, metric.name, timeUnixNano, durationMs]);
        if (seen.has(key)) {
          result.duplicates++;
          continue;
        }
        seen.add(key);
        result.linked++;
        if (result.links.length < 50) result.links.push({ ...link, name: metric.name, durationMs });
      }
    }
  }

  try {
    for (const group of JSON.parse(input.text).resourceMetrics) {
      const service = group.resource.attributes.find((attr) => attr.key === 'service.name').value.stringValue;
      for (const scope of group.scopeMetrics) {
        for (const metric of scope.metrics) collect(metric, service);
      }
    }
  } catch { return { status: 'invalid' }; }
  let status = result.linked ? 'observed' : 'no-match';
  if (result.invalid || result.unsupported || result.unmatched) status = 'partial';
  return { ...result, status };
}
