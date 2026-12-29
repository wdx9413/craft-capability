import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { handleContextMonitor } from '../hooks/context-monitor.mjs';
import { discover } from './lib/discovery.mjs';

test('short bilingual routes never include input and do not assume availability', () => {
  for (const phrase of [null, '你好', '优化菜单', 'What is Git?', '日志', '不要修复代码', 'explain refactoring', 'x'.repeat(9000)]) {
    assert.equal(discover(phrase), '');
  }
  const repair = 'Fix failing tests for privateMarker';
  assert.match(discover(repair), /craft-cb/u);
  assert.doesNotMatch(discover(repair), /privateMarker/u);
  assert.match(discover('这个接口之前又报错，帮我排查'), /craft-ctx/u);
  assert.match(discover('排查这段日志'), /craft-slim/u);
  assert.match(discover('review token usage'), /craft-usage/u);
  assert.match(discover('帮我修复这个问题'), /craft-verify/u);
  assert.equal(discover(repair, {}, { SC_DISCOVERY: 'off' }), '');
  assert.match(discover(repair, { impact: { source: 'external' } }), /外部/u);
  assert.match(discover(repair, { impact: { source: 'disabled' } }), /手动/u);
  assert.match(discover(repair, { impact: { source: 'trace' } }), /craft-cb/u);
  assert.match(discover('fix logs', {}, { CRAFT_SHELL_REWRITER: 'other' }), /冲突/u);
  assert.match(discover('fix logs', {}, { CRAFT_SLIM: 'off' }), /手动/u);
  assert.match(discover('fix logs', {}, { CRAFT_DATASEC_BLOCK_SHELL: '1' }), /保护/u);
  const blocked = discover(repair, { protection: { counts: { denials: 1 } } });
  assert.match(blocked, /craft-doctor/u);
  assert.doesNotMatch(blocked, /craft-cb/u);
  assert.match(discover('检查敏感信息是否脱敏'), /保护/u);
  assert.match(discover('fix logs', { protection: { counts: { stopRequests: 1 } } }), /保护/u);
});

test('CLI routes locally, respects current task providers and leaves no prompt copy', (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'discovery-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const input = { session_id: 'session', hook_event_name: 'UserPromptSubmit', prompt: '修复代码 privateMarker' };
  const env = { HOME: home, PATH: process.env.PATH, XDG_STATE_HOME: home };
  const submit = () => {
    const cli = path.resolve(import.meta.dirname, '../hooks/context-monitor.mjs');
    const child = spawnSync(process.execPath, [cli], { cwd: home, env, input: JSON.stringify(input), encoding: 'utf8' });
    assert.equal(child.status, 0, child.stderr);
    assert.doesNotMatch(child.stdout + child.stderr, /privateMarker/u);
    return JSON.parse(child.stdout);
  };
  assert.match(submit().hookSpecificOutput.additionalContext, /craft-cb/u);
  env.CRAFT_TASK_PROVIDERS = JSON.stringify({ impact: false });
  assert.match(submit().hookSpecificOutput.additionalContext, /手动/u);
  env.SC_TASK_ID = 'task';
  env.CRAFT_TASK_PROVIDERS = JSON.stringify({ impact: false });
  assert.match(submit().hookSpecificOutput.additionalContext, /手动/u);
  delete env.SC_TASK_ID;
  const state = { task: { taskId: 'active' } };
  const routed = handleContextMonitor(input, { root: home, env, state });
  assert.match(routed.hookSpecificOutput.additionalContext, /手动/u);
  input.prompt = 'thanks';
  assert.deepEqual(submit(), {});
  assert.deepEqual(fs.readdirSync(home), []);
});

test('managed Antigravity turns deduplicate routine suggestions without suppressing protection',t=>{
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'agy-focus-'));
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  const input={conversationId:'session',hookEventName:'PreInvocation',invocationNum:0,lastUserInput:'分析调用代码'};
  const env={XDG_STATE_HOME:root,CRAFT_TRACE:'off',SC_CONTINUITY:'off'};
  const run=()=>handleContextMonitor(input,{root,env,state:{task:{taskId:'work'}}});
  assert.match(run().injectSteps[0].systemMessage.systemMessage,/craft-cb/);
  assert.deepEqual(run(),{});
  env.CRAFT_DATASEC_BLOCK_SHELL='1';
  for(let i=0;i<2;i++)assert.match(run().injectSteps[0].systemMessage.systemMessage,/保护/);
});
