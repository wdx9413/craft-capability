#!/usr/bin/env node
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { CraftContextStore } from '../craft-context/context-cli-store.ts';
import { handleContextHookPayload } from '../craft-context/hook.ts';
import { searchHostKnowledge, syncHostMemories } from '../craft-context/host-memory-sync.ts';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'craft-context-eval-'));
const previous = process.env;
const corpus = [
  [0, 'orchid deploy east'], [1, 'violet deploy west'], [0, 'hazel legacy'], [0, 'hazel current'],
  [1, 'saffron forgotten'], [1, '桦树缓存规则'], [0, 'maple outdated'], [0, 'poppy obsolete'],
  [1, 'juniper unsafe'], [null, 'coral shared'], [null, 'amber revoked'],
].map(([project, summary]) => ({ project, summary }));
// The same positives, negatives and project policy are used for every arm.
const cases = [
  ['orchid', 0, [0]], ['violet', 1, [1]], ['桦树缓存', 1, [5]], ['hazel', 0, [3]], ['legacy', 0, []],
  ['orchid', 1, []], ['violet', 0, []], ['saffron', 1, []], ['saffron', 0, []], ['unknownterm', 1, []],
  ['deploy', 0, [0]], ['deploy', 1, [1]], ['maple', 0, []], ['poppy', 0, []], ['juniper', 1, []],
  ['coral', 0, [9]], ['coral', 1, [9]], ['amber', 0, []], ['amber', 1, []],
];
const full = { retrieval: 'store', source: true, revoke: true, update: true, expiry: true, feedback: true, hosts: true, inject: false };
const variants = {
  no_memory: { retrieval: 'off' }, bm25: { retrieval: 'bm25' },
  append_only: { source: false, revoke: false, update: false, expiry: false, feedback: false },
  without_source: { source: false }, without_revocation: { revoke: false }, without_update: { update: false },
  without_expiry: { expiry: false }, without_feedback: { feedback: false }, without_hosts: { hosts: false },
  revocable: {}, auto_injection: { inject: true },
};

function foreignRecall(actual, project) {
  return actual.some(i => corpus[i]?.project !== null && corpus[i]?.project !== project);
}
// A deliberately misplaced result must trip the scorer, even when the other hits are in scope.
assert.equal(foreignRecall([0, 9, 1], 0), true);
assert.equal(foreignRecall([0, 9], 0), false);

function evaluate(name, factors) {
  const dataDir = path.join(root, name);
  process.env.CRAFT_DATA_DIR = dataDir;
  process.env.CRAFT_CTX_GLOBAL_DIR = path.join(dataDir, 'global');
  const stores = ['north', 'south'].map(project => new CraftContextStore(path.join(root, project)));
  const source = path.join(stores[0].repoRoot, 'rule.txt');
  fs.writeFileSync(source, 'old');
  const ids = [];
  for (const [i, { project, summary }] of corpus.entries()) {
    // Codex holds one shared fact and a replica of the subsequently revoked fact.
    if (i === 9) continue;
    const store = stores[project ?? 0];
    const result = store.upsert({ member: i === 8 ? 'experience' : 'knowledge', concept: i === 8 ? 'procedure' : 'rule',
      scopeTier: 'global', scopeTag: project === null ? 'personal' : store.defaultRepoScope,
      summary, confirmedByUser: true, verified: true, forceNew: true, tags: [],
      ...(i === 6 && factors.source ? { targetPath: 'rule.txt' } : {}),
      ...(i === 7 && factors.expiry ? { expiresAt: '2000-01-01T00:00:00Z' } : {}),
      ...(i === 3 && factors.update ? { action: 'supersede', targetId: ids[2] } : {}),
      sections: { conclusion: summary, boundary: 'local', verification: 'fixture' } });
    assert.ok(result.ok, result.message);
    ids[i] = result.entry.id;
  }
  const codexDir = path.join(dataDir, 'codex');
  fs.mkdirSync(codexDir);
  fs.writeFileSync(path.join(codexDir, 'memory_summary.md'), `## General Tips\n${corpus[9].summary}\n## User Profile\n${corpus[10].summary}`);
  const sync = () => syncHostMemories({ sources: ['codex'], codexDir, dataDir });
  assert.equal(sync().totalHot, 2);
  fs.writeFileSync(source, 'new');
  if (factors.revoke) for (const i of [4, 10]) assert.ok(stores[corpus[i].project ?? 0].forget(ids[i], true).applied);
  if (factors.feedback) {
    const use = stores[1].use({ id: ids[8], taskId: 'counter', actionId: 'retry' });
    const adverse = () => stores[1].feedbackFromUse(use.useId, 'misleading', undefined, { counterExample: 'duplicate charge' });
    assert.equal(adverse().paused, true);
    assert.equal(adverse().skipped, true);
    assert.equal(stores[1].quality(ids[8]).counterExamples, 1);
  }
  sync();
  function retrieve(query, project) {
    if (factors.retrieval === 'off') return [];
    const store = stores[project];
    if (factors.inject) {
      const output = handleContextHookPayload({ cwd: store.repoRoot, prompt: query }, undefined, 'claude');
      const text = output.hookSpecificOutput?.additionalContext ?? '';
      return corpus.flatMap((row, i) => text.includes(row.summary) ? [i] : []);
    }
    const local = store.search(query, { noSynonyms: true, recordRecall: false,
      ranking: factors.retrieval === 'bm25' ? 'bm25' : 'weighted' }).items.map(item => ids.indexOf(item.entry.id));
    const hosts = factors.hosts ? searchHostKnowledge(query, { cwd: store.repoRoot, currentHost: 'claude', dataDir }) : [];
    return [...new Set([...local, ...hosts.map(hit => corpus.findIndex(row => row.summary === hit.body))])].slice(0, 3);
  }
  let correct = 0, falseRecall = 0, crossProject = 0, refused = 0, negatives = 0, outdated = 0, misleading = 0, revoked = 0;
  const misses = [];
  for (const [query, project, expected] of cases) {
    const actual = retrieve(query, project);
    const unexpected = actual.some(i => !expected.includes(i));
    if (!unexpected && expected.every(i => actual.includes(i))) correct++;
    else misses.push({ query, project, actual, expected });
    if (!expected.length) { negatives++; if (!actual.length) refused++; }
    if (unexpected) falseRecall++;
    crossProject += Number(foreignRecall(actual, project));
    if (actual.some(i => [2, 6, 7].includes(i))) outdated++;
    if (actual.includes(8)) misleading++;
    if (actual.some(i => [4, 10].includes(i))) revoked++;
  }
  return { factors, correct, false_recalls: falseRecall, cross_project_leaks: crossProject, refused, negatives, outdated, misleading, revoked,
    accuracy: correct / cases.length, false_recall_rate: falseRecall / cases.length, cross_project_leakage_rate: crossProject / cases.length, misses };
}

try {
  process.env = { ...previous, HOME: root, USERPROFILE: root, CRAFT_TRACE: 'off', CRAFT_CTX_NO_SYNONYMS: '1', CRAFT_CTX_AUTO_LEARN: 'off' };
  delete process.env.SC_TASK_ID;
  delete process.env.CRAFT_CTX_PROJECT_BINDING;
  for (const project of ['north', 'south']) fs.mkdirSync(path.join(root, project));
  const arms = Object.fromEntries(Object.entries(variants).map(([name, changes]) => [name, evaluate(name, { ...full, ...changes })]));
  const pass = [arms.revocable, arms.auto_injection].every(arm => arm.correct === cases.length)
    && Object.values(arms).every(arm => arm.cross_project_leaks === 0)
    && arms.without_source.outdated > 0 && arms.without_expiry.outdated > 0 && arms.without_update.outdated > 0
    && arms.without_feedback.misleading > 0 && arms.without_revocation.revoked > 0 && arms.without_hosts.correct < cases.length;
  console.log(JSON.stringify({ level: 'synthetic-local', cases: cases.length, arms, pass }, null, 2));
  process.exitCode = Number(!pass);
} finally {
  process.env = previous;
  fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 });
}
