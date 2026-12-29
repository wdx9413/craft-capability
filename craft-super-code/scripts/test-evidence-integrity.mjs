import test from 'node:test';
import assert from 'node:assert/strict';
import { linksImplementation, validateObservations } from './lib/evidence-integrity.mjs';

test('a green sibling does not prove the implementation named by another scenario', () => {
  const a = 'test-read.js';
  const b = 'test-write.js';
  const execution = [{ workers: [{ test: a, files: ['read.js'] }, { test: b, files: ['write.js'] }],
    unassigned: ['cli.js'],
    truncated: false }];
  const proof = { nodeExecution: execution, testCommands: ['node --test test-read.js test-write.js'] };
  assert.ok(linksImplementation(['read.js'], [a], proof));
  assert.ok(!linksImplementation(['read.js'], [b], proof));
  assert.ok(!linksImplementation(['read.js', 'write.js'], [a], proof));
  assert.ok(linksImplementation(['read.js', 'write.js'], [a, b], proof));
  assert.ok(!linksImplementation(['cli.js'], [a], proof));
  assert.ok(linksImplementation(['cli.js'], [a, b], proof));
  assert.ok(linksImplementation(['README.md'], [a], proof));
  assert.ok(linksImplementation(['src.py'], ['test_app.py'], { testCommands: ['pytest test_app.py'] }));
  assert.ok(!linksImplementation(['app.js'], [a], { testCommands: ['node --test test-read.js'] }));
  assert.ok(linksImplementation(['write.js'], [b], { testCommands: ['node --test ./test-read.js', 'vitest test-write.js'] }));
  execution[0].truncated = true;
  assert.ok(!linksImplementation(['read.js'], [a], proof));
});

test('QA must distinguish actual observations, evidence and individual scenarios', () => {
  const sample = { item: '本人查询', result: 'pass', observed: '返回订单 42', evidence: '查询页回读' };
  validateObservations([sample, { ...sample, item: '他人查询', observed: '返回无权限' }]);
  for (const weak of [' 通过 ', 'ok', '已完成', 'PASS', '见上', 'LGTM', '✅']) {
    assert.throws(() => validateObservations([{ ...sample, evidence: weak }]), /验收/);
  }
  assert.throws(() => validateObservations([sample, { ...sample, item: '越权查询' }]), /验收/);
  assert.throws(() => validateObservations([{ ...sample, observed: sample.evidence }]), /验收/);
  validateObservations([{ ...sample, result: 'blocked', evidence: '待验证' }]);
});

test('graded acceptance cannot substitute a script for a live workflow', () => {
  const row = {item:'[L4] online', result:'pass',observed:'original action completed',evidence:'browser receipt'};
  for (const level of [undefined,'L2','L3','L8']) assert.throws(()=>validateObservations([{...row,level}]));
  validateObservations([{...row,level:'L4'}]);
  validateObservations([{...row,result:'blocked'}]);
  assert.throws(()=>validateObservations([{...row,level:'L5',observed:'未部署，脚本通过'}]));
});
