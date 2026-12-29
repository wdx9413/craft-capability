import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { auditSessionContent, auditSessionFile, formatSessionAudit } from "../session-audit.ts";
import { runCraftUsage } from "../cli.ts";

test("craft-usage audit analyzes Codex, Antigravity, and Claude sessions with subagent/cache/hook diagnostics", async () => {
  // 1) Heavy Codex session: 0 subagents, compaction, truncated outputs, 0 hooks -> UNDERUSED + all recommendations
  const codexLines = [
    "{bad json line",
    JSON.stringify({ type: "session_meta", payload: { id: "s1" } }),
    JSON.stringify({ type: "compacted", payload: {} }),
    JSON.stringify({
      type: "event_msg",
      payload: {
        type: "token_count",
        info: {
          last_token_usage: { total_tokens: 232000, input_tokens: 230000, cached_input_tokens: 220000 },
          model_context_window: 258400,
        },
      },
    }),
    JSON.stringify({ type: "event_msg", payload: { type: "token_count", info: { last_token_usage: null, model_context_window: "bad" } } }),
    JSON.stringify({ type: "response_item", payload: { type: "function_call", name: "exec", arguments: "spawn_agent('a')" } }),
    ...Array.from({ length: 12 }, () => JSON.stringify({ type: "response_item", payload: { type: "custom_tool_call", name: "exec", input: "git status" } })),
    ...Array.from({ length: 6 }, () => JSON.stringify({ type: "response_item", payload: { type: "custom_tool_call_output", output: "Warning: truncated output (1200 tokens)" } })),
  ].join("\n");
  const codexRep = auditSessionContent(codexLines);
  assert.equal(codexRep.host, "codex");
  assert.equal(codexRep.compactions, 1);
  assert.equal(codexRep.peakUsagePct, 90);
  assert.equal(codexRep.subagentCalls, 1);
  assert.equal(codexRep.subagentVerdict, "BALANCED");
  assert.equal(codexRep.truncatedOutputs, 6);
  assert.equal(codexRep.hookEvents, 0);
  assert.match(formatSessionAudit(codexRep), /BALANCED/);

  // Codex with 0 subagents -> UNDERUSED
  const codexUnder = auditSessionContent(codexLines.replace("spawn_agent('a')", "git diff"));
  assert.equal(codexUnder.subagentVerdict, "UNDERUSED");
  assert.equal(codexUnder.recommendations.length, 6);
  assert.equal(codexUnder.repeatedCalls, 11);
  assert.match(formatSessionAudit(codexUnder), /without \[craft-slim\]/);
  assert.match(formatSessionAudit(codexUnder), /UNDERUSED/);

  // 2) Antigravity session with overused subagents on tiny task + hook signal + CONTEXT_SUMMARY
  const agyLines = [
    JSON.stringify({ type: "USER_INPUT", content: "<CONTEXT_SUMMARY>" }),
    JSON.stringify({
      type: "PLANNER_RESPONSE",
      input_tokens: 5000,
      cache_read_tokens: 45000,
      output_tokens: 500,
      tool_calls: [
        { name: "invoke_subagent" },
        { name: "invoke_subagent" },
        { name: "invoke_subagent" },
        { name: "invoke_subagent" },
      ],
    }),
    JSON.stringify({ type: "GENERIC", content: "[craft-context]\nhello" }),
  ].join("\n");
  const agyRep = auditSessionContent(agyLines, "agy.jsonl");
  assert.equal(agyRep.host, "antigravity");
  assert.equal(agyRep.subagentCalls, 4);
  assert.equal(agyRep.subagentVerdict, "OVERUSED");
  assert.equal(agyRep.hookEvents, 1);
  assert.equal(agyRep.cacheHitRatePct, 90);
  assert.ok(agyRep.recommendations.some((r) => r.includes("OVERUSED")));

  // 3) Healthy Claude session (balanced, zero recommendations)
  const claudeLines = [
    JSON.stringify({
      message: {
        usage: { input_tokens: 1000, cache_creation_input_tokens: 500, cache_read_input_tokens: 8500, output_tokens: 200 },
        content: [{ type: "tool_use", name: "Agent" }, { type: "text", text: "ok" }],
      },
    }),
    JSON.stringify({ message: { content: "plain" } }),
  ].join("\n");
  const claudeRep = auditSessionContent(claudeLines, "cl.jsonl");
  assert.equal(claudeRep.host, "claude");
  assert.equal(claudeRep.subagentCalls, 1);
  assert.equal(claudeRep.subagentVerdict, "BALANCED");
  assert.equal(claudeRep.recommendations.length, 0);
  assert.match(formatSessionAudit(claudeRep), /healthy session/);

  // 4) Empty / unknown session + CLI integration (`craft-usage audit`)
  const emptyRep = auditSessionContent("");
  assert.equal(emptyRep.host, "unknown");
  assert.equal(emptyRep.cacheHitRatePct, 0);

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "craft-audit-"));
  try {
    const file = path.join(tmp, "sess.jsonl");
    fs.writeFileSync(file, codexLines, "utf8");
    const fileRep = auditSessionFile(file);
    assert.equal(fileRep.host, "codex");

    const cliText = await runCraftUsage(["audit", file]);
    assert.equal(cliText.exitCode, 0);
    assert.match(cliText.output, /SESSION AUDIT \| host=codex/);

    const cliJson = await runCraftUsage(["audit", file, "--json"]);
    assert.equal(cliJson.exitCode, 0);
    assert.equal(JSON.parse(cliJson.output).host, "codex");

    const cliMissing = await runCraftUsage(["audit"]);
    assert.equal(cliMissing.exitCode, 2);
    assert.match(cliMissing.output, /session file not found/);

    const cliNoFile = await runCraftUsage(["audit", path.join(tmp, "nope.jsonl")]);
    assert.equal(cliNoFile.exitCode, 2);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('diagnoses repeated reads and results without storing tool text', () => {
  const content = [{ type: 'tool_use', name: 'Grep', input: { query: 'fixture-private' } },
    { type: 'tool_use', name: 'Read', input: { file_path: 'fixture-private' } },
    { type: 'tool_result', content: 'ERROR: ' + 'x'.repeat(2400) }];
  const sample = JSON.stringify({ message: { content } });
  const audit = auditSessionContent(sample + '\n' + sample);
  assert.equal(audit.repeatedReads, 1);
  assert.equal(audit.repeatedSearches, 1);
  assert.equal(audit.repeatedOutputs, 1);
  assert.equal(audit.failedOutputs, 2);
  assert.equal(audit.repeatedChars, 2407);
  assert.doesNotMatch(JSON.stringify(audit), /fixture-private/);
});

test('audit counts repeated failures and requires explicit unique agent decisions', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'observed-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 }));
  const file = path.join(dir, 'session.jsonl');
  const rows: object[] = [];
  for (const id of ['first', 'second', 'second', 'other', 'third']) {
    rows.push({ payload: { type: 'function_call', call_id: id, name: 'Read', arguments: id === 'other' ? 'different' : 'private' } });
    rows.push({ payload: { type: 'function_call_output', call_id: id, output: 'error: private' } });
    rows.push({ payload: { type: 'function_call_output', call_id: id, output: 'error: private' } });
  }
  rows.push({ message: { content: [
    { type: 'tool_use', name: 'Agent', id: 'agent1', input: {} },
    { type: 'tool_result', tool_use_id: 'agent1', adopted: true },
    { type: 'tool_result', tool_use_id: 'agent1', adopted: true },
    { type: 'tool_use', name: 'Agent', id: 'agent2', input: {} },
    { type: 'tool_result', tool_use_id: 'agent2', is_error: true },
  ] } });
  rows.push({ tool_calls: [{ name: 'Task', id: 'agent3' }, { name: 'Task', id: 'agent4' }] });
  rows.push({ type: 'TOOL_RESULT', tool_call_id: 'agent3', adopted: false });
  rows.push({ type: 'TOOL_RESULT', tool_call_id: 'agent4', adopted: false });
  rows.push({ type: 'TOOL_RESULT', tool_call_id: 'agent4', adopted: true });
  rows.push({ payload: { type: 'function_call', call_id: 'agent5', name: 'spawn_agent', arguments: '{}' } });
  rows.push({ payload: { type: 'function_call_output', call_id: 'agent5', adopted: 'false', output: 'unused' } });
  fs.writeFileSync(file, rows.map((row) => JSON.stringify(row)).join('\n'));
  const report = JSON.parse((await runCraftUsage(['audit', file, '--json'])).output);
  assert.equal(report.repeatedFailures, 1);
  assert.equal(report.unattributedFailures, 5);
  assert.deepEqual(report.subagentResults, { adopted: 1, unused: 1, unknown: 3 });
  assert.doesNotMatch(JSON.stringify(report), /private/);
  assert.match(formatSessionAudit(report), /agents_unknown=3/);
});

test('diagnose flags duplicated delegation and frequent targeted expansions without arguments', () => {
  const call = (name: string, input: string) => JSON.stringify({ payload: { type: 'function_call', name, input } });
  const session = [call('spawn_agent', 'private'), call('spawn_agent', 'private'),
    call('exec_command', 'craft-slim --expand private'), call('Bash', 'node craft-slim.mjs --expand private'),
    call('Bash', 'something-else --expand private')].join('\n');
  const report = auditSessionContent(session);
  assert.equal(report.repeatedDelegations, 1);
  assert.equal(report.expansionRequests, 2);
  assert.match(formatSessionAudit(report), /delegation requests/u);
  assert.match(formatSessionAudit(report), /expansion requests/u);
  assert.doesNotMatch(JSON.stringify(report), /private/u);
});

test('read evidence uses UTF-8 responses, preserves changed content and excludes uncertain measurements', () => {
  const request = (id: string, args = 'private-path') => ({
    payload: { type: 'function_call', name: 'read_file', arguments: args, call_id: id },
  });
  const response = (id: string, value: string) => ({
    payload: { type: 'function_call_output', output: value, call_id: id },
  });
  const audit = (...items: object[]) => auditSessionContent(items.map(item => JSON.stringify(item)).join('\n'));
  const complete = audit(request('a'), response('a', '中'), request('b'), response('b', '中'),
    request('c'), response('c', 'x'), request('d'), response('d', '中'),
    request('e', 'different'), response('e', '中'));
  assert.deepEqual(complete.readEvidence, { requests: 5, measured: 5, bytes: 13, unchangedBytes: 3, rate: 3 / 13 });
  assert.doesNotMatch(JSON.stringify(complete), /private-path|中/u);
  assert.match(formatSessionAudit(complete), /unchanged_bytes=3/u);
  for (const bad of [[request('')], [request('a', '')], [request('a')], [request('a'), request('a')],
    [request('a'), response('a', '')], [request('a'), response('a', 'fatal: failed')],
    [request('a'), response('a', 'output was truncated')],
    [request('a'), response('a', 'x'), response('a', 'x')]]) {
    const partial = audit(...bad);
    assert.equal(partial.readEvidence.rate, null);
    assert.equal(partial.readEvidence.measured, 0);
    assert.match(formatSessionAudit(partial), /rate=unknown/u);
  }
});

test('review separates hosts, times, user intent and evidence without exposing session content', async t => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(),'session-'));
  t.after(()=>fs.rmSync(tmp,{recursive:true,force:true}));
  const timestamp = new Date(Date.now()-1000).toISOString();
  const write = (name:string, rows:unknown[]) => {
    const file=path.join(tmp,name+'.jsonl');
    fs.writeFileSync(file,rows.map(r=>JSON.stringify(r)).join('\n')+'\n{');
    return file;
  };
  const message = (role:string,text:string) => ({type:'response_item',timestamp,
    payload:{type:'message',role,phase:'commentary',content:[{text}]}});
  const c=write('codex',[message('user','为什么这样做 private-fixture'),message('assistant','正在检查'),
    message('user','还没做完吗'),message('user','再增加一个入口'),
    {...message('user','我说的是另一个'),timestamp:'2000-01-01T00:00:00Z'}]);
  const l=write('claude',[{type:'user',message:{content:'我说的是另一个'},timestamp},
    {type:'user',message:{content:[{type:'tool_result',content:'为什么'}]},timestamp}]);
  const a=write('agy',[{type:'USER_INPUT',content:'<USER_REQUEST>在什么分支</USER_REQUEST>',created_at:timestamp},
    {type:'ERROR_MESSAGE',created_at:timestamp}]);
  const agent=write('agent',[{type:'session_meta',payload:{source:{subagent:{}}}},message('user','为什么')]);
  const result=await runCraftUsage(['review','10',c,l,a,c,agent]);
  assert.equal(result.exitCode,0);
  assert.doesNotMatch(result.output,/fixture|为什么|session-/);
  const report=JSON.parse(result.output);
  assert.equal(report.hosts.codex.progress,1);
  assert.equal(report.hosts.codex.users,3);
  assert.equal(report.hosts.codex.explanation,1);
  assert.equal(report.hosts.codex.scopeChange,1);
  assert.equal(report.hosts.claude.correction,1);
  assert.equal(report.hosts.claude.users,1);
  assert.equal(report.hosts.antigravity.errors,1);
  assert.equal(report.hosts.antigravity.boundary,1);
  assert.equal(report.interruptions,null);
  assert.equal(report.excludedAgents,1);
  assert.equal(report.malformed,3);
  for(const args of [['review','0',c],['review','1'],['review','1',tmp]]) assert.equal((await runCraftUsage(args)).exitCode,2);
});

test('review counts mirrored transcripts once and separates child work and missing time',async t=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'review-'));
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  const session=(id:string, name:string)=>{
    const folder=path.join(dir,id,'.system_generated','logs');
    fs.mkdirSync(folder,{recursive:true});
    const file=path.join(folder,name+'.jsonl');
    const created_at=new Date().toISOString();
    const messages=['有必要吗？','好','普通反馈'].map(content=>({type:'USER_INPUT',created_at,content}));
    const reply={type:'PLANNER_RESPONSE',created_at,content:'需要确认吗？'};
    fs.writeFileSync(file,[...messages,reply,reply,{type:'USER_INPUT'},{}].map(r=>JSON.stringify(r)).join('\n'));
    return file;
  };
  const parent=session('abc','transcript');
  const children=path.join(dir,'abc','.system_generated','subagents');
  fs.mkdirSync(children);
  fs.writeFileSync(path.join(children,'def.json'),'{}');
  const data=await runCraftUsage(['review','10',parent,session('abc','transcript_full'),session('def','transcript')]);
  const report=JSON.parse(data.output);
  assert.equal(report.excludedAgents,1);
  assert.equal(report.missingTime,1);
  assert.equal(report.hosts.antigravity.sessions,1);
  assert.equal(report.hosts.antigravity.complexity,1);
  assert.equal(report.hosts.antigravity.answers,2);
  assert.equal(report.hosts.antigravity.repeatedQuestions,1);
});
