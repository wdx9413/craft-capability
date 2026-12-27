import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { coverageForPath, projectPolicy } from './lib/project-policy.mjs';
import { documentImpact, relevantDocument } from './lib/document-impact.mjs';
import { detect } from './detect-stack.mjs';
import { coverageDecision } from './lib/task-state.mjs';

test('resolve independent thresholds, validate project paths and preserve task intent',t=>{
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'policy-'));
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  const file=path.join(root,'.super-code/policy.json');
  fs.mkdirSync(path.dirname(file));
  fs.writeFileSync(path.join(root,'tsconfig.json'),'{}');
  assert.equal(detect(root).typescript,true);
  const read=(policy,options,prior)=>{
    fs.writeFileSync(file,JSON.stringify(policy));
    return projectPolicy(root,options,prior);
  };
  assert.deepEqual(projectPolicy(root).thresholds,{lineThreshold:90,branchThreshold:85});
  for(const invalid of [[],{coverage:'low'},{docs:null},{coverage:{lineThreshold:101}},
    {coverage:{branchThreshold:-1}},{coverage:{lineThreshold:'90'}},{docs:{adr:3}},
    {docs:{adr:'/outside'}},{docs:{adr:'../outside'}},{docs:{adr:''}}]) assert.throws(()=>read(invalid));
  fs.writeFileSync(file,'bad');
  assert.throws(()=>projectPolicy(root));
  assert.equal(projectPolicy(root,{},undefined,true).invalid,true);
  const policy={coverage:{lineThreshold:90},docs:{adr:'decisions'},ci:{coverage:{branchThreshold:91}}};
  const result=read(policy,{branchThreshold:88});
  assert.deepEqual(result.thresholds,{lineThreshold:90,branchThreshold:91});
  assert.deepEqual(read(policy,{},result),result);
  assert.equal(result.docs.adr,'decisions');
  fs.mkdirSync(path.join(root,'docs/adr'),{recursive:true});
  assert.equal(read({}).docs.adr,'docs/adr');
  assert.deepEqual(read({}).verify,{scope:'incremental',mavenDisableJacocoCheck:true});
  assert.deepEqual(read({verify:{scope:'full',mavenDisableJacocoCheck:false}}).verify,{scope:'full',mavenDisableJacocoCheck:false});
  assert.throws(()=>read({verify:{scope:'bogus'}}));
});

test('0.46 policy validates test strategy, preserves floors and recognizes protected paths even on low tasks', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'strategy-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.mkdirSync(path.join(root, '.super-code'));
  const read = (data, options) => {
    fs.writeFileSync(path.join(root, '.super-code/policy.json'), JSON.stringify(data));
    return projectPolicy(root, options);
  };
  const defaults = { maxRepairRounds: 2, maxRepairTokens: null, smallChangeLines: 20, smallChangeBranches: 5,
    requireBehaviorAssertions: true, mutationTesting: 'high-risk', detectRedundantTests: true, protectProductionCode: true };
  assert.deepEqual(read({}).testStrategy, defaults);
  const testStrategy = { maxRepairRounds: 0, maxRepairTokens: 1000, smallChangeLines: 4, smallChangeBranches: 2,
    requireBehaviorAssertions: false, mutationTesting: 'always', detectRedundantTests: false, protectProductionCode: false };
  assert.deepEqual(read({ testStrategy }).testStrategy, testStrategy);
  assert.deepEqual(read({ testStrategy: { mutationTesting: 'off' } }).testStrategy, { ...defaults, mutationTesting: 'off' });
  for (const invalid of [[], null, 'none', { maxRepairRounds: 1.5 }, { maxRepairTokens: -1 }, { smallChangeLines: '1' },
    { smallChangeBranches: null }, { requireBehaviorAssertions: 1 }, { detectRedundantTests: null }, { protectProductionCode: '1' }, { mutationTesting: 'some' }]) {
    assert.throws(() => read({ testStrategy: invalid }));
  }
  const options = { coverageRisk: 'low', lineThreshold: 1, branchThreshold: 1 };
  const strict = read({ coverage: { lineThreshold: 98, branchThreshold: 87 }, ci: { coverage: { branchThreshold: 92 } } }, options);
  assert.deepEqual(strict.thresholds, { lineThreshold: 98, branchThreshold: 92 });
  assert.deepEqual(strict.sources, { lineThreshold: '.super-code/policy.json', branchThreshold: 'ci.coverage' });
  assert.deepEqual(read({ coverage: { risk: 'high' } }, options).thresholds, { lineThreshold: 95, branchThreshold: 90 });
  const loose = read({}, options);
  for (const file of ['src/auth/login.js', 'services/AuthorizeUser.java', 'deleteAccount.ts', 'client/tenantIsolation.ts', 'finance/refund.py',
    'payments/calc.go', 'user_permissions.py', 'rbac/roles.js', 'pii-export.ts', 'src/外发.ts', 'lib\\ACL\\grant.js', 'outbound/webhook.js']) {
    assert.deepEqual(coverageForPath(loose, file).thresholds, { lineThreshold: 100, branchThreshold: 100 }, file);
  }
  for (const file of ['migrations/upgrade.js', 'StateMachine.kt', 'api/core-contract.ts']) {
    assert.equal(coverageForPath(loose, file).risk, 'high', file);
  }
  for (const file of ['src/author.js', 'lib/displayText.ts', 'permissionless.js']) assert.equal(coverageForPath(loose, file).risk, 'low');
});

test('coverage decision rechecks exact small-change limits, counters, baseline and the actual risk of each file', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'limits-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const config = projectPolicy(root, { coverageRisk: 'low' });
  const file = 'format.js';
  const fp = { files: [file], digest: 'abc', scope: 'workspace', baseSha: 'base', branch: 'dev' };
  const taskState = { effectiveApproved: true, taskId: 'small', task: { baseSha: 'base' } };
  const verify = { taskId: 'small', ok: true, status: 'pass', exitCode: 0, branch: 'dev', scope: 'workspace', baseSha: 'base',
    diffHash: 'abc', checks: { tests: 'pass', behavior: 'pass' } };
  const decide = (report, receipt = verify) => coverageDecision(report, config, { fp, taskState, verify: receipt });
  function sample(n, b) {
    const lines = { total: n, covered: 1, uncovered: Array.from({ length: n - 1 }, (_, i) => ({ file, line: i + 2 })) };
    const branches = { total: b, covered: b, uncovered: [] };
    return { lines, branches, groups: [{ files: [file], risk: 'low', lines, branches }] };
  }
  const small = sample(19, 4);
  assert.equal(decide(small).smallChange.applied, true);
  assert.equal(decide(sample(2, 0)).smallChange.applied, true);
  for (const [n, b] of [[20, 4], [19, 5]]) assert.equal(decide(sample(n, b)).smallChange.reason, 'not_small');
  for (const bad of [{ taskId: 'other' }, { status: 'fail' }, { ok: false }, { scope: 'staged' }, { baseSha: 'prior' },
    { branch: 'other' }, { exitCode: 1 }, { checks: { tests: 'unverified', behavior: 'pass' } }, { mutatedDuringRun: true }]) {
    assert.equal(decide(small, { ...verify, ...bad }).status, 'fail');
  }
  const none = sample(2, 2);
  none.lines.covered = 0;
  assert.equal(decide(none).smallChange.reason, 'missing_hits');
  const noBranch = sample(2, 2);
  noBranch.branches.covered = 0;
  assert.equal(decide(noBranch).smallChange.reason, 'missing_hits');
  for (const bad of [{ missingFiles: [file] }, { staleReports: [file] }, { missingLineData: [file] }, { missingBranchData: [file] },
    { groups: undefined }, { groups: [] }, { groups: [{ ...small.groups[0], files: ['other.js'] }] }, { groups: [null] }, { groups: [sample(5, 4).groups[0]] },
    { lines: { total: 1, covered: 2 } }, { lines: { ...small.lines, uncovered: [] } }, { groups: [{ ...small.groups[0], risk: 'critical' }] },
    { lines: { ...small.lines, uncovered: null } }, { groups: [{ ...small.groups[0], files: [file, 5] }] }]) {
    assert.equal(decide({ ...small, ...bad }).status, 'unverified');
  }
  assert.equal(decide({ status: 'not_applicable', lines: { total: 0 }, branches: { total: 0 }, excluded: [file] }).status, 'not_applicable');
  const critical = sample(2, 2);
  critical.groups[0].files = ['permissions.js'];
  critical.groups[0].risk = 'critical';
  fp.files = ['permissions.js'];
  assert.equal(decide(critical).smallChange.reason, 'not_low_risk');
  assert.equal(decide({ ...critical, groups: small.groups }).status, 'unverified');
});

test('document impact distinguishes schema, generated APIs, small edits and unrelated updates',()=>{
  const api=documentImpact(['order.proto','db/schema.sql','tests/test.ts','README.md']);
  assert.deepEqual(api.sources,['order.proto','db/schema.sql']);
  assert.equal(relevantDocument('README.md',api),true);
  assert.equal(relevantDocument('README.md',api,{contracts:'contracts'},['contracts']),false);
  assert.equal(relevantDocument('docs/api/orders.md',api,{contracts:'docs/api'}),true);
  assert.equal(relevantDocument('docs/other.md',api),false);
  assert.equal(relevantDocument('contracts',api),true);
  assert.equal(relevantDocument('docs/style.md',documentImpact(['styles.css'])),true);
  assert.ok(documentImpact(['app.ts'],'业务行为变化').targets.includes('domain'));
});
