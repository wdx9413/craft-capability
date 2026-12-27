#!/usr/bin/env node
import {register,registry,canon,sameWorktree} from "./lib/continuity.mjs";
import {resolveBranchDecision} from "./lib/git-topology.mjs";
import path from "node:path";
import fs from "node:fs";
import { createHash } from "node:crypto";
import { execFileSync, spawnSync } from "node:child_process";
import { evaluateDeliveryEvidence } from "./lib/task-state.mjs";
import { requireInput, runTool, safePath } from "./lib/tool-cli.mjs";

runTool("git", ["base","branch","type","files","limit","out","scope","expected-digest"], ["preview","allow-lockfile","local"], ({root,git,resolveRef,args,opts}) => {
  const [cmd, target] = args;
  const usage = "craft-git worktree <slug> | stage --files a,b (--preview or --expected-digest HASH) | merge-preview <target> | evidence | history <file[:start-end]>";
  if (opts.help) return { text: usage };
  requireInput(canon(git("rev-parse","--show-toplevel")) === canon(root), "run at repository root");
  if (cmd === "worktree") {
    const type = opts.type ?? "feat";
    requireInput(["feat","fix"].includes(type) && target && /^[a-z0-9][a-z0-9-]*$/i.test(target), "invalid type or slug");
    const matches=registry(root).filter(t=>!t.archivedAt && t.topic===target && t.branch.startsWith(type+"/csc-"));
    requireInput(matches.length<=1,"ambiguous topic; use craft-worktree resume");
    const plan=matches[0]??resolveBranchDecision(root,{demandType:type==="feat"?"feature":"bugfix",topic:target});
    requireInput(plan.branch && plan.worktreePath && plan.action!=="choose","ambiguous worktree");
    const branch = plan.branch;
    const dir = plan.worktreePath;
    const existing = git("worktree","list","--porcelain","-z").split("\0\0").find(r => r.split("\0").includes("branch refs/heads/" + branch));
    const base = resolveRef(opts.base ?? "HEAD");
    if (existing) {
      const listed = existing.split("\0")[0].slice("worktree ".length);
      requireInput(!existing.includes("\0locked") && sameWorktree(listed, dir), "branch occupied");
      requireInput(!git("-C",dir,"status","--porcelain") && git("merge-base",base,branch) === base, "worktree dirty or base mismatch");
    } else git("worktree","add","-b",branch,dir,base);
    const task=register(root,{branch,worktreePath:dir,topic:target,owner:process.env.SC_SESSION_ID});
    return { branch, dir, base, taskId:task.taskId, reused: Boolean(existing) };
  }
  if (cmd === "stage") {
    requireInput(opts.files && !git("diff","--cached","--name-only"), "explicit files and empty index diff required");
    const files = [...new Set(opts.files.split(","))];
    for (const file of files) {
      const full = safePath(root, file);
      requireInput(path.relative(root,full).split(path.sep).join('/') === file && !/[\r\n]/.test(file), "non-canonical path");
      requireInput(!/(^|\/)\.env|\.(pem|key|p12|pfx)$|(^|\/)id_(rsa|ed25519)/i.test(file), "sensitive path");
      requireInput(opts["allow-lockfile"] || !/(?:lock\.(?:json|yaml)|\.lock|go\.sum)$/i.test(file), "lockfile requires authorization");
      const stat = fs.statSync(full, {throwIfNoEntry:false});
      requireInput(!stat || (stat.isFile() && stat.size <= 2*1024*1024), "directory or oversized file");
      const changes = git("--literal-pathspecs","diff","--unified=0","--",file);
      requireInput(!changes.includes("\nBinary files") && (changes.match(/^@@ /gm) ?? []).length <= 1, "review mixed hunks first");
    }
    const index = path.resolve(root, git("rev-parse","--git-path","index"));
    const lock = index + ".lock";
    const candidate = (...args) => execFileSync("git",args,{
      cwd:root, encoding:"utf8", timeout:30000, maxBuffer:16*1024*1024,
      env:{...process.env,GIT_INDEX_FILE:lock},
    });
    fs.copyFileSync(index,lock,fs.constants.COPYFILE_EXCL);
    let installed = false;
    try {
      const head = resolveRef("HEAD");
      requireInput(!candidate("diff","--cached","--name-only",head), "index changed");
      candidate("--literal-pathspecs","add","--",...files);
      const selected = candidate("diff","--cached","--no-renames","--name-only","-z",head).split("\0").filter(Boolean);
      requireInput(selected.length === files.length && files.every(file => selected.includes(file)), "unexpected staged paths");
      const patch = candidate("diff","--cached","--no-ext-diff","--no-textconv","--full-index","--binary",head);
      const digest = createHash("sha256").update(head).update(patch).digest("hex");
      if (opts.preview) return {files,digest,patch};
      requireInput(opts["expected-digest"] === digest, "review stage --preview and supply matching --expected-digest");
      const staged = candidate("diff","--cached","--stat",head).trimEnd();
      requireInput(resolveRef("HEAD") === head, "HEAD changed");
      fs.renameSync(lock,index);
      installed = true;
      return {files,digest,staged};
    } finally {
      if (!installed) fs.unlinkSync(lock);
    }
  }
  if (cmd === "merge-preview") {
    requireInput(target && !target.startsWith("-"), "target required");
    git("check-ref-format","refs/heads/"+target);
    const head = resolveRef(opts.branch ?? "HEAD");
    if (!opts.local) git("fetch","--no-tags","origin","refs/heads/"+target);
    const base = resolveRef(opts.local ? target : "FETCH_HEAD");
    const r = spawnSync("git",["merge-tree","--write-tree","--name-only",base,head],{cwd:root,encoding:"utf8",timeout:30000});
    if (![0,1].includes(r.status)) throw new Error(r.stderr || "merge preview failed");
    const [tree,...details] = r.stdout.trim().split("\n");
    return { code:r.status, base, head, tree, local:Boolean(opts.local), conflicts:details.filter(Boolean),
      behavior:"unverified", push:"NEEDS_USER_PUSH_CONFIRMATION" };
  }
  if (cmd === "history") {
    const match = target?.match(/^(.+?)(?::(\d+)-(\d+))?$/);
    const limit = Number(opts.limit ?? 5);
    requireInput(match && Number.isSafeInteger(limit) && limit > 0 && limit <= 100, "file and limit 1..100 required");
    safePath(root,match[1]);
    const spec = match[2] ? ["-L",match[2]+","+match[3]+":"+match[1]] : ["--",match[1]];
    return { text:git("--literal-pathspecs","log","--no-patch","--oneline","-n",String(limit),...spec) };
  }
  requireInput(cmd === "evidence",usage);
  const report = evaluateDeliveryEvidence(root,{taskId:opts["task-id"],scope:opts.scope,baseRef:opts.base});
  const {deliveryStatus,taskId,checks,fingerprint:fp} = report;
  const summary = Object.fromEntries(Object.entries(checks).map(([k,v])=>[k,{status:v.status,reason:v.reason}]));
  const text = ["## Delivery "+(taskId ? deliveryStatus : "unbound"), "Task "+(taskId ?? "unbound"), fp.headSha, fp.digest,
    ...Object.entries(summary).map(([k,v])=>"- "+k+" "+v.status+" ("+v.reason+")"),git("diff","--stat",fp.baseSha || "HEAD")].join("\n");
  const result = { code:report.ok && taskId ? 0 : 3, taskId, deliveryStatus:taskId ? deliveryStatus : "unbound", checks:summary, digest:fp.digest, text };
  if (opts.out) fs.writeFileSync(safePath(root,opts.out),opts.json ? JSON.stringify(result) : text,{flag:"wx",mode:0o600});
  return result;
});
