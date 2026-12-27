#!/usr/bin/env node
/** Stop runs only the plugin's own quality-gates implementation, on the exact snapshot approved. */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { commandDigest, isTrusted } from "../../shared/trust.mjs";
import { wrapUntrustedBlock, wrapUntrustedDocument } from "../../shared/untrusted.mjs";
import { resolveRuntimeTmpDir } from "../scripts/lib/runtime-paths.mjs";
import { selectChecks, runQualityChecks, formatQualityReport } from "../scripts/quality-gates.mjs";

const GATE_TIMEOUT_MS = 120000;
const USAGE = `quality-gate.mjs — Stop 质量门
用法：node hooks/quality-gate.mjs [JSON 或文件路径] [--root DIR] [--json] [--help]
默认从 stdin 读取。SC_QUALITY_GATE_MODE=fast|full|docs|all，SC_QUALITY_GATE_ENABLED=false 禁用。`;

export function decideQualityGate(root, env = process.env, timeout = GATE_TIMEOUT_MS) {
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
    const result = runQualityChecks({ root, mode, timeout, deadline: Date.now() + timeout, report }, selected);
    if (result.ok) return { continue: true };
    const output = wrapUntrustedBlock("quality-gate-output", formatQualityReport(result).slice(-800), { source: "command-output" });
    const reason = `质量门未通过（退出码 1）。\n${wrapUntrustedDocument([output])}\n` +
      `重修要求：运行 craft-verify 或使用插件的 rework.mjs start --root . --gate quality --reason 'quality gate failed' --command 'craft-verify' --exit-code 1，修复后跑 verify 闭环。`;
    return { decision: "block", reason };
  } catch {
    return { continue: true, systemMessage: "质量门执行异常或超时，未确认通过，请检查模式并手动复核。" };
  }
}

async function main() {
  const { values, positionals } = parseArgs({ allowPositionals: true, options: {
    root: { type: "string" }, json: { type: "boolean" }, help: { type: "boolean", short: "h" },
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
  const decision = input?.hook_event_name === "Stop" ? decideQualityGate(root) : { continue: true };
  console.log(JSON.stringify(decision));
}

if (path.basename(process.argv[1] || "") === "quality-gate.mjs" && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch(() => { console.error(USAGE); process.exitCode = 2; });
}
