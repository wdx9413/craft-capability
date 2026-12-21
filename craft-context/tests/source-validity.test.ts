import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { runCraftCtx } from '../cli.ts';
import { CraftContextStore } from '../context-cli-store.ts';

test('code evidence gates adoption, maintenance and revision-by-revision revalidation', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'source-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const globalDir = path.join(root, 'personal');
  fs.mkdirSync(globalDir);
  const store = new CraftContextStore(root, { globalDir });
  const write = (file: string, body: string) => fs.writeFileSync(path.join(root, file), body);
  const cli = (...args: string[]) => runCraftCtx([...args, '--json', '--global-dir', globalDir], root);
  const save = (summary: string, ...args: string[]) => {
    const result = cli('upsert', '--member', 'knowledge', '--kind', 'rule', '--summary', summary,
      '--conclusion', summary, '--boundary', 'checkout', '--verify', 'local test', '--verified', '--confirm-user', '--force-new', ...args);
    assert.equal(result.exitCode, 0, result.output);
    return JSON.parse(result.output).entry.id;
  };
  write('rule.ts', 'export const limit = 1;');
  write('other.ts', 'export const fee = 2;');
  const base = save('limit rule', '--path', 'rule.ts');
  const middle = save('quota policy', '--derives-from', base);
  const leaf = save('terminal decision', '--derives-from', middle);
  const sibling = save('other logic', '--supports', base, '--path', 'other.ts');
  const foreign = save('other checkout', '--path', 'rule.ts', '--worktree', globalDir);
  const here = save('local checkout', '--path', 'other.ts', '--worktree', root);
  const use = (id: string) => cli('use', '--id', id, '--task', 'case', '--action', 'check');
  assert.equal(use(foreign).exitCode, 1);
  assert.equal(use(here).exitCode, 0);
  const applied = JSON.parse(use(leaf).output);
  const ref = createHash('sha256').update(JSON.stringify(applied.useId)).digest('hex');
  const resolve = () => JSON.parse(cli('resolve-use', ref, '--task', 'case').output).status;
  write('unrelated.ts', 'export default 0');
  assert.equal(resolve(), 'current');
  assert.equal(store.maintain().staleCandidates.length, 0);
  write('rule.ts', 'export const limit = 5;');
  fs.mkdirSync(path.join(root, '.craft/tmp/tasks/case'), { recursive: true });
  write('.craft/tmp/tasks/case/verify-last.json', JSON.stringify({ taskId: 'case',
    at: new Date().toISOString(),
    ctxUseId: applied.useId,
    ok: true,
    status: 'pass',
    antiGaming: true,
    mutatedDuringRun: false,
    testCommands: ['node --test'],
    diffHash: 'verified' }));
  const review = JSON.parse(cli('reconcile', '--task', 'case').output);
  assert.equal(store.history(leaf).feedbacks.length, 0);
  assert.equal(review.direct, 2);
  assert.equal(review.derived, 2);
  assert.equal(resolve(), 'source-changed-or-unavailable');
  assert.equal(use(leaf).exitCode, 1);
  assert.equal(use(base).exitCode, 1);
  assert.equal(use(sibling).exitCode, 0);
  assert.equal(store.history(leaf).uses.length, 1);
  const explain = () => store.explain(leaf, 'terminal decision');
  assert.equal(explain().blockedBy, base);
  assert.ok(explain().reasons.includes('source-changed-or-unavailable'));
  const preview = store.maintain();
  assert.deepEqual(preview.staleCandidates.map((item) => item.id), [base, middle, leaf]);
  assert.ok(preview.staleCandidates[2].detail.includes(base));
  assert.deepEqual(preview.demotedIds, []);
  assert.deepEqual(store.maintain({ apply: true }).demotedIds, [base, middle, leaf]);
  assert.equal(use(leaf).exitCode, 1);
  assert.equal(resolve(), 'unavailable');
  const revise = (id: string, summary: string, ...args: string[]) =>
    save(summary, '--action', 'update', '--target', id, '--expected-revision', '1', ...args);
  revise(base, 'limit rule');
  revise(middle, 'quota policy');
  revise(leaf, 'terminal decision');
  assert.equal(use(leaf).exitCode, 0);
  assert.equal(resolve(), 'revision-changed');
  save('limit rule changed', '--action', 'update', '--target', base);
  assert.equal(explain().blockedBy, base);
  fs.writeFileSync(path.join(store.tierDir('local'), 'index.yaml'), 'invalid');
  assert.equal(explain().blockedBy, base);
  assert.equal(use(leaf).exitCode, 1);
  assert.equal(use(sibling).exitCode, 0);
  const replacement = save('replacement', '--action', 'supersede', '--target', sibling, '--derives-from', base);
  assert.equal(store.show(replacement).entry?.relations?.[0].sourceRevision, 3);
  fs.unlinkSync(path.join(root, 'rule.ts'));
  const rejected = cli('upsert', '--path', 'absent.ts', '--action', 'update', '--target', base, '--member', 'knowledge',
    '--kind', 'rule', '--summary', 'limit rule', '--conclusion', 'limit rule',
    '--boundary', 'checkout', '--verify', 'review', '--verified');
  assert.match(rejected.output, /Source file unavailable/u);
  assert.equal(store.show(base).entry?.revision, 3);
  assert.equal(use(replacement).exitCode, 1);
  const digest = store.show(base).entry?.sourceDigest;
  save('source pending', '--action', 'update', '--target', base);
  assert.ok(digest);
  assert.equal(store.show(base).entry?.sourceDigest, digest);
  assert.equal(use(base).exitCode, 1);
});

test('effect counts adopted tasks separately from displays, retries and revoked outcomes', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'effect-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const globalDir = path.join(root, 'personal');
  const store = new CraftContextStore(root, { globalDir });
  const { id } = store.upsert({ member: 'experience', confirmedByUser: true,
    concept: 'procedure',
    scopeTier: 'local',
    scopeTag: store.defaultRepoScope,
    summary: '重跑最小失败用例',
    tags: ['retry'],
    verified: true,
    sections: { conclusion: '先复现', verification: '单测', boundary: '回归测试' } }).entry!;
  assert.match(runCraftCtx(['--help'], root).output, /\beffect\b/u);
  assert.equal(runCraftCtx(['effect', '--global-dir', globalDir], root).exitCode, 1);
  const read = () => JSON.parse(runCraftCtx(['effect', id, '--global-dir', globalDir], root).output);
  const use = (taskId: string) => store.use({ id, taskId, actionId: 'probe' }).useId!;
  store.search('retry', { taskId: 'seen' });
  store.recordDisplayEvent({ taskId: 'seen', items: [{ id, revision: 1 }], query: 'retry' });
  store.search('retry');
  use('pending');
  store.feedbackFromUse(use('neutral'), 'unknown');
  const hit = store.feedbackFromUse(use('success'), 'hit', undefined, { evidenceId: 'check' });
  assert.equal(store.feedbackFromUse(use('success'), 'hit', undefined, { evidenceId: 'check' }).skipped, true);
  const history = runCraftCtx(['history', id, '--global-dir', globalDir, '--json'], root);
  assert.equal(JSON.parse(history.output).feedbacks.filter((item: { outcome: string }) => item.outcome === 'hit').length, 1);
  assert.equal(store.feedbackFromUse(use('bad'), 'fail').skipped, true);
  store.feedbackFromUse(use('bad'), 'hit', undefined, { evidenceId: 'failure' });
  store.feedbackFromUse(use('bad'), 'fail', undefined, { evidenceId: 'failure' });
  assert.equal(store.feedbackFromUse(use('bad'), 'fail', undefined, { evidenceId: 'retry' }).skipped, true);
  assert.equal(store.feedbackFromUse(use('bad'), 'fail').skipped, true);
  assert.deepEqual(read(), { revision: 1, displayed: 1, adopted: 4, successful: 1, failed: 1, unknown: 2 });
  store.revoke(id, hit.eventId);
  assert.equal(read().successful, 0);
  assert.equal(store.feedbackFromUse(use('other'), 'fail', undefined, { evidenceId: 'other' }).demoted, true);
  assert.equal(read().failed, 2);
  assert.equal(runCraftCtx(['effect', '--id', 'missing', '--global-dir', globalDir], root).exitCode, 1);
});
