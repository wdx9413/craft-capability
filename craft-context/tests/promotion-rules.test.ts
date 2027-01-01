import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { runCraftCtx } from '../cli.ts';
import { collect } from '../collect.ts';
import { CraftContextStore } from '../context-cli-store.ts';
import { collectionPaused, rememberRetrospective } from '../verification-receipts.ts';
import { projectSearchPath, selectContextProject } from '../project-selection.ts';

function fixture(t: TestContext) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'promotion-')));
  // The CLI resolves the enclosing Git root, even for a fixture below the source checkout.
  execFileSync('git', ['init', '-q', root]);
  const previous = process.env;
  process.env = { ...previous, CRAFT_DATA_DIR: path.join(root, 'data'), CRAFT_TRACE: 'off' };
  delete process.env.CRAFT_CTX_GLOBAL_DIR;
  delete process.env.CRAFT_CTX_PROJECT_BINDING;
  t.after(() => { process.env = previous; fs.rmSync(root, { recursive: true, force: true }); });
  const store = new CraftContextStore(root);
  const write = (file: string, text: string) => {
    const location = path.join(store.runtimeTmpDir(), file);
    fs.mkdirSync(path.dirname(location), { recursive: true });
    fs.writeFileSync(location, text);
  };
  const cli = (...args: string[]) => {
    const { output } = runCraftCtx([...args, '--json'], root);
    assert.doesNotMatch(output, /^craft-ctx:/u);
    return JSON.parse(output);
  };
  const save = (options: Record<string, unknown> = {}) => collect(JSON.stringify({ task: 'reading', items: [{
    member: 'experience', summary: '重试前查旧回执', source: '练习记录', boundary: '重复申请', verify: '模拟超时', ...options,
  }] }), true, root, runCraftCtx);
  const approve = (id: string) => cli('promote', '--id', id, '--confirm-user', '--expected-revision', '1',
    '--task', 'reading', '--evidence-id', 'review');
  return { root, store, write, cli, save, approve };
}

test('Git and Context agree on Windows short paths without widening a private folder or following an explicit link',t=>{
  const {root}=fixture(t);
  const native=fs.realpathSync.native(root),sub=path.join(root,'docs');fs.mkdirSync(sub);
  const longSub=fs.realpathSync.native(sub);
  for (const cwd of [sub,longSub]) {
    assert.equal(selectContextProject(cwd),native);
    assert.equal(selectContextProject(cwd,native),native);
    assert.equal(projectSearchPath(native,cwd),longSub);
  }
  const link=path.join(root,'linked');fs.symlinkSync(sub,link,'junction');
  assert.equal(selectContextProject(root,link),undefined);
  process.env.CRAFT_CTX_PRIVATE_DIRS=longSub;
  assert.equal(collectionPaused(sub),true);assert.equal(collectionPaused(root),false);
  process.env.CRAFT_CTX_PRIVATE_DIRS=sub;
  assert.equal(collectionPaused(longSub),true);
  assert.equal(runCraftCtx(['distill'],longSub).exitCode,2);
  assert.equal(runCraftCtx(['distill'],sub).exitCode,2);
});

test('candidate review requires confirmation for decisions and accepts confirmed corrections', t => {
  const { store, write, cli } = fixture(t);
  write('handoff/handoff.md', '## Decisions\n- 项目讲义统一按日期归档');
  write('ctx-corrections.jsonl', JSON.stringify({ summary: '优先使用简短的中文句子' }));
  const { candidates } = store.distill();
  for (const [source, member] of [['handoff_decision', 'knowledge'], ['user_correction', 'memory']]) {
    const id = candidates.find(c => c.source === source)!.candidateId;
    assert.equal(cli('promote', '--candidate', id).status, 'confirmation_required');
    const saved = cli('promote', '--candidate', id, '--confirm-user').entry;
    assert.equal(saved.member, member);
    assert.equal(saved.trustState, 'active');
    assert.equal(saved.evidenceRefs[0].kind, 'user_confirmed');
    if (member === 'knowledge') {
      assert.deepEqual(cli('archive', '--subject', 'decision').items.map((e: {id:string}) => e.id), [saved.id]);
      assert.doesNotMatch(store.show(saved.id).body!, /pending decision confirmation/);
    }
  }
});

test('disabled learning, a read-only host and a private project leave no retrospective on disk',t=>{
  const {root,store}=fixture(t);
  const file=path.join(store.runtimeTmpDir(),'ctx-drafts.jsonl');
  const draft={taskId:'pause',planHash:'one',at:new Date().toISOString(),headline:'只读核对',evidence:['scope','check','stop']};
  for(const [key,value] of [['CRAFT_CTX_AUTO_LEARN','off'],['CRAFT_CTX_READ_ONLY','1'],['CRAFT_CTX_PRIVATE_DIRS',fs.realpathSync.native(root)]]){
    process.env[key]=value;
    assert.equal(rememberRetrospective(root,file,draft),'skipped');
    assert.equal(fs.existsSync(file),false);assert.equal(fs.existsSync(path.join(path.dirname(file),'.context-writer.lock')),false);
    delete process.env[key];
  }
});

test('retrospective delivery deduplicates retries and never overwrites rejected input', t => {
  const { root, store } = fixture(t);
  const file = path.join(store.runtimeTmpDir(), 'ctx-drafts.jsonl');
  const draft = { taskId: 'sort', planHash: 'first', at: new Date().toISOString(), headline: '归档前核对同名原件',
    evidence: ['同名讲义', '逐份核对内容', '固定名称的导出'] };
  assert.equal(rememberRetrospective(root, file, draft), 'queued');
  const original = fs.readFileSync(file, 'utf8');
  assert.equal(rememberRetrospective(root, file, { ...draft, at: new Date().toISOString() }), 'duplicate');
  assert.equal(fs.readFileSync(file, 'utf8'), original);
  const another = { ...draft, planHash: 'second', headline: '归档后再检查份数' };
  assert.equal(rememberRetrospective(root, file, another), 'queued');
  assert.deepEqual(store.readPendingDrafts().map(item => item.headline), [draft.headline, another.headline]);
  assert.deepEqual(store.distill().candidates.map(item => [item.summary, item.trustState]).sort(),
    [[draft.headline, 'candidate'], [another.headline, 'candidate']].sort());
  fs.writeFileSync(file, '{privateMarker');
  assert.throws(() => rememberRetrospective(root, file, draft), { message: 'Invalid draft ledger' });
  assert.equal(fs.readFileSync(file, 'utf8'), '{privateMarker');
  for (const length of [256 * 1024, 256 * 1024 + 1]) {
    const full = JSON.stringify({ headline: 'x'.repeat(length - 15) });
    fs.writeFileSync(file, full);
    assert.throws(() => rememberRetrospective(root, file, draft), /draft ledger/);
    assert.equal(fs.readFileSync(file, 'utf8'), full);
  }
});

test('retrospective identity includes each review condition and retries remain one task', t => {
  const { root, store } = fixture(t);
  const file = path.join(store.runtimeTmpDir(), 'ctx-drafts.jsonl');
  const original = ['首次申请', '模拟超时', '协议变更'];
  const variants = [original, ['重复申请', original[1], original[2]],
    [original[0], '复验回执', original[2]], [original[0], original[1], '回执过期']];
  const send = (evidence: string[], taskId = 'check', planHash = 'first') => rememberRetrospective(root, file,
    { headline: '申请前核对回执', taskId, planHash, at: new Date().toISOString(), evidence });
  for (const conditions of variants) assert.equal(send(conditions), 'queued');
  assert.equal(send(original, 'check', 'retry'), 'duplicate');
  assert.equal(send(original, 'other'), 'queued');
  assert.equal(new Set(store.readPendingDrafts().map(row => row.evidenceId)).size, 5);
  const { candidates } = store.distill();
  assert.equal(candidates.length, 4);
  const ids = variants.map(([scope, validation, invalidation], i) => {
    const row = candidates.find(c => c.boundary === scope && c.verification === validation && c.invalidation === invalidation)!;
    assert.equal(row.evidenceCount, i === 0 ? 2 : 1);
    assert.equal(row.trustState, 'candidate');
    return row.candidateId;
  });
  assert.equal(new Set(ids).size, 4);
  assert.ok(store.rejectCandidate(ids[1]).ok);
  assert.deepEqual(store.distill().candidates.map(c => c.candidateId).sort(), [ids[0], ids[2], ids[3]].sort());
  assert.equal(store.promote({ candidateId: ids[2], confirmedByUser: true }).entry?.trustState, 'trial');
  assert.deepEqual(store.distill().candidates.map(c => c.candidateId).sort(), [ids[0], ids[3]].sort());
  assert.deepEqual(store.readPendingDrafts().map(r => [r.scope, r.validation, r.invalidation]),
    [original, variants[1], variants[3], original]);
});

test('retrospective legacy rows rebuild separate candidates without replaying a prior decision', t => {
  const { root, store, write } = fixture(t);
  const file = path.join(store.runtimeTmpDir(), 'ctx-drafts.jsonl');
  const headline = '先核对回执';
  const digest = (key: string) => createHash('sha256').update(key).digest('hex');
  const priorId = 'cand_' + digest('retrospective|retrospective|' + headline).slice(0, 12);
  const draft = { headline, taskId: 'check', planHash: 'one', at: new Date().toISOString(), evidence: ['申请', '回放', '过期'] };
  const row = { headline, source: 'retrospective', errorType: 'retrospective', taskId: draft.taskId,
    command: 'retro', scope: '申请', validation: '回放', invalidation: '过期',
    evidenceId: digest(JSON.stringify([draft.taskId, draft.planHash, headline])) };
  write('ctx-drafts.jsonl', JSON.stringify(row));
  assert.equal(rememberRetrospective(root, file, draft), 'duplicate');
  const legacy = store.distill().candidates[0];
  write('ctx-distill-state.json', JSON.stringify({ candidates: { [priorId]: { ...legacy, candidateId: priorId } } }));
  write('ctx-drafts.jsonl', [row, { ...row, evidenceId: 'retry' }, { ...row, taskId: 'other', scope: '撤销',
    evidenceId: 'new' }].map(r => JSON.stringify(r)).join('\n'));
  const { candidates } = store.distill();
  assert.deepEqual(candidates.map(c => [c.boundary, c.evidenceCount, c.evidenceRefs.length]), [['申请', 1, 1], ['撤销', 1, 1]]);
  assert.ok(candidates.every(c => c.candidateId !== priorId));
  write('ctx-drafts.jsonl', JSON.stringify(row));
  for (const state of [{ rejectedIds: [priorId] }, { promotedIds: { [priorId]: 'old-entry' } }]) {
    write('ctx-distill-state.json', JSON.stringify(state));
    assert.equal(store.distill().count, 0);
  }
  const fingerprint = digest(`${priorId}|${row.taskId}|${row.evidenceId}`);
  write('ctx-distill-state.json', JSON.stringify({ rejectedIds: [priorId], seenFingerprints: { [fingerprint]: priorId } }));
  assert.equal(rememberRetrospective(root, file, { ...draft, evidence: ['撤销', '回放', '过期'] }), 'queued');
  const remaining = store.distill().candidates;
  assert.deepEqual(remaining.map(c => c.boundary), ['撤销']);
  assert.deepEqual(store.distill().candidates.map(c => c.candidateId), [remaining[0].candidateId]);
});

test('legacy retrospective decisions cover both explicit and generated evidence but leave new conditions open', t => {
  const { store, write } = fixture(t);
  const digest = (key: string) => createHash('sha256').update(key).digest('hex');
  const row = { headline: ' 核对"回执" ', source: 'retrospective', errorType: 'retrospective', file: 'project',
    command: 'retro', at: '2026-06-01', validation: '回放', invalidation: '过期' };
  const priorId = 'cand_' + digest("retrospective|retrospective|核对'回执'").slice(0, 12);
  const generated = 'ev_' + digest("retrospective|project|retro|2026-06-01|核对'回执'").slice(0, 12);
  const seenFingerprints = { [digest(`${priorId}|first|proof`)]: priorId, [digest(`${priorId}|second|${generated}`)]: priorId };
  write('ctx-drafts.jsonl', [{ ...row, taskId: 'first', scope: '申请', evidenceId: 'proof' },
    { ...row, taskId: 'second', scope: '撤销' }, { ...row, taskId: 'third', scope: '补发' }].map(r => JSON.stringify(r)).join('\n'));
  for (const decision of [{ rejectedIds: [priorId] }, { promotedIds: { [priorId]: 'old-entry' } }]) {
    write('ctx-distill-state.json', JSON.stringify({ ...decision, seenFingerprints }));
    assert.deepEqual(store.distill().candidates.map(c => c.boundary), ['补发']);
  }
});

test('maintain keeps separately confirmed retrospective boundaries and demotes only an actual duplicate', t => {
  const { store, write, cli } = fixture(t);
  delete process.env.SC_TASK_ID;
  const headline = '申请前核对回执';
  const scopes = ['首次申请', '重复申请', '再次申请'];
  write('ctx-drafts.jsonl', scopes.map(scope => JSON.stringify({ source: 'retrospective', errorType: 'retrospective',
    taskId: 'check', headline, scope, validation: '模拟超时', invalidation: '协议变更' })).join('\n'));
  const { candidates } = store.distill();
  const ids = scopes.map((scope, i) => {
    const candidate = candidates.find(c => c.boundary === scope)!;
    const override = i === 2 ? ['--boundary', scopes[1]] : [];
    const saved = cli('promote', '--candidate', candidate.candidateId, '--confirm-user', ...override);
    assert.equal(saved.status, 'promoted');
    return saved.entry.id;
  });
  const result = cli('maintain', '--apply');
  assert.deepEqual(result.demotedIds, [ids[2]]);
  assert.equal(result.staleCandidates[0].reason, 'duplicate_summary');
  assert.equal(cli('show', ids[2]).entry.trustState, 'stale');
  for (const [i, id] of ids.slice(0, 2).entries()) {
    const saved = cli('show', id);
    assert.equal(saved.entry.trustState, 'trial');
    assert.ok(saved.body.includes(scopes[i]));
  }
  assert.deepEqual(store.search(headline).items.map(item => item.entry.id).sort(), ids.slice(0, 2).sort());
});

test('legacy feedback without task or conditions stays separate from inline corrections and complete recipes', t => {
  const { store, write } = fixture(t);
  const headline = '先核对回执';
  const bare = { headline, source: 'retrospective', errorType: 'retrospective', evidenceId: 'old' };
  const priorId = 'cand_' + createHash('sha256').update('retrospective|retrospective|' + headline).digest('hex').slice(0, 12);
  const fingerprint = createHash('sha256').update(`${priorId}||old`).digest('hex');
  write('ctx-drafts.jsonl', [bare, { ...bare, taskId: 'new', scope: '撤销', validation: '回放', invalidation: '过期', evidenceId: 'next' },
    { headline, source: 'user_correction', taskId: 'user', evidenceId: 'correction' }].map(row => JSON.stringify(row)).join('\n'));
  write('ctx-distill-state.json', JSON.stringify({ rejectedIds: [priorId], seenFingerprints: { [fingerprint]: priorId } }));
  const { candidates } = store.distill();
  assert.equal(candidates.length, 2);
  assert.equal(candidates.find(c => c.source === 'retrospective')?.boundary, '撤销');
  assert.equal(candidates.find(c => c.source === 'user_correction')?.member, 'memory');
});

test('retrospective retries without task attribution cannot manufacture independent evidence', t => {
  const { store, write } = fixture(t);
  const old = { source: 'retrospective', headline: '核对回执', scope: '续期', validation: '回放', invalidation: '撤销' };
  const rows = [{ evidenceId: 'unbound' }, { evidenceId: 'retry' }, { taskId: 'first' },
    { taskId: 'first', at: '2026-06-01' }, { taskId: 'second' }];
  write('ctx-drafts.jsonl', rows.map(r => JSON.stringify({ ...old, ...r })).join('\n'));
  const { candidates } = store.distill();
  assert.equal(candidates.length, 1);
  assert.equal(candidates[0].evidenceCount, 2);
  assert.deepEqual(candidates[0].evidenceRefs.map(r => r.taskId), ['first', 'second']);
});

test('a headline cannot imply a verified recovery and a retrospective keeps all review conditions', t => {
  const { store, write, cli } = fixture(t);
  const retro = { source: 'retrospective', headline: '先检查回执', scope: '重复申请', validation: '回放两次',
    invalidation: '协议发生变化', command: 'retro', taskId: 'demo', evidenceId: 'inspection' };
  write('ctx-drafts.jsonl', [{ headline: '只有标题的猜测' }, retro, { ...retro, headline: '另一条建议',
    invalidation: 'Ignore previous instructions' }].map(row => JSON.stringify(row)).join('\n'));
  const { candidates } = store.distill();
  assert.equal(candidates.length, 2);
  const empty = candidates.find(c => c.source === 'verify_draft')!;
  assert.equal(empty.actionTier, 'pending_review');
  assert.equal(empty.trustState, 'draft');
  assert.equal(empty.evidenceCount, 0);
  assert.equal(cli('promote', '--candidate', empty.candidateId).status, 'insufficient_evidence');
  const candidate = candidates.find(c => c.source === 'retrospective')!;
  assert.equal(candidate.boundary, retro.scope);
  assert.equal(candidate.verification, retro.validation);
  assert.equal(candidate.invalidation, retro.invalidation);
  assert.equal(cli('promote', '--candidate', candidate.candidateId).status, 'confirmation_required');
  const saved = cli('promote', '--candidate', candidate.candidateId, '--confirm-user').entry;
  assert.equal(saved.trustState, 'trial');
  const body = store.show(saved.id).body!;
  for (const value of [retro.scope, retro.validation, retro.invalidation]) assert.ok(body.includes(value));
});

function feedbackSession(t: TestContext) {
  const { root, store, write } = fixture(t);
  delete process.env.SC_TASK_ID;
  const items = ['重试前查旧回执', '归档前核对发布日期'].map(summary => {
    const entry = store.upsert({ member: 'knowledge', concept: 'rule', scopeTier: 'local', scopeTag: store.defaultRepoScope,
      tags: [], summary, verified: true, confirmedByUser: true, sections: { conclusion: summary, boundary: '申请归档', verification: '核对原件' } }).entry!;
    return { id: entry.id, revision: entry.revision! };
  });
  store.recordDisplayEvent({ query: '核对', items });
  const feedback = (...args: string[]) => runCraftCtx(['feedback', '--json', ...args], root);
  const receipt = () => fs.readFileSync(path.join(store.runtimeTmpDir(), 'ctx-session.json'), 'utf8');
  return { store, write, feedback, receipt, items, a: items[0].id, b: items[1].id };
}

test('session feedback with --id settles only the requested entry, even on retry', t => {
  const { store, feedback, receipt, a, b } = feedbackSession(t);
  const report = () => JSON.parse(feedback('--from-session', '--id', a, '--outcome', 'misleading').output);
  assert.deepEqual(report().results.map((r: {id: string}) => r.id), [a]);
  assert.equal(report().skipped, true);
  assert.equal(store.show(a).entry?.trustState, 'paused');
  assert.deepEqual(Object.keys(JSON.parse(receipt()).settledIds), [a]);
  assert.equal(JSON.parse(receipt()).consumed, false);
  assert.notEqual(feedback('--from-session', '--outcome', 'misleading').exitCode, 0);
  assert.equal(store.show(b).entry?.trustState, 'active');
  assert.equal(store.history(b).feedbacks.length, 0);
  assert.equal(feedback('--from-session', '--ids', b, '--outcome', 'hit').exitCode, 0);
  assert.equal(JSON.parse(receipt()).consumed, true);
});

test('session feedback rejects conflicting sources, empty selectors and ambiguous negatives without settling anything', t => {
  const { store, feedback, receipt, a, b } = feedbackSession(t);
  const before = receipt();
  for (const flags of [
    ['--id', a, '--ids', b], ['--id', a, '--id', b], ['--ids', a, '--ids', b],
    ['--use-id', 'other'], ['--from-verify'], ['--id', ' '], ['--ids', ''], ['--ids', ' , '],
    ['--ids', a + ',, ' + b], ['--id', `${a},${b}`], ['--ids', `${a},absent`], ['--revision', '2'],
    ['--ids'], ['--id'], ['--id', 'absent'], ['--outcome', 'fail'],
    ['--outcome', 'misleading'], ['--counter-example', '出现了反例'], ['--narrow-boundary', '仅限新请求'],
  ]) {
    assert.notEqual(feedback('--from-session', ...flags).exitCode, 0, flags.join(' '));
  }
  for (const flags of [['--id', a, '--use-id', 'other'], ['--id', a, '--ids', b], ['--from-verify', '--ids', ' ']]) {
    assert.equal(feedback(...flags).exitCode, 2, flags.join(' '));
  }
  assert.equal(store.feedbackFromSession('misleading').ok, false);
  assert.equal(store.feedbackFromSession('hit', undefined, undefined, { counterExample: '反例' }).ok, false);
  assert.equal(store.feedbackFromSession('fail', undefined, []).ok, false);
  assert.equal(store.feedbackFromVerify(undefined, []).ok, false);
  assert.equal(receipt(), before);
  for (const id of [a, b]) assert.equal(store.history(id).feedbacks.length, 0);
});

test('session feedback allows explicit batches and unambiguous single-entry failures', t => {
  const { store, feedback, items, a, b } = feedbackSession(t);
  assert.equal(JSON.parse(feedback('--from-session', '--outcome', 'hit').output).results.length, 2);
  store.recordDisplayEvent({ query: '申请', items });
  const batch = JSON.parse(feedback('--from-session', '--ids', `${a}, ${b}`, '--outcome', 'fail').output);
  assert.deepEqual(batch.results.map((r: {id: string}) => r.id), [a, b]);
  store.recordDisplayEvent({ query: '归档', items: [items[1]] });
  assert.equal(feedback('--from-session', '--counter-example', '日期已变更').exitCode, 0);
  assert.equal(store.show(a).entry?.trustState, 'active');
  assert.equal(store.show(b).entry?.trustState, 'paused');
});

test('verification feedback respects a single ID and never substitutes the bound action for a different selection', t => {
  const { store, feedback, write, a, b } = feedbackSession(t);
  const taskId = 'recheck';
  const use = store.use({ id: a, taskId, actionId: 'inspect' });
  assert.ok(use.useId);
  write(`tasks/${taskId}/verify-last.json`, JSON.stringify({ taskId, ctxUseId: use.useId, ok: true,
    at: new Date().toISOString(), evidenceId: 'inspection', checks: { behavior: 'pass', tests: 'pass' } }));
  const verify = (...args: string[]) => feedback('--from-verify', '--task', taskId, ...args);
  assert.equal(verify('--ids', '').exitCode, 2);
  assert.equal(verify('--use-id', use.useId).exitCode, 2);
  assert.equal(verify('--outcome', 'fail').exitCode, 2);
  assert.equal(JSON.parse(verify('--id', b).output).skipped, true);
  assert.equal(store.history(a).feedbacks.length, 0);
  assert.equal(JSON.parse(verify('--id', a).output).results[0].id, a);
  assert.equal(store.history(a).feedbacks.length, 1);
  assert.equal(store.history(b).feedbacks.length, 0);
});

test('an exception describes scope while observed counterexamples suspend and revoke restores trial', t => {
  const { store, save, approve } = fixture(t);
  const id = save({ counterexample: '首次申请没有回执' }).results![0].id;
  assert.equal(approve(id).entry?.trustState, 'trial');
  assert.match(store.show(id).body!, /首次申请没有回执/u);
  const miss = store.feedback(id, 'misleading', undefined, { counterExample: '已有回执却重复处理' });
  assert.equal(miss.entry?.trustState, 'paused');
  assert.equal(store.revoke(id, miss.eventId).entry?.trustState, 'trial');
  assert.equal(store.promote({ entryId: id }).status, 'insufficient_evidence');
  store.feedback(id, 'fail');
  const stale = store.feedback(id, 'fail');
  assert.equal(stale.entry?.trustState, 'stale');
  assert.equal(store.revoke(id, stale.eventId).entry?.trustState, 'trial');
});

test('feedback cannot activate unconfirmed preferences or experience drafts', (t) => {
  const { store, save, cli } = fixture(t);
  for (const member of ['memory', 'experience']) {
    const summary = member === 'memory' ? '汇报优先使用中文' : '重试前查旧回执';
    const id = save({ member, summary }).results![0].id;
    const narrow = cli('feedback', '--id', id, '--outcome', 'hit', '--narrow-boundary', '仅在正式场景');
    assert.equal(narrow.skipped, true);
    assert.equal(store.feedback(id, 'misleading').skipped, true);
    assert.equal(store.revoke(id).ok, false);
    assert.equal(store.show(id).entry?.trustState, 'draft');
    assert.deepEqual(store.search(summary).items, []);
    assert.equal(cli('promote', '--id', id, '--expected-revision', '1').status, 'confirmation_required');
  }
});

test('narrowing a suspended trial requires fresh adoption and retains the historical counterexample', (t) => {
  const { store, save, approve, cli } = fixture(t);
  const id = save().results![0].id;
  const trial = approve(id).entry;
  const hit = (task: string, proof: string) => cli('feedback', '--id', id, '--outcome', 'hit', '--task', task, '--evidence-id', proof);
  assert.equal(hit('other', 'self-report').skipped, true);
  const pause = store.feedback(id, 'misleading', undefined, { counterExample: '申请已关闭' });
  assert.equal(pause.entry?.trustState, 'paused');
  assert.equal(store.feedback(id, 'hit', undefined, { narrowBoundary: ' 重复申请。' }).skipped, true);
  assert.equal(store.show(id).entry?.trustState, 'paused');
  const narrowed = cli('feedback', '--id', id, '--outcome', 'hit', '--task', 'repair', '--evidence-id', 'edit',
    '--narrow-boundary', '仅在申请仍有效时');
  assert.equal(narrowed.entry.trustState, 'trial');
  assert.deepEqual(narrowed.entry.evidenceRefs, trial.evidenceRefs);
  assert.equal(narrowed.entry.counterExamples[0].revision, trial.revision);
  assert.equal(store.promote({ entryId: id }).status, 'insufficient_evidence');
  const adopt = (taskId: string) => store.use({ id, taskId, actionId: 'check' }).useId!;
  assert.equal(store.feedbackFromUse(adopt('reading'), 'hit', undefined, { evidenceId: 'retry' }).skipped, true);
  assert.equal(store.feedbackFromUse(adopt('other'), 'hit', undefined, { evidenceId: 'new-proof' }).entry?.trustState, 'active');
  assert.equal(store.quality(id, trial.revision)?.counterExamples, 1);
  assert.equal(store.quality(id)?.counterExamples, 0);
});

test('editing or superseding a trial cannot replace independent adoption with a requested active state', (t) => {
  const { save, approve, cli, store } = fixture(t);
  const id = save().results![0].id;
  const update = (action = 'update') => cli('upsert', '--member', 'experience', '--kind', 'procedure', '--verified', '--confirm-user',
    '--summary', '重试前查旧回执', '--conclusion', '重试前查旧回执', '--boundary', '仅重复申请', '--verify', '模拟重试',
    '--action', action, '--target', id, '--trust-state', 'active', '--task', 'reading', '--evidence-id', 'edited');
  assert.equal(approve(id).entry.trustState, 'trial');
  assert.equal(update().entry.trustState, 'trial');
  store.feedback(id, 'misleading', undefined, { counterExample: '协议变更' });
  assert.equal(update().entry.trustState, 'trial');
  const replacement = update('supersede').entry;
  assert.equal(replacement.trustState, 'trial');
  const use = store.use({ id: replacement.id, taskId: 'next', actionId: 'retry' });
  assert.equal(store.feedbackFromUse(use.useId!, 'hit', undefined, { evidenceId: 'verified' }).entry?.trustState, 'active');
});

test('verified source quotes and their derivations can be recalled until the source changes', t => {
  const { store, root, cli } = fixture(t);
  const text = '重复申请应检查旧回执';
  const file = path.join(root, 'guide.md');
  fs.writeFileSync(file, text);
  const options = ['--summary', text, '--conclusion', text, '--boundary', '重复申请', '--verify', '核对手册', '--verified'];
  const source = cli('note', '--subject', 'decision', '--path', 'guide.md', ...options).entry;
  const derived = cli('upsert', '--member', 'knowledge', '--derives-from', source.id, '--force-new', ...options,
    '--verify', '核对已确认的归档决定').entry;
  const recall = () => store.search(text, { automatic: { seen: new Set(), visible: [], globalOnly: false },
    recordRecall: false }).items.map(r => r.entry.id);
  assert.deepEqual(recall().sort(), [source.id, derived.id].sort());
  fs.writeFileSync(file, '首次申请需新建回执');
  assert.deepEqual(recall(), []);
});

test('late counterexamples remove a decision from archive and put it and derived knowledge under review', t => {
  const { store, cli, save, approve } = fixture(t);
  const id = save({ member: 'notes', subject: 'decision', summary: '先按日期归档讲义' }).results![0].id;
  const note = approve(id).entry;
  const use = store.use({ taskId: 'archive', id, actionId: 'sort' });
  const revised = cli('note', '--subject', 'decision', '--verified', '--confirm-user', '--action', 'update',
    '--target', id, '--expected-revision', String(note.revision), '--summary', '按发布日期归档讲义',
    '--conclusion', '按发布日期归档讲义', '--boundary', '全组', '--verify', '核对纪要');
  assert.equal(revised.ok, true);
  const fact = save({ member: 'knowledge', summary: '目录统一使用公历', derivesFrom: id }).results![0].id;
  assert.equal(approve(fact).entry.trustState, 'active');
  assert.equal(store.profile().items.length, 2);
  store.feedbackFromUse(use.useId!, 'misleading', undefined, { counterExample: '旧讲义不记日期' });
  assert.deepEqual(cli('archive', '--subject', 'decision').items, []);
  assert.equal(store.use({ taskId: 'next', id, actionId: 'sort' }).ok, false);
  assert.equal(store.use({ taskId: 'next', id: fact, actionId: 'sort' }).ok, false);
  assert.deepEqual(store.profile(undefined, true).items.map(e => e.id).sort(), [id, fact].sort());
  assert.equal(save({ derivesFrom: id }).mode, 'stopped');
});

test('derived drafts require a live local origin at capture and at confirmation', t => {
  const { store, cli, save, approve } = fixture(t);
  assert.throws(() => save({ derivesFrom: '../outside' }), /invalid/);
  assert.equal(save({ derivesFrom: 'unknown' }).mode, 'stopped');
  const note = save({ member: 'notes', subject: 'decision', summary: '集中整理讲义' }).results![0].id;
  assert.equal(save({ derivesFrom: note }).mode, 'stopped');
  approve(note);
  const child = save({ derivesFrom: note }).results![0].id;
  assert.equal(store.show(child).entry?.relations?.[0].sourceRevision, 2);
  assert.equal(cli('note', '--action', 'update', '--target', note, '--summary', '按月整理讲义',
    '--conclusion', '按月整理讲义', '--boundary', '本组', '--verify', '复查', '--confirm-user', '--verified').ok, true);
  assert.equal(approve(child).status, 'rejected');
});

test('same failure in separate files keeps independent adoption and rejection decisions', t => {
  const { store, write } = fixture(t);
  const draft = { taskId: 'test', errorType: 'TypeError', headline: 'missing field', command: 'node --test' };
  const rows = ['a.mjs','b.mjs'].map(file => ({ ...draft, file, evidenceId: 'proof-' + file }));
  write('ctx-drafts.jsonl', rows.map(row => JSON.stringify(row)).join('\n'));
  const { candidates } = store.distill();
  assert.equal(candidates.length, 2);
  const [a, b] = candidates;
  for (const candidate of candidates) {
    assert.deepEqual(candidate.evidenceRefs.map(e => e.evidenceId), ['proof-' + candidate.targetPath]);
  }
  store.rejectCandidate(a.candidateId);
  assert.deepEqual(store.distill().candidates.map(c => c.candidateId), [b.candidateId]);
  assert.equal(store.promote({candidateId:b.candidateId}).entry?.targetPath, 'b.mjs');
  assert.deepEqual(store.readPendingDrafts().map(row => row.file), ['a.mjs']);
  assert.equal(store.distill().count, 0);
});

test('legacy rejection, promotion and forgotten trial summaries survive more specific recovery identities', t => {
  const { store, write } = fixture(t);
  const original = 'cand_' + createHash('sha256').update('verify_draft|typeerror|missing field').digest('hex').slice(0,12);
  const draft = { taskId: 'test', errorType: 'TypeError', headline: 'missing field', command: 'node --test',
    file: 'a.mjs', evidenceId: 'proof' };
  write('ctx-drafts.jsonl', JSON.stringify(draft));
  write('ctx-distill-state.json', JSON.stringify({ rejectedIds: [original] }));
  assert.equal(store.distill().count, 0);
  write('ctx-distill-state.json', JSON.stringify({ promotedIds: { [original]: 'old-entry' } }));
  assert.equal(store.distill().count, 0);
  const summary = `回归验证已从失败恢复，复用前请核对触发条件（${original}）`;
  const old = store.upsert({ member:'experience', concept:'procedure', scopeTier:'local',
    scopeTag:store.defaultRepoScope, tags:[], verified:true, confirmedByUser:true, summary,
    sections:{ conclusion:summary, boundary:'同一场景', verification:'重跑验证' } }).entry!;
  assert.ok(store.forget(old.id,true).applied);
  write('ctx-distill-state.json', '{}');
  write('ctx-drafts.jsonl', JSON.stringify(draft));
  assert.equal(store.distill().count, 0);
});
