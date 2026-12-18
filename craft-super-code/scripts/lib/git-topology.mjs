/**
 * git-topology.mjs — Zero-dependency Git branch topology, demand-type workflow
 * routing, cross-session worktree discovery, and post-merge cleanup guard.
 *
 * Configuration precedence (lowest -> highest):
 *   1) Auto-detected defaults (main/master + envBranches [test, pre] + ask cleanup)
 *   2) `craft-ctx` zero-config repo notes (`.craft-context/` or `~/.craft-context/`
 *      matching `repo/<name>` with tag `git-topology` / `workflow` / `branch`)
 *   3) Team-shared `<repo>/.craft/config.yaml` (`git:` section)
 *   4) Personal local override `<repo>/.craft/config.local.yaml` (`git:` section)
 *
 * Git itself (`git worktree list`, `git branch --merged`) is always the source of
 * truth for live worktrees; `.craft/tmp/worktrees.json` only stores optional topic
 * metadata to assist cross-session recognition.
 */
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { parseSimpleYaml } from "craft-common-base/craft-config";

export const DEFAULT_WORKFLOWS = {
  feature: { prefix: "feat/csc-", base: null, promote: ["test", "pre", "main"], minTier: "L2" },
  bugfix: { prefix: "fix/csc-", base: null, promote: ["test", "pre", "main"], minTier: "L1" },
  hotfix: { prefix: "hotfix/csc-", base: null, promote: ["main", "pre"], minTier: "L2" },
  refactor: { prefix: "refactor/csc-", base: null, promote: ["test", "pre", "main"], minTier: "L2" },
  docs: { prefix: "docs/csc-", base: null, promote: ["main"], minTier: "L1" },
};

const VALID_CLEANUP_MODES = new Set(["ask", "auto", "keep"]);
const CSC_BRANCH_RE = /^(?:feat|fix|hotfix|refactor|docs|chore)\/csc-/u;

function runGit(repoRoot, args, timeout = 5_000) {
  const res = spawnSync("git", args, {
    cwd: repoRoot,
    encoding: "utf8",
    timeout,
    windowsHide: true,
  });
  return {
    ok: res.status === 0,
    status: res.status ?? 1,
    stdout: String(res.stdout || "").trim(),
    stderr: String(res.stderr || "").trim(),
  };
}

function isRegularNonSymlinkFile(filePath) {
  try {
    const st = fs.lstatSync(filePath);
    return st.isFile() && !st.isSymbolicLink();
  } catch {
    return false;
  }
}

export function detectMainBranch(repoRoot) {
  const headRef = runGit(repoRoot, ["symbolic-ref", "--short", "refs/remotes/origin/HEAD"]);
  if (headRef.ok && headRef.stdout) {
    return headRef.stdout.replace(/^origin\//u, "");
  }
  for (const candidate of ["main", "master"]) {
    if (runGit(repoRoot, ["show-ref", "--verify", "--quiet", `refs/heads/${candidate}`]).ok) {
      return candidate;
    }
    if (runGit(repoRoot, ["show-ref", "--verify", "--quiet", `refs/remotes/origin/${candidate}`]).ok) {
      return candidate;
    }
  }
  return "main";
}

function normalizeStringList(val) {
  if (Array.isArray(val)) return val.map((v) => String(v).trim()).filter(Boolean);
  if (typeof val === "string") return val.split(/[,\s]+/u).map((v) => v.trim()).filter(Boolean);
  return undefined;
}

function mergeWorkflows(baseFlows, overrideFlows, mainBranch) {
  const merged = {};
  for (const [k, v] of Object.entries(baseFlows)) {
    merged[k] = {
      prefix: v.prefix,
      base: v.base || mainBranch,
      promote: v.promote.map((b) => (b === "main" ? mainBranch : b)),
      minTier: v.minTier || "L1",
    };
  }
  if (overrideFlows && typeof overrideFlows === "object" && !Array.isArray(overrideFlows)) {
    for (const [k, raw] of Object.entries(overrideFlows)) {
      if (!raw || typeof raw !== "object" || Array.isArray(raw)) continue;
      const prev = merged[k] || { prefix: `${k}/csc-`, base: mainBranch, promote: [mainBranch], minTier: "L1" };
      const promote = normalizeStringList(raw.promote);
      merged[k] = {
        prefix: typeof raw.prefix === "string" && raw.prefix.trim() ? raw.prefix.trim() : prev.prefix,
        base: typeof raw.base === "string" && raw.base.trim() ? raw.base.trim() : prev.base,
        promote: promote && promote.length > 0 ? promote : prev.promote,
        minTier: typeof raw.minTier === "string" && /^(?:L1|L2|L3)$/u.test(raw.minTier.trim()) ? raw.minTier.trim() : prev.minTier,
      };
    }
  }
  return merged;
}

/**
 * Zero-config fallback: read repo-scoped `craft-ctx` notes tagged with
 * `git-topology`, `workflow`, or `branch` for repos where `.craft/config.yaml`
 * cannot be committed.
 */
export function loadTopologyFromCraftContext(repoRoot, options = {}) {
  const repoScope = `repo/${path.basename(path.resolve(repoRoot)).toLowerCase()}`;
  const homeDir = options.homeDir ?? os.homedir();
  const roots = [
    path.join(homeDir, ".craft-context"),
    path.join(repoRoot, ".craft", "context", "team"),
    path.join(repoRoot, ".craft", "context", "local"),
  ];
  const extracted = {};
  for (const dir of roots) {
    const indexPath = path.join(dir, "index.yaml");
    if (!isRegularNonSymlinkFile(indexPath)) continue;
    let raw = "";
    try {
      raw = fs.readFileSync(indexPath, "utf8");
    } catch {
      continue;
    }
    for (const line of raw.replace(/\r\n/gu, "\n").split("\n")) {
      const trimmed = line.trim();
      if (!trimmed.startsWith("- {")) continue;
      let entry;
      try {
        entry = JSON.parse(trimmed.slice(2));
      } catch {
        continue;
      }
      if (!entry || entry.status !== "active") continue;
      if (String(entry.scopeTag || "").toLowerCase() !== repoScope) continue;
      const tags = Array.isArray(entry.tags) ? entry.tags.map((t) => String(t).toLowerCase()) : [];
      const hasTopoTag = tags.some((t) => t === "git-topology" || t === "workflow" || t === "branch-topology");
      if (!hasTopoTag) continue;
      let combined = `${entry.summary || ""}`;
      if (typeof entry.file === "string" && entry.file) {
        const notePath = path.resolve(dir, entry.file);
        if (isRegularNonSymlinkFile(notePath)) {
          try {
            combined += `\n${fs.readFileSync(notePath, "utf8")}`;
          } catch {
            // ignore unreadable note
          }
        }
      }
      const mainM = /\bmainBranch\s*[:=]\s*([A-Za-z0-9._/-]+)/iu.exec(combined);
      if (mainM) extracted.mainBranch = mainM[1].trim();
      const envM = /\benvBranches\s*[:=]\s*\[?([^\]\n]+)\]?/iu.exec(combined);
      if (envM) extracted.envBranches = normalizeStringList(envM[1]);
      const cleanM = /\bcleanupOnMainMerge\s*[:=]\s*(ask|auto|keep)\b/iu.exec(combined);
      if (cleanM) extracted.cleanupOnMainMerge = cleanM[1].toLowerCase();
      const wtM = /\bworktreeRoot\s*[:=]\s*([^\s,;\n]+)/iu.exec(combined);
      if (wtM) extracted.worktreeRoot = wtM[1].trim();
      const reuseM = /\breuseCurrentFeatureBranch\s*[:=]\s*(true|false)\b/iu.exec(combined);
      if (reuseM) extracted.reuseCurrentFeatureBranch = reuseM[1].toLowerCase() === "true";
    }
  }
  return extracted;
}

function readGitConfigLayer(filePath) {
  if (!isRegularNonSymlinkFile(filePath)) return null;
  try {
    const parsed = parseSimpleYaml(fs.readFileSync(filePath, "utf8"));
    if (parsed && typeof parsed === "object" && parsed.git && typeof parsed.git === "object" && !Array.isArray(parsed.git)) {
      return parsed.git;
    }
  } catch {
    // ignore malformed YAML layer; fail open to defaults
  }
  return null;
}

/**
 * Load merged Git topology & workflow config from defaults -> craft-ctx ->
 * `.craft/config.yaml` -> `.craft/config.local.yaml`.
 */
export function loadGitTopologyConfig(repoRoot, options = {}) {
  const absRoot = path.resolve(repoRoot);
  const sources = [];
  let mainBranch = detectMainBranch(absRoot);
  let envBranches = ["test", "pre"];
  let worktreeRoot = "../.worktrees";
  let cleanupOnMainMerge = "ask";
  let reuseCurrentFeatureBranch = true;
  let workflowOverrides = {};

  const applyLayer = (label, layer) => {
    if (!layer || Object.keys(layer).length === 0) return;
    sources.push(label);
    if (typeof layer.mainBranch === "string" && layer.mainBranch.trim()) mainBranch = layer.mainBranch.trim();
    const envList = normalizeStringList(layer.envBranches);
    if (envList) envBranches = envList;
    if (typeof layer.worktreeRoot === "string" && layer.worktreeRoot.trim()) worktreeRoot = layer.worktreeRoot.trim();
    if (typeof layer.cleanupOnMainMerge === "string" && VALID_CLEANUP_MODES.has(layer.cleanupOnMainMerge.trim().toLowerCase())) {
      cleanupOnMainMerge = layer.cleanupOnMainMerge.trim().toLowerCase();
    }
    if (typeof layer.reuseCurrentFeatureBranch === "boolean") {
      reuseCurrentFeatureBranch = layer.reuseCurrentFeatureBranch;
    }
    if (layer.workflows && typeof layer.workflows === "object" && !Array.isArray(layer.workflows)) {
      workflowOverrides = { ...workflowOverrides, ...layer.workflows };
    }
  };

  applyLayer("craft-ctx", loadTopologyFromCraftContext(absRoot, options));
  applyLayer(".craft/config.yaml", readGitConfigLayer(path.join(absRoot, ".craft", "config.yaml")));
  applyLayer(".craft/config.local.yaml", readGitConfigLayer(path.join(absRoot, ".craft", "config.local.yaml")));

  const workflows = mergeWorkflows(DEFAULT_WORKFLOWS, workflowOverrides, mainBranch);
  return {
    mainBranch,
    envBranches: [...new Set(envBranches.filter((b) => b !== mainBranch))],
    worktreeRoot,
    cleanupOnMainMerge,
    reuseCurrentFeatureBranch,
    workflows,
    sources,
  };
}

function readWorktreeMetadata(repoRoot) {
  const metaPath = path.join(repoRoot, ".craft", "tmp", "worktrees.json");
  if (!isRegularNonSymlinkFile(metaPath)) return {};
  try {
    const data = JSON.parse(fs.readFileSync(metaPath, "utf8"));
    return data && typeof data === "object" && !Array.isArray(data) ? data : {};
  } catch {
    return {};
  }
}

export function registerWorktreeTopic(repoRoot, { branch, worktreePath, topic, demandType = "feature" }) {
  const absRoot = path.resolve(repoRoot);
  const metaPath = path.join(absRoot, ".craft", "tmp", "worktrees.json");
  const current = readWorktreeMetadata(absRoot);
  current[branch] = {
    branch,
    worktreePath: worktreePath ? path.resolve(absRoot, worktreePath) : null,
    topic: String(topic || "").trim().slice(0, 160),
    demandType: String(demandType || "feature").trim(),
    updatedAt: new Date().toISOString(),
  };
  fs.mkdirSync(path.dirname(metaPath), { recursive: true });
  fs.writeFileSync(metaPath, `${JSON.stringify(current, null, 2)}\n`, "utf8");
  return current[branch];
}

function getMergedBranches(repoRoot, mainBranch) {
  const merged = new Set();
  for (const ref of [mainBranch, `origin/${mainBranch}`]) {
    const res = runGit(repoRoot, ["branch", "--merged", ref, "--format=%(refname:short)"]);
    if (!res.ok || !res.stdout) continue;
    for (const line of res.stdout.split(/\r?\n/u)) {
      const b = line.trim();
      if (b) merged.add(b);
    }
  }
  return merged;
}

/**
 * Inspect live Git worktrees (single source of truth) enriched with merge status,
 * dirty file counts, last commit subject, and optional `.craft/tmp/worktrees.json` topics.
 */
export function listActiveWorktrees(repoRoot, options = {}) {
  const absRoot = path.resolve(repoRoot);
  const config = options.config ?? loadGitTopologyConfig(absRoot, options);
  const wtRes = runGit(absRoot, ["worktree", "list", "--porcelain"]);
  if (!wtRes.ok || !wtRes.stdout) {
    return { isGitRepo: false, config, currentBranch: null, worktrees: [] };
  }

  const curRes = runGit(absRoot, ["rev-parse", "--abbrev-ref", "HEAD"]);
  const currentBranch = curRes.ok && curRes.stdout !== "HEAD" ? curRes.stdout : null;
  const mergedSet = getMergedBranches(absRoot, config.mainBranch);
  const meta = readWorktreeMetadata(absRoot);
  const envSet = new Set(config.envBranches);
  const absRootReal = fs.existsSync(absRoot) ? fs.realpathSync(absRoot) : absRoot;

  const blocks = wtRes.stdout.split(/\n\n+/u).filter((b) => b.trim());
  const worktrees = [];
  for (const block of blocks) {
    let wtPath = "";
    let head = "";
    let branch = null;
    let detached = false;
    let bare = false;
    for (const line of block.split(/\r?\n/u)) {
      if (line.startsWith("worktree ")) wtPath = line.slice("worktree ".length).trim();
      else if (line.startsWith("HEAD ")) head = line.slice("HEAD ".length).trim().slice(0, 12);
      else if (line.startsWith("branch refs/heads/")) branch = line.slice("branch refs/heads/".length).trim();
      else if (line === "detached") detached = true;
      else if (line === "bare") bare = true;
    }
    if (!wtPath || bare) continue;
    const wtReal = fs.existsSync(wtPath) ? fs.realpathSync(wtPath) : wtPath;
    const isMainWorktree = wtReal === absRootReal;
    const isMainBranch = branch === config.mainBranch;
    const isEnvBranch = Boolean(branch && envSet.has(branch));
    const isCscBranch = Boolean(branch && CSC_BRANCH_RE.test(branch));

    const stRes = fs.existsSync(wtPath) ? runGit(wtPath, ["status", "--porcelain"]) : { ok: false, stdout: "" };
    const dirtyCount = stRes.ok && stRes.stdout
      ? stRes.stdout.split(/\r?\n/u).filter((l) => l.trim()).length
      : 0;
    const logRes = fs.existsSync(wtPath) ? runGit(wtPath, ["log", "-1", "--format=%s"]) : { ok: false, stdout: "" };
    const lastSubject = logRes.ok ? logRes.stdout : "";

    const mergedToMain = Boolean(branch && !isMainBranch && !isEnvBranch && mergedSet.has(branch));
    // Never mark envBranches (test/pre) or mainBranch or dirty worktrees as cleanup-eligible.
    const cleanupEligible = Boolean(
      branch
      && !isMainWorktree
      && !isMainBranch
      && !isEnvBranch
      && mergedToMain
      && dirtyCount === 0,
    );
    const metaEntry = branch ? meta[branch] : undefined;

    worktrees.push({
      path: wtPath,
      head,
      branch,
      detached,
      isMainWorktree,
      isMainBranch,
      isEnvBranch,
      isCscBranch,
      dirtyCount,
      lastSubject,
      topic: metaEntry?.topic || "",
      demandType: metaEntry?.demandType || "",
      mergedToMain,
      cleanupEligible,
    });
  }

  // Prune stale metadata keys whose branches no longer exist in Git.
  const metaKeys = Object.keys(meta);
  if (metaKeys.length > 0) {
    let pruned = false;
    for (const key of metaKeys) {
      if (!runGit(absRoot, ["show-ref", "--verify", "--quiet", `refs/heads/${key}`]).ok) {
        delete meta[key];
        pruned = true;
      }
    }
    if (pruned) {
      const metaPath = path.join(absRoot, ".craft", "tmp", "worktrees.json");
      try {
        fs.writeFileSync(metaPath, `${JSON.stringify(meta, null, 2)}\n`, "utf8");
      } catch {
        // ignore read-only tmp
      }
    }
  }

  return { isGitRepo: true, config, currentBranch, worktrees };
}

function tokenizeTopic(text) {
  return [...new Set(
    String(text || "")
      .toLowerCase()
      .replace(/[^a-z0-9\u4e00-\u9fa5]+/gu, " ")
      .split(/\s+/u)
      .filter((w) => w.length >= 2 && !["feat", "fix", "csc", "hotfix", "docs", "refactor"].includes(w)),
  )];
}

export function slugifyTopic(topic) {
  const ascii = String(topic || "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/gu, "-")
    .replace(/^-+|-+$/gu, "")
    .slice(0, 40);
  return ascii || "task";
}

/**
 * Deterministic branch / worktree resolver for new or resumed tasks:
 *   1) Honors explicit `--branch`
 *   2) Reuses current non-main/non-env feature branch (no nested `feat/csc-*`)
 *   3) Matches existing active worktree by topic/slug across fresh sessions
 *   4) Proposes isolated worktree creation mapped from `config.workflows[demandType]`
 */
export function resolveBranchDecision(repoRoot, options = {}) {
  const absRoot = path.resolve(repoRoot);
  const state = listActiveWorktrees(absRoot, options);
  const { config, currentBranch, worktrees } = state;
  const demandType = String(options.demandType || "feature").toLowerCase();
  const workflow = config.workflows[demandType] || config.workflows.feature;
  const topic = String(options.topic || "").trim();
  const specifiedBranch = String(options.branch || "").trim();

  if (specifiedBranch) {
    const existing = worktrees.find((w) => w.branch === specifiedBranch);
    return {
      action: "use_specified",
      branch: specifiedBranch,
      worktreePath: existing ? existing.path : absRoot,
      workflow,
      config,
      reason: `遵循用户显式指定分支 ${specifiedBranch}`,
    };
  }

  const envSet = new Set(config.envBranches);
  const onFeatureBranch = Boolean(currentBranch && currentBranch !== config.mainBranch && !envSet.has(currentBranch));
  if (onFeatureBranch && config.reuseCurrentFeatureBranch) {
    const curWt = worktrees.find((w) => w.branch === currentBranch);
    return {
      action: "reuse_current",
      branch: currentBranch,
      worktreePath: curWt ? curWt.path : absRoot,
      workflow,
      config,
      reason: `当前已位于开发分支 ${currentBranch}，直接复用，不再嵌套切新 feat/csc-* 分支`,
    };
  }

  // Cross-session semantic / slug match against existing non-main active worktrees.
  if (topic) {
    const topicSlug = slugifyTopic(topic);
    const topicTokens = tokenizeTopic(topic);
    let best = null;
    let bestScore = 0;
    for (const wt of worktrees) {
      if (!wt.branch || wt.isMainBranch || wt.isEnvBranch || wt.mergedToMain) continue;
      if (wt.branch.toLowerCase().includes(topicSlug) && topicSlug !== "task") {
        best = wt;
        bestScore = 1;
        break;
      }
      const wtTokens = new Set(tokenizeTopic(`${wt.branch} ${wt.topic} ${wt.lastSubject}`));
      if (topicTokens.length > 0 && wtTokens.size > 0) {
        const overlap = topicTokens.filter((t) => wtTokens.has(t)).length;
        const score = overlap / Math.max(1, Math.min(topicTokens.length, wtTokens.size));
        if (overlap >= 1 && score >= 0.5 && score > bestScore) {
          best = wt;
          bestScore = score;
        }
      }
    }
    if (best) {
      return {
        action: "reuse_existing_worktree",
        branch: best.branch,
        worktreePath: best.path,
        matchScore: Number(bestScore.toFixed(2)),
        workflow,
        config,
        reason: `发现与当前任务高度匹配的活跃 worktree（${best.branch} @ ${best.path}），建议跨会话直接续接`,
      };
    }
  }

  const slug = slugifyTopic(topic || demandType);
  const newBranch = `${workflow.prefix}${slug}`;
  const newPath = path.resolve(absRoot, config.worktreeRoot, slug);
  return {
    action: "create_worktree",
    branch: newBranch,
    baseBranch: workflow.base,
    worktreePath: newPath,
    promoteChain: workflow.promote,
    minTier: workflow.minTier,
    workflow,
    config,
    reason: `当前位于 ${currentBranch || "detached HEAD"}，按 ${demandType} 工作流从 ${workflow.base} 切隔离分支 ${newBranch}`,
  };
}

/**
 * Safely inspect or clean up a development worktree & local branch after merge to mainBranch.
 * Refuses to delete mainBranch, envBranches (test/pre), dirty worktrees, or unmerged branches
 * unless `force: true`. Default mode respects `cleanupOnMainMerge` ("ask" unless `--apply`).
 */
export function cleanupMergedWorktree(repoRoot, targetBranch, options = {}) {
  const absRoot = path.resolve(repoRoot);
  const state = listActiveWorktrees(absRoot, options);
  const { config, worktrees } = state;
  const apply = options.apply === true;
  const force = options.force === true;

  if (!targetBranch) {
    const eligible = worktrees.filter((w) => w.cleanupEligible);
    return {
      ok: true,
      action: eligible.length === 0 ? "none" : (config.cleanupOnMainMerge === "keep" ? "keep" : config.cleanupOnMainMerge),
      policy: config.cleanupOnMainMerge,
      eligible,
      message: eligible.length === 0
        ? "CLEANUP | no merged clean development worktrees pending cleanup"
        : `CLEANUP_${config.cleanupOnMainMerge.toUpperCase()} | ${eligible.length} merged worktree(s): ${eligible.map((e) => e.branch).join(", ")}`,
    };
  }

  if (targetBranch === config.mainBranch || config.envBranches.includes(targetBranch)) {
    return { ok: false, action: "refused", message: `CLEANUP_REFUSED | protected main/env branch: ${targetBranch}` };
  }
  const wt = worktrees.find((w) => w.branch === targetBranch);
  if (wt && wt.isMainWorktree) {
    return { ok: false, action: "refused", message: `CLEANUP_REFUSED | cannot remove main repository worktree (${targetBranch})` };
  }
  if (wt && wt.dirtyCount > 0 && !force) {
    return { ok: false, action: "refused", message: `CLEANUP_REFUSED | worktree has ${wt.dirtyCount} uncommitted change(s)` };
  }
  const merged = getMergedBranches(absRoot, config.mainBranch).has(targetBranch);
  if (!merged && !force) {
    return {
      ok: false,
      action: "refused",
      message: `CLEANUP_REFUSED | ${targetBranch} is NOT merged into ${config.mainBranch} (merging to test/pre does not delete dev branch)`,
    };
  }
  if (!apply) {
    return {
      ok: true,
      action: "ask",
      branch: targetBranch,
      worktreePath: wt?.path ?? null,
      message: `CLEANUP_CONFIRM | ${targetBranch} 已合入 ${config.mainBranch} 且无脏改动，是否清理 worktree 与本地分支？（确认后加 --apply 执行）`,
    };
  }

  if (wt) {
    const rmWt = runGit(absRoot, ["worktree", "remove", ...(force ? ["--force"] : []), wt.path]);
    if (!rmWt.ok) {
      return { ok: false, action: "failed", message: `CLEANUP_FAILED | git worktree remove: ${rmWt.stderr}` };
    }
  }
  const rmBr = runGit(absRoot, ["branch", force ? "-D" : "-d", targetBranch]);
  if (!rmBr.ok) {
    return { ok: false, action: "failed", message: `CLEANUP_FAILED | git branch delete: ${rmBr.stderr}` };
  }
  return {
    ok: true,
    action: "cleaned",
    branch: targetBranch,
    worktreePath: wt?.path ?? null,
    message: `CLEANED | removed branch ${targetBranch}${wt ? ` and worktree ${wt.path}` : ""}`,
  };
}

/** Compact 1-3 line summary for `session-start.mjs` so fresh sessions recognize active worktrees. */
export function summarizeActiveWorktrees(repoRoot, options = {}) {
  const state = listActiveWorktrees(repoRoot, options);
  if (!state.isGitRepo) return "";
  const lines = [];
  const activeDev = state.worktrees.filter((w) => !w.isMainWorktree && !w.isMainBranch && !w.isEnvBranch && !w.mergedToMain);
  if (activeDev.length > 0) {
    const items = activeDev.slice(0, 3).map((w) => {
      const label = w.topic || w.lastSubject || "";
      const dirty = w.dirtyCount > 0 ? `, ${w.dirtyCount} dirty` : "";
      return `${w.branch}${label ? ` "${label.slice(0, 40)}"` : ""} (${path.relative(repoRoot, w.path) || w.path}${dirty})`;
    });
    lines.push(`Active worktrees (reuse if same task): ${items.join("; ")}`);
  }
  const cleanupReady = state.worktrees.filter((w) => w.cleanupEligible);
  if (cleanupReady.length > 0 && state.config.cleanupOnMainMerge !== "keep") {
    lines.push(`Merged into ${state.config.mainBranch} (ask user to cleanup): ${cleanupReady.map((w) => w.branch).join(", ")}`);
  }
  return lines.join("\n");
}
