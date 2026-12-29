#!/usr/bin/env node
/**
 * craft-slim-hook.mjs — Optional PreToolUse RTK-style command rewriter.
 *
 * Transparently wraps safe single read-only / noisy-output commands (and safe
 * `cd <safe-dir> && <single-readonly-cmd>` forms) with
 * `craft-slim.mjs --hint <kind> [--no-save] -- <cmd>` on Antigravity
 * (overwrite.CommandLine) and Claude Code / Codex (hookSpecificOutput.updatedInput,
 * preserving the host's original `command` / `cmd` / `CommandLine` field key).
 * Never touches pipes, redirects, subshells, extra chained commands, or write commands.
 * Codex requires permissionDecision: allow together with updatedInput.
 * Raw logs are opt-in inside the hook (`--no-save` unless `CRAFT_SLIM_SAVE_RAW=1`), and
 * sensitive commands always receive `--no-save`.
 */
import { EXTENDED_RULES, Sanitizer } from '../craft-datasec/rules.ts';
import { containsRedaction } from '../craft-datasec/structured.ts';
import { resolveActiveRules } from '../craft-datasec/custom-rules.ts';
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const UNSAFE_SHELL_RE = /[|><;`&\n\r]|\$\(/u;
const SAFE_CD_DIR_RE = /^[A-Za-z0-9._/@ -]+$/u;
const PATH_TRAVERSAL_RE = /(?:^|\/)\.\.(?:\/|$)/u;
const SENSITIVE_CMD_RE = /\b(?:secret|secrets|token|tokens|password|passwd|pwd|credential|credentials|apikey|api[_-]?key|private[_-]?key|dotenv|env)\b|(?:^|[\s/'"=])\.env(?:\b|\.)/iu;
const SAFE_DOCKER_INSPECT_FORMAT_RE = /(?:^|\s)(?:--format(?:=|\s+)|-f\s+)(?:'\{\{\.(?:Id|Name|Created|Image|Platform|RestartCount|State(?:\.[A-Za-z0-9]+)?)\}\}'|"\{\{\.(?:Id|Name|Created|Image|Platform|RestartCount|State(?:\.[A-Za-z0-9]+)?)\}\}"|\{\{\.(?:Id|Name|Created|Image|Platform|RestartCount|State(?:\.[A-Za-z0-9]+)?)\}\})(?:\s|$)/u;
const JQ_BOOL_LONG_FLAGS = new Set([
  "--raw-output",
  "--compact-output",
  "--sort-keys",
  "--monochrome-output",
  "--color-output",
  "--ascii-output",
  "--slurp",
  "--exit-status",
  "--raw-input",
  "--tab",
  "--join-output",
]);

function tokenizeShellArgs(input) {
  const tokens = [];
  let i = 0;
  const len = input.length;
  while (i < len) {
    while (i < len && /\s/u.test(input[i])) i += 1;
    if (i >= len) break;
    const ch = input[i];
    if (ch === "'" || ch === '"') {
      const quote = ch;
      i += 1;
      let val = "";
      let closed = false;
      while (i < len) {
        if (input[i] === quote) {
          closed = true;
          i += 1;
          break;
        }
        if (quote === '"' && (input[i] === "$" || input[i] === "`" || input[i] === "\\")) {
          return null;
        }
        val += input[i];
        i += 1;
      }
      if (!closed) return null;
      tokens.push({ value: val, quoted: true });
    } else {
      let val = "";
      while (i < len && !/\s/u.test(input[i])) {
        if (input[i] === "'" || input[i] === '"' || input[i] === "$" || input[i] === "`" || input[i] === "\\") {
          return null;
        }
        val += input[i];
        i += 1;
      }
      tokens.push({ value: val, quoted: false });
    }
  }
  return tokens;
}

function isSafeJqCommand(cmd) {
  const tokens = tokenizeShellArgs(cmd.slice(2).trim());
  if (!tokens) return false;
  const positionals = [];
  let parsingFlags = true;
  for (let i = 0; i < tokens.length; i += 1) {
    const tok = tokens[i];
    if (parsingFlags && !tok.quoted && tok.value === "--") {
      parsingFlags = false;
      continue;
    }
    if (parsingFlags && !tok.quoted && tok.value.startsWith("-")) {
      if (tok.value === "--indent") {
        const next = tokens[i + 1];
        if (!next || !/^\d+$/u.test(next.value)) return false;
        i += 1;
        continue;
      }
      if (JQ_BOOL_LONG_FLAGS.has(tok.value) || /^-[rcSMCaseRj]+$/u.test(tok.value)) {
        continue;
      }
      return false;
    }
    parsingFlags = false;
    positionals.push(tok.value);
  }
  if (positionals.length < 2) return false;
  const files = positionals.slice(1);
  return files.every((f) => f.length > 0 && f !== "-" && !f.startsWith("-"));
}

function splitLeadingCd(cmd) {
  if (/^cd\s+/u.test(cmd) && cmd.includes("&&")) {
    const m = /^cd\s+('([^']+)'|"([^"]+)"|(\S+))\s*&&\s*(.+)$/u.exec(cmd);
    if (!m) return null;
    const rawDirToken = m[1];
    const unquotedDir = m[2] ?? m[3] ?? m[4] ?? "";
    const innerCommand = m[5].trim();
    if (
      !unquotedDir
      || unquotedDir.startsWith("-")
      || unquotedDir.includes("\\")
      || PATH_TRAVERSAL_RE.test(unquotedDir)
      || !SAFE_CD_DIR_RE.test(unquotedDir)
      || !innerCommand
      || UNSAFE_SHELL_RE.test(innerCommand)
    ) {
      return null;
    }
    return { cdPrefix: `cd ${rawDirToken}`, innerCommand };
  }
  if (UNSAFE_SHELL_RE.test(cmd)) return null;
  return { cdPrefix: null, innerCommand: cmd };
}

function detectSingleCommandHint(cmd) {
  if (/^git\s+(?:diff|show)\b/u.test(cmd)) return "diff";
  if (/^git\s+status\b/u.test(cmd)) return "status";
  if (/^git\s+log\b/u.test(cmd)) return "log";
  if (/^(?:rg|grep|ag)\b/u.test(cmd)) return "grep";
  if (/^(?:ls|tree)\b/u.test(cmd)) return "list";
  if (/^find\b/u.test(cmd)) {
    if (/(?:^|\s)(?:-exec|-execdir|-ok|-okdir|-delete)\b/u.test(cmd)) return null;
    return "list";
  }
  if (/^(?:pytest|eslint|tsc)\b/u.test(cmd)) return "log";
  if (/^node\s+.*--test\b/u.test(cmd)) return "log";
  if (/^python3?\s+-m\s+pytest\b/u.test(cmd)) return "log";
  if (/^(?:npm|pnpm|yarn|go|cargo|mvn|gradle|npx|vitest|jest)\s+.*\b(?:test|lint|check|build|typecheck|vet|verify|compile|clippy)\b/u.test(cmd)) return "log";

  const kubectlMatch = /^kubectl\s+(?:(?:(?:-n|--namespace|--context)(?:\s+\S+|=\S+))\s+)*(get|describe|logs)\b/u.exec(cmd);
  if (kubectlMatch) {
    if (/(?:^|\s)(?:-f|--follow|-w|--watch|--watch-only|--edit|--raw|--force)(?:=|\s|$)/u.test(cmd)) {
      return null;
    }
    return /(?:^|\s)(?:-o|--output)(?:=|\s+)json\b/u.test(cmd) ? "auto" : "log";
  }

  const dockerMatch = /^docker\s+(ps|logs|inspect)\b/u.exec(cmd);
  if (dockerMatch) {
    if (dockerMatch[1] === "logs" && /(?:^|\s)(?:-f|--follow)(?:=|\s|$)/u.test(cmd)) {
      return null;
    }
    return dockerMatch[1] === "inspect" ? "auto" : "log";
  }

  const ghMatch = /^gh\s+(pr|issue|run)\s+(list|view|diff)\b/u.exec(cmd);
  if (ghMatch) {
    if (/(?:^|\s)(?:-w|--web|--watch)(?:=|\s|$)/u.test(cmd)) {
      return null;
    }
    if (ghMatch[2] === "diff") return "diff";
    return /(?:^|\s)--json\b/u.test(cmd) ? "auto" : "log";
  }

  if (/^jq\s+/u.test(cmd)) {
    return isSafeJqCommand(cmd) ? "auto" : null;
  }

  return null;
}

export function isSensitiveCommand(command) {
  const cmd = String(command || "").trim();
  if (!cmd) return false;
  if (SENSITIVE_CMD_RE.test(cmd.replaceAll("_", "-")) || /^(?:kubectl|docker)\b.*\blogs\b/u.test(cmd) || /[$%]/u.test(cmd)) return true;
  if (/^kubectl\b.*\b(?:get|describe)\s+(?:secrets?|cm|configmaps?)\b/iu.test(cmd)) return true;
  if (/^docker\s+inspect\b/iu.test(cmd)) {
    return !SAFE_DOCKER_INSPECT_FORMAT_RE.test(cmd);
  }
  return false;
}

export function analyzeSlimCommand(command) {
  const cmd = String(command || "").trim();
  if (!cmd || cmd.length > 500 || /\bcraft-slim(?:\.mjs)?\b/u.test(cmd)) {
    return null;
  }
  const split = splitLeadingCd(cmd);
  if (!split) return null;
  const hint = detectSingleCommandHint(split.innerCommand);
  if (!hint) return null;
  return {
    cdPrefix: split.cdPrefix,
    innerCommand: split.innerCommand,
    hint,
    noSave: isSensitiveCommand(split.innerCommand) || Boolean(split.cdPrefix && isSensitiveCommand(split.cdPrefix)),
  };
}

export function detectCommandHint(command) {
  return analyzeSlimCommand(command)?.hint ?? null;
}

function resolveSlimBin(options = {}) {
  if (options.slimBin) return options.slimBin;
  const here = options.baseDir || path.dirname(fileURLToPath(import.meta.url));
  const sibling = path.join(here, "craft-slim.mjs");
  return fs.existsSync(sibling) ? sibling : path.join(here, "slim.mjs");
}

export function decideSlimHook(payload, options = {}) {
  const env = options.env || process.env;
  if (String(env.CRAFT_SLIM || "").trim().toLowerCase() === "off") return {};

  // Only act on an untouched command when the host supplies prior hook decisions.
  if (payload?.decision || payload?.overwrite || payload?.hookSpecificOutput?.permissionDecision ||
    payload?.hookSpecificOutput?.updatedInput || payload?.updatedInput) return {};
  if (env.CRAFT_DATASEC_BLOCK_SHELL === '1' ||
    (env.CRAFT_SHELL_REWRITER !== undefined && env.CRAFT_SHELL_REWRITER !== 'craft-slim')) return {};
  const event = payload?.hook_event_name ?? payload?.hookEventName;
  const tool = payload?.toolCall?.name ?? payload?.tool_name;
  if (event && event !== "PreToolUse") return {};
  if (tool && !/^(?:Bash|exec_command|shell|shell_command|run_command)$/u.test(tool)) return {};
  const isAntigravity = options.host === "antigravity" || Boolean(payload?.toolCall);
  const toolInput = payload?.tool_input && typeof payload.tool_input === "object" && !Array.isArray(payload.tool_input)
    ? payload.tool_input
    : null;
  const agCommand = payload?.toolCall?.args?.CommandLine;
  let cmdField = null;
  let command;
  if (isAntigravity && typeof agCommand === "string") {
    command = agCommand;
  } else if (toolInput) {
    cmdField = ["command", "cmd", "CommandLine"].find((key) => typeof toolInput[key] === "string") || null;
    command = cmdField ? toolInput[cmdField] : undefined;
  }

  if (typeof command !== 'string') return {};
  const repoRoot = isAntigravity
    ? (Array.isArray(payload?.workspacePaths) ? payload.workspacePaths[0] : undefined)
    : (typeof payload?.cwd === 'string' ? payload.cwd : undefined);
  // Defer to craft-datasec whenever ANY active datasec rule (builtin, env-enabled, custom) or extended rule matches,
  // preventing PreToolUse overwrite races from restoring unredacted arguments.
  let scanCount = 0;
  try {
    const activeDatasecRules = resolveActiveRules(repoRoot, env);
    const combinedRules = [...activeDatasecRules, ...EXTENDED_RULES];
    const scan = new Sanitizer(combinedRules, () => '');
    // updatedInput also echoes the original timeout, description and other sibling fields.
    const args = isAntigravity ? payload.toolCall.args : toolInput;
    if (containsRedaction(JSON.stringify(args))) return {};
    scan.value(args);
    scanCount = scan.count;
  } catch {
    return {};
  }
  if (scanCount) return {};
  const analysis = analyzeSlimCommand(command);
  if (!analysis) return {};

  const slimBin = resolveSlimBin(options);
  // Sensitive commands always use --no-save; other wrapped commands stay save-free unless opted in.
  const saveRawOptIn = String(env.CRAFT_SLIM_SAVE_RAW ?? "").trim() === "1";
  const noSaveFlag = analysis.noSave || !saveRawOptIn ? " --no-save" : "";
  const pct = payload.context_usage_pct;
  const pressure = Number.isFinite(pct) && pct >= 70 ? ' --context-pressure' : '';
  const slimCmd = `node "${slimBin}" --hint ${analysis.hint}${noSaveFlag}${pressure} -- ${analysis.innerCommand}`;
  const wrapped = analysis.cdPrefix ? `${analysis.cdPrefix} && ${slimCmd}` : slimCmd;

  if (isAntigravity) {
    return {
      overwrite: {
        CommandLine: wrapped,
      },
    };
  }
  return {
    hookSpecificOutput: {
      hookEventName: "PreToolUse",
      ...(options.host === "codex" ? { permissionDecision: "allow" } : {}),
      updatedInput: {
        ...toolInput,
        [cmdField]: wrapped,
      },
    },
  };
}

export function processRawSlimHook(raw, options = {}) {
  try {
    const payload = JSON.parse(raw.trim() || "{}");
    return decideSlimHook(payload, options);
  } catch {
    return {};
  }
}

/** @param {{host?: string, stdin?: NodeJS.ReadStream, stdout?: NodeJS.WriteStream}} [options] */
export async function runSlimHookCli({ host, stdin = process.stdin, stdout = process.stdout } = {}) {
  if (stdin.isTTY) {
    stdout.write("{}\n");
    return;
  }
  let raw = "";
  for await (const chunk of stdin) raw += chunk;
  stdout.write(`${JSON.stringify(processRawSlimHook(raw, { host }))}\n`);
}

const invokedDirectly =
  Boolean(process.argv[1])
  && fs.existsSync(process.argv[1])
  && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)
  && (path.basename(process.argv[1]) === "craft-slim-hook.mjs" || path.basename(process.argv[1]) === "hook.mjs");
if (invokedDirectly) {
  const hostIdx = process.argv.indexOf("--host");
  const host = hostIdx >= 0 ? process.argv[hostIdx + 1] : undefined;
  await runSlimHookCli({ host });
}
