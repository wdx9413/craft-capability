import { strict as assert } from 'node:assert';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { CraftContextStore } from '../context-cli-store.ts';
import { handleContextHookPayload } from '../hook.ts';
import { runCraftCtx } from '../cli.ts';
import { isolateRecovery } from './recovery-fixture.ts';

test('a host can bind a parent workspace to exactly one real child repository', t => {
  const top=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'workspace-ctx-')));
  isolateRecovery(t,top);
  t.after(()=>fs.rmSync(top,{recursive:true,force:true}));
  delete process.env.CRAFT_CTX_HOOK_ROOT;
  delete process.env.SC_TASK_ID;
  const workspace=path.join(top,'desk');
  const repos=['one','two'].map(name=>{
    const root=path.join(workspace,name);
    execFileSync('git',['init','-q',root]);
    const store=new CraftContextStore(root);
    const summary='kestrel '+name;
    const note=store.upsert({member:'knowledge',concept:'rule',scopeTier:'local',scopeTag:store.defaultRepoScope,
      summary,sections:{conclusion:summary,boundary:'local',verification:'manual'},verified:true,confirmedByUser:true,tags:[]});
    assert.ok(note.ok);
    return {root,store,id:note.entry!.id};
  });
  const [a,b]=repos;
  const prompt=(cwd:string | undefined, more={})=>handleContextHookPayload({cwd,prompt:'kestrel',session_id:'reading',...more},undefined,'codex');
  assert.deepEqual(prompt(workspace,{projectRoot:a.root}),{});
  for (const invalid of ['one',top,path.join(workspace,'absent'),path.join(top,'data')]) {
    process.env.CRAFT_CTX_HOOK_ROOT=invalid;
    assert.deepEqual(prompt(workspace),{});
  }
  const link=path.join(workspace,'link');
  fs.symlinkSync(a.root,link,'dir');
  process.env.CRAFT_CTX_HOOK_ROOT=link;
  assert.deepEqual(prompt(workspace),{});
  process.env.CRAFT_CTX_HOOK_ROOT=a.root;
  assert.deepEqual(prompt(undefined),{});
  assert.deepEqual(prompt(b.root),{});
  assert.deepEqual(prompt(undefined,{workspacePaths:[a.root,b.root]}),{});
  const shown=JSON.stringify(prompt(workspace,{readOnly:true}));
  assert.match(shown,/kestrel one/);
  assert.doesNotMatch(shown,/kestrel two/);
  assert.equal(a.store.pipeline().events.displays,0);
  process.env.CRAFT_CTX_PRIVATE_DIRS=a.root;
  prompt(workspace);
  assert.equal(a.store.pipeline().events.displays,0);
  delete process.env.CRAFT_CTX_PRIVATE_DIRS;
  assert.match(JSON.stringify(prompt(workspace)),/kestrel one/);
  assert.deepEqual(prompt(a.root),{});
  assert.equal(a.store.pipeline().events.displays,1);
  assert.equal(b.store.pipeline().events.displays,0);
  const adopted=runCraftCtx(['use','--root',a.root,'--session','reading','--host','codex','--action','check','--id',a.id],workspace);
  assert.equal(adopted.exitCode,0);
  assert.equal(a.store.pipeline().events.linkedUses,1);
  const other=path.join(top,'unrelated');
  fs.mkdirSync(other);
  assert.deepEqual(prompt(other),{});
  const plain=path.join(workspace,'plain');
  fs.mkdirSync(plain);
  process.env.CRAFT_CTX_HOOK_ROOT=plain;
  assert.deepEqual(prompt(workspace),{});
  process.env.CRAFT_CTX_HOOK_ROOT=a.root;
  execFileSync('git',['init','-q',workspace]);
  assert.deepEqual(prompt(workspace,{session_id:'different'}),{});
});
