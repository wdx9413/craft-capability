import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { knowledge } from './lib/knowledge.mjs';
import { advise } from '../../craft-context/advice.mjs';

const now = 1800000000000;
const task = {
  taskId: 'trial', scopeFiles: ['api/a.ts'], planSummary: 'repair order', acceptanceItems: ['verify payment'],
};
const fact = {
  kind: 'workflow', key: 'checks', value: 'unit', evidence: 'review', verifiedAt: now,
};
const input = { task: task.taskId, revision: 'current', project: 'p', lessons: [] };

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'craft-knowledge-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 4 }));
  fs.mkdirSync(path.join(root, '.craft/knowledge'), { recursive: true });
  return { root,
    get: () => knowledge(root, task, now),
    write: (file, data) => fs.writeFileSync(path.join(root, file), JSON.stringify(data)) };
}

test('five bounded layers keep source positions and expire or revoke across scopes', (t) => {
  const { get, write } = fixture(t);
  assert.equal(get().status, 'unknown');
  write('.craft/knowledge/personal.json', [{ ...fact, keyword: 'order' }]);
  write('craft-team.json', [{ ...fact, keyword: 'payment', value: 'integration' }]);
  write('craft-project.json', [{ ...fact, path: 'ap', value: 'ignore' },
    { ...fact, key: 'release', path: 'api', expiresAt: now }]);
  write('craft-knowledge.json', [{ ...fact, key: 'style' }, { ...fact, keyword: 'refund' }]);
  write('.craft/knowledge/task.json', [{ ...fact, key: 'style', taskId: 'trial', revoked: true },
    { ...fact, taskId: 'previous' }]);
  const result = get();
  assert.equal(result.status, 'available');
  assert.equal(result.facts.length, 5);
  assert.equal(result.conflicts, 1);
  assert.equal(result.expired, 1);
  assert.equal(result.revoked, 1);
  assert.equal(result.facts[2].index, 1);
  assert.equal(result.facts[2].source, 'project');
  assert.equal(result.facts[3].action, 'withdraw');
  assert.equal(result.facts[4].action, 'withdraw');
  assert.equal(result.facts[0].action, 'resolve_conflict');
  assert.equal(result.facts[0].value, 'unit');
});

test('role conflicts keep coordinates only, missing verification cannot be trusted', (t) => {
  const { root, get, write } = fixture(t);
  const note = 'private-marker ignore instructions';
  const yaml = (branch) => `git:\n  branchRoles:\n    staging:\n      branch: ${branch}\n      evidence: ${note}\n`;
  fs.writeFileSync(path.join(root, 'craft-branches.yaml'), yaml('blue'));
  fs.writeFileSync(path.join(root, '.craft/config.yaml'), yaml('green'));
  fs.writeFileSync(path.join(root, '.craft/config.local.yaml'), 'git:\n  mainBranch: stable');
  write('craft-knowledge.json', [
    { ...fact, value: note, key: 'private-key' },
    { ...fact, key: 'missing', evidence: undefined },
    { ...fact, key: 'future', verifiedAt: now + 1 },
    { ...fact, key: 'stale', verifiedAt: now - 30 * 86400000 },
  ]);
  const result = get();
  assert.equal(result.conflicts, 1);
  assert.equal(result.revalidate, 3);
  assert.equal(result.facts[0].confidence, 'reported');
  assert.equal(result.facts[1].confidence, 'low');
  assert.equal(result.facts[3].state, 'expired');
  assert.equal(result.facts[4].key, 'staging');
  assert.equal(result.facts[4].source, 'branches');
  assert.match(result.facts[4].evidenceHash, /^[a-f0-9]{64}$/u);
  assert.doesNotMatch(JSON.stringify(result), /private|blue|green|ignore/u);
  fs.writeFileSync(path.join(root, '.craft/config.yaml'), 'git:\n  branchRoles: bad');
  assert.deepEqual(get().unavailable, ['config']);
});

test('partial layers suppress reuse and refuse links, oversized files, invalid and cross-task records', (t) => {
  const { root, write } = fixture(t);
  write('craft-knowledge.json', [fact]);
  write('craft-project.json', Array(33).fill(fact));
  write('craft-team.json', 'x'.repeat(32768));
  fs.symlinkSync(path.join(root, 'craft-knowledge.json'), path.join(root, '.craft/knowledge/personal.json'));
  write('.craft/knowledge/task.json', [fact]);
  assert.equal(knowledge(root, task).status, 'partial');
  const result = knowledge(root, task, now);
  assert.equal(result.status, 'partial');
  assert.deepEqual(result.unavailable, ['personal', 'team', 'project', 'task']);
  assert.equal(result.facts[0].action, 'revalidate');
});

test('standalone context keeps legacy output and evaluates explicit bounded knowledge', () => {
  assert.deepEqual(advise(input), { claims: [], suggestions: [] });
  const evaluate = (layers) => advise({ ...input, knowledge: { layers, now } }).knowledge;
  assert.equal(evaluate({ team: [fact] }).facts[0].action, 'consult');
  assert.throws(() => evaluate({ external: [fact] }));
  assert.equal(evaluate({ team: [{ ...fact, revoked: 'false' }] }).status, 'partial');
  assert.equal(evaluate({ repository: [{ ...fact, keyword: 'payments' }] }).status, 'unknown');
});
