import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { runCraftCtx } from '../cli.ts';
import { CraftContextStore } from '../context-cli-store.ts';

test('learn scores only adopted matching checks and retires repeated independent recurrences', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'replay-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  execFileSync('git', ['init', '-q', root]);
  const globalDir = path.join(root, 'home');
  const store = new CraftContextStore(root, { globalDir });
  const tmp = path.join(root, '.craft', 'tmp');
  const command = 'node --test private-test.mjs';
  const signature = { file: 'private-logic.ts', errorType: 'AssertionError', headline: 'private assertion 123' };
  const cli = (...args: string[]) => {
    const result = runCraftCtx([...args, '--global-dir', globalDir, '--json'], root);
    assert.equal(result.exitCode, 0, result.output);
    return JSON.parse(result.output);
  };
  const write = (task: string, props: object) => {
    const dir = path.join(tmp, 'tasks', task);
    fs.mkdirSync(dir, { recursive: true });
    const receipt = {
      taskId: task,
      at: new Date().toISOString(),
      ok: true,
      status: 'pass',
      antiGaming: true,
      testCommands: [command],
      commands: [command],
      diffHash: `diff-${task}`,
      mutatedDuringRun: false,
      ...props,
    };
    fs.writeFileSync(path.join(dir, 'verify-last.json'), JSON.stringify(receipt));
    return receipt;
  };
  const learn = (task: string) => cli('learn', '--task', task);
  const original = write('original', { recoveredFromFailure: true });
  fs.writeFileSync(path.join(tmp, 'ctx-drafts.jsonl'), JSON.stringify({
    taskId: 'original', at: original.at, command, ...signature,
  }));
  write('original', { ...original, testCommands: ['unrelated'] });
  assert.deepEqual(learn('original'), {});
  write('original', original);
  const { trial } = learn('original');
  assert.match(store.show(trial.id).body!, /原断言/u);
  assert.equal(trial.trustState, 'trial');
  assert.doesNotMatch(JSON.stringify(trial), /private/u);
  const current = () => store.show(trial.id).entry!;
  const use = (task: string) => cli('use', '--id', trial.id, '--task', task, '--action', 'replay').useId;
  const ctxUseId = use('adopt');
  write('adopt', { ctxUseId, testCommands: ['node --test unrelated.mjs'] });
  learn('adopt');
  assert.equal(current().trustState, 'trial');
  write('adopt', { ctxUseId, antiGaming: false });
  store.search('回归', { taskId: 'adopt' });
  assert.equal(current().hitCount, 0);
  write('adopt', { ctxUseId });
  learn('adopt');
  assert.equal(current().trustState, 'active');
  const failure = { ok: false, status: 'fail', exitCode: 1, signature };
  const unrelated = store.upsert({
    member: 'experience',
    concept: 'procedure',
    scopeTier: 'local',
    scopeTag: store.defaultRepoScope,
    summary: 'review manually',
    sections: { conclusion: 'read notes', boundary: 'local', verification: 'read' },
    tags: [],
    verified: true,
    forceNew: true,
  }).entry!;
  const other = store.use({ taskId: 'unrelated', id: unrelated.id, actionId: 'review' });
  write('unrelated', { ...failure, ctxUseId: other.useId });
  learn('unrelated');
  assert.equal(store.show(unrelated.id).entry?.failCount, 0);
  const replay = use('first');
  const fail = (props: object) => {
    write('first', { ...failure, ctxUseId: replay, ...props });
    learn('first');
  };
  for (const invalid of [
    { ctxUseId }, { taskId: 'another' }, { mutatedDuringRun: true }, { commands: [command, 'other'] },
    { commands: ['other'] }, { diffHash: null }, { signature: { ...signature, file: 'other.ts' } },
    { signature: undefined }, { exitCode: 3 }, { commands: null }, { signature: { ...signature, headline: 'other' } },
  ]) fail(invalid);
  assert.equal(current().failCount, 0);
  fail({});
  fail({ ctxUseId: use('first') });
  assert.equal(current().failCount, 1);
  assert.equal(current().trustState, 'active');
  write('second', { ...failure, ctxUseId: use('second') });
  store.capturePending('second');
  learn('second');
  assert.equal(current().failCount, 2);
  assert.equal(current().status, 'stale');
  assert.deepEqual(store.search('回归验证').items.map((row) => row.entry.id), [unrelated.id]);
  assert.doesNotMatch(JSON.stringify(store.history(trial.id)), /private-test|private-logic|private assertion/u);
});
