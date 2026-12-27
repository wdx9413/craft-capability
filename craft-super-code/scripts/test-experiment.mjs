import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { digest } from './lib/worktree-snapshot.mjs';
import { dispatch } from './lib/dispatch.mjs';
import { experiment } from './lib/experiment.mjs';
import { getTaskDir } from './lib/task-state.mjs';
import { advise } from '../../craft-usage/advice.mjs';
import { compare } from '../../craft-usage/experiment.mjs';
import './fixtures/isolated-state.mjs';

function evidence() {
  const manifest = ['fix', 'plan'].map((name) => ({
    name, task_digest: digest(name), model_digest: digest('model'), environment_digest: digest('env'),
  }));
  const rounds = [0, 1, 2].map((i) => manifest.flatMap((task) => {
    const base = { ...task,
      mode: 'native',
      selection: 'free',
      human_interventions: 0,
      ok: true,
      exit: 0,
      independent_review: 'passed',
      calls: 1,
      chosen: [],
      executed: false,
      ms: 10 + i,
      usage: { input_tokens: 30, output_tokens: 10 } };
    const candidate = { ...base,
      mode: 'plugins',
      chosen: ['slim'],
      executed: true,
      strategy: 'focus',
      tool_digest: digest('slim'),
      usage: { input_tokens: 20, output_tokens: 10 },
      ms: 8 + i };
    return i % 2 ? [candidate, base] : [base, candidate];
  }));
  return { manifest, rounds, strategy: 'focus' };
}

test('paired trials require observed execution, quality, cost and time without causal claims', () => {
  const input = evidence();
  const report = compare(input);
  assert.ok(report.eligible);
  assert.deepEqual(advise({ paired: input }).paired, report);
  assert.throws(() => advise({ paired: input, attempts: [] }));
  assert.equal(advise({ attempts: [], budget: 0 }).trial, null);
  assert.equal(report.causal, false);
  assert.equal(report.plugins.tokensPerSuccess, 30);
  assert.equal(report.native.tokensPerSuccess, 40);
  assert.equal(report.byRole.slim.observed, 6);
  const row = input.rounds[0][1];
  row.human_interventions++;
  assert.equal(compare(input).eligible, false);
  row.human_interventions--;
  row.ok = false;
  row.independent_review = 'rejected';
  assert.deepEqual(compare(input).replay, [[0, 0]]);
  assert.equal(compare(input).plugins.tokensPerSuccess, 36);
  row.ok = true;
  row.independent_review = 'passed';
  row.ms = 100;
  assert.equal(compare(input).eligible, false);
  row.ms = 10;
  row.usage.input_tokens = 80;
  assert.equal(compare(input).eligible, false);
  for (const change of [{ tool_digest: digest('other') }, { calls: 0 }, { chosen: ['other'] },
    { strategy: 'bypass' }, { selection: 'forced' }, { mode: 'native' },
    { model_digest: digest('other') }, { ms: -1 }, { executed: false }]) {
    const bad = evidence();
    Object.assign(bad.rounds[0][1], change);
    assert.throws(() => compare(bad));
  }
  const duplicate = evidence();
  duplicate.rounds[2] = duplicate.rounds[0];
  assert.throws(() => compare(duplicate));
  const swapped = evidence();
  swapped.rounds[1].reverse();
  assert.throws(() => compare(swapped));
  const failed = evidence();
  for (const pair of failed.rounds.flat()) {
    pair.ok = false;
    pair.independent_review = 'rejected';
  }
  assert.equal(compare(failed).plugins.tokensPerSuccess, null);
  const unused = evidence();
  for (const pair of unused.rounds.flat()) {
    Object.assign(pair, { executed: false, chosen: [], tool_digest: null });
  }
  assert.equal(compare(unused).adoption, 0);
  assert.equal(compare(unused).eligible, false);
});

test('trial is local, approved by digest, revocable and rolled back on failed verification', (t) => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'experiment-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 4 }));
  const task = { taskId: 'task',
    mode: 'auto',
    branch: 'trial',
    planHash: 'plan',
    planVersion: 1,
    approved: true,
    approvedPlanHash: 'plan' };
  const dir = getTaskDir(root, task.taskId);
  fs.mkdirSync(dir, { recursive: true });
  const read = (approval) => experiment(root, task, { SC_EXPERIMENT_APPROVAL: approval });
  const { binding } = experiment(root, task);
  const input = { ...evidence(), binding };
  const save = () => fs.writeFileSync(path.join(dir, 'experiment.json'), JSON.stringify(input));
  save();
  const preview = read();
  assert.equal(preview.status, 'review');
  assert.equal(preview.strategy, null);
  assert.equal(read(preview.approval).strategy, 'focus');
  assert.equal(read('off').strategy, null);
  const apply = (approval) => dispatch(root, { ...task, scopeFiles: [], acceptanceItems: [] }, {
    signals: {}, action: 'map', files: [], failures: 0, strategy: 'standard',
  }, { SC_EXPERIMENT_APPROVAL: approval }).impact.business.focus.limit;
  assert.equal(apply(preview.approval), 1024);
  assert.equal(apply('off'), 4096);
  input.rounds[0][1].ms = 7;
  save();
  assert.equal(read(preview.approval).strategy, null);
  const key = digest(JSON.stringify(['plan', 1]));
  const receipt = (row) => fs.writeFileSync(path.join(dir, 'outcomes.json'), JSON.stringify({ [key]: row }));
  receipt({ passed: true, failures: 0 });
  const approved = read().approval;
  assert.equal(read(approved).status, 'active');
  for (const row of [{ passed: false }, { passed: true, failures: 1 },
    { passed: true, firstAcceptance: false }, { passed: true, latestAcceptance: false }]) {
    receipt(row);
    assert.equal(read(approved).status, 'rollback');
  }
  input.rounds[0][1].ms = 500;
  save();
  assert.equal(read(approved).status, 'regression');
  input.rounds[0][1].ms = 7;
  for (const row of input.rounds.flat()) row.usage.input_tokens = 30;
  save();
  assert.equal(read(approved).status, 'inconclusive');
  task.planVersion++;
  assert.equal(read(approved).status, 'stale');
  task.approved = false;
  assert.equal(read(approved).status, 'unapproved');
  task.approved = true;
  fs.writeFileSync(path.join(dir, 'experiment.json'), '{');
  assert.equal(read(approved).status, 'invalid');
});

test('native and candidate evidence require consistent exits, review and cache counters', () => {
  for (const index of [0, 1]) {
    const data = evidence();
    const row = data.rounds[0][index];
    delete row.exit;
    assert.throws(() => compare(data));
    row.exit = 0.5;
    assert.throws(() => compare(data));
    row.exit = 1;
    assert.throws(() => compare(data));
    row.ok = false;
    assert.throws(() => compare(data));
    row.independent_review = 'rejected';
    assert.doesNotThrow(() => compare(data));
    row.exit = 0;
    row.ok = true;
    assert.throws(() => compare(data));
    row.independent_review = 'passed';
    for (const cached of [-1, 1.5, null, row.usage.input_tokens + 1]) {
      row.usage.cached_input_tokens = cached;
      assert.throws(() => compare(data));
    }
    row.usage.cached_input_tokens = row.usage.input_tokens;
    assert.equal(compare(data).eligible, true);
  }
});
