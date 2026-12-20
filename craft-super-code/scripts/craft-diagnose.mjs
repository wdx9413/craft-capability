#!/usr/bin/env node
import { runtime } from './lib/runtime.mjs';
import { Sanitizer, enabledBuiltinRules } from "@craft/capability-datasec/rules";
import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { loadCraftConfig } from "craft-common-base/craft-config";
import { getTaskDir, readTaskState } from "./lib/task-state.mjs";
import { runTool, requireInput, safePath } from "./lib/tool-cli.mjs";

const scrub = new Sanitizer(enabledBuiltinRules("phone,email,api_key,password,jwt,private_key"), () => "[REDACTED]");
function analyze(root, text) {
  const events = [];
  let event, pythonFrames = [];
  for (const line of text.split(/\r?\n/)) {
    if (line.includes("Traceback (most recent call last)")) { pythonFrames = []; event = null; }
    const py = line.match(/File "([^"]+)", line (\d+)/);
    if (py) { pythonFrames.unshift([py[1],py[2]]); continue; }
    const error = line.match(/\b(TS\d{3,6}|[\w.]*?(?:Exception|Error|Failure)|panic|FAIL|error|fatal)\b/);
    if (error) {
      const type = error[1].split(".").pop();
      const lang = pythonFrames.length ? "py" : type.startsWith("TS") ? "ts" :
        type === "panic" ? "go" : /Exception|\.java/.test(line) ? "java" : "js";
      event = { type: lang + ":" + type, frames: pythonFrames };
      events.push(event);
      pythonFrames = [];
    }
    const frame = line.match(/([\w./@-]+\.(?:[cm]?[jt]sx?|java|go|py))[:(](\d+)/);
    if (frame && !event) { event = { type: "build:error", frames: [] }; events.push(event); }
    if (frame) event.frames.push([frame[1],frame[2]]);
  }
  const groups = new Map();
  for (const item of events) {
    const frames = [];
    for (const [name,line] of item.frames) {
      const rel = path.relative(root,path.resolve(root,name));
      if (rel.startsWith("..") || rel.includes("node_modules/") || !fs.existsSync(path.join(root,rel))) continue;
      frames.push({ file:rel,line:Number(line) });
    }
    const errorSig = item.type + (frames.length ? ":" + frames[0].file : "");
    const group = groups.get(errorSig) ?? {errorSig,count:0,locations:[],search:["craft-ctx","search","--error",errorSig]};
    group.count++;
    for (const f of frames) {
      if (group.locations.length >= 5 || group.locations.some(l=>l.file===f.file && l.line===f.line)) continue;
      group.locations.push({...f,read:["craft-cb","read",f.file+":"+Math.max(1,f.line-3)+"-"+(f.line+3)]});
    }
    groups.set(errorSig,group);
  }
  return { groups:[...groups.values()].sort((a,b)=>b.count-a.count) };
}

function environment(root) {
  const toggles = {};
  for (const key of ["CRAFT_SLIM","CRAFT_DATASEC_MODE","SC_STOP_GATE","SC_WRITE_GUARD","SC_BASH_GUARD"]) {
    toggles[key] = /^(on|off|silent|block|warn|0|1)$/i.test(process.env[key]) ? process.env[key] : process.env[key] ? "configured" : "default";
  }
  const lsp = {};
  for (const [lang, spec] of Object.entries(loadCraftConfig(root).codebase.lsp ?? {})) {
    lsp[lang] = process.env.PATH.split(path.delimiter).some(dir => {
      try { fs.accessSync(path.resolve(dir,spec.command),fs.constants.X_OK); return true; } catch { return false; }
    });
  }
  const dir = safePath(root,".craft/tmp");
  let tmpBytes = 0;
  if (fs.existsSync(dir)) for (const d of fs.readdirSync(dir,{recursive:true,withFileTypes:true})) {
    if (d.isFile()) tmpBytes += fs.statSync(path.join(d.parentPath,d.name)).size;
  }
  return {node:process.version,code:Number(process.versions.node.split(".")[0])>=23 ? 0 : 3,toggles,lsp,tmpBytes,
    hookTrust:"unknown: verify Codex /hooks and observe a real invocation"};
}

runTool('diagnose', ['log', 'logs', 'pid', 'before-port', 'before-revision', 'port', 'path', 'container', 'timeout-ms', 'before', 'total', 'revision', 'text', 'id', 'evidence', 'error'], [], ({ root, args, opts }) => {
  const [cmd,action] = args;
  if (opts.help) return { text: 'craft-diagnose env | runtime local [--pid PID] | runtime observe [--log FILE] [--revision SHA] [--total N] | runtime environments --before FILE --log FILE | runtime compare --before FILE --log FILE [--before-revision OLD --revision NEW] | runtime replay --before-port A --before-revision OLD --port B --revision NEW | runtime trace [--log FILE] [--evidence METRICS] [--logs LOGS] | runtime http|port --port N [--path /health] | runtime container --container ID | analyze [--log FILE] | hypothesis add|list|confirm|reject|clear --task-id ID' };
  if (cmd === "env") return environment(root);
  if (cmd === 'runtime') return runtime(root, action, opts, scrub);
  const taskId = opts["task-id"] || readTaskState(root).taskId;
  const dir = taskId && safePath(root,getTaskDir(root,taskId));
  if (cmd === "analyze") {
    if (opts.log) return analyze(root,fs.readFileSync(path.resolve(root,opts.log),"utf8"));
    const input = process.stdin.isTTY ? "" : fs.readFileSync(0,"utf8");
    if (input.trim()) return analyze(root,input);
    const logs = dir && fs.existsSync(dir) ? fs.readdirSync(dir).filter(f=>/^verify-.*\.log$/.test(f)).sort() : [];
    requireInput(logs.length,"no task log, supply --log or stdin");
    return analyze(root,fs.readFileSync(safePath(dir,logs.at(-1)),"utf8"));
  }
  requireInput(cmd === "hypothesis" && dir && /^[\w-][\w.-]*$/.test(taskId),"hypothesis requires task");
  const file = safePath(dir,"diagnose-ledger.json");
  fs.mkdirSync(dir,{recursive:true,mode:0o700});
  const lock = file+".lock";
  fs.mkdirSync(lock);
  try {
    const hypotheses = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file,"utf8")).hypotheses : [];
    if (action === "list") return { hypotheses };
    if (action === "add") {
      requireInput(opts.text?.trim(),"--text required");
      hypotheses.push({taskId,id:randomUUID(),text:scrub.text(opts.text),errorSig:scrub.text(opts.error ?? "diagnose"),status:"open"});
    } else if (action === "clear") hypotheses.length = 0;
    else {
      const row = hypotheses.find(h=>h.id===opts.id);
      requireInput(row && ["confirm","reject"].includes(action) && opts.evidence?.trim(),"valid id and evidence required");
      row.status = action==="confirm" ? "confirmed" : "rejected";
      row.evidence = scrub.text(opts.evidence);
    }
    const tmp = file+"."+randomUUID();
    fs.writeFileSync(tmp,JSON.stringify({hypotheses}),{mode:0o600,flag:"wx"});
    fs.renameSync(tmp,file);
    return {hypotheses};
  } finally { fs.rmdirSync(lock); }
});
