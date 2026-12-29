#!/usr/bin/env node
/**
 * craft-worktree — Git topology, demand-type workflow routing, cross-session
 * worktree discovery/cleanup, and Core+Overlay domain standards inspection CLI.
 *
 * Usage:
 *   craft-worktree status   [--root DIR] [--json]
 *   craft-worktree topology [--root DIR] [--json]
 *   craft-worktree resolve  [--root DIR] [--type feature|bugfix|hotfix|refactor|docs] [--topic TEXT] [--branch NAME] [--json]
 *   craft-worktree register --branch NAME [--path DIR] --topic TEXT [--type TYPE] [--root DIR] [--json]
 *   craft-worktree cleanup  [--branch NAME] [--apply] [--force] [--root DIR] [--json]
 *   craft-worktree overlays [--stage all|plan|implement|verify|review] [--files a.sql,b.ts] [--root DIR] [--json]
 */
import {taskCommand,register,registry,startTask} from "./lib/continuity.mjs";
import {git} from "./lib/worktree-snapshot.mjs";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  cleanupMergedWorktree,
  listActiveWorktrees,
  loadGitTopologyConfig,
  resolveBranchDecision,
  resolveMultiRepoDecision,
} from "./lib/git-topology.mjs";
import { loadDomainOverlays } from "./lib/overlays.mjs";

const USAGE = [
  "Usage: craft-worktree <status|topology|resolve|register|cleanup|overlays> [options]",
  "  start --topic TEXT [--ticket ID] [--owner SESSION] [--type TYPE]",
  "  list [--all] | recent | doctor [--days 14] | history [--task ID]",
  "  claim | resume | release [--task ID] --owner SESSION",
  "  checkpoint [--progress TEXT] [--next TEXT] [--decision TEXT] [--context IDs]",
  "  retire --task ID [--equivalent COMMIT] [--apply] (vanished branch, preserve history)",
  "  archive --task ID (missing merged worktrees only)",
  "  recover --task ID [--snapshot HASH] [--apply --path NEW_DIR]",
  "  status   [--root DIR] [--json]",
  "  topology [--root DIR] [--json]",
  "  resolve  [--root DIR] [--type feature|bugfix|hotfix|refactor|docs] [--topic TEXT] [--branch NAME] [--group NAME] [--repos a,b] [--isolation auto|branch|worktree] [--new] [--apply] [--json]",
  "  register --branch NAME [--path DIR] --topic TEXT [--type TYPE] [--root DIR] [--json]",
  "  cleanup  [--branch NAME] [--apply] [--force] [--root DIR] [--json]",
  "  overlays [--stage all|plan|implement|verify|review] [--files a,b] [--root DIR] [--json]",
].join("\n");

export function runWorktreeCli(argv = process.argv.slice(2)) {
  try { return run(argv); }
  catch (error) { return {exitCode:1,output:error.message}; }
}

function run(argv) {
  const opts={owner:process.env.SC_SESSION_ID};
  const result=data=>({exitCode:0,output:JSON.stringify(data,null,2)});
  if (argv.length === 0 || argv.includes("--help") || argv.includes("-h")) {
    return { exitCode: 0, output: USAGE };
  }
  const cmd = argv[0];
  let root = process.cwd();
  let demandType = "feature";
  let topic = "";
  let branch = "";
  let wtPath = "";
  let stage = "all";
  let files = [];
  let repos = [];
  let apply = false;
  let force = false;
  let json = false;

  for (let i = 1; i < argv.length; i += 1) {
    const arg = argv[i];
    if (["--owner","--equivalent","--task","--progress","--next","--context","--decision","--ticket","--snapshot","--days","--host","--group","--isolation"].includes(arg)) {
      const value=argv[++i];
      if (!value || value.startsWith("--")) throw Error("Missing value "+arg);
      opts[arg.slice(2)]=value;
    }
    else if (arg==="--all") opts.all=true;
    else if (arg==="--dry-run") opts.dry=true;
    else if (arg === "--root") root = argv[++i] || process.cwd();
    else if (arg === "--type") demandType = argv[++i] || "feature";
    else if (arg === "--topic") topic = argv[++i] || "";
    else if (arg === "--branch") branch = argv[++i] || "";
    else if (arg === "--path") wtPath = argv[++i] || "";
    else if (arg === "--stage") stage = argv[++i] || "all";
    else if (arg === "--files") files = String(argv[++i] || "").split(",").map((s) => s.trim()).filter(Boolean);
    else if (arg === "--repos") repos = String(argv[++i] || "").split(",").map((s) => s.trim()).filter(Boolean);
    else if (arg === "--apply") apply = true;
    else if (arg === "--force") force = true;
    else if (arg === "--new") opts.forceNew = true;
    else if (arg === "--json") json = true;
    else return { exitCode: 2, output: `craft-worktree: unknown option ${arg}` };
  }

  if (opts.dry && apply) throw Error("Cannot combine --dry-run and --apply");
  if (opts.equivalent && cmd !== 'retire') throw Error('--equivalent requires retire');
  if (opts.dry && !["cleanup","recover"].includes(cmd)) throw Error("Unsupported --dry-run");
  if (opts.days && !/^[1-9]\d{0,3}$/u.test(opts.days)) throw Error("Invalid days");
  root=path.resolve(root);
  Object.assign(opts,{branch,topic,path:wtPath,worktreePath:wtPath,apply,demandType,repos});
  if (["list","history","doctor","recent","checkpoint","resume","release","claim","recover","archive","retire"].includes(cmd)) {
    return result(taskCommand(root,cmd,opts,listActiveWorktrees(root)));
  }
  if (cmd==="start") {
    if (!topic) throw Error("Specify --topic");
    const plan=resolveBranchDecision(root,opts);
    if (plan.action==="choose") return result(plan);
    if (plan.action==="create_worktree") {
      return result(startTask(root,plan,opts));
    } else if (plan.action==="use_specified" && git(plan.worktreePath,"branch","--show-current")!==plan.branch) {
      throw Error("Specified branch has no active worktree");
    }
    const existing=registry(root).find(t=>!t.archivedAt && t.branch===plan.branch);
    return result(register(root,{...opts,topic:existing?.topic||topic,branch:plan.branch,worktreePath:plan.worktreePath}));
  }
  if (cmd === "topology") {
    const cfg = loadGitTopologyConfig(root);
    return {
      exitCode: 0,
      output: json
        ? JSON.stringify(cfg, null, 2)
        : `TOPOLOGY | main=${cfg.mainBranch} | env=[${cfg.envBranches.join(",")}] | cleanup=${cfg.cleanupOnMainMerge} | sources=[${cfg.sources.join(",") || "defaults"}]`,
    };
  }

  if (cmd === "status") {
    const state = listActiveWorktrees(root);
    if (json) return { exitCode: 0, output: JSON.stringify(state, null, 2) };
    const lines = [`WORKTREES | main=${state.config.mainBranch} | current=${state.currentBranch || "detached"} | count=${state.worktrees.length}`];
    for (const w of state.worktrees) {
      const flags = [
        w.isMainBranch ? "main" : null,
        w.isEnvBranch ? "env" : null,
        w.mergedToMain ? "merged_to_main" : null,
        w.cleanupEligible ? "cleanup_ready" : null,
        w.dirtyCount > 0 ? `${w.dirtyCount}_dirty` : "clean",
      ].filter(Boolean).join(",");
      lines.push(`  ${w.branch || "(detached)"} | ${w.path} | [${flags}]${w.topic ? ` | ${w.topic}` : ""}`);
    }
    return { exitCode: 0, output: lines.join("\n") };
  }

  if (cmd === "resolve") {
    const resolved = resolveMultiRepoDecision(root, opts);
    if (resolved.multiRepo) {
      const fmtWarn = (w) => w?.length ? ` | WARN_DIVERGE=[${w.map((x) => `${x.branch}:+${x.ahead}/-${x.behind}`).join(",")}]` : "";
      return {
        exitCode: 0,
        output: json
          ? JSON.stringify(resolved, null, 2)
          : resolved.repos.map((r) => `DECISION | ${r.name} | ${r.action}${r.applied ? "(applied)" : ""} | branch=${r.branch} | path=${r.worktreePath} | ${r.reason}${fmtWarn(r.divergenceWarnings)}`).join("\n"),
      };
    }
    const decision = resolved.decision;
    const warnText = decision.divergenceWarnings?.length
      ? ` | WARN_DIVERGE=[${decision.divergenceWarnings.map((x) => `${x.branch}:+${x.ahead}/-${x.behind}`).join(",")}]`
      : "";
    return {
      exitCode: 0,
      output: json
        ? JSON.stringify(decision, null, 2)
        : `DECISION | ${decision.action}${decision.applied ? "(applied)" : ""} | branch=${decision.branch} | path=${decision.worktreePath} | ${decision.reason}${warnText}`,
    };
  }

  if (cmd === "register") {
    if (!branch) return { exitCode: 2, output: "craft-worktree register requires --branch <NAME>" };
    if (!wtPath) {
      opts.worktreePath=listActiveWorktrees(root).worktrees.find(w=>w.branch===branch)?.path;
    }
    const entry = register(root,opts);
    return {
      exitCode: 0,
      output: json ? JSON.stringify(entry, null, 2) : `REGISTERED | ${entry.branch} | ${entry.topic}`,
    };
  }

  if (cmd === "cleanup") {
    const res = cleanupMergedWorktree(root, branch || undefined, { apply, force });
    return {
      exitCode: res.ok ? 0 : 1,
      output: json ? JSON.stringify(res, null, 2) : res.message,
    };
  }

  if (cmd === "overlays") {
    const res = loadDomainOverlays(root, { stage, files });
    if (json) return { exitCode: 0, output: JSON.stringify(res, null, 2) };
    const lines = [`OVERLAYS | stage=${stage} | active=${res.active.length} | rejected=${res.rejected.length}`];
    for (const a of res.active) lines.push(`  ACTIVE | ${a.scope}/${a.name} | stages=[${a.stages.join(",")}] | globs=[${a.globs.join(",") || "*"}]`);
    for (const r of res.rejected) lines.push(`  REJECTED | ${r.scope}/${r.name} | ${r.reason}`);
    return { exitCode: 0, output: lines.join("\n") };
  }

  return { exitCode: 2, output: `craft-worktree: unknown subcommand ${cmd}\n${USAGE}` };
}

const invokedDirectly =
  Boolean(process.argv[1])
  && fs.existsSync(process.argv[1])
  && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)
  && (path.basename(process.argv[1]) === "craft-worktree.mjs");
if (invokedDirectly) {
  const result = runWorktreeCli();
  process.stdout.write(`${result.output}\n`);
  process.exitCode = result.exitCode;
}
