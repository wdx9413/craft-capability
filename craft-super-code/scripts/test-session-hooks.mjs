#!/usr/bin/env node
/**
 * test-session-hooks.mjs — hooks/{bash-audit,session-end,subagent-stop}.mjs 的 fixture 测试。
 *
 * 全部在临时目录运行；账本写入也落在临时 root 下，不污染源目录。
 *
 * 用法：node --test scripts/test-session-hooks.mjs
 */

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const packRoot = path.resolve(here, "..");
const hook = (name) => path.join(packRoot, "hooks", name);

function run(name, payload, env = {}) {
  const out = execFileSync(process.execPath, [hook(name)], {
    input: JSON.stringify(payload),
    encoding: "utf8",
    env: { ...process.env, ...env },
    stdio: ["pipe", "pipe", "ignore"],
  });
  return JSON.parse(out.trim() || "{}");
}

function tmpRoot() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "sc-"));
}

function ledgerLines(root) {
  const file = path.join(root, ".super-code", "ledger.tsv");
  if (!fs.existsSync(file)) return [];
  return fs.readFileSync(file, "utf8").split(/\r?\n/).filter(Boolean);
}

test("bash-audit：敏感命令写账本，日常命令不写", () => {
  const root = tmpRoot();
  try {
    const sensitive = run("bash-audit.mjs", {
      hook_event_name: "PostToolUse", tool_name: "Bash", cwd: root,
      tool_input: { command: "git commit -m wip" }, tool_response: { exit_code: 0 },
    });
    assert.equal(sensitive.continue, true);
    const lines = ledgerLines(root);
    assert.equal(lines.length, 1);
    assert.match(lines[0], /git commit/);

    run("bash-audit.mjs", { hook_event_name: "PostToolUse", tool_name: "Bash", cwd: root, tool_input: { command: "ls -la" } });
    assert.equal(ledgerLines(root).length, 1);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("bash-audit：畸形输入 fail-open", () => {
  const out = execFileSync(process.execPath, [hook("bash-audit.mjs")], {
    input: "not-json", encoding: "utf8", stdio: ["pipe", "pipe", "ignore"],
  });
  assert.equal(JSON.parse(out.trim()).continue, true);
});

test("session-end：记收尾摘要且保留活动交接", () => {
  const root = tmpRoot();
  try {
    fs.mkdirSync(path.join(root, ".super-code"), { recursive: true });
    fs.writeFileSync(path.join(root, ".super-code", "handoff-index.json"), JSON.stringify({ status: "active", path: ".scratch/h.md" }));
    const out = run("session-end.mjs", { hook_event_name: "SessionEnd", cwd: root, reason: "prompt_input_exit" });
    assert.equal(out.continue, true);
    const lines = ledgerLines(root);
    assert.equal(lines.length, 1);
    assert.match(lines[0], /session end/);
    assert.match(lines[0], /活动交接保留/);
    // 交接索引必须仍在（续作输入）。
    assert.ok(fs.existsSync(path.join(root, ".super-code", "handoff-index.json")));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("subagent-stop：running 任务缺交接时提示；strict 时 block", () => {
  const root = tmpRoot();
  try {
    const ws = path.join(root, ".super-code", "orchestration");
    fs.mkdirSync(ws, { recursive: true });
    fs.writeFileSync(path.join(ws, "state.json"), JSON.stringify({
      schema: "super-code.orchestration-state.v1", version: 1, goal: "g",
      tasks: { t1: { status: "running", handoff: null, changedFiles: [] } },
    }));
    const advisory = run("subagent-stop.mjs", { hook_event_name: "SubagentStop", cwd: root });
    assert.equal(advisory.decision, undefined);
    assert.match(advisory.reason || "", /t1/);

    const strict = run("subagent-stop.mjs", { hook_event_name: "SubagentStop", cwd: root }, { SC_SUBAGENT_STOP_STRICT: "true" });
    assert.equal(strict.decision, "block");
    assert.match(strict.reason, /交接/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("subagent-stop：无编排状态时放行", () => {
  const root = tmpRoot();
  try {
    const out = run("subagent-stop.mjs", { hook_event_name: "SubagentStop", cwd: root });
    assert.equal(out.continue, true);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
