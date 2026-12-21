import test from 'node:test';
import assert from 'node:assert/strict';
import { organize, schedule, suggest } from './lib/delivery-plan.mjs';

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
