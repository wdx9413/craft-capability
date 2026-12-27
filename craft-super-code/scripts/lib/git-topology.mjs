/**
 * git-topology.mjs — Zero-dependency Git branch topology, demand-type workflow
 * routing, cross-session worktree discovery, and post-merge cleanup guard.
 *
 * Configuration precedence (lowest -> highest):
 *   1) Auto-detected defaults (remote HEAD or known local defaults + ask cleanup)
 *   2) `craft-ctx` zero-config repo notes (`.craft-context/` or `~/.craft-context/`
 *      matching `repo/<name>` with tag `git-topology` / `workflow` / `branch`)
 *   3) Tracked craft-branches.yaml (roles and promotion targets only)
 *   4) Team-shared `<repo>/.craft/config.yaml` (`git:` section)
 *   5) Personal local override `<repo>/.craft/config.local.yaml` (`git:` section)
 *
 * Git itself (`git worktree list`, `git branch --merged`) is always the source of
 * truth for live worktrees; `.craft/tmp/worktrees.json` stores legacy topic
 * metadata to assist cross-session recognition.
 */
import {archiveBeforeRemoval, canon, register, registry, taskList} from "./continuity.mjs";
import { cleanupWorktreeSlot } from "../../../shared/project-anchor.mjs";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { parseSimpleYaml } from "craft-common-base/craft-config";

export const DEFAULT_WORKFLOWS = {
  feature: { prefix: 'feat/csc-', base: null, promote: ['test', 'staging', 'trunk'] },
  bugfix: { prefix: 'fix/csc-', base: null, promote: ['test', 'staging', 'trunk'] },
  hotfix: { prefix: 'hotfix/csc-', base: null, promote: ['trunk', 'staging'] },
  refactor: { prefix: 'refactor/csc-', base: null, promote: ['test', 'staging', 'trunk'] },
  docs: { prefix: 'docs/csc-', base: null, promote: ['trunk'] },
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
  return null;
}

function normalizeStringList(val) {
  if (Array.isArray(val)) return val.map((v) => String(v).trim()).filter(Boolean);
  if (typeof val === "string") return val.split(/[,\s]+/u).map((v) => v.trim()).filter(Boolean);
  return undefined;
}

function mergeWorkflows(baseFlows, overrideFlows, mainBranch, roles) {
  const merged = {};
  for (const [k, v] of Object.entries(baseFlows)) {
    merged[k] = {
      prefix: v.prefix,
      base: v.base || mainBranch,
      promote: v.promote.map((b) => roles[b]).filter(Boolean),
    };
  }
  if (overrideFlows && typeof overrideFlows === "object" && !Array.isArray(overrideFlows)) {
    for (const [k, raw] of Object.entries(overrideFlows)) {
      if (!raw || typeof raw !== "object" || Array.isArray(raw)) continue;
      const prev = merged[k] || { prefix: `${k}/csc-`, base: mainBranch, promote: [mainBranch] };
      const promote = normalizeStringList(raw.promote);
      merged[k] = {
        prefix: typeof raw.prefix === "string" && raw.prefix.trim() ? raw.prefix.trim() : prev.prefix,
        base: typeof raw.base === "string" && raw.base.trim() ? raw.base.trim() : prev.base,
        promote: promote && promote.length > 0 ? promote : prev.promote,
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
    throw Error('Cannot read Git topology config');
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
  const detected = detectMainBranch(absRoot);
  const protectedSet = new Set(['main', 'master', 'test', 'pre', 'release']);
  const branchRoles = Object.create(null);
  const record = (role, row, source) => {
    const branch = row?.branch;
    if (!/^[a-z][a-z0-9_-]*$/u.test(role) || typeof branch !== 'string' ||
      !branch || branch.startsWith('refs/') || branch.startsWith('-') ||
      !runGit(absRoot, ['check-ref-format', `refs/heads/${branch}`]).ok) {
      throw Error('Invalid git.branchRoles entry');
    }
    for (const note of [row.purpose, row.evidence]) {
      if (note !== undefined && (typeof note !== 'string' || note.length > 256)) {
        throw Error('Invalid branch role metadata');
      }
    }
    protectedSet.add(branch);
    branchRoles[role] = { branch, purpose: row.purpose, evidence: row.evidence, source };
  };
  if (detected) record('trunk', { branch: detected }, 'git');
  let envBranches;
  let worktreeRoot = "../.worktrees";
  let cleanupOnMainMerge = "ask";
  let reuseCurrentFeatureBranch = true;
  let includeTicketInBranch = false;
  let workflowOverrides = {};

  const applyLayer = (label, layer) => {
    if (!layer || Object.keys(layer).length === 0) return;
    sources.push(label);
    if (typeof layer.mainBranch === 'string') record('trunk', { branch: layer.mainBranch.trim() }, label);
    const mapping = layer.branchRoles;
    if (mapping !== undefined && (!mapping || typeof mapping !== 'object' || Array.isArray(mapping))) {
      throw Error('Expected git.branchRoles mapping');
    }
    const roles = Object.entries(mapping ?? {});
    if (roles.length > 32) throw Error('Too many git.branchRoles entries');
    for (const [role, row] of roles) record(role, row, label);
    const envList = normalizeStringList(layer.envBranches);
    if (envList) {
      envBranches = envList;
      for (const name of envList) protectedSet.add(name);
    }
    if (typeof layer.worktreeRoot === "string" && layer.worktreeRoot.trim()) worktreeRoot = layer.worktreeRoot.trim();
    if (typeof layer.cleanupOnMainMerge === "string" && VALID_CLEANUP_MODES.has(layer.cleanupOnMainMerge.trim().toLowerCase())) {
      cleanupOnMainMerge = layer.cleanupOnMainMerge.trim().toLowerCase();
    }
    if (typeof layer.includeTicketInBranch === 'boolean') {
      includeTicketInBranch = layer.includeTicketInBranch;
    }
    if (typeof layer.reuseCurrentFeatureBranch === "boolean") {
      reuseCurrentFeatureBranch = layer.reuseCurrentFeatureBranch;
    }
    if (layer.workflows && typeof layer.workflows === "object" && !Array.isArray(layer.workflows)) {
      for (const flow of Object.values(layer.workflows)) {
        for (const target of normalizeStringList(flow?.promote) ?? []) protectedSet.add(target);
      }
      workflowOverrides = { ...workflowOverrides, ...layer.workflows };
    }
  };

  applyLayer("craft-ctx", loadTopologyFromCraftContext(absRoot, options));
  // An untracked team file can live in the primary checkout. Never inherit
  // another worktree's personal settings, cleanup policy or worktree paths.
  const shared = (dir, file, label) => {
    const config = readGitConfigLayer(path.join(dir, file));
    if (!config) return;
    const layer = { branchRoles: config.branchRoles, workflows: Object.create(null) };
    for (const [name, flow] of Object.entries(config.workflows ?? {})) {
      if (!/^[a-z][a-z0-9_-]*$/u.test(name)) throw Error('Invalid workflow name');
      if (flow?.promote) layer.workflows[name] = { promote: flow.promote };
    }
    if (file === '.craft/config.yaml') {
      layer.mainBranch = config.mainBranch;
      layer.envBranches = config.envBranches;
    }
    applyLayer(label, layer);
  };
  const trees = runGit(absRoot, ['worktree', 'list', '--porcelain', '-z']);
  const primary = trees.stdout.split('\0')[0].replace(/^worktree /u, '');
  if (primary && fs.existsSync(primary) && canon(primary) !== canon(absRoot)) {
    shared(primary, 'craft-branches.yaml', 'primary/craft-branches.yaml');
    shared(primary, '.craft/config.yaml', 'primary/.craft/config.yaml');
  }
  shared(absRoot, 'craft-branches.yaml', 'craft-branches.yaml');
  applyLayer(".craft/config.yaml", readGitConfigLayer(path.join(absRoot, ".craft", "config.yaml")));
  applyLayer(".craft/config.local.yaml", readGitConfigLayer(path.join(absRoot, ".craft", "config.local.yaml")));

  const mainBranch = branchRoles.trunk?.branch ?? null;
  const named = Object.entries(branchRoles).filter(([role]) => role !== 'trunk');
  const environments = named.map(([, row]) => row.branch);
  const legacy = envBranches ?? (named.length ? [] : ['test', 'pre']);
  const workflows = mergeWorkflows(DEFAULT_WORKFLOWS, workflowOverrides, mainBranch, {
    trunk: mainBranch,
    staging: branchRoles.staging?.branch ?? envBranches?.find((name) => name === 'pre'),
    test: branchRoles.test?.branch ?? envBranches?.find((name) => name === 'test'),
  });
  return {
    mainBranch,
    branchRoles,
    protectedBranches: [...protectedSet],
    envBranches: [...new Set([...legacy, ...environments].filter((b) => b !== mainBranch))],
    worktreeRoot,
    cleanupOnMainMerge,
    reuseCurrentFeatureBranch,
    includeTicketInBranch,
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
  return register(repoRoot,{branch,worktreePath,topic,demandType});
}

function getMergedBranches(repoRoot, mainBranch) {
  const merged = new Set();
  if (!mainBranch) return merged;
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
  const wtRes = runGit(absRoot, ["worktree", "list", "--porcelain","-z"]);
  if (!wtRes.ok || !wtRes.stdout) {
    return { isGitRepo: false, config, currentBranch: null, worktrees: [] };
  }

  const blocks = wtRes.stdout.split(/\0\0+/u).filter((b) => b.trim());
  const summaryOnly = options.summaryOnly === true;
  const needSecondaryGit = !summaryOnly || blocks.length > 1;
  const curRes = needSecondaryGit ? runGit(absRoot, ["rev-parse", "--abbrev-ref", "HEAD"]) : { ok: false, stdout: "" };
  let currentBranch = curRes.ok && curRes.stdout !== "HEAD" ? curRes.stdout : null;
  const mergedSet = needSecondaryGit ? getMergedBranches(absRoot, config.mainBranch) : new Set();
  const meta = Object.assign(Object.create(null),readWorktreeMetadata(absRoot));
  for (const task of registry(absRoot)) if (!task.archivedAt) meta[task.branch]=task;

  const absRootReal = fs.existsSync(absRoot) ? canon(absRoot) : absRoot;

  const worktrees = [];
  for (const block of blocks) {
    let wtPath = "";
    let head = "";
    let branch = null;
    let detached = false;
    let bare = false;
    for (const line of block.split("\0")) {
      if (line.startsWith("worktree ")) wtPath = line.slice("worktree ".length);
      else if (line.startsWith("HEAD ")) head = line.slice("HEAD ".length).trim().slice(0, 12);
      else if (line.startsWith("branch refs/heads/")) branch = line.slice("branch refs/heads/".length).trim();
      else if (line === "detached") detached = true;
      else if (line === "bare") bare = true;
    }
    if (!wtPath || bare) continue;
    const wtReal = fs.existsSync(wtPath) ? canon(wtPath) : wtPath;
    if (currentBranch === null && wtReal === absRootReal && branch) currentBranch = branch;
    const isMainWorktree = block === blocks[0];
    const isMainBranch = branch === config.mainBranch;
    const isEnvBranch = !isMainBranch && protectedBranch(config, branch);
    const isCscBranch = Boolean(branch && CSC_BRANCH_RE.test(branch));

    const inspectWt = !(summaryOnly && isMainWorktree);
    const metaEntry = branch ? meta[branch] : undefined;
    const mergedToMain = Boolean(branch && !isMainBranch && !isEnvBranch && mergedSet.has(branch));
    const stRes = inspectWt && fs.existsSync(wtPath) ? runGit(wtPath, ["status", "--porcelain"]) : { ok: fs.existsSync(wtPath), stdout: "" };
    const dirtyCount = inspectWt && stRes.ok && stRes.stdout
      ? stRes.stdout.split(/\r?\n/u).filter((l) => l.trim()).length
      : 0;
    const needLog = inspectWt && (!summaryOnly || (!mergedToMain && !metaEntry?.topic));
    const logRes = needLog && fs.existsSync(wtPath) ? runGit(wtPath, ["log", "-1", "--format=%s"]) : { ok: false, stdout: "" };
    const lastSubject = logRes.ok ? logRes.stdout : "";

    // Never mark envBranches (test/pre) or mainBranch or dirty worktrees as cleanup-eligible.
    const cleanupEligible = Boolean(
      branch
      && stRes.ok && wtReal !== absRootReal && !isMainWorktree
      && !isMainBranch
      && !isEnvBranch
      && mergedToMain
      && dirtyCount === 0,
    );

    worktrees.push({
      path: wtReal,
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
      taskId: metaEntry?.taskId,
      updatedAt: metaEntry?.updatedAt,
      available: stRes.ok,
      demandType: metaEntry?.demandType || "",
      mergedToMain,
      cleanupEligible,
    });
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
  const slug = String(topic || '')
    .toLowerCase()
    .replace(/[^a-z0-9\p{Script=Han}]+/gu, '-')
    .replace(/^-+|-+$/gu, "")
    .slice(0, 40);
  return slug || 'task';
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
  const group = String(options.group || "").trim();

  // Resolve isolation mode: explicit option > env > .super-code/policy.json > config.isolation > "auto"
  let policyIsolation = "";
  try {
    const policyPath = path.join(absRoot, ".super-code", "policy.json");
    if (fs.existsSync(policyPath)) {
      const parsedPolicy = JSON.parse(fs.readFileSync(policyPath, "utf8"));
      if (typeof parsedPolicy?.git?.isolation === "string") policyIsolation = parsedPolicy.git.isolation;
    }
  } catch { /* ignore malformed policy */ }
  const rawIsolation = String(options.isolation || process.env.SC_GIT_ISOLATION || policyIsolation || config.isolation || "auto").trim().toLowerCase();
  const isolation = ["auto", "branch", "worktree"].includes(rawIsolation) ? rawIsolation : "auto";

  if (!specifiedBranch && group) {
    const normalizedGroupBranch = /^(?:feat|fix|hotfix|refactor|docs)\//u.test(group)
      ? group
      : `${workflow.prefix.replace(/csc-$/u, "")}${slugifyTopic(group)}`;
    const existingWt = worktrees.find((w) => w.branch === normalizedGroupBranch || (w.branch && w.branch.endsWith(`-${slugifyTopic(group)}`)));
    if (existingWt) {
      return {
        action: existingWt.branch === currentBranch ? "reuse_current" : "reuse_existing_worktree",
        branch: existingWt.branch,
        worktreePath: existingWt.path,
        group,
        isolation,
        workflow,
        config,
        reason: `问题组 ${group} 命中已有分支/worktree（${existingWt.branch}），直接复用保持同分支对齐`,
      };
    }
    const localRef = runGit(absRoot, ["show-ref", "--verify", "--quiet", `refs/heads/${normalizedGroupBranch}`]);
    if (localRef.ok || isolation === "branch") {
      return {
        action: "checkout_branch",
        branch: normalizedGroupBranch,
        baseBranch: workflow.base,
        worktreePath: absRoot,
        group,
        isolation,
        workflow,
        config,
        reason: localRef.ok
          ? `问题组 ${group} 命中已有本地分支 ${normalizedGroupBranch}，直接切分支复用`
          : `问题组 ${group} 按纯分支模式（isolation=branch）在当前目录使用统一分支 ${normalizedGroupBranch}`,
      };
    }
    return {
      action: "create_worktree",
      branch: normalizedGroupBranch,
      baseBranch: workflow.base,
      worktreePath: path.join(path.resolve(absRoot, config.worktreeRoot), slugifyTopic(group)),
      promoteChain: workflow.promote,
      group,
      isolation,
      workflow,
      config,
      reason: `问题组 ${group} 新建统一分支 ${normalizedGroupBranch}（同组多子仓复用同一分支名）`,
    };
  }

  if (!specifiedBranch && options.ticket) {
    const tasks=registry(absRoot).filter(t=>!t.archivedAt && t.ticket===options.ticket);
    if (tasks.length===1) return resolveBranchDecision(repoRoot,{...options,branch:tasks[0].branch});
    if (tasks.length>1) return {action:"choose",candidates:tasks.map(t=>t.branch),reason:"Multiple tasks for ticket"};
  }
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

  if (!config.mainBranch && !CSC_BRANCH_RE.test(currentBranch)) {
    return { action: 'choose', candidates: [], reason: 'Configure git.branchRoles.trunk.branch' };
  }
  const onFeatureBranch = currentBranch && !protectedBranch(config, currentBranch);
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
    const matches=[];
    let bestScore = 0;
    for (const wt of worktrees) {
      if (!wt.branch || wt.isMainBranch || wt.isEnvBranch || (wt.mergedToMain && !wt.dirtyCount && !wt.taskId)) continue;
      if (wt.topic === topic || (wt.branch.toLowerCase().includes(topicSlug) && topicSlug !== "task")) {
        matches.push(wt.branch);
        best = wt;
        bestScore = 1;
        continue;
      }
      const wtTokens = new Set(tokenizeTopic(`${wt.branch} ${wt.topic} ${wt.lastSubject}`));
      if (topicTokens.length > 0 && wtTokens.size > 0) {
        const overlap = topicTokens.filter((t) => wtTokens.has(t)).length;
        const score = overlap / Math.max(1, Math.min(topicTokens.length, wtTokens.size));
        if (overlap >= 1 && score >= 0.5) matches.push(wt.branch);
        if (overlap >= 1 && score >= 0.5 && score > bestScore) {
          best = wt;
          bestScore = score;
        }
      }
    }
    if (matches.length>1) return {action:"choose",candidates:matches,reason:"Multiple candidates; specify --branch"};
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

  // Prevent fragmenting one problem group across multiple worktrees/branches:
  // when already on main and unmerged active dev worktree(s) exist, prefer reusing
  // unless caller explicitly asks for a new branch via --new (forceNew: true).
  if (!options.forceNew) {
    const activeDev = worktrees.filter(
      (wt) => !wt.isMainWorktree && wt.branch && !wt.isMainBranch && !wt.isEnvBranch && (!wt.mergedToMain || wt.dirtyCount > 0),
    );
    if (activeDev.length === 1) {
      const sole = activeDev[0];
      return {
        action: "reuse_existing_worktree",
        branch: sole.branch,
        worktreePath: sole.path,
        reuseReason: "sole_active_worktree",
        workflow,
        config,
        reason: `当前仓库已有 1 个活跃未合并开发 worktree（${sole.branch} @ ${sole.path}），默认复用同一分支避免同一问题组碎片化；如确需独立新分支请传 --new`,
      };
    }
    if (activeDev.length > 1) {
      return {
        action: "choose",
        candidates: activeDev.map((w) => w.branch),
        worktrees: activeDev.map((w) => ({ branch: w.branch, path: w.path, topic: w.topic })),
        reason: "存在多个活跃未合并开发 worktree，请指定 --branch 复用同一问题组分支，或显式传 --new 创建独立新分支",
      };
    }
  }

  const now = new Date();
  const date = [now.getFullYear(), now.getMonth() + 1, now.getDate()]
    .map(value => String(value).padStart(2, '0')).join('');
  const ticket = config.includeTicketInBranch && options.ticket ? slugifyTopic(options.ticket) : '';
  const stem = [date, ticket, slugifyTopic(topic || demandType)].filter(Boolean).join('-');
  const refs = runGit(absRoot, ['for-each-ref', '--format=%(refname)', 'refs/heads', 'refs/remotes']);
  const taken = new Set(refs.stdout.split('\n').map(ref => ref.replace(/^refs\/(?:heads|remotes\/[^/]+)\//u, '')));
  for (const task of registry(absRoot)) taken.add(task.branch);
  let slug = stem;
  let suffix = 2;
  const parent = path.resolve(absRoot, config.worktreeRoot);
  while (taken.has(workflow.prefix + slug) || fs.lstatSync(path.join(parent, slug), { throwIfNoEntry: false })) {
    slug = stem + '-' + suffix++;
  }
  const newBranch = workflow.prefix + slug;
  const newPath = path.join(parent, slug);
  if (isolation === "branch") {
    return {
      action: "checkout_branch",
      branch: newBranch,
      baseBranch: workflow.base,
      worktreePath: absRoot,
      promoteChain: workflow.promote,
      isolation,
      workflow,
      config,
      reason: `当前配置为纯分支模式（isolation=branch），在当前目录从 ${workflow.base} 切出分支 ${newBranch}（不建 .worktrees）`,
    };
  }
  return {
    action: "create_worktree",
    branch: newBranch,
    baseBranch: workflow.base,
    worktreePath: newPath,
    promoteChain: workflow.promote,
    isolation,
    workflow,
    config,
    reason: `当前位于 ${currentBranch || "detached HEAD"}，按 ${demandType} 工作流从 ${workflow.base} 切隔离分支 ${newBranch}`,
  };
}

function branchTopicSuffix(branch) {
  return String(branch || "").replace(/^(?:origin\/)?(?:feat|fix|hotfix|refactor|docs)\/(?:csc-)?(?:\d{8}-)?/iu, "");
}

/** Detect near-name sibling branches (e.g. `feat/foo` vs `feat/csc-foo`) with divergence. */
export function detectNearBranchDivergence(repoRoot, targetBranch) {
  if (!targetBranch) return [];
  const suffix = branchTopicSuffix(targetBranch);
  if (!suffix || suffix.length < 4) return [];
  const res = runGit(repoRoot, ["for-each-ref", "--format=%(refname:short)", "refs/heads", "refs/remotes/origin"]);
  if (!res.ok || !res.stdout) return [];
  const warnings = [];
  const baseRef = runGit(repoRoot, ["rev-parse", "--verify", targetBranch]).ok ? targetBranch : "HEAD";
  for (const cand of res.stdout.split(/\r?\n/u).map((s) => s.trim()).filter(Boolean)) {
    if (cand === targetBranch || cand === `origin/${targetBranch}` || cand.endsWith("/HEAD")) continue;
    if (branchTopicSuffix(cand) !== suffix) continue;
    const cnt = runGit(repoRoot, ["rev-list", "--left-right", "--count", `${baseRef}...${cand}`]);
    if (!cnt.ok) continue;
    const [ahead, behind] = cnt.stdout.split(/\s+/u).map(Number);
    if ((ahead || 0) > 0 || (behind || 0) > 0) {
      warnings.push({ branch: cand, ahead: ahead || 0, behind: behind || 0 });
    }
  }
  return warnings.slice(0, 3);
}

/** Execute a resolved branch/worktree decision in one step (`--apply`). */
export function applyBranchDecision(repoRoot, decision, options = {}) {
  const absRoot = path.resolve(repoRoot);
  if (!decision || !["create_worktree", "checkout_branch", "create_branch"].includes(decision.action)) {
    return { ...decision, applied: false, reused: true };
  }
  const branch = decision.branch;
  const baseBranch = decision.baseBranch || "HEAD";
  const branchExists = runGit(absRoot, ["show-ref", "--verify", `refs/heads/${branch}`]).ok;

  if (decision.action === "create_worktree") {
    const wtPath = decision.worktreePath;
    fs.mkdirSync(path.dirname(wtPath), { recursive: true });
    const args = branchExists
      ? ["worktree", "add", wtPath, branch]
      : ["worktree", "add", "-b", branch, wtPath, baseBranch];
    const addRes = runGit(absRoot, args);
    if (!addRes.ok) throw new Error(`git worktree add failed: ${addRes.stderr}`);
    register(absRoot, { branch, worktreePath: wtPath, topic: options.topic || options.group || branch, demandType: options.demandType || "feature" });
    return { ...decision, applied: true, reused: false };
  }

  const coArgs = branchExists ? ["checkout", branch] : ["checkout", "-b", branch, baseBranch];
  const coRes = runGit(absRoot, coArgs);
  if (!coRes.ok) throw new Error(`git checkout failed: ${coRes.stderr}`);
  register(absRoot, { branch, worktreePath: absRoot, topic: options.topic || options.group || branch, demandType: options.demandType || "feature" });
  return { ...decision, applied: true, reused: false };
}

/**
 * Resolve branch/worktree alignment across a multi-repo parent workspace (e.g. `eval-all/`
 * containing independent child Git repos) when the parent itself is not a Git repository.
 */
export function resolveMultiRepoDecision(workspaceRoot, options = {}) {
  const absRoot = path.resolve(workspaceRoot);
  if (fs.existsSync(path.join(absRoot, ".git"))) {
    const decision = resolveBranchDecision(absRoot, options);
    const divergenceWarnings = detectNearBranchDivergence(absRoot, decision.branch);
    const finalDecision = options.apply === true ? applyBranchDecision(absRoot, decision, options) : decision;
    return { multiRepo: false, decision: { ...finalDecision, ...(divergenceWarnings.length ? { divergenceWarnings } : {}) } };
  }
  const requestedRepos = Array.isArray(options.repos) && options.repos.length > 0
    ? new Set(options.repos.map((r) => String(r).trim()).filter(Boolean))
    : null;
  const childRepos = [];
  const skippedRepos = [];
  try {
    for (const entry of fs.readdirSync(absRoot, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      if (!entry.isDirectory() || entry.name.startsWith(".")) continue;
      const childPath = path.join(absRoot, entry.name);
      if (!fs.existsSync(path.join(childPath, ".git"))) continue;
      if (requestedRepos && !requestedRepos.has(entry.name)) {
        skippedRepos.push(entry.name);
        continue;
      }
      const decision = resolveBranchDecision(childPath, options);
      if (options.apply === true && !requestedRepos) {
        const st = runGit(childPath, ["status", "--porcelain"]);
        const isDirty = Boolean(st.ok && st.stdout.trim());
        const isExisting = !["create_worktree", "checkout_branch", "create_branch"].includes(decision.action);
        if (!isDirty && !isExisting) {
          skippedRepos.push(entry.name);
          continue;
        }
      }
      const divergenceWarnings = detectNearBranchDivergence(childPath, decision.branch);
      const applied = options.apply === true ? applyBranchDecision(childPath, decision, options) : decision;
      childRepos.push({
        name: entry.name,
        path: childPath,
        action: applied.action,
        branch: applied.branch ?? null,
        worktreePath: applied.worktreePath ?? childPath,
        applied: Boolean(applied.applied),
        reason: applied.reason,
        ...(divergenceWarnings.length ? { divergenceWarnings } : {}),
      });
    }
  } catch (error) {
    const applied = childRepos.filter(repo => repo.applied).map(repo => repo.name);
    throw new Error(`Workspace resolution failed (already applied: ${applied.join(', ') || 'none'}): ${error.message}`, { cause: error });
  }
  if (childRepos.length === 0 && skippedRepos.length === 0) {
    return { multiRepo: false, decision: resolveBranchDecision(absRoot, options) };
  }
  return {
    multiRepo: true,
    root: absRoot,
    group: options.group || null,
    branch: options.branch || null,
    repos: childRepos,
    ...(skippedRepos.length ? { skippedRepos } : {}),
  };
}

/**
 * Safely inspect or clean up a development worktree & local branch after merge to mainBranch.
 * Refuses to delete mainBranch, envBranches (test/pre), dirty worktrees, or unmerged branches
 * even with `force: true`. Default mode respects `cleanupOnMainMerge` ("ask" unless `--apply`).
 */
export function cleanupMergedWorktree(repoRoot, targetBranch, options = {}) {
  const absRoot = path.resolve(repoRoot);
  const state = listActiveWorktrees(absRoot, options);
  const { config, worktrees } = state;
  const apply = options.apply === true;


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

  if (protectedBranch(config, targetBranch)) {
    return { ok: false, action: "refused", message: `CLEANUP_REFUSED | protected main/env branch: ${targetBranch}` };
  }
  const wt = worktrees.find((w) => w.branch === targetBranch);
  if (wt && (wt.isMainWorktree || !wt.available || wt.branch === state.currentBranch)) {
    return { ok: false, action: "refused", message: `CLEANUP_REFUSED | cannot remove main repository worktree (${targetBranch})` };
  }
  if (wt && wt.dirtyCount > 0) {
    return { ok: false, action: "refused", message: `CLEANUP_REFUSED | worktree has ${wt.dirtyCount} uncommitted change(s)` };
  }
  const merged = getMergedBranches(absRoot, config.mainBranch).has(targetBranch);
  if (!merged) {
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

  const upstream=runGit(absRoot,["rev-parse","--verify",config.mainBranch+"@{upstream}"]);
  if (!upstream.ok && runGit(absRoot,["config","--get","branch."+config.mainBranch+".remote"]).ok) {
    return {ok:false,action:"refused",message:"CLEANUP_REFUSED | upstream unavailable"};
  }
  if (upstream.ok && !runGit(absRoot,["merge-base","--is-ancestor","refs/heads/"+targetBranch,upstream.stdout]).ok) {
    return {ok:false,action:"refused",message:"CLEANUP_REFUSED | not in tracked upstream"};
  }
  try {
    return archiveBeforeRemoval(absRoot,targetBranch,wt,config.mainBranch,()=>{
  if (wt) {
    const rmWt = runGit(absRoot, ["worktree", "remove", wt.path]);
    if (!rmWt.ok) {
      return { ok: false, action: "failed", message: `CLEANUP_FAILED | git worktree remove: ${rmWt.stderr}` };
    }
    try { cleanupWorktreeSlot(absRoot, wt.path); } catch { /* best-effort */ }
  }
  const rmBr = runGit(absRoot, ["branch", "-d", "--", targetBranch]);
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
    });
  } catch (error) {
    return {ok:false,action:"refused",message:"CLEANUP_REFUSED | "+error.message};
  }
}

/** Compact 1-3 line summary for `session-start.mjs` so fresh sessions recognize active worktrees. */
export function summarizeActiveWorktrees(repoRoot, options = {}) {
  const state = listActiveWorktrees(repoRoot, { ...options, summaryOnly: true });
  if (!state.isGitRepo) return "";
  const lines = [];
  const history = taskList(repoRoot,state.worktrees);
  const recent = history.filter(t=>!t.archivedAt).slice(0,3);
  for (const t of recent) lines.push([t.taskId,t.branch,t.missing?"missing":t.dormant?"dormant":"active",
    t.occupied?"leased":"",t.progress,t.next,t.snapshot?.skipped?"partial checkpoint":""].filter(Boolean).join(" | ").slice(0,230));
  const archived=history.filter(t=>t.archivedAt).slice(0,2);
  for (const t of archived) lines.push(["Archived",t.taskId,t.branch,t.archivedAt].join(" | "));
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

export function protectedBranch(config, branch) {
  return Boolean(branch && (branch.startsWith('release/') ||
    config.protectedBranches.includes(branch)));
}
