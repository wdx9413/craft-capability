#!/usr/bin/env node
/**
 * context-guard.mjs — 上下文用量主动监控 hook。
 *
 * 在 UserPromptSubmit / PreToolUse / Stop / compact 等事件上读取上下文用量，
 * 达到阈值时阻断并要求先用 handoff.mjs 生成交接清单；工作区已有 active 且
 * 新鲜（24h 内）的交接清单时不重复阻断。输入与 hooks/guard.mjs 一致：JSON
 * 来自 stdin，或 argv[2] 的 JSON 字符串 / JSON 文件路径。任何错误 fail-open，
 * 永不因 hook 故障卡死会话。stdout 只输出一行 JSON，日志写 stderr。
 *
 * Usage:
 *   node hooks/context-guard.mjs [hook-payload-json | payload-file]
 *   echo '<json>' | node hooks/context-guard.mjs
 *
 * 用量来源优先级：payload.context_usage_pct / payload.context_usage /
 * payload.context.tokens+max_tokens / **payload.transcript_path（读最后一条
 * assistant usage 折算占用率）** / env SC_CONTEXT_USAGE_PCT /
 * env SC_CONTEXT_TOKENS+SC_CONTEXT_MAX_TOKENS。
 * transcript 折算：占用 tokens = input_tokens + cache_creation_input_tokens +
 * cache_read_input_tokens + output_tokens，除以 SC_CONTEXT_WINDOW（默认
 * 200000，按模型实际窗口设置）。这是 Claude Code hook payload 不含占用率时
 * 的真实生产者；读不到则 fail-open。
 * 阈值 env SC_CONTEXT_THRESHOLD（默认 0.8）。
 * Exit codes: 0 始终（hook fail-open；block 通过输出表达，非零会让宿主中止）。
 */

import { closeSync, existsSync, fstatSync, openSync, readFileSync, readSync, writeSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import process from "node:process";
import { hasFreshHandoff } from "../scripts/handoff.mjs";

const HANDOFF_SCRIPT = join(resolve(dirname(fileURLToPath(import.meta.url)), ".."), "scripts", "handoff.mjs");

const STDIN_TIMEOUT_MS = 5000;
const DEFAULT_THRESHOLD = 0.8;
const DEFAULT_CONTEXT_WINDOW = 200000;
// 只读 transcript 尾部：最后一条 usage 一定在末尾附近，无需整文件读入。
const TAIL_BYTES = 512 * 1024;

function log(message) {
  try {
    writeSync(2, `[super-code context-guard] ${message}\n`);
  } catch {
    // stderr 不可用：无需处理
  }
}

function emit(payload) {
  try {
    writeSync(1, `${JSON.stringify(payload)}\n`);
  } catch {
    // stdout 关闭：无法再做处理
  }
}

function readStdin() {
  return new Promise((settle) => {
    if (process.stdin.isTTY) {
      settle("");
      return;
    }
    let data = "";
    const timer = setTimeout(() => settle(data), STDIN_TIMEOUT_MS);
    process.stdin.setEncoding("utf8");
    process.stdin.on("data", (chunk) => {
      data += chunk;
    });
    process.stdin.on("end", () => {
      clearTimeout(timer);
      settle(data);
    });
    process.stdin.on("error", () => {
      clearTimeout(timer);
      settle(data);
    });
  });
}

async function readInput(argv) {
  const arg = String(argv[2] || "").trim();
  if (arg) {
    if (arg.startsWith("{")) return JSON.parse(arg);
    if (existsSync(arg)) return JSON.parse(readFileSync(arg, "utf8"));
    log("argv[2] 既不是 JSON 也不是存在的文件；回退到 stdin");
  }
  const raw = (await readStdin()).trim();
  return raw ? JSON.parse(raw) : {};
}

/** 0..1 之间的比率；无效值返回 null。 */
function toRatio(value) {
  if (value === null || value === undefined || value === "") return null;
  const num = Number(value);
  if (!Number.isFinite(num)) return null;
  if (num <= 1) return num < 0 ? null : num;
  if (num <= 100) return num / 100;
  return null;
}

/** 只读文件尾部，避免把几十 MB 的长 transcript 整个读进内存。 */
function readTail(filePath, maxBytes) {
  const fd = openSync(filePath, "r");
  try {
    const { size } = fstatSync(fd);
    const length = Math.min(size, maxBytes);
    const start = size - length;
    const buffer = Buffer.alloc(length);
    readSync(fd, buffer, 0, length, start);
    const text = buffer.toString("utf8");
    // 若从中间截断，丢掉第一行（可能不完整）。
    return start > 0 ? text.slice(text.indexOf("\n") + 1) : text;
  } finally {
    closeSync(fd);
  }
}

/** 从 Claude Code transcript JSONL 的最后一条 assistant usage 折算占用比率。 */
export function usageFromTranscript(transcriptPath, env = process.env) {
  if (!transcriptPath || !existsSync(transcriptPath)) return null;
  try {
    const lines = readTail(transcriptPath, TAIL_BYTES).split(/\r?\n/);
    for (let i = lines.length - 1; i >= 0; i--) {
      const line = lines[i].trim();
      if (!line) continue;
      let entry;
      try { entry = JSON.parse(line); } catch { continue; }
      const message = entry?.message;
      const usage = message && typeof message === "object" ? message.usage : null;
      if (!usage || typeof usage !== "object") continue;
      const tokens =
        Number(usage.input_tokens || 0) +
        Number(usage.cache_creation_input_tokens || 0) +
        Number(usage.cache_read_input_tokens || 0) +
        Number(usage.output_tokens || 0);
      if (!Number.isFinite(tokens) || tokens <= 0) return null;
      const window = Number(env.SC_CONTEXT_WINDOW || DEFAULT_CONTEXT_WINDOW);
      if (!Number.isFinite(window) || window <= 0) return null;
      return { ratio: tokens / window, source: "transcript.usage/context_window" };
    }
  } catch {
    return null;
  }
  return null;
}

/** 按优先级从 payload、transcript 与环境变量解析上下文用量比率。 */
export function resolveUsage(input, env = process.env) {
  const fromTranscript = usageFromTranscript(input?.transcript_path, env);
  const candidates = [
    ["payload.context_usage_pct", input?.context_usage_pct],
    ["payload.context_usage", input?.context_usage],
    ["payload.context.tokens/max_tokens", input?.context?.tokens !== undefined && input?.context?.max_tokens
      ? Number(input.context.tokens) / Number(input.context.max_tokens)
      : null],
    ["transcript.usage/context_window", fromTranscript ? fromTranscript.ratio : null],
    ["env.SC_CONTEXT_USAGE_PCT", env.SC_CONTEXT_USAGE_PCT],
    ["env.SC_CONTEXT_TOKENS/MAX", env.SC_CONTEXT_TOKENS !== undefined && env.SC_CONTEXT_MAX_TOKENS
      ? Number(env.SC_CONTEXT_TOKENS) / Number(env.SC_CONTEXT_MAX_TOKENS)
      : null],
  ];
  for (const [source, value] of candidates) {
    if (value === null || value === undefined || value === "") continue;
    const ratio = toRatio(value);
    if (ratio !== null) return { ratio, source };
  }
  return null;
}

function resolveThreshold(env = process.env) {
  const raw = env.SC_CONTEXT_THRESHOLD;
  if (raw === undefined || raw === "") return DEFAULT_THRESHOLD;
  const value = toRatio(raw);
  return value === null ? DEFAULT_THRESHOLD : value;
}

/** 依据输入计算决策；纯函数便于测试。 */
export function decide(input, env = process.env, nowMs = Date.now()) {
  const usage = resolveUsage(input, env);
  if (!usage) {
    log("上下文用量不可用，fail-open");
    return { continue: true, reason: "context usage unavailable" };
  }
  const threshold = resolveThreshold(env);
  const percent = Math.round(usage.ratio * 100);
  if (usage.ratio < threshold) {
    log(`上下文用量 ${percent}% < 阈值 ${Math.round(threshold * 100)}%，放行`);
    return { continue: true, reason: `context usage ${percent}% below threshold`, usage_pct: percent, source: usage.source };
  }
  const root = resolve(input?.cwd || process.cwd());
  if (hasFreshHandoff(root, nowMs)) {
    log(`上下文用量 ${percent}% 已达阈值，但存在新鲜交接清单，放行`);
    return { continue: true, reason: `context usage ${percent}% but fresh handoff exists`, usage_pct: percent, source: usage.source };
  }
  log(`BLOCK: 上下文用量 ${percent}% 已达阈值且无新鲜交接清单`);
  const reason =
    `上下文已达 ${percent}%，必须先运行 node "${HANDOFF_SCRIPT}" generate --root . --reason context-threshold 生成交接清单，再继续`;
  const event = input?.hook_event_name || "UserPromptSubmit";
  if (event === "PreToolUse") {
    return {
      hookSpecificOutput: {
        hookEventName: "PreToolUse",
        permissionDecision: "deny",
        permissionDecisionReason: reason,
      },
      usage_pct: percent,
      source: usage.source,
    };
  }
  if (event === "UserPromptSubmit") {
    return {
      decision: "block",
      continue: false,
      stopReason: reason,
      hookSpecificOutput: { hookEventName: "UserPromptSubmit", permissionDecision: "deny" },
      usage_pct: percent,
      source: usage.source,
    };
  }
  return {
    decision: "block",
    stopReason: reason,
    reason,
    usage_pct: percent,
    source: usage.source,
  };
}

async function main() {
  try {
    const input = await readInput(process.argv);
    emit(decide(input || {}));
  } catch (error) {
    log(`hook 错误，fail-open: ${error && error.message ? error.message : error}`);
    emit({ continue: true });
  }
}

main();
