#!/usr/bin/env node
/**
 * craft-eval runner for craft-super-code deterministic regression checks.
 *
 * Receives CRAFT_EVAL_CASE_ID and runs the corresponding local script with
 * the package root as cwd. Writes only a small JSON summary to
 * outputs/result.json — never raw stdout/stderr.
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const packageRoot = path.resolve(here, '..');

const COMMANDS = {
  'validate-skills': [process.execPath, ['scripts/validate-skills.mjs', '--json']],
  'run-evals': [process.execPath, ['scripts/run-evals.mjs', '--json', '--min-rank1', '90']],
  'run-holdout': [process.execPath, ['scripts/run-holdout.mjs', '--json']],
  'test-generate-docs': [process.execPath, ['scripts/test-generate-docs.mjs']],
  'test-behavioral-evals': [process.execPath, ['scripts/test-behavioral-evals.mjs']],
  'test-guard': [process.execPath, ['scripts/test-guard.mjs']],
  'test-detect-stack': [process.execPath, ['scripts/test-detect-stack.mjs']],
  'test-init-docs': [process.execPath, ['scripts/test-init-docs.mjs']],
  'test-loop': [process.execPath, ['scripts/test-loop.mjs']],
  'test-orchestrate': [process.execPath, ['scripts/test-orchestrate.mjs']],
  'behavioral-dry-run': [process.execPath, ['scripts/run-behavioral-evals.mjs', '--dry-run', '--json']],
  'test-quality-tools': [process.execPath, ['scripts/test-quality-tools.mjs']],
};

const argvCase = process.argv[2] && process.argv[2].startsWith('--case=')
  ? process.argv[2].slice('--case='.length)
  : null;
const id = argvCase || process.env.CRAFT_EVAL_CASE_ID;
const entry = COMMANDS[id];
if (!entry) {
  console.error(`unknown CRAFT_EVAL_CASE_ID: ${id}`);
  process.exit(2);
}

const [cmd, args] = entry;
let exitCode = 0;
let output = '';
let error = null;
try {
  output = execFileSync(cmd, args, {
    cwd: packageRoot,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    timeout: 120000,
    maxBuffer: 8 * 1024 * 1024,
  });
} catch (e) {
  exitCode = typeof e.status === 'number' ? e.status : 1;
  output = String(e.stdout || '');
  error = String(e.stderr || e.message || '').slice(0, 2000);
}

// Derive a compact summary without storing raw stdout.
let summary = {};
try {
  const firstJson = output.match(/\{[\s\S]*\}/);
  if (firstJson) {
    const parsed = JSON.parse(firstJson[0]);
    summary = {
      ok: parsed.ok ?? null,
      passed: parsed.passed ?? parsed.summary?.passed ?? parsed.rank1?.hits ?? null,
      failed: parsed.failed ?? parsed.summary?.failed ?? null,
      rank1Rate: parsed.rank1?.rate ?? null,
      rank1Ok: parsed.rank1?.ok ?? null,
      holdoutRate: parsed.rank1?.rate ?? null,
      errors: Array.isArray(parsed.errors) ? parsed.errors.length : null,
      warnings: Array.isArray(parsed.warnings) ? parsed.warnings.length : null,
    };
  }
} catch {
  // Non-JSON output is summarized by exit code only.
}

// Fixture test scripts print "N/N passed"; capture just that number.
const fixture = output.match(/(\d+)\/(\d+)\s+passed/);
if (fixture) {
  summary.passed = Number(fixture[1]);
  summary.failed = Number(fixture[2]) - Number(fixture[1]);
}

const outDir = path.resolve(packageRoot, 'outputs');
fs.mkdirSync(outDir, { recursive: true });
fs.writeFileSync(path.join(outDir, 'result.json'), JSON.stringify({
  ok: exitCode === 0,
  exitCode,
  command: id,
  summary,
  error,
}, null, 2) + '\n');

process.exit(exitCode);
