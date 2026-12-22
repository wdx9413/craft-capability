#!/usr/bin/env node
/**
 * test-brief.mjs — brief.mjs 的 fixture 测试（node:test + node:assert/strict）。
 *
 * 所有临时项目都建在系统临时目录下，测试结束清理，绝不污染源目录。
 *
 * Usage:
 *   node --test scripts/test-brief.mjs
 *   node scripts/test-brief.mjs --help
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const script = path.join(here, 'brief.mjs');

function cli(args) {
  const result = spawnSync(process.execPath, [script, ...args], { encoding: 'utf8' });
  return {
    code: typeof result.status === 'number' ? result.status : 2,
    stdout: result.stdout ?? '',
    stderr: result.stderr ?? '',
  };
}

function writeProject(root, { constraints = null, policy = null } = {}) {
  fs.mkdirSync(root, { recursive: true });
  if (constraints !== null) fs.writeFileSync(path.join(root, 'CONSTRAINTS.md'), constraints, 'utf8');
  if (policy !== null) {
    const dir = path.join(root, '.super-code');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'policy.json'), JSON.stringify(policy, null, 2), 'utf8');
  }
  return root;
}

function tempRoot(name) {
  return fs.mkdtempSync(path.join(os.tmpdir(), `sc-brief-${name}-`));
}

const MARKED_CONSTRAINTS = [
  '# 约束',
  '',
  '<!-- sc-redlines:start -->',
  '- [ ] R1: 不提交 secret',
  '- R2: 不放宽本文件',
  '<!-- sc-redlines:end -->',
  '',
  '## 其它章节',
  '- 这里不应被读取',
].join('\n');

const POLICY = {
  mode: 'manual',
  gates: { requireModelConfirmation: true, requireSeamConfirmation: true },
  protectedPaths: ['infra/**', 'schema/**'],
};

test('generate：有 policy 与标记红线时生成完整 BRIEF 并带注入的 generated_at', () => {
  const tmp = tempRoot('generate');
  try {
    const root = writeProject(path.join(tmp, 'project'), { constraints: MARKED_CONSTRAINTS, policy: POLICY });
    const result = cli(['generate', '--root', root, '--data', JSON.stringify({ generated_at: '2026-01-02T00:00:00Z' })]);
    assert.equal(result.code, 0, result.stderr);
    const briefPath = path.join(root, '.super-code', 'BRIEF.md');
    assert.ok(fs.existsSync(briefPath));
    const text = fs.readFileSync(briefPath, 'utf8');
    assert.ok(text.startsWith('# Super Code 开工必读'));
    assert.match(text, /schema: super-code\.brief\.v1/);
    assert.match(text, /generated_at: 2026-01-02T00:00:00Z/);
    for (const section of ['## 红线', '## 确认与授权', '## 当前策略', '## 开工确认', '## 生成信息']) {
      assert.ok(text.includes(section), `缺少节 ${section}`);
    }
    assert.match(text, /- R1: 不提交 secret/);
    assert.match(text, /- R2: 不放宽本文件/);
    assert.doesNotMatch(text, /这里不应被读取/);
    assert.match(text, /- 手动确认/);
    assert.match(text, /- 合并、发布/);
    assert.match(text, /mode: auto/);
    assert.match(text, /requireModelConfirmation: true/);
    assert.match(text, /- infra\/\*\*/);
    assert.match(text, /- \[ \] 已读红线/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('generate：无红线块与无 policy 时写占位说明，不编造内容', () => {
  const tmp = tempRoot('fallback');
  try {
    const root = writeProject(path.join(tmp, 'project'), {
      constraints: '# 约束\n\n## 其它\n- 随便一条\n',
      policy: null,
    });
    const result = cli(['generate', '--root', root]);
    assert.equal(result.code, 0, result.stderr);
    const text = fs.readFileSync(path.join(root, '.super-code', 'BRIEF.md'), 'utf8');
    assert.match(text, /未在 CONSTRAINTS\.md 找到机器可读红线块/);
    assert.match(text, /policy 未初始化，先运行 init-policy\.mjs/);
    assert.doesNotMatch(text, /随便一条/);
    // 占位说明不是红线，check 必须拒绝（硬门不能把占位符当有效红线）。
    const check = cli(['check', '--root', root, '--json']);
    assert.equal(check.code, 1);
    assert.ok(JSON.parse(check.stdout).violations.some((v) => /红线节为空/.test(v.reason)));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('generate：--mode 覆盖 policy.mode，--output 自定义路径，--json 仅单行 JSON', () => {
  const tmp = tempRoot('options');
  try {
    const root = writeProject(path.join(tmp, 'project'), { constraints: MARKED_CONSTRAINTS, policy: POLICY });
    const jsonResult = cli([
      'generate', '--root', root, '--mode', 'manual', '--output', path.join(root, '.tmp/craft', 'custom.md'), '--json',
    ]);
    assert.equal(jsonResult.code, 0, jsonResult.stderr);
    const lines = jsonResult.stdout.trim().split(/\r?\n/);
    assert.equal(lines.length, 1);
    const parsed = JSON.parse(lines[0]);
    assert.equal(parsed.ok, true);
    assert.equal(parsed.path, path.join(root, '.tmp/craft', 'custom.md'));
    const text = fs.readFileSync(parsed.path, 'utf8');
    assert.match(text, /mode: manual/);
    assert.equal(fs.existsSync(path.join(root, '.super-code', 'BRIEF.md')), false);
    const outside = cli(['generate', '--root', root, '--output', path.join(tmp, 'outside.md')]);
    assert.equal(outside.code, 2);
    assert.equal(fs.existsSync(path.join(tmp, 'outside.md')), false);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('check：合法 BRIEF 返回 0，--json 单行 JSON', () => {
  const tmp = tempRoot('check-ok');
  try {
    const root = writeProject(path.join(tmp, 'project'), { constraints: MARKED_CONSTRAINTS, policy: POLICY });
    assert.equal(cli(['generate', '--root', root]).code, 0);
    const result = cli(['check', '--root', root, '--json']);
    assert.equal(result.code, 0, result.stderr);
    assert.equal(result.stdout.trim().split(/\r?\n/).length, 1);
    assert.equal(JSON.parse(result.stdout).ok, true);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('check：文件缺失、schema 错误、缺节、红线节空均失败 exit 1 并提示 regenerate', () => {
  const tmp = tempRoot('check-fail');
  try {
    const root = writeProject(path.join(tmp, 'project'), { constraints: MARKED_CONSTRAINTS, policy: POLICY });
    const missing = cli(['check', '--root', root, '--json']);
    assert.equal(missing.code, 1);
    assert.equal(JSON.parse(missing.stdout).ok, false);
    assert.match(JSON.parse(missing.stdout).hint, /generate --root/);

    const briefPath = path.join(root, '.super-code', 'BRIEF.md');
    fs.mkdirSync(path.dirname(briefPath), { recursive: true });
    fs.writeFileSync(briefPath, '# Super Code 开工必读\n');
    const broken = cli(['check', '--root', root, '--json']);
    assert.equal(broken.code, 1);
    const report = JSON.parse(broken.stdout);
    assert.equal(report.ok, false);
    assert.ok(report.violations.some((v) => /schema/.test(v.reason)));
    assert.ok(report.violations.some((v) => /缺少必需节/.test(v.reason)));
    assert.ok(report.violations.some((v) => /红线节为空/.test(v.reason)));

    const rightSchema = [
      '# Super Code 开工必读', '', 'schema: super-code.brief.v1', '',
      '## 红线', '', '## 确认与授权', '- 决策确认', '', '## 当前策略', '- mode: manual',
      '', '## 开工确认', '- [ ] 已读红线', '',
    ].join('\n');
    fs.writeFileSync(briefPath, rightSchema);
    const emptyRedlines = cli(['check', '--root', root, '--json']);
    assert.equal(emptyRedlines.code, 1);
    assert.ok(JSON.parse(emptyRedlines.stdout).violations.some((v) => /红线节为空/.test(v.reason)));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('边界：非法参数与不存在根目录返回 2，--help 返回 0', () => {
  const tmp = tempRoot('boundary');
  try {
    assert.equal(cli(['generate', '--root', path.join(tmp, 'nope')]).code, 2);
    assert.equal(cli(['generate', '--root', tmp, '--mode']).code, 2);
    assert.equal(cli(['generate', '--root', tmp, '--mode', 'bad']).code, 2);
    assert.equal(cli(['frobnicate']).code, 2);
    assert.equal(cli(['--help']).code, 0);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
