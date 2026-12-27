import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { efficiency } from './lib/efficiency.mjs';
import { getTaskDir, writeTaskState } from './lib/task-state.mjs';
import { recordAcceptance, recordAttempt, measureUsage, metrics } from './lib/outcomes.mjs';
import { indicators, effectiveness } from '../../craft-usage/effectiveness.mjs';
import './fixtures/isolated-state.mjs';

function fixture(t) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'efficiency-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const task = writeTaskState(root, {
    taskId: 'task', mode: 'auto', scopeFiles: ['a.ts'], acceptanceItems: ['ok'],
  }, { approvePlan: true });
  const selected = [{ repo: 0, index: 0, line: 2 }];
  const params = { revision: 'rev',
    action: 'verify',
    validateOwner() {},
    analysis: { performed: ['impact'] },
    signals: {},
    impact: { business: { focus: { selected, limit: 250 } } } };
  const read = (env = {}) => efficiency(root, task, params, env);
  return { root, params, task, read };
}

test('cache shares scoped positions, rechecks changes and respects ownership and provider choices', (t) => {
  const { root, task, params, read } = fixture(t);
  const file = path.join(root, 'a.ts');
  fs.writeFileSync(file, 'a\nprivateMarker\nc\nd\ne\nf');
  const initial = read();
  assert.deepEqual(initial.cache.delta, [[0, 2]]);
  assert.equal(read({ SC_SESSION_ID: 'worker' }).cache.reused, 1);
  task.planVersion++;
  const revised = read().cache;
  assert.equal(revised.sameRevision, false);
  assert.equal(revised.reused, 0);
  assert.doesNotMatch(JSON.stringify(initial), /privateMarker/u);
  assert.equal(fs.existsSync(path.join(root, '.craft')), false);
  assert.doesNotMatch(fs.readFileSync(path.join(getTaskDir(root, task.taskId), 'slim-index.json'), 'utf8'),
    /privateMarker/u);
  assert.equal(read({ CRAFT_SLIM_EXPAND: 'nearby' }).cache.delta.length, 4);
  assert.equal(read({ CRAFT_SLIM_EXPAND: 'full' }).cache.delta.length, 6);
  params.revision = 'edited';
  fs.writeFileSync(file, 'a\nnew');
  assert.deepEqual(read().cache.delta, [[0, 2]]);
  params.failures = 1;
  assert.deepEqual(read().cache.delta, [[0, 2]]);
  assert.equal(read({ CRAFT_SLIM: 'off' }).cache, undefined);
  assert.equal(read({ SC_USAGE_ADVICE: 'off' }).usage, undefined);
  assert.equal(read({ CRAFT_TASK_PROVIDERS: '{"compression":false}' }).cache, undefined);
  assert.equal(read({ CRAFT_TASK_PROVIDERS: '{"usage":"external"}' }).usage, undefined);
  assert.equal(read({ CRAFT_TASK_PROVIDERS: '{' }).usage, undefined);
  task.approved = false;
  assert.equal(read().cache, undefined);
  task.approved = true;
  params.analysis.status = 'deferred';
  assert.equal(read().cache, undefined);
  params.analysis.status = 'complete';
  params.validateOwner = () => { throw new Error('expired'); };
  assert.throws(read, /expired/u);
});

test('closed billing, interventions, latency and recurring signatures use independent evidence', (t) => {
  const { root, read } = fixture(t);
  const attempt = (ok) => recordAttempt(root, 'task', { commands: ['test'],
    ok,
    status: ok ? 'pass' : 'fail',
    signature: 'red' });
  attempt(false);
  attempt(false);
  attempt(true);
  const log = { type: 'token_usage_record',
    timestamp: new Date().toISOString(),
    payload: { task_id: 'task',
      stage: 'plugin',
      agent_id: 'local',
      response_id: 'a',
      usage: { input_tokens: 10,
        output_tokens: 6,
        cached_input_tokens: 8,
        reasoning_output_tokens: 3 } } };
  const request = { task: 'task', host: 'codex', id: 'a', stage: 'plugin', agent: 'local', usdMicros: 7 };
  const bill = { task: 'task',
    schema: 'craft.requests.v1',
    closed: true,
    requests: [request],
    humanInterventions: 2,
    requestedAt: Date.now() - 500 };
  fs.writeFileSync(path.join(root, 'usage'), JSON.stringify(log));
  fs.writeFileSync(path.join(root, 'links'), JSON.stringify(bill));
  measureUsage(root, 'task', 'usage', 'codex', 'links');
  recordAcceptance(root, 'task', [{ item: 'ok', result: 'pass' }]);
  const { usage } = read();
  assert.equal(usage.ordinaryInput, 2);
  assert.equal(usage.reasoning, 3);
  assert.equal(usage.output, 6);
  assert.equal(usage.pluginUsdMicros, 7);
  assert.equal(usage.actualUsdMicros, 7);
  const summary = metrics(root)[0].indicators;
  assert.equal(summary.firstAcceptanceRate, 1);
  assert.equal(summary.usdMicrosPerSuccess, 7);
  assert.equal(summary.interventions, 2);
  assert.equal(summary.repeatErrorRate, 0.5);
  assert.ok(summary.meanAcceptanceMs >= 500);
  assert.equal(indicators([]).repeatErrorRate, null);
  const sample = { passed: true,
    latestAcceptance: true,
    usage: { coverage: 'complete',
      charges: [['a', 3]],
      tokens: { input_tokens: 4 },
      host: 'claude' } };
  assert.equal(indicators([sample, sample]).usdMicrosPerSuccess, null);
  assert.equal(effectiveness(sample, {}, {}).ordinaryInput, 4);
});

test('bounded cache degrades on unsafe files, invalid scopes and competing cache paths', (t) => {
  const { root, params, read } = fixture(t);
  const { focus } = params.impact.business;
  const dir = getTaskDir(root, 'task');
  fs.writeFileSync(path.join(root, 'a.ts'), 'x\nabcdef\n\ny');
  focus.limit = 1;
  assert.equal(read().cache.deferred, 1);
  assert.equal(read({ CRAFT_SLIM_EXPAND: 'full' }).cache.delta.length, 1);
  for (const field of [{ repo: 1 }, { line: -2 }, { line: 2.2 }, { index: -1 }, { index: 4 }]) {
    focus.selected = [{ repo: 0, index: 0, line: 1, ...field }];
    assert.equal(read().incomplete, true);
  }
  focus.selected = [];
  params.validateOwner = () => {
    const file = path.join(dir, 'slim-index.json');
    fs.unlinkSync(file);
    fs.mkdirSync(file);
  };
  assert.equal(read().incomplete, true);
  assert.deepEqual(read({ CRAFT_TASK_PROVIDERS: '[]' }), {});
  assert.deepEqual(read({ CRAFT_TASK_PROVIDERS: 'false' }), {});
  assert.deepEqual(read({ CRAFT_TASK_PROVIDERS: '1' }), {});
  params.signals = { compression: { source: 'disabled' }, usage: { source: 'external' } };
  assert.deepEqual(read(), {});
  const row = { failures: 1, usage: { host: 'codex', tokens: { cache_read_tokens: 10 } } };
  const signals = { recall: { counts: { displayed: 2, adoptions: 1 } } };
  const analysis = { experiment: { summary: { eligible: true } } };
  assert.equal(effectiveness(row, signals, analysis).indicators.repeatErrorRate, null);
  row.usage.tokens = { input_tokens: 1 };
  assert.equal(effectiveness(row, signals, analysis).ordinaryInput, null);
});
