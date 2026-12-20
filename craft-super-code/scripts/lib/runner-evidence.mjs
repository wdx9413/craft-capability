// The envelope and reports are untrusted observations, not execution authority.
// A successful process alone cannot establish that an assertion was reached.
export function pytestCase(report, item) {
  const tests = report?.tests;
  if (!Array.isArray(tests) || !tests.length || report.summary?.collected !== tests.length ||
      report.summary.total !== tests.length || new Set(tests.map((row) => row?.nodeid)).size !== tests.length) return 'unknown';
  const target = tests.find((row) => row?.nodeid === item);
  if (!target || tests.some((row) => row?.setup?.outcome !== 'passed' || row.teardown?.outcome !== 'passed' ||
      row.call?.outcome !== row.outcome || (row !== target && row.outcome !== 'passed'))) return 'unknown';
  const failed = Number(target.outcome === 'failed');
  const totals = new Map([['collected', tests.length], ['total', tests.length],
    ['failed', failed], ['passed', tests.length - failed]]);
  if (Object.entries(report.summary).some(([key, count]) => count !== (totals.get(key) ?? 0)) ||
      (tests.length > failed && report.summary.passed !== tests.length - failed)) return 'unknown';
  if (report.exitcode === 1 && report.summary.failed === 1 && target.outcome === 'failed' &&
      typeof target.call.crash?.message === 'string' &&
      !/craft-assertion:passed/u.test(target.call.stdout) &&
      /^(?:AssertionError\b|assert\s)/u.test(target.call.crash?.message)) return 'failed';
  if (report.exitcode === 0 && report.summary.passed === tests.length && target.outcome === 'passed' &&
      !target.call.crash && typeof target.call.stdout === 'string' &&
      target.call.stdout.match(/craft-assertion:/gu)?.length === 1 &&
      /^craft-assertion:passed$/mu.test(target.call.stdout)) return 'passed';
  return 'unknown';
}

// One complete package run of a single Go test. Ignore diagnostic output,
// never treat another package's summary or a generic failure as an assertion.
export function goCase(events, item) {
  if (!Array.isArray(events) || !events.length) return 'unknown';
  const pkg = events[0]?.Package;
  if (!pkg || events.some((event) => event?.Package !== pkg || (event.Test && `${pkg}::${event.Test}` !== item))) return 'unknown';
  if (events.some((event) => event.Action === 'output' && /\(cached\)\s*$/u.test(event.Output))) return 'unknown';
  const actions = events.filter((event) => event.Action !== 'output');
  if (actions.length !== 4) return 'unknown';
  const [open, start, finish, close] = actions;
  if (open.Action !== 'start' || open.Test || start.Action !== 'run' || !start.Test ||
      finish.Test !== start.Test || finish.Action !== close.Action || close.Test ||
      !['pass', 'fail'].includes(close.Action)) return 'unknown';
  const markers = events.filter((event) => event.Action === 'output' && event.Test === start.Test && typeof event.Output === 'string' &&
    event.Output.includes('craft-assertion:'));
  if (markers.length !== 1 || markers[0].Output.match(/craft-assertion:/gu).length !== 1 ||
      events.indexOf(markers[0]) <= events.indexOf(start) ||
      events.indexOf(markers[0]) >= events.indexOf(finish)) return 'unknown';
  const expected = close.Action === 'pass' ? 'passed' : 'failed';
  const marker = markers[0].Output.trim().split(/\s+/u).at(-1);
  return marker === `craft-assertion:${expected}` ? expected : 'unknown';
}
