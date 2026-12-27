/**
 * 3-strike circuit breaker for `craft-verify`.
 *
 * Tracks consecutive failures with the same `(file + error_type + normalized
 * headline)` hash in the worktree or task runtime directory. On the 3rd consecutive
 * failure of the same error, trips the breaker and blocks blind retries until
 * the model produces a structured root-cause diagnosis or the error changes /
 * verification passes / `--reset-breaker` is explicitly supplied.
 */
import fs from "node:fs";
import path from "node:path";
import { safePath, safeRuntimePath } from './tool-cli.mjs';
import { getTaskDir } from './task-state.mjs';
import { atomic } from './worktree-snapshot.mjs';
import { wrapUntrustedBlock, wrapUntrustedDocument } from "../../../shared/untrusted.mjs";

export const DEFAULT_STRIKE_LIMIT = 3;

export function breakerStatePath(scope) {
  return typeof scope === 'string'
    ? safeRuntimePath(scope, 'verify-strikes.json')
    : safePath(getTaskDir(scope.root, scope.taskId), 'verify-strikes.json');
}

export function readBreakerState(repoRoot) {
  const file = breakerStatePath(repoRoot);
  if (!fs.existsSync(file)) return { lastHash: null, strikes: 0, tripped: false, history: [] };
  try {
    const parsed = JSON.parse(fs.readFileSync(file, "utf8"));
    return {
      lastHash: typeof parsed.lastHash === "string" ? parsed.lastHash : null,
      strikes: Number.isSafeInteger(parsed.strikes) ? parsed.strikes : 0,
      tripped: parsed.tripped === true,
      history: Array.isArray(parsed.history) ? parsed.history : [],
    };
  } catch {
    return { lastHash: null, strikes: 0, tripped: false, history: [] };
  }
}

function writeBreakerState(repoRoot, state) {
  const file = breakerStatePath(repoRoot);
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  atomic(file, `${JSON.stringify(state, null, 2)}\n`);
}

export function resetBreaker(repoRoot) {
  const file = breakerStatePath(repoRoot);
  if (fs.existsSync(file)) fs.rmSync(file, { force: true });
}

export function recordBreakerFailure(repoRoot, signature, options = {}) {
  const limit = Math.max(1, options.limit ?? DEFAULT_STRIKE_LIMIT);
  const nowIso = options.nowIso ?? new Date().toISOString();
  const prev = readBreakerState(repoRoot);
  const sameError = prev.lastHash === signature.hash;
  const strikes = sameError ? prev.strikes + 1 : 1;
  const tripped = strikes >= limit;
  const entry = {
    at: nowIso,
    hash: signature.hash,
    file: signature.file,
    errorType: signature.errorType,
    headline: signature.headline,
  };
  const history = sameError ? [...prev.history.slice(-(limit - 1)), entry] : [entry];
  const next = { lastHash: signature.hash, strikes, tripped, history };
  writeBreakerState(repoRoot, next);
  return next;
}

export function formatBreakerDiagnosis(state, limit = DEFAULT_STRIKE_LIMIT) {
  const last = state.history[state.history.length - 1];
  const lines = [
    `CIRCUIT_BREAKER_OPEN | 同类错误已连续失败 ${state.strikes}/${limit} 次，强制阻断第 ${state.strikes + 1} 次盲改`,
    wrapUntrustedDocument([wrapUntrustedBlock("last-failure",
      `error_hash: ${state.lastHash} | file: ${last?.file ?? "unknown"} | type: ${last?.errorType ?? "unknown"}\nheadline: ${last?.headline ?? ""}`,
      { source: "command-output" })]),
    "必须停止继续改码，向用户输出以下三项结构化诊断后再决策：",
    "1) 已尝试的 3 种改法摘要",
    "2) 失效根因推测（区分代码逻辑 / 依赖环境 / 前置假设）",
    "3) 需人工拍板的分支点（完成诊断或人工确认后使用 craft-verify --reset-breaker 解锁）",
  ];
  return lines.join("\n");
}
