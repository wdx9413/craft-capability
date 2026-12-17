#!/usr/bin/env node
/**
 * write-guard.mjs — Tri-host PreToolUse hard gate for file edits.
 *
 * Enforces two deterministic engineering redlines before any write/edit tool runs:
 *   1) Never hand-edit lockfiles, vendor directories, or build outputs
 *      (bypassable via SC_ALLOW_GENERATED=1 when explicitly authorized).
 *   2) Enforce Plan Gate: if `.craft/tmp/task-gate.json` exists with
 *      `gate === "plan"` and `approved === false`, deny code edits until
 *      the plan is approved (`craft-classify --gate plan --approve-plan` or auto mode).
 *
 * Escape hatch: `SC_WRITE_GUARD=off`. Always fails open on unexpected errors.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { recordTrace } from "craft-common-base/trace";

const WRITE_TOOLS = new Set(["write", "edit", "multiedit", "notebookedit", "write_file", "edit_file", "apply_patch"]);

const GENERATED_PATTERNS = [
  /(?:^|\/)(?:pnpm-lock\.yaml|package-lock\.json|yarn\.lock|cargo\.lock|poetry\.lock|go\.sum|composer\.lock|gemfile\.lock)$/iu,
  /(?:^|\/)(?:vendor|dist|build|node_modules)\//u,
];

function extractTargetPath(toolInput) {
  if (!toolInput || typeof toolInput !== "object") return "";
  for (const key of ["Path", "path", "file_path", "filePath", "target_file"]) {
    if (typeof toolInput[key] === "string" && toolInput[key].trim()) return toolInput[key].trim();
  }
  const patchText = typeof toolInput.input === "string" ? toolInput.input : (typeof toolInput.patch === "string" ? toolInput.patch : "");
  const patchMatch = /^\*\*\*\s+(?:Update|Add|Delete)\s+File:\s*(.+)$/mu.exec(patchText);
  return patchMatch ? patchMatch[1].trim() : "";
}

function toRelPosix(targetPath, root) {
  const abs = path.isAbsolute(targetPath) ? targetPath : path.resolve(root, targetPath);
  return path.relative(root, abs).replace(/\\/gu, "/");
}

function readTaskGate(root) {
  const gatePath = path.join(root, ".craft", "tmp", "task-gate.json");
  if (!fs.existsSync(gatePath)) return null;
  try {
    return JSON.parse(fs.readFileSync(gatePath, "utf8"));
  } catch {
    return null;
  }
}

export function decideWriteGuard(input, options = {}) {
  const env = options.env || process.env;
  const isAntigravity = options.host === "antigravity" || input?.hookEventName === "PreToolUse" || Boolean(input?.toolCall);
  const allow = () => (isAntigravity ? {} : { continue: true });
  const deny = (reason) => (
    isAntigravity
      ? { decision: "deny", reason }
      : { hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: reason } }
  );

  if (String(env.SC_WRITE_GUARD || "").trim().toLowerCase() === "off") return allow();

  const event = input?.hook_event_name || input?.hookEventName || "Unknown";
  if (event !== "PreToolUse") return allow();

  const toolName = String(input?.tool_name || input?.toolCall?.name || "");
  if (!WRITE_TOOLS.has(toolName.toLowerCase())) return allow();

  const toolInput = input?.tool_input || input?.toolCall?.args;
  const rawTarget = extractTargetPath(toolInput);
  if (!rawTarget) return allow();

  const started = performance.now();
  const root = path.resolve(input?.cwd || options.root || (Array.isArray(input?.workspacePaths) ? input.workspacePaths[0] : "") || process.cwd());
  const rel = toRelPosix(rawTarget, root);
  const host = isAntigravity ? "antigravity" : options.host;

  // Redline 1: Do not hand-edit lockfiles, vendor, or build artifacts.
  if (String(env.SC_ALLOW_GENERATED || "") !== "1" && GENERATED_PATTERNS.some((re) => re.test(rel))) {
    const reason = `Super Code write-guard: 禁止手改生成文件/锁文件/构建产物（${rel}）。请改源码并通过包管理器或构建脚本更新，或在明确授权后设置 SC_ALLOW_GENERATED=1。`;
    recordTrace({ plugin: "craft-super-code", cmd: "write-guard", host, outcome: "denied", durationMs: performance.now() - started, repoRoot: root, metrics: { rule: "generated_file", path: rel } }, { env });
    return deny(reason);
  }

  // Redline 2: Enforce pending manual Plan Gate before editing repository code (allow .craft/.super-code/.scratch metadata).
  const isMetaPath = /^(?:\.craft|\.super-code|\.scratch)\//u.test(rel);
  if (!isMetaPath) {
    const gate = readTaskGate(root);
    if (gate && gate.gate === "plan" && gate.approved === false) {
      const reason = `Super Code write-guard: 当前任务处于 WAIT_PLAN 人工门禁（tier=${gate.recommendedTier}），尚未获得用户批准，禁止编辑 ${rel}。请先向用户呈现计划，获批后执行 craft-classify --gate plan --approve-plan 再修改。`;
      recordTrace({ plugin: "craft-super-code", cmd: "write-guard", host, outcome: "denied", durationMs: performance.now() - started, repoRoot: root, metrics: { rule: "unapproved_plan_gate", path: rel } }, { env });
      return deny(reason);
    }
  }

  recordTrace({ plugin: "craft-super-code", cmd: "write-guard", host, outcome: "ok", durationMs: performance.now() - started, repoRoot: root, metrics: { decision: "allow" } }, { env });
  return allow();
}

export function processRawWriteGuard(raw, options = {}) {
  try {
    const payload = JSON.parse(raw.trim() || "{}");
    return decideWriteGuard(payload, options);
  } catch {
    return options.host === "antigravity" ? {} : { continue: true };
  }
}

export async function runWriteGuardCli({ stdin = process.stdin, stdout = process.stdout, host } = {}) {
  if (stdin.isTTY) {
    stdout.write(`${JSON.stringify(host === "antigravity" ? {} : { continue: true })}\n`);
    return;
  }
  let raw = "";
  for await (const chunk of stdin) raw += chunk;
  stdout.write(`${JSON.stringify(processRawWriteGuard(raw, { host }))}\n`);
}

const invokedDirectly = fs.existsSync(process.argv[1]) && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url);
if (invokedDirectly) {
  const hostIdx = process.argv.indexOf("--host");
  const host = hostIdx >= 0 ? process.argv[hostIdx + 1] : undefined;
  await runWriteGuardCli({ host });
}
