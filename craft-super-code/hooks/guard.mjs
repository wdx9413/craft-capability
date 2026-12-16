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
 * Default required artifact: CONSTRAINTS.md at the project root. Override
 * with SC_REQUIRED_ARTIFACTS="CONSTRAINTS.md,docs/adr/0001-decision.md".
 *
 * Output: one JSON object on stdout (hook decisions), status text on stderr.
 * Errors fail open so a broken hook never bricks a session.
 */

import { existsSync, readFileSync, writeSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { dirname, isAbsolute, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import process from "node:process";

const WRITE_TOOLS = new Set(["Write", "Edit", "MultiEdit", "NotebookEdit"]);

// Fallback when a project has no .super-code/policy.json. The policy file is
// authoritative: policy.protectedPaths overrides this list, because a
// per-project policy that the hook ignores is worse than no policy at all.
const DEFAULT_PROTECTED_PATTERNS = [
  /^infra\//,
  /^schema\//,
  /^migrations\//,
  /^\.github\/workflows\//,
];

// High-signal secret shapes only. This is a tripwire, not a secrets scanner:
// false negatives are expected, false positives waste the user's time. The
// strong patterns are the same set promote-learnings.mjs uses.
const SECRET_PATTERNS = [
  { name: "private key block", re: /-----BEGIN [A-Z ]*PRIVATE KEY-----/ },
  { name: "AWS access key", re: /\bAKIA[0-9A-Z]{16}\b/ },
  { name: "GitHub token", re: /\bgh[pousr]_[A-Za-z0-9]{20,}\b/ },
  { name: "Slack token", re: /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/ },
  { name: "API key (sk-)", re: /\bsk-[A-Za-z0-9_-]{16,}\b/ },
  { name: "Google API key", re: /\bAIza[0-9A-Za-z_-]{35}\b/ },
  { name: "JWT", re: /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/ },
];

const DEFAULT_REQUIRED_ARTIFACTS = ["CONSTRAINTS.md"];
// 开工必读硬门：默认关闭，避免对未接入的项目误伤。项目侧用
// SC_REQUIRE_BRIEF=true 或 policy.gates.requireBrief=true 开启；开启后，
// 写入受保护路径前 .super-code/BRIEF.md 必须存在且通过 brief.mjs check。
const BRIEF_PATH = ".super-code/BRIEF.md";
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

function toProjectRelative(filePath, cwd) {
  const absolute = isAbsolute(filePath) ? filePath : resolve(cwd, filePath);
  return relative(cwd, absolute).split(sep).join("/");
}

function readPolicy(cwd) {
  const policyPath = resolve(cwd, ".super-code", "policy.json");
  if (!existsSync(policyPath)) return null;
  try {
    const parsed = JSON.parse(readFileSync(policyPath, "utf8"));
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    return parsed;
  } catch (error) {
    log(`policy.json is unreadable, falling back to defaults: ${error.message}`);
    return null;
  }
}

/** Convert a glob-ish policy path ("schema/**") to a regex. */
function globToRegExp(glob) {
  const escaped = String(glob)
    .replace(/[.+^${}()|[\]\\]/g, "\\$&")
    .replace(/\*\*/g, "\u0000")
    .replace(/\*/g, "[^/]*")
    .replace(/\u0000/g, ".*");
  return new RegExp(`^${escaped}$`);
}

function protectedPatterns(cwd) {
  const policy = readPolicy(cwd);
  const globs = policy && Array.isArray(policy.protectedPaths) ? policy.protectedPaths : [];
  if (globs.length === 0) return DEFAULT_PROTECTED_PATTERNS;
  return globs.map(globToRegExp);
}

function isProtected(relPath, cwd) {
  const normalized = relPath.toLowerCase();
  return protectedPatterns(cwd).some((pattern) => pattern.test(normalized));
}

function requiredArtifacts(cwd) {
  const override = (process.env.SC_REQUIRED_ARTIFACTS || "").trim();
  if (override) {
    return override
      .split(",")
      .map((item) => item.trim())
      .filter(Boolean);
  }
  const policy = readPolicy(cwd);
  if (policy && Array.isArray(policy.requiredArtifacts) && policy.requiredArtifacts.length > 0) {
    return policy.requiredArtifacts;
  }
  return DEFAULT_REQUIRED_ARTIFACTS;
}

function missingArtifacts(cwd) {
  return requiredArtifacts(cwd).filter((artifact) => !existsSync(resolve(cwd, artifact)));
}

function targetPath(toolInput) {
  if (!toolInput || typeof toolInput !== "object") return "";
  return toolInput.file_path || toolInput.path || toolInput.notebook_path || "";
}

/** The text a write would put on disk, for the secret tripwire. */
function writtenContent(toolInput) {
  if (!toolInput || typeof toolInput !== "object") return "";
  const parts = [toolInput.content, toolInput.new_string, toolInput.new_str, toolInput.text, toolInput.new_source];
  // MultiEdit: edits[].new_string / old_string；NotebookEdit: cells[].new_source。
  if (Array.isArray(toolInput.edits)) {
    for (const edit of toolInput.edits) {
      if (!edit || typeof edit !== "object") continue;
      parts.push(edit.new_string, edit.old_string, edit.new_source);
    }
  }
  if (Array.isArray(toolInput.cells)) {
    for (const cell of toolInput.cells) {
      if (!cell || typeof cell !== "object") continue;
      parts.push(cell.new_source, cell.source);
    }
  }
  return parts.filter((value) => typeof value === "string").join("\n");
}

function findSecret(text) {
  for (const pattern of SECRET_PATTERNS) {
    if (pattern.re.test(text)) return pattern.name;
  }
  return null;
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
  const secret = findSecret(writtenContent(input.tool_input));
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

  const relPath = toProjectRelative(filePath, cwd);
  if (!isProtected(relPath, cwd)) {
    log(`PreToolUse ${toolName}: ${relPath} is outside protected paths, allowing`);
    return { continue: true };
  }

  const missing = missingArtifacts(cwd);
  if (missing.length > 0) {
    const reason = `protected path "${relPath}" requires ${missing.join(", ")}`;
    log(`DENY ${toolName} ${relPath}: missing ${missing.join(", ")}`);
    return {
      hookSpecificOutput: {
        hookEventName: "PreToolUse",
        permissionDecision: "deny",
        permissionDecisionReason: `Super Code guard: write to ${reason}. Create the artifact(s) before changing protected paths.`,
      },
    };
  }

  // 开工必读硬门（可选）：项目侧开启后，受保护路径写入前执行 brief.mjs check。
  // use spawnSync from node:child_process（顶部 import）。
  const policy = readPolicy(cwd);
  const requireBrief =
    String(process.env.SC_REQUIRE_BRIEF ?? "").trim().toLowerCase() === "true" ||
    Boolean(policy && policy.gates && policy.gates.requireBrief);
  if (requireBrief) {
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
            (briefReason ? `\n${briefReason}` : ""),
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
