#!/usr/bin/env node
/**
 * stop-gate.mjs — Unified tri-host Stop gate coordinator.
 *
 * Enforces three deterministic guardrails before an agent ends a turn:
 *   1) Context threshold guard: monitors transcript usage (Antigravity `transcriptPath`
 *      byte ratio or Claude/Codex `transcript_path` token usage) and forces
 *      `craft-handoff rollover` before context compaction dilutes attention.
 *   2) Bounded loop continuation: ticks `.super-code/loop/state.json` while `running`.
 *   3) Acceptance meter & rework interception: when an approved task has source edits,
 *      blocks completion if `verify-last.json` is missing/failed (except 3-strike
 *      circuit breaker) or `coverage-last.json` failed (<100% diff line/branch coverage).
 *
 * Anti-infinite-loop guarantees:
 *   - Non-normal Antigravity terminations (`USER_CANCELED`, `ERROR`, `MAX_*`) always pass.
 *   - Caps consecutive automated rework interceptions at `MAX_REWORK_ROUNDS` (default 3).
 *   - Escape hatch: `SC_STOP_GATE=off`. Always fails open on unexpected errors.
 */
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { recordTrace } from "craft-common-base/trace";
import { hasFreshHandoff } from "../scripts/handoff.mjs";
import { tickLoop } from "../scripts/craft-loop.mjs";
import { computeWorkspaceDiffFingerprint } from "../scripts/lib/diff-fingerprint.mjs";

const DEFAULT_THRESHOLD = 0.75;
const DEFAULT_CONTEXT_WINDOW = 200_000;
const DEFAULT_TRANSCRIPT_MAX_BYTES = 1_200_000;
const DEFAULT_MAX_REWORK_ROUNDS = 3;
const TAIL_BYTES = 256 * 1024;

function readJsonSafe(filePath) {
  if (!fs.existsSync(filePath)) return null;
  try {
    return JSON.parse(fs.readFileSync(filePath, "utf8"));
  } catch {
    return null;
  }
}

function toRatio(value) {
  const num = Number(value);
  if (!Number.isFinite(num) || num < 0) return null;
  if (num <= 1) return num;
  if (num <= 100) return num / 100;
  return null;
}

export function estimateContextUsage(input, env = process.env) {
  if (input?.context_usage_pct !== undefined) {
    const ratio = toRatio(input.context_usage_pct);
    if (ratio !== null) return { ratio, source: "payload.context_usage_pct" };
  }
  const transcriptPath = input?.transcriptPath || input?.transcript_path;
  if (typeof transcriptPath === "string" && fs.existsSync(transcriptPath)) {
    const stat = fs.statSync(transcriptPath);
    const fd = fs.openSync(transcriptPath, "r");
    try {
      const len = Math.min(stat.size, TAIL_BYTES);
      const buf = Buffer.alloc(len);
      fs.readSync(fd, buf, 0, len, stat.size - len);
      const lines = buf.toString("utf8").split(/\r?\n/u);
      for (let i = lines.length - 1; i >= 0; i -= 1) {
        const line = lines[i].trim();
        if (!line) continue;
        try {
          const parsed = JSON.parse(line);
          const usage = parsed?.message?.usage;
          const codexInfo = parsed?.payload?.type === "token_count" ? parsed?.payload?.info : null;
          let tokens = 0;
          let windowSize = Number(env.SC_CONTEXT_WINDOW || DEFAULT_CONTEXT_WINDOW);
          if (usage && typeof usage === "object") {
            tokens = Number(usage.input_tokens || 0)
              + Number(usage.cache_creation_input_tokens || 0)
              + Number(usage.cache_read_input_tokens || 0)
              + Number(usage.output_tokens || 0);
          } else if (codexInfo?.last_token_usage) {
            tokens = Number(codexInfo.last_token_usage.total_tokens || 0);
            if (codexInfo.model_context_window > 0) windowSize = Number(codexInfo.model_context_window);
          } else {
            tokens = Number(parsed?.input_tokens || 0)
              + Number(parsed?.cache_read_tokens || 0)
              + Number(parsed?.output_tokens || 0);
          }
          if (tokens > 0 && windowSize > 0) return { ratio: tokens / windowSize, source: "transcript.usage" };
        } catch {
          // ignore partial tail line
        }
      }
    } finally {
      fs.closeSync(fd);
    }
    const maxBytes = Number(env.SC_TRANSCRIPT_MAX_BYTES || DEFAULT_TRANSCRIPT_MAX_BYTES);
    if (stat.size > 0 && maxBytes > 0) {
      return { ratio: stat.size / maxBytes, source: "transcript.bytes" };
    }
  }
  return null;
}

function hasSourceEdits(root) {
  const res = spawnSync("git", ["status", "--porcelain"], { cwd: root, encoding: "utf8", timeout: 3_000, windowsHide: true });
  if (res.status !== 0) return false;
  return res.stdout
    .split(/\r?\n/u)
    .map((l) => l.slice(3).trim())
    .filter(Boolean)
    .some((rel) => !/^(?:\.craft|\.super-code|\.scratch)\//u.test(rel));
}

function bumpReworkCounter(root, key, maxRounds) {
  const counterPath = path.join(root, ".craft", "tmp", "stop-rework.json");
  const prev = readJsonSafe(counterPath);
  const count = prev && prev.key === key ? prev.count + 1 : 1;
  fs.mkdirSync(path.dirname(counterPath), { recursive: true });
  fs.writeFileSync(counterPath, `${JSON.stringify({ key, count, at: new Date().toISOString() }, null, 2)}\n`, "utf8");
  return count <= maxRounds;
}

function clearReworkCounter(root) {
  const counterPath = path.join(root, ".craft", "tmp", "stop-rework.json");
  if (fs.existsSync(counterPath)) fs.rmSync(counterPath, { force: true });
}

export function decideStopGate(input, options = {}) {
  const env = options.env || process.env;
  const nowMs = options.nowMs ?? Date.now();
  const isAntigravity = options.host === "antigravity" || input?.hookEventName === "Stop" || typeof input?.terminationReason === "string";
  const allow = () => (isAntigravity ? {} : { continue: true });
  const block = (reason) => (isAntigravity ? { decision: "continue", reason } : { decision: "block", stopReason: reason, reason });

  if (String(env.SC_STOP_GATE || "").trim().toLowerCase() === "off") return allow();
  if (isAntigravity && input?.terminationReason && input.terminationReason !== "NO_TOOL_CALL") return allow();

  const started = performance.now();
  const root = path.resolve(input?.cwd || options.root || (Array.isArray(input?.workspacePaths) ? input.workspacePaths[0] : "") || process.cwd());
  const host = isAntigravity ? "antigravity" : options.host;
  const maxRework = Math.max(1, Number(env.SC_MAX_REWORK_ROUNDS || DEFAULT_MAX_REWORK_ROUNDS));

  // 1) Context threshold guard -> trigger handoff rollover before compaction dilutes attention.
  const threshold = toRatio(env.SC_CONTEXT_THRESHOLD) ?? DEFAULT_THRESHOLD;
  const usage = estimateContextUsage(input, env);
  if (usage && usage.ratio >= threshold && !hasFreshHandoff(root, nowMs)) {
    const pct = Math.round(usage.ratio * 100);
    if (bumpReworkCounter(root, "context_threshold", 2)) {
      const reason = `Super Code stop-gate: 上下文水位已达 ${pct}%（阈值 ${Math.round(threshold * 100)}%，来源 ${usage.source}）。请立即运行 craft-handoff.mjs rollover --root . --reason context-threshold 生成交接清单并在同工作区开启新会话继续，避免上下文压缩稀释。`;
      recordTrace({ plugin: "craft-super-code", cmd: "stop-gate", host, outcome: "denied", durationMs: performance.now() - started, repoRoot: root, metrics: { reason: "context_threshold", usage_pct: pct } }, { env });
      return block(reason);
    }
  }

  // 2) Active bounded loop -> advance tick and continue.
  const loopTick = tickLoop(root);
  if (loopTick.action === "continue") {
    const reason = `Super Code stop-gate: 有界循环迭代 ${loopTick.state.iteration}/${loopTick.state.maxIterations} 进行中（goal: ${loopTick.state.prompt}）。请继续推进未完成项，完成后运行 craft-loop.mjs done。`;
    recordTrace({ plugin: "craft-super-code", cmd: "stop-gate", host, outcome: "denied", durationMs: performance.now() - started, repoRoot: root, metrics: { reason: "loop_continue", iteration: loopTick.state.iteration } }, { env });
    return block(reason);
  }

  // 3) Acceptance meter interception & rework (approved dev task, OR soft-start with unfixed verify failure).
  const gate = readJsonSafe(path.join(root, ".craft", "tmp", "task-gate.json"));
  const dirty = hasSourceEdits(root);
  if ((!gate || gate.approved !== true) && dirty) {
    const verify = readJsonSafe(path.join(root, ".craft", "tmp", "verify-last.json"));
    if (verify && verify.ok === false && verify.exitCode !== 3) {
      if (bumpReworkCounter(root, "unfixed_verify_softstart", maxRework)) {
        const reason = `Super Code stop-gate: 检测到源码有未提交改动且最近一次 craft-verify.mjs 失败（exit ${verify.exitCode}，即使未开启 task-gate 也不允许带着失败构建结束）。请修复并重跑 craft-verify.mjs 直至 PASS。`;
        recordTrace({ plugin: "craft-super-code", cmd: "stop-gate", host, outcome: "denied", durationMs: performance.now() - started, repoRoot: root, metrics: { reason: "unfixed_verify_softstart" } }, { env });
        return block(reason);
      }
    }
  }
  if (gate && gate.approved === true && dirty) {
    const verify = readJsonSafe(path.join(root, ".craft", "tmp", "verify-last.json"));
    if (verify && verify.exitCode === 3) {
      // 3-strike circuit breaker tripped: allow stop so agent hands off diagnosis to human.
      clearReworkCounter(root);
      return allow();
    }
    if (!verify || verify.ok !== true) {
      if (bumpReworkCounter(root, "verify_rework", maxRework)) {
        const detail = !verify ? "尚未执行 craft-verify.mjs" : `最近一次验证失败（exit ${verify.exitCode}）`;
        const reason = `Super Code stop-gate: 验收量具拦截（${detail}）。请修复问题并重跑 craft-verify.mjs 直至 PASS 后再结束交付。`;
        recordTrace({ plugin: "craft-super-code", cmd: "stop-gate", host, outcome: "denied", durationMs: performance.now() - started, repoRoot: root, metrics: { reason: "verify_rework" } }, { env });
        return block(reason);
      }
    }
    const cov = readJsonSafe(path.join(root, ".craft", "tmp", "coverage-last.json"));
    if (cov && cov.ok === false) {
      if (bumpReworkCounter(root, "coverage_rework", maxRework)) {
        const reason = `Super Code stop-gate: 增量覆盖率量具未达标（行 ${cov.lines?.rate}% / 分支 ${cov.branches?.rate}%，要求 100%）。请补齐测试并重跑 craft-coverage.mjs 直至 PASS。`;
        recordTrace({ plugin: "craft-super-code", cmd: "stop-gate", host, outcome: "denied", durationMs: performance.now() - started, repoRoot: root, metrics: { reason: "coverage_rework" } }, { env });
        return block(reason);
      }
    }
    const autoReviewMode = String(env.SC_AUTO_REVIEW || "auto").trim().toLowerCase();
    const needsAutoReview = autoReviewMode === "always"
      || (autoReviewMode !== "off" && gate.recommendedTier !== "L1");
    if (needsAutoReview) {
      const review = readJsonSafe(path.join(root, ".craft", "tmp", "review-last.json"));
      const currentHash = computeWorkspaceDiffFingerprint(root);
      const stale = Boolean(review && currentHash && review.diffHash && review.diffHash !== currentHash);
      if (!review || review.verdict !== "LGTM" || stale) {
        if (bumpReworkCounter(root, "review_rework", maxRework)) {
          const detail = !review
            ? "尚未对当前增量改动执行子代理 Code Review"
            : stale
              ? "上次评审后代码有新改动，需重审"
              : `最近一次评审存在未修复项（${review.verdict}）`;
          const reason = `Super Code stop-gate: 自动增量评审门禁拦截（${detail}）。请启动隔离只读子代理执行增量 Code Review（或运行 craft-review.mjs --backend auto），修复问题重验后通过 craft-review.mjs --record-verdict LGTM 落盘再结单。`;
          recordTrace({ plugin: "craft-super-code", cmd: "stop-gate", host, outcome: "denied", durationMs: performance.now() - started, repoRoot: root, metrics: { reason: "review_rework" } }, { env });
          return block(reason);
        }
      }
    }
  }

  clearReworkCounter(root);
  recordTrace({ plugin: "craft-super-code", cmd: "stop-gate", host, outcome: "ok", durationMs: performance.now() - started, repoRoot: root, metrics: { decision: "allow" } }, { env });
  return allow();
}

export function processRawStopGate(raw, options = {}) {
  try {
    const payload = JSON.parse(raw.trim() || "{}");
    return decideStopGate(payload, options);
  } catch {
    return options.host === "antigravity" ? {} : { continue: true };
  }
}

export async function runStopGateCli({ stdin = process.stdin, stdout = process.stdout, host } = {}) {
  if (stdin.isTTY) {
    stdout.write(`${JSON.stringify(host === "antigravity" ? {} : { continue: true })}\n`);
    return;
  }
  let raw = "";
  for await (const chunk of stdin) raw += chunk;
  stdout.write(`${JSON.stringify(processRawStopGate(raw, { host }))}\n`);
}

const invokedDirectly =
  Boolean(process.argv[1])
  && fs.existsSync(process.argv[1])
  && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)
  && path.basename(process.argv[1]) === "stop-gate.mjs";
if (invokedDirectly) {
  const hostIdx = process.argv.indexOf("--host");
  const host = hostIdx >= 0 ? process.argv[hostIdx + 1] : undefined;
  await runStopGateCli({ host });
}
