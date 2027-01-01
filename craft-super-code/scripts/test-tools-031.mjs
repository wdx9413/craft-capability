import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { collectUnifiedDiff } from "./craft-review.mjs";
import { computeTargetFingerprint } from "./lib/diff-fingerprint.mjs";
import { writeTaskState, recordTaskEvidence, evaluateDeliveryEvidence, readTaskEvidence, getTaskDir } from "./lib/task-state.mjs";

function fixture(t) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(),"craft031-"));
  const dataDir = path.join(tmp, ".craft_data");
  const prevData = process.env.CRAFT_DATA_DIR;
  process.env.CRAFT_DATA_DIR = dataDir;
  t.after(()=>{
    if (prevData === undefined) delete process.env.CRAFT_DATA_DIR;
    else process.env.CRAFT_DATA_DIR = prevData;
    fs.rmSync(tmp,{recursive:true,force:true,maxRetries:5});
  });
  const cwd = path.join(tmp,"repo");
  fs.mkdirSync(cwd);
  const write = (file,body)=>fs.writeFileSync(path.join(cwd,file),body);
  const git = (...args)=>execFileSync("git",args,{cwd,encoding:"utf8"}).trim();
  git("init","-q","-b","main");
  git("config","user.name","Fixture");
  git("config","user.email","test-local");
  write("src.ts","export function demo() { return 1; }\n");
  git("add","src.ts");
  git("commit","-qm","base");
  const cli = (tool,args,code=0,input="")=>{
    const r = spawnSync(process.execPath,[path.join(import.meta.dirname,tool+".mjs"),...args,"--json"],{
      cwd,encoding:"utf8",input,env:{PATH:process.env.PATH,HOME:tmp,CRAFT_DATA_DIR:dataDir,CRAFT_TRACE_DIR:path.join(tmp,"trace")}});
    assert.equal(r.status,code,r.stderr+r.stdout);
    return r.stdout ? JSON.parse(r.stdout) : r.stderr;
  };
  return {cwd,git,write,cli};
}

test("git preview, bounded staging, history and same-name worktree protection",t=>{
  const {write,git,cli}=fixture(t);
  const run=(args,code)=>cli("craft-git",args,code);
  const trial=run(["worktree","trial"]);
  assert.ok(!trial.reused);
  const again = run(["worktree","trial"]);
  assert.equal(again.reused, true);
  assert.equal(again.taskId, trial.taskId);
  git('worktree', 'lock', trial.dir);
  assert.match(run(['worktree', 'trial'], 2), /branch occupied/);
  git('worktree', 'unlock', trial.dir);
  fs.mkdirSync(path.join(trial.dir, 'src'));
  fs.writeFileSync(path.join(trial.dir, 'src', 'changed.ts'), 'dirty');
  assert.match(run(['worktree', 'trial'], 2), /dirty or base mismatch/);
  assert.match(run(["history","src.ts:1-1"]).text,/base/);
  write("src.ts","export const demo = 2;\n");
  for(const file of [".env","a.pem","yarn.lock","../outside"]) {
    run(["stage","--files","src.ts,"+file],2);
    assert.equal(git("diff","--cached"),"");
  }
  const {digest,patch}=run(["stage","--files","src.ts","--preview"]);
  assert.match(patch,/demo = 2/);
  write("src.ts","export const demo = 3;\n");
  run(["stage","--files","src.ts","--expected-digest",digest],2);
  assert.equal(git("diff","--cached"),"");
  write("src.ts","export const demo = 2;\n");
  assert.match(run(["stage","--files","src.ts","--expected-digest",digest]).staged,/src.ts/);
  run(["stage","--files","src.ts"],2);
  git("commit","-qm","changed");
  const preview=run(["merge-preview","main","--local","--branch",trial.branch]);
  assert.equal(preview.behavior,"unverified");
  assert.equal(preview.tree,git("rev-parse","HEAD^{tree}"));
  assert.equal(git("status","--porcelain"),"");
});

test("verify, review and coverage are content and task bound",t=>{
  const {cwd,git,write,cli}=fixture(t);
  write("src.ts","export const demo = 2;\n");
  git("add","src.ts");
  write("new.ts","export const n = 1;\n");
  const diff=collectUnifiedDiff(cwd);
  assert.match(diff,/demo = 2/);
  assert.match(diff,/n = 1/);
  const taskId="dev";
  writeTaskState(cwd, { taskId, approved: true, mode: 'auto', thresholds: { lineThreshold: 100, branchThreshold: 100 } });
  const diffHash=computeTargetFingerprint(cwd).digest;
  recordTaskEvidence(cwd,"verify",{ok:true,diffHash},{taskId});
  recordTaskEvidence(cwd,"review",{verdict:"LGTM",diffHash},{taskId});
  assert.equal(evaluateDeliveryEvidence(cwd).blockingCheck.reason,"missing_coverage");
  recordTaskEvidence(cwd,"coverage",{ok:true,diffHash,lines:{total:30000,covered:29999},branches:{total:0,covered:0}},{taskId});
  assert.equal(evaluateDeliveryEvidence(cwd).blockingCheck.reason,"coverage_below_threshold");
  recordTaskEvidence(cwd,"coverage",{ok:true,diffHash,lines:{total:2,covered:2},branches:{total:0,covered:0}},{taskId});
  assert.equal(cli("craft-git",["evidence"]).deliveryStatus,"passed");
  write("new.ts","export const n = 2;\n");
  assert.equal(cli("craft-git",["evidence"],3).checks.verify.reason,"stale_diff_hash");
  writeTaskState(cwd, { taskId: 'another', approved: true, mode: 'auto' });
  assert.equal(evaluateDeliveryEvidence(cwd).blockingCheck.reason,"missing_verify");
  assert.equal(evaluateDeliveryEvidence(cwd,{taskId}).blockingCheck.reason,"stale_diff_hash");
  assert.throws(()=>writeTaskState(cwd,{taskId:".."}));
});

test('task receipts cannot cross a directory switch even for identical task and plan versions', t => {
  const { cwd } = fixture(t);
  const task = { taskId: 'same', planSummary: 'check' };
  const primary = process.env.CRAFT_DATA_DIR;
  const other = primary + '-other';
  process.env.CRAFT_DATA_DIR = other;
  const second = writeTaskState(cwd, task);
  process.env.CRAFT_DATA_DIR = primary;
  const first = writeTaskState(cwd, task);
  assert.equal(first.planHash, second.planHash);
  assert.equal(first.planVersion, second.planVersion);
  recordTaskEvidence(cwd, 'verify', { ok: true }, task);
  const dir = getTaskDir(cwd, task.taskId);
  const receipt = path.join(dir, 'verify-last.json');
  const open = fs.openSync, close = fs.closeSync;
  let reading;
  let replace = () => { process.env.CRAFT_DATA_DIR = other; };
  t.mock.method(fs, 'openSync', (file, ...args) => {
    const fd = open(file, ...args);
    if (file === receipt) reading = fd;
    return fd;
  });
  t.mock.method(fs, 'closeSync', fd => {
    close(fd);
    if (fd === reading) { reading = undefined; replace(); }
  });
  assert.equal(readTaskEvidence(cwd, 'verify', task), null);
  assert.equal(process.env.CRAFT_DATA_DIR, other);
  process.env.CRAFT_DATA_DIR = primary;
  replace = () => {
    fs.renameSync(dir, dir + '-previous');
    fs.cpSync(dir + '-previous', dir, { recursive: true });
  };
  assert.equal(readTaskEvidence(cwd, 'verify', task), null);
});

test('standalone verification history is never proof of an approved plan', t => {
  const { cwd } = fixture(t);
  const task = { taskId: 'local' };
  const get = () => readTaskEvidence(cwd, 'verify', task);
  recordTaskEvidence(cwd, 'verify', { ok: true, exitCode: 0 }, task);
  assert.equal(get().standalone, true);
  assert.equal(readTaskEvidence(cwd, 'review', task), null);
  const dir = getTaskDir(cwd, task.taskId);
  const file = path.join(dir, 'verify-last.json');
  const raw = fs.readFileSync(file, 'utf8');
  fs.copyFileSync(file, path.join(dir, 'review-last.json'));
  assert.equal(readTaskEvidence(cwd, 'review', task), null);
  for (const invalid of [{planVersion:1}, {planHash:'unbound'}]) {
    fs.writeFileSync(file, JSON.stringify({...JSON.parse(raw),...invalid}));
    assert.equal(get(),null);
  }
  fs.writeFileSync(file, raw);
  const first = writeTaskState(cwd, { ...task, approved: true });
  assert.equal(get(), null);
  assert.equal(writeTaskState(cwd, task).approvedSpecDigest, first.approvedSpecDigest);
  recordTaskEvidence(cwd,'verify',{ok:true},task);
  assert.equal(get().ok,true);
  fs.unlinkSync(path.join(dir,'state.json'));
  assert.equal(get(), null);
});

test('task receipts require a single regular file, matching state and a real plan', t => {
  const { cwd } = fixture(t);
  const task = { taskId: 'checked' };
  const get = () => readTaskEvidence(cwd, 'verify', task);
  assert.equal(get(), null);
  const state = writeTaskState(cwd, task);
  assert.equal(get(), null);
  recordTaskEvidence(cwd, 'verify', { ok: true }, task);
  const dir = getTaskDir(cwd, task.taskId);
  const target = path.join(dir, 'verify-last.json');
  const file = path.join(dir, 'state.json');
  assert.equal(get().ok, true);
  for (const source of [file, target]) {
    const alias = source + '.alias';
    fs.linkSync(source, alias);
    assert.throws(get, /Unsafe task file/u);
    fs.unlinkSync(alias);
  }
  fs.writeFileSync(file, JSON.stringify({ ...state, taskId: 'another' }));
  assert.equal(get(), null);
  fs.writeFileSync(file, JSON.stringify({ ...state, planVersion: state.planVersion + 1 }));
  assert.equal(get(), null);
  fs.writeFileSync(file, JSON.stringify({ ...state, planHash: 'stale' }));
  assert.equal(get(), null);
  fs.writeFileSync(file, JSON.stringify(state));
  fs.writeFileSync(target, JSON.stringify({ ...state, taskId: 'another' }));
  assert.equal(get(), null);
  fs.writeFileSync(target, '{private');
  assert.throws(get, { message: 'Invalid task JSON' });
  fs.writeFileSync(target, JSON.stringify({ ...state, planVersion: 0 }));
  fs.writeFileSync(file, JSON.stringify({ ...state, planVersion: 0 }));
  assert.equal(get(), null);
  fs.writeFileSync(file, JSON.stringify({ ...state, planVersion: '1' }));
  assert.equal(get(), null);
  fs.writeFileSync(target, JSON.stringify(task));
  fs.writeFileSync(file, JSON.stringify(task));
  assert.equal(get(), null);
  fs.unlinkSync(file);
  assert.equal(get(), null);
});

test("committed changes cannot hide behind workspace docs",t=>{
  const {cwd,git,write}=fixture(t);
  writeTaskState(cwd, { taskId: 'mixed', baseSha: git('rev-parse', 'HEAD'), approved: true, mode: 'auto' });
  write("src.ts","export const demo = 2;\n");
  git("commit","-qam","untested");
  write("README.md","notes");
  assert.equal(evaluateDeliveryEvidence(cwd).blockingCheck.reason,"target_unknown");
});

test("contract covers committed removals and command authorization",t=>{
  const {cwd,git,write,cli}=fixture(t);
  git("switch","-qc","change");
  write("src.ts","export function replacement(n:number) {return n;}\n");
  git("commit","-qam","change");
  const result=cli("craft-contract",["--base","main","--strict"],1);
  assert.equal(result.warnings[0].name,"demo");
  fs.mkdirSync(path.join(cwd,".super-code"));
  write(".super-code/contract.json",JSON.stringify({schema:"super-code.contract.v1",requires:[{command:"node --version"}]}));
  assert.equal(cli("craft-contract",[],3).checks[1].status,"unverified");
  assert.equal(cli("craft-contract",["--allow-commands"]).checks[1].status,"pass");
});

test("diagnostic grouping, task-local evidence and retries",t=>{
  const {cli}=fixture(t);
  const run=(args,code,input)=>cli("craft-diagnose",args,code,input);
  const {groups}=run(["analyze"],0,"src.ts:1: TS2322 error\nsrc.ts:2: TS2322 error\npanic: failed\n\t src.ts:3\n");
  assert.equal(groups[0].count,2);
  assert.equal(groups[1].locations[0].line,3);
  assert.ok(run(["env"]).node);
  const h=(cmd,extra=[],task="A",code=0)=>run(["hypothesis",cmd,"--task-id",task,...extra],code);
  const {id}=h("add",["--text","check cache"]).hypotheses[0];
  assert.equal(h("list",[],"B").hypotheses.length,0);
  h("confirm",["--id",id],"A",2);
  assert.equal(h("confirm",["--id",id,"--evidence","cache-test"]).hypotheses[0].status,"confirmed");
  assert.equal(h("clear").hypotheses.length,0);
});

test("real plan acceptance preserves authorization and refuses stale evidence",t=>{
  const {write,cli,cwd}=fixture(t);
  const args=["--mode","auto","--task-id","receipt","--files","src.ts,test-number.mjs"];
  write('test-number.mjs', `import test from 'node:test'; import assert from 'node:assert/strict';
import { n } from './src.ts';
test('number', () => assert.equal(n, 1));\n`);
  cli("classify",["--gate","plan",...args]);
  write("src.ts","export const n = 1;\n");
  const accept=["--gate","acceptance","--verify-exit","0",...args];
  assert.equal(cli("classify",accept,1).action,"BLOCKED");
  cli('craft-verify', ['--cmd', 'node --version', '--task-id', 'receipt']);
  assert.equal(cli('classify', accept, 1).blockingReason, 'missing_test_results');
  cli('craft-verify', ['--cmd', 'node --test test-number.mjs', '--mode', 'test', '--anti-gaming', '--task-id', 'receipt']);
  assert.equal(cli('classify', accept, 1).blockingReason, 'missing_coverage');
  const diffHash = computeTargetFingerprint(cwd).digest;
  recordTaskEvidence(cwd, 'coverage', { ok: true, diffHash, lines: { total: 1, covered: 1 }, branches: { total: 0, covered: 0 } }, { taskId: 'receipt' });
  assert.equal(cli('classify', accept, 1).blockingReason, 'missing_acceptance_items');
  // Strict mode enforces missing_review even on 1-line diff
  const strictRes = spawnSync(process.execPath, [path.join(import.meta.dirname, 'classify.mjs'), '--root', cwd, '--json', ...accept], {
    cwd, env: { ...process.env, SC_AUTO_REVIEW: 'always' }, encoding: 'utf8',
  });
  assert.equal(strictRes.status, 1);
  assert.equal(JSON.parse(strictRes.stdout).blockingReason, 'missing_review');
  assert.equal(cli('craft-review', ['--record-verdict', 'LGTM', '--model', 'subagent'], 2).verdict, 'UNVERIFIED');
  assert.equal(cli('classify', accept, 1).blockingReason, 'missing_acceptance_items');
  assert.equal(cli('classify', ['--gate', 'acceptance', '--verify-exit', '3', ...args], 1).action, 'STOP_BREAKER');
  assert.equal(cli('classify', [...accept, '--review-verdict', 'FINDINGS'], 1).action, 'REPAIR');
  write("src.ts","export const n = 2;\n");
  assert.equal(cli("classify",accept,1).action,"BLOCKED");
  assert.equal(evaluateDeliveryEvidence(cwd).taskState.effectiveApproved,true);
});
