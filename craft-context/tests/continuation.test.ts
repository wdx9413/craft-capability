import { strict as assert } from 'node:assert';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test, { type TestContext } from 'node:test';
import { runCraftCtx } from '../cli.ts';
import { CraftContextStore } from '../context-cli-store.ts';
import { isolateRecovery, recoveryReceipt } from './recovery-fixture.ts';
import { matchesTaskScope, rememberVerification } from '../verification-receipts.ts';

function fixture(t: TestContext) {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'continuation-')));
  isolateRecovery(t, home);
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const root = path.join(home, 'first', 'library');
  const other = path.join(home, 'second', 'library');
  for (const repo of [root, other]) execFileSync('git', ['init', '-q', '-b', 'desk', repo]);
  const store = new CraftContextStore(root);
  const quote = '归档前核对文件内容和份数';
  const save = () => store.upsert({ member: 'knowledge',
    concept: 'rule',
    summary: quote,
    verified: true,
    confirmedByUser: true,
    scopeTier: 'local',
    scopeTag: store.defaultRepoScope,
    tags: [],
    sections: { conclusion: quote, boundary: '借阅清单', verification: '清点' } }).entry!;
  const cli = (...args: string[]) => runCraftCtx([...args, '--json'], root);
  return { home, root, other, store, quote, save, cli };
}

function legacy(t: TestContext) {
  const env = fixture(t);
  const { home, root, other, quote, store } = env;
  const source = path.join(home, 'legacy');
  fs.mkdirSync(path.join(source, 'db'), { recursive: true });
  const db = new DatabaseSync(path.join(source, 'db', 'craft.db'));
  db.exec('CREATE TABLE records(kind TEXT,id TEXT,version INTEGER,payload TEXT)');
  for (const repo of [root, other]) {
    const scope = { kind: 'project', id: createHash('sha256').update(repo).digest('hex') };
    const statement = quote + '，仅在同名文件未覆盖时适用。'.repeat(11);
    db.prepare('INSERT INTO records VALUES(?,?,1,?)').run('knowledge_claim', repo === root ? 'a' : 'b', JSON.stringify({ scope, status: 'confirmed', statement }));
  }
  db.close();
  assert.equal(store.migrateFromLegacy(source, 'global').imported, 2);
  const file = path.join(root, 'guide.md');
  fs.writeFileSync(file, quote);
  return { ...env, file };
}

test('legacy review is path scoped, keeps the original untouched and requires a fresh, independently sourced draft', (t) => {
  const { root, other, store, cli, quote, file } = legacy(t);
  const index = path.join(store.globalDir, 'index.yaml');
  const original = fs.readFileSync(index);
  const view = cli('review-legacy', '--read-only');
  assert.equal(view.exitCode, 0);
  assert.doesNotMatch(view.output, /归档|library|guide|[a-f0-9]{64}/);
  const { items } = JSON.parse(view.output);
  assert.equal(items.length, 1);
  const [{ id }] = items;
  assert.equal(JSON.parse(cli('review-legacy', '--root', other).output).items.some((x: { id: string }) => x.id === id), false);
  assert.equal(store.pipeline().unboundProjectRecords, 2);
  const args = ['review-legacy', '--id', id, '--summary', quote, '--path', 'guide.md'];
  const preview = cli(...args);
  assert.equal(preview.exitCode, 0);
  const plan = JSON.parse(preview.output).plan;
  assert.match(plan, /^[a-f0-9]{64}$/);
  assert.equal(fs.existsSync(path.join(store.tierDir('local'), 'index.yaml')), false);
  const apply = [...args, '--plan', plan, '--apply'];
  assert.notEqual(cli(...apply).exitCode, 0);
  assert.notEqual(cli(...apply, '--confirm-user', '--read-only').exitCode, 0);
  assert.notEqual(cli(...apply, '--confirm-user', '--root', other).exitCode, 0);
  fs.appendFileSync(file, '\n更正');
  assert.notEqual(cli(...apply, '--confirm-user').exitCode, 0);
  fs.writeFileSync(file, quote);
  const saved = JSON.parse(cli(...apply, '--confirm-user').output);
  assert.equal(saved.status, 'draft');
  assert.equal(store.show(saved.id).entry?.repoId, store.repoId);
  assert.equal(store.show(saved.id).entry?.trustState, 'draft');
  assert.equal(store.show(saved.id).entry?.summary, quote);
  assert.equal(store.search(quote, { recordRecall: false }).items.length, 0);
  assert.equal(JSON.parse(cli(...apply, '--confirm-user').output).id, saved.id);
  assert.equal(store.pipeline().localMembers.knowledge, 1);
  assert.equal(cli('promote', '--id', saved.id, '--confirm-user', '--expected-revision', '1').exitCode, 0);
  assert.equal(store.search(quote, { recordRecall: false }).items[0].entry.id, saved.id);
  fs.writeFileSync(file, '撤回');
  assert.equal(store.search(quote, { recordRecall: false }).items.length, 0);
  assert.deepEqual(fs.readFileSync(index), original);
  assert.equal(fs.existsSync(path.join(root, '.craft')), false);
});

test('legacy review never guesses from a directory name, a short fragment, a missing source or a forgotten entry', (t) => {
  const { home, root, store, cli, quote, file } = legacy(t);
  const response = cli('review-legacy');
  assert.equal(response.exitCode, 0);
  const [{ id }] = JSON.parse(response.output).items;
  const args = ['review-legacy', '--id', id, '--summary', quote];
  fs.symlinkSync(file, path.join(root, 'link.md'));
  for (const name of ['link.md', 'missing.md', '../guide.md', file, '.git/config']) { assert.notEqual(cli(...args, '--path', name).exitCode, 0); }
  for (const text of ['核对', '无此来源的借阅记录', '']) assert.notEqual(cli(...args, '--path', 'guide.md', '--summary', text).exitCode, 0);
  fs.writeFileSync(file, '删除原文');
  assert.notEqual(cli(...args, '--path', 'guide.md').exitCode, 0);
  assert.notEqual(cli('review-legacy', '--root', home).exitCode, 0);
  assert.notEqual(cli('review-legacy', '--apply', '--confirm-user').exitCode, 0);
  assert.equal(store.forget(id, true).applied, true);
  assert.deepEqual(JSON.parse(cli('review-legacy').output).items, []);
});

test('legacy review matches the original conclusion, never migration instructions or identifiers', (t) => {
  const { cli, file, quote } = legacy(t);
  const [{ id }] = JSON.parse(cli('review-legacy').output).items;
  const review = (text: string) => cli('review-legacy', '--id', id, '--summary', text, '--path', 'guide.md');
  const metadata = ['验证方式：历史已确认记录', '自历史 knowledge_claim (a) 迁移'];
  fs.writeFileSync(file, [quote, ...metadata].join('\n'));
  for (const text of metadata) assert.notEqual(review(text).exitCode, 0);
  assert.equal(review(quote).exitCode, 0);
});

for (const boundary of ['nested repository', 'private directory']) {
  test('legacy review rechecks the source before applying a plan inside a ' + boundary, (t) => {
    const { cli, root, quote, store } = legacy(t);
    const [{ id }] = JSON.parse(cli('review-legacy').output).items;
    const folder = path.join(root, 'docs');
    fs.mkdirSync(folder);
    fs.writeFileSync(path.join(folder, 'guide.md'), quote);
    const args = ['review-legacy', '--id', id, '--summary', quote, '--path', 'docs/guide.md'];
    const { plan } = JSON.parse(cli(...args, '--read-only').output);
    assert.ok(plan);
    if (boundary === 'nested repository') execFileSync('git', ['init', '-q', folder]);
    else process.env.CRAFT_CTX_PRIVATE_DIRS = folder;
    assert.notEqual(cli(...args).exitCode, 0);
    assert.notEqual(cli(...args, '--apply', '--confirm-user', '--plan', plan).exitCode, 0);
    assert.equal(store.pipeline().localMembers.knowledge, 0);
  });
}

test('explicit searches and earlier session displays can be attributed, without creating extra adoptions', (t) => {
  const { store, save, quote } = fixture(t);
  const { id } = save();
  const found = store.search(quote, { taskId: 'read' });
  assert.equal(store.pipeline().events.adoptionRate, 0);
  const use = { taskId: 'read', id, actionId: 'sort' };
  assert.equal(store.use({ ...use, recallId: 'fabricated' }).ok, false);
  const first = store.use(use);
  assert.ok(first.recallId);
  assert.equal(first.recallId, found.recallId);
  assert.equal(store.pipeline().events.displays, 0);
  assert.equal(store.pipeline().events.linkedSearchUses, 1);
  assert.equal(store.pipeline().events.linkedUses, 1);
  assert.equal(store.pipeline().events.adoptionRate, 1);
  store.search(quote, { taskId: 'read' });
  store.search(quote, { taskId: 'no-action' });
  assert.equal(store.pipeline().events.adoptionRate, 0.5);
  assert.equal(store.use({ ...use, taskId: 'unrelated', recallId: found.recallId }).ok, false);
  const attrs = { host: 'claude', sessionId: 'current' };
  const display = store.recordDisplayEvent({ ...attrs, query: quote, items: [{ id, revision: 1 }] })!;
  const adopt = { ...use, taskId: 'next' };
  const pending = store.use(adopt);
  assert.equal(pending.recallId, undefined);
  assert.equal(store.use({ ...adopt, ...attrs, host: 'codex', recallId: display }).ok, false);
  const linked = store.use({ ...adopt, ...attrs });
  assert.equal(linked.recallId, display);
  assert.equal(linked.useId, pending.useId);
  assert.equal(store.use(adopt).recallId, display);
  assert.equal(store.pipeline().events.linkedUses, 2);
  assert.equal(store.pipeline().events.uses, 2);
  assert.equal(store.pipeline().events.adoptionRate, 0.5);
  assert.equal(store.pipeline().events.linkedSearchUses, 1);
  assert.equal(store.history(id).uses.length, 2);
  const later = store.recordDisplayEvent({ ...attrs, query: quote, items: [{ id, revision: 1 }], nowMs: Date.now() + 1000 })!;
  assert.equal(store.use({ ...adopt, ...attrs, recallId: later }).ok, false);
});

test('a retry cannot replace a recorded session or host with one that saw the advice', (t) => {
  const { store, save, quote } = fixture(t);
  const { id } = save();
  const attrs = { host: 'claude', sessionId: 'view' };
  const display = store.recordDisplayEvent({ ...attrs, query: quote, items: [{ id, revision: 1 }] })!;
  const action = { taskId: 'check', id, actionId: 'sort' };
  const first = store.use({ ...action, host: 'codex', sessionId: 'other' });
  assert.ok(first.useId);
  assert.equal(store.use({ ...action, ...attrs, recallId: display }).ok, false);
  assert.equal(store.use({ ...action, host: 'codex', sessionId: 'view' }).ok, false);
  assert.equal(store.use({ ...action, host: 'claude', sessionId: 'other' }).ok, false);
  assert.equal(store.use(action).useId, first.useId);
  assert.equal(store.pipeline().events.linkedUses, 0);
});

test('stale plans and branches cannot settle a new task with the same name, including buffered receipts', (t) => {
  const { store, save, root } = fixture(t);
  const git = (...args: string[]) => execFileSync('git', args, { cwd: root });
  git('-c', 'user.name=test', '-c', 'user.email=test@local', 'commit', '--allow-empty', '-qm', 'fixture');
  const { id } = save();
  const taskId = 'check';
  const dir = path.join(store.runtimeTmpDir(), 'tasks', taskId);
  fs.mkdirSync(dir, { recursive: true });
  const plan = { taskId, planHash: 'feedface00001234', planVersion: 2, branch: 'desk' };
  fs.writeFileSync(path.join(dir, 'state.json'), JSON.stringify(plan));
  const use = store.use({ id, taskId, actionId: 'check' }).useId!;
  const check = { ...recoveryReceipt(taskId, 'node --test sample.test.js'), ...plan, ctxUseId: use, recovery: undefined, recoveredFromFailure: false };
  const state = path.join(dir, 'state.json');
  fs.writeFileSync(path.join(dir, 'verify-last.json'), JSON.stringify(check));
  git('switch', '-qc', 'other');
  assert.equal(matchesTaskScope(root, dir, taskId, check), false);
  assert.equal(store.use({ id, taskId, actionId: 'check' }).ok, false);
  assert.equal(store.feedbackFromVerify(undefined, undefined, { taskId }).skipped, true);
  git('switch', '-q', 'desk');
  assert.equal(matchesTaskScope(root, dir, taskId, check), true);
  fs.writeFileSync(state, '{');
  assert.equal(store.feedbackFromVerify(undefined, undefined, { taskId }).skipped, true);
  fs.unlinkSync(state);
  assert.equal(store.feedbackFromVerify(undefined, undefined, { taskId }).skipped, true);
  fs.writeFileSync(state, JSON.stringify(plan));
  for (const changes of [{ planHash: 'feedface00000000' }, { planVersion: 1 }, { branch: 'other' }, { planHash: undefined, planVersion: undefined }]) {
    const row = { ...check, ...changes };
    rememberVerification(dir, row);
    fs.writeFileSync(path.join(dir, 'verify-last.json'), JSON.stringify(row));
    assert.equal(store.feedbackFromVerify(undefined, undefined, { taskId }).skipped, true);
    store.captureAtStop(taskId);
    assert.equal(store.pipeline().events.verified, 0);
  }
  rememberVerification(dir, check);
  fs.writeFileSync(path.join(dir, 'verify-last.json'), JSON.stringify({ ...check, ctxUseId: undefined }));
  store.captureAtStop(taskId);
  assert.equal(store.pipeline().events.verified, 1);
});

test('a new plan cannot use a previous adoption even when both state and receipt have been refreshed', (t) => {
  const { store, save, root, quote } = fixture(t);
  execFileSync('git', ['-c', 'user.name=test', '-c', 'user.email=test@local', 'commit', '--allow-empty', '-qm', 'fixture'], { cwd: root });
  const { id } = save();
  const taskId = 'inspect';
  const dir = path.join(store.runtimeTmpDir(), 'tasks', taskId);
  fs.mkdirSync(dir, { recursive: true });
  const state = path.join(dir, 'state.json');
  const plan = { taskId, planHash: 'old', planVersion: 1, branch: 'desk' };
  fs.writeFileSync(state, JSON.stringify(plan));
  const lookup = store.search(quote, { taskId });
  const action = { id, taskId, actionId: 'check' };
  const old = store.use(action);
  assert.equal(old.recallId, lookup.recallId);
  assert.ok(old.useId);
  const next = { ...plan, planHash: 'next', planVersion: 2 };
  fs.writeFileSync(state, JSON.stringify(next));
  assert.deepEqual(store.pipeline(taskId).pending, []);
  const receipt = { ...recoveryReceipt(taskId, 'node --test sample.test.js'), ...next, ctxUseId: old.useId, recovery: undefined, recoveredFromFailure: false };
  rememberVerification(dir, receipt);
  fs.writeFileSync(path.join(dir, 'verify-last.json'), JSON.stringify(receipt));
  assert.equal(store.feedbackFromVerify(undefined, undefined, { taskId }).skipped, true);
  store.captureAtStop(taskId);
  assert.equal(store.pipeline().events.verified, 0);
  assert.equal(store.use({ ...action, recallId: lookup.recallId }).ok, false);
  const current = store.use(action);
  assert.ok(current.useId);
  assert.notEqual(current.useId, old.useId);
  assert.equal(store.use(action).useId, current.useId);
  assert.equal(current.recallId, undefined);
  fs.writeFileSync(path.join(dir, 'verify-last.json'), JSON.stringify({ ...receipt, at: new Date().toISOString(), ctxUseId: current.useId }));
  store.captureAtStop(taskId);
  assert.equal(store.pipeline().events.verified, 1);
});

test('an entry ID cannot authorize cross-repository use or turn a hidden suggestion into a new adoption', (t) => {
  const { store, save, other, quote } = fixture(t);
  const external = new CraftContextStore(other);
  const old = external.upsert({ member: 'knowledge',
    concept: 'rule',
    scopeTier: 'global',
    scopeTag: external.defaultRepoScope,
    tags: [],
    summary: quote,
    verified: true,
    confirmedByUser: true,
    sections: { conclusion: quote, boundary: 'other', verification: 'inspect' } }).entry!;
  assert.equal(store.search(quote, { recordRecall: false }).items.length, 0);
  assert.equal(store.use({ id: old.id, actionId: 'review', taskId: 'read' }).ok, false);
  const own = save();
  store.visibility(own.id, 'archive', true, 1);
  assert.equal(store.use({ id: own.id, actionId: 'review', taskId: 'read' }).ok, false);
  assert.equal(store.pipeline().events.uses, 0);
  store.visibility(own.id, 'normal', true, 1);
  assert.equal(store.use({ id: own.id, actionId: 'review', taskId: 'read' }).ok, true);
});
