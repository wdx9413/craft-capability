import { readTaskEvidence, recordTaskEvidence } from './task-state.mjs';
import { requireInput } from './tool-cli.mjs';
import { digest } from './worktree-snapshot.mjs';

// A resumable cursor is a hint, never a receipt for a completed gate.
export function continuation(root, state, next, budget, failures, protection, validateOwner) {
  const { task } = state.taskState;
  const { taskId } = task;
  const fp = state.fingerprint;
  const previous = readTaskEvidence(root, 'cursor', { taskId });
  const revision = digest(JSON.stringify([fp.branch, fp.headSha, fp.digest, task.planVersion]));
  const gates = Object.entries(state.checks).map(([name, row]) => [name, row.status]);
  const key = digest(JSON.stringify([
    revision, next.action, gates, protection.binding, failures, budget?.warning,
  ]));
  const resume = previous && previous.revision !== revision ? 'revalidate' : 'continue';
  let checkpoint = 'current';
  if (previous?.key !== key) {
    validateOwner();
    recordTaskEvidence(root, 'cursor', {
      key, revision, gates, action: next.action, failures, diffHash: fp.digest,
    }, { taskId });
    requireInput(readTaskEvidence(root, 'cursor', { taskId })?.key === key, 'Checkpoint unavailable');
    checkpoint = 'saved';
  }

  const steps = [];
  if (protection.blocked) steps.push('inspect_artifacts');
  if (failures >= 2) steps.push('change_hypothesis');
  if (budget?.warning) steps.push('compact_with_checkpoint');
  steps.push(next.action);
  return { resume, checkpoint, steps, acceptanceCount: task.acceptanceItems.length };
}
