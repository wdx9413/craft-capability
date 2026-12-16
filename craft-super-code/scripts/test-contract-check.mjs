#!/usr/bin/env node
/**
 * test-contract-check.mjs — scripts/contract-check.mjs 的 fixture 测试。
 *
 * 用 node:test + node:assert/strict，在临时目录构造 contract.json 与
 * 配套文件，覆盖：无文件跳过、file 满足/缺失/反向、command 通过/失败/超时、
 * pattern 匹配/未匹配/反向、非法 schema exit 2、用法错误。
 * 结束清理临时目录，不污染源目录。
 *
 * 用法：node --test scripts/test-contract-check.mjs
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
const script = path.join(root, "scripts", "contract-check.mjs");

function makeRoot() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "sc-"));
}

function writeContract(dir, value, raw = null) {
  const contractDir = path.join(dir, ".super-code");
  fs.mkdirSync(contractDir, { recursive: true });
  const p = path.join(contractDir, "contract.json");
  fs.writeFileSync(p, raw ?? JSON.stringify(value, null, 2));
  return p;
}

function run(args) {
  const result = spawnSync(process.execPath, [script, ...args], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    timeout: 120000,
  });
  let json = null;
  try { json = JSON.parse(result.stdout.trim() || "null"); } catch { /* 交给断言 */ }
  return { code: result.status, json, stdout: result.stdout, stderr: result.stderr };
}

test("无 contract.json 时跳过 exit 0，输出 {ok:true,skipped:true}", () => {
  const dir = makeRoot();
  try {
    const result = run(["--root", dir, "--json"]);
    assert.equal(result.code, 0, result.stderr);
    assert.deepEqual(result.json, { ok: true, skipped: true });
    const plain = run(["--root", dir]);
    assert.equal(plain.code, 0);
    assert.match(plain.stdout, /跳过|skipped/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("file 存在性：满足 / 缺失 / exists:false 反向", () => {
  const dir = makeRoot();
  try {
    fs.mkdirSync(path.join(dir, "dist"), { recursive: true });
    fs.writeFileSync(path.join(dir, "dist", "app.js"), "// ok");

    writeContract(dir, {
      schema: "super-code.contract.v1",
      requires: [
        { file: "dist/app.js" },
        { file: "dist/missing.js", exists: false },
      ],
    });
    const pass = run(["--root", dir, "--json"]);
    assert.equal(pass.code, 0, pass.stderr);
    assert.equal(pass.json.checked, 2);
    assert.deepEqual(pass.json.unmet, []);

    writeContract(dir, {
      schema: "super-code.contract.v1",
      requires: [{ file: "dist/nope.js" }],
    });
    const missing = run(["--root", dir, "--json"]);
    assert.equal(missing.code, 1);
    assert.equal(missing.json.unmet.length, 1);
    assert.equal(missing.json.unmet[0].type, "file");
    assert.match(missing.json.unmet[0].reason, /应存在但缺失/);

    writeContract(dir, {
      schema: "super-code.contract.v1",
      requires: [{ file: "dist/app.js", exists: false }],
    });
    const reverse = run(["--root", dir, "--json"]);
    assert.equal(reverse.code, 1);
    assert.match(reverse.json.unmet[0].reason, /不应存在但存在/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("command：退出码 0 通过，非 0 失败并给出原因", () => {
  const dir = makeRoot();
  try {
    writeContract(dir, {
      schema: "super-code.contract.v1",
      requires: [{ command: "node -e \"process.exit(0)\"" }],
    });
    const pass = run(["--root", dir, "--json"]);
    assert.equal(pass.code, 0, pass.stderr);
    assert.equal(pass.json.checked, 1);

    writeContract(dir, {
      schema: "super-code.contract.v1",
      requires: [{ command: "node -e \"console.error('boom'); process.exit(3)\"" }],
    });
    const fail = run(["--root", dir, "--json"]);
    assert.equal(fail.code, 1);
    assert.equal(fail.json.unmet[0].type, "command");
    assert.match(fail.json.unmet[0].reason, /exit 3/);
    assert.match(fail.json.unmet[0].reason, /boom/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("command timeout_ms 生效：超时命令判失败", async () => {
  const dir = makeRoot();
  try {
    // 子进程忙等约 1.2s；timeout_ms=200 应判超时失败。等待其自然退出以便清理。
    writeContract(dir, {
      schema: "super-code.contract.v1",
      requires: [{ command: "node -e \"const t=Date.now(); while(Date.now()-t<1200){}\"", timeout_ms: 200 }],
    });
    const result = run(["--root", dir, "--json"]);
    assert.equal(result.code, 1);
    assert.equal(result.json.unmet[0].type, "command");
  } finally {
    // Windows 上被杀掉的 shell 子进程释放目录句柄有延迟，稍候再清理
    await new Promise((resolve) => setTimeout(resolve, 1500));
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
});

test("pattern：** / * 匹配，未匹配失败，exists:false 反向", () => {
  const dir = makeRoot();
  try {
    fs.mkdirSync(path.join(dir, "src", "sub"), { recursive: true });
    fs.writeFileSync(path.join(dir, "src", "a.ts"), "export {}");
    fs.writeFileSync(path.join(dir, "src", "sub", "b.ts"), "export {}");

    writeContract(dir, {
      schema: "super-code.contract.v1",
      requires: [
        { pattern: "src/**/*.ts" },
        { pattern: "src/*.ts" },
        { pattern: "**/*.ts" },
      ],
    });
    const pass = run(["--root", dir, "--json"]);
    assert.equal(pass.code, 0, pass.stderr);
    assert.equal(pass.json.checked, 3);

    // **/ 可匹配零层目录：仅顶层 src/a.ts 存在时 src/**/*.ts 也应满足
    fs.rmSync(path.join(dir, "src", "sub"), { recursive: true, force: true });
    writeContract(dir, {
      schema: "super-code.contract.v1",
      requires: [{ pattern: "src/**/*.ts" }],
    });
    const topLevel = run(["--root", dir, "--json"]);
    assert.equal(topLevel.code, 0, topLevel.stdout);

    writeContract(dir, {
      schema: "super-code.contract.v1",
      requires: [{ pattern: "dist/**/*.js" }],
    });
    const noMatch = run(["--root", dir, "--json"]);
    assert.equal(noMatch.code, 1);
    assert.equal(noMatch.json.unmet[0].type, "pattern");
    assert.match(noMatch.json.unmet[0].reason, /未匹配/);

    writeContract(dir, {
      schema: "super-code.contract.v1",
      requires: [{ pattern: "src/**/*.ts", exists: false }],
    });
    const reverse = run(["--root", dir, "--json"]);
    assert.equal(reverse.code, 1);
    assert.match(reverse.json.unmet[0].reason, /仍匹配/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("混合 requires：任一失败即 exit 1 并只列出未满足项", () => {
  const dir = makeRoot();
  try {
    fs.writeFileSync(path.join(dir, "ok.txt"), "x");
    writeContract(dir, {
      schema: "super-code.contract.v1",
      requires: [
        { file: "ok.txt" },
        { file: "missing.txt" },
        { command: "node -e \"process.exit(0)\"" },
        { command: "node -e \"process.exit(7)\"" },
      ],
    });
    const result = run(["--root", dir, "--json"]);
    assert.equal(result.code, 1);
    assert.equal(result.json.checked, 4);
    assert.equal(result.json.unmet.length, 2);
    assert.deepEqual(result.json.unmet.map((item) => item.index), [1, 3]);
    const plain = run(["--root", dir]);
    assert.match(plain.stdout, /UNMET #1/);
    assert.match(plain.stdout, /UNMET #3/);
    assert.match(plain.stdout, /FAIL/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("非法 schema / 非法 JSON / requires 缺字段 → exit 2", () => {
  const dir = makeRoot();
  try {
    writeContract(dir, { schema: "super-code.contract.v9", requires: [] });
    assert.equal(run(["--root", dir]).code, 2);

    writeContract(dir, null, "{oops");
    assert.equal(run(["--root", dir]).code, 2);

    writeContract(dir, { schema: "super-code.contract.v1", requires: [{}] });
    const missingField = run(["--root", dir, "--json"]);
    assert.equal(missingField.code, 2, JSON.stringify(missingField));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("requires 非 schema v1 结构错误：requires 缺失 → exit 2", () => {
  const dir = makeRoot();
  try {
    writeContract(dir, { schema: "super-code.contract.v1" });
    assert.equal(run(["--root", dir]).code, 2);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("用法错误与 --help", () => {
  const dir = makeRoot();
  try {
    assert.equal(run(["--root"]).code, 2);
    assert.equal(run(["--root", dir, "--wat"]).code, 2);
    const help = run(["--help"]);
    assert.equal(help.code, 0);
    assert.match(help.stdout, /contract-check/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
