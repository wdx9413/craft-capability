#!/usr/bin/env node
// Also installed as a standalone CI tool. Report parsing never runs a project command.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { execFileSync, spawnSync } from 'node:child_process';
import { parseArgs } from 'node:util';
import { fileURLToPath } from 'node:url';
import { nowIso, readJson, writeJson } from './lib/quality.mjs';
import { isTestFile, linkedAssertions, maskCode, projectFile } from './test-quality-check.mjs';

const digest = value => createHash('sha256').update(value).digest('hex');
function check(condition, message) {
  if (!condition) throw Error(message);
}

function scoreOf(source, mutants) {
  check(mutants.length > 0, 'empty mutation report');
  const detected = mutants.filter(m => m.status === 'killed').length;
  const unverified = mutants.filter(m => m.status === 'unverified').length;
  return { source, total: mutants.length, detected, unverified, score: detected * 100 / mutants.length, mutants };
}

export function parseStryker(text) {
  const value = JSON.parse(text);
  if (value.files !== undefined) {
    const mutants = [];
    for (const [file, entry] of Object.entries(value.files)) {
      for (const m of entry.mutants) {
        const status = m.status === 'Killed' ? 'killed' : ['Survived', 'NoCoverage'].includes(m.status) ? 'survived' : 'unverified';
        mutants.push({ file, line: m.location?.start?.line, status });
      }
    }
    return scoreOf('stryker', mutants);
  }
  const score = value.mutationScore ?? value.metrics?.mutationScore;
  check(Number.isFinite(score) && score >= 0 && score <= 100, 'invalid Stryker mutationScore');
  return { source: 'stryker', score, summaryOnly: true };
}

export function parsePit(xml) {
  check(!/<!DOCTYPE|<!ENTITY/iu.test(xml), 'unsupported XML declaration');
  const text = xml.replace(/<!--[\s\S]*?-->/gu, '');
  const mutants = [];
  for (const [, attributes, content = ''] of text.matchAll(/<mutation\b([^>]*?)(?:\/>|>([\s\S]*?)<\/mutation>)/gu)) {
    const detected = /\bdetected\s*=\s*['"]true['"]/iu.test(attributes);
    const result = /\bstatus\s*=\s*['"]([^'"]+)['"]/iu.exec(attributes)?.[1];
    // Legacy PIT has only detected. A timeout or a non-viable mutation is not a kill.
    const status = detected && (!result || result === 'KILLED') ? 'killed'
      : !detected && (!result || ['SURVIVED', 'NO_COVERAGE'].includes(result)) ? 'survived' : 'unverified';
    const file = /<sourceFile>([^<]+)<\/sourceFile>/u.exec(content)?.[1];
    const line = Number(/<lineNumber>(\d+)<\/lineNumber>/u.exec(content)?.[1]);
    mutants.push({ file, line, status });
  }
  check(mutants.length === (text.match(/<mutation\b/gu) ?? []).length, 'malformed PIT XML');
  return scoreOf('pit', mutants);
}

function readFile(full, limit) {
  const stat = fs.lstatSync(full);
  check(stat.isFile() && stat.size <= limit, 'expected a bounded regular file');
  return fs.readFileSync(full, 'utf8');
}

export function mutationReport(root, report, { threshold = 80, baseline, update = false, targets, tests = [], lines } = {}) {
  check(Number.isFinite(threshold) && threshold >= 0 && threshold <= 100, '--threshold must be 0..100');
  const file = path.resolve(report);
  if (targets) projectFile(root, path.relative(root, file).split(path.sep).join('/'));
  const text = readFile(file, 8 * 1024 * 1024).trim();
  const parsed = text.startsWith('{') ? parseStryker(text) : parsePit(text);
  const { mutants, score, ...counts } = parsed;
  const baselineFile = baseline ? path.resolve(baseline) : projectFile(root, '.super-code/mutation-baseline.json');
  const previous = fs.existsSync(baselineFile) ? readJson(baselineFile)?.score : null;
  check(previous === null || (Number.isFinite(previous) && previous >= 0 && previous <= 100), 'invalid mutation baseline');
  let below_threshold = score < threshold;
  const below_baseline = previous !== null && score < previous;
  let reason;
  if (parsed.unverified) reason = 'invalid_mutant_results';
  if (targets) {
    const fresh = fs.statSync(file).mtimeMs;
    if (!targets.length) reason = 'missing_mutation_targets';
    for (const target of targets) {
      const name = path.basename(target);
      const pitMatch = parsed.source === 'pit' && targets.filter(t => path.basename(t) === name).length === 1;
      const matched = mutants?.filter(m => (m.file === target || (pitMatch && m.file === name)) &&
        Number.isSafeInteger(m.line) && m.line > 0 && (!lines?.has(target) || lines.get(target).has(m.line)));
      if (!matched?.length) reason = 'missing_mutation_targets';
      else if (scoreOf(parsed.source, matched).score < threshold) below_threshold = true;
    }
    if ([...new Set([...targets, ...tests])].some(name => fs.statSync(projectFile(root, name)).mtimeMs > fresh)) reason = 'stale_mutation_report';
  }
  const status = reason ? 'unverified' : below_threshold || below_baseline ? 'fail' : 'pass';
  const updated = update && !reason;
  if (updated) writeJson(baselineFile, { schema: 'super-code.mutation-baseline.v1', score, updated_at: nowIso() });
  return { schema: 'super-code.mutation.v1', root, report: path.relative(root, file).split(path.sep).join('/'),
    ...counts, score: Math.round(score * 100) / 100, threshold, baseline: previous, updated, ok: status === 'pass', status,
    reason, below_threshold, below_baseline, evidence: digest(text), external: true };
}

// Instrument only the explicitly selected test in the read-only child. An ERR_ASSERTION
// string, incidental test failure, or failing setup must not count as a kill. Match the
// actual exception object and its exact assertion call site in the fixed test file.
export async function observeAssertions(test, assert, run, syncExports) {
  const { pathToFileURL } = process.getBuiltinModule('node:url');
  const { resolve } = process.getBuiltinModule('node:path');
  const absolute = resolve(test);
  const paths = [absolute, pathToFileURL(absolute).href];
  const calls = [], failures = new Map();
  for (const binding of [assert, assert.strict]) {
    for (const method of ['ok', 'equal', 'strictEqual', 'notEqual', 'notStrictEqual', 'deepEqual', 'deepStrictEqual', 'match', 'throws']) {
      const original = binding[method];
      binding[method] = function record(...args) {
        const stack = {};
        Error.captureStackTrace(stack, record);
        const frame = stack.stack.split('\n')[1];
        const location = paths.some(file => frame.includes(file + ':')) && /:(\d+):(\d+)\)?$/u.exec(frame);
        const site = location && { method, line: Number(location[1]), column: Number(location[2]) };
        try {
          const result = original(...args);
          if (site) calls.push(site);
          return result;
        } catch (error) {
          if (site && error instanceof assert.AssertionError) failures.set(error, site);
          throw error;
        }
      };
    }
  }
  syncExports();
  const cases = [], failed = [];
  let summary;
  for await (const { type, data } of run({ files: [test], isolation: 'none' })) {
    if (type === 'test:summary' && !data.file) summary = data;
    if (type !== 'test:pass' && type !== 'test:fail') continue;
    cases.push(data.name);
    if (type === 'test:fail') {
      const error = data.details.error;
      failed.push(failures.get(error) ?? failures.get(error?.cause));
    }
  }
  return { cases, failed, calls, summary };
}

const runner = `(${observeAssertions.toString()})(process.argv[2], require('node:assert'), require('node:test').run,
  require('node:module').syncBuiltinESMExports).then(result => process.stdout.write(JSON.stringify(result)));`;

const replacements = { '>=': '>', '<=': '<', '>': '>=', '<': '<=', '===': '!==', '!==': '===', '==': '!=', '!=': '==',
  true: 'false', false: 'true', '&&': '||', '||': '&&', '+': '-', '-': '+' };
function selectMutants(source, max, lines) {
  const selected = [];
  const operators = /\b(?:true|false)\b|(?<![=<>!])(?:!==?|===?|[<>]=?)(?![=<>])|&&|\|\||(?<=[\w)\]]\s)[+-](?=\s[\w(])/gu;
  for (const match of maskCode(source).matchAll(operators)) {
    const line = source.slice(0, match.index).split('\n').length;
    if (lines && !lines.has(line)) continue;
    const from = match[0], to = replacements[from];
    selected.push({ line, from, to, index: match.index });
    if (selected.length === max) break;
  }
  return selected;
}

function approvedFile(root, name) {
  check(typeof name === 'string' && /^[\w][\w./-]*\.[cm]?js$/u.test(name), 'expected a repository-relative JS file');
  const full = projectFile(root, name);
  check(fs.realpathSync.native(full) === full && fs.lstatSync(full).nlink === 1, 'unsafe path alias');
  return readFile(full, 512 * 1024);
}

export function runSelective({ root, command, mutate, regression, base = 'HEAD', maxMutants = 2, timeoutMs, lines }) {
  check(Boolean(mutate) !== Boolean(regression), 'choose one of --mutate or --regression');
  check(Number.isSafeInteger(maxMutants) && maxMutants >= 1 && maxMutants <= 5, '--max-mutants expects 1..5');
  const budget = timeoutMs ?? 15000;
  check(Number.isSafeInteger(budget) && budget > 0 && budget <= 30000, '--timeout-ms expects 1..30000');
  const start = Date.now();
  const test = /^node --test ([\w./-]+)$/u.exec(command)?.[1];
  const file = mutate || regression;
  check(test && isTestFile(test) && !isTestFile(file), 'explicit --cmd "node --test test-file.mjs" and a production source required');
  root = fs.realpathSync.native(root);
  const raw = approvedFile(root, test), current = approvedFile(root, file);
  const links = linkedAssertions(test, raw, [file]);
  check(links.length, 'no associated assertion in the selected test');
  const info = { source: 'isolated-node', file, test, testDigest: digest(raw), sourceDigest: digest(current) };
  const run = source => {
    const temp = fs.realpathSync.native(os.tmpdir());
    check(!temp.startsWith(root + path.sep) && temp !== root, 'temporary copy must be outside project');
    const dir = fs.mkdtempSync(path.join(temp, 'craft-selective-'));
    let report;
    try {
      for (const [name, data] of [[test, raw], [file, source]]) {
        const target = path.join(dir, name);
        fs.mkdirSync(path.dirname(target), { recursive: true });
        fs.writeFileSync(target, data, { flag: 'wx', mode: 0o600 });
      }
      const timeout = start + budget - Date.now();
      if (timeout <= 0) return { status: 'timeout' };
      const child = spawnSync(process.execPath, ['--permission', `--allow-fs-read=${dir}`, '-', test], {
        cwd: dir, input: runner, encoding: 'utf8', windowsHide: true, timeout,
        maxBuffer: 256 * 1024, killSignal: 'SIGKILL', env: { SystemRoot: process.env.SystemRoot },
      });
      if (child.error?.code === 'ETIMEDOUT') return { status: 'timeout' };
      if (child.status !== 0 || child.error) return { status: 'runner_error' };
      report = JSON.parse(child.stdout);
    } catch { return { status: 'runner_error' }; }
    finally { fs.rmSync(dir, { force: true, recursive: true, maxRetries: 4 }); }
    const { cases, failed, calls, summary } = report;
    const counts = summary.counts;
    if (!counts.tests || counts.tests !== cases.length || counts.skipped || counts.todo || counts.cancelled || counts.failed !== failed.length) return { status: 'incomplete' };
    const key = digest(JSON.stringify(cases));
    const linked = site => site && links.find(link => link.line === site.line && link.method === site.method &&
      (site.column === link.column || site.column === link.column + 'assert.'.length));
    const reached = calls.map(linked).filter(Boolean);
    if (summary.success && counts.passed === counts.tests && reached.length) return { status: 'passed', key, reached, count: counts.passed };
    if (!summary.success && failed.length === 1 && linked(failed[0])) return { status: 'assertion_failed', key, site: linked(failed[0]) };
    return { status: 'unverified' };
  };
  const sameFailure = (bad, good) => bad.status === 'assertion_failed' && good.status === 'passed' && bad.key === good.key && good.reached.includes(bad.site);
  const finish = (status, green, detail) => ({ ...info, ...detail, status, ok: status === 'pass', durationMs: Date.now() - start,
    current: green.status, assertions: green.reached ?? [], passed: green.count ?? 0 });
  if (regression) {
    const git = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8', stdio: 'pipe', timeout: 3000, maxBuffer: 512 * 1024 });
    const baseSha = git('rev-parse', '--verify', '--end-of-options', `${base}^{commit}`).trim();
    const old = git('cat-file', 'blob', `${baseSha}:${file}`);
    check(old !== current, 'regression needs different source versions');
    const before = run(old);
    const after = run(current);
    const status = sameFailure(before, after) ? 'pass' : before.status === 'passed' || after.status === 'assertion_failed' ? 'fail' : 'unverified';
    return finish(status, after, { baseSha, previousDigest: digest(old), previous: before.status, assertion: before.site });
  }
  const mutations = selectMutants(current, maxMutants, lines);
  check(mutations.length, 'no supported mutation points in selected source');
  const control = run(current);
  if (control.status !== 'passed') return finish('unverified', control, { reason: 'control_not_green' });
  const mutants = [];
  for (const { line, from, to, index } of mutations) {
    const result = run(current.slice(0, index) + to + current.slice(index + from.length));
    const status = sameFailure(result, control) ? 'killed' : result.key === control.key && result.status === 'passed' ? 'survived' : 'unverified';
    mutants.push({ line, from, to, status, outcome: result.status, assertion: result.site });
    if (status === 'unverified') break;
  }
  const final = run(current);
  const counts = scoreOf(info.source, mutants);
  const status = counts.unverified || final.status !== 'passed' || final.key !== control.key ? 'unverified'
    : counts.detected === counts.total ? 'pass' : 'fail';
  return finish(status, final, { ...counts, limit: maxMutants });
}

function main() {
  const strings = ['root', 'report', 'baseline', 'threshold', 'cmd', 'mutate', 'regression', 'max-mutants', 'timeout-ms', 'base'];
  const { values } = parseArgs({ options: { ...Object.fromEntries(strings.map(name => [name, { type: 'string' }])),
    help: { type: 'boolean', short: 'h' }, json: { type: 'boolean' }, update: { type: 'boolean' } } });
  if (values.help) return console.log(`mutation-gate.mjs [--root DIR] [--json]
  --report FILE [--threshold 80] [--baseline FILE] [--update]  (Stryker JSON / PIT XML)
  --mutate FILE [--max-mutants 1..5] | --regression FILE [--base REF]
    --cmd "node --test test-file.mjs" [--timeout-ms 1..30000] (isolated, two JS files only)`);
  const root = path.resolve(values.root ?? '.');
  check([values.report, values.mutate, values.regression].filter(Boolean).length === 1, 'choose --report, --mutate or --regression');
  check(values.report || !(values.update || values.baseline || values.threshold), 'ratchet options require --report');
  const report = values.report ? mutationReport(root, values.report, { threshold: Number(values.threshold ?? 80), baseline: values.baseline, update: values.update })
    : runSelective({ root, command: values.cmd, mutate: values.mutate, regression: values.regression, base: values.base,
      maxMutants: Number(values['max-mutants'] ?? 2), timeoutMs: Number(values['timeout-ms'] ?? 15000) });
  if (values.json) console.log(JSON.stringify(report, null, 2));
  else console.log(`mutation-gate: ${report.source} ${report.status.toUpperCase()} score=${report.score ?? 'n/a'} threshold=${report.threshold ?? 'n/a'} baseline=${report.baseline ?? 'none'}`);
  process.exitCode = report.ok ? 0 : report.status === 'unverified' ? 2 : 1;
}

if (process.argv[1] && path.basename(process.argv[1]) === 'mutation-gate.mjs' && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try { main(); }
  catch (err) { console.error('mutation-gate: ' + err.message); process.exitCode = 2; }
}
