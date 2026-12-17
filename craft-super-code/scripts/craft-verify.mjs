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
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { loadCraftConfig } from "craft-common-base/craft-config";
import { formatFullLogPointer, formatVerifyPass } from "craft-common-base/compact-output";
import { recordTrace } from "craft-common-base/trace";
import { dehydrateFailureLog, persistRawVerifyLog } from "./lib/log-dehydrate.mjs";
import {
  DEFAULT_STRIKE_LIMIT,
  formatBreakerDiagnosis,
  readBreakerState,
  recordBreakerFailure,
  resetBreaker,
} from "./lib/circuit-breaker.mjs";
import { scanRepoAntiGaming } from "./gate-edit-check.mjs";

export function parseVerifyArgs(argv) {
  const args = {
    root: process.cwd(),
    mode: "all",
    command: null,
    timeoutMs: null,
    maxLogLines: null,
    antiGaming: null,
    reset: false,
    json: false,
    help: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--root") args.root = argv[++i] || "";
    else if (arg === "--mode") args.mode = argv[++i] || "";
    else if (arg === "--cmd") args.command = argv[++i] || "";
    else if (arg === "--timeout-ms") args.timeoutMs = Number(argv[++i]);
    else if (arg === "--max-lines") args.maxLogLines = Number(argv[++i]);
    else if (arg === "--no-anti-gaming") args.antiGaming = false;
    else if (arg === "--anti-gaming") args.antiGaming = true;
    else if (arg === "--reset-breaker") args.reset = true;
    else if (arg === "--json") args.json = true;
    else if (arg === "--help" || arg === "-h") args.help = true;
    else throw new Error(`unknown option: ${arg}`);
  }
  if (!["all", "build", "lint", "typecheck", "test"].includes(args.mode)) {
    throw new Error(`invalid mode: ${args.mode}`);
  }
  return args;
}

/** Auto-detect sensible verification commands for Java / TS-JS / Python / Go repos. */
export function detectDefaultCommands(repoRoot) {
  if (fs.existsSync(path.join(repoRoot, "pom.xml"))) return ["mvn test"];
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

/** Resolve commands from CLI `--cmd`, `.craft/config.yaml`, `.super-code/policy.json`, or stack auto-detect. */
export function resolveVerifyCommands(repoRoot, mode, explicitCmd, craftConfig) {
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

function defaultExec(command, cwd, timeoutMs) {
  const started = Date.now();
  const res = spawnSync(command, {
    shell: true,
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
export function readActiveContextSession(repoRoot) {
  const receiptPath = path.join(repoRoot, ".craft", "tmp", "ctx-session.json");
  if (!fs.existsSync(receiptPath)) return [];
  try {
    const data = JSON.parse(fs.readFileSync(receiptPath, "utf8"));
    if (!data || data.consumed === true || !Array.isArray(data.injectedIds)) return [];
    return [...new Set(data.injectedIds.filter((id) => typeof id === "string" && id.trim().length > 0))];
  } catch {
    return [];
  }
}

export function runVerify(options, deps = {}) {
  const repoRoot = path.resolve(options.root);
  const execFn = deps.exec ?? defaultExec;
  const craftConfig = loadCraftConfig(repoRoot);
  const strikeLimit = craftConfig.verify.circuitBreakerLimit ?? DEFAULT_STRIKE_LIMIT;

  if (options.reset) resetBreaker(repoRoot);

  const preState = readBreakerState(repoRoot);
  if (preState.tripped) {
    recordTrace({
      plugin: "craft-super-code",
      cmd: "verify",
      outcome: "tripped",
      durationMs: 0,
      repoRoot,
      metrics: { mode: options.mode, strikes: preState.strikes, breaker_tripped: true, error_type: preState.errorType ?? "unknown" },
    });
    return {
      exitCode: 3,
      ok: false,
      breakerOpen: true,
      text: formatBreakerDiagnosis(preState, strikeLimit),
      state: preState,
    };
  }

  const commands = resolveVerifyCommands(repoRoot, options.mode, options.command, craftConfig);
  if (commands.length === 0) {
    return {
      exitCode: 2,
      ok: false,
      breakerOpen: false,
      text: "craft-verify: no verification command configured (.craft/config.yaml) or detected",
    };
  }

  const timeoutMs = Number.isSafeInteger(options.timeoutMs) && options.timeoutMs > 0
    ? options.timeoutMs
    : (craftConfig.verify.timeoutMs ?? 120_000);
  const maxLogLines = Number.isSafeInteger(options.maxLogLines) && options.maxLogLines > 0
    ? options.maxLogLines
    : (craftConfig.verify.maxLogLines ?? 35);
  const runAntiGaming = options.antiGaming ?? craftConfig.verify.antiGaming ?? false;

  const activeCtxIds = readActiveContextSession(repoRoot);
  let totalDurationMs = 0;
  let combinedRaw = "";
  for (const cmd of commands) {
    const res = execFn(cmd, repoRoot, timeoutMs);
    totalDurationMs += res.durationMs;
    const raw = [res.stdout, res.stderr, res.error].filter(Boolean).join("\n");
    combinedRaw += `${raw}\n`;
    if (res.exitCode !== 0) {
      const saved = persistRawVerifyLog(repoRoot, raw);
      const dehydrated = dehydrateFailureLog(raw, { maxLines: maxLogLines });
      const breaker = recordBreakerFailure(repoRoot, dehydrated.signature, { limit: strikeLimit });
      const header = `FAIL | ${cmd} (exit ${res.exitCode}, ${(res.durationMs / 1000).toFixed(2)}s, strike ${breaker.strikes}/${strikeLimit})`;
      const pointer = formatFullLogPointer(saved.relativePath, dehydrated.totalLines);
      const bodyLines = [header, ...dehydrated.lines, pointer];
      if (activeCtxIds.length > 0) {
        bodyLines.push(`ctx_session: ${activeCtxIds.join(",")} (if misleading, run craft-ctx feedback --from-session --outcome fail)`);
      }
      const rawLines = Math.max(1, dehydrated.totalLines);
      const outLines = dehydrated.lines.length;
      const compressionPct = Math.max(0, Math.round(((rawLines - outLines) / rawLines) * 100));
      recordTrace({
        plugin: "craft-super-code",
        cmd: "verify",
        outcome: breaker.tripped ? "tripped" : "fail",
        durationMs: totalDurationMs,
        repoRoot,
        metrics: {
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
      if (breaker.tripped) {
        bodyLines.push("", formatBreakerDiagnosis(breaker, strikeLimit));
        return { exitCode: 3, ok: false, breakerOpen: true, text: bodyLines.join("\n"), signature: dehydrated.signature, fullLog: saved.relativePath, state: breaker, ctxSessionIds: activeCtxIds };
      }
      return { exitCode: 1, ok: false, breakerOpen: false, text: bodyLines.join("\n"), signature: dehydrated.signature, fullLog: saved.relativePath, state: breaker, ctxSessionIds: activeCtxIds };
    }
  }

  if (runAntiGaming) {
    const anti = deps.antiGamingScan ? deps.antiGamingScan(repoRoot) : scanRepoAntiGaming(repoRoot);
    if (anti.error) {
      return { exitCode: 2, ok: false, breakerOpen: false, text: `craft-verify: anti-gaming check unavailable: ${anti.error}` };
    }
    if (!anti.ok) {
      const detail = anti.findings.slice(0, 10).map((f) => `  ${f.severity.toUpperCase()} ${f.file}:${f.line} [${f.rule}] ${f.evidence}`).join("\n");
      recordTrace({
        plugin: "craft-super-code",
        cmd: "verify",
        outcome: "denied",
        durationMs: totalDurationMs,
        repoRoot,
        metrics: { mode: options.mode, anti_gaming_findings: anti.findings.length },
      });
      return { exitCode: 1, ok: false, breakerOpen: false, text: `FAIL | anti-gaming gate detected weakened checks\n${detail}`, findings: anti.findings };
    }
  }

  resetBreaker(repoRoot);
  const summary = summarizePassCount(combinedRaw, commands.length);
  const passBase = formatVerifyPass(summary, totalDurationMs);
  const passText = activeCtxIds.length > 0
    ? `${passBase} | ctx_session: ${activeCtxIds.join(",")} (run craft-ctx feedback --from-session --outcome hit)`
    : passBase;
  recordTrace({
    plugin: "craft-super-code",
    cmd: "verify",
    outcome: "ok",
    durationMs: totalDurationMs,
    repoRoot,
    metrics: { mode: options.mode, commands: commands.length, ctx_session_active: activeCtxIds.length > 0 },
  });
  return { exitCode: 0, ok: true, breakerOpen: false, text: passText, ...(activeCtxIds.length > 0 ? { ctxSessionIds: activeCtxIds } : {}) };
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
    process.stdout.write("Usage: craft-verify [--root DIR] [--mode all|build|lint|typecheck|test] [--cmd CMD] [--max-lines N] [--anti-gaming|--no-anti-gaming] [--reset-breaker] [--json]\n");
    return 0;
  }
  const result = runVerify(options);
  process.stdout.write(`${options.json ? JSON.stringify(result, null, 2) : result.text}\n`);
  return result.exitCode;
}

const invokedDirectly = fs.existsSync(process.argv[1]) && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url);
if (invokedDirectly) {
  process.exitCode = main();
}
