import { assurance } from './assurance.mjs';
import { repairBudget, repairPause } from './repair-budget.mjs';
import { efficiency } from './efficiency.mjs';
import { learning } from './events.mjs';
import { discover } from './discovery.mjs';
import { artifacts } from './artifacts.mjs';
import { continuation } from './continuation.mjs';
import { steer } from './steering.mjs';
import { report } from './report.mjs';
import { advise, isEngineeringPlan, recovery } from '../../advice.mjs';
import { dispatch, taskGoal } from './dispatch.mjs';
import { expansionAdvice } from '../../../craft-usage/trace-report.ts';
import { taskSignals } from 'craft-common-base/trace';
import { usageObservation } from './outcomes.mjs';
import { runVerify } from '../craft-verify.mjs';
import { productStatus } from './delivery.mjs';
import { registry, checkOwner, sameWorktree } from './continuity.mjs';
import { evaluateDeliveryEvidence, readTaskEvidence, recordTaskEvidence } from './task-state.mjs';
import { requireInput, safePath } from './tool-cli.mjs';
import { digest, git } from './worktree-snapshot.mjs';

// Only stage trusted, explicitly mapped test paths. Never interpret a command from a report.
function nextAction(root, taskId, evidence = evaluateDeliveryEvidence(root, { taskId })) {
  const { taskState, fingerprint, checks } = evidence;
  if (!taskState.effectiveApproved) return { action: 'plan' };
  const { task } = taskState;
  const { mode } = task;
  const pause = repairPause(task);
  if (pause) return pause;
  if (evidence.breakerTripped) return { action: 'hand_off', mode };
  if (!fingerprint.ok) return { action: 'resolve_blocker', reason: 'unknown_target', mode };
  if (!task.acceptanceItems.length) return { action: 'define_acceptance', mode };
  if (taskGoal(task).constraints.includes('read_only')) return { action: 'check_read_only', mode };
  const stage = evidence.stage;
  if (evidence.blockingCheck?.name === 'requirements_source') {
    return { action: 'revise_scope', mode, reason: evidence.blockingCheck.reason };
  }
  if (evidence.blockingCheck?.name === 'scope') return { action: 'revise_scope', mode };
  if (stage?.stage === 'deliver') return { action: 'deliver', mode, stage };
  if (stage?.before) return { action: stage.stage, mode, stage };
  if (fingerprint.clean) return { action: 'implement', mode };
  if (evidence.blockingCheck?.name === 'implement') {
    return { action: 'implement', mode, missing: evidence.blockingCheck.missing };
  }
  const scope = new Set(task.scopeFiles);
  if (fingerprint.files.some((file) => !scope.has(file))) return { action: 'revise_scope', mode };
  if (task.lifecycle && evidence.fileClasses.isPureDocs) {
    const pending = evidence.blockingCheck;
    if (!pending) return { action: 'acceptance_gate', mode };
    if (pending.name === stage?.stage) return { action: stage.stage, mode, stage };
    return { action: pending.status === 'fail' ? 'repair' : pending.name, mode, reason: pending.reason };
  }
  const status = productStatus(root, taskId, fingerprint);
  if (!status.author || evidence.blockingCheck?.name === 'map') return { action: 'map', mode };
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
    return { ...step(runnable ? 'verify' : 'verify_external', checks.verify.status === 'pass'
      ? 'missing_test_or_execution_link' : checks.verify.reason),
    tests };
  }
  if (stage && evidence.blockingCheck?.name === stage.stage) return { action: stage.stage, mode, stage };
  if (evidence.blockingCheck && evidence.blockingCheck.name !== 'qa') {
    const { name, reason, status: result } = evidence.blockingCheck;
    return step(result === 'fail' ? 'repair' : name, reason);
  }
  if (status.rows.some((row) => row.qa?.result === 'fail')) return step('repair', 'qa_failed');
  if (status.rows.some((row) => row.qa?.result === 'blocked')) return step('resolve_blocker', 'qa_blocked');
  return step(status.ready ? 'acceptance_gate' : 'qa');
}

function unplanned(root, taskId) {
  requireInput(!readTaskEvidence(root, 'drive', { taskId })?.fileRequired,
    'Use drive or manual run with the current planning file');
}

export function advance(root, taskId, expected, ctxUseId, checkPlan) {
  const next = nextAction(root, taskId);
  if (expected === undefined || next.action === 'pause') return next;
  requireInput(next.action === 'verify' && expected === next.binding, 'Expected current verification binding');
  if (!checkPlan) unplanned(root, taskId);
  const validate = deliveryGuard(root, taskId);
  requireInput(!tokenBudget()?.stop, 'Insufficient budget');
  const state = evaluateDeliveryEvidence(root, { taskId });
  const { files } = state.fingerprint;
  const protection = artifacts(root, state.taskState.task.scopeFiles, files);
  requireInput(!protection.blocked, 'Inspect task artifacts');
  for (const file of next.tests) safePath(root, file);
  validate();
  checkPlan?.();
  const result = runVerify({
    root,
    taskId,
    ...(state.fingerprint.scope === 'commit' ? { scope: 'commit', base: state.fingerprint.baseSha } : {}),
    ctxUseId,
    mode: 'test',
    antiGaming: true,
    command: `node --test ${next.tests.join(' ')}`,
  }, { beforePersist: () => {
    validate();
    checkPlan?.();
  } });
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
export function deliveryGuard(root, taskId, owner = process.env.SC_SESSION_ID) {
  requireInput(process.env.SC_DELIVERY_RUN !== 'off', 'Delivery run disabled');
  const originalBranch = git(root, 'branch', '--show-current');
  let registered = false;
  const validateOwner = () => {
    const branch = git(root, 'branch', '--show-current');
    const matches = registry(root).filter(row => !row.archivedAt &&
      (row.branch === branch || sameWorktree(row.worktreePath, root)));
    requireInput(branch === originalBranch && matches.length <= 1 && (!registered || matches.length),
      'Worktree registration changed');
    if (!matches.length) return;
    registered = true;
    const [row] = matches;
    requireInput(row.branch === branch && row.taskId === taskId && sameWorktree(row.worktreePath, root) &&
      owner && Date.parse(row.lease?.until) > Date.now(),
    'Revalidate task ownership and renew lease');
    checkOwner(root, owner);
  };
  validateOwner();
  return validateOwner;
}

export function prepareMapped(root, taskId) {
  const validateOwner = deliveryGuard(root, taskId);
  const next = nextAction(root, taskId);
  if (next.action === 'verify') {
    unplanned(root, taskId);
    for (const file of next.tests) safePath(root, file);
  }
  return { ...next, validateOwner };
}

function readPlan(root, file) {
  if (file === undefined) return undefined;
  const evidence = report(root, file);
  requireInput(isEngineeringPlan(evidence), 'Expected an engineering plan. Use the advice CLI for goal checks.');
  return evidence;
}

export function runDelivery(root, taskId, expected, ctxUseId, file) {
  const evidence = readPlan(root, file);
  if (evidence?.flows !== undefined) {
    return planned(root, taskId, expected, ctxUseId, file, 'manual', evidence);
  }
  return runStep(root, taskId, expected, ctxUseId, evidence);
}

function runStep(root, taskId, expected, ctxUseId, evidence, checkPlan) {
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
  if (evidence !== undefined) requireInput(expected === undefined, 'Planning cannot execute mapped tests');
  let verificationExit;
  if (expected !== undefined) {
    ({ verificationExit } = advance(root, taskId, expected, ctxUseId, checkPlan));
    state = evaluateDeliveryEvidence(root, { taskId });
    validateOwner();
  }
  let planning;
  let flows;
  let runtime;
  const revision = digest(JSON.stringify([
    state.fingerprint.headSha, state.fingerprint.digest, state.taskState.task?.planHash,
  ]));
  if (evidence !== undefined) {
    requireInput(state.fingerprint.ok && evidence.task === taskId && evidence.revision === revision,
      'Refresh task evidence');
    flows = evidence.flows;
    runtime = evidence.runtime;
    planning = { ...advise(evidence), evidenceDigest: digest(JSON.stringify(evidence)) };
  }
  const next = nextAction(root, taskId, state);
  if (next.action === 'pause') return { ...next, verificationExit };
  const fp = state.fingerprint;
  const gaps = Object.entries(state.checks)
    .filter(([, check]) => ['fail', 'unverified'].includes(check.status)).map(([key]) => key);
  const result = { ...next, gaps, verificationExit, revision, planning, stop: 'host', repairBudget:repairBudget(state.taskState.task) };
  if (!state.taskState.effectiveApproved || !fp.ok || !taskId) return result;

  const { task } = state.taskState;
  const protection = artifacts(root, task.scopeFiles, fp.files, flows);
  const previous = readTaskEvidence(root, 'run', { taskId });
  const key = digest(JSON.stringify([fp.headSha, fp.digest, task.planVersion, next, gaps,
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
  const steering = steer(root, task, collaboration, failures, budget);
  const params = {
    runtime,
    signals: collaboration.signals,
    files: fp.files,
    action: next.action,
    reason: next.reason,
    signature: state.checks.verify.receipt?.diffHash === fp.digest
      ? state.checks.verify.receipt.signature : undefined,
    strategy: steering.strategy.route,
    failures,
    blocked: protection.blocked,
    budget,
  };
  const { impact, ...analysis } = dispatch(root, task, params);
  if (analysis.status === 'complete') {
    const context = { ...params,
      analysis,
      impact,
      revision,
      validateOwner,
      fingerprint: fp,
      approved: true,
      checks: state.checks };
    result.assurance = assurance(root, task, context);
    result.efficiency = efficiency(root, task, context);
    if (analysis.knowledge) result.learning = learning(root, task, context);
  }
  const cursor = continuation(root, state, next, budget, failures, protection, validateOwner);
  const guidance = discover(task.planSummary, collaboration.signals);
  return { ...result,
    protection,
    guidance,
    continuation: cursor,
    failures,
    budget,
    collaboration,
    impact,
    optimization,
    analysis,
    steering,
    recommendation: recovery({ ...result, failures }) };
}

// Re-evaluate the requested scope before consuming a reviewed verification binding.
// No command, test name or permission is accepted from the optional planning file.
export function driveDelivery(root, taskId, expected, ctxUseId, file) {
  return planned(root, taskId, expected, ctxUseId, file, 'auto');
}

function planned(root, taskId, expected, ctxUseId, file, mode, evidence) {
  const current = evaluateDeliveryEvidence(root, { taskId });
  requireInput(current.taskState.effectiveApproved && current.taskState.task.mode === mode,
    `Expected an approved ${mode} task`);
  const prior = readTaskEvidence(root, 'drive', { taskId });
  if (prior?.fileRequired && file === undefined) {
    requireInput(false, 'Refresh drive binding with the current planning file');
  }
  if (file !== undefined) {
    deliveryGuard(root, taskId);
    evidence ??= readPlan(root, file);
    if (!prior?.fileRequired) {
      recordTaskEvidence(root, 'drive', { fileRequired: true }, { taskId });
      requireInput(readTaskEvidence(root, 'drive', { taskId })?.fileRequired, 'Drive checkpoint unavailable');
    }
  }
  const step = runStep(root, taskId, undefined, ctxUseId, evidence);
  if (step.action === 'pause') return step;
  const { planning, protection } = step;
  if (protection?.blocked) {
    return { ...step, action: 'inspect_artifacts', pending: step.action, binding: undefined, code: 3 };
  }
  const retention = planning?.analysis.slim;
  if (retention && (retention.missing.length || retention.changed.length)) {
    return { ...step, action: 'restore_context', pending: step.action, binding: undefined, code: 3 };
  }
  if (planning && (planning.steps.length || planning.unavailable.length)) {
    return { ...step, action: 'resolve_plan', pending: step.action, binding: undefined, code: 3 };
  }
  if (step.action !== 'verify') {
    requireInput(expected === undefined, 'No current verification binding');
    return step;
  }
  const binding = digest(JSON.stringify([
    'drive', mode, step.binding, step.revision, planning, protection.binding,
  ]));
  if (expected === undefined) return { ...step, binding };
  requireInput(expected === binding, 'Refresh drive binding');
  const checkPlan = () => {
    if (planning) {
      const evidence = report(root, file);
      const currentDigest = digest(JSON.stringify(evidence));
      const { scopeFiles } = current.taskState.task;
      const inspected = artifacts(root, scopeFiles, current.fingerprint.files, evidence.flows);
      requireInput(inspected.binding === protection.binding && !inspected.blocked, 'Refresh artifact binding');
      requireInput(currentDigest === planning.evidenceDigest, 'Refresh drive binding');
    }
  };
  checkPlan();
  const after = runStep(root, taskId, step.binding, ctxUseId, undefined, checkPlan);
  checkPlan();
  return { ...after, previousAction: step.action };
}
