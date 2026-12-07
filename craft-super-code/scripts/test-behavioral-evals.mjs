#!/usr/bin/env node
/**
 * test-behavioral-evals.mjs — fixture tests for run-behavioral-evals.mjs.
 *
 * Uses a mock adapter so no live agent is needed. Verifies:
 *   - dry-run produces a plan without an adapter
 *   - Tier 2.5 trigger rate calculation (pass and fail)
 *   - Tier 3 programmatic assertions (file_exists, file_contains, json_parses, trace)
 *   - manual assertions are reported as pending, not failed
 *   - runner exits 1 when an eval fails
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '..');
const runner = path.join(root, 'scripts', 'run-behavioral-evals.mjs');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sc-beh-test-'));
const mockAdapter = path.join(tmp, 'mock-adapter.mjs');
const mockCases = path.join(tmp, 'evals', 'cases');
fs.mkdirSync(mockCases, { recursive: true });

let results = [];
function record(name, ok, detail) {
  results.push({ name, ok });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${!ok && detail ? ` — ${detail}` : ''}`);
}

function run(args) {
  try {
    const out = execFileSync(process.execPath, [runner, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
    return { code: 0, out };
  } catch (e) {
    return { code: e.status ?? 2, out: String(e.stdout || ''), err: String(e.stderr || '') };
  }
}

try {
  // Write mock adapter that always reports the expected skill as used and
  // writes a known file for Tier 3.
  fs.writeFileSync(mockAdapter, [
    'export async function runTrial({ prompt, cwd, skills, timeout }) {',
    '  fs.writeFileSync(path.join(cwd, "artifact.json"), JSON.stringify({ ok: true }));',
    '  fs.writeFileSync(path.join(cwd, "state.md"), "State: Refunded");',
    '  return {',
    '    output: "SKILLS_USED: " + skills[0],',
    '    trace: [',
    '      { type: "test", data: { status: "red" } },',
    '      { type: "implement", data: { status: "green" } },',
    '    ],',
    '    skillsUsed: skills,',
    '  };',
    '}',
    'import fs from "node:fs";',
    'import path from "node:path";',
  ].join('\n'));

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

  // Dry-run.
  const dry = run(['--root', tmp, '--dry-run', '--json']);
  record('dry-run exits 0', dry.code === 0, dry.err);
  const dryPlan = JSON.parse(dry.out);
  record('dry-run lists 1 case', dryPlan.cases.length === 1);

  // Full run with mock adapter.
  const full = run(['--root', tmp, '--adapter', mockAdapter, '--tier', 'all', '--trials', '2', '--json']);
  record('full run reports incomplete with manual assertions', full.code === 1, full.err);
  const report = JSON.parse(full.out);
  record('all programmatic assertions pass', report.cases[0].output[0].assertions.filter((a) => a.ok !== null).every((a) => a.ok === true));
  record('trigger rate is 100%', report.cases[0].trigger[0].rate === 1);
  const assertions = report.cases[0].output[0].assertions;
  record('file_exists assertion works', assertions[0].ok === true);
  record('json_parses assertion works', assertions[1].ok === true);
  record('file_contains assertion works', assertions[2].ok === true);
  record('trace_order assertion works', assertions[3].ok === true);
  record('manual assertion is pending', assertions[4].ok === null);

  // Failure case: adapter reports wrong skill.
  fs.writeFileSync(mockAdapter, 'export async function runTrial() { return { output: "", trace: [], skillsUsed: ["other"] }; }');
  const fail = run(['--root', tmp, '--adapter', mockAdapter, '--tier', '2.5', '--trials', '1']);
  record('failed trigger exits 1', fail.code === 1, `exit ${fail.code}`);
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}

const failed = results.filter((r) => !r.ok).length;
console.log(`\n${results.length - failed}/${results.length} passed`);
process.exitCode = failed === 0 ? 0 : 1;
