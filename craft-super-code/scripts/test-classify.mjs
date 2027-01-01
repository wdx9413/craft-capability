#!/usr/bin/env node
/**
 * test-classify.mjs — scripts/classify.mjs 的 fixture 测试（node:test）。
 *
 * 全部在临时目录中构造样本，绝不写源目录；测试结束清理临时目录。
 * 用法：node --test scripts/test-classify.mjs
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { collectSignals } from './classify.mjs';
import { resolveRuntimeTmpDir } from './lib/runtime-paths.mjs';
import './fixtures/isolated-state.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const script = path.join(here, 'classify.mjs');
const roots = [];

function makeRoot() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sc-'));
  roots.push(dir);
  return dir;
}

function write(root, rel, content = '') {
  const full = path.join(root, rel);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, content);
  return full;
}

function mkdir(root, rel) {
  const full = path.join(root, rel);
  fs.mkdirSync(full, { recursive: true });
  return full;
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

function runJson(root, extra = []) {
  const result = run(['--root', root, '--json', ...extra]);
  assert.equal(result.code, 0, `stderr: ${result.stderr}`);
  assert.equal(result.stdout.split(/\r?\n/).filter(Boolean).length, 1, 'JSON 模式 stdout 必须只有一行');
  return JSON.parse(result.stdout);
}

test('验证建议按变更给出可证伪的检查，不把建议当作回执', () => {
  const root = makeRoot();
  const hints = (...args) => runJson(root, args).verificationHints.join('\n');
  assert.match(hints(), /验收条件/);
  assert.doesNotMatch(hints('--files', 'docs/ui.md', '--keywords', '页面,并发'), /单测|渲染|状态枚举/);
  const small = hints('--files', 'src/label.ts');
  assert.match(small, /增量单测/);
  assert.doesNotMatch(small, /端到端|渲染|状态枚举|通过/);
  const ui = runJson(root, ['--files', 'src/form.vue', '--plan-summary', '修复标题错位']);
  assert.match(ui.verificationHints.join(' '), /渲染/);
  assert.equal(ui.ecosystemHints.length, 0);
  assert.equal(ui.deliveryStatus, undefined);
  const state = hints('--files', 'src/retry.ts', '--state-or-concurrency', '--public-api-change');
  assert.match(state, /状态枚举/);assert.match(state, /契约/);assert.match(state, /端到端/);
  const security = hints('--files', 'src/auth.ts');
  assert.match(security, /拒绝/);assert.match(security, /副作用/);
  const data = hints('--files', 'src/codec.js', '--acceptance', '导入导出后保留空格,跨进程接续');
  assert.match(data, /属性测试/);assert.match(data, /端到端/);
  const text = run(['--root', root, '--files', 'src/view.js', '--keywords', '界面,权限']);
  assert.equal(text.code, 0);assert.match(text.stdout, /验证建议（未执行）.*渲染.*拒绝/);
});

test('--help 输出用法并成功退出', () => {
  const result = run(['--help']);
  assert.equal(result.code, 0);
  assert.match(result.stdout, /classify\.mjs/);
  assert.match(result.stdout, /--files/);
});

test('缺少 --root 的值返回退出码 2', () => {
  const result = run(['--root']);
  assert.equal(result.code, 2);
  assert.match(result.stderr, /--root requires a value/);
});

test('根目录不存在返回退出码 2', () => {
  const result = run(['--root', path.join(os.tmpdir(), `sc-not-exist-${Date.now()}`), '--json']);
  assert.equal(result.code, 2);
  assert.equal(result.stdout, '');
});

test('空项目：无风险命中时信号齐全且默认自动模式', () => {
  const root = makeRoot();
  const report = runJson(root);
  assert.equal(report.ok, true);
  assert.deepEqual(report.checks, ['验证', '增量覆盖率', '独立评审', '产品验收']);
  assert.deepEqual(report.protectedHits, []);
  assert.deepEqual(report.riskHits, []);
  assert.equal(report.stack, null);
  assert.equal(report.ci, false);
  assert.equal(report.tests, false);
  assert.deepEqual(report.reasonCodes, ['ARTIFACT_GAP']);
  assert.equal(report.nextStageSuggestion, 'sc-classify');
  assert.equal(report.mode, 'auto');
  assert.equal(report.human_confirmation_required, false);
  for (const value of Object.values(report.artifacts)) assert.equal(value, false);
});

test('默认受保护路径命中：带 RISK_PATH', () => {
  const root = makeRoot();
  const report = runJson(root, ['--files', 'src/infra/db.ts,migrations/001_init.sql,src/app.ts']);
  assert.ok(report.checks.includes('安全边界'));
  assert.deepEqual(report.protectedHits, ['src/infra/db.ts', 'migrations/001_init.sql']);
  assert.ok(report.reasonCodes.includes('RISK_PATH'));
  assert.equal(report.human_confirmation_required, false);
  assert.equal(runJson(root, ['--mode', 'manual', '--files', 'src/infra/db.ts']).human_confirmation_required, true);
});

test('policy.protectedPaths 与默认清单取并集，不做去重遗漏', () => {
  const root = makeRoot();
  write(root, '.super-code/policy.json', JSON.stringify({
    protectedPaths: ['payments/**', 'infra/**'],
  }));
  const report = runJson(root, ['--files', 'payments/gateway.ts,infra/a.ts,migrations/b.sql']);
  assert.deepEqual(report.protectedHits, ['payments/gateway.ts', 'infra/a.ts', 'migrations/b.sql']);
  assert.ok(report.checks.includes('安全边界'));
});

test('默认风险主题命中：带 RISK_TOPIC', () => {
  const root = makeRoot();
  const report = runJson(root, ['--keywords', 'auth, 普通重构, tenant-isolation']);
  assert.deepEqual(report.riskHits, ['auth', 'tenant-isolation']);
  assert.ok(report.checks.includes('安全边界'));
  assert.ok(report.reasonCodes.includes('RISK_TOPIC'));
});

test('policy.riskOverrides.topics 自定义主题也能命中', () => {
  const root = makeRoot();
  write(root, '.super-code/policy.json', JSON.stringify({
    riskOverrides: { topics: ['billing-cycle'] },
  }));
  const report = runJson(root, ['--keywords', 'billing-cycle,docs']);
  assert.deepEqual(report.riskHits, ['billing-cycle']);
  assert.ok(report.checks.includes('安全边界'));
});

test('policy.stack 读取；policy 缺失或损坏时 stack 为 null 且不报错', () => {
  const good = makeRoot();
  write(good, '.super-code/policy.json', JSON.stringify({ stack: { languages: ['TypeScript'] } }));
  assert.deepEqual(runJson(good).stack, { languages: ['TypeScript'] });

  const broken = makeRoot();
  write(broken, '.super-code/policy.json', '{ not json');
  const report = runJson(broken);
  assert.equal(report.configuration.invalid, true);
  assert.equal(report.stack, null);
  assert.equal(report.ok, true);
});

test('全部产物存在时对应布尔为真且不再出现 ARTIFACT_GAP', () => {
  const root = makeRoot();
  write(root, 'CONTEXT.md');
  write(root, 'CONTEXT-MAP.md');
  mkdir(root, 'docs/adr');
  write(root, 'docs/domain/aggregates.md');
  write(root, 'docs/data/model.md');
  write(root, '.scratch/feature-1/spec.md');
  mkdir(root, '.scratch/feature-1/issues');
  const old = runJson(root);
  assert.equal(Object.hasOwn(old.artifacts, '.tmp/craft/*/spec.md'), false);
  assert.equal(Object.hasOwn(old.artifacts, '.tmp/craft/*/issues/'), false);
  write(root, '.tmp/craft/feature-1/spec.md');
  mkdir(root, '.tmp/craft/feature-1/issues');
  const report = runJson(root);
  for (const value of Object.values(report.artifacts)) assert.equal(value, true);
  assert.deepEqual(report.reasonCodes, []);
  assert.ok(run(['--root', root]).stdout.includes('reasonCodes: (none)'));
});

test('CI 与测试基础设施按多种约定识别', () => {
  const ciRoot = makeRoot();
  write(ciRoot, '.github/workflows/ci.yml', 'name: ci\n');
  assert.equal(runJson(ciRoot).ci, true);

  const altCiRoot = makeRoot();
  write(altCiRoot, '.gitlab-ci.yml', 'test: {}\n');
  assert.equal(runJson(altCiRoot).ci, true);

  const testRoot = makeRoot();
  mkdir(testRoot, 'tests');
  assert.equal(runJson(testRoot).tests, true);

  const pkgRoot = makeRoot();
  write(pkgRoot, 'package.json', JSON.stringify({ scripts: { test: 'node --test' } }));
  assert.equal(runJson(pkgRoot).tests, true);

  const configRoot = makeRoot();
  write(configRoot, 'jest.config.js', 'module.exports = {};');
  assert.equal(runJson(configRoot).tests, true);
});

test('阶段建议按关键词给出粗建议，无信号时回落到 sc-classify', () => {
  const root = makeRoot();
  assert.equal(collectSignals(root, { keywords: ['/sc-retro', '测试'] }).nextStageSuggestion, 'sc-retro');
  assert.equal(collectSignals(root, { keywords: ['请记录这条经验'] }).nextStageSuggestion, 'sc-learn');
  const cases = [
    ['需求比较模糊，先澄清', 'craft-clarify'],
    ['头脑风暴一下方案权衡', 'craft-clarify'],
    ['schema 调整，新增 entity', 'sc-model'],
    ['修复一个 bug，补测试', 'sc-tdd'],
    ['做一次 review', 'sc-review'],
    ['复盘这次 review 的教训', 'sc-retro'],
    ['sc-learn 记录缺陷的复现步骤', 'sc-learn'],
    ['修复复盘页面的 bug', 'sc-tdd'],
    ['实施计划', 'sc-plan'],
    ['验收场景', 'sc-requirements'],
    ['普通重构', 'sc-classify'],
  ];
  for (const [keyword, expected] of cases) {
    assert.equal(runJson(root, ['--keywords', keyword]).nextStageSuggestion, expected, keyword);
  }
});

test('多个命中去重，且 protectedPath 与 riskTopic 同时给两个 reasonCode', () => {
  const root = makeRoot();
  const report = runJson(root, [
    '--files', 'infra/a.ts,infra/a.ts,src/b.ts',
    '--keywords', 'auth,auth,pii',
  ]);
  assert.deepEqual(report.protectedHits, ['infra/a.ts']);
  assert.deepEqual(report.riskHits, ['auth', 'pii']);
  assert.deepEqual(report.reasonCodes, ['RISK_PATH', 'RISK_TOPIC', 'ARTIFACT_GAP']);
  assert.ok(report.checks.includes('安全边界'));
});

test('文本模式同时打印命中与默认自动/显式人工确认提示', () => {
  const root = makeRoot();
  const result = run(['--root', root, '--files', 'migrations/x.sql']);
  assert.equal(result.code, 0);
  assert.match(result.stdout, /自动完成.*安全边界/);
  assert.match(result.stdout, /human_confirmation_required: false/);
  assert.match(result.stdout, /migrations\/x\.sql/);
  const manual = run(['--root', root, '--mode', 'manual', '--files', 'migrations/x.sql']);
  assert.equal(manual.code, 0);
  assert.match(manual.stdout, /手动确认.*安全边界/);
  assert.match(manual.stdout, /human_confirmation_required: true/);
});

test.after(() => {
  for (const root of roots) fs.rmSync(root, { recursive: true, force: true });
});

test('auto is task-local by default, while explicit manual requires confirmation', () => {
  const root = makeRoot();
  write(root, '.super-code/policy.json', JSON.stringify({ mode: 'manual' }));
  const auto = runJson(root, ['--callers', '6']);
  assert.equal(auto.mode, 'auto');
  assert.equal(auto.human_confirmation_required, false);
  assert.ok(auto.checks.includes('调用方回归'));
  const manual = runJson(root, ['--mode', 'manual']);
  assert.equal(manual.mode, 'manual');
  assert.equal(manual.human_confirmation_required, true);
  assert.match(run(['--root', root, '--mode', 'manual']).stdout, /human_confirmation_required: true/);
});

test('plan and acceptance gates distinguish waiting, repair, blocked and ready', () => {
  const root = makeRoot();
  const gate = (args, code, action) => {
    const result = run(['--root', root, '--json', ...args]);
    assert.equal(result.code, code, result.stderr);
    const report = JSON.parse(result.stdout);
    assert.equal(report.action, action);
    assert.equal(report.ok, code === 0);
  };
  gate(['--mode', 'manual', '--gate', 'plan'], 1, 'WAIT_PLAN');
  gate(['--mode', 'auto', '--gate', 'plan'], 1, 'WAIT_PLAN');
  gate(['--mode', 'auto', '--gate', 'plan'], 1, 'WAIT_PLAN');
  gate(['--mode', 'auto', '--gate', 'plan', '--approve-plan'], 0, 'IMPLEMENT');
  const accept = ['--gate', 'acceptance'];
  gate([...accept, '--mode', 'manual', '--verify-exit', '0'], 1, 'BLOCKED');
  const auto = [...accept, '--mode', 'auto'];
  gate(auto, 1, 'BLOCKED');
  gate([...auto, '--verify-exit', '1'], 1, 'REPAIR');
  gate([...auto, '--verify-exit', '2'], 1, 'BLOCKED');
  gate([...auto, '--verify-exit', '3'], 1, 'STOP_BREAKER');
  gate([...auto, '--verify-exit', '0'], 1, 'BLOCKED');
  gate([...auto, '--verify-exit', '0', '--review-verdict', 'FINDINGS'], 1, 'REPAIR');
  const migration = [...auto, '--files', 'migrations/a.sql', '--verify-exit', '0'];
  gate(migration, 1, 'BLOCKED');
  for (const verdict of ['EMPTY', 'DRY_RUN', 'TRUNCATED', 'UNCONFIGURED']) {
    gate([...migration, '--review-verdict', verdict], 1, 'BLOCKED');
  }
  gate([...accept, '--verify-exit', '1'], 1, 'REPAIR');
  gate([...accept, '--verify-exit', '0', '--review-verdict', 'DRY_RUN'], 1, 'BLOCKED');
  gate([...migration, '--review-verdict', 'LGTM'], 1, 'BLOCKED');
  assert.match(run(['--root', root, '--mode', 'manual', '--gate', 'plan']).stdout, /WAIT_PLAN/);
});

test('ambiguous modes or malformed gate evidence fail closed', () => {
  for (const args of [['--mode'], ['--mode', 'yes'], ['--mode', 'manual', '--mode', 'auto'],
    ['--gate', 'bad'], ['--verify-exit', ''], ['--review-verdict', '3'],
    ['--verify-exit', '1', '--verify-exit', '0'], ['--verify-exit', '0'], ['--review-verdict', 'LGTM'],
    ['--approve-plan'], ['--gate', 'acceptance', '--approve-plan']]) {
    assert.equal(run(args).code, 2, JSON.stringify(args));
  }
});

test('plan gate persists task-gate.json with approval state for manual and default auto mode', () => {
  const root = makeRoot();
  const rWait = run(['--root', root, '--mode', 'manual', '--gate', 'plan', '--files', 'a.ts', '--json']);
  assert.equal(rWait.code, 1);
  const gWait = JSON.parse(fs.readFileSync(path.join(resolveRuntimeTmpDir(root), 'task-gate.json'), 'utf8'));
  assert.equal(gWait.approved, false);
  assert.equal(gWait.action, 'WAIT_PLAN');

  const rApproved = run(['--root', root, '--mode', 'manual', '--gate', 'plan', '--approve-plan', '--files', 'a.ts', '--json']);
  assert.equal(rApproved.code, 0);
  assert.equal(JSON.parse(rApproved.stdout).action, 'IMPLEMENT');
  const gApproved = JSON.parse(fs.readFileSync(path.join(resolveRuntimeTmpDir(root), 'task-gate.json'), 'utf8'));
  assert.equal(gApproved.approved, true);

  const waitForAuto = run(['--root', root, '--mode', 'auto', '--gate', 'plan', '--json']);
  assert.equal(waitForAuto.code, 1);
  assert.equal(JSON.parse(waitForAuto.stdout).action, 'WAIT_PLAN');
  const rAuto = run(['--root', root, '--mode', 'auto', '--gate', 'plan', '--approve-plan', '--json']);
  assert.equal(rAuto.code, 0);
  const gAuto = JSON.parse(fs.readFileSync(path.join(resolveRuntimeTmpDir(root), 'task-gate.json'), 'utf8'));
  assert.equal(gAuto.approved, true);

  // Default auto mode approves fresh plan directly
  const autoRoot = makeRoot();
  const freshAuto = run(['--root', autoRoot, '--gate', 'plan', '--files', 'a.ts', '--json']);
  assert.equal(freshAuto.code, 0);
  assert.equal(JSON.parse(freshAuto.stdout).mode, 'auto');
  assert.equal(JSON.parse(freshAuto.stdout).action, 'IMPLEMENT');

  assert.equal(fs.existsSync(path.join(autoRoot, '.craft')), false);
  // A blocked runtime slot cannot persist authorization, even when the repo is writable.
  const blockedRoot = makeRoot();
  const slot = resolveRuntimeTmpDir(blockedRoot);
  fs.mkdirSync(path.dirname(slot), { recursive: true });
  fs.writeFileSync(slot, 'not-a-dir', 'utf8');
  const rFallback = run(['--root', blockedRoot, '--mode', 'auto', '--gate', 'plan', '--json']);
  assert.equal(rFallback.code, 1);
  assert.equal(JSON.parse(rFallback.stdout).action, "BLOCKED");
});

test('constraints bind approval and tool discovery never invokes the tool', () => {
  const root = makeRoot();
  const first = runJson(root, ['--constraint', 'local only']);
  assert.notEqual(first.planHash, runJson(root, ['--constraint', 'read only']).planHash);
  assert.equal(run(['--root', root, '--constraint']).code, 2);
  const tool = path.join(here, 'craft-tools.mjs');
  const call = (...args) => spawnSync(process.execPath, [tool, ...args], {
    cwd: root, encoding: 'utf8', env: { PATH: root },
  });
  fs.chmodSync(write(root, 'git', '#!/bin/sh\ntouch ran'), 0o755);
  assert.deepEqual(JSON.parse(call('discover', 'repository').stdout), { repository: ['git'] });
  assert.ok(JSON.parse(call('discover').stdout).api);
  assert.equal(call('discover', 'invalid').status, 2);
  assert.deepEqual(JSON.parse(call('discover', '--task', '检查仓库和日志').stdout), { logs: [], repository: ['git'] });
  assert.equal(call('discover', '--task').status, 2);
  assert.equal(call('run').status, 2);
  assert.equal(fs.existsSync(path.join(root, 'ran')), false);
});

test('tool discovery with no search path returns no suggestions', () => {
  const result = spawnSync(process.execPath, [path.join(here, 'craft-tools.mjs'), 'discover', 'api'], { env: {}, encoding: 'utf8' });
  assert.deepEqual(JSON.parse(result.stdout), { api: [] });
});

test('replanning keeps constraints and explicit vetoes, drift reopens approval', () => {
  const root = makeRoot();
  const gate = (...args) => JSON.parse(run(['--root', root, '--json', '--gate', 'plan', '--task-id', 'drift', ...args]).stdout);
  gate('--approve-plan', '--plan-summary', 'original', '--acceptance', 'one,two', '--constraint', 'local', '--reject', 'publish');
  assert.equal(gate('--approve-plan').objectiveChanged, false);
  const state = () => JSON.parse(fs.readFileSync(path.join(resolveRuntimeTmpDir(root), 'tasks/drift/state.json'), 'utf8'));
  assert.deepEqual(state().constraints, ['local', 'REJECT publish']);
  assert.deepEqual(state().acceptanceItems, ['one', 'two']);
  assert.deepEqual(gate('--acceptance', 'one').droppedAcceptance, ['two']);
  assert.equal(state().approved, false);
  assert.equal(gate('--plan-summary', 'different').action, 'WAIT_PLAN');
  assert.equal(state().originalObjective, 'original');
  const legacy = state();
  delete legacy.constraints;
  fs.writeFileSync(path.join(resolveRuntimeTmpDir(root), 'tasks/drift/state.json'), JSON.stringify(legacy));
  gate('--constraint', 'new');
  assert.deepEqual(state().constraints, ['new']);
});

test('only manual and auto are accepted and share the same checks', () => {
  const root = makeRoot();
  const flags = ['--public-api-change', '--state-or-concurrency', '--callers', '8'];
  const auto = runJson(root, flags);
  const manual = runJson(root, ['--mode', 'manual', ...flags]);
  assert.deepEqual(manual.checks, auto.checks);
  assert.equal(manual.planHash, auto.planHash);
  assert.match(run(['--root', root, ...flags]).stdout, /自动完成.*接口兼容.*状态与并发.*调用方回归/);
  assert.match(run(['--root', root, '--mode', 'manual', ...flags]).stdout, /手动确认.*接口兼容.*状态与并发.*调用方回归/);
  for (const value of ['L1', 'L2', 'L3', 'L4', 'L5']) {
    assert.equal(run(['--root', root, '--mode', value]).code, 2);
    assert.equal(run(['--root', root, '--min-tier', value]).code, 2);
  }
  assert.doesNotMatch(JSON.stringify(auto), /recommendedTier|tierFloor/);
});

test('中文风险与接口、并发检查在两种模式下保持一致', () => {
  const root = makeRoot();
  const flags = ['--keywords', '调整鉴权,租户隔离,公开接口,并发更新,个人信息,不可信输入,权限校验'];
  const report = runJson(root, flags);
  assert.deepEqual(report.riskHits, ['调整鉴权', '租户隔离', '公开接口', '个人信息', '不可信输入', '权限校验']);
  assert.deepEqual(report.checks.slice(4), ['接口兼容', '状态与并发', '安全边界']);
  assert.deepEqual(report.contractHints.map((item) => item.kind), ['public-api']);
  assert.deepEqual(runJson(root, ['--mode', 'manual', ...flags]).checks, report.checks);
});

test('英文风险按完整词匹配，项目主题不接受截断词', () => {
  const root = makeRoot();
  write(root, '.super-code/policy.json', JSON.stringify({ riskOverrides: { topics: ['billing-cycle'] } }));
  const clean = runJson(root, ['--keywords', 'author,api,billing,permissionless,rapid,private-api']);
  assert.deepEqual(clean.riskHits, []);
  assert.equal(clean.checks.length, 4);
  const identifiers = ['auth_token', 'pii_mask', 'public_api_change'];
  assert.deepEqual(runJson(root, ['--keywords', identifiers.join(',')]).riskHits, identifiers);
  const risks = ['OAuth', 'authorization', 'authentication', 'permissions', 'tenant_isolation', 'public API', 'PII', 'untrusted-input', 'reset billing-cycle'];
  assert.deepEqual(runJson(root, ['--keywords', risks.join(',')]).riskHits, risks);
});

test('验收项中的接口、并发、删除数据和外发约束不能被普通文件名掩盖', () => {
  const root = makeRoot();
  const plain = { files: ['app.js'], planSummary: '调整操作提示' };
  const low = collectSignals(root, plain);
  for (const item of ['删除客户记录必须二次确认', '不允许敏感数据外发', 'reject permanent deletion', '拒绝未授权退款']) {
    const report = collectSignals(root, { ...plain, acceptanceItems: [item] });
    assert.ok(report.checks.includes('安全边界'), item);
    assert.ok(report.lifecycle.some(row => row.stage === 'design_review'));
    assert.deepEqual(report.riskHits, []);
    assert.doesNotMatch(JSON.stringify(report), new RegExp(item, 'u'));
    assert.notEqual(low.planHash, report.planHash);
  }
  const state = collectSignals(root, { ...plain, acceptanceItems: ['公共接口支持并发重试'] });
  assert.deepEqual(state.checks.slice(4), ['接口兼容', '状态与并发', '安全边界']);
});

test('方案摘要只补充检查，不将原文作为命中词输出', () => {
  const root = makeRoot();
  const report = runJson(root, ['--plan-summary', '调整公共 API 的权限与状态转换']);
  assert.deepEqual(report.checks.slice(4), ['接口兼容', '状态与并发', '安全边界']);
  assert.deepEqual(report.riskHits, []);
  assert.ok(report.reasonCodes.includes('RISK_TOPIC'));
  assert.doesNotMatch(JSON.stringify(report), /调整公共/);
});

test('approved delivery commitments cannot be lowered by repeating a replan', () => {
  const root = makeRoot();
  const flags = ['--root', root, '--task-id', 'guard', '--gate', 'plan'];
  const gate = (...args) => JSON.parse(run([...flags, '--json', ...args]).stdout);
  const feature = ['--files', 'app.js,test-app.js', '--public-api-change', '--state-or-concurrency'];
  const auto = ['--mode', 'auto', ...feature];
  assert.equal(gate('--mode', 'manual', '--approve-plan', ...feature, '--line-threshold', '85').action, 'IMPLEMENT');
  assert.match(gate(...auto).blockingReason, /手动/u);
  assert.match(gate(...auto).blockingReason, /等待确认/u);
  assert.equal(gate(...auto, '--approve-plan').action, 'IMPLEMENT');
  assert.equal(gate(...auto, '--files', 'app.js,test-app.js,README.md').action, 'IMPLEMENT');
  const lowered = gate('--mode', 'auto', '--files', 'README.md,test-app.js',
    '--line-threshold', '80', '--branch-threshold', '75');
  assert.equal(lowered.human_confirmation_required, true);
  for (const reason of ['功能实现', '接口兼容', '状态与并发', '行覆盖率', '分支覆盖率']) {
    assert.ok(lowered.blockingReason.includes(reason));
  }
  assert.equal(gate('--mode', 'auto', '--files', 'README.md').action, 'WAIT_PLAN');
  assert.equal(gate(...auto, '--approve-plan').action, 'IMPLEMENT');
  assert.equal(gate(...auto, '--files', 'test-app.js').action, 'WAIT_PLAN');
  assert.equal(gate(...auto, '--approve-plan').action, 'IMPLEMENT');
  assert.match(run([...flags, ...auto, '--files', 'README.md']).stdout, /功能实现/u);
});

test('an initial threshold and normal scope changes remain automatic', () => {
  const root = makeRoot();
  const gate = (...args) => JSON.parse(run(['--root', root, '--task-id', 'guard', '--json', '--gate',
    'plan', '--mode', 'auto', ...args]).stdout);
  assert.equal(gate('--files', 'app.js', '--line-threshold', '55').action, 'IMPLEMENT');
  assert.equal(gate('--files', 'app.js,other.js', '--line-threshold', '60').action, 'IMPLEMENT');
  assert.equal(gate('--files', 'app.js,other.js', '--line-threshold', '59').action, 'WAIT_PLAN');
  assert.equal(gate('--files', 'other.js', '--approve-plan').action, 'IMPLEMENT');
  assert.equal(gate('--files', 'other.js', '--branch-threshold', '80').action, 'WAIT_PLAN');
});

test('a partial implementation scope reduction needs explicit approval', () => {
  const root = makeRoot();
  const gate = (...args) => JSON.parse(run(['--root', root, '--task-id', 'reduce', '--json',
    '--gate', 'plan', '--mode', 'auto', ...args]).stdout);
  assert.equal(gate('--files', 'a.js,b.js').action, 'IMPLEMENT');
  const file = path.join(resolveRuntimeTmpDir(root), 'tasks/reduce/state.json');
  const data = JSON.parse(fs.readFileSync(file, 'utf8'));
  delete data.thresholds;
  fs.writeFileSync(file, JSON.stringify(data));
  const reduced = gate('--files', 'a.js');
  assert.equal(reduced.action, 'WAIT_PLAN');
  assert.match(reduced.blockingReason, /移除了 1 个原定功能实现文件/u);
  assert.equal(gate('--files', 'a.js', '--approve-plan').action, 'IMPLEMENT');
});

test('changing only configuration commitments needs confirmation too', () => {
  const root = makeRoot();
  const gate = (files, ...args) => JSON.parse(run(['--root', root, '--task-id', 'config', '--json',
    '--gate', 'plan', '--mode', 'auto', '--files', files, ...args]).stdout);
  assert.equal(gate('settings.json,README.md').action, 'IMPLEMENT');
  assert.equal(gate('README.md').action, 'WAIT_PLAN');
  assert.equal(gate('settings.json,app.js', '--approve-plan').action, 'IMPLEMENT');
  assert.equal(gate('app.js').action, 'WAIT_PLAN');
});

test('source baseline requires one file and a gate', () => {
  const root = makeRoot();
  const flag = '--requirements-file';
  for (const args of [[flag], [flag, '--json'], [flag, 'a', flag, 'b']]) {
    assert.equal(run(['--root', root, '--gate', 'plan', ...args]).code, 2);
  }
  assert.equal(run(['--root', root, flag, 'a']).code, 2);
  assert.equal(runJson(root).requirementsBaseline, null);
});

test('project summary only discloses script names',()=>{
  const root=makeRoot();
  write(root,'package.json','{}');
  runJson(root);
  write(root,'package.json',JSON.stringify({scripts:{'private check':'c8 node script',test:'node private-runner','docs:generate':'node private-docs'},packageManager:'npm'}));
  const report=runJson(root);
  assert.equal(report.project.stack.commands.test,'package.json#scripts.test');
  assert.doesNotMatch(JSON.stringify(report),/private-runner|private-docs/);
});
