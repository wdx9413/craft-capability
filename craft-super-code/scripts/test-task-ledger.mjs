#!/usr/bin/env node
/**
 * test-task-ledger.mjs — scripts/task-ledger.mjs 的 fixture 测试。
 *
 * 用 node:test + node:assert/strict，在临时目录里验证 append-only TSV 账本：
 * add/list/show、字段转义、越界 --file 拒绝、非法 kind、两次 add 保留旧行。
 * 测试结束清理临时目录，不污染源目录。
 *
 * 用法：node --test scripts/test-task-ledger.mjs
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { resolveRuntimeStatePath } from "./lib/runtime-paths.mjs";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, "..");
const script = path.join(root, "scripts", "task-ledger.mjs");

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

function ledgerLines(dir, rel = "ledger.tsv") {
  const p = path.isAbsolute(rel) ? rel : (rel.startsWith("custom") ? path.resolve(dir, rel) : resolveRuntimeStatePath(dir, rel));
  return fs.existsSync(p) ? fs.readFileSync(p, "utf8").split(/\r?\n/).filter(Boolean) : [];
}

const ADD = ["add", "--kind", "decision", "--what", "采用方案 A", "--why", "成本更低"];

test("add 追加一行七列 TSV，list 可读回", () => {
  const dir = makeRoot();
  try {
    const added = run([...ADD, "--root", dir, "--ticket", "SC-12", "--evidence", "bench.md", "--result", "accepted", "--json"]);
    assert.equal(added.code, 0, added.stderr);
    assert.equal(added.json.ok, true);
    assert.equal(added.json.entry.kind, "decision");
    assert.equal(added.json.entry.ticket, "SC-12");

    const lines = ledgerLines(dir);
    assert.equal(lines.length, 1);
    const cols = lines[0].split("\t");
    assert.equal(cols.length, 7);
    assert.match(cols[0], /^\d{4}-\d{2}-\d{2}T/);
    assert.deepEqual(cols.slice(1), ["decision", "SC-12", "采用方案 A", "成本更低", "bench.md", "accepted"]);

    const listed = run(["list", "--root", dir, "--json"]);
    assert.equal(listed.code, 0, listed.stderr);
    assert.equal(listed.json.length, 1);
    assert.equal(listed.json[0].what, "采用方案 A");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("字段内 tab / 换行替换为空格，保证一行一条", () => {
  const dir = makeRoot();
  try {
    const result = run([
      "add", "--root", dir, "--kind", "evidence",
      "--what", "第一行\t带 tab\n第二行", "--why", "原因\r\n换行",
      "--json",
    ]);
    assert.equal(result.code, 0, result.stderr);
    assert.equal(result.json.entry.what, "第一行 带 tab 第二行");
    assert.equal(result.json.entry.why, "原因 换行");
    const lines = ledgerLines(dir);
    assert.equal(lines.length, 1);
    assert.equal(lines[0].split("\t").length, 7);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("--file 越出 root 时拒绝（退出 2），不写文件", () => {
  const dir = makeRoot();
  const outside = makeRoot();
  try {
    const target = path.join(outside, "ledger.tsv");
    const result = run([...ADD, "--root", dir, "--file", target]);
    assert.equal(result.code, 2);
    assert.equal(fs.existsSync(target), false);
    assert.equal(ledgerLines(dir).length, 0);

    const viaDotDot = run([...ADD, "--root", dir, "--file", path.join("..", "escaped.tsv")]);
    assert.equal(viaDotDot.code, 2);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(outside, { recursive: true, force: true });
  }
});

test("--file 在 root 内可指定其他路径", () => {
  const dir = makeRoot();
  try {
    const result = run([...ADD, "--root", dir, "--file", "custom/ledger.tsv", "--json"]);
    assert.equal(result.code, 0, result.stderr);
    assert.equal(ledgerLines(dir, "custom/ledger.tsv").length, 1);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("非法 kind 退出 2", () => {
  const dir = makeRoot();
  try {
    const result = run(["add", "--root", dir, "--kind", "gossip", "--what", "x", "--why", "y"]);
    assert.equal(result.code, 2);
    assert.match(result.stderr, /--kind/);
    assert.equal(ledgerLines(dir).length, 0);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("缺少 --what / --why 退出 2", () => {
  const dir = makeRoot();
  try {
    assert.equal(run(["add", "--root", dir, "--kind", "decision", "--why", "y"]).code, 2);
    assert.equal(run(["add", "--root", dir, "--kind", "decision", "--what", "x"]).code, 2);
    assert.equal(ledgerLines(dir).length, 0);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("两次 add 保留旧行（append-only，永不改写历史）", () => {
  const dir = makeRoot();
  try {
    assert.equal(run([...ADD, "--root", dir]).code, 0);
    const first = ledgerLines(dir)[0];
    assert.equal(run([...ADD, "--root", dir, "--what", "采用方案 B"]).code, 0);
    const lines = ledgerLines(dir);
    assert.equal(lines.length, 2);
    assert.equal(lines[0], first);
    assert.match(lines[1], /采用方案 B/);

    const shown = run(["show", "--root", dir, "--last", "1", "--json"]);
    assert.equal(shown.code, 0, shown.stderr);
    assert.equal(shown.json.length, 1);
    assert.equal(shown.json[0].what, "采用方案 B");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("show 需要 --last，list 空账本不报错", () => {
  const dir = makeRoot();
  try {
    assert.equal(run(["show", "--root", dir]).code, 2);
    const empty = run(["list", "--root", dir, "--json"]);
    assert.equal(empty.code, 0);
    assert.deepEqual(empty.json, []);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("--root 不存在退出 2；--help 输出用法", () => {
  const result = run(["list", "--root", path.join(os.tmpdir(), "sc-definitely-missing-root")]);
  assert.equal(result.code, 2);
  const help = run(["--help"]);
  assert.equal(help.code, 0);
  assert.match(help.stdout, /task-ledger\.mjs/);
});
