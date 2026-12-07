#!/usr/bin/env node
/**
 * craft-eval runner for craft-usage deterministic checks.
 *
 * Runs the command selected by CRAFT_EVAL_CASE_ID with the package root as
 * cwd and writes only a compact JSON summary to outputs/result.json.
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const packageRoot = path.resolve(here, '..');

const COMMANDS = {
  'npm-test': ['npm', ['test']],
  'smoke-real-logs': [process.execPath, ['scripts/smoke-real-logs.mjs', '--json', '--from', '2026-12-01T00:00:00Z']],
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
    shell: process.platform === 'win32' && cmd === 'npm',
  });
} catch (e) {
  exitCode = typeof e.status === 'number' ? e.status : 1;
  output = String(e.stdout || '');
  error = String(e.stderr || e.message || '').slice(0, 2000);
}

let summary = {};
if (id === 'npm-test') {
  const pass = output.match(/ℹ\s+pass\s+(\d+)/);
  const fail = output.match(/ℹ\s+fail\s+(\d+)/);
  summary = {
    testsPassed: pass ? Number(pass[1]) : null,
    testsFailed: fail ? Number(fail[1]) : null,
    coverage100: /all files\s*\|\s*100\.00\s*\|\s*100\.00\s*\|\s*100\.00/.test(output),
  };
} else if (id === 'smoke-real-logs') {
  try {
    const parsed = JSON.parse(output);
    summary = {
      schema: parsed.schema,
      claudeRequests: parsed.hosts?.claude?.requests ?? null,
      codexRequests: parsed.hosts?.codex?.requests ?? null,
      unavailableSources: parsed.unavailableSources ?? null,
      overviewRows: parsed.overviewRows?.daily ?? null,
    };
  } catch {
    summary = { parseError: true };
  }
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
