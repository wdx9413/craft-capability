import { compilerImpact } from './compiler.mjs';
import { stripCCommentsPreservingLines } from './structural-parser.ts';
import { semanticImpact } from './semantic.mjs';

const manifests = {
  'package.json': ['build', 'node'],
  'go.mod': ['build', 'go'],
  'pyproject.toml': ['build', 'python'],
  'pom.xml': ['build', 'maven'],
  'build.gradle': ['build', 'gradle'],
  'build.gradle.kts': ['build', 'gradle'],
  Dockerfile: ['environment', 'container'],
  'compose.yaml': ['environment', 'compose'],
  'docker-compose.yml': ['environment', 'compose'],
  'pnpm-workspace.yaml': ['build', 'pnpm'],
};

export function manifestKind(file) {
  const name = file.split('/').at(-1);
  return Object.hasOwn(manifests, name) ? manifests[name] : undefined;
}

const stack = {
  react: /["']react["']/u,
  vue: /["']vue["']/u,
  spring: /spring-boot/u,
  grpc: /\bgrpc\b/u,
  django: /\bdjango\b/iu,
  kafka: /kafka/iu,
};
const fields = /^\s*(?:public\s+|private\s+)?([a-z_]\w{0,79})\s*(\??):\s*([a-z_]\w{0,79})/iu;
function typedField(row, language) {
  if (language === 'java') {
    const match = /^\s*(?:public|private|protected)\s+(\w+)\s+(\w+)\s*;/u.exec(row);
    return match && [row, match[2], '', match[1]];
  }
  if (language === 'go') {
    const match = /^\s*(\w+)\s+(\w+)\s+\x60json:"([\w-]+)/u.exec(row);
    return match && [row, match[3], '', match[2]];
  }
  return fields.exec(row);
}

const guard = /\b(status|state|phase)\s*(===?|=)\s*["']([\w-]{1,80})["']/giu;
const key = (loc) => [loc.repo, loc.index].join('/');
const loc = ({ repo, index }, line) => ({ repo, index, line });

// Every edge is advisory. Paths, identifiers, commands, literals and raw spans stay local.
export function intelligence(files, { semantic, runtime, typescript } = {}) {
  const graph = semantic ?? semanticImpact(files);
  const projects = new Map();
  const identities = new Map();
  const declarations = new Map();
  const transitions = [];
  const types = [];
  const lineage = [];
  const services = [];
  const adjacency = new Map();
  let { partial } = graph;
  const add = (list, row) => {
    if (list.length < 256) list.push(row);
    else partial = true;
  };
  const link = (from, to) => adjacency.get(key(from)).add(key(to));
  for (const file of files) {
    const { repo, language, manifest, source } = file;
    identities.set(key(file), file);
    adjacency.set(key(file), new Set());
    if (!projects.has(repo)) {
      projects.set(repo, { repo,
        stack: new Set(),
        build: new Set(),
        environment: new Set(),
        changes: [] });
    }
    const project = projects.get(repo);
    if (file.changed) project.changes.push(file.index);
    if (manifest) project[manifest[0]].add(manifest[1]);
    else project.stack.add(language ?? 'sql');
    const text = source.slice(0, 32768);
    if (text.length < source.length) partial = true;
    for (const [tag, regex] of Object.entries(stack)) {
      if (regex.test(text)) project.stack.add(tag);
    }
    if (manifest) continue;
    const code = language === 'python' ? text : stripCCommentsPreservingLines(text);
    let owner;
    let previous;
    for (const [i, row] of code.split('\n', 512).entries()) {
      if (/^\s*(?:#|--)/u.test(row)) continue;
      const here = loc(file, i + 1);
      const declaration = /\b(?:interface|class|record|struct|type)\s+([a-z_]\w{0,79})/iu.exec(row);
      if (declaration) owner = declaration[1];
      if (/^\s*[}]/u.test(row)) owner = undefined;
      const field = owner && typedField(row, language);
      if (field) {
        const id = [owner, field[1]].join('/');
        const shape = [field[2], field[3].toLowerCase()].join('/');
        const first = declarations.get(id);
        if (first) {
          add(types, { from: first.here, to: here, conflict: first.shape !== shape });
          link(first.here, here);
          link(here, first.here);
        } else declarations.set(id, { here, shape });
      }
      if (/\b(?:function|def|func|class)\b/u.test(row)) previous = undefined;
      for (const [, name, op, value] of row.matchAll(guard)) {
        if (op === '=' && previous?.name === name && previous.value !== value) {
          add(transitions, { from: previous.here, to: here, guarded: previous.guarded });
        }
        previous = { name, value, here, guarded: op !== '=' };
      }
    }
  }
  for (const node of graph.nodes) {
    for (const flow of node.flows) {
      add(lineage, { from: loc(node, flow.from), to: loc(node, flow.to), kind: flow.kind });
    }
  }
  for (const edge of graph.edges) {
    const from = graph.nodes[edge.from];
    const to = graph.nodes[edge.to];
    link(from, to);
    if (from.repo !== to.repo) {
      add(services, { from: loc(from, from.line), to: loc(to, edge.line), kind: edge.kind });
    }
  }
  const compiler = compilerImpact(files, typescript);
  if (compiler.partial) partial = true;
  for (const { from, to } of compiler.edges) link(from, to);
  const valid = (point) => {
    if (![point?.repo, point?.index, point?.line].every(Number.isSafeInteger)) return false;
    const file = identities.get(key(point));
    return file && !file.manifest && point.line > 0 &&
      point.line <= file.source.split('\n', 2048).length;
  };
  if (runtime !== undefined) {
    if (!Array.isArray(runtime?.edges) || runtime.edges.length > 128) partial = true;
    else {
      for (const event of runtime.edges) {
        if (!valid(event?.from) || !valid(event.to) ||
          !Number.isSafeInteger(event.count) || event.count < 1) {
          partial = true;
          continue;
        }
        const { from, to, count } = event;
        link(from, to);
        add(services, { kind: 'runtime', from: loc(from, from.line), to: loc(to, to.line), count });
      }
    }
  }
  const affected = [];
  const gaps = [];
  const tests = [];
  for (const file of files) {
    if (file.manifest && file.changed) {
      for (const other of files) if (other.repo === file.repo) link(file, other);
    }
  }
  const reached = new Set(files.filter((file) => file.changed).map(key));
  for (const start of reached) {
    const file = identities.get(start);
    const position = { repo: file.repo, index: file.index };
    affected.push(position);
    if (file.test) tests.push(position);
    const reachable = new Set([start]);
    for (const cursor of reachable) {
      for (const next of adjacency.get(cursor)) {
        reached.add(next);
        reachable.add(next);
      }
    }
    if (![...reachable].some((id) => identities.get(id).test)) gaps.push(position);
  }
  const summary = [...projects.values()].map(({ repo, stack: tags, build, environment, changes }) =>
    ({ repo, stack: [...tags], build: [...build], environment: [...environment], changes }));
  return { projects: summary,
    compiler,
    types,
    transitions,
    lineage,
    services,
    affected,
    tests,
    gaps,
    partial,
    advisory: true };
}
