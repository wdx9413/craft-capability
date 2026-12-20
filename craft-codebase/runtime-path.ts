import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { closeSync, constants, fstatSync, openSync, readSync } from 'node:fs';
import { isUtf8 } from 'node:buffer';
import { parseSourceStructure, detectLanguage } from './structural-parser.ts';

interface Frame {
  trace: string;
  span: string;
  parent: string | null;
  environment: string;
  service: string;
  revision: string;
  source?: { path: string; line: number };
}

function ref(value: string) {
  return createHash('sha256').update(JSON.stringify([value])).digest('hex').slice(0, 24);
}

function readReport(file: string) {
  const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size > 1048576) throw Error('Expected regular report up to 1 MiB');
    const data = Buffer.alloc(stat.size);
    if (readSync(fd, data) !== data.length || !isUtf8(data)) throw Error('Unreadable report');
    return JSON.parse(data.toString());
  } finally {
    closeSync(fd);
  }
}

function git(root: string, args: string[], maxBuffer: number) {
  return execFileSync('git', ['--no-replace-objects', ...args], {
    cwd: root,
    env: { PATH: process.env.PATH, GIT_NO_LAZY_FETCH: '1' },
    timeout: 1500,
    stdio: ['ignore', 'pipe', 'ignore'],
    maxBuffer,
    encoding: 'utf8',
  });
}

// Only Git-selected paths and object IDs can reach the parser. Never resolve paths from the report.
function repository(root: string, pinned?: string) {
  const commit = pinned ?? git(root, ['rev-parse', '--verify', 'HEAD^{commit}'], 128).trim();
  const tree = git(root, ['ls-tree', '--full-tree', '-rz', commit], 4194304);
  const files = new Map<string, { blob: string; file: string }>();
  for (const row of tree.split('\0')) {
    const match = /^100(?:644|755) blob ([a-f0-9]+)\t([^\r\n]+)$/u.exec(row);
    if (match && detectLanguage(match[2])) {
      files.set(ref(match[2]), { blob: match[1], file: match[2] });
    }
  }
  return { root, commit, files };
}

function locate(frame: Frame, repos: Map<string, ReturnType<typeof repository>>) {
  const repo = repos.get(frame.revision);
  const { source } = frame;
  if (!repo || !source || !Number.isSafeInteger(source.line)) return null;
  const entry = repo.files.get(source.path);
  if (!entry) return null;
  const text = git(repo.root, ['cat-file', 'blob', entry.blob], 131072);
  const lines = text.split('\n');
  if (lines.some((line) => line.length > 4096)) return null;
  const parsed = parseSourceStructure(entry.file, text);
  const symbols = parsed.symbols.filter((symbol) =>
    symbol.startLine <= source.line && source.line <= symbol.endLine);
  if (!symbols.length) return null;
  return {
    span: frame.span,
    commit: repo.commit,
    file: entry.file,
    language: parsed.language,
    line: source.line,
    declarations: symbols.map(({ name, startLine, endLine }) => ({ name, startLine, endLine })),
  };
}

function identifier(value: unknown) {
  return typeof value === 'string' && /^[a-f0-9]{24}$/u.test(value);
}

export function runtimePath(file: string, roots: string[]) {
  return mapReport(readReport(file), roots);
}

interface TraceReport {
  status: string;
  omitted: number;
  timeline: Frame[];
}

// Automatic diagnostics may return positions, never file names, identifiers or source text.
export function traceSourceMap(report: TraceReport, root: string) {
  const usable = report.timeline.filter(frame => frame.source && frame.environment && frame.revision);
  if (!usable.length) return { status: 'missing_evidence' };
  try {
    const commit = git(root, ['--git-dir=.git', 'rev-parse', '--verify', 'HEAD^{commit}'], 128).trim();
    const revision = ref(commit);
    if (!usable.some(frame => frame.revision === revision)) return { status: 'revision_mismatch' };
    const mapped = mapReport(report, [root], commit);
    const nodes = mapped.nodes.map(({ span, language, file, line, declarations }) => ({
      span,
      language,
      path: ref(file),
      line,
      declarations: declarations.map(({ startLine, endLine }) => ({ startLine, endLine })),
    }));
    return { ...mapped, nodes };
  } catch {
    return { status: 'unavailable' };
  }
}

function mapReport(report: TraceReport, roots: string[], pinned?: string) {
  const frames: Frame[] = report.timeline;
  if (!Array.isArray(frames) || frames.length > 50 || roots.length > 8 ||
      new Set(frames.map((item) => item.span)).size !== frames.length) throw Error('Invalid trace bounds');
  const parents = new Map(frames.map((frame) => [frame.span, frame.parent]));
  for (const frame of frames) {
    let cursor = frame.parent;
    const visited = new Set<string>();
    while (cursor && parents.has(cursor)) {
      if (visited.has(cursor)) throw Error('Circular trace');
      visited.add(cursor);
      cursor = parents.get(cursor)!;
    }
  }
  const repos = new Map(roots.map((root) => {
    const repo = repository(root, pinned);
    return [ref(repo.commit), repo];
  }));
  const nodes = [];
  const edges = [];
  for (const frame of frames) {
    if (![frame.trace, frame.span, frame.service, frame.environment].every(identifier)) continue;
    const node = locate(frame, repos);
    if (node) nodes.push(node);
  }
  const connected = new Set(nodes.map((node) => node.span));
  for (const frame of frames) {
    const parent = frames.find((other) => other.span === frame.parent);
    if (!parent || !connected.has(frame.span) || !connected.has(parent.span) ||
        frame.environment !== parent.environment || frame.trace !== parent.trace) continue;
    const crossService = frame.service !== parent.service;
    edges.push({ from: parent.span, to: frame.span, crossService });
  }
  const unresolved = frames.length - nodes.length;
  const complete = report.status === 'observed' && report.omitted === 0 && nodes.length > 0 && !unresolved &&
    edges.length === frames.filter((frame) => frame.parent !== null).length;
  return { status: complete ? 'mapped' : 'partial', nodes, edges, unresolved };
}
