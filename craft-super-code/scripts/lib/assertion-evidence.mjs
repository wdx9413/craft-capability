import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { safePath } from './tool-cli.mjs';

// Preserve UTF-16 offsets used by V8 while discarding string and comment contents.
export function assertionOffsets(file) {
  const stat = fs.statSync(file);
  if (!stat.isFile() || stat.size > 1024 * 1024) return [];
  const ignored = /\/\*[\s\S]*?\*\/|\/\/[^\r\n]*|"(?:\\[\s\S]|[^"\\])*"|'(?:\\[\s\S]|[^'\\])*'|`(?:\\[\s\S]|[^`\\])*`/gu;
  const body = fs.readFileSync(file, 'utf8').replace(ignored, (token) => (token.startsWith('/') ? ' ' : '0').repeat(token.length));
  if (/\b(?:it|test|describe)\s*\.\s*(?:skip|todo|only)\b/u.test(body)) return [];
  if (/\bassert(?:\.ok)?\s*\(\s*true\s*[,)]/u.test(body)) return [];
  const assertion = /\b(?:assert(?:\.\w+)?|strictEqual|deepStrictEqual)\s*\(\s*[^)\s]|\bexpect\s*\(\s*[^)\s][^;]*?\)\s*\.\w+/gu;
  return [...body.matchAll(assertion)].map((match) => match.index);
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

function inspect(root, directory, command, fresh) {
  const paths = new Map();
  for (const token of command.split(/[\s'"]+/u)) {
    if (!/\.[cm]?[jt]sx?$/u.test(token)) continue;
    const file = safePath(root, token);
    paths.set(pathToFileURL(fs.realpathSync(file)).href, file);
  }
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
      for (const script of JSON.parse(fs.readFileSync(file, 'utf8')).result) {
        const source = paths.get(script.url);
        if (source && measured(source, script.functions)) paths.delete(script.url);
      }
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
// Existing reports are never imported. No paths or V8 source maps enter the receipt.
export function collectAssertions(command, root, execute) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'craft-assertions-'));
  try {
    const result = execute(directory);
    try {
      result.assertionEvidence = inspect(root, directory, command, true);
    } catch {
      result.assertionEvidence = { reason: 'unreadable_report' };
    }
    result.assertionsRun = result.assertionEvidence.reason === 'verified';
    return result;
  } finally {
    fs.rmSync(directory, { force: true, recursive: true, maxRetries: 3 });
  }
}
