#!/usr/bin/env node
/**
 * test-spec-archive.mjs — scripts/spec-archive.mjs 的 fixture 测试（node:test）。
 *
 * 覆盖：dry run 不写盘、归档成功（spec.md + meta.json + INDEX 追加）、
 * 重复归档拒绝（exit 1）、--spec 缺失 exit 2、非法 --date exit 2、
 * --json 单行输出、--slug/--date 自定义。全部在临时目录构造，不污染源目录。
 * 用法：node --test scripts/test-spec-archive.mjs
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const script = path.join(here, "spec-archive.mjs");
const roots = [];

function makeRoot() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sc-"));
  roots.push(dir);
  return dir;
}

/** 在 root 下构造 .tmp/craft/<effort>/spec.md；返回 spec 的绝对路径。 */
function writeSpec(root, effort = "auth-effort", content = "# 用户认证 spec\n\n实现登录。\n") {
  const dir = path.join(root, '.tmp/craft', effort);
  fs.mkdirSync(dir, { recursive: true });
  const specPath = path.join(dir, "spec.md");
  fs.writeFileSync(specPath, content, "utf8");
  return specPath;
}

function run(args, cwd) {
  const result = spawnSync(process.execPath, [script, ...args], {
    encoding: "utf8",
    cwd,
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

test("--help 输出用法并成功退出", () => {
  const result = run(["--help"]);
  assert.equal(result.code, 0);
  assert.match(result.stdout, /--spec/);
});

test("缺少 --spec 返回退出码 2", () => {
  const root = makeRoot();
  const result = run(["--root", root]);
  assert.equal(result.code, 2);
  assert.match(result.stderr, /--spec/);
});

test("--spec 不存在返回退出码 2", () => {
  const root = makeRoot();
  const result = run(['--root', root, '--spec', '.tmp/craft/missing/spec.md', '--yes']);
  assert.equal(result.code, 2);
  assert.match(result.stderr, /spec 不存在/);
});

test("root 不存在返回退出码 2", () => {
  const missing = path.join(makeRoot(), "no-such-root");
  const result = run(["--root", missing, "--spec", "x.md"]);
  assert.equal(result.code, 2);
});

test("非法 --date 返回退出码 2", () => {
  const root = makeRoot();
  writeSpec(root);
  const result = run(['--root', root, '--spec', '.tmp/craft/auth-effort/spec.md', '--date', '2026/01/02', '--yes']);
  assert.equal(result.code, 2);
  assert.match(result.stderr, /YYYY-MM-DD/);
});

test("不合法日期值（2026-02-30）返回退出码 2", () => {
  const root = makeRoot();
  writeSpec(root);
  const result = run(['--root', root, '--spec', '.tmp/craft/auth-effort/spec.md', '--date', '2026-02-30', '--yes']);
  assert.equal(result.code, 2);
});

test("dry run（无 --yes）输出计划且不写任何文件", () => {
  const root = makeRoot();
  writeSpec(root);
  const { code, json } = runJson(['--root', root, '--spec', '.tmp/craft/auth-effort/spec.md', '--date', '2026-01-02']);
  assert.equal(code, 0);
  assert.equal(json.ok, true);
  assert.equal(json.dry_run, true);
  assert.equal(json.archive, "docs/specs/archive/2026-01-02-auth-effort/spec.md");
  assert.equal(fs.existsSync(path.join(root, "docs", "specs", "archive")), false, "dry run 不得写盘");
});

test("归档成功：spec.md/meta.json/INDEX 均生成且源 spec 保留", () => {
  const root = makeRoot();
  const specPath = writeSpec(root, "login-flow", "# 登录流程 spec\n\n正文。\n");
  const { code, json } = runJson(["--root", root, "--spec", specPath, "--date", "2026-03-04", "--yes"]);
  assert.equal(code, 0, json.error || "");
  assert.equal(json.ok, true);
  assert.equal(json.archive, "docs/specs/archive/2026-03-04-login-flow/spec.md");

  const archiveDir = path.join(root, "docs", "specs", "archive", "2026-03-04-login-flow");
  assert.equal(fs.readFileSync(path.join(archiveDir, "spec.md"), "utf8"), "# 登录流程 spec\n\n正文。\n", "归档内容与源一致");

  const meta = JSON.parse(fs.readFileSync(path.join(archiveDir, "meta.json"), "utf8"));
  assert.equal(meta.schema, "super-code.spec-archive.v1");
  assert.equal(meta.slug, "login-flow");
  assert.equal(meta.date, "2026-03-04");
  assert.equal(meta.source_path, '.tmp/craft/login-flow/spec.md');
  assert.equal(meta.status, "archived");
  assert.ok(meta.archived_at, "meta.json 应含 archived_at");

  const index = fs.readFileSync(path.join(root, "docs", "specs", "archive", "INDEX.md"), "utf8");
  assert.match(index, /\| date \| slug \| source \| summary \|/);
  assert.match(index, /\| 2026-03-04 \| login-flow \| \.tmp\/craft\/login-flow\/spec\.md \| 登录流程 spec \|/);

  assert.ok(fs.existsSync(specPath), "源 spec 必须保留（归档是复制不是移动）");
});

test("slug 默认取 effort 目录名；summary 取标题首行（无标题时取首个非空行）", () => {
  const root = makeRoot();
  writeSpec(root, "eff-x", "只有一行正文，没有标题。\n");
  const { code, json } = runJson(['--root', root, '--spec', '.tmp/craft/eff-x/spec.md', '--date', '2026-05-06', '--yes']);
  assert.equal(code, 0);
  assert.equal(json.slug, "eff-x");
  assert.equal(json.summary, "只有一行正文，没有标题。");
  const index = fs.readFileSync(path.join(root, "docs", "specs", "archive", "INDEX.md"), "utf8");
  assert.match(index, /\| eff-x \|/);
});

test("重复归档同一 slug+date 拒绝（exit 1），不覆盖已有内容", () => {
  const root = makeRoot();
  writeSpec(root, "dup", "# 第一版\n");
  assert.equal(run(['--root', root, '--spec', '.tmp/craft/dup/spec.md', '--date', '2026-07-08', '--yes']).code, 0);
  fs.writeFileSync(path.join(root, '.tmp/craft', 'dup', 'spec.md'), '# 第二版\n', 'utf8');
  const { code, json } = runJson(['--root', root, '--spec', '.tmp/craft/dup/spec.md', '--date', '2026-07-08', '--yes']);
  assert.equal(code, 1);
  assert.equal(json.ok, false);
  assert.match(json.error, /已存在/);
  const archived = fs.readFileSync(path.join(root, "docs", "specs", "archive", "2026-07-08-dup", "spec.md"), "utf8");
  assert.equal(archived, "# 第一版\n", "已有归档不得被覆盖");
  const index = fs.readFileSync(path.join(root, "docs", "specs", "archive", "INDEX.md"), "utf8");
  assert.equal((index.match(/\| 2026-07-08 \| dup \|/g) || []).length, 1, "INDEX 只追加一行");
});

test("INDEX 不存在时先写表头再追加数据行", () => {
  const root = makeRoot();
  writeSpec(root, "fresh");
  const { code } = runJson(['--root', root, '--spec', '.tmp/craft/fresh/spec.md', '--date', '2026-09-09', '--yes']);
  assert.equal(code, 0);
  const index = fs.readFileSync(path.join(root, "docs", "specs", "archive", "INDEX.md"), "utf8");
  const lines = index.split("\n");
  assert.match(lines[0], /^# Archived specs/);
  assert.match(lines[2], /^\| date \|/);
  assert.equal(lines.filter((line) => /^\| 2026-09-09/.test(line)).length, 1);
});

test("INDEX 已存在且末行无换行时仍正确追加", () => {
  const root = makeRoot();
  const archiveRoot = path.join(root, "docs", "specs", "archive");
  fs.mkdirSync(archiveRoot, { recursive: true });
  fs.writeFileSync(path.join(archiveRoot, 'INDEX.md'), '| date | slug | source | summary |\n| --- | --- | --- | --- |\n| 2020-01-01 | old | .tmp/craft/old/spec.md | 旧记录 |', 'utf8');
  writeSpec(root, "new-one", "# 新 spec\n");
  const { code } = runJson(['--root', root, '--spec', '.tmp/craft/new-one/spec.md', '--date', '2026-10-10', '--yes']);
  assert.equal(code, 0);
  const index = fs.readFileSync(path.join(archiveRoot, "INDEX.md"), "utf8");
  assert.match(index, /\| 2020-01-01 \| old \|/);
  assert.match(index, /\| 2026-10-10 \| new-one \|/);
});

test("带路径分隔符的 --slug 拒绝（exit 2）", () => {
  const root = makeRoot();
  writeSpec(root, "evil");
  const result = run(['--root', root, '--spec', '.tmp/craft/evil/spec.md', '--slug', '../escape', '--date', '2026-01-01', '--yes']);
  assert.equal(result.code, 2);
  assert.equal(fs.existsSync(path.join(root, "docs", "specs", "archive")), false, "非法 slug 不得写盘");
});

test("--json 模式 stdout 只有单行 JSON；文本模式走 stdout 行", () => {
  const root = makeRoot();
  writeSpec(root, "json-check", "# JSON 检查\n");
  const { result } = runJson(['--root', root, '--spec', '.tmp/craft/json-check/spec.md', '--date', '2026-11-11', '--yes']);
  assert.match(result.stdout.trim(), /^\{.*\}$/);
  assert.equal(result.stderr, "");
});

test.after(() => {
  for (const root of roots) fs.rmSync(root, { recursive: true, force: true });
});
