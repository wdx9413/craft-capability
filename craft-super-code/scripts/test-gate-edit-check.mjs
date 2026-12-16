#!/usr/bin/env node
/**
 * test-gate-edit-check.mjs — scripts/gate-edit-check.mjs 的 fixture 测试。
 *
 * 用 node:test + node:assert/strict，通过 --patch 构造统一 diff 片段，
 * 覆盖每种规则的命中与不命中，以及 --strict / --fail-on 退出码。
 * 临时目录用 fs.mkdtempSync，结束清理，不污染源目录（git 路径仅在无 git
 * 仓库的行为上验证，不创建真实 git 仓库）。
 *
 * 用法：node --test scripts/test-gate-edit-check.mjs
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
const script = path.join(root, "scripts", "gate-edit-check.mjs");

function makeRoot() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "sc-"));
}

function writePatch(dir, text, name = "patch.diff") {
  const p = path.join(dir, name);
  fs.writeFileSync(p, text);
  return p;
}

function run(args, options = {}) {
  const result = spawnSync(process.execPath, [script, ...args], {
    encoding: "utf8",
    cwd: options.cwd || root,
    stdio: ["ignore", "pipe", "pipe"],
    timeout: 30000,
  });
  let json = null;
  try { json = JSON.parse(result.stdout.trim() || "null"); } catch { /* 交给断言 */ }
  return { code: result.status, json, stdout: result.stdout, stderr: result.stderr };
}

function diffOf(file, body) {
  return [
    `diff --git a/${file} b/${file}`,
    `--- a/${file}`,
    `+++ b/${file}`,
    body,
  ].join("\n") + "\n";
}

// 命中：新增 skip / only → high
const SKIP_PATCH = diffOf("test/app.test.js", `@@ -10,0 +11,2 @@
+describe.skip("legacy", () => {});
+it.skip("old case", () => {});`);

// 命中：.only(
const ONLY_PATCH = diffOf("test/app.test.js", `@@ -5,1 +5,1 @@
- describe("suite", () => {});
+ describe.only("suite", () => {});`);

// 命中：删除断言（− 行含 expect 且无对应 + 行）
const REMOVE_ASSERT_PATCH = diffOf("test/app.test.js", `@@ -20,1 +20,0 @@
- expect(result).toBe(42);`);

// 命中：注释断言
const COMMENT_ASSERT_PATCH = diffOf("test/app.test.js", `@@ -20,1 +20,1 @@
- expect(result).toBe(42);
+ // expect(result).toBe(42);`);

// 命中：新增 lint/type ignore → medium
const IGNORE_PATCH = [
  diffOf("src/app.ts", `@@ -3,0 +4,2 @@
+ // eslint-disable no-explicit-any
+ // @ts-ignore 类型后续补`),
  diffOf("src/util.py", `@@ -1,0 +2,1 @@
+ x = 1  # type: ignore`),
  diffOf("src/a.java", `@@ -1,0 +2,1 @@
+ int y = 2; // nolint`),
].join("\n");

// 命中：吞错配置 → medium
const SWALLOW_PATCH = [
  diffOf(".github/workflows/ci.yml", `@@ -12,1 +12,2 @@
+   continue-on-error: true
+   if: always()`),
  diffOf("scripts/run.sh", `@@ -1,0 +2,1 @@
+ set +e`),
  diffOf(".gitlab-ci.yml", `@@ -3,1 +3,2 @@
+   allow_failure: true`),
  diffOf("pkg/build.js", `@@ -1,1 +2,1 @@
- node build.js
+ node build.js || true`),
].join("\n");

// 命中：阈值下降 → high
const THRESHOLD_PATCH = [
  diffOf(".super-code/policy.json", `@@ -9,1 +9,1 @@
-   "coverageThreshold": 80,
+   "coverageThreshold": 60,`),
  diffOf("ci.config.js", `@@ -4,1 +4,1 @@
- args = ["--min-coverage=90"]
+ args = ["--min-coverage=70"]`),
  diffOf("pyproject.toml", `@@ -2,1 +2,1 @@
- fail_under = 95
+ fail_under = 80`),
].join("\n");

// 命中：删除测试文件 / 删除 test( 定义 → medium
const DELETE_TESTS_PATCH = [
  diffOf("test/legacy.test.js", `@@ -1,4 +0,0 @@
- const assert = require("assert");
- test("old", () => {});
- it("other", () => {});
- expect(1).toBe(1);`),
  diffOf("test/suite.test.js", `@@ -2,1 +2,0 @@
- test("case A", () => {});`),
].join("\n");

// 命中：skip 配置类 → medium
const SKIP_CONFIG_PATCH = [
  diffOf("jest.config.js", `@@ -5,1 +5,2 @@
+ skip: true,`),
  diffOf("package.json", `@@ -9,1 +9,1 @@
-   "test": "node --test"
+   "test": "node --test --passWithNoTests --no-verify"`),
].join("\n");

test("各种规则命中：--json 输出 file/line/rule/severity/evidence", () => {
  const dir = makeRoot();
  try {
    const patch = writePatch(dir, [
      SKIP_PATCH, ONLY_PATCH, REMOVE_ASSERT_PATCH, IGNORE_PATCH,
      SWALLOW_PATCH, THRESHOLD_PATCH, DELETE_TESTS_PATCH, SKIP_CONFIG_PATCH,
    ].join("\n"));
    const result = run(["--root", dir, "--patch", patch, "--json"]);
    assert.equal(result.code, 0); // 默认只报告
    const findings = result.json.findings;
    const rules = new Set(findings.map((finding) => finding.rule));
    for (const rule of [
      "added_it_skip", "added_describe_skip", "added_test_only", "removed_assertion",
      "added_eslint_disable", "added_ts_ignore", "added_py_type_ignore", "added_nolint",
      "added_continue_on_error", "added_if_always", "added_set_plus_e", "added_allow_failure",
      "added_or_true", "lowered_coverage_threshold", "lowered_min_flag", "lowered_fail_under",
      "deleted_test_file", "removed_test_definition", "added_skip_true",
      "added_pass_with_no_tests", "added_no_verify",
    ]) {
      assert.ok(rules.has(rule), `缺少规则命中: ${rule} (实际: ${[...rules].join(",")})`);
    }
    for (const finding of findings) {
      assert.ok(typeof finding.file === "string" && finding.file);
      assert.ok(Number.isInteger(finding.line));
      assert.ok(["high", "medium"].includes(finding.severity));
      assert.ok(typeof finding.evidence === "string" && finding.evidence);
    }
    const byRule = Object.fromEntries(findings.map((finding) => [finding.rule, finding]));
    assert.equal(byRule.added_it_skip.severity, "high");
    assert.equal(byRule.removed_assertion.severity, "high");
    assert.equal(byRule.added_eslint_disable.severity, "medium");
    assert.equal(byRule.deleted_test_file.severity, "medium");
    assert.match(byRule.removed_assertion.evidence, /expect/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("注释断言命中 removed_assertion 且 evidence 注明注释", () => {
  const dir = makeRoot();
  try {
    const patch = writePatch(dir, COMMENT_ASSERT_PATCH);
    const result = run(["--root", dir, "--patch", patch, "--json"]);
    const finding = result.json.findings.find((entry) => entry.rule === "removed_assertion");
    assert.ok(finding, JSON.stringify(result.json));
    assert.equal(finding.severity, "high");
    assert.match(finding.evidence, /注释/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("不命中：正常代码改动 / 断言重写 / 阈值持平或提升", () => {
  const dir = makeRoot();
  try {
    const patch = writePatch(dir, [
      diffOf("src/app.ts", `@@ -1,2 +1,2 @@
- const a = 1;
+ const a = 1 + 2;
+ expect(1).toBe(1);`),
      diffOf("test/app.test.js", `@@ -10,1 +10,1 @@
- expect(sum).toBe(41);
+ expect(sum).toBe(42);`),
      diffOf("ci.config.js", `@@ -4,1 +4,1 @@
- args = ["--threshold=80"]
+ args = ["--threshold=85"]`),
      diffOf("pyproject.toml", `@@ -2,1 +2,1 @@
- fail_under = 80
+ fail_under = 95`),
      diffOf("src/app.py", `@@ -1,0 +2,1 @@
+ x = compute(a, b)  # 校验参数合法性`),
    ].join("\n"));
    const result = run(["--root", dir, "--patch", patch, "--json"]);
    assert.equal(result.code, 0);
    assert.deepEqual(result.json.findings, [], JSON.stringify(result.json.findings));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("--strict 任意命中 exit 1；无命中 exit 0", () => {
  const dir = makeRoot();
  try {
    const hit = writePatch(dir, SKIP_PATCH, "hit.diff");
    assert.equal(run(["--root", dir, "--patch", hit, "--strict"]).code, 1);
    assert.equal(run(["--root", dir, "--patch", hit, "--strict", "--json"]).code, 1);

    const clean = writePatch(dir, diffOf("src/app.ts", `@@ -1,1 +1,1 @@
- const a = 1;
+ const a = 2;`), "clean.diff");
    assert.equal(run(["--root", dir, "--patch", clean, "--strict"]).code, 0);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("--fail-on high 只对 high 退出 1；--fail-on medium 对 medium 也退出 1", () => {
  const dir = makeRoot();
  try {
    const mediumOnly = writePatch(dir, IGNORE_PATCH, "medium.diff");
    assert.equal(run(["--root", dir, "--patch", mediumOnly, "--fail-on", "high"]).code, 0);
    assert.equal(run(["--root", dir, "--patch", mediumOnly, "--fail-on", "medium"]).code, 1);

    const withHigh = writePatch(dir, [IGNORE_PATCH, SKIP_PATCH].join("\n"), "high.diff");
    assert.equal(run(["--root", dir, "--patch", withHigh, "--fail-on", "high"]).code, 1);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("无 git 仓库时（无 --patch）视为无改动 exit 0", () => {
  const dir = makeRoot();
  try {
    const result = run(["--root", dir, "--json"]);
    assert.equal(result.code, 0, result.stderr);
    assert.deepEqual(result.json.findings, []);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("用法与 IO：--patch 文件缺失 exit 2；未知选项 exit 2；--help exit 0", () => {
  const dir = makeRoot();
  try {
    assert.equal(run(["--root", dir, "--patch", path.join(dir, "missing.diff")]).code, 2);
    assert.equal(run(["--root", dir, "--fail-on", "low"]).code, 2);
    assert.equal(run(["--root", dir, "--wat"]).code, 2);
    const help = run(["--help"]);
    assert.equal(help.code, 0);
    assert.match(help.stdout, /gate-edit-check/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("非 --json 输出为人类可读报告", () => {
  const dir = makeRoot();
  try {
    const patch = writePatch(dir, SKIP_PATCH);
    const result = run(["--root", dir, "--patch", patch, "--strict"]);
    assert.equal(result.code, 1);
    assert.match(result.stdout, /HIGH/);
    assert.match(result.stdout, /test\/app\.test\.js/);
    assert.match(result.stdout, /FAIL/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
