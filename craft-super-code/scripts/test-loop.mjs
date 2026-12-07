#!/usr/bin/env node
/**
 * test-loop.mjs — fixture tests for scripts/loop.mjs and hooks/loop.mjs.
 */

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '..');
const loop = path.join(root, 'scripts', 'loop.mjs');
const hook = path.join(root, 'hooks', 'loop.mjs');

class UsageError extends Error {}

function run(args, input) {
  try {
    const stdout = execFileSync(process.execPath, [loop, ...args], {
      encoding: 'utf8',
      stdio: [input ? 'pipe' : 'ignore', 'pipe', 'pipe'],
      input,
    });
    return { code: 0, stdout };
  } catch (err) {
    return { code: typeof err.status === 'number' ? err.status : 2, stdout: String(err.stdout || ''), stderr: String(err.stderr || '') };
  }
}

function runHook(input) {
  try {
    const stdout = execFileSync(process.execPath, [hook], {
      input: JSON.stringify(input),
      encoding: 'utf8',
      stdio: ['pipe', 'pipe', 'ignore'],
    });
    return { code: 0, json: JSON.parse(stdout.trim() || '{}') };
  } catch (err) {
    return { code: typeof err.status === 'number' ? err.status : 2, stdout: String(err.stdout || '') };
  }
}

function main() {
  const args = process.argv.slice(2);
  if (args.includes('--help') || args.includes('-h')) {
    console.log('test-loop.mjs — fixture tests for loop.mjs and hooks/loop.mjs');
    return;
  }
  for (const arg of args) if (arg !== '--verbose') throw new UsageError(`unknown argument: ${arg}`);

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sc-loop-'));
  const results = [];
  const record = (name, ok, detail) => {
    results.push({ name, ok });
    console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${ok ? '' : ` — ${detail || ''}`}`);
  };

  try {
    const started = run(['start', '--root', tmp, '--prompt', '把测试修到全绿', '--max', '3', '--promise', 'ALL GREEN']);
    record('start creates state', started.code === 0 && fs.existsSync(path.join(tmp, '.super-code', 'loop', 'state.json')), started.stderr);
    const state = JSON.parse(fs.readFileSync(path.join(tmp, '.super-code', 'loop', 'state.json'), 'utf8'));
    record('state has finite max', state.maxIterations === 3 && state.status === 'running');
    record('state stores prompt and promise', state.prompt === '把测试修到全绿' && state.completionPromise === 'ALL GREEN');

    const tooBig = run(['start', '--root', tmp, '--prompt', 'x', '--max', '99']);
    record('max above hard cap refused', tooBig.code === 2, String(tooBig.code));
    const zero = run(['start', '--root', tmp, '--prompt', 'x', '--max', '0']);
    record('max 0 refused', zero.code === 2, String(zero.code));

    const t1 = JSON.parse(run(['tick', '--root', tmp]).stdout);
    record('tick 1 continues', t1.action === 'continue' && t1.state.iteration === 1, JSON.stringify(t1));
    const t2 = JSON.parse(run(['tick', '--root', tmp]).stdout);
    const t3 = JSON.parse(run(['tick', '--root', tmp]).stdout);
    record('tick at max stops and marks exhausted', t3.action === 'stop' && t3.state.status === 'exhausted', JSON.stringify(t3));

    // Hook: no state -> continue
    const empty = fs.mkdtempSync(path.join(tmp, 'empty-'));
    const noState = runHook({ hook_event_name: 'Stop', cwd: empty });
    record('hook does nothing without state', noState.json.continue === true);

    // Hook: running -> block with prompt
    const loopDir = path.join(tmp, '.super-code', 'loop');
    fs.writeFileSync(
      path.join(loopDir, 'state.json'),
      JSON.stringify({ schema: 1, prompt: '继续做', iteration: 0, maxIterations: 5, completionPromise: null, status: 'running', startedAt: '', updatedAt: '' }),
    );
    const blocked = runHook({ hook_event_name: 'Stop', cwd: tmp });
    record('hook blocks an active loop', blocked.json.decision === 'block', JSON.stringify(blocked.json));
    record('hook reason contains the prompt', String(blocked.json.reason || '').includes('继续做'));

    // done -> hook continues
    run(['done', '--root', tmp]);
    const afterDone = runHook({ hook_event_name: 'Stop', cwd: tmp });
    record('hook continues after done', afterDone.json.continue === true);

    // stop -> status stopped
    run(['start', '--root', tmp, '--prompt', 'x', '--max', '2']);
    run(['stop', '--root', tmp]);
    const stopped = JSON.parse(fs.readFileSync(path.join(loopDir, 'state.json'), 'utf8'));
    record('stop marks status stopped', stopped.status === 'stopped');

    // no state: status exits 1
    const noStateStatus = run(['status', '--root', empty]);
    record('status without state exits 1', noStateStatus.code === 1, String(noStateStatus.code));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }

  const failed = results.filter((r) => !r.ok).length;
  console.log(`\n${results.length - failed}/${results.length} passed`);
  process.exitCode = failed === 0 ? 0 : 1;
}

try {
  main();
} catch (err) {
  if (err instanceof UsageError) {
    console.error(`test-loop: ${err.message}`);
    process.exit(2);
  }
  console.error(`test-loop: unexpected error: ${err && err.stack ? err.stack : err}`);
  process.exit(2);
}
