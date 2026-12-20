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
