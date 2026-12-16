#!/usr/bin/env node
/**
 * autopilot.mjs — 无人值守运行的薄状态机（复用 orchestrate.mjs）。
 *
 * 用途：在 orchestrate 调度器之上维护一份很小的 autopilot 状态，让宿主或
 * 巡检脚本可以反复询问"下一步做什么"，并把执行结果回写。本脚本不创建
 * agent、不执行任务本体：
 *   start → next(dispatch/monitor/rework/final-review) → record → … → done
 * 依赖是否满足、任务租约、verifier 门与 record 合法性全部交给
 * orchestrate.mjs，本脚本只维护轮次、预算、裁决与暂缓等运行元数据，避免
 * 两套状态机语义漂移。
 *
 * 状态文件：<root>/.super-code/autopilot/state.json
 * Schema：super-code.autopilot.v1；所有写入走临时文件 + rename，保证原子性。
 *
 * 用法：
 *   node scripts/autopilot.mjs start  --root DIR --plan PATH [--workspace DIR]
 *          [--issues DIR] [--budget-tokens N] [--max-rounds N] [--force]
 *   node scripts/autopilot.mjs status --root DIR [--json]
 *   node scripts/autopilot.mjs next   --root DIR [--json]
 *   node scripts/autopilot.mjs record --root DIR --task ID --result done|failed
 *          [--handoff PATH] [--changed-files a,b] [--note TEXT] [--json]
 *   node scripts/autopilot.mjs ruling --root DIR --text TEXT --why TEXT [--cost TEXT] [--json]
 *   node scripts/autopilot.mjs defer  --root DIR --text TEXT [--json]
 *   node scripts/autopilot.mjs budget --root DIR [--spent N | --add N] [--json]
 *   node scripts/autopilot.mjs stop   --root DIR --reason TEXT [--json]
 *   node scripts/autopilot.mjs final  --root DIR [--json]
 *   node scripts/autopilot.mjs report --root DIR [--json]
 *   node scripts/autopilot.mjs --help
 *
 * pluginRoot 解析：优先环境变量 CLAUDE_PLUGIN_ROOT，否则取本脚本所在目录的上级。
 *
 * 退出码：0 成功，1 拒绝/前置门失败，2 用法或 IO 错误。
 * --json 时 stdout 仅输出单行 JSON；日志与错误写 stderr。
 */

import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";

const SCHEMA = "super-code.autopilot.v1";
const DEFAULT_MAX_ROUNDS = 20;
const STATE_REL = [".super-code", "autopilot", "state.json"];
const REPORT_REL = [".super-code", "autopilot", "report.md"];
const DEFAULT_WORKSPACE_REL = [".super-code", "orchestration"];
const CHILD_TIMEOUT_MS = 300000;
const CHILD_MAX_BUFFER = 32 * 1024 * 1024;

const here = path.dirname(fileURLToPath(import.meta.url));

class UsageError extends Error {}
class RefusedError extends Error {}

function log(message) {
  try {
    process.stderr.write(`[super-code autopilot] ${message}\n`);
  } catch {
    // stderr 不可用时无需处理
  }
}

function usage() {
  return `autopilot.mjs — 无人值守运行的薄状态机（复用 orchestrate.mjs）

用法：
  node scripts/autopilot.mjs start  --root DIR --plan PATH [--workspace DIR]
         [--issues DIR] [--budget-tokens N] [--max-rounds N] [--force]
  node scripts/autopilot.mjs status --root DIR [--json]
  node scripts/autopilot.mjs next   --root DIR [--json]
  node scripts/autopilot.mjs record --root DIR --task ID --result done|failed
         [--handoff PATH] [--changed-files a,b] [--note TEXT] [--json]
  node scripts/autopilot.mjs ruling --root DIR --text TEXT --why TEXT [--cost TEXT] [--json]
  node scripts/autopilot.mjs defer  --root DIR --text TEXT [--json]
  node scripts/autopilot.mjs budget --root DIR [--spent N | --add N] [--json]
  node scripts/autopilot.mjs stop   --root DIR --reason TEXT [--json]
  node scripts/autopilot.mjs final  --root DIR [--json]
  node scripts/autopilot.mjs report --root DIR [--json]
  node scripts/autopilot.mjs --help

说明：
  状态文件：<root>/.super-code/autopilot/state.json（schema ${SCHEMA}）
  报告文件：<root>/.super-code/autopilot/report.md
  start 的前置硬门依次为：orchestrate validate、tickets-check（如给定 issues）、
  未闭环的 rework 状态、以及已有 running 状态（需 --force）。

退出码：0 成功，1 拒绝/前置门失败，2 用法或 IO 错误。`;
}

function parseArgs(argv) {
  if (argv.length === 0 || argv[0] === "--help" || argv[0] === "-h") {
    return {
      command: null,
      root: process.cwd(),
      plan: null,
      workspace: null,
      issues: null,
      budgetTokens: null,
      maxRounds: DEFAULT_MAX_ROUNDS,
      force: false,
      task: null,
      result: null,
      handoff: null,
      changedFiles: null,
      note: null,
      text: null,
      why: null,
      cost: null,
      spent: null,
      add: null,
      reason: null,
      json: false,
      help: true,
    };
  }
  const [command, ...rest] = argv;
  const args = {
    command,
    root: process.cwd(),
    plan: null,
    workspace: null,
    issues: null,
    budgetTokens: null,
    maxRounds: DEFAULT_MAX_ROUNDS,
    force: false,
    task: null,
    result: null,
    handoff: null,
    changedFiles: null,
    note: null,
    text: null,
    why: null,
    cost: null,
    spent: null,
    add: null,
    reason: null,
    json: false,
    help: false,
  };
  for (let i = 0; i < rest.length; i += 1) {
    const arg = rest[i];
    switch (arg) {
      case "--root":
        args.root = rest[++i];
        if (!args.root) throw new UsageError("--root 需要一个值");
        break;
      case "--plan":
        args.plan = rest[++i];
        if (!args.plan) throw new UsageError("--plan 需要一个值");
        break;
      case "--workspace":
        args.workspace = rest[++i];
        if (!args.workspace) throw new UsageError("--workspace 需要一个值");
        break;
      case "--issues":
        args.issues = rest[++i];
        if (!args.issues) throw new UsageError("--issues 需要一个值");
        break;
      case "--budget-tokens": {
        const value = Number(rest[++i]);
        if (!Number.isInteger(value) || value < 0) {
          throw new UsageError("--budget-tokens 必须是大于等于 0 的整数");
        }
        args.budgetTokens = value;
        break;
      }
      case "--max-rounds": {
        const value = Number(rest[++i]);
        if (!Number.isInteger(value) || value < 1) {
          throw new UsageError("--max-rounds 必须是大于等于 1 的整数");
        }
        args.maxRounds = value;
        break;
      }
      case "--force":
        args.force = true;
        break;
      case "--task":
        args.task = rest[++i];
        if (!args.task) throw new UsageError("--task 需要一个值");
        break;
      case "--result":
        args.result = rest[++i];
        if (!args.result) throw new UsageError("--result 需要一个值");
        break;
      case "--handoff":
        args.handoff = rest[++i];
        if (!args.handoff) throw new UsageError("--handoff 需要一个值");
        break;
      case "--changed-files":
        args.changedFiles = rest[++i];
        if (!args.changedFiles) throw new UsageError("--changed-files 需要一个值");
        args.changedFiles = args.changedFiles.split(",").map((file) => file.trim()).filter(Boolean);
        break;
      case "--note":
        args.note = rest[++i];
        if (!args.note) throw new UsageError("--note 需要一个值");
        break;
      case "--text":
        args.text = rest[++i];
        if (!args.text) throw new UsageError("--text 需要一个值");
        break;
      case "--why":
        args.why = rest[++i];
        if (!args.why) throw new UsageError("--why 需要一个值");
        break;
      case "--cost":
        args.cost = rest[++i];
        if (!args.cost) throw new UsageError("--cost 需要一个值");
        break;
      case "--spent": {
        const value = Number(rest[++i]);
        if (!Number.isInteger(value) || value < 0) {
          throw new UsageError("--spent 必须是大于等于 0 的整数");
        }
        args.spent = value;
        break;
      }
      case "--add": {
        const value = Number(rest[++i]);
        if (!Number.isInteger(value) || value < 0) {
          throw new UsageError("--add 必须是大于等于 0 的整数");
        }
        args.add = value;
        break;
      }
      case "--reason":
        args.reason = rest[++i];
        if (!args.reason) throw new UsageError("--reason 需要一个值");
        break;
      case "--json":
        args.json = true;
        break;
      case "--help":
      case "-h":
        args.help = true;
        break;
      default:
        if (arg.startsWith("-")) throw new UsageError(`未知选项：${arg}`);
        throw new UsageError(`多余的参数：${arg}`);
    }
  }
  return args;
}

function emit(args, value, humanText) {
  if (args.json) {
    process.stdout.write(`${JSON.stringify(value)}\n`);
    return;
  }
  if (typeof humanText === "string") {
    process.stdout.write(humanText.endsWith("\n") ? humanText : `${humanText}\n`);
    return;
  }
  process.stdout.write(`${JSON.stringify(value, null, 2)}\n`);
}

function resolveRoot(args) {
  const root = path.resolve(args.root || process.cwd());
  if (!fs.existsSync(root) || !fs.statSync(root).isDirectory()) {
    throw new UsageError(`项目根目录不存在或不是目录：${root}`);
  }
  return root;
}

function resolvePluginRoot() {
  const env = process.env.CLAUDE_PLUGIN_ROOT;
  if (typeof env === "string" && env.trim()) return path.resolve(env.trim());
  return path.resolve(here, "..");
}

function pluginScript(pluginRoot, name) {
  const filePath = path.join(pluginRoot, "scripts", name);
  if (!fs.existsSync(filePath)) throw new UsageError(`插件脚本不存在：${filePath}`);
  return filePath;
}

function resolveFromRoot(root, value) {
  const text = String(value);
  return path.isAbsolute(text) ? path.normalize(text) : path.resolve(root, text);
}

function statePath(root) {
  return path.join(root, ...STATE_REL);
}

function reportPath(root) {
  return path.join(root, ...REPORT_REL);
}

function readJsonSafe(filePath) {
  try {
    const parsed = JSON.parse(fs.readFileSync(filePath, "utf8"));
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function writeJsonAtomic(filePath, value) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const temp = `${filePath}.${process.pid}.${randomUUID()}.tmp`;
  try {
    fs.writeFileSync(temp, `${JSON.stringify(value, null, 2)}\n`, "utf8");
    fs.renameSync(temp, filePath);
  } finally {
    try { fs.rmSync(temp, { force: true }); } catch { /* 忽略清理失败 */ }
  }
}

function normalizeState(raw) {
  return {
    ...raw,
    rulings: Array.isArray(raw.rulings) ? raw.rulings : [],
    deferred: Array.isArray(raw.deferred) ? raw.deferred : [],
    notes: Array.isArray(raw.notes) ? raw.notes : [],
    rounds: Number.isInteger(raw.rounds) ? raw.rounds : 0,
    spent_tokens: Number.isInteger(raw.spent_tokens) ? raw.spent_tokens : 0,
    max_rounds: Number.isInteger(raw.max_rounds) && raw.max_rounds >= 1 ? raw.max_rounds : DEFAULT_MAX_ROUNDS,
    final_reviewed: raw.final_reviewed === true,
  };
}

function readState(root) {
  const filePath = statePath(root);
  if (!fs.existsSync(filePath)) return null;
  const raw = readJsonSafe(filePath);
  if (!raw || raw.schema !== SCHEMA) return null;
  return normalizeState(raw);
}

function needState(root) {
  const state = readState(root);
  if (!state) throw new RefusedError("没有 autopilot 状态；请先运行 start");
  return state;
}

function saveState(root, state) {
  writeJsonAtomic(statePath(root), state);
}

function runNode(scriptPath, argv, cwd) {
  const result = spawnSync(process.execPath, [scriptPath, ...argv], {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    timeout: CHILD_TIMEOUT_MS,
    maxBuffer: CHILD_MAX_BUFFER,
    windowsHide: true,
  });
  return {
    status: typeof result.status === "number" ? result.status : null,
    signal: result.signal || null,
    stdout: String(result.stdout || ""),
    stderr: String(result.stderr || ""),
    error: result.error ? String(result.error.message) : null,
  };
}

/** 从子进程输出中提炼一条可读原因，优先 stderr，其次 JSON errors，最后原文。 */
function formatChildFailure(child) {
  const stderr = child.stderr.trim();
  if (stderr) return stderr;
  if (child.error) return child.error;
  const stdout = child.stdout.trim();
  if (!stdout) return `子进程退出码 ${child.status === null ? "unknown" : child.status}`;
  try {
    const parsed = JSON.parse(stdout);
    if (parsed && Array.isArray(parsed.errors) && parsed.errors.length > 0) {
      return parsed.errors
        .map((item) => (typeof item === "string"
          ? item
          : [item.file, item.field, item.message].filter(Boolean).join(":")))
        .join("; ");
    }
  } catch {
    // 非 JSON 输出按原文处理
  }
  return stdout.split(/\r?\n/).slice(0, 12).join("\n");
}

function gateFailure(args, gate, reason) {
  if (args.json) {
    emit(args, { ok: false, gate, reason });
  } else {
    log(`前置检查失败（${gate}）：${reason}`);
  }
  return 1;
}

function refuse(args, reason) {
  if (args.json) {
    emit(args, { ok: false, reason });
  } else {
    log(`拒绝：${reason}`);
  }
  return 1;
}

function budgetText(state) {
  if (state.budget_tokens === null || state.budget_tokens === undefined) {
    return `${state.spent_tokens}（未设置上限）`;
  }
  return `${state.spent_tokens} / ${state.budget_tokens}`;
}

/** 读取 orchestration 的 plan.json 与 state.json；不存在时返回 null 字段。 */
function loadOrchestration(state) {
  const workspace = state.workspace;
  return {
    plan: readJsonSafe(path.join(workspace, "plan.json")),
    orch: readJsonSafe(path.join(workspace, "state.json")),
  };
}

function taskIds(plan, orch) {
  if (plan && Array.isArray(plan.tasks)) {
    return plan.tasks.map((task) => task.id).filter((id) => typeof id === "string");
  }
  if (orch && orch.tasks && typeof orch.tasks === "object") return Object.keys(orch.tasks);
  return [];
}

function taskStatus(orch, taskId) {
  const status = orch?.tasks?.[taskId]?.status;
  return typeof status === "string" ? status : "pending";
}

function taskHandoff(orch, taskId) {
  const handoff = orch?.tasks?.[taskId]?.handoff;
  return typeof handoff === "string" && handoff ? handoff : null;
}

function taskCounts(state) {
  const { plan, orch } = loadOrchestration(state);
  const ids = taskIds(plan, orch);
  const counts = { pending: 0, running: 0, done: 0, failed: 0 };
  for (const id of ids) {
    const status = taskStatus(orch, id);
    counts[status] = (counts[status] || 0) + 1;
  }
  return { ids, counts };
}

function singleLine(value) {
  return String(value === null || value === undefined ? "" : value).replace(/\r?\n/g, " ").trim();
}

function cmdStart(args, root) {
  // 缺 --plan 属于前置门失败（任务约定 start 缺 plan 返回 1），不是普通用法错误。
  if (!args.plan || !String(args.plan).trim()) return gateFailure(args, "plan", "start 需要 --plan PATH");

  const pluginRoot = resolvePluginRoot();
  const orchestrate = pluginScript(pluginRoot, "orchestrate.mjs");
  const planPath = resolveFromRoot(root, args.plan);
  if (!fs.existsSync(planPath) || !fs.statSync(planPath).isFile()) {
    return gateFailure(args, "validate", `plan 文件不存在：${planPath}`);
  }

  // 硬门 (a)：plan 必须通过 orchestrate 的结构与 eligibility 校验。
  const validate = runNode(orchestrate, ["validate", "--plan", planPath], root);
  if (validate.status !== 0) return gateFailure(args, "validate", formatChildFailure(validate));

  // 硬门 (b)：给了 issues 且目录存在时必须通过 tickets-check；目录不存在则记录跳过。
  const notes = [];
  let issuesPath = null;
  if (args.issues) {
    issuesPath = resolveFromRoot(root, args.issues);
    const exists = fs.existsSync(issuesPath);
    if (exists && fs.statSync(issuesPath).isDirectory()) {
      const ticketsCheck = pluginScript(pluginRoot, "tickets-check.mjs");
      const checked = runNode(ticketsCheck, ["--root", root, "--issues", issuesPath], root);
      if (checked.status !== 0) return gateFailure(args, "tickets-check", formatChildFailure(checked));
    } else {
      const text = `issues 目录不存在，跳过 tickets-check：${issuesPath}`;
      log(text);
      notes.push({ kind: "skip-issues", text, at: new Date().toISOString() });
    }
  }

  // 硬门 (c)：存在未闭环的重修状态时先让人闭环，避免 autopilot 带病运行。
  const reworkStateFile = path.join(root, ".super-code", "rework", "state.json");
  if (fs.existsSync(reworkStateFile)) {
    const rework = readJsonSafe(reworkStateFile);
    const status = rework && typeof rework.status === "string" ? rework.status : "unreadable";
    if (status !== "resolved") {
      return gateFailure(args, "rework", `存在未闭环的重修状态（status=${status}）；请先用 rework.mjs verify/resolve 闭环`);
    }
  }

  const existing = readState(root);
  if (existing && existing.status === "running" && !args.force) {
    return refuse(args, "autopilot 已在 running；如确需重启请加 --force");
  }

  const workspace = args.workspace
    ? resolveFromRoot(root, args.workspace)
    : path.join(root, ...DEFAULT_WORKSPACE_REL);
  if (!fs.existsSync(path.join(workspace, "state.json"))) {
    const init = runNode(orchestrate, ["init", "--plan", planPath, "--workspace", workspace], root);
    if (init.status !== 0) return gateFailure(args, "init", formatChildFailure(init));
  }

  const at = new Date().toISOString();
  const state = {
    schema: SCHEMA,
    status: "running",
    phase: "dispatch",
    plan: planPath,
    workspace,
    issues: issuesPath,
    budget_tokens: args.budgetTokens,
    spent_tokens: 0,
    rounds: 0,
    max_rounds: args.maxRounds,
    rulings: [],
    deferred: [],
    notes,
    final_reviewed: false,
    started_at: at,
    updated_at: at,
  };
  saveState(root, state);
  emit(args, { ok: true, ...state }, [
    "autopilot: 已启动",
    `  plan: ${planPath}`,
    `  workspace: ${workspace}`,
    `  budget: ${budgetText(state)}`,
    `  max_rounds: ${state.max_rounds}`,
    ...notes.map((note) => `  note: ${note.text}`),
  ].join("\n"));
  return 0;
}

function cmdStatus(args, root) {
  const state = readState(root);
  if (!state) {
    emit(args, null, "autopilot: 尚无状态");
    return 0;
  }
  const { ids, counts } = taskCounts(state);
  const { plan } = loadOrchestration(state);
  const lines = [
    `autopilot: ${state.status}`,
    ...(plan && typeof plan.goal === "string" && plan.goal.trim() ? [`  goal: ${plan.goal}`] : []),
    `  phase: ${state.phase || "-"}`,
    `  plan: ${state.plan}`,
    `  workspace: ${state.workspace}`,
    `  rounds: ${state.rounds} / ${state.max_rounds}`,
    `  budget: ${budgetText(state)}`,
    `  final_reviewed: ${state.final_reviewed}`,
  ];
  if (state.stopped_reason) lines.push(`  stopped_reason: ${state.stopped_reason}`);
  if (ids.length > 0) {
    lines.push(`  tasks: ${ids.length}（pending ${counts.pending} / running ${counts.running} / done ${counts.done} / failed ${counts.failed}）`);
  }
  emit(args, state, lines.join("\n"));
  return 0;
}

function nextHuman(result) {
  switch (result.action) {
    case "done":
      return "下一步：已完成";
    case "stopped":
      return `已停止：${result.reason}`;
    case "stop":
      return `建议停止：${result.reason}`;
    case "rework":
      return `需要重修：${result.task}（${result.reason}）`;
    case "dispatch":
      return `下一步：派发 ${result.tasks.join("、")}`;
    case "monitor":
      return `等待：监控 ${result.tasks.join("、")}`;
    case "final-review":
      return "下一步：最终评审";
    case "blocked":
      return `受阻：${result.reason}`;
    default:
      return JSON.stringify(result);
  }
}

function cmdNext(args, root) {
  const state = needState(root);
  if (state.status !== "running") {
    const result = state.status === "done"
      ? { action: "done" }
      : { action: "stopped", reason: state.stopped_reason || state.status };
    emit(args, result, nextHuman(result));
    return 0;
  }

  if (typeof state.budget_tokens === "number" && state.spent_tokens >= state.budget_tokens) {
    const result = { action: "stop", reason: "budget exceeded" };
    emit(args, result, nextHuman(result));
    return 0;
  }
  if (state.rounds >= state.max_rounds) {
    const result = { action: "stop", reason: "max rounds" };
    emit(args, result, nextHuman(result));
    return 0;
  }

  const { plan, orch } = loadOrchestration(state);
  const ids = taskIds(plan, orch);
  if (ids.length === 0) {
    const result = { action: "blocked", reason: "orchestration plan/state 不存在或没有任务" };
    emit(args, result, nextHuman(result));
    return 0;
  }

  const failed = ids.filter((id) => taskStatus(orch, id) === "failed");
  if (failed.length > 0) {
    const taskId = failed[0];
    const note = orch?.tasks?.[taskId]?.note;
    const result = {
      action: "rework",
      task: taskId,
      reason: typeof note === "string" && note ? note : "task failed",
    };
    emit(args, result, nextHuman(result));
    return 0;
  }

  // 选择调用 orchestrate.mjs next 而不是自行判断 blockedBy：依赖满足还包含
  // verifier 门与 maxConcurrency/租约语义，复用调度器可避免第二套实现漂移。
  const pluginRoot = resolvePluginRoot();
  const orchestrate = pluginScript(pluginRoot, "orchestrate.mjs");
  const scheduled = runNode(orchestrate, ["next", "--workspace", state.workspace], root);
  if (scheduled.status !== 0) {
    const result = { action: "blocked", reason: `orchestrate next 失败：${formatChildFailure(scheduled)}` };
    emit(args, result, nextHuman(result));
    return 0;
  }
  let parsed = null;
  try {
    parsed = JSON.parse(scheduled.stdout);
  } catch {
    const result = { action: "blocked", reason: "orchestrate next 输出不是合法 JSON" };
    emit(args, result, nextHuman(result));
    return 0;
  }
  const runnable = Array.isArray(parsed.runnable) ? parsed.runnable.map((item) => item.id) : [];
  if (runnable.length > 0) {
    const result = { action: "dispatch", tasks: runnable };
    emit(args, result, nextHuman(result));
    return 0;
  }

  const running = ids.filter((id) => taskStatus(orch, id) === "running");
  if (running.length > 0) {
    const result = { action: "monitor", tasks: running };
    emit(args, result, nextHuman(result));
    return 0;
  }

  const allDone = ids.every((id) => taskStatus(orch, id) === "done");
  if (allDone) {
    if (!state.final_reviewed) {
      const result = { action: "final-review" };
      emit(args, result, nextHuman(result));
      return 0;
    }
    state.status = "done";
    state.updated_at = new Date().toISOString();
    saveState(root, state);
    const result = { action: "done" };
    emit(args, result, nextHuman(result));
    return 0;
  }

  const result = { action: "blocked", reason: "没有可调度的任务，且没有运行中的任务" };
  emit(args, result, nextHuman(result));
  return 0;
}

function cmdRecord(args, root) {
  if (!args.task || !String(args.task).trim()) throw new UsageError("record 需要 --task ID");
  if (!["done", "failed"].includes(args.result)) throw new UsageError("--result 必须是 done 或 failed");
  const state = needState(root);
  if (state.status !== "running") return refuse(args, `autopilot 当前状态为 ${state.status}，不能记录结果`);

  const pluginRoot = resolvePluginRoot();
  const orchestrate = pluginScript(pluginRoot, "orchestrate.mjs");
  const argv = ["record", "--workspace", state.workspace, "--task", args.task, "--status", args.result];
  if (args.handoff) {
    // 相对 handoff 先按 root 解析；找不到时再按 orchestration 工作区解析，
    // 方便直接传 handoffs/<id>.md。
    let handoffPath = resolveFromRoot(root, args.handoff);
    if (!fs.existsSync(handoffPath)) {
      const inWorkspace = path.resolve(state.workspace, args.handoff);
      if (fs.existsSync(inWorkspace)) handoffPath = inWorkspace;
    }
    argv.push("--handoff", handoffPath);
  }
  if (Array.isArray(args.changedFiles) && args.changedFiles.length > 0) {
    argv.push("--changed-files", args.changedFiles.join(","));
  }
  if (args.note) argv.push("--note", args.note);

  const child = runNode(orchestrate, argv, root);
  if (child.status !== 0) {
    const reason = formatChildFailure(child);
    if (args.json) emit(args, { ok: false, reason });
    else log(`orchestrate record 被拒绝：${reason}`);
    return 1;
  }

  const at = new Date().toISOString();
  state.rounds += 1;
  state.updated_at = at;
  if (args.result === "failed") {
    const text = args.note ? String(args.note) : "任务失败，待重修";
    // 失败既写入 notes 供巡检，也进入 deferred 供 report 的 Deferred 列表呈现。
    state.notes.push({ kind: "task-failed", task: args.task, text, at });
    state.deferred.push({ kind: "task-failed", task: args.task, text: `任务 ${args.task} 失败：${text}`, at });
  }
  saveState(root, state);
  emit(args, {
    ok: true,
    task: args.task,
    result: args.result,
    rounds: state.rounds,
    updated_at: at,
  }, `已记录：${args.task} -> ${args.result}（rounds=${state.rounds}）`);
  return 0;
}

function cmdRuling(args, root) {
  if (!args.text || !String(args.text).trim()) throw new UsageError("ruling 需要 --text");
  if (!args.why || !String(args.why).trim()) throw new UsageError("ruling 需要 --why");
  const state = needState(root);
  const entry = {
    text: String(args.text),
    why: String(args.why),
    cost: args.cost === null ? null : String(args.cost),
    at: new Date().toISOString(),
  };
  state.rulings.push(entry);
  state.updated_at = entry.at;
  saveState(root, state);
  emit(args, { ok: true, ruling: entry, total: state.rulings.length }, `已记录裁决：${entry.text}`);
  return 0;
}

function cmdDefer(args, root) {
  if (!args.text || !String(args.text).trim()) throw new UsageError("defer 需要 --text");
  const state = needState(root);
  const entry = { text: String(args.text), at: new Date().toISOString() };
  state.deferred.push(entry);
  state.updated_at = entry.at;
  saveState(root, state);
  emit(args, { ok: true, deferred: entry, total: state.deferred.length }, `已记录暂缓：${entry.text}`);
  return 0;
}

function cmdBudget(args, root) {
  if (args.spent !== null && args.add !== null) throw new UsageError("--spent 与 --add 只能二选一");
  const state = needState(root);
  if (args.spent !== null) state.spent_tokens = args.spent;
  else if (args.add !== null) state.spent_tokens += args.add;
  state.updated_at = new Date().toISOString();
  saveState(root, state);
  emit(args, {
    ok: true,
    budget_tokens: state.budget_tokens,
    spent_tokens: state.spent_tokens,
  }, `预算：${budgetText(state)}`);
  return 0;
}

function cmdStop(args, root) {
  if (!args.reason || !String(args.reason).trim()) throw new UsageError("stop 需要 --reason");
  const state = needState(root);
  state.status = "stopped";
  state.stopped_reason = String(args.reason);
  state.updated_at = new Date().toISOString();
  saveState(root, state);
  emit(args, {
    ok: true,
    status: state.status,
    stopped_reason: state.stopped_reason,
  }, `autopilot: 已停止（${state.stopped_reason}）`);
  return 0;
}

function cmdFinal(args, root) {
  const state = needState(root);
  state.final_reviewed = true;
  state.updated_at = new Date().toISOString();
  saveState(root, state);
  emit(args, { ok: true, final_reviewed: true }, "autopilot: 最终评审已标记完成");
  return 0;
}

function cmdReport(args, root) {
  const state = needState(root);
  const { plan, orch } = loadOrchestration(state);
  const ids = taskIds(plan, orch);
  const tasks = ids.map((id) => ({
    id,
    status: taskStatus(orch, id),
    handoff: taskHandoff(orch, id),
  }));
  const goal = plan && typeof plan.goal === "string" && plan.goal.trim() ? plan.goal : "(未知)";
  const generatedAt = new Date().toISOString();
  const lines = [
    "# Autopilot Report",
    "",
    `- Goal: ${singleLine(goal)}`,
    `- Status: ${state.status}`,
    `- Phase: ${state.phase || "-"}`,
    `- Budget: ${budgetText(state)}`,
    `- Rounds: ${state.rounds} / ${state.max_rounds}`,
    `- Final reviewed: ${state.final_reviewed}`,
    `- Started: ${state.started_at}`,
    `- Updated: ${state.updated_at}`,
    `- Generated: ${generatedAt}`,
    "",
    "## Tasks",
    "",
    "| ID | Status | Handoff |",
    "| --- | --- | --- |",
    ...tasks.map((task) => `| ${singleLine(task.id)} | ${singleLine(task.status)} | ${singleLine(task.handoff || "-")} |`),
    "",
    "## Rulings",
    "",
    ...(state.rulings.length > 0
      ? state.rulings.map((ruling) => `- ${singleLine(ruling.text)}（why: ${singleLine(ruling.why || "-")}；cost: ${singleLine(ruling.cost === null || ruling.cost === undefined ? "-" : ruling.cost)}）@ ${singleLine(ruling.at)}`)
      : ["- （无）"]),
    "",
    "## Deferred",
    "",
    ...(state.deferred.length > 0
      ? state.deferred.map((item) => `- ${singleLine(item.text)} @ ${singleLine(item.at)}`)
      : ["- （无）"]),
    "",
  ];
  const filePath = reportPath(root);
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, lines.join("\n"), "utf8");

  const payload = {
    ok: true,
    path: filePath,
    status: state.status,
    tasks,
    rulings: state.rulings,
    deferred: state.deferred,
    budget: {
      budget_tokens: state.budget_tokens,
      spent_tokens: state.spent_tokens,
    },
  };
  emit(args, payload, `report: ${filePath}`);
  return 0;
}

export function main(argv = process.argv.slice(2)) {
  let args;
  try {
    args = parseArgs(argv);
  } catch (err) {
    if (err instanceof UsageError) {
      log(`${err.message}\n`);
      log(usage());
      return 2;
    }
    throw err;
  }
  if (args.help || !args.command) {
    process.stdout.write(`${usage()}\n`);
    return 0;
  }

  try {
    const root = resolveRoot(args);
    switch (args.command) {
      case "start": return cmdStart(args, root);
      case "status": return cmdStatus(args, root);
      case "next": return cmdNext(args, root);
      case "record": return cmdRecord(args, root);
      case "ruling": return cmdRuling(args, root);
      case "defer": return cmdDefer(args, root);
      case "budget": return cmdBudget(args, root);
      case "stop": return cmdStop(args, root);
      case "final": return cmdFinal(args, root);
      case "report": return cmdReport(args, root);
      default:
        throw new UsageError(`未知子命令：${args.command}`);
    }
  } catch (err) {
    if (err instanceof UsageError) {
      log(`${err.message}\n`);
      log(usage());
      return 2;
    }
    if (err instanceof RefusedError) {
      log(`拒绝：${err.message}`);
      return 1;
    }
    if (err instanceof SyntaxError) {
      log(`JSON 解析失败：${err.message}`);
      return 2;
    }
    log(`意外错误：${err && err.stack ? err.stack : err}`);
    return 2;
  }
}

const invokedDirectly =
  Boolean(process.argv[1]) && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (invokedDirectly) {
  process.exitCode = main();
}
