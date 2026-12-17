#!/usr/bin/env node
/**
 * craft-slim-hook.mjs — Optional PreToolUse RTK-style command rewriter.
 *
 * Transparently wraps safe single read-only / noisy-output commands with
 * `craft-slim.mjs --hint <kind> -- <cmd>` on Antigravity (overwrite.CommandLine)
 * and Claude Code (hookSpecificOutput.updatedInput.command).
 * Never touches pipes, redirects, subshells, chained commands, or write commands.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const UNSAFE_SHELL_RE = /[|><;`\n\r]|\$\(|&&|\|\|/u;

export function detectCommandHint(command) {
  const cmd = String(command || "").trim();
  if (!cmd || cmd.length > 500 || UNSAFE_SHELL_RE.test(cmd) || /\bcraft-slim(?:\.mjs)?\b/u.test(cmd)) {
    return null;
  }
  if (/^git\s+(?:diff|show)\b/u.test(cmd)) return "diff";
  if (/^git\s+status\b/u.test(cmd)) return "status";
  if (/^git\s+log\b/u.test(cmd)) return "log";
  if (/^(?:rg|grep|ag)\b/u.test(cmd)) return "grep";
  if (/^(?:find|ls|tree)\b/u.test(cmd)) return "list";
  if (/^(?:pytest|eslint|tsc)\b/u.test(cmd)) return "log";
  if (/^(?:npm|pnpm|yarn|go|cargo|mvn|gradle|npx|vitest|jest)\s+.*\b(?:test|lint|check|build|typecheck)\b/u.test(cmd)) return "log";
  return null;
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

  const isAntigravity = options.host === "antigravity" || Boolean(payload?.toolCall);
  const cmdField = payload?.tool_input && typeof payload.tool_input.cmd === "string" ? "cmd" : "command";
  const command = isAntigravity
    ? payload?.toolCall?.args?.CommandLine
    : payload?.tool_input?.[cmdField];

  const hint = detectCommandHint(command);
  if (!hint) return {};

  const slimBin = resolveSlimBin(options);
  const wrapped = `node "${slimBin}" --hint ${hint} -- ${String(command).trim()}`;

  if (isAntigravity) {
    return {
      decision: "allow",
      overwrite: {
        CommandLine: wrapped,
      },
    };
  }
  return {
    hookSpecificOutput: {
      hookEventName: "PreToolUse",
      permissionDecision: "allow",
      updatedInput: {
        ...payload.tool_input,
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
