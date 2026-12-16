#!/usr/bin/env node
/**
 * test-quality-gate.mjs — hooks/quality-gate.mjs 的 fixture 测试。
 *
 * 用 node:test + node:assert/strict，在临时目录里放一份假的
 * quality-gates.mjs（输出失败并以非零退出）来验证拦截行为，
 * 不会真的运行项目的质量检查。测试结束清理临时目录，不污染源目录。
 *
 * 用法：node --test scripts/test-quality-gate.mjs
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, "..");
const hook = path.join(root, "hooks", "quality-gate.mjs");

function makeProject() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "sc-"));
  const project = path.join(tmp, "project");
  fs.mkdirSync(path.join(project, "scripts"), { recursive: true });
  return { tmp, project };
}

function write(filePath, content) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content);
}

function runHook(input, project, env = {}) {
  const result = spawnSync(process.execPath, [hook, JSON.stringify(input)], {
    encoding: "utf8",
    stdio: ["pipe", "pipe", "pipe"],
    env: {
      ...process.env,
      SC_ROOT: project,
      SC_QUALITY_GATE_ENABLED: "true",
      SC_QUALITY_GATE_MODE: "all",
      ...env,
    },
    timeout: 30000,
  });
  let json = null;
  try { json = JSON.parse(result.stdout.trim() || "{}"); } catch { /* 解析失败由断言发现 */ }
  return { code: result.status, json, stdout: result.stdout, stderr: result.stderr };
}

function fakeGates(project, { exitCode = 1, output = "Summary: 0/3 passed, 3 failed, 0 skipped — FAIL" } = {}) {
  const script = path.join(project, "scripts", "quality-gates.mjs");
  const body = [
    `process.stdout.write(${JSON.stringify(output + "\n")});`,
    `process.stderr.write(${JSON.stringify("fake stderr\n")});`,
    `process.exit(${exitCode});`,
    "",
  ].join("\n");
  write(script, body);
  return script;
}

function policy(project, checks) {
  write(path.join(project, ".super-code", "policy.json"), JSON.stringify({ checks }));
}

test("非 Stop 事件直接放行，不执行质量门", () => {
  const { tmp, project } = makeProject();
  try {
    fakeGates(project);
    policy(project, { fast: ["exit 0"] });
    const result = runHook({ hook_event_name: "PreToolUse", cwd: project }, project);
    assert.equal(result.code, 0);
    assert.equal(result.json.continue, true);
    assert.equal(result.json.decision, undefined);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("policy 缺失时 advisory 放行", () => {
  const { tmp, project } = makeProject();
  try {
    const result = runHook({ hook_event_name: "Stop", cwd: project }, project);
    assert.equal(result.code, 0);
    assert.equal(result.json.continue, true);
    assert.match(String(result.json.reason || ""), /未接入质量门/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("policy 无 fast/full 命令时 advisory 放行", () => {
  const { tmp, project } = makeProject();
  try {
    policy(project, { docs: ["echo docs"], fast: ["# TODO"] });
    const result = runHook({ hook_event_name: "Stop", cwd: project }, project);
    assert.equal(result.code, 0);
    assert.equal(result.json.continue, true);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("SC_QUALITY_GATE_ENABLED=false 时不拦截", () => {
  const { tmp, project } = makeProject();
  try {
    fakeGates(project);
    policy(project, { fast: ["exit 1"] });
    const result = runHook({ hook_event_name: "Stop", cwd: project }, project, { SC_QUALITY_GATE_ENABLED: "false" });
    assert.equal(result.code, 0);
    assert.equal(result.json.continue, true);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("质量门通过时输出 continue", () => {
  const { tmp, project } = makeProject();
  try {
    fakeGates(project, { exitCode: 0, output: "Summary: 3/3 passed, 0 failed — PASS" });
    policy(project, { fast: ["echo ok"] });
    const result = runHook({ hook_event_name: "Stop", cwd: project }, project);
    assert.equal(result.code, 0);
    assert.equal(result.json.continue, true);
    assert.equal(result.json.decision, undefined);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("质量门失败时 block 且包含重修指令与失败信息", () => {
  const { tmp, project } = makeProject();
  try {
    fakeGates(project);
    policy(project, { fast: ["exit 1"] });
    const result = runHook({ hook_event_name: "Stop", cwd: project }, project);
    assert.equal(result.code, 0);
    assert.equal(result.json.decision, "block");
    const reason = String(result.json.reason || "");
    assert.match(reason, /3 failed/);
    assert.match(reason, /退出码 1/);
    assert.match(reason, /node scripts\/rework\.mjs start/);
    assert.match(reason, /--gate quality/);
    assert.match(reason, /--command/);
    assert.match(reason, /verify 闭环/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("输出末尾 800 字截断保留在 reason 中", () => {
  const { tmp, project } = makeProject();
  try {
    const marker = "TAIL_MARKER_12345";
    const long = `${"x".repeat(4000)}\n${marker}`;
    fakeGates(project, { exitCode: 2, output: long });
    policy(project, { full: ["exit 2"] });
    const result = runHook({ hook_event_name: "Stop", cwd: project }, project);
    assert.equal(result.json.decision, "block");
    const reason = String(result.json.reason || "");
    assert.ok(reason.includes(marker));
    assert.ok(reason.length < 1000 + 800);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("--help 输出用法文本", () => {
  const result = spawnSync(process.execPath, [hook, "--help"], { encoding: "utf8" });
  assert.equal(result.status, 0);
  assert.match(result.stdout, /quality-gate\.mjs/);
});
