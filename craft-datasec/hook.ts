import { opaqueAttachments } from './structured.ts';
export { opaqueAttachments };
import { closeSync, lstatSync, mkdirSync, openSync, readSync, realpathSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { join, relative, resolve, isAbsolute } from 'node:path';
import { DEFAULT_RULES, Sanitizer, TOKEN_PREFIX, type Json, type Rule } from "./rules.ts";
import { firstSessionFailure, readApprovals, TokenVault, type VaultHost } from "./vault.ts";

export type Host = "claude" | "codex";
export type Event = 'PostToolUseFailure' | 'PreToolUse' | 'PostToolUse' | 'UserPromptSubmit' | 'SessionEnd';
/** How the host treats a redaction hit. */
export type Mode = "silent" | "notify" | "ask";
export const MODES: readonly Mode[] = ["silent", "notify", "ask"];
export interface HookInput {
  content?: Json; attachments?: unknown; images?: unknown; files?: unknown;
  error?: Json; stderr?: Json; stdout?: Json; error_message?: Json; errorMessage?: Json;
  cwd?: string; session_id?: string; hook_event_name?: string; tool_name?: string;
  tool_input?: Json; tool_response?: Json; prompt?: string;
}
export const FAILURE = "craft-datasec：本地脱敏失败，已继续执行。请检查本地规则和私有映射目录。";
export function failureNotice(root: string, host: VaultHost, session: unknown, mode: Mode): { systemMessage?: string } {
  if (mode === "silent" && typeof session === "string" && session && !firstSessionFailure(root, session, host)) return {};
  return { systemMessage: FAILURE };
}
const EDIT = /^(?:Edit|Write|MultiEdit|NotebookEdit)$/;
const TOKEN_MARK = `[${TOKEN_PREFIX}`;

/** User-facing summary of a tool-result hit. Carries counts and rule names, never values.
 * `reviewable` is true only when the hit was mapped in ask mode, i.e. `craft datasec review`
 * can offer a per-value decision. Email is never mapped, so it cannot be reviewed. */
export function notice(mode: Mode, count: number, names: Iterable<string>, reviewable = mode === "ask"): string {
  const categories = [...new Set(names)].join("、") || "敏感内容";
  if (mode !== "ask") return `craft-datasec：已自动脱敏 ${count} 处（${categories}，模式=notify）。`;
  return reviewable
    ? `craft-datasec：检测到 ${count} 处敏感信息（${categories}），已按脱敏结果继续；可通过 craft datasec review 核对映射，例外仅限已授权的本地编辑。`
    : `craft-datasec：检测到 ${count} 处敏感信息（${categories}），已按脱敏结果继续。`;
}
function argumentNotice(mode: Mode, count: number, names: Iterable<string>): string {
  const categories = [...new Set(names)].join("、") || "敏感内容";
  return `craft-datasec：工具参数已自动脱敏 ${count} 处（${categories}，模式=${mode}）。`;
}
/** Notification-only summary for pass-through events that cannot be rewritten in place. */
function scanNotice(event: Event, count: number, names: Iterable<string>): string {
  const categories = [...new Set(names)].join("、") || "敏感内容";
  return `craft-datasec：在 ${event} 的只读字段中检测到 ${count} 处敏感信息（${categories}）。仅提示，不阻断执行，这些字段的原文未被修改。`;
}
export function blockedShell(env: NodeJS.ProcessEnv, name: string) {
  return env.CRAFT_DATASEC_BLOCK_SHELL === '1' &&
    /^(?:Bash|PowerShell|shell|shell_command|exec|exec_command|run_command|write_stdin|send_command_input)$/iu.test(name);
}

/** Replace the model-visible result. `reason` is optional: silent mode redacts without a
 * user-facing notice, and omitting systemMessage keeps it quiet. The Codex `reason` field is
 * the replacement payload itself, so it is always present there. */
export function hidden(host: Host, reason: string | undefined, replacement: Json): object {
  if (host === "claude") return { ...(reason === undefined ? {} : { systemMessage: reason }), hookSpecificOutput: { hookEventName: "PostToolUse", updatedToolOutput: replacement } };
  // Codex PostToolUse delivers the redacted replacement via `reason` without halting execution.
  return { decision: "block", reason: JSON.stringify(replacement), ...(reason === undefined ? {} : { systemMessage: reason }) };
}
export function blank(value: Json, depth = 0): Json {
  if (depth > 64) return null;
  if (typeof value === "string") return ["text", "image", "base64", "file", "resource", "tool_result"].includes(value) ? value : "";
  if (typeof value === "number") return 0;
  if (Array.isArray(value)) return value.map(item => blank(item, depth + 1));
  if (value !== null && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([key, item], index) => [/^[A-Za-z_$][\w$-]*$/.test(key) ? key : `hidden_${index}`, blank(item, depth + 1)]));
  return value;
}
function localEdit(cwd: string | undefined, args: Json): boolean {
  if (!cwd || !isAbsolute(cwd) || !args || typeof args !== 'object' || Array.isArray(args)) return false;
  const target = args.file_path ?? args.notebook_path;
  if (typeof target !== 'string' || !target || target.includes(TOKEN_MARK) || target.includes('://')) return false;
  if (args.file_path !== undefined && args.notebook_path !== undefined) return false;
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
}

function restore(value: Json, vault: TokenVault): Json {
  if (typeof value === "string") return vault.restore(value);
  if (Array.isArray(value)) return value.map(item => restore(item, vault));
  if (value !== null && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([key, item]) => [vault.restore(key), restore(item, vault)]));
  return value;
}
const LOG_LIMIT_BYTES = 1024 * 1024;
const LOG_TAIL_BYTES = 512 * 1024;

/** Keep notify-log.jsonl bounded: once it exceeds 1 MiB, rewrite it atomically to the last
 * 512 KiB of complete lines (read the tail, drop up to the first newline). */
function trimNotifyLog(file: string, incoming: number): void {
  let size: number;
  try { size = statSync(file).size; } catch { return; }
  if (size + incoming <= LOG_LIMIT_BYTES) return;
  const length = Math.min(LOG_LIMIT_BYTES - incoming, LOG_TAIL_BYTES);
  const buffer = Buffer.alloc(length);
  const fd = openSync(file, "r");
  try { readSync(fd, buffer, 0, length, size - length); } finally { closeSync(fd); }
  const text = buffer.toString("utf8");
  const newline = text.indexOf("\n");
  const tail = newline === -1 ? "" : text.slice(newline + 1);
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  writeFileSync(tmp, tail, { mode: 0o600 });
  renameSync(tmp, file);
}

/** Append a content-free hit summary. Ask mode also records the HMAC digest of each value so
 * that `craft datasec review` can offer a per-value "放行原文" decision; the value itself is
 * never in the log. Never throws; diagnostics must not block redaction. `force` records even
 * in silent mode for explicit opt-in failure scanning. */
function record(root: string, input: HookInput, mode: Mode, count: number, names: Iterable<string>,
  sessionHash?: string, hits: readonly { rule: string; digest: string }[] = [], host?: Host, force = false): void {
  if (mode === "silent" && !force) return;
  try {
    mkdirSync(root, { recursive: true, mode: 0o700 });
    const entry: Record<string, unknown> = { at: new Date().toISOString(), mode, host,
      event: input.hook_event_name, session: input.session_id !== undefined, count, rules: [...new Set(names)] };
    if (mode === "ask" && sessionHash !== undefined && hits.length) {
      entry.session_hash = sessionHash;
      entry.hits = hits;
    }
    const log = join(root, "notify-log.jsonl");
    const line = JSON.stringify(entry) + "\n";
    const bytes = Buffer.byteLength(line);
    if (bytes > LOG_LIMIT_BYTES) return;
    trimNotifyLog(log, bytes);
    writeFileSync(log, line, { flag: "a", mode: 0o600 });
  } catch { /* Diagnostics must never block redaction. */ }
}
function scopedApproval(input: HookInput, root: string, host: Host, env: NodeJS.ProcessEnv) {
  const args = input.tool_input;
  if (!env.SC_TASK_ID || !env.CRAFT_DATASEC_EDIT_SCOPE || !EDIT.test(input.tool_name ?? '') ||
      !args || typeof args !== 'object' || Array.isArray(args) || !localEdit(input.cwd, args)) return undefined;
  const scope = JSON.parse(env.CRAFT_DATASEC_EDIT_SCOPE);
  const file = resolve(realpathSync(input.cwd!), String(args.file_path ?? args.notebook_path));
  if (scope.task !== env.SC_TASK_ID || scope.target !== file || !Number.isSafeInteger(scope.until)
      || scope.until <= Date.now() || scope.until > Date.now() + 3600000) return undefined;
  const approved = readApprovals(root, input.session_id ?? '', host);
  return (rule: string, value: string) => rule === scope.rule && approved(rule, value);
}

export function handleHook(host: Host, event: Event, input: HookInput, root: string,
  rules: readonly Rule[] = DEFAULT_RULES, mode: Mode = 'silent', env: NodeJS.ProcessEnv = process.env): object {
  if (input.hook_event_name && input.hook_event_name !== event) return {};
  const passThrough = event === 'PostToolUseFailure' || event === 'UserPromptSubmit';
  const scanFailures = env.CRAFT_DATASEC_SCAN_FAILURES === 'on';
  let advisory: { systemMessage?: string } = {};
  // Companion fields cannot be replaced. Their optional scan must never prevent tool_response masking.
  if ((passThrough && (scanFailures || mode !== 'silent')) || (event === 'PostToolUse' && scanFailures)) {
    try {
      const scan = new Sanitizer(rules, () => '');
      if (event === 'PostToolUseFailure') {
        scan.value(input as Json);
      } else {
        const fields = event === 'UserPromptSubmit' ? [input.prompt, input.content]
          : [input.stderr, input.stdout, input.error, input.error_message, input.errorMessage];
        for (const field of fields) if (field !== undefined) scan.value(field);
      }
      if (scan.count) {
        record(root, input, mode, scan.count, scan.names, undefined, [], host, scanFailures);
        if (scanFailures) advisory = { systemMessage: scanNotice(event, scan.count, scan.names) };
      }
    } catch {
      advisory = failureNotice(root, host, input.session_id, mode);
    }
  }
  if (passThrough) return advisory;
  if (event === "SessionEnd") {
    if (input.session_id) {
      try { TokenVault.removeSession(root, input.session_id, host); } catch { /* ignore */ }
    }
    return {};
  }
  let vault: TokenVault | undefined;
  let vaultUnavailable = false;
  const tryVault = (): TokenVault | undefined => {
    if (vault) return vault;
    if (vaultUnavailable || !root || !input.session_id) {
      vaultUnavailable = true;
      return undefined;
    }
    try {
      vault = new TokenVault(root, input.session_id, host);
      return vault;
    } catch {
      vaultUnavailable = true;
      return undefined;
    }
  };
  const apply = (): object => {
    if (event === "PreToolUse") {
      const args = input.tool_input;
      const name = input.tool_name ?? "";
      if (!args || typeof args !== 'object' || Array.isArray(args)) return {};
      const containsToken = JSON.stringify(args).includes(TOKEN_MARK);
      if (containsToken && EDIT.test(name) && localEdit(input.cwd, args)) {
        const activeVault = tryVault();
        if (!activeVault) return {};
        return {
          hookSpecificOutput: {
            hookEventName: event,
            ...(host === "codex" ? { permissionDecision: "allow" } : {}),
            updatedInput: restore(args, activeVault),
          },
        };
      }
      const sanitizer = new Sanitizer(
        rules,
        (ruleName, text) => tryVault()?.token(ruleName, text) ?? "[REDACTED]",
        token => tryVault()?.isKnown(token) ?? false,
        mode === 'silent' ? undefined : scopedApproval(input, root, host, env),
      );
      const safe = sanitizer.value(args);
      if (!sanitizer.count) return {};
      vault?.flush();
      record(root, input, mode, sanitizer.count, sanitizer.names, vault?.sessionHash, [], host);
      return {
        ...(mode === "silent" ? {} : { systemMessage: argumentNotice(mode, sanitizer.count, sanitizer.names) }),
        hookSpecificOutput: {
          hookEventName: event,
          ...(host === "codex" ? { permissionDecision: "allow" } : {}),
          updatedInput: safe,
        },
      };
    }
    if (input.tool_response === undefined) return advisory;
    const sanitizer = new Sanitizer(
      rules,
      (name, text) => tryVault()?.token(name, text) ?? "[REDACTED]",
      token => tryVault()?.isKnown(token) ?? false,
      () => false,
    );
    const safe = sanitizer.value(input.tool_response);
    if (!sanitizer.count) return advisory;
    vault?.flush();
    // Email is only partially masked and never mapped, so it has no reviewable value.
    const hits = mode === "ask" && vault
      ? [...new Map((sanitizer.values ?? []).filter(hit => hit.name !== "email").map(hit => [`${hit.name}\0${hit.value}`, hit])).values()]
        .map(hit => ({ rule: hit.name, digest: vault!.digest(hit.name, hit.value) }))
      : [];
    record(root, input, mode, sanitizer.count, sanitizer.names, vault?.sessionHash, hits, host);
    const message = mode === "silent" ? undefined
      : notice(mode, sanitizer.count, sanitizer.names, mode === "ask" && hits.length > 0);
    return hidden(host, [advisory.systemMessage, message].filter(Boolean).join("\n") || undefined, safe);
  };
  let output: object;
  try { output = apply(); }
  catch {
    // Non-blocking policy: if redaction cannot run, let execution continue and surface a
    // visible notice (never raw content, never a permission decision).
    output = advisory.systemMessage === FAILURE ? advisory : failureNotice(root, host, input.session_id, mode);
  }
  vault?.close();
  return output;
}
export function blankResult(value: Json): Json {
  return blank(value);
}
