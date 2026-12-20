import { runVerify } from '../craft-verify.mjs';
import { productStatus } from './delivery.mjs';
import { evaluateDeliveryEvidence } from './task-state.mjs';
import { requireInput, safePath } from './tool-cli.mjs';
import { digest } from './worktree-snapshot.mjs';

// Only stage trusted, explicitly mapped test paths. Never interpret a command from a report.
function nextAction(root, taskId) {
  const evidence = evaluateDeliveryEvidence(root, { taskId });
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

export function advance(root, taskId, expected, ctxUseId) {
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
  });
  return { ...nextAction(root, taskId), verificationExit: result.exitCode };
}
