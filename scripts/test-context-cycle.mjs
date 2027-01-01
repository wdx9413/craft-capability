import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { buildAllCliPlugins } from './build-cli-plugins.mjs';

// Exercise shipped entry points across processes. No developer data, installed host or network required.
test('the packaged learning cycle survives a host switch, overwritten receipt and correction', t => {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'learning-cycle-')));
  t.after(() => fs.rmSync(home, { recursive: true, force: true, maxRetries: 5 }));
  const plugins = path.join(home, 'plugins');
  const built = buildAllCliPlugins(plugins, { skillsRoot: null });
  assert.equal(built.length, 6);
  assert.ok(fs.statSync(path.join(plugins, 'craft-super-code', 'bin', 'settle-context.mjs')).isFile());
  const guide = fs.readFileSync(path.join(plugins,'craft-context','skills','craft-context','SKILL.md'),'utf8');
  assert.match(guide,/use --task TASK .*--revision N/);
  assert.match(guide,/--ctx-use-id USE/);
  assert.match(guide,/pipeline --task TASK/);
  assert.match(guide, /sources doctor --source ID/);
  assert.match(guide, /upsert --action update --target ID --expected-revision N/);
  const env = { PATH: process.env.PATH, HOME: home, USERPROFILE: home, TMPDIR: home, TEMP: home, TMP: home, CRAFT_TRACE: 'off',
    CRAFT_DATA_DIR: path.join(home,'data'), GIT_CONFIG_GLOBAL: path.join(home, '.gitconfig'), GIT_CONFIG_NOSYSTEM: '1' };
  const cwd = path.join(home, 'library');
  execFileSync('git', ['init','-q',cwd], {env});
  execFileSync('git', ['-c','user.name=fixture','-c','user.email=test@local','commit','--allow-empty','-qm','fixture'], {cwd,env});
  function run(command, args, {input, extra, expected=0}={}) {
    const plugin = command === 'craft-verify' ? 'craft-super-code' : 'craft-context';
    const result = spawnSync(process.execPath, [path.join(plugins,plugin,'bin',command+'.mjs'),...args],
      {cwd, env:{...env,...extra}, input:JSON.stringify(input), encoding:'utf8', timeout:30_000});
    assert.equal(result.status,expected,command+' '+args[0]+' '+result.stdout+' '+result.stderr);
    return JSON.parse(result.stdout);
  }
  const ctx = (...args) => run('craft-ctx',[...args,'--json']);
  assert.deepEqual(ctx('review-legacy', '--read-only').items, []);
  const hook = (host,task,prompt) => {
    const session = host+'-session';
    const input = host === 'antigravity'
      ? {workspacePaths:[cwd],conversationId:session,hookEventName:prompt?'PreInvocation':'Stop',lastUserInput:prompt}
      : {cwd,session_id:session,hook_event_name:prompt?'UserPromptSubmit':'Stop',prompt};
    return JSON.stringify(run('craft-ctx-hook',[host],{input,extra:{SC_SESSION_ID:session,SC_TASK_ID:task}}));
  };
  const verify = (task, expected, use) => run('craft-verify',['--mode','test','--anti-gaming','--task-id',task,
    '--cmd','node --test quantity.test.js','--json',...(use?['--ctx-use-id',use]:[])],{expected});
  const change = expr => fs.writeFileSync(path.join(cwd,'quantity.js'), 'module.exports = x => '+expr+';');
  fs.writeFileSync(path.join(cwd,'quantity.test.js'), [
    "const test = require('node:test');", "const assert = require('node:assert/strict');",
    "const quantity = require('./quantity.js');", "test('duplicate_quantity', () => { assert.equal(quantity(2),4); });"
  ].join('\n'));
  change('x');
  verify('repair',1);
  change('x * 2');
  assert.equal(verify('repair',0).checks.behavior,'pass');
  verify('repair',0);
  assert.equal(hook('codex','repair'),'{}');
  assert.equal(ctx('pipeline').states.trial,1);
  const [trial] = ctx('search','quantity.test.js','--read-only').items;
  assert.equal(trial.entry.trustState,'trial');
  const id = trial.entry.id;
  assert.equal(hook('claude','reuse','请把讲义按日期归档'),'{}');
  const shown = hook('claude','reuse','duplicate_quantity');
  assert.ok(shown.includes(id));
  assert.doesNotMatch(shown,/quantity|node --test/);
  const adopted = ctx('use','--task','reuse','--id',id,'--revision','1','--action','quantity');
  assert.ok(adopted.recallId);
  assert.equal(ctx('pipeline','--task','reuse').pending[0].useId,adopted.useId);
  change('x + x');
  assert.equal(verify('reuse',0,adopted.useId).checks.behavior,'pass');
  verify('reuse',0);
  hook('claude','reuse');
  hook('claude','reuse');
  const results = ctx('pipeline','--task','reuse');
  assert.deepEqual(results.pending,[]);
  assert.equal(results.events.linkedUses,1);
  assert.equal(results.events.verified,1);
  assert.equal(results.events.feedback,1);
  assert.equal(ctx('show',id).entry.trustState,'active');
  assert.ok(hook('antigravity','inspect','quantity.test.js').includes(id));
  const bad = ctx('feedback','--use-id',adopted.useId,'--outcome','misleading','--counter-example','批量导入时发生重复计数');
  assert.ok(bad.skipped);
  assert.equal(ctx('quality','--id',id,'--revision','1','--read-only').verifiedPassRate,0);
  assert.equal(ctx('pipeline').events.verifiedPassRate,0);
  assert.equal(ctx('review').items.find(x=>x.id===id).needsVerification,true);
  assert.equal(hook('codex','next','quantity.test.js'),'{}');
  assert.equal(ctx('history',id).feedbacks.length,2);
  assert.equal(fs.existsSync(path.join(cwd,'.craft')),false);

  // After a review, put a narrower replacement on trial. Its predecessor keeps the adverse evidence.
  const advice = '单笔申请按数量计算双份';
  const replacement = ctx('upsert','--action','supersede','--target',id,'--expected-revision','2',
    '--member','experience','--kind','procedure','--summary',advice,'--conclusion',advice,
    '--boundary','单笔申请，排除批量导入','--verify','复跑单笔数量断言','--source','更正后核对',
    '--verified','--confirm-user','--trust-state','trial','--task','review','--evidence-id','review-check').entry;
  assert.equal(replacement.trustState,'trial');
  assert.equal(ctx('show',id).entry.supersededBy,replacement.id);
  assert.ok(hook('codex','regression',advice).includes(replacement.id));
  const retry = ctx('use','--task','regression','--id',replacement.id,'--revision','1','--action','single');
  change('2 * x');
  verify('regression',0,retry.useId);
  hook('codex','regression');
  assert.equal(ctx('show',replacement.id).entry.trustState,'active');
  assert.equal(ctx('quality','--id',replacement.id,'--revision','1').verifiedPassRate,1);
  assert.equal(ctx('pipeline').events.verifiedPassRate,0.5);
  assert.ok(hook('antigravity','confirm',advice).includes(replacement.id));
  assert.equal(hook('claude','old','quantity.test.js'),'{}');

  const batch = {task:'workshop',items:[
    {member:'memory',summary:'讨论前先给出问题清单',source:'读书会约定',boundary:'本组',verify:'下次听取反馈'},
    {member:'knowledge',summary:'每份借阅记录都有独立编号',source:'借阅说明',boundary:'馆内',verify:'核对样例'},
    {member:'experience',summary:'重试前查旧回执',source:'练习记录',boundary:'重复申请',verify:'模拟超时',counterexample:'首次申请没有回执'},
    {member:'notes',subject:'decision',summary:'按日期整理讲义',source:'会议纪要',boundary:'本学期',verify:'检查归档目录'}
  ]};
  assert.equal(run('craft-ctx',['collect'],{input:batch}).count,4);
  const {results: drafts} = run('craft-ctx',['collect','--apply'],{input:batch});
  assert.equal(drafts.length,4);
  assert.equal(ctx('archive','--subject','decision').items.length,0);
  for (const [i,draft] of drafts.entries()) {
    const result = ctx('promote','--id',draft.id,'--expected-revision','1','--confirm-user','--task','workshop','--evidence-id','reviewed');
    assert.equal(result.entry.trustState,i===2?'trial':'active');
    assert.ok(ctx('search',batch.items[i].summary,'--read-only').items.some(x=>x.entry.id===draft.id));
  }
  assert.equal(ctx('archive','--subject','decision').items[0].id,drafts[3].id);
  assert.deepEqual(ctx('pipeline').localMembers,{memory:1,knowledge:1,experience:3,notes:1});
  const lookup = ctx('search', batch.items[1].summary, '--task', 'browse');
  assert.ok(lookup.recallId);
  const read = ctx('use', '--id', drafts[1].id, '--task', 'browse', '--action', 'check');
  assert.equal(read.recallId, lookup.recallId);
  assert.equal(ctx('pipeline').events.linkedSearchUses, 1);
  assert.equal(ctx('pipeline', '--task', 'browse').pending[0].useId, read.useId);
});
