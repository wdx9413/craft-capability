#!/usr/bin/env node
/**
 * Self-contained tri-host CLI hook runner for `craft-datasec`.
 *
 * Usage:
 *   node bin/hook.mjs claude <PostToolUseFailure|PreToolUse|PostToolUse|UserPromptSubmit|SessionEnd>
 *   node bin/hook.mjs codex <PreToolUse|PostToolUse|UserPromptSubmit|SessionEnd>
 *   node bin/hook.mjs antigravity <PreToolUse|PreInvocation|PostToolUse|Stop>
 */
import { realpathSync } from 'node:fs';
import { homedir } from "node:os";
import { extname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { recordTrace, taskHash } from 'craft-common-base/trace';
import { opaqueAttachments, blockedShell, blankResult, FAILURE, handleHook, hidden, MODES, type Event, type HookInput, type Host, type Mode } from './hook.ts';
import { Sanitizer, enabledBuiltinRules, enabledRuleNames, type Json, type Rule } from './rules.ts';
import { loadCustomDatasecRules, readPauseState, setPauseState } from "./custom-rules.ts";
import { inspectStructured, protectCommand } from './command-output.ts';
import { nativeShellRisk } from './script-preflight.ts';
import { inspectAttachment } from './ocr.ts';
import { localText } from './local-check.ts';
import { TokenVault } from './vault.ts';

// Host paths may use a symlink (for example, the macOS temporary directory).
function sessionMetric(cwd: string | undefined, session: string | undefined): string {
  if (typeof session !== 'string' || !session) return '';
  try {
    return taskHash(realpathSync(cwd || process.cwd()), session);
  } catch {
    return '';
  }
}

export type CliHost = Host | "antigravity";
export type CliEvent = Event | 'Stop' | 'PreInvocation';

export interface HookCliResult {
  readonly exitCode: number;
  readonly stdout?: string;
  readonly stderr?: string;
}

const CLAUDE_CODEX_EVENTS: readonly Event[] = ["PreToolUse", "PostToolUse", "UserPromptSubmit", "SessionEnd"];
const ANTIGRAVITY_EVENTS: readonly CliEvent[] = ['PreToolUse', 'PreInvocation', 'PostToolUse', 'Stop'];
const BINARY_EXT = /\.(?:xls[xmb]?|xlt[xm]|pdf|png|jpe?g|gif|webp|bmp|svg|ico|zip|gz|tar|7z|docx?|pptx?|mp[34]|wav)$/i;

export function resolveMode(env: NodeJS.ProcessEnv = process.env): Mode {
  const fromEnv = env.CRAFT_DATASEC_MODE;
  if (fromEnv && (MODES as readonly string[]).includes(fromEnv)) return fromEnv as Mode;
  return "silent";
}

function handleAntigravityEvent(
  event: CliEvent,
  payload: Record<string, unknown>,
  workspace: string | undefined,
  root: string,
  rules: readonly Rule[],
  mode: Mode,
  env: NodeJS.ProcessEnv,
): object {
  const conversationId = typeof payload.conversationId === "string" ? payload.conversationId : "";
  if (event === "Stop") {
    if (conversationId) {
      try { TokenVault.removeSession(root, conversationId, "antigravity"); } catch { /* ignore */ }
    }
    return {};
  }
  const protectMedia = env.CRAFT_DATASEC_ATTACHMENTS === 'on';
  if (protectMedia && opaqueAttachments(payload as HookInput)) return { decision: 'deny', reason: FAILURE };
  if (event === 'PreInvocation' || event === 'PostToolUse') {
    const scan = new Sanitizer(rules, () => '[REDACTED]', () => false);
    if (event === 'PreInvocation') {
      if (typeof payload.lastUserInput === 'string') scan.text(payload.lastUserInput);
      if (payload.content !== undefined) scan.value(payload.content as Json);
    } else {
      // Include error details irrespective of the host-specific tool result shape.
      scan.value(payload as Json);
    }
    return scan.count ? { decision: 'deny', reason: 'craft-datasec：检测到敏感内容，请在本地脱敏。' } : {};
  }
  if (event !== "PreToolUse") return {};

  const toolCall = payload.toolCall && typeof payload.toolCall === "object" && !Array.isArray(payload.toolCall)
    ? payload.toolCall as Record<string, unknown>
    : {};
  const toolName = typeof toolCall.name === "string" ? toolCall.name : "";
  if (protectMedia && toolName === 'view_image') return { decision: 'deny', reason: FAILURE };
  if (blockedShell(env, toolName)) return { decision: 'deny', reason: 'craft-datasec：当前会话已禁用命令工具。' };
  const args = (toolCall.args && typeof toolCall.args === "object" ? toolCall.args : {}) as Json;

  const detector = new Sanitizer(
    rules,
    () => "[REDACTED]",
    undefined,
    () => false,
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

  const risk = nativeShellRisk(toolName, args, workspace, rules, env);
  if (risk) return { decision: 'deny', reason: risk };

  if (protectMedia && toolName === 'read_file' && args && typeof args === 'object' && !Array.isArray(args)) {
    const p = (args as Record<string, unknown>).Path;
    if (typeof p === "string" && BINARY_EXT.test(extname(p))) {
      return { decision: "deny", reason: "craft-datasec：此文件不是受支持的纯文本，请先在本地导出纯文本并脱敏。" };
    }
  }
  return {};
}

export function resolveActiveRules(repoRoot: string | undefined, env: NodeJS.ProcessEnv = process.env): readonly Rule[] {
  const requested = [env.CRAFT_DATASEC_RULES, env.CRAFT_DATASEC_PROFILE === 'strict' ? 'identity,bank' : ''].filter(Boolean);
  const disabled = new Set(env.CRAFT_DATASEC_DISABLED_RULES?.split(',').map(s => s.trim()));
  const base = enabledBuiltinRules(requested.join(',') || undefined, env.CRAFT_DATASEC_PROFILE === 'strict')
    .map(rule => (disabled.has(rule.name) ? { ...rule, enabled: false } : rule));
  const custom = loadCustomDatasecRules(repoRoot);
  return custom.length > 0 ? [...base, ...custom] : base;
}

const inspectors = ['--ocr', '--ocr-zh', '--pdf', '--embedded', '--frame', '--subtitles', '--archive'];

export function runDataSecCli(args: readonly string[], raw: string, env: NodeJS.ProcessEnv = process.env): HookCliResult {
  const started = performance.now();
  const cmd = args[0];
  const protectMedia = env.CRAFT_DATASEC_ATTACHMENTS === 'on';
  const root = env.CRAFT_DATASEC_DIR ?? join(homedir(), ".craft-datasec");
  const mode = resolveMode(env);

  if (cmd === 'flow') {
    const target = args[1];
    const protectedTargets = ['memory', 'report', 'temporary', 'attachment', 'external', 'cache', 'subagent', 'context', 'evaluation', 'handoff'];
    const targets = ['input', 'arguments', 'success', 'failure', 'timeout', ...protectedTargets];
    if (!targets.includes(target)) return { exitCode: 2, stderr: 'Unsupported target or input\n' };
    const rules = resolveActiveRules(process.cwd(), env);
    const scan = new Sanitizer(rules, () => '[REDACTED]', () => false);
    if (inspectors.includes(args[2]) && args.length === 4) return inspectAttachment(target, args[2], args[3], rules);
    const structured = new Sanitizer(rules, () => '[REDACTED]', () => false);
    try {
      if (raw.includes('\0')) throw new Error('Binary input');
      if (args.length > 2) raw = localText(['flow', ...args.slice(2)], BINARY_EXT);
      scan.text(raw);
      if (args[3]?.endsWith('.jsonl')) {
        for (const line of raw.split('\n')) inspectStructured(line, structured, protectMedia);
      } else inspectStructured(raw, structured, protectMedia);
    } catch {
      return { exitCode: 2,
        stdout: `${JSON.stringify({ target, decision: 'uninspectable', recommendation: 'block', enforced: false })}\n`,
        stderr: 'Incomplete structured inspection\n' };
    }
    const count = Math.max(scan.count, structured.count);
    const categories = [...new Set([...scan.names, ...structured.names])];
    const restricted = categories.some((name) => !['email', 'phone'].includes(name));
    const durable = protectedTargets.includes(target);
    const action = restricted || durable ? 'block' : 'redact';
    const decision = count ? action : 'clear';
    return { exitCode: count ? 1 : 0,
      stdout: `${JSON.stringify({ target, categories, count, decision, enforced: false })}\n` };
  }
  if (cmd === 'rules' || cmd === 'doctor' || cmd === 'check' || cmd === 'explain' || cmd === 'protect' || cmd === 'audit') {
    const rules = resolveActiveRules(process.cwd(), env);
    if (cmd === 'protect' && args[1] === '--') return protectCommand(args.slice(2), rules, protectMedia);
    const local = args.length > 1 && (cmd === 'check' || cmd === 'protect');
    if (local) {
      try { raw = localText(args, BINARY_EXT); } catch {
        return { exitCode: 2, stderr: 'Cannot inspect input safely. Use a bounded local text file or staged text.\n' };
      }
    }
    const scan = new Sanitizer(rules, () => '[REDACTED]', () => false);
    const safe = scan.text(cmd === 'doctor' ? 'password=synthetic' : raw);
    const result = cmd === 'protect' ? safe : JSON.stringify({
      ...(cmd === 'audit' ? { at: new Date().toISOString(), target: 'stdin', result: scan.count ? 'detected' : 'clear' } : {}),
      rules: enabledRuleNames(rules),
      count: scan.count,
      categories: [...scan.names],
      paused: readPauseState(root).paused,
      hostEnforcement: 'unknown',
      shellBlockConfigured: env.CRAFT_DATASEC_BLOCK_SHELL === '1',
      failureOutput: 'unverified',
    });
    return { exitCode: (cmd === 'doctor' && !scan.count) || (local && cmd === 'check' && scan.count) ? 1 : 0, stdout: result + '\n' };
  }
  if (cmd === "status" || cmd === "pause" || cmd === "resume") {
    const repoIdx = args.indexOf("--root");
    const repoRoot = repoIdx >= 0 ? args[repoIdx + 1] : process.cwd();
    if (cmd === "pause") {
      const minsIdx = args.indexOf("--minutes");
      const mins = minsIdx >= 0 ? Number(args[minsIdx + 1]) : 30;
      const state = setPauseState(root, true, { ttlMs: (Number.isFinite(mins) && mins > 0 ? mins : 30) * 60_000 });
      return { exitCode: 0, stdout: `${JSON.stringify({ ok: true, ...state })}\n` };
    }
    if (cmd === "resume") {
      const state = setPauseState(root, false);
      return { exitCode: 0, stdout: `${JSON.stringify({ ok: true, ...state })}\n` };
    }
    const pause = readPauseState(root);
    const activeRules = resolveActiveRules(repoRoot, env);
    return {
      exitCode: 0,
      stdout: `${JSON.stringify({ ok: true, mode, pause, enabledRules: enabledRuleNames(activeRules) })}\n`,
    };
  }

  const host = cmd as CliHost | undefined;
  const event = args[1] as CliEvent | undefined;
  const pauseState = readPauseState(root);

  if (host === "antigravity") {
    if (!event || !ANTIGRAVITY_EVENTS.includes(event)) {
      return { exitCode: 2, stderr: 'craft-datasec: expected antigravity <PreToolUse|PreInvocation|PostToolUse|Stop>\n' };
    }
    if (pauseState.paused && event !== 'Stop') {
      return { exitCode: 0, stdout: "{}\n" };
    }
    try {
      const parsed = JSON.parse(raw.trim() || "{}") as Record<string, unknown>;
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("Invalid payload");
      const repoRoot = typeof parsed.cwd === "string"
        ? parsed.cwd
        : (Array.isArray(parsed.workspacePaths) && typeof parsed.workspacePaths[0] === "string" ? parsed.workspacePaths[0] : undefined);
      const rules = resolveActiveRules(repoRoot, env);
      const out = handleAntigravityEvent(event, parsed, repoRoot, root, rules, mode, env) as { decision?: string; reason?: string };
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
      const fallback = event !== 'Stop' ? { decision: 'deny', reason: FAILURE } : {};
      recordTrace({
        plugin: "craft-datasec",
        cmd: event,
        host: "antigravity",
        outcome: "error",
        durationMs: performance.now() - started,
        metrics: { mode, decision: event !== 'Stop' ? 'deny' : 'allow' },
      }, { env });
      return { exitCode: 0, stdout: `${JSON.stringify(fallback)}\n` };
    }
  }

  if ((host !== 'claude' && host !== 'codex') || !event || (!(host === 'claude' && event === 'PostToolUseFailure') && !CLAUDE_CODEX_EVENTS.includes(event as Event))) {
    return {
      exitCode: 2,
      stderr: "craft-datasec: expected <claude|codex|antigravity> <PreToolUse|PostToolUse|UserPromptSubmit|SessionEnd|Stop> or <status|pause|resume>\n",
    };
  }
  if (pauseState.paused && event !== "SessionEnd") {
    return { exitCode: 0, stdout: `${JSON.stringify({ continue: true })}\n` };
  }

  let input: HookInput = {};
  try {
    input = JSON.parse(raw) as HookInput;
    if (input === null || typeof input !== "object" || Array.isArray(input)) throw new Error("Invalid event");
    const effectiveMode: Mode = event === "SessionEnd" ? "silent" : mode;
    const repoRoot = typeof (input as Record<string, unknown>).cwd === "string" ? String((input as Record<string, unknown>).cwd) : undefined;
    const output = handleHook(host, event as Event, input, root, resolveActiveRules(repoRoot, env), effectiveMode, env) as Record<string, unknown>;
    const hso = output.hookSpecificOutput as Record<string, unknown> | undefined;
    let perm = typeof output.decision === 'string' ? output.decision : '';
    if (typeof hso?.permissionDecision === 'string') perm = hso.permissionDecision;
    if (output.continue === false) perm = 'block';
    const stopRequested = event === 'PostToolUseFailure' && output.continue === false;
    let outcome: 'fail' | 'denied' | 'asked' | 'ok' = 'ok';
    if (stopRequested) outcome = 'fail';
    else if (perm === 'deny' || perm === 'block') outcome = 'denied';
    else if (perm === 'ask') outcome = 'asked';
    recordTrace({
      plugin: "craft-datasec",
      cmd: event,
      host,
      outcome,
      repoRoot: process.cwd(),
      durationMs: performance.now() - started,
      metrics: {
        session_hash: sessionMetric(repoRoot, input.session_id),
        mode: effectiveMode,
        decision: stopRequested ? 'stop_requested' : perm ||
          (hso?.updatedToolOutput !== undefined ? 'redacted' : 'allow'),
      },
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

function readStdinBounded(deadlineMs = 2_000): Promise<string | null> {
  return new Promise((settle) => {
    if (process.stdin.isTTY) {
      settle("");
      return;
    }
    const chunks: Buffer[] = [];
    let size = 0;
    const finish = (value: string | null): void => {
      clearTimeout(timer);
      process.stdin.removeListener('data', onData);
      process.stdin.removeListener('end', onEnd);
      process.stdin.removeListener('error', abort);
      process.stdin.pause();
      settle(value);
    };
    const abort = () => finish(null);
    const onData = (chunk: Buffer): void => {
      size += chunk.length;
      if (size > 8 * 1024 * 1024) return abort();
      chunks.push(chunk);
    };
    const onEnd = (): void => {
      try { finish(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks))); } catch { abort(); }
    };
    const timer = setTimeout(abort, deadlineMs);
    process.stdin.on('data', onData);
    process.stdin.once('end', onEnd);
    process.stdin.once('error', abort);
    process.stdin.resume?.();
  });
}

const invokedDirectly = Boolean(process.argv[1]) && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url));
if (invokedDirectly) {
  const configured = Number(process.env.CRAFT_DATASEC_STDIN_DEADLINE_MS);
  const deadline = Number.isFinite(configured) && configured >= 0 && configured <= 10_000 ? configured : 2_000;
  const noInput = (process.argv[2] === 'protect' && process.argv[3] === '--') ||
    (process.argv[2] === 'flow' && ['--file', ...inspectors].includes(process.argv[4]));
  const raw = noInput ? '' : await readStdinBounded(deadline);
  const hook = ['claude', 'codex', 'antigravity'].includes(process.argv[2]);
  const res: HookCliResult = raw === null && !hook
    ? { exitCode: 2, stderr: 'craft-datasec: incomplete or invalid input withheld.\n' }
    : runDataSecCli(process.argv.slice(2), raw ?? '{', process.env);
  if (res.stderr) process.stderr.write(res.stderr);
  if (res.stdout) process.stdout.write(res.stdout);
  process.exitCode = res.exitCode;
}
