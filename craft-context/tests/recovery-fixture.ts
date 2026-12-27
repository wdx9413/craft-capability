import { createHash } from 'node:crypto';
import path from 'node:path';
import type { TestContext } from 'node:test';

export function isolateRecovery(t: TestContext, root: string) {
  const previous = process.env;
  process.env = { ...previous, CRAFT_DATA_DIR: path.join(root, 'data'), CRAFT_TRACE: 'off' };
  t.after(() => { process.env = previous; });
}

// The real CLI round trip in recovery-replay.test.ts covers the producer. These
// fixtures let the consumer tests change one receipt field at a time.
export function recoveryReceipt(taskId: string, command: string) {
  const caseIds = ['0000000000000001'];
  const at = new Date().toISOString();
  return {
    taskId, at, ok: true, status: 'pass', exitCode: 0, antiGaming: true, mutatedDuringRun: false,
    diffHash: `diff-${taskId}`, baseSha: 'a'.repeat(40), commands: [command], testCommands: [command],
    implementationDigest: createHash('sha256').update(`fixture-source-${taskId}`).digest('hex'),
    checks: { tests: 'pass', behavior: 'pass' },
    executed: [{ command, kind: 'tests', status: 'pass', exitCode: 0, caseIds }],
    assertionEvidence: [{ reason: 'verified', expected: 1, missing: 0 }],
    recoveredFromFailure: true,
    recovery: { evidenceId: `recovery-${taskId}`, commandHash: createHash('sha256').update(command).digest('hex'), caseIds },
  };
}
