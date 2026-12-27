import { recordTrace } from 'craft-common-base/trace';
import { handleContextHookPayload } from '../hook.ts';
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
    member: 'experience', confirmedByUser: true,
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

test('host reconciles each task independently, skips unchanged inputs and exposes no private bodies', (t) => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'host-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 }));
  execFileSync('git', ['init', '-q', root]);
  const globalDir = path.join(root, 'home');
  const tmp = path.join(root, '.craft/tmp');
  const store = new CraftContextStore(root, { globalDir });
  const env = { ...process.env };
  t.after(() => { process.env = env; });
  process.env = { ...env, SC_TASK_ID: 'A', CRAFT_TRACE: 'off' };
  const run = () => runCraftCtx(['reconcile', '--global-dir', globalDir], root);
  const check = () => JSON.parse(run().output);
  const hook = () => handleContextHookPayload({ cwd: root, prompt: '回归验证' }, globalDir);
  assert.equal(check().capture, 'empty');
  const at = new Date().toISOString();
  const command = 'node --test';
  const file = path.join(tmp, 'tasks/A/verify-last.json');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const receipt = { at,
    taskId: 'A',
    recoveredFromFailure: true,
    ok: true,
    status: 'pass',
    antiGaming: true,
    mutatedDuringRun: false,
    diffHash: 'digest',
    testCommands: [command] };
  const write = (data: object) => fs.writeFileSync(file, JSON.stringify(data));
  write(receipt);
  fs.writeFileSync(path.join(tmp, 'ctx-drafts.jsonl'), JSON.stringify({ taskId: 'A', at, headline: 'private problem', command }));
  process.env.SC_TASK_ID = 'B';
  assert.equal(check().capture, 'processed');
  process.env.SC_TASK_ID = 'A';
  process.env.CRAFT_CTX_AUTO_LEARN = 'off';
  hook();
  assert.equal(check().capture, 'disabled');
  delete process.env.CRAFT_CTX_AUTO_LEARN;
  assert.doesNotMatch(JSON.stringify(hook()), /private/u);
  assert.equal(check().capture, 'unchanged');
  const state = () => fs.statSync(path.join(store.runtimeTmpDir(), 'ctx-distill-state.json')).mtimeMs;
  const stamp = state();
  hook();
  assert.equal(state(), stamp);
  const id = store.search('回归验证').items[0].entry.id;
  assert.equal(store.show(id).entry?.trustState, 'trial');
  const useId = store.use({ id, taskId: 'B', actionId: 'match' }).useId;
  process.env.SC_TASK_ID = 'B';
  const other = path.join(tmp, 'tasks/B/verify-last.json');
  fs.mkdirSync(path.dirname(other), { recursive: true });
  fs.writeFileSync(other, JSON.stringify({ ...receipt, at: new Date().toISOString(), taskId: 'B', ctxUseId: useId }));
  process.env.CRAFT_CTX_AUTO_LEARN = 'off';
  hook();
  assert.equal(store.show(id).entry?.trustState, 'trial');
  delete process.env.CRAFT_CTX_AUTO_LEARN;
  const ledger = path.join(tmp, 'ctx-corrections.jsonl');
  fs.writeFileSync(ledger, 'x'.repeat(262145));
  hook();
  assert.equal(store.show(id).entry?.hitCount, 1);
  assert.equal(check().capture, 'feedback-only');
  assert.equal(store.capturePending(), 'unavailable');
  assert.equal(state(), stamp);
  fs.unlinkSync(ledger);
  hook();
  assert.equal(store.show(id).entry?.hitCount, 1);
  const general = store.upsert({ member: 'experience', confirmedByUser: true,
    concept: 'procedure',
    scopeTier: 'local',
    scopeTag: store.defaultRepoScope,
    summary: 'manual review',
    tags: [],
    verified: true,
    sections: { conclusion: 'review', boundary: 'local', verification: 'test' } }).entry!;
  const applied = store.use({ id: general.id, taskId: 'B', actionId: 'review' }).useId;
  process.env.CRAFT_CTX_AUTO_PROMOTE = 'off';
  fs.writeFileSync(other, JSON.stringify({ ...receipt, at: new Date().toISOString(), taskId: 'B', ctxUseId: applied }));
  hook();
  assert.equal(store.show(general.id).entry?.hitCount, 1);
  delete process.env.CRAFT_CTX_AUTO_PROMOTE;
  fs.writeFileSync(other, '{');
  assert.equal(run().exitCode, 1);
  assert.doesNotThrow(hook);
  fs.writeFileSync(other, 'x'.repeat(262145));
  assert.equal(check().capture, 'unavailable');
  delete process.env.SC_TASK_ID;
  assert.equal(run().exitCode, 2);
  const hookAlias = path.join(root, 'prompt.ts');
  fs.symlinkSync(path.resolve(import.meta.dirname, '../hook.ts'), hookAlias);
  const prompt = execFileSync(process.execPath, [hookAlias], { input: '{}', encoding: 'utf8', cwd: root });
  assert.deepEqual(JSON.parse(prompt), {});
  const stdin = execFileSync(process.execPath, ['--input-type=module', '-'], {
    input: "import './cli.ts'; import './hook.ts';",
    cwd: import.meta.dirname + '/..',
    encoding: 'utf8',
  });
  assert.equal(stdin, '');
  const alias = path.join(root, 'context.ts');
  fs.symlinkSync(path.resolve(import.meta.dirname, '../cli.ts'), alias);
  assert.match(execFileSync(process.execPath, [alias, '--help'], { encoding: 'utf8' }), /reconcile/u);
});

test('repeated measured expansions generate one bounded trial suggestion per task', t => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'advice-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 }));
  const globalDir = path.join(root, 'home');
  const traceDir = path.join(root, 'traces');
  const env = process.env;
  t.after(() => { process.env = env; });
  process.env = { ...env,
    SC_TASK_ID: 'A',
    CRAFT_TRACE: 'on',
    CRAFT_TASK_PROVIDERS: '{}',
    CRAFT_TRACE_DIR: traceDir };
  const expand = () => recordTrace({ plugin: 'craft-slim',
    cmd: 'expand',
    repoRoot: root,
    outcome: 'ok',
    durationMs: 10,
    metrics: { expanded_chars: 20 } });
  const read = () => JSON.parse(runCraftCtx(['reconcile', '--global-dir', globalDir], root).output).optimization;
  const hook = (budget = 1200) => handleContextHookPayload({ prompt: 'help', cwd: root }, globalDir, 'codex', budget);
  assert.equal(read(), undefined);
  const first = expand();
  fs.appendFileSync(first.path!, JSON.stringify(first.event) + '\n');
  assert.deepEqual(hook(), {});
  expand();
  assert.deepEqual(read(), {
    advisory: true,
    strategy: 'retain_more_context',
    expansions: 2,
    expandedChars: 40,
    stage: 'trial',
  });
  process.env.SC_TASK_ID = 'B';
  assert.deepEqual(hook(), {});
  process.env.SC_TASK_ID = 'A';
  process.env.CRAFT_CTX_USAGE_ADVICE = 'off';
  assert.deepEqual(hook(), {});
  delete process.env.CRAFT_CTX_USAGE_ADVICE;
  process.env.CRAFT_TASK_PROVIDERS = '{"compression":false}';
  assert.equal(read(), undefined);
  process.env.CRAFT_TASK_PROVIDERS = '{}';
  assert.deepEqual(hook(1), {});
  assert.match(JSON.stringify(hook()), /试用建议/u);
  assert.deepEqual(hook(), {});
  process.env.SC_TASK_ID = 'B';
  expand();
  expand();
  const ag = () => handleContextHookPayload({ lastUserInput: 'question', cwd: root }, globalDir, 'antigravity');
  assert.match(JSON.stringify(ag()), /试用建议/u);
  assert.deepEqual(ag(), {});
  fs.appendFileSync(first.path!, '{\n');
  assert.equal(read(), undefined);
});
