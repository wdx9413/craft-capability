import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { summarizePressure } from '../pressure.ts';
import { runCraftUsage } from "../cli.ts";
import { reconcileTask } from "../task.ts";

function makeEnv(t: import("node:test").TestContext) {
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-12-25T12:00:00Z") });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "craft-usage-cli-upg-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const sessions = path.join(dir, "sessions");
  fs.mkdirSync(sessions, { recursive: true });
  const env: Record<string, string | undefined> = {
    CODEX_HOME: dir,
    CLAUDE_CONFIG_DIR: path.join(dir, "claude"),
    ANTIGRAVITY_DATA_DIR: path.join(dir, "agy"),
    CRAFT_DATA_DIR: path.join(dir, "data"),
    CRAFT_PRICING_FILE: path.join(dir, "missing.json"),
    CRAFT_TRACE: "off",
  };
  const writeCodex = (rows: { id: string; at: string; usage: Record<string, number>; taskId?: string; model?: string }[]) => {
    const file = path.join(sessions, "rollout.jsonl");
    fs.writeFileSync(file, rows.map((row) => JSON.stringify({
      type: "token_usage_record",
      timestamp: row.at,
      payload: {
        response_id: row.id,
        model: row.model ?? "gpt-5",
        ...(row.taskId ? { task_id: row.taskId } : {}),
        usage: row.usage,
      },
    })).join("\n") + "\n");
    fs.utimesSync(file, new Date(), new Date());
  };
  return { dir, env, writeCodex };
}

test("reconcileTask budget exposes inputOutput and withCacheRead token totals", () => {
  const row = {
    host: "claude" as const, id: "r1", model: "claude-opus-5-5", at: "2026-12-24T10:00:00Z",
    usage: { input_tokens: 60, output_tokens: 40, cache_read_tokens: 500 },
    attribution: { task: "t", stage: "dev", agent: "a" },
  };
  const link = { host: row.host, id: row.id, task: "t", stage: "dev", agent: "a" };
  const res = reconcileTask("t", [row], [link], undefined, undefined, 100);
  assert.equal(res.budget.state, "reached");
  assert.equal(res.budget.advisory, true);
  assert.equal(res.budget.enforced, false);
  assert.equal(res.budget.cache_read_tokens, 500);
  // Open log-based lists report complete coverage only via an explicit ledger;
  // budgetTokens still reflects all logged input/output regardless.
  assert.equal(res.budget.observedInputOutput, null);
  assert.deepEqual(res.budget.budgetTokens, { inputOutput: 100, withCacheRead: 600 });

  // A measured lower bound may already exhaust a limit even when cache writes are unknown.
  const res2 = reconcileTask("t", [{ ...row, usage: { input_tokens: 30, output_tokens: 20, cache_read_tokens: 900 } }], [], undefined, undefined, 100);
  assert.equal(res2.budget.state, "reached");
  assert.equal(res2.budget.normalizedTotal, null);
  assert.equal(res2.budget.observedLowerBound, 950);
  assert.deepEqual(res2.budget.budgetTokens, { inputOutput: 50, withCacheRead: 950 });
});

test("task CLI budget stays advisory by default and exits 1 when --enforce-budget or env requests enforcement", async (t) => {
  const { env, writeCodex } = makeEnv(t);
  writeCodex([
    { id: "r1", at: "2026-12-24T10:00:00Z", taskId: "job", usage: { input_tokens: 80, output_tokens: 30, cached_input_tokens: 50 } },
  ]);

  const advisory = await runCraftUsage(["task", "job"], { ...env, CRAFT_TASK_TOKEN_LIMIT: "100" });
  assert.equal(advisory.exitCode, 0);
  const advJson = JSON.parse(advisory.output);
  assert.equal(advJson.enforced, false);
  assert.equal(advJson.advisory, true);
  assert.equal(advJson.budget.state, "reached");
  assert.equal(advJson.budget.cache_read_tokens, 50);
  assert.equal(advJson.budget.normalizedTotal, 110);
  assert.equal(advJson.metering.uncached_input_tokens.value, 30);
  const summary = JSON.parse((await runCraftUsage(['summary', '--json'], env)).output);
  assert.equal(summary.metering.total_tokens.value, 110);
  assert.equal(summary.by_model[0].metering.total_input_tokens.value, 80);
  assert.equal(summary.estimate_state, 'known');
  assert.equal(summary.estimated_usd_total, 0.00034375);
  assert.equal(advJson.budget.enforced, false);
  assert.deepEqual(advJson.budget.budgetTokens, { inputOutput: 110, withCacheRead: 160 });

  const flagEnforced = await runCraftUsage(["task", "job", "--enforce-budget"], { ...env, CRAFT_TASK_TOKEN_LIMIT: "100" });
  assert.equal(flagEnforced.exitCode, 1);
  const flagged = JSON.parse(flagEnforced.output);
  assert.equal(flagged.enforced, true);
  assert.equal(flagged.budget.enforced, true);
  assert.equal(flagged.budget.advisory, false);

  const envEnforced = await runCraftUsage(["task", "job"], { ...env, CRAFT_TASK_TOKEN_LIMIT: "100", CRAFT_TASK_TOKEN_ENFORCE: "1" });
  assert.equal(envEnforced.exitCode, 1);
  assert.equal(JSON.parse(envEnforced.output).enforced, true);

  // Enforce env values other than "1" do not turn on enforcement.
  const envZero = await runCraftUsage(["task", "job"], { ...env, CRAFT_TASK_TOKEN_LIMIT: "100", CRAFT_TASK_TOKEN_ENFORCE: "0" });
  assert.equal(envZero.exitCode, 0);
  assert.equal(JSON.parse(envZero.output).enforced, false);

  // Within budget + enforce flag => exitCode 0 and enforced: true (enforcement active, not triggered).
  const within = await runCraftUsage(["task", "job", "--enforce-budget"], { ...env, CRAFT_TASK_TOKEN_LIMIT: "500" });
  assert.equal(within.exitCode, 0);
  const withinJson = JSON.parse(within.output);
  assert.equal(withinJson.enforced, true);
  assert.equal(withinJson.advisory, false);
  assert.equal(withinJson.budget.state, "unknown"); // partial list

  // Enforce flag without a limit: disabled, exit 0.
  const noLimit = await runCraftUsage(["task", "job", "--enforce-budget"], env);
  assert.equal(noLimit.exitCode, 0);
  assert.equal(JSON.parse(noLimit.output).budget.state, "disabled");
});

test("enforcement also respects the delivery host counter without substituting partial logs", async (t) => {
  const { dir, env } = makeEnv(t);
  const file = path.join(dir, "links.json");
  fs.writeFileSync(file, "[]");
  const check = (used?: string, limit = "100") => runCraftUsage(["task", "job", "--enforce-budget", "--links", file],
    { ...env, SC_TOKEN_LIMIT: limit, SC_TOKEN_USED: used });
  assert.equal((await check("99")).exitCode, 0);
  const reached = await check("100");
  assert.equal(reached.exitCode, 1);
  const { budget } = JSON.parse(reached.output);
  assert.deepEqual(budget.delivery, { tokenLimit: 100, used: 100, state: "reached" });
  assert.equal(budget.observedInputOutput, null);
  assert.equal(budget.cache_read_tokens, null);
  assert.deepEqual(budget.budgetTokens, { inputOutput: null, withCacheRead: null });
  for (const used of [undefined, " ", "-1", "not-a-count"]) {
    const result = await check(used);
    assert.equal(result.exitCode, 1);
    assert.deepEqual(JSON.parse(result.output).budget.delivery, { tokenLimit: 100, used: null, state: "unknown" });
  }
  assert.equal((await check("1", "0")).exitCode, 2);
  assert.equal((await check("1", "nan")).exitCode, 2);
  assert.equal((await runCraftUsage(["task", "job"], { ...env, SC_TOKEN_LIMIT: "100" })).exitCode, 0);
  assert.equal((await runCraftUsage(["task", "job", "--links"], env)).exitCode, 2);
  assert.equal((await runCraftUsage(["task", "job", "--links", "--enforce-budget"], env)).exitCode, 2);
});

test("period report buckets by local wall clock using getTimezoneOffset() sign (UTC+8 and UTC-5)", async (t) => {
  const { env, writeCodex } = makeEnv(t);
  writeCodex([
    // 2026-12-27T16:30Z is 2026-12-28 00:30 (Monday of NEXT week) in UTC+8.
    { id: "r1", at: "2026-12-27T16:30:00Z", usage: { input_tokens: 10 } },
    // 2026-12-26T05:30Z is 2026-12-26 13:30 in UTC+8, 00:30 in UTC-5.
    { id: "r2", at: "2026-12-26T05:30:00Z", usage: { input_tokens: 20 } },
  ]);
  const prevTz = process.env.TZ;
  t.after(() => {
    if (prevTz === undefined) delete process.env.TZ;
    else process.env.TZ = prevTz;
  });
  process.env.TZ = "Asia/Shanghai";
  const plus8Day = JSON.parse((await runCraftUsage(["report", "--period", "day", "--from", "2026-12-20", "--to", "2026-12-30"], env)).output);
  assert.equal(plus8Day.tz_offset_minutes, -480);
  assert.deepEqual(plus8Day.buckets.map((b: { bucket: string; requests: number }) => [b.bucket, b.requests]), [
    ["2026-12-26", 1],
    ["2026-12-28", 1],
  ]);
  const plus8Week = JSON.parse((await runCraftUsage(["report", "--period", "week", "--from", "2026-12-20", "--to", "2026-12-30"], env)).output);
  assert.deepEqual(plus8Week.buckets.map((b: { bucket: string }) => b.bucket), ["2026-12-21", "2026-12-28"]);

  process.env.TZ = "America/New_York";
  const minus5Day = JSON.parse((await runCraftUsage(["report", "--period", "day", "--from", "2026-12-20", "--to", "2026-12-30"], env)).output);
  assert.equal(minus5Day.tz_offset_minutes, 300);
  assert.deepEqual(minus5Day.buckets.map((b: { bucket: string; requests: number }) => [b.bucket, b.requests]), [
    ["2026-12-26", 1],
    ["2026-12-27", 1],
  ]);
});

test("summary report exposes pricing provenance and note, and custom pricing file is reflected", async (t) => {
  const { dir, env, writeCodex } = makeEnv(t);
  writeCodex([
    { id: "r1", at: "2026-12-24T10:00:00Z", model: "claude-opus-5-5", usage: { input_tokens: 1000, output_tokens: 100 } },
    { id: "r2", at: "2026-12-24T10:05:00Z", model: "gpt-5.1", usage: { input_tokens: 1000, output_tokens: 100 } },
  ]);
  const out = JSON.parse((await runCraftUsage(["summary", "--host", "codex", "--json"], env)).output);
  assert.equal(out.pricing_source.source, "built-in");
  assert.match(out.pricing_note, /reference list-price estimates/i);
  assert.deepEqual(out.unpriced_models, ["gpt-5.1"]);
  assert.match((await runCraftUsage(["summary","--host","codex"],env)).output, /est_usd=.*\(partial\)/);

  const customFile = path.join(dir, "my-pricing.json");
  fs.writeFileSync(customFile, JSON.stringify({ "gpt-5.1": { input: 2, output: 8, effective_from: "2026-12-01" } }));
  const customOut = JSON.parse((await runCraftUsage(["summary", "--host", "codex", "--json"], { ...env, CRAFT_PRICING_FILE: customFile })).output);
  assert.equal(customOut.pricing_source.source, "custom-file");
  assert.equal(customOut.pricing_source.effective_from, "2026-12-01");
  assert.equal(customOut.estimated_usd_total, 0.0088);
  assert.deepEqual(customOut.unpriced_models, []);
});

test("summary keeps an entirely unpriced window distinct from a known zero price", async (t) => {
  const { dir, env, writeCodex } = makeEnv(t);
  writeCodex([{ id: "r1", at: "2026-12-24T11:00:00Z", model: "gpt-5-codex", usage: { input_tokens: 15 } }]);
  const json = JSON.parse((await runCraftUsage(["summary", "--json"], env)).output);
  assert.equal(json.estimated_usd_total, null);
  assert.deepEqual(json.unpriced_models, ["gpt-5-codex"]);
  const html = path.join(dir, "report.html");
  const text = await runCraftUsage(["summary", "--html", html], env);
  assert.match(text.output, /est_usd=unpriced/);
  assert.match(text.output, /in=15 out=n\/a cache_r=n\/a/);
  assert.match(fs.readFileSync(html, "utf8"), /Est USD=unpriced/);
  fs.writeFileSync(env.CRAFT_PRICING_FILE!, JSON.stringify({ "gpt-5-codex": { input: 0, output: 0 } }));
  const free = JSON.parse((await runCraftUsage(["summary", "--json"], env)).output);
  assert.equal(free.estimated_usd_total, 0);
  assert.deepEqual(free.unpriced_models, []);
});

test("otel CLI exports OTLP JSON with filters and validates bounds", async (t) => {
  const { env, writeCodex } = makeEnv(t);
  writeCodex([
    { id: "r1", at: "2026-12-24T10:00:00Z", model: "gpt-5", usage: { input_tokens: 120, output_tokens: 30 } },
    { id: "r2", at: "2026-12-24T11:00:00Z", model: "gpt-5", usage: { input_tokens: 50, output_tokens: 10 } },
  ]);
  const res = await runCraftUsage(["otel", "--from", "2026-12-24T09:00:00Z", "--to", "2026-12-24T10:30:00Z", "--host", "codex", "--json"], env);
  assert.equal(res.exitCode, 0);
  const payload = JSON.parse(res.output);
  const spans = payload.resourceSpans[0].scopeSpans[0].spans;
  assert.equal(spans.length, 1);
  assert.deepEqual(spans[0].attributes.find((a: { key: string }) => a.key === "gen_ai.response.id")?.value, { stringValue: "r1" });

  const recent = await runCraftUsage(["otel", "--latest", "--days", "2"], env);
  assert.equal(recent.exitCode, 0);
  assert.equal(JSON.parse(recent.output).resourceSpans[0].scopeSpans[0].spans.length, 2);
  assert.deepEqual(await runCraftUsage(["otel", "--days", "2"], env), recent);
  const older = await runCraftUsage(["otel", "--latest", "--days", "1"], env);
  assert.deepEqual(JSON.parse(older.output).resourceSpans[0].scopeSpans[0].spans, []);

  assert.equal((await runCraftUsage(["otel", "--from", "not-a-date"], env)).exitCode, 2);
  assert.equal((await runCraftUsage(["otel", "--to", "also-bad"], env)).exitCode, 2);
  assert.equal((await runCraftUsage(["otel", "--from", "2026-12-25T00:00:00Z", "--to", "2026-12-24T00:00:00Z"], env)).exitCode, 2);

  for (const bad of ["1", "2026-02-30", "2026-12-24T10:00:00", ""]) {
    assert.equal((await runCraftUsage(["otel", "--from", bad], env)).exitCode, 2);
  }
  assert.equal((await runCraftUsage(["otel", "--from", "2026-12-24T08:00:00Z", "--to", "2026-12-24T16:00:00+08:00"], env)).exitCode, 2);
});

test("otel --input reads only normalized records and emits prompt content solely on opt-in", async (t) => {
  const { dir, env, writeCodex } = makeEnv(t);
  writeCodex([{ id: "local-only", at: "2026-12-24T11:00:00Z", usage: { input_tokens: 999 } }]);
  const file = path.join(dir, "records.json");
  const record = { host: "claude", id: "a", at: "2025-01-01T00:00:00Z", model: "test",
    usage: { input_tokens: 0, cache_read_tokens: 3, output_tokens: null }, prompt: "private prompt", completion: "private answer" };
  const rows = [record, { ...record, at: "2025-01-02T00:00:00Z" },
    { host: "codex", id: "a", at: "2026-12-24T12:00:00Z", model: "other", usage: { output_tokens: 10 } }];
  fs.writeFileSync(file, JSON.stringify(rows));
  const read = async (...flags: string[]) => {
    const result = await runCraftUsage(["otel", "--input", file, ...flags], env);
    assert.equal(result.exitCode, 0, result.output);
    assert.doesNotMatch(result.output, /local-only|private answer/);
    return JSON.parse(result.output).resourceSpans[0].scopeSpans[0].spans;
  };
  const spans = await read();
  assert.equal(spans.length, 2);
  assert.doesNotMatch(JSON.stringify(spans), /private prompt|gen_ai.input.messages/);
  assert.equal(spans[0].startTimeUnixNano, "1735689600000000000");
  assert.doesNotMatch(JSON.stringify(spans[0]), /gen_ai.usage.output_tokens/);
  assert.equal(spans[0].attributes.some((a: { key: string }) => a.key === "gen_ai.usage.input_tokens"), false);
  assert.deepEqual(spans[0].attributes.find((a: { key: string }) => a.key === "craft.usage.raw.input_tokens").value, { intValue: "0" });
  assert.deepEqual(spans[0].attributes.find((a: { key: string }) => a.key === "gen_ai.usage.cache_read.input_tokens").value, { intValue: "3" });
  assert.deepEqual(await read("--days", "1"), [spans[1]]);
  assert.deepEqual(await read("--host", "claude"), [spans[0]]);
  assert.deepEqual(await read("--from", "2025-01-01T08:00:00+08:00", "--to", "2026-12-24T12:00:00Z"), [spans[0]]);
  fs.writeFileSync(file, JSON.stringify({ records: rows }));
  const included = await read("--include-prompt");
  const attr = included[0].attributes.find((a: { key: string }) => a.key === "gen_ai.input.messages");
  assert.deepEqual(JSON.parse(attr.value.stringValue), [{ role: "user", parts: [{ type: "text", content: "private prompt" }] }]);
  assert.deepEqual(included[1], spans[1]);
});

test("otel rejects invalid input and conflicting sources without leaking contents or falling back", async (t) => {
  const { dir, env } = makeEnv(t);
  const file = path.join(dir, "records.json");
  const reject = async (...flags: string[]) => {
    const res = await runCraftUsage(["otel", ...flags], env);
    assert.equal(res.exitCode, 2);
    assert.doesNotMatch(res.output, /sensitive/);
  };
  await reject("--host");
  await reject("--input");
  await reject("--input", "--latest");
  await reject("--input", file);
  await reject("--input", dir);
  const good = { host: "antigravity", model: "m", at: "2026-12-24T00:00:00Z", id: "sensitive", usage: { input_tokens: 1 } };
  for (const invalid of ["{sensitive", "null", "{}", "[null]", JSON.stringify([good, { ...good, model: "other" }]),
    JSON.stringify([good, { ...good, usage: { input_tokens: 2 } }])]) {
    fs.writeFileSync(file, invalid);
    await reject("--input", file);
  }
  for (const bad of [{ host: "other" }, { id: " " }, { model: null }, { at: 100 }, { at: "bad" }, { usage: [] }, { usage: null },
    { usage: { output_tokens: -1 } }, { usage: { reasoning_tokens: 0.5 } }, { usage: { input_tokens: "4" } }, { prompt: {} }]) {
    fs.writeFileSync(file, JSON.stringify([{ ...good, ...bad }]));
    await reject("--input", file);
  }
  fs.writeFileSync(file, "[]");
  await reject("--input", file, "--latest");
  await reject("--latest", "--input", file);
  await reject("--input", file, "--input", file);
  await reject("--input", file, "trace");
  await reject("--latest", "--include-prompt");
  assert.match((await runCraftUsage(["otel", "--help"], env)).output, /--input.*--latest.*--include-prompt/);
});

test('missing session and missing input are separate from measured zero', () => {
  const row = {host:'codex' as const, id:'a', at:'2026-12-23T00:00:00Z', model:'unknown', usage:{}};
  const data = summarizePressure([row,{...row, id:'b', sessionKey:'s'},{...row,id:'c',sessionKey:'t'},
    {...row,id:'d',sessionKey:'u',usage:{input_tokens:0}}]);
  assert.equal(data.sessions.length,3);
  assert.equal(data.sessions[0].input,0);
  assert.equal(data.sessions[1].input,null);
  assert.equal(data.measuredInputs,1);
});

test('separate files without response or turn IDs do not collapse into one request', async t => {
  const {dir,env} = makeEnv(t);
  for (const input of [10,20]) {
    const event = {type:'event_msg',timestamp:'2026-12-24T10:00:00Z',payload:{type:'token_count',
      info:{last_token_usage:{input_tokens:input,output_tokens:1}}}};
    fs.writeFileSync(path.join(dir,'sessions',input+'.jsonl'),JSON.stringify(event));
  }
  const data = JSON.parse((await runCraftUsage(['summary','--json'],env)).output);
  assert.equal(data.metering.total_input_tokens.value,30);
  assert.equal(data.pressure.sessions.length,2);
  assert.equal(data.pressure.measuredTurnRequests,0);
});

test('summary separates planner cache, keeps Gemini inclusive and ranks private sessions', async t => {
  const {dir,env} = makeEnv(t);
  const at = '2026-12-24T10:00:00Z';
  const logs = path.join(dir,'agy/brain/private-session/.system_generated/logs');
  fs.mkdirSync(logs,{recursive:true});
  const rows = [
    {type:'PLANNER_RESPONSE', created_at:at, step_index:1, input_tokens:4, cache_read_tokens:90, output_tokens:3},
    {type:'CHECKPOINT', created_at:at, step_index:3, input_tokens:1, cache_read_tokens:10, output_tokens:0},
    {type:'PLANNER_RESPONSE', created_at:at, step_index:2, usageMetadata:{promptTokenCount:100,cachedContentTokenCount:80,candidatesTokenCount:5}},
  ];
  fs.writeFileSync(path.join(logs,'transcript.jsonl'),rows.map(r=>JSON.stringify(r)).join('\n'));
  const file = path.join(dir,'sessions/demo.jsonl');
  fs.writeFileSync(file, Array.from({length:51},(_,i)=>JSON.stringify({type:'token_usage_record',timestamp:at,
    payload:{response_id:String(i%50),turn_id:'private-turn',session_id:'private-session',usage:{input_tokens:150000,cached_input_tokens:140000,output_tokens:5}}})).join('\n'));
  const result = await runCraftUsage(['summary','--json'],env);
  const data = JSON.parse(result.output);
  assert.equal(data.metering.total_input_tokens.observed,7500205);
  assert.equal(data.metering.total_input_tokens.state,'partial');
  assert.equal(data.metering.uncached_input_tokens.value,500025);
  assert.equal(data.pressure.sessions[0].requests,50);
  assert.equal(data.pressure.largeInputs,50);
  assert.equal(data.pressure.longTurns,1);
  assert.equal(data.pressure.longTurnRequests,50);
  assert.doesNotMatch(result.output,/private-session|private-turn/);
});

test('native archive inclusion counts the same response once across active and archived copies',async t=>{
  const {dir,env,writeCodex}=makeEnv(t);
  const archive=path.join(dir,'archived_sessions');
  fs.mkdirSync(archive);
  const row={id:'one',at:'2026-12-25T10:00:00Z',usage:{input_tokens:123,output_tokens:21}};
  writeCodex([row,{...row,id:'two'}]);
  fs.copyFileSync(path.join(dir,'sessions/rollout.jsonl'),path.join(archive,'archived.jsonl'));
  writeCodex([row]);
  const res=await runCraftUsage(['summary','--host','codex','--json'],env);
  assert.equal(JSON.parse(res.output).pressure.hosts.codex.requests,2);
});

test('summary reuses the same daily totals as the full report including overlapping plugin requests', async t => {
  const { buildUsageReport, totalTokens } = await import('../report.ts');
  const { readHostLogs, resolveHostLogRoots } = await import('../transcripts.ts');
  const { dir, env, writeCodex } = makeEnv(t);
  const at = '2026-12-24T10:00:00Z';
  writeCodex([{ id:'one', at, usage:{input_tokens:10,output_tokens:2} }]);
  const root = path.join(dir, 'claude/projects');
  fs.mkdirSync(root, { recursive: true });
  const row = { type:'assistant', timestamp:at, requestRef:'test', attributionPlugin:'craft-context', message:{ model:'demo',
    usage:{ input_tokens:12, output_tokens:3 }, content:[{ type:'tool_use', name:'Bash', id:'a',
      input:{command:'node bin/craft-cb.mjs outline a.ts && node bin/craft-verify.mjs'} }] } };
  fs.writeFileSync(path.join(root,'test.jsonl'), [row,row].map(x=>JSON.stringify(x)).join('\n'));
  const logs = await readHostLogs(resolveHostLogRoots(env));
  const report = buildUsageReport({logs,tzOffsetMinutes:new Date().getTimezoneOffset()});
  const quick = JSON.parse((await runCraftUsage(['summary','--json'],env)).output).claude_codex;
  assert.deepEqual(quick.total, totalTokens(report.overview.daily));
  assert.equal(quick.total.input_tokens, 22);
  for (const key of ['craft_context','craft_codebase','craft_super_code'] as const) {
    assert.deepEqual(quick[key],totalTokens(report[key].daily.by_model));
    assert.equal(quick[key].input_tokens,12);
  }
  fs.linkSync(path.join(root,'test.jsonl'), path.join(dir,'mirror'));
  const alias = JSON.parse((await runCraftUsage(['summary','--json','--host','claude'],env)).output);
  assert.deepEqual(alias.sources.claude,{state:'partial',requests:null,unreadable:1});
});

test('summary reports blocked roots without a sensitive error message or directory', async t=>{
  const {env} = makeEnv(t);
  const original = fs.promises.readdir;
  const {syncBuiltinESMExports} = await import('node:module');
  const mock = t.mock.method(fs.promises,'readdir',async()=>{ throw new Error('EACCES private-location'); });
  syncBuiltinESMExports();
  try {
    const json = await runCraftUsage(['summary','--host','claude','--json'],env);
    assert.equal(JSON.parse(json.output).permission_denied,true);
    assert.doesNotMatch(json.output,/private-location|craft-usage-cli-upg-/);
    const text = await runCraftUsage(['summary','--host','claude'],env);
    assert.match(text.output,/blocked by sandbox/);
    assert.doesNotMatch(text.output,/private-location|craft-usage-cli-upg-/);
  } finally {
    mock.mock.restore();
    syncBuiltinESMExports();
    assert.equal(fs.promises.readdir,original);
  }
});

test('summary distinguishes an unavailable host, an empty readable root and partial observations without paths',async t=>{
  const {dir,env,writeCodex}=makeEnv(t);
  fs.mkdirSync(path.join(dir,'agy/brain'),{recursive:true});
  writeCodex([{id:'one',at:'2026-12-24T10:00:00Z',usage:{input_tokens:0,output_tokens:0,cached_input_tokens:0}}]);
  fs.writeFileSync(path.join(dir,'sessions/private-session.jsonl.zst'),'unavailable');
  const output=(await runCraftUsage(['summary','--json'],env)).output;
  const {sources,metering}=JSON.parse(output);
  assert.deepEqual(sources.claude,{state:'unavailable',requests:null,unreadable:1});
  assert.deepEqual(sources.antigravity,{state:'no_samples',requests:null,unreadable:0});
  assert.deepEqual(sources.codex,{state:'partial',requests:1,unreadable:1});
  assert.equal(metering.total_tokens.value,0);
  assert.doesNotMatch(output,/private-session|craft-usage-cli-upg-/u);
  const text=(await runCraftUsage(['summary'],env)).output;
  assert.match(text,/claude: unavailable/);assert.match(text,/antigravity: no_samples/);
  assert.doesNotMatch(text,/antigravity\s+\| responses=0/);
  fs.mkdirSync(path.join(dir,'agy/brain/one/.system_generated/logs/transcript.jsonl'),{recursive:true});
  const single=await runCraftUsage(['summary','--host','antigravity','--json'],env);
  assert.deepEqual(JSON.parse(single.output).sources,{antigravity:{state:'partial',requests:null,unreadable:1}});
});

test('Claude pressure distinguishes primary and child logs after de-duplication, leaving conflicting sources unassigned',async t=>{
  const {dir,env}=makeEnv(t);
  const top=path.join(dir,'claude/projects/private-root'),child=path.join(top,'one/subagents');
  fs.mkdirSync(child,{recursive:true});
  const at='2026-12-24T10:00:00Z';
  const block=(id:string,input:number,read:number)=>JSON.stringify({type:'assistant',timestamp:at,requestRef:id,
    message:{model:'sample',usage:{input_tokens:input,cache_read_input_tokens:read,cache_creation_input_tokens:0,output_tokens:2}}});
  const shared=block('shared',1,0);
  fs.writeFileSync(path.join(top,'one.jsonl'),[block('first',3,10),shared].join('\n'));
  fs.writeFileSync(path.join(child,'agent-private.jsonl'),[block('nested',4,175000),block('nested',4,175000),shared].join('\n'));
  const report=await runCraftUsage(['summary','--json','--host','claude'],env);
  const {pressure,sources}=JSON.parse(report.output);
  assert.deepEqual(sources.claude,{state:'observed',requests:3,unreadable:0});
  assert.equal(pressure.hosts.claude.requests,3);
  const {main,subagent,unknown}=pressure.hosts.claude.byRole;
  assert.deepEqual(main,{requests:1,measuredInputs:1,largeInputs:0,uncached:3,output:2});
  assert.deepEqual(subagent,{requests:1,measuredInputs:1,largeInputs:1,uncached:4,output:2});
  assert.deepEqual(unknown,{requests:1,measuredInputs:1,largeInputs:0,uncached:1,output:2});
  const partial = summarizePressure([{id:'test',model:'sample',at,host:'claude',logRole:'main',usage:{input_tokens:150000}}]);
  assert.deepEqual(partial.hosts.claude.byRole?.main,{requests:1,measuredInputs:0,largeInputs:0,uncached:150000,output:null});
  assert.doesNotMatch(report.output,/agent-private|private-root|shared/);
  const text=(await runCraftUsage(['summary','--host','claude'],env)).output;
  assert.match(text,/subagent.*uncached=4/);
  assert.doesNotMatch(text,/antigravity\s+\|/);
});

test('incomplete separate counters can establish a large input lower bound only',()=>{
  const pressure=summarizePressure([{id:'1',model:'agy',at:'',host:'antigravity',inputKind:'separate',
    usage:{input_tokens:30000,cache_read_tokens:140000}}]);
  assert.equal(pressure.incompleteInputs,1);
  assert.equal(pressure.incompleteLargeInputs,1);
  assert.equal(pressure.measuredInputs,0);
  assert.equal(pressure.largeInputs,0);
});

test('fallback token_count has stable identity after moving a transcript into archives',async t=>{
  const {dir,env}=makeEnv(t);
  fs.mkdirSync(path.join(dir,'archived_sessions'));
  const count=JSON.stringify({type:'event_msg',timestamp:'2026-12-25T10:00:00Z',
    payload:{type:'token_count',turn_id:'turn',info:{last_token_usage:{input_tokens:400,output_tokens:2}}}});
  for (const prefix of ['',JSON.stringify({type:'session_meta',payload:{id:'native'}})+'\n']){
    for (const folder of ['sessions','archived_sessions'])
      fs.writeFileSync(path.join(dir,folder,'log.jsonl'),prefix+count);
    const res=await runCraftUsage(['summary','--host','codex','--json'],env);
    assert.equal(JSON.parse(res.output).pressure.hosts.codex.requests,1);
  }
});
