import assert from "node:assert/strict";
import { test } from "node:test";
import { buildGenAiOtlpPayload, parseOtelRecords, serializeOtel } from "../otel.ts";
import { requestTiming } from '../request-metadata.ts';

test('OTLP keeps real measured intervals, explicit parent context and provider without forwarding labels', () => {
  const traceId = 'd'.repeat(32), spanId = 'c'.repeat(16), parentSpanId = 'b'.repeat(16);
  const at = '2026-01-01T00:00:01.000Z';
  const row = { host: 'codex', id: '1', at, model: 'claude-opus-4', provider: 'Aws.Bedrock',
    traceId, spanId, parentSpanId, durationMs: 250, usage: { input_tokens: 8, cache_read_tokens: 3, output_tokens: 5, reasoning_tokens: 2 },
    attribution: { task: 'private-job', stage: 'private-stage', agent: 'private-agent', retry: 2 } };
  const serialized = serializeOtel(parseOtelRecords([row, row, { ...row, id: '2', provider: undefined, durationMs: 0,
    spanId: undefined, parentSpanId: undefined, attribution: { task: 'private-job' } }]));
  assert.doesNotMatch(serialized, /private-/);
  const [first, second] = JSON.parse(serialized).resourceSpans[0].scopeSpans[0].spans;
  assert.deepEqual([first.traceId, first.spanId, first.parentSpanId, first.kind], [traceId, spanId, parentSpanId, 3]);
  assert.equal(BigInt(first.endTimeUnixNano) - BigInt(first.startTimeUnixNano), 250000000n);
  assert.equal(attrs(first)['gen_ai.provider.name'].stringValue, 'aws.bedrock');
  assert.equal(attrs(first)['craft.retry'].intValue, '2');
  assert.equal(attrs(first)['craft.usage.uncached_input_tokens'].intValue, '5');
  assert.equal(attrs(first)['craft.usage.visible_output_tokens'].intValue, '3');
  assert.equal(attrs(second)['gen_ai.provider.name'].stringValue, 'anthropic');
  assert.equal(attrs(second)['craft.duration_ms'].intValue, '0');
  const startedAt = '2026-01-01T00:00:00.000Z';
  assert.equal(requestTiming({ at, startedAt, endedAt: at }).durationMs, 1000);
  assert.equal(requestTiming({ at, startedAt, durationMs: 300 }).endMs, Date.parse(startedAt) + 300);
  assert.equal(requestTiming({ at, endedAt: at }).kind, 'snapshot');
  for (const bad of [{ traceId: '0'.repeat(32) }, { parentSpanId: spanId }, { durationMs: -1 }, { provider: 'secret data' },
    { startedAt, endedAt: at }, { startedAt: at, endedAt: startedAt }, { attribution: { task: 't', retry: -1 } },
    { inputKind: 'separate' }, { host: 'antigravity', inputKind: 'wrong' },
    { outputKind: 'visible' }, { host: 'antigravity', outputKind: 'wrong' }]) {
    assert.throws(() => parseOtelRecords([{ ...row, ...bad }]));
  }
  assert.throws(() => parseOtelRecords([row, { ...row, durationMs: 10 }]), /Conflicting/);
  const planner = {...row, host:'antigravity', inputKind:'separate', usage:{...row.usage,cache_write_tokens:0}};
  const span = JSON.parse(serializeOtel(parseOtelRecords([planner]))).resourceSpans[0].scopeSpans[0].spans[0];
  assert.equal(attrs(span)['gen_ai.usage.input_tokens'].intValue,'11');
  assert.throws(()=>parseOtelRecords([planner,{...planner,inputKind:undefined}]),/Conflicting/);
  const [gemini] = parseOtelRecords([{ ...row, host: 'antigravity', outputKind: 'visible', durationMs: undefined,
    startedAt, endedAt: at, provider: undefined, model: 'gemini-2.5-pro' }]);
  const geminiSpan = JSON.parse(serializeOtel([gemini])).resourceSpans[0].scopeSpans[0].spans[0];
  assert.equal(attrs(geminiSpan)['gen_ai.usage.output_tokens'].intValue, '7');
  assert.equal(attrs(geminiSpan)['gen_ai.provider.name'].stringValue, 'google');
});
import type { UsageRecord } from "../types.ts";

type AnyRecord = Record<string, any>;

function attrs(span: AnyRecord): Record<string, any> {
  return Object.fromEntries(span.attributes.map((a: AnyRecord) => [a.key, a.value]));
}

test("buildGenAiOtlpPayload emits valid OTLP shape, deterministic hex IDs and GenAI attributes", () => {
  const records: UsageRecord[] = [
    {
      host: "claude",
      id: "req_abc",
      at: "2026-12-26T16:30:00Z",
      model: "claude-sonnet-5-5",
      usage: { input_tokens: 100, output_tokens: 20, cache_read_tokens: 40, cache_write_tokens: 5 },
      // Prompt-like fields on extra input must never appear in span attributes.
      ...({ prompt: "SECRET_PROMPT_TEXT", completion: "SECRET_COMPLETION_TEXT" } as object),
    },
    {
      host: "codex",
      id: "resp_xyz",
      at: "2026-12-26T05:30:00Z",
      model: "gpt-5",
      usage: { input_tokens: 50, output_tokens: 10, reasoning_tokens: 3 },
    },
    {
      host: "antigravity",
      id: "",
      at: "invalid-date",
      model: "(unknown)",
      usage: { input_tokens: -4, output_tokens: -2 },
    },
  ];
  const payload = buildGenAiOtlpPayload(records, { resourceAttributes: { "deployment.environment": "local" } }) as AnyRecord;
  assert.ok(Array.isArray(payload.resourceSpans));
  assert.equal(payload.resourceSpans.length, 1);
  const rs = payload.resourceSpans[0];
  assert.deepEqual(rs.resource.attributes.find((a: AnyRecord) => a.key === "deployment.environment")?.value,
    { stringValue: "local" });
  assert.equal(rs.scopeSpans[0].scope.name, "craft-usage");
  assert.equal(rs.scopeSpans[0].scope.version, "0.28.0");
  const spans = rs.scopeSpans[0].spans;
  assert.equal(spans.length, 3);

  const s0 = spans[0];
  assert.match(s0.traceId, /^[0-9a-f]{32}$/u);
  assert.match(s0.spanId, /^[0-9a-f]{16}$/u);
  assert.equal(s0.kind, 1); // INTERNAL snapshot, no measured latency
  assert.equal(s0.name, 'gen_ai.usage.snapshot');
  assert.equal(s0.startTimeUnixNano, String(Date.parse("2026-12-26T16:30:00Z") * 1_000_000));
  assert.equal(s0.endTimeUnixNano, s0.startTimeUnixNano);
  const a0 = attrs(s0);
  assert.deepEqual(a0["gen_ai.operation.name"], { stringValue: "chat" });
  assert.deepEqual(a0["gen_ai.provider.name"], { stringValue: "anthropic" });
  assert.deepEqual(a0["gen_ai.request.model"], { stringValue: "claude-sonnet-5-5" });
  assert.deepEqual(a0["gen_ai.usage.input_tokens"], { intValue: 145 });
  assert.deepEqual(a0["craft.usage.raw.input_tokens"], { intValue: 100 });
  assert.deepEqual(a0["gen_ai.usage.output_tokens"], { intValue: 20 });
  assert.deepEqual(a0["gen_ai.usage.cache_read.input_tokens"], { intValue: 40 });
  assert.deepEqual(a0["gen_ai.usage.cache_creation.input_tokens"], { intValue: 5 });
  assert.deepEqual(a0["gen_ai.response.id"], { stringValue: "req_abc" });
  assert.deepEqual(a0["craft.host"], { stringValue: "claude" });

  // Every integer token attribute is a non-negative integer.
  for (const span of spans) {
    for (const attr of span.attributes) {
      if ("intValue" in attr.value) {
        assert.equal(typeof attr.value.intValue, "number");
        assert.ok(Number.isInteger(attr.value.intValue) && attr.value.intValue >= 0);
      }
    }
    assert.match(span.traceId, /^[0-9a-f]{32}$/u);
    assert.match(span.spanId, /^[0-9a-f]{16}$/u);
  }
  assert.equal(attrs(spans[1])["gen_ai.provider.name"].stringValue, "openai");
  assert.equal('gen_ai.provider.name' in attrs(spans[2]), false);
  assert.equal('gen_ai.usage.input_tokens' in attrs(spans[2]), false);
  assert.equal("gen_ai.response.id" in attrs(spans[2]), false);
  assert.equal("gen_ai.usage.cache_read.input_tokens" in attrs(spans[1]), false);
  assert.equal(spans[2].startTimeUnixNano, "0");

  // Deterministic: same input produces byte-identical output.
  assert.deepEqual(buildGenAiOtlpPayload(records, { resourceAttributes: { "deployment.environment": "local" } }), payload);
  assert.notEqual(spans[0].traceId, spans[1].traceId);
  assert.doesNotMatch(JSON.stringify(payload), /SECRET_PROMPT_TEXT|SECRET_COMPLETION_TEXT/u);

  assert.deepEqual(buildGenAiOtlpPayload([]), {
    resourceSpans: [{
      resource: { attributes: [{ key: "service.name", value: { stringValue: "craft-usage" } }] },
      scopeSpans: [{ scope: { name: "craft-usage", version: "0.28.0" }, spans: [] }],
    }],
  });
});
