import path from 'node:path';
import { knowledge } from './knowledge.mjs';
import { experiment } from './experiment.mjs';
import { sessionHealth } from './session-health.mjs';
import { businessImpact, proposeTests } from './scoped-impact.mjs';

const goals = [
  ['diagnose', /修复|故障|异常|排查|失败|\b(?:fix|debug|failure|regression)\b/iu],
  ['review', /审核|评审|审查|\b(?:review|audit)\b/iu],
  ['deliver', /合并|推送|部署|上线|发布|\b(?:deploy|publish|merge|push)\b/iu],
  ['migrate', /迁移|回填|\b(?:migrate|migration|backfill)\b/iu],
  ['integrate', /跨仓|接口|联调|消息|\b(?:api|integration|contract)\b/iu],
];
const local = (signal) => !['disabled', 'external', 'unavailable'].includes(signal?.source);

export function objective(text) {
  const intents = goals.filter(([, pattern]) => pattern.test(text)).map(([kind]) => kind);
  const constraints = [];
  if (/只读|仅分析|不要修改|\bread[- ]only\b/iu.test(text)) constraints.push('read_only');
  if (intents.includes('deliver')) constraints.push('confirm_destination');
  if (intents.includes('migrate')) constraints.push('check_recovery');
  if (intents.includes('integrate')) constraints.push('verify_consumers');
  if (/敏感|隐私|个人信息|\b(?:pii|privacy)\b/iu.test(text)) constraints.push('check_protection');
  return { intents, constraints };
}

// No Git history or execution in the submit callback. Only inspect explicitly approved paths.
export function promptAnalysis(root, state, signals, env, prompt = '') {
  if (!state.effectiveApproved || env.SC_DISPATCH === 'off' || env.CRAFT_DATASEC_BLOCK_SHELL === '1' ||
      signals.protection?.counts?.denials || signals.protection?.counts?.stopRequests) return '';
  const { task } = state;
  const active = state.source === 'task' && task.mode === 'auto' && state.taskId === task.taskId;
  if (env.SC_TASK_ID ? task.taskId !== env.SC_TASK_ID : !active) return '';
  const messages = [];
  if (local(signals.recall)) {
    const result = knowledge(root, task);
    const refs = result.facts.slice(0, 3).map((row) => [row.source, row.index, row.action].join('/'));
    if (refs.length) messages.push(`已核对当前任务的知识来源 ${refs.join('、')}。仅 consult 项可供参考，操作前核实依据。`);
  }
  if (local(signals.impact) && env.SC_TEST_IMPACT !== 'off' &&
    /代码|接口|跨仓|函数|测试|code|api|test/iu.test(prompt)) {
    const scope = task.scopeFiles.slice(0, 8);
    const { semantic } = businessImpact([{ root, scope, changed: [] }], { focus: false });
    const refs = semantic.edges.slice(0, 3).map((edge) => {
      const node = semantic.nodes[edge.to];
      return [edge.kind, node.index, edge.line].join('/');
    });
    if (refs.length) messages.push(`批准范围内发现关联候选（关系/文件序号/行号）${refs.join('、')}，请复核调用方。`);
  }
  return messages.length ? ` ${messages.join(' ')}` : '';
}

function recoveryScope(root, task, files, signature, failures, reason) {
  if (reason === 'qa_failed') return { route: 'replay_acceptance', seeds: files };
  const index = task.scopeFiles.findIndex((file) => signature?.file === file ||
    signature?.file === path.join(root, file));
  const anchors = index >= 0 && Number.isSafeInteger(signature.line)
    ? [{ repo: 0, index, line: signature.line }] : [];
  if (failures > 1) {
    const seeds = index < 0 ? files : [...new Set([...files, task.scopeFiles[index]])];
    return { route: 'trace_dependencies', seeds, anchors };
  }
  if (index < 0) return { route: 'inspect_diff', seeds: files };
  const syntax = /SyntaxError|error TS|compilation failed/u.test(signature.errorType);
  return { route: syntax ? 'isolate_compile' : 'isolate_failure', anchors, seeds: [task.scopeFiles[index]] };
}

export function dispatch(root, task, params, env = process.env) {
  const { signals, files, action, failures, blocked, budget, strategy, reason, signature } = params;
  if (env.SC_DISPATCH === 'off') return { status: 'disabled', performed: [] };
  const health = sessionHealth(root, env);
  const goal = objective([task.planSummary, ...task.acceptanceItems].join('\n'));
  const result = { advisory: true, goal, health, performed: [], status: 'complete' };
  if (blocked || strategy === 'check_protection' || action === 'hand_off') {
    return { ...result, status: 'deferred' };
  }
  if (local(signals.recall)) {
    result.knowledge = knowledge(root, task);
    result.performed.push('knowledge');
  }
  if (local(signals.usage) && env.SC_USAGE_ADVICE !== 'off') {
    result.experiment = experiment(root, task, env);
    result.performed.push('experiment');
  }
  const repair = action === 'repair';
  const stage = repair || action === 'map' ? action : 'verify';
  const active = strategy === 'standard' && !failures ? result.experiment?.strategy : null;
  const focus = strategy === 'focus' || active === 'focus';
  result.policy = focus ? 'focus' : 'balanced';
  if (local(signals.impact) && env.SC_TEST_IMPACT !== 'off' &&
      ['map', 'repair', 'verify', 'verify_external', 'review'].includes(action)) {
    const plan = repair ? recoveryScope(root, task, files, signature, failures, reason)
      : { route: stage, seeds: files };
    const available = budget ? budget.limit - budget.used : 8192;
    const limit = focus ? Math.min(2048, available) : available;
    result.route = plan.route;
    const enabled = env.CRAFT_SLIM !== 'off' && local(signals.compression);
    const seeds = new Set(plan.seeds.map((file) => task.scopeFiles.indexOf(file)));
    result.impact = proposeTests(root, task.scopeFiles, files, { stage,
      seeds,
      failures: plan.anchors,
      focus: enabled,
      budget: { limit, used: 0 } });
    result.performed.push('impact');
    if (enabled) result.performed.push('focus');
  }
  if (env.SC_TEST_IMPACT === 'off' && action === 'map') result.impact = { status: 'disabled' };
  return result;
}
