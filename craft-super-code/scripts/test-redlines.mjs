#!/usr/bin/env node
/**
 * test-redlines.mjs — redlines-check.mjs 的 fixture 测试（node:test + node:assert/strict）。
 *
 * 所有临时项目都建在系统临时目录下，测试结束清理，绝不污染源目录。
 *
 * Usage:
 *   node --test scripts/test-redlines.mjs
 *   node scripts/test-redlines.mjs --help
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const script = path.join(here, 'redlines-check.mjs');
const GENERATED_AT = '2026-01-01';

function cli(args) {
  const result = spawnSync(process.execPath, [script, ...args], { encoding: 'utf8' });
  return {
    code: typeof result.status === 'number' ? result.status : 2,
    stdout: result.stdout ?? '',
    stderr: result.stderr ?? '',
  };
}

function tempRoot(name) {
  return fs.mkdtempSync(path.join(os.tmpdir(), `sc-redlines-${name}-`));
}

function writeConstraints(root, content) {
  fs.mkdirSync(root, { recursive: true });
  fs.writeFileSync(path.join(root, 'CONSTRAINTS.md'), content, 'utf8');
  return root;
}

function dataArg(generatedAt = GENERATED_AT) {
  return JSON.stringify({ generated_at: generatedAt });
}

function check(root, extra = []) {
  return cli(['--root', root, '--json', '--data', dataArg(), ...extra]);
}

function reportOf(result) {
  assert.equal(result.stdout.trim().split(/\r?\n/).length, 1, 'JSON 输出必须单行');
  return JSON.parse(result.stdout);
}

const VALID = [
  '# 约束',
  '<!-- sc-redlines:start -->',
  '- [ ] R1: 不提交 secret',
  '- R2: 不放宽本文件',
  '- R3: 例外允许 legacy/** 使用 any，owner: @alice, expires-at: 2026-12-31',
  '<!-- sc-redlines:end -->',
].join('\n');

test('合法：标记块内条目齐全、例外有 owner 与未过期日期，返回 0', () => {
  const tmp = tempRoot('valid');
  try {
    const root = writeProject(tmp);
    const result = check(root);
    assert.equal(result.code, 0, result.stderr);
    const report = reportOf(result);
    assert.equal(report.ok, true);
    assert.equal(report.source, 'markers');
    assert.equal(report.redlines.length, 3);
    assert.equal(report.violations.length, 0);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

function writeProject(tmp) {
  return writeConstraints(path.join(tmp, 'project'), VALID);
}

test('缺 id：无 id 条目失败并给出 file:line', () => {
  const tmp = tempRoot('no-id');
  try {
    const root = writeConstraints(path.join(tmp, 'project'), [
      '# 约束', '<!-- sc-redlines:start -->', '- 没有 id 的规则', '<!-- sc-redlines:end -->',
    ].join('\n'));
    const result = check(root);
    assert.equal(result.code, 1);
    const report = reportOf(result);
    assert.ok(report.violations.some((v) => v.line === 3 && /id/.test(v.reason)));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('过期例外：expires-at 不晚于 generated_at 失败', () => {
  const tmp = tempRoot('expired');
  try {
    const root = writeConstraints(path.join(tmp, 'project'), [
      '# 约束', '<!-- sc-redlines:start -->',
      '- R1: 例外允许 legacy/** 使用 any，owner: @alice, expires-at: 2025-12-31',
      '<!-- sc-redlines:end -->',
    ].join('\n'));
    const result = check(root);
    assert.equal(result.code, 1);
    const report = reportOf(result);
    assert.ok(report.violations.some((v) => /过期|不晚于/.test(v.reason)));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('例外缺 owner 或缺 expires-at 同样失败', () => {
  const tmp = tempRoot('exception-missing');
  try {
    const root = writeConstraints(path.join(tmp, 'project'), [
      '# 约束', '<!-- sc-redlines:start -->',
      '- R1: 例外允许 legacy/** 使用 any，expires-at: 2027-01-01',
      '- R2: 例外允许跳过测试，owner: @alice',
      '<!-- sc-redlines:end -->',
    ].join('\n'));
    const result = check(root);
    assert.equal(result.code, 1);
    const report = reportOf(result);
    assert.ok(report.violations.some((v) => v.id === 'R1' && /owner/.test(v.reason)));
    assert.ok(report.violations.some((v) => v.id === 'R2' && /expires-at/.test(v.reason)));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('secret：CONSTRAINTS.md 中的高信号模式失败并定位行号', () => {
  const tmp = tempRoot('secret');
  try {
    const root = writeConstraints(path.join(tmp, 'project'), [
      '# 约束', '<!-- sc-redlines:start -->', '- R1: 不提交 secret',
      '<!-- sc-redlines:end -->', '', 'token: AKIAIOSFODNN7EXAMPLE',
    ].join('\n'));
    const result = check(root);
    assert.equal(result.code, 1);
    const report = reportOf(result);
    assert.ok(report.violations.some((v) => v.line === 6 && /secret|AWS/i.test(v.reason)));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('基线：首次 --update-baseline 建立基线后通过；删除基线条目失败', () => {
  const tmp = tempRoot('baseline');
  try {
    const root = writeProject(tmp);
    const first = check(root);
    assert.equal(first.code, 0, first.stderr); // 无基线时不检查删除

    const updated = cli(['--root', root, '--data', dataArg(), '--update-baseline', '--json']);
    assert.equal(updated.code, 0, updated.stderr);
    const baselineFile = path.join(root, '.super-code', 'redlines-baseline.json');
    assert.ok(fs.existsSync(baselineFile));
    const baseline = JSON.parse(fs.readFileSync(baselineFile, 'utf8'));
    assert.deepEqual(baseline.ids, ['R1', 'R2', 'R3']);

    const afterBaseline = check(root);
    assert.equal(afterBaseline.code, 0, afterBaseline.stderr);

    writeConstraints(root, [
      '# 约束', '<!-- sc-redlines:start -->', '- R1: 不提交 secret',
      '- R2: 不放宽本文件', '<!-- sc-redlines:end -->',
    ].join('\n'));
    const deleted = check(root);
    assert.equal(deleted.code, 1);
    assert.ok(reportOf(deleted).violations.some((v) => v.id === 'R3' && /基线/.test(v.reason)));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('降级解析：无标记时读取 ## Floor / ## 红线 章节到下一个 ## 前', () => {
  const tmp = tempRoot('fallback');
  try {
    const root = writeConstraints(path.join(tmp, 'project'), [
      '# 约束', '', '## 其它', '- X1: 不应读取', '',
      '## Floor（永远生效，无需配置）', '- F1: 不新增 @ts-ignore', '- F2: 不留 stub', '',
      '## 红线', '- 红1: 不删测试', '',
      '## Exceptions', '- E1: 不应读取',
    ].join('\n'));
    const result = check(root);
    assert.equal(result.code, 0, result.stderr);
    const report = reportOf(result);
    assert.equal(report.source, 'floor-section');
    assert.deepEqual(report.redlines.map((e) => e.id), ['F1', 'F2', '红1']);
    assert.ok(report.redlines.every((e) => /不新增|不留|不删/.test(e.rule)));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('边界：无 CONSTRAINTS.md、空红线节、非法参数与根目录不存在', () => {
  const tmp = tempRoot('boundary');
  try {
    const empty = path.join(tmp, 'empty');
    fs.mkdirSync(empty, { recursive: true });
    const missingFile = check(empty);
    assert.equal(missingFile.code, 1);
    assert.ok(reportOf(missingFile).violations.some((v) => /CONSTRAINTS\.md 不存在/.test(v.reason)));

    const noLines = writeConstraints(path.join(tmp, 'nolines'), '# 约束\n\n## Floor\n没有列表项\n');
    assert.equal(check(noLines).code, 1);

    assert.equal(cli(['--root', path.join(tmp, 'nope')]).code, 2);
    assert.equal(cli(['--root', tmp, '--data', '{bad json']).code, 2);
    assert.equal(cli(['--unknown']).code, 2);
    assert.equal(cli(['--help']).code, 0);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
