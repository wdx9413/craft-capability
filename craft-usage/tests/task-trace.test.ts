import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { recordTrace, type RecordTraceInput } from "craft-common-base/trace";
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
  assert.equal(res.plugins[0].highlights.hook_recall_calls,1);
  assert.equal(res.plugins[0].highlights.hook_recall_sum_ms,2);
  assert.equal(res.plugins[0].highlights.hook_recall_p95_ms,2);
  assert.equal(res.plugins[0].highlights.feedback_closure_rate,'n/a');
  assert.equal(res.plugins[1].calls,null);
  assert.equal(res.attention.length,1);
  assert.match((await runCraftUsage(args)).output,/\n自动召回/);
});

function traceFixture(t: TestContext) {
  const traceDir = fs.mkdtempSync(path.join(os.tmpdir(), 'trace-highlights-'));
  t.after(() => fs.rmSync(traceDir, { recursive: true, force: true }));
  const record = (event: RecordTraceInput) => recordTrace({ repoRoot: traceDir, ...event },
    { traceDir, env: { CRAFT_TRACE: 'on' } });
  return { traceDir, record };
}

test('focus isolates guard and verify timings without copying arbitrary commands or paths', async t => {
  const { runCraftUsage } = await import('../cli.ts');
  const { traceDir, record } = traceFixture(t);
  const plugin = 'craft-super-code';
  for (let durationMs = 20; durationMs > 0; durationMs--)
    record({ plugin, cmd: 'write-guard', outcome: 'ok', durationMs, metrics: { path: 'private-file.ts' } });
  record({ plugin, cmd: 'bash-guard', outcome: 'denied', durationMs: 0 });
  record({ plugin, cmd: 'stop-gate', outcome: 'ok', durationMs: 2 });
  record({ plugin, cmd: 'verify', outcome: 'fail', durationMs: 5000 });
  record({ plugin, cmd: 'hook-recall', outcome: 'ok', durationMs: 1 });
  record({ plugin, cmd: 'verify --file /private-command', outcome: 'ok', durationMs: 3 });
  const { output } = await runCraftUsage(['trace', '--focus', '--json', '--plugin', plugin,
    '--trace-dir', traceDir, '--root', traceDir]);
  const [row] = JSON.parse(output).plugins;
  assert.equal(row.calls, 25);
  assert.equal(row.p95_ms, 20);
  const h = row.highlights;
  assert.deepEqual([h.write_guard_calls, h.write_guard_sum_ms, h.write_guard_p95_ms], [20, 210, 19]);
  assert.deepEqual([h.bash_guard_calls, h.bash_guard_sum_ms, h.bash_guard_p95_ms], [1, 0, 0]);
  assert.deepEqual([h.stop_gate_calls, h.stop_gate_sum_ms, h.stop_gate_p95_ms], [1, 2, 2]);
  assert.deepEqual([h.verify_calls, h.verify_sum_ms, h.verify_p95_ms, h.verify_pass_rate], [1, 5000, 5000, '0%']);
  assert.equal(h.bash_guard_blocks, 1);
  assert.equal(h.hook_recall_calls, undefined);
  assert.equal(h.delivery_sum_ms, undefined);
  assert.equal(h.delivery_p95_ms, undefined);
  assert.doesNotMatch(output + formatTraceHealthReport(buildTraceHealthReport({ traceDir })), /private-command|private-file/);
});

test('delivery reports observed exit codes without reclassifying errors or defaulting missing codes to success', t => {
  const { traceDir, record } = traceFixture(t);
  for (const code of [0, 1, 2, 3, 3, 137, undefined, '3', -1, 1.5, 256, '/private-value']) {
    record({ plugin: 'craft-super-code', cmd: 'delivery', outcome: code === 0 ? 'ok' : 'error',
      durationMs: 4, metrics: code === undefined ? {} : { exit_code: code } });
  }
  const { highlights: h, outcomes } = buildTraceHealthReport({ traceDir }).plugins[0]!;
  assert.deepEqual([h.delivery_calls, h.delivery_sum_ms, h.delivery_p95_ms], [12, 48, 4]);
  assert.deepEqual([h.delivery_exit_0, h.delivery_exit_1, h.delivery_exit_2, h.delivery_exit_3,
    h.delivery_exit_137, h.delivery_exit_unknown], [1, 1, 1, 2, 1, 6]);
  assert.doesNotMatch(JSON.stringify(h), /private-value/);
  assert.deepEqual(outcomes, { ok: 1, error: 11 });
  assert.equal(h.verify_calls, 0);
  assert.equal(h.verify_p95_ms, undefined);
});

test('an open breaker counts as a verify call without a measured duration', t => {
  const { traceDir, record } = traceFixture(t);
  record({ plugin: 'craft-super-code', cmd: 'verify', outcome: 'tripped', durationMs: 0,
    metrics: { breaker_tripped: true } });
  const h = buildTraceHealthReport({ traceDir }).plugins[0]!.highlights;
  assert.deepEqual([h.verify_calls, h.verify_pass_rate, h.breaker_trips, h.verify_measured_calls], [1, '0%', 1, 0]);
  assert.equal(h.verify_sum_ms, undefined);
  assert.equal(h.verify_p95_ms, undefined);

  for (const durationMs of [0, 120]) record({ plugin: 'craft-super-code', cmd: 'verify', outcome: 'tripped',
    durationMs, metrics: { breaker_tripped: true, compression_pct: 40 } });
  const measured = buildTraceHealthReport({ traceDir }).plugins[0]!.highlights;
  assert.deepEqual([measured.verify_calls, measured.verify_measured_calls, measured.verify_sum_ms,
    measured.verify_p95_ms], [3, 2, 120, 120]);
});

test('DataSec separates error plus allow from successful allows and other errors', t => {
  const { traceDir, record } = traceFixture(t);
  for (const [outcome, decision] of [['ok', 'allow'], ['error', 'allow'], ['error', 'unknown'],
    ['skipped', 'allow'], ['ok', 'redacted'], ['denied', 'deny'], ['asked', 'ask']] as const) {
    record({ plugin: 'craft-datasec', cmd: 'PreToolUse', outcome, durationMs: 5, metrics: { decision } });
  }
  const { highlights: h } = buildTraceHealthReport({ traceDir }).plugins[0]!;
  assert.deepEqual([h.allowed, h.errors, h.error_allow], [1, 2, 1]);
  assert.deepEqual([h.denied, h.asked, h.redacted], [1, 1, 1]);
  assert.deepEqual([h.pre_tool_use_calls, h.pre_tool_use_sum_ms, h.pre_tool_use_p95_ms], [7, 35, 5]);
});

test('timing highlights only include commands observed for the matching plugin', t => {
  const { traceDir, record } = traceFixture(t);
  for (const plugin of ['craft-slim', 'craft-codebase'] as const) {
    record({ plugin, cmd: 'slim', outcome: 'ok', durationMs: 8 });
    record({ plugin, cmd: 'impact', outcome: 'ok', durationMs: 6 });
  }
  const [codebase, slim] = buildTraceHealthReport({ traceDir }).plugins;
  assert.equal(codebase!.highlights.impact_p95_ms, 6);
  assert.equal(codebase!.highlights.slim_p95_ms, undefined);
  assert.equal(slim!.highlights.slim_p95_ms, 8);
  assert.equal(slim!.highlights.impact_p95_ms, undefined);
});
