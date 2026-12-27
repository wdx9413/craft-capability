type Strategy = 'fidelity' | 'layered' | 'hard';
export function resolveStrategy(value: unknown = 'fidelity'): Strategy {
  if (value === 'hard-budget') return 'hard';
  if (value === 'fidelity' || value === 'layered' || value === 'hard') return value;
  throw new Error('invalid --strategy (expected fidelity, layered or hard)');
}

export function positiveLimit(value: number): number {
  if (!Number.isSafeInteger(value) || value < 1) throw new Error('Expected a positive integer limit');
  return value;
}

interface RecordEvidence { position: string; text: string; cluster: number }
interface Cluster { first: RecordEvidence; count: number }
interface Classifier {
  isFailureLine: (line: string) => boolean;
  isErrorItem: (entry: unknown) => boolean;
  non2xx: (entry: unknown) => boolean;
}

// Variable request IDs and timestamps do not identify an error. Keep location, status and exit codes distinct.
function signature(text: string) {
  return text.replace(/^\[?\d{4}-\d\d-\d\d[T ]\d\d:\d\d:\d\d[.\dZ:+-]*\]?\s*/u, '')
    .replace(/\b(request[_-]?id|trace[_-]?id|pid)[=: ]+[\w-]+/giu, '$1').trim();
}

export function collectEvidence(text: string, classifier: Classifier) {
  const records: RecordEvidence[] = [];
  const groups = new Map<string, Cluster>();
  let errors = 0;
  function add(position: string, value: string, error: boolean, key = value) {
    const record = { position, text: value, cluster: 0 };
    records.push(record);
    if (!error) return;
    errors++;
    const id = signature(key);
    let group = groups.get(id);
    if (!group) {
      record.cluster = groups.size + 1;
      group = { first: record, count: 0 };
      groups.set(id, group);
    }
    record.cluster = group.first.cluster;
    group.count++;
  }
  function visit(entry: unknown, position: string) {
    if (Array.isArray(entry)) {
      entry.forEach((item, index) => visit(item, `${position}[${index}]`));
      return;
    }
    const error = classifier.isErrorItem(entry) || classifier.non2xx(entry);
    const raw = JSON.stringify(entry);
    if (entry && typeof entry === 'object') {
      const fields = Object.entries(entry);
      const children = fields.filter(([, value]) => Array.isArray(value) && value.length);
      const rest = Object.fromEntries(fields.filter(([, value]) => !Array.isArray(value)));
      if (children.length && !classifier.isErrorItem(rest) && !classifier.non2xx(rest)) {
        for (const [key, value] of children) visit(value, `${position}.${JSON.stringify(key).slice(1, -1)}`);
        return;
      }
      const stable = fields.filter(([key]) => !/^(?:ts|time|timestamp|request_?id|trace_?id|id)$/iu.test(key));
      add(position, raw, error, JSON.stringify(Object.fromEntries(stable)));
    } else add(position, raw, error);
  }
  function parse(source: string, position: string) {
    if (!/^\s*[[{]/u.test(source)) return false;
    let value: unknown;
    try { value = JSON.parse(source); } catch { return false; }
    visit(value, position);
    return true;
  }
  if (!parse(text, '$')) {
    const lines = text.split(/\r?\n/u);
    for (const [index, line] of lines.entries()) {
      const position = `L${index + 1}`;
      if (!parse(line, position)) add(position, line, classifier.isFailureLine(line));
    }
  }
  return { records, groups: [...groups.values()], errors };
}

interface Budget {
  strategy: Strategy; maxLines: number; maxChars: number; rawPath: string | null;
  expansion: string; exitCode?: number; focus?: string;
}

export function renderEvidence(evidence: ReturnType<typeof collectEvidence>, budget: Budget) {
  const { records, groups, errors } = evidence;
  const { strategy, maxLines, maxChars, rawPath, expansion, exitCode, focus } = budget;
  const hard = strategy === 'hard';
  const kept: string[] = [];
  let used = 0;
  let shown = 0;
  const exit = exitCode === undefined ? '' : `exit=${exitCode} `;
  const summary = () => `${exit}errors=${errors} omitted=${errors - shown} clusters=${shown}/${groups.length} omittedRecords=${records.length - kept.length} expand=${expansion}`;
  const link = rawPath ? ` --expand ${rawPath}` : '';
  const footerSize = summary().length + link.length;
  const firstSize = groups.length ? groups[0].first.text.length + groups[0].first.position.length + 8 : 0;
  // A long cache path must not displace the first witness.
  const reserve = footerSize + firstSize < maxChars && maxLines > 1 ? footerSize + 1 : 0;
  function keep(line: string, required: boolean) {
    if (!required && (kept.length >= maxLines - Number(reserve > 0) || used + line.length + reserve > maxChars)) return false;
    kept.push(line);
    used += line.length + 1;
    return true;
  }
  for (const { first, count } of groups) {
    const prefix = `#${first.cluster} ${first.position} x${count} `;
    if (keep(prefix + first.text, !hard)) shown++;
  }
  const samples = new Set([focus && records.find(r => r.text.includes(focus)), records[0], records.at(-1)]);
  for (const record of samples) {
    if (record && !record.cluster) keep(`${record.position} ${record.text}`, false);
  }
  const omittedRecords = records.length - kept.length;
  const full = summary() + link;
  const compact = `${exit}omitted=${errors - shown} expand=${expansion}`;
  if (!hard || (kept.length < maxLines && used + full.length <= maxChars)) kept.push(full);
  else if (kept.length < maxLines && used + compact.length <= maxChars) kept.push(compact);
  else if (!kept.length) kept.push(`${exit}omitted=${errors}`.slice(0, maxChars));
  const text = kept.join('\n');
  return { text, errors, clusters: groups.length, records: records.length, omittedErrors: errors - shown,
    omittedClusters: groups.length - shown, omittedRecords };
}
