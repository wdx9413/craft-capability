import { test } from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
import { collect } from '../collect.ts';
import { runCraftCtx } from '../cli.ts';

const item = { member:'notes',subject:'decision',summary:'选择按日期归档',source:'现场检查',boundary:'练习',verify:'重新打开' };
const input = (...items:unknown[]) => JSON.stringify({task:'demo',items});

test('validate all fields before writes, never accept authority or raw documents', () => {
  const writes: string[] = [];
  const run = (argv: readonly string[]) => {
    writes.push(argv[0]);
    return {exitCode:1,output:''};
  };
  assert.equal(collect(input(item), false, '.', run).mode,'plan');
  for (const data of ['x'.repeat(65537),'{}',input(),input(...Array(13).fill(item)),input(item,null),
    input(item,{...item,verified:true}), input({...item,member:'private'}),input({...item,member:'knowledge'}),
    input({...item,subject:'device'}),input({...item,summary:'-x'}),input({...item,source:'/Users/example/secret'}),
    input({...item,boundary:'x\nline'}),input({...item,verify:null}),input(item).replace('demo','a b'),input(item).replace('demo','a:b')]) {
    assert.throws(()=>collect(data,true,'.',run),/invalid|unknown|unsafe|too_large/);
  }
  assert.deepEqual(writes,[]);
  assert.equal(collect(input(item),true,'.',()=>({exitCode:1,output:'unexpected'})).mode,'stopped');
});

test('real store preserves four local draft types, suppresses normal recall and stops on duplicates',t=>{
  const root=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'ctx-collect-')));
  const previous=process.env;
  process.env={...previous,CRAFT_DATA_DIR:path.join(root,'data'),CRAFT_TRACE:'off'};
  delete process.env.CRAFT_CTX_GLOBAL_DIR;
  delete process.env.CRAFT_CTX_PROJECT_BINDING;
  t.after(()=>{process.env=previous; fs.rmSync(root,{recursive:true,force:true});});
  const project=path.join(root,'project');
  fs.mkdirSync(project);
  const data=input(item,
    {...item,member:'memory',subject:undefined,summary:'阅读前先看目录'},
    {...item,member:'knowledge',subject:undefined,summary:'植物通过根系吸收水分'},
    {...item,member:'experience',subject:undefined,summary:'重复提交应查回执',counterexample:'网络超时'});
  const created=collect(data,true,project,runCraftCtx);
  assert.equal(created.mode,'draft',JSON.stringify(created));
  assert.equal(created.results?.length,4);
  for (const result of created.results!) {
    const entry=JSON.parse(runCraftCtx(['show',result.id,'--json'],project).output).entry;
    assert.equal(entry.trustState,'draft');
    assert.equal(entry.scopeTier,'local');
    assert.match(entry.sourceSummary,/^demo · /);
    assert.equal(JSON.parse(runCraftCtx(['search',entry.summary,'--json'],project).output).items.length,0);
  }
  const repeat=collect(data,true,project,runCraftCtx);
  assert.equal(repeat.mode,'stopped');
  assert.equal(repeat.results?.length,1);
  assert.equal(repeat.results?.[0].similar[0],created.results?.[0].id);
});
