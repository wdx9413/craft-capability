import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import {recordTrace,type TraceEvent} from 'craft-common-base/trace';
import {timeline} from '../timeline.ts';
import {runCraftUsage} from '../cli.ts';

function fixture(t:test.TestContext) {
  const root=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'private-')));
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  const env={CRAFT_TRACE_DIR:root, SC_TASK_ID:'private-task',SC_SESSION_ID:'private-session',
    CRAFT_RUN_ID:'private-run',CRAFT_ENV_DIGEST:'1'.repeat(64),CRAFT_TRACE_HOST:'codex'};
  const emit=(cmd:string,metrics:TraceEvent['metrics']={},outcome:TraceEvent['outcome']='ok',
    plugin:TraceEvent['plugin']='craft-super-code',overrides={})=>recordTrace({
    repoRoot:root,plugin,cmd,metrics,outcome,durationMs:1},{env:{...env,...overrides}});
  return {root,env,emit,read:()=>timeline(10,env)};
}

test('only explicit linked evidence forms a measured chain and linked memory funnel',async t=>{
  const {env,emit,read}=fixture(t);
  const recall_ref='2'.repeat(64),use_ref='3'.repeat(64),artifact_ref='4'.repeat(64);
  emit('hook-recall',{recall_ref,displayed_count:1,displayed_ids:['private-note']},'ok','craft-context');
  emit('use',{use_ref,recall_ref},'ok','craft-context',{CRAFT_TRACE_HOST:'claude'});
  emit('verify',{use_ref,artifact_ref});
  emit('feedback',{use_ref,feedback_outcome:'hit'},'ok','craft-context');
  emit('qa',{artifact_ref});
  const observe=(stage:string,target_ref='5'.repeat(64))=>emit('observe',{stage,target_ref,artifact_ref,result:'pass',evidence_ref:recall_ref});
  for(const stage of ['deployment','runtime','reproduction','followUp']) observe(stage);
  emit('measure',{measured_tokens:0,cost_usd:0});
  const r=read();
  assert.equal(r.quality.multiPlugin,1);
  assert.equal(r.quality.chains,1);
  assert.equal(r.runs[0]!.measuredTokens,0);
  assert.equal(r.runs[0]!.costUsd,0);
  assert.deepEqual(r.runs[0]!.funnel,{displayed:1,adopted:1,verified:1,feedback:1});
  assert.doesNotMatch(JSON.stringify(r),/private-/);
  observe('runtime','6'.repeat(64));
  assert.equal(read().quality.chains,0);
  observe('deployment');
  emit('measure',{measured_tokens:42});
  emit('qa',{artifact_ref},'fail');
  emit('feedback',{use_ref,feedback_outcome:'misleading'},'ok','craft-context');
  emit('verify',{},'fail','craft-super-code',{CRAFT_RUN_ID:'retry'});
  emit('verify',{},'fail','craft-super-code',{CRAFT_RUN_ID:''});
  emit('other',{note:'private-input'},'ok','craft-codebase',{SC_TASK_ID:''});
  const output=await runCraftUsage(['timeline','10'],env);
  const report=JSON.parse(output.output);
  const exportAs=async (mode:string)=>JSON.parse((await runCraftUsage(['timeline','10',mode],env)).output);
  const otel=await exportAs('otel');
  const spans=otel.resourceSpans[0].scopeSpans[0].spans;
  assert.equal(spans[0].traceId,report.runs[0].rows[0].traceId);
  assert.equal(BigInt(spans[0].endTimeUnixNano)-BigInt(spans[0].startTimeUnixNano),1000000n);
  assert.equal((await exportAs('quality')).runs,undefined);
  assert.deepEqual((await exportAs('cases')).cases,report.cases);
  assert.equal(report.runs.length,3);
  assert.equal(report.quality.sessionOnly,1);
  assert.equal(report.cases.length,3);
  assert.equal(report.runs[0].measuredTokens,null);
  assert.equal(report.runs[2].funnel,null);
  assert.doesNotMatch(output.output,/private-/);
  for(const args of [['timeline'],['timeline','0'],['timeline','1','2']])
    assert.equal((await runCraftUsage(args,env)).exitCode,2);
});

test('explicit session intervals expire and never attach other hosts, roots or conflicting tasks',t=>{
  const {root,env,emit,read}=fixture(t);
  const data=JSON.stringify({model:'private-model',hostBuild:'test',plugins:'bundle',rules:'set',baseline:'sha',strategy:'guard'});
  function command(args:string[]) {
    const result=spawnSync(process.execPath,['craft-super-code/scripts/craft-delivery.mjs',...args,
      '--host','codex','--actor',env.SC_SESSION_ID,'--task-id',env.SC_TASK_ID,'--root',root,'--json'],{
      cwd:path.resolve(import.meta.dirname,'../..'),encoding:'utf8',env:{...process.env,...env,CODEX_THREAD_ID:env.SC_SESSION_ID,CRAFT_DATA_DIR:root}});
    assert.equal(result.status,0,result.stderr);
  }
  command(['trace-start','--data',data]);
  const noTask={SC_TASK_ID:'',CRAFT_ENV_DIGEST:'',CRAFT_RUN_ID:''};
  const hook=()=>emit('PreToolUse',{},'ok','craft-datasec',noTask);
  hook();
  emit('PreToolUse',{},'ok','craft-datasec',{...noTask,CRAFT_TRACE_HOST:'claude'});
  recordTrace({repoRoot:root+'/other',plugin:'craft-datasec',cmd:'PreToolUse',outcome:'ok',durationMs:2},{env:{...env,...noTask}});
  assert.equal(read().quality.attributed,1);
  const endRun=env.CRAFT_RUN_ID;
  command(['trace-end']);
  emit('verify',{});
  assert.equal(read().quality.conflicts,1);
  env.CRAFT_RUN_ID=endRun+'2';
  hook();
  assert.equal(read().quality.attributed,1);
  command(['trace-start','--data',data]);
  emit('verify',{},'ok','craft-super-code',{SC_TASK_ID:'other'});
  hook();
  assert.ok(read().events.truncatedLog);
  assert.equal(read().quality.attributed,1);
  command(['decision','--data',JSON.stringify({selected:'guard',reason:'correction',alternatives:['guard','reuse'],evidence:'f'.repeat(64)})]);
  assert.equal(read().cases[0]!.reason,'correction');
  assert.doesNotMatch(JSON.stringify(read()),/private-/);
  const now=Date.now();
  const past=new Date(now-3*3600000);
  recordTrace({repoRoot:root,plugin:'craft-super-code',cmd:'trace-start',outcome:'ok',durationMs:0,now:past},
    {env:{...env,SC_SESSION_ID:'expired'}});
  emit('verify',{},'ok','craft-super-code',{...noTask,SC_SESSION_ID:'expired'});
  assert.equal(read().quality.attributed,1);
});

test('a stale verification cannot validate a different artifact',t=>{
  const {emit,read}=fixture(t);
  const artifact_ref='9'.repeat(64);
  emit('verify',{artifact_ref:'1'.repeat(64)});
  emit('qa',{artifact_ref});
  for(const stage of ['deployment','runtime','reproduction','followUp'])
    emit('observe',{artifact_ref,stage,result:'pass',target_ref:'a'.repeat(64),evidence_ref:'b'.repeat(64)});
  assert.equal(read().quality.chains,0);
});

test('pointer-only recalls and refused or unbound feedback never become positive evidence',t=>{
  const {emit,read}=fixture(t);
  const use_ref='3'.repeat(64);
  emit('hook-recall',{recall_ref:'a'.repeat(64),pointer_count:1},'ok','craft-context');
  emit('feedback',{use_ref,feedback_outcome:'misleading'},'ok','craft-context');
  emit('use',{use_ref},'ok','craft-context');
  emit('feedback',{use_ref,feedback_outcome:'misleading'},'fail','craft-context');
  const r=read();
  assert.equal(r.cases.length,0);
  assert.equal(r.runs[0]!.funnel!.displayed,0);
});

test('browser route, session reuse and target readback are distinct from tool failures',async t=>{
  const {root,env,read}=fixture(t);
  const base={route:'ego-cli',reason:'default',login:'reused',action:'reload',readback:'matched'};
  function record(patch:object|string,code=0,override={}) {
    const data=typeof patch==='string'?patch:JSON.stringify({...base,...patch});
    const r=spawnSync(process.execPath,['craft-super-code/scripts/craft-delivery.mjs','browser','--root',root,
      '--task-id',env.SC_TASK_ID,'--data',data,'--json'],{cwd:path.resolve(import.meta.dirname,'../..'),encoding:'utf8',
        env:{...process.env,...env,CRAFT_DATA_DIR:root,CODEX_THREAD_ID:env.SC_SESSION_ID,...override}});
    assert.equal(r.status,code,r.stderr);
    assert.doesNotMatch(r.stdout+r.stderr,/private-url/);
  }
  record({});
  assert.equal(read().quality.total,1);
  assert.equal(read().runs[0]!.rows[0]!.ms,null);
  record({route:'ego-mcp',reason:'sandbox',login:'unknown',readback:'tool-blocked'});
  record({login:'required',readback:'login-required'});
  record({action:'write',readback:'unconfirmed'});
  record({route:'specified',reason:'user',login:'verified',readback:'page-unavailable'});
  assert.deepEqual(read().cases,[]);
  record({route:'project-e2e',reason:'project',login:'not-needed',readback:'mismatch'});
  for(const invalid of ['{private-url','null','[]',{url:'private-url'},{route:'ego-mcp'},{login:'unknown'},
    {login:'required'},{readback:'tool-blocked'},{readback:'login-required'},{action:'private-url'},{login:'private-url'}])
    record(invalid,2);
  record(JSON.stringify(base).replace('{','{"readback":"mismatch",'),2);
  record({},3,{CRAFT_TRACE:'off'});
  record({},2,{SC_TASK_ID:'different'});
  const report=read();
  assert.equal(report.cases.length,1);
  assert.equal(report.cases[0]!.reason,'browser-mismatch');
  assert.deepEqual(report.quality.browser,{observed:6,fallback:1,reused:2,toolBlocked:1,loginRequired:1,matched:1,mismatch:1,pageUnavailable:1,unconfirmed:1});
  assert.equal(report.quality.chains,0);
  const otel=await runCraftUsage(['timeline','10','otel'],env);
  assert.match(otel.output,/craft.browser.login/);
  assert.doesNotMatch(JSON.stringify(report)+otel.output,/private-url/);
});

test('contradictory browser evidence is excluded from both metrics and regression candidates',t=>{
  const {emit,read}=fixture(t);
  const base={route:'ego-cli',reason:'default',login:'reused',action:'reload'};
  emit('browser',{...base,readback:'matched'},'fail');
  emit('browser',{...base,readback:'mismatch'},'skipped');
  const report=read();
  assert.equal(report.quality.malformed,2);
  assert.equal(report.quality.browser.observed,0);
  assert.equal(report.cases.length,0);
  assert.equal(report.events.truncatedLog,true);
});

test('goal joins linked adoptions across hosts once, never across tasks or other goals',t=>{
  const {emit,read}=fixture(t);
  const start={CRAFT_GOAL_ID:'private-goal'};
  const resume={...start,CRAFT_RUN_ID:'second',CRAFT_TRACE_HOST:'claude'};
  const recall_ref='a'.repeat(64),use_ref='b'.repeat(64);
  emit('search',{recall_ref,displayed_count:1},'ok','craft-context',start);
  emit('use',{recall_ref,use_ref},'ok','craft-context',start);
  for(const other of [{SC_TASK_ID:'foreign'},{CRAFT_GOAL_ID:'unrelated',CRAFT_RUN_ID:'other'},{CRAFT_RUN_ID:''}])
    emit('verify',{use_ref},'ok','craft-super-code',{...resume,...other});
  emit('verify',{use_ref},'ok','craft-super-code',{CRAFT_GOAL_ID:'different'});
  const partial=read();
  assert.equal(partial.quality.learning.verified,0);
  assert.equal(partial.runs[0]!.funnel!.verified,0);
  assert.ok(partial.quality.conflicts>0);
  for(const CRAFT_TRACE_HOST of ['claude','antigravity'])
    emit('verify',{use_ref},'ok','craft-super-code',{...resume,CRAFT_TRACE_HOST});
  emit('feedback',{use_ref,feedback_outcome:'hit',from_verify:true},'ok','craft-context',resume);
  emit('feedback',{use_ref,feedback_outcome:'misleading'},'stale','craft-context',resume);
  const report=read();
  assert.deepEqual(report.quality.learning,{displayed:1,adopted:1,verified:1,feedback:1,settled:1,misleading:1});
  assert.equal(report.goals.find(g=>g.adopted)?.runs,2);
  assert.equal(report.cases[0]?.reason,'misleading');
  assert.doesNotMatch(JSON.stringify(report),/private-/);
});
