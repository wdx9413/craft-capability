#!/usr/bin/env node
/**
 * write-guard.mjs — Tri-host PreToolUse hard gate for file edits.
 *
 * Enforces three deterministic engineering redlines before any write/edit tool runs:
 *   1) Never hand-edit lockfiles, vendor directories, or build outputs
 *      (bypassable via SC_ALLOW_GENERATED=1 when explicitly authorized).
 *   2) Enforce Plan Gate: if `.craft/tmp/task-gate.json` exists with
 *      `gate === "plan"` and `approved === false`, deny code edits until
 *      the plan is approved (`craft-classify --gate plan --approve-plan` or auto mode).
 *   3) Hard-block high-risk SQL injection and dangerous security sinks on source
 *      writes so the agent immediately rewrites safely without human intervention
 *      (bypassable per-line with `craft-sec-ok: <reason>` or `SC_SEC_GUARD=off`).
 *
 * Escape hatch: `SC_WRITE_GUARD=off`. Always fails open on unexpected errors.
 */
import {checkOwner,ownerFor} from "../scripts/lib/continuity.mjs";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { recordTrace } from "craft-common-base/trace";
import { wrapUntrustedBlock, wrapUntrustedDocument } from "../../shared/untrusted.mjs";
import { scanContentForSecurity } from "../scripts/lib/security-patterns.mjs";
import { scanSqlTextForDdl } from "../scripts/ddl-check.mjs";
import { credentialWriteDenial, policyWriteDenial, collectWriteText, policyProtectedPathDenial, normalizeRelPath } from "../scripts/lib/policy-guard.mjs";

const WRITE_TOOLS = new Set(["write", "edit", "multiedit", "notebookedit", "write_file", "edit_file", "apply_patch"]);

const GENERATED_PATTERNS = [
  /(?:^|\/)(?:pnpm-lock\.yaml|package-lock\.json|yarn\.lock|cargo\.lock|poetry\.lock|go\.sum|composer\.lock|gemfile\.lock)$/iu,
  /(?:^|\/)(?:vendor|dist|build|node_modules)\//u,
];

function extractTargetPath(toolInput) {
  if (!toolInput || typeof toolInput !== "object") return "";
  for (const key of ["Path", "path", "file_path", "filePath", "target_file", "notebook_path"]) {
    if (typeof toolInput[key] === "string" && toolInput[key].trim()) return toolInput[key].trim();
  }
  const patchText = typeof toolInput.input === "string" ? toolInput.input : (typeof toolInput.patch === "string" ? toolInput.patch : "");
  const patchMatch = /^\*\*\*\s+(?:Update|Add|Delete)\s+File:\s*(.+)$/mu.exec(patchText);
  return patchMatch ? patchMatch[1].trim() : "";
}

function extractPatchContentForFile(patchText, targetPath) {
  const lines = String(patchText || "").split(/\r?\n/u);
  const normTarget = targetPath ? String(targetPath).replace(/\\/gu, "/").replace(/^\.\//u, "") : "";
  const added = [];
  let currentFile = null;
  let hasFileHeader = false;
  for (const line of lines) {
    const header = /^\*\*\*[ \t]+(?:(?:Update|Add|Delete) File|Move to):[ \t]*(.+)$/u.exec(line);
    if (header) {
      hasFileHeader = true;
      currentFile = header[1].trim().replace(/\\/gu, "/").replace(/^\.\//u, "");
      continue;
    }
    if (line.startsWith("*** ")) continue;
    if (line.startsWith("+") && !line.startsWith("+++")) {
      if (!normTarget || !hasFileHeader || currentFile === normTarget) {
        added.push(line.slice(1));
      }
    }
  }
  return added.join("\n");
}

function extractWriteContent(toolInput, targetPath = "") {
  if (!toolInput || typeof toolInput !== "object") return "";
  const chunks = [];
  for (const key of ["Content", "content", "Replacement", "new_string", "new_source", "newText"]) {
    if (typeof toolInput[key] === "string" && toolInput[key].trim()) chunks.push(toolInput[key]);
  }
  const editLists = [toolInput.Edits, toolInput.edits].filter(Array.isArray);
  for (const list of editLists) {
    for (const item of list) {
      const val = item?.Replacement ?? item?.new_string ?? item?.newText;
      if (typeof val === "string" && val.trim()) chunks.push(val);
    }
  }
  const patchText = typeof toolInput.input === "string" ? toolInput.input : (typeof toolInput.patch === "string" ? toolInput.patch : "");
  if (patchText) {
    const added = extractPatchContentForFile(patchText, targetPath);
    if (added.trim()) chunks.push(added);
  }
  return chunks.join("\n");
}

import { evaluateDeliveryEvidence, readTaskState } from '../scripts/lib/task-state.mjs';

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
  const root = path.resolve(input?.cwd || options.root || (Array.isArray(input?.workspacePaths) ? input.workspacePaths[0] : "") || process.cwd());
  if (toolName.toLowerCase() === 'apply_patch' && !options.checkedTarget) {
    const patch = toolInput?.input ?? toolInput?.patch ?? '';
    const paths = [...new Set(Array.from(String(patch).matchAll(/^\*\*\*[ \t]+(?:(?:Update|Add|Delete) File|Move to):[ \t]*(.+)$/gm),
      match => match[1].trim()))];
    if (paths.length) {
      const checkedRepos = new Set();
      const preloadedState = readTaskState(root, { taskId: env.SC_TASK_ID });
      for (const checkedTarget of paths) {
        const decision = decideWriteGuard(input, { ...options, checkedTarget, checkedRepos, preloadedState });
        if (decision.decision === 'deny' || decision.hookSpecificOutput?.permissionDecision === 'deny') return decision;
      }
      return allow();
    }
  }
  const rawTarget = options.checkedTarget || extractTargetPath(toolInput);
  if (!rawTarget) return allow();

  const started = performance.now();
  if (env.SC_CONTINUITY !== "off") {
    try {
      let target = path.dirname(path.resolve(root, rawTarget));
      while (!fs.existsSync(path.join(target, ".git")) && path.dirname(target) !== target) target = path.dirname(target);
      const repoDir = fs.existsSync(path.join(target, ".git")) ? target : root;
      if (!options.checkedRepos || !options.checkedRepos.has(repoDir)) {
        checkOwner(repoDir, ownerFor(input, env), true, env);
        options.checkedRepos?.add(repoDir);
      }
    } catch (error) { return deny("Super Code: " + error.message); }
  }
  const rel = normalizeRelPath(rawTarget, root);
  const host = isAntigravity ? "antigravity" : options.host;

  // Redline 1: Do not hand-edit lockfiles, vendor, or build artifacts.
  if (String(env.SC_ALLOW_GENERATED || "") !== "1" && GENERATED_PATTERNS.some((re) => re.test(rel))) {
    const reason = `Super Code write-guard: 禁止手改生成文件/锁文件/构建产物（${rel}）。请改源码并通过包管理器或构建脚本更新，或在明确授权后设置 SC_ALLOW_GENERATED=1。`;
    recordTrace({ plugin: "craft-super-code", cmd: "write-guard", sessionId: input?.session_id || input?.sessionId || input?.conversationId, host, outcome: "denied", durationMs: performance.now() - started, repoRoot: root, metrics: { rule: "generated_file", path: rel } }, { env });
    return deny(reason);
  }

  // Redline 1.5: Protect guard policy/config files from unauthorized self-modification by the agent.
  const policyDeny = policyWriteDenial(rel, root, { dataDir: env.CRAFT_DATA_DIR });
  if (policyDeny) {
    recordTrace({ plugin: "craft-super-code", cmd: "write-guard", sessionId: input?.session_id || input?.sessionId || input?.conversationId, host, outcome: "denied", durationMs: performance.now() - started, repoRoot: root, metrics: { rule: "policy_file_protected", path: rel } }, { env });
    return deny(policyDeny);
  }
  const credentialDenial = credentialWriteDenial(root, collectWriteText(toolInput), { dataDir: env.CRAFT_DATA_DIR });
  if (credentialDenial) {
    return deny(credentialDenial);
  }
  const protectedDeny = policyProtectedPathDenial(rel, root, env);
  if (protectedDeny) return deny(protectedDeny);

  // Redline 2: Enforce pending manual Plan Gate before editing repository code (allow .craft/.super-code/.tmp/craft metadata).
  const isMetaPath = /^(?:\.craft|\.super-code|\.tmp\/craft)\//u.test(rel);
  if (!isMetaPath) {
    const state = options.preloadedState || readTaskState(root, { taskId: env.SC_TASK_ID });
    const gate = state.task;
    if (gate && !state.stale && Array.isArray(gate.constraints)) {
      if (gate.constraints.some(item => /^(?:read-only|只读|禁止写入)$/iu.test(item))) return deny('Super Code: 当前任务只读');
      if (gate.constraints.includes('scope-only') && !gate.scopeFiles?.some(file => normalizeRelPath(file, root) === rel)) {
        return deny('Super Code: 目标超出本次批准的文件范围');
      }
    }
    const enforceStrictLifecycle = gate?.strictLifecycle === true || Boolean(gate?.requirementsBaseline) || env.SC_STRICT_LIFECYCLE === '1';
    if (gate?.lifecycle && enforceStrictLifecycle && state.effectiveApproved) {
      const evidence = evaluateDeliveryEvidence(root, { taskId: gate.taskId, strictLifecycle: enforceStrictLifecycle });
      if (evidence.blockingCheck?.name === 'requirements_source') {
        return deny(evidence.blockingCheck.reason);
      }
      const pending = evidence.stage;
      if (pending?.before) return deny(`Super Code: 请先完成 ${pending.title}`);
      if (pending?.stage === 'deliver') {
        const { current, progress } = pending;
        const ready = new Set([current.id, ...progress.parallel, ...progress.completed]);
        if (!progress.items.some((item) => ready.has(item.id) && item.files.includes(rel))) {
          return deny('Super Code: 文件不属于当前可执行的交付项');
        }
      }
    }
    if (gate && !state.stale && !state.effectiveApproved && (gate.gate === "plan" || state.source === "task")) {
      const reason = `Super Code write-guard: 当前任务处于 WAIT_PLAN 人工门禁，尚未获得用户批准，禁止编辑 ${rel}。请先向用户呈现计划，获批后执行 craft-classify --gate plan --approve-plan 再修改。`;
      recordTrace({ plugin: "craft-super-code", cmd: "write-guard", sessionId: input?.session_id || input?.sessionId || input?.conversationId, host, outcome: "denied", durationMs: performance.now() - started, repoRoot: root, metrics: { rule: "unapproved_plan_gate", path: rel } }, { env });
      return deny(reason);
    }
  }

  // Redline 3: Hard-block SQL injection, RDS/DBProxy redlines, and dangerous security sinks for automatic rewrite.
  if (!isMetaPath && String(env.SC_SEC_GUARD || "").trim().toLowerCase() !== "off") {
    const candidateContent = extractWriteContent(toolInput, options.checkedTarget || "");
    if (candidateContent) {
      const secFindings = scanContentForSecurity(rel, candidateContent, { repoRoot: root, dataDir: env.CRAFT_DATA_DIR })
        .filter((f) => f.action === "block");
      if (secFindings.length > 0) {
        const details = secFindings
          .slice(0, 5)
          .map((f) => `[${f.ruleName}/${f.cwe}] ${f.file}:${f.line} -> ${f.fixHint}`)
          .join("; ");
        const evidence = wrapUntrustedBlock("security-findings", details, { source: "security-rules" });
        const reason = `Super Code write-guard (SECURITY AUTO-FIX): 拦截高危安全漏洞写入（共 ${secFindings.length} 处）。请核实问题并改用参数化查询或安全 API。\n${wrapUntrustedDocument([evidence])}`;
        recordTrace(
          {
            plugin: "craft-super-code",
            cmd: "write-guard", sessionId: input?.session_id || input?.sessionId || input?.conversationId,
            host,
            outcome: "denied",
            durationMs: performance.now() - started,
            repoRoot: root,
            metrics: { rule: "security_sink", path: rel, findings: secFindings.length, top_rule: secFindings[0].ruleName },
          },
          { env },
        );
        return deny(reason);
      }

      // Redline 4: Hard-block MySQL DDL redlines on `.sql` writes (ddl-check.mjs).
      if (/\.sql$/iu.test(rel) && String(env.SC_DDL_GUARD || "").trim().toLowerCase() !== "off") {
        const ddlRes = scanSqlTextForDdl(candidateContent, rel, root);
        if (!ddlRes.ok) {
          const errs = ddlRes.violations
            .filter((v) => v.severity === "error")
            .slice(0, 5)
            .map((v) => `[${v.rule}] L${v.line}: ${v.message}`)
            .join("; ");
          const reason = `Super Code write-guard (DDL AUTO-FIX): 拦截不合规范的 MySQL DDL/SQL 写入（${ddlRes.errors} 处 error）：${errs}。请立即按 RDS/DBProxy 规范修正后重新写入（临时关闭可设 SC_DDL_GUARD=off）。`;
          recordTrace(
            {
              plugin: "craft-super-code",
              cmd: "write-guard", sessionId: input?.session_id || input?.sessionId || input?.conversationId,
              host,
              outcome: "denied",
              durationMs: performance.now() - started,
              repoRoot: root,
              metrics: { rule: "ddl_check", path: rel, errors: ddlRes.errors },
            },
            { env },
          );
          return deny(reason);
        }
      }
    }
  }

  recordTrace({ plugin: "craft-super-code", cmd: "write-guard", sessionId: input?.session_id || input?.sessionId || input?.conversationId, host, outcome: "ok", durationMs: performance.now() - started, repoRoot: root, metrics: { decision: "allow" } }, { env });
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

const invokedDirectly = Boolean(process.argv[1]) && fs.existsSync(process.argv[1]) && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url);
if (invokedDirectly) {
  const hostIdx = process.argv.indexOf("--host");
  const host = hostIdx >= 0 ? process.argv[hostIdx + 1] : undefined;
  await runWriteGuardCli({ host });
}
