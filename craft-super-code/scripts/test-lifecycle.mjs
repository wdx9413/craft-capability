import { localProof, targets } from './lib/progress.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { getTaskDir, writeTaskState, meetsThreshold, evaluateDeliveryEvidence, readTaskState, recordTaskEvidence } from './lib/task-state.mjs';
import { resolveRuntimeStatePath } from './lib/runtime-paths.mjs';
import { evaluateDiffCoverage } from './craft-coverage.mjs';
import { CraftContextStore } from '../../craft-context/context-cli-store.ts';
import { decideWriteGuard } from '../hooks/write-guard.mjs';
import { computeTargetFingerprint } from './lib/diff-fingerprint.mjs';
import { recordDelivery } from './lib/delivery.mjs';
import { runDelivery } from './lib/advance.mjs';
import { runVerify } from './craft-verify.mjs';
import { scanCodebase } from './craft-security.mjs';
import { lifecyclePlan, recordStage } from './lib/lifecycle.mjs';
import './fixtures/isolated-state.mjs';

function repo(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'quality-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 }));
  const git = (...args) => execFileSync('git', args, { cwd: root });
  git('init', '-q', '-b', 'feature');
  const write = (file, text) => {
    const target = path.join(root, file);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, text);
  };
  write('app.js', 'old\n');
  git('add', '.');
  git('-c', 'user.name=test', '-c', 'user.email=fixture', 'commit', '-qm', 'init');
  const run = (script, args, code = 0, session = 'author', env = {}) => {
    const res = spawnSync(process.execPath, [fileURLToPath(new URL(script + '.mjs', import.meta.url)), ...args, '--json'], {
      cwd: root, encoding: 'utf8', env: { ...process.env, ...env, SC_TASK_ID: 'quality', SC_SESSION_ID: session } });
    assert.equal(res.status, code, res.stderr + res.stdout);
    return res.stdout ? JSON.parse(res.stdout) : null;
  };
  const plan = (args = [], code) => run('classify', ['--gate', 'plan', '--mode', 'auto', '--plan-summary', '改善订单查询', '--acceptance', '返回订单', '--files', 'app.js,README.md', ...args], code);
  return { root, write, run, plan };
}

test('approved line and branch thresholds apply separately through the delivery gate', (t) => {
  const { root, write, run, plan } = repo(t);
  assert.ok(meetsThreshold(161, 250, 64.4));
  assert.ok(!meetsThreshold(2, 3, 66.67));
  plan(['--line-threshold', '101'], 2);
  plan(['--branch-threshold', ''], 2);
  plan(['--line-threshold', '50', '--branch-threshold', '75']);
  write('app.js', 'a\nb\n');
  const report = (n) => write('.craft/cov.info', 'SF:app.js\nDA:1,1\nDA:2,0\nBRDA:1,0,0,1\nBRDA:1,0,1,1\nBRDA:1,0,2,' + n + '\nBRDA:1,0,3,0\nend_of_record\n');
  const check = (code) => run('craft-coverage', ['--coverage', '.craft/cov.info', '--branch-threshold', '0'], code);
  report(0);
  assert.equal(check(1).branchThreshold, 75);
  report(1);
  assert.equal(check(0).lineThreshold, 50);
  assert.equal(evaluateDeliveryEvidence(root).checks.coverage.status, 'pass');
  plan(['--line-threshold', '51']);
  assert.equal(evaluateDeliveryEvidence(root).checks.coverage.status, 'unverified');
  assert.equal(check(1).branchThreshold, 75);
  const lines = new Map([[1, 1], [2, 1], [3, 0]]);
  assert.equal(evaluateDiffCoverage(new Map([['x', { lines, branches: [] }]]), new Map([['x', new Set(lines.keys())]]), { lineThreshold: 66.67 }).ok, false);
});

test('approved low-risk auto plan reuses one outcome without recording stage decisions', t => {
  const { root, plan, run, write } = repo(t);
  const files = ['app.js', 'test-query.js'];
  const goal = '改善订单查询';
  const item = '查询空列表返回空数组';
  const proposal = plan(['--coverage-risk', 'low', '--files', files.join(','), '--acceptance', item]);
  assert.equal(proposal.approved, true);
  const next = () => run('craft-delivery', ['advance']).action;
  assert.equal(next(), 'implement');
  const status = () => run('craft-delivery', ['status'], 3);
  assert.deepEqual(status().progress.items, [{ id: 'main', goal, scenarios: [item], files, needs: [], check: item }]);
  write('app.js', 'export const query = () => [];\n');
  write('test-query.js', `import test from 'node:test';
import assert from 'node:assert/strict';
import {query} from './app.js';
test('empty list', () => assert.deepEqual(query(), []));\n`);
  assert.equal(next(), 'map');
  assert.deepEqual(status().decisions, {});
  assert.equal(fs.existsSync(path.join(getTaskDir(root, 'quality'), 'stages.json')), false);
  recordDelivery(root, 'quality', 'map', 'author', [{ item, files: ['app.js'], tests: ['test-query.js'], entry: '查询列表', expected: '空数组' }]);
  assert.equal(next(), 'verify');
  assert.equal(runVerify({ root, taskId: 'quality', mode: 'test', antiGaming: true, command: 'node --test test-query.js' }).exitCode, 0);
  assert.equal(next(), 'coverage');
  const coverage = '.craft/query.info';
  fs.mkdirSync(path.join(root, '.craft'), { recursive: true });
  execFileSync(process.execPath, ['--test', '--experimental-test-coverage', '--test-reporter=lcov',
    `--test-reporter-destination=${coverage}`, 'test-query.js'], {
    cwd: root, env: { ...process.env, NODE_TEST_CONTEXT: undefined, NODE_V8_COVERAGE: undefined } });
  run('craft-coverage', ['--coverage', coverage]);
  assert.equal(evaluateDeliveryEvidence(root, { autoReviewMode: 'always' }).blockingCheck.name, 'review');
  const { stage } = run('craft-delivery', ['advance']);
  assert.equal(stage.stage, 'documentation');
  run('craft-delivery', ['stage', '--data', JSON.stringify({ stage: stage.stage, binding: stage.binding, result: 'pass',
    evidence: ['仅调整内部查询的空列表返回值', '空列表用例已从查询入口验证，无外部文档变化'] })]);
  assert.equal(next(), 'qa');
  assert.throws(() => recordDelivery(root, 'quality', 'qa', 'author', [{ item, result: 'blocked' }]), /Independent actor/u);
  assert.equal(status().ready, false);
  write('app.js', 'export const query = () => null;\n');
  assert.equal(next(), 'map');
});

test('low-risk reuse rechecks added and removed lines, unknown changes and scope', t => {
  const { root, plan, write } = repo(t);
  plan(['--coverage-risk', 'low', '--plan-summary', '修复订单查询提示', '--files', 'app.js,test-query.js']);
  const inspect = options => evaluateDeliveryEvidence(root, options);
  write('app.js', 'line\n'.repeat(79)); // 79 additions and one deletion
  assert.equal(inspect().stage.stage, 'documentation');
  write('app.js', 'line\n'.repeat(80));
  assert.equal(inspect().stage.stage, 'requirements');
  write('app.js', 'new\n');
  write('test-query.js', 'line\n'.repeat(78));
  assert.equal(inspect().stage.stage, 'documentation');
  write('test-query.js', 'line\n'.repeat(79));
  assert.equal(inspect().stage.stage, 'requirements');
  write('test-query.js', Buffer.alloc(10));
  assert.equal(inspect().stage.stage, 'requirements');
  assert.equal(inspect({ maxBytes: 1 }).blockingCheck.reason, 'target_unknown');
  write('test-query.js', 'test\n');
  fs.unlinkSync(path.join(root, 'app.js'));
  assert.equal(inspect().stage.stage, 'requirements');
  write('app.js', 'new\n');
  write('extra.js', 'outside\n');
  assert.equal(inspect().blockingCheck.reason, 'revise_scope');
});

test('strict lifecycle supplied only by the write guard prevents plan reuse', t => {
  const { root, plan } = repo(t);
  plan(['--coverage-risk', 'low', '--files', 'app.js']);
  const guard = env => decideWriteGuard({ cwd: root, hook_event_name: 'PreToolUse', tool_name: 'Write',
    tool_input: { file_path: path.join(root, 'app.js') } }, { env: { SC_TASK_ID: 'quality', ...env } });
  assert.equal(guard().continue, true);
  const denied = guard({ SC_STRICT_LIFECYCLE: '1' }).hookSpecificOutput;
  assert.equal(denied?.permissionDecision, 'deny');
  assert.match(denied.permissionDecisionReason, /需求说明/u);
  assert.equal(guard().continue, true);
});

test('approved scope expansion cannot reuse the initial low-risk plan', t => {
  const { plan, run } = repo(t);
  const args = ['--coverage-risk', 'low', '--acceptance', '[L1] 返回订单'];
  plan([...args, '--files', 'app.js']);
  assert.equal(run('craft-delivery', ['advance']).action, 'implement');
  const expanded = plan([...args, '--files', 'app.js,test-query.js', '--approve-plan']);
  assert.equal(expanded.approved, true);
  assert.equal(expanded.planVersion, 2);
  const next = run('craft-delivery', ['advance']);
  assert.equal(next.action, 'requirements');
  assert.ok(next.stage.reasons.includes('replan'));
});

test('a level marker cannot make empty acceptance concrete enough for plan reuse', t => {
  const { root, plan } = repo(t);
  const items = ['[L1]', '[L1] TODO', '[L1] 符合预期', '[L1] 通过', '[L1] ...'];
  const stages = items.map((item, i) => {
    const taskId = `level-${i}`;
    plan(['--task-id', taskId, '--coverage-risk', 'low', '--files', 'app.js', '--acceptance', item]);
    return evaluateDeliveryEvidence(root, { taskId }).stage.stage;
  });
  assert.deepEqual(stages, items.map(() => 'requirements'));
});

test('strict lifecycle and an existing blocked decision take precedence over plan reuse', t => {
  const { plan, run } = repo(t);
  plan(['--coverage-risk', 'low', '--files', 'app.js']);
  const strict = args => run('craft-delivery', args, 0, 'author', { SC_STRICT_LIFECYCLE: '1' });
  const { stage } = strict(['advance']);
  assert.equal(stage.stage, 'requirements');
  strict(['stage', '--data', JSON.stringify({ stage: stage.stage, binding: stage.binding, result: 'blocked', evidence: ['查询条件尚未确认'] })]);
  const pending = run('craft-delivery', ['advance']);
  assert.equal(pending.action, 'requirements');
  assert.equal(pending.stage.status, 'blocked');
});

test('approval alone cannot simplify manual, forced, ambiguous or elevated plans', t => {
  const { root, run, write } = repo(t);
  write('.craft/source.json', JSON.stringify([{ id: 'orders', acceptance: ['返回订单'], scopeFiles: ['app.js'] }]));
  const cases = [
    ['--mode', 'manual'], ['--strict-lifecycle'], ['--requirements-file', '.craft/source.json'],
    ['--constraint', '只读'], ['--acceptance', '返回订单,显示错误'], ['--acceptance', 'TODO'],
    ['--plan-summary', '待补充'], ['--files', 'app.js,test-query.js,extra.js'], ['--files', 'test-query.js'],
    ['--files', 'app.js,config.json'], ['--files', '*.js'], ['--files', './app.js'], ['--coverage-risk', 'normal'], ['--public-api-change'],
    ['--files', 'auth/pay.js'], ['--files', 'hooks/check.js'], ['--files', 'api/query.js'],
    ['--plan-summary', '调整 SQL 查询'], ['--acceptance', '跨租户查询拒绝访问'],
  ];
  for (const [i, args] of cases.entries()) {
    const taskId = `full-${i}`;
    const report = run('classify', ['--gate', 'plan', '--task-id', taskId, '--approve-plan', '--coverage-risk', 'low',
      '--plan-summary', '改善订单查询', '--files', 'app.js', '--acceptance', '返回订单', ...args]);
    assert.equal(report.approved, true);
    assert.equal(evaluateDeliveryEvidence(root, { taskId }).blockingCheck.name, 'requirements', args.join(' '));
  }
});

test('risk escalates design review and branch audit before delivery', (t) => {
  const { plan, run } = repo(t);
  const p = plan(['--state-or-concurrency']);
  assert.ok(p.lifecycle.some((row) => row.stage === 'audit'));
  assert.equal(run('craft-delivery', ['status'], 3).pending, 'requirements');
  assert.equal(run('craft-delivery', ['advance']).action, 'requirements');
  plan(['--public-api-change', '--files', 'app.js', '--approve-plan']);
  assert.match(run('craft-delivery', ['advance']).stage.guidance.join(' '), /接口文档/u);
});


test('independent design, evidence freshness, audit, docs, QA and local experience', (t) => {
  const { root, write, run, plan } = repo(t);
  write('test-query.js', 'import assert from "node:assert"; import {query} from "./app.js"; assert.equal(query,42);');
  plan(['--public-api-change', '--strict-lifecycle', '--files', 'app.js,README.md,test-query.js']);
  const guard = () => decideWriteGuard({ cwd: root, hook_event_name: 'PreToolUse', tool_name: 'Write', tool_input: { file_path: path.join(root, 'app.js') } }, { env: { SC_TASK_ID: 'quality' } });
  assert.equal(guard().hookSpecificOutput.permissionDecision, 'deny');
  const next = () => run('craft-delivery', ['advance']);
  const stage = (row, extra = {}, code = 0, actor = row.independent ? 'reviewer' : 'author') =>
    run('craft-delivery', ['stage', '--actor', actor, '--data', JSON.stringify({ stage: row.stage,
      binding: row.binding,
      evidence: row.criteria.map((item) => item + ' 查询本人订单，拒绝其他用户访问'),
      result: 'pass',
      ...extra })], code);
  const complete = (name, extra) => {
    const row = next().stage;
    assert.equal(row.stage, name);
    stage(row, extra);
  };
  const first = next().stage;
  stage(first, { evidence: [] }, 2);
  stage(first, { evidence: first.criteria.map((item) => item + ' 已核实') }, 2);
  stage(first, { result: 'blocked', evidence: ['需要补全信息'] });
  assert.equal(next().stage.status, 'blocked');
  complete('requirements');
  stage(first, {}, 2);
  complete('model');
  complete('design');
  stage(next().stage, {}, 2, 'author');
  complete('design_review');
  complete('outcomes');
  assert.equal(guard().continue, true);
  write('app.js', 'export const query = 42;');
  write('README.md', '查询成功返回订单');
  assert.equal(next().action, 'map');
  const row = { item: '返回订单', files: ['app.js'], tests: ['test-query.js'], entry: '查询', expected: '订单' };
  const mapData = ['map', '--data', JSON.stringify([row]), '--actor'];
  assert.throws(() => run('craft-delivery', [...mapData, 'other']), /实现会话/u);
  run('craft-delivery', [...mapData, 'author']);
  const diffHash = computeTargetFingerprint(root).digest;
  const receipt = (name, data) => recordTaskEvidence(root, name, { diffHash, ok: true, status: 'pass', ...data }, { taskId: 'quality' });
  assert.equal(runVerify({ root,
    taskId: 'quality',
    mode: 'test',
    antiGaming: true,
    command: 'node --test test-query.js' }).exitCode, 0);
  assert.equal(next().action, 'coverage');
  receipt('coverage', { lines: { total: 1, covered: 1 }, branches: { total: 0, covered: 0 } });
  assert.equal(next().action, 'review');
  const review = (actor, summary, code) => run('craft-review', ['--record-verdict', 'LGTM',
    '--actor', actor, '--summary', summary], code);
  review('reviewer', '已核对订单查询边界', 2);
  review('author', 'LGTM', 2);
  review('author', '已核对订单查询边界', 2);
  receipt('review', { verdict: 'LGTM', actor: 'author' });
  assert.equal(next().reason, 'independent_review_required');
  const independent = (summary, code) => run('craft-review', ['--record-verdict', 'LGTM',
    '--actor', 'reviewer', '--summary', summary], code, 'reviewer');
  independent('LGTM', 2);
  independent('', 2);
  independent('已核对订单查询边界', 0);
  complete('audit');
  const docs = next().stage;
  stage(docs, {}, 2);
  stage(docs, { document: 'README.md' });
  assert.equal(next().action, 'qa');
  assert.throws(() => run('craft-delivery', ['qa', '--actor', 'tester', '--data', JSON.stringify([{
    item: '返回订单', result: 'pass', observed: '成功', evidence: '通过' }])]), /独立会话/u);
  const qa = (result) => recordDelivery(root, 'quality', 'qa', 'tester', [{ item: '返回订单', result, observed: '返回订单', evidence: '从查询入口回读' }]);
  qa('fail');
  assert.equal(next().action, 'repair');
  qa('pass');
  assert.ok(next().stage.reasons.includes('qa'));
  const pending = run('craft-delivery', ['status'], 3);
  assert.equal(pending.productReady, true);
  assert.equal(pending.ready, false);
  assert.equal(pending.pending, 'retro');
  assert.equal(pending.summary.status, '复盘');
  assert.equal(pending.decisions.design.length, 3);
  complete('retro', { lesson: '核对订单查询的缺省参数' });
  complete('learn');
  assert.equal(next().action, 'acceptance_gate');
  assert.equal(run('craft-delivery', ['status']).decisions.learn.length, 3);
  receipt('review', { verdict: 'LGTM', actor: 'another-reviewer' });
  assert.equal(run('craft-delivery', ['status'], 3).productReady, false);
  const draft = JSON.parse(fs.readFileSync(resolveRuntimeStatePath(root, 'ctx-drafts.jsonl'), 'utf8'));
  assert.equal(draft.taskId, 'quality');
  assert.equal(draft.source, 'retrospective');
  assert.match(draft.invalidation, /失效条件/u);
  const store = new CraftContextStore(root);
  const candidate = store.distill().candidates.find((c) => c.source === 'retrospective');
  assert.equal(candidate.trustState, 'candidate');
  assert.equal(candidate.actionTier, 'pending_review');
  assert.equal(candidate.evidenceRefs[0].kind, undefined);
  write('app.js', 'export const query = 43;');
  assert.equal(next().action, 'map');
  assert.equal(evaluateDeliveryEvidence(root).stage.stage, 'audit');
});

test('documents and unrelated tmp files are not hidden by internal handoff paths', (t) => {
  const { root, write, run, plan } = repo(t);
  assert.ok(!lifecyclePlan([], ['README.md']).some((r) => r.stage === 'design'));
  plan(['--files', 'README.md']);
  write('README.md', '更新项目使用说明');
  fs.mkdirSync(path.join(root, '.tmp/craft'), { recursive: true });
  write('.tmp/craft/handoff.md', 'internal');
  assert.deepEqual(computeTargetFingerprint(root).files, ['README.md']);
  assert.equal(evaluateDeliveryEvidence(root, { autoReviewMode: 'always' }).blockingCheck.name, 'review');
  const { stage } = run('craft-delivery', ['advance']);
  assert.equal(stage.stage, 'documentation');
  run('craft-delivery', ['stage', '--data', JSON.stringify({ stage: stage.stage, binding: stage.binding, result: 'pass', document: 'README.md', evidence: ['使用说明已更新', '对照帮助核验参数'] })]);
  assert.equal(run('craft-delivery', ['advance']).action, 'acceptance_gate');
  write('.tmp/other.js', 'visible');
  assert.equal(run('craft-delivery', ['advance']).action, 'revise_scope');
  assert.equal(readTaskState(root).task.thresholds.lineThreshold, 90);
});
test('missing acceptance, forced review and plan changes keep previous receipts out', (t) => {
  const { root, run, plan, write } = repo(t);
  run('classify', ['--gate', 'plan', '--mode', 'auto', '--files', 'README.md']);
  write('README.md', 'new documentation');
  assert.equal(evaluateDeliveryEvidence(root).blockingCheck.reason, 'missing_acceptance_items');
  plan(['--files', 'README.md', '--approve-plan']);
  const env = { ...process.env, SC_TASK_ID: 'quality', SC_AUTO_REVIEW: 'always' };
  const advance = () => JSON.parse(execFileSync(process.execPath, [path.join(import.meta.dirname, 'craft-delivery.mjs'),
    'advance', '--json'], { cwd: root, env, encoding: 'utf8' }));
  assert.equal(advance().action, 'review');
  recordTaskEvidence(root, 'review', { verdict: 'FINDINGS', status: 'fail', diffHash: computeTargetFingerprint(root).digest });
  assert.equal(advance().action, 'repair');
  assert.equal(plan(['--files', 'README.md', '--branch-threshold', '80'], 1).action, 'WAIT_PLAN');
  plan(['--files', 'README.md', '--branch-threshold', '80', '--approve-plan']);
  plan(['--files', 'README.md', '--branch-threshold', '100']);
  assert.equal(advance().action, 'review');
});

test('drive requires a file only after accepting an engineering plan', t => {
  const { plan, write, run } = repo(t);
  plan(['--coverage-risk', 'low', '--files', 'app.js']);
  const { revision } = run('craft-delivery', ['run']);
  const file = '.craft/planning.json';
  const input = { task: 'quality', revision, nodes: [] };
  const drive = (data, code) => {
    write(file, JSON.stringify(data));
    return run('craft-delivery', ['drive', '--file', file], code);
  };
  const goal = { ...input, kind: 'goal' };
  drive(goal, 2);
  assert.equal(run('craft-delivery', ['drive']).action, 'implement');
  drive({ ...input, sources: { context: goal } }, 2);
  assert.equal(run('craft-delivery', ['drive']).action, 'implement');
  assert.equal(drive(input, 0).action, 'implement');
  drive(goal, 2);
  run('craft-delivery', ['drive'], 2);
  assert.equal(drive(input, 0).action, 'implement');
});

test('an advisory goal result cannot stand in for an engineering plan', t => {
  const { root, plan, write, run } = repo(t);
  write('.gitignore', 'planning.json\n');
  plan();
  const { revision } = run('craft-delivery', ['run']);
  const input = { task: 'quality', revision, nodes: [] };
  write('planning.json', JSON.stringify(input));
  assert.deepEqual(runDelivery(root, 'quality', undefined, undefined, 'planning.json').planning.steps, []);
  const entry = { id: 'copies', entry: 'folder' };
  write('planning.json', JSON.stringify({ ...input, kind: 'goal', criteria: [{ ...entry, expected: 'two' }],
    observations: [{ ...entry, task: 'quality', revision, observed: 'two', source: 'listing' }] }));
  assert.throws(() => runDelivery(root, 'quality', undefined, undefined, 'planning.json'), /engineering plan/);
  run('craft-delivery', ['run', '--file', 'planning.json'], 2);

  const failure = { kind: 'goal', task: 'quality', revision, criteria: [{ ...entry, expected: 'two' }],
    observations: [{ ...entry, task: 'quality', revision, observed: 'one', source: 'listing' }] };
  const nodes = [{ id: 'sort', done: true, claims: [], needs: [], resources: [], roles: ['context'] }];
  write('planning.json', JSON.stringify({ ...input, nodes, sources: { context: failure } }));
  assert.throws(() => runDelivery(root, 'quality', undefined, undefined, 'planning.json'), /engineering plan/);
  for (const command of ['run', 'drive']) run('craft-delivery', [command, '--file', 'planning.json'], 2);
});

test('local experience is idempotent and corrections require a retrospective', (t) => {
  const { root, plan } = repo(t);
  const { planHash } = plan();
  const dir = getTaskDir(root, 'quality');
  fs.writeFileSync(path.join(dir, 'correction.json'), JSON.stringify({ plan: planHash }));
  recordTaskEvidence(root, 'verify', { recoveredFromFailure: true });
  const current = evaluateDeliveryEvidence(root);
  assert.deepEqual(current.stage.reasons, ['correction', 'recovery']);
  const task = current.taskState.task;
  const saved = { retro: { lesson: '复核订单缺失时的返回值' } };
  const next = { stage: 'learn', binding: 'current', criteria: ['范围', '复验', '失效'] };
  const inspection = { next, file: path.join(dir, 'stages.json'), saved };
  const input = { stage: 'learn', binding: 'current', result: 'pass', evidence: ['订单查询场景', '独立任务复验', '业务规则变化'] };
  const submit = (actor) => recordStage(root, task, inspection, input, actor, () => assert.ok(task.taskId));
  assert.throws(() => submit(''), /identity/);
  const actor = process.env.SC_SESSION_ID || 'author';
  const outside = path.join(root, 'stages.json');
  assert.throws(() => recordStage(root, task, { ...inspection, file: outside }, input, actor, () => {}), /unsafe path/u);
  assert.equal(fs.existsSync(outside), false);
  const original = process.env;
  try {
    for (const config of [{ CRAFT_CTX_READ_ONLY: '1' }, { CRAFT_CTX_PRIVATE_DIRS: root }, { CRAFT_CTX_AUTO_LEARN: 'off' }]) {
      process.env = { ...original, ...config };
      assert.deepEqual(submit(actor), { recorded: 'learn', result: 'pass', contextDraft: 'skipped' });
      assert.equal(fs.existsSync(resolveRuntimeStatePath(root, 'ctx-drafts.jsonl')), false, Object.keys(config)[0]);
    }
  } finally { process.env = original; }
  assert.equal(submit(actor).contextDraft, 'queued');
  assert.equal(submit(actor).contextDraft, 'duplicate');
  assert.equal(fs.existsSync(path.join(root, '.craft')), false);
  const file = resolveRuntimeStatePath(root, 'ctx-drafts.jsonl');
  const draft = fs.readFileSync(file, 'utf8');
  assert.equal(draft.trim().split('\n').length, 1);
  assert.equal(JSON.parse(draft).headline, saved.retro.lesson);
});

test('Context prefers new handoff and keeps corrections distinct from recovery', (t) => {
  const { root, write } = repo(t);
  const store = new CraftContextStore(root);
  fs.mkdirSync(store.runtimeTmpDir(), { recursive: true });
  write('.tmp/craft/super-code-handoff/handoff.md', '## Decisions\n- 使用当前订单查询规范\n');
  write('.scratch/super-code-handoff/handoff.md', '## Decisions\n- 旧规范不再作为候选\n');
  fs.writeFileSync(resolveRuntimeStatePath(root, 'ctx-drafts.jsonl'), [
    { source: 'user_correction', headline: '订单范围需要提前确认' },
    { headline: '缺少验证的记录只作草稿', strikes: 0 },
  ].map((r) => JSON.stringify(r)).join('\n'));
  const { candidates } = store.distill();
  fs.unlinkSync(path.join(root, '.tmp/craft/super-code-handoff/handoff.md'));
  assert.ok(!store.distill().candidates.some((c) => c.summary.includes('旧规范')));
  assert.equal(candidates.find((c) => c.source === 'user_correction').evidenceRefs[0].kind, 'user_confirmed');
  assert.equal(candidates.find((c) => c.source === 'verify_draft').trustState, 'draft');
  assert.deepEqual(candidates.filter((c) => c.source === 'handoff_decision').map((c) => c.summary), ['使用当前订单查询规范']);
  assert.equal(scanCodebase(root, { scope: ['.tmp'] }).filesScanned, 0);
  write('.tmp/other.js', 'export default 1');
  assert.equal(scanCodebase(root, { scope: ['.tmp'] }).filesScanned, 1);
});

test('verify forwards the active threshold pair and standalone defaults remain usable', (t) => {
  const { root, plan, write } = repo(t);
  write('app.js', 'new content\n');
  write('report.info', 'SF:app.js\nDA:1,1\nBRF:0\nend_of_record\n');
  const verify = () => runVerify({ root, taskId: 'quality', command: 'node --version', coverage: 'report.info' });
  assert.equal(verify().exitCode, 0);
  plan(['--line-threshold', '76', '--branch-threshold', '82']);
  assert.equal(verify().exitCode, 0);
  const receipt = JSON.parse(fs.readFileSync(resolveRuntimeStatePath(root, 'coverage-last.json'), 'utf8'));
  assert.deepEqual([receipt.lineThreshold, receipt.branchThreshold], [76, 82]);
});

test('ordinary plan schedules independent outcomes and refreshes affected work before integrated QA', (t) => {
  const { plan, run, write, root } = repo(t);
  plan(['--strict-lifecycle', '--files', 'app.js,test-query.js,README.md', '--acceptance', '返回订单,解释错误']);
  const next = () => run('craft-delivery', ['advance']);
  const submit = (row, extra = {}, code = 0) => run('craft-delivery', ['stage', '--data', JSON.stringify({
    stage: row.stage, binding: row.binding, result: 'pass', evidence: row.criteria.map((x) => `${x} 从查询入口核对订单与错误提示`), ...extra })], code);
  write('extra.js', 'outside');
  assert.equal(next().action, 'revise_scope');
  fs.unlinkSync(path.join(root, 'extra.js'));
  submit(next().stage);
  submit(next().stage);
  const proposal = next().stage;
  assert.equal(proposal.title, '实施计划');
  assert.equal(proposal.suggested.length, 2);
  submit(proposal, {}, 2);
  const outcomes = [
    { id: 'query', goal: '用户可查询订单', scenarios: ['返回订单'], files: ['app.js', 'test-query.js'], needs: [], check: '通过接口查询订单' },
    { id: 'help', goal: '展示查询错误原因', scenarios: ['解释错误'], files: ['README.md'], needs: ['query'], check: '核对文档错误案例' },
  ];
  submit(proposal, { outcomes });
  const first = next().stage;
  assert.equal(first.current.id, 'query');
  const guard = (name) => decideWriteGuard({ cwd: root,
    hook_event_name: 'PreToolUse',
    tool_name: 'Write',
    tool_input: { file_path: path.join(root, name) } }, { env: { SC_TASK_ID: 'quality' } });
  assert.equal(guard('README.md').hookSpecificOutput.permissionDecision, 'deny');
  assert.equal(guard('app.js').continue, true);
  assert.deepEqual(run('craft-delivery', ['status'], 3).progress.waiting, ['help']);
  submit(first, {}, 2);
  write('test-query.js', 'import assert from "node:assert"; import {query} from "./app.js"; assert.equal(query,42);');
  write('app.js', 'export const query = 42;');
  submit(first, {}, 2);
  submit(next().stage, { result: 'blocked', evidence: ['等待本地测试'] });
  assert.equal(next().stage.status, 'blocked');
  const verifyCurrent = () => runVerify({ root,
    taskId: 'quality',
    mode: 'test',
    antiGaming: true,
    command: 'node --test test-query.js' });
  const tests = ['test-query.js'];
  submit(next().stage, { tests }, 2);
  assert.equal(verifyCurrent().exitCode, 0);
  submit(next().stage, {}, 2);
  submit(next().stage, { tests: ['app.js'] }, 2);
  submit(next().stage, { tests });
  write('README.md', '说明查询错误原因');
  const transfer = ['--file', path.join(process.env.CRAFT_DATA_DIR, 'current.json')];
  run('craft-delivery', ['export', ...transfer]);
  const restored = run('craft-delivery', ['import', ...transfer]);
  assert.deepEqual(restored.resume.completed, ['query']);
  assert.equal(restored.reported.plan.items[1].goal, '展示查询错误原因');
  assert.equal(next().stage.current.id, 'help');
  assert.equal(guard('app.js').continue, true);
  submit(next().stage);
  assert.equal(next().action, 'map');
  assert.equal(evaluateDeliveryEvidence(root).ok, false);
  write('extra.js', 'new scope');
  assert.equal(next().action, 'revise_scope');
  fs.unlinkSync(path.join(root, 'extra.js'));
  const rows = ['返回订单', '解释错误'].map((item) => ({ item,
    files: ['app.js'],
    tests: ['test-query.js'],
    entry: '查询入口',
    expected: '订单结果' }));
  recordDelivery(root, 'quality', 'map', 'author', rows);
  assert.equal(next().action, 'map');
  assert.equal(run('craft-delivery', ['status'], 3).progress.completed.length, 2);
  write('app.js', 'export const query = Number(42);');
  assert.equal(run('craft-delivery', ['import', ...transfer]).resume, null);
  assert.equal(next().stage.current.id, 'query');
  submit(next().stage, { tests }, 2);
  assert.equal(verifyCurrent().exitCode, 0);
  submit(next().stage, { tests });
  assert.equal(next().stage.current.id, 'help');
});

test('planned behavior cannot close on documentation, tests alone or a syntax-only verification', (t) => {
  const { plan, run, write, root } = repo(t);
  plan(['--files', 'app.js,extra.js,README.md,test-query.js']);
  const advance = () => run('craft-delivery', ['drive']);
  for (const stage of ['requirements', 'design', 'outcomes']) {
    const { binding, criteria } = advance().stage;
    run('craft-delivery', ['stage', '--data', JSON.stringify({ stage,
      binding,
      result: 'pass',
      evidence: criteria.map((item) => item + ' 查询本人订单') })]);
  }
  const exportFile = ['--file', path.join(process.env.CRAFT_DATA_DIR, 'before.json')];
  run('craft-delivery', ['export', ...exportFile]);
  assert.equal(run('craft-delivery', ['import', ...exportFile]).resume.items.length, 1);
  assert.equal(advance().action, 'implement');
  write('README.md', '查询订单');
  assert.equal(advance().action, 'implement');
  const gate = () => run('classify', ['--gate', 'acceptance', '--mode', 'auto', '--verify-exit', '0'], 1);
  assert.equal(gate().action, 'BLOCKED');
  assert.equal(evaluateDeliveryEvidence(root).blockingCheck.reason, 'missing_implementation');
  write('test-query.js', 'import assert from "node:assert"; assert.equal(2 + 2, 4);');
  assert.equal(advance().action, 'implement');
  write('app.js', 'export const query = 42;');
  assert.deepEqual(advance().missing, ['extra.js']);
  write('extra.js', 'export const second = 32;');
  assert.equal(advance().action, 'map');
  recordDelivery(root, 'quality', 'map', 'author', [{ item: '返回订单',
    files: ['README.md'],
    tests: ['test-query.js'],
    entry: '查询订单',
    expected: '返回订单' }]);
  assert.equal(evaluateDeliveryEvidence(root).blockingCheck.reason, 'scenario_files_mismatch');
  const map = (files) => recordDelivery(root, 'quality', 'map', 'author', [{ item: '返回订单',
    files,
    tests: ['test-query.js'],
    entry: '查询订单',
    expected: '返回订单' }]);
  map(['app.js']);
  assert.equal(evaluateDeliveryEvidence(root).blockingCheck.reason, 'unmapped_implementation');
  write('test-query.js', 'import assert from "node:assert"; import {query} from "./app.js"; assert.equal(query, 42);');
  map(['app.js', 'extra.js']);
  assert.equal(runVerify({ root,
    taskId: 'quality',
    mode: 'test',
    antiGaming: true,
    command: 'node --test test-query.js' }).exitCode, 0);
  assert.equal(run('craft-delivery', ['advance']).reason, 'missing_test_or_execution_link');
});

test('distinguish configuration, test, documentation and implementation commitments', () => {
  assert.equal(localProof('.', {}, { files: ['app.js'] }, { files: ['app.js', 'settings.json'] }).reason,
    'missing_implementation');
  assert.deepEqual(targets('.', ['README.md', 'package.json', 'test-a.js']), ['package.json']);
  assert.deepEqual(targets('.', ['README.md', 'test-a.js']), ['test-a.js']);
  assert.deepEqual(targets('.', ['README.md']), ['README.md']);
  assert.deepEqual(targets('.', ['test-a.js', 'query.js', 'README.md']), ['query.js']);
});

test('policy drift invalidates the task, coverage and acceptance together',t=>{
  const {root,plan,write,run}=repo(t);
  fs.mkdirSync(path.join(root,'.super-code'));
  const policy=n=>write('.super-code/policy.json',JSON.stringify({coverage:{lineThreshold:n}}));
  policy(90);
  assert.equal(plan([]).thresholds.lineThreshold,90);
  write('app.js','changed\n');
  write('.craft/cov.info','SF:app.js\nDA:1,1\nBRF:0\nend_of_record\n');
  policy(92);
  assert.equal(readTaskState(root).effectiveApproved,false);
  assert.equal(evaluateDeliveryEvidence(root).checks.coverage.reason,'configuration_changed');
  assert.equal(run('classify',['--mode','auto','--gate','acceptance','--verify-exit','0'],1).action,'BLOCKED');
  const result=spawnSync(process.execPath,[path.join(import.meta.dirname,'craft-coverage.mjs'),'--task-id','quality',
    '--coverage','.craft/cov.info'],{cwd:root,encoding:'utf8'});
  assert.equal(result.status,2);
  assert.match(result.stdout+result.stderr,/Configuration changed/);
});

import { projectPolicy } from './lib/project-policy.mjs';
import { substantive } from './lib/document-impact.mjs';

test('each configured authority needs a substantive update', t=>{
  const {root,write}=repo(t);
  const scan=(cwd=root)=>JSON.parse(spawnSync(process.execPath,[path.join(import.meta.dirname,'docs-drift.mjs'),'--json'],{cwd,encoding:'utf8'}).stdout);
  const offline=fs.mkdtempSync(path.join(os.tmpdir(),'offline-'));
  t.after(()=>fs.rmSync(offline,{recursive:true,force:true}));
  assert.equal(scan(offline).maintenance,'unknown');
  for(const dir of ['.super-code','guide','schema']) fs.mkdirSync(path.join(root,dir));
  write('.super-code/policy.json',JSON.stringify({docs:{domain:'guide',contracts:'schema'}}));
  const documents=['guide/rule.md','schema/api.md'];
  write(documents[0],'Rule text\nUpdated: yesterday');
  write('README.md','[rule](rules.ts) [top](#top)');
  write('rules.ts','old');
  const git=(...args)=>execFileSync('git',args,{cwd:root});
  git('add','.');
  git('-c', 'user.name=test', '-c', 'user.email=fixture', 'commit', '-qm', 'base');
  assert.equal(scan().maintenance,'no-code-change');
  write('other.ts','other');
  assert.equal(scan().maintenance,'unknown');
  write('rules.ts','new');
  write('rpc.proto','message');
  write(documents[0],'Rule text\nUpdated: today');
  assert.equal(substantive(root,documents[0]),false);
  assert.ok(scan().findings.some(f=>f.kind==='source-changed'));
  write('README.md','[bad](missing)');
  assert.ok(scan().summary.errors>=2);
  write('README.md','[new](rules.ts)');
  write(documents[1],'RPC spec');
  assert.deepEqual(scan().findings.find(f=>f.kind==='missing-document-update').missing,['domain']);
  write(documents[0],'Rule revised');
  const report=scan();
  assert.equal(report.maintenance,'updated-needs-review');
  const task={scopeFiles:documents,configuration:projectPolicy(root)};
  const next={stage:'documentation',binding:'current',criteria:['impact'],documents,impact:report.impact,requiresDocument:true};
  const dir = getTaskDir(root, 'quality');
  fs.mkdirSync(dir, { recursive: true });
  const inspection = { next, saved: {}, file: path.join(dir, 'stages.json') };
  const record=(document,result='pass')=>recordStage(root,task,inspection,
    {...next,document,result,evidence:['verified both sources']},process.env.SC_SESSION_ID || 'writer',()=>{});
  assert.throws(()=>record([]));
  assert.throws(()=>record(documents[0]),/Missing affected/);
  record(documents);
  record(undefined,'blocked');
  record(undefined,'fail');
  next.requiresDocument=false;
  record();
  delete task.configuration;
  assert.throws(()=>record(documents[1]),/does not match/);
  write(documents[1],'x');
  assert.equal(substantive(root,documents[1]),false);
});

test('a branch change prevents carrying over task overrides',t=>{
  const {root,plan}=repo(t);
  plan(['--line-threshold','85']);
  execFileSync('git',['checkout','-qb','other'],{cwd:root});
  assert.equal(plan().configuration.thresholds.lineThreshold,90);
  writeTaskState(root,{taskId:'quality',planSummary:'refreshed'});
  assert.equal(readTaskState(root).task.configuration.thresholds.lineThreshold,90);
});
