/**
 * Policy-file write protection shared by guard.mjs and write-guard.mjs.
 *
 * Policy/config/hook files govern how the agent itself is guarded. Allowing an
 * agent to edit them without an explicit, short-lived user grant lets a prompt
 * injection disable its own guardrails.
 */
import fs from "node:fs";
import path from "node:path";
import { hasCredentialWriteGrant, hasPolicyEditGrant, trustStorePath } from "../../../shared/trust.mjs";
import { wrapUntrustedBlock, wrapUntrustedDocument } from "../../../shared/untrusted.mjs";

export const PROTECTED_POLICY_PATH_RE = /(?:^|\/)(\.super-code\/(?:policy\.json|orchestration\/state\.json)|\.craft\/config\.(?:yaml|yml|json)|\.craft\/(?:datasec|security)-rules(?:[^/]*|\/.+)\.md|\.claude\/settings(?:\.local)?\.json|\.codex\/(?:config\.toml|hooks\.json)|\.agents\/hooks\.json|orchestration\/state\.json)$/iu;
const DEFAULT_PROTECTED = /^(?:infra|schema|migrations|\.github\/workflows)\//iu;

export const SECRET_TRIPWIRE_PATTERNS = [
  { name: "private key block", re: /-----BEGIN [A-Z ]*PRIVATE KEY-----/ },
  { name: "AWS access key", re: /\bAKIA[0-9A-Z]{16}\b/ },
  { name: "GitHub token", re: /\bgh[pousr]_[A-Za-z0-9]{20,}\b/ },
  { name: "Slack token", re: /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/ },
  { name: "API key (sk-)", re: /\bsk-[A-Za-z0-9_-]{16,}\b/ },
  { name: "Google API key", re: /\bAIza[0-9A-Za-z_-]{35}\b/ },
  { name: "JWT", re: /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/ },
];

export function normalizeRelPath(targetPath, root) {
  if (typeof targetPath !== "string" || !targetPath.trim()) return "";
  const abs = path.resolve(root, targetPath.replace(/\\/gu, "/"));
  return path.relative(root, abs).split(path.sep).join("/");
}

// A write may create a new file through an existing directory link.
function physicalPath(file) {
  let parent = file;
  while (!fs.existsSync(parent) && path.dirname(parent) !== parent) parent = path.dirname(parent);
  return path.resolve(fs.realpathSync(parent), path.relative(parent, file));
}

export function isProtectedPolicyPath(relPath) {
  return PROTECTED_POLICY_PATH_RE.test(relPath.replace(/\\/gu, "/"));
}

/** A grant belongs to the project containing the policy, including for absolute paths and moves. */
export function policyWriteDenial(relPath, root, options = {}) {
  const target = path.resolve(root, relPath);
  try {
    const store = trustStorePath(options);
    for (const file of new Set([target, physicalPath(target)])) {
      if (path.relative(store, file) === "") return "Super Code 策略保护：禁止直接写入信任库。";
      const privatePath = path.relative(path.dirname(path.dirname(store)), file).split(path.sep).join('/');
      if (/^(?:config\/context-sources\.json|document-sync(?:\/.*)?)$/iu.test(privatePath)) {
        return 'Super Code 策略保护：知识连接器目标及授权回执只能由用户管理。';
      }
      if (/(?:^|\/)orchestration\/state\.json$/iu.test(file.replace(/\\/gu, "/"))) {
        return "Super Code 策略保护：禁止直接修改编排状态文件 orchestration/state.json，请通过 craft-orchestrate CLI 流转状态。";
      }
      const normalized = file.replace(/\\/gu, "/");
      const match = PROTECTED_POLICY_PATH_RE.exec(normalized);
      if (!match) continue;
      const project = normalized.slice(0, -match[1].length);
      if (!hasPolicyEditGrant(project, options)) {
        return "Super Code 策略保护：禁止 agent 自行改写守卫配置。请由用户在目标项目根目录执行 craft-trust approve-policy --root . 后重试。";
      }
    }
    return null;
  } catch {
    return "Super Code 策略保护：无法确认目标路径或授权。";
  }
}

export function findSecretInText(text) {
  for (const { name, re } of SECRET_TRIPWIRE_PATTERNS) {
    if (re.test(text)) return name;
  }
  return null;
}

/**
 * Why a write carrying a credential pattern is denied, or null when the user
 * has granted this project a live `craft-trust approve-credential` grant. The
 * reason names the matched pattern only; it never repeats the credential.
 */
export function credentialWriteDenial(root, text, options = {}) {
  const hit = findSecretInText(text);
  if (!hit || hasCredentialWriteGrant(path.resolve(root), options)) return null;
  return "Super Code write-guard: 写入内容疑似包含敏感凭据（" + hit +
    "），请改用凭据引用或脱敏占位符。确需写入时，由用户本人在该项目根目录执行 craft-trust approve-credential --root . 后重试。";
}

export function collectWriteText(toolInput) {
  if (!toolInput || typeof toolInput !== "object") return "";
  const parts = [toolInput.content, toolInput.Content, toolInput.new_string, toolInput.new_str, toolInput.Replacement, toolInput.text, toolInput.new_source, toolInput.newText];
  for (const key of ["edits", "Edits"]) {
    if (Array.isArray(toolInput[key])) {
      for (const e of toolInput[key]) {
        if (e && typeof e === "object") parts.push(e.new_string, e.new_str, e.Replacement, e.new_source, e.newText, e.old_string);
      }
    }
  }
  if (Array.isArray(toolInput.cells)) {
    for (const c of toolInput.cells) if (c && typeof c === "object") parts.push(c.new_source, c.source);
  }
  const patch = typeof toolInput.input === "string" ? toolInput.input : (typeof toolInput.patch === "string" ? toolInput.patch : "");
  if (patch) {
    for (const line of patch.split(/\r?\n/u)) if (line.startsWith("+") && !line.startsWith("+++")) parts.push(line.slice(1));
  }
  return parts.filter((p) => typeof p === "string").join("\n");
}

function strings(items) {
  return Array.isArray(items) ? items.filter((item) => typeof item === "string" && item.trim()).map((item) => item.trim()) : [];
}

/** Artifact gates are opt-in. An unreadable policy keeps the existing protection. */
export function protectedPathStatus(relPath, root, env = process.env) {
  const policyFile = path.join(root, ".super-code", "policy.json");
  let policy;
  if (fs.existsSync(policyFile)) {
    try { policy = JSON.parse(fs.readFileSync(policyFile, "utf8")); } catch { policy = null; }
  }
  const requireBrief = env.SC_REQUIRE_BRIEF?.trim().toLowerCase() === "true" || policy?.gates?.requireBrief === true;
  if (policy !== null && !strings(policy?.protectedPaths).length && !strings(policy?.requiredArtifacts).length &&
      !requireBrief && !env.SC_REQUIRED_ARTIFACTS) return null;
  const lower = relPath.toLowerCase();
  if (!DEFAULT_PROTECTED.test(lower) && !strings(policy?.protectedPaths).some((glob) =>
    path.posix.matchesGlob(lower, glob.toLowerCase().replace(/\\/gu, "/")))) return null;
  const required = new Set(["CONSTRAINTS.md", ...strings(policy?.requiredArtifacts), ...strings(env.SC_REQUIRED_ARTIFACTS?.split(","))]);
  const missing = [...required].filter((file) => !fs.existsSync(path.resolve(root, file)));
  return {
    denial: missing.length ? "Super Code policy: protected path requires artifact(s)\n" +
      wrapUntrustedDocument([wrapUntrustedBlock("missing-artifacts", missing.join(", "), { source: "policy.requiredArtifacts" })]) : null,
    requireBrief,
  };
}

export function policyProtectedPathDenial(relPath, root, env) {
  return protectedPathStatus(relPath, root, env)?.denial ?? null;
}
