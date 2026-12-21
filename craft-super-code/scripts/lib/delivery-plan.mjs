import fs from 'node:fs';
import { digest, sensitive } from './worktree-snapshot.mjs';
import { requireInput, safePath } from './tool-cli.mjs';

const hash = (value) => digest(JSON.stringify(value));
const unique = (list) => Array.isArray(list) && new Set(list).size === list.length;
const label = (s) => typeof s === 'string' && s.trim().length > 0 && s.length <= 500 && !sensitive(s);

export function suggest(task) {
  return [{ id: 'main',
    goal: task.acceptanceItems[0],
    scenarios: task.acceptanceItems,
    files: task.scopeFiles,
    needs: [],
    check: '逐项验证实际入口与预期结果' }];
}

// A stable topological order preserves the host's priority among available choices.
export function organize(task, input) {
  requireInput(Array.isArray(input) && input.length > 0 && input.length <= 64, '交付计划需要 1 至 64 个交付项');
  const ids = new Set();
  const covered = new Set();
  const writes = new Set();
  const pending = input.map((item) => {
    requireInput(item && typeof item.id === 'string' && /^[a-zA-Z][\w-]{0,39}$/u.test(item.id) &&
      !ids.has(item.id), '交付项标识无效或重复');
    const { id, goal, scenarios, files, needs, check } = item;
    ids.add(id);
    requireInput(label(goal) && label(check) && unique(needs), '请补充目标、验证方式和不重复的依赖');
    requireInput(unique(scenarios) && scenarios.length &&
      scenarios.every((s) => task.acceptanceItems.includes(s)),
    '验收场景为空、重复或超出计划');
    requireInput(unique(files) && files.length &&
      files.every((file) => task.scopeFiles.includes(file)),
    '写入文件为空、重复或超出计划');
    for (const s of scenarios) covered.add(s);
    for (const f of files) writes.add(f);
    return { id, goal, scenarios, files, needs, check };
  });
  requireInput(task.acceptanceItems.every((s) => covered.has(s)), '交付计划遗漏验收场景');
  requireInput(task.scopeFiles.every((f) => writes.has(f)), '交付计划遗漏范围内文件');
  const ordered = [];
  const done = new Set();
  while (pending.length) {
    const index = pending.findIndex((item) => item.needs.every((id) => done.has(id)));
    requireInput(index >= 0, '交付依赖未知或成环');
    const [item] = pending.splice(index, 1);
    done.add(item.id);
    ordered.push(item);
  }
  requireInput(JSON.stringify(ordered).length <= 32000, '交付计划过长，请按里程碑缩小范围');
  return ordered;
}

function snapshot(root, file) {
  const name = safePath(root, file);
  const stat = fs.statSync(name, { throwIfNoEntry: false });
  if (!stat) return null;
  requireInput(stat.isFile() && stat.size <= 16777216, '交付项需要可核验的普通文件');
  return digest(fs.readFileSync(name));
}

// A checkpoint is local progress only. The final integrated diff still needs every native gate.
export function schedule(root, ordered, saved, key, changed) {
  const completed = new Map();
  const occupied = new Set();
  const parallel = [];
  const waiting = [];
  let next;
  for (const item of ordered) {
    const { id, files, needs } = item;
    if (!needs.every((dep) => completed.has(dep))) {
      waiting.push(id);
      continue;
    }
    const binding = hash([key, id, needs.map((dep) => completed.get(dep)),
      files.map((f) => snapshot(root, f))]);
    const receipt = saved[`deliver-${id}`];
    const status = receipt?.binding === binding ? receipt.result : 'unverified';
    if (status === 'pass') {
      completed.set(id, hash(receipt));
      continue;
    }
    if (files.some((file) => occupied.has(file))) {
      waiting.push(id);
      continue;
    }
    for (const file of files) occupied.add(file);
    if (next && next.status === 'blocked' && status !== 'blocked') {
      waiting.push(next.current.id);
      next = undefined;
    }
    if (!next) {
      next = { stage: 'deliver',
        title: '实现并验证交付项',
        current: item,
        binding,
        status,
        criteria: ['实现与可观察结果', '针对性测试和反例证据'],
        changed: files.some((f) => changed.includes(f)) };
    } else if (status === 'blocked') waiting.push(id);
    else parallel.push(id);
  }
  return { next,
    progress: { items: ordered, completed: [...completed.keys()], parallel, waiting },
    binding: hash([...completed]) };
}
