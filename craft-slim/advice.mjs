import { check, count, rows, token } from '../../craft-common/craft-common-base/advice.mjs';

// Keep source text in the caller. Positions are [read index, absolute line number].
export function advise({ reads, budget, focus = [] }) {
  const remaining = new Map();
  const priorities = rows(focus).map(token);
  const limit = count(budget);
  let repeatedBytes = 0;
  let bytes = 0;
  let unique = 0;
  const pastFailures = [];
  for (const [index, read] of rows(reads).entries()) {
    const file = token(read.file);
    check(count(read.start) > 0 && read.start <= 1e9);
    for (const [offset, text] of rows(read.lines).entries()) {
      check(typeof text === 'string');
      const line = read.start + offset;
      const key = `${file}:${line}`;
      const size = Buffer.byteLength(text);
      bytes += size;
      if (remaining.get(key)?.text === text) {
        repeatedBytes += size;
        continue;
      }
      const previous = remaining.get(key);
      if (previous && previous.priority >= 4) pastFailures.push(previous);
      unique++;
      const critical = /error|fail|panic|exception|fatal|失败|错误/iu.test(text);
      const relevance = priorities.some((term) => text.includes(term));
      const priority = Number(critical) * 4 + Number(relevance) * 2 + Number(remaining.has(key));
      remaining.set(key, { text, size, priority, index, line });
    }
  }
  let used = 0;
  const keep = [];
  const ordered = [...pastFailures, ...remaining.values()].sort((a, b) => b.priority - a.priority);
  for (const row of ordered) {
    if (row.priority < 4 && used + row.size > limit) continue;
    used += row.size;
    keep.push([row.index, row.line]);
  }
  const deferred = unique - keep.length;
  return { bytes, repeatedBytes, used, keep, deferred, overBudget: used > limit };
}
