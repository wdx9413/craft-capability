// Byte ceilings conservatively bound selected source payload, not wrapper/token overhead.
export function focusContext(files, graph, options, fallback) {
  const stage = ['map', 'verify', 'repair', 'joint'].includes(options.stage) ? options.stage : fallback;
  const failures = Array.isArray(options.failures) ? options.failures : [];
  const budget = options.budget ?? { limit: Number(process.env.SC_TOKEN_LIMIT ?? 8192),
    used: Number(process.env.SC_TOKEN_USED ?? 0) };
  const bytes = budget.limit - budget.used;
  const valid = [budget.limit, budget.used, bytes].every(Number.isSafeInteger);
  const limit = valid && budget.used >= 0 ? Math.min(4096, Math.max(0, Math.floor(bytes / 2))) : 0;
  const lines = new Map(files.map((file) => [
    [file.repo, file.index].join('/'), file.source.split('\n', 2048),
  ]));
  const candidates = new Map();
  const anchors = [];
  const add = ({ repo, index, line }, priority) => {
    const text = lines.get([repo, index].join('/'))?.[line - 1];
    if (!Number.isSafeInteger(line) || !text?.trim()) return;
    const key = [repo, index, line].join('/');
    if (candidates.has(key)) return;
    if (priority === 0) anchors.push({ repo, index, line });
    candidates.set(key, { repo, index, line, priority, bytes: Buffer.byteLength(text) });
  };
  for (const failure of failures.slice(0, 64)) {
    if (Number.isSafeInteger(failure?.repo) && Number.isSafeInteger(failure.index) &&
      Number.isSafeInteger(failure.line)) add(failure, 0);
  }
  for (const node of graph.nodes) {
    if (node.depth === undefined) continue;
    const preferTest = ['verify', 'repair'].includes(stage);
    const priority = node.test === preferTest ? 1 : 2;
    add(node, priority);
    for (const flow of node.flows) {
      add({ ...node, line: flow.from }, priority);
      add({ ...node, line: flow.to }, priority);
    }
  }
  for (const { from, to, line } of graph.edges) {
    if (graph.nodes[from].depth !== undefined) add({ ...graph.nodes[to], line }, 1);
  }
  let used = 0;
  const selected = [];
  for (const candidate of [...candidates.values()].sort((a, b) => a.priority - b.priority)) {
    if (used + candidate.bytes > limit) continue;
    selected.push(candidate);
    used += candidate.bytes;
  }
  const deferred = candidates.size - selected.length;
  return { stage, limit, used, selected, failures: anchors, deferred };
}
