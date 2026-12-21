import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { safePath } from './tool-cli.mjs';

// Inspect up to two top-level operands. Strings and comments have already
// been masked, so delimiters inside them do not change argument boundaries.
function meaningful(body, raw, start) {
  const open = body.indexOf('(', start);
  const args = [];
  let from = open + 1;
  let depth = 0;
  for (let i = from; i < Math.min(body.length, open + 8192); i++) {
    const c = body[i];
    if (depth === 0 && (c === ',' || c === ')')) {
      args.push({ code: body.slice(from, i).trim(), text: raw.slice(from, i).trim() });
      if (args.length === 2) break;
      if (c === ')') {
        const matcher = /^\s*\.\s*\w+\s*\(/u.exec(body.slice(i + 1, i + 128));
        if (!matcher) break;
        i += matcher[0].length;
      }
      from = i + 1;
    } else if ('([{'.includes(c)) depth++;
    else if (')]}'.includes(c)) depth--;
  }
  if (!args.length || args[0].text === args[1]?.text) return false;
  const comparison = /equal|expect|match|toBe/iu.test(body.slice(start, open));
  // Messages such as assert.ok(1, message) cannot turn literals into proof.
  return args.slice(0, comparison ? 2 : 1).some(({ code }) =>
    /[\p{L}$_]/u.test(code.replace(/\b(?:true|false|null|undefined|NaN|Infinity|0x[\da-f]+|\d+(?:e[+-]?\d+)?n?)\b/giu, '')));
}

// Preserve UTF-16 offsets used by V8 while discarding string and comment contents.
export function assertionOffsets(file) {
  const stat = fs.statSync(file);
  if (!stat.isFile() || stat.size > 1024 * 1024) return [];
  const ignored = /\/\*[\s\S]*?\*\/|\/\/[^\r\n]*|"(?:\\[\s\S]|[^"\\])*"|'(?:\\[\s\S]|[^'\\])*'|`(?:\\[\s\S]|[^`\\])*`/gu;
  const raw = fs.readFileSync(file, 'utf8');
  const body = raw.replace(ignored, (token) => {
    if (token.startsWith('/')) return ' '.repeat(token.length);
    const dynamic = token.startsWith('`') && token.includes('${');
    return (dynamic ? 'x' : '0').repeat(token.length);
  });
  if (/\b(?:it|test|describe)\s*\.\s*(?:skip|todo|only)\b/u.test(body)) return [];
  if (/\bassert(?:\.ok)?\s*\(\s*true\s*[,)]/u.test(body)) return [];
  const assertion = /\b(?:assert(?:\.\w+)?|strictEqual|deepStrictEqual)\s*\(\s*[^)\s]|\bexpect\s*\(\s*[^)\s][^;]*?\)\s*\.\w+/gu;
  return [...body.matchAll(assertion)]
    .filter((m) => meaningful(body, raw, m.index))
    .map((m) => m.index);
}

// A top-level module hit is insufficient. A nested function or branch may never run.
function measured(source, functions) {
  const offsets = assertionOffsets(source);
  if (!offsets.length || offsets.length > 2048) return false;
  const ranges = functions.flatMap((fn) => fn.ranges);
  if (ranges.length * offsets.length > 4_000_000) return false;
  return offsets.every((offset) => {
    const scope = ranges.filter((range) => range.startOffset <= offset && offset < range.endOffset);
    return scope.length && scope.every((range) => range.count > 0);
  });
}

const fileLimit = 32 * 1024 * 1024;
const executionLimit = 512 * 1024 * 1024;

// A bare import can load another implementation without exercising its API.
// Treat these files as setup, including CommonJS imports without an extension.
function setupFiles(root, tests) {
  const files = new Set();
  for (const test of tests) {
    const source = fs.readFileSync(path.join(root, test), 'utf8');
    const bare = /(?:^|[;{}])\s*(?:require\s*\(\s*|import\s+)['"](\.{1,2}\/[^'"\r\n]+)['"]\s*\)?\s*(?=;|$)/gmu;
    for (const [, name] of source.matchAll(bare)) {
      const rel = path.posix.normalize(path.posix.join(path.posix.dirname(test), name));
      files.add(rel);
      for (const suffix of ['.js', '.cjs', '.mjs', '/index.js']) files.add(rel + suffix);
    }
  }
  return files;
}

// A subprocess without a measured test is command-level evidence only.
function recordWorker(execution, root, scripts, tests, sources) {
  const { budget } = execution;
  const setup = setupFiles(root, tests);
  const files = new Set();
  for (const script of scripts) {
    if (!script.url.startsWith('file:///') || sources.has(script.url) ||
      !script.functions.some((fn) => fn.ranges.some((range) => range.count > 0))) continue;
    const rel = path.relative(root, fileURLToPath(script.url)).split(path.sep).join('/');
    if (!/\.[cm]?[jt]sx?$/u.test(rel) || /(?:^|\/)(?:\.\.?|node_modules|\.craft|\.tmp\/craft)(?:\/|$)/u.test(rel)) continue;
    if (!setup.has(rel)) files.add(rel);
  }
  const list = tests.length === 1 ? [] : execution.unassigned;
  if (tests.length === 1) execution.workers.push({ test: tests[0], files: list });
  for (const rel of files) {
    if (list.includes(rel)) continue;
    if (budget.remaining < rel.length) {
      budget.truncated = true;
      break;
    }
    budget.remaining -= rel.length;
    list.push(rel);
  }
}

function inspect(root, directory, command, fresh, execution) {
  const paths = new Map();
  for (const token of command.split(/[\s'"]+/u)) {
    if (!/\.[cm]?[jt]sx?$/u.test(token)) continue;
    const file = safePath(root, token);
    paths.set(pathToFileURL(fs.realpathSync(file)).href, file);
  }
  const sources = new Set(paths.keys());
  const realRoot = fs.realpathSync(root);
  const expected = paths.size;
  let batches = 0;
  const report = (reason) => ({ reason, batches, expected, missing: paths.size });
  if (!expected) return report('no_test_files');
  // Process a single run's workers in groups without retaining parsed V8 objects.
  // Previously produced directories have only the conservative single-batch budget.
  const batchLimit = Math.min(expected, 4) * fileLimit;
  const totalLimit = fresh ? executionLimit : batchLimit;
  let bytes = 0;
  let pending = [];
  let size = 0;
  function consume() {
    batches++;
    for (const file of pending) {
      const scripts = JSON.parse(fs.readFileSync(file, 'utf8')).result;
      const tests = [];
      for (const script of scripts) {
        const source = paths.get(script.url);
        if (source && measured(source, script.functions)) {
          paths.delete(script.url);
          tests.push(path.relative(root, source).split(path.sep).join('/'));
        }
      }
      if (fresh) recordWorker(execution, realRoot, scripts, tests, sources);
    }
    pending = [];
    size = 0;
  }
  const files = fs.readdirSync(directory);
  if (files.length > 8192) return report('budget_exceeded');
  for (const name of files) {
    const file = safePath(directory, name);
    const stat = fs.lstatSync(file);
    bytes += stat.size;
    if (!stat.isFile() || stat.size > fileLimit) return report('invalid_report');
    if (bytes > totalLimit) return report('budget_exceeded');
    if (size + stat.size > batchLimit) consume();
    pending.push(file);
    size += stat.size;
  }
  if (pending.length) consume();
  return report(paths.size ? 'missing_assertions' : 'verified');
}

export function readAssertions(root, directory, command) {
  return inspect(root, directory, command, false).reason === 'verified';
}

// Only a fresh, private execution directory can supply assertion evidence.
// Existing reports are never imported. Only repository-relative names leave this boundary.
export function collectAssertions(command, root, execute) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'craft-assertions-'));
  try {
    const result = execute(directory);
    try {
      const execution = { workers: [],
        unassigned: [],
        budget: { truncated: false, remaining: 65536 } };
      result.assertionEvidence = inspect(root, directory, command, true, execution);
      if (result.assertionEvidence.reason === 'verified') {
        const { workers, unassigned, budget } = execution;
        const direct = new Set(workers.flatMap((worker) => worker.files));
        result.nodeExecution = { workers,
          unassigned: unassigned.filter((f) => !direct.has(f)),
          truncated: budget.truncated };
      }
    } catch {
      result.assertionEvidence = { reason: 'unreadable_report' };
    }
    result.assertionsRun = result.assertionEvidence.reason === 'verified';
    return result;
  } finally {
    fs.rmSync(directory, { force: true, recursive: true, maxRetries: 3 });
  }
}
