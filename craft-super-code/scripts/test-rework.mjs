#!/usr/bin/env node
/**
 * test-rework.mjs — scripts/rework.mjs 的 fixture 测试。
 *
 * 用 node:test + node:assert/strict，在临时目录里跑状态机全流程，
 * verify 使用隔离的 Node 子进程，检查真实退出码。
 * 测试结束清理临时目录，不污染源目录。
 *
 * 用法：node --test scripts/test-rework.mjs
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import { resolveRuntimeStatePath } from "./lib/runtime-paths.mjs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, "..");
const script = path.join(root, "scripts", "rework.mjs");

function makeRoot() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "sc-"));
}

function run(args) {
  const result = spawnSync(process.execPath, [script, ...args], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    timeout: 30000,
  });
  let json = null;
  try { json = JSON.parse(result.stdout.trim() || "null"); } catch { /* 交给断言 */ }
  return { code: result.status, json, stdout: result.stdout, stderr: result.stderr };
}

function stateOf(dir) {
  const p = resolveRuntimeStatePath(dir, "rework", "state.json");
  return fs.existsSync(p) ? JSON.parse(fs.readFileSync(p, "utf8")) : null;
}

const START = ["start", "--reason", "质量门失败", "--command", "exit 1", "--exit-code", "1"];

test('retired or unrecognized rework state cannot supply completion evidence', t => {
  const dir = makeRoot();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.mkdirSync(path.join(dir, '.super-code/rework'), { recursive: true });
  const state = path.join(dir, '.super-code/rework/state.json');
  const fake = JSON.stringify({ schema: 'unknown', status: 'verified_pending_evidence' });
  fs.writeFileSync(state, fake);
  const result = run(['resolve', '--root', dir, '--verified', '--evidence', 'placeholder', '--json']);
  assert.notEqual(result.code, 0);
  assert.equal(stateOf(dir), null);
  assert.equal(fs.readFileSync(state, 'utf8'), fake);
});

test("start 写入 active 状态并含完整字段", () => {
  const dir = makeRoot();
  try {
    const result = run([...START, "--root", dir, "--gate", "quality", "--data", '{"created_at":"2026-01-01T00:00:00.000Z"}']);
    assert.equal(result.code, 0, result.stderr);
    const state = stateOf(dir);
    assert.equal(state.schema, "super-code.rework.v1");
    assert.equal(state.status, "active");
    assert.equal(state.gate, "quality");
    assert.equal(state.reason, "质量门失败");
    assert.equal(state.command, "exit 1");
    assert.equal(state.exit_code, 1);
    assert.equal(state.attempts, 0);
    assert.equal(state.max_attempts, 3);
    assert.equal(state.created_at, "2026-01-01T00:00:00.000Z");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("start 缺少必填参数时退出 2", () => {
  const dir = makeRoot();
  try {
    const result = run(["start", "--root", dir, "--gate", "quality"]);
    assert.equal(result.code, 2);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("attempt 追加记录并递增计数", () => {
  const dir = makeRoot();
  try {
    run([...START, "--root", dir, "--gate", "quality", "--max-attempts", "2", "--data", '{"created_at":"t0"}']);
    const result = run(["attempt", "--root", dir, "--note", "修了语法", "--data", '{"at":"t1"}']);
    assert.equal(result.code, 0, result.stderr);
    const state = stateOf(dir);
    assert.equal(state.attempts, 1);
    assert.equal(state.history.at(-1).note, "修了语法");
    assert.equal(state.history.at(-1).at, "t1");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("attempt 超过 max_attempts 则拒绝（退出 1）", () => {
  const dir = makeRoot();
  try {
    run([...START, "--root", dir, "--gate", "quality", "--max-attempts", "1"]);
    assert.equal(run(["attempt", "--root", dir, "--note", "第一次"]).code, 0);
    const second = run(["attempt", "--root", dir, "--note", "第二次"]);
    assert.equal(second.code, 1);
    assert.match(String(second.json.reason || ""), /人工介入/);
    assert.equal(stateOf(dir).attempts, 1);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("verify 失败时 attempts++ 且退出 1", () => {
  const dir = makeRoot();
  try {
    run([...START, "--root", dir, "--gate", "quality"]);
    const forged = run(['verify', '--root', dir, '--data', '{"forced_exit":0}']);
    assert.equal(forged.code, 2);
    assert.equal(stateOf(dir).status, 'active');
    const result = run(['verify', '--root', dir, '--command', 'node -e "process.exit(3)"']);
    assert.equal(result.code, 1);
    const state = stateOf(dir);
    assert.equal(state.status, "verify_failed");
    assert.equal(state.attempts, 1);
    assert.equal(state.history.at(-1).exit_code, 3);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("start→verify→resolve 全流程，resolve 后归档且状态清空", () => {
  const dir = makeRoot();
  try {
    assert.equal(run([...START, "--root", dir, "--gate", "quality"]).code, 0);
    const verified = run(["verify", "--root", dir, "--command", "node --version", "--data", '{"at":"t2"}']);
    assert.equal(verified.code, 0, verified.stderr);
    assert.equal(verified.json.status, "verified_pending_evidence");
    assert.equal(stateOf(dir).status, "verified_pending_evidence");

    const resolved = run(["resolve", "--root", dir, "--verified", "--evidence", "CI 全绿 #123", "--data", '{"at":"t3"}']);
    assert.equal(resolved.code, 0, resolved.stderr);
    assert.equal(resolved.json.status, "resolved");
    assert.equal(stateOf(dir), null);

    const archive = resolveRuntimeStatePath(dir, "rework", "archive");
    const files = fs.readdirSync(archive).filter((f) => f.endsWith(".json"));
    assert.equal(files.length, 1);
    const archived = JSON.parse(fs.readFileSync(path.join(archive, files[0]), "utf8"));
    assert.equal(archived.status, "resolved");
    assert.equal(archived.evidence, "CI 全绿 #123");

    const status = run(["status", "--root", dir, "--json"]);
    assert.equal(status.code, 0);
    assert.equal(status.json, null);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("resolve 无 evidence 时拒绝，状态不变", () => {
  const dir = makeRoot();
  try {
    run([...START, "--root", dir, "--gate", "quality"]);
    run(["verify", "--root", dir, "--command", "node --version"]);
    const rejected = run(["resolve", "--root", dir, "--verified", "--evidence", "   "]);
    assert.equal(rejected.code, 1);
    assert.equal(stateOf(dir).status, "verified_pending_evidence");

    const noFlag = run(["resolve", "--root", dir, "--evidence", "证据"]);
    assert.equal(noFlag.code, 1);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("resolve 未经 verify 拒绝", () => {
  const dir = makeRoot();
  try {
    run([...START, "--root", dir, "--gate", "quality"]);
    const rejected = run(["resolve", "--root", dir, "--verified", "--evidence", "证据"]);
    assert.equal(rejected.code, 1);
    assert.equal(stateOf(dir).status, "active");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("无状态 status 退出 0 输出 null", () => {
  const dir = makeRoot();
  try {
    const result = run(["status", "--root", dir, "--json"]);
    assert.equal(result.code, 0);
    assert.equal(result.stdout.trim(), "null");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("--help 输出用法", () => {
  const result = run(["--help"]);
  assert.equal(result.code, 0);
  assert.match(result.stdout, /rework\.mjs/);
});
