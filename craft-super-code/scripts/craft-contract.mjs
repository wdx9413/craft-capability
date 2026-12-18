#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { requireInput, runTool, safePath } from "./lib/tool-cli.mjs";

function signatures(text) {
  const entries = new Map();
  for (const m of text.matchAll(/^\s*export\s+(?:default\s+)?(?:async\s+)?(function|class|interface|type|const)\s+(\w+)\s*(?:\(([^)]*)\))?/gm)) {
    const required = (m[3] ?? "").split(",").filter(p=>p.trim() && !/[?=]|\.\.\./.test(p));
    entries.set(m[2],{kind:m[1],required:required.length});
  }
  return entries;
}
runTool("contract",["base"],["strict","allow-commands"],({root,opts,git,resolveRef})=>{
  if (opts.help) return {text:"craft-contract [--base target] [--strict] [--allow-commands]"};
  const base = git("merge-base",resolveRef(opts.base ?? "HEAD"),"HEAD");
  const files = git("diff","--name-only","--no-renames","-z",base,"--").split("\0").filter(Boolean);
  const warnings = [], checks = [];
  for (const file of files.filter(f=>/\.[cm]?[jt]sx?$/.test(f))) {
    const full = safePath(root,file);
    if (!git("ls-tree",base,"--",file)) continue;
    const old = signatures(git("show",base+":"+file));
    const next = signatures(fs.existsSync(full) ? fs.readFileSync(full,"utf8") : "");
    for (const [name,prev] of old) {
      const item = next.get(name);
      if (!item || item.kind !== prev.kind || item.required > prev.required)
        warnings.push({rule:"breaking_export",file,name,reason:item ? "signature changed" : "removed"});
    }
  }
  for (const name of ["ddl-check","contract-check","docs-drift"]) {
    const args = ["--root",root,"--json"];
    if (name === "ddl-check") args.push("--base",base);
    if (name === "contract-check") {
      const file = safePath(root,".super-code/contract.json");
      if (!fs.existsSync(file)) { checks.push({name,status:"not_applicable"}); continue; }
      if (!opts["allow-commands"] && JSON.parse(fs.readFileSync(file,"utf8")).requires?.some(r=>r.command)) {
        checks.push({name,status:"unverified",reason:"command execution requires --allow-commands"}); continue;
      }
    }
    const tool = path.join(path.dirname(fileURLToPath(import.meta.url)),name+".mjs");
    if (!fs.existsSync(tool)) throw new Error("missing checker: "+name);
    const r = spawnSync(process.execPath,[tool,...args],{cwd:root,encoding:"utf8",timeout:90000});
    const status = r.status===0 ? "pass" : r.status===1 ? "fail" : "unverified";
    checks.push({name,status,detail:(r.stdout || r.stderr || r.error?.message || "").slice(0,2000)});
  }
  const code = checks.some(c=>c.status==="unverified") ? 3 : checks.some(c=>c.status==="fail") || (opts.strict && warnings.length) ? 1 : 0;
  requireInput(!opts.base || opts.base.trim(),"empty base");
  return {code,base,checks,warnings,api:"heuristic only"};
});
