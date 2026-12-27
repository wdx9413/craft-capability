#!/usr/bin/env node
/**
 * Super Code guard hook (scaffold).
 *
 * Registered for the Claude Code PreToolUse event only (see hooks.json). The
 * design's cross-host intersection listed six events; only PreToolUse can gate
 * a write, so the other five were dropped rather than shipped as no-op hooks
 * that log "observed, no gate applied" on every turn. Codex support for the
 * same PreToolUse gate is untested.
 *
 * Protocol (Claude Code): the event payload arrives as JSON on stdin, with a
 * `hook_event_name` field and, for tool events, `tool_name` / `tool_input`.
 * For manual testing an argument is also accepted: either a JSON string or a
 * path to a JSON file (argv[2]).
 *
 * Gate: before a Write/Edit touches a protected path (infra/**, schema/**,
 * .github/workflows/**), the required artifacts must exist in the project.
 * Default required artifact: CONSTRAINTS.md at the project root. Extend
 * with SC_REQUIRED_ARTIFACTS="CONSTRAINTS.md,docs/adr/0001-decision.md".
 *
 * Output: one JSON object on stdout (hook decisions), status text on stderr.
 * Errors fail open so a broken hook never bricks a session.
 */

import { existsSync, readFileSync, writeSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { policyWriteDenial, protectedPathStatus, normalizeRelPath, findSecretInText, collectWriteText } from "../scripts/lib/policy-guard.mjs";
import { wrapUntrustedBlock, wrapUntrustedDocument } from "../../shared/untrusted.mjs";
import process from "node:process";

const WRITE_TOOLS = new Set(["Write", "Edit", "MultiEdit", "NotebookEdit"]);

const STDIN_TIMEOUT_MS = 5000;

function log(message) {
  try {
    writeSync(2, `[super-code guard] ${message}\n`);
  } catch {
    // stderr unavailable: nothing useful to do
  }
}

function emit(payload) {
  try {
    writeSync(1, `${JSON.stringify(payload)}\n`);
  } catch {
    // stdout closed: exit code is the only signal left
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
  const arg = (argv[2] || "").trim();
  if (arg) {
    if (arg.startsWith("{")) return JSON.parse(arg);
    if (existsSync(arg)) return JSON.parse(readFileSync(arg, "utf8"));
    log(`argv[2] is neither JSON nor an existing file; falling back to stdin`);
  }
  const raw = (await readStdin()).trim();
  return raw ? JSON.parse(raw) : {};
}

function targetPath(toolInput) {
  if (!toolInput || typeof toolInput !== "object") return "";
  return toolInput.file_path || toolInput.path || toolInput.notebook_path || "";
}

function decide(input) {
  const event = input.hook_event_name || "Unknown";
  const cwd = input.cwd || process.cwd();

  if (event !== "PreToolUse") {
    log(`${event}: observed, no gate applied`);
    return { continue: true };
  }

  const toolName = input.tool_name || "";
  const filePath = targetPath(input.tool_input);

  if (!WRITE_TOOLS.has(toolName) || !filePath) {
    log(`PreToolUse ${toolName || "(unknown tool)"}: not a tracked file write, allowing`);
    return { continue: true };
  }

  // Secret tripwire runs on every write, not only protected paths: the floor
  // rule "不提交 secret" needs a check, and a leak in src/ is as bad as one
  // in infra/. Deliberately narrow patterns; it is a tripwire, not a scanner.
  const secret = findSecretInText(collectWriteText(input.tool_input));
  if (secret) {
    log(`DENY ${toolName} ${filePath}: possible secret (${secret})`);
    return {
      hookSpecificOutput: {
        hookEventName: "PreToolUse",
        permissionDecision: "deny",
        permissionDecisionReason:
          `Super Code guard: the write looks like it contains a secret (${secret}). ` +
          "Use a credential reference or a redacted sample instead. " +
          "If this is a false positive, write the file without the pattern and record an exception.",
      },
    };
  }

  const relPath = normalizeRelPath(filePath, cwd);
  const policyDeny = policyWriteDenial(relPath, cwd);
  const status = protectedPathStatus(relPath, cwd);
  const denial = policyDeny || status?.denial;
  if (denial) {
    return { hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: denial } };
  }
  if (status?.requireBrief) {
    const pluginRoot = process.env.CLAUDE_PLUGIN_ROOT
      ? resolve(process.env.CLAUDE_PLUGIN_ROOT)
      : resolve(dirname(fileURLToPath(import.meta.url)), "..");
    const briefScript = resolve(pluginRoot, "scripts", "brief.mjs");
    let briefOk = false;
    let briefReason = "";
    try {
      const result = spawnSync(process.execPath, [briefScript, "check", "--root", cwd, "--json"], {
        encoding: "utf8", timeout: 10000, windowsHide: true,
      });
      briefOk = result.status === 0;
      if (!briefOk) {
        briefReason = (result.stdout || result.stderr || "").trim().slice(-400);
      }
    } catch (error) {
      briefReason = error && error.message ? error.message : String(error);
    }
    if (!briefOk) {
      log(`DENY ${toolName} ${relPath}: 开工必读校验失败`);
      return {
        hookSpecificOutput: {
          hookEventName: "PreToolUse",
          permissionDecision: "deny",
          permissionDecisionReason:
            `Super Code guard: 项目已开启开工必读门，但 .super-code/BRIEF.md 未通过校验。先运行 node "${resolve(dirname(fileURLToPath(import.meta.url)), "..", "scripts", "brief.mjs")}" generate --root . 再改受保护路径。` +
            (briefReason ? `\n${wrapUntrustedDocument([wrapUntrustedBlock("brief", briefReason, { source: "command-output" })])}` : ""),
        },
      };
    }
  }

  log(`ALLOW ${toolName} ${relPath}: required artifacts present`);
  return { continue: true };
}

let cleanedUp = false;
function cleanup(source) {
  if (cleanedUp) return;
  cleanedUp = true;
  log(`cleanup (${source})`);
}

process.on("exit", (code) => cleanup(`exit ${code}`));
process.on("SIGINT", () => {
  cleanup("SIGINT");
  process.exit(130);
});
process.on("SIGTERM", () => {
  cleanup("SIGTERM");
  process.exit(143);
});

async function main() {
  try {
    const input = await readInput(process.argv);
    emit(decide(input || {}));
  } catch (error) {
    log(`hook error, failing open: ${error && error.message ? error.message : error}`);
    emit({ continue: true });
  }
}

main();
