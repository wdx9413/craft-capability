import { steer } from './steering.mjs';
import { report } from './report.mjs';
import { advise, recovery } from '../../advice.mjs';
import { proposeTests } from './scoped-impact.mjs';
import { expansionAdvice } from '../../../craft-usage/trace-report.ts';
import { taskSignals } from 'craft-common-base/trace';
import { usageObservation } from './outcomes.mjs';
import { runVerify } from '../craft-verify.mjs';
import { productStatus } from './delivery.mjs';
import { registry, checkOwner } from './continuity.mjs';
import { evaluateDeliveryEvidence, readTaskEvidence, recordTaskEvidence } from './task-state.mjs';
import { requireInput, safePath } from './tool-cli.mjs';
import { digest, git } from './worktree-snapshot.mjs';

// Only stage trusted, explicitly mapped test paths. Never interpret a command from a report.
function nextAction(root, taskId, evidence = evaluateDeliveryEvidence(root, { taskId })) {
  const { taskState, fingerprint, checks } = evidence;
  if (!taskState.effectiveApproved) return { action: 'plan' };
  const { task } = taskState;
  const { mode } = task;
  if (evidence.breakerTripped) return { action: 'hand_off', mode };
  if (!fingerprint.ok) return { action: 'resolve_blocker', reason: 'unknown_target', mode };
  if (!task.acceptanceItems.length) return { action: 'define_acceptance', mode };
  if (fingerprint.clean) return { action: 'implement', mode };
  const scope = new Set(task.scopeFiles);
  if (fingerprint.files.some((file) => !scope.has(file))) return { action: 'revise_scope', mode };
  const status = productStatus(root, taskId, fingerprint);
  if (!status.author) return { action: 'map', mode };
  const tests = [...new Set(status.rows.flatMap((row) => row.tests))].sort();
  const binding = digest(JSON.stringify([taskId, task.planHash, task.planVersion, mode,
    fingerprint.headSha, fingerprint.digest, tests]));
  const step = (action, reason) => ({ action, mode, binding, reason });
  if (checks.verify.status === 'fail' && checks.verify.receipt.diffHash === fingerprint.digest) {
    return step('repair', checks.verify.reason);
  }
  if (!status.verification || checks.verify.status === 'unverified') {
    const runnable = checks.verify.status !== 'pass'
      && tests.every((file) => scope.has(file) && /^[\w][\w./-]*\.[cm]?js$/u.test(file));
    return { ...step(runnable ? 'verify' : 'verify_external', checks.verify.reason), tests };
  }
  if (evidence.blockingCheck) {
    const { name, reason, status: result } = evidence.blockingCheck;
    return step(result === 'fail' ? 'repair' : name, reason);
  }
  if (status.rows.some((row) => row.qa?.result === 'fail')) return step('repair', 'qa_failed');
  if (status.rows.some((row) => row.qa?.result === 'blocked')) return step('resolve_blocker', 'qa_blocked');
  return step(status.ready ? 'acceptance_gate' : 'qa');
}

export function advance(root, taskId, expected, ctxUseId, beforePersist) {
  const next = nextAction(root, taskId);
  if (expected === undefined) return next;
  requireInput(next.action === 'verify' && expected === next.binding, 'Expected current verification binding');
  for (const file of next.tests) safePath(root, file);
  const result = runVerify({
    root,
    taskId,
    ctxUseId,
    mode: 'test',
    antiGaming: true,
    command: `node --test ${next.tests.join(' ')}`,
  }, { beforePersist });
  return { ...nextAction(root, taskId), verificationExit: result.exitCode };
}

// Only the host can supply a current cumulative total. Advisory providers never set limits.
function tokenBudget() {
  const { SC_TOKEN_LIMIT: cap, SC_TOKEN_USED: count } = process.env;
  if (cap === undefined) return undefined;
  const limit = Number(cap);
  requireInput(Number.isSafeInteger(limit) && limit > 0, 'Invalid SC_TOKEN_LIMIT');
  const used = Number(count);
  if (!count?.trim() || !Number.isSafeInteger(used) || used < 0) return { limit, stop: 'usage_unknown' };
  if (used >= limit) return { limit, used, stop: 'budget' };
  return { limit, used, warning: used >= limit * 0.8 };
}

// A host resumes after each agent-owned step. Only an exact, trusted test
// binding may cross the boundary from observation into local execution.
function deliveryGuard(root, taskId) {
  requireInput(process.env.SC_DELIVERY_RUN !== 'off', 'Delivery run disabled');
  const originalBranch = git(root, 'branch', '--show-current');
  let registered = false;
  const validateOwner = () => {
    const branch = git(root, 'branch', '--show-current');
    const matches = registry(root).filter(row => !row.archivedAt &&
      (row.branch === branch || row.worktreePath === root));
    requireInput(branch === originalBranch && matches.length <= 1 && (!registered || matches.length),
      'Worktree registration changed');
    if (!matches.length) return;
    registered = true;
    const [row] = matches;
    requireInput(row.branch === branch && row.taskId === taskId && row.worktreePath === root &&
      process.env.SC_SESSION_ID && Date.parse(row.lease?.until) > Date.now(),
    'Revalidate task ownership and renew lease');
    checkOwner(root, process.env.SC_SESSION_ID);
  };
  validateOwner();
  return validateOwner;
}

export function prepareMapped(root, taskId) {
  const validateOwner = deliveryGuard(root, taskId);
  const next = nextAction(root, taskId);
  if (next.action === 'verify') {
    for (const file of next.tests) safePath(root, file);
  }
  return { ...next, validateOwner };
}

export function runDelivery(root, taskId, expected, ctxUseId, file, checkPlan) {
  const validateOwner = deliveryGuard(root, taskId);
  let state = evaluateDeliveryEvidence(root, { taskId });
  validateOwner();
  const budget = tokenBudget();
  if (budget?.stop) {
    const pending = nextAction(root, taskId, state).action;
    const key = digest(JSON.stringify([budget, pending, state.fingerprint.digest, state.taskState.task?.planHash]));
    if (state.taskState.effectiveApproved && readTaskEvidence(root, 'budget', { taskId })?.key !== key) {
      validateOwner();
      recordTaskEvidence(root, 'budget', { ...budget, pending, key }, { taskId });
      requireInput(readTaskEvidence(root, 'budget', { taskId })?.key === key, 'Budget checkpoint unavailable');
    }
    return { code: 3, action: 'pause', pending, ...budget };
  }
  if (file !== undefined) requireInput(expected === undefined, 'Planning cannot execute mapped tests');
  let verificationExit;
  if (expected !== undefined) {
    ({ verificationExit } = advance(root, taskId, expected, ctxUseId, () => {
      validateOwner();
      checkPlan?.();
    }));
    state = evaluateDeliveryEvidence(root, { taskId });
    validateOwner();
  }
  let planning;
  const revision = digest(JSON.stringify([
    state.fingerprint.headSha, state.fingerprint.digest, state.taskState.task?.planHash,
  ]));
  if (file !== undefined) {
    const evidence = report(root, file);
    requireInput(state.fingerprint.ok && evidence.task === taskId && evidence.revision === revision,
      'Refresh task evidence');
    planning = { ...advise(evidence), evidenceDigest: digest(JSON.stringify(evidence)) };
  }
  const next = nextAction(root, taskId, state);
  const fp = state.fingerprint;
  const gaps = Object.entries(state.checks)
    .filter(([, check]) => ['fail', 'unverified'].includes(check.status)).map(([key]) => key);
  const result = { ...next, gaps, verificationExit, revision, planning, stop: 'host' };
  if (!state.taskState.effectiveApproved || !fp.ok || !taskId) return result;

  const previous = readTaskEvidence(root, 'run', { taskId });
  const key = digest(JSON.stringify([fp.headSha, fp.digest, state.taskState.task.planVersion, next, gaps,
    Object.values(state.checks).map(check => check.receipt)]));
  const unchanged = previous?.key === key;
  let failure = previous?.failure;
  let failures = previous?.failures ?? 0;
  if (state.breakerTripped) {
    failures = 3;
  } else if (!unchanged && next.action === 'repair') {
    const reason = next.reason;
    failures = failure === reason ? failures + 1 : 1;
    failure = reason;
  } else if (['coverage', 'review', 'qa', 'acceptance_gate'].includes(next.action)) {
    failure = null;
    failures = 0;
  }
  if (!unchanged) {
    validateOwner();
    recordTaskEvidence(root, 'run', { key, failure, failures, diffHash: fp.digest, action: next.action }, { taskId });
    requireInput(readTaskEvidence(root, 'run', { taskId })?.key === key, 'Run checkpoint unavailable');
  }
  if (unchanged) result.stop = 'no_progress';
  if (state.breakerTripped || (failures >= 3 && next.action === 'repair')) result.stop = 'rediagnose';
  const collaboration = taskSignals(root, taskId, {}, usageObservation(root, taskId));
  const counts = collaboration.signals.compression.counts;
  const optimization = process.env.SC_USAGE_ADVICE === 'off'
    ? undefined : expansionAdvice(counts?.expansions, counts?.expandedChars);
  const impact = next.action === 'map'
    ? proposeTests(root, state.taskState.task.scopeFiles, fp.files) : undefined;
  return { ...result,
    failures,
    budget,
    collaboration,
    impact,
    optimization,
    steering: steer(root, state.taskState.task, collaboration, failures, budget),
    recommendation: recovery({ ...result, failures }) };
}

// Re-evaluate the requested scope before consuming a reviewed verification binding.
// No command, test name or permission is accepted from the optional planning file.
export function driveDelivery(root, taskId, expected, ctxUseId, file) {
  const current = evaluateDeliveryEvidence(root, { taskId });
  requireInput(current.taskState.effectiveApproved && current.taskState.task.mode === 'auto',
    'Expected an approved auto task');
  const prior = readTaskEvidence(root, 'drive', { taskId });
  if (prior?.fileRequired && file === undefined) {
    requireInput(false, 'Refresh drive binding with the current planning file');
  }
  if (file !== undefined && !prior?.fileRequired) {
    deliveryGuard(root, taskId);
    recordTaskEvidence(root, 'drive', { fileRequired: true }, { taskId });
    requireInput(readTaskEvidence(root, 'drive', { taskId })?.fileRequired, 'Drive checkpoint unavailable');
  }
  const step = runDelivery(root, taskId, undefined, ctxUseId, file);
  if (step.action === 'pause') return step;
  const { planning } = step;
  if (planning && (planning.steps.length || planning.unavailable.length)) {
    return { ...step, action: 'resolve_plan', pending: step.action, binding: undefined, code: 3 };
  }
  if (step.action !== 'verify') {
    requireInput(expected === undefined, 'No current verification binding');
    return step;
  }
  const binding = digest(JSON.stringify(['drive', step.binding, step.revision, planning]));
  if (expected === undefined) return { ...step, binding };
  requireInput(expected === binding, 'Refresh drive binding');
  const checkPlan = () => {
    if (planning) {
      const currentDigest = digest(JSON.stringify(report(root, file)));
      requireInput(currentDigest === planning.evidenceDigest, 'Refresh drive binding');
    }
  };
  checkPlan();
  const after = runDelivery(root, taskId, step.binding, ctxUseId, undefined, checkPlan);
  checkPlan();
  return { ...after, previousAction: step.action };
}
