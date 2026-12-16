#!/usr/bin/env node
/**
 * test-stop.mjs — Stop 协调器 fixture 测试。
 *
 * 用假 hook 脚本验证：两个 block 只输出一个（loop 优先、另一条作为补充）、
 * 单个 block、无 block 放行、非 Stop 事件放行、脚本异常 fail-open。
 */

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, "..");
const stop = path.join(root, "hooks", "stop.mjs");

function fakeHook(tmp, name, decision) {
  const file = path.join(tmp, name);
  fs.writeFileSync(file, `#!/usr/bin/env node\nprocess.stdout.write(${JSON.stringify(JSON.stringify(decision))});\n`, "utf8");
  return file;
}

function run(payload, env = {}) {
  return execFileSync(process.execPath, [stop], {
    input: JSON.stringify(payload),
    encoding: "utf8",
    env: { ...process.env, ...env },
    stdio: ["pipe", "pipe", "ignore"],
  });
}

test("两个 block：只输出一个，loop 优先且保留质量门补充", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "sc-stop-"));
  try {
    const loop = fakeHook(tmp, "loop.mjs", { decision: "block", stopReason: "LOOP 第 2 轮" });
    const quality = fakeHook(tmp, "quality.mjs", { decision: "block", stopReason: "质量门失败：重修" });
    const out = JSON.parse(run({ hook_event_name: "Stop" }, {
      SC_STOP_LOOP_SCRIPT: loop,
      SC_STOP_QUALITY_SCRIPT: quality,
    }));
    assert.equal(out.decision, "block");
    assert.match(out.stopReason, /sc-loop 迭代/);
    assert.match(out.stopReason, /LOOP 第 2 轮/);
    assert.match(out.stopReason, /另需处理（质量门）/);
    assert.match(out.stopReason, /质量门失败：重修/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("单个质量门 block：主标签为质量门，无 loop 补充", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "sc-stop-"));
  try {
    const loop = fakeHook(tmp, "loop.mjs", { continue: true });
    const quality = fakeHook(tmp, "quality.mjs", { decision: "block", stopReason: "质量门失败" });
    const out = JSON.parse(run({ hook_event_name: "Stop" }, {
      SC_STOP_LOOP_SCRIPT: loop,
      SC_STOP_QUALITY_SCRIPT: quality,
    }));
    assert.equal(out.decision, "block");
    assert.match(out.stopReason, /质量门/);
    assert.doesNotMatch(out.stopReason, /另需处理/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("两个都放行：输出 continue", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "sc-stop-"));
  try {
    const loop = fakeHook(tmp, "loop.mjs", { continue: true });
    const quality = fakeHook(tmp, "quality.mjs", { continue: true });
    const out = JSON.parse(run({ hook_event_name: "Stop" }, {
      SC_STOP_LOOP_SCRIPT: loop,
      SC_STOP_QUALITY_SCRIPT: quality,
    }));
    assert.equal(out.continue, true);
    assert.equal(out.decision, undefined);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("非 Stop 事件直接放行，不调用子 hook", () => {
  const out = JSON.parse(run({ hook_event_name: "PreToolUse" }, {
    SC_STOP_LOOP_SCRIPT: "C:/nonexistent/loop.mjs",
    SC_STOP_QUALITY_SCRIPT: "C:/nonexistent/quality.mjs",
  }));
  assert.equal(out.continue, true);
});

test("子 hook 不存在时 fail-open", () => {
  const out = JSON.parse(run({ hook_event_name: "Stop" }, {
    SC_STOP_LOOP_SCRIPT: "C:/nonexistent/loop.mjs",
    SC_STOP_QUALITY_SCRIPT: "C:/nonexistent/quality.mjs",
  }));
  assert.equal(out.continue, true);
});
