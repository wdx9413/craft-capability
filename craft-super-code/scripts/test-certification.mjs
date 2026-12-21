import { test } from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync, sign } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { execFileSync, spawnSync } from 'node:child_process';
import { replay } from './lib/replay.mjs';

const item = 'lookup';
const sample = { scenario: '本人查询', item, runner: 'node', fixture: 'a'.repeat(64), trigger: 'lookup(1)' };

function fixture(t) {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'cert-'));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  const git = (...args) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
  git('init', '-q');
  const write = (file, text) => fs.writeFileSync(path.join(cwd, file), text);
  write('probe.cjs', [
    "const assert = require('node:assert/strict');",
    "require('node:test')('lookup', () => {",
    "  const result = require('./app.cjs');",
    '  if (result) assert.equal(result, 2);',
    '});',
  ].join('\n'));
  const probe = () => JSON.parse(execFileSync(process.execPath, [
    path.join(import.meta.dirname, 'craft-delivery.mjs'), 'probe-node', '--file', 'probe.cjs', '--json',
  ], { cwd, encoding: 'utf8' }));
  function revision(value) {
    write('app.cjs', `module.exports=${value}`);
    git('add', '.');
    git('-c', 'user.name=ci', '-c', 'user.email=fixture', 'commit', '-qm', 'lookup');
    const report = probe();
    return { ...sample, revision: git('rev-parse', 'HEAD'), isolated: true, report };
  }
  const before = revision(1);
  const after = revision(2);
  const runs = [{ before, after }];
  write('app.cjs', 'module.exports=0');
  const skipped = probe();
  assert.equal(skipped.events[0].type, 'test:pass');
  assert.equal(skipped.assertionEvidence.reason, 'missing_assertions');
  assert.equal(replay(before, { ...after, report: skipped }, item).reproduced, false);
  write('app.cjs', 'module.exports=2');
  const keys = {};
  const role = (actor) => {
    const pair = generateKeyPairSync('ed25519');
    keys[actor] = pair.privateKey;
    return { actor, key: pair.publicKey.export({ type: 'spki', format: 'pem' }) };
  };
  const policy = { project: 'demo',
    taskId: 'lookup',
    runId: 'job-11',
    author: 'dev',
    base: before.revision,
    head: after.revision,
    review: role('review'),
    qa: role('qa'),
    requirements: [{ id: 'read', acceptance: [sample.scenario], scopeFiles: ['app.cjs'] }],
    cases: [sample] };
  const proof = (config = policy, rows = runs) => {
    const signature = (name) => sign(null, Buffer.from(JSON.stringify(['craft-delivery', name, config, rows])),
      keys[name]).toString('base64');
    return { runs: rows, review: signature('review'), qa: signature('qa') };
  };
  const cli = (config, evidence, code) => {
    write('report.json', JSON.stringify(evidence));
    const result = spawnSync(process.execPath, [path.join(import.meta.dirname, 'craft-delivery.mjs'),
      'certify', '--file', 'report.json', '--json'], {
      cwd, encoding: 'utf8', env: { ...process.env, CRAFT_CI_POLICY: JSON.stringify(config) },
    });
    assert.equal(result.status, code, result.stderr + result.stdout);
    assert.doesNotMatch(result.stdout + result.stderr, /lookup\(1\)/u);
    return code ? result.stderr : JSON.parse(result.stdout);
  };
  return { policy, runs, proof, cli };
}

test('protected job binds the commit, source scenarios, red/green evidence and independent approvals', (t) => {
  const { policy, runs, proof, cli } = fixture(t);
  const valid = proof();
  assert.equal(cli(policy, valid, 0).head, policy.head);
  assert.match(cli(undefined, valid, 2), /CRAFT_CI_POLICY/u);
  assert.match(cli({ ...policy, head: policy.base }, valid, 2), /提交/u);
  assert.match(cli({ ...policy, author: 'QA' }, valid, 2), /身份/u);
  assert.match(cli({ ...policy, qa: { ...policy.qa, key: policy.review.key } }, valid, 2), /密钥/u);
  assert.match(cli({ ...policy, runId: 'job-12' }, valid, 2), /签名/u);
  assert.match(cli(policy, { ...valid, qa: valid.review }, 2), /签名/u);
  assert.match(cli(policy, proof(policy, []), 2), /数量/u);
  assert.match(cli({ ...policy, requirements: [] }, valid, 2), /需求/u);
  const [req] = policy.requirements;
  const change = (fields) => ({ ...policy, requirements: [{ ...req, ...fields }] });
  assert.match(cli(change({ acceptance: [] }), valid, 2), /需求/u);
  assert.match(cli(change({ acceptance: ['越权查询'] }), valid, 2), /场景/u);
  assert.match(cli(change({ scopeFiles: ['other.cjs'] }), valid, 2), /范围/u);
  assert.match(cli({ ...policy, cases: [sample, sample] }, valid, 2), /场景/u);
  const [{ before, after }] = runs;
  const invalid = (fields) =>
    cli(policy, proof(policy, [{ before: { ...before, ...fields }, after }]), 2);
  assert.match(invalid({ report: after.report }), /回放/u);
  assert.match(cli(policy, proof(policy, [{ before, after: { ...after, item: 'other' } }]), 2), /回放/u);
  assert.match(invalid({ revision: after.revision }), /回放/u);
  assert.match(invalid({ fixture: 'b'.repeat(64) }), /回放/u);
  assert.match(invalid({ runner: 'go' }), /回放/u);
  assert.match(invalid({ trigger: 'other' }), /回放/u);
  assert.match(invalid({ item: 'other' }), /回放/u);
  assert.match(invalid({ scenario: 'other' }), /回放/u);
  const { events } = after.report;
  for (const report of [null, {}, { ...after.report, events: [] },
    { ...after.report, events: events.slice(1) },
    { ...after.report, events: [...events, ...events] },
    { ...after.report, source: 'b'.repeat(64) }, { ...after.report, source: 'changed' }]) {
    assert.equal(replay(before, { ...after, report }, item).reproduced, false);
  }
  const altered = (edit) => {
    const pair = structuredClone(runs)[0];
    edit(pair.before.report.events, pair.after.report.events);
    assert.equal(replay(pair.before, pair.after, item).reproduced, false);
  };
  altered((old) => Object.assign(old[0].data.details.error.cause, { code: 'OTHER' }));
  altered((old, current) => Object.assign(current[0].data, { skip: true }));
  altered((old, current) => Object.assign(current.at(-1).data.counts, { todo: 1 }));
  altered((old, current) => Object.assign(current[0].data, { name: 'other' }));
});

test('the installed command advertises certification separately from replay', () => {
  const cli = path.join(import.meta.dirname, 'craft-delivery.mjs');
  assert.match(execFileSync(process.execPath, [cli, '--help'], { encoding: 'utf8' }), /certify/u);
});
