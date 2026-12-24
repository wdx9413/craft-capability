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
import { Sanitizer, EXTENDED_RULES } from '@craft/capability-datasec/rules';
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { loadCraftConfig } from "craft-common-base/craft-config";
import { formatFullLogPointer, formatVerifyPass } from "craft-common-base/compact-output";
import { createHash } from "node:crypto";
import { recordTrace } from "craft-common-base/trace";
import { dehydrateFailureLog, persistRawVerifyLog } from "./lib/log-dehydrate.mjs";
import {
  DEFAULT_STRIKE_LIMIT,
  formatBreakerDiagnosis,
  readBreakerState,
  recordBreakerFailure,
  resetBreaker,
} from "./lib/circuit-breaker.mjs";
import { digest } from './lib/worktree-snapshot.mjs';
import { identify, reviewedRetirement } from './lib/delivery.mjs';
import { recordAttempt } from './lib/outcomes.mjs';
import { scanRepoAntiGaming } from "./gate-edit-check.mjs";
import { runCoverageGate } from "./craft-coverage.mjs";
import { computeTargetFingerprint } from "./lib/diff-fingerprint.mjs";
import { sanitizeTaskId, getTaskDir, readTaskState, recordTaskEvidence, updateDeliveryStatus } from "./lib/task-state.mjs";
import { scanChanges as scanSecurityChanges } from "./craft-security.mjs";
import { projectPolicy } from "./lib/project-policy.mjs";
import { refineCommandsIncrementally, scanDiffSimplicity } from "./lib/incremental-verify.mjs";
import { detectMavenRetryAction, prepareVerifyEnv } from "./lib/env-learner.mjs";
import { findRuntimeFile, resolveRuntimeTmpDir } from "./lib/runtime-paths.mjs";
import { readEnvProfile, resetEnvProfile, writeEnvProfile } from "../../shared/project-anchor.mjs";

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
    else if (arg === "--timeout-ms") args.timeoutMs = Number(argv[++i]);
    else if (arg === "--max-lines") args.maxLogLines = Number(argv[++i]);
    else if (arg === "--no-anti-gaming") args.antiGaming = false;
    else if (arg === "--anti-gaming") args.antiGaming = true;
    else if (arg === "--no-security") args.securityScan = false;
    else if (arg === "--security") args.securityScan = true;
    else if (arg === "--coverage") args.coverage = argv[++i];
    else if (arg === "--include-untracked") args.includeUntracked = true;
    else if (arg === "--check-all-scripts") args.checkAllScripts = true;
    else if (arg === "--full") args.full = true;
    else if (arg === "--incremental") args.incremental = true;
    else if (arg === "--show-env") args.showEnv = true;
    else if (arg === "--reset-env") args.resetEnv = true;
    else if (arg === "--probe") args.probe = true;
    else if (arg === "--reset-breaker") args.reset = true;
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

/** Auto-detect sensible verification commands for Java / TS-JS / Python / Go repos. */
export function detectDefaultCommands(repoRoot) {
  const pomPath = path.join(repoRoot, "pom.xml");
  if (fs.existsSync(pomPath)) {
    const pom = fs.readFileSync(pomPath, "utf8");
    return /<skipTests>\s*true\s*<\/skipTests>/iu.test(pom) ? ["mvn test -DskipTests=false"] : ["mvn test"];
  }
  if (fs.existsSync(path.join(repoRoot, "gradlew"))) return ["./gradlew test"];
  if (fs.existsSync(path.join(repoRoot, "build.gradle")) || fs.existsSync(path.join(repoRoot, "build.gradle.kts"))) return ["gradle test"];
  if (fs.existsSync(path.join(repoRoot, "go.mod"))) return ["go test ./..."];
  if (fs.existsSync(path.join(repoRoot, "pyproject.toml")) || fs.existsSync(path.join(repoRoot, "pytest.ini"))) return ["pytest -q"];
  const pkgPath = path.join(repoRoot, "package.json");
  if (fs.existsSync(pkgPath)) {
    try {
      const pkg = JSON.parse(fs.readFileSync(pkgPath, "utf8"));
      if (pkg?.scripts?.test) return ["npm test"];
    } catch {
      // malformed package.json falls through
    }
  }
  return [];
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

function readCachedProfileCommands(repoRoot, mode) {
  const file = findRuntimeFile(repoRoot, "profile.json");
  const legacyFile = path.join(repoRoot, ".craft", "profile.json");
  const chosen = fs.existsSync(file) ? file : legacyFile;
  if (!fs.existsSync(chosen)) return [];
  try {
    const profile = JSON.parse(fs.readFileSync(chosen, "utf8"));
    const cmds = profile?.commands || {};
    if (mode === "all") return [cmds.lint, cmds.typecheck, cmds.build, cmds.test].filter(Boolean);
    return typeof cmds[mode] === "string" && cmds[mode] ? [cmds[mode]] : [];
  } catch {
    return [];
  }
}

/** Resolve commands from CLI `--cmd`, `.craft/config.yaml`, `.super-code/policy.json`, or stack auto-detect. */
export function resolveVerifyCommands(repoRoot, mode, explicitCmd, craftConfig, checkAllScripts = false) {
  if (explicitCmd) return [explicitCmd];
  const v = craftConfig.verify || {};
  if (mode === "all") {
    if (Array.isArray(v.all) && v.all.length > 0) return [...v.all];
    const picked = [v.lint, v.typecheck, v.build, v.test].filter(Boolean);
    if (picked.length > 0) return picked;
  } else if (typeof v[mode] === "string" && v[mode]) {
    return [v[mode]];
  }

  const policyPath = path.join(repoRoot, ".super-code", "policy.json");
  if (fs.existsSync(policyPath)) {
    try {
      const policy = JSON.parse(fs.readFileSync(policyPath, "utf8"));
      const modes = mode === "all" ? ["fast", "full"] : [mode];
      const cmds = [];
      for (const m of modes) {
        const list = Array.isArray(policy?.checks?.[m]) ? policy.checks[m] : [];
        for (const cmd of list) {
          if (typeof cmd === "string" && cmd.trim() && !cmd.trim().startsWith("#")) cmds.push(cmd.trim());
        }
      }
      if (cmds.length > 0) return cmds;
    } catch {
      // fall through to auto-detect
    }
  }
  const cachedProfile = readCachedProfileCommands(repoRoot, mode);
  if (cachedProfile.length > 0) return cachedProfile;

  if (mode === "all" && checkAllScripts) {
    const pkgPath = path.join(repoRoot, "package.json");
    if (fs.existsSync(pkgPath)) {
      const pkg = JSON.parse(fs.readFileSync(pkgPath, "utf8"));
      const ordered = ["lint", "typecheck", "build", "test"]
        .filter((key) => typeof pkg?.scripts?.[key] === "string" && pkg.scripts[key].trim())
        .map((key) => (key === "test" ? "npm test" : `npm run ${key}`));
      if (ordered.length > 0) return ordered;
    }
  }
  if (mode === "all" || mode === "test") return detectDefaultCommands(repoRoot);
  // A successful test run says nothing about a requested lint, typecheck or build.
  const pkgPath = path.join(repoRoot, "package.json");
  if (!fs.existsSync(pkgPath)) return [];
  try {
    const pkg = JSON.parse(fs.readFileSync(pkgPath, "utf8"));
    return pkg?.scripts?.[mode] ? [`npm run ${mode}`] : [];
  } catch {
    return [];
  }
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

/** Extract concise pass summary (e.g., test count) from raw stdout/stderr. */
export function summarizePassCount(rawOutput, commandCount) {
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

function persistVerifyOutcome(repoRoot, outcome, taskId = null) {
  const receipt = recordTaskEvidence(repoRoot, 'verify', outcome, { taskId });
  recordAttempt(repoRoot, taskId, receipt);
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

function appendRecoveryDraft(repoRoot, failureEntry, commands, nowIso, taskId) {
  const tmpDir = resolveRuntimeTmpDir(repoRoot);
  fs.mkdirSync(tmpDir, { recursive: true });
  const draftsPath = path.join(tmpDir, "ctx-drafts.jsonl");
  const clean = new Sanitizer(EXTENDED_RULES, () => '[REDACTED]');
  const draft = {
    at: nowIso,
    taskId,
    command: clean.text(commands.join(" && ")),
    file: failureEntry.file,
    errorType: failureEntry.errorType,
    headline: clean.text(failureEntry.headline || "unknown"),
    strikes: failureEntry.strikes,
  };
  const existing = fs.existsSync(draftsPath)
    ? fs.readFileSync(draftsPath, "utf8").split(/\r?\n/u).filter((l) => l.trim())
    : [];
  const next = [...existing.slice(-(MAX_CTX_DRAFTS - 1)), JSON.stringify(draft)];
  fs.writeFileSync(draftsPath, `${next.join("\n")}\n`, "utf8");
  return draft;
}

export function runVerify(options, deps = {}) {
  const repoRoot = path.resolve(options.root);
  const saveOutcome = (...args) => {
    deps.beforePersist?.();
    return persistVerifyOutcome(...args);
  };
  const execFn = deps.exec ?? defaultExec;
  const craftConfig = loadCraftConfig(repoRoot);
  const strikeLimit = craftConfig.verify.circuitBreakerLimit ?? DEFAULT_STRIKE_LIMIT;
  const scope = options.scope || "workspace";
  const baseRef = options.base || "HEAD";
  const selected = options.taskId || process.env.SC_TASK_ID || readTaskState(repoRoot).taskId;
  const taskId = selected ? sanitizeTaskId(selected) : null;

  const taskMetric = taskId ? {
    task_hash: createHash("sha256").update(JSON.stringify([path.resolve(repoRoot), taskId])).digest("hex").slice(0, 24),
  } : {};
  const breakerRoot = taskId ? getTaskDir(repoRoot, taskId) : repoRoot;
  const priorBreaker = readBreakerState(breakerRoot);
  const priorFailure = priorBreaker.history.length > 0
    ? { ...priorBreaker.history[priorBreaker.history.length - 1], strikes: priorBreaker.strikes }
    : null;

  if (options.reset) resetBreaker(breakerRoot);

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

  const rawCommands = resolveVerifyCommands(repoRoot, options.mode, options.command, craftConfig, options.checkAllScripts === true);
  if (rawCommands.length === 0) {
    return {
      exitCode: 2,
      ok: false,
      breakerOpen: false,
      text: "craft-verify: no verification command configured (.craft/config.yaml) or detected",
    };
  }
  let policyVerify = { scope: "incremental", mavenDisableJacocoCheck: true };
  try {
    policyVerify = projectPolicy(repoRoot, {}, undefined, true).verify || policyVerify;
  } catch { /* fall back to default incremental policy */ }
  const incrementalPlan = refineCommandsIncrementally(repoRoot, rawCommands, {
    explicitCmd: Boolean(options.command),
    full: options.full === true,
    verifyScope: options.incremental === true ? "incremental" : policyVerify.scope,
    mavenDisableJacocoCheck: policyVerify.mavenDisableJacocoCheck,
    mode: options.mode,
    baseRef,
    changedFiles: deps.changedFiles,
  });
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
  const runAntiGaming = options.antiGaming ?? craftConfig.verify.antiGaming ?? false;

  const beforeFp = computeTargetFingerprint(repoRoot, { scope, baseRef });
  const activeCtxIds = readActiveContextSession(repoRoot, taskId);
  let totalDurationMs = 0;
  let combinedRaw = "";
  const testCommands = [];
  const assertionEvidence = [];
  const nodeExecution = [];
  for (let idx = 0; idx < commands.length; idx += 1) {
    let cmd = commands[idx];
    let res = runAntiGaming && /^node --test /u.test(cmd)
      ? collectAssertions(cmd, repoRoot, (directory) => execFn(cmd, repoRoot, timeoutMs, directory, extraEnv))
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
    // Only link explicit test files from successful runner invocations reporting actual passes.
    if (res.exitCode === 0 && res.assertionsRun !== false && !/(?:\b[1-9]\d* (?:skipped|deselected|todo|pending|xfailed)\b|(?:ℹ|#) (?:skipped|todo|cancelled) [1-9]\d*\b|#\s*(?:skip|todo)\b(?!\s+0\b)|--- SKIP:|\[no tests to run\])/imu.test(raw) &&
        /^(?:node --test |(?:python3? -m )?pytest |go test |(?:npx )?(?:vitest|jest) )/u.test(cmd) &&
        !/[;&|<>\x60$\r\n]|--(?:test-name-pattern|test-skip-pattern|test-only|test-shard|grep|filter|shard|changedSince|onlyChanged|collect-only|listTests|testNamePattern)|\s-(?:[kt]|m(?!\s+pytest\b)|(?:run|skip)\b)/u.test(cmd) && /(?:\b[1-9]\d* passed\b|(?:ℹ|#) pass [1-9]\d*\b|^ok\s+\S+\s+[\d.]+s)/mu.test(raw)) {
      testCommands.push(cmd);
      if (res.nodeExecution) nodeExecution.push(res.nodeExecution);
    }
    combinedRaw += `${raw}\n`;
    if (res.exitCode !== 0) {
      const saved = persistRawVerifyLog(repoRoot, raw, new Date(), taskId);
      const dehydrated = dehydrateFailureLog(raw, { maxLines: maxLogLines });
      const breaker = recordBreakerFailure(breakerRoot, dehydrated.signature, { limit: strikeLimit });
      const header = `FAIL | ${cmd} (exit ${res.exitCode}, ${(res.durationMs / 1000).toFixed(2)}s, strike ${breaker.strikes}/${strikeLimit})`;
      const pointer = formatFullLogPointer(saved.relativePath, dehydrated.totalLines);
      const bodyLines = [header, ...dehydrated.lines, pointer];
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
    const anti = deps.antiGamingScan ? deps.antiGamingScan(repoRoot) : scanRepoAntiGaming(repoRoot);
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

  if (options.coverage) {
    const covGate = deps.coverageGate ?? runCoverageGate;
    const covRes = covGate({
      coverage: options.coverage,
      root: repoRoot,
      base: baseRef,
      scope,
      taskId,
      diff: null,
      includeUntracked: options.includeUntracked === true,
      ...readTaskState(repoRoot, { taskId }).task?.thresholds,
    });
    if (covRes.exitCode !== 0) {
      const afterFp = computeTargetFingerprint(repoRoot, { scope, baseRef });
      saveOutcome(repoRoot, {
        at: new Date().toISOString(),
        ok: false,
        exitCode: covRes.exitCode,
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
  const nowIso = new Date().toISOString();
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

  resetBreaker(breakerRoot);
  const capturedDraft = priorFailure ? appendRecoveryDraft(repoRoot, priorFailure, commands, nowIso, taskId) : null;
  saveOutcome(repoRoot, {
    at: nowIso,
    ok: true,
    exitCode: 0,
    commands,
    recoveredFromFailure: Boolean(capturedDraft),
    ctxSessionIds: activeCtxIds,
    ...evidenceMeta,
    testCommands,
    assertionEvidence,
    nodeExecution,
    antiGaming: runAntiGaming,
    retirement,
    ctxUseId: options.ctxUseId,
  }, taskId);
  const summary = summarizePassCount(combinedRaw, commands.length);
  const passBase = formatVerifyPass(summary, totalDurationMs);
  const passParts = [passBase, ...incrementalPlan.notes, ...envNotes];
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
    metrics: { ...taskMetric, mode: options.mode, commands: commands.length, ctx_session_active: activeCtxIds.length > 0, draft_captured: Boolean(capturedDraft) },
  });
  return {
    exitCode: 0,
    ok: true,
    breakerOpen: false,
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
    process.stdout.write("Usage: craft-verify [--root DIR] [--mode all|build|lint|typecheck|test] [--cmd CMD] [--full|--incremental] [--show-env|--reset-env] [--max-lines N] [--anti-gaming|--no-anti-gaming] [--reset-breaker] [--json]\n");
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
