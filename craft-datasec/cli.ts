#!/usr/bin/env node
/**
 * Self-contained tri-host CLI hook runner for `craft-datasec`.
 *
 * Usage:
 *   node bin/hook.mjs claude <PreToolUse|PostToolUse|UserPromptSubmit|SessionEnd>
 *   node bin/hook.mjs codex <PreToolUse|PostToolUse|UserPromptSubmit|SessionEnd>
 *   node bin/hook.mjs antigravity <PreToolUse|Stop>
 */
import { homedir } from "node:os";
import { extname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { recordTrace } from "craft-common-base/trace";
import { blankResult, FAILURE, handleHook, hidden, MODES, type Event, type HookInput, type Host, type Mode } from "./hook.ts";
import { DEFAULT_RULES, Sanitizer, type Json, type Rule } from "./rules.ts";
import { readApprovals, TokenVault } from "./vault.ts";

export type CliHost = Host | "antigravity";
export type CliEvent = Event | "Stop";

export interface HookCliResult {
  readonly exitCode: number;
  readonly stdout?: string;
  readonly stderr?: string;
}

const CLAUDE_CODEX_EVENTS: readonly Event[] = ["PreToolUse", "PostToolUse", "UserPromptSubmit", "SessionEnd"];
const ANTIGRAVITY_EVENTS: readonly CliEvent[] = ["PreToolUse", "Stop"];
const BINARY_EXT = /\.(?:xls[xmb]?|xlt[xm]|pdf|png|jpe?g|gif|webp|bmp|svg|ico|zip|gz|tar|7z|docx?|pptx?|mp[34]|wav)$/i;

export function resolveMode(env: NodeJS.ProcessEnv = process.env): Mode {
  const fromEnv = env.CRAFT_DATASEC_MODE;
  if (fromEnv && (MODES as readonly string[]).includes(fromEnv)) return fromEnv as Mode;
  return "silent";
}

function handleAntigravityEvent(
  event: CliEvent,
  payload: Record<string, unknown>,
  root: string,
  rules: readonly Rule[],
  mode: Mode,
): object {
  const conversationId = typeof payload.conversationId === "string" ? payload.conversationId : "";
  if (event === "Stop") {
    if (conversationId) {
      try { TokenVault.removeSession(root, conversationId, "antigravity"); } catch { /* ignore */ }
    }
    return {};
  }
  if (event !== "PreToolUse") return {};

  const toolCall = payload.toolCall && typeof payload.toolCall === "object" && !Array.isArray(payload.toolCall)
    ? payload.toolCall as Record<string, unknown>
    : {};
  const toolName = typeof toolCall.name === "string" ? toolCall.name : "";
  const args = (toolCall.args && typeof toolCall.args === "object" ? toolCall.args : {}) as Json;

  const detector = new Sanitizer(
    rules,
    () => "[REDACTED]",
    undefined,
    mode === "silent" ? undefined : readApprovals(root, conversationId, "antigravity"),
  );
  detector.value(args);
  if (detector.count > 0) {
    const categories = [...new Set(detector.names)].join("、") || "敏感内容";
    if (mode === "silent") {
      return { decision: "deny", reason: `craft-datasec：工具参数包含 ${detector.count} 处敏感信息（${categories}），请先脱敏后再调用。` };
    }
    return {
      decision: "ask",
      reason: `craft-datasec：工具参数包含 ${detector.count} 处敏感信息（${categories}，模式=${mode}），请确认是否继续。`,
    };
  }

  if (toolName === "read_file" && args && typeof args === "object" && !Array.isArray(args)) {
    const p = (args as Record<string, unknown>).Path;
    if (typeof p === "string" && BINARY_EXT.test(extname(p))) {
      return { decision: "deny", reason: "craft-datasec：此文件不是受支持的纯文本，请先在本地导出纯文本并脱敏。" };
    }
  }
  return {};
}

export function runDataSecCli(args: readonly string[], raw: string, env: NodeJS.ProcessEnv = process.env): HookCliResult {
  const started = performance.now();
  const host = args[0] as CliHost | undefined;
  const event = args[1] as CliEvent | undefined;
  const root = env.CRAFT_DATASEC_DIR ?? join(homedir(), ".craft-datasec");
  const mode = resolveMode(env);

  if (host === "antigravity") {
    if (!event || !ANTIGRAVITY_EVENTS.includes(event)) {
      return { exitCode: 2, stderr: "craft-datasec: expected antigravity <PreToolUse|Stop>\n" };
    }
    try {
      const parsed = JSON.parse(raw.trim() || "{}") as Record<string, unknown>;
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("Invalid payload");
      const out = handleAntigravityEvent(event, parsed, root, DEFAULT_RULES, mode) as { decision?: string; reason?: string };
      const decision = out.decision === "deny" ? "denied" : out.decision === "ask" ? "asked" : "ok";
      recordTrace({
        plugin: "craft-datasec",
        cmd: event,
        host: "antigravity",
        outcome: decision,
        durationMs: performance.now() - started,
        repoRoot: typeof parsed.cwd === "string" ? parsed.cwd : undefined,
        metrics: { mode, decision: out.decision ?? "allow" },
      }, { env });
      return { exitCode: 0, stdout: `${JSON.stringify(out)}\n` };
    } catch {
      const fallback = event === "PreToolUse" ? { decision: "deny", reason: FAILURE } : {};
      recordTrace({
        plugin: "craft-datasec",
        cmd: event,
        host: "antigravity",
        outcome: "error",
        durationMs: performance.now() - started,
        metrics: { mode, decision: event === "PreToolUse" ? "deny" : "allow" },
      }, { env });
      return { exitCode: 0, stdout: `${JSON.stringify(fallback)}\n` };
    }
  }

  if ((host !== "claude" && host !== "codex") || !event || !CLAUDE_CODEX_EVENTS.includes(event as Event)) {
    return {
      exitCode: 2,
      stderr: "craft-datasec: expected <claude|codex|antigravity> <PreToolUse|PostToolUse|UserPromptSubmit|SessionEnd|Stop>\n",
    };
  }

  let input: HookInput = {};
  try {
    input = JSON.parse(raw) as HookInput;
    if (input === null || typeof input !== "object" || Array.isArray(input)) throw new Error("Invalid event");
    const effectiveMode: Mode = event === "SessionEnd" ? "silent" : mode;
    const output = handleHook(host, event as Event, input, root, DEFAULT_RULES, effectiveMode) as Record<string, unknown>;
    const hso = output.hookSpecificOutput as Record<string, unknown> | undefined;
    const perm = typeof hso?.permissionDecision === "string" ? hso.permissionDecision : (typeof output.decision === "string" ? output.decision : "");
    const outcome = perm === "deny" || perm === "block" ? "denied" : perm === "ask" ? "asked" : "ok";
    recordTrace({
      plugin: "craft-datasec",
      cmd: event,
      host,
      outcome,
      durationMs: performance.now() - started,
      metrics: { mode: effectiveMode, decision: perm || (hso?.updatedToolOutput !== undefined ? "redacted" : "allow") },
    }, { env });
    return { exitCode: 0, stdout: `${JSON.stringify(output)}\n` };
  } catch {
    const fallback = event === "PostToolUse"
      ? { ...hidden(host, FAILURE, blankResult(input?.tool_response ?? null)), ...(host === "claude" ? { continue: false, stopReason: FAILURE } : {}) }
      : handleHook(host, event as Event, {}, "", [], "silent");
    recordTrace({
      plugin: "craft-datasec",
      cmd: event,
      host,
      outcome: "error",
      durationMs: performance.now() - started,
      metrics: { mode, decision: "fail_closed" },
    }, { env });
    return { exitCode: 0, stdout: `${JSON.stringify(fallback)}\n` };
  }
}

function readStdinBounded(deadlineMs = 2_000): Promise<string> {
  return new Promise((settle) => {
    if (process.stdin.isTTY) {
      settle("");
      return;
    }
    const chunks: Buffer[] = [];
    let done = false;
    const finish = (): void => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      process.stdin.removeListener("data", onData);
      process.stdin.removeListener("end", onEnd);
      settle(Buffer.concat(chunks).toString("utf8"));
    };
    const onData = (chunk: Buffer | string): void => {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    };
    const onEnd = (): void => finish();
    const timer = setTimeout(finish, deadlineMs);
    timer.unref?.();
    process.stdin.on("data", onData);
    process.stdin.once("end", onEnd);
    process.stdin.once("error", onEnd);
    process.stdin.resume?.();
  });
}

const invokedDirectly = Boolean(process.argv[1]) && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url));
if (invokedDirectly) {
  const configured = Number(process.env.CRAFT_DATASEC_STDIN_DEADLINE_MS);
  const deadline = Number.isFinite(configured) && configured >= 0 && configured <= 10_000 ? configured : 2_000;
  const raw = await readStdinBounded(deadline);
  const res = runDataSecCli(process.argv.slice(2), raw, process.env);
  if (res.stderr) process.stderr.write(res.stderr);
  if (res.stdout) process.stdout.write(res.stdout);
  process.exitCode = res.exitCode;
}
