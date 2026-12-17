#!/usr/bin/env node
/**
 * context-monitor.mjs — Ultra-light PreInvocation context waterline monitor.
 *
 * Checks transcript size before model invocation (<1ms, zero LLM):
 *   - < 70% (default SC_CONTEXT_WARN_THRESHOLD): silent `{}`
 *   - 70%..79%: one-time soft warning to plan handoff rollover
 *   - >= 80% (default SC_CONTEXT_HARD_THRESHOLD) without fresh handoff:
 *     strong instruction to run `craft-handoff.mjs rollover` immediately
 *     so a fresh same-workspace conversation starts before compaction dilution.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { recordTrace } from "craft-common-base/trace";
import { hasFreshHandoff } from "../scripts/handoff.mjs";
import { estimateContextUsage } from "./stop-gate.mjs";

const DEFAULT_WARN = 0.7;
const DEFAULT_HARD = 0.8;

function resolveRoot(payload) {
  if (typeof payload?.cwd === "string" && payload.cwd.trim()) return path.resolve(payload.cwd);
  if (Array.isArray(payload?.workspacePaths) && typeof payload.workspacePaths[0] === "string" && payload.workspacePaths[0].trim()) {
    return path.resolve(payload.workspacePaths[0]);
  }
  return process.cwd();
}

function readWaterline(root) {
  const file = path.join(root, ".craft", "tmp", "ctx-waterline.json");
  if (!fs.existsSync(file)) return null;
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return null;
  }
}

function writeWaterline(root, state) {
  const file = path.join(root, ".craft", "tmp", "ctx-waterline.json");
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify(state, null, 2)}\n`, "utf8");
}

export function handleContextMonitor(payload, options = {}) {
  const env = options.env || process.env;
  const nowMs = options.nowMs ?? Date.now();
  if (String(env.SC_CONTEXT_MONITOR || "").trim().toLowerCase() === "off") return {};

  const usage = estimateContextUsage(payload, env);
  if (!usage) return {};

  const warnAt = Number(env.SC_CONTEXT_WARN_THRESHOLD || DEFAULT_WARN);
  const hardAt = Number(env.SC_CONTEXT_HARD_THRESHOLD || DEFAULT_HARD);
  if (usage.ratio < warnAt) return {};

  const root = resolveRoot(payload);
  if (hasFreshHandoff(root, nowMs)) return {};

  const convId = String(payload?.conversationId || "local");
  const level = usage.ratio >= hardAt ? "hard" : "warn";
  const prev = readWaterline(root);
  if (level === "warn" && prev && prev.conversationId === convId && prev.level === "warn") {
    return {};
  }

  const pct = Math.round(usage.ratio * 100);
  writeWaterline(root, { conversationId: convId, level, pct, at: new Date(nowMs).toISOString() });
  const started = performance.now();
  const message = level === "hard"
    ? `[craft-super-code] 上下文水位已达 ${pct}%（来源 ${usage.source}），接近压缩极限。请立即收束当前步骤并运行 craft-handoff.mjs rollover --root . --reason context-threshold，生成交接清单并在同工作区开启新会话继续。`
    : `[craft-super-code] 上下文水位已达 ${pct}%（预警线 ${Math.round(warnAt * 100)}%），建议完成当前原子任务后使用 craft-handoff.mjs rollover 切换新会话，避免上下文压缩稀释。`;

  const isCodexPreModel = payload?.hook_event_name === "PreModelRequest";
  recordTrace({
    plugin: "craft-super-code",
    cmd: "context-monitor",
    host: isCodexPreModel ? "codex" : "antigravity",
    outcome: "ok",
    durationMs: performance.now() - started,
    repoRoot: root,
    metrics: { level, usage_pct: pct, source: usage.source },
  }, { env });

  if (isCodexPreModel) {
    return {
      hookSpecificOutput: {
        hookEventName: "PreModelRequest",
        additionalContext: message,
      },
    };
  }
  return {
    injectSteps: [
      {
        systemMessage: {
          systemMessage: message,
        },
      },
    ],
  };
}

export function processRawContextMonitor(raw, options = {}) {
  try {
    const payload = JSON.parse(raw.trim() || "{}");
    return handleContextMonitor(payload, options);
  } catch {
    return {};
  }
}

export async function runContextMonitorCli({ stdin = process.stdin, stdout = process.stdout } = {}) {
  if (stdin.isTTY) {
    stdout.write("{}\n");
    return;
  }
  let raw = "";
  for await (const chunk of stdin) raw += chunk;
  stdout.write(`${JSON.stringify(processRawContextMonitor(raw))}\n`);
}

const invokedDirectly = fs.existsSync(process.argv[1]) && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url);
if (invokedDirectly) {
  await runContextMonitorCli();
}
