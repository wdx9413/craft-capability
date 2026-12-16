#!/usr/bin/env node
/**
 * test-behavioral-evals.mjs — fixture tests for run-behavioral-evals.mjs.
 *
 * Uses a mock adapter so no live agent is needed. Verifies:
 *  - dry-run produces a plan without an adapter
 *  - dry-run --baseline includes baseline:true in the plan
 *  - Tier 2.5 trigger rate calculation (pass and fail)
 *  - Tier 3 programmatic assertions (file_exists, file_contains, json_parses, trace)
 *  - manual assertions are reported as pending, not failed
 *  - --baseline runs no-skill blind trials and reports baselineRate + lift
 *  - mock adapter handles multiple runTrial calls (baseline doubles the calls)
 *  - runner exits 1 when an eval fails
 *
 * 用法：node --test scripts/test-behavioral-evals.mjs
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '..');
const runner = path.join(root, 'scripts', 'run-behavioral-evals.mjs');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sc-'));
const mockAdapter = path.join(tmp, 'mock-adapter.mjs');
const mockCases = path.join(tmp, 'evals', 'cases');
const callLog = path.join(tmp, 'calls.jsonl');
fs.mkdirSync(mockCases, { recursive: true });

function run(args) {
  const result = spawnSync(process.execPath, [runner, ...args], {
    encoding: 'utf8',
    windowsHide: true,
  });
  return {
    code: result.status === null ? -1 : result.status,
    out: String(result.stdout || ''),
    err: String(result.stderr || ''),
  };
}

const healthyAdapter = [
  'import fs from "node:fs";',
  'import path from "node:path";',
  'export async function runTrial({ prompt, cwd, skills, timeout, blind }) {',
  '  fs.appendFileSync(process.env.SC_MOCK_CALL_LOG || path.join(cwd, "calls.jsonl"), JSON.stringify({ skills, blind }) + "\\n");',
  '  fs.writeFileSync(path.join(cwd, "artifact.json"), JSON.stringify({ ok: true }));',
  '  fs.writeFileSync(path.join(cwd, "state.md"), "State: Refunded");',
  '  return {',
  '    output: "SKILLS_USED: " + (skills && skills[0] ? skills[0] : "none"),',
  '    trace: [',
  '      { type: "test", data: { status: "red" } },',
  '      { type: "implement", data: { status: "green" } },',
  '    ],',
  '    skillsUsed: skills || [],',
  '  };',
  '}',
].join('\n');

function resetFixtures() {
  fs.writeFileSync(mockAdapter, healthyAdapter);
  fs.rmSync(callLog, { force: true });
  fs.writeFileSync(path.join(mockCases, 'sc-model.json'), JSON.stringify({
    skill_name: 'sc-model',
    trigger: { positive: [{ prompt: '画个 ER 图', top_k: 1 }], negative: [] },
    evals: [{
      id: 1,
      kind: 'execution',
      prompt: '加退款状态',
      assertions: [
        'artifact.json exists',
        'JSON artifact.json parses',
        'state.md contains "Refunded"',
        'trace order: "red","green"',
        'a manual judgement is needed',
      ],
    }],
  }));
}

test.after(() => {
  fs.rmSync(tmp, { recursive: true, force: true });
});

test('dry-run produces a plan without an adapter', () => {
  resetFixtures();
  const dry = run(['--root', tmp, '--dry-run', '--json']);
  assert.equal(dry.code, 0, dry.err);
  const dryPlan = JSON.parse(dry.out);
  assert.equal(dryPlan.cases.length, 1);

  const dryBlind = run(['--root', tmp, '--dry-run', '--blind', '--json']);
  assert.equal(JSON.parse(dryBlind.out).blind, true);
});

test('dry-run --baseline includes baseline:true in plan', () => {
  resetFixtures();
  const dryBaseline = run(['--root', tmp, '--dry-run', '--baseline', '--json']);
  assert.equal(dryBaseline.code, 0, dryBaseline.err);
  const plan = JSON.parse(dryBaseline.out);
  assert.equal(plan.baseline, true);
  assert.equal(plan.cases.length, 1);
});

test('full run with mock adapter: trigger rate, programmatic assertions, manual pending', () => {
  resetFixtures();
  const full = run(['--root', tmp, '--adapter', mockAdapter, '--tier', 'all', '--trials', '2', '--json']);
  assert.equal(full.code, 1, full.err); // manual assertion keeps the eval incomplete -> exit 1
  const report = JSON.parse(full.out);
  assert.equal(report.cases[0].output[0].assertions.filter((a) => a.ok !== null).every((a) => a.ok === true), true);
  assert.equal(report.cases[0].trigger[0].rate, 1);
  const assertions = report.cases[0].output[0].assertions;
  assert.equal(assertions[0].ok, true, 'file_exists');
  assert.equal(assertions[1].ok, true, 'json_parses');
  assert.equal(assertions[2].ok, true, 'file_contains');
  assert.equal(assertions[3].ok, true, 'trace_order');
  assert.equal(assertions[4].ok, null, 'manual pending');
  // No --baseline => baselineRate/lift are null.
  assert.equal(report.baseline, false);
  assert.equal(report.cases[0].trigger[0].baselineRate, null);
  assert.equal(report.cases[0].trigger[0].lift, null);
});

test('--baseline runs no-skill blind baseline trials and reports baselineRate + lift', () => {
  resetFixtures();
  const result = run(['--root', tmp, '--adapter', mockAdapter, '--tier', '2.5', '--trials', '2', '--baseline', '--json']);
  assert.equal(result.code, 0, result.err);
  const report = JSON.parse(result.out);
  assert.equal(report.baseline, true);
  const trigger = report.cases[0].trigger[0];
  assert.equal(trigger.rate, 1);
  // Mock returns skillsUsed: skills, so with skills:[] the baseline never triggers.
  assert.equal(trigger.baselineRate, 0);
  assert.equal(trigger.lift, 1);
  // Calls: 2 with skill + 1 no-skill baseline = 3 runTrial invocations.
  const calls = fs.readFileSync(callLog, 'utf8').trim().split(/\r?\n/).map((line) => JSON.parse(line));
  assert.equal(calls.length, 3);
  assert.equal(calls.filter((c) => c.skills.length === 1 && c.skills[0] === 'sc-model').length, 2);
  const baselineCalls = calls.filter((c) => c.skills.length === 0);
  assert.equal(baselineCalls.length, 1);
  assert.equal(baselineCalls[0].blind, true, 'baseline trial must be blind');
});

test('failed trigger exits 1; baseline failure reports baselineRate 0 and lift 0', () => {
  resetFixtures();
  fs.writeFileSync(mockAdapter, 'export async function runTrial() { return { output: "", trace: [], skillsUsed: ["other"] }; }');
  const fail = run(['--root', tmp, '--adapter', mockAdapter, '--tier', '2.5', '--trials', '1']);
  assert.equal(fail.code, 1, `exit ${fail.code}`);

  const failBaseline = run(['--root', tmp, '--adapter', mockAdapter, '--tier', '2.5', '--trials', '1', '--baseline', '--json']);
  assert.equal(failBaseline.code, 1);
  const report = JSON.parse(failBaseline.out);
  assert.equal(report.cases[0].trigger[0].rate, 0);
  assert.equal(report.cases[0].trigger[0].baselineRate, 0);
  assert.equal(report.cases[0].trigger[0].lift, 0);
});
