#!/usr/bin/env node
/**
 * test-ddl-post.mjs — hooks/ddl-post.mjs 的 fixture 测试。
 *
 * 验证：非 .sql 写入放行；坏 SQL 产生 additionalContext 且不阻断；好 SQL 放行；
 * 畸形输入 fail-open。全部在临时目录运行。
 *
 * 用法：node --test scripts/test-ddl-post.mjs
 */

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const hook = path.join(path.resolve(here, ".."), "hooks", "ddl-post.mjs");

function run(payload) {
  const out = execFileSync(process.execPath, [hook], {
    input: JSON.stringify(payload),
    encoding: "utf8",
    stdio: ["pipe", "pipe", "ignore"],
  });
  return JSON.parse(out.trim() || "{}");
}

const BAD_SQL = `CREATE TABLE orders (\n  id BIGINT NOT NULL AUTO_INCREMENT\n) ENGINE=MyISAM;\n`;
const GOOD_SQL = `CREATE TABLE \`orders\` (\n  \`id\` BIGINT UNSIGNED NOT NULL AUTO_INCREMENT COMMENT '主键',\n  \`created_at\` DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP COMMENT '创建',\n  PRIMARY KEY (\`id\`)\n) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COMMENT='订单';\n`;

test("非 .sql 写入放行", () => {
  const out = run({ hook_event_name: "PostToolUse", tool_name: "Write", tool_input: { file_path: "src/app.ts" } });
  assert.equal(out.continue, true);
});

test("坏 SQL 反馈违规但不阻断", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "sc-"));
  try {
    const file = path.join(root, "orders.sql");
    fs.writeFileSync(file, BAD_SQL);
    const out = run({ hook_event_name: "PostToolUse", tool_name: "Write", cwd: root, tool_input: { file_path: file } });
    assert.equal(out.hookSpecificOutput?.hookEventName, "PostToolUse");
    assert.match(out.hookSpecificOutput?.additionalContext || "", /DDL 规范扫描/);
    assert.match(out.hookSpecificOutput?.additionalContext || "", /table\.engine|column\./);
    assert.equal(out.decision, undefined);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("好 SQL 放行", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "sc-"));
  try {
    const file = path.join(root, "orders.sql");
    fs.writeFileSync(file, GOOD_SQL);
    const out = run({ hook_event_name: "PostToolUse", tool_name: "Write", cwd: root, tool_input: { file_path: file } });
    assert.equal(out.continue, true);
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
    assert.equal(JSON.parse(out.trim()).continue, true);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
