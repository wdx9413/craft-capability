import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { getTaskDir, writeTaskState } from './lib/task-state.mjs';
import { recordAcceptance, recordAttempt } from './lib/outcomes.mjs';
import { steer } from './lib/steering.mjs';
import { summarize } from '../../craft-usage/selection.mjs';
import './fixtures/isolated-state.mjs';

test('cost per accepted task charges failures and withholds incomplete and shared requests', () => {
  const sample = (id, ok) => ({
    observed: ['impact'],
    latestAcceptance: ok,
    firstAcceptance: ok,
    passed: true,
    usage: {
      host: 'codex',
      coverage: 'complete',
      charges: [[id, 500]],
      tokens: { input_tokens: 100, output_tokens: 20 },
    },
  });
  const first = sample('a', true);
  const lost = sample('b', false);
  const [group] = summarize([first, lost]);
  assert.deepEqual(group.observations.impact, { tasks: 2, accepted: 1 });
  assert.equal(group.tokensPerSuccess, 240);
  assert.equal(group.usdMicrosPerSuccess, 1000);
  assert.equal(group.firstAcceptanceRate, 0.5);
  assert.equal(summarize([lost])[0].tokensPerSuccess, null);
  assert.equal(summarize([first, first])[0].tokensPerSuccess, null);
  lost.usage.coverage = 'partial';
  assert.equal(summarize([first, lost])[0].usdMicrosPerSuccess, null);
  lost.usage.coverage = 'complete';
  lost.usage.tokens.input_tokens = Number.MAX_SAFE_INTEGER;
  assert.equal(summarize([first, lost])[0].tokensPerSuccess, null);
  first.uses = ['recorded'];
  assert.equal(summarize([first, lost]).length, 2);
});

test('scoped feedback promotes, suspends and drops obsolete acceptance evidence', (t) => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'feedback-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const task = { mode: 'auto', scopeFiles: ['one'], acceptanceItems: ['secret', 'other'] };
  const inputs = { signals: { protection: {}, usage: {}, compression: {} } };
  const current = () => steer(root, { ...task, taskId: 'future' }, inputs, 0).feedback;
  const plan = (taskId, planSummary = 'first') => writeTaskState(root,
    { ...task, taskId, planSummary }, { approvePlan: true });
  const assess = (id, result) => {
    recordAttempt(root, id, { commands: ['test'], ok: true, status: 'pass', ctxUseId: 'private' });
    recordAcceptance(root, id, [{ item: 'other', result: 'pass' }, { item: 'secret', result }]);
  };
  assert.equal(current().lessons.length, 0);
  plan('future');
  assert.equal(current().lessons.length, 0);
  for (const id of ['first', 'second']) {
    plan(id);
    assess(id, 'pass');
  }
  assert.equal(current().lessons[0].action, 'reuse');
  assert.equal(current().attribution[0].tasks, 2);
  assert.doesNotMatch(JSON.stringify(current()), /secret|private/u);
  assess('second', 'fail');
  assert.equal(current().lessons[0].action, 'suspend');
  assert.equal(current().lessons[1].action, 'reuse');
  assert.equal(current().proposals[0].reason, 'qa_regression');
  assess('second', 'pass');
  assert.equal(current().lessons[0].action, 'suspend');
  const state = path.join(getTaskDir(root, 'second'), 'state.json');
  const raw = fs.readFileSync(state);
  for (const field of [{ approved: false }, { approvedPlanHash: '' }, { taskId: 'other' },
    { mode: 'different' }, { scopeFiles: ['other'] }]) {
    fs.writeFileSync(state, JSON.stringify({ ...JSON.parse(raw), ...field }));
    assert.equal(current().lessons[0].action, 'observe');
  }
  fs.unlinkSync(state);
  assert.equal(current().lessons[0].action, 'observe');
  fs.writeFileSync(state, raw);
  plan('second', 'changed');
  assert.equal(current().lessons[0].action, 'observe');
  inputs.signals.usage.counts = { inputTokens: 90, reworkInputTokens: 60 };
  inputs.signals.compression.counts = { expansions: 3 };
  inputs.signals.recall = { counts: { displayed: 2, adoptions: 0 } };
  assert.equal(steer(root, { ...task, taskId: 'future' }, inputs, 0,
    { warning: false, limit: 1000, used: 30 }).strategy.route, 'focus');
  inputs.signals.protection.counts = { denials: 2 };
  assert.equal(current().proposals.length, 4);
  assert.equal(current().pressure.reworkShare, 2 / 3);
  inputs.signals.usage.counts.reworkInputTokens = 100;
  assert.equal(current().pressure.reworkShare, null);
  fs.writeFileSync(state, '{');
  assert.deepEqual(current().attribution, []);
});
