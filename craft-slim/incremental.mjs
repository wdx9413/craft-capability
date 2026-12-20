// Only return positions. Expansion prioritizes requested lines over neighboring context.
export function incremental(focus, source, previous, mode, retry, hash) {
  const index = {};
  const delta = [];
  const reuse = [];
  const lines = new Map();
  let used = 0;
  let deferred = 0;
  const targets = focus.selected.slice(0, 128);
  const seen = new Set();
  function add(file, line) {
    const key = [file, line].join('/');
    if (seen.has(key)) return;
    seen.add(key);
    const text = lines.get(file)[line - 1];
    if (!text?.trim()) return;
    const fingerprint = hash(text);
    if (!retry && mode === 'delta' && previous[key] === fingerprint) {
      index[key] = fingerprint;
      reuse.push([file, line]);
      return;
    }
    const bytes = Buffer.byteLength(text);
    if (delta.length >= 128 || used + bytes > focus.limit) {
      deferred++;
      return;
    }
    used += bytes;
    index[key] = fingerprint;
    delta.push([file, line]);
  }
  const expanded = new Set();
  for (const { index: file, line, repo } of targets) {
    if (repo !== 0 || !Number.isSafeInteger(line) || line < 1) throw new Error('Invalid position');
    if (!lines.has(file)) lines.set(file, source(file).split('\n', 2048));
    add(file, line);
  }
  for (const { index: file, line } of targets) {
    if (mode === 'delta' || expanded.has(file)) continue;
    if (mode === 'full') expanded.add(file);
    const start = mode === 'full' ? 1 : Math.max(1, line - 2);
    const end = mode === 'full' ? lines.get(file).length : Math.min(lines.get(file).length, line + 2);
    for (let n = start; n <= end; n++) add(file, n);
  }
  return { index,
    result: { delta,
      reuse,
      reused: reuse.length,
      used,
      deferred: deferred + focus.selected.length - targets.length,
      mode } };
}
