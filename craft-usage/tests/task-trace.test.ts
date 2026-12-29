import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { recordTrace } from "craft-common-base/trace";
import { buildTraceHealthReport, formatTraceHealthReport } from "../trace-report.ts";

test("Slim traces round-trip and split tasks across same-name repositories", async t => {
  const traceDir = fs.mkdtempSync(path.join(os.tmpdir(), "task-trace-"));
  t.after(() => fs.rmSync(traceDir, {recursive:true,force:true}));
  const modulePath = "../../craft-slim/slim.mjs";
  const {compressOutput} = await import(modulePath);
  const activeEnv = { ...process.env, CRAFT_TRACE: "on" };
  for (const repo of ["a","a","b"]) {
    compressOutput("line\n".repeat(300), {traceDir, root:path.join(traceDir,repo,"demo"),
      saveRaw:false,env:{...activeEnv, SC_TASK_ID:"private-id"}});
  }
  const report = buildTraceHealthReport({traceDir,plugin:"craft-slim"});
  assert.deepEqual(report.tasks.map(row => row.calls),[2,1]);
  assert.ok(report.tasks[0]!.net_saved_chars! > 0);
  assert.match(formatTraceHealthReport(report),/cost_usd=unknown/);
  assert.ok(!JSON.stringify(report).includes("private-id"));
  recordTrace({plugin:"craft-context",cmd:"use",durationMs:2,outcome:"ok",
    metrics:{task_hash:"a".repeat(24),cost_usd:0.02,retries:0,measured_tokens:153}}, {traceDir, env: activeEnv});
  const task = buildTraceHealthReport({traceDir,plugin:"craft-context"}).tasks[0]!;
  assert.equal(task.measured_tokens,153);
  assert.equal(task.cost_usd,0.02);
  assert.equal(task.estimated_saved_tokens,null);
});

test('task net savings include repeated compression and charge for expansion', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'charge-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const modulePath = '../../craft-slim/slim.mjs';
  const { compressOutput } = await import(modulePath);
  const raw = 'long text\n'.repeat(1000);
  const options = { root, traceDir: root, env: { ...process.env, CRAFT_TRACE: 'on', SC_TASK_ID: 'read' }, command: ['example'] };
  const first = compressOutput(raw, options);
  const next = compressOutput(raw, options);
  assert.match(next.text, /identical/);
  const task = () => buildTraceHealthReport({ traceDir: root, plugin: 'craft-slim' }).tasks[0]!;
  const expand = (metrics: Record<string, number>) => recordTrace({ plugin: 'craft-slim', cmd: 'expand',
    outcome: 'ok', durationMs: 1, metrics: { task_hash: task().task_hash, ...metrics } }, { traceDir: root, env: options.env });
  expand({ expanded_chars: 500 });
  assert.equal(task().net_saved_chars, raw.length * 2 - first.text.length - next.text.length - 500);
  assert.equal(task().optimization, undefined);
  expand({});
  assert.equal(task().optimization?.expandedChars, null);
  assert.equal(task().optimization?.strategy, 'retain_more_context');
  assert.equal(task().net_saved_chars, null);
});

test('focus separates hosts and repository names, reports missing plugins and unlinked events honestly',async t=>{
  const {runCraftUsage}=await import('../cli.ts');
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'trace-focus-'));
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  const root=path.join(dir,'demo');
  for (const [repoRoot,host] of [[root,'codex'],[root,'claude'],[dir,'codex']] as const)
    recordTrace({plugin:'craft-context',cmd:'hook-recall',outcome:'skipped',durationMs:2,host,repoRoot,
      metrics:{hit_count:0,displayed_count:0,recall_stage:'needs_review',task_bound:false}},
      {traceDir:dir,env:{CRAFT_TRACE:'on'}});
  const args=['trace','--focus','--trace-dir',dir,'--root',root,'--host','codex'];
  const res=JSON.parse((await runCraftUsage([...args,'--json'])).output);
  assert.equal(res.observedEvents,1);
  assert.equal(res.plugins.length,6);
  assert.equal(res.plugins[0].highlights.miss_needs_review,1);
  assert.equal(res.plugins[0].highlights.feedback_closure_rate,'n/a');
  assert.equal(res.plugins[1].calls,null);
  assert.equal(res.attention.length,1);
  assert.match((await runCraftUsage(args)).output,/\n自动召回/);
});
