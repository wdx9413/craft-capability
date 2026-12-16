#!/usr/bin/env node
/**
 * test-review-evidence-check.mjs — scripts/review-evidence-check.mjs 的 fixture 测试。
 *
 * 用 node:test + node:assert/strict，在临时目录构造 findings JSON 文件，
 * 覆盖锚点判定 (a)/(b)/(c)、trigger/consequence 缺失、recurrence_guard、
 * severity 冲突与用法错误。结束清理临时目录，不污染源目录。
 *
 * 用法：node --test scripts/test-review-evidence-check.mjs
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
const script = path.join(root, "scripts", "review-evidence-check.mjs");

function makeRoot() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "sc-"));
}

function writeInput(dir, findings, name = "findings.json") {
  const p = path.join(dir, name);
  fs.writeFileSync(p, JSON.stringify(findings));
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

const GOOD = {
  file: "src/app.ts",
  line: 42,
  severity: "major",
  trigger: "输入为空字符串时",
  consequence: "服务抛出 TypeError 并退出",
  evidence: "复现：src/app.ts:42 附近，$ node app.js 输出 Error: cannot read property",
  disposition: "fixed",
  recurrence_guard: "新增 node --test scripts/test-app.mjs 覆盖空串",
};

test("全部锚点齐备时通过（exit 0）", () => {
  const dir = makeRoot();
  try {
    const input = writeInput(dir, [GOOD]);
    const result = run(["--root", dir, "--input", input, "--json"]);
    assert.equal(result.code, 0, result.stderr);
    assert.equal(result.json.ok, true);
    assert.equal(result.json.findings, 1);
    assert.deepEqual(result.json.violations, []);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("锚点 (b)：命令+输出片段（exit/passed/FAIL）可单独满足", () => {
  const dir = makeRoot();
  try {
    const variants = ["$ npm test\n12 passed", "exit code 1 observed", "FAIL test/e2e suite"];
    for (const [index, evidence] of variants.entries()) {
      const input = writeInput(dir, [{ ...GOOD, evidence }], `b${index}.json`);
      const result = run(["--root", dir, "--input", input, "--json"]);
      assert.equal(result.code, 0, `variant ${index}: ${result.stdout}`);
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("锚点 (c)：sha256 / 短 hash / digest 可单独满足", () => {
  const dir = makeRoot();
  try {
    const variants = [
      "artifact digest: sha256:9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08",
      "blob hash abcdef1234567890 matches HEAD",
    ];
    for (const [index, evidence] of variants.entries()) {
      const input = writeInput(dir, [{ ...GOOD, evidence }], `c${index}.json`);
      const result = run(["--root", dir, "--input", input, "--json"]);
      assert.equal(result.code, 0, `variant ${index}: ${result.stdout}`);
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("evidence 无任何锚点 → violation 且 exit 1", () => {
  const dir = makeRoot();
  try {
    const input = writeInput(dir, [{ ...GOOD, evidence: "看起来有问题，建议排查一下逻辑" }]);
    const result = run(["--root", dir, "--input", input, "--json"]);
    assert.equal(result.code, 1);
    assert.equal(result.json.ok, false);
    assert.equal(result.json.violations.length, 1);
    assert.equal(result.json.violations[0].field, "evidence");
    assert.match(result.json.violations[0].reason, /锚点/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("evidence 缺失或为空 → violation", () => {
  const dir = makeRoot();
  try {
    const input = writeInput(dir, [{ ...GOOD, evidence: "   " }]);
    const result = run(["--root", dir, "--input", input, "--json"]);
    assert.equal(result.code, 1);
    assert.equal(result.json.violations[0].field, "evidence");
    assert.match(result.json.violations[0].reason, /缺失或为空/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("trigger / consequence 缺失 → 各自 violation", () => {
  const dir = makeRoot();
  try {
    const input = writeInput(dir, [{ ...GOOD, trigger: "", consequence: null }]);
    const result = run(["--root", dir, "--input", input, "--json"]);
    assert.equal(result.code, 1);
    const fields = result.json.violations.map((violation) => violation.field).sort();
    assert.deepEqual(fields, ["consequence", "trigger"]);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("disposition=fixed 缺 recurrence_guard → violation", () => {
  const dir = makeRoot();
  try {
    const inputPath = writeInput(dir, [JSON.parse(JSON.stringify({ ...GOOD, recurrence_guard: undefined }))], "fixed.json");
    const result = run(["--root", dir, "--input", inputPath, "--json"]);
    assert.equal(result.code, 1);
    assert.equal(result.json.violations[0].field, "recurrence_guard");
    assert.match(result.json.violations[0].reason, /recurrence_guard/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("recurrence_guard 裸 N/A（无理由）→ violation；带理由通过", () => {
  const dir = makeRoot();
  try {
    const bad = writeInput(dir, [{ ...GOOD, recurrence_guard: "N/A" }], "na-bad.json");
    const badResult = run(["--root", dir, "--input", bad, "--json"]);
    assert.equal(badResult.code, 1);
    assert.match(badResult.json.violations[0].reason, /理由/);

    const good = writeInput(dir, [{ ...GOOD, recurrence_guard: "N/A: 该路径无机械检查手段" }], "na-good.json");
    const goodResult = run(["--root", dir, "--input", good, "--json"]);
    assert.equal(goodResult.code, 0, goodResult.stdout);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("file+line+trigger 相同但 severity 冲突 → 双方都报 violation", () => {
  const dir = makeRoot();
  try {
    const input = writeInput(dir, [
      { ...GOOD, severity: "major" },
      { ...GOOD, severity: "minor" },
    ]);
    const result = run(["--root", dir, "--input", input, "--json"]);
    assert.equal(result.code, 1);
    const severityViolations = result.json.violations.filter((violation) => violation.field === "severity");
    assert.equal(severityViolations.length, 2);
    assert.match(severityViolations[0].reason, /冲突/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("severity 一致的重复记录不报冲突", () => {
  const dir = makeRoot();
  try {
    const input = writeInput(dir, [{ ...GOOD }, { ...GOOD }]);
    const result = run(["--root", dir, "--input", input, "--json"]);
    assert.equal(result.code, 0, result.stdout);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("disposition 非 fixed 时不要求 recurrence_guard", () => {
  const dir = makeRoot();
  try {
    const input = writeInput(dir, [{ ...GOOD, disposition: "false_positive" }]);
    const result = run(["--root", dir, "--input", input, "--json"]);
    assert.equal(result.code, 0, result.stdout);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("多条混合 violation 时逐条列出 file/field/原因", () => {
  const dir = makeRoot();
  try {
    const input = writeInput(dir, [
      { ...GOOD, evidence: "感觉不对劲" },
      { ...GOOD, evidence: "src/app.ts:42 命中" }, // 合法
      { file: "src/other.ts", line: 7, severity: "minor", trigger: "", consequence: "", evidence: "无锚点" },
    ]);
    const result = run(["--root", dir, "--input", input, "--json"]);
    assert.equal(result.code, 1);
    assert.equal(result.json.findings, 3);
    assert.ok(result.json.violations.length >= 4); // #0 evidence + #2 evidence/trigger/consequence
    const textOutput = run(["--root", dir, "--input", input]);
    assert.equal(textOutput.code, 1);
    assert.match(textOutput.stdout, /VIOLATION/);
    assert.match(textOutput.stdout, /src\/other\.ts/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("findings 之外的包装对象 findings key 同样支持", () => {
  const dir = makeRoot();
  try {
    const input = writeInput(dir, { findings: [GOOD] });
    const result = run(["--root", dir, "--input", input, "--json"]);
    assert.equal(result.code, 0, result.stdout);
    assert.equal(result.json.findings, 1);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("非法输入：不合法 JSON / 错误结构 → exit 2", () => {
  const dir = makeRoot();
  try {
    const badJson = path.join(dir, "bad.json");
    fs.writeFileSync(badJson, "{not json");
    assert.equal(run(["--root", dir, "--input", badJson]).code, 2);

    const badShape = writeInput(dir, { nope: true }, "shape.json");
    assert.equal(run(["--root", dir, "--input", badShape]).code, 2);

    const missing = path.join(dir, "nope.json");
    assert.equal(run(["--root", dir, "--input", missing]).code, 2);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("用法错误：缺 --input → exit 2；--help → exit 0", () => {
  const dir = makeRoot();
  try {
    assert.equal(run(["--root", dir]).code, 2);
    assert.equal(run(["--root", dir, "--input"]).code, 2);
    const help = run(["--help"]);
    assert.equal(help.code, 0);
    assert.match(help.stdout, /用法|Usage/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
