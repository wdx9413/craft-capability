import path from 'node:path';
import fs from 'node:fs';
import { safePath, requireInput } from './tool-cli.mjs';
import { digest } from './worktree-snapshot.mjs';

function repositoryPath(root, file) {
  const full = safePath(root, file);
  requireInput(path.relative(root, full).split(path.sep).join('/') === file, '使用仓内相对路径');
  return full;
}

function text(value) {
  return typeof value === 'string' && value.length && value.trim() === value;
}

function collect(values, target) {
  requireInput(Array.isArray(values) && values.length && values.every(text) &&
    new Set(values).size === values.length, '需求清单的场景和范围须为非空、无重复的字符串数组');
  for (const value of values) target.add(value);
}

function match(label, source, planned) {
  const selected = new Set(planned);
  const missing = [...source].filter((name) => !selected.has(name)).length;
  const extra = [...selected].filter((name) => !source.has(name)).length;
  requireInput(!missing && !extra, `计划与原始需求的${label}不一致，遗漏 ${missing} 项，额外 ${extra} 项`);
}

function loadSource(root, file) {
  let rows;
  let raw;
  try {
    const full = repositoryPath(root, file);
    const stat = fs.statSync(full);
    requireInput(stat.isFile() && stat.size <= 262144, '文件过大或类型错误');
    raw = fs.readFileSync(full);
    rows = JSON.parse(raw.toString('utf8'));
  } catch {
    throw new Error('原始需求清单不可读，请检查仓内相对路径、文件类型、大小和 JSON 格式');
  }
  return { rows, fingerprint: digest(raw) };
}

export function readBaseline(root, file, acceptance, files) {
  const { rows, fingerprint } = loadSource(root, file);
  return { file, digest: fingerprint, count: compareBaseline(root, rows, acceptance, files) };
}

export function compareBaseline(root, rows, acceptance, files) {
  requireInput(Array.isArray(rows) && rows.length, '原始需求清单须为非空数组');
  const ids = new Set();
  const cases = new Set();
  const scope = new Set();
  for (const row of rows) {
    requireInput(text(row?.id) && !ids.has(row.id), '原始需求标识缺失或重复');
    ids.add(row.id);
    collect(row.acceptance, cases);
    collect(row.scopeFiles, scope);
  }
  for (const name of scope) repositoryPath(root, name);
  match('场景', cases, acceptance);
  match('范围', scope, files);
  return ids.size;
}

export function matchesBaselineMap(rows, mapping) {
  return mapping.every(({ item, files, tests }) => {
    const matches = rows.filter((row) => row.acceptance.includes(item));
    const scope = new Set(matches.flatMap((row) => row.scopeFiles));
    return [...files, ...tests].every((file) => scope.has(file));
  });
}

export function baselineProblem(root, task, mapping) {
  const baseline = task.requirementsBaseline;
  try {
    const { rows, fingerprint } = loadSource(root, baseline.file);
    if (fingerprint !== baseline.digest) throw new Error('原始需求清单已改变，请重新确认计划');
    compareBaseline(root, rows, task.acceptanceItems, task.scopeFiles);
    if (mapping && !matchesBaselineMap(rows, mapping)) {
      return { name: 'map', reason: '实现或测试与原始需求的场景范围不符，请重新映射' };
    }
  } catch (error) {
    return { name: 'requirements_source', reason: error.message };
  }
}
