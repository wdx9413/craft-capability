import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { safePath } from './tool-cli.mjs';
import { inspectAssertions, linkedAssertions, maskCode } from '../test-quality-check.mjs';

// Preserve UTF-16 offsets used by V8 while discarding string and comment contents.
export function assertionOffsets(file) {
  const stat = fs.statSync(file);
  if (!stat.isFile() || stat.size > 1024 * 1024) return [];
  const raw = fs.readFileSync(file, 'utf8');
  const body = maskCode(raw);
  if (/\b(?:it|test|describe)\s*\.\s*(?:skip|todo|only)\b/u.test(body)) return [];
  const rows = inspectAssertions(raw, body);
  return rows.length > 2048 || rows.some(row => row.rule) ? [] : rows.map(row => row.offset);
}

// A top-level module hit is insufficient. A nested function or branch may never run.
function measured(source, functions) {
  const offsets = assertionOffsets(source);
  if (!offsets.length) return false;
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

// V8 and pathToFileURL differ on the spelling of tilde in Windows short names.
const coverageKey = url => url.replace(/%7e/giu, '~');

// Loading an unchanged export must not prove a newly added, never called
// function in the same module. Check first code offsets against V8's nested ranges.
function touchesChange(root, file, functions, changed) {
  if (!changed?.has(file)) return true;
  const lines = changed.get(file);
  const ranges = functions.flatMap(fn => fn.ranges);
  if (!lines.size || ranges.length * lines.size > 4_000_000) return false;
  const source = fs.readFileSync(safePath(root, file), 'utf8');
  let offset = 0;
  for (const [i, line] of maskCode(source).split('\n').entries()) {
    if (lines.has(i + 1) && !/^\s*(?:[{}];?|import\b.*)?\s*$/u.test(line)) {
      const start = offset + line.search(/\S/u);
      const end = offset + line.length;
      const enclosing = ranges.filter(r => r.startOffset <= start && start < r.endOffset);
      const declared = functions.slice(1).filter(fn => fn.ranges[0].startOffset >= start && fn.ranges[0].startOffset < end);
      if (enclosing.length && enclosing.every(r => r.count > 0) && (!declared.length || declared.some(fn => fn.ranges[0].count > 0))) return true;
    }
    offset += line.length + 1;
  }
  return false;
}

// A subprocess without a measured test is command-level evidence only.
function recordWorker(execution, root, scripts, tests, sources) {
  const { budget } = execution;
  const setup = setupFiles(root, tests);
  const files = new Map();
  for (const script of scripts) {
    if (!script.url.startsWith('file:///') || sources.has(coverageKey(script.url)) ||
      !script.functions.some((fn) => fn.ranges.some((range) => range.count > 0))) continue;
    const rel = path.relative(root, fileURLToPath(script.url)).split(path.sep).join('/');
    if (!/\.[cm]?[jt]sx?$/u.test(rel) || /(?:^|\/)(?:\.\.?|node_modules|\.craft|\.tmp\/craft)(?:\/|$)/u.test(rel)) continue;
    if (!setup.has(rel)) files.set(rel, script.functions);
  }
  const list = tests.length === 1 ? [] : execution.unassigned;
  if (tests.length === 1) execution.workers.push({ test: tests[0], files: list });
  for (const rel of files.keys()) {
    if (list.includes(rel)) continue;
    if (budget.remaining < rel.length) {
      budget.truncated = true;
      break;
    }
    budget.remaining -= rel.length;
    list.push(rel);
  }
  if (tests.length === 1 && list.length && !budget.truncated) {
    const test = tests[0];
    const links = linkedAssertions(test, fs.readFileSync(safePath(root, test), 'utf8'), list);
    const eligible = new Set([...new Set(links.map(link => link.file))].filter(file =>
      touchesChange(root, file, files.get(file), execution.changed)));
    execution.links.push(...links.filter(link => eligible.has(link.file)));
    if (execution.links.length > 2048) budget.truncated = true;
  }
}

function inspect(root, directory, command, fresh, execution) {
  const paths = new Map();
  for (const token of command.split(/[\s'"]+/u)) {
    if (!/\.[cm]?[jt]sx?$/u.test(token)) continue;
    const file = safePath(root, token);
    paths.set(coverageKey(pathToFileURL(fs.realpathSync(file)).href), file);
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
        const key = coverageKey(script.url);
        const source = paths.get(key);
        if (source && measured(source, script.functions)) {
          paths.delete(key);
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
export function collectAssertions(command, root, execute, changed) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'craft-assertions-'));
  try {
    const result = execute(directory);
    try {
      const execution = { workers: [], links: [], changed,
        unassigned: [],
        budget: { truncated: false, remaining: 65536 } };
      result.assertionEvidence = inspect(root, directory, command, true, execution);
      if (result.assertionEvidence.reason === 'verified') {
        const { workers, unassigned, budget } = execution;
        const direct = new Set(workers.flatMap((worker) => worker.files));
        result.nodeExecution = { workers,
          unassigned: unassigned.filter((f) => !direct.has(f)),
          truncated: budget.truncated };
        result.behaviorLinks = budget.truncated ? [] : execution.links;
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
