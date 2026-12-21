import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { runCraftCtx } from '../cli.ts';
import { CraftContextStore } from '../context-cli-store.ts';

test('private profile separates drafts, confirmed notes, conflicts and unavailable sources', t=>{
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'profile-'));
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  const globalDir=path.join(root,'global');
  const store=new CraftContextStore(root,{globalDir});
  const cli=(...args:string[])=>runCraftCtx([...args,'--global-dir',globalDir],root);
  const save=(subject:string,summary:string,...flags:string[])=>cli('note','--subject',subject,
    '--summary',summary,'--conclusion',summary,'--boundary','订单模块','--verify','检查领域规则',
    '--force-new','--json',...flags);
  assert.equal(save('invalid','待复核').exitCode,1);
  assert.equal(save('device','终端环境说明','--verified').exitCode,1);
  assert.equal(save('note','待复核').exitCode,0);
  assert.match(cli('review').output,/待复核/);
  const file='orders.md', text='订单创建必须幂等';
  fs.writeFileSync(path.join(root,file),text);
  const flags=['--path',file,'--verified'];
  for (const member of ['knowledge','experience'] as const) {
    const result=store.upsert({member,concept:'rule',scopeTier:'local',scopeTag:store.defaultRepoScope,
      summary:'无关的推断',targetPath:file,verified:true,tags:[],forceNew:true,
      sections:{conclusion:'无关的推断',boundary:'订单',verification:'自述'}});
    assert.equal(result.entry?.trustState,'draft');
    assert.equal(store.search('无关的推断').items.length,0);
  }
  assert.equal(save('domain','订单可以重复创建',...flags).exitCode,1);
  const id=JSON.parse(save('module',text,...flags).output).entry.id;
  assert.match(cli('profile','--path',file).output,/必须幂等/);
  assert.equal(store.profile('elsewhere').items.length,0);
  assert.equal(store.profile().items[0].id,id);
  fs.writeFileSync(path.join(store.tierDir('local'),'index.yaml'),'invalid');
  assert.equal(store.show(id).entry?.subjectType,'module');
  assert.equal(save('decision','待讨论新决策','--verified','--confirm-user','--contradicts',id).exitCode,0);
  assert.equal(store.profile().items.length,0);
  assert.equal(JSON.parse(cli('review','--json').output).items.length,5);
  assert.equal(cli('note','--scope','team','--summary','不共享').exitCode,2);
  assert.equal(cli('upsert','--member','memory','--summary','长期要求','--task','once').exitCode,2);
});

test('source quotation, derived revisions, visibility and sharing apply at the store boundary', t=>{
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'knowledge-'));
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  const globalDir=path.join(root,'personal');
  const store=new CraftContextStore(root,{globalDir});
  const summary='订单状态必须单向流转';
  const facts={member:'knowledge',concept:'rule',scopeTier:'local',scopeTag:store.defaultRepoScope,
    summary,sections:{conclusion:summary,boundary:'订单模块',verification:'核对规则'},
    verified:true,tags:['orders'],forceNew:true} as const;
  fs.writeFileSync(path.join(root,'README.md'),summary);
  const cited=store.upsert({...facts,targetPath:'README.md',worktreePath:root}).entry!;
  assert.equal(cited.trustState,'active');
  const link={kind:'derives_from',targetId:cited.id} as const;
  const derived=store.upsert({...facts,relations:[link]}).entry!;
  assert.equal(derived.trustState,'active');
  assert.equal(store.profile().items.length,2);
  assert.match(runCraftCtx(['profile','--global-dir',globalDir],root).output,/knowledge/);
  const index=path.join(store.tierDir('local'),'index.yaml');
  const original=fs.readFileSync(index,'utf8');
  for (const change of [{expiresAt:'2000-01-01'}, {trustState:'paused'}, {verified:false},
      {sourceDigest:undefined,evidenceRefs:[],relations:[{kind:'supports',targetId:derived.id}]}]) {
    const record={...cited,...change};
    fs.writeFileSync(index,'entries:\n  - '+JSON.stringify(record)+'\n  - '+JSON.stringify(derived)+'\n');
    assert.ok(store.profile(undefined,true).items.some(row=>row.id===cited.id));
  }
  fs.writeFileSync(index,original);
  store.visibility(cited.id,'hide',true,1);
  assert.equal(store.profile().items.length,0);
  assert.ok(store.profile(undefined,true).items.some(item=>item.id===derived.id));
  assert.equal(store.upsert({...facts,relations:[{...link,kind:'supports'}]}).entry?.trustState,'draft');
  assert.equal(store.upsert({...facts,member:'memory'}).ok,false);
  assert.equal(store.upsert({...facts,targetPath:'README.md',scopeTier:'team'}).ok,false);
  assert.equal(store.upsert({...facts,scopeTier:'team',confirmShare:true}).ok,false);
  assert.equal(store.upsert({...facts,scopeTier:'team',confirmShare:true,trustState:'draft',confirmedByUser:true}).ok,false);
  for (const tag of ['device/foreign','project/other']) {
    const item=store.upsert({...facts,confirmedByUser:true,scopeTag:tag}).entry!;
    assert.ok(!store.profile().items.some(row=>row.id===item.id));
  }
});
