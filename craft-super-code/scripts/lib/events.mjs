import fs from 'node:fs';
import path from 'node:path';
import { eventPlan } from '../../../../craft-common/craft-common-base/event-plan.mjs';
import { getTaskDir } from './task-state.mjs';
import { atomic, digest } from './worktree-snapshot.mjs';
import { safePath } from './tool-cli.mjs';
import { readEvidence } from './report.mjs';

const categories = [
  ['branch', /分支|branch/iu],
  ['delivery', /发布|构建|workflows|gitlab-ci|deploy|jenkins|pipeline/iu],
  ['schema', /数据表|schema|migration|\.sql$/iu],
  ['contract', /接口|api|\.proto$|swagger/iu],
  ['architecture', /架构|architecture|adr\//iu],
];
function category(text) {
  return categories.find(([, pattern]) => pattern.test(text))?.[0] ?? 'project';
}

export function toolEvent(input) {
  if (input.hook_event_name === 'PostToolUseFailure' || input.tool_response?.exit_code > 0) return 'failure';
  if (/^(?:Edit|Write|MultiEdit|apply_patch)$/iu.test(input.tool_name)) return 'edit';
  if (/^git\s+(?:checkout|switch)\s/u.test(input.tool_input?.command)) return 'branch';
  return '';
}

export function notice(root, state, event, signals, env, intent, validate) {
  const { task, effectiveApproved } = state;
  if (!task || env.SC_DISPATCH === 'off' || env.SC_DISCOVERY === 'off' ||
      env.CRAFT_DATASEC_BLOCK_SHELL === '1' || signals.protection?.counts?.denials ||
      signals.protection?.counts?.stopRequests) return '';
  if (env.SC_TASK_ID ? task.taskId !== env.SC_TASK_ID :
    state.source !== 'task' || task.mode !== 'auto' || state.taskId !== task.taskId) return '';
  if (event === 'branch') return '请重新核对分支角色和任务审批，切换分支不会继承操作授权。';
  if (!effectiveApproved) return '';
  const offers = [{ role: 'recall', id: 'facts', cost: 1, quality: 1 }];
  if (env.SC_TEST_IMPACT !== 'off') offers.push({ role: 'impact', id: 'tests', cost: 1, quality: 1 });
  const { selected } = eventPlan({ event, offers, signals, approved: true });
  if (event === 'prompt' && selected.includes('facts') && /^(?:纠正|更正|correction)\s*[:：]/iu.test(intent)) {
    const file = safePath(root, path.join(getTaskDir(root, task.taskId), 'correction.json'));
    validate();
    atomic(file, JSON.stringify({ plan: task.planHash, topic: category(intent) }));
    return '已标记用户纠正的知识类别，复核项目证据后再采纳。';
  }
  if (event === 'edit' && selected.length) {
    const cmd = task.mode === 'auto' ? 'craft-delivery drive' : 'craft-delivery run';
    return `文件已编辑，下次运行 ${cmd} 时核对变化和受影响测试。`;
  }
  if (event === 'failure' && selected.length) return '工具失败，先核对首个失败位置和相关测试，避免重复执行。';
  return '';
}

export function learning(root, task, { revision, files, validateOwner, impact, analysis }) {
  try {
    const dir = getTaskDir(root, task.taskId);
    const read = (name) => {
      const file = safePath(root, path.join(dir, name));
      return fs.existsSync(file) ? JSON.parse(readEvidence(root, file, 65536)) : {};
    };
    const prior = read('learning.json');
    const correction = read('correction.json');
    const topics = task.scopeFiles.flatMap((file, index) =>
      (files.includes(file) ? [{ index, topic: category(file) }] : [])).slice(0, 256);
    const projects = impact?.business?.intelligence?.projects;
    const source = digest(JSON.stringify([task.planHash, revision, analysis.knowledge, topics]));
    const pending = correction.plan === task.planHash &&
      [...categories.map(([name]) => name), 'project'].includes(correction.topic) ? correction.topic : null;
    const changed = prior.source !== source;
    const environment = projects ? digest(JSON.stringify(projects)) : null;
    const refresh = changed || Boolean(environment && prior.environment !== environment);
    if (refresh) {
      validateOwner();
      atomic(path.join(dir, 'learning.json'), JSON.stringify({ source, topics, environment }));
    }
    return { refresh, topics, pending, advisory: true };
  } catch {
    return { status: 'unavailable' };
  }
}
