import { preflight } from './script-preflight.ts';
import { lstatSync, realpathSync, mkdirSync, writeFileSync } from 'node:fs';
import { extname, join, relative, resolve, isAbsolute } from 'node:path';
import { DEFAULT_RULES, Sanitizer, TOKEN_PREFIX, type Json, type Rule } from "./rules.ts";
import { readApprovals, TokenVault } from "./vault.ts";

export type Host = "claude" | "codex";
export type Event = 'PostToolUseFailure' | 'PreToolUse' | 'PostToolUse' | 'UserPromptSubmit' | 'SessionEnd';
/** How the host treats a redaction hit. */
export type Mode = "silent" | "notify" | "ask";
export const MODES: readonly Mode[] = ["silent", "notify", "ask"];
export interface HookInput { content?: Json; attachments?: unknown; images?: unknown; files?: unknown; error?: string; cwd?: string; session_id?: string; hook_event_name?: string; tool_name?: string; tool_input?: Json; tool_response?: Json; prompt?: string }
export const FAILURE = "craft-datasec：本地脱敏失败，内容已隐藏。请检查本地规则和私有映射目录。";
const BINARY = /\.(?:xls[xmb]?|xlt[xm]|pdf|png|jpe?g|gif|webp|bmp|svg|ico|zip|gz|tar|7z|docx?|pptx?|mp[34]|wav)$/i;
const EDIT = /^(?:Edit|Write|MultiEdit|NotebookEdit)$/;
const READONLY = /^(?:Read|Grep|Glob|LS|NotebookRead|WebFetch|WebSearch|TodoWrite)$/;
const TOKEN_MARK = `[${TOKEN_PREFIX}`;

/** User-facing summary of a tool-result hit. Carries counts and rule names, never values.
 * `reviewable` is true only when the hit was mapped in ask mode, i.e. `craft datasec review`
 * can offer a per-value decision. Email is never mapped, so it cannot be reviewed. */
export function notice(mode: Mode, count: number, names: Iterable<string>, reviewable = mode === "ask"): string {
  const categories = [...new Set(names)].join("、") || "敏感内容";
  if (mode !== "ask") return `craft-datasec：已拦截并脱敏 ${count} 处（${categories}，模式=notify）。`;
  return reviewable
    ? `craft-datasec：检测到 ${count} 处敏感信息（${categories}），已按脱敏结果继续；可通过 craft datasec review 核对映射，例外仅限已授权的本地编辑。`
    : `craft-datasec：检测到 ${count} 处敏感信息（${categories}），已按脱敏结果继续。`;
}
/** PreToolUse has no result to review: the host's permission prompt is the decision. */
function argumentNotice(mode: Mode, count: number, names: Iterable<string>): string {
  const categories = [...new Set(names)].join("、") || "敏感内容";
  return mode === "ask"
    ? `craft-datasec：工具参数包含 ${count} 处敏感信息（${categories}），是否继续由你决定。`
    : `craft-datasec：工具参数包含 ${count} 处敏感信息（${categories}，模式=notify）。`;
}
export function blockedShell(env: NodeJS.ProcessEnv, name: string) {
  return env.CRAFT_DATASEC_BLOCK_SHELL === '1' &&
    /^(?:Bash|PowerShell|shell|shell_command|exec|exec_command|run_command|write_stdin|send_command_input)$/iu.test(name);
}

export function opaqueAttachments(payload: HookInput) {
  // Inspect the JSON envelope only. Opaque bytes must never enter the vault.
  let remaining = 4096;
  function inspect(value: unknown, depth: number): boolean {
    if (--remaining < 0 || depth > 24) return true;
    if (typeof value === 'string') return /\bdata:(?:(?:image|audio|video)\/|application\/(?:pdf|octet-stream)|[^,\s]{0,128};base64,)/iu.test(value);
    if (!value || typeof value !== 'object') return false;
    const envelope = value as Record<string, unknown>;
    if (typeof envelope.type === 'string' && /^(?:(?:input|output)_)?(?:image|audio|video|document|file|image_url|base64)$/iu.test(envelope.type) &&
        ['data', 'source', 'url', 'file_id', 'file_url', 'image_url', 'bytes'].some(key => key in envelope)) return true;
    const mime = envelope.mimeType ?? envelope.mime_type;
    if (typeof mime === 'string' && /^(?:(?:audio|video|image)\/|application\/(?:pdf|octet-stream))/iu.test(mime)
      && ['bytes', 'data', 'blob', 'base64'].some((key) => key in envelope)) return true;
    if ('blob' in envelope && ('mimeType' in envelope || 'uri' in envelope)) return true;
    for (const key of Object.keys(envelope)) {
      const child = envelope[key];
      if (/^(?:attachments?|image_url|input_audio|file_data|fileData|inlineData|inline_data)$/iu.test(key) ||
          (depth === 0 && ['images', 'files'].includes(key))) {
        if (child != null && (!Array.isArray(child) || child.length)) return true;
      }
      if (inspect(child, depth + 1)) return true;
    }
    return false;
  }
  return payload.tool_name === 'view_image' || inspect(payload, 0);
}

// Failed shell results cannot reliably be withdrawn from Claude's next request.
function riskyShell(name: string, input: Json) {
  if (!/^(Bash|PowerShell)$/iu.test(name)) return false;
  const value = input as { command?: unknown };
  const command = typeof value.command === 'string' ? value.command : JSON.stringify(input);
  return /(?:^|[|;&\n])\s*(?:env|set|export)(?:\s+-p)?\s*(?:$|[|;&\n>])/iu.test(command) ||
    /(?:^|[^\w])(?:printenv|Get-ChildItem\s+Env:|process\.env|os\.environ|\.env(?:\.[\w-]+)?|\.npmrc|\.netrc|id_rsa|id_ed25519|credentials|auth\.json|secrets?\.ya?ml)(?![\w-])/iu.test(command);
}

function denied(reason: string): object {
  return { hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: reason } };
}
/** Ask pauses for the user. Codex has no ask decision, so it stays a deny with the reason. */
function askOrDeny(host: Host, reason: string): object {
  if (host === "claude") return { hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "ask", permissionDecisionReason: reason } };
  return denied(reason);
}
/** Replace the model-visible result. `reason` is optional: silent mode redacts without a
 * user-facing notice, and omitting systemMessage keeps it quiet. The Codex `reason` field is
 * the replacement payload itself, so it is always present there. */
export function hidden(host: Host, reason: string | undefined, replacement: Json): object {
  if (host === "claude") return { ...(reason === undefined ? {} : { systemMessage: reason }), hookSpecificOutput: { hookEventName: "PostToolUse", updatedToolOutput: replacement } };
  // A blocking PostToolUse also withholds the raw result from a running code-mode script.
  // The sanitized result is the feedback, not an asynchronous review request.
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
/** Append a content-free hit summary. Ask mode also records the HMAC digest of each value so
 * that `craft datasec review` can offer a per-value "放行原文" decision; the value itself is
 * never in the log. Never throws; diagnostics must not block redaction. */
function record(root: string, input: HookInput, mode: Mode, count: number, names: Iterable<string>,
  sessionHash?: string, hits: readonly { rule: string; digest: string }[] = [], host?: Host): void {
  if (mode === "silent") return;
  try {
    mkdirSync(root, { recursive: true, mode: 0o700 });
    const entry: Record<string, unknown> = { at: new Date().toISOString(), mode, host,
      event: input.hook_event_name, session: input.session_id !== undefined, count, rules: [...new Set(names)] };
    if (mode === "ask" && sessionHash !== undefined && hits.length) {
      entry.session_hash = sessionHash;
      entry.hits = hits;
    }
    writeFileSync(join(root, "notify-log.jsonl"), JSON.stringify(entry) + "\n", { flag: "a", mode: 0o600 });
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
  if (event === 'PostToolUseFailure') {
    // Claude allows stopping but has no replacement field for failed tool results.
    if (typeof input.error === 'string' && !opaqueAttachments(input)) {
      const scan = new Sanitizer(rules, () => '');
      scan.value(input as Json);
      if (!scan.count) return {};
    }
    return { continue: false, stopReason: 'craft-datasec：工具错误可能包含敏感内容，请在本地检查。' };
  }
  if (event === 'UserPromptSubmit') {
    const block = { decision: 'block', reason: FAILURE };
    try {
      const scan = new Sanitizer(rules, () => '');
      if (typeof input.prompt !== 'string' || (input.hook_event_name && input.hook_event_name !== event)) return block;
      if (opaqueAttachments(input)) return { decision: 'block', reason: 'craft-datasec：请先在本地检查附件并移除未验证内容。' };
      scan.text(input.prompt);
      if (input.content !== undefined) scan.value(input.content);
      return scan.count ? { decision: 'block', reason: 'craft-datasec：请先在本地脱敏后再提交。' } : {};
    } catch { return block; }
  }
  if (event === "SessionEnd") {
    if (input.session_id) TokenVault.removeSession(root, input.session_id, host);
    return {};
  }
  let vault: TokenVault | undefined;
  const getVault = () => vault ??= new TokenVault(root, input.session_id ?? "", host);
  const apply = (): object => {
    if (input.hook_event_name !== event) throw new Error("Mismatched hook event");
    if (event === "PreToolUse") {
      const args = input.tool_input ?? {};
      const name = input.tool_name ?? "";
      if (opaqueAttachments(input)) return denied(FAILURE);
      if (host === 'claude' && riskyShell(name, args)) return denied('craft-datasec：命令可能输出凭据，请在本地检查。');
      if (blockedShell(env, name)) return denied('craft-datasec：当前会话已禁用命令工具，请在本地检查输出。');
      // Approvals are session-scoped and only exist in the interactive modes; silent mode
      // stays a strict deny and never creates a vault. The lookup is read-only so a
      // PreToolUse that is allowed through leaves no state behind.
      const detector = new Sanitizer(rules, () => '[REDACTED]', undefined,
        mode === 'silent' ? undefined : scopedApproval(input, root, host, env));
      detector.value(args);
      if (detector.count) {
        // silent keeps the hard deny; notify/ask hand the decision to the user.
        if (mode === "silent") return denied("craft-datasec：工具参数包含敏感信息，请先脱敏后再调用。");
        record(root, input, mode, detector.count, detector.names, undefined, [], host);
        return askOrDeny(host, argumentNotice(mode, detector.count, detector.names));
      }
      if (name === "Read" && typeof args === "object" && args !== null && !Array.isArray(args) && typeof args.file_path === "string" && BINARY.test(extname(args.file_path))) {
        return denied("craft-datasec：此文件不是受支持的纯文本，请先在本地导出纯文本并脱敏。");
      }
      const containsToken = JSON.stringify(args).includes(TOKEN_MARK);
      if (host === 'claude' && !containsToken) {
        const status = preflight(name, args, input.cwd, rules);
        if (status === 'sensitive') return denied('craft-datasec：本地脚本含敏感内容，已阻止执行。请先在本地脱敏。');
        if (status === 'unknown') return askOrDeny(host, 'craft-datasec：无法安全预检本地脚本，失败输出可能暴露敏感内容。请先在本地检查。');
      }
      if (!containsToken) return {};
      // A literal prefix in documentation or source is not a placeholder. Read-only tools
      // must not be blocked just because the text looks like one.
      if (!EDIT.test(name)) {
        if (READONLY.test(name)) return {};
        return denied("craft-datasec：占位符只允许在本地文件编辑工具中还原，不能自动用于命令或远程调用。");
      }
      if (!localEdit(input.cwd, args)) return denied('craft-datasec：无法验证本地编辑目标。');
      // Restored values are returned without an explicit allow: the host still runs its own
      // permission flow instead of treating the hook as the approval.
      return { hookSpecificOutput: { hookEventName: event, updatedInput: restore(args, getVault()) } };
    }
    if (opaqueAttachments(input)) return { ...hidden(host, FAILURE, null), continue: false, stopReason: FAILURE };
    if (input.tool_response === undefined) throw new Error("Missing tool result");
    const sanitizer = new Sanitizer(rules, (name, text) => getVault().token(name, text),
      token => getVault().isKnown(token), () => false);
    const safe = sanitizer.value(input.tool_response);
    if (!sanitizer.count) return {};
    vault?.flush();
    // Email is only partially masked and never mapped, so it has no reviewable value.
    const hits = mode === "ask"
      ? [...new Map((sanitizer.values ?? []).filter(hit => hit.name !== "email").map(hit => [`${hit.name}\0${hit.value}`, hit])).values()]
        .map(hit => ({ rule: hit.name, digest: getVault().digest(hit.name, hit.value) }))
      : [];
    record(root, input, mode, sanitizer.count, sanitizer.names, vault?.sessionHash, hits, host);
    // Every mode delivers the redacted result: PostToolUse has no pause-for-answer contract.
    // Silent stays quiet (no systemMessage); notify/ask tell the user. Ask additionally logged a
    // per-value digest above so `craft datasec review` can let the user approve the raw value.
    // A hit that is not mapped (email) has nothing to review, so the notice must not point at it.
    return hidden(host, mode === "silent" ? undefined
      : notice(mode, sanitizer.count, sanitizer.names, mode === "ask" && hits.length > 0), safe);
  };
  let output: object;
  try { output = apply(); }
  catch {
    if (event === "PostToolUse") {
      // Preserve tool schema keys when possible. Never include exception text or the event payload.
      const replacement = input.tool_response ?? null;
      output = { ...hidden(host, FAILURE, blankResult(replacement)), continue: false, stopReason: FAILURE };
    } else {
      output = denied(FAILURE);
    }
  }
  vault?.close();
  return output;
}
export function blankResult(value: Json): Json {
  return blank(value);
}
