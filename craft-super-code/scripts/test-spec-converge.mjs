#!/usr/bin/env node
/**
 * test-spec-converge.mjs — scripts/spec-converge.mjs 的 fixture 测试（node:test）。
 *
 * 覆盖：生成 ticket 且 tickets-check 通过（spawn 独立进程校验）、unmet 为空
 * exit 0、slug 查重不重复创建、编号接续现有最大 NN、--unmet-file、--json
 * 单行、spec 缺失 exit 2、issues 越界 exit 2、spec 不被改写（append-only）。
 * 全部在临时目录构造，不污染源目录。
 * 用法：node --test scripts/test-spec-converge.mjs
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const script = path.join(here, "spec-converge.mjs");
const ticketsCheck = path.join(here, "tickets-check.mjs");
const roots = [];

function makeRoot() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sc-"));
  roots.push(dir);
  return dir;
}

function writeSpec(root, content = "# 已批准 spec\n\nSpec approval: approved\n") {
  const specPath = path.join(root, '.tmp/craft', 'eff-a', 'spec.md');
  fs.mkdirSync(path.dirname(specPath), { recursive: true });
  fs.writeFileSync(specPath, content, "utf8");
  return specPath;
}

function run(args) {
  const result = spawnSync(process.execPath, [script, ...args], {
    encoding: "utf8",
    windowsHide: true,
  });
  return {
    code: result.status === null ? -1 : result.status,
    stdout: String(result.stdout || ""),
    stderr: String(result.stderr || ""),
  };
}

function runJson(args) {
  const result = run([...args, "--json"]);
  assert.equal(result.stdout.split(/\r?\n/).filter(Boolean).length, 1, `JSON 模式 stdout 必须只有一行；stderr: ${result.stderr}`);
  return { code: result.code, json: JSON.parse(result.stdout), result };
}

/** 用独立进程跑 tickets-check，确认 issues 目录整体合法。 */
function checkOk(root, issues = '.tmp/craft/issues') {
  const result = spawnSync(process.execPath, [ticketsCheck, "--root", root, "--issues", issues, "--json"], {
    encoding: "utf8",
    windowsHide: true,
  });
  const report = JSON.parse(String(result.stdout || "{}"));
  return { code: result.status, report };
}

test("--help 输出用法并成功退出", () => {
  const result = run(["--help"]);
  assert.equal(result.code, 0);
  assert.match(result.stdout, /--unmet/);
});

test("缺少 --spec 或 --issues 返回退出码 2", () => {
  const root = makeRoot();
  assert.equal(run(["--root", root]).code, 2);
  assert.equal(run(['--root', root, '--spec', '.tmp/craft/eff-a/spec.md']).code, 2);
});

test("--spec 不存在返回退出码 2", () => {
  const root = makeRoot();
  const result = run(['--root', root, '--spec', '.tmp/craft/missing/spec.md', '--issues', '.tmp/craft/issues', '--unmet', '补齐导出']);
  assert.equal(result.code, 2);
  assert.match(result.stderr, /spec 不存在/);
});

test("unmet 为空：exit 0 且 {ok:true, created:[]}", () => {
  const root = makeRoot();
  writeSpec(root);
  const { code, json } = runJson(['--root', root, '--spec', '.tmp/craft/eff-a/spec.md', '--issues', '.tmp/craft/issues']);
  assert.equal(code, 0);
  assert.equal(json.ok, true);
  assert.deepEqual(json.created, []);
  assert.equal(fs.existsSync(path.join(root, '.tmp/craft', 'issues')), false, '无 unmet 不得创建 issues 目录');
});

test("生成 ticket 且 tickets-check 通过，字段含 target/acceptance/seam/blocked-by/not-do", () => {
  const root = makeRoot();
  const specPath = writeSpec(root);
  const before = fs.readFileSync(specPath, "utf8");
  const { code, json } = runJson([
    "--root", root,
    '--spec', '.tmp/craft/eff-a/spec.md',
    '--issues', '.tmp/craft/issues',
    "--unmet", "补齐分页导出",
    "--unmet", "补齐失败重试",
  ]);
  assert.equal(code, 0, json.error || "");
  assert.equal(json.created.length, 2);
  assert.deepEqual(json.created.map((item) => item.nn), ["01", "02"]);

  const first = fs.readFileSync(path.join(root, '.tmp/craft', 'issues', '01-converge-补齐分页导出.md'), 'utf8');
  assert.match(first, /^target: /m);
  assert.match(first, /^acceptance:\n/m);
  assert.match(first, /^seam: .*spec\.tmp\/craft|seam: .*eff-a\/spec\.md/m);
  assert.match(first, /^blocked-by: 无/m);
  assert.match(first, /^not-do: 不改写已批准的 spec/m);
  // acceptance 3-6 条且含失败路径关键词
  const acceptanceBlock = first.split(/^acceptance:\s*$/m)[1].split(/^seam:/m)[0];
  const items = acceptanceBlock.split("\n").filter((line) => /^\s*[-*]\s/.test(line));
  assert.ok(items.length >= 3 && items.length <= 6, `acceptance 应为 3-6 条，实际 ${items.length}`);
  assert.ok(items.some((line) => /失败|错误|异常|fail|error|invalid|拒绝/i.test(line)));

  assert.equal(fs.readFileSync(specPath, "utf8"), before, "spec 绝不能被改写（append-only）");

  const { code: checkCode, report } = checkOk(root);
  assert.equal(checkCode, 0, JSON.stringify(report.errors));
});

test("blocked-by 传入引用时写入 ticket 且校验通过", () => {
  const root = makeRoot();
  writeSpec(root);
  fs.mkdirSync(path.join(root, '.tmp/craft', 'issues'), { recursive: true });
  fs.writeFileSync(
    path.join(root, '.tmp/craft', 'issues', '01-base.md'),
    "target: 基础\n\nseam: seam-a\n\nnot-do: 不改其它\n\nblocked-by: 无\n\nacceptance:\n  - 正常成功\n  - 边界空输入\n  - 失败时 error\n",
    "utf8"
  );
  const { code, json } = runJson([
    "--root", root,
    '--spec', '.tmp/craft/eff-a/spec.md',
    '--issues', '.tmp/craft/issues',
    "--unmet", "收敛项",
    "--blocked-by", "01",
  ]);
  assert.equal(code, 0, json.error || "");
  const body = fs.readFileSync(path.join(root, '.tmp/craft', 'issues', '02-converge-收敛项.md'), 'utf8');
  assert.match(body, /^blocked-by: 01$/m);
  const { code: checkCode, report } = checkOk(root);
  assert.equal(checkCode, 0, JSON.stringify(report.errors));
});

test("编号接续 issues 目录现有最大 NN", () => {
  const root = makeRoot();
  writeSpec(root);
  const issues = path.join(root, '.tmp/craft', 'issues');
  fs.mkdirSync(issues, { recursive: true });
  for (const nn of ["01", "02", "03"]) {
    fs.writeFileSync(
      path.join(issues, `${nn}-existing.md`),
      `target: 既有 ${nn}\n\nseam: seam-b\n\nnot-do: 不改\n\nblocked-by: 无\n\nacceptance:\n  - 正常成功\n  - 边界空输入\n  - 失败时 error\n`,
      "utf8"
    );
  }
  const { code, json } = runJson([
    "--root", root,
    '--spec', '.tmp/craft/eff-a/spec.md',
    '--issues', '.tmp/craft/issues',
    "--unmet", "新收敛项",
  ]);
  assert.equal(code, 0, json.error || "");
  assert.equal(json.created[0].nn, "04");
  assert.equal(json.created[0].file, "04-converge-新收敛项.md");
  assert.ok(fs.existsSync(path.join(issues, "04-converge-新收敛项.md")));
  const { code: checkCode, report } = checkOk(root);
  assert.equal(checkCode, 0, JSON.stringify(report.errors));
});

test("重复运行同 slug 不重复创建（skipped 记录）", () => {
  const root = makeRoot();
  writeSpec(root);
  const argv = ['--root', root, '--spec', '.tmp/craft/eff-a/spec.md', '--issues', '.tmp/craft/issues', '--unmet', '同一项收敛'];
  const first = runJson(argv);
  assert.equal(first.code, 0);
  assert.equal(first.json.created.length, 1);
  const second = runJson(argv);
  assert.equal(second.code, 0);
  assert.deepEqual(second.json.created, []);
  assert.equal(second.json.skipped.length, 1);
  assert.match(second.json.skipped[0].reason, /查重|已存在/);
  const issuesDir = path.join(root, '.tmp/craft', 'issues');
  const files = fs.readdirSync(issuesDir).filter((name) => name.endsWith(".md"));
  assert.equal(files.length, 1, `不应重复创建，实际 ${files.join(", ")}`);
});

test("--unmet-file 每行一条，空行忽略", () => {
  const root = makeRoot();
  writeSpec(root);
  const listPath = path.join(root, '.tmp/craft', 'unmet.txt');
  fs.writeFileSync(listPath, "清单第一项\n\n  清单第二项  \n\n", "utf8");
  const { code, json } = runJson([
    "--root", root,
    '--spec', '.tmp/craft/eff-a/spec.md',
    '--issues', '.tmp/craft/issues',
    '--unmet-file', '.tmp/craft/unmet.txt',
  ]);
  assert.equal(code, 0, json.error || "");
  assert.equal(json.created.length, 2);
  assert.deepEqual(json.created.map((item) => item.nn), ["01", "02"]);
});

test("--unmet-file 不存在返回退出码 2", () => {
  const root = makeRoot();
  writeSpec(root);
  const result = run([
    "--root", root,
    '--spec', '.tmp/craft/eff-a/spec.md',
    '--issues', '.tmp/craft/issues',
    "--unmet-file", "missing.txt",
  ]);
  assert.equal(result.code, 2);
  assert.match(result.stderr, /unmet-file/);
});

test("--issues 越界出 root 拒绝（exit 2）", () => {
  const root = makeRoot();
  const outside = makeRoot();
  writeSpec(root);
  const result = run([
    "--root", root,
    '--spec', '.tmp/craft/eff-a/spec.md',
    "--issues", outside,
    "--unmet", "越界项",
  ]);
  assert.equal(result.code, 2);
  assert.match(result.stderr, /root 内/);
  assert.equal(fs.existsSync(path.join(outside, "01-converge-越界项.md")), false, "越界目录不得被写入");
});

test("--json 模式 stdout 单行 JSON；文本模式逐行输出", () => {
  const root = makeRoot();
  writeSpec(root);
  const { result } = runJson([
    "--root", root,
    '--spec', '.tmp/craft/eff-a/spec.md',
    '--issues', '.tmp/craft/issues',
    "--unmet", "JSON 输出检查",
  ]);
  assert.match(result.stdout.trim(), /^\{.*\}$/);
  assert.equal(result.stderr, "");

  const root2 = makeRoot();
  writeSpec(root2);
  const text = run([
    "--root", root2,
    '--spec', '.tmp/craft/eff-a/spec.md',
    '--issues', '.tmp/craft/issues',
    "--unmet", "文本输出检查",
  ]);
  assert.equal(text.code, 0);
  assert.match(text.stdout, /已创建/);
});

test.after(() => {
  for (const root of roots) fs.rmSync(root, { recursive: true, force: true });
});
