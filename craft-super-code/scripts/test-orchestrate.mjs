#!/usr/bin/env node
/**
 * test-orchestrate.mjs — fixture tests for scripts/orchestrate.mjs.
 *
 * Covers: plan validation (duplicate/cycle/missing fields, baseBranch,
 * verifier/merger references), init, next (frontier + limit), claim /
 * heartbeat / release leases, legal transitions, handoff existence,
 * pathsAllowed enforcement, the verifier gate, expected-version conflicts,
 * status and render.
 */

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const script = path.join(here, 'orchestrate.mjs');

class UsageError extends Error {}

function run(args) {
  try {
    const stdout = execFileSync(process.execPath, [script, ...args], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    return { code: 0, stdout, stderr: '' };
  } catch (err) {
    return {
      code: typeof err.status === 'number' ? err.status : 2,
      stdout: String(err.stdout || ''),
      stderr: String(err.stderr || ''),
    };
  }
}

function writePlan(dir, plan, overrides) {
  fs.mkdirSync(dir, { recursive: true });
  const p = path.join(dir, 'plan.json');
  fs.writeFileSync(p, JSON.stringify(withEligibility({ ...plan, ...(overrides || {}) }), null, 2));
  return p;
}

const ELIGIBILITY = {
  userOptedIn: true,
  specConfirmed: true,
  seamConfirmed: true,
  ticketGraphConfirmed: true,
  independentWork: true,
  acceptHigherCost: true,
  finalReviewOwner: 'human',
};

function withEligibility(plan) {
  return { schema: 2, ...plan, eligibility: { ...ELIGIBILITY, ...(plan.eligibility || {}) } };
}

function writeHandoff(ws, id) {
  const file = path.join(ws, 'handoffs', `${id}.md`);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `# ${id} handoff\n\nDone.\n`);
  return file;
}

function main() {
  const args = process.argv.slice(2);
  if (args.includes('--help') || args.includes('-h')) {
    console.log('test-orchestrate.mjs — fixture tests for orchestrate.mjs');
    return;
  }
  for (const arg of args) if (arg !== '--verbose') throw new UsageError(`unknown argument: ${arg}`);

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sc-orch-'));
  const results = [];
  const record = (name, ok, detail) => {
    results.push({ name, ok });
    console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${ok ? '' : ` — ${detail || ''}`}`);
  };

  const goodPlan = {
    schema: 2,
    goal: '加退款状态',
    baseBranch: 'main',
    integrationBranch: 'feature/refund',
    maxConcurrency: 2,
    tasks: [
      { id: 'T1', type: 'worker', scopedGoal: '实现退款', pathsAllowed: ['src/refund/**'], acceptance: ['测试通过'], blockedBy: [] },
      { id: 'T2', type: 'worker', scopedGoal: '实现 UI', pathsAllowed: ['src/ui/**'], acceptance: ['页面可用'], blockedBy: [] },
      { id: 'T3', type: 'verifier', verifies: 'T1', scopedGoal: '核对 T1', acceptance: ['逐条核对'], blockedBy: ['T1'] },
      { id: 'T4', type: 'worker', scopedGoal: '接线退款入口', pathsAllowed: ['src/checkout/**'], acceptance: ['入口可用'], blockedBy: ['T1'] },
      { id: 'T5', type: 'merger', merges: ['T1', 'T2'], scopedGoal: '合并到集成分支', acceptance: ['合并无冲突'], blockedBy: ['T1', 'T2', 'T3'] },
    ],
  };

  try {
    const dir = path.join(tmp, 'good');
    const planPath = writePlan(dir, goodPlan);
    const valid = run(['validate', '--plan', planPath]);
    record('valid plan passes', valid.code === 0, valid.stderr);
    const validJson = JSON.parse(valid.stdout);
    record('valid plan has no errors', validJson.errors.length === 0, JSON.stringify(validJson.errors));

    const ws = path.join(dir, 'ws');
    const init = run(['init', '--plan', planPath, '--workspace', ws]);
    record('init succeeds', init.code === 0, init.stderr);
    record('init writes plan and state', fs.existsSync(path.join(ws, 'plan.json')) && fs.existsSync(path.join(ws, 'state.json')));
    record('init creates handoffs dir', fs.existsSync(path.join(ws, 'handoffs')));
    const initialState = JSON.parse(fs.readFileSync(path.join(ws, 'state.json'), 'utf8'));
    record('state uses schema 2 and version 1', initialState.schema === 2 && initialState.version === 1, JSON.stringify(initialState));

    const next1 = JSON.parse(run(['next', '--workspace', ws]).stdout);
    record('next lists independent workers', next1.count === 2 && next1.runnable.every((t) => t.type === 'worker'), JSON.stringify(next1));
    record('next respects maxConcurrency', next1.runnable.length <= 2);
    record('next excludes dependents before deps', !next1.runnable.some((t) => ['T3', 'T4', 'T5'].includes(t.id)));

    // Claim / lease lifecycle.
    const claimT1 = run(['claim', '--workspace', ws, '--task', 'T1', '--owner', 'worker-a', '--ttl-seconds', '60']);
    record('claim leases a runnable task', claimT1.code === 0, claimT1.stderr);
    const claimSame = run(['claim', '--workspace', ws, '--task', 'T1', '--owner', 'worker-a']);
    record('claim by same owner is idempotent', claimSame.code === 0 && JSON.parse(claimSame.stdout).idempotent === true, claimSame.stdout || claimSame.stderr);
    const claimOther = run(['claim', '--workspace', ws, '--task', 'T1', '--owner', 'worker-b']);
    record('claim by another owner is refused', claimOther.code === 1, `exit ${claimOther.code}`);
    const nextAfterClaim = JSON.parse(run(['next', '--workspace', ws]).stdout);
    record('next excludes a leased task', !nextAfterClaim.runnable.some((t) => t.id === 'T1'), JSON.stringify(nextAfterClaim.runnable));

    const heartbeat = run(['heartbeat', '--workspace', ws, '--task', 'T1', '--owner', 'worker-a', '--ttl-seconds', '120']);
    record('heartbeat renews the lease', heartbeat.code === 0 && JSON.parse(heartbeat.stdout).lease, heartbeat.stderr);
    const release = run(['release', '--workspace', ws, '--task', 'T1', '--owner', 'worker-a']);
    record('release returns the task to pending', release.code === 0 && JSON.parse(release.stdout).status === 'pending', release.stderr);
    const nextAfterRelease = JSON.parse(run(['next', '--workspace', ws]).stdout);
    record('released task is runnable again', nextAfterRelease.runnable.some((t) => t.id === 'T1'), JSON.stringify(nextAfterRelease.runnable));

    // Done requires a real handoff and changed files within pathsAllowed.
    run(['claim', '--workspace', ws, '--task', 'T1', '--owner', 'worker-a']);
    const doneNoHandoff = run(['record', '--workspace', ws, '--task', 'T1', '--status', 'done', '--owner', 'worker-a']);
    record('done without handoff is refused', doneNoHandoff.code === 1, `exit ${doneNoHandoff.code}`);

    const handoffT1 = writeHandoff(ws, 'T1');
    const doneNoFiles = run(['record', '--workspace', ws, '--task', 'T1', '--status', 'done', '--owner', 'worker-a', '--handoff', handoffT1]);
    record('done without changed-files is refused when pathsAllowed is set', doneNoFiles.code === 1, `exit ${doneNoFiles.code}`);

    const outside = run(['record', '--workspace', ws, '--task', 'T1', '--status', 'done', '--owner', 'worker-a', '--handoff', handoffT1, '--changed-files', 'src/other/x.ts']);
    record('done with a file outside pathsAllowed is refused', outside.code === 1, `exit ${outside.code}`);

    const doneT1 = run(['record', '--workspace', ws, '--task', 'T1', '--status', 'done', '--owner', 'worker-a', '--handoff', handoffT1, '--changed-files', 'src/refund/refund.ts']);
    record('done with allowed files succeeds', doneT1.code === 0, doneT1.stderr);

    // Verifier gate: T4 depends on T1 but must wait for T3.
    const nextAfterT1 = JSON.parse(run(['next', '--workspace', ws]).stdout);
    record('verifier becomes runnable after worker done', nextAfterT1.runnable.some((t) => t.id === 'T3'), JSON.stringify(nextAfterT1.runnable));
    record('dependent waits for the verifier, not just the worker', !nextAfterT1.runnable.some((t) => t.id === 'T4'), JSON.stringify(nextAfterT1.runnable));

    const statusMid = JSON.parse(run(['status', '--workspace', ws]).stdout);
    record('status reports verification pending', statusMid.verificationPending.some((v) => v.id === 'T1' && v.waitingFor.includes('T3')), JSON.stringify(statusMid));

    const handoffT3 = writeHandoff(ws, 'T3');
    const claimT3 = run(['claim', '--workspace', ws, '--task', 'T3', '--owner', 'verifier-a']);
    record('verifier can be claimed', claimT3.code === 0, claimT3.stderr);
    const doneT3 = run(['record', '--workspace', ws, '--task', 'T3', '--status', 'done', '--owner', 'verifier-a', '--handoff', handoffT3]);
    record('verifier can be marked done', doneT3.code === 0, doneT3.stderr);
    const nextAfterT3 = JSON.parse(run(['next', '--workspace', ws]).stdout);
    record('dependent becomes runnable after verifier done', nextAfterT3.runnable.some((t) => t.id === 'T4'), JSON.stringify(nextAfterT3.runnable));

    // Transition guard: done is terminal.
    const reopen = run(['record', '--workspace', ws, '--task', 'T1', '--status', 'running', '--force']);
    record('done task cannot be reopened', reopen.code === 1, `exit ${reopen.code}`);

    // Failed -> running retry.
    run(['claim', '--workspace', ws, '--task', 'T2', '--owner', 'worker-b']);
    const failed = run(['record', '--workspace', ws, '--task', 'T2', '--status', 'failed', '--owner', 'worker-b', '--note', 'flaky test']);
    record('running task can fail with a note', failed.code === 0, failed.stderr);
    const retry = run(['claim', '--workspace', ws, '--task', 'T2', '--owner', 'worker-b']);
    record('failed task can be retried by claim', retry.code === 0, retry.stderr);

    // expected-version conflict.
    const version = JSON.parse(run(['status', '--workspace', ws]).stdout).version;
    const conflict = run(['record', '--workspace', ws, '--task', 'T2', '--status', 'failed', '--owner', 'worker-b', '--expected-version', '1']);
    record('stale expected-version is refused', conflict.code === 1 && version > 1, `exit ${conflict.code}`);

    // Unknown task.
    record('record unknown task refused', run(['record', '--workspace', ws, '--task', 'NOPE', '--status', 'failed']).code === 2);

    // Render sanitizes ids.
    const renderPlan = writePlan(path.join(tmp, 'render'), {
      schema: 2,
      goal: 'x',
      integrationBranch: 'feature/render',
      tasks: [{ id: 'T1 weird"id', type: 'worker', scopedGoal: 'x', acceptance: ['y'], blockedBy: [] }],
    });
    const renderWs = path.join(tmp, 'render', 'ws');
    run(['init', '--plan', renderPlan, '--workspace', renderWs]);
    const render = run(['render', '--workspace', renderWs]);
    record('render emits mermaid', render.stdout.includes('flowchart TD'), render.stdout);
    record('render sanitizes unsafe ids', !render.stdout.includes('T1 weird"id') && render.stdout.includes("weird'id"), render.stdout);

    // Invalid plans.
    const dupPath = writePlan(path.join(tmp, 'dup'), {
      goal: 'x',
      tasks: [
        { id: 'A', type: 'worker', scopedGoal: 'x', acceptance: ['y'], blockedBy: [] },
        { id: 'A', type: 'worker', scopedGoal: 'x', acceptance: ['y'], blockedBy: [] },
      ],
    });
    record('duplicate id rejected', run(['validate', '--plan', dupPath]).code === 1);

    const cyclePath = writePlan(path.join(tmp, 'cycle'), {
      goal: 'x',
      tasks: [
        { id: 'A', type: 'worker', scopedGoal: 'x', acceptance: ['y'], blockedBy: ['B'] },
        { id: 'B', type: 'worker', scopedGoal: 'x', acceptance: ['y'], blockedBy: ['A'] },
      ],
    });
    const cycle = run(['validate', '--plan', cyclePath]);
    record('dependency cycle rejected', cycle.code === 1 && cycle.stdout.includes('cycle'), cycle.stdout);

    const missingPath = writePlan(path.join(tmp, 'missing'), {
      goal: 'x',
      tasks: [{ id: 'A', type: 'worker', scopedGoal: 'x', blockedBy: [] }],
    });
    record('missing acceptance rejected', run(['validate', '--plan', missingPath]).code === 1);

    const badVerifierPath = writePlan(path.join(tmp, 'badverifier'), {
      goal: 'x',
      tasks: [{ id: 'A', type: 'verifier', verifies: 'NOPE', scopedGoal: 'x', acceptance: ['y'], blockedBy: [] }],
    });
    record('verifier referencing unknown task rejected', run(['validate', '--plan', badVerifierPath]).code === 1);

    const badBasePath = writePlan(path.join(tmp, 'badbase'), {
      goal: 'x',
      baseBranch: '',
      tasks: [{ id: 'A', type: 'worker', scopedGoal: 'x', acceptance: ['y'], blockedBy: [] }],
    });
    record('empty baseBranch rejected', run(['validate', '--plan', badBasePath]).code === 1);

    // Eligibility gates (ultracode-style opt-in).
    const badEligibilityPath = writePlan(path.join(tmp, 'badeligibility'), {
      goal: 'x',
      integrationBranch: 'feature/x',
      tasks: [{ id: 'A', type: 'worker', scopedGoal: 'x', acceptance: ['y'], blockedBy: [] }],
    }, { eligibility: { userOptedIn: false } });
    const badEligibility = run(['validate', '--plan', badEligibilityPath]);
    record('orchestration eligibility is opt-in', badEligibility.code === 1 && badEligibility.stdout.includes('userOptedIn'), badEligibility.stdout);
    const noIntegrationPath = writePlan(path.join(tmp, 'nointegration'), {
      goal: 'x',
      tasks: [{ id: 'A', type: 'worker', scopedGoal: 'x', acceptance: ['y'], blockedBy: [] }],
    });
    record('integrationBranch is required', run(['validate', '--plan', noIntegrationPath]).code === 1);

    const legacySchemaPath = writePlan(path.join(tmp, 'legacyschema'), {
      schema: 1,
      goal: 'x',
      integrationBranch: 'feature/x',
      tasks: [{ id: 'A', type: 'worker', scopedGoal: 'x', acceptance: ['y'], blockedBy: [] }],
    });
    record('legacy schema-1 plans are rejected', run(['validate', '--plan', legacySchemaPath]).code === 1 && run(['validate', '--plan', legacySchemaPath]).stdout.includes('plan.schema'), legacySchemaPath);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }

  const failed = results.filter((r) => !r.ok).length;
  console.log(`\n${results.length - failed}/${results.length} passed`);
  process.exitCode = failed === 0 ? 0 : 1;
}

try {
  main();
} catch (err) {
  if (err instanceof UsageError) {
    console.error(`test-orchestrate: ${err.message}`);
    process.exit(2);
  }
  console.error(`test-orchestrate: unexpected error: ${err && err.stack ? err.stack : err}`);
  process.exit(2);
}