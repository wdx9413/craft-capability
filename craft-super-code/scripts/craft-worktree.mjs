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
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  cleanupMergedWorktree,
  listActiveWorktrees,
  loadGitTopologyConfig,
  registerWorktreeTopic,
  resolveBranchDecision,
} from "./lib/git-topology.mjs";
import { loadDomainOverlays } from "./lib/overlays.mjs";

const USAGE = [
  "Usage: craft-worktree <status|topology|resolve|register|cleanup|overlays> [options]",
  "  status   [--root DIR] [--json]",
  "  topology [--root DIR] [--json]",
  "  resolve  [--root DIR] [--type feature|bugfix|hotfix|refactor|docs] [--topic TEXT] [--branch NAME] [--json]",
  "  register --branch NAME [--path DIR] --topic TEXT [--type TYPE] [--root DIR] [--json]",
  "  cleanup  [--branch NAME] [--apply] [--force] [--root DIR] [--json]",
  "  overlays [--stage all|plan|implement|verify|review] [--files a,b] [--root DIR] [--json]",
].join("\n");

export function runWorktreeCli(argv = process.argv.slice(2)) {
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
  let apply = false;
  let force = false;
  let json = false;

  for (let i = 1; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--root") root = argv[++i] || process.cwd();
    else if (arg === "--type") demandType = argv[++i] || "feature";
    else if (arg === "--topic") topic = argv[++i] || "";
    else if (arg === "--branch") branch = argv[++i] || "";
    else if (arg === "--path") wtPath = argv[++i] || "";
    else if (arg === "--stage") stage = argv[++i] || "all";
    else if (arg === "--files") files = String(argv[++i] || "").split(",").map((s) => s.trim()).filter(Boolean);
    else if (arg === "--apply") apply = true;
    else if (arg === "--force") force = true;
    else if (arg === "--json") json = true;
    else return { exitCode: 2, output: `craft-worktree: unknown option ${arg}` };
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
    const decision = resolveBranchDecision(root, { demandType, topic, branch });
    return {
      exitCode: 0,
      output: json
        ? JSON.stringify(decision, null, 2)
        : `DECISION | ${decision.action} | branch=${decision.branch} | path=${decision.worktreePath} | ${decision.reason}`,
    };
  }

  if (cmd === "register") {
    if (!branch) return { exitCode: 2, output: "craft-worktree register requires --branch <NAME>" };
    const entry = registerWorktreeTopic(root, { branch, worktreePath: wtPath, topic, demandType });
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
