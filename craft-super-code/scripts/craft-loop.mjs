#!/usr/bin/env node
/**
 * craft-loop — Zero-MCP bounded local iteration & feature-checklist state machine.
 *
 * Persists worktree-scoped runtime state compatible with `handoff.mjs` snapshot
 * collection (`status`, `iteration`, `completionPromise`) while tracking
 * structured acceptance features so long-running tasks cannot falsely claim done.
 */
import { spawnSync } from "node:child_process";
import { computeTargetFingerprint } from "./lib/diff-fingerprint.mjs";
import { atomic } from "./lib/worktree-snapshot.mjs";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { recordTrace } from "craft-common-base/trace";
import { safePath, safeRuntimePath } from './lib/tool-cli.mjs';

export const DEFAULT_MAX_ITERATIONS = 10;
export const HARD_MAX_ITERATIONS = 50;
const LOOP_STATUS = Object.freeze({
  RUNNING: "running",
  DONE: "done",
  STOPPED: "stopped",
  EXHAUSTED: "exhausted",
});

class UsageError extends Error {}

export function loopStatePath(root) {
  return safeRuntimePath(root, 'loop/state.json');
}

export function loopLedgerPath(root) {
  return safeRuntimePath(root, 'loop/ledger.md');
}

export function loopSummaryPath(root) {
  return safeRuntimePath(root, 'loop/summary.md');
}

/** Previous runtime and repo-local states are read-only fallbacks. */
export function findLoopStatePath(root) {
  const current = loopStatePath(root);
  if (fs.existsSync(current)) return current;
  const previous = safeRuntimePath(root, 'ralph-loop/state.json');
  if (fs.existsSync(previous)) return previous;
  const legacy = safePath(root, '.super-code/loop/state.json');
  return fs.existsSync(legacy) ? legacy : current;
}

const VALID_CLAIM_STATUS = new Set(["PROVED", "REFUTED", "OPEN", "RETRACT"]);

/**
 * Append-only claims ledger (inspired by Claude `math-proof:siege`):
 * entries are monotonically numbered and never rewritten; prior entries are
 * invalidated only via an explicit `RETRACT <N>` entry.
 */
export function appendLedgerClaim(root, { status, text, locator = "", retractId = null }) {
  const normStatus = String(status || "").toUpperCase();
  if (!VALID_CLAIM_STATUS.has(normStatus)) {
    throw new UsageError(`--status must be one of PROVED, REFUTED, OPEN, RETRACT`);
  }
  const cleanText = String(text || "").replace(/\s+/gu, " ").trim();
  if (!cleanText) throw new UsageError("--text is required for ledger claim");
  if (normStatus === "RETRACT" && (!Number.isInteger(Number(retractId)) || Number(retractId) < 1)) {
    throw new UsageError("--retract-id must be a positive integer when --status RETRACT");
  }
  const file = loopLedgerPath(root);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const existing = fs.existsSync(file) ? fs.readFileSync(file, "utf8").split(/\r?\n/u).filter((l) => /^\d+\.\s/u.test(l)) : [];
  const id = existing.length + 1;
  const prefix = normStatus === "RETRACT" ? `${id}. RETRACT ${Number(retractId)}:` : `${id}. ${normStatus}:`;
  const loc = String(locator || "").trim();
  const line = loc ? `${prefix} ${cleanText} — ${loc}` : `${prefix} ${cleanText}`;
  fs.appendFileSync(file, `${line}\n`, "utf8");
  return { id, status: normStatus, line, path: file };
}

/** Overwrite the rolling summary while leaving the append-only ledger intact. */
export function writeLoopSummary(root, text) {
  const clean = String(text || "").trim();
  if (!clean) throw new UsageError("--text is required for summary");
  const file = loopSummaryPath(root);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${clean}\n`, "utf8");
  return { path: file, bytes: Buffer.byteLength(clean, "utf8") };
}

/**
 * Mechanical answer sentinel verification (inspired by `math-proof:siege`):
 * - `<stem>.answer.md` ending with `=== END OF ANSWER <stem> ===` -> `answered`
 * - non-empty `<stem>.answer.md` missing the sentinel -> moved to `<stem>.partial.md` -> `partial`
 * - missing/empty -> `no_answer`
 * - If `answered + partial < floor`, flags `floorTripped: true` to stop systemic waste.
 */
export function checkAnswerSentinels(dir, stems, { floor = 0 } = {}) {
  const absDir = path.resolve(dir);
  const results = [];
  let answered = 0;
  let partial = 0;
  let noAnswer = 0;

  for (const rawStem of stems) {
    const stem = String(rawStem || "").trim();
    if (!stem) continue;
    if (/[\\/:]/u.test(stem) || stem === '..') throw new UsageError('invalid answer stem');
    const answerFile = path.join(absDir, `${stem}.answer.md`);
    const partialFile = path.join(absDir, `${stem}.partial.md`);
    const sentinel = `=== END OF ANSWER ${stem} ===`;

    if (fs.existsSync(answerFile)) {
      const content = fs.readFileSync(answerFile, "utf8");
      const trimmedEnd = content.trimEnd();
      const lastLine = trimmedEnd.split(/\r?\n/u).at(-1)?.trim() || "";
      if (lastLine === sentinel) {
        answered += 1;
        results.push({ stem, status: "answered", file: answerFile });
        continue;
      }
      if (trimmedEnd.length > 0) {
        if (fs.existsSync(partialFile)) {
          const prev = fs.readFileSync(partialFile, "utf8");
          if (content.length >= prev.length) {
            fs.renameSync(partialFile, path.join(absDir, `${stem}.partial.prev.md`));
            fs.renameSync(answerFile, partialFile);
          } else {
            fs.renameSync(answerFile, path.join(absDir, `${stem}.partial.prev.md`));
          }
        } else {
          fs.renameSync(answerFile, partialFile);
        }
        partial += 1;
        results.push({ stem, status: "partial", file: partialFile });
        continue;
      }
      fs.rmSync(answerFile, { force: true });
    }
    if (fs.existsSync(partialFile) && fs.readFileSync(partialFile, "utf8").trim().length > 0) {
      partial += 1;
      results.push({ stem, status: "partial", file: partialFile });
    } else {
      noAnswer += 1;
      results.push({ stem, status: "no_answer", file: null });
    }
  }

  const floorNum = Math.max(0, Number(floor) || 0);
  const floorTripped = floorNum > 0 && answered + partial < floorNum;
  return { total: results.length, answered, partial, noAnswer, floor: floorNum, floorTripped, results };
}

export function readLoopState(root) {
  try {
    const file = findLoopStatePath(root);
    const stat = fs.lstatSync(file, { throwIfNoEntry: false });
    if (!stat?.isFile() || stat.size > 256 * 1024) return null;
    const state = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (!Number.isInteger(state?.maxIterations) || state.maxIterations < 1 || state.maxIterations > HARD_MAX_ITERATIONS ||
        !Number.isInteger(state.iteration) || state.iteration < 0 || !Object.values(LOOP_STATUS).includes(state.status)) return null;
    state.features ??= [];
    return Array.isArray(state.features) && state.features.every(f => typeof f?.id === 'string') ? state : null;
  } catch {
    return null;
  }
}

function writeLoopState(root, state, action) {
  const file = loopStatePath(root);
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  atomic(file, JSON.stringify(state, null, 2) + '\n');
  // An explicitly configured bridge can observe transitions, never decide them.
  if (!action || process.env.CRAFT_LOOP_MCP !== 'on') return;
  const local = path.join(import.meta.dirname, 'loop-tick-bridge.mjs');
  const bridge = fs.existsSync(local) ? local : path.resolve(import.meta.dirname, '../hooks/loop-tick-bridge.mjs');
  const result = spawnSync(process.execPath, [bridge, action, state.runId, path.resolve(root), String(state.maxIterations)],
    { timeout: 4000, windowsHide: true, stdio: 'ignore' });
  if (result.status !== 0) process.stderr.write('craft-loop: optional MCP sync unavailable; local state saved\n');
}

function fingerprint(root) {
  const snapshot = computeTargetFingerprint(root);
  return snapshot.ok ? `${snapshot.headSha}:${snapshot.digest}` : null;
}

export function startLoop(root, { prompt, max = DEFAULT_MAX_ITERATIONS, promise = null, features = [] }) {
  const cleanPrompt = String(prompt ?? "").trim();
  if (!cleanPrompt) throw new UsageError("--prompt is required");
  const maxIterations = Number(max);
  if (!Number.isInteger(maxIterations) || maxIterations < 1 || maxIterations > HARD_MAX_ITERATIONS) {
    throw new UsageError(`--max must be an integer between 1 and ${HARD_MAX_ITERATIONS}`);
  }
  const nowIso = new Date().toISOString();
  const runId = `sha256:${createHash("sha256").update(`${path.resolve(root)}|${cleanPrompt}|${nowIso}`).digest("hex")}`;
  const normalizedFeatures = features
    .map((text) => String(text).trim())
    .filter(Boolean)
    .map((title, idx) => ({ id: `F${idx + 1}`, title, done: false }));
  const state = {
    schema: "super-code.loop.v1",
    runId,
    prompt: cleanPrompt,
    iteration: 0,
    maxIterations,
    completionPromise: promise ? String(promise).trim() : null,
    features: normalizedFeatures,
    fingerprint: fingerprint(root),
    noProgressCount: 0,
    status: LOOP_STATUS.RUNNING,
    startedAt: nowIso,
    updatedAt: nowIso,
  };
  writeLoopState(root, state, 'start');
  return state;
}

export function tickLoop(root) {
  const state = readLoopState(root);
  if (!state || state.status !== LOOP_STATUS.RUNNING) {
    return { action: "stop", reason: "no active loop", state };
  }
  state.iteration += 1;
  state.updatedAt = new Date().toISOString();
  if (state.iteration >= state.maxIterations) {
    state.status = LOOP_STATUS.EXHAUSTED;
    writeLoopState(root, state, 'tick');
    return { action: 'stop', reason: 'max_iterations reached', state };
  }
  const current = fingerprint(root);
  state.noProgressCount = current !== null && current === state.fingerprint ? (state.noProgressCount ?? 0) + 1 : 0;
  state.fingerprint = current;
  if (state.noProgressCount >= 3) {
    state.status = LOOP_STATUS.STOPPED;
    state.stopReason = 'no_progress';
    writeLoopState(root, state, 'stop');
    return { action: 'stop', reason: state.stopReason, state };
  }
  writeLoopState(root, state, 'tick');
  return { action: "continue", reason: "next iteration", state };
}

export function markFeatureDone(root, featureId) {
  const state = readLoopState(root);
  if (!state) return { ok: false, message: "no active loop" };
  const target = state.features.find((f) => f.id === featureId);
  if (!target) return { ok: false, message: `feature not found: ${featureId}` };
  if (!target.done) state.noProgressCount = 0;
  target.done = true;
  state.updatedAt = new Date().toISOString();
  writeLoopState(root, state);
  return { ok: true, state };
}

export function completeLoop(root, { force = false, evidence, verifyCmd } = {}) {
  const state = readLoopState(root);
  if (state?.status !== LOOP_STATUS.RUNNING) return { ok: false, message: "no active loop" };
  const pending = state.features.filter((f) => !f.done);
  if (pending.length > 0 && !force) {
    return {
      ok: false,
      pending: pending.map((f) => f.id),
      message: `cannot mark done with pending features: ${pending.map((f) => f.id).join(", ")}`,
    };
  }
  const text = evidence?.trim();
  if (verifyCmd !== undefined && verifyCmd !== null) {
    if (!verifyCmd.trim()) return { ok: false, message: '--verify-cmd requires a command' };
    // Never execute command strings read back from a repository or state file.
    const result = spawnSync(verifyCmd, { cwd: root, shell: true, timeout: 120000, windowsHide: true, stdio: 'ignore' });
    if (result.status !== 0) return { ok: false, message: `--verify-cmd failed (exit ${result.status ?? 'error'})` };
    state.verifiedBy = 'command';
    state.commandDigest = createHash('sha256').update(verifyCmd).digest('hex');
  } else {
    if (!text) return { ok: false, message: 'done requires --evidence TEXT or --verify-cmd CMD' };
    state.verifiedBy = 'declaration';
  }
  if (text) state.evidence = text.slice(0, 4000);
  state.status = LOOP_STATUS.DONE;
  state.updatedAt = new Date().toISOString();
  writeLoopState(root, state, 'done');
  return { ok: true, state };
}

export function stopLoop(root) {
  const state = readLoopState(root);
  if (!state) return { ok: false, message: "no active loop" };
  state.status = LOOP_STATUS.STOPPED;
  state.updatedAt = new Date().toISOString();
  writeLoopState(root, state, 'stop');
  return { ok: true, state };
}

function parseArgs(argv) {
  if (argv.length === 0 || argv[0] === "--help" || argv[0] === "-h") {
    return { command: "help" };
  }
  const [command, ...rest] = argv;
  const args = {
    command,
    root: process.cwd(),
    prompt: "",
    max: DEFAULT_MAX_ITERATIONS,
    promise: null,
    features: [],
    featureId: "",
    status: "",
    text: "",
    locator: "",
    retractId: null,
    dir: "",
    stems: [],
    floor: 0,
    force: false,
    json: false,
  };
  for (let i = 0; i < rest.length; i += 1) {
    const arg = rest[i];
    if (arg === "--root") args.root = rest[++i];
    else if (arg === "--prompt") args.prompt = rest[++i];
    else if (arg === "--max") args.max = Number(rest[++i]);
    else if (arg === "--promise") args.promise = rest[++i];
    else if (arg === "--features") args.features = rest[++i].split(",").map((s) => s.trim()).filter(Boolean);
    else if (arg === "--feature") args.featureId = rest[++i];
    else if (arg === "--status") args.status = rest[++i];
    else if (arg === "--text") args.text = rest[++i];
    else if (arg === "--locator") args.locator = rest[++i];
    else if (arg === "--retract-id") args.retractId = Number(rest[++i]);
    else if (arg === "--dir") args.dir = rest[++i];
    else if (arg === "--stems") args.stems = String(rest[++i] || "").split(",").map((s) => s.trim()).filter(Boolean);
    else if (arg === "--floor") args.floor = Number(rest[++i]);
    else if (arg === '--evidence' || arg === '--verify-cmd') {
      const value = rest[++i];
      if (!value || value.startsWith('--')) throw new UsageError(`${arg} requires a value`);
      args[arg === '--evidence' ? 'evidence' : 'verifyCmd'] = value;
    }
    else if (arg === "--force") args.force = true;
    else if (arg === "--json") args.json = true;
    else if (arg === "--help" || arg === "-h") return { command: "help" };
    else throw new UsageError(`unknown option: ${arg}`);
  }
  return args;
}

export function main(argv = process.argv.slice(2)) {
  let args;
  try {
    args = parseArgs(argv);
  } catch (err) {
    process.stderr.write(`craft-loop: ${err.message}\n`);
    return 2;
  }
  if (args.command === "help") {
    process.stdout.write("Usage: craft-loop <start|status|tick|feature|claim|summary|check-answers|done|stop> [--root DIR] [--prompt TEXT] [--max N] [--promise TEXT] [--features a,b] [--feature F1] [--status PROVED|REFUTED|OPEN|RETRACT --text TEXT] [--dir DIR --stems a,b --floor N] [done: --evidence TEXT | --verify-cmd CMD] [--force] [--json]\n");
    return 0;
  }

  const started = performance.now();
  const root = path.resolve(args.root);
  try {
    if (args.command === "start") {
      const state = startLoop(root, args);
      recordTrace({ plugin: "craft-super-code", cmd: "loop", outcome: "ok", durationMs: performance.now() - started, repoRoot: root, metrics: { subcmd: "start", max: state.maxIterations, features: state.features.length } });
      process.stdout.write(`${args.json ? JSON.stringify(state) : `LOOP_STARTED | ${state.runId} | max=${state.maxIterations} features=${state.features.length}`}\n`);
      return 0;
    }
    if (args.command === "status") {
      const state = readLoopState(root);
      if (!state) {
        process.stdout.write(`${args.json ? "null" : "LOOP_STATUS | none"}\n`);
        return 1;
      }
      const doneCount = state.features.filter((f) => f.done).length;
      const totalCount = state.features.length;
      process.stdout.write(`${args.json ? JSON.stringify(state) : `LOOP_STATUS | ${state.status} | iter=${state.iteration}/${state.maxIterations} features=${doneCount}/${totalCount}`}\n`);
      return 0;
    }
    if (args.command === "tick") {
      const res = tickLoop(root);
      recordTrace({ plugin: "craft-super-code", cmd: "loop", outcome: res.action === "continue" ? "ok" : "skipped", durationMs: performance.now() - started, repoRoot: root, metrics: { subcmd: "tick", action: res.action, iteration: res.state ? res.state.iteration : 0 } });
      process.stdout.write(`${args.json ? JSON.stringify(res) : `LOOP_TICK | action=${res.action} | ${res.reason}`}\n`);
      return res.action === "continue" ? 0 : 1;
    }
    if (args.command === "feature") {
      const res = markFeatureDone(root, args.featureId);
      process.stdout.write(`${args.json ? JSON.stringify(res) : (res.ok ? `LOOP_FEATURE_DONE | ${args.featureId}` : `craft-loop: ${res.message}`)}\n`);
      return res.ok ? 0 : 1;
    }
    if (args.command === "claim") {
      const res = appendLedgerClaim(root, { status: args.status, text: args.text, locator: args.locator, retractId: args.retractId });
      process.stdout.write(`${args.json ? JSON.stringify(res) : `LOOP_CLAIM | ${res.line}`}\n`);
      return 0;
    }
    if (args.command === "summary") {
      const res = writeLoopSummary(root, args.text);
      process.stdout.write(`${args.json ? JSON.stringify(res) : `LOOP_SUMMARY | ${res.bytes}B -> ${res.path}`}\n`);
      return 0;
    }
    if (args.command === "check-answers") {
      if (!args.dir || args.stems.length === 0) throw new UsageError("--dir and --stems are required");
      const res = checkAnswerSentinels(args.dir, args.stems, { floor: args.floor });
      process.stdout.write(
        `${args.json ? JSON.stringify(res) : `LOOP_ANSWERS | total=${res.total} answered=${res.answered} partial=${res.partial} no_answer=${res.noAnswer}${res.floorTripped ? " | FLOOR_TRIPPED" : ""}`}\n`,
      );
      return res.floorTripped ? 3 : 0;
    }
    if (args.command === "done") {
      const res = completeLoop(root, args);
      recordTrace({ plugin: "craft-super-code", cmd: "loop", outcome: res.ok ? "ok" : "denied", durationMs: performance.now() - started, repoRoot: root, metrics: { subcmd: "done", forced: args.force } });
      process.stdout.write(`${args.json ? JSON.stringify(res) : (res.ok ? `LOOP_DONE | iter=${res.state.iteration}` : `craft-loop: ${res.message}`)}\n`);
      return res.ok ? 0 : 1;
    }
    if (args.command === "stop") {
      const res = stopLoop(root);
      process.stdout.write(`${args.json ? JSON.stringify(res) : (res.ok ? `LOOP_STOPPED | iter=${res.state.iteration}` : `craft-loop: ${res.message}`)}\n`);
      return res.ok ? 0 : 1;
    }
    process.stderr.write(`craft-loop: unknown command: ${args.command}\n`);
    return 2;
  } catch (err) {
    process.stderr.write(`craft-loop: ${err.message}\n`);
    return 2;
  }
}

const invokedDirectly =
  Boolean(process.argv[1])
  && fs.existsSync(process.argv[1])
  && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)
  && path.basename(process.argv[1]) === "craft-loop.mjs";
if (invokedDirectly) {
  process.exitCode = main();
}
