#!/usr/bin/env node
/**
 * test-handoff.mjs — fixture tests for scripts/handoff.mjs。
 *
 * 交接清单是跨 session 续作的唯一事实源：生成即可用、校验能挡住坏文件、
 * resume 给出可执行指令、clear 完整归档。这些测试在临时目录中运行，
 * 绝不污染源目录。
 *
 * Usage:
 *   node --test scripts/test-handoff.mjs
 *   node scripts/test-handoff.mjs --help
 */

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { collectSnapshot, renderHandoff, validateContent } from "./handoff.mjs";
import { resolveRuntimeStatePath } from "./lib/runtime-paths.mjs";

import './fixtures/isolated-state.mjs';
const defaultHandoffFile = (root) => resolveRuntimeStatePath(root, "handoff", "handoff.md");
const indexFile = (root) => resolveRuntimeStatePath(root, "handoff-index.json");

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, "..");
const script = path.join(root, "scripts", "handoff.mjs");

let tmp;
let project;

before(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), "sc-"));
  project = path.join(tmp, "project");
  fs.mkdirSync(project, { recursive: true });
});

after(() => {
  if (tmp) fs.rmSync(tmp, { recursive: true, force: true });
});

function run(args, options = {}) {
  try {
    const stdout = execFileSync(process.execPath, [script, ...args], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      env: { ...process.env },
      ...options,
    });
    return { code: 0, stdout };
  } catch (err) {
    return {
      code: typeof err.status === "number" ? err.status : 2,
      stdout: String(err.stdout || ""),
      stderr: String(err.stderr || ""),
    };
  }
}

function write(filePath, content) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content, "utf8");
}

const FIXED_AT = "2024-01-02T03:04:05.000Z";

function generate(data, extra = []) {
  const payload = JSON.stringify({ generated_at: FIXED_AT, ...(data || {}) });
  return run(["generate", "--root", project, "--data", payload, ...extra]);
}

describe("handoff.mjs", () => {
  it("generate 写出全字段 frontmatter、六个固定节与 Context snapshot，并建索引", () => {
    write(path.join(project, '.super-code', 'policy.json'), JSON.stringify({ mode: 'manual' }));
    const result = generate(null, ["--reason", "compact"]);
    assert.equal(result.code, 0, result.stderr);
    const file = defaultHandoffFile(project);
    assert.ok(fs.existsSync(file));
    const content = fs.readFileSync(file, "utf8");
    for (const field of ['schema', 'reason', 'status', 'generated_at', 'mode', 'branch', 'head']) {
      assert.match(content, new RegExp(`^${field}:`, "m"), `缺少字段 ${field}`);
    }
    assert.match(content, /^schema: "super-code\.handoff\.v1"$/m);
    assert.match(content, /^reason: "compact"$/m);
    assert.match(content, /^status: "active"$/m);
    assert.match(content, /^generated_at: "2024-01-02T03:04:05\.000Z"$/m);
    assert.match(content, /^mode: "auto"$/m);
    assert.match(content, /^head: "(unavailable|[a-f0-9]+)"$/m);
    for (const heading of ["Goal", "Done", "Next", "Decided", "Open", "Watch out", "Context snapshot"]) {
      assert.match(content, new RegExp(`^## ${heading.replace(" ", "\\s+")}$`, "m"), `缺少节 ${heading}`);
    }
    assert.match(content, /- \(待补充\)/);
    assert.match(content, /- Git 分支: /);
    assert.match(content, /- Mode: auto/);
    const index = JSON.parse(fs.readFileSync(indexFile(project), "utf8"));
    assert.equal(index.status, "active");
    assert.equal(index.generated_at, FIXED_AT);
    assert.equal(index.reason, "compact");
    assert.equal(path.resolve(project, index.path), path.resolve(defaultHandoffFile(project)));
    assert.equal(validateContent(content).ok, true);
  });

  it('--data 覆盖正文（数组与字符串）与 branch/head，不编造内容', () => {
    const data = {
      goal: "完成上下文监控",
      done: ["写完 handoff.mjs", "写完 context-guard.mjs"],
      next: "运行测试",
      decided: "使用零依赖 Node.js",
      open: ["是否需要归档策略"],
      watch_out: "不要提交临时文件",
      mode: 'auto',
      branch: "feature/handoff",
      head: "abc123",
    };
    write(path.join(project, '.craft', 'tmp', 'task-gate.json'), JSON.stringify({ mode: 'manual' }));
    const result = generate(data);
    assert.equal(result.code, 0, result.stderr);
    const content = fs.readFileSync(defaultHandoffFile(project), 'utf8');
    assert.match(content, /^mode: "manual"$/m);
    assert.match(content, /^branch: "feature\/handoff"$/m);
    assert.match(content, /^head: "abc123"$/m);
    assert.match(content, /## Goal\n\n完成上下文监控/);
    assert.match(content, /- 写完 handoff\.mjs\n- 写完 context-guard\.mjs/);
    assert.match(content, /## Next\n\n运行测试/);
    assert.match(content, /- 是否需要归档策略/);
    assert.match(content, /## Watch out\n\n不要提交临时文件/);
    assert.equal(validateContent(content).ok, true);
  });

  it("validate 校验通过；缺字段与空节失败并列出原因", () => {
    const result = generate(null);
    assert.equal(result.code, 0, result.stderr);
    const ok = run(["validate", "--root", project, "--json"]);
    assert.equal(ok.code, 0);
    assert.equal(JSON.parse(ok.stdout).ok, true);

    const bad = path.join(project, '.tmp/craft', 'broken.md');
    write(bad, "---\nschema: wrong\nstatus: active\n---\n## Goal\n\nfill\n");
    const failed = run(["validate", "--root", project, "--input", bad, "--json"]);
    assert.equal(failed.code, 1);
    const parsed = JSON.parse(failed.stdout);
    assert.equal(parsed.ok, false);
    assert.ok(parsed.errors.some((e) => e.includes("generated_at")));
    assert.ok(parsed.errors.some((e) => e.includes("Done")));
    assert.ok(parsed.errors.some((e) => e.includes("schema")));
  });

  it("resume 输出含读取指令、Goal、Next 前三行与 Open 数量；无有效交接输出 null", () => {
    generate({
      goal: "续作目标",
      next: ["第一步", "第二步", "第三步", "第四步"],
      open: ["问题一", "问题二"],
    });
    const result = run(["resume", "--root", project]);
    assert.equal(result.code, 0, result.stderr);
    assert.match(result.stdout, /先读取 .*handoff\.md 再继续工作/);
    assert.match(result.stdout, /Goal: 续作目标/);
    assert.match(result.stdout, /第一步[\s\S]*第二步[\s\S]*第三步/);
    assert.doesNotMatch(result.stdout, /第四步/);
    assert.match(result.stdout, /Open 数量: 2/);
    assert.match(result.stdout, /Done（继承，不要重做）/);
    assert.match(result.stdout, /Resume point: 第一步/);
    assert.match(result.stdout, /继承的声明需在真实产物上再验证/);
    const jsonResult = run(["resume", "--root", project, "--json"]);
    const parsed = JSON.parse(jsonResult.stdout);
    assert.equal(parsed.resume_point, "- 第一步");
    assert.ok(Array.isArray(parsed.done_inherited));

    const other = path.join(tmp, "empty");
    fs.mkdirSync(other, { recursive: true });
    const none = run(["resume", "--root", other, "--json"]);
    assert.equal(none.code, 0);
    assert.equal(none.stdout.trim(), "null");
  });

  it("clear 归档活动交接并清索引；再 clear 失败", () => {
    generate(null);
    const result = run(["clear", "--root", project, "--json"]);
    assert.equal(result.code, 0, result.stderr);
    const parsed = JSON.parse(result.stdout);
    assert.equal(parsed.ok, true);
    assert.match(parsed.archived.replace(/\\/gu, '/'), /archive\/2024-01-02T03-04-05\.000Z\.md$/);
    assert.ok(fs.existsSync(path.resolve(project, parsed.archived)));
    assert.equal(fs.existsSync(indexFile(project)), false);
    const again = run(["clear", "--root", project]);
    assert.equal(again.code, 1);
  });

  it('clear preserves a legacy index without replaying it', () => {
    generate(null);
    const oldIndex = path.join(project, '.super-code', 'handoff-index.json');
    const original = fs.readFileSync(indexFile(project), 'utf8');
    write(oldIndex, original);
    fs.unlinkSync(indexFile(project));
    assert.equal(run(['clear', '--root', project]).code, 0);
    assert.equal(fs.readFileSync(oldIndex, 'utf8'), original);
    assert.equal(run(['clear', '--root', project]).code, 1);
  });

  it("边界：--reason 非法、--data 非 JSON、--output 越界均返回 2", () => {
    assert.equal(run(["generate", "--root", project, "--reason", "bogus"]).code, 2);
    assert.equal(run(["generate", "--root", project, "--data", "not-json"]).code, 2);
    assert.equal(run(["generate", "--root", project, "--output", path.join(tmp, "outside.md")]).code, 2);
    assert.equal(run(["resume", "--root", project, "--bogus"]).code, 2);
  });

  it("纯函数：collectSnapshot 在 git 失败目录写 unavailable，不抛异常", () => {
    const snapshot = collectSnapshot(project);
    assert.ok(typeof snapshot.branch === "string");
    assert.ok(typeof snapshot.head === "string");
    assert.ok(typeof snapshot.uncommitted === "string");
    assert.ok(snapshot.loop && typeof snapshot.loop.status === "string");
    assert.ok(typeof snapshot.mode === 'string');
    assert.ok(['manual', 'auto'].includes(snapshot.mode));
    // renderHandoff 使用可注入的 now，保证确定性。
    const rendered = renderHandoff({ root: project, reason: "manual", data: {}, now: () => FIXED_AT });
    assert.match(rendered.content, new RegExp(`^generated_at: "${FIXED_AT}"$`, "m"));
    assert.equal(rendered.generatedAt, FIXED_AT);
  });

  it('an explicitly chosen legacy document can be read only while its frontmatter is active', () => {
    const output = path.join(project, '.super-code', 'manual.md');
    assert.equal(generate({}, ['--output', output]).code, 0);
    const index = JSON.parse(fs.readFileSync(indexFile(project), 'utf8'));
    assert.equal(index.path, '.super-code/manual.md');
    const body = fs.readFileSync(output, 'utf8');
    assert.equal(run(['resume', '--root', project, '--json']).code, 0);
    fs.writeFileSync(output, body.replace('status: "active"', 'status: "archived"'));
    assert.equal(run(['resume', '--root', project, '--json']).stdout.trim(), 'null');
  });

  it('缺失或过时的交接索引不恢复历史文件', () => {
    assert.equal(generate(null).code, 0);
    const index = indexFile(project);
    const data = JSON.parse(fs.readFileSync(index, 'utf8'));
    const current = path.resolve(project, data.path);
    delete data.path;
    fs.writeFileSync(index, JSON.stringify(data));
    assert.equal(run(['validate', '--root', project]).code, 0);
    const legacy = path.join(project, '.scratch/super-code-handoff/handoff.md');
    fs.mkdirSync(path.dirname(legacy), { recursive: true });
    fs.renameSync(current, legacy);
    assert.equal(run(['validate', '--root', project]).code, 1);
    data.path = path.relative(project, legacy);
    fs.writeFileSync(index, JSON.stringify(data));
    assert.equal(run(['validate', '--root', project]).code, 1);
    assert.equal(run(['resume', '--root', project, '--json']).stdout.trim(), 'null');
    assert.equal(generate(null, ['--output', legacy]).code, 2);
    assert.ok(fs.existsSync(legacy));
  });
});
