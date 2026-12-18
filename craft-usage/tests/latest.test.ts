import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { runCraftUsage } from "../cli.ts";
import { findLatestSessionFile } from "../latest.ts";

test("latest selects valid event time before mtime and respects host and root",async t=>{
  const dir = fs.mkdtempSync(path.join(os.tmpdir(),"audit-test-"));
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true,maxRetries:3}));
  const sessions=path.join(dir,"sessions");
  fs.mkdirSync(sessions);
  const env={CODEX_HOME:dir,ANTIGRAVITY_DATA_DIR:dir,CLAUDE_CONFIG_DIR:dir};
  assert.equal(findLatestSessionFile("all",env),undefined);
  for(const [name,year] of [["new","2026"],["old","2024"]]) {
    fs.writeFileSync(path.join(sessions,name+".jsonl"),JSON.stringify({type:"session_meta",timestamp:year+"-01-01",payload:{cwd:dir}})+"\n{");
  }
  assert.equal(findLatestSessionFile("all",env,"/other"),undefined);
  const r=await runCraftUsage(["audit","--latest","--root",dir,"--host","codex","--json"],env);
  assert.equal(r.exitCode,0);
  assert.match(JSON.parse(r.output).file,/new.jsonl/);
  assert.equal(JSON.parse(r.output).selectedBy,"event");
  assert.equal((await runCraftUsage(["audit","file","--latest"],env)).exitCode,2);
});
