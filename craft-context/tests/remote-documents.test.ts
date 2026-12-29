import { test, type TestContext } from 'node:test';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import assert from 'node:assert/strict';
import { runDocuments } from '../document-sources.ts';

function fixture(t: TestContext) {
  const base=fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(),'docs-remote-')));
  const root=path.join(base,'project');
  const home=path.join(base,'private');
  fs.mkdirSync(root);fs.mkdirSync(path.join(home,'config'),{recursive:true});
  const before=process.env;
  process.env={ ...before, CRAFT_DATA_DIR:home, CRAFT_DOC_AUTH:'synthetic', CRAFT_DOC_ACCOUNT:'local', CRAFT_DOC_CLIENT:'local-app', CRAFT_TRACE:'off' };
  delete process.env.CRAFT_CTX_GLOBAL_DIR;
  t.after(()=>{process.env=before;fs.rmSync(base,{recursive:true,force:true,maxRetries:4});});
  const set=(source:object)=>fs.writeFileSync(path.join(home,'config/context-sources.json'),JSON.stringify({sources:[{id:'remote',tokenEnv:'CRAFT_DOC_AUTH',...source}]}),{mode:0o600});
  const run=async(request:typeof fetch,...args:string[])=>{const r=await runDocuments([...args,'--json'],root,request);assert.doesNotMatch(r.output,/synthetic|local-app/);return {code:r.exitCode,...JSON.parse(r.output)};};
  const txt='# 兰花\n\n测试说明';
  fs.writeFileSync(path.join(root,'guide.md'),txt);
  set({provider:'tencent_docs',clientIdEnv:'CRAFT_DOC_CLIENT',openIdEnv:'CRAFT_DOC_ACCOUNT',mode:'publish',scope:'local',projectRoot:root,folderId:'Folder1'});
  const publish=(request:typeof fetch,action:string,...args:string[])=>run(request,'publish',action,'--file','guide.md','--target','remote',...args);
  return {root,set,txt,run,publish};
}

for (const mode of ['success','denied','nonempty','lost-create','lost-write','edited']) test(`Tencent create-only Doc keeps a resumable receipt for ${mode}`,async t=>{
  const {publish,txt}=fixture(t);
  let creates=0,updates=0;
  let text=mode==='nonempty'?'occupied':'';
  const request:typeof fetch=async(url,init)=>{
    const s=String(url);
    assert.ok(s.startsWith('https://docs.qq.com/openapi/'));
    assert.equal(init!.redirect,'error');
    if(s.endsWith('/drive/v2/files')){
      creates++;
      assert.equal(new URLSearchParams(String(init!.body)).get('folderID'),'Folder1');
      if(mode==='lost-create')throw Error('lost response');
      return Response.json({ret:0,data:{ID:'newDoc'}});
    }
    if(s.endsWith('/access'))return Response.json({ret:0,data:{isOwner:true,readEnable:true,editEnable:mode!=='denied'}});
    if(s.endsWith('/doc/v3/newDoc:batchUpdate')){
      updates++;
      const body=JSON.parse(String(init!.body));assert.equal(body.version,1);
      assert.equal(body.requests[0].insertText.location.index,0);
      text=body.requests[0].insertText.text;
      if(mode==='lost-write')throw Error('lost response');
      return new Response(null,{status:204});
    }
    assert.ok(s.endsWith('/doc/v3/newDoc'));
    return Response.json({version:updates+1,document:{type:'Document',children:[{type:'Paragraph',begin:0,children:text?[{type:'Text',text}]:[]}]}});
  };
  const plan=await publish(request,'plan');
  assert.equal(plan.code,0,JSON.stringify(plan));
  assert.equal(creates,0);
  const apply=()=>publish(request,'apply','--confirm-share','--plan',plan.planId);
  assert.equal((await publish(request,'apply','--plan',plan.planId)).code,1);
  const result=await apply();
  if(mode==='success'||mode==='edited')assert.equal(result.status,'verified',JSON.stringify(result));
  else assert.equal(result.code,1);
  if(mode==='edited')text='manually edited';
  const again=await apply();
  if(mode==='success'||mode==='lost-write'){
    assert.equal(again.document,'newDoc');assert.equal(again.status,'verified');assert.equal(text,txt);
  } else assert.equal(again.code,1);
  assert.equal(creates,1);
  assert.equal(updates,['success','lost-write','edited'].includes(mode)?1:0);
});

test('WebDAV explicit discovery accepts direct children only and resumes a bounded change feed', async t=>{
  const { set,run }=fixture(t);
  const configure=(discovery:string)=>set({provider:'webdav',mode:'read_only',scope:'global',tier:'personal',endpoint:'https://fixture.invalid/notes/',discovery});
  const seen:string[]=[];
  const entry=(name:string,status:number)=>`<D:response><D:href>${name}</D:href><D:status>HTTP/1.1 ${status} Test</D:status></D:response>`;
  let body=entry('/notes/',200)+entry('/notes/guide%20one.md',200)+entry('/notes/other.jpg',200);
  const request:typeof fetch=async(url,init)=>{
    seen.push(String(init!.method));
    if(init!.method==='GET'){
      assert.equal(url,'https://fixture.invalid/notes/guide%20one.md');
      return new Response('orchid');
    }
    if(init!.method==='REPORT' && seen.filter(s=>s==='REPORT').length===2) assert.match(String(init!.body),/urn:sync:1/);
    return new Response(`<?xml version="1.0"?><D:multistatus xmlns:D="DAV:">${body}</D:multistatus>`,{status:207});
  };
  const search=()=>run(request,'search','orchid','--source','remote');
  configure('propfind');
  assert.equal((await search()).items.length,1);assert.deepEqual(seen,['PROPFIND','GET']);
  configure('sync-collection');body+='<D:sync-token>urn:sync:1</D:sync-token>';
  assert.equal((await search()).items.length,1);
  body=entry('/notes/guide%20one.md',404)+'<D:sync-token>urn:sync:2</D:sync-token>';
  assert.equal((await search()).items.length,0);
  for(const unsafe of [entry('https://foreign.invalid/a.md',200),entry('/notes/..%2Fsecret.md',200),entry('/notes/a.md',403),entry('/notes/a.md',507),'<D:response>','<!DOCTYPE a>']){
    body=unsafe+'<D:sync-token>urn:sync:3</D:sync-token>';
    assert.equal((await search()).code,1,unsafe);
  }
  assert.equal(seen.filter(s=>s==='GET').length,2);
});
