import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { recommendPluginsForRepo } from '../../scripts/eval-skill-triggers.mjs';
import { metrics } from './lib/outcomes.mjs';
import { getTaskDir } from './lib/task-state.mjs';
import { isolatedState } from './fixtures/isolated-state.mjs';

test('bootstrap and policy describe the workflow without setting task consent', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'policy-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  function run(name, ...args) {
    return spawnSync(process.execPath, [path.join(import.meta.dirname, name + '.mjs'), ...args],
      { cwd: root, encoding: 'utf8', env: { ...isolatedState, PATH: process.env.PATH } });
  }
  assert.match(run('quality-gates').stderr, /init-policy.mjs --dir . --detect\n/u);
  assert.equal(run('init-policy', '--tier', 'L1').status, 2);
  assert.match(run('init-policy').stdout, /maxReviewers=3/u);
  const policy = JSON.parse(fs.readFileSync(path.join(root, '.super-code/policy.json')));
  assert.equal(policy.gates.requireReview, true);
  assert.equal(policy.mode, undefined);
  assert.equal(run('check-artifacts', '--json').status, 0);
  const payload = JSON.stringify({ hook_event_name: 'SessionStart', source: 'compact' });
  assert.match(run('../hooks/bootstrap', payload).stdout, /Auto is default within authorized scope/u);
  fs.writeFileSync(path.join(root, 'package.json'), '{}');
  assert.match(JSON.stringify(recommendPluginsForRepo(root)), /manual and automatic workflows/u);
  const dir = getTaskDir(root, 'old');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'outcomes.json'), JSON.stringify({
    previous: { uses: [], attempts: 1, passed: true, firstPass: true },
  }));
  assert.equal(metrics(root)[0].mode, 'unknown');
});
