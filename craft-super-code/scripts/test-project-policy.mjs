import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { projectPolicy } from './lib/project-policy.mjs';
import { documentImpact, relevantDocument } from './lib/document-impact.mjs';
import { detect } from './detect-stack.mjs';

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
  assert.deepEqual(projectPolicy(root).thresholds,{lineThreshold:100,branchThreshold:100});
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
