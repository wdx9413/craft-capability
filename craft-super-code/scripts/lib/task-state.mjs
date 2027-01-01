import { coverageForPath, projectPolicy } from './project-policy.mjs';
import { baselineProblem } from './source-baseline.mjs';
import { recordRepair } from './repair-budget.mjs';
import { readEvidence } from './report.mjs';
import { targets } from './progress.mjs';
import { inspectStages } from './lifecycle.mjs';
import { productStatus } from './delivery.mjs';
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { classifyChangedFiles, computeTargetFingerprint } from "./diff-fingerprint.mjs";
import { findRuntimeFile, resolveRuntimeTmpDir } from "./runtime-paths.mjs";
import { settleTaskContext } from './context-settlement.mjs';

// Compare counts before rounding for display. Divide last so 161/250 meets 64.4%.
export function meetsThreshold(covered, total, threshold) {
  return total === 0 || covered * 100 / total >= threshold;
}

export const TASK_STATE_SCHEMA = "super-code.task-state.v1";
export const ACTIVE_TASK_SCHEMA = "super-code.active-task.v1";
export const TASK_GATE_SCHEMA = "super-code.task-gate.v1";
export const TASK_TTL_MS = 24 * 60 * 60 * 1000;
export const EVIDENCE_STATUSES = ["pass", "fail", "unverified", "not_applicable"];
export const DELIVERY_STATUSES = ["pending", "passed", "failed", "handed_off"];

const COVERAGE_TOOLING_FILES = [
  "package.json",
  "pyproject.toml",
  "pytest.ini",
  "pom.xml",
  "go.mod",
  "build.gradle",
  "build.gradle.kts",
];

const TEST_FILE_RE = /(?:^|\/)(?:tests?|__tests__|spec|specs)\/|(?:^|\/)test-[^/]+$|\.(?:test|spec)\.[^.]+$|_test\.go$|Test\.java$/iu;
const HIGH_RISK_PATH_RE = /(?:^|\/)(?:auth|security|crypto|secret|token|permission|rbac|acl|payment|billing|sql|ddl|migration|migrations|schema|hook|hooks|guard|policy|prisma|dbproxy)[^/]*|(?:^|\/).*\.sql$/iu;

function countChangedLines(root, fp) {
  let args;
  if (fp.scope === "staged") {
    args = ["diff", "--cached", "--numstat", fp.baseSha || "HEAD"];
  } else if (fp.scope === "commit") {
    args = ["diff", "--numstat", fp.baseSha || "HEAD~1", fp.targetRef || "HEAD"];
  } else {
    args = ["diff", "--numstat", "HEAD"];
  }
  const res = spawnSync("git", args, { cwd: root, encoding: "utf8", timeout: 3_000, windowsHide: true });
  if (res.error || res.status !== 0) return Number.POSITIVE_INFINITY;
  let total = 0;
  const seen = new Set();
  for (const line of String(res.stdout || "").split(/\r?\n/u)) {
    if (!line.trim()) continue;
    const parts = line.split("\t");
    if (parts.length < 3) continue;
    const add = Number(parts[0]);
    const del = Number(parts[1]);
    if (Number.isFinite(add)) total += add;
    if (Number.isFinite(del)) total += del;
    seen.add(parts.slice(2).join("\t"));
  }
  for (const rel of fp.files || []) {
    if (seen.has(rel)) continue;
    try {
      const full = path.join(root, rel);
      const stat = fs.lstatSync(full, { throwIfNoEntry: false });
      if (stat && stat.isFile() && stat.size <= 512 * 1024) {
        total += fs.readFileSync(full, "utf8").split(/\r?\n/u).length;
      }
    } catch {
      return Number.POSITIVE_INFINITY;
    }
  }
  return total;
}

function readJsonSafe(filePath) {
  if (!fs.existsSync(filePath)) return null;
  try {
    const parsed = JSON.parse(fs.readFileSync(filePath, "utf8"));
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function writeJsonAtomic(filePath, data) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmpPath, `${JSON.stringify(data, null, 2)}\n`, { mode: 0o600, flag: 'wx', flush: true });
  fs.renameSync(tmpPath, filePath);
}

export function sanitizeTaskId(taskId) {
  const id = String(taskId ?? "");
  if (!/^[\w-][\w.-]{0,127}$/u.test(id)) throw new Error("invalid task id");
  return id;
}

export function getCurrentBranch(root) {
  const res = spawnSync("git", ["rev-parse", "--abbrev-ref", "HEAD"], {
    cwd: root,
    encoding: "utf8",
    timeout: 3_000,
    windowsHide: true,
  });
  if (res.error || res.status !== 0) return null;
  return res.stdout.trim() || null;
}

export function getHeadSha(root) {
  const res = spawnSync("git", ["rev-parse", "--verify", "HEAD"], {
    cwd: root,
    encoding: "utf8",
    timeout: 3_000,
    windowsHide: true,
  });
  if (res.error || res.status !== 0) return null;
  return res.stdout.trim() || null;
}

export function getTaskDir(root, taskId, { deferCreate = false } = {}) {
  const base = resolveRuntimeTmpDir(root, { deferCreate });
  let cursor = base;
  for (const part of ["tasks", sanitizeTaskId(taskId)]) {
    cursor = path.join(cursor, part);
    if (fs.lstatSync(cursor, { throwIfNoEntry: false })?.isSymbolicLink()) throw new Error("Unsafe task directory");
  }
  return cursor;
}

// Bind exactly what a reviewer may see, without persisting the plan's raw classification keywords.
export function reviewBinding({ taskId, branch, planHash, planVersion, planSummary, constraints, scopeFiles, acceptanceItems, requirementsBaseline }) {
  return createHash('sha256').update(JSON.stringify([taskId, branch, planHash, planVersion,
    planSummary, constraints, scopeFiles, acceptanceItems, requirementsBaseline])).digest('hex');
}

export function computePlanHash({
  planSummary = "",
  files = [],
  keywords = [],
  checks = [],
  thresholds,
  configuration,
  requirementsBaseline,
  constraints = [],
  acceptanceItems = [],
  publicApiChange = false,
  stateOrConcurrency = false,
} = {}) {
  const canonical = {
    ...(configuration ? {configuration} : {}),
    ...(requirementsBaseline ? { requirementsBaseline } : {}),
    ...(constraints.length ? { constraints: [...new Set(constraints)].sort() } : {}),
    planSummary: String(planSummary || "").trim(),
    files: [...new Set((Array.isArray(files) ? files : []).map((f) => String(f).replace(/\\/gu, "/").trim()).filter(Boolean))].sort(),
    keywords: [...new Set((Array.isArray(keywords) ? keywords : []).map((k) => String(k).trim().toLowerCase()).filter(Boolean))].sort(),
    checks: [...new Set(checks)].sort(),
    ...(thresholds && (thresholds.lineThreshold !== 100 || thresholds.branchThreshold !== 100) ? { thresholds } : {}),
    acceptanceItems: [...new Set((Array.isArray(acceptanceItems) ? acceptanceItems : []).map((a) => String(a).trim()).filter(Boolean))].sort(),
    publicApiChange: publicApiChange === true,
    stateOrConcurrency: stateOrConcurrency === true,
  };
  return createHash("sha256").update(JSON.stringify(canonical)).digest("hex").slice(0, 16);
}

export function generateTaskId(root, branch, seed = "") {
  const payload = `${path.resolve(root)}\0${branch || "detached"}\0${seed || "task"}`;
  return `task-${createHash("sha256").update(payload).digest("hex").slice(0, 10)}`;
}

export function hasCoverageTooling(root) {
  for (const name of COVERAGE_TOOLING_FILES) {
    if (fs.existsSync(path.join(root, name))) return true;
  }
  try {
    const entries = fs.readdirSync(root);
    return entries.some((name) => name.startsWith("jest.config.") || name.startsWith("vitest.config."));
  } catch {
    return false;
  }
}

function evaluateTaskFreshness(task, { currentBranch, nowMs, ttlMs }) {
  const staleReasons = [];
  if (task.branch && currentBranch && task.branch !== currentBranch) {
    staleReasons.push("branch_mismatch");
  }
  const tsStr = task.approvedAt || task.updatedAt || task.at || null;
  if (tsStr !== null) {
    const ts = Date.parse(String(tsStr));
    if (!Number.isFinite(ts) || nowMs - ts > ttlMs || nowMs - ts < -60_000) {
      staleReasons.push("expired_ttl");
    }
  }
  const planChanged = Boolean(
    task.planHash
    && (
      (task.approvedPlanHash && task.planHash !== task.approvedPlanHash)
      || (task.approved === true && !task.approvedPlanHash && task.schema === TASK_STATE_SCHEMA)
    ),
  );
  const stale = staleReasons.length > 0;
  const effectiveApproved = Boolean(task.approved === true && !stale && !planChanged);
  return { stale, staleReasons, planChanged, effectiveApproved };
}

/**
 * Read active or explicit task state. Falls back to legacy `.craft/tmp/task-gate.json`
 * when no `active-task.json` exists. Missing, stale, or branch-mismatched state is
 * NEVER treated as approved (`effectiveApproved: false`).
 */
export function readTaskState(root, options = {}) {
  const resolvedRoot = path.resolve(root);
  const nowMs = options.nowMs ?? Date.now();
  const ttlMs = options.ttlMs ?? TASK_TTL_MS;
  const currentBranch = options.currentBranch !== undefined ? options.currentBranch : getCurrentBranch(resolvedRoot);
  let task = null;
  let source = "none";
  let taskId = options.taskId ? sanitizeTaskId(options.taskId) : null;

  if (taskId) {
    task = readJsonSafe(path.join(getTaskDir(resolvedRoot, taskId, {deferCreate:true}), "state.json"))
      || readJsonSafe(path.join(resolvedRoot, ".craft", "tmp", "tasks", taskId, "state.json"));
    if (task) source = "task";
  } else {
    const active = readJsonSafe(findRuntimeFile(resolvedRoot, "active-task.json"));
    if (active && typeof active.taskId === "string" && active.taskId.trim()) {
      taskId = sanitizeTaskId(active.taskId);
      task = readJsonSafe(path.join(getTaskDir(resolvedRoot, taskId, {deferCreate:true}), "state.json"))
        || readJsonSafe(path.join(resolvedRoot, ".craft", "tmp", "tasks", taskId, "state.json"));
      if (task) source = "task";
    }
    if (!task) {
      const legacy = readJsonSafe(findRuntimeFile(resolvedRoot, "task-gate.json"));
      if (legacy) {
        task = legacy;
        source = "legacy";
        taskId = typeof legacy.taskId === "string" && legacy.taskId.trim() ? sanitizeTaskId(legacy.taskId) : null;
      }
    }
  }

  if (!task) {
    return {
      exists: false,
      source: "none",
      taskId: null,
      task: null,
      currentBranch,
      stale: false,
      staleReasons: [],
      planChanged: false,
      effectiveApproved: false,
    };
  }

  const freshness = evaluateTaskFreshness(task, { currentBranch, nowMs, ttlMs });
  if (task.configuration && JSON.stringify(task.configuration) !==
      JSON.stringify(projectPolicy(resolvedRoot, {}, task.configuration, true))) {
    freshness.planChanged = true;
    freshness.effectiveApproved = false;
    freshness.staleReasons.push('configuration_changed');
  }
  return {
    exists: true,
    source,
    taskId,
    task,
    currentBranch,
    ...freshness,
  };
}

/**
 * Create or update per-worktree task state, active pointer, and backward-compatible
 * `.craft/tmp/task-gate.json` mirror. A material plan change (`planHash !== prev.planHash`)
 * increments `planVersion` and reopens plan approval unless explicitly approved in this call.
 */
export function writeTaskState(root, input, options = {}) {
  const resolvedRoot = path.resolve(root);
  const nowIso = options.nowIso || new Date().toISOString();
  const branch = input.branch !== undefined ? input.branch : getCurrentBranch(resolvedRoot);
  const currentHead = input.baseSha !== undefined ? input.baseSha : getHeadSha(resolvedRoot);

  const tmpDir = resolveRuntimeTmpDir(resolvedRoot);
  const existingActive = !input.taskId ? readTaskState(resolvedRoot, { currentBranch: branch }) : null;
  let taskId;
  if (input.taskId) {
    taskId = sanitizeTaskId(input.taskId);
  } else if (existingActive && existingActive.exists && existingActive.taskId && !existingActive.stale) {
    taskId = existingActive.taskId;
  } else {
    taskId = generateTaskId(resolvedRoot, branch, input.planHash || input.planSummary || (input.scopeFiles || []).join(","));
  }

  const taskDir = getTaskDir(resolvedRoot, taskId);
  const prev = readJsonSafe(path.join(taskDir, "state.json"));
  const nextPlanHash = input.planHash || computePlanHash({
    planSummary: input.planSummary,
    files: input.scopeFiles || input.files || [],
    keywords: input.keywords || [],
    thresholds: input.thresholds ?? prev?.thresholds,
    configuration: input.configuration ?? prev?.configuration,
    requirementsBaseline: input.requirementsBaseline ?? prev?.requirementsBaseline,
    checks: input.checks ?? prev?.checks ?? [],
    constraints: input.constraints ?? prev?.constraints ?? [],
    acceptanceItems: input.acceptanceItems || [],
    publicApiChange: input.publicApiChange,
    stateOrConcurrency: input.stateOrConcurrency,
  });

  const planChanged = Boolean(prev && prev.planHash && prev.planHash !== nextPlanHash);
  const planVersion = prev ? (planChanged ? (prev.planVersion || 1) + 1 : (prev.planVersion || 1)) : 1;

  let approved;
  let approvedPlanHash = prev?.approvedPlanHash || null;
  if (options.approvePlan === true || input.approved === true) {
    approved = true;
    approvedPlanHash = nextPlanHash;
  } else if (planChanged) {
    // Material plan change reopens ONLY affected plan approval.
    approved = false;
  } else if (input.approved === false) {
    approved = false;
  } else {
    approved = Boolean(prev?.approved && approvedPlanHash === nextPlanHash);
  }

  const state = {
    schema: TASK_STATE_SCHEMA,
    taskId,
    planVersion,
    planHash: nextPlanHash,
    thresholds: input.thresholds ?? prev?.thresholds,
    configuration: input.configuration ?? prev?.configuration,
    requirementsBaseline: input.requirementsBaseline ?? prev?.requirementsBaseline,
    lifecycle: input.lifecycle ?? prev?.lifecycle,
    strictLifecycle: input.strictLifecycle ?? prev?.strictLifecycle,
    retrospective: planChanged ? ['replan'] : prev?.retrospective,
    repair: planChanged ? undefined : prev?.repair,
    approvedPlanHash,
    approvedAt: approved ? nowIso : null,
    gate: input.gate || prev?.gate || "plan",
    mode: input.mode || prev?.mode || "auto",
    action: input.action || prev?.action || (approved ? "IMPLEMENT" : "WAIT_PLAN"),
    checks: input.checks ?? prev?.checks ?? [],
    approved,
    scopeFiles: Array.isArray(input.scopeFiles) ? input.scopeFiles : (Array.isArray(input.files) ? input.files : (prev?.scopeFiles || [])),
    acceptanceItems: Array.isArray(input.acceptanceItems) ? input.acceptanceItems : (prev?.acceptanceItems || []),
    originalObjective: prev?.originalObjective || prev?.planSummary || input.planSummary || '',
    constraints: input.constraints ?? prev?.constraints ?? [],
    planSummary: input.planSummary !== undefined ? String(input.planSummary) : (prev?.planSummary || ""),
    branch,
    baseSha: prev?.baseSha || currentHead || null,
    requireCoverage: input.requireCoverage !== undefined ? Boolean(input.requireCoverage) : Boolean(prev?.requireCoverage),
    deliveryStatus: input.deliveryStatus || prev?.deliveryStatus || "pending",
    evidence: prev?.evidence || { verify: null, coverage: null, review: null },
    updatedAt: nowIso,
  };

  if (approved) state.approvedSpecDigest = options.approvePlan === true || input.approved === true
    ? reviewBinding(state) : prev?.approvedSpecDigest;
  writeJsonAtomic(path.join(taskDir, "state.json"), state);
  writeJsonAtomic(path.join(tmpDir, "active-task.json"), {
    schema: ACTIVE_TASK_SCHEMA,
    taskId,
    branch,
    updatedAt: nowIso,
  });
  writeJsonAtomic(path.join(tmpDir, "task-gate.json"), {
    schema: TASK_GATE_SCHEMA,
    at: nowIso,
    updatedAt: nowIso,
    taskId,
    planVersion: state.planVersion,
    planHash: state.planHash,
    approvedPlanHash: state.approvedPlanHash,
    gate: state.gate,
    mode: state.mode,
    action: state.action,
    checks: state.checks,
    approved: state.approved,
    branch: state.branch,
    baseSha: state.baseSha,
    files: state.scopeFiles,
    acceptanceItems: state.acceptanceItems,
    requireCoverage: state.requireCoverage,
    deliveryStatus: state.deliveryStatus,
  });
  return state;
}

export function updateDeliveryStatus(root, deliveryStatus, options = {}) {
  const resolvedRoot = path.resolve(root);
  const stateInfo = readTaskState(resolvedRoot, { taskId: options.taskId });
  if (!stateInfo.exists) return null;
  const nowIso = options.nowIso || new Date().toISOString();
  const nextTask = { ...stateInfo.task, deliveryStatus, updatedAt: nowIso };
  const tmpDir = resolveRuntimeTmpDir(resolvedRoot);
  if (stateInfo.source === "task" && stateInfo.taskId) {
    writeJsonAtomic(path.join(getTaskDir(resolvedRoot, stateInfo.taskId), "state.json"), nextTask);
  }
  const legacyPath = findRuntimeFile(resolvedRoot, "task-gate.json");
  const legacy = readJsonSafe(legacyPath);
  if (legacy && (!stateInfo.taskId || !legacy.taskId || legacy.taskId === stateInfo.taskId)) {
    writeJsonAtomic(path.join(tmpDir, 'task-gate.json'), { ...legacy, deliveryStatus, updatedAt: nowIso });
    if (deliveryStatus === 'completed') settleTaskContext(resolvedRoot, stateInfo.taskId, process.env.SC_SESSION_ID);
  }
  return nextTask;
}

export function recordTaskEvidence(root, kind, receipt, options = {}) {
  const resolvedRoot = path.resolve(root);
  const tmpDir = resolveRuntimeTmpDir(resolvedRoot);
  const activeState = readTaskState(resolvedRoot, { taskId: options.taskId });
  const taskId = options.taskId ? sanitizeTaskId(options.taskId) : activeState.taskId;
  const branch = receipt.branch !== undefined ? receipt.branch : getCurrentBranch(resolvedRoot);
  const enriched = {
    ...receipt,
    planHash: activeState.task?.planHash,
    planVersion: activeState.task?.planVersion,
    ...(taskId && !activeState.exists && kind === 'verify' && { standalone: true }),
    ...(taskId ? { taskId } : {}),
    ...(branch ? { branch } : {}),
  };

  writeJsonAtomic(path.join(tmpDir, `${kind}-last.json`), enriched);
  if (taskId) {
    const taskDir = getTaskDir(resolvedRoot, taskId);
    const taskFile = path.join(taskDir, `${kind}-last.json`);
    writeJsonAtomic(taskFile, enriched);
    const statePath = path.join(taskDir, "state.json");
    const taskState = readJsonSafe(statePath);
    if (taskState) {
      const evidence = { ...(taskState.evidence || {}), [kind]: { path: path.relative(resolvedRoot, taskFile).replace(/\\/gu, "/"), status: enriched.status || null, diffHash: enriched.diffHash || null, at: enriched.at || new Date().toISOString() } };
      const deliveryStatus = kind === "verify" && enriched.exitCode === 3 ? "handed_off" : taskState.deliveryStatus;
      const retrospective = new Set(taskState.retrospective);
      if (receipt.ok === false || receipt.verdict === 'FINDINGS') retrospective.add(kind);
      const repair = recordRepair(taskState, kind, enriched);
      writeJsonAtomic(statePath, { ...taskState, repair, retrospective: [...retrospective], evidence, deliveryStatus });
    }
  }
  return enriched;
}

function readTaskFile(dir, name) {
  const info = fs.lstatSync(path.join(dir, name), { throwIfNoEntry: false });
  if (!info) return null;
  if (!info.isFile() || info.nlink !== 1) throw new Error('Unsafe task file');
  const data = readEvidence(dir, name, 8 * 1024 * 1024);
  try { return JSON.parse(data); } catch { throw new Error('Invalid task JSON'); }
}

export function readTaskEvidence(root, kind, options = {}) {
  const resolvedRoot = path.resolve(root);
  const taskId = options.taskId ? sanitizeTaskId(options.taskId) : null;
  if (taskId) {
    const dir = getTaskDir(resolvedRoot, taskId, { deferCreate: true });
    const before = fs.lstatSync(dir, { bigint: true, throwIfNoEntry: false });
    if (!before) return null;
    const perTask = readTaskFile(dir, `${kind}-last.json`);
    if (perTask?.taskId !== taskId) return null;
    const task = readTaskFile(dir, 'state.json');
    // Standalone verify has a task label for retest history, but no managed plan.
    if (!task) {
      if (kind !== 'verify' || perTask.standalone !== true || perTask.planHash !== undefined || perTask.planVersion !== undefined) return null;
    } else if (task.taskId !== taskId || !task.planHash || !Number.isSafeInteger(task.planVersion) || task.planVersion < 1 ||
        task.planHash !== perTask.planHash || task.planVersion !== perTask.planVersion) return null;
    // Re-resolve after both reads. An identical plan can exist in another worktree.
    if (dir !== getTaskDir(resolvedRoot, taskId, { deferCreate: true })) return null;
    const after = fs.lstatSync(dir, { bigint: true });
    return before.dev === after.dev && before.ino === after.ino ? perTask : null;
  }
  const legacy = readJsonSafe(findRuntimeFile(resolvedRoot, `${kind}-last.json`));
  if (!legacy) return null;

  return legacy;
}

export function bumpTaskReworkCounter(root, key, maxRounds, options = {}) {
  const resolvedRoot = path.resolve(root);
  const taskId = options.taskId ? sanitizeTaskId(options.taskId) : null;
  const counterPath = taskId
    ? path.join(getTaskDir(resolvedRoot, taskId), "stop-rework.json")
    : path.join(resolveRuntimeTmpDir(resolvedRoot), "stop-rework.json");
  const prev = readJsonSafe(counterPath);
  const count = prev && prev.key === key ? prev.count + 1 : 1;
  writeJsonAtomic(counterPath, { key, count, taskId, at: new Date().toISOString() });
  return count <= maxRounds;
}

export function clearTaskReworkCounter(root, options = {}) {
  const resolvedRoot = path.resolve(root);
  const taskId = options.taskId ? sanitizeTaskId(options.taskId) : null;
  const paths = [path.join(resolveRuntimeTmpDir(resolvedRoot), "stop-rework.json")];
  if (taskId) paths.push(path.join(getTaskDir(resolvedRoot, taskId), "stop-rework.json"));
  for (const p of paths) {
    if (fs.existsSync(p)) fs.rmSync(p, { force: true });
  }
}

export function resolveCoverageBase(root, ref) {
  const result = spawnSync('git', ['rev-parse', '--verify', '--quiet', '--end-of-options', `${ref}^{commit}`],
    { cwd: root, encoding: 'utf8', windowsHide: true, timeout: 3000 });
  return result.status === 0 ? result.stdout.trim() : null;
}

export function checkReceiptFreshness(receipt, { fp, currentBranch, taskId, root }) {
  const reasons = [];
  if (receipt.mutatedDuringRun === true || (receipt.beforeDigest && receipt.afterDigest && receipt.beforeDigest !== receipt.afterDigest)) {
    reasons.push("mutated_during_run");
  }
  if (receipt.taskId && taskId && sanitizeTaskId(receipt.taskId) !== sanitizeTaskId(taskId)) {
    reasons.push("task_mismatch");
  }
  if (receipt.branch && currentBranch && receipt.branch !== currentBranch) {
    reasons.push("branch_mismatch");
  }
  if (receipt.scope && receipt.scope !== fp.scope) {
    reasons.push("scope_mismatch");
  }
  // Older coverage receipts copied HEAD into baseSha even when diff used another ref.
  const customBase = receipt.base && receipt.base !== 'HEAD' && receipt.base !== fp.baseSha;
  if ((receipt.baseSha !== undefined && receipt.baseSha !== fp.baseSha) || receipt.base === null ||
      (customBase && fp.scope !== 'commit' && (!root || resolveCoverageBase(root, receipt.base) !== fp.baseSha))) {
    reasons.push('base_mismatch');
  }
  const recordedHash = receipt.diffHash ?? receipt.afterDigest ?? null;
  if (!recordedHash || !fp.digest || recordedHash !== fp.digest) {
    reasons.push("stale_diff_hash");
  }
  return { fresh: reasons.length === 0, reasons, recordedHash };
}

const coverageMetrics = ['lines', 'branches'];

function validCounts(row) {
  return coverageMetrics.every(key => {
    const item = row[key];
    return Number.isSafeInteger(item?.total) && Number.isSafeInteger(item.covered) &&
      item.covered >= 0 && item.covered <= item.total && item.status !== 'unverified';
  }) && row.lines.total > 0;
}

function meetsPair(row, thresholds) {
  return meetsThreshold(row.lines.covered, row.lines.total, thresholds.lineThreshold) &&
    meetsThreshold(row.branches.covered, row.branches.total, thresholds.branchThreshold);
}

export function hasBehavior(verify, taskState, fp) {
  return taskState.effectiveApproved && verify?.taskId === taskState.taskId && verify.ok === true && verify.diffHash === fp.digest &&
    verify.status === 'pass' && verify.exitCode === 0 && verify.checks?.tests === 'pass' && verify.checks.behavior === 'pass' &&
    verify.scope === fp.scope && verify.branch === fp.branch && verify.baseSha === fp.baseSha && fp.baseSha === taskState.task.baseSha &&
    checkReceiptFreshness(verify, { fp, currentBranch: fp.branch, taskId: taskState.taskId }).fresh;
}

// Recompute the decision on delivery: a stored waiver is never proof of a current assertion.
export function coverageDecision(report, config, { fp, taskState, verify }) {
  const incomplete = { status: 'unverified', reason: 'incomplete_coverage' };
  if (report.status === 'unverified' || report.missingDiffFiles?.length || report.missingFiles?.length || report.staleReports?.length ||
      report.missingLineData?.length || report.missingBranchData?.length) return incomplete;
  const files = classifyChangedFiles(null, { fingerprint: fp }).executableFiles;
  const excluded = new Set(Array.isArray(report.excluded) ? report.excluded : []);
  if (report.executedTests?.length && (!hasBehavior(verify,taskState,fp) || !Array.isArray(verify.behaviorLinks) ||
      !report.executedTests.every(test => verify.behaviorLinks.some(link => link.test === test && !excluded.has(link.file))))) return incomplete;
  if (report.status === 'not_applicable' && report.lines?.total === 0 && report.branches?.total === 0 && files.every(file => excluded.has(file))) {
    return { status: 'not_applicable', reason: 'no_executable_changes' };
  }
  if (!validCounts(report)) return incomplete;
  const groups = report.groups;
  const failed = { status: 'fail', reason: 'coverage_below_threshold' };
  const passed = { status: 'pass', reason: 'ok' };
  // Legacy aggregate receipts must clear every applicable floor, and never qualify for a waiver.
  if (groups === undefined) {
    if (report.thresholdMet !== undefined || config.riskPolicy.risk || Object.keys(config.riskPolicy.paths).length) return incomplete;
    return files.every(file => meetsPair(report, coverageForPath(config, file).thresholds)) ? passed : failed;
  }
  if (!Array.isArray(groups) || !groups.length || groups.some(g => !g || !validCounts(g) || !Array.isArray(g.files) || !g.files.length)) return incomplete;
  const measured = new Set(groups.flatMap(group => group.files));
  if (report.base !== null && files.some(file => !measured.has(file) && !excluded.has(file))) return incomplete;
  if (coverageMetrics.some(key => !Array.isArray(report[key].uncovered)) || [...measured].some(file => typeof file !== 'string')) return incomplete;
  if (coverageMetrics.some(key => ['total', 'covered'].some(field =>
    groups.reduce((n, group) => n + group[key][field], 0) !== report[key][field]))) return incomplete;
  let thresholdMet = true, low = true;
  for (const group of groups) {
    for (const file of group.files) {
      const policy = coverageForPath(config, file);
      if (policy.risk !== group.risk) return incomplete;
      thresholdMet &&= meetsPair(group, policy.thresholds);
      low &&= policy.risk === 'low';
    }
  }
  const { smallChangeLines, smallChangeBranches } = config.testStrategy;
  const lines = report.lines.total < smallChangeLines;
  const branches = report.branches.total < smallChangeBranches;
  const { project, floor } = config.riskPolicy;
  const hard = key => Math.max(project[key] ?? 0, floor[key] ?? 0, config.overrides[key] ?? 0);
  const minimums = { lineThreshold: hard('lineThreshold'), branchThreshold: hard('branchThreshold') };
  const reason = thresholdMet ? 'threshold_met' : !low ? 'not_low_risk' : !lines || !branches ? 'not_small'
    : !meetsPair(report, minimums) ? 'explicit_floor'
    : !report.lines.covered || (report.branches.total && !report.branches.covered) ? 'missing_hits'
    : report.base === null || !hasBehavior(verify, taskState, fp) ? 'missing_behavior' : 'verified_low_risk';
  const applied = reason === 'verified_low_risk';
  const items = [...(lines ? report.lines.uncovered : []), ...(branches ? report.branches.uncovered : [])].map(item => ({ ...item, reason }));
  if (applied && items.length !== report.lines.total - report.lines.covered + report.branches.total - report.branches.covered) return incomplete;
  const smallChange = { lines, branches, smallChangeLines, smallChangeBranches, applied, reason, items };
  return { ...(thresholdMet || applied ? passed : failed), thresholdMet, smallChange };
}

/**
 * Shared delivery evidence evaluator used by verify, coverage, review, stop-gate,
 * and `craft-git evidence`. Every check returns explicit status:
 * `pass` | `fail` | `unverified` | `not_applicable`.
 */
export function evaluateDeliveryEvidence(root, options = {}) {
  const resolvedRoot = path.resolve(root);
  const env = options.env || process.env;
  const nowMs = options.nowMs ?? Date.now();
  const requestedScope = options.scope || "workspace";

  const taskState = readTaskState(resolvedRoot, { taskId: options.taskId, nowMs });
  const task = taskState.task;
  const taskId = taskState.taskId;

  let fp = computeTargetFingerprint(resolvedRoot, {
    scope: requestedScope,
    baseRef: options.baseRef,
    targetRef: options.targetRef,
    maxBytes: options.maxBytes,
  });

  // Clean committed workspace: if task started at an earlier commit, evaluate the committed diff.
  if (
    requestedScope === "workspace"
    && fp.ok
    && fp.clean
    && options.checkCommittedOnClean !== false
    && task?.baseSha
    && fp.headSha
    && task.baseSha !== fp.headSha
  ) {
    fp = computeTargetFingerprint(resolvedRoot, {
      scope: "commit",
      baseRef: task.baseSha,
      targetRef: "HEAD",
      maxBytes: options.maxBytes,
    });
  }

  if (requestedScope === "workspace" && !fp.clean && fp.scope !== "commit"
      && task?.baseSha && fp.headSha && task.baseSha !== fp.headSha) {
    fp = {...fp, ok:false, status:"unknown", digest:null, unknownReasons:["mixed_committed_workspace"]};
  }
  const fileClasses = classifyChangedFiles(resolvedRoot, { fingerprint: fp });
  const currentBranch = fp.branch || taskState.currentBranch;
  const hasChanges = fp.status === "unknown" || (!fp.clean && fileClasses.hasAnyChanges);

  const verifyRec = readTaskEvidence(resolvedRoot, "verify", { taskId });
  const covRec = readTaskEvidence(resolvedRoot, "coverage", { taskId });
  const reviewRec = readTaskEvidence(resolvedRoot, "review", { taskId });

  // 1) Verify evaluation
  let verify;
  if (!hasChanges) {
    verify = { status: "not_applicable", reason: "no_changes", receipt: verifyRec };
  } else if (verifyRec && verifyRec.exitCode === 3) {
    verify = { status: "fail", reason: "circuit_breaker", breakerTripped: true, exitCode: 3, receipt: verifyRec };
  } else if (fp.status !== "unknown" && fileClasses.isPureDocs) {
    if (verifyRec && verifyRec.ok === false) {
      verify = { status: "fail", reason: "verify_failed", exitCode: verifyRec.exitCode ?? 1, receipt: verifyRec };
    } else {
      verify = { status: "not_applicable", reason: "pure_docs", receipt: verifyRec };
    }
  } else if (fp.status === "unknown") {
    verify = { status: "unverified", reason: "target_unknown", reasons: fp.unknownReasons, receipt: verifyRec };
  } else if (!verifyRec) {
    verify = { status: "unverified", reason: "missing_verify", receipt: null };
  } else {
    const fresh = checkReceiptFreshness(verifyRec, { fp, currentBranch, taskId });
    if (verifyRec.checks?.behavior === 'fail') {
      verify = { status: 'fail', reason: 'behavior_failed', receipt: verifyRec };
    } else if (verifyRec.status === 'unverified' || (fileClasses.requiresCoverage && verifyRec.ok && verifyRec.checks && verifyRec.checks.tests !== 'pass')) {
      verify = { status: 'unverified', reason: verifyRec.reason || 'missing_test_results', receipt: verifyRec };
    } else if (verifyRec.ok !== true || verifyRec.status === "fail") {
      verify = { status: "fail", reason: "verify_failed", exitCode: verifyRec.exitCode ?? 1, receipt: verifyRec };
    } else if (!fresh.fresh) {
      verify = { status: "unverified", reason: fresh.reasons[0] || "unverified", reasons: fresh.reasons, receipt: verifyRec };
    } else {
      verify = { status: "pass", reason: "ok", diffHash: fresh.recordedHash, receipt: verifyRec };
    }
  }

  // 2) Coverage evaluation
  const covRequired = hasChanges && fileClasses.requiresCoverage;
  const config = task?.configuration ?? projectPolicy(resolvedRoot, task?.thresholds, undefined, true);
  let coverage;
  if (!hasChanges) {
    coverage = { status: "not_applicable", reason: "no_changes", required: false, receipt: covRec };
  } else if (fp.status !== "unknown" && fileClasses.isPureDocs) {
    coverage = { status: "not_applicable", reason: "pure_docs", required: false, receipt: covRec };
  } else if (fp.status !== "unknown" && !fileClasses.requiresCoverage) {
    coverage = { status: "not_applicable", reason: "no_executable_source", required: false, receipt: covRec };
  } else if (fp.status === "unknown") {
    coverage = { status: "unverified", reason: "target_unknown", required: covRequired, reasons: fp.unknownReasons, receipt: covRec };
  } else if (task?.configuration && JSON.stringify(task.configuration) !==
      JSON.stringify(projectPolicy(resolvedRoot, {}, task.configuration, true))) {
    coverage = {status:'unverified', reason:'configuration_changed', required:true, receipt:covRec};
  } else if (!covRec) {
    coverage = { status: 'unverified', reason: 'missing_coverage', required: true, receipt: null };
  } else if (covRec.status !== 'unverified' && (covRec.ok !== true || covRec.status === 'fail')) {
    coverage = { status: "fail", reason: "coverage_below_threshold", required: covRequired, receipt: covRec };
  } else {
    const fresh = checkReceiptFreshness(covRec, { fp, currentBranch, taskId, root: resolvedRoot });
    if (!fresh.fresh) {
      coverage = { status: "unverified", reason: fresh.reasons[0] || "stale_diff_hash", reasons: fresh.reasons, required: covRequired, receipt: covRec };
    } else {
      const decision = coverageDecision(covRec, config, { fp, taskState, verify: verifyRec });
      coverage = { ...decision, required: covRequired, diffHash: fresh.recordedHash, receipt: covRec };
    }
  }

  // 3) Review evaluation (risk & size smart gating by default; override via policy.review or SC_AUTO_REVIEW=always|smart|off)
  let policyReview = { mode: "smart", maxSmallFiles: 2, maxSmallLines: 80 };
  try {
    policyReview = projectPolicy(resolvedRoot, {}, task?.configuration, true).review ?? policyReview;
  } catch {
    // keep safe defaults if policy is malformed
  }
  const rawReviewMode = String(options.autoReviewMode ?? env.SC_AUTO_REVIEW ?? policyReview.mode ?? "smart").trim().toLowerCase();
  const autoReviewMode = rawReviewMode === "auto" ? "smart" : rawReviewMode;
  let review;
  if (autoReviewMode === "off") {
    review = { status: "not_applicable", reason: "review_disabled", receipt: reviewRec };
  } else if (!hasChanges) {
    review = { status: "not_applicable", reason: "no_changes", receipt: reviewRec };
  } else if (fp.status !== "unknown" && fileClasses.isPureDocs && autoReviewMode !== "always") {
    review = { status: "not_applicable", reason: "pure_docs", receipt: reviewRec };
  } else if (fp.status === "unknown") {
    review = { status: "unverified", reason: "target_unknown", reasons: fp.unknownReasons, receipt: reviewRec };
  } else {
    const nonDocFiles = fileClasses.files.filter((f) => !fileClasses.docFiles.includes(f));
    const isPureTests = nonDocFiles.length > 0 && nonDocFiles.every((f) => TEST_FILE_RE.test(f));
    const hasHighRiskPath = nonDocFiles.some(f => HIGH_RISK_PATH_RE.test(f) || coverageForPath(config, f).risk === 'critical')
      || task?.publicApiChange === true
      || task?.stateOrConcurrency === true;
    const isSmartExempt = autoReviewMode === "smart" && !task?.strictLifecycle && (
      isPureTests
      || (!hasHighRiskPath
        && nonDocFiles.length <= policyReview.maxSmallFiles
        && countChangedLines(resolvedRoot, fp) <= policyReview.maxSmallLines)
    );
    if (isSmartExempt) {
      const fresh = reviewRec ? checkReceiptFreshness(reviewRec, { fp, currentBranch, taskId }) : null;
      if (fresh?.fresh && (reviewRec.verdict === "FINDINGS" || reviewRec.status === "fail")) {
        review = { status: "fail", reason: "review_findings", verdict: reviewRec.verdict || "FINDINGS", receipt: reviewRec };
      } else {
        review = { status: "not_applicable", reason: isPureTests ? "pure_tests" : "low_risk_small_diff", receipt: reviewRec };
      }
    } else if (!reviewRec) {
      review = { status: "unverified", reason: "missing_review", receipt: null };
    } else {
      const fresh = checkReceiptFreshness(reviewRec, { fp, currentBranch, taskId });
      if (!fresh.fresh || reviewRec.status === "unverified") {
        review = { status: "unverified", reason: fresh.reasons[0] || "stale_diff_hash", reasons: fresh.reasons, receipt: reviewRec };
      } else if (reviewRec.verdict === "FINDINGS" || reviewRec.status === "fail") {
        review = { status: "fail", reason: "review_findings", verdict: reviewRec.verdict || "FINDINGS", receipt: reviewRec };
      } else if (reviewRec.verdict !== "LGTM") {
        review = { status: "unverified", reason: "review_not_lgtm", verdict: reviewRec.verdict || "UNKNOWN", receipt: reviewRec };
      } else {
        review = { status: "pass", reason: "ok", verdict: "LGTM", diffHash: fresh.recordedHash, receipt: reviewRec };
      }
    }
  }

  const checks = { verify, coverage, review };
  const breakerTripped = verify.breakerTripped === true;
  const ordered = [
    ["verify", verify],
    ["coverage", coverage],
    ["review", review],
  ];
  let lifecycle;
  let mapping;
  if (task?.lifecycle && !task.acceptanceItems.length) {
    ordered.push(['acceptance', { status: 'unverified', reason: 'missing_acceptance_items' }]);
  }
  if (task?.lifecycle && taskState.effectiveApproved && fp.ok && task.acceptanceItems.length) {
    const product = hasChanges && !fileClasses.isPureDocs ? productStatus(resolvedRoot, taskId, fp) : { ready: true };
    if (product.author) mapping = product.rows;
    lifecycle = inspectStages(resolvedRoot, getTaskDir(resolvedRoot, taskId), task, fp,
      { verify: verifyRec, coverage: covRec, review: reviewRec }, product, { strictLifecycle: options.strictLifecycle });
    const next = lifecycle.next;
    const items = lifecycle.progress?.items;
    if (product.author && review.status === 'pass' && (!reviewRec.actor || reviewRec.actor === product.author)) {
      ordered.unshift(['review', { status: 'unverified', reason: 'independent_review_required' }]);
    }
    if (product.author && items && product.rows.some((row) => items.some((item) =>
      item.scenarios.includes(row.item) && !targets(resolvedRoot, item.files).some((f) => row.files.includes(f))))) {
      ordered.unshift(['map', { status: 'unverified', reason: 'scenario_files_mismatch' }]);
    }
    if (product.author && ordered[0][0] !== 'map' && targets(resolvedRoot, fp.files).some((file) =>
      !product.rows.some((row) => row.files.includes(file)))) {
      ordered.unshift(['map', { status: 'unverified', reason: 'unmapped_implementation' }]);
    }
    const missing = targets(resolvedRoot, task.scopeFiles)
      .filter((file) => !fp.files.includes(file));
    if (hasChanges && missing.length) {
      ordered.unshift(['implement', { status: 'unverified', reason: 'missing_implementation', missing }]);
    }
    if (next?.before || next?.stage === 'deliver') ordered.unshift([next.stage, { status: 'unverified', reason: next.stage }]);
    else if (hasChanges) {
      if (next && ['audit', 'documentation'].includes(next.stage)) ordered.push([next.stage, { status: 'unverified', reason: next.stage }]);
      if (!product.ready) ordered.push(['qa', { status: 'unverified', reason: 'product_acceptance_pending' }]);
      else if (next && ['retro', 'learn'].includes(next.stage)) ordered.push([next.stage, { status: 'unverified', reason: next.stage }]);
    }
  }
  if (lifecycle && fp.files.some((file) => !task.scopeFiles.includes(file))) {
    ordered.unshift(['scope', { status: 'unverified', reason: 'revise_scope' }]);
  }
  if (task?.lifecycle && fp.clean && task.acceptanceItems.length) {
    ordered.push(['implement', { status: 'unverified', reason: 'no_changes' }]);
  }
  if (task?.requirementsBaseline) {
    const issue = baselineProblem(resolvedRoot, task, mapping);
    if (issue) ordered.unshift([issue.name, { status: 'unverified', reason: issue.reason }]);
  }
  if (lifecycle && options.inspect) options.inspect(lifecycle);
  const blockingEntry = ordered.find(([, c]) => c.status === "fail" || c.status === "unverified") || null;
  const allSatisfied = ordered.every(([, c]) => c.status === "pass" || c.status === "not_applicable");
  const hasFailure = ordered.some(([, c]) => c.status === "fail");

  let deliveryStatus;
  if (breakerTripped) {
    deliveryStatus = "handed_off";
  } else if (hasFailure) {
    deliveryStatus = "failed";
  } else if (allSatisfied && (!taskState.exists || taskState.effectiveApproved)) {
    deliveryStatus = "passed";
  } else {
    deliveryStatus = "pending";
  }

  return {
    ok: deliveryStatus === "passed",
    deliveryStatus,
    breakerTripped,
    taskId,
    taskState,
    scope: fp.scope,
    fingerprint: fp,
    fileClasses,
    checks,
    maintenance: lifecycle?.completed?.includes('documentation')
      ? lifecycle.saved.documentation.maintenance
      : lifecycle?.next?.stage === 'documentation' && lifecycle.next.status !== 'blocked' ? 'pending' : 'unknown',
    stage: lifecycle?.next,
    progress: lifecycle?.progress,
    blockingCheck: blockingEntry ? { name: blockingEntry[0], ...blockingEntry[1] } : null,
  };
}
