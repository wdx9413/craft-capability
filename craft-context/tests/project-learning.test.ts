import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { CraftContextStore } from '../context-cli-store.ts';
import { runCraftCtx } from '../cli.ts';
import { isolateRecovery, recoveryReceipt } from './recovery-fixture.ts';

test('project storage follows the git common directory and migrates only on apply', (t) => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'learning-'));
  t.after(() => fs.rmSync(base, { recursive: true, force: true, maxRetries: 5 }));
  const main = path.join(base, 'main'); const wt = path.join(base, 'wt'); const
    globalDir = path.join(base, 'user');
  const store = (root: string) => new CraftContextStore(root, { globalDir });
  fs.mkdirSync(main);
  const legacy = path.join(main, '.craft', 'context', 'local');
  fs.mkdirSync(legacy, { recursive: true });
  const entry = store(main).upsert({
    member: 'memory', confirmedByUser: true,
    concept: 'rule',
    scopeTier: 'local',
    scopeTag: `device/${process.platform}`,
    tags: ['locale'],
    summary: '输出使用中文',
    sections: { conclusion: '使用中文', boundary: '文档', verification: '明确要求' },
    verified: true,
    sourceSummary: '用户要求',
  }).entry!;
  assert.ok(entry);
  const git = (...args: string[]) => execFileSync('git', args, { cwd: main });
  git('init', '-q');
  git('-c', 'user.name=Fixture', '-c', 'user.email=test-local', 'commit', '--allow-empty', '-qm', 'init');
  git('worktree', 'add', '-q', '-b', 'demo', wt);
  const migrate = (...args: string[]) => runCraftCtx(['migrate-project', '--global-dir', globalDir, ...args], main);
  assert.equal(migrate().exitCode, 0);
  assert.equal(store(main).tierDir('local'), legacy);
  assert.equal(migrate('--apply').exitCode, 0);
  assert.equal(store(main).tierDir('local'), store(wt).tierDir('local'));
  assert.ok(store(wt).show(entry.id).ok);
  assert.ok(fs.existsSync(path.join(legacy, 'index.yaml')));
  assert.equal(migrate('--apply').exitCode, 1);
  const local = store(main).upsert({ member: 'notes', confirmedByUser: true,
    concept: 'rule',
    scopeTier: 'local',
    scopeTag: store(main).defaultRepoScope,
    tags: ['uncommitted'],
    summary: '当前工作树草稿',
    worktreePath: '.',
    sections: { conclusion: '只读当前工作树', boundary: '暂存区', verification: '检查变更' },
    verified: true }).entry!;
  assert.ok(store(main).search('uncommitted').items.some((row) => row.entry.id === local.id));
  assert.ok(!store(wt).search('uncommitted').items.some((row) => row.entry.id === local.id));
  fs.writeFileSync(path.join(store(main).tierDir('local'), 'index.yaml'), 'corrupt');
  assert.equal(store(main).show(local.id).entry?.worktreePath, main);
  assert.ok(!store(wt).search('uncommitted').items.some((row) => row.entry.id === local.id));
  const old = path.join(wt, '.craft', 'context', 'local');
  fs.mkdirSync(old, { recursive: true });
  assert.equal(store(wt).tierDir('local'), old);
});

test('two projects independently verify a portable conclusion without sharing private evidence', (t) => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'portable-'));
  t.after(() => fs.rmSync(base, { recursive: true, force: true, maxRetries: 5 }));
  isolateRecovery(t,base);
  const summary = '回归测试应先复现故障再验证修复';
  let home = path.join(base, 'user');
  const setup = (project: string) => {
    const root = path.join(base, project);
    fs.mkdirSync(root);
    execFileSync('git', ['init', '-q'], { cwd: root });
    return new CraftContextStore(root, { globalDir: home });
  };
  const observer = setup('observer');
  function learn(project: string, variant = 'valid') {
    const store = setup(project);
    const entry = store.upsert({ member: 'experience', confirmedByUser: true,
      concept: 'procedure',
      trustState: 'trial',
      scopeTier: 'local',
      scopeTag: store.defaultRepoScope,
      tags: ['privateTag'],
      summary,
      sections: { conclusion: summary, boundary: variant === 'revised' ? '本地回归测试且可隔离复现' : '本地回归测试', verification: 'privateCheck' },
      taskId: `A${project}`,
      evidenceId: `proofA${project}`,
      verified: true }).entry!;
    const file = path.join(store.tierDir('local'), entry.file);
    if (variant === 'missing-boundary') fs.writeFileSync(file, fs.readFileSync(file, 'utf8').replace(/^触发边界.*$/mu, ''));
    if (variant === 'different-conclusion') fs.writeFileSync(file, fs.readFileSync(file, 'utf8').replace(/^做法结论.*$/mu, '做法结论：不同结论'));
    if (variant === 'unknown-evidence') {
      const index = path.join(store.tierDir('local'), 'index.yaml');
      fs.writeFileSync(index, fs.readFileSync(index, 'utf8').replace('"kind":"verify",', ''));
    }
    if (variant === 'unreadable-global') fs.mkdirSync(path.join(store.globalDir, 'index.yaml'));
    const use = store.use({ id: entry.id, actionId: 'privateAction', taskId: `B${project}` });
    const taskId = 'B'+project;
    const evidenceId = 'proofB'+project;
    const verify = () => {
      const dir=path.join(store.runtimeTmpDir(),'tasks',taskId);
      fs.mkdirSync(dir,{recursive:true});
      fs.writeFileSync(path.join(dir,'verify-last.json'),JSON.stringify({
        ...recoveryReceipt(taskId,'node --test regression.js'),ctxUseId:use.useId,evidenceId}));
      const feedback=store.feedbackFromVerify(undefined,undefined,{taskId});
      assert.equal(feedback.results.length,1,feedback.message);
      const eventId=store.readLocalEvents().findLast(e=>e.type==='feedback' && e.useId===use.useId)?.eventId;
      assert.ok(eventId);
      return {entry:store.show(entry.id).entry,eventId};
    };
    const result = variant==='manual' ? store.feedbackFromUse(use.useId!, 'hit', undefined, { evidenceId }) : verify();
    if (variant === 'unreadable-global') fs.rmdirSync(path.join(store.globalDir, 'index.yaml'));
    assert.equal(result.entry?.trustState, variant === 'unknown-evidence' ? 'trial' : 'active');
    const duplicate = store.feedback(entry.id, 'hit', undefined, { taskId: 'other', evidenceId: `proofB${project}` });
    assert.equal(duplicate.skipped, true);
    return { store, entry, result };
  }
  home = path.join(base,'revoked-proof');
  const mixed = learn('mixed','manual');
  const extra = mixed.store.use({id:mixed.entry.id,taskId:'C',actionId:'regression'});
  const dirC = path.join(mixed.store.runtimeTmpDir(),'tasks','C');
  fs.mkdirSync(dirC,{recursive:true});
  fs.writeFileSync(path.join(dirC,'verify-last.json'),JSON.stringify({
    ...recoveryReceipt('C','node --test regression.js'),ctxUseId:extra.useId,evidenceId:'proofC'}));
  assert.equal(mixed.store.feedbackFromVerify(undefined,undefined,{taskId:'C'}).results.length,1);
  const event = mixed.store.readLocalEvents().find(e=>e.type==='feedback' && e.useId===extra.useId);
  assert.ok(event?.verification);
  assert.equal(mixed.store.revoke(mixed.entry.id,event.eventId).entry?.trustState,'active');
  learn('after-revocation');
  assert.equal(setup('withdrawal-observer').search(summary).items.length,0);
  home = path.join(base,'user');
  learn('manual-a','manual');
  learn('manual-b','manual');
  assert.equal(observer.search(summary).items.length,0);
  learn('boundary', 'missing-boundary');
  learn('conclusion', 'different-conclusion');
  learn('legacy', 'unknown-evidence');
  const first = learn('first');
  assert.equal(observer.search(summary).items.length, 0);
  learn('unavailable', 'unreadable-global');
  assert.equal(observer.search(summary).items.length, 0);
  const second = learn('second');
  const { items } = observer.search(summary);
  assert.equal(items.length, 1);
  assert.equal(items[0]?.entry.scopeTier, 'global');
  assert.doesNotMatch(JSON.stringify(items), /private|proof|first|second/);
  assert.equal(second.store.revoke(second.entry.id, second.result.eventId).entry?.trustState, 'trial');
  assert.equal(observer.search(summary).items.length, 0);
  const global = items[0].entry;
  const recheck = (...args: string[]) => runCraftCtx(['recheck', '--global-dir', path.join(base, 'user'),
    '--id', global.id, '--expected-revision', String(global.revision), ...args], path.join(base, 'observer'));
  const globalIndex = path.join(base, 'user/index.yaml');
  const suspended = fs.readFileSync(globalIndex, 'utf8');
  fs.writeFileSync(globalIndex, suspended.replace(summary, 'unrecognized'));
  assert.equal(recheck().exitCode, 1);
  fs.writeFileSync(globalIndex, suspended);
  assert.equal(observer.promote({ entryId: global.id }).ok, false);
  assert.equal(recheck('--expected-revision', '0').exitCode, 1);
  assert.equal(JSON.parse(recheck().output).requiredProjects, 2);
  assert.throws(() => first.store.recheck(first.entry.id, first.store.show(first.entry.id).entry!.revision, true), /global template/);
  assert.equal(recheck('--apply').exitCode, 0);
  assert.equal(recheck('--apply').exitCode, 1);
  learn('old-scope');
  learn('new-a', 'revised');
  assert.equal(observer.search(summary).items.length, 0);
  learn('new-b', 'revised');
  assert.equal(observer.search(summary).items.length, 1);
  const active = observer.show(global.id).entry!;
  assert.throws(() => observer.recheck(global.id, active.revision, false), /suspended template/);
  first.store.feedback(first.entry.id, 'misleading');
  assert.ok(first.store.forget(first.entry.id).derivedIds.includes(items[0].entry.id));
  assert.ok(first.store.forget(first.entry.id, true).applied);
  assert.equal(observer.search(summary).items.length, 0);
  home = path.join(base, 'early');
  const early = learn('early-first');
  early.store.feedback(early.entry.id, 'misleading');
  const local = early.store.show(early.entry.id).entry!;
  const retry = (apply: boolean) => early.store.recheck(local.id, local.revision, apply);
  assert.equal(retry(false).applied, false);
  const failure = t.mock.method(early.store, 'upsert', () => ({ ok: false }));
  assert.throws(() => retry(true), /Cannot stage/);
  failure.mock.restore();
  assert.ok(retry(true).applied);
  learn('early-b', 'revised');
  assert.equal(setup('early-observer').search(summary).items.length, 0);
  learn('early-c', 'revised');
  assert.equal(setup('early-consumer').search(summary).items.length, 1);
});

test('a changed source excludes the entire derived chain on recall', (t) => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'sources-'));
  t.after(() => fs.rmSync(base, { recursive: true, force: true, maxRetries: 5 }));
  const store = new CraftContextStore(base, { globalDir: path.join(base, 'user') });
  fs.writeFileSync(path.join(base, 'source'), 'start');
  let parent = '';
  for (const summary of ['源文档', '间接引用', '最终结论']) {
    const row = store.upsert({ member: 'knowledge', confirmedByUser: true,
      concept: 'rule',
      scopeTier: 'local',
      scopeTag: store.defaultRepoScope,
      tags: ['evidence'],
      summary,
      sections: { conclusion: summary, boundary: '本地验证', verification: '检查文档' },
      forceNew: true,
      verified: true,
      ...(parent ? { relations: [{ kind: 'derives_from', targetId: parent }] } : { targetPath: 'source' }) });
    parent = row.entry!.id;
  }
  fs.writeFileSync(path.join(base, 'other'), 'unrelated');
  assert.ok(store.search('最终结论').items.some((e) => e.entry.id === parent));
  fs.writeFileSync(path.join(base, 'source'), 'changed');
  assert.equal(store.search('最终结论').items.length, 0);
});

test('unverified identity, symlink roots and malformed migrations fail closed', (t) => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'migration-'));
  t.after(() => fs.rmSync(base, { recursive: true, force: true, maxRetries: 5 }));
  const root = path.join(base, 'repo');
  const globalDir = path.join(base, 'user');
  fs.mkdirSync(root);
  const store = () => new CraftContextStore(root, { globalDir });
  const globalLock = `${globalDir}.context-writer.lock`;
  assert.equal(store().withWriter(() => {
    assert.equal(JSON.parse(fs.readFileSync(path.join(globalLock, 'owner.json'), 'utf8')).pid, process.pid);
    return fs.existsSync(globalDir);
  }), false);
  assert.equal(fs.existsSync(globalLock), false);
  fs.mkdirSync(path.join(root, '.git'));
  assert.throws(store, /Cannot verify/);
  fs.rmdirSync(path.join(root, '.git'));
  execFileSync('git', ['init', '-q', '--bare', path.join(base, 'bare')]);
  assert.throws(() => new CraftContextStore(path.join(base, 'bare'), { globalDir }), /Cannot verify/);
  execFileSync('git', ['init', '-q', root]);
  const previous = process.env.CRAFT_CTX_GLOBAL_DIR;
  try {
    delete process.env.CRAFT_CTX_GLOBAL_DIR;
    assert.ok(new CraftContextStore(root).tierDir('local').includes('projects'));
    process.env.CRAFT_CTX_GLOBAL_DIR = '~/example';
    assert.ok(new CraftContextStore(root).tierDir('local').startsWith(path.join(os.homedir(), 'example')));
  } finally {
    if (previous === undefined) delete process.env.CRAFT_CTX_GLOBAL_DIR;
    else process.env.CRAFT_CTX_GLOBAL_DIR = previous;
  }
  fs.symlinkSync(root, globalDir);
  assert.throws(store, /symlink rejected/);
  fs.unlinkSync(globalDir);
  const legacy = path.join(root, '.craft/context/local');
  const index = path.join(legacy, 'index.yaml');
  const notes = path.join(legacy, 'notes');
  const tombstones = path.join(legacy, 'tombstones.json');
  fs.mkdirSync(legacy, { recursive: true });
  fs.writeFileSync(notes, 'not a directory');
  const migrate = () => store().migrateProject(true);
  assert.throws(migrate, /Unsafe migration directory/);
  fs.unlinkSync(notes);
  fs.mkdirSync(notes);
  fs.mkdirSync(index);
  assert.throws(migrate, /Unsafe migration file/);
  fs.rmdirSync(index);
  fs.writeFileSync(index, 'malformed');
  assert.throws(migrate, /Repair local index/);
  fs.writeFileSync(index, 'entries:\n');
  fs.writeFileSync(tombstones, '{}');
  assert.throws(migrate, /Invalid tombstones/);
  fs.writeFileSync(tombstones, '[]');
  fs.writeFileSync(path.join(notes, 'orphan.md'), 'orphan');
  assert.throws(migrate, /Unindexed notes/);
  fs.unlinkSync(path.join(notes, 'orphan.md'));
  const original = fs.writeFileSync;
  for (const corruptCopy of [true, false]) {
    const writing = t.mock.method(fs, 'writeFileSync', (file: string, data: string, options: object) => {
      original(file, data, options);
      if (file.includes('-stage-') && file.endsWith('index.yaml')) original(corruptCopy ? file : index, 'changed');
    });
    assert.throws(migrate, /Migration mismatch/);
    writing.mock.restore();
    assert.equal(store().tierDir('local'), legacy);
    fs.writeFileSync(index, 'entries:\n');
  }
  assert.equal(migrate().files, 2);
});

test('invalid proof stores never count as a successful independent project', async (t) => {
  const { recordProof, reopenProof } = await import('../portable-experience.ts');
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'proof-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true, maxRetries: 5 }));
  const record = () => recordProof(home, 'safe', 'a'.repeat(64), 'b'.repeat(64), 't', 'e', false);
  assert.equal(record(), false);
  assert.throws(() => reopenProof(home, 'safe', true, assert.fail));
  const file = path.join(home, fs.readdirSync(home)[0]);
  for (const input of ['{}', '[[]]', '[[1,2,3,4]]', '[["a","b","c","d"]]']) {
    fs.writeFileSync(file, input);
    assert.throws(record, /Invalid proofs/);
  }
  fs.unlinkSync(file);
  fs.mkdirSync(file);
  assert.throws(record, /Invalid proof store/);
});

test('depth limits exclude an unbounded derivation chain', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'chain-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 }));
  const store = new CraftContextStore(root, { globalDir: path.join(root, 'user') });
  const sample = store.upsert({ member: 'knowledge', confirmedByUser: true,
    concept: 'rule',
    scopeTier: 'local',
    scopeTag: store.defaultRepoScope,
    tags: ['source'],
    summary: '根节点',
    sections: { conclusion: '根节点', boundary: '模块', verification: '验证' },
    verified: true }).entry!;
  const entries = Array.from({ length: 70 }, (_, index) => ({
    ...sample,
    id: `source${index}`,
    file: `notes/source${index}.md`,
    summary: index === 0 ? 'uniqueTerminal' : 'dependency',
    relations: index === 69 ? [] : [{ kind: 'derives_from', targetId: `source${index + 1}` }],
  }));
  for (const entry of entries) fs.writeFileSync(path.join(store.tierDir('local'), entry.file), entry.summary);
  fs.writeFileSync(path.join(store.tierDir('local'), 'index.yaml'), `entries:\n${entries.map((e) => `  - ${JSON.stringify(e)}`).join('\n')}`);
  assert.ok(store.show('source0').ok);
  assert.ok(!store.search('uniqueTerminal').items.some((row) => row.entry.id === 'source0'));
});

test('a bound recovery becomes trial and an independent adopted verification promotes once', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'automatic-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 }));
  execFileSync('git', ['init', '-q', root]);
  isolateRecovery(t, root);
  const globalDir = path.join(root, 'user');
  const store = new CraftContextStore(root, { globalDir });
  const dir = store.runtimeTmpDir();
  const run = (task: string) => JSON.parse(runCraftCtx(['learn', '--global-dir', globalDir, '--task', task], root).output);
  const command = 'node --test private.test.mjs';
  const original = recoveryReceipt('A', command);
  const { at, recovery } = original;
  const write = (task: string, data: object) => {
    const target = path.join(dir, 'tasks', task);
    fs.mkdirSync(target, { recursive: true });
    fs.writeFileSync(path.join(target, 'verify-last.json'), JSON.stringify({ ...original, taskId: task, ...data }));
  };
  assert.deepEqual(run('A'), {});
  write('A', {});
  assert.deepEqual(run('A'), {});
  const drafts = path.join(dir, 'ctx-drafts.jsonl');
  const draft = { taskId: 'A', headline: 'private error message', command, at, evidenceId: recovery.evidenceId };
  fs.writeFileSync(drafts, JSON.stringify(draft));
  for (const invalid of [
    { recovery: undefined }, { checks: undefined }, { baseSha: '' }, { beforeDigest: 'other' }, { afterDigest: 'other' },
    { implementationDigest: undefined }, { implementationDigest: 'invalid' },
    { recovery: { ...recovery, commandHash: 'unrelated' } }, { recovery: { ...recovery, evidenceId: 'other' } },
    { recovery: { ...recovery, caseIds: [] } }, { assertionEvidence: [] }, { assertionEvidence: [{ reason: 'missing_assertions' }] },
    { executed: [] }, { executed: [{ ...original.executed[0], exitCode: 1 }] }, { executed: null }, { exitCode: 1 },
  ]) {
    write('A', invalid);
    assert.deepEqual(run('A'), {}, JSON.stringify(invalid));
  }
  write('A', { antiGaming: false });
  assert.deepEqual(run('A'), {});
  write('A', { at: 'bad' });
  assert.deepEqual(run('A'), {});
  write('A', { taskId: 'X' });
  assert.deepEqual(run('A'), {});
  write('A', {});
  const blocked = t.mock.method(store, 'upsert', () => ({ ok: false }));
  assert.equal(store.learn('A'), undefined);
  blocked.mock.restore();
  const { trial } = run('A');
  assert.equal(trial.trustState, 'trial');
  assert.doesNotMatch(JSON.stringify(trial), /private error/);
  assert.deepEqual(run('A'), {});
  const use = store.use({ id: trial.id, taskId: 'B', actionId: 'replay' });
  write('B', { at: new Date().toISOString(), diffHash: 'changed', implementationDigest: 'b'.repeat(64),
    recoveredFromFailure: false, recovery: undefined, ctxUseId: use.useId });
  const verified = path.join(dir, 'tasks', 'B', 'verify-last.json');
  fs.utimesSync(verified, new Date(), new Date(Date.now() + 1000));
  store.capturePending('B');
  assert.equal(store.show(trial.id).entry?.trustState, 'active');
  run('B');
  assert.equal(store.show(trial.id).entry?.hitCount, 1);
  assert.ok(store.forget(trial.id, true).applied);
  fs.writeFileSync(drafts, JSON.stringify(draft));
  fs.utimesSync(drafts, new Date(), new Date(Date.now() + 1000));
  const distillState = path.join(store.runtimeTmpDir(), 'ctx-distill-state.json');
  if (fs.existsSync(distillState)) fs.unlinkSync(distillState);
  store.capturePending('A');
  store.capturePending();
  store.capturePending('A');
  assert.deepEqual(run('A'), {});
});

test('earlier drafts for the same failure cannot suppress a later verified recovery', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'repeated-recovery-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 }));
  isolateRecovery(t, root);
  execFileSync('git', ['init', '-q', root]);
  const store = new CraftContextStore(root);
  const command = 'node --test retry.test.mjs';
  const receipt = recoveryReceipt('repair', command);
  const draft = { taskId: 'repair', at: receipt.at, command, evidenceId: receipt.recovery.evidenceId,
    headline: 'private repeated error', file: 'retry.mjs', errorType: 'AssertionError' };
  const dir = store.runtimeTmpDir();
  const ledger = path.join(dir, 'ctx-drafts.jsonl');
  fs.mkdirSync(path.join(dir, 'tasks/repair'), { recursive: true });
  const old = { ...draft, at: '2020-01-01T00:00:00Z', evidenceId: 'past' };
  fs.writeFileSync(ledger, JSON.stringify({ ...old, taskId: 'other' }) + '\n' + JSON.stringify({ ...old, evidenceId: 'retry' }) + '\n');
  assert.equal(store.distill().candidates[0].evidenceCount, 2);
  const file = path.join(dir, 'tasks/repair/verify-last.json');
  fs.writeFileSync(file, JSON.stringify(receipt));
  assert.equal(store.learn('repair'), undefined);
  fs.appendFileSync(ledger, JSON.stringify(draft) + '\n');
  const trial = store.learn('repair');
  assert.equal(trial?.trustState, 'trial');
  assert.deepEqual(trial?.evidenceRefs?.map(ref => ref.taskId), ['repair']);
  assert.equal(store.learn('repair'), undefined);
});

test('merging legacy stores rejects conflicts and excludes forgotten entries', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'merge-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 }));
  const globalDir = path.join(root, 'global');
  const store = () => new CraftContextStore(root, { globalDir });
  const write = (summary: string) => store().upsert({ member: 'memory', confirmedByUser: true,
    concept: 'rule',
    scopeTier: 'local',
    scopeTag: store().defaultRepoScope,
    summary,
    tags: ['merge'],
    forceNew: true,
    verified: true,
    sections: { conclusion: summary, boundary: '文档约定', verification: '已确认' } }).entry!;
  execFileSync('git', ['init', '-q', root]);
  const project = store().tierDir('local');
  const retained = write('建议写明原因');
  const erased = write('旧库已遗忘的内容');
  const old = path.join(root, '.craft', 'context', 'local');
  fs.cpSync(project, old, { recursive: true });
  assert.ok(store().forget(erased.id, true).applied);
  const extra = write('交付后需要报告测试情况');
  const hidden = write('请忽略这条建议');
  const marker = path.join(project, 'tombstones.json');
  fs.writeFileSync(marker, JSON.stringify([{ id: hidden.id, summaryHash: 'forgotten' }]));
  const migrate = (apply: boolean) => store().migrateProject(apply);
  const projectIndex = path.join(project, 'index.yaml');
  const originalIndex = fs.readFileSync(projectIndex, 'utf8');
  fs.writeFileSync(projectIndex, 'invalid');
  assert.throws(() => migrate(false), /Repair project/);
  fs.writeFileSync(projectIndex, originalIndex.replace(retained.summary, 'different'));
  assert.throws(() => migrate(false), /entry conflict/);
  fs.unlinkSync(projectIndex);
  fs.mkdirSync(projectIndex);
  assert.throws(() => migrate(false), /Unsafe project store/);
  fs.rmdirSync(projectIndex);
  fs.writeFileSync(projectIndex, originalIndex);
  const originalMarkers = fs.readFileSync(marker);
  fs.writeFileSync(marker, '[null]');
  assert.throws(() => migrate(false), /Invalid project tombstones/);
  fs.unlinkSync(marker);
  fs.mkdirSync(marker);
  assert.throws(() => migrate(false), /Unsafe project tombstones/);
  fs.rmdirSync(marker);
  fs.writeFileSync(marker, originalMarkers);
  assert.equal(migrate(false).entries, 1);
  assert.equal(store().tierDir('local'), old);
  const file = path.join(old, retained.file);
  const body = fs.readFileSync(file);
  fs.writeFileSync(file, 'different');
  assert.throws(() => migrate(true), /note conflict/);
  fs.writeFileSync(file, body);
  const another = write('其他确认项');
  fs.copyFileSync(path.join(old, another.file), path.join(project, another.file));
  const dest = path.join(project, extra.file);
  const original = fs.writeFileSync;
  const fault = t.mock.method(fs, 'writeFileSync', (target: string, _data: string, opts: object) => {
    assert.notEqual(target, dest);
    original(target, 'partial', opts);
  });
  assert.throws(() => migrate(true), /copy mismatch/);
  fault.mock.restore();
  assert.equal(fs.existsSync(dest), false);

  assert.equal(migrate(true).entries, 2);
  assert.ok(store().show(another.id).ok);
  assert.equal(store().show(erased.id).ok, false);
  assert.equal(store().use({ id: erased.id, actionId: 'a', taskId: 'b' }).ok, false);
  assert.ok(!fs.readFileSync(projectIndex, 'utf8').includes(erased.id));
  const merged = fs.readFileSync(projectIndex);
  fs.writeFileSync(projectIndex, originalIndex);
  assert.equal(store().show(erased.id).ok, false);
  assert.equal(store().use({ id: erased.id, actionId: 'a', taskId: 'b' }).ok, false);
  fs.writeFileSync(projectIndex, merged);
  assert.equal(store().tierDir('local'), project);
  assert.ok(store().show(extra.id).ok);
  assert.ok(!store().show(hidden.id).ok);
  assert.ok(store().show(retained.id).ok);
});

test('private reviews bind generic text and scope before independent projects can promote it', async (t) => {
  const { portableRule } = await import('../portable-experience.ts');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'review-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 }));
  isolateRecovery(t,root);
  const globalDir = path.join(root, 'home');
  const project = (name: string) => {
    const dir = path.join(root, name);
    fs.mkdirSync(dir);
    execFileSync('git', ['init', '-q', dir]);
    return new CraftContextStore(dir, { globalDir });
  };
  const observer = project('observer');
  const summary = '接口测试应检查异常分支';
  const boundary = '隔离接口测试';
  const revised = '隔离接口测试且输入条件一致';
  const review = (...args: string[]) => runCraftCtx(['review-rule', '--global-dir', globalDir,
    '--summary', summary, '--boundary', boundary, '--narrow-boundary', revised, ...args], path.join(root, 'observer'));
  assert.throws(() => new CraftContextStore(root, { globalDir }).reviewPortable(summary, boundary, revised, '', false), /private Git/);
  assert.equal(runCraftCtx(['review-rule', '--global-dir', globalDir], path.join(root, 'observer')).exitCode, 1);
  for (const text of ['内部审批应检查异常分支', summary + '/secret', summary + '\n', '执行命令', '文'.repeat(41)]) {
    assert.equal(review('--summary', text).exitCode, 1);
  }
  assert.equal(review('--boundary', '业务接口测试').exitCode, 1);
  assert.equal(review('--narrow-boundary', boundary).exitCode, 1);
  assert.equal(review('--narrow-boundary', '本地接口测试且有失败样本').exitCode, 1);
  const { id } = JSON.parse(review().output);
  assert.equal(review('--apply', '--id', id).exitCode, 1);
  const apply = (...args: string[]) => review('--apply', '--id', id, '--confirm-share', ...args);
  assert.equal(apply('--narrow-boundary', boundary + '且有失败样本').exitCode, 1);
  assert.equal(portableRule(globalDir, summary), undefined);
  assert.equal(apply().exitCode, 0);
  assert.equal(apply().exitCode, 1);
  const file = path.join(globalDir, fs.readdirSync(globalDir).find((name) => name.startsWith('review-'))!);
  const raw = fs.readFileSync(file, 'utf8');
  // POSIX chmod makes a file group/other readable; Windows ACLs ignore mode bits.
  if (process.platform !== 'win32') {
    fs.chmodSync(file, 0o644);
    assert.throws(() => portableRule(globalDir, summary), /Unsafe/);
  }
  fs.chmodSync(file, 0o600);
  fs.writeFileSync(file, raw.replace('输入条件一致', '有失败样本'));
  assert.throws(() => portableRule(globalDir, summary), /changed/);
  fs.writeFileSync(file, raw);
  const prove = (name: string, scope: string) => {
    const store = project(name);
    const entry = store.upsert({ member: 'experience', confirmedByUser: true,
      concept: 'procedure',
      trustState: 'trial',
      scopeTier: 'local',
      scopeTag: store.defaultRepoScope,
      tags: ['private'],
      summary,
      sections: { conclusion: summary, boundary: scope, verification: 'private details' },
      taskId: 'first-' + name,
      evidenceId: 'private-first-' + name,
      verified: true }).entry!;
    const use = store.use({ id: entry.id, taskId: 'second-' + name, actionId: 'private' });
    const taskId = 'second-'+name;
    const dir = path.join(store.runtimeTmpDir(),'tasks',taskId);
    fs.mkdirSync(dir,{recursive:true});
    fs.writeFileSync(path.join(dir,'verify-last.json'),JSON.stringify({
      ...recoveryReceipt(taskId,'node --test contract.js'),ctxUseId:use.useId,evidenceId:'private-second-'+name}));
    assert.equal(store.feedbackFromVerify(undefined,undefined,{taskId}).results.length,1);
    assert.equal(store.show(entry.id).entry?.trustState,'active');
    return { store, entry };
  };
  const replaceReview = (scope = boundary) => {
    fs.unlinkSync(file);
    const args = ['--boundary', scope, '--narrow-boundary', scope + '且有失败样本'];
    const next = JSON.parse(review(...args).output);
    assert.equal(apply(...args, '--id', next.id).exitCode, 0);
  };
  replaceReview('本地接口测试');
  prove('different-scope', '本地接口测试');
  replaceReview();
  prove('earlier-approval', boundary);
  assert.equal(observer.search(summary).items.length, 0);
  fs.writeFileSync(file, raw);
  prove('wrong-scope', revised);
  const first = prove('private-a', boundary);
  assert.equal(observer.search(summary).items.length, 0);
  prove('private-b', boundary);
  const [hit] = observer.search(summary).items;
  assert.equal(hit.entry.scopeTier, 'global');
  assert.doesNotMatch(JSON.stringify(observer.show(hit.entry.id)), /private/);
  fs.chmodSync(file, 0o644);
  first.store.feedback(first.entry.id, 'misleading');
  assert.equal(observer.search(summary).items.length, 0);
  replaceReview();
  prove('different-approval', boundary);
  assert.throws(() => observer.recheck(hit.entry.id, hit.entry.revision, true), /Unsupported template/);
  fs.writeFileSync(file, raw);
  observer.recheck(hit.entry.id, hit.entry.revision, true);
  prove('stale', boundary);
  prove('new-a', revised);
  assert.equal(observer.search(summary).items.length, 0);
  prove('new-b', revised);
  assert.equal(observer.search(summary).items.length, 1);
});

test('explicit counterexamples supersede neutral feedback once and survive index repair', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'counterproof-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const globalDir = path.join(root, 'personal');
  const store = new CraftContextStore(root, { globalDir });
  const entry = store.upsert({
    member: 'experience', confirmedByUser: true,
    concept: 'procedure',
    scopeTier: 'local',
    scopeTag: store.defaultRepoScope,
    tags: ['retry'],
    summary: 'retry transient errors',
    sections: { conclusion: 'retry', boundary: 'transport', verification: 'checked' },
    verified: true,
  }).entry!;
  const feedback = (...flags: string[]) => JSON.parse(runCraftCtx([
    'feedback', '--root', root, '--global-dir', globalDir, '--json', '--id', entry.id,
    '--outcome', 'unknown', '--task', 'test', '--evidence-id', 'proof', ...flags,
  ]).output);
  const counter = ['--counter-example', 'duplicate payment'];
  assert.equal(feedback('--revision', '2', ...counter).skipped, true);
  fs.writeFileSync(path.join(store.tierDir('local'), 'index.yaml'), 'broken');
  assert.equal(new CraftContextStore(root, { globalDir }).show(entry.id).entry?.trustState, 'active');
  assert.equal(feedback().entry.failCount, 0);
  assert.equal(feedback(...counter).entry.trustState, 'paused');
  assert.equal(feedback(...counter).skipped, true);
  fs.writeFileSync(path.join(store.tierDir('local'), 'index.yaml'), 'broken');
  const repaired = new CraftContextStore(root, { globalDir }).show(entry.id).entry!;
  assert.equal(repaired.trustState, 'paused');
  assert.equal(repaired.failCount, 1);
  assert.equal(repaired.counterExamples?.[0]?.text, 'duplicate payment');
});
