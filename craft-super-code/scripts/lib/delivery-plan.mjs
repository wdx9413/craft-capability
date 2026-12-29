import fs from 'node:fs';
import { digest, sensitive } from './worktree-snapshot.mjs';
import { requireInput, safePath } from './tool-cli.mjs';

const hash = (value) => digest(JSON.stringify(value));
const unique = (list) => Array.isArray(list) && new Set(list).size === list.length;
const label = (s) => typeof s === 'string' && s.trim().length > 0 && s.length <= 500 && !sensitive(s);

// Split only the proposed outcomes. Never infer business dependencies from wording.
// Unassigned files are shared until the designer narrows the write sets.
export function suggest({ acceptanceItems, scopeFiles }) {
  const combined = () => [{ id: 'main',
    goal: acceptanceItems.length === 1 ? acceptanceItems[0] : `联合验证 ${acceptanceItems.length} 个验收场景`,
    scenarios: acceptanceItems,
    files: scopeFiles,
    needs: [],
    check: '逐项验证实际入口与预期结果' }];
  if (acceptanceItems.length === 1 || acceptanceItems.length > 64) return combined();
  const mentions = acceptanceItems.map((s) => new Set(s.split(/[\s`，。、,]+/u)));
  const shared = scopeFiles.filter((f) => !mentions.some((words) => words.has(f)));
  const plan = acceptanceItems.map((goal, i) => {
    const files = scopeFiles.filter((f) => mentions[i].has(f) || shared.includes(f));
    return { id: `result-${i + 1}`,
      goal,
      scenarios: [goal],
      files: files.length ? files : scopeFiles,
      needs: [],
      check: `从实际入口核验「${goal}」及异常反例`.slice(0, 500) };
  });
  return JSON.stringify(plan).length > 32000 ? combined() : plan;
}

// Advisory checks on topologically ordered outcomes. A shared invariant can justify overlap.
export function assess(items) {
  const ancestors = new Map();
  const writers = new Map();
  const signatures = new Map();
  const notices = new Set();
  for (const { id, goal, scenarios, files, needs, check } of items) {
    if (/(?:新增|新建|引入).{0,12}(?:页面|模块|入口|规则库|插件|平台)/u.test(goal)) {
      notices.add(`${id} 核实已有能力、配置和数据能否复用，说明新增概念的必要性。`);
    }
    if (/跳转|绕开|绕过|改用其他/u.test(goal)) notices.add(`${id} 从原入口验收用户目标，确认是否允许改变操作路径。`);
    if (scenarios.length > 1) notices.add(`${id} 含多个场景，确认能否独立验收并分别交付。`);
    if ([goal, check].some((value) => /^(?:todo|待定|待补充|通过)$/iu.test(value.trim()))) {
      notices.add(`${id} 请写明可观察结果、实际入口和失败条件。`);
    }
    const indirect = new Set(needs.flatMap((dep) => [...ancestors.get(dep)]));
    for (const dep of needs) {
      if (indirect.has(dep)) notices.add(`${id} 已间接依赖 ${dep}，检查是否需要直接依赖。`);
    }
    const upstream = new Set([...indirect, ...needs]);
    ancestors.set(id, upstream);
    const signature = hash([[...scenarios].sort(), [...files].sort()]);
    if (signatures.has(signature)) {
      notices.add(`${id} 和 ${signatures.get(signature)} 场景与写入范围相同，考虑合并或明确各自结果。`);
    }
    signatures.set(signature, id);
    for (const file of files) {
      const others = writers.get(file) ?? [];
      const conflict = others.find((other) => !upstream.has(other));
      if (conflict) notices.add(`${id} 和 ${conflict} 共享写入文件，需串行执行或划分文件范围。`);
      writers.set(file, [...others, id]);
    }
  }
  return [...notices];
}

// A stable topological order preserves the host's priority among available choices.
export function organize(task, input) {
  requireInput(Array.isArray(input) && input.length > 0 && input.length <= 64, '实施计划需要 1 至 64 个交付项');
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
  requireInput(task.acceptanceItems.every((s) => covered.has(s)), '实施计划遗漏验收场景');
  requireInput(task.scopeFiles.every((f) => writes.has(f)), '实施计划遗漏范围内文件');
  const ordered = [];
  const done = new Set();
  while (pending.length) {
    const index = pending.findIndex((item) => item.needs.every((id) => done.has(id)));
    requireInput(index >= 0, '交付依赖未知或成环');
    const [item] = pending.splice(index, 1);
    done.add(item.id);
    ordered.push(item);
  }
  requireInput(JSON.stringify(ordered).length <= 32000, '实施计划过长，请按里程碑缩小范围');
  return ordered;
}

function snapshot(root, file) {
  const name = safePath(root, file);
  const stat = fs.statSync(name, { throwIfNoEntry: false });
  if (!stat) return null;
  requireInput(stat.isFile() && stat.size <= 16777216, '交付项需要可核验的普通文件');
  return digest(fs.readFileSync(name));
}

export function testSnapshot(root, tests) {
  return hash(tests.map((file) => [file, snapshot(root, file)]));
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
    const fresh = receipt?.binding === binding &&
      (!receipt.tests || testSnapshot(root, receipt.tests) === receipt.testSnapshot);
    const status = fresh ? receipt.result : 'unverified';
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
