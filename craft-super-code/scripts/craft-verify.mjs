#!/usr/bin/env node
/**
 * craft-verify — Unified verification wrapper with 4-language log dehydration,
 * anti-gaming diff check, and 3-strike circuit breaker.
 *
 * Reads `.craft/config.yaml` (fallback `.super-code/policy.json`, fallback
 * auto-detection for Java Maven/Gradle, TS/JS, Python pytest, Go test).
 *
 * Exit codes:
 *   0 — PASS (prints single line `PASS | <summary> (<duration>)`)
 *   1 — FAIL (prints 25-40 line dehydrated summary + full_log pointer)
 *   2 — Usage / config error
 *   3 — Circuit breaker open (3 consecutive failures of the same error hash)
 */
import { collectAssertions } from './lib/assertion-evidence.mjs';
import { collectionPaused, recoveryHeadline, rememberVerification } from '../../craft-context/verification-receipts.ts';
import { acquireLockDir, atomicWriteWithFsync, releaseLockDir } from '../../craft-context/fs-lock.ts';
import { Sanitizer, EXTENDED_RULES } from '@craft/capability-datasec/rules';
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { loadCraftConfig } from "craft-common-base/craft-config";
import { formatFullLogPointer, formatVerifyPass } from "craft-common-base/compact-output";
import { createHash } from "node:crypto";
import { recordTrace } from "craft-common-base/trace";
import { dehydrateFailureLog, persistRawVerifyLog, stripAnsi } from "./lib/log-dehydrate.mjs";
import {
  DEFAULT_STRIKE_LIMIT,
  formatBreakerDiagnosis,
  readBreakerState,
  recordBreakerFailure,
  recordBreakerPass,
  resetBreaker,
} from "./lib/circuit-breaker.mjs";
import { digest, git } from './lib/worktree-snapshot.mjs';
import { identify, reviewedRetirement } from './lib/delivery.mjs';
import { recordAttempt } from './lib/outcomes.mjs';
import { scanRepoAntiGaming } from "./gate-edit-check.mjs";
import { parseChangedLines, runCoverageGate } from "./craft-coverage.mjs";
import { classifyChangedFiles, computeTargetFingerprint } from "./lib/diff-fingerprint.mjs";
import { isTestFile, scanQuality } from './test-quality-check.mjs';
import { mutationReport, runSelective } from './mutation-gate.mjs';
import { sanitizeTaskId, getTaskDir, hasBehavior, readTaskState, readTaskEvidence, recordTaskEvidence, updateDeliveryStatus } from "./lib/task-state.mjs";
import { scanChanges as scanSecurityChanges } from "./craft-security.mjs";
import { coverageForPath, projectPolicy } from "./lib/project-policy.mjs";
import { refineCommandsIncrementally, scanDiffSimplicity } from "./lib/incremental-verify.mjs";
import { detectMavenRetryAction, prepareVerifyEnv } from "./lib/env-learner.mjs";
import { findRuntimeFile, resolveRuntimeTmpDir } from "./lib/runtime-paths.mjs";
import { readEnvProfile, resetEnvProfile, writeEnvProfile } from "../../shared/project-anchor.mjs";
import { isTrusted } from "../../shared/trust.mjs";
import { resolveVerifyPlan } from "./lib/verify-plan.mjs";
import { safePath } from './lib/tool-cli.mjs';
import { wrapUntrustedBlock, wrapUntrustedDocument } from "../../shared/untrusted.mjs";
export { detectDefaultCommands, resolveVerifyPlan } from "./lib/verify-plan.mjs";

export function parseVerifyArgs(argv) {
  const args = {
    root: process.cwd(),
    mode: "all",
    scope: "workspace",
    base: "HEAD",
    taskId: null,
    command: null,
    timeoutMs: null,
    maxLogLines: null,
    antiGaming: null,
    securityScan: null,
    coverage: null,
    includeUntracked: false,
    checkAllScripts: false,
    full: false,
    incremental: false,
    showEnv: false,
    resetEnv: false,
    probe: false,
    reset: false,
    trustCommands: false,
    json: false,
    help: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--root") args.root = argv[++i] || "";
    else if (arg === "--mode") args.mode = argv[++i] || "";
    else if (arg === "--scope") args.scope = argv[++i] || "";
    else if (arg === "--base") args.base = argv[++i] || "";
    else if (arg === "--ctx-use-id") args.ctxUseId = argv[++i];
    else if (arg === "--task-id") args.taskId = argv[++i] || null;
    else if (arg === "--cmd") args.command = argv[++i] || "";
    else if (['--mutate', '--regression', '--mutation-report'].includes(arg)) {
      const value = argv[++i];
      if (!value || value.startsWith('-')) throw Error(`${arg} requires a file`);
      args[arg === '--mutation-report' ? 'mutationReport' : arg.slice(2)] = value;
    }
    else if (arg === '--max-mutants') {
      args.maxMutants = Number(argv[++i]);
      if (!Number.isSafeInteger(args.maxMutants) || args.maxMutants < 1 || args.maxMutants > 5) throw Error('--max-mutants expects 1..5');
    }
    else if (arg === "--timeout-ms") args.timeoutMs = Number(argv[++i]);
    else if (arg === "--max-lines") args.maxLogLines = Number(argv[++i]);
    else if (arg === "--no-anti-gaming") args.antiGaming = false;
    else if (arg === "--anti-gaming") args.antiGaming = true;
    else if (arg === "--no-security") args.securityScan = false;
    else if (arg === "--security") args.securityScan = true;
    else if (arg === "--coverage") args.coverage = argv[++i];
    else if (arg === "--include-untracked") args.includeUntracked = true;
    else if (arg === "--check-all-scripts") args.checkAllScripts = true;
    else if (arg === '--sample') {
      args.sample = Number(argv[++i]);
      if (!Number.isSafeInteger(args.sample) || args.sample < 1 || args.sample > 100) throw Error('--sample expects 1..100');
    }
    else if (arg === "--full") args.full = true;
    else if (arg === "--incremental") args.incremental = true;
    else if (arg === "--show-env") args.showEnv = true;
    else if (arg === "--reset-env") args.resetEnv = true;
    else if (arg === "--probe") args.probe = true;
    else if (arg === "--reset-breaker") args.reset = true;
    else if (arg === "--trust-commands") args.trustCommands = true;
    else if (arg === "--json") args.json = true;
    else if (arg === "--help" || arg === "-h") args.help = true;
    else throw new Error(`unknown option: ${arg}`);
  }
  if (!["all", "build", "lint", "typecheck", "test"].includes(args.mode)) {
    throw new Error(`invalid mode: ${args.mode}`);
  }
  if (!["workspace", "staged", "commit"].includes(args.scope)) {
    throw new Error(`invalid scope: ${args.scope}`);
  }
  return args;
}

/** Probe repository build stack, commands, and known gotchas, caching to `.craft/profile.json`. */
export function probeProjectProfile(repoRoot) {
  const stacks = [];
  const notes = [];
  const commands = {};
  const pomPath = path.join(repoRoot, "pom.xml");
  if (fs.existsSync(pomPath)) {
    stacks.push("maven");
    const pom = fs.readFileSync(pomPath, "utf8");
    const hasSkip = /<skipTests>\s*true\s*<\/skipTests>/iu.test(pom);
    commands.test = hasSkip ? "mvn test -DskipTests=false" : "mvn test";
    if (hasSkip) notes.push("pom.xml defaults skipTests=true; test command appends -DskipTests=false");
  }
  if (fs.existsSync(path.join(repoRoot, "pyproject.toml")) || fs.existsSync(path.join(repoRoot, "pytest.ini"))) {
    stacks.push("python");
    commands.test = commands.test || "pytest -q";
  }
  if (fs.existsSync(path.join(repoRoot, "go.mod"))) {
    stacks.push("go");
    commands.test = commands.test || "go test ./...";
  }
  const pkgPath = path.join(repoRoot, "package.json");
  if (fs.existsSync(pkgPath)) {
    stacks.push("node");
    try {
      const pkg = JSON.parse(fs.readFileSync(pkgPath, "utf8"));
      for (const key of ["lint", "typecheck", "build", "test"]) {
        if (typeof pkg?.scripts?.[key] === "string" && pkg.scripts[key].trim()) {
          commands[key] = key === "test" ? "npm test" : `npm run ${key}`;
        }
      }
    } catch {
      notes.push("package.json could not be parsed");
    }
  }
  const profile = {
    schema: "super-code.profile.v1",
    probedAt: new Date().toISOString(),
    stacks,
    commands,
    notes,
  };
  const dir = resolveRuntimeTmpDir(repoRoot);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "profile.json"), `${JSON.stringify(profile, null, 2)}\n`, "utf8");
  return profile;
}

/** Resolve commands from CLI `--cmd`, `.craft/config.yaml`, `.super-code/policy.json`, or stack auto-detect. */
export function resolveVerifyCommands(repoRoot, mode, explicitCmd, craftConfig, checkAllScripts = false) {
  return resolveVerifyPlan(repoRoot, mode, explicitCmd, craftConfig, checkAllScripts).commands;
}

function defaultExec(command, cwd, timeoutMs, coverage = process.env.NODE_V8_COVERAGE, extraEnv = null) {
  const started = Date.now();
  const res = spawnSync(command, {
    shell: true,
    env: { ...process.env, ...(extraEnv || {}), NODE_TEST_CONTEXT: undefined, NODE_V8_COVERAGE: coverage },
    cwd,
    timeout: timeoutMs,
    encoding: "utf8",
    maxBuffer: 16 * 1024 * 1024,
    windowsHide: true,
  });
  return {
    exitCode: res.error ? 1 : res.status ?? 1,
    stdout: res.stdout || "",
    stderr: res.stderr || "",
    durationMs: Date.now() - started,
    error: res.error ? res.error.message : null,
  };
}

const UNITTEST = /^python3?(?:\s+-X\s*utf8)?\s+-m\s+unittest(?:\s|$)/u;
// unittest writes a final OK with a parenthesized breakdown for skips and expected failures.
function unittestCount(raw) {
  const count = Number(/(?:^|\n)Ran ([1-9]\d*) tests? in \d+(?:\.\d+)?s\n+OK$/u.exec(stripAnsi(raw).trimEnd())?.[1]);
  return Number.isSafeInteger(count) ? count : 0;
}

/** Extract concise pass summary (e.g., test count) from raw stdout/stderr. */
export function summarizePassCount(rawOutput, commandCount) {
  const tests = unittestCount(rawOutput);
  if (tests) return `${tests} passed (${commandCount} cmd)`;
  const patterns = [
    /Tests run:\s*(\d+),\s*Failures:\s*0,\s*Errors:\s*0/iu,
    /ℹ\s*pass\s+(\d+)/u,
    /(\d+)\s+passed/iu,
    /ok\s+\S+\s+[\d.]+s/gu,
  ];
  for (let i = 0; i < 3; i += 1) {
    const match = rawOutput.match(patterns[i]);
    if (match) return `${match[1]} passed (${commandCount} cmd)`;
  }
  const goMatches = rawOutput.match(patterns[3]);
  if (goMatches) return `${goMatches.length} Go pkg passed`;
  return `${commandCount} check${commandCount === 1 ? "" : "s"} passed`;
}

/** Read unconsumed `craft-ctx` recall receipt so `craft-verify` can surface feedback hints. */
export function readActiveContextSession(repoRoot, taskId) {
  const receiptPath = taskId
    ? path.join(getTaskDir(repoRoot, taskId), "ctx-session.json")
    : findRuntimeFile(repoRoot, "ctx-session.json");
  if (!fs.existsSync(receiptPath)) return [];
  try {
    const data = JSON.parse(fs.readFileSync(receiptPath, "utf8"));
    if (!data || data.consumed === true || !Array.isArray(data.injectedIds)) return [];
    return [...new Set(data.injectedIds.filter((id) => typeof id === "string" && id.trim().length > 0))];
  } catch {
    return [];
  }
}

const MAX_CTX_DRAFTS = 20;

function persistVerifyOutcome(repoRoot, outcome, taskId, regression) {
  const paused = collectionPaused(process.cwd()) || collectionPaused(repoRoot);
  const entry = paused ? { ...outcome, ctxSessionIds: [], ctxUseId: undefined } : outcome;
  // A replay never ran the normal suite. Only a blocker supersedes that run.
  if (regression && !entry.ok) recordTaskEvidence(repoRoot, 'verify', entry, { taskId });
  const receipt = recordTaskEvidence(repoRoot, regression ? 'regression' : 'verify', entry, { taskId });
  if (taskId && (receipt.ctxUseId || receipt.recovery) && process.env.CRAFT_CTX_AUTO_LEARN !== 'off' && !paused) {
    try { rememberVerification(getTaskDir(repoRoot, taskId), receipt); }
    catch { process.stderr.write('Context verification queue unavailable. Review the current result before rerunning.\n'); }
  }
  if (!regression || !entry.ok) recordAttempt(repoRoot, taskId, receipt);
  return receipt;
}

function buildEvidenceMeta(beforeFp, afterFp, status) {
  const mutatedDuringRun = Boolean(beforeFp.ok && afterFp.ok && beforeFp.digest !== afterFp.digest);
  return {
    scope: afterFp.scope,
    baseSha: afterFp.baseSha,
    branch: afterFp.branch,
    beforeDigest: beforeFp.digest,
    afterDigest: afterFp.digest,
    diffHash: afterFp.ok ? afterFp.digest : null,
    targetStatus: afterFp.status,
    mutatedDuringRun,
    status: mutatedDuringRun && status === "pass" ? "unverified" : status,
  };
}

// Learning is about the code exercised, not which files happen to be staged.
function contentIdentity(root, files) {
  if (!files.length) return undefined;
  const hash = createHash('sha256');
  let remaining = 16 * 1024 * 1024;
  try {
    for (const name of [...new Set(files)].sort()) {
      const file = safePath(root, name);
      const stat = fs.statSync(file);
      remaining -= stat.size;
      if (!stat.isFile() || remaining < 0) return undefined;
      hash.update(JSON.stringify([name, digest(fs.readFileSync(file))]));
    }
    return hash.digest('hex');
  } catch { return undefined; } // Unreadable inputs must never establish a new change.
}

function nodeTestFiles(command) {
  return command.split(/[\s'"]+/u).filter(token => /\.[cm]?[jt]sx?$/u.test(token));
}

// Match the failing assertion to its original command and measured worker. A
// sibling worker, a command string alone or an isolated probe cannot prove it.
function matchesRegression(root, task, fp, normal, probe, targets) {
  const state = readTaskState(root, { taskId: task.taskId, currentBranch: fp.branch });
  if (!fp.ok || !fp.branch || !task.planHash || normal.planHash !== task.planHash || normal.planVersion !== task.planVersion ||
      !hasBehavior(normal, state, fp) || normal.antiGaming !== true || normal.regression || probe.baseSha !== fp.baseSha ||
      normal.beforeDigest !== fp.digest || normal.afterDigest !== fp.digest ||
      (fp.scope === 'commit' && normal.cleanHead !== fp.headSha)) return false;
  if (![normal.executed, normal.testCommands, normal.nodeExecution, normal.behaviorLinks].every(Array.isArray)) return false;
  const site = probe.assertion;
  if (!normal.behaviorLinks.some(link => link?.test === probe.test && link.file === probe.file &&
      link.line === site.line && link.column === site.column && link.method === site.method)) return false;
  const runs = normal.executed.filter(run => /^node --test /u.test(run?.command));
  if (!runs.length || runs.length !== normal.nodeExecution.length) return false;
  const measured = new Map();
  for (const [i, run] of runs.entries()) {
    const group = normal.nodeExecution[i];
    const files = nodeTestFiles(run.command);
    if (run.kind !== 'tests' || run.status !== 'pass' || run.exitCode !== 0 || !normal.testCommands.includes(run.command) ||
        !run.testSource || run.testSource !== contentIdentity(root, files) || normal.assertionEvidence?.[i]?.reason !== 'verified' ||
        group?.truncated !== false || !Array.isArray(group.workers)) return false;
    const workers = new Map(group.workers.map(worker => [worker?.test, worker?.files]));
    for (const name of files) {
      const test = name.replace(/^\.\//u, '');
      const sources = workers.get(test);
      if (!Array.isArray(sources)) return false;
      measured.set(test, new Set(sources));
    }
  }
  // A narrow replay relies on every changed source and its original workers.
  const covered = new Set();
  const linked = new Set();
  for (const link of normal.behaviorLinks) {
    if (!measured.get(link?.test)?.has(link.file)) return false;
    covered.add(link.file);
    linked.add(link.test);
  }
  return targets.every(file => covered.has(file)) && [...measured].every(([test, sources]) =>
    linked.has(test) || !targets.some(file => sources.has(file)));
}

// A package manager can run a different test script under the same command.
function commandHash(root, command) {
  if (/^(?:npm|pnpm|yarn) test\b/u.test(command)) {
    try {
      const script = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8')).scripts?.test;
      if (typeof script === 'string' && script.trim()) return digest(JSON.stringify([command, script]));
    } catch { /* Without a readable script there is no stable test identity. */ }
    return undefined;
  }
  return digest(command);
}

// Bind TAP/spec titles to the executed files. A reused title alone cannot
// identify an assertion across tasks. Keep only opaque case IDs in receipts.
function testCaseIds(raw, status, testSource) {
  const ids = new Set();
  for (const line of stripAnsi(raw).split('\n')) {
    const match = /^\s*(ok|not ok) \d+ - (.+)$/u.exec(line) ?? /^\s*([\u2714\u2716]) (.+) \([\d.]+ms\)$/u.exec(line);
    if (!match) continue;
    const failed = match[1] === 'not ok' || match[1] === '\u2716';
    if (failed === (status === 'fail')) ids.add(digest(JSON.stringify([testSource, match[2]])).slice(0, 16));
  }
  return [...ids];
}

function appendRecoveryDraft(repoRoot, failureEntry, command, nowIso, taskId) {
  const tmpDir = resolveRuntimeTmpDir(repoRoot);
  fs.mkdirSync(tmpDir, { recursive: true });
  const draftsPath = path.join(tmpDir, "ctx-drafts.jsonl");
  const clean = new Sanitizer(EXTENDED_RULES, () => '[REDACTED]');
  const draft = {
    at: nowIso,
    taskId,
    evidenceId: digest(JSON.stringify([taskId, failureEntry.at, failureEntry.hash, failureEntry.commandHash, nowIso])),
    command: clean.text(command),
    file: failureEntry.file,
    errorType: failureEntry.errorType,
    headline: recoveryHeadline(failureEntry.headline || "unknown"),
    strikes: failureEntry.strikes,
  };
  const lock = acquireLockDir(path.join(tmpDir,'.context-writer.lock'));
  try {
    const info = fs.lstatSync(draftsPath,{throwIfNoEntry:false});
    if (info && (!info.isFile() || info.size > 256*1024)) throw Error('Invalid recovery drafts');
    const existing = info ? fs.readFileSync(draftsPath, "utf8").split(/\r?\n/u).filter((l) => l.trim()) : [];
    const next = [...existing.slice(-(MAX_CTX_DRAFTS - 1)), JSON.stringify(draft)];
    atomicWriteWithFsync(draftsPath, `${next.join("\n")}\n`);
  } finally { releaseLockDir(lock); }
  return draft;
}

// The runner always executes the worktree. Never attribute its result to a
// different index or commit. Untracked files have no hunks: scan them in full.
function behaviorScope(root, fp, base) {
  if (!fp.ok) return null;
  // Workspace and index fingerprints are always HEAD-relative. Do not lend a
  // successful run against another revision to this receipt or a later coverage gate.
  if (fp.scope !== 'commit' && base !== 'HEAD' && git(root, 'rev-parse', '--verify', '--end-of-options', `${base}^{commit}`) !== fp.baseSha) return null;
  const flags = ['diff', '--no-ext-diff', '--no-textconv', '--unified=0'];
  if (fp.scope !== 'workspace' && git(root, ...flags, '--name-only', ...(fp.scope === 'commit' ? ['HEAD'] : []), '--')) return null;
  const refs = fp.scope === 'commit' ? [fp.baseSha, fp.headSha] : fp.scope === 'staged' ? ['--cached', fp.baseSha] : [fp.baseSha];
  const lines = parseChangedLines(git(root, ...flags, ...refs, '--'));
  const { executableFiles } = classifyChangedFiles(root, { files: [...fp.files, ...lines.keys()] });
  return { files: executableFiles, targets: executableFiles.filter(f => !isTestFile(f)), lines };
}

function behaviorEvidence(root, proof, config, scope, options) {
  const { checks, behaviorLinks } = proof;
  if (!scope || checks.tests !== 'pass') return;
  const { targets, files, lines } = scope;
  const strategy = config.testStrategy;
  const quality = scanQuality(root, files, strategy, lines);
  const missing = targets.filter(file => !behaviorLinks.some(link => link.file === file));
  const high = targets.filter(file => ['high', 'critical'].includes(coverageForPath(config, file).risk));
  const selected = strategy.mutationTesting === 'always' ? targets : strategy.mutationTesting === 'high-risk' ? high : [];
  proof.quality = { ...quality, missing, required: strategy.requireBehaviorAssertions, mutationTesting: strategy.mutationTesting, selected };
  if (options.mutationReport) {
    proof.mutation = mutationReport(root, path.resolve(root, options.mutationReport), {
      targets: selected.length ? selected : targets, tests: behaviorLinks.map(link => link.test), lines,
    });
  }
  if (selected.length && !proof.mutation) proof.mutation = { status: 'unverified', reason: 'no_authorized_mutation' };
  const blocked = quality.findings.some(f => f.severity === 'major');
  if (blocked || proof.mutation?.status === 'fail') checks.behavior = 'fail';
  else if (!quality.incomplete.length && targets.length && !missing.length && !proof.executed.some(item => item.status !== 'pass') &&
    (!options.mutationReport || proof.mutation.status === 'pass')) checks.behavior = 'pass';
}

export function runVerify(options, deps = {}) {
  const repoRoot = path.resolve(options.root);
  const checks = { syntax: 'unverified', compile: 'unverified', tests: 'unverified', behavior: 'unverified', review: 'unverified', acceptance: 'unverified' };
  const proof = { checks, executed: [], behaviorLinks: [] };
  const isolated = options.mutate || options.regression;
  const invalid = message => ({ ok: false, exitCode: 2, ...proof, status: 'unverified', text: `craft-verify: ${message}` });
  if (isolated && (!options.command || options.mutationReport || (options.mutate && options.regression))) {
    return invalid('choose one isolated check and explicitly authorize --cmd "node --test test-file.mjs"');
  }
  if (options.maxMutants !== undefined && !options.mutate) return invalid('--max-mutants requires --mutate');
  const execFn = deps.exec ?? defaultExec;
  const craftConfig = loadCraftConfig(repoRoot);
  const runAntiGaming = options.antiGaming ?? craftConfig.verify.antiGaming ?? false;
  const separateRegression = Boolean(options.regression && runAntiGaming);
  const strikeLimit = craftConfig.verify.circuitBreakerLimit ?? DEFAULT_STRIKE_LIMIT;
  const scope = options.scope || "workspace";
  const baseRef = options.base || "HEAD";
  const selected = options.taskId || process.env.SC_TASK_ID || readTaskState(repoRoot).taskId;
  const taskId = selected ? sanitizeTaskId(selected) : null;
  const task = readTaskState(repoRoot, { taskId }).task;
  const saveOutcome = (root, outcome, id) => {
    deps.beforePersist?.();
    // recordTaskEvidence stamps the plan current at write time. Never rebind a
    // test run to a plan approved while its commands were running.
    if (runAntiGaming) {
      const current = readTaskState(root, { taskId: id, currentBranch: outcome.branch }).task;
      if (current?.taskId !== task?.taskId || current?.planHash !== task?.planHash || current?.planVersion !== task?.planVersion) return null;
    }
    return persistVerifyOutcome(root, { ...proof, ...outcome }, id, separateRegression);
  };

  const taskMetric = taskId ? {
    task_hash: createHash("sha256").update(JSON.stringify([path.resolve(repoRoot), taskId])).digest("hex").slice(0, 24),
  } : {};
  const breakerRoot = taskId ? { root: repoRoot, taskId } : repoRoot;
  if (options.reset) resetBreaker(breakerRoot, readBreakerState(breakerRoot).pending);

  const preState = readBreakerState(breakerRoot);
  if (preState.tripped) {
    const snap = computeTargetFingerprint(repoRoot, { scope, baseRef });
    saveOutcome(repoRoot, {
      at: new Date().toISOString(),
      ok: false,
      exitCode: 3,
      breakerTripped: true,
      commands: [],
      recoveredFromFailure: false,
      ...buildEvidenceMeta(snap, snap, "fail"),
    }, taskId);
    updateDeliveryStatus(repoRoot, "handed_off", { taskId });
    recordTrace({
      plugin: "craft-super-code",
      cmd: "verify",
      outcome: "tripped",
      durationMs: 0,
      repoRoot,
      metrics: { ...taskMetric, mode: options.mode, strikes: preState.strikes, breaker_tripped: true, error_type: preState.errorType ?? "unknown" },
    });
    return {
      exitCode: 3,
      ok: false,
      breakerOpen: true,
      text: formatBreakerDiagnosis(preState, strikeLimit),
      state: preState,
    };
  }

  if (options.resetEnv) {
    const { anchor } = resetEnvProfile(repoRoot);
    return { exitCode: 0, ok: true, breakerOpen: false, anchor, text: `ENV_RESET | ${anchor.slug} (${anchor.envFile})` };
  }
  if (options.showEnv) {
    const { anchor, env } = readEnvProfile(repoRoot);
    return { exitCode: 0, ok: true, breakerOpen: false, anchor, env, text: env ? `ENV | ${anchor.slug} | ${JSON.stringify(env)}` : `ENV | ${anchor.slug} | (empty)` };
  }

  if (options.probe) {
    const profile = probeProjectProfile(repoRoot);
    const cmdList = Object.entries(profile.commands).map(([k, v]) => `${k}=${v}`).join(", ") || "(none)";
    const noteText = profile.notes.length > 0 ? ` | notes: ${profile.notes.join("; ")}` : "";
    return { exitCode: 0, ok: true, breakerOpen: false, profile, text: `PROBED | stacks=${profile.stacks.join(",") || "unknown"} | ${cmdList}${noteText}` };
  }

  const verifyPlan = resolveVerifyPlan(repoRoot, options.mode, options.command, craftConfig, options.checkAllScripts === true);
  const rawCommands = verifyPlan.commands;
  if (verifyPlan.requiresTrust && options.trustCommands !== true && !isTrusted("verify-commands", repoRoot, verifyPlan.digest, { dataDir: options.dataDir }).trusted) {
    return {
      exitCode: 2,
      ok: false,
      breakerOpen: false,
      untrusted: true,
      digest: verifyPlan.digest,
      source: verifyPlan.source,
      text: `craft-verify: untrusted_configuration: ${verifyPlan.source} 验证命令未获授权，未执行。请用户在项目根目录审查后运行 craft-trust trust --kind verify-commands --root . --digest ${verifyPlan.digest}，或显式传 --cmd "<命令>" / --trust-commands 以本次授权执行。\n` +
        wrapUntrustedDocument([wrapUntrustedBlock("verify-commands", rawCommands.join("\n"), { source: verifyPlan.source })]),
    };
  }
  if (rawCommands.length === 0) {
    return {
      exitCode: 2,
      ok: false,
      breakerOpen: false,
      text: "craft-verify: no verification command configured (.craft/config.yaml) or detected",
    };
  }
  let config;
  try { config = projectPolicy(repoRoot, {}, task?.configuration); }
  catch (error) { return invalid(error.message); }
  const policyVerify = config.verify;
  if (options.mutate && config.testStrategy.mutationTesting === 'off') return invalid('mutationTesting is off');
  const incrementalPlan = refineCommandsIncrementally(repoRoot, rawCommands, {
    explicitCmd: Boolean(options.command),
    full: options.full === true,
    verifyScope: options.incremental === true ? "incremental" : policyVerify.scope,
    mavenDisableJacocoCheck: policyVerify.mavenDisableJacocoCheck,
    mode: options.mode,
    baseRef,
    changedFiles: deps.changedFiles,
    sample: options.sample,
    history: readTaskEvidence(repoRoot, 'verify', { taskId })?.nodeExecution,
  });
  proof.selection = incrementalPlan.selection ?? { reason: incrementalPlan.reason };
  const envPrep = prepareVerifyEnv(repoRoot, incrementalPlan.commands, { resolveJavaHome: deps.resolveJavaHome });
  const commands = envPrep.commands;
  const extraEnv = envPrep.extraEnv;
  const envNotes = [...envPrep.envNotes];

  const timeoutMs = Number.isSafeInteger(options.timeoutMs) && options.timeoutMs > 0
    ? options.timeoutMs
    : (craftConfig.verify.timeoutMs ?? 120_000);
  const maxLogLines = Number.isSafeInteger(options.maxLogLines) && options.maxLogLines > 0
    ? options.maxLogLines
    : (craftConfig.verify.maxLogLines ?? 35);

  const beforeFp = computeTargetFingerprint(repoRoot, { scope, baseRef });
  const activeCtxIds = readActiveContextSession(repoRoot, taskId);
  let totalDurationMs = 0;
  let combinedRaw = "";
  const testCommands = [];
  const assertionEvidence = [];
  const nodeExecution = [];
  const stopEvidence = (reason, status = 'unverified') => {
    const exitCode = status === 'fail' ? 1 : 2;
    const result = { ...proof, exitCode, status, reason, ok: false, breakerOpen: false, testCommands, assertionEvidence, nodeExecution };
    saveOutcome(repoRoot, { at: new Date().toISOString(), commands,
      ...buildEvidenceMeta(beforeFp, computeTargetFingerprint(repoRoot, { scope, baseRef }), status), ...result }, taskId);
    return { ...result, text: `${status.toUpperCase()} | ${reason}` };
  };
  const atCleanCommit = () => {
    const workspace = computeTargetFingerprint(repoRoot);
    return workspace.ok && workspace.clean && workspace.headSha === beforeFp.headSha;
  };
  if (scope === 'commit' && !atCleanCommit()) return stopEvidence('commit_requires_clean_worktree');
  let selection, probe;
  if (isolated || commands.some(cmd => /^node --test /u.test(cmd))) {
    try { selection = behaviorScope(repoRoot, beforeFp, baseRef); }
    catch (error) { return stopEvidence(error.message); }
  }
  if (isolated) {
    try {
      if (!selection?.targets.includes(isolated)) throw Error('select a changed production source');
      probe = runSelective({ ...options, root: repoRoot, lines: selection.lines.get(isolated) });
    } catch (error) { return stopEvidence(error.message); }
    proof[options.regression ? 'regression' : 'mutation'] = probe;
    if (!probe.ok) {
      checks.behavior = probe.status;
      checks.tests = probe.current === 'passed' ? 'pass' : probe.current === 'assertion_failed' ? 'fail' : 'unverified';
      return stopEvidence(probe.reason ?? (options.regression ? 'regression_not_proven' : 'mutation_not_proven'), probe.status);
    }
  }
  for (let idx = 0; idx < commands.length; idx += 1) {
    let cmd = commands[idx];
    let hash = commandHash(repoRoot, cmd);
    const testSource = /^node --test /u.test(cmd)
      ? contentIdentity(repoRoot, nodeTestFiles(cmd)) : undefined;
    // The isolated check already ran this exact test in a private copy. Never
    // fall through to executing it again in the user's working directory.
    let res = probe ? { exitCode: 0, durationMs: probe.durationMs, behaviorLinks: probe.assertions, assertionsRun: true }
      : /^node --test /u.test(cmd)
        ? collectAssertions(cmd, repoRoot, (directory) => execFn(cmd, repoRoot, timeoutMs, directory, extraEnv), selection?.lines)
        : execFn(cmd, repoRoot, timeoutMs, process.env.NODE_V8_COVERAGE, extraEnv);
    let raw = [res.stdout, res.stderr, res.error].filter(Boolean).join("\n");
    if (res.exitCode !== 0) {
      const retry = detectMavenRetryAction(cmd, raw, repoRoot, {
        resolveJavaHome: deps.resolveJavaHome,
        currentJavaHome: extraEnv.JAVA_HOME,
        homeDir: deps.homeDir,
      });
      if (retry) {
        const retryEnv = { ...extraEnv, ...retry.extraEnv };
        const retryRes = execFn(retry.command, repoRoot, timeoutMs, process.env.NODE_V8_COVERAGE, retryEnv);
        totalDurationMs += res.durationMs;
        if (retryRes.exitCode === 0) {
          cmd = retry.command;
          hash = commandHash(repoRoot, cmd);
          commands[idx] = cmd;
          res = retryRes;
          raw = [res.stdout, res.stderr, res.error].filter(Boolean).join("\n");
          writeEnvProfile(repoRoot, retry.patch);
          envNotes.push(`env_learned(${retry.kind})`);
        }
      }
    }
    if (res.assertionEvidence) assertionEvidence.push(res.assertionEvidence);
    totalDurationMs += res.durationMs;
    deps.beforePersist?.();
    const unittest = UNITTEST.test(cmd);
    const kind = /^node --check /u.test(cmd) ? 'syntax'
      : /^(?:mvn test-compile|(?:gradle|\.\/gradlew) testClasses|go vet|python3? -m py_compile|(?:npx )?tsc)\b/u.test(cmd) ? 'compile'
      : unittest || /^(?:node --test|(?:python3? -m )?pytest|go test|(?:npx )?(?:vitest|jest)|(?:npm|pnpm|yarn|mvn|gradle|\.\/gradlew) test)\b/u.test(cmd) ? 'tests' : 'command';
    const observed = unittest ? !/[;&|<>\x60$\r\n]/u.test(cmd) && unittestCount(raw) > 0
      : probe?.passed > 0 || /(?:\b[1-9]\d* passed\b|(?:ℹ|#) pass [1-9]\d*\b|^ok\s+\S+\s+[\d.]+s|Tests run: [1-9]\d*, Failures: 0, Errors: 0)/mu.test(raw);
    const skipped = /(?:\b[1-9]\d* (?:skipped|deselected|todo|pending|xfailed)\b|(?:ℹ|#) (?:skipped|todo|cancelled) [1-9]\d*\b|#\s*(?:skip|todo)\b(?!\s+0\b)|--- SKIP:|\[no tests to run\]|Skipped: [1-9]\d*)/imu.test(raw);
    // Python 3.12+ exits with 5 for an empty suite. Older versions exit with 0.
    const emptySuite = unittest && res.exitCode === 5 && /\nRan 0 tests in [\d.]+s\n+NO TESTS RAN$/u.test(stripAnsi(raw).trimEnd());
    const status = res.exitCode !== 0 && !emptySuite ? 'fail' : kind === 'tests' && (!observed || skipped) ? 'unverified' : 'pass';
    const caseIds = kind === 'tests' ? testCaseIds(raw, status, testSource) : undefined;
    proof.executed.push({ command: cmd, kind, status, exitCode: res.exitCode, commandHash: hash, caseIds, testSource });
    checks[kind] = status;
    if (emptySuite) return stopEvidence('missing_test_results');
    // Only link explicit test files from successful runner invocations reporting actual passes.
    if (status === 'pass' && res.assertionsRun !== false && !skipped &&
        /^(?:node --test |(?:python3? -m )?pytest |go test |(?:npx )?(?:vitest|jest) )/u.test(cmd) &&
        !/[;&|<>\x60$\r\n]|--(?:test-name-pattern|test-skip-pattern|test-only|test-shard|grep|filter|shard|changedSince|onlyChanged|collect-only|listTests|testNamePattern)|\s-(?:[kt]|m(?!\s+pytest\b)|(?:run|skip)\b)/u.test(cmd) && observed) {
      testCommands.push(cmd);
      if (res.nodeExecution) nodeExecution.push(res.nodeExecution);
      if (res.assertionsRun && res.behaviorLinks) proof.behaviorLinks.push(...res.behaviorLinks);
    }
    combinedRaw += `${raw}\n`;
    if (res.exitCode !== 0) {
      const saved = persistRawVerifyLog(repoRoot, raw, new Date(), taskId);
      const dehydrated = dehydrateFailureLog(raw, { maxLines: maxLogLines });
      const breaker = recordBreakerFailure(breakerRoot, dehydrated.signature, { limit: strikeLimit, commandHash: hash, caseIds, testSource });
      const header = `FAIL | exit ${res.exitCode}, ${(res.durationMs / 1000).toFixed(2)}s, strike ${breaker.strikes}/${strikeLimit}`;
      const pointer = formatFullLogPointer(saved.relativePath, dehydrated.totalLines);
      const output = wrapUntrustedBlock("verify", [cmd, ...dehydrated.lines].join("\n"), { source: "command-output" });
      const bodyLines = [header, wrapUntrustedDocument([output]), pointer];
      if (activeCtxIds.length > 0) {
        bodyLines.push(`ctx_session: ${activeCtxIds.join(",")} (if misleading, identify the specific --ids before feedback)`);
      }
      const rawLines = Math.max(1, dehydrated.totalLines);
      const outLines = dehydrated.lines.length;
      const compressionPct = Math.max(0, Math.round(((rawLines - outLines) / rawLines) * 100));
      const afterFp = computeTargetFingerprint(repoRoot, { scope, baseRef });
      saveOutcome(repoRoot, {
        at: new Date().toISOString(),
        ok: false,
        exitCode: breaker.tripped ? 3 : 1,
        breakerTripped: breaker.tripped,
        commands,
        recoveredFromFailure: false,
        signature: dehydrated.signature,
        ctxSessionIds: activeCtxIds,
        ctxUseId: options.ctxUseId,
        ...buildEvidenceMeta(beforeFp, afterFp, "fail"),
      }, taskId);
      if (breaker.tripped) updateDeliveryStatus(repoRoot, "handed_off", { taskId });
      recordTrace({
        plugin: "craft-super-code",
        cmd: "verify",
        outcome: breaker.tripped ? "tripped" : "fail",
        durationMs: totalDurationMs,
        repoRoot,
        metrics: { ...taskMetric,
          mode: options.mode,
          raw_lines: rawLines,
          out_lines: outLines,
          compression_pct: compressionPct,
          strikes: breaker.strikes,
          breaker_tripped: breaker.tripped,
          error_type: dehydrated.signature.errorType,
          ctx_session_active: activeCtxIds.length > 0,
        },
      });
      if (breaker.strikes === 2 && !breaker.tripped) {
        bodyLines.push("STRIKE 2 (Attack the Premise): 同类错误已连续失败 2 次。第 3 次尝试前先用 1 句话写出并反驳你的隐含前提，核对真实输入/状态证据后再改。");
      }
      if (breaker.tripped) {
        bodyLines.push("", formatBreakerDiagnosis(breaker, strikeLimit));
        return { exitCode: 3, ok: false, breakerOpen: true, text: bodyLines.join("\n"), signature: dehydrated.signature, fullLog: saved.relativePath, state: breaker, ctxSessionIds: activeCtxIds };
      }
      return { exitCode: 1, ok: false, breakerOpen: false, text: bodyLines.join("\n"), signature: dehydrated.signature, fullLog: saved.relativePath, state: breaker, ctxSessionIds: activeCtxIds };
    }
  }

  let retirement;
  if (runAntiGaming) {
    const anti = deps.antiGamingScan ? deps.antiGamingScan(repoRoot)
      : scanRepoAntiGaming(repoRoot, scope === 'commit' ? beforeFp.baseSha : 'HEAD');
    if (anti.error) {
      saveOutcome(repoRoot, {
        at: new Date().toISOString(),
        ok: false,
        exitCode: 2,
        commands,
        ctxSessionIds: activeCtxIds,
        ctxUseId: options.ctxUseId,
        ...buildEvidenceMeta(beforeFp, computeTargetFingerprint(repoRoot, { scope, baseRef }), 'fail'),
      }, taskId);
      return { exitCode: 2, ok: false, breakerOpen: false, text: `craft-verify: anti-gaming check unavailable: ${anti.error}` };
    }
    if (!anti.ok) retirement = reviewedRetirement(repoRoot, taskId, beforeFp, anti.findings, commands);
    if (!anti.ok && !retirement) {
      const detail = anti.findings.slice(0, 10).map((f) => `  ${f.severity.toUpperCase()} ${f.file}:${f.line} [${f.rule}] ${f.evidence}`).join("\n");
      const afterFp = computeTargetFingerprint(repoRoot, { scope, baseRef });
      saveOutcome(repoRoot, {
        at: new Date().toISOString(),
        ok: false,
        exitCode: 1,
        commands,
        recoveredFromFailure: false,
        ctxSessionIds: activeCtxIds,
        ctxUseId: options.ctxUseId,
        testCommands,
        blockedFindings: digest(JSON.stringify(identify(anti.findings).map(f => f.id))),
        ...buildEvidenceMeta(beforeFp, afterFp, "fail"),
      }, taskId);
      recordTrace({
        plugin: "craft-super-code",
        cmd: "verify",
        outcome: "denied",
        durationMs: totalDurationMs,
        repoRoot,
        metrics: { ...taskMetric, mode: options.mode, anti_gaming_findings: anti.findings.length },
      });
      return { exitCode: 1, ok: false, breakerOpen: false, text: `FAIL | anti-gaming gate detected weakened checks\n${detail}`, findings: anti.findings };
    }
  }

  const runSecurity = options.securityScan === true || (options.securityScan !== false && options.mode === "all");
  if (runSecurity) {
    const secFindings = (deps.securityScan ? deps.securityScan(repoRoot) : scanSecurityChanges(repoRoot))
      .filter((f) => f.action === "block");
    if (secFindings.length > 0) {
      const detail = secFindings.slice(0, 10).map((f) => `  ${f.severity} ${f.file}:${f.line} [${f.ruleName}/${f.cwe}] ${f.fixHint}`).join("\n");
      saveOutcome(repoRoot, {
        at: new Date().toISOString(),
        ok: false,
        exitCode: 1,
        commands,
        recoveredFromFailure: false,
        ctxSessionIds: activeCtxIds,
        ctxUseId: options.ctxUseId,
        ...buildEvidenceMeta(beforeFp, computeTargetFingerprint(repoRoot, { scope, baseRef }), 'fail'),
      }, taskId);
      recordTrace({
        plugin: "craft-super-code",
        cmd: "verify",
        outcome: "denied",
        durationMs: totalDurationMs,
        repoRoot,
        metrics: { mode: options.mode, security_findings: secFindings.length },
      });
      return {
        exitCode: 1,
        ok: false,
        breakerOpen: false,
        text: `FAIL | security gate detected ${secFindings.length} blocking vulnerability(ies) (auto-fix required)\n${detail}`,
        securityFindings: secFindings,
      };
    }
  }

  if (checks.tests === 'pass') {
    try {
      if (selection === undefined) selection = behaviorScope(repoRoot, beforeFp, baseRef);
      behaviorEvidence(repoRoot, proof, config, selection, options);
    } catch (error) { return stopEvidence(error.message); }
  }
  const requiredMutation = options.mutationReport || (config.testStrategy.mutationTesting === 'always' && proof.quality?.selected.length);
  if (requiredMutation && proof.mutation?.status !== 'pass') {
    const status = proof.mutation?.status ?? 'unverified';
    checks.behavior = status;
    return stopEvidence(proof.mutation?.reason ?? 'mutation_not_proven', status);
  }
  if (options.coverage) {
    const covGate = deps.coverageGate ?? runCoverageGate;
    const current = computeTargetFingerprint(repoRoot, { scope, baseRef });
    const verified = checks.tests === 'pass' && checks.behavior === 'pass' && !incrementalPlan.noMappedTests &&
      beforeFp.ok && current.ok && current.digest === beforeFp.digest && current.baseSha === beforeFp.baseSha && current.branch === beforeFp.branch;
    const covRes = covGate({
      verifyReceipt: verified ? { ...proof, scope, taskId, baseSha: beforeFp.baseSha, branch: beforeFp.branch,
        diffHash: beforeFp.digest, status: 'pass', ok: true, exitCode: 0 } : undefined,
      coverage: options.coverage,
      root: repoRoot,
      base: baseRef,
      scope,
      taskId,
      diff: null,
      includeUntracked: options.includeUntracked === true,
      ...task?.thresholds,
    });
    if (covRes.exitCode !== 0) {
      const afterFp = computeTargetFingerprint(repoRoot, { scope, baseRef });
      if (afterFp.digest !== beforeFp.digest) checks.behavior = 'unverified';
      saveOutcome(repoRoot, {
        at: new Date().toISOString(),
        ok: false,
        exitCode: covRes.exitCode,
        coverageFailure: !!covRes.report,
        commands,
        recoveredFromFailure: false,
        ctxSessionIds: activeCtxIds,
        ctxUseId: options.ctxUseId,
        ...buildEvidenceMeta(beforeFp, afterFp, "fail"),
      }, taskId);
      return { exitCode: covRes.exitCode, ok: false, breakerOpen: false, text: covRes.text, coverage: covRes.report };
    }
  }

  const afterFp = computeTargetFingerprint(repoRoot, { scope, baseRef });
  const evidenceMeta = buildEvidenceMeta(beforeFp, afterFp, "pass");
  if (scope === 'commit') {
    if (!atCleanCommit()) return stopEvidence('commit_requires_clean_worktree');
    evidenceMeta.cleanHead = beforeFp.headSha;
  }
  const nowIso = new Date().toISOString();
  const sameTarget = afterFp.ok && !evidenceMeta.mutatedDuringRun && beforeFp.branch === afterFp.branch && beforeFp.baseSha === afterFp.baseSha;
  if (!sameTarget) checks.behavior = 'unverified';
  if (evidenceMeta.mutatedDuringRun) {
    saveOutcome(repoRoot, {
      at: nowIso,
      ok: false,
      exitCode: 1,
      commands,
      recoveredFromFailure: false,
      ctxSessionIds: activeCtxIds,
      ctxUseId: options.ctxUseId,
      ...evidenceMeta,
    }, taskId);
    recordTrace({
      plugin: "craft-super-code",
      cmd: "verify",
      outcome: "fail",
      durationMs: totalDurationMs,
      repoRoot,
      metrics: { ...taskMetric, mode: options.mode, mutated_during_run: true },
    });
    return {
      exitCode: 1,
      ok: false,
      breakerOpen: false,
      mutatedDuringRun: true,
      diffHash: evidenceMeta.diffHash,
      text: `UNVERIFIED | workspace mutated during verification (before=${evidenceMeta.beforeDigest} after=${evidenceMeta.afterDigest})`,
    };
  }

  if (incrementalPlan.noMappedTests || proof.executed.some(item => item.status === 'unverified')) {
    checks.tests = 'unverified';
    const reason = incrementalPlan.noMappedTests ? 'no_mapped_tests' : 'missing_test_results';
    const result = { ...proof, ok: false, exitCode: 2, status: 'unverified', reason, breakerOpen: false };
    saveOutcome(repoRoot, { at: nowIso, commands, ...evidenceMeta, ...result, testCommands, assertionEvidence, nodeExecution }, taskId);
    return { ...result, text: `UNVERIFIED | ${reason} | ${incrementalPlan.notes.join(' | ')}` };
  }
  const normal = separateRegression && taskId && readTaskEvidence(repoRoot, 'verify', { taskId });
  if (normal?.ok && (!sameTarget || !task || !matchesRegression(repoRoot, task, afterFp, normal, probe, selection.targets))) {
    return stopEvidence('regression_without_matching_verification');
  }
  // A narrower replay may omit other targets only when the intact normal run
  // already proved them. Keep this replay's own behavior check unverified.
  const partialReplay = normal?.ok && checks.behavior === 'unverified' && proof.quality?.missing.length &&
    !proof.quality.incomplete.length && !proof.quality.missing.includes(probe.file);
  // The legacy command result is distinct from delivery evidence. Preserve the
  // command's exit status, but never allow a partial test to certify a mapped change.
  if (checks.tests === 'pass' && checks.behavior !== 'pass' && !partialReplay) {
    if (config.testStrategy.requireBehaviorAssertions && (!selection || selection.targets.length)) testCommands.length = 0;
    if (isolated || options.mutationReport || requiredMutation || proof.quality?.findings.some(f => f.rule === 'production-test-branch')) {
      return stopEvidence(proof.quality?.findings[0]?.rule ?? 'missing_behavior_assertions', checks.behavior);
    }
  }
  const recovered = isolated ? [] : recordBreakerPass(breakerRoot, proof.executed);
  let capturedDraft;
  if (recovered.length && process.env.CRAFT_CTX_AUTO_LEARN !== 'off'
      && !collectionPaused(process.cwd()) && !collectionPaused(repoRoot)) {
    try {
      for (const {failure,command} of recovered) {
        const draft = appendRecoveryDraft(repoRoot, failure, command, nowIso, taskId);
        capturedDraft ??= draft;
      }
    } catch { process.stderr.write('Recovery draft unavailable. Review the current result before rerunning.\n'); }
  }
  const recovery = capturedDraft && recovered.length === 1 ? { evidenceId: capturedDraft.evidenceId,
    commandHash: recovered[0].failure.commandHash, caseIds: recovered[0].failure.caseIds } : undefined;
  const saved = saveOutcome(repoRoot, {
    at: nowIso,
    ok: true,
    exitCode: 0,
    commands,
    recoveredFromFailure: Boolean(capturedDraft),
    implementationDigest: checks.behavior === 'pass' && (recovery || options.ctxUseId)
      ? contentIdentity(repoRoot, proof.behaviorLinks.map(link => link.file)) : undefined,
    recovery,
    ctxSessionIds: activeCtxIds,
    ...evidenceMeta,
    testCommands,
    assertionEvidence,
    nodeExecution,
    antiGaming: runAntiGaming,
    retirement,
    ctxUseId: checks.behavior === 'pass' ? options.ctxUseId : undefined,
  }, taskId);
  if (!saved) return invalid('task plan changed during verification');
  const summary = summarizePassCount(combinedRaw, commands.length);
  const passBase = formatVerifyPass(summary, totalDurationMs);
  const passParts = [passBase, ...incrementalPlan.notes, ...envNotes];
  if (proof.quality) passParts.push(`behavior=${checks.behavior}`);
  if (proof.regression) passParts.push(`regression=${proof.regression.status}`);
  if (proof.mutation) passParts.push(`mutation=${proof.mutation.status}`);
  const simplicityFindings = deps.simplicityScan
    ? deps.simplicityScan(repoRoot, baseRef)
    : scanDiffSimplicity(repoRoot, baseRef);
  if (simplicityFindings.length > 0) {
    const items = simplicityFindings.slice(0, 3).map((f) => `${f.file}:${f.line} ${f.kind}${f.detail ? `(${f.detail})` : ""}`).join(", ");
    passParts.push(`simplicity_hint: ${items}`);
  }
  for (const proof of assertionEvidence) {
    if (proof.reason !== 'verified') passParts.push(`断言证据未通过 (${proof.reason})`);
  }
  if (activeCtxIds.length > 0) {
    passParts.push(`ctx_session: ${activeCtxIds.join(",")} (run craft-ctx feedback --from-verify)`);
  }
  if (capturedDraft) {
    passParts.push(`draft_captured: ${capturedDraft.file}/${capturedDraft.errorType} (run craft-ctx maintain to review)`);
  }
  const passText = passParts.join(" | ");
  recordTrace({
    plugin: "craft-super-code",
    cmd: "verify",
    outcome: "ok",
    durationMs: totalDurationMs,
    repoRoot,
    metrics: { ...taskMetric,
      ...(afterFp.ok && evidenceMeta.diffHash && {artifact_ref:createHash('sha256').update(evidenceMeta.diffHash).digest('hex')}),
      ...(options.ctxUseId && checks.behavior === 'pass' && {use_ref:createHash('sha256').update(options.ctxUseId).digest('hex')}),
      mode: options.mode, commands: commands.length, ctx_session_active: activeCtxIds.length > 0, draft_captured: Boolean(capturedDraft) },
  });
  return {
    exitCode: 0,
    ok: true,
    breakerOpen: false,
    ...proof,
    text: passText,
    assertionEvidence,
    nodeExecution,
    ...(activeCtxIds.length > 0 ? { ctxSessionIds: activeCtxIds } : {}),
    ...(capturedDraft ? { capturedDraft } : {}),
  };
}

export function main(argv = process.argv.slice(2)) {
  let options;
  try {
    options = parseVerifyArgs(argv);
  } catch (error) {
    process.stderr.write(`craft-verify: ${error.message}\n`);
    return 2;
  }
  if (options.help) {
    process.stdout.write("Usage: craft-verify [--root DIR] [--mode all|build|lint|typecheck|test] [--cmd CMD] [--trust-commands] [--full|--incremental] [--sample N] [--mutate SOURCE [--max-mutants 1..5] | --regression SOURCE [--base REF] | --mutation-report FILE] [--show-env|--reset-env] [--max-lines N] [--anti-gaming|--no-anti-gaming] [--reset-breaker] [--json]\n");
    return 0;
  }
  const result = runVerify(options);
  process.stdout.write(`${options.json ? JSON.stringify(result, null, 2) : result.text}\n`);
  return result.exitCode;
}

const invokedDirectly =
  Boolean(process.argv[1])
  && fs.existsSync(process.argv[1])
  && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)
  && path.basename(process.argv[1]) === "craft-verify.mjs";
if (invokedDirectly) {
  process.exitCode = main();
}
