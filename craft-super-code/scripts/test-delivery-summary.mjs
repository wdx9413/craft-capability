import test from 'node:test';
import assert from 'node:assert/strict';
import { deliverySummary, efficiencySummary } from './lib/delivery-summary.mjs';

test('summaries use active blockers and avoid exposing internal receipts', () => {
  const task = { planSummary: '查询订单', acceptanceItems: ['按订单号读取'] };
  const state = { taskState: { task, effectiveApproved: false } };
  assert.equal(deliverySummary(state).status, '等待有效计划');
  state.taskState.effectiveApproved = true;
  assert.equal(deliverySummary(state).status, '检查阻塞原因');
  state.stage = { stage: 'deliver', current: { goal: '本人可查询' }, title: '实现结果' };
  state.blockingCheck = { name: 'scope' };
  assert.equal(deliverySummary(state).status, '调整批准范围');
  assert.equal(deliverySummary(state).current, undefined);
  state.blockingCheck.name = 'deliver';
  assert.equal(deliverySummary(state).current, '本人可查询');
  state.progress = { items: [], completed: [] };
  assert.equal(deliverySummary(state).completed, 0);
  assert.equal(deliverySummary(state).goal, '查询订单');
  task.planSummary = 'secret=hidden';
  assert.equal(deliverySummary(state).goal, '查看任务需求');
  state.ok = true;
  assert.match(deliverySummary(state).status, /本地检查通过/u);
});

test('efficiency groups use observed denominators and distinguish missing from zero', () => {
  assert.equal(efficiencySummary([])['首次测试通过率'], null);
  const summary = efficiencySummary([
    { tasks: 3, firstPass: 2, retries: 1, tokens: 30, measured: 2 },
    { tasks: 1, firstPass: 0, retries: 0, assessed: 1, acceptedFirst: 0 },
  ]);
  assert.equal(summary['首次测试通过率'], 0.5);
  assert.equal(summary['首次验收通过率'], 0);
  assert.equal(summary['每计划平均令牌数'], 15);
  assert.equal(summary['每计划平均重试次数'], 0.25);
});
