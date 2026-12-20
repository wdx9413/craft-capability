import test from 'node:test';
import assert from 'node:assert/strict';
import { advise } from '../../craft-slim/advice.mjs';
import { allocate } from '../../craft-slim/allocation.mjs';
import { advise as plan } from '../advice.mjs';

test('preserve failures, retire superseded decisions and verify anchors against fresh reads', () => {
  const scope = { task: 'demo', revision: 'now' };
  const anchor = (line, text) => ({ file: 'notes', line, text });
  const slim = { ...scope,
    budget: 0,
    anchors: [anchor(4, 'custom'), anchor(2, 'old'), anchor(8, 'absent')],
    reads: [{ file: 'notes', start: 1, lines: ['error', 'Decision: old', '约束：local'] },
      { file: 'notes', start: 1, lines: ['ok', '结论：latest', '约束：local', 'custom'] }],
  };
  const result = plan({ ...scope, nodes: [], sources: { slim } }).analysis.slim;
  assert.deepEqual(result.changed, [1]);
  assert.deepEqual(result.missing, [2]);
  assert.deepEqual(result.restore, [[1, 4]]);
  assert.deepEqual(result.keep, result.critical);
  assert.deepEqual(result.keep, [[0, 1], [1, 2], [0, 3], [1, 4]]);
  assert.equal(result.overBudget, true);
  assert.doesNotMatch(JSON.stringify(result), /custom|notes|local|absent|latest/u);
  assert.throws(() => advise({ ...slim, anchors: [anchor(1, 1)] }));
  assert.throws(() => advise({ ...slim, anchors: [anchor(0, 'x')] }));
  assert.throws(() => advise({ ...slim, anchors: [anchor(1, 'x'), anchor(1, 'x')] }));
  const changed = advise({ reads: slim.reads, budget: 0, anchors: [anchor(1, 'error')] });
  assert.deepEqual(changed.changed, [0]);
  assert.ok(changed.keep.some(([read, line]) => read === 1 && line === 1));
  const ordinary = advise({ reads: [{ file: 'a', start: 1, lines: ['x', 'y'] }], budget: 1 });
  assert.deepEqual(ordinary.keep, [[0, 1]]);
  assert.deepEqual(ordinary.critical, []);
});

test('budget pressure reserves more for verification and repeated expansions favor sources', () => {
  const budget = { limit: 100, used: 80, warning: true };
  const normal = allocate({}, budget);
  assert.equal(normal.tests, 8);
  assert.equal(normal.sources, 4);
  const expensive = allocate({ expansions: 2, expandedChars: 50, savedChars: 10 }, budget);
  assert.equal(expensive.sources, 10);
  assert.equal(expensive.reserve, 2);
  assert.equal(expensive.sources + expensive.tests + expensive.reserve, 20);
  assert.equal(allocate({}, { limit: 10, used: 12 }).total, 0);
  assert.equal(allocate({ expansions: 2 }, { limit: 100, used: 0 }).sources, 50);
  assert.equal(allocate({}, { limit: 100, used: 0 }).sources, 30);
  assert.equal(allocate({ expansions: 2, expandedChars: 500, savedChars: 100 },
    { limit: 100, used: 0 }).sources, 60);
});
