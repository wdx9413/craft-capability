import test from 'node:test';
import assert from 'node:assert/strict';
import { assess, organize, schedule, suggest, testSnapshot } from './lib/delivery-plan.mjs';

const task = { acceptanceItems: ['read', 'write'], scopeFiles: ['x', 'y', 'z'] };
const a = { id: 'a', goal: 'read value', scenarios: ['read'], files: ['x'], needs: [], check: 'query result' };
const b = { ...a, id: 'b', files: ['y'], scenarios: ['write'] };
const c = { ...b, id: 'c', files: ['z'], needs: ['a'] };

test('reject invalid plans before persistence', () => {
  for (const bad of [null, [], [a, a], [null], [{ ...a, id: 1 }], [{ ...b, id: '1' }],
    [{ ...a, goal: 2 }], [{ ...a, goal: ' ' }], [{ ...a, check: 'a'.repeat(501) }],
    [{ ...a, check: 'secret=hidden' }], [{ ...a, needs: ['b', 'b'] }], [{ ...a, files: ['other'] }],
    [{ ...a, files: [] }], [{ ...a, scenarios: ['unknown'] }], [{ ...a, scenarios: [] }],
    [a], [a, b], [a, b, { ...c, needs: ['other'] }], [{ ...a, needs: ['c'] }, b, c],
    Array(65).fill(a)]) {
    assert.throws(() => organize(task, bad), /交付|文件|场景|依赖|标识/);
  }
  assert.deepEqual(organize(task, suggest(task)), suggest(task));
  assert.deepEqual(organize(task, [c, b, a]), [b, a, c]);
});

test('independent work survives changes, overlapping writers serialize and downstream receipts expire', () => {
  const other = { ...b, id: 'other' };
  const plan = organize(task, [a, b, other, c]);
  const saved = {};
  const step = () => schedule(import.meta.dirname, plan, saved, 'binding', ['x', 'y', 'z']);
  const pass = () => {
    const { next } = step();
    saved[`deliver-${next.current.id}`] = { binding: next.binding, result: 'pass' };
  };
  assert.deepEqual(step().progress.parallel, ['b']);
  assert.deepEqual(step().progress.waiting, ['other', 'c']);
  pass();
  assert.deepEqual(step().progress.parallel, ['c']);
  pass();
  pass();
  pass();
  assert.equal(step().next, undefined);
  delete saved['deliver-a'];
  assert.deepEqual(step().progress.completed, ['b', 'other']);
  assert.deepEqual(step().progress.waiting, ['c']);
  assert.throws(() => schedule(import.meta.dirname, [{ ...a, files: ['lib'] }], {}, 'key', []), /普通文件/);
});

test('blocked work yields to an independent item without unlocking its dependents', () => {
  const plan = organize(task, [a, b, c]);
  const saved = {};
  const step = () => schedule(import.meta.dirname, plan, saved, 'binding', []);
  saved['deliver-a'] = { binding: step().next.binding, result: 'blocked' };
  assert.equal(step().next.current.id, 'b');
  assert.deepEqual(step().progress.waiting, ['a', 'c']);
  saved['deliver-b'] = { binding: step().next.binding, result: 'blocked' };
  assert.equal(step().next.status, 'blocked');
  assert.deepEqual(step().progress.waiting, ['b', 'c']);
});

test('suggest separates results without inventing ownership or dependencies', () => {
  const one = suggest({ ...task, acceptanceItems: ['read'] });
  assert.equal(one[0].id, 'main');
  const plan = suggest(task);
  assert.deepEqual(plan.map((item) => item.goal), task.acceptanceItems);
  assert.deepEqual(plan.map((item) => item.needs), [[], []]);
  assert.equal(plan[0].files.length, 3);
  const split = suggest({ acceptanceItems: ['读取 read.js', '写入 write.js'], scopeFiles: ['read.js', 'write.js'] });
  assert.deepEqual(split.map((item) => item.files), [['read.js'], ['write.js']]);
  assert.deepEqual(assess(split), []);
  assert.match(assess(plan).join(), /串行/);
  const large = suggest({ ...task,
    acceptanceItems: Array.from({ length: 65 }, (_, i) => String(i)) });
  assert.equal(large[0].scenarios.length, 65);
  assert.match(assess(large).join(), /独立/);
});

test('quality feedback catches duplicated work and redundant dependency edges', () => {
  const same = { ...a, id: 'duplicate' };
  const issues = assess([a, same, { ...b, needs: ['a'] }, { ...c, needs: ['b', 'a'] }]);
  assert.match(issues.join(), /合并/);
  assert.match(issues.join(), /间接/);
  assert.match(assess([{ ...a, scenarios: task.acceptanceItems }]).join(), /独立/);
  assert.ok(assess([{ ...a, goal: 'TODO' }]).length);
});

test('bounded suggestions keep all approved files and scenarios', () => {
  const partial = suggest({ ...task, acceptanceItems: ['x y z', 'read'] });
  assert.deepEqual(partial[1].files, task.scopeFiles);
  const many = suggest({ ...task, acceptanceItems: Array.from({ length: 60 }, (_, i) => 'a'.repeat(350) + i) });
  assert.equal(many[0].scenarios.length, 60);
});

test('local evidence is bound to existing content and file removal', () => {
  const plan = [{ ...a, files: ['test-delivery-plan.mjs'] }];
  const present = schedule(import.meta.dirname, plan, {}, 'binding', []);
  const removed = schedule(import.meta.dirname, [{ ...a, files: ['absent'] }], {}, 'binding', []);
  assert.notEqual(present.next.binding, removed.next.binding);
});

test('referenced test evidence must match before unlocking dependent work', () => {
  const root = import.meta.dirname;
  const plan = [a, c];
  const saved = {};
  const step = () => schedule(root, plan, saved, 'stable', []);
  const tests = ['test-delivery-plan.mjs'];
  const receipt = { binding: step().next.binding, tests, testSnapshot: testSnapshot(root, tests), result: 'pass' };
  saved['deliver-a'] = receipt;
  assert.equal(step().next.current.id, 'c');
  receipt.testSnapshot = testSnapshot(root, ['removed-test.js']);
  assert.equal(step().next.current.id, 'a');
  assert.equal(step().next.status, 'unverified');
  assert.deepEqual(step().progress.waiting, ['c']);
});

test('new concepts and rerouting require a reuse and original entry check', () => {
  assert.match(assess([{...a,goal:'新增规则库入口'}]).join(), /复用/);
  assert.match(assess([{...a,goal:'跳转至后台'}]).join(), /原入口/);
});
