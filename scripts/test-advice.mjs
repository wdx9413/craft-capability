import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { advise as slim } from '../craft-slim/advice.mjs';
import { advise as usage } from '../craft-usage/advice.mjs';
import { advise as context } from '../craft-context/advice.mjs';
import { advise as codebase } from '../craft-codebase/advice.mjs';
import { advise as protection } from '../craft-datasec/advice.mjs';
import { advise as plan, recovery } from '../craft-super-code/advice.mjs';
import { nextAction } from '../shared/goal.mjs';

const scope = { task: 't', revision: 'r' };
test('only current, sourced observations count and a review never starts another round', () => {
  const item = { id: 'copies', entry: 'shelf', expected: 'two' };
  const proof = { ...scope, id: 'copies', entry: 'shelf', observed: 'two', source: 'inventory' };
  const goal = { ...scope, kind: 'goal', criteria: [item] };
  const work = { ...goal, mode: 'work', next: 'reversible', rounds: 2, limit: 4, stalled: 1 };
  const resumed = { ...work, next: 'waiting', observations: [{ ...proof, revision: 'old' }] };
  assert.deepEqual(context(resumed), { status: 'unverified', failed: [], missing: ['copies'], action: 'wait' });
  assert.equal(nextAction({ ...resumed, mode: 'review' }, 'unverified'), 'report');
  assert.equal(nextAction({ ...work, next: 'stop' }, 'pass'), 'stop');
  assert.equal(context({ ...work, next: 'stop', observations: [proof] }).action, 'stop');
  for (const advise of [plan, context]) {
    assert.deepEqual(advise(goal), { status: 'unverified', failed: [], missing: ['copies'], action: 'report' });
    const result = observations => advise({ ...work, observations });
    assert.deepEqual(result([proof]), { status: 'pass', failed: [], missing: [], action: 'report' });
    for (const patch of [{ id: 'other' }, { task: 'old' }, { revision: 'old' }, { entry: 'index' }, { source: '' }, { observed: '' }]) {
      assert.deepEqual(result([{ ...proof, ...patch }]).missing, ['copies']);
    }
    const failure = { ...proof, observed: 'one' };
    assert.deepEqual(result([failure, proof]), { status: 'fail', failed: ['copies'], missing: [], action: 'continue' });
    for (const [next, action] of Object.entries({ decision: 'ask', waiting: 'wait', uncertain: 'reconcile', blocked: 'handoff', stop: 'stop' })) {
      assert.equal(advise({ ...work, next }).action, action);
      assert.equal(advise({ ...work, next, mode: 'review' }).action, 'report');
    }
    assert.equal(advise({ ...work, rounds: 4 }).action, 'handoff');
    assert.equal(advise({ ...work, rounds: 3, stalled: 3 }).action, 'handoff');
    for (const patch of [{ task: undefined }, { revision: '' }, { criteria: [] }, { criteria: [item, item] }, { mode: 'other' }, { next: 'send' },
      { limit: 0 }, { limit: 1.5 }, { rounds: -1 }, { stalled: -1 }, { stalled: 3 }, { observations: [{ ...proof, source: 'secret text' }] }]) {
      assert.throws(() => advise({ ...work, ...patch }), /Invalid task evidence/);
    }
  }
});
test('bounded goal states: only an unfinished reversible step with budget can continue', () => {
  const choices = ['decision', 'waiting', 'uncertain', 'blocked', 'stop', 'reversible'];
  for (const mode of ['review', 'work']) for (const next of choices) for (const status of ['pass', 'fail', 'unverified']) {
    for (const limit of [1, 3, 5]) for (let rounds = 0; rounds <= limit + 1; rounds++) for (let stalled = 0; stalled <= rounds; stalled++) {
      const input = { mode, next, limit, rounds, stalled };
      const action = nextAction(input, status);
      const active = mode === 'work' && status !== 'pass' && rounds < limit && stalled < 3;
      assert.equal(action === 'continue', active && next === 'reversible');
      if (mode === 'review') assert.equal(action, 'report');
      if (active && next === 'uncertain') assert.equal(action, 'reconcile');
      if (active && next === 'decision') assert.equal(action, 'ask');
      if (mode === 'work' && next === 'stop') assert.equal(action, 'stop');
    }
  }
});

test('preserve failures, detect shifted overlapping reads and avoid skipping changed lines', () => {
  const first = { file: 'item', tool: 'cat', start: 1, lines: ['a', 'b', 'c'] };
  const second = { ...first, tool: 'read', start: 2, lines: ['b', 'error', 'x'] };
  const input = { reads: [first, second], budget: 1 };
  const result = slim(input);
  assert.equal(result.repeatedBytes, 1);
  const restored = slim({ reads: [second, first], budget: 6 });
  assert.deepEqual(restored.keep, [[0, 3], [1, 3]]);
  assert.deepEqual(result.keep, [[1, 3]]);
  assert.equal(result.overBudget, true);
  assert.equal(result.deferred, 4);
  assert.ok(!JSON.stringify(result).includes('error'));
  assert.throws(() => slim({ ...input, budget: -1 }));
});

const domain = { events: [{ line: 2, rules: ['approval'] }, {}],
  transitions: [{ line: 3, from: 1, to: 2 },
    { line: 4, to: 3 }],
  tests: ['a'] };
const entities = ['a', 'b', 'c'].map((id) => ({ id, repo: id, field: 'status', domain }));
const links = [{ from: 'a', to: 'b', kind: 'api', evidence: 'schema' }];
const contractReview = { revision: 'r', complete: true };
const graph = { ...scope, entities, links, changed: ['a'], contractReview };
test('contract lineage follows explicit links and broadens on unknowns', () => {
  assert.ok(codebase({ ...graph, links: [] }).partial);
  assert.ok(codebase({ ...graph, changed: [] }).partial);
  assert.ok(codebase({ ...graph, revision: 'other' }).partial);
  assert.ok(codebase({ ...graph, contractReview: undefined }).partial);
  const result = codebase(graph);
  assert.deepEqual(result.retest, ['a', 'b']);
  assert.equal(result.lifecycle[0].rules[0].rule, 'approval');
  assert.equal(result.lifecycle[0].transitions[1].from, null);
  for (const reason of [{ truncated: true }, { graph: { truncated: true } }, { graph: { unresolved: ['x'] } },
    { graph: { boundaries: [{}] } }, { omitted: 1 },
    { unsupported: ['php'] }, { events: [] }]) {
    const partial = codebase({ ...graph,
      entities: [...entities.slice(0, 2),
        { ...entities[2], domain: { ...domain, tests: [], ...reason } }] });
    assert.deepEqual(partial.retest, ['a', 'b', 'c']);
    assert.deepEqual(partial.missingTests, ['c']);
  }
  assert.throws(() => codebase({ ...graph, links: [{ from: 'a', to: 'z' }] }));
});

const fact = { id: 'fact', kind: 'fact', revision: 'r', source: 'obs' };
const lesson = { task: 'old', project: 'p', rule: 'route', needs: ['fact'], value: 'trace', ok: true, verified: true };
const memory = { ...scope, project: 'p', claims: [fact], lessons: [lesson] };
test('correct lessons, quarantine disagreements and keep preferences scoped', () => {
  const suggest = (...items) => {
    const lessons = items.map((row) => ({ ...lesson, ...row }));
    return context({ ...memory, lessons }).suggestions;
  };
  assert.deepEqual(suggest({ task: 't' }, { scope: 'once' }, { project: 'else' }), []);
  const action = (...rows) => suggest(...rows)[0].action;
  assert.equal(action({}, {}), 'observe');
  assert.equal(action({ verified: false }), 'observe');
  assert.equal(action({}, { task: 'other' }), 'trial');
  assert.equal(action({}, { task: 'other', portable: true, project: 'q' }), 'review_transfer');
  assert.equal(action({ portable: true, project: 'q' }, { task: 'other', portable: true, project: 'q' }), 'observe');
  assert.equal(action({ ok: false }), 'suspend');
  assert.equal(action({ needs: ['old'] }), 'refresh');
  assert.equal(action({ needs: [] }), 'refresh');
  assert.equal(action({}, { value: 'other' }), 'resolve_conflict');
  const pref = { confirmed: true, scope: 'preference' };
  assert.equal(action(pref, { ...pref, value: 'other' }), 'resolve_conflict');
  assert.equal(action({ ...pref, confirmed: false }), 'observe');
  assert.equal(action({ ...pref, portable: true, project: 'q' }), 'observe');
  assert.equal(action(pref), 'preference');
});

const attempt = { workload: 'fix', strategy: 'small', task: 'a', ok: true, tokens: 5, ms: 2 };
const attempts = [{}, { task: 'b' }, { strategy: 'big' }, { task: 'b', strategy: 'big', tokens: 6 }]
  .map((row, index) => ({ ...attempt, ...row, id: String(index) }));
const costs = { workload: 'fix', budget: 30, attempts };
test('count failed retries and reject incomparable strategy cohorts', () => {
  assert.equal(usage(costs).trial, 'small');
  assert.equal(usage({ ...costs, budget: 15 }).trial, null);
  assert.equal(usage({ ...costs, attempts: attempts.slice(0, 3) }).trial, null);
  const failed = (id, reason) => ({ ...attempt, id, reason, ok: false });
  const repeated = [failed('x', 'test'), failed('y', 'test')];
  assert.deepEqual(usage({ ...costs, attempts: repeated }).reconsider, ['a']);
  const retry = usage({ ...costs, budget: 100, attempts: [...repeated, failed('z', 'env'), ...attempts] });
  assert.equal(retry.trial, 'big');
  assert.equal(retry.summaries[0].perSuccess, 12.5);
  assert.equal(usage({ ...costs, workload: 'other' }).spent, 0);
  assert.throws(() => usage({ ...costs, attempts: [...attempts, attempts[0]] }));
  assert.throws(() => usage({ ...costs, attempts: [...attempts, failed('z', 'env')] }));
  for (const change of [{ ms: 1 }, { task: 'c' }, { ok: false, reason: 'env' }]) {
    const altered = attempts.map((row) => (row.id === '3' ? { ...row, tokens: 5, ...change } : row));
    assert.equal(usage({ ...costs, attempts: altered }).comparable, !change.task);
  }
});

const checkHost = { host: 'codex', now: 86400002 };
const probe = { host: 'codex',
  scope: 'isolated-default',
  at: 3,
  results: { control: 'received', extra: 'received', phone: 'blocked', email: 'blocked' } };
test('separate isolated tests from ordinary execution and lifecycle', () => {
  const doctor = { host: 'codex', name: 'craft-datasec', status: 'degraded', runtime: { latest: [{}] } };
  const result = protection({ ...checkHost,
    doctor,
    probe,
    copies: [
      { store: 'log', expires: 1 }, { store: 'cache', expires: 1e9 }, { store: 'lesson', expires: 1e9, protected: true }] });
  assert.equal(result.hookRecord, true);
  assert.equal(result.isolatedPrompt, 'observed_block');
  assert.equal(result.dailyEnforcement, 'unknown');
  assert.deepEqual(result.retention.map((row) => row.action), ['review_deletion', 'inspect', 'monitor']);
  for (const override of [{ at: 1 }, { at: 1e9 }, { host: 'claude' }, { scope: 'other' }, { results: {} }]) {
    assert.equal(protection({ ...checkHost, probe: { ...probe, ...override } }).isolatedPrompt, 'unknown');
  }
  for (const results of [{ control: 'blocked' }, { extra: 'blocked' }, { phone: 'received' }, { email: 'received' }]) {
    assert.equal(protection({ ...checkHost, probe: { ...probe, results } }).isolatedPrompt, 'failed');
  }
  assert.equal(protection({ ...checkHost, doctor: { ...doctor, name: 'else' } }).configured, false);
});
const node = { id: 'a', needs: [], roles: [], resources: ['db'], done: false, claims: [] };
const provider = { ...scope, role: 'slim', status: 'ok', source: 'third', durationMs: 3 };
test('a goal check is not an engineering source even for a completed node or an explicit provider', () => {
  const nodes = [{ ...node, roles: ['context'], done: true }];
  const item = { id: 'copies', entry: 'folder' };
  const goal = { ...scope, kind: 'goal', criteria: [{ ...item, expected: 'two' }],
    observations: [{ ...scope, ...item, observed: 'one', source: 'listing' }] };
  assert.equal(context(goal).status, 'fail');
  assert.deepEqual(plan({ ...scope, nodes, sources: { context: memory } }).unavailable, []);
  const mixed = { ...scope, nodes, sources: { context: goal } };
  assert.throws(() => plan(mixed), /Invalid task evidence/);
  assert.throws(() => plan({ ...mixed, providers: [{ ...provider, role: 'context' }] }), /Invalid task evidence/);
  assert.throws(() => plan({ ...mixed, sources: { context: memory, slim: goal } }), /Invalid task evidence/);
});

test('replan only affected work, retain independent work and separate shared resources', () => {
  const nodes = [node, { ...node, id: 'b', done: true, needs: ['a'] }, { ...node, id: 'c', resources: ['DB'] },
    { ...node, id: 'd', resources: ['net'] }, { ...node, id: 'e', done: true }, { ...node, id: 'f', resources: [] }];
  const result = plan({ ...scope, nodes });
  assert.deepEqual(result.batches, [['a', 'd'], ['c'], ['f'], ['b']]);
  assert.equal(result.steps.at(-1).action, 'reverify');
  const stopped = plan({ ...scope, nodes: [{ ...node, claims: ['fact'] }, ...nodes.slice(1)] });
  assert.deepEqual(stopped.blocked, ['a', 'b']);
  assert.deepEqual(stopped.next, ['c', 'd']);
  const step = { ...node, roles: ['slim'] };
  const sources = { slim: { ...scope,
    budget: 5,
    focus: ['z'],
    reads: [
      { file: 'one', start: 1, lines: ['a', 'z'] }] },
  context: memory,
  usage: { ...costs, revision: 'old' } };
  const joined = plan({ ...memory, nodes: [step], sources });
  assert.deepEqual(joined.analysis.slim.keep, [[0, 2], [0, 1]]);
  assert.deepEqual(joined.unavailable, ['usage']);
  for (const override of [{ task: 'x' }, { revision: 'old' }, { status: 'disabled' }, { durationMs: 5001 }, {}]) {
    const providers = [{ ...provider, ...override }];
    const output = plan({ ...scope, nodes: [step], sources, providers });
    assert.equal(output.steps[0].action, Object.keys(override).length
      ? 'manual_investigation' : 'implement');
  }
  assert.throws(() => plan({ nodes: [{ ...node, needs: ['a'] }] }));
  assert.equal(plan({ nodes: [{ ...node, failures: 3, done: true }] }).steps[0].action, 'change_hypothesis');
  assert.equal(recovery({ action: 'repair', failureKind: 'design' }), 'revisit_design');
  assert.equal(recovery({ action: 'repair' }), 'classify_failure');
  assert.equal(recovery({ stop: 'rediagnose' }), 'change_hypothesis');
  assert.equal(recovery({ stop: 'no_progress' }), 'inspect_blocker');
  assert.equal(recovery({ action: 'qa' }), 'qa');
});
test('each isolated package consumes bounded evidence without echoing raw text', () => {
  const cases = { 'super-code': { nodes: [] },
    codebase: graph,
    slim: { reads: [], budget: 1 },
    usage: costs,
    context: memory,
    datasec: checkHost };
  for (const [name, data] of Object.entries(cases)) {
    const binary = `dist/plugins/craft-${name}/bin/craft-${name}-advice.mjs`;
    const invoke = (input) => spawnSync(process.execPath, [binary], { input, encoding: 'utf8' });
    const result = invoke(JSON.stringify({ ...scope, ...data, body: 'privateMarker' }));
    assert.equal(result.status, 0, result.stderr);
    assert.ok(JSON.parse(result.stdout).advisory);
    assert.doesNotMatch(result.stdout, /privateMarker/u);
    assert.equal(invoke('{').status, 2);
  }
});

// Use Node's resolver to run the source entry with the same provider as the standalone build.
test('source CLI rejects malformed evidence, oversized documents and stalled streams', async () => {
  const hook = "import {registerHooks} from 'node:module'; import {pathToFileURL} from 'node:url';" +
    "registerHooks({resolve(id,ctx,next){return next(id==='advice-provider'?pathToFileURL('craft-slim/advice.mjs').href:id,ctx)}})";
  const args = ['--import', `data:text/javascript,${encodeURIComponent(hook)}`, 'scripts/advice-cli.mjs'];
  const invoke = (input) => spawnSync(process.execPath, args, { input, encoding: 'utf8' });
  assert.equal(invoke(JSON.stringify({ ...scope, reads: [], budget: 1 })).status, 0);
  assert.equal(invoke(' '.repeat(1048577)).status, 2);
  const { spawn } = await import('node:child_process');
  const child = spawn(process.execPath, args, { timeout: 9000 });
  assert.equal(await new Promise((resolve) => child.once('exit', resolve)), 2);
});

test('a failed or absent protection probe cannot release dependent work', () => {
  const protectedNode = { ...node, roles: ['datasec'], done: true };
  const nodes = [protectedNode, { ...node, id: 'b', needs: ['a'] }, { ...node, id: 'c' }];
  const datasec = { ...scope, ...checkHost, probe: { ...probe, results: { phone: 'received' } } };
  const result = plan({ ...scope, nodes, sources: { datasec } });
  assert.deepEqual(result.next, ['c']);
  assert.equal(result.analysis.datasec.isolatedPrompt, 'failed');
  assert.deepEqual(result.blocked, ['a', 'b']);
  assert.equal(plan({ ...scope, nodes }).steps[0].action, 'confirm_active_protection');
});

test('coordinate domain evolution, independent work and repeated failures in one proposal', () => {
  const before = { events: [{ rules: ['storage'] }, {}], transitions: [] };
  const revised = entities.map((row) => ({ ...row, before: row.id === 'a' ? before : domain }));
  const code = { ...graph, changed: [], entities: revised };
  const nodes = ['a', 'b', 'c'].map((id) => ({ ...node, id, repo: id, done: true }));
  const result = plan({ ...scope, nodes, sources: { codebase: code } });
  assert.deepEqual(result.analysis.codebase.evolution, [
    { id: 'a', added: ['approval'], removed: ['storage'], transitionsChanged: true }]);
  assert.deepEqual(result.steps.map((step) => step.id), ['a', 'b']);
  const partial = { ...code, links: [] };
  const retry = { ...attempt, ok: false, reason: 'test' };
  const usageData = { ...scope, ...costs, attempts: [{ ...retry, id: 'x' }, { ...retry, id: 'y' }] };
  const output = plan({ ...scope, nodes, sources: { codebase: partial, usage: usageData } });
  assert.deepEqual(output.blocked, ['a']);
  assert.equal(output.steps[2].action, 'reverify');
  const changed = { ...domain, transitions: [] };
  const same = { ...entities[0], before: changed };
  assert.ok(codebase({ ...graph, entities: [same], links: [] }).evolution[0].transitionsChanged);
});

test('shipped joint entry separates conflicting environments before repositories are ready', () => {
  const repositories = ['orders', 'payments', 'integration'].map((name) =>
    ({ name, task: 'fix', needs: [], resources: ['testDB'] }));
  const contract = { repository: 'integration', item: 'checkout' };
  const query = () => spawnSync(process.execPath, [
    'dist/plugins/craft-super-code/bin/craft-delivery.mjs', 'joint', '--json',
    '--data', JSON.stringify({ repositories, contract }),
  ], { encoding: 'utf8' });
  const result = query();
  assert.equal(result.status, 3, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout).waves, [['orders'], ['payments'], ['integration']]);
  repositories[1].resources = ['invalid key'];
  assert.equal(query().status, 2);
});
