#!/usr/bin/env node
/**
 * Self-contained tri-host CLI hook runner for `craft-datasec`.
 *
 * Usage:
 *   node bin/hook.mjs claude <PostToolUseFailure|PreToolUse|PostToolUse|UserPromptSubmit|SessionEnd>
 *   node bin/hook.mjs codex <PreToolUse|PostToolUse|UserPromptSubmit|SessionEnd>
 *   node bin/hook.mjs antigravity <PreToolUse|PreInvocation|PostToolUse|Stop>
 */
import { existsSync, lstatSync, realpathSync } from 'node:fs';
import { homedir } from "node:os";
import { basename, isAbsolute, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { recordTrace, taskHash } from 'craft-common-base/trace';
import { failureNotice, handleHook, MODES, type Event, type HookInput, type Host, type Mode } from './hook.ts';
import { Sanitizer, TOKEN_PREFIX, enabledRuleNames, type Json, type Rule } from './rules.ts';
import { getCustomRulesStatus, readPauseState, resolveActiveRules, setPauseState } from "./custom-rules.ts";
import { inspectStructured, protectCommand } from './command-output.ts';
import { inspectAttachment } from './ocr.ts';
import { localText } from './local-check.ts';
import { TokenVault } from './vault.ts';
import { diagnose } from './diagnose.ts';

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
const AG_EDIT = /^(?:edit_file|write_file|Edit|Write|MultiEdit|NotebookEdit)$/;
const TOKEN_MARK = `[${TOKEN_PREFIX}`;

export function resolveMode(env: NodeJS.ProcessEnv = process.env): Mode {
  const fromEnv = env.CRAFT_DATASEC_MODE;
  if (fromEnv && (MODES as readonly string[]).includes(fromEnv)) return fromEnv as Mode;
  return "silent";
}

function localEditTarget(cwd: string | undefined, args: Record<string, Json>): boolean {
  if (!cwd || !isAbsolute(cwd)) return false;
  const target = args.Path ?? args.file_path ?? args.notebook_path;
  if (typeof target !== 'string' || !target || target.includes(TOKEN_MARK) || target.includes('://')) return false;
  try {
    const root = realpathSync(cwd);
    const file = resolve(root, target);
    const rel = relative(root, file);
    if (!rel || isAbsolute(rel) || rel.startsWith('..')) return false;
    let part = root;
    for (const name of rel.split(/[\\/]/)) {
      part = join(part, name);
      const stat = lstatSync(part, { throwIfNoEntry: false });
      if (stat && (part === file ? !stat.isFile() || stat.nlink !== 1 : !stat.isDirectory())) return false;
    }
    return true;
  } catch {
    return false;
  }
}

function restoreJson(value: Json, vault: TokenVault): Json {
  if (typeof value === "string") return vault.restore(value);
  if (Array.isArray(value)) return value.map(item => restoreJson(item, vault));
  if (value !== null && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [vault.restore(k), restoreJson(v, vault)]));
  }
  return value;
}

function diffOverwrite(before: Record<string, Json>, after: Record<string, Json>): Record<string, Json> {
  const overwrite: Record<string, Json> = {};
  for (const [key, value] of Object.entries(after)) {
    if (JSON.stringify(value) !== JSON.stringify(before[key])) overwrite[key] = value;
  }
  return overwrite;
}

function handleAntigravityEvent(
  event: CliEvent,
  payload: Record<string, unknown>,
  workspace: string | undefined,
  root: string,
  rules: readonly Rule[],
): object {
  const conversationId = typeof payload.conversationId === "string" ? payload.conversationId : "";
  // Antigravity Stop fires at the end of each turn rather than session termination;
  // keep TokenVault intact so subsequent turns can restore tokens (cleaned up by 7-day TTL).
  if (event !== "PreToolUse") return {};

  const toolCall = payload.toolCall && typeof payload.toolCall === "object" && !Array.isArray(payload.toolCall)
    ? payload.toolCall as Record<string, unknown>
    : {};
  const toolName = typeof toolCall.name === "string" ? toolCall.name : "";
  if (!toolCall.args || typeof toolCall.args !== "object" || Array.isArray(toolCall.args)) return {};
  const args = toolCall.args as Record<string, Json>;

  let vault: TokenVault | undefined;
  let vaultUnavailable = false;
  const tryVault = (): TokenVault | undefined => {
    if (vault) return vault;
    if (vaultUnavailable || !root || !conversationId) {
      vaultUnavailable = true;
      return undefined;
    }
    try {
      vault = new TokenVault(root, conversationId, "antigravity");
      return vault;
    } catch {
      vaultUnavailable = true;
      return undefined;
    }
  };

  try {
    const containsToken = JSON.stringify(args).includes(TOKEN_MARK);
    if (containsToken && AG_EDIT.test(toolName) && localEditTarget(workspace, args)) {
      const activeVault = tryVault();
      if (!activeVault) return {};
      const restored = restoreJson(args, activeVault) as Record<string, Json>;
      const overwrite = diffOverwrite(args, restored);
      return Object.keys(overwrite).length > 0 ? { overwrite } : {};
    }
    const sanitizer = new Sanitizer(
      rules,
      (ruleName, text) => tryVault()?.token(ruleName, text) ?? "[REDACTED]",
      token => tryVault()?.isKnown(token) ?? false,
      () => false,
    );
    const safe = sanitizer.value(args) as Record<string, Json>;
    if (!sanitizer.count) return {};
    vault?.flush();
    const overwrite = diffOverwrite(args, safe);
    return Object.keys(overwrite).length > 0 ? { overwrite } : {};
  } finally {
    vault?.close();
  }
}

export { resolveActiveRules };

const inspectors = ['--ocr', '--ocr-zh', '--pdf', '--embedded', '--frame', '--subtitles', '--archive'];

export function runDataSecCli(args: readonly string[], raw: string, env: NodeJS.ProcessEnv = process.env): HookCliResult {
  const started = performance.now();
  const cmd = args[0];
  const protectMedia = env.CRAFT_DATASEC_ATTACHMENTS === 'on';
  const root = env.CRAFT_DATASEC_DIR ?? join(homedir(), ".craft-datasec");
  const mode = resolveMode(env);

  if (cmd === 'diagnose') {
    try {
      return diagnose(args.slice(1), resolveActiveRules(process.cwd(), env), mode, readPauseState(root).paused, env, runDataSecCli);
    } catch {
      return { exitCode: 2, stderr: 'Cannot verify local hook behavior. Check rules and temporary storage.\n' };
    }
  }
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
    const customRules = getCustomRulesStatus(process.cwd(), { dataDir: env.CRAFT_DATA_DIR });
    if (cmd === 'protect' && args[1] === '--') return protectCommand(args.slice(2), rules, protectMedia);
    const local = args.length > 1 && (cmd === 'check' || cmd === 'protect');
    if (local) {
      try { raw = localText(args, BINARY_EXT); } catch {
        return { exitCode: 2, stderr: 'Cannot inspect input safely. Use a bounded local text file or staged text.\n' };
      }
    }
    const doctorProbe = env.CRAFT_DATASEC_PROFILE === 'strict'
      ? 'password=synthetic'
      : `contact=${['138', '0013', '8000'].join('')} email=${['synthetic', 'example.invalid'].join('@')}`;
    const scan = new Sanitizer(rules, () => '[REDACTED]', () => false);
    const safe = scan.text(cmd === 'doctor' ? doctorProbe : raw);
    const result = cmd === 'protect' ? safe : JSON.stringify({
      ...(cmd === 'audit' ? { at: new Date().toISOString(), target: 'stdin', result: scan.count ? 'detected' : 'clear' } : {}),
      rules: enabledRuleNames(rules),
      customRules,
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
    const customRules = getCustomRulesStatus(repoRoot, { dataDir: env.CRAFT_DATA_DIR });
    return {
      exitCode: 0,
      stdout: `${JSON.stringify({ ok: true, mode, pause, enabledRules: enabledRuleNames(activeRules), customRules })}\n`,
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
    let parsed: Record<string, unknown> | undefined;
    try {
      parsed = JSON.parse(raw.trim() || "{}") as Record<string, unknown>;
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("Invalid payload");
      const repoRoot = typeof parsed.cwd === "string"
        ? parsed.cwd
        : (Array.isArray(parsed.workspacePaths) && typeof parsed.workspacePaths[0] === "string" ? parsed.workspacePaths[0] : undefined);
      const rules = resolveActiveRules(repoRoot, env);
      const out = handleAntigravityEvent(event, parsed, repoRoot, root, rules) as { overwrite?: Record<string, Json> };
      const decision = out.overwrite ? "redacted" : "allow";
      recordTrace({
        plugin: "craft-datasec",
        cmd: event,
        host: "antigravity",
        sessionId: String(parsed.conversationId ?? ""),
        outcome: "ok",
        durationMs: performance.now() - started,
        repoRoot,
        metrics: { mode, decision },
      }, { env });
      return { exitCode: 0, stdout: `${JSON.stringify(out)}\n` };
    } catch {
      recordTrace({
        plugin: "craft-datasec",
        cmd: event,
        host: "antigravity",
        outcome: "error",
        durationMs: performance.now() - started,
        metrics: { mode, decision: "allow" },
      }, { env });
      const out = event === 'PreToolUse' ? failureNotice(root, host, parsed?.conversationId, mode) : {};
      return { exitCode: 0, stdout: `${JSON.stringify(out)}\n` };
    }
  }

  if ((host !== 'claude' && host !== 'codex') || !event || (!(host === 'claude' && event === 'PostToolUseFailure') && !CLAUDE_CODEX_EVENTS.includes(event as Event))) {
    return {
      exitCode: 2,
      stderr: "craft-datasec: expected <claude|codex|antigravity> <PreToolUse|PostToolUse|UserPromptSubmit|SessionEnd|Stop> or <status|pause|resume>\n",
    };
  }
  if (pauseState.paused && event !== "SessionEnd") {
    return { exitCode: 0, stdout: "{}\n" };
  }

  let input: HookInput = {};
  try {
    input = JSON.parse(raw) as HookInput;
    if (input === null || typeof input !== "object" || Array.isArray(input)) throw new Error("Invalid event");
    const effectiveMode: Mode = event === "SessionEnd" ? "silent" : mode;
    const repoRoot = typeof (input as Record<string, unknown>).cwd === "string" ? String((input as Record<string, unknown>).cwd) : undefined;
    const rules = event === 'SessionEnd' ? undefined : resolveActiveRules(repoRoot, env);
    const output = handleHook(host, event as Event, input, root, rules, effectiveMode, env) as Record<string, unknown>;
    const hso = output.hookSpecificOutput as Record<string, unknown> | undefined;
    const redacted = hso?.updatedToolOutput !== undefined || hso?.updatedInput !== undefined ||
      (event === 'PostToolUse' && output.decision === 'block');
    recordTrace({
      plugin: "craft-datasec",
      cmd: event,
      host,
      outcome: "ok",
      repoRoot: repoRoot ?? process.cwd(),
      sessionId: String(input.session_id ?? ""),
      durationMs: performance.now() - started,
      metrics: {
        session_hash: sessionMetric(repoRoot, input.session_id),
        mode: effectiveMode,
        decision: redacted ? 'redacted' : 'allow',
      },
    }, { env });
    return { exitCode: 0, stdout: `${JSON.stringify(output)}\n` };
  } catch {
    recordTrace({
      plugin: "craft-datasec",
      cmd: event,
      host,
      outcome: "error",
      durationMs: performance.now() - started,
      metrics: { mode, decision: "allow" },
    }, { env });
    const checking = event === 'PreToolUse' || event === 'PostToolUse' ||
      (event !== 'SessionEnd' && env.CRAFT_DATASEC_SCAN_FAILURES === 'on');
    const out = checking ? failureNotice(root, host, input?.session_id, mode) : {};
    return { exitCode: 0, stdout: `${JSON.stringify(out)}\n` };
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

const DATASEC_CLI_BASENAMES = new Set(["hook.mjs", "cli.ts", "cli.js", "cli.mjs"]);
const invokedDirectly = Boolean(process.argv[1])
  && existsSync(process.argv[1])
  && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))
  && DATASEC_CLI_BASENAMES.has(basename(process.argv[1]));
if (invokedDirectly) {
  const configured = Number(process.env.CRAFT_DATASEC_STDIN_DEADLINE_MS);
  const deadline = Number.isFinite(configured) && configured >= 0 && configured <= 10_000 ? configured : 2_000;
  const noInput = process.argv[2] === 'diagnose' || (process.argv[2] === 'protect' && process.argv[3] === '--') ||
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
