#!/usr/bin/env node
/** Stop runs only the plugin's own quality-gates implementation, on the exact snapshot approved. */
import { createHash } from "node:crypto";
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { commandDigest, isTrusted } from "../../shared/trust.mjs";
import { wrapUntrustedBlock, wrapUntrustedDocument } from "../../shared/untrusted.mjs";
import { resolveRuntimeTmpDir } from "../scripts/lib/runtime-paths.mjs";
import { computeTargetFingerprint } from "../scripts/lib/diff-fingerprint.mjs";
import { selectChecks, runQualityChecks, formatQualityReport } from "../scripts/quality-gates.mjs";

const GATE_TIMEOUT_MS = 120000;
const DEFAULT_CACHE_TTL_MS = 30 * 60_000;
const USAGE = `quality-gate.mjs — Stop 质量门（默认按完整工作树指纹复用缓存报告，--full 强制同步重跑）
用法：node hooks/quality-gate.mjs [JSON 或文件路径] [--root DIR] [--full] [--json] [--help]
默认从 stdin 读取。SC_QUALITY_GATE_MODE=fast|full|docs|all，SC_QUALITY_GATE_CACHE=auto|off，SC_QUALITY_GATE_ASYNC=true，SC_QUALITY_GATE_ENABLED=false 禁用。`;

function workspaceQualityFingerprint(root, mode, checksDigest) {
  if (!fs.existsSync(path.join(root, ".git"))) return null;
  // computeTargetFingerprint hashes HEAD, staged index blobs, modified tracked files, and untracked file contents.
  const fp = computeTargetFingerprint(root, { scope: "workspace" });
  if (!fp?.ok || !fp.digest) return null;
  return "sha256:" + createHash("sha256")
    .update(JSON.stringify({ head: fp.headSha, treeDigest: fp.digest, mode, checksDigest }))
    .digest("hex");
}

function readCachedQualityReport(reportPath, expectedFingerprint, env) {
  if (!expectedFingerprint || !fs.existsSync(reportPath)) return null;
  try {
    const stat = fs.lstatSync(reportPath);
    if (!stat.isFile() || stat.size > 4 * 1024 * 1024) return null;
    const cached = JSON.parse(fs.readFileSync(reportPath, "utf8"));
    if (cached?.schema !== "super-code.quality.v1" || cached.cache_fingerprint !== expectedFingerprint) return null;
    const ttl = Number(env.SC_QUALITY_GATE_CACHE_TTL_MS || DEFAULT_CACHE_TTL_MS);
    const maxAge = Number.isFinite(ttl) && ttl > 0 ? ttl : DEFAULT_CACHE_TTL_MS;
    const age = Date.now() - Date.parse(cached.generated_at);
    if (!Number.isFinite(age) || age < 0 || age > maxAge) return null;
    return cached;
  } catch {
    return null;
  }
}

function formatBlockResult(result) {
  const output = wrapUntrustedBlock("quality-gate-output", formatQualityReport(result).slice(-800), { source: "command-output" });
  const reason = `质量门未通过（退出码 1）。\n${wrapUntrustedDocument([output])}\n` +
    `重修要求：运行 craft-verify 或使用插件的 rework.mjs start --root . --gate quality --reason 'quality gate failed' --command 'craft-verify' --exit-code 1，修复后跑 verify 闭环。`;
  return { decision: "block", reason };
}

export function decideQualityGate(root, env = process.env, timeout = GATE_TIMEOUT_MS, options = {}) {
  const policyPath = path.join(root, ".super-code", "policy.json");
  const inactive = { continue: true, reason: "项目未接入质量门（checks 缺失或无 fast/full 命令）" };
  if (!fs.existsSync(policyPath)) return inactive;
  if (String(env.SC_QUALITY_GATE_ENABLED).trim().toLowerCase() === "false") return { continue: true, reason: "质量门已禁用" };
  let checks;
  try {
    checks = JSON.parse(fs.readFileSync(policyPath, "utf8"))?.checks;
  } catch {
    return { continue: true, reason: "policy.json 无法读取，未执行质量门" };
  }
  if (!checks) return inactive;
  const mode = String(env.SC_QUALITY_GATE_MODE || "all").trim();
  const forceFull = Boolean(options.full) || String(env.SC_QUALITY_GATE_CACHE || "").trim().toLowerCase() === "off";
  try {
    const selected = selectChecks(checks, mode);
    if (!selected.commands.length || !selectChecks(checks, "all").commands.some((item) => item.mode !== "docs")) return inactive;
    const digest = commandDigest(root, "quality-gate", checks);
    const dataDir = env.CRAFT_DATA_DIR;
    if (!isTrusted("quality-gate", root, digest, { dataDir }).trusted) {
      const pending = selected.commands.map((item) => item.command).join("\n");
      const block = wrapUntrustedBlock("pending-checks", pending, { source: "policy.checks" });
      const systemMessage = `skipped_untrusted: quality-gate 待执行命令清单（未信任，未运行）。` +
        `请用户在项目根目录审查后执行 craft-trust trust --kind quality-gate --root . --digest ${digest}，或手动运行插件的 quality-gates.mjs --check。\n` +
        wrapUntrustedDocument([block]);
      return { continue: true, systemMessage };
    }
    const report = path.join(resolveRuntimeTmpDir(root, { dataDir }), "quality-report.json");
    const fingerprint = workspaceQualityFingerprint(root, mode, digest);
    if (!forceFull) {
      const cached = readCachedQualityReport(report, fingerprint, env);
      if (cached) {
        return cached.ok ? { continue: true } : formatBlockResult(cached);
      }
      if (String(env.SC_QUALITY_GATE_ASYNC || "").trim().toLowerCase() === "true") {
        try {
          const selfDir = path.dirname(fileURLToPath(import.meta.url));
          const runnerScript = path.join(selfDir, "quality-gate.mjs");
          if (fs.existsSync(runnerScript)) {
            const child = spawn(process.execPath, [runnerScript, "--root", root, "--full", JSON.stringify({ hook_event_name: "Stop", cwd: root })], {
              cwd: root, env: { ...env, SC_QUALITY_GATE_ASYNC: "false" }, detached: true, stdio: "ignore", windowsHide: true,
            });
            child.unref();
            return { continue: true, systemMessage: "quality-gate: 缓存未命中，已后台异步执行质量门，下轮读取结果。" };
          }
        } catch {
          // Fall back to synchronous execution if background spawn fails.
        }
      }
    }
    const result = runQualityChecks({ root, mode, timeout, deadline: Date.now() + timeout, report }, selected);
    if (fingerprint) {
      try {
        const enriched = { ...result, cache_fingerprint: fingerprint };
        fs.mkdirSync(path.dirname(report), { recursive: true, mode: 0o700 });
        const tmp = `${report}.${process.pid}.tmp`;
        fs.writeFileSync(tmp, JSON.stringify(enriched, null, 2) + "\n", { mode: 0o600 });
        fs.renameSync(tmp, report);
      } catch { /* keep uncached report */ }
    }
    if (result.ok) return { continue: true };
    return formatBlockResult(result);
  } catch {
    return { continue: true, systemMessage: "质量门执行异常或超时，未确认通过，请检查模式并手动复核。" };
  }
}

async function main() {
  const { values, positionals } = parseArgs({ allowPositionals: true, options: {
    root: { type: "string" }, full: { type: "boolean" }, json: { type: "boolean" }, help: { type: "boolean", short: "h" },
  } });
  if (values.help) return console.log(USAGE);
  const arg = positionals[0]?.trim();
  let raw = "";
  if (arg) raw = arg.startsWith("{") ? arg : fs.readFileSync(arg, "utf8");
  else if (!process.stdin.isTTY) {
    process.stdin.setEncoding("utf8");
    for await (const chunk of process.stdin) raw += chunk;
  }
  let input;
  try { input = JSON.parse(raw.trim() || "{}"); } catch { return console.log('{"continue":true}'); }
  const root = path.resolve(values.root || input?.cwd || process.env.SC_ROOT || process.cwd());
  const decision = input?.hook_event_name === "Stop" ? decideQualityGate(root, process.env, GATE_TIMEOUT_MS, { full: values.full === true }) : { continue: true };
  console.log(JSON.stringify(decision));
}

if (path.basename(process.argv[1] || "") === "quality-gate.mjs" && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch(() => { console.error(USAGE); process.exitCode = 2; });
}
