#!/usr/bin/env node
/**
 * test-autopilot.mjs — scripts/autopilot.mjs 的 fixture 测试。
 *
 * 用 node:test + node:assert/strict，在临时目录里验证无人值守薄状态机：
 * start 前置门与初始化、重复 start 与 --force、next 的
 * dispatch/monitor/rework/final-review/done/stop 分支、record 的轮次与
 * orchestration 回写、ruling/defer/budget/stop/final/report 的写入与报告内容，
 * 以及 --json 单行可解析和非法子命令退出码。测试结束清理临时目录，
 * 不污染源目录。
 *
 * 用法：node --test scripts/test-autopilot.mjs
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const pluginRoot = path.resolve(here, "..");
const script = path.join(pluginRoot, "scripts", "autopilot.mjs");
const orchestrate = path.join(pluginRoot, "scripts", "orchestrate.mjs");

const ELIGIBILITY = {
  userOptedIn: true,
  specConfirmed: true,
  seamConfirmed: true,
  ticketGraphConfirmed: true,
  independentWork: true,
  acceptHigherCost: true,
  finalReviewOwner: "human",
};

const PLAN = {
  schema: 2,
  goal: "实现退款状态",
  integrationBranch: "feature/refund",
  maxConcurrency: 2,
  eligibility: ELIGIBILITY,
  tasks: [
    { id: "T1", type: "worker", scopedGoal: "实现退款核心", acceptance: ["单测通过"], blockedBy: [] },
    { id: "T2", type: "verifier", verifies: "T1", scopedGoal: "独立核对退款", acceptance: ["逐条核对"], blockedBy: ["T1"] },
  ],
};

function makeRoot() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "sc-"));
}

function cleanup(dir) {
  fs.rmSync(dir, { recursive: true, force: true });
}

function run(args) {
  const result = spawnSync(process.execPath, [script, ...args], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    timeout: 60000,
  });
  let json = null;
  try { json = JSON.parse(String(result.stdout || "").trim() || "null"); } catch { /* 交给断言 */ }
  return {
    code: typeof result.status === "number" ? result.status : 2,
    json,
    stdout: String(result.stdout || ""),
    stderr: String(result.stderr || ""),
  };
}

function runOrchestrate(args) {
  const result = spawnSync(process.execPath, [orchestrate, ...args], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    timeout: 60000,
  });
  let json = null;
  try { json = JSON.parse(String(result.stdout || "").trim() || "null"); } catch { /* 交给断言 */ }
  return {
    code: typeof result.status === "number" ? result.status : 2,
    json,
    stdout: String(result.stdout || ""),
    stderr: String(result.stderr || ""),
  };
}

function assertSingleLineJson(result) {
  assert.equal(result.code, 0, result.stderr);
  const lines = result.stdout.trim().split(/\r?\n/);
  assert.equal(lines.length, 1, `--json 应输出单行，实际：${result.stdout}`);
  assert.notEqual(result.json, null);
}

function writePlan(dir, overrides = {}) {
  const plan = { ...PLAN, ...overrides };
  const filePath = path.join(dir, "plan.json");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(filePath, `${JSON.stringify(plan, null, 2)}\n`, "utf8");
  return filePath;
}

function startProject(dir, extra = []) {
  const planPath = writePlan(dir);
  const result = run(["start", "--root", dir, "--plan", planPath, "--json", ...extra]);
  assert.equal(result.code, 0, result.stderr);
  return { planPath, result };
}

function stateOf(dir) {
  const filePath = path.join(dir, ".super-code", "autopilot", "state.json");
  return fs.existsSync(filePath) ? JSON.parse(fs.readFileSync(filePath, "utf8")) : null;
}

function workspaceOf(dir) {
  return path.join(dir, ".super-code", "orchestration");
}

function orchStateOf(dir) {
  const filePath = path.join(workspaceOf(dir), "state.json");
  return fs.existsSync(filePath) ? JSON.parse(fs.readFileSync(filePath, "utf8")) : null;
}

function writeHandoff(dir, taskId) {
  const filePath = path.join(workspaceOf(dir), "handoffs", `${taskId}.md`);
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, `# ${taskId} handoff\n\n已完成。\n`, "utf8");
  return filePath;
}

function claim(dir, taskId) {
  const result = runOrchestrate(["claim", "--workspace", workspaceOf(dir), "--task", taskId, "--owner", "tester"]);
  assert.equal(result.code, 0, result.stderr);
}

test("start 缺 plan 退出 1", () => {
  const dir = makeRoot();
  try {
    const result = run(["start", "--root", dir, "--json"]);
    assert.equal(result.code, 1);
    assert.equal(result.json.ok, false);
    assert.equal(result.json.gate, "plan");
  } finally {
    cleanup(dir);
  }
});

test("start 在 validate 失败时退出 1", () => {
  const dir = makeRoot();
  try {
    const planPath = path.join(dir, "plan.json");
    fs.writeFileSync(planPath, JSON.stringify({ schema: 1, goal: "", tasks: [] }), "utf8");
    const result = run(["start", "--root", dir, "--plan", planPath, "--json"]);
    assert.equal(result.code, 1);
    assert.equal(result.json.ok, false);
    assert.equal(result.json.gate, "validate");
    assert.equal(stateOf(dir), null);
  } finally {
    cleanup(dir);
  }
});

test("start 成功并初始化 orchestration", () => {
  const dir = makeRoot();
  try {
    const planPath = writePlan(dir);
    const result = run(["start", "--root", dir, "--plan", planPath, "--budget-tokens", "1000", "--max-rounds", "5", "--json"]);
    assertSingleLineJson(result);
    assert.equal(result.json.ok, true);
    assert.equal(result.json.status, "running");
    assert.equal(result.json.phase, "dispatch");

    const state = stateOf(dir);
    assert.equal(state.schema, "super-code.autopilot.v1");
    assert.equal(state.status, "running");
    assert.equal(state.phase, "dispatch");
    assert.equal(state.plan, planPath);
    assert.equal(state.workspace, workspaceOf(dir));
    assert.equal(state.issues, null);
    assert.equal(state.budget_tokens, 1000);
    assert.equal(state.spent_tokens, 0);
    assert.equal(state.rounds, 0);
    assert.equal(state.max_rounds, 5);
    assert.deepEqual(state.rulings, []);
    assert.deepEqual(state.deferred, []);
    assert.equal(state.final_reviewed, false);
    assert.ok(state.started_at);
    assert.equal(state.started_at, state.updated_at);

    assert.ok(fs.existsSync(path.join(workspaceOf(dir), "plan.json")));
    assert.ok(fs.existsSync(path.join(workspaceOf(dir), "state.json")));
    assert.ok(fs.existsSync(path.join(workspaceOf(dir), "handoffs")));
    const orch = orchStateOf(dir);
    assert.equal(orch.schema, 2);
    assert.equal(orch.tasks.T1.status, "pending");
    assert.equal(orch.tasks.T2.status, "pending");

    const status = run(["status", "--root", dir, "--json"]);
    assertSingleLineJson(status);
    assert.equal(status.json.status, "running");
  } finally {
    cleanup(dir);
  }
});

test("重复 start 拒绝，--force 允许重置", () => {
  const dir = makeRoot();
  try {
    const planPath = startProject(dir).planPath;
    const ruling = run(["ruling", "--root", dir, "--text", "旧裁决", "--why", "测试"]);
    assert.equal(ruling.code, 0, ruling.stderr);

    const again = run(["start", "--root", dir, "--plan", planPath, "--json"]);
    assert.equal(again.code, 1);
    assert.equal(again.json.ok, false);
    assert.match(String(again.json.reason), /running/);
    assert.equal(stateOf(dir).rulings.length, 1);

    const forced = run(["start", "--root", dir, "--plan", planPath, "--force", "--json"]);
    assert.equal(forced.code, 0, forced.stderr);
    const state = stateOf(dir);
    assert.equal(state.status, "running");
    assert.equal(state.rounds, 0);
    assert.deepEqual(state.rulings, []);
  } finally {
    cleanup(dir);
  }
});

test("--issues 目录不存在时写 note 跳过；tickets-check 失败则拒绝", () => {
  const dir = makeRoot();
  try {
    const planPath = writePlan(dir);
    const missing = path.join(dir, "missing-issues");
    const skipped = run(["start", "--root", dir, "--plan", planPath, "--issues", missing, "--json"]);
    assert.equal(skipped.code, 0, skipped.stderr);
    const state = stateOf(dir);
    assert.equal(state.issues, missing);
    assert.equal(state.notes.length, 1);
    assert.equal(state.notes[0].kind, "skip-issues");
    assert.match(state.notes[0].text, /跳过 tickets-check/);
  } finally {
    cleanup(dir);
  }

  const dir2 = makeRoot();
  try {
    const planPath = writePlan(dir2);
    const issues = path.join(dir2, "issues");
    fs.mkdirSync(issues, { recursive: true });
    fs.writeFileSync(path.join(issues, "01-broken.md"), "# 坏的 ticket\n", "utf8");
    const failed = run(["start", "--root", dir2, "--plan", planPath, "--issues", issues, "--json"]);
    assert.equal(failed.code, 1);
    assert.equal(failed.json.gate, "tickets-check");
    assert.equal(stateOf(dir2), null);
  } finally {
    cleanup(dir2);
  }
});

test("rework 状态未闭环时拒绝 start，resolved 后允许", () => {
  const dir = makeRoot();
  try {
    const planPath = writePlan(dir);
    const reworkFile = path.join(dir, ".super-code", "rework", "state.json");
    fs.mkdirSync(path.dirname(reworkFile), { recursive: true });
    fs.writeFileSync(reworkFile, JSON.stringify({ schema: "super-code.rework.v1", status: "active" }), "utf8");
    const refused = run(["start", "--root", dir, "--plan", planPath, "--json"]);
    assert.equal(refused.code, 1);
    assert.equal(refused.json.gate, "rework");

    fs.writeFileSync(reworkFile, JSON.stringify({ schema: "super-code.rework.v1", status: "resolved" }), "utf8");
    const allowed = run(["start", "--root", dir, "--plan", planPath, "--json"]);
    assert.equal(allowed.code, 0, allowed.stderr);
  } finally {
    cleanup(dir);
  }
});

test("next：pending → dispatch，claimed → monitor", () => {
  const dir = makeRoot();
  try {
    startProject(dir);
    const dispatch = run(["next", "--root", dir, "--json"]);
    assertSingleLineJson(dispatch);
    assert.deepEqual(dispatch.json, { action: "dispatch", tasks: ["T1"] });

    claim(dir, "T1");
    const monitor = run(["next", "--root", dir, "--json"]);
    assertSingleLineJson(monitor);
    assert.deepEqual(monitor.json, { action: "monitor", tasks: ["T1"] });

    const human = run(["next", "--root", dir]);
    assert.equal(human.code, 0);
    assert.match(human.stdout, /监控/);
  } finally {
    cleanup(dir);
  }
});

test("next：failed → rework，失败原因来自 note", () => {
  const dir = makeRoot();
  try {
    startProject(dir);
    claim(dir, "T1");
    const recorded = run(["record", "--root", dir, "--task", "T1", "--result", "failed", "--note", "单测失败", "--json"]);
    assertSingleLineJson(recorded);
    assert.equal(recorded.json.rounds, 1);

    const next = run(["next", "--root", dir, "--json"]);
    assertSingleLineJson(next);
    assert.deepEqual(next.json, { action: "rework", task: "T1", reason: "单测失败" });

    const state = stateOf(dir);
    assert.ok(state.deferred.some((item) => item.task === "T1" && /单测失败/.test(item.text)));
    assert.ok(state.notes.some((item) => item.task === "T1" && item.text === "单测失败"));

    const report = run(["report", "--root", dir, "--json"]);
    assertSingleLineJson(report);
    assert.match(fs.readFileSync(report.json.path, "utf8"), /任务 T1 失败：单测失败/);
  } finally {
    cleanup(dir);
  }
});

test("record done 无 handoff 被 orchestrate 拒绝，轮次不变", () => {
  const dir = makeRoot();
  try {
    startProject(dir);
    claim(dir, "T1");
    const rejected = run(["record", "--root", dir, "--task", "T1", "--result", "done", "--json"]);
    assert.equal(rejected.code, 1);
    assert.equal(rejected.json.ok, false);
    assert.match(String(rejected.json.reason), /handoff/i);
    assert.equal(stateOf(dir).rounds, 0);
    assert.equal(orchStateOf(dir).tasks.T1.status, "running");
  } finally {
    cleanup(dir);
  }
});

test("record 成功：rounds+1 且 orchestration state 变化", () => {
  const dir = makeRoot();
  try {
    startProject(dir);
    claim(dir, "T1");
    const handoff = writeHandoff(dir, "T1");
    const before = orchStateOf(dir);
    const recorded = run(["record", "--root", dir, "--task", "T1", "--result", "done", "--handoff", handoff, "--json"]);
    assertSingleLineJson(recorded);
    assert.equal(recorded.json.task, "T1");
    assert.equal(recorded.json.result, "done");
    assert.equal(recorded.json.rounds, 1);

    const state = stateOf(dir);
    assert.equal(state.rounds, 1);
    assert.notEqual(state.updated_at, state.started_at);

    const after = orchStateOf(dir);
    assert.equal(after.tasks.T1.status, "done");
    assert.equal(after.tasks.T1.handoff, "handoffs/T1.md");
    assert.ok(after.version > before.version);
  } finally {
    cleanup(dir);
  }
});

test("全部 done → final-review → final → done", () => {
  const dir = makeRoot();
  try {
    startProject(dir);
    claim(dir, "T1");
    assert.equal(run(["record", "--root", dir, "--task", "T1", "--result", "done", "--handoff", writeHandoff(dir, "T1"), "--json"]).code, 0);
    claim(dir, "T2");
    const second = run(["record", "--root", dir, "--task", "T2", "--result", "done", "--handoff", writeHandoff(dir, "T2"), "--json"]);
    assert.equal(second.code, 0, second.stderr);
    assert.equal(stateOf(dir).rounds, 2);

    const next = run(["next", "--root", dir, "--json"]);
    assert.deepEqual(next.json, { action: "final-review" });

    const final = run(["final", "--root", dir, "--json"]);
    assert.equal(final.code, 0, final.stderr);
    assert.equal(final.json.final_reviewed, true);

    const done = run(["next", "--root", dir, "--json"]);
    assert.deepEqual(done.json, { action: "done" });
    assert.equal(stateOf(dir).status, "done");
    const after = run(["next", "--root", dir, "--json"]);
    assert.deepEqual(after.json, { action: "done" });
  } finally {
    cleanup(dir);
  }
});

test("budget 超限 → stop", () => {
  const dir = makeRoot();
  try {
    startProject(dir, ["--budget-tokens", "100"]);
    const add = run(["budget", "--root", dir, "--add", "40", "--json"]);
    assertSingleLineJson(add);
    assert.equal(add.json.spent_tokens, 40);
    assert.equal(run(["next", "--root", dir, "--json"]).json.action, "dispatch");

    const addMore = run(["budget", "--root", dir, "--add", "60", "--json"]);
    assert.equal(addMore.json.spent_tokens, 100);
    const stopped = run(["next", "--root", dir, "--json"]);
    assert.deepEqual(stopped.json, { action: "stop", reason: "budget exceeded" });

    const set = run(["budget", "--root", dir, "--spent", "5", "--json"]);
    assert.equal(set.json.spent_tokens, 5);
    assert.equal(run(["next", "--root", dir, "--json"]).json.action, "dispatch");
  } finally {
    cleanup(dir);
  }
});

test("rounds 达到 max_rounds → stop", () => {
  const dir = makeRoot();
  try {
    startProject(dir, ["--max-rounds", "1"]);
    claim(dir, "T1");
    const recorded = run(["record", "--root", dir, "--task", "T1", "--result", "done", "--handoff", writeHandoff(dir, "T1"), "--json"]);
    assert.equal(recorded.code, 0, recorded.stderr);
    const next = run(["next", "--root", dir, "--json"]);
    assert.deepEqual(next.json, { action: "stop", reason: "max rounds" });
  } finally {
    cleanup(dir);
  }
});

test("ruling/defer/budget/stop/final/report 写入与报告内容", () => {
  const dir = makeRoot();
  try {
    startProject(dir, ["--budget-tokens", "1000"]);
    const ruling = run(["ruling", "--root", dir, "--text", "采用方案 A", "--why", "成本更低", "--cost", "2h", "--json"]);
    assertSingleLineJson(ruling);
    assert.equal(ruling.json.total, 1);

    const deferred = run(["defer", "--root", dir, "--text", "性能优化延后", "--json"]);
    assertSingleLineJson(deferred);
    assert.equal(deferred.json.total, 1);

    const budget = run(["budget", "--root", dir, "--add", "250", "--json"]);
    assertSingleLineJson(budget);
    assert.equal(budget.json.spent_tokens, 250);

    const stopped = run(["stop", "--root", dir, "--reason", "手动暂停", "--json"]);
    assertSingleLineJson(stopped);
    assert.equal(stopped.json.status, "stopped");
    assert.equal(stopped.json.stopped_reason, "手动暂停");

    const final = run(["final", "--root", dir, "--json"]);
    assert.equal(final.code, 0, final.stderr);

    const state = stateOf(dir);
    assert.equal(state.status, "stopped");
    assert.equal(state.stopped_reason, "手动暂停");
    assert.equal(state.final_reviewed, true);
    assert.equal(state.rulings.length, 1);
    assert.equal(state.rulings[0].text, "采用方案 A");
    assert.equal(state.rulings[0].why, "成本更低");
    assert.equal(state.rulings[0].cost, "2h");
    assert.ok(state.rulings[0].at);
    assert.equal(state.deferred.length, 1);

    const next = run(["next", "--root", dir, "--json"]);
    assert.deepEqual(next.json, { action: "stopped", reason: "手动暂停" });

    const report = run(["report", "--root", dir, "--json"]);
    assertSingleLineJson(report);
    assert.equal(report.json.ok, true);
    assert.equal(report.json.status, "stopped");
    assert.equal(report.json.tasks.length, 2);
    assert.deepEqual(report.json.tasks[0], { id: "T1", status: "pending", handoff: null });
    assert.equal(report.json.rulings.length, 1);
    assert.equal(report.json.deferred.length, 1);
    assert.deepEqual(report.json.budget, { budget_tokens: 1000, spent_tokens: 250 });
    assert.ok(fs.existsSync(report.json.path));

    const content = fs.readFileSync(report.json.path, "utf8");
    assert.match(content, /^# Autopilot Report$/m);
    assert.match(content, /Goal: 实现退款状态/);
    assert.match(content, /Status: stopped/);
    assert.match(content, /Budget: 250 \/ 1000/);
    assert.match(content, /\| ID \| Status \| Handoff \|/);
    assert.match(content, /\| T1 \| pending \| - \|/);
    assert.match(content, /## Rulings/);
    assert.match(content, /采用方案 A（why: 成本更低；cost: 2h）/);
    assert.match(content, /## Deferred/);
    assert.match(content, /性能优化延后/);
    assert.match(content, /Generated: /);

    const human = run(["report", "--root", dir]);
    assert.equal(human.code, 0);
    assert.match(human.stdout, /report\.md/);
  } finally {
    cleanup(dir);
  }
});

test("status 无状态时输出 null 且退出 0", () => {
  const dir = makeRoot();
  try {
    const result = run(["status", "--root", dir, "--json"]);
    assert.equal(result.code, 0);
    assert.equal(result.stdout.trim(), "null");
  } finally {
    cleanup(dir);
  }
});

test("非法子命令与未知选项退出 2", () => {
  const dir = makeRoot();
  try {
    assert.equal(run(["bogus", "--root", dir]).code, 2);
    assert.equal(run(["status", "--root", dir, "--nope"]).code, 2);
  } finally {
    cleanup(dir);
  }
});

test("--help 输出用法", () => {
  const result = run(["--help"]);
  assert.equal(result.code, 0);
  assert.match(result.stdout, /autopilot\.mjs/);
  const sub = run(["next", "--help"]);
  assert.equal(sub.code, 0);
  assert.match(sub.stdout, /autopilot\.mjs/);
});
