#!/usr/bin/env node
/**
 * test-review-package.mjs — scripts/review-package.mjs 的 fixture 测试。
 *
 * 用 node:test + node:assert/strict，在临时目录 git init 并造两次 commit，
 * 验证打包内容（commit 与 diff）、截断、越界拒绝、非 git 仓库退出 2。
 * 测试结束清理临时目录，不污染源目录。
 *
 * 用法：node --test scripts/test-review-package.mjs
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, "..");
const script = path.join(root, "scripts", "review-package.mjs");

function git(dir, args) {
  const result = spawnSync("git", args, {
    cwd: dir,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    timeout: 30000,
    windowsHide: true,
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "SC Test",
      GIT_AUTHOR_EMAIL: "sc-test@example.invalid",
      GIT_COMMITTER_NAME: "SC Test",
      GIT_COMMITTER_EMAIL: "sc-test@example.invalid",
      GIT_CONFIG_NOSYSTEM: "1",
    },
  });
  if (result.status !== 0) {
    throw new Error(`git ${args.join(" ")} failed: ${result.stderr}`);
  }
  return result.stdout;
}

/** 临时 git 仓库：commit1 建文件，commit2 修改文件，返回 base/head sha。 */
function makeRepo() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sc-"));
  git(dir, ["init", "-q"]);
  git(dir, ["config", "user.name", "SC Test"]);
  git(dir, ["config", "user.email", "sc-test@example.invalid"]);
  git(dir, ["config", "commit.gpgsign", "false"]);
  fs.writeFileSync(path.join(dir, "app.txt"), "line one\nline two\n");
  git(dir, ["add", "."]);
  git(dir, ["commit", "-q", "-m", "feat: 初始提交"]);
  const base = git(dir, ["rev-parse", "HEAD"]).trim();
  fs.writeFileSync(path.join(dir, "app.txt"), "line one\nline two changed\nline three\n");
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

// Preserve the former default as an explicit output for existing callers.
test("打包 commit 与 diff 到默认 .scratch/review-package.md", () => {
  const { dir, base } = makeRepo();
  try {
    const legacy = '.scratch/review-package.md';
    const result = run(['--root', dir, '--base', base, '--out', legacy, '--json']);
    assert.equal(result.code, 0, result.stderr);
    assert.equal(result.json.path, legacy);
    const previous = fs.readFileSync(path.join(dir, legacy), 'utf8');
    assert.match(previous, /fix: 第二次提交/);
    assert.match(previous, /\+brand new/);
    const current = run(['--root', dir, '--base', base, '--json']);
    assert.equal(current.json.path, '.tmp/craft/review-package.md');
    assert.equal(fs.readFileSync(path.join(dir, legacy), 'utf8'), previous);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
  }
});

test('打包 commit 与 diff 到默认 .tmp/craft/review-package.md', () => {
  const { dir, base } = makeRepo();
  try {
    const result = run(["--root", dir, "--base", base, "--json"]);
    assert.equal(result.code, 0, result.stderr);
    assert.equal(result.json.ok, true);
    assert.equal(result.json.path, '.tmp/craft/review-package.md');
    assert.equal(result.json.truncated, false);
    assert.equal(result.json.commits, 1);
    assert.equal(result.json.files_changed, 2);
    assert.ok(result.json.bytes > 0);

    const out = fs.readFileSync(path.join(dir, '.tmp', 'craft', 'review-package.md'), 'utf8');
    assert.match(out, /# Review package/);
    assert.match(out, /fix: 第二次提交/);
    assert.match(out, /## Diff stat/);
    assert.match(out, /## Diff \(unified=10\)/);
    assert.match(out, /\+line three/);
    assert.match(out, /\+brand new/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
  }
});

test("--head 指定终点与 --out 自定义路径", () => {
  const { dir, base, head } = makeRepo();
  try {
    // 回到 base 再对比 base..head 的显式 head
    const result = run(["--root", dir, "--base", base, "--head", head, "--out", "out/pkg.md", "--json"]);
    assert.equal(result.code, 0, result.stderr);
    assert.equal(result.json.path, "out/pkg.md");
    assert.ok(fs.existsSync(path.join(dir, "out", "pkg.md")));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
  }
});

test("超过 --max-bytes 时截断并在文件头注明", () => {
  const { dir, base } = makeRepo();
  try {
    const full = run(["--root", dir, "--base", base, "--json"]);
    assert.equal(full.code, 0, full.stderr);
    const limit = 400;
    assert.ok(full.json.bytes > limit, "fixture 内容应大于截断阈值");

    const result = run(["--root", dir, "--base", base, "--max-bytes", String(limit), "--json"]);
    assert.equal(result.code, 0, result.stderr);
    assert.equal(result.json.truncated, true);
    assert.ok(result.json.bytes <= limit, `bytes=${result.json.bytes} 应 <= ${limit}`);

    const out = fs.readFileSync(path.join(dir, '.tmp', 'craft', 'review-package.md'), 'utf8');
    assert.match(out, /已截断/);
    assert.match(out, /--max-bytes=400/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
  }
});

test("--out 越出 root 时拒绝（退出 2），不写文件", () => {
  const { dir, base } = makeRepo();
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), "sc-"));
  try {
    const target = path.join(outside, "pkg.md");
    const result = run(["--root", dir, "--base", base, "--out", target]);
    assert.equal(result.code, 2);
    assert.equal(fs.existsSync(target), false);
    assert.equal(run(["--root", dir, "--base", base, "--out", path.join("..", "pkg.md")]).code, 2);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
    fs.rmSync(outside, { recursive: true, force: true });
  }
});

test("非 git 仓库退出 2", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sc-"));
  try {
    const result = run(["--root", dir, "--base", "HEAD"]);
    assert.equal(result.code, 2);
    assert.match(result.stderr, /不是 git 仓库/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
  }
});

test("base 不存在退出 2", () => {
  const { dir } = makeRepo();
  try {
    const result = run(["--root", dir, "--base", "no-such-ref"]);
    assert.equal(result.code, 2);
    assert.match(result.stderr, /不存在/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
  }
});

test("缺少 --base 退出 2；--max-bytes 非法退出 2；--help 输出用法", () => {
  const { dir } = makeRepo();
  try {
    assert.equal(run(["--root", dir]).code, 2);
    assert.equal(run(["--root", dir, "--base", "HEAD", "--max-bytes", "0"]).code, 2);
    const help = run(["--help"]);
    assert.equal(help.code, 0);
    assert.match(help.stdout, /review-package\.mjs/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
  }
});
