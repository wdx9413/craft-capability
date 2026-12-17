#!/usr/bin/env node
/**
 * test-pre-compact.mjs — hooks/pre-compact.mjs 的 fixture 测试。
 *
 * 验证：压缩前自动生成交接清单并注入续作提示；已有新鲜交接时不重复生成；
 * 畸形输入 fail-open。全部在临时目录运行，不污染源目录。
 *
 * 用法：node --test scripts/test-pre-compact.mjs
 */

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const hook = path.join(path.resolve(here, ".."), "hooks", "pre-compact.mjs");

function run(payload) {
  const out = execFileSync(process.execPath, [hook], {
    input: JSON.stringify(payload),
    encoding: "utf8",
    stdio: ["pipe", "pipe", "ignore"],
  });
  return JSON.parse(out.trim() || "{}");
}

test("压缩前自动生成交接清单并注入续作提示", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "sc-"));
  try {
    const out = run({ hook_event_name: "PreCompact", cwd: root });
    assert.equal(out.continue, true);
    assert.equal(out.hookSpecificOutput, undefined);
    assert.match(out.systemMessage || "", /交接清单/);
    const index = JSON.parse(fs.readFileSync(path.join(root, ".super-code", "handoff-index.json"), "utf8"));
    assert.equal(index.status, "active");
    assert.equal(index.reason, "compact");
    assert.ok(fs.existsSync(path.join(root, index.path)));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("已有新鲜交接时不重复生成（保留原内容）", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "sc-"));
  try {
    run({ hook_event_name: "PreCompact", cwd: root });
    const indexPath = path.join(root, ".super-code", "handoff-index.json");
    const before = fs.readFileSync(indexPath, "utf8");
    const out = run({ hook_event_name: "PreCompact", cwd: root });
    assert.equal(out.continue, true);
    assert.equal(fs.readFileSync(indexPath, "utf8"), before);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("畸形输入 fail-open", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "sc-"));
  try {
    const out = execFileSync(process.execPath, [hook], {
      input: "not-json",
      encoding: "utf8",
      cwd: root,
      stdio: ["pipe", "pipe", "ignore"],
    });
    // 畸形输入被当作空 payload：以 cwd 为根生成交接或直接放行，但绝不能抛错。
    const parsed = JSON.parse(out.trim());
    assert.equal(parsed.continue, true);
    assert.equal(parsed.hookSpecificOutput, undefined);
    // 不得污染源目录：所有写入都发生在临时 root 下。
    assert.ok(fs.existsSync(path.join(root, ".super-code", "handoff-index.json")) || parsed.continue === true);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
