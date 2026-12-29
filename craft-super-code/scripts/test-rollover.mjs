import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { execFileSync } from 'node:child_process';
import { runRollover, parseRolloverArgs } from './craft-handoff.mjs';
import { decideWriteGuard } from '../hooks/write-guard.mjs';
import { register, checkOwner, hookTask } from './lib/continuity.mjs';
import { handleContextMonitor } from '../hooks/context-monitor.mjs';
import './fixtures/isolated-state.mjs';

function setup(t) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'craft session-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 }));
  const workspace = path.join(dir,'project');
  // Handoff checklists and runtime state go under CRAFT_DATA_DIR; without it
  // every run writes fixtures into the user's real ~/.craft_data.
  const env = { XDG_STATE_HOME: dir, CRAFT_DATA_DIR: path.join(dir,'data') };
  const repos = ['a','b'].map(name => {
    const root = path.join(workspace,'.worktrees','task',name);
    fs.mkdirSync(root,{recursive:true});
    const git = (...args) => execFileSync('git',args,{cwd:root});
    git('init','-q','-b','feature');
    git('-c','user.name=t','-c','user.email=t','-c','commit.gpgsign=false','commit','-qm','init','--allow-empty');
    register(root,{branch:'feature',owner:'old'});
    fs.writeFileSync(path.join(root,'file.txt'),'dirty');
    return root;
  });
  const run = (...args) => runRollover(parseRolloverArgs(['--host','codex',...args]),{env});
  const prepare = () => run('--workspace',workspace,'--root',repos[0],'--repos',repos[1],'--from-session','old');
  const claim = (p,owner='new',cwd=workspace) => run('--root',cwd,'--accept',p.ticket,'--from-session',owner);
  return {workspace,env,repos,run,prepare,claim};
}

test('workspace survives cross-repo rollover, stale and duplicate transfers fail closed', async t=>{
  const {workspace,repos,prepare,claim} = setup(t);
  const p = await prepare();
  assert.equal(p.workspaceRoot,workspace);
  assert.equal(p.repositories.length,2);
  assert.ok(p.command.startsWith("cd '"+workspace+"'"));
  assert.doesNotMatch(p.command,/ release /);
  assert.ok(fs.existsSync(path.resolve(workspace, p.handoffPath)));
  assert.ok(p.prompt.includes(p.ticket) && Buffer.byteLength(p.prompt)<=1000);
  await assert.rejects(claim(p,'old'),/session/);
  await assert.rejects(claim(p,'new',repos[0]),/workspace/);
  const dirty = path.join(repos[1],'file.txt');
  fs.writeFileSync(dirty,'changed');
  await assert.rejects(claim(p),/changed/);
  for (const r of repos) checkOwner(r,'old');
  fs.writeFileSync(dirty,'dirty');
  assert.equal((await claim(p)).mode,'accepted');
  for (const r of repos) {
    checkOwner(r,'new');
    assert.throws(()=>checkOwner(r,'old'),/occupied/);
  }
  await assert.rejects(claim(p,'third'),/consumed/);
});

test('third compression prompts across cwd once, then snoozes two compressions', t=>{
  const {workspace,env,repos} = setup(t);
  const event = (hook_event_name,cwd=workspace)=>handleContextMonitor({session_id:'old',cwd,hook_event_name},{env});
  for(const cwd of [...repos,workspace]) event('PostCompact',cwd);
  assert.match(event('PostToolUse').hookSpecificOutput.additionalContext,/换个会话继续/);
  assert.deepEqual(event('PostToolUse'),{});
  event('PostCompact');
  assert.deepEqual(event('PostToolUse'),{});
  event('PostCompact');
  assert.match(event('UserPromptSubmit').hookSpecificOutput.additionalContext,/5 次/);
});

test('first session directory persists, simple tasks need no worktrees', async t=>{
  const {workspace,repos,env,run} = setup(t);
  const {sessionWorkspace} = await import('./lib/rollover.mjs');
  assert.equal(sessionWorkspace(env,'old',workspace,true),workspace);
  assert.equal(sessionWorkspace(env,'old',repos[0],true),workspace);
  const p = await run('--root',repos[0],'--from-session','old');
  assert.equal(p.workspaceRoot,workspace);
  assert.deepEqual(p.repositories.map(r=>r.root),[repos[0]]);
  const plain = await run('--root',workspace,'--from-session','plain');
  assert.deepEqual(plain.repositories,[]);
  assert.equal((await run('--status',plain.ticket)).mode,'pending');
  assert.equal((await run('--accept',plain.ticket,'--root',workspace,'--from-session','target')).mode,'accepted');
  assert.equal((await run('--status',plain.ticket)).mode,'accepted');
  await assert.rejects(run('--accept','../x','--from-session','target'),/Invalid ticket/);
  await assert.rejects(run('--accept',p.ticket,'--dry-run'),/Invalid accept/);
  await assert.rejects(run('--root',workspace,'--repos',workspace),/Cannot verify/);
  await assert.rejects(run('--root',workspace,'--from-session','😀'.repeat(80)),/Invalid session ID/);
});

test('refuse edited or expired snapshots and restore both leases on commit failure', async t=>{
  const {workspace,repos,env,run,prepare,claim} = setup(t);
  const p = await prepare();
  const file = path.resolve(workspace, p.handoffPath);
  const saved = fs.readFileSync(file);
  fs.appendFileSync(file,'edit');
  await assert.rejects(claim(p),/Handoff changed/);
  fs.writeFileSync(file,saved);
  const receipt = path.join(env.XDG_STATE_HOME,'craft','rollover','tickets',p.ticket+'.json');
  const rename = fs.renameSync;
  t.mock.method(fs,'renameSync',(a,b)=>{
    if (b===receipt) throw Error('simulated disk failure');
    return rename(a,b);
  });
  await assert.rejects(claim(p),/disk failure/);
  for (const r of repos) checkOwner(r,'old');
  assert.equal((await run('--status',p.ticket)).mode,'pending');
  t.mock.method(Date,'now',()=>Number.MAX_SAFE_INTEGER);
  assert.equal((await run('--status',p.ticket)).mode,'expired');
  await assert.rejects(claim(p),/expired/);
});

test('configured threshold and completed work do not cause repeated offers',t=>{
  const {workspace,env} = setup(t);
  env.SC_ROLLOVER_AFTER='1';
  const hook = (hook_event_name,state={})=>handleContextMonitor({session_id:'s',cwd:workspace,hook_event_name},{env,state});
  hook('PostCompact');
  assert.deepEqual(hook('PostToolUse',{task:{deliveryStatus:'completed'}}),{});
  assert.match(hook('PostToolUse').hookSpecificOutput.additionalContext,/1 次/);
  assert.deepEqual(hook('PostToolUse'),{});
});

test('high context usage nudges rollover on Stop before any compaction, even above 100%',t=>{
  const {workspace,env}=setup(t);
  const state={task:{taskId:'demo',deliveryStatus:'in_progress'}};
  const stop=(pct,turn)=>handleContextMonitor({session_id:'ctx',cwd:workspace,hook_event_name:'Stop',turn_id:turn,context_usage_pct:pct},{env,state,stop:true});
  // 217% on the very first Stop, zero compactions: the old <=100 cap and the
  // post-compaction-only check both missed this; it must nudge now.
  const high=stop(217,'t1');
  assert.match(high.systemMessage,/上下文占用较高/);
  assert.match(high.systemMessage,/换个会话继续/);
  // A fresh low-usage session must not nudge prematurely.
  const low=handleContextMonitor({session_id:'low',cwd:workspace,hook_event_name:'Stop',turn_id:'t1',context_usage_pct:40},{env,state,stop:true});
  assert.deepEqual(low,{});
});

test('Claude Code (no usage field) estimates context from the transcript tail and nudges at >=75%',t=>{
  const {workspace,env}=setup(t);
  const state={task:{taskId:'demo',deliveryStatus:'in_progress'}};
  const writeTp=(name,read)=>{const p=path.join(workspace,name);fs.writeFileSync(p,JSON.stringify({type:'assistant',message:{role:'assistant',usage:{input_tokens:1000,cache_creation_input_tokens:0,cache_read_input_tokens:read,output_tokens:50}}})+'\n');return p;};
  const stop=(session,tp,turn)=>handleContextMonitor({session_id:session,cwd:workspace,hook_event_name:'Stop',turn_id:turn,transcript_path:tp,context_window:{context_window_size:200000}},{env,state,stop:true});
  // 160000/200000 = 80% -> nudge even with zero compactions and no usage field.
  const high=stop('cc',writeTp('tp-high.jsonl',159000),'t1');
  assert.match(high.systemMessage,/上下文占用较高/);
  assert.match(high.systemMessage,/换个会话继续/);
  // 40000/200000 = 20% -> no premature nudge.
  assert.deepEqual(stop('cclow',writeTp('tp-low.jsonl',39000),'t1'),{});
  // No transcript / no capacity -> fail open, no nudge.
  assert.deepEqual(handleContextMonitor({session_id:'ccnone',cwd:workspace,hook_event_name:'Stop',turn_id:'t1'},{env,state,stop:true}),{});
});

test('explicit switch means handoff with no second confirmation, discussion does not launch', t=>{
  const {env,workspace}=setup(t);
  const prompt = text => handleContextMonitor({cwd:workspace,session_id:'id',hook_event_name:'UserPromptSubmit',prompt:text},{env});
  assert.match(prompt('换个会话继续').hookSpecificOutput.additionalContext,/先刷新快照再启动/);
  assert.match(prompt('准备交接').hookSpecificOutput.additionalContext,/不启动/);
  assert.deepEqual(prompt('换个会话继续是有交接的吗？'),{});
  const ag = handleContextMonitor({workspacePaths:[workspace],conversationId:'id',hookEventName:'PreInvocation',invocationNum:0,lastUserInput:'换个会话继续'},{env});
  assert.match(ag.injectSteps[0].systemMessage.systemMessage,/无需再次确认/);
});

test('handoff cannot overwrite a replacement lease even when expired',async t=>{
  const {repos,prepare,claim} = setup(t);
  const p = await prepare();
  const file = path.join(repos[1],'.git','craft','worktrees.json');
  const state=JSON.parse(fs.readFileSync(file));
  state.tasks[0].lease={key:'replacement',until:new Date(0).toISOString()};
  fs.writeFileSync(file,JSON.stringify(state));
  await assert.rejects(claim(p),/Lease changed/);
  checkOwner(repos[0],'old');
});

test('plan drift prevents transfer and CLI reports the pending ticket', async t=>{
  const {env,repos,prepare,claim} = setup(t);
  const dir=path.join(repos[0],'.craft','tmp');
  fs.mkdirSync(dir,{recursive:true});
  const update = planHash=>fs.writeFileSync(path.join(dir,'task-gate.json'),JSON.stringify({taskId:'demo',planHash}));
  update('one');
  const p=await prepare();
  update('two');
  await assert.rejects(claim(p),/changed/);
  const {main} = await import('./craft-handoff.mjs');
  const output=[];
  const write = t.mock.method(process.stdout,'write',chunk=>output.push(chunk));
  const status = await main(['rollover','--status',p.ticket],{env});
  write.mock.restore();
  assert.equal(status,0);
  assert.equal(JSON.parse(output.join('')).mode,'pending');
});

test('stale workspace pointers remain inactive', async (t) => {
  const {workspace}=setup(t);
  const {buildRecoverySummary}=await import('../hooks/session-start.mjs');
  fs.mkdirSync(path.join(workspace,'.super-code'));
  fs.writeFileSync(path.join(workspace,'legacy.md'),'old');
  fs.writeFileSync(path.join(workspace,'.super-code','handoff-index.json'),JSON.stringify({
    path:'legacy.md',status:'active',generated_at:new Date().toISOString()
  }));
  const prev=process.env;
  process.env={...prev};
  t.after(()=>{process.env=prev;});
  delete process.env.SC_HANDOFF_FILE;
  delete process.env.SC_LEGACY_HANDOFF;
  assert.doesNotMatch(buildRecoverySummary(workspace),/legacy.md/);
  process.env.SC_LEGACY_HANDOFF='on';
  assert.doesNotMatch(buildRecoverySummary(workspace), /legacy.md/);
});

function recordLaunches() {
  const requests=[];
  const fetch=async url => {
    requests.push(new URL(url).pathname);
    return {ok:true,json:async()=>({conversation:{id:'test-conversation'}})};
  };
  return {fetch,history:()=>requests.slice()};
}

test('explicit unleased launch reaches the conversation service once',async t=>{
  const {workspace,env}=setup(t);
  const {fetch,history}=recordLaunches();
  const result=await runRollover({root:workspace,host:'antigravity',fromSession:'plain',launch:true},
    {env:{...env,ANTIGRAVITY_LS_ADDRESS:'fixture',ANTIGRAVITY_CSRF_TOKEN:'fixture'},fetch});
  assert.equal(result.mode,'antigravity_created');
  assert.deepEqual(history(),['/product.v1.ConversationService/CreateConversation']);
});

test('managed secondary repo prevents automatic external launch',async t=>{
  const {workspace,env,repos}=setup(t);
  const {fetch,history}=recordLaunches();
  const result=await runRollover({root:workspace,host:'antigravity',fromSession:'old',launch:true,repos:[repos[0]]},{
    env:{...env,ANTIGRAVITY_LS_ADDRESS:'fixture',ANTIGRAVITY_CSRF_TOKEN:'fixture'},
    fetch
  });
  assert.equal(result.mode,'manual_resume');
  assert.deepEqual(history(),[]);
  assert.equal(result.fallbackReason,undefined);
  checkOwner(repos[0],'old');
});

test('reject saved rollover tickets pointing at retired locations', async (t) => {
  const { env, prepare, claim } = setup(t);
  const p = await prepare();
  const file = path.join(env.XDG_STATE_HOME, 'craft', 'rollover', 'tickets', p.ticket + '.json');
  const data = JSON.parse(fs.readFileSync(file, 'utf8'));
  data.handoffPath = data.handoffPath.replace(/[/\\]handoff[/\\]/, '/.scratch/');
  fs.writeFileSync(file, JSON.stringify(data));
  await assert.rejects(claim(p), /Unknown handoff location/);
});

test('old foreign child stays read-only during a cross-host handoff', async t => {
  const {repos,prepare,run,workspace,env} = setup(t);
  const file = path.join(repos[1],'.git','craft','worktrees.json');
  const state = JSON.parse(fs.readFileSync(file));
  state.tasks[0].lease = {key:'unrelated',until:new Date(0).toISOString()};
  fs.writeFileSync(file,JSON.stringify(state));
  const p = await prepare();
  assert.match(p.prompt,/仅供只读/);
  const accepted = await run('--root',workspace,'--accept',p.ticket,'--from-session','new','--host','antigravity');
  assert.equal(accepted.repositories[1].taskId,null);
  const input={cwd:repos[1],session_id:'new',hook_event_name:'PreToolUse',tool_name:'Write',
    tool_input:{file_path:path.join(repos[1],'retry.ts')}};
  assert.equal(decideWriteGuard(input,{env}).hookSpecificOutput?.permissionDecision,'deny');
  assert.throws(()=>hookTask(repos[1],input,'open',env),/read-only/);
  checkOwner(repos[0],'new',true,env);
  checkOwner(repos[1],'unrelated-session',false,env);
  assert.deepEqual(JSON.parse(fs.readFileSync(file)),state);
  assert.throws(()=>checkOwner(repos[0],'old'),/occupied/);
  await assert.rejects(run('--root',repos[1],'--from-session','old'),/reclaim/);
});

test('observed-only workspace uses Craft handoff and cannot auto-launch', async t => {
  const {workspace,env,repos,claim}=setup(t);
  const file=path.join(repos[0],'.git','craft','worktrees.json');
  const state=JSON.parse(fs.readFileSync(file));
  state.tasks[0].lease.until=new Date(0).toISOString();
  fs.writeFileSync(file,JSON.stringify(state));
  const {fetch,history}=recordLaunches();
  const result=await runRollover({root:workspace,host:'antigravity',fromSession:'another',launch:true,repos:[repos[0]]},{
    env:{...env,ANTIGRAVITY_LS_ADDRESS:'fixture',ANTIGRAVITY_CSRF_TOKEN:'fixture'},fetch});
  assert.equal(result.mode,'manual_resume');
  assert.deepEqual(history(),[]);
  assert.match(result.prompt,/craft-handoff rollover --accept/);
  assert.match(fs.readFileSync(result.handoffPath,'utf8'),/readOnlyLease/);
  assert.equal((await claim(result)).repositories[0].taskId,null);
  assert.deepEqual(JSON.parse(fs.readFileSync(file)),state);
});

test('a failed ticket receipt rolls back new observation markers and permits retry',async t=>{
  const {repos,env,prepare,claim}=setup(t);
  const file=path.join(repos[1],'.git','craft','worktrees.json');
  const state=JSON.parse(fs.readFileSync(file));
  state.tasks[0].lease={key:'foreign',until:new Date(0).toISOString()};
  fs.writeFileSync(file,JSON.stringify(state));
  const p=await prepare();
  const dir=path.join(env.XDG_STATE_HOME,'craft','rollover');
  const rename=fs.renameSync;
  const failure=t.mock.method(fs,'renameSync',(a,b)=>{
    if (b===path.join(dir,'tickets',p.ticket+'.json')) throw Error('receipt unavailable');
    return rename(a,b);
  });
  await assert.rejects(claim(p),/receipt unavailable/);
  failure.mock.restore();
  assert.deepEqual(fs.readdirSync(dir).filter(name=>name.endsWith('.readonly')),[]);
  checkOwner(repos[0],'old');
  assert.equal((await claim(p)).mode,'accepted');
  assert.throws(()=>checkOwner(repos[1],'new',true,env),/read-only/);
  register(repos[1],{branch:'feature',owner:'new'});
  checkOwner(repos[1],'new',true,env);
  assert.throws(()=>checkOwner(repos[1],'old'),/occupied/);
});

test('a human takeover gets a checklist with explicit manual steps and no agent launch command', async t=>{
  const {workspace,env}=setup(t);
  // A real write, so the saved checklist can be read back; data is isolated by the fixture.
  const taken = await runRollover({root:workspace,host:'human',fromSession:'agent-1',
    markdown:'## 下轮目标与授权边界\n- 任务 T1 需要把一枚已获授权使用的密钥写进 dev/application-dev.yml。\n- 仅本地修改，未授权提交与推送。\n## 已完成与实证\n- 占位符引用已接好，测试通过。\n## 下一步\n- 由本人确认后写入。'},{env});
  assert.equal(taken.ok,true);
  assert.equal(taken.mode,'human_takeover');
  assert.equal(taken.targetHost,'human');
  assert.equal(taken.command,undefined,'nothing is launched for a person');
  assert.equal(Object.keys(taken.resumeCommands).length,0,'no agent is addressed on a human handoff');
  assert.ok(Array.isArray(taken.manualSteps) && taken.manualSteps.length>=3);
  assert.match(taken.manualSteps.join('\n'),/git status/,'the person is told to verify the tree first');
  assert.match(taken.manualSteps.join('\n'),/授权/,'the person is told the authorization boundary is theirs to keep');
  assert.doesNotMatch(taken.manualSteps.join('\n'),/codex|claude|agy /i,'manual steps never hand the work to another agent');
  const saved=fs.readFileSync(taken.handoffPath,'utf8');
  assert.match(saved,/人工接管/);
  assert.match(saved,/人工步骤|先只读核对/);
  assert.match(saved,/不转交任何 agent/);
  assert.match(saved,/由本人确认后写入/,'the author carries into the checklist');
  // Agent hosts keep returning the launch commands they always did.
  for (const host of ['codex','claude','antigravity']) {
    const r=await runRollover({root:workspace,host,fromSession:'agent-1',dryRun:true,markdown:'目标：继续实现。'},{env});
    assert.equal(typeof r.resumeCommands[host],'string',host);
    assert.equal(r.manualSteps,undefined,host);
  }
  await assert.rejects(runRollover({root:workspace,host:'human',fromSession:'agent-1',dryRun:true,launch:true,markdown:'x'},{env}),/human/);
  await assert.rejects(runRollover({root:workspace,host:'human',fromSession:'agent-1',dryRun:true,markdown:'x',model:'some-model'},{env}),/human/);
});

test('R3: high-usage re-triggers on +20% delta or cooldown turns and clears stale high latch after drop', t => {
  const { workspace, env } = setup(t);
  const state = { task: { taskId: 'demo', deliveryStatus: 'in_progress' } };
  const stop = (pct, turn) => handleContextMonitor(
    { session_id: 'grow', cwd: workspace, hook_event_name: 'Stop', turn_id: turn, context_usage_pct: pct },
    { env, state, stop: true },
  );
  // 1) First nudge at 78%
  assert.match(stop(78, 't1').systemMessage, /上下文占用较高.*78%/);
  // 2) Small increment (85%, < +20%) stays quiet to avoid spam
  assert.deepEqual(stop(85, 't2'), {});
  // 3) +20% jump (100%) re-triggers instead of being swallowed forever by shown-once
  assert.match(stop(100, 't3').systemMessage, /上下文占用较高.*100%/);
  // 4) Dropping below 75% (e.g. after compaction) clears counts.high so no false alarm on subsequent low turns
  assert.deepEqual(stop(35, 't4'), {});
  assert.deepEqual(stop(40, 't5'), {});
  // 5) Rising back to 80% triggers cleanly again
  assert.match(stop(80, 't6').systemMessage, /上下文占用较高.*80%/);
});

test('R3: Codex and Antigravity trigger >=75% handoff via host-adapter transcripts without explicit context_usage_pct', t => {
  const { workspace, env } = setup(t);
  const state = { task: { taskId: 'demo', deliveryStatus: 'in_progress' } };

  // Codex via CODEX_HOME rollout transcript
  const codexHome = path.join(workspace, '.codex-home');
  const codexDir = path.join(codexHome, 'sessions', '2026', '12', '29');
  fs.mkdirSync(codexDir, { recursive: true });
  fs.writeFileSync(
    path.join(codexDir, 'rollout-codex-s1.jsonl'),
    JSON.stringify({
      type: 'event_msg',
      payload: { type: 'token_count', info: { model_context_window: 200_000, last_token_usage: { input_tokens: 160_000 } } },
    }) + '\n',
  );
  const codexOut = handleContextMonitor(
    { session_id: 'codex-s1', cwd: workspace, hook_event_name: 'Stop', turn_id: 'ct1' },
    { env: { ...env, CODEX_HOME: codexHome }, state, host: 'codex', stop: true },
  );
  assert.match(codexOut.systemMessage, /上下文占用较高.*80%/);
  assert.match(codexOut.systemMessage, /\$craft-rollover/);

  // Antigravity via ANTIGRAVITY_DATA_DIR transcript on PreInvocation
  const agData = path.join(workspace, '.ag-data');
  const agLogs = path.join(agData, 'brain', 'ag-conv-1', '.system_generated', 'logs');
  fs.mkdirSync(agLogs, { recursive: true });
  fs.writeFileSync(
    path.join(agLogs, 'transcript.jsonl'),
    JSON.stringify({ input_tokens: 800_000, cache_read_tokens: 50_000, context_window_size: 1_000_000 }) + '\n',
  );
  const agOut = handleContextMonitor(
    { conversationId: 'ag-conv-1', workspacePaths: [workspace], hookEventName: 'PreInvocation', invocationNum: 0, lastUserInput: '继续实现' },
    { env: { ...env, ANTIGRAVITY_DATA_DIR: agData }, state, host: 'antigravity' },
  );
  assert.match(agOut.injectSteps[0].systemMessage.systemMessage, /上下文占用较高.*85%/);

  // M2 review regression: Antigravity Stop defers a +20% re-warn as pending and delivers it on next PreInvocation
  fs.writeFileSync(
    path.join(agLogs, 'transcript.jsonl'),
    JSON.stringify({ input_tokens: 1_050_000, cache_read_tokens: 50_000, context_window_size: 1_000_000 }) + '\n',
  );
  const agStopDeferred = handleContextMonitor(
    { conversationId: 'ag-conv-1', workspacePaths: [workspace], hookEventName: 'Stop', turn_id: 'ag-t2' },
    { env: { ...env, ANTIGRAVITY_DATA_DIR: agData }, state, host: 'antigravity', stop: true },
  );
  assert.deepEqual(agStopDeferred, {});
  const agNextPre = handleContextMonitor(
    { conversationId: 'ag-conv-1', workspacePaths: [workspace], hookEventName: 'PreInvocation', invocationNum: 0, lastUserInput: '继续下一步' },
    { env: { ...env, ANTIGRAVITY_DATA_DIR: agData }, state, host: 'antigravity' },
  );
  assert.match(agNextPre.injectSteps[0].systemMessage.systemMessage, /上下文占用较高.*110%/);
});

test('one non-blocking checkpoint per long tool turn, with no user content in the hint',t=>{
  const {workspace,env}=setup(t);
  const state={task:{taskId:'demo',deliveryStatus:'in_progress'}};
  const post=(turn,i)=>handleContextMonitor({session_id:'budget',cwd:workspace,hook_event_name:'PostToolUse',
    turn_id:turn,tool_use_id:String(i),tool_name:'Bash',tool_input:{command:'private input'}},{env,state});
  for(let i=1;i<50;i++) assert.deepEqual(post('first',i),{});
  assert.deepEqual(post('first',49),{});
  assert.deepEqual(post('next',1),{});
  const hint=post('first',50);
  assert.match(hint.hookSpecificOutput.additionalContext,/50/);
  assert.doesNotMatch(JSON.stringify(hint),/private input|permissionDecision/);
  assert.deepEqual(post('first',51),{});
  assert.deepEqual(post('next',1),{});
});

test('turn checkpoints leave protection and missing event identities alone', t=>{
  const {workspace,env}=setup(t);
  const post={session_id:'test',cwd:workspace,hook_event_name:'PostToolUse',turn_id:'turn',call_id:'a'};
  const state={};
  assert.deepEqual(handleContextMonitor(post,{env:{...env,SC_TURN_CHECKPOINT:'off'},state}),{});
  assert.deepEqual(handleContextMonitor({...post,call_id:null},{env,state}),{});
  assert.deepEqual(handleContextMonitor({...post,tool_response:{exit_code:1}},{env,state}),{});
  const dir=path.join(env.XDG_STATE_HOME,'craft','turn-checkpoints');
  assert.ok(!fs.existsSync(dir));
  assert.deepEqual(handleContextMonitor(post,{env,state}),{});
  const file=path.join(dir,fs.readdirSync(dir)[0]);
  assert.deepEqual(handleContextMonitor(post,{env:{...env,XDG_STATE_HOME:file},state}),{});
  fs.truncateSync(file,65536);
  assert.deepEqual(handleContextMonitor(post,{env,state}),{});
  assert.equal(fs.statSync(file).size,65536);
});

test('native continuation waits for verified acceptance and stops loops across turns',async t=>{
  const {workspace,env,run}=setup(t);
  const starts=[];
  const start=(session,done,extra={})=>runRollover({root:workspace,host:'codex',fromSession:session,
    automatic:true,launch:true,data:JSON.stringify({goal:'fix',done,next:['verify']}),...extra},
    {env:{...env,CODEX_THREAD_ID:session},createThread:async input=>{starts.push(input);return {id:['new','third','fourth'][starts.length-1]};}});
  for (const item of [{finished:true},{busy:true},{fresh:true},{awaitingApproval:true}]) {
    assert.equal((await start('old',[],{data:JSON.stringify({goal:'fix',next:['go'],...item})})).mode,'deferred');
  }
  assert.equal((await start('old',[],{host:'claude'})).mode,'deferred');
  assert.equal((await start('old',[],{data:'{}'})).mode,'deferred');
  assert.equal(starts.length,0);
  const p=await start('old',['code']);
  assert.equal(p.mode,'awaiting_accept');
  assert.ok(starts[0].prompt.includes(p.ticket) && Buffer.byteLength(starts[0].prompt)<=1000);
  assert.equal((await run('--status',p.ticket)).mode,'pending');
  await assert.rejects(start('old',['code']),/Existing handoff/);
  await assert.rejects(run('--root',workspace,'--accept',p.ticket,'--from-session','new','--host','claude'),/same host/);
  const claim=(p,owner)=>runRollover({root:workspace,host:'codex',accept:p.ticket,fromSession:owner},
    {env:{...env,CODEX_THREAD_ID:owner}});
  await assert.rejects(claim(p,'other'),/receipt/);
  await assert.rejects(run('--root',workspace,'--accept',p.ticket,'--from-session','new'),/receipt/);
  await claim(p,'new');
  assert.equal((await run('--status',p.ticket)).openAction.label,'打开新会话');
  assert.deepEqual((await run('--status',p.ticket)).destination,{host:'codex',session:'new'});
  assert.equal((await start('new',['code'])).reason,'no_progress');
  assert.equal(starts.length,1);
  const second=await start('new',['tests']);
  await claim(second,'third');
  const third=await start('third',['coverage']);
  await claim(third,'fourth');
  assert.equal((await start('fourth',['review'])).reason,'chain_limit');
  assert.equal(starts.length,3);
});

test('pressure advice supports user, project and task modes and keeps explicit handoff available',async t=>{
  const {workspace,env,run}=setup(t);
  const dir=path.join(env.XDG_STATE_HOME,'craft','rollover');
  fs.mkdirSync(dir,{recursive:true});
  const policy=path.join(dir,'policy.json');
  const check=(session_id,context_usage_pct,taskId)=>handleContextMonitor({session_id,context_usage_pct,cwd:workspace,
    hook_event_name:'PostToolUse',tool_name:'Bash'},{env,state:taskId ? {task:{taskId}} : {}});
  assert.match(check('a',60).hookSpecificOutput.additionalContext,/暂不切换/);
  assert.deepEqual(check('a',65),{});
  assert.match(check('a',76).hookSpecificOutput.additionalContext,/--automatic/);
  fs.writeFileSync(policy,JSON.stringify({mode:'off',projects:{[workspace]:{mode:'suggest',tasks:{demo:{mode:'confirm'}}}}}));
  assert.match(check('b',80).hookSpecificOutput.additionalContext,/只建议/);
  assert.match(check('c',90,'demo').hookSpecificOutput.additionalContext,/用户确认/);
  fs.writeFileSync(policy,'{"mode":"off"}');
  assert.deepEqual(check('d',90),{});
  assert.equal((await run('--root',workspace,'--from-session','old','--automatic')).mode,'off');
  fs.writeFileSync(policy,'bad');
  assert.match(check('e',90).hookSpecificOutput.additionalContext,/用户确认/);
});

test('explicit binding requires source, confirmation when configured and a matching destination',async t=>{
  const {workspace,env}=setup(t);
  const call=(session,...args)=>runRollover(parseRolloverArgs(['--root',workspace,'--host','auto',...args]),
    {env:{...env,CODEX_THREAD_ID:session,SC_ROLLOVER_MODE:'confirm'}});
  const result=await call('source','--automatic','--launch','--data','{"goal":"fix","next":["check"]}');
  assert.equal(result.action,'confirm');
  const accept=()=>call('dest','--accept',result.ticket);
  await assert.rejects(accept(),/receipt/);
  const bind=['--bind',result.ticket,'--destination','dest'];
  await assert.rejects(call('source',...bind),/confirmation/);
  await assert.rejects(call('wrong',...bind,'--confirm-user'),/receipt/);
  assert.equal((await call('source',...bind,'--confirm-user')).mode,'awaiting_accept');
  await assert.rejects(call('source',...bind,'--confirm-user'),/receipt/);
  assert.equal((await accept()).mode,'accepted');
});

test('accepted lease binds context only for the new owner in the identical worktree and branch',async t=>{
  const {repos,env,prepare,claim}=setup(t);
  const {CraftContextStore}=await import('../../craft-context/context-cli-store.ts');
  const store=new CraftContextStore(repos[0],{globalDir:path.join(env.CRAFT_DATA_DIR,'global')});
  const p=await prepare();
  assert.ok(p.contextTaskId);
  assert.equal(store.sessionTask('old','codex'),p.contextTaskId);
  assert.equal(store.sessionTask('new','codex'),undefined);
  const receipt=await claim(p);
  assert.equal(receipt.contextTaskId,p.contextTaskId);
  assert.equal(store.sessionTask('new','codex'),p.contextTaskId);
  assert.equal(store.sessionTask('new','claude'),undefined);
  assert.equal(store.sessionTask('old','codex'),undefined);
  assert.equal(store.hookBinding('old','codex',p.contextTaskId).capture,false);
  assert.equal(store.hookBinding('new','codex','stale').capture,false);
  assert.equal(store.hookBinding('new','codex',p.contextTaskId).task,p.contextTaskId);
  assert.equal(store.hookBinding('','codex',p.contextTaskId).capture,false);
  const {writeTaskState}=await import('./lib/task-state.mjs');
  writeTaskState(repos[0],{taskId:'regression',mode:'manual',planSummary:'check receipt'});
  assert.equal(store.sessionTask('new','codex'),undefined);
  register(repos[0],{branch:'feature',owner:'new',host:'codex'});
  assert.equal(store.sessionTask('new','codex'),'regression');
  execFileSync('git',['switch','-qc','other'],{cwd:repos[0]});
  assert.equal(store.sessionTask('new','codex'),undefined);
});
