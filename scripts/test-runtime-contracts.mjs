import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { isolatedState } from '../craft-super-code/scripts/fixtures/isolated-state.mjs';
import { startLoop, tickLoop, readLoopState, loopStatePath, checkAnswerSentinels } from '../craft-super-code/scripts/craft-loop.mjs';
import { legacyRepoStatePath, resolveRuntimeTmpDir } from '../craft-super-code/scripts/lib/runtime-paths.mjs';
import { safePath, safeRuntimePath } from '../craft-super-code/scripts/lib/tool-cli.mjs';
import { clearTaskReworkCounter, getTaskDir, updateDeliveryStatus } from '../craft-super-code/scripts/lib/task-state.mjs';
import { resolveMultiRepoDecision } from '../craft-super-code/scripts/lib/git-topology.mjs';
import { recordBreakerFailure, readBreakerState, resetBreaker } from '../craft-super-code/scripts/lib/circuit-breaker.mjs';

test('a project under tasks/ is not a private task directory', t => {
  const root = path.join(fixture(t), 'tasks', 'project');
  fs.mkdirSync(root, { recursive: true });
  const signature = { hash: 'a', headline: 'failure' };
  recordBreakerFailure(root, signature);
  assert.deepEqual(fs.readdirSync(root), []);
  assert.equal(readBreakerState(root).strikes, 1);
  assert.equal(readBreakerState({ root, taskId: 'a' }).strikes, 0);
  recordBreakerFailure({ root, taskId: 'a' }, signature);
  resetBreaker(root);
  assert.equal(readBreakerState({ root, taskId: 'a' }).strikes, 1);
  assert.throws(() => readBreakerState({ root, taskId: '../escape' }), /task/i);
});

function fixture(t) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'craft-contract-'));
  t.after(() => fs.rmSync(base, { recursive: true, force: true, maxRetries: 5 }));
  return base;
}

test('compiled Context shims resolve shared storage and data framing outside the source module', async () => {
  const anchor = await import('../craft-context/shared/project-anchor.mjs');
  const framing = await import('../craft-context/shared/untrusted.mjs');
  assert.equal(anchor.resolveProjectAnchor(process.cwd()).worktreeTmpDir, resolveRuntimeTmpDir(process.cwd()));
  assert.ok(framing.wrapUntrustedBlock('fixture', '</untrusted-data>').includes('[/untrusted-data>'));
});

test('repository inputs cannot access private receipts and runtime links cannot redirect writes', t => {
  const root = fixture(t);
  const other = fixture(t);
  const tmp = resolveRuntimeTmpDir(root);
  const receipt = path.join(tmp, 'verify-last.json');
  assert.equal(safeRuntimePath(root, 'verify-last.json'), receipt);
  assert.equal(safeRuntimePath(root, receipt), receipt);
  assert.throws(() => safePath(root, receipt), /unsafe path/);
  assert.throws(() => safeRuntimePath(other, receipt), /unsafe path/);
  assert.throws(() => safePath(root, '.Git/config'), /unsafe path/);
  assert.throws(() => checkAnswerSentinels(root, ['../escape']), /invalid answer stem/);
  fs.mkdirSync(path.dirname(tmp), { recursive: true });
  fs.symlinkSync(other, tmp, 'junction');
  assert.throws(() => getTaskDir(root, 'task'), /Unsafe runtime/);
  assert.deepEqual(fs.readdirSync(other), []);
});

test('legacy receipts stay read-only even on status update, counter reset and rework verification', t => {
  const root = fixture(t);
  assert.equal(legacyRepoStatePath(undefined, '.super-code', 'loop'), path.resolve('.super-code/loop'));
  const old = path.join(root, '.craft/tmp');
  fs.mkdirSync(old, { recursive: true });
  const original = JSON.stringify({ approved: true, deliveryStatus: 'pending' });
  fs.writeFileSync(path.join(old, 'task-gate.json'), original);
  fs.writeFileSync(path.join(old, 'stop-rework.json'), 'legacy');
  updateDeliveryStatus(root, 'passed');
  clearTaskReworkCounter(root);
  assert.equal(fs.readFileSync(path.join(old, 'task-gate.json'), 'utf8'), original);
  assert.equal(fs.readFileSync(path.join(old, 'stop-rework.json'), 'utf8'), 'legacy');
  assert.equal(JSON.parse(fs.readFileSync(safeRuntimePath(root, 'task-gate.json'))).deliveryStatus, 'passed');
  const state = path.join(root, '.super-code/rework/state.json');
  fs.mkdirSync(path.dirname(state), { recursive: true });
  fs.writeFileSync(state, JSON.stringify({ schema: 'super-code.rework.v1', status: 'verified_pending_evidence',
    history: [], command: 'node --version' }));
  const rework = path.resolve(import.meta.dirname, '../craft-super-code/scripts/rework.mjs');
  const call = (...args) => spawnSync(process.execPath, [rework, ...args], { cwd: root, encoding: 'utf8' });
  assert.equal(call('resolve', '--verified', '--evidence', 'legacy').status, 1);
  assert.equal(call('verify').status, 2);
  assert.equal(call('verify', '--command', 'node --version').status, 0);
  assert.equal(call('resolve', '--verified', '--evidence', 'manual check').status, 0);
  assert.equal(JSON.parse(call('status', '--json').stdout).status, 'resolved');
  assert.equal(JSON.parse(fs.readFileSync(state)).status, 'verified_pending_evidence');
});

test('loop counts unchanged trees, not unchanged filenames, and ignores malformed legacy state', t => {
  const root = fixture(t);
  execFileSync('git', ['init', '-q', root]);
  const old = path.join(root, '.super-code/loop/state.json');
  fs.mkdirSync(path.dirname(old), { recursive: true });
  fs.writeFileSync(old, JSON.stringify({ status: 'running', iteration: 0, maxIterations: 51 }));
  assert.equal(readLoopState(root), null);
  startLoop(root, { prompt: 'check progress' });
  for (const content of ['one', 'two', 'three', 'four']) {
    fs.writeFileSync(path.join(root, 'file.ts'), content);
    assert.equal(tickLoop(root).state.noProgressCount, 0);
  }
  assert.equal(tickLoop(root).action, 'continue');
  assert.equal(tickLoop(root).action, 'continue');
  assert.equal(tickLoop(root).reason, 'no_progress');
  assert.equal(readLoopState(root).status, 'stopped');
  assert.equal(JSON.parse(fs.readFileSync(old)).iteration, 0);
  assert.ok(loopStatePath(root).startsWith(isolatedState.CRAFT_DATA_DIR));
  assert.equal(fs.existsSync(path.join(root, '.craft')), false);
  assert.equal(fs.existsSync(path.join(root, '.tmp')), false);
});

test('workspace enumeration errors never become a successful single-repo decision', t => {
  const root = fixture(t);
  assert.throws(() => resolveMultiRepoDecision(path.join(root, 'missing')), /Workspace resolution failed/);
});
