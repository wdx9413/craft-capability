import assert from 'node:assert/strict';
import test from 'node:test';
import { reconcileTask } from '../task.ts';
import { normalizeTokens, summarizeMetering, requestCostEvidence, parseCodexLines, dedupeCodex, parseAntigravityLines } from '../index.ts';

test('a common request has the same budget, estimate and evidence across host formats', () => {
  const at = '2026-01-01T00:00:01Z';
  const table = { local: { input: 2, cache_read: 1, cache_write: 4, output: 10, reasoning: 5 } };
  const common = { cache_read_tokens: 60, cache_write_tokens: 10, output_tokens: 20, reasoning_tokens: 5 };
  const claude = { id: '1', host: 'claude' as const, at, model: 'local', usage: { ...common, input_tokens: 30 } };
  const [codex] = dedupeCodex(parseCodexLines([JSON.stringify({ timestamp: at, type: 'token_usage_record', payload: {
    task_id: 't', stage: 'rework', agent_id: 'sub', retry_count: 1, duration_ms: 180, provider_name: 'openai',
    trace_id: 'a'.repeat(32), span_id: 'b'.repeat(16), parent_span_id: 'c'.repeat(16), response_id: '1', model: 'local',
    usage: { input_tokens: 100, cached_input_tokens: 60, cache_write_input_tokens: 10, output_tokens: 20, reasoning_output_tokens: 5 },
  } })]).usage);
  const [gemini] = parseAntigravityLines([JSON.stringify({ id: '1', timestamp: at, model: 'local',
    usageMetadata: { promptTokenCount: 100, cachedContentTokenCount: 60, cache_write_tokens: 10, candidatesTokenCount: 15, thoughtsTokenCount: 5 } })]).usage;
  const ledger = { schema: 'craft.requests.v1', task: 't', closed: true, requests: [claude, codex, gemini].map(({ id, host }) => ({
    id, host, task: 't', stage: 'rework', agent: 'sub', usdMicros: 81 })) };
  const result = reconcileTask('t', [claude, codex, gemini, codex], ledger, table, undefined, 361);
  assert.equal(result.budget.state, 'within');
  assert.equal(result.budget.observedInputOutput, 360);
  assert.equal(result.billing.estimatedUsd, 0.001005);
  assert.equal(result.billing.actualUsd, 0.000243);
  assert.equal(result.diagnostics.retries.requests, 1);
  assert.equal(result.diagnostics.byStage.rework.requests, 3);
  assert.equal(result.diagnostics.byAgent.sub.actualUsd, 0.000243);
  assert.equal(result.diagnostics.byRetry[1].actualUsd, 0.000081);
  assert.equal(result.diagnostics.byRetry.unknown.requests, 2);
  assert.equal(result.diagnostics.reworkOrRetry.requests, 3);
  assert.equal(result.diagnostics.rework.actualUsd, 0.000243);
  assert.equal(result.diagnostics.unknownRetries, 2);
  assert.equal(result.diagnostics.measuredDurations, 1);
  assert.equal(codex.parentSpanId, 'c'.repeat(16));
  assert.equal(new Set(result.requests.map(r => r.requestHash)).size, 3);
  for (const r of result.requests) {
    assert.equal(r.estimatedUsd, 0.000335);
    assert.equal(r.estimateState, 'known');
    assert.equal(r.normalized.total_tokens, 120);
    assert.equal(r.normalized.visible_output_tokens, 15);
  }
  assert.throws(() => reconcileTask('t', [codex], [{ ...ledger.requests[1], retry: -1 }]), /retry/);
  assert.throws(() => reconcileTask('t', [codex], [{ ...ledger.requests[1], retry: 2 }]), /Conflicting/);
});

test('partial measurements never assemble a fictitious full request or silently overflow', () => {
  const r = { host: 'codex' as const, id: '1', model: 'local', at: '', usage: { input_tokens: 3, cache_read_tokens: 0 } };
  const missing = summarizeMetering([r, { ...r, usage: { output_tokens: 5 } }], 1);
  assert.deepEqual(missing.total_tokens, { known: 0, unknown: 3, observed: 8, state: 'partial', value: null });
  assert.equal(normalizeTokens(r).uncached_input_tokens, 3);
  assert.equal(summarizeMetering([]).total_tokens.state, 'unknown');
  assert.throws(() => normalizeTokens({ ...r, usage: { input_tokens: Number.MAX_SAFE_INTEGER, output_tokens: 1 } }), /Unsafe/);
  assert.equal(requestCostEvidence({ ...r, usage: { reasoning_tokens: 2 } }, { local: { input: 1, output: 2 } }).estimatedUsd, 0.000004);
  assert.equal(requestCostEvidence({ ...r, usage: { ...r.usage, output_tokens: 3 } }, { local: { input: 1, output: 2, reasoning: 1 } }).estimateState, 'partial');
});
test('request IDs are scoped to hosts and conflicts never double charge', () => {
  const row = { host: 'claude' as const, id: 'r', model: 'x', at: '', usage: { input_tokens: 9 } };
  const link = { host: row.host, id: row.id, task: 't', stage: 'dev', agent: 'sub' };
  const result = reconcileTask('t', [row, row, { ...row, host: 'codex' }],
    [link, link, { ...link, id: 'missing' }, { ...link, id: 'other', task: 'other' }]);
  assert.equal(result.tokens.input_tokens, 9);
  assert.equal(result.agents.sub.input_tokens, 9);
  assert.equal(result.stages.dev.output_tokens, null);
  assert.equal(result.unattributed, 1);
  assert.equal(result.missing, 1);
  assert.equal(reconcileTask('t', [], []).coverage, 'unknown');
  assert.throws(() => reconcileTask('', [], []));
  assert.throws(() => reconcileTask('t', [], [null]));
  assert.throws(() => reconcileTask('t', [], [link, { ...link, task: 'other' }]));
});

test('task CLI keeps missing logs unknown', async (t) => {
  const { runCraftUsage } = await import('../cli.ts');
  const fs = await import('node:fs');
  const os = await import('node:os');
  const path = await import('node:path');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'usage-'));
  t.after(() => fs.rmSync(dir, { recursive: true }));
  const env = { CODEX_HOME: dir, CLAUDE_CONFIG_DIR: dir, ANTIGRAVITY_DATA_DIR: dir, CRAFT_TRACE: 'off', CRAFT_PRICING_FILE: path.join(dir, 'missing') };
  const file = path.join(dir, 'links.json');
  const task = () => runCraftUsage(['task', 't', '--links', file, '--host', 'codex'], env);
  assert.equal((await task()).exitCode, 2);
  assert.equal((await runCraftUsage(['task'], env)).exitCode, 2);
  fs.writeFileSync(file, '[]');
  assert.equal(JSON.parse((await task()).output).coverage, 'unknown');
  const limited = await runCraftUsage(['task', 't'], { ...env, CRAFT_TASK_TOKEN_LIMIT: '25' });
  assert.equal(JSON.parse(limited.output).budget.tokenLimit, 25);
  assert.equal((await runCraftUsage(['diagnose'], env)).exitCode, 2);
  assert.equal((await runCraftUsage(['efficiency', '--trace-dir', dir], env)).exitCode, 0);
  assert.equal((await runCraftUsage(['report', '--host', 'claude'], env)).exitCode, 0);
});

test('task cost is versioned and unknown rates remain visible', () => {
  const record = { host: 'codex' as const, id: 'a', model: 'test', at: '', usage: { input_tokens: 1000000 } };
  const link = { host: record.host, id: record.id, task: 't', stage: 'dev', agent: 'main' };
  const rows = [record, { ...record, id: 'b', model: 'unlisted' }];
  const links = [link, { ...link, id: 'b' }];
  const run = (input: number) => reconcileTask('t', rows, links, { test: { input, output: 0 } });
  assert.equal(run(2).billing.estimatedUsd, 2);
  assert.equal(run(2).billing.unpriced, 1);
  assert.notEqual(run(2).billing.tableDigest, run(3).billing.tableDigest);
  assert.equal(run(3).hosts.codex.input_tokens, 2000000);
  assert.throws(() => reconcileTask('t', [record, { ...record, model: 'other' }], links), /Conflicting/);
});

test('explicit host metadata binds usage across hosts, missing task IDs stay unknown', async () => {
  const { parseClaudeLines, parseCodexLines } = await import('../transcripts.ts');
  const { parseAntigravityLines } = await import('../antigravity-transcripts.ts');
  const { dedupeClaude, dedupeCodex } = await import('../aggregate.ts');
  const meta = { task_id: 't', stage: 'implement', agent_id: 'worker' };
  const usage = { input_tokens: 4, output_tokens: 2 };
  const timestamp = '2026-12-24T09:00:00Z';
  const claude = JSON.stringify({ ...meta, type: 'assistant', timestamp, message: { id: 'r', model: 'x', usage } });
  const codex = JSON.stringify({ type: 'token_usage_record', timestamp, payload: { ...meta, response_id: 'r', usage } });
  const agy = JSON.stringify({ craft_task_id: 't', id: 'r', timestamp, usage });
  const rows = [...dedupeClaude(parseClaudeLines([claude, claude]).usage),
    ...dedupeCodex(parseCodexLines([codex]).usage), ...parseAntigravityLines([agy]).usage];
  const result = reconcileTask('t', rows, []);
  assert.equal(result.matched, 3);
  assert.equal(result.tokens.input_tokens, 12);
  assert.equal(result.stages.implement.output_tokens, 4);
  assert.equal(result.agents.unknown.output_tokens, 2);
  assert.equal(reconcileTask('other', rows, []).matched, 0);
});

test('task CLI finds explicit metadata without a link file', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-12-25T12:00:00Z') });
  const { runCraftUsage } = await import('../cli.ts');
  const fs = await import('node:fs');
  const os = await import('node:os');
  const path = await import('node:path');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'usage-auto-'));
  t.after(() => fs.rmSync(dir, { recursive: true }));
  const env = { CODEX_HOME: dir, CLAUDE_CONFIG_DIR: dir, ANTIGRAVITY_DATA_DIR: dir, CRAFT_TRACE: 'off', CRAFT_PRICING_FILE: path.join(dir, 'missing') };
  fs.mkdirSync(path.join(dir, 'sessions'));
  const file = path.join(dir, 'sessions', 'row.jsonl');
  fs.writeFileSync(file, JSON.stringify({
    type: 'token_usage_record',
    timestamp: '2026-12-24T10:00:00Z',
    payload: { model: 'x', task_id: 'x1', response_id: 'r1', usage: { input_tokens: 120 } },
  }));
  fs.utimesSync(file, new Date(), new Date());
  const report = await runCraftUsage(['task', 'x1'], env);
  const filtered = await runCraftUsage(['task', 'x1', '--host', 'codex'], env);
  assert.equal(JSON.parse(filtered.output).matched, 1);
  assert.equal(JSON.parse(report.output).tokens.input_tokens, 120);
  const isolated = await runCraftUsage(['task', 'x1', '--root', dir], { ...env, CRAFT_TASK_PROVIDERS: '{"usage":false}' });
  assert.equal(JSON.parse(isolated.output).collaboration.signals.usage.source, 'disabled');
  assert.equal(JSON.parse(isolated.output).matched, 1);
});

test('pricing snapshots follow request time, expose rework and never substitute current rates', async t => {
  const fs = await import('node:fs');
  const os = await import('node:os');
  const path = await import('node:path');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rates-'));
  t.after(() => fs.rmSync(dir, { recursive: true }));
  const file = path.join(dir, 'rates.json');
  const at = (month: number) => new Date(Date.UTC(2026, month, 1)).toISOString();
  const snapshot = (month: number) => ({ effective: at(month), rates: { x: { input: month, output: 0 } } });
  const write = (data: unknown) => fs.writeFileSync(file, JSON.stringify(data));
  const rows = [0, 1, 2, 3].map(month => ({ id: String(month),
    at: at(month),
    host: 'codex' as const,
    model: 'x',
    usage: { input_tokens: 1000000 } }));
  const links = rows.slice(0, 3).map(({ id, host }) => ({ id, host, stage: 'rework', task: 't', agent: 'agent' }));
  const run = () => reconcileTask('t', rows, links, {}, file);
  write([snapshot(1), snapshot(2)]);
  const result = run();
  assert.equal(result.unassignedTokens.input_tokens, 1000000);
  assert.equal(result.reworkTokens.input_tokens, 3000000);
  assert.equal(result.billing.estimatedUsd, 3);
  assert.equal(result.billing.unpriced, 1);
  assert.equal(result.billing.versions[0].effective, 'unknown');
  assert.equal(result.billing.versions[2].rates.x.input, 2);
  assert.throws(() => reconcileTask('t', [...rows, { ...rows[1], at: at(2) }], links, {}, file));
  assert.throws(() => reconcileTask('t', rows, links, {}, dir));
  for (const rates of [null, 1, [], { '!': {} }, { x: {} }, { x: { input: 1 } },
    { x: { input: -1, output: 1 } }, { x: { input: '2', output: 1 } }, { x: { input: 1, output: 2, other: 1 } }]) {
    write([{ effective: at(1), rates }]);
    assert.throws(run);
  }
  for (const value of [{}, [], Array(513).fill(null), [snapshot(2), snapshot(1)], [{ effective: at(1).slice(0, 10) }]]) {
    write(value);
    assert.throws(run);
  }
  fs.writeFileSync(file, 'a'.repeat(1048577));
  assert.throws(run);
});

test('UTC efficiency groups host requests without time-based assignment or exposing context', async t => {
  t.mock.method(Date.prototype, 'getTimezoneOffset', () => 0);
  const { runCraftUsage } = await import('../cli.ts');
  const { auditSessionContent } = await import('../session-audit.ts');
  const fs = await import('node:fs');
  const os = await import('node:os');
  const path = await import('node:path');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'period-'));
  t.after(() => fs.rmSync(dir, { recursive: true }));
  const env = { CODEX_HOME: dir, CLAUDE_CONFIG_DIR: dir, ANTIGRAVITY_DATA_DIR: dir, CRAFT_TRACE: 'off', CRAFT_PRICING_FILE: path.join(dir, 'missing') };
  fs.mkdirSync(path.join(dir, 'sessions'));
  const lines = ['2026-01-31', '2026-02-01', '2026-02-02', '2026-02-04'].map((day, i) =>
    JSON.stringify({ type: 'token_usage_record',
      timestamp: day + 'T00:00:00Z',
      payload: { model: 'x',
        response_id: 'r' + i,
        usage: { input_tokens: 10 },
        ...(i ? { task_id: 'one', stage: 'rework' } : {}) } }));
  fs.writeFileSync(path.join(dir, 'sessions', 'row.jsonl'), lines.join('\n'));
  const read = async (period: string) => JSON.parse((await runCraftUsage(['report', '--period', period,
    '--from', '2026-01-01', '--to', '2026-02-04', '--host', 'codex'], env)).output).buckets;
  assert.equal((await read('day')).length, 3);
  const week = await read('week');
  assert.equal(week[0].bucket, '2026-01-26');
  assert.equal(week[0].attributedPct, 50);
  assert.equal(week[1].rework.input_tokens, 10);
  assert.equal((await read('month'))[1].requests, 2);
  assert.equal((await runCraftUsage(['report', '--from', '2026-02-30'], env)).exitCode, 2);
  const report = auditSessionContent((JSON.stringify({ hookSpecificOutput: { additionalContext: 'private-example' } }) + '\n').repeat(2));
  assert.equal(report.repeatedInjections, 1);
  assert.doesNotMatch(JSON.stringify(report), /private-example/);
});

test('a closed request ledger reconciles both hosts without assuming a complete account bill', () => {
  const row = { host: 'codex' as const, id: 'x', model: 'local', at: '', usage: { input_tokens: 3, output_tokens: 2 } };
  const link = { host: 'codex', id: 'x', task: 'job', stage: 'test', agent: 'main', usdMicros: 350 };
  const ledger = { schema: 'craft.requests.v1', task: 'job', closed: true, requests: [link, { ...link, host: 'claude' }] };
  const result = reconcileTask('job', [row, { ...row, host: 'claude' }], ledger);
  assert.equal(result.coverage, 'complete');
  assert.equal(result.coverageScope, 'declared-requests');
  assert.equal(result.billing.actualUsd, 0.0007);
  assert.equal(reconcileTask('job', [row], ledger).coverage, 'partial');
  assert.equal(reconcileTask('job', [row], ledger).billing.actualUsd, null);
  assert.equal(reconcileTask('job', [{ ...row, usage: {} }], { ...ledger, requests: [link] }).coverage, 'partial');
  assert.throws(() => reconcileTask('job', [row], { ...ledger, closed: false }));
  assert.throws(() => reconcileTask('job', [row], { ...ledger, requests: [link, link] }));
  assert.throws(() => reconcileTask('job', [row], { ...ledger, requests: [{ ...link, usdMicros: -1 }] }));
});

test('task model totals and budget respect partial coverage', () => {
  const row = { host: 'codex' as const, id: 'a', model: 'x', at: '', usage: { input_tokens: 8, output_tokens: 2 } };
  const link = { host: row.host, id: 'a', task: 't', stage: 'rework', agent: 'dev', usdMicros: 5 };
  const ledger = { schema: 'craft.requests.v1', task: 't', closed: true, requests: [link] };
  const task = (limit: number, links: unknown = ledger) => reconcileTask('t', [row, row], links, {}, undefined, limit);
  assert.equal(reconcileTask('t', [{ ...row, usage: {} }], ledger).budget.observedInputOutput, null);
  assert.equal(task(10).budget.observedInputOutput, 10);
  assert.equal(task(10).models.x.input_tokens, 8);
  assert.equal(task(10).budget.state, 'reached');
  assert.equal(task(11).budget.state, 'within');
  assert.equal(task(11, [link]).budget.state, 'unknown');
  assert.equal(task(11, []).budget.state, 'unknown');
  assert.throws(() => task(-1));
});

test('delivery cohorts count only actual evidence in explicitly selected workspaces', async (t) => {
  const { runCraftUsage } = await import('../cli.ts');
  const fs = await import('node:fs');
  const dir = fs.mkdtempSync((await import('node:os')).tmpdir() + '/cohort-');
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const report = async (...args: string[]) => JSON.parse((await runCraftUsage(['outcomes', ...args])).output);
  assert.equal((await report(dir)).tasks, 0);
  const root = dir + '/.craft/tmp/tasks';
  const add = (id: string, row: unknown) => {
    fs.mkdirSync(root + '/' + id, { recursive: true });
    fs.writeFileSync(root + '/' + id + '/outcomes.json', JSON.stringify({ privatePlan: row }));
  };
  const base = { mode: 'auto', attempts: 1, failures: 0, firstPass: true, passed: true, uses: [], tokens: 20 };
  add('privateA', base);
  add('privateB', { ...base, attempts: 2, failures: 1, firstPass: false, uses: ['private'], tokens: 30 });
  add('privateC', { ...base, mode: undefined, tokens: undefined, passed: false });
  add('privateD', { ...base, mode: 'manual', tokens: undefined, usage: { tokens: { input_tokens: 5, output_tokens: 7 } } });
  add('invalid', { ...base, attempts: -1 });
  fs.mkdirSync(root + '/empty');
  fs.symlinkSync(root + '/privateB', root + '/link');
  const result = await report(dir, dir);
  assert.equal(result.tasks, 4);
  assert.equal(result.rework, 1);
  assert.equal(result.reworkRate, null);
  assert.equal(result.measured, 3);
  assert.equal(result.observedTokens, 62);
  assert.equal(result.tokensPerPass, null);
  assert.equal(result.incomplete, true);
  assert.equal(result.groups.length, 4);
  assert.doesNotMatch(JSON.stringify(result), /private/);
  assert.equal((await runCraftUsage(['outcomes', dir + '/absent'])).exitCode, 2);
  fs.rmSync(root, { recursive: true });
  add('a', { ...base, attempts: 2 });
  add('b', { ...base, passed: false, firstPass: false, failures: 1 });
  assert.equal((await report(dir)).reworkRate, 0);
  assert.equal((await report(dir)).tokensPerPass, 40);
});

test('task progress forecast preserves unknown values and never grants authority', async () => {
  const { forecast } = await import('../outcomes.ts');
  assert.equal(forecast(15, '50', 20).projectedTokens, 30);
  assert.ok(forecast(15, '50', 20).warning);
  assert.equal(forecast(15, '100').warning, false);
  assert.equal(forecast(null, '50').projectedTokens, null);
  assert.equal(forecast(10).projectedTokens, null);
  assert.throws(() => forecast(10, '0'));
  assert.throws(() => forecast(10, '101'));
  assert.throws(() => forecast(10, 'bad'));
});

test('delivery reports refuse linked and oversized histories', async (t) => {
  const { runCraftUsage } = await import('../cli.ts');
  const fs = await import('node:fs');
  const dir = fs.mkdtempSync((await import('node:os')).tmpdir() + '/unsafe-');
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  assert.equal((await runCraftUsage(['outcomes'])).exitCode, 0);
  const check = async () => assert.equal((await runCraftUsage(['outcomes', dir])).exitCode, 2);
  const tasks = dir + '/.craft/tmp/tasks';
  fs.mkdirSync(dir + '/.craft/tmp', { recursive: true });
  fs.symlinkSync(dir, tasks);
  await check();
  fs.unlinkSync(tasks);
  const file = tasks + '/example/outcomes.json';
  fs.mkdirSync(file, { recursive: true });
  await check();
  fs.rmdirSync(file);
  fs.writeFileSync(file, '');
  fs.truncateSync(file, 17 * 1024 * 1024);
  await check();
});

test('outcomes group by latest verified UTC month with undated samples kept outside trends', async (t) => {
  const { runCraftUsage } = await import('../cli.ts');
  const fs = await import('node:fs');
  const dir = fs.mkdtempSync((await import('node:os')).tmpdir() + '/trend-');
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 }));
  const task = dir + '/.craft/tmp/tasks/private';
  fs.mkdirSync(task, { recursive: true });
  const row = { mode: 'manual', attempts: 1, failures: 0, firstPass: true, passed: true, uses: [], tokens: 15 };
  fs.writeFileSync(task + '/outcomes.json', JSON.stringify({
    later: { ...row, verifiedAt: '2026-03-01T00:00:00.000Z' },
    earlier: { ...row, verifiedAt: '2026-02-28T23:59:59.999Z' },
    again: { ...row, verifiedAt: '2026-02-26T00:00:00.000Z', firstPass: false, attempts: 2, failures: 1 },
    unknown: { ...row, verifiedAt: 'not valid' },
    malformed: { ...row, verifiedAt: '2026-02-30T00:00:00.000Z' },
  }));
  const report = JSON.parse((await runCraftUsage(['outcomes', dir])).output);
  assert.equal(report.tasks, 5);
  assert.equal(report.undated, 2);
  assert.equal(report.trend.length, 2);
  assert.equal(report.trend[0].month, '2026-02');
  assert.equal(report.trend[0].firstPassRate, 0.5);
  assert.equal(report.trend[0].reworkRate, 0.5);
  assert.equal(report.trend[1].tokensPerPass, 15);
});

test('outcomes separates first pass and rework bills, excluding estimates and partial ledgers', async (t) => {
  const { runCraftUsage } = await import('../cli.ts');
  const fs = await import('node:fs');
  const dir = fs.mkdtempSync(`${(await import('node:os')).tmpdir()}/bills-`);
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const task = `${dir}/.craft/tmp/tasks/private`;
  fs.mkdirSync(task, { recursive: true });
  const report = async (rows: unknown[]) => {
    fs.writeFileSync(`${task}/outcomes.json`, JSON.stringify({ ...rows }));
    return JSON.parse((await runCraftUsage(['outcomes', dir])).output);
  };
  const row = { mode: 'auto', attempts: 1, failures: 0, firstPass: true, passed: true, uses: [], tokens: 15 };
  const usage = { coverage: 'complete', billing: { actualUsd: 0.125, estimatedUsd: 99 } };
  const billed = (key: string) => ({ ...usage, matched: 1, charges: [[key.repeat(64), 125000]] });
  const first = { ...row, usage: billed('a') };
  const retry = { ...first, usage: billed('b'), attempts: 2, failures: 1, firstPass: false, tokens: 35 };
  const failed = { ...first, usage: billed('c'), failures: 1, firstPass: false, passed: false };
  const full = await report([first, retry, failed]);
  assert.equal(full.actualUsdPerPass, 0.1875);
  assert.equal(full.groups[0].actualUsdPerPass, 0.1875);
  assert.equal(full.firstPassTokens, 15);
  assert.equal(full.reworkedPassTokens, 35);
  assert.equal((await report([failed])).actualUsdPerPass, null);
  for (const missing of [undefined, { ...usage, coverage: 'partial' }, { ...usage, billing: { estimatedUsd: 1 } },
    { ...usage, billing: { actualUsd: -1 } }]) {
    const partial = await report([first, { ...retry, usage: missing }]);
    assert.equal(partial.actualUsdPerPass, null);
    assert.equal(partial.billedTasks, 1);
  }
  assert.equal((await report([row])).reworkedPassTokens, null);
  assert.equal((await report([{ ...row, tokens: undefined }])).firstPassTokens, null);
});

test('invalid failures and unsafe billing totals cannot become measured averages', async (t) => {
  const { runCraftUsage } = await import('../cli.ts');
  const fs = await import('node:fs');
  const dir = fs.mkdtempSync(`${(await import('node:os')).tmpdir()}/invalid-bills-`);
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const task = `${dir}/.craft/tmp/tasks/anonymous`;
  fs.mkdirSync(task, { recursive: true });
  const row = { attempts: 1,
    firstPass: false,
    passed: true,
    uses: [],
    tokens: 12,
    usage: { coverage: 'complete', billing: { actualUsd: 1e12 } } };
  fs.writeFileSync(`${task}/outcomes.json`, JSON.stringify({ a: row, b: { ...row, failures: 1 }, c: { ...row, failures: 0 } }));
  const result = JSON.parse((await runCraftUsage(['outcomes', dir])).output);
  assert.equal(result.actualUsdPerPass, null);
  assert.equal(result.reworkedPassTokens, null);
  assert.equal(result.firstPassTokens, null);
});

test('outcomes counts overlapping requests once across worktrees, independent of list order', async (t) => {
  const { runCraftUsage } = await import('../cli.ts');
  const fs = await import('node:fs');
  const root = fs.mkdtempSync(`${(await import('node:os')).tmpdir()}/request-union-`);
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const dirs = ['one', 'two'].map((dir) => `${root}/${dir}`);
  const write = (index: number, plans: object) => {
    const task = `${dirs[index]}/.craft/tmp/tasks/job`;
    fs.mkdirSync(task, { recursive: true });
    fs.writeFileSync(`${task}/outcomes.json`, JSON.stringify(plans));
  };
  const report = async (...roots: string[]) => JSON.parse((await runCraftUsage(['outcomes', ...roots])).output);
  const row = (keys: string[], cost = 1000) => ({
    attempts: 1,
    failures: 0,
    firstPass: true,
    passed: true,
    uses: [],
    tokens: 7,
    verifiedAt: '2026-02-28T23:59:59.999Z',
    usage: {
      coverage: 'complete',
      matched: keys.length,
      charges: keys.map((key) => [key.repeat(64), cost]),
      billing: { actualUsd: keys.length * cost / 1e6 },
    },
  });
  const first = row(['a', 'b']);
  write(0, { first, again: row(['b', 'a']) });
  write(1, { first, later: row(['c', 'b']) });
  const total = await report(...dirs);
  assert.equal(total.tasks, 3);
  assert.equal(total.billedMicros, 3000);
  assert.equal(total.uniqueRequests, 3);
  const billing = async (...roots: string[]) =>
    JSON.parse((await runCraftUsage(['billing', ...roots])).output);
  assert.deepEqual(await billing(...dirs), {
    complete: true,
    uniqueRequests: 3,
    duplicateRequests: 3,
    actualUsd: 0.003,
    disputed: false,
    copiedTasks: 1,
  });
  assert.equal((await billing(root)).complete, false);
  assert.equal(total.actualUsdPerPass, 0.001);
  assert.equal(total.groups[0].billedMicros, 3000);
  assert.equal(total.trend[0].billedMicros, 3000);
  assert.deepEqual(total, await report(...dirs.toReversed()));
  assert.doesNotMatch(JSON.stringify(total), /a{64}/u);
  const legacy = { ...first, usage: { coverage: 'complete', billing: { actualUsd: 0.002 } } };
  write(0, { first: legacy });
  write(1, { first: legacy });
  assert.equal((await report(dirs[0])).actualUsdPerPass, 0.002);
  const unknown = await report(...dirs);
  assert.equal(unknown.tasks, 2);
  assert.equal(unknown.uniqueRequests, null);
  assert.equal((await billing(...dirs)).actualUsd, null);
  assert.equal(unknown.billedMicros, null);
  assert.equal(unknown.actualUsdPerPass, null);
  assert.equal(unknown.tokensPerPass, 7);
  write(0, { first });
  for (const invalid of [row(['a'], 2000), row(['a', 'a']), row(['g']), row([]),
    { ...first, usage: { ...first.usage, matched: 1 } },
    { ...first, usage: { ...first.usage, charges: null } },
    { ...first, usage: { ...first.usage, charges: [null, null] } },
    { ...first, usage: { ...first.usage, billing: { actualUsd: 0.1 } } }]) {
    write(1, { first: invalid });
    const result = await report(...dirs);
    assert.equal((await billing(...dirs)).disputed, true);
    assert.equal(result.billedMicros, null);

    assert.equal(result.actualUsdPerPass, null);
    assert.equal(result.tasks, 2);
  }
});
