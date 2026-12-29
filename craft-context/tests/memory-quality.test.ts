import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { test, type TestContext } from 'node:test';
import { CraftContextStore, formatSearchResults, type ContextUpsertInput } from '../context-cli-store.ts';
import { handleContextHookPayload } from '../hook.ts';
import { hashTombstoneText } from '../shared-tombstones.ts';
import { runCraftCtx } from '../cli.ts';
import { memoryQuality, scoredFeedback } from '../memory-quality.ts';

test('quality explains anonymous displays, neutral outcomes, independent failures and reused evidence in an older ledger', () => {
  const common = { entryId: 'birch', revision: 1, at: '2026-01-01T00:00:00Z' };
  const first = { ...common, taskId: 'a', useId: 'adopt-a' };
  const second = { ...common, taskId: 'b', useId: 'adopt-b' };
  const quality = memoryQuality([
    { ...common, type: 'display', eventId: 'seen', entries: [{ id: 'birch', revision: 1 }] },
    { ...first, type: 'use', actionId: 'run', eventId: 'one' },
    { ...first, type: 'feedback', eventId: 'negative', evidenceId: 'proof', outcome: 'fail', verification: 'tests' },
    { ...second, type: 'use', actionId: 'run', eventId: 'two' },
    { ...second, type: 'feedback', eventId: 'neutral', evidenceId: 'pending', outcome: 'unknown' },
    { ...second, type: 'feedback', eventId: 'replayed', evidenceId: 'proof', outcome: 'hit', verification: 'tests' },
    { ...common, type: 'feedback', eventId: 'manual', outcome: 'misleading' },
  ], 'birch', 1);
  assert.equal(quality.unboundDisplays, 1);
  assert.equal(quality.displayed, 0);
  assert.equal(quality.counterExamples, 1);
  assert.equal(quality.verifiedFail, 1);
  assert.equal(quality.verifiedPass, 0);
  assert.equal(quality.verificationRate, 0.5);
  assert.equal(quality.unknown, 1);
});

test('CLI validates calendar dates; mirror omits hidden, archived, device, sensitive and time-limited notes', t => {
  const { store, root, save } = fixture(t);
  const command = (...args: string[]) => runCraftCtx([...args, '--json'], root);
  const add = (date: string) => command('upsert', '--member', 'experience', '--kind', 'procedure', '--verified', '--confirm-user',
    '--summary', 'birch check', '--conclusion', 'retry', '--boundary', 'local', '--verify', 'test', '--valid-from', date);
  for (const date of ['', '2027-02-29', '20', '2031-13-01', '2030-01-01T00:00:00']) assert.notEqual(add(date).exitCode, 0);
  const { entry } = JSON.parse(add('2000-02-29T10:00:00+08:00').output);
  assert.equal(entry.validFrom, '2000-02-29T02:00:00.000Z');
  const quality = command('quality', '--id', entry.id, '--revision', '1');
  assert.equal(quality.exitCode, 0);
  assert.equal(JSON.parse(quality.output).verifiedPassRate, null);
  for (const extra of [{ validFrom: '2100-01-01' }, { expiresAt: '2000-01-01' }, { scopeTag: 'device/computer' },
    { summary: 'sensitive [REDACTED_EMAIL]' }]) assert.equal(save({ ...extra, forceNew: true }).ok, true);
  const list = () => store.portableNotes('local').notes.map(n => n.entry.id);
  assert.deepEqual(list(), [entry.id]);
  for (const action of ['hide', 'archive']) {
    store.visibility(entry.id, action, true, 1);
    assert.deepEqual(list(), []);
    store.visibility(entry.id, 'normal', true, 1);
    assert.deepEqual(list(), [entry.id]);
  }
  const synthetic = ['fixture', 'example.invalid'].join('@');
  fs.appendFileSync(path.join(store.tierDir('local'), entry.file), '\nContact ' + synthetic);
  assert.deepEqual(list(), []);
});

test('portable reads fail closed; tombstones precede draft imports and repeated restores do not overwrite', t => {
  const { store, save } = fixture(t);
  const active = save().entry!;
  const body = store.show(active.id).body!;
  const row = { id: 'import_test', summary: 'private copy', member: active.member, body };
  assert.equal(store.portableConflict('local', row.id, row.summary, body), 'duplicate');
  assert.equal(store.portableConflict('local', row.id, active.summary, 'edited'), 'conflict');
  assert.equal(store.portableConflict('local', active.id, row.summary, 'edited'), 'conflict');
  const global = (scopeTag: string) => save({ scopeTier: 'global', scopeTag, forceNew: true, summary: scopeTag + ' example' }).entry!;
  const personal = global('personal');
  global('device/windows');
  global(store.defaultRepoScope);
  assert.deepEqual(store.portableNotes('global').notes.map(n => n.entry.id), [personal.id]);
  assert.deepEqual(store.portableNotes('local').notes.map(n => n.entry.id), [active.id]);
  store.feedback(active.id, 'misleading');
  assert.deepEqual(store.portableNotes('local').notes, []);
  const tombstone = { id: 'former', summaryHash: hashTombstoneText('former'), forgottenAt: new Date().toISOString(), scopeTier: 'local' as const };
  assert.throws(() => store.importPortable('global', [], [tombstone]), /tombstone/);
  assert.throws(() => store.importPortable('local', [{ ...row, id: '../escape' }], []), /draft/);
  const restore = () => store.withWriter(() => store.importPortable('local', [
    { ...row, id: 'former', summary: 'former' }, { ...row, body: 'draft content' }, { ...row, body: 'new conflicting content' },
  ], [tombstone]));
  assert.deepEqual(restore(), { imported: 1, forgotten: 1, conflicts: 1 });
  assert.deepEqual(restore(), { imported: 0, forgotten: 0, conflicts: 1 });
  assert.equal(store.show(row.id).entry?.trustState, 'draft');
  assert.equal(store.show(row.id).body, 'draft content');
  assert.deepEqual(store.search('private').items, []);
  assert.equal(store.show('former').ok, false);
  const index = path.join(store.tierDir('local'), 'index.yaml');
  fs.writeFileSync(index, 'broken');
  assert.throws(() => store.portableNotes('local'), /index/);
  assert.equal(fs.readFileSync(index, 'utf8'), 'broken');
});

test('portable snapshots reject unreadable inputs and preserve files outside the index', t => {
  const { store, root, save } = fixture(t);
  assert.throws(() => store.portableNotes('team' as 'local'), /tier/);
  const source = path.join(root, 'origin.md');
  fs.writeFileSync(source, 'birch retry');
  const entry = save({ targetPath: 'origin.md' }).entry!;
  assert.equal(store.portableNotes('local').notes.length, 1);
  fs.writeFileSync(source, 'replaced');
  assert.equal(store.portableNotes('local').notes.length, 0);
  const folder = store.tierDir('local');
  const row = { member: 'memory' as const, summary: 'personal', body: 'my preference', id: 'untracked' };
  fs.writeFileSync(path.join(folder, 'notes/untracked.md'), 'user text');
  assert.equal(store.importPortable('local', [row], []).conflicts, 1);
  const restored = { ...row, id: 'draft' };
  assert.equal(store.importPortable('local', [restored], []).imported, 1);
  assert.equal(store.show('draft').entry?.concept, 'preference');
  const mark = { id: 'other', scopeTier: 'local' as const, summaryHash: hashTombstoneText('missing'), forgottenAt: '2026-01-01' };
  assert.deepEqual(store.portableRevocationImpact([mark]).notes, []);
  const renamed = t.mock.method(store, 'portableConflict', () => 'new');
  assert.throws(() => store.importPortable('local', [{ ...row, id: 'no-readback', body: 'different' }], []), /readback/);
  renamed.mock.restore();
  const index = path.join(folder, 'index.yaml');
  fs.renameSync(index, index + '.bak');
  fs.mkdirSync(index);
  assert.throws(() => store.portableNotes('local'), /Unreadable/);
  assert.throws(() => store.portableRevocationImpact([mark]), /Unreadable/);
  fs.rmdirSync(index);
  fs.renameSync(index + '.bak', index);
  fs.writeFileSync(source, 'birch retry');
  const note = path.join(folder, entry.file);
  fs.renameSync(note, note + '.bak');
  fs.mkdirSync(note);
  assert.throws(() => store.portableNotes('local'), /Missing portable/);
});

function fixture(t: TestContext) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'memory-quality-'));
  const old = process.env;
  process.env = { ...old, CRAFT_DATA_DIR: path.join(root, 'data'), CRAFT_TRACE: 'off' };
  delete process.env.CRAFT_CTX_GLOBAL_DIR;
  delete process.env.SC_TASK_ID;
  t.after(() => {
    process.env = old;
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 });
  });
  const store = new CraftContextStore(root);
  const save = (extra: Partial<ContextUpsertInput> = {}) => store.upsert({
    member: 'experience', concept: 'procedure', verified: true, confirmedByUser: true,
    summary: 'birch retry', scopeTier: 'local', scopeTag: store.defaultRepoScope, tags: ['birch'],
    sections: { conclusion: 'retry birch', boundary: 'local', verification: 'check retry count' }, ...extra,
  });
  const verify = (taskId: string, ctxUseId: string, extra: object = {}) => {
    const dir = path.join(store.runtimeTmpDir(), 'tasks', taskId);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'verify-last.json'), JSON.stringify({ taskId, ctxUseId, at: new Date().toISOString(),
      diffHash: 'diff-' + taskId, testCommands: ['node --test retry.test.js'], ok: true, exitCode: 0, status: 'pass',
      antiGaming: true, mutatedDuringRun: false, assertionEvidence: [{ reason: 'verified', expected: 1, missing: 0 }], ...extra }));
    return store.feedbackFromVerify(undefined, undefined, { taskId });
  };
  return { root, store, save, verify };
}

test('retrieval alone is not display and host sessions share task-level adoption and verification', t => {
  const { store, root, save, verify } = fixture(t);
  const { id } = save().entry!;
  store.search('birch', { taskId: 'lookup' });
  assert.equal(store.effect(id)?.displayed, 0);
  process.env.SC_TASK_ID = 'one';
  process.env.SC_SESSION_ID = 'shared';
  assert.deepEqual(store.hookBinding('foreign','codex'),{task:undefined,capture:false});
  assert.deepEqual(store.hookBinding('shared','codex'),{task:'one',capture:true});
  for (const host of ['claude', 'codex', 'antigravity']) {
    const payload = { prompt: 'birch', lastUserInput: 'birch', session_id: 'shared', cwd: root };
    assert.match(JSON.stringify(handleContextHookPayload(payload, undefined, host)), /birch/);
    assert.deepEqual(handleContextHookPayload(payload, undefined, host), {});
  }
  const use = (taskId: string) => store.use({ id, taskId, actionId: 'retry' }).useId!;
  const one = use('one');
  assert.equal(store.feedbackFromUse(one, 'hit', undefined, { evidenceId: 'claim' }).ok, true);
  assert.equal(store.quality(id)?.verified, 0);
  assert.equal(verify('one', one).skipped, false);
  assert.equal(verify('one', one).skipped, true);
  assert.equal(store.show(id).entry?.hitCount, 1);
  assert.equal(store.feedbackFromUse(use('one'), 'hit', undefined, { evidenceId: 'retry-proof' }).skipped, true);
  const two = use('two');
  assert.equal(store.feedbackFromUse(two, 'hit', undefined, { evidenceId: two }).skipped, true);
  assert.equal(verify('two', two, { mutatedDuringRun: true }).skipped, true);
  for (const behavior of ['unverified','fail']) {
    assert.equal(verify('two', two, { checks:{tests:'pass',behavior} }).skipped,true);
  }
  assert.equal(verify('two',two,{checks:{tests:'unverified',behavior:'pass'}}).skipped,true);
  assert.equal(verify('two', two, { assertionEvidence: [{ reason: 'missing_assertions' }] }).skipped, true);
  const quality = store.quality(id)!;
  assert.equal(quality.recalled, 1);
  assert.equal(quality.displayed, 1);
  assert.deepEqual(quality.hosts, ['antigravity', 'claude', 'codex']);
  assert.equal(quality.adopted, 2);
  assert.equal(quality.verified, 1);
  assert.equal(quality.verifiedPass, 1);
  assert.equal(quality.unknown, 1);
  assert.equal(store.quality('missing'), undefined);
  assert.equal(store.quality(id, 0), undefined);
  assert.equal(store.quality(id, 2), undefined);
});

test('separate actions settle independently, with one task score until its last verification is revoked', t => {
  const {store, save, verify} = fixture(t);
  const {id} = save().entry!;
  const taskId = 'retry';
  const [first, second] = ['inspect','repair'].map(actionId=>store.use({id,taskId,actionId}).useId!);
  const pending = () => store.pipeline(taskId).pending?.map(row=>row.useId);
  const check = (useId:string) => verify(taskId,useId,{evidenceId:'proof-'+useId});
  assert.equal(check(first).skipped,false);
  assert.deepEqual(pending(),[second]);
  assert.equal(check(second).skipped,false);
  assert.equal(check(second).skipped,true);
  assert.deepEqual(pending(),[]);
  const [one,two] = store.history(id).feedbacks;
  assert.deepEqual(scoredFeedback(store.readLocalEvents(),new Set()),[one]);
  assert.deepEqual(scoredFeedback(store.readLocalEvents(),new Set([one.eventId])),[two]);
  assert.deepEqual(scoredFeedback([two],new Set()),[]);
  assert.equal(store.history(id).feedbacks.length,2);
  assert.equal(store.pipeline().events.verifiedPass,1);
  assert.equal(store.show(id).entry?.hitCount,1);
  assert.equal(store.revoke(id,one.eventId).entry?.hitCount,1);
  assert.deepEqual(store.show(id).entry?.evidenceRefs?.filter(ref=>ref.taskId===taskId).map(ref=>ref.evidenceId),['proof-'+second]);
  assert.equal(check(first).skipped,true);
  assert.deepEqual(pending(),[first]);
  assert.equal(store.quality(id)?.verifiedPass,1);
  fs.writeFileSync(path.join(store.tierDir('local'),'index.yaml'),'broken');
  assert.equal(store.show(id).entry?.hitCount,1);
  assert.equal(store.revoke(id,two.eventId).entry?.hitCount,0);
  assert.deepEqual(pending(),[first,second]);
  assert.equal(store.pipeline().events.verifiedPass,0);
});

test('promotion does not strand a second action already bound to that trial', t => {
  const {store, save, verify} = fixture(t);
  const {id} = save({trustState:'trial',taskId:'origin',evidenceId:'original'}).entry!;
  const taskId = 'repeat';
  const [first, second] = ['inspect','repair'].map(actionId=>store.use({id,taskId,actionId}).useId!);
  assert.equal(verify(taskId,first,{evidenceId:'check-one'}).skipped,false);
  assert.equal(store.show(id).entry?.revision,2);
  assert.equal(verify(taskId,second,{evidenceId:'check-two'}).skipped,false);
  assert.deepEqual(store.pipeline(taskId).pending,[]);
  assert.equal(store.quality(id,1)?.verifiedPass,1);
  assert.equal(store.quality(id,2)?.verifiedPass,0);
  const [one,two] = store.history(id).feedbacks;
  assert.equal(store.revoke(id,one.eventId).entry?.trustState,'active');
  assert.equal(store.revoke(id,two.eventId).entry?.trustState,'trial');
});

test('a later pass settles its action but cannot cancel a failure or advance trial evidence', t => {
  const {store, save, verify} = fixture(t);
  const {id} = save({trustState:'trial',taskId:'origin',evidenceId:'original'}).entry!;
  const taskId = 'repeat';
  const [first, second, third] = ['inspect','repeat','recover'].map(actionId=>store.use({id,taskId,actionId}).useId!);
  const failure = (useId:string) => store.feedbackFromUse(useId,'fail',undefined,{evidenceId:'proof-'+useId});
  const one = failure(first);
  const two = failure(second);
  assert.ok(two.eventId);
  assert.equal(failure(second).skipped,true);
  assert.equal(verify(taskId,third).skipped,false);
  assert.deepEqual(store.pipeline(taskId).pending,[]);
  assert.equal(store.quality(id)?.verifiedPass,0);
  assert.equal(store.quality(id)?.failed,1);
  const result = store.show(id).entry!;
  assert.equal(result.hitCount,0);
  assert.equal(result.failCount,1);
  assert.equal(result.consecutiveFails,1);
  assert.equal(result.trustState,'trial');
  assert.deepEqual(result.evidenceRefs?.map(ref=>ref.evidenceId),['original']);
  assert.equal(store.revoke(id,one.eventId).entry?.failCount,1);
  assert.equal(store.revoke(id,two.eventId).entry?.failCount,0);
});

test('legacy feedback, failures and revoked counterexamples remain separated from bound assertions', t => {
  const { store, save, verify } = fixture(t);
  const { id } = save().entry!;
  const adopt = (taskId: string) => store.use({ id, taskId, actionId: 'retry' }).useId!;
  const used = adopt('ok');
  assert.ok(store.feedback(id, 'hit', undefined, { taskId: 'foreign', useId: used, evidenceId: 'bad' }).skipped);
  assert.equal(verify('ok', used, { assertionEvidence: [] }).skipped, false);
  assert.equal(store.quality(id)?.verifiedPass, 1);
  assert.equal(store.quality(id)?.assertions, 0);
  const failure = (taskId: string) => store.feedbackFromUse(adopt(taskId), 'fail', undefined, { evidenceId: 'failed-' + taskId });
  const one = failure('first');
  assert.equal(store.revoke(id, one.eventId).entry?.failCount, 0);
  failure('two');
  const third = failure('three');
  assert.equal(third.entry?.status, 'stale');
  assert.equal(store.revoke(id, third.eventId).entry?.status, 'active');
  const example = (counterExample: string) => store.feedback(id, 'misleading', undefined, { counterExample });
  const first = example('duplicate charge');
  assert.equal(example('duplicate charge').skipped, true);
  const second = example('duplicated notification');
  assert.equal(store.revoke(id, first.eventId).entry?.trustState, 'paused');
  assert.equal(store.revoke(id, second.eventId).entry?.trustState, 'active');
  assert.equal(store.quality(id)?.counterExamples, 0);
  const historical = example('legacy evidence');
  const file = path.join(store.tierDir('local'), 'index.yaml');
  const lines = fs.readFileSync(file, 'utf8').split('\n').map(line => {
    if (!line.startsWith('  - ')) return line;
    const old = JSON.parse(line.slice(4));
    delete old.counterExamples;
    return '  - ' + JSON.stringify(old);
  });
  fs.writeFileSync(file, lines.join('\n'));
  assert.equal(store.revoke(id, historical.eventId).entry?.trustState, 'active');
});

test('a counterexample overrides a positive use, survives retries and cannot leak between revisions', t => {
  const { store, save, verify } = fixture(t);
  const { id } = save().entry!;
  const useId = store.use({ id, taskId: 'one', actionId: 'retry' }).useId!;
  assert.equal(verify('one', useId).skipped, false);
  const adverse = (evidenceId: string) => store.feedbackFromUse(useId, 'misleading', undefined, { evidenceId, counterExample: 'duplicate charge' });
  const paused = adverse('observed');
  assert.ok(paused.paused);
  assert.equal(adverse('another').skipped, true);
  assert.equal(store.show(id).entry?.failCount, 1);
  assert.equal(store.promote({ entryId: id }).ok, false);
  assert.equal(store.quality(id)?.counterExamples, 1);
  assert.equal(store.quality(id)?.verifiedPass, 0);
  assert.equal(store.quality(id)?.failed, 1);
  assert.ok(store.explain(id, 'birch').reasons.includes('paused'));
  assert.equal(store.use({ id, taskId: 'two', actionId: 'retry' }).ok, false);
  assert.deepEqual(store.search('birch').items, []);
  assert.equal(save({ action: 'update', targetId: id, expectedRevision: 1, summary: 'revised birch' }).entry?.revision, 2);
  assert.equal(store.quality(id)?.adopted, 0);
  assert.equal(store.quality(id, 1)?.failed, 1);
  assert.equal(store.show(id).entry?.hitCount, 0);
  assert.equal(store.show(id).entry?.failCount, 0);
  const again = store.use({ id, taskId: 'one', actionId: 'retry' }).useId!;
  assert.equal(verify('one', again).skipped, false);
  assert.equal(store.revoke(id, paused.eventId).ok, true);
  assert.equal(store.quality(id, 1)?.verifiedPass, 1);
  assert.equal(store.quality(id, 1)?.revoked, 1);
  assert.equal(store.quality(id)?.verifiedPass, 1);
  assert.equal(store.show(id).entry?.hitCount, 1);
});

test('a late counterexample stays on its original revision and flags the current revision for review', t => {
  const { store, save } = fixture(t);
  const { id } = save({ sourceSummary: 'original' }).entry!;
  const useId = store.use({ id, taskId: 'first', actionId: 'retry' }).useId!;
  const revised = save({ action: 'update', targetId: id, expectedRevision: 1, summary: 'revised birch' }).entry!;
  assert.equal(revised.needsVerification, false);
  const report = () => store.feedbackFromUse(useId, 'misleading', undefined, { counterExample: 'double charge' });
  const feedback = report();
  assert.match(feedback.message, /r1.*r2.*复核/u);
  assert.equal(report().skipped, true);
  assert.equal(store.history(id).feedbacks.length, 1);
  assert.equal(store.history(id).feedbacks[0].revision, 1);
  assert.equal(store.history(id).feedbacks[0].counterExample, 'double charge');
  assert.equal(store.quality(id, 1)?.counterExamples, 1);
  assert.equal(store.quality(id, 2)?.counterExamples, 0);
  const current = store.show(id).entry!;
  assert.equal(current.failCount, 0);
  assert.equal(current.trustState, 'active');
  assert.equal(current.needsVerification, true);
  const found = store.search('birch', { recordRecall: false });
  for (const wrap of [true, false]) assert.match(formatSearchResults(found, { wrap }), /需复核/u);
});

test('experience and derived knowledge respect a half-open applicability window after index recovery', t => {
  const { store, save } = fixture(t);
  const from = Date.now() + 60_000;
  const validFrom = new Date(from).toISOString();
  const expiresAt = new Date(from + 60_000).toISOString();
  for (const invalid of [{ validFrom: 'bad' }, { expiresAt: 'bad' }, { validFrom, expiresAt: validFrom }]) {
    assert.equal(save(invalid).status, 'rejected');
  }
  const { id } = save({ validFrom, expiresAt }).entry!;
  const child = save({ member: 'knowledge', concept: 'rule', summary: 'birch child', forceNew: true,
    relations: [{ kind: 'derives_from', targetId: id }] }).entry!;
  assert.equal(save({ targetId: id, action: 'update', validFrom: expiresAt }).status, 'rejected');
  const search = (nowMs: number) => store.search('birch', { nowMs, recordRecall: false }).items.map(i => i.entry.id).sort();
  assert.deepEqual(search(from - 1), []);
  assert.ok(store.explain(id, 'birch').reasons.includes('not-yet-valid'));
  assert.equal(store.use({ id, taskId: 'one', actionId: 'retry' }).ok, false);
  assert.deepEqual(search(from), [id, child.id].sort());
  fs.writeFileSync(path.join(store.tierDir('local'), 'index.yaml'), 'broken');
  assert.equal(store.show(id).entry?.validFrom, validFrom);
  assert.deepEqual(search(from + 60_000), []);
  assert.ok(store.explain(id, 'birch', { nowMs: from + 60_000 }).reasons.includes('expired'));
});

test('case suggestions bind action, task, revision, evidence and revocation', async () => {
  const {suggestCases}=await import('../memory-quality.ts');
  const base={entryId:'private-entry',revision:1,taskId:'task',at:'2026-01-01',useId:'use'};
  const use={...base,type:'use' as const,eventId:'u',actionId:'compare'};
  const fail={...base,type:'feedback' as const,eventId:'f',verification:'tests' as const,evidenceId:'test-run',outcome:'fail' as const};
  const keep={...fail,eventId:'k',outcome:'hit' as const,evidenceId:'new-run'};
  assert.equal(suggestCases([use,keep])[0].kind,'success');
  const cases=suggestCases([use,fail,fail,keep]);
  assert.notEqual(cases[0].source,suggestCases([use,keep])[0].source);
  assert.equal(cases.length,1);
  assert.equal(cases[0].kind,'regression');
  assert.doesNotMatch(JSON.stringify(cases),/private-entry|test-run/);
  assert.deepEqual(suggestCases([use,{...fail,revision:2},{...fail,verification:undefined},{...fail,taskId:'other'}]),[]);
  assert.deepEqual(suggestCases([use,fail,{...base,type:'revoke',eventId:'r',revokedEventId:'u'}]),[]);
  assert.equal(suggestCases([use,{...fail,outcome:'misleading',verification:undefined}])[0].kind,'counterexample');
});

test('pipeline scores the final outcome of each adopted task and revision, including late corrections', t => {
  const { store, save, verify, root } = fixture(t);
  const {id} = save().entry!;
  const use = store.use({id,taskId:'apply',actionId:'check'}).useId!;
  assert.equal(verify('apply',use).skipped,false);
  const report = () => store.pipeline().events;
  assert.equal(report().verifiedPassRate,1);
  const negative = store.feedbackFromUse(use, 'misleading', undefined, {counterExample:'a repeat produced two receipts'});
  assert.equal(report().verifiedPassRate,0);
  assert.equal(report().verifiedPassRate,store.quality(id)?.verifiedPassRate);
  assert.equal(report().unknownUses,0);
  assert.equal(store.pipeline().cases[0].kind,'counterexample');
  assert.equal(store.revoke(id,negative.eventId).ok,true);
  assert.equal(report().verifiedPassRate,1);
  assert.equal(store.pipeline().cases[0].kind,'success');
  const other = save({summary:'independent lookup',forceNew:true}).entry!;
  const second=store.use({id:other.id,taskId:'pending',actionId:'inspect'}).useId!;
  assert.equal(store.feedbackFromUse(second,'misleading',undefined,{counterExample:'invalid lookup'}).ok,true);
  assert.equal(report().verified,1);
  assert.equal(report().unknownUses,0);
  assert.equal(runCraftCtx(['quality','--read-only','--id',id],root).exitCode,0);
});

test('pipeline ignores orphaned verification and counts a new revision separately',t=>{
  const {store,save,verify}=fixture(t);
  const {id}=save().entry!;
  const use=store.use({id,taskId:'one',actionId:'test'}).useId!;
  assert.equal(verify('one',use).skipped,false);
  const log=path.join(store.runtimeTmpDir(),'context-events.jsonl');
  const proof=store.history(id).feedbacks[0];
  fs.appendFileSync(log,JSON.stringify({...proof,eventId:'orphan',revision:3})+'\n');
  fs.appendFileSync(log,JSON.stringify({...proof,eventId:'duplicate'})+'\n');
  assert.equal(store.pipeline().events.verified,1);
  const next=save({action:'update',targetId:id,expectedRevision:1,summary:'fresh method'}).entry!;
  assert.equal(next.revision,2);
  const follow=store.use({id,taskId:'two',actionId:'test'}).useId!;
  assert.equal(verify('two',follow).skipped,false);
  assert.equal(store.pipeline().events.verified,2);
});

test('pipeline separates local assets, unresolved adoptions and unbound historical inventory', t => {
  const {store,root,save}=fixture(t);
  const active=save().entry!;
  const taskId='fresh';
  const use=store.use({id:active.id,taskId,actionId:'retry'}).useId!;
  store.use({id:active.id,taskId:'other', actionId:'inspect'});
  save({member:'memory',summary:'brief answers',draft:true,forceNew:true});
  const report=(...args:string[])=>JSON.parse(runCraftCtx(['pipeline','--read-only',...args],root).output);
  assert.deepEqual(report().localMembers,{knowledge:0,memory:1,experience:1,notes:0});
  assert.equal(report().pending,undefined);
  assert.equal(save({scopeTag:'project/elsewhere',scopeTier:'global',forceNew:true}).ok,true);
  const scoped=report('--task',taskId);
  assert.equal(scoped.unboundProjectRecords,1);
  assert.deepEqual(scoped.pending,[{id:active.id,revision:1,useId:use}]);
  assert.doesNotMatch(JSON.stringify(scoped),/elsewhere|birch|brief answers/);
  assert.equal(store.feedbackFromUse(use,'misleading',undefined,{counterExample:'wrong operation'}).ok,true);
  assert.deepEqual(report('--task',taskId).pending,[]);
  assert.equal(report().events.unknownUses,1);
});
