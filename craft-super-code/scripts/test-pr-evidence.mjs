#!/usr/bin/env node
/**
 * test-pr-evidence.mjs — scripts/pr-evidence.mjs 的 fixture 测试。
 *
 * 用 node:test + node:assert/strict，在临时 git 仓库里生成回执并验证字段，
 * 覆盖 --verify 一致通过 / 改动后失败、越界拒绝、非 git 仓库、命令失败。
 * 测试结束清理临时目录，不污染源目录。
 *
 * 用法：node --test scripts/test-pr-evidence.mjs
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, "..");
const script = path.join(root, "scripts", "pr-evidence.mjs");

function git(dir, args) {
  const result = spawnSync("git", args, {
    cwd: dir,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    timeout: 30000,
    windowsHide: true,
  });
  if (result.status !== 0) throw new Error(`git ${args.join(" ")} failed: ${result.stderr}`);
  return result.stdout;
}

/** 临时 git 仓库：commit1 建文件，commit2 修改文件，返回 base/head sha。 */
function makeRepo() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sc-"));
  git(dir, ["init", "-q"]);
  git(dir, ["config", "user.name", "SC Test"]);
  git(dir, ["config", "user.email", "sc-test@example.invalid"]);
  git(dir, ["config", "commit.gpgsign", "false"]);
  fs.writeFileSync(path.join(dir, "app.txt"), "line one\n");
  git(dir, ["add", "."]);
  git(dir, ["commit", "-q", "-m", "feat: 初始提交"]);
  const base = git(dir, ["rev-parse", "HEAD"]).trim();
  fs.writeFileSync(path.join(dir, "app.txt"), "line one changed\n");
  fs.writeFileSync(path.join(dir, "added.txt"), "brand new\n");
  git(dir, ["add", "."]);
  git(dir, ["commit", "-q", "-m", "fix: 第二次提交"]);
  const head = git(dir, ["rev-parse", "HEAD"]).trim();
  return { dir, base, head };
}

function run(args) {
  const result = spawnSync(process.execPath, [script, ...args], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    timeout: 60000,
  });
  let json = null;
  try { json = JSON.parse(result.stdout.trim() || "null"); } catch { /* 交给断言 */ }
  return { code: result.status, json, stdout: result.stdout, stderr: result.stderr };
}

function readReceipt(dir, rel = path.join(".super-code", "pr-evidence.json")) {
  return JSON.parse(fs.readFileSync(path.join(dir, rel), "utf8"));
}

function sha256(text) {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

/** 用与脚本相同的方式执行命令，取实际输出；避免依赖各平台 shell 的细节。 */
function capture(dir, command) {
  const result = spawnSync(command, {
    shell: true,
    cwd: dir,
    encoding: "utf8",
    timeout: 30000,
    maxBuffer: 8 * 1024 * 1024,
    windowsHide: true,
  });
  return { stdout: String(result.stdout || ""), stderr: String(result.stderr || "") };
}

test("生成回执：schema、head/tree/base、changed_files、命令哈希", () => {
  const { dir, base, head } = makeRepo();
  try {
    const result = run([
      "--root", dir, "--base", base,
      "--command", "echo hello-stdout",
      "--command", "echo hello-stderr 1>&2",
      "--json",
    ]);
    assert.equal(result.code, 0, result.stderr);
    assert.equal(result.json.ok, true);
    assert.equal(result.json.path, ".super-code/pr-evidence.json");
    assert.equal(result.json.commands, 2);

    const receipt = readReceipt(dir);
    assert.equal(receipt.schema, "super-code.pr-evidence.v1");
    assert.equal(receipt.head, head);
    assert.equal(receipt.tree, git(dir, ["rev-parse", "HEAD^{tree}"]).trim());
    assert.equal(receipt.base, base);
    assert.deepEqual([...receipt.changed_files].sort(), ["added.txt", "app.txt"]);
    assert.match(receipt.generated_at, /^\d{4}-\d{2}-\d{2}T/);

    assert.equal(receipt.commands.length, 2);
    const [first, second] = receipt.commands;
    assert.equal(first.command, "echo hello-stdout");
    assert.equal(first.exit_code, 0);
    assert.equal(typeof first.duration_ms, "number");
    assert.ok(first.duration_ms >= 0);
    const firstExpected = capture(dir, "echo hello-stdout");
    assert.equal(first.stdout_sha256, sha256(firstExpected.stdout));
    assert.match(firstExpected.stdout, /hello-stdout/);
    assert.equal(first.stderr_sha256, sha256(firstExpected.stderr));
    const secondExpected = capture(dir, "echo hello-stderr 1>&2");
    assert.match(secondExpected.stderr, /hello-stderr/);
    assert.equal(second.stderr_sha256, sha256(secondExpected.stderr));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 4 });
  }
});

test("命令非零退出：回执照写，进程退出 1", () => {
  const { dir, base } = makeRepo();
  try {
    const result = run(["--root", dir, "--base", base, "--command", "exit 3", "--json"]);
    assert.equal(result.code, 1);
    assert.equal(result.json.ok, false);
    const receipt = readReceipt(dir);
    assert.equal(receipt.commands[0].exit_code, 3);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 4 });
  }
});

test("--verify 与当前仓库一致时通过（退出 0）", () => {
  const { dir, base } = makeRepo();
  try {
    assert.equal(run(["--root", dir, "--base", base, "--command", "echo ok"]).code, 0);
    const verified = run(["--root", dir, "--verify", ".super-code/pr-evidence.json", "--json"]);
    assert.equal(verified.code, 0, verified.stderr);
    assert.equal(verified.json.ok, true);
    assert.deepEqual(verified.json.problems, []);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 4 });
  }
});

test("--verify 在仓库改动后失败（退出 1）", () => {
  const { dir, base } = makeRepo();
  try {
    assert.equal(run(["--root", dir, "--base", base]).code, 0);
    fs.writeFileSync(path.join(dir, "app.txt"), "changed after receipt\n");
    git(dir, ["add", "."]);
    git(dir, ["commit", "-q", "-m", "chore: 回执之后的新提交"]);
    const verified = run(["--root", dir, "--verify", ".super-code/pr-evidence.json", "--json"]);
    assert.equal(verified.code, 1);
    assert.equal(verified.json.ok, false);
    assert.ok(verified.json.problems.some((p) => p.includes("head 不一致")));
    assert.ok(verified.json.problems.some((p) => p.includes("tree 不一致")));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 4 });
  }
});

test("--out 越出 root 时拒绝（退出 2），不写文件", () => {
  const { dir, base } = makeRepo();
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), "sc-"));
  try {
    const target = path.join(outside, "receipt.json");
    const result = run(["--root", dir, "--base", base, "--out", target]);
    assert.equal(result.code, 2);
    assert.equal(fs.existsSync(target), false);
    assert.equal(run(["--root", dir, "--base", base, "--out", path.join("..", "receipt.json")]).code, 2);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 4 });
    fs.rmSync(outside, { recursive: true, force: true, maxRetries: 4 });
  }
});

test("非 git 仓库退出 2；base 不存在退出 2", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sc-"));
  try {
    const notRepo = run(["--root", dir]);
    assert.equal(notRepo.code, 2);
    assert.match(notRepo.stderr, /不是 git 仓库/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 4 });
  }
  const repo = makeRepo();
  try {
    const badBase = run(["--root", repo.dir, "--base", "no-such-ref"]);
    assert.equal(badBase.code, 2);
    assert.match(badBase.stderr, /不存在/);
  } finally {
    fs.rmSync(repo.dir, { recursive: true, force: true, maxRetries: 4 });
  }
});

test("单 commit 仓库默认 base 用空树；--verify 缺文件退出 2；--help 输出用法", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sc-"));
  try {
    git(dir, ["init", "-q"]);
    git(dir, ["config", "user.name", "SC Test"]);
    git(dir, ["config", "user.email", "sc-test@example.invalid"]);
    git(dir, ["config", "commit.gpgsign", "false"]);
    fs.writeFileSync(path.join(dir, "a.txt"), "a\n");
    git(dir, ["add", "."]);
    git(dir, ["commit", "-q", "-m", "only commit"]);

    const result = run(["--root", dir, "--json"]);
    assert.equal(result.code, 0, result.stderr);
    const receipt = readReceipt(dir);
    assert.equal(receipt.base, "4b825dc642cb6eb9a060e54bf8d69288fbee4904");
    assert.deepEqual(receipt.changed_files, ["a.txt"]);

    assert.equal(run(["--root", dir, "--verify", "missing.json"]).code, 2);

    const help = run(["--help"]);
    assert.equal(help.code, 0);
    assert.match(help.stdout, /pr-evidence\.mjs/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 4 });
  }
});
