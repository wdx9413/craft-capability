import { strict as assert } from 'node:assert';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { readTraces } from 'craft-common-base/trace';
import { runCraftCtx } from '../cli.ts';
import { CraftContextStore } from '../context-cli-store.ts';
import { handleContextHookPayload } from '../hook.ts';
import { consumeVerifications, recurrenceKey, rememberVerification, VERIFICATION_QUEUE } from '../verification-receipts.ts';
import { isolateRecovery, recoveryReceipt } from './recovery-fixture.ts';

test('Stop and the next prompt settle overwritten recoveries and distinct adoptions exactly once', t => {
  // Both independent CLI processes must use the same spelling of the trace's project identity.
  const home = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'context-check-')));
  t.after(() => fs.rmSync(home, {recursive:true, force:true}));
  isolateRecovery(t,home);
  process.env.HOME = home;
  process.env.CRAFT_TRACE = 'on';
  const root = path.join(home,'repo');
  execFileSync('git',['init','-q',root]);
  execFileSync('git',['-c','user.name=fixture','-c','user.email=test@local','commit','--allow-empty','-qm','fixture'],{cwd:root});
  const globalDir = path.join(home,'local');
  const store = new CraftContextStore(root,{globalDir});
  const verify = (task:string, expected:number, use?:string, cwd=root) => {
    const entry = path.resolve(import.meta.dirname,'../../craft-super-code/scripts/craft-verify.mjs');
    const result = spawnSync(process.execPath,[entry,'--root',root,'--mode','test','--cmd','node --test secret.test.js',
      '--task-id',task,'--anti-gaming','--json',...(use ? ['--ctx-use-id',use] : [])],{cwd,encoding:'utf8'});
    assert.equal(result.status,expected,result.stdout + result.stderr);
  };
  const hook = (task:string,stop:boolean) => {
    process.env.SC_TASK_ID = task;
    handleContextHookPayload({cwd:root,hook_event_name:stop?'Stop':'UserPromptSubmit',prompt:'verify'},globalDir,'codex');
    delete process.env.SC_TASK_ID;
  };
  fs.writeFileSync(path.join(root,'secret.test.js'),`const test = require('node:test');
    const assert = require('node:assert/strict'); const twice = require('./secret.js');
    test('private double', () => { assert.equal(twice(3), 6); });`);
  const change = (expr:string) => fs.writeFileSync(path.join(root,'secret.js'), 'module.exports = x => '+expr+';');
  change('x');
  verify('repair',1);
  change('x * 2');
  verify('repair',0);
  verify('repair',0);
  const pending = (task:string) => path.join(store.runtimeTmpDir(),'tasks',task,'ctx-verifications.json');
  hook('unrelated',true);
  assert.equal(store.pipeline().states.trial,undefined);
  const oversized = path.join(store.runtimeTmpDir(),'ctx-corrections.jsonl');
  fs.writeFileSync(oversized,'x'.repeat(262145));
  hook('repair',true);
  assert.equal(store.pipeline().states.trial,undefined);
  assert.ok(fs.existsSync(pending('repair')));
  fs.unlinkSync(oversized);
  hook('repair',true);
  assert.equal(store.pipeline().states.trial,1);
  hook('repair',false);
  assert.equal(store.pipeline().states.trial,1);
  const recovered = store.profile(undefined,true).items.find(row=>row.trustState==='trial')!;
  const ids = [recovered.id,...['边界输入验证','核对缺省参数'].map(summary => store.upsert({
    member:'knowledge',concept:'rule',scopeTier:'local',scopeTag:store.defaultRepoScope,summary,verified:true,
    sections:{conclusion:summary,boundary:'本地',verification:'断言'},confirmedByUser:true,tags:[],forceNew:true
  }).entry!.id)];
  const task='check';
  Object.assign(process.env,{CRAFT_GOAL_ID:'shared-work',CRAFT_RUN_ID:'first',CRAFT_TRACE_HOST:'codex',
    CRAFT_TRACE_DIR:path.join(home,'traces')});
  const cli=(...args:string[])=>runCraftCtx([...args,'--task',task,'--global-dir',globalDir,'--json'],root);
  const search=cli('search','边界输入验证');
  const adoption=cli('use','--id',ids[1]!,'--action','retest','--recall-id',JSON.parse(search.output).recallId);
  assert.equal(adoption.exitCode,0,adoption.output);
  const uses = ids.map((id,index)=>index===1 ? JSON.parse(adoption.output).useId as string
    : store.use({id,actionId:'retest',taskId:task}).useId!);
  Object.assign(process.env,{CRAFT_RUN_ID:'second',CRAFT_TRACE_HOST:'claude'});
  change('x + x');
  for (const use of uses) verify(task,0,use);
  const manual = runCraftCtx(['feedback','--task',task,'--from-verify','--json','--global-dir',globalDir],root);
  assert.equal(JSON.parse(manual.output).skipped,false);
  verify(task,0);
  assert.doesNotMatch(fs.readFileSync(pending(task),'utf8'),/secret|private double|node --test|module.exports/);
  hook(task,false);
  hook(task,true);
  hook(task,false);
  for (const id of ids) {
    assert.equal(store.show(id).entry?.hitCount,1);
    assert.equal(store.history(id).feedbacks.length,1);
  }
  assert.equal(store.show(recovered.id).entry?.trustState,'active');
  const scores = readTraces({repoRoot:root,days:1}).filter(e=>e.cmd==='feedback' && e.metrics.feedback_outcome==='hit');
  assert.deepEqual(scores.map(e=>e.metrics.use_ref).sort(),uses.map(id=>createHash('sha256').update(id).digest('hex')).sort());
  const usage=path.resolve(import.meta.dirname,'../../craft-usage/cli.ts');
  const report=JSON.parse(execFileSync(process.execPath,[usage,'timeline','1'],{cwd:root,encoding:'utf8'}));
  assert.equal(report.quality.learning.settled,1,JSON.stringify(report.quality));
  assert.equal(report.goals.find((row:{settled:number})=>row.settled)?.runs,2);
  process.env.CRAFT_CTX_PRIVATE_DIRS=root;
  const draft = path.join(store.runtimeTmpDir(),'ctx-drafts.jsonl');
  const before=fs.readFileSync(draft,'utf8');
  change('x');
  verify('private',1,uses[1]);
  change('x * 2');
  verify('private',0,uses[1]);
  assert.equal(fs.existsSync(pending('private')),false);
  assert.equal(fs.readFileSync(draft,'utf8'),before);
  const restricted = path.join(root,'private');
  fs.mkdirSync(restricted);
  process.env.CRAFT_CTX_PRIVATE_DIRS=restricted;
  change('x');
  verify('nested',1,uses[1],restricted);
  change('x * 2');
  verify('nested',0,uses[1],restricted);
  assert.equal(fs.existsSync(pending('nested')),false);
  assert.equal(fs.readFileSync(draft,'utf8'),before);
});

test('a later check cannot hide an attributed failure or reinstate revoked feedback', t => {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'verify-result-')));
  t.after(()=>fs.rmSync(home,{recursive:true,force:true}));
  isolateRecovery(t,home);
  const root=path.join(home,'project');
  execFileSync('git',['init','-q',root]);
  const store = new CraftContextStore(root,{globalDir:path.join(home,'local')});
  const command='node --test sensitive.test.mjs';
  const signature={file:'sensitive.mjs',headline:'private assertion',errorType:'AssertionError'};
  const original=recoveryReceipt('original',command);
  const taskDir=(task:string)=>path.join(store.runtimeTmpDir(),'tasks',task);
  fs.mkdirSync(taskDir('original'),{recursive:true});
  fs.writeFileSync(path.join(taskDir('original'),'verify-last.json'),JSON.stringify(original));
  fs.writeFileSync(path.join(store.runtimeTmpDir(),'ctx-drafts.jsonl'),JSON.stringify({
    taskId:'original',at:original.at,evidenceId:original.recovery.evidenceId,command,...signature}));
  const entry = store.learn('original')!;
  const task='retry';
  const use = store.use({id:entry.id,taskId:task,actionId:'retry'}).useId!;
  const input = {...recoveryReceipt(task,command),ctxUseId:use,recoveredFromFailure:false,recovery:undefined};
  const fail = {...input,ok:false,status:'fail',exitCode:1,signature,checks:{tests:'fail',behavior:'unverified'},
    executed:[{...input.executed[0],status:'fail',exitCode:1}]};
  const dir = taskDir(task);
  const queue = path.join(dir,VERIFICATION_QUEUE);
  const diagnostic = 'other ' + ['test','example.org'].join('@');
  assert.equal(recurrenceKey(signature.file,signature.errorType,diagnostic),
    recurrenceKey(signature.file,signature.errorType,'other [REDACTED_EMAIL]'));
  assert.equal(recurrenceKey(signature.file,signature.errorType,'other ' + ['138','0000','0000'].join('')),
    recurrenceKey(signature.file,signature.errorType,'other [REDACTED]'));
  rememberVerification(dir,{...fail,signature:{...signature,headline:diagnostic}});
  rememberVerification(dir,{...fail,at:'2001-01-01'});
  rememberVerification(dir,{...fail,at:'2099-01-01'});
  rememberVerification(dir,{...input,antiGaming:false});
  rememberVerification(dir,{...input,mutatedDuringRun:true});
  rememberVerification(dir,{...input,ctxUseId:'unbound'});
  rememberVerification(dir,{...input,testCommands:['']});
  rememberVerification(dir,{...fail,exitCode:3});
  store.captureAtStop(task);
  assert.deepEqual(store.history(entry.id).feedbacks,[]);
  rememberVerification(dir,fail);
  const data = fs.readFileSync(queue,'utf8');
  assert.doesNotMatch(data,/sensitive|private assertion|AssertionError/);
  store.captureAtStop(task);
  assert.equal(fs.existsSync(queue), false);
  assert.equal(store.capturePending(task), 'unchanged');
  const history = store.history(entry.id);
  assert.equal(history.entry?.failCount,1);
  assert.equal(history.feedbacks[0].outcome,'fail');
  assert.equal(store.revoke(entry.id,history.feedbacks[0].eventId).ok,true);
  fs.writeFileSync(queue,data);
  assert.equal(store.capturePending(task), 'processed');
  assert.equal(store.capturePending(task), 'unchanged');
  assert.equal(store.show(entry.id).entry?.failCount,0);
});

for (const order of ['latest-failure','overwritten-failure','already-promoted','manual-pass']) {
  test('a matching recurrence defeats a previous successful trial: '+order, t => {
    const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'verify-repeat-')));
    t.after(()=>fs.rmSync(home,{recursive:true,force:true}));
    isolateRecovery(t,home);
    const root=path.join(home,'project');
    execFileSync('git',['init','-q',root]);
    const store = new CraftContextStore(root,{globalDir:path.join(home,'local')});
    const command='node --test sample.test.mjs';
    const signature={file:'sample.mjs',headline:'same assertion',errorType:'AssertionError'};
    const first=recoveryReceipt('first',command);
    const dir=(task:string)=>path.join(store.runtimeTmpDir(),'tasks',task);
    const latest=(task:string,receipt:unknown)=>{
      fs.mkdirSync(dir(task),{recursive:true});
      fs.writeFileSync(path.join(dir(task),'verify-last.json'),JSON.stringify(receipt));
    };
    latest('first',first);
    fs.writeFileSync(path.join(store.runtimeTmpDir(),'ctx-drafts.jsonl'),JSON.stringify({
      taskId:'first',at:first.at,evidenceId:first.recovery.evidenceId,command,...signature}));
    const {id}=store.learn('first')!;
    const task='reuse';
    const use=store.use({id,taskId:task,actionId:'repeat'}).useId!;
    const pass={...recoveryReceipt(task,command),ctxUseId:use,recoveredFromFailure:false,recovery:undefined};
    latest(task,pass);
    rememberVerification(dir(task),pass);
    if (order==='already-promoted') store.captureAtStop(task);
    const fail={...pass,at:new Date().toISOString(),diffHash:'changed-again',ok:false,status:'fail',exitCode:1,signature,
      checks:{tests:'fail',behavior:'unverified'},executed:[{...pass.executed[0],status:'fail',exitCode:1}]};
    rememberVerification(dir(task),fail);
    latest(task,order==='manual-pass' ? {...pass,at:new Date().toISOString()} :
      order==='overwritten-failure' ? {...pass,ctxUseId:undefined} : fail);
    if (order==='manual-pass') store.feedbackFromVerify(undefined,undefined,{taskId:task});
    store.captureAtStop(task);
    store.captureAtStop(task);
    const current=store.show(id).entry!;
    assert.equal(store.quality(id,1)?.verifiedPassRate,0);
    assert.equal(store.history(id).feedbacks.filter(e=>e.outcome==='fail').length,1);
    if (order==='already-promoted') assert.equal(current.needsVerification,true);
    else {
      assert.equal(current.trustState,'trial');
      assert.equal(current.consecutiveFails,1);
    }
  });
}

test('the bounded task queue retries interruptions and rejects unrelated or unsafe input', t => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'verify-queue-')));
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  const file=path.join(dir,VERIFICATION_QUEUE);
  const row=recoveryReceipt('one','node --test sample.test.js');
  for (let i=0;i<21;i++) rememberVerification(dir,{...row,diffHash:String(i)});
  if (process.platform === 'win32') {
    // Windows reports 0666 regardless of the inherited DACL. Verify access on the real receipt file.
    const system=process.env.SystemRoot!;
    execFileSync(path.join(system,'System32','WindowsPowerShell','v1.0','powershell.exe'),['-NoProfile','-NonInteractive','-Command',`
      $ErrorActionPreference='Stop'
      $user=[Security.Principal.WindowsIdentity]::GetCurrent().User.Value
      $acl=[IO.File]::GetAccessControl($env:RECEIPT)
      $rules=$acl.GetAccessRules($true,$true,[Security.Principal.SecurityIdentifier])
      if (!$rules.Count) { exit 1 }
      foreach ($rule in $rules) {
        if ($rule.AccessControlType -eq 'Allow' -and $rule.IdentityReference.Value -notin @($user,'S-1-5-18','S-1-5-32-544')) { exit 1 }
      }
    `],{env:{SystemRoot:system,RECEIPT:file},windowsHide:true,timeout:10000});
  } else assert.equal(fs.statSync(file).mode & 0o077,0);
  assert.throws(()=>consumeVerifications(dir,'one',()=>{throw Error('interrupted');}),/interrupted/);
  const saved:string[]=[];
  consumeVerifications(dir,'one',r=>{ saved.push(r.diffHash!); });
  assert.deepEqual(saved,Array.from({length:20},(_,i)=>String(i+1)));
  assert.equal(fs.existsSync(file),false);
  const wide = {...row,executed:[{...row.executed[0],caseIds:Array(8500).fill('0123456789abcdef')}]};
  rememberVerification(dir,wide);
  rememberVerification(dir,{...wide,diffHash:'latest'});
  consumeVerifications(dir,'one',r=>assert.equal(r.diffHash,'latest'));
  rememberVerification(dir,row);
  consumeVerifications(dir,'one',()=>rememberVerification(dir,{...row,diffHash:'concurrent'}));
  const concurrent:string[]=[];
  consumeVerifications(dir,'one',r=>{ concurrent.push(r.diffHash!); });
  assert.deepEqual(concurrent,['concurrent']);
  rememberVerification(dir,row);
  const foreign:string[]=[];
  consumeVerifications(dir,'another',r=>{ foreign.push(r.taskId); });
  assert.deepEqual(foreign,[]);
  fs.writeFileSync(file,'{}');
  assert.throws(()=>rememberVerification(dir,row),/Invalid verification queue/);
  fs.unlinkSync(file);
  fs.symlinkSync('ignored',file);
  assert.throws(()=>rememberVerification(dir,row),/Invalid verification queue/);
});

test('CLI search and adoption retain their hashed evidence across handoff',t=>{
  const root=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'context-link-')));
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  isolateRecovery(t,root);
  Object.assign(process.env,{HOME:root,CRAFT_TRACE:'on',CRAFT_TRACE_DIR:path.join(root,'traces'),
    CRAFT_GOAL_ID:'work',CRAFT_RUN_ID:'first',CRAFT_TRACE_HOST:'codex'});
  execFileSync('git',['init','-q',root]);
  const globalDir=path.join(root,'global');
  const store=new CraftContextStore(root,{globalDir});
  const id=store.upsert({member:'knowledge',concept:'rule',scopeTier:'local',scopeTag:store.defaultRepoScope,
    summary:'kestrel',verified:true,sections:{conclusion:'kestrel',boundary:'local',verification:'check'},
    confirmedByUser:true,tags:[]}).entry!.id;
  const cli=(...args:string[])=>runCraftCtx([...args,'--json','--global-dir',globalDir],root);
  const search=cli('search','kestrel','--task','link');
  const recall=JSON.parse(search.output).recallId;
  assert.ok(recall);
  const use=(task:string)=>cli('use','--action','check','--task',task,'--id',id,'--recall-id',recall);
  assert.equal(use('wrong').exitCode,1);
  assert.equal(use('link').exitCode,0);
  cli('search','kestrel','--task','link','--read-only');
  const rows=readTraces({repoRoot:root,days:1}).filter(e=>e.outcome==='ok'&&['search','use'].includes(e.cmd));
  assert.equal(rows.length,2);
  assert.equal(rows[0]!.metrics.recall_ref,createHash('sha256').update(recall).digest('hex'));
  assert.equal(rows[0]!.metrics.displayed_count,1);
  assert.equal(rows[0]!.metrics.recall_ref,rows[1]!.metrics.recall_ref);
  assert.ok(rows[0]!.link?.goal && rows[0]!.link.run);
  // Simulate imported entries that exceed the combined display budget. Local upserts intentionally limit note length.
  const example=store.search('kestrel',{taskId:'link'});
  t.mock.method(CraftContextStore.prototype,'search',()=>({...example,
    items:Array.from({length:5},(_,i)=>({...example.items[0]!,body:('quartz'+i+' ').repeat(600)}))}));
  const text=runCraftCtx(['search','quartz','--task','link','--global-dir',globalDir],root);
  assert.equal(text.exitCode,0);
  assert.match(text.output,/quartz3/);
  assert.doesNotMatch(text.output,/quartz4/);
  const last=readTraces({repoRoot:root,days:1}).filter(e=>e.cmd==='search').at(-1)!;
  assert.equal(last.metrics.hit_count,5);
  assert.equal(last.metrics.displayed_count,4);
  assert.equal(last.metrics.recall_ref,undefined);
});
