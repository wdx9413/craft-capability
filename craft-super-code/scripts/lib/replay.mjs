import { pytestCase, goCase } from './runner-evidence.mjs';
import { digest } from './worktree-snapshot.mjs';
import { isDeepStrictEqual } from 'node:util';

function check(run, item) {
  const report = run?.report;
  if (!item || run?.isolated !== true ||
      typeof run.revision !== 'string' || !run.revision.trim() ||
      typeof run.trigger !== 'string' || !run.trigger.trim() || run.fixture == null) return 'unknown';
  if (run.runner === 'pytest') return pytestCase(report, item);
  if (run.runner === 'go') return goCase(report, item);
  if (!Array.isArray(report?.testResults)) return 'unknown';
  const cases = report.testResults.flatMap((suite) => suite?.assertionResults);
  const selected = cases.filter((entry) => entry?.fullName === item);
  if (cases.length !== report.numTotalTests || selected.length !== 1 ||
    cases.some((entry) => !['passed', 'failed'].includes(entry?.status))) return 'unknown';
  const target = selected[0];
  if (report.success === false && report.numFailedTests === 1 &&
    cases.filter((entry) => entry.status === 'failed').length === 1 &&
    target.status === 'failed' && Array.isArray(target.failureMessages) && target.failureMessages.length === 1 &&
    Array.isArray(target.failureDetails) && target.failureDetails.length === 1 &&
    target.failureDetails[0]?.matcherResult?.pass === false) return 'failed';
  if (report.success === true && report.numFailedTests === 0 && cases.every((entry) => entry.status === 'passed') &&
    Number.isSafeInteger(target.numPassingAsserts) && target.numPassingAsserts > 0) return 'passed';
  return 'unknown';
}

// This verifies supplied evidence, never the provenance of the supplied test environment.
export function replay(before, after, item) {
  const runner = before?.runner ?? 'jest';
  if (!['go', 'pytest', 'jest'].includes(runner) || (after?.runner ?? 'jest') !== runner) {
    return { previous: 'unknown', current: 'unknown', reproduced: false, source: 'unsupported', advisory: true, code: 3 };
  }
  const previous = check(before, item);
  const current = check(after, item);
  const reproduced = previous === 'failed' && current === 'passed' && before.trigger === after.trigger &&
    before.revision !== after.revision && isDeepStrictEqual(before.fixture, after.fixture);
  return { previous,
    current,
    reproduced,
    source: `reported-${runner}`,
    advisory: true,
    evidence: digest(JSON.stringify([item, before, after])),
    code: reproduced ? 0 : 3 };
}
