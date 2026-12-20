// Only one independently assessed result per earlier task enters this cohort.
export function learn(history) {
  const rejected = history.filter((row) =>
    !row.passed || !row.firstAcceptance || row.latestAcceptance === false).length;
  const repairs = history.filter((row) => row.failures > 0).length;
  let policy = 'observe';
  if (rejected) policy = 'challenge';
  else if (repairs) policy = 'reproduce';
  else if (history.length >= 2) policy = 'reuse';
  return { policy, assessed: history.length, rejected, repairs };
}

// The same scope may present acceptance criteria in a different order.
export function lessons(history, keys) {
  const assessed = history.filter((row) => Array.isArray(row.rejectedItems));
  if (!assessed.length) return [];
  return keys.map((key, index) => {
    const rejected = assessed.filter((row) => row.rejectedItems.includes(key)).length;
    let action = 'observe';
    if (rejected) action = 'suspend';
    else if (assessed.length >= 2) action = 'reuse';
    return { index, assessed: assessed.length, rejected, action };
  });
}
