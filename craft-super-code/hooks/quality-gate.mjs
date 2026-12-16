#!/usr/bin/env node
/**
 * quality-gate.mjs — 质量门 Stop hook：拦截未通过质量检查的收尾。
 *
 * 用途：仅在 hook_event_name === "Stop" 时工作。读取项目根目录下
 * .super-code/policy.json 的 checks 配置；项目未接入质量门（无 checks 或
 * 无 fast/full 命令）时只做建议性放行，不误伤。已接入时调用
 * scripts/quality-gates.mjs 执行检查，失败则 block 并给出重修闭环指令。
 *
 * 输入：hook payload 从 stdin 读取；也支持 argv[2] 直接传 JSON 字符串或
 * JSON 文件路径（与 hooks/guard.mjs 一致），便于手动测试。
 *
 * 根目录解析顺序：payload.cwd → 环境变量 SC_ROOT → process.cwd()。
 * 环境变量：
 *   SC_QUALITY_GATE_MODE    fast|full|docs|all（默认 all）
 *   SC_QUALITY_GATE_ENABLED "false" 时 advisory 放行，不拦截（默认 true）
 *
 * 用法：
 *   node hooks/quality-gate.mjs < payload.json
 *   node hooks/quality-gate.mjs '<json>'
 *   node hooks/quality-gate.mjs payload.json
 *   node hooks/quality-gate.mjs --root DIR [--json] [--help]
 *
 * 退出码：hook 约定进程始终 0（决策写在 stdout JSON 里），本脚本自身
 * 用法错误为 2；任何异常 fail-open 输出 {"continue":true}。
 * stdout 输出单行 JSON（hook 决策或 --help 文本）；日志写 stderr。
 */

import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const STDIN_TIMEOUT_MS = 5000;
const GATE_TIMEOUT_MS = 120000;
const PLUGIN_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

class UsageError extends Error {}

function log(message) {
  try {
    process.stderr.write(`[super-code quality-gate] ${message}\n`);
  } catch {
    // stderr 不可用时无需处理
  }
}

function emit(payload) {
  try {
    process.stdout.write(`${JSON.stringify(payload)}\n`);
  } catch {
    // stdout 不可用时无需处理
  }
}

function usage() {
  return `quality-gate.mjs — 质量门 Stop hook（失败时 block 并给出重修指令）

用法：
  node hooks/quality-gate.mjs < payload.json
  node hooks/quality-gate.mjs '<json 字符串>'
  node hooks/quality-gate.mjs <payload.json 路径>
  node hooks/quality-gate.mjs [--root DIR] [--json] [--help]

选项：
  --root DIR   项目根目录（默认 payload.cwd / SC_ROOT / 当前目录）
  --json       以单行 JSON 输出决策（hook 默认即为单行 JSON）
  --help       显示本帮助

环境变量：
  SC_QUALITY_GATE_MODE     fast|full|docs|all（默认 all）
  SC_QUALITY_GATE_ENABLED  false 时只建议不拦截（默认 true）

退出码：hook 决策通过 stdout JSON 表达，进程始终 0；用法错误 2。`;
}

function parseArgs(argv) {
  const args = { root: null, json: false, help: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    switch (arg) {
      case "--root":
        args.root = argv[++i];
        if (!args.root) throw new UsageError("--root requires a value");
        break;
      case "--json":
        args.json = true;
        break;
      case "--help":
      case "-h":
        args.help = true;
        break;
      default:
        // 其它参数交给 readInput 的 argv[2] 处理（JSON / 文件路径）
        break;
    }
  }
  return args;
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
    if (fs.existsSync(arg)) return JSON.parse(fs.readFileSync(arg, "utf8"));
    log("argv[2] 既不是 JSON 也不是已存在的文件；回退到 stdin");
  }
  const raw = (await readStdin()).trim();
  return raw ? JSON.parse(raw) : {};
}

function hasUsableChecks(policy) {
  if (!policy || typeof policy !== "object" || Array.isArray(policy)) return false;
  const checks = policy.checks;
  if (!checks || typeof checks !== "object" || Array.isArray(checks)) return false;
  return ["fast", "full"].some((key) => {
    const list = checks[key];
    return Array.isArray(list) && list.some((command) => typeof command === "string" && command.trim() && !command.trim().startsWith("#"));
  });
}

function resolveGateScript(root) {
  const local = path.join(root, "scripts", "quality-gates.mjs");
  if (fs.existsSync(local)) return local;
  const plugin = path.join(PLUGIN_ROOT, "scripts", "quality-gates.mjs");
  if (fs.existsSync(plugin)) return plugin;
  return null;
}

function advisory(reason) {
  log(`建议放行：${reason}`);
  return { continue: true, reason };
}

function decide(input, cliRoot) {
  if (input.hook_event_name !== "Stop") {
    log(`${input.hook_event_name || "Unknown"}: 非 Stop 事件，放行`);
    return { continue: true };
  }

  const rawRoot = cliRoot || input.cwd || process.env.SC_ROOT || process.cwd();
  const root = path.resolve(rawRoot);
  const policyPath = path.join(root, ".super-code", "policy.json");
  let policy = null;
  try {
    if (fs.existsSync(policyPath)) policy = JSON.parse(fs.readFileSync(policyPath, "utf8"));
  } catch (error) {
    return advisory(`policy.json 无法读取，fail-open：${error && error.message ? error.message : error}`);
  }
  if (!hasUsableChecks(policy)) {
    return advisory("项目未接入质量门（checks 缺失或无 fast/full 命令）");
  }

  const enabled = String(process.env.SC_QUALITY_GATE_ENABLED ?? "true").trim().toLowerCase() !== "false";
  if (!enabled) return advisory("SC_QUALITY_GATE_ENABLED=false，质量门已禁用");

  const mode = String(process.env.SC_QUALITY_GATE_MODE || "all").trim() || "all";
  const script = resolveGateScript(root);
  if (!script) return advisory("未找到 scripts/quality-gates.mjs，fail-open");

  const report = path.join(root, ".super-code", "quality-report.json");
  log(`执行质量门：root=${root} mode=${mode}`);
  let result;
  try {
    result = spawnSync(process.execPath, [script, "--root", root, "--mode", mode, "--check", "--report", report], {
      cwd: root,
      encoding: "utf8",
      timeout: GATE_TIMEOUT_MS,
      maxBuffer: 8 * 1024 * 1024,
      windowsHide: true,
    });
  } catch (error) {
    return advisory(`质量门执行异常，fail-open：${error && error.message ? error.message : error}`);
  }

  if (result.error) return advisory(`质量门执行出错，fail-open：${result.error.message}`);
  if (result.status === 0) {
    log("质量门通过，放行");
    return { continue: true };
  }

  const exitCode = result.status === null ? -1 : result.status;
  const output = [result.stdout, result.stderr].filter(Boolean).join("\n").trim();
  const tail = output.slice(-800);
  const summary = (output.split(/\r?\n/).find((line) => /failed/i.test(line)) || "质量检查失败")
    .replace(/['"\n\r]/g, " ")
    .slice(0, 200);
  const reworkScript = path.join(PLUGIN_ROOT, "scripts", "rework.mjs");
  const qualityScript = path.join(PLUGIN_ROOT, "scripts", "quality-gates.mjs");
  const reason =
    `质量门未通过（退出码 ${exitCode}）。失败命令数/明细见输出末尾：\n${tail}\n` +
    `重修要求：运行 craft-verify 或 node "${reworkScript}" start --root . --gate quality --reason '${summary}' --command 'node "${qualityScript}" --mode all --check' --exit-code ${exitCode}，修复后跑 verify 闭环`;
  log(`质量门失败：exit=${exitCode}，block`);
  return { decision: "block", reason };
}

async function main() {
  let options;
  try {
    options = parseArgs(process.argv.slice(2));
  } catch (err) {
    if (err instanceof UsageError) {
      log(`${err.message}\n`);
      log(usage());
      process.exitCode = 2;
      return;
    }
    throw err;
  }
  if (options.help) {
    process.stdout.write(`${usage()}\n`);
    return;
  }
  const input = await readInput(process.argv);
  emit(decide(input || {}, options.root));
}

main().catch((error) => {
  log(`hook 异常，fail-open：${error && error.stack ? error.stack : error}`);
  emit({ continue: true });
});
