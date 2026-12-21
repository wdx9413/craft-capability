#!/usr/bin/env node
/**
 * test-tickets-check.mjs — scripts/tickets-check.mjs 的 fixture 测试（node:test）。
 *
 * 全部在临时目录中构造 ticket 样本，绝不写源目录；测试结束清理临时目录。
 * 用法：node --test scripts/test-tickets-check.mjs
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const script = path.join(here, 'tickets-check.mjs');
const roots = [];

function makeRoot() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sc-'));
  roots.push(dir);
  return dir;
}

function writeTicket(root, filename, body) {
  const issues = path.join(root, '.tmp/craft', 'issues');
  fs.mkdirSync(issues, { recursive: true });
  fs.writeFileSync(path.join(issues, filename), body);
  return issues;
}

function validTicket({ id = '01', blockedBy = null, acceptance = null } = {}) {
  const deps = blockedBy === null ? '无' : blockedBy;
  const items = acceptance || [
    '- 正常路径：返回正确结果',
    '- 边界路径：空输入返回空结果',
    '- 失败路径：非法输入返回 error',
  ];
  return `---\ntitle: ticket ${id}\n---\n\n# Ticket ${id}\n\ntarget: 完成目标 ${id}\n\nseam: 在 seam-a 接缝接入\n\nnot-do: 不改其它模块\n\nblocked-by: ${deps}\n\nacceptance:\n${items.map((item) => `  ${item}`).join('\n')}\n`;
}

function run(args) {
  const result = spawnSync(process.execPath, [script, ...args], {
    encoding: 'utf8',
    windowsHide: true,
  });
  return {
    code: result.status === null ? -1 : result.status,
    stdout: String(result.stdout || ''),
    stderr: String(result.stderr || ''),
  };
}

function runJson(root, issues = '.tmp/craft/issues') {
  const result = run(['--root', root, '--issues', issues, '--json']);
  assert.equal(result.code === 0 || result.code === 1, true, `stderr: ${result.stderr}`);
  assert.equal(result.stdout.split(/\r?\n/).filter(Boolean).length, 1, 'JSON 模式 stdout 必须只有一行');
  return { code: result.code, report: JSON.parse(result.stdout) };
}

function errorAt(report, field) {
  return report.errors.filter((error) => error.field === field);
}

test('--help 输出用法并成功退出', () => {
  const result = run(['--help']);
  assert.equal(result.code, 0);
  assert.match(result.stdout, /--issues/);
});

test('缺少 --issues 返回退出码 2', () => {
  const root = makeRoot();
  const result = run(['--root', root]);
  assert.equal(result.code, 2);
  assert.match(result.stderr, /--issues is required/);
});

test('issues 目录不存在返回退出码 2', () => {
  const root = makeRoot();
  const result = run(['--root', root, '--issues', 'missing', '--json']);
  assert.equal(result.code, 2);
  assert.equal(result.stdout, '');
});

test('合法 ticket：编号连续、字段齐全、依赖存在、无环，退出 0', () => {
  const root = makeRoot();
  writeTicket(root, '01-alpha.md', validTicket());
  writeTicket(root, '02-beta.md', validTicket({ id: '02', blockedBy: '[01]' }));
  writeTicket(root, '03-gamma.md', validTicket({ id: '03', blockedBy: '01, 02' }));
  const { code, report } = runJson(root);
  assert.equal(code, 0);
  assert.equal(report.ok, true);
  assert.deepEqual(report.errors, []);
  assert.equal(report.tickets.length, 3);
});

test('中文字段别名可用', () => {
  const root = makeRoot();
  writeTicket(root, '01-目标.md', [
    '目标: 完成迁移',
    '验收:',
    '  - 正常：成功',
    '  - 边界：空输入',
    '  - 失败：异常被拒绝',
    '接缝: service 层',
    '依赖: 无',
    '不做: 不改前端',
  ].join('\n'));
  const { code, report } = runJson(root);
  assert.equal(code, 0, JSON.stringify(report.errors));
  assert.deepEqual(report.errors, []);
});

test('首部字段（非 frontmatter）也可识别', () => {
  const root = makeRoot();
  writeTicket(root, '01-a.md', validTicket());
  const { code } = runJson(root);
  assert.equal(code, 0);
});

test('编号断档报错并给出期望编号', () => {
  const root = makeRoot();
  writeTicket(root, '01-a.md', validTicket());
  writeTicket(root, '03-c.md', validTicket({ id: '03' }));
  const { code, report } = runJson(root);
  assert.equal(code, 1);
  const errors = errorAt(report, 'numbering');
  assert.equal(errors.length, 1);
  assert.match(errors[0].file, /03-c\.md/);
  assert.match(errors[0].message, /期望 02/);
});

test('并非从 01 开始也报错', () => {
  const root = makeRoot();
  writeTicket(root, '02-b.md', validTicket({ id: '02' }));
  const { code, report } = runJson(root);
  assert.equal(code, 1);
  assert.ok(errorAt(report, 'numbering').some((error) => /必须从 01 开始/.test(error.message)));
});

test('缺失 target/seam/not-do 字段按 file:field 列出', () => {
  const root = makeRoot();
  writeTicket(root, '01-a.md', 'acceptance:\n  - 正常\n  - 边界\n  - 失败 error\nblocked-by: 无\n');
  const { code, report } = runJson(root);
  assert.equal(code, 1);
  for (const field of ['target', 'seam', 'not-do']) {
    assert.ok(errorAt(report, field).some((error) => error.file === '01-a.md'), field);
  }
});

test('blocked-by 与 not-do 别名 blocked_by / 不做 可用', () => {
  const root = makeRoot();
  writeTicket(root, '01-a.md', validTicket().replace('blocked-by:', 'blocked_by:').replace('not-do:', '不做:'));
  const { code, report } = runJson(root);
  assert.equal(code, 0, JSON.stringify(report.errors));
});

test('acceptance 条数少于 3 或多于 6 报错', () => {
  const root = makeRoot();
  writeTicket(root, '01-few.md', validTicket({
    acceptance: ['- 正常：成功', '- 失败：error'],
  }));
  writeTicket(root, '02-many.md', validTicket({
    acceptance: [
      '- 正常：成功', '- 边界：空输入', '- 失败：error',
      '- 额外一', '- 额外二', '- 额外三', '- 额外四',
    ],
  }));
  const { code, report } = runJson(root);
  assert.equal(code, 1);
  const errors = errorAt(report, 'acceptance');
  assert.ok(errors.some((error) => error.file === '01-few.md' && /3-6/.test(error.message)));
  assert.ok(errors.some((error) => error.file === '02-many.md' && /3-6/.test(error.message)));
});

test('acceptance 无失败路径关键词报错', () => {
  const root = makeRoot();
  writeTicket(root, '01-a.md', validTicket({
    acceptance: ['- 正常：成功', '- 边界：空输入', '- 其它：记录日志'],
  }));
  const { code, report } = runJson(root);
  assert.equal(code, 1);
  const errors = errorAt(report, 'acceptance');
  assert.ok(errors.some((error) => /失败路径关键词/.test(error.message)));
});

test('acceptance 中文字失败路径也可通过', () => {
  const root = makeRoot();
  writeTicket(root, '01-a.md', validTicket({
    acceptance: ['- 正常：成功', '- 边界：空输入', '- 异常路径：拒绝非法输入'],
  }));
  const { code, report } = runJson(root);
  assert.equal(code, 0, JSON.stringify(report.errors));
});

test('blocked-by 悬空引用报错', () => {
  const root = makeRoot();
  writeTicket(root, '01-a.md', validTicket({ blockedBy: '[09]' }));
  const { code, report } = runJson(root);
  assert.equal(code, 1);
  const errors = errorAt(report, 'blocked-by');
  assert.ok(errors.some((error) => /09.*不存在/.test(error.message)));
});

test('依赖自身报错', () => {
  const root = makeRoot();
  writeTicket(root, '01-a.md', validTicket({ blockedBy: '[01]' }));
  const { code, report } = runJson(root);
  assert.equal(code, 1);
  assert.ok(errorAt(report, 'blocked-by').some((error) => /不能依赖自己/.test(error.message)));
});

test('DAG 有环报 cycle detected（二节点与自环）', () => {
  const root = makeRoot();
  writeTicket(root, '01-a.md', validTicket({ blockedBy: '[02]' }));
  writeTicket(root, '02-b.md', validTicket({ id: '02', blockedBy: '[01]' }));
  const { code, report } = runJson(root);
  assert.equal(code, 1);
  const cycles = errorAt(report, 'blocked-by').filter((error) => /cycle detected/.test(error.message));
  assert.ok(cycles.length >= 1, JSON.stringify(report.errors));
  assert.match(cycles[0].message, /01 -> 02/);
});

test('三节点环检测与三色标记不误报：菱形依赖合法', () => {
  const root = makeRoot();
  writeTicket(root, '01-a.md', validTicket());
  writeTicket(root, '02-b.md', validTicket({ id: '02', blockedBy: '[01]' }));
  writeTicket(root, '03-c.md', validTicket({ id: '03', blockedBy: '[01]' }));
  writeTicket(root, '04-d.md', validTicket({ id: '04', blockedBy: '[02, 03]' }));
  const { code, report } = runJson(root);
  assert.equal(code, 0, JSON.stringify(report.errors));
  assert.deepEqual(report.errors, []);
});

test('unit_bracket 可选：四段齐全通过，缺段失败', () => {
  const root = makeRoot();
  writeTicket(root, '01-a.md', validTicket() + '\nunit_bracket: start=tests-green -> change=add-parser -> check=node --test -> end=tests-green\n');
  assert.equal(runJson(root).code, 0);

  const bad = makeRoot();
  writeTicket(bad, '01-a.md', validTicket() + '\nunit_bracket: start=green -> change=add -> end=green\n');
  const { code, report } = runJson(bad);
  assert.equal(code, 1);
  assert.ok(report.errors.some((e) => e.field === 'unit_bracket' && /start=.*check=.*end=/.test(e.message)));
});

test('文本模式按 file:field 输出错误并汇总 FAIL', () => {
  const root = makeRoot();
  writeTicket(root, '01-a.md', 'blocked-by: 无\n');
  const result = run(['--root', root, '--issues', '.tmp/craft/issues']);
  assert.equal(result.code, 1);
  assert.match(result.stdout, /01-a\.md:target/);
  assert.match(result.stdout, /FAIL/);
});

test.after(() => {
  for (const root of roots) fs.rmSync(root, { recursive: true, force: true });
});
