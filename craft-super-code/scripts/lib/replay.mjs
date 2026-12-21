import { pytestCase, goCase } from './runner-evidence.mjs';
import { digest } from './worktree-snapshot.mjs';
import { isDeepStrictEqual } from 'node:util';

function check(run, item) {
  if (!item || run?.isolated !== true ||
      typeof run.revision !== 'string' || !run.revision || run.revision.trim() !== run.revision ||
      typeof run.trigger !== 'string' || !run.trigger.trim() || run.fixture == null) return 'unknown';
  return checkRun(run, item);
}

function consistentSuites(report) {
  if (!Array.isArray(report?.testResults) || !report.testResults.length ||
      (report.wasInterrupted !== undefined && report.wasInterrupted !== false)) return false;
  let failures = 0;
  let failedSuites = 0;
  let total = 0;
  for (const suite of report.testResults) {
    const entries = suite?.assertionResults;
    if (!Array.isArray(entries) || !entries.length ||
        suite.skipped || suite.testExecError) return false;
    const failed = entries.filter((entry) => entry?.status === 'failed').length;
    if (suite.status !== undefined && suite.status !== (failed ? 'failed' : 'passed')) return false;
    if (entries.some((entry) => entry?.status === 'passed' &&
      ['failureMessages', 'failureDetails'].some((key) => entry[key] !== undefined &&
        (!Array.isArray(entry[key]) || entry[key].length)))) return false;
    total += entries.length;
    failures += failed;
    failedSuites += Number(failed > 0);
  }
  const counters = {
    numPendingTests: 0,
    numPendingTestSuites: 0,
    numTodoTests: 0,
    numRuntimeErrorTestSuites: 0,
    numPassedTests: total - failures,
    numFailedTestSuites: failedSuites,
    numTotalTestSuites: report.testResults.length,
    numPassedTestSuites: report.testResults.length - failedSuites,
  };
  return Object.entries(counters).every(([key, count]) =>
    report[key] === undefined || report[key] === count);
}

// One isolated node:test case. Use the final process summary, not per-file summaries.
function nodeCase(report, item) {
  if (!Array.isArray(report?.events)) return 'unknown';
  const { events, assertionEvidence: proof } = report;
  if (proof?.reason !== 'verified' || proof.expected !== 1 || proof.missing !== 0 ||
    !/^[a-f0-9]{64}$/u.test(report.source)) return 'unknown';
  const outcomes = events.filter((e) => ['test:pass', 'test:fail'].includes(e.type));
  const totals = events.filter((e) => e.type === 'test:summary' && !e.data.file);
  if (outcomes.length !== 1 || totals.length !== 1 || events.at(-1) !== totals[0]) return 'unknown';
  const { success, counts } = totals[0].data;
  const { type, data } = outcomes[0];
  const failed = type === 'test:fail';
  if (data.name !== item || data.skip || data.todo || data.details.type !== 'test' ||
      success !== !failed || counts.tests !== 1 || counts.passed !== Number(success) ||
      counts.failed !== Number(failed) || counts.skipped !== 0 || counts.todo !== 0 ||
      counts.cancelled !== 0) return 'unknown';
  if (!failed && !data.details.error) return 'passed';
  if (failed && data.details.error?.cause?.code === 'ERR_ASSERTION') return 'failed';
  return 'unknown';
}

export function checkRun(run, item) {
  const { report } = run;
  if (run.runner === 'node') return nodeCase(report, item);
  if (run.runner === 'pytest') return pytestCase(report, item);
  if (run.runner === 'go') return goCase(report, item);
  if (!consistentSuites(report)) return 'unknown';
  const cases = report.testResults.flatMap((suite) => suite?.assertionResults);
  const selected = cases.filter((entry) => entry?.fullName === item);
  if (cases.length !== report.numTotalTests || selected.length !== 1 ||
    cases.some((entry) => !['passed', 'failed'].includes(entry?.status))) return 'unknown';
  const target = selected[0];
  if (report.success === false && report.numFailedTests === 1 &&
    cases.filter((entry) => entry.status === 'failed').length === 1 &&
    target.status === 'failed' && Array.isArray(target.failureMessages) && target.failureMessages.length === 1 &&
    typeof target.failureMessages[0] === 'string' && target.failureMessages[0].trim() &&
    Array.isArray(target.failureDetails) && target.failureDetails.length === 1 &&
    target.failureDetails[0]?.matcherResult?.pass === false) return 'failed';
  if (report.success === true && report.numFailedTests === 0 && cases.every((entry) => entry.status === 'passed') &&
    Number.isSafeInteger(target.numPassingAsserts) && target.numPassingAsserts > 0) return 'passed';
  return 'unknown';
}

// This verifies supplied evidence, never the provenance of the supplied test environment.
export function replay(before, after, item) {
  const runner = before?.runner ?? 'jest';
  if (!['go', 'pytest', 'jest', 'node'].includes(runner) || (after?.runner ?? 'jest') !== runner) {
    return { previous: 'unknown', current: 'unknown', reproduced: false, source: 'unsupported', advisory: true, code: 3 };
  }
  const previous = check(before, item);
  const current = check(after, item);
  const reproduced = previous === 'failed' && current === 'passed' && before.trigger === after.trigger &&
    before.revision !== after.revision && isDeepStrictEqual(before.fixture, after.fixture) &&
    (runner !== 'node' || before.report.source === after.report.source);
  return { previous,
    current,
    reproduced,
    source: `reported-${runner}`,
    advisory: true,
    evidence: digest(JSON.stringify([item, before, after])),
    code: reproduced ? 0 : 3 };
}
