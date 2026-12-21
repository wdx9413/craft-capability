import { assess } from './delivery-plan.mjs';
import { sensitive } from './worktree-snapshot.mjs';

const steps = new Map(Object.entries({
  scope: '调整批准范围',
  acceptance: '补充验收场景',
  implement: '编码实现',
  map: '关联实现与测试',
  verify: '验证测试',
  coverage: '检查增量覆盖率',
  review: '独立代码评审',
  qa: '独立产品验收',
}));

// Report only the active blocker. A later semantic stage can already be visible internally.
export function deliverySummary(state) {
  const { task, effectiveApproved } = state.taskState;
  if (!effectiveApproved) return { status: '等待有效计划', guidance: [] };
  const { stage, blockingCheck, progress } = state;
  const active = stage && blockingCheck?.name === stage.stage;
  const next = active ? stage.title : steps.get(blockingCheck?.name);
  const items = progress?.items ?? [];
  const goal = task.planSummary;
  return {
    goal: goal && !sensitive(goal) ? goal.slice(0, 160) : '查看任务需求',
    scenarios: task.acceptanceItems.length,
    outcomes: items.length,
    completed: progress?.completed?.length ?? null,
    status: state.ok ? '本地检查通过，核对最终验收' : next ?? '检查阻塞原因',
    current: active && stage.current ? stage.current.goal.slice(0, 160) : undefined,
    guidance: assess(items).slice(0, 3),
  };
}

// Aggregate counts, not an unweighted average of group rates. Unknown cost stays unknown.
export function efficiencySummary(groups) {
  const total = (key) => groups.reduce((sum, group) => sum + (group[key] ?? 0), 0);
  const tasks = total('tasks');
  const assessed = total('assessed');
  const measured = total('measured');
  const rate = (count, denominator) => (denominator ? count / denominator : null);
  return {
    计划样本数: tasks,
    首次测试通过率: rate(total('firstPass'), tasks),
    首次验收样本数: assessed,
    首次验收通过率: rate(total('acceptedFirst'), assessed),
    每计划平均重试次数: rate(total('retries'), tasks),
    用量样本数: measured,
    每计划平均令牌数: rate(total('tokens'), measured),
  };
}
