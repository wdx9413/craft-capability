const actions = new Map([
  ['reversible', 'continue'], ['decision', 'ask'], ['waiting', 'wait'],
  ['uncertain', 'reconcile'], ['blocked', 'handoff'], ['stop', 'stop'],
]);

// A review is terminal even when it carries the preceding run's budget and next step.
export function nextAction({ mode = 'review', next, rounds, limit, stalled }, status) {
  if (mode === 'review') return 'report';
  if (mode !== 'work' || !actions.has(next) || ![limit, rounds, stalled].every(Number.isSafeInteger) ||
      limit < 1 || stalled < 0 || stalled > rounds) throw Error('Invalid task evidence');
  if (next === 'stop') return 'stop';
  if (status === 'pass') return 'report';
  if (rounds >= limit || stalled >= 3) return 'handoff';
  return actions.get(next);
}

// The caller owns the original criteria and evidence. A later success cannot hide a counterexample.
export function assessGoal(input, { check, rows, token }) {
  const { task, revision, criteria, observations = [] } = input;
  token(task);
  token(revision);
  const items = new Map();
  for (const { id, entry, expected } of rows(criteria)) {
    check(!items.has(token(id)));
    items.set(id, { entry: token(entry), expected: token(expected) });
  }
  check(items.size);
  for (const row of rows(observations)) {
    const item = items.get(row.id);
    if (!item || row.task !== task || row.revision !== revision || row.entry !== item.entry) continue;
    if (!row.source || !row.observed) continue;
    token(row.source);
    item.matches = token(row.observed) === item.expected && item.matches !== false;
  }
  const failed = [];
  const missing = [];
  for (const [id, item] of items) {
    if (item.matches === false) failed.push(id);
    if (item.matches === undefined) missing.push(id);
  }
  const status = failed.length ? 'fail' : missing.length ? 'unverified' : 'pass';
  return { status, failed, missing, action: nextAction(input, status) };
}
