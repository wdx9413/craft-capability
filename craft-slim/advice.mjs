import { check, count, rows, token } from '../../craft-common/craft-common-base/advice.mjs';

// Keep source text in the caller. Positions are [read index, absolute line number].
export function advise({ reads, budget, focus = [], anchors = [] }) {
  const remaining = new Map();
  const previousKeys = new Set();
  for (const anchor of rows(anchors)) {
    const key = `${token(anchor.file)}:${count(anchor.line)}`;
    check(anchor.line > 0 && typeof anchor.text === 'string' && !previousKeys.has(key));
    previousKeys.add(key);
  }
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
      if (previous && previous.priority >= 8) pastFailures.push(previous);
      unique++;
      const failure = /error|fail|panic|exception|fatal|失败|错误/iu.test(text);
      const decision = /^\s*(?:决策|结论|约束|限制|decision|conclusion|constraint)\s*[:：]/iu.test(text);
      const relevance = priorities.some((term) => text.includes(term));
      let priority = Number(relevance) * 2 + Number(remaining.has(key));
      if (failure) priority += 8;
      else if (decision || previousKeys.has(key)) priority = 4;
      remaining.set(key, { text, size, priority, index, line });
    }
  }
  let used = 0;
  const keep = [];
  const missing = [];
  const changed = [];
  const restore = [];
  for (const [index, anchor] of anchors.entries()) {
    const current = remaining.get(`${anchor.file}:${anchor.line}`);
    if (!current) missing.push(index);
    else if (current.text !== anchor.text) changed.push(index);
    else restore.push([current.index, current.line]);
  }
  const critical = [];
  const ordered = [...pastFailures, ...remaining.values()].sort((a, b) => b.priority - a.priority);
  for (const row of ordered) {
    if (row.priority < 4 && used + row.size > limit) continue;
    used += row.size;
    const position = [row.index, row.line];
    keep.push(position);
    if (row.priority >= 4) critical.push(position);
  }
  const deferred = unique - keep.length;
  return { bytes,
    repeatedBytes,
    used,
    keep,
    deferred,
    overBudget: used > limit,
    critical,
    missing,
    changed,
    restore };
}
