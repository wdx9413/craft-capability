#!/usr/bin/env node
// Also copied into standalone CI; keep the scanner independent of plugin services.
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { parseArgs } from 'node:util';
import { fileURLToPath } from 'node:url';

const rules = [
  ['disabled-test', /(?:\.skip\s*\(|\bxit\s*\(|\bxdescribe\s*\(|@pytest\.mark\.skip|unittest\.skip)/u],
  ['vacuous-assertion', /\b(?:assert\s+(?:True|1)\b|(?:assertTrue|assertEqual[s]?)\s*\(\s*(?:true\s*\)|([\w.]+)\s*,\s*\1\s*\)))/u],
  ['sleep-in-test', /(?:\bThread\.sleep\s*\(|\btime\.sleep\s*\(|\bawait\s+sleep\s*\(|\bsetTimeout\s*\(\s*\d+\s*\)\s*\))/u],
  ['snapshot-only', /toMatchSnapshot\s*\(/u],
];
const codeFile = /\.(?:[cm]?[jt]sx?|java|kt|go|py)$/u;
export function isTestFile(file) {
  return /(?:^|\/)(?:(?:__tests__|tests?|specs?)\/|test[-_.])|(?:\.(?:test|spec)\.|_test\.(?:py|go)$|(?:Tests?|IT)\.(?:java|kt)$)/u.test(file);
}

// Do not resolve a supplied alias, follow a junction, or accept a Windows device/stream.
export function projectFile(root, file) {
  let full = root;
  for (const part of file.split('/')) {
    if (!part || /[\\:\0-\x1f]|[. ]$|^(?:\.git|con|prn|aux|nul|com\d|lpt\d)(?:\.|$)/iu.test(part)) throw Error('unsafe project path');
    full = path.join(full, part);
    if (fs.lstatSync(full, { throwIfNoEntry: false })?.isSymbolicLink()) throw Error('symlink not allowed');
  }
  return full;
}

// Keep UTF-16 offsets for V8, line numbers, and separate literals when normalizing comparisons.
const ignored = /\/\*[\s\S]*?\*\/|\/\/[^\r\n]*|"(?:\\[\s\S]|[^"\\])*"|'(?:\\[\s\S]|[^'\\])*'|`(?:\\[\s\S]|[^`\\])*`/gu;
export function maskCode(raw) {
  return raw.replace(ignored, token => token.startsWith('/') ? token.replace(/[^\r\n]/gu, c => ' '.repeat(c.length))
    : (token.startsWith('`') && token.includes('${') ? 'x' : '0').repeat(token.length));
}
const normalize = text => text.replace(/\s+|\/\*[\s\S]*?\*\/|\/\/[^\r\n]*|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`(?:\\.|[^`\\])*`/gu,
  token => /["'`]/u.test(token[0]) ? token : '');

function argumentsAt(body, open) {
  const args = [];
  let from = open + 1, depth = 0;
  for (let i = from; i < Math.min(body.length, open + 8192); i++) {
    const c = body[i];
    if (!depth && (c === ',' || c === ')')) {
      args.push([from, i]);
      if (c === ')') return { args, end: i + 1 };
      from = i + 1;
    } else if ('([{'.includes(c)) depth++;
    else if (')]}'.includes(c)) depth--;
  }
}

const identifier = /[\p{L}$_]/u;
function dynamic(code) {
  return identifier.test(code.replace(/\b(?:true|false|null|undefined|NaN|Infinity|0x[\da-f]+|\d+(?:e[+-]?\d+)?n?)\b|\b\w+(?=\s*:)/giu, ''));
}
const comparison = /^(?:not)?(?:deep)?(?:strict)?equal[s]?$|^(?:doesNotMatch|match|to(?:Be|Equal|StrictEqual|Match|Contain|HaveLength|BeGreaterThan|BeLessThan))$/iu;
function weakness(method, operands, literal, mocks) {
  const [a, b] = operands;
  const left = a.code.trim();
  if (/^(.+?)\s*(?:===?|!==?|>=|<=)\s*\1$/u.test(a.text)) return 'vacuous-assertion';
  if (/^toHaveBeen|^toBeCalled|^toReturn/u.test(method) || /\.mock\b|\b(?:jest|vi|sinon)\./u.test(left) ||
      mocks.has(/^[\w$]+/u.exec(left)?.[0])) return 'mock-only';
  if (/^(?:doesNotThrow|doesNotReject|ifError|fail|toBeDefined|toBeTruthy|toBeFalsy|not\.toThrow|expect)$/u.test(method) ||
      (!comparison.test(method) && !/^(?:assert|ok|throws|rejects|toThrow)$/u.test(method))) return 'ineffective-assertion';
  if (!left || (comparison.test(method) && !b?.code.trim()) || (b && a.text === b.text) ||
      /\|\|\s*(?:true|1)\b|\b(?:true|1)\s*\|\|/u.test(left) ||
      !operands.some(({ code }) => dynamic(code) && !literal.has(code.trim()))) return 'vacuous-assertion';
}

export function inspectAssertions(raw, body = maskCode(raw)) {
  const literal = new Set(), mocks = new Set(), rows = [];
  for (const [, name, value] of body.matchAll(/\b(?:const|let|var)\s+([\w$]+)\s*=\s*([^;\n]+)/gu)) {
    if (!dynamic(value)) literal.add(name);
    if (/\b(?:mock(?:ito)?|jest|vi|sinon|spyOn|createMock|mockReturnValue|mockResolvedValue)\b/iu.test(value)) mocks.add(name);
  }
  const call = /(?<![\w$.])((?:assert(?:\.\w+)?|strictEqual|deepStrictEqual|expect))\s*\(/gu;
  for (const match of body.matchAll(call)) {
    const first = argumentsAt(body, match.index + match[0].length - 1);
    if (!first) continue;
    let method = match[1].split('.').at(-1);
    let args = first.args;
    if (method === 'expect') {
      const matcher = /^\s*\.\s*((?:not\.)?\w+)\s*\(/u.exec(body.slice(first.end, first.end + 128));
      if (matcher) {
        method = matcher[1];
        args = [args[0], ...(argumentsAt(body, first.end + matcher[0].length - 1)?.args ?? [])];
      }
    }
    const operands = args.slice(0, comparison.test(method) ? 2 : 1).map(([start, end]) =>
      ({ code: body.slice(start, end), text: normalize(raw.slice(start, end)) }));
    rows.push({ offset: match.index, call: match[1], method, operands, rule: weakness(method, operands, literal, mocks) });
    if (rows.length > 2048) break;
  }
  return rows;
}

// Only direct relative imports used as assertion operands qualify. A loaded module,
// unrelated assertion, mock, shadowed name, or a test message is not a data link.
export function linkedAssertions(test, raw, files) {
  const body = maskCode(raw);
  if (/\b(?:it|test|describe)\s*\.\s*(?:skip|todo|only)\b|\b(?:mock|spyOn)\s*\(|\bassert\.\w+\s*=(?!=)|\b(?:function|let|var)\s+(?:assert|require)\b/u.test(body)) return [];
  const bindings = new Map(), builtins = new Set(), links = [];
  const imports = /\b(?:import\s+([\w$*{}, \t\n\r]+?)\s+from\s*|const\s+([\w${},: \t]+)\s*=\s*require\s*\(\s*)['"]([^'"\r\n]+)['"]/gu;
  for (const match of raw.matchAll(imports)) {
    if (!body.startsWith(match[1] ? 'import' : 'const', match.index)) continue;
    const spec = match[3];
    const names = (match[1] ?? match[2]).replace(/[{}*]/gu, '').split(',').map(n => n.trim().split(/\s+|\s*:\s*/u).at(-1));
    if (/^(?:node:)?assert(?:\/strict)?$/u.test(spec)) {
      for (const name of names) builtins.add(name);
    } else if (spec.startsWith('.')) {
      const rel = path.posix.join(path.posix.dirname(test), spec);
      const file = files.find(f => f === rel || f.replace(/(?:\/index)?\.[cm]?js$/u, '') === rel);
      if (file) for (const name of names) bindings.set(name, file);
    }
  }
  // Do not guess which lexical scope a shadowed local belongs to. Track only
  // simple reads/calls and immutable assignments, never a recomputed expectation.
  const shadowed = new Set();
  for (const m of body.matchAll(/(?:function\s*\w*\s*\(([^()]*)\)|\(([^()]*)\)\s*=>|\b(\w+)\s*=>)/gu)) {
    for (const name of (m[1] ?? m[2] ?? m[3]).match(/[\w$]+/gu) ?? []) shadowed.add(name);
  }
  const origin = expr => {
    const input = expr.trim().replace(/^(?:await\s+|\(\s*\)\s*=>\s*)/u, '');
    const read = /^([\w$]+)(?:\.[\w$]+|\[\w+\])*/u.exec(input);
    if (!read || shadowed.has(read[1])) return;
    let rest = input.slice(read[0].length).trim();
    if (rest.startsWith('(')) {
      const args = argumentsAt(rest, 0);
      if (!args) return;
      rest = rest.slice(args.end).trim();
    }
    if (/^(?:\.[\w$]+|\[\w+\])*(?:\s*(?:[!=]==?|[<>]=?)\s*(?:true|false|null|\d+))?$/u.test(rest)) return bindings.get(read[1]);
  };
  for (const [, kind, name, value] of body.matchAll(/\b(const|let|var)\s+([\w$]+)\s*=\s*([^;\n]+)/gu)) {
    if (/^require\s*\(/u.test(value)) continue;
    if (bindings.has(name) || builtins.has(name)) shadowed.add(name);
    const file = origin(value);
    if (kind === 'const' && file && !value.includes('=>')) bindings.set(name, file);
  }
  for (const row of inspectAssertions(raw, body)) {
    const name = row.call.split('.')[0];
    if (row.rule || !builtins.has(name) || shadowed.has(name)) continue;
    const actual = row.operands.find(op => origin(op.code));
    if (!actual || /\|\||&&|\?|\b(?:typeof|instanceof)\b/u.test(actual.code) || row.operands.some(op => op !== actual && origin(op.code))) continue;
    const prefix = raw.slice(0, row.offset);
    links.push({ test, file: origin(actual.code), line: prefix.split('\n').length, column: row.offset - prefix.lastIndexOf('\n'), method: row.method });
  }
  return links;
}

function duplicateTests(raw, body, seen, emit) {
  for (const m of body.matchAll(/\b(?:it|test)\s*\(/gu)) {
    const callback = argumentsAt(body, m.index + m[0].length - 1)?.args.at(-1);
    if (!callback) continue;
    const key = normalize(raw.slice(...callback));
    if (!/=>|function/u.test(key)) continue;
    if (seen.has(key)) emit(m.index, 'duplicate-test');
    seen.add(key);
  }
}

const testBranch = /\b(?:isTest(?:ing|Mode|Env)?|testOnly|forTesting|skipAuth|bypassAuth|TESTING|TEST_MODE|JEST_WORKER_ID|NODE_TEST_CONTEXT|PYTEST_CURRENT_TEST|VITEST)\b|\b(?:NODE_ENV|ENVIRONMENT|APP_ENV|env|profile)\b\s*(?:===?|is)\s*['"]test['"]/iu;
export function scanQuality(root, files, strategy = {}, changed) {
  const findings = [], seen = new Set();
  const sources = [], scanned = [], incomplete = [];
  let bytes = 0;
  for (const file of new Set(files)) {
    if (!codeFile.test(file)) continue;
    const full = projectFile(root, file);
    const stat = fs.statSync(full, { throwIfNoEntry: false });
    if (!stat) continue;
    const test = isTestFile(file);
    (test ? scanned : sources).push(file);
    bytes += stat.size;
    if (!stat.isFile() || stat.size > 1024 * 1024 || bytes > 16 * 1024 * 1024) {
      incomplete.push(file);
      continue;
    }
    const raw = fs.readFileSync(full, 'utf8');
    const body = maskCode(raw);
    const original = raw.split(/\r?\n/u);
    const emit = (line, rule) => {
      if (changed?.has(file) && !changed.get(file).has(line)) return;
      const severity = ['snapshot-only', 'sleep-in-test'].includes(rule) ? 'minor' : 'major';
      findings.push({ file, line, rule, severity });
    };
    for (const [i, line] of body.split(/\r?\n/u).entries()) {
      if (test) {
        for (const [id, re] of rules) if (re.test(line)) emit(i + 1, id);
      } else if (strategy.protectProductionCode !== false && /\b(?:if|when|unless|case)\b|\?|&&|\|\|/u.test(line) &&
        (testBranch.test(line) || (/\b(?:NODE_ENV|ENVIRONMENT|APP_ENV|env|profile)\b/u.test(line) && testBranch.test(original[i])))) emit(i + 1, 'production-test-branch');
    }
    if (test && /\.[cm]?[jt]sx?$/u.test(file)) {
      const at = (offset, rule) => emit(body.slice(0, offset).split('\n').length, rule);
      for (const row of inspectAssertions(raw, body)) if (row.rule) at(row.offset, row.rule);
      if (strategy.detectRedundantTests !== false) duplicateTests(raw, body, seen, at);
    }
  }
  return { scanned, sources, findings, incomplete, ok: !findings.length && !incomplete.length };
}

function main() {
  const { values } = parseArgs({ options: { root: { type: 'string' }, base: { type: 'string' }, diff: { type: 'string' },
    files: { type: 'string' }, strict: { type: 'boolean' }, json: { type: 'boolean' }, help: { type: 'boolean', short: 'h' } } });
  if (values.help) return console.log('test-quality-check.mjs [--root DIR] [--base REF | --diff FILE | --files a,b] [--strict] [--json]');
  const root = path.resolve(values.root ?? '.');
  const files = values.files !== undefined ? values.files.split(',').map(f => f.trim()).filter(Boolean)
    : values.diff ? [...fs.readFileSync(values.diff, 'utf8').matchAll(/^\+\+\+ b\/(.+)$/gmu)].map(m => m[1])
      : execFileSync('git', ['-C', root, 'diff', '--name-only', '-z', '--end-of-options', values.base ?? 'HEAD~1', '--'], { encoding: 'utf8' }).split('\0');
  if (!files.length && values.files !== undefined) throw Error('--files requires a value');
  const report = { schema: 'super-code.test-quality.v1', root, ...scanQuality(root, files) };
  if (values.json) console.log(JSON.stringify(report, null, 2));
  else {
    for (const f of report.findings) console.log(`${f.severity.toUpperCase()} ${f.file}:${f.line} ${f.rule}`);
    console.log(`test-quality-check: ${report.findings.length} finding(s) — ${report.ok ? 'PASS' : values.strict ? 'FAIL' : 'WARN'}`);
  }
  process.exitCode = values.strict && !report.ok ? 1 : 0;
}

if (process.argv[1] && path.basename(process.argv[1]) === 'test-quality-check.mjs' && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try { main(); }
  catch (err) { console.error('test-quality-check: ' + err.message); process.exitCode = 2; }
}
