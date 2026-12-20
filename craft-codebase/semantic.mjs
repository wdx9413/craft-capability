import { defaultStructuralBackend, stripCCommentsPreservingLines } from './structural-parser.ts';
import { findContracts } from './business.mjs';

// Follow dependency impact from definitions to callers. Contract links are symmetric
// because a consumer change can require a provider-side check too.
export function semanticImpact(files, seeds) {
  const nodes = [];
  const owners = new Map();
  const definitions = new Map();
  const calls = [];
  const sources = [];
  const edges = [];
  let partial = false;
  const key = (file) => [file.repo, file.index].join('/');
  for (const file of files) {
    const { repo, index, test, changed, language } = file;
    const raw = file.source.slice(0, 32768).split('\n', 513);
    if (file.source.length > 32768 || raw.length > 512) partial = true;
    const text = raw.slice(0, 512).join('\n');
    const source = language === 'python' ? text : stripCCommentsPreservingLines(text);
    sources.push({ repo, index, source, changed: true });
    const code = source.replace(/"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'|\x60[^\x60\n]*\x60|#.*/gu, ' ');
    const lines = code.split('\n');
    const symbols = language ? defaultStructuralBackend.parse('scope', code, language).symbols : [];
    const owner = Array(lines.length);
    owners.set(key(file), owner);
    const register = (start, end) => {
      const id = nodes.length;
      nodes.push({ repo, index, test, changed, line: start, end, flows: [] });
      owner.fill(id, start - 1, end);
      return id;
    };
    if (nodes.length >= 256) {
      partial = true;
      continue;
    }
    register(1, lines.length);
    for (const symbol of symbols) {
      if (nodes.length >= 256) {
        partial = true;
        break;
      }
      const id = register(symbol.docStartLine, symbol.endLine);
      const name = [repo, symbol.name].join('/');
      const ids = definitions.get(name) ?? [];
      ids.push(id);
      definitions.set(name, ids);
    }
    const writes = new Map();
    for (const [offset, line] of lines.entries()) {
      const id = owner[offset];
      const node = nodes[id];
      for (const match of line.matchAll(/\b([a-z_]\w{0,79})\s*(\(|===?|:=|=(?!>))?/giu)) {
        const [, word, op] = match;
        if (op === '(') {
          if (calls.length >= 4096) partial = true;
          else calls.push({ id, name: [repo, word].join('/'), line: offset + 1 });
        }
        const local = [id, word].join('/');
        const from = writes.get(local);
        if (from && from < offset + 1) {
          const state = /^(?:status|state|phase)$/iu.test(word) && op?.startsWith('==');
          if (node.flows.length >= 16) partial = true;
          else node.flows.push({ from, to: offset + 1, kind: state ? 'state' : 'data' });
        }
        if (op === '=' || op === ':=') writes.set(local, offset + 1);
      }
    }
  }
  const connect = (from, to, kind, line) => {
    if (from === to || from === undefined || to === undefined) return;
    if (edges.length >= 1024) partial = true;
    else edges.push({ from, to, kind, line });
  };
  for (const { id, name, line } of calls) {
    for (const target of definitions.get(name) ?? []) connect(target, id, 'call', line);
  }
  const contracts = findContracts(sources);
  for (const { kind, refs } of contracts.links) {
    const first = refs[0];
    const anchor = owners.get(key(first))[first.line - 1];
    for (const ref of refs.slice(1)) {
      const other = owners.get(key(ref))[ref.line - 1];
      connect(anchor, other, kind, ref.line);
      connect(other, anchor, kind, first.line);
    }
  }
  const queue = [];
  for (const [id, node] of nodes.entries()) {
    if (seeds ? seeds.has(node.index) : node.changed) {
      node.depth = 0;
      queue.push(id);
    }
  }
  for (const current of queue) {
    for (const { from, to } of edges) {
      if (from === current && nodes[to].depth === undefined) {
        nodes[to].depth = nodes[current].depth + 1;
        queue.push(to);
      }
    }
  }
  const tests = nodes.filter((node) => node.test && node.depth !== undefined)
    .map(({ repo, index, line, depth }) => ({ repo, index, line, depth }));
  return { nodes, edges, tests, confidence: 'candidate', partial: partial || contracts.partial };
}
