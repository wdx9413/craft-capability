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

export function readAssertions(root, directory, command) {
  const paths = new Map();
  for (const token of command.split(/[\s'"]+/u)) {
    if (!/\.[cm]?[jt]sx?$/u.test(token)) continue;
    const file = safePath(root, token);
    paths.set(pathToFileURL(fs.realpathSync(file)).href, file);
  }
  if (!paths.size) return false;
  // Each Node test worker produces its own V8 files, including subprocesses.
  // Parse one file at a time and bound both individual and aggregate input.
  const fileLimit = 32 * 1024 * 1024;
  const batchLimit = Math.min(paths.size, 4) * fileLimit;
  let bytes = 0;
  for (const name of fs.readdirSync(directory)) {
    const file = safePath(directory, name);
    const stat = fs.lstatSync(file);
    bytes += stat.size;
    if (!stat.isFile() || stat.size > fileLimit || bytes > batchLimit) return false;
    for (const script of JSON.parse(fs.readFileSync(file, 'utf8')).result) {
      const source = paths.get(script.url);
      if (source && measured(source, script.functions)) paths.delete(script.url);
    }
  }
  return paths.size === 0;
}

// Only a fresh, private execution directory can supply assertion evidence.
// Existing reports are never imported. No paths or V8 source maps enter the receipt.
export function collectAssertions(command, root, execute) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'craft-assertions-'));
  try {
    const result = execute(directory);
    try {
      result.assertionsRun = readAssertions(root, directory, command);
    } catch {
      result.assertionsRun = false;
    }
    return result;
  } finally {
    fs.rmSync(directory, { force: true, recursive: true, maxRetries: 3 });
  }
}
