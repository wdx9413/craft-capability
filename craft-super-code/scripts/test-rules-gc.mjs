#!/usr/bin/env node
/**
 * test-rules-gc.mjs — scripts/rules-gc.mjs 的 fixture 测试。
 *
 * 用临时目录构造 learning record / 文档 / BRIEF，覆盖 scan 三类候选、
 * manifest 确认字段校验、apply 归档+精确删除，以及无法安全删除时的 skipped。
 * 零依赖：node:test + node:assert/strict；测试结束清理临时目录，不污染源目录。
 *
 * Usage:
 *   node --test scripts/test-rules-gc.mjs
 */

import assert from "node:assert/strict";
import { test } from "node:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const SCRIPT = path.join(here, "rules-gc.mjs");
const TODAY = "2026-12-15";

function setup() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "sc-"));
  const root = path.join(tmp, "project");
  fs.mkdirSync(root);
  return { tmp, root, cleanup: () => fs.rmSync(tmp, { recursive: true, force: true }) };
}

function write(root, rel, content) {
  const full = path.join(root, rel);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, content);
  return full;
}

function read(root, rel) {
  return fs.readFileSync(path.join(root, rel), "utf8");
}

function cli(args, cwd) {
  const res = spawnSync(process.execPath, [SCRIPT, ...args], { encoding: "utf8", cwd: cwd ?? process.cwd() });
  return { code: typeof res.status === "number" ? res.status : 2, stdout: res.stdout ?? "", stderr: res.stderr ?? "" };
}

function scanJson(root, extra = []) {
  const res = cli(["scan", "--root", root, "--json", "--data", JSON.stringify({ today: TODAY }), ...extra], root);
  assert.equal(res.code, 0, `scan 应成功: ${res.stderr}`);
  assert.equal(res.stdout.trim().split(/\r?\n/).length, 1, "--json 只输出单行");
  return JSON.parse(res.stdout);
}

function writeManifest(tmp, manifest) {
  const file = path.join(tmp, "manifest.json");
  fs.writeFileSync(file, JSON.stringify(manifest));
  return file;
}

function apply(root, tmp, manifest) {
  const file = writeManifest(tmp, manifest);
  return cli(["apply", "--root", root, "--manifest", file, "--json"], root);
}

const RULES_MD = "# 规则\n\n## Deprecated 旧规则\n\n这条规则已经废弃，保留上下文。\n\n## 现行规则\n\n这是现行规则，保留。\n\n本行已作废，勿用。\n\nsuperseded by 新规则。\n";
const REVOKED_YAML = 'schema_version: "learn.v1"\nid: "revoked-1"\nstatus: revoked\ntitle: "t"\n';
const EXPIRED_JSON = '{\n  "id": "expired-1",\n  "status": "candidate",\n  "ttl_days": 10,\n  "created_at": "2020-01-01T00:00:00Z"\n}\n';
const BRIEF_MD = "# Brief\n\nStatus: current\nLast verified: 2020-01-01\nOwner: @alice\n";
const CONSTRAINTS_MD = "# Constraints\n\nLast verified: 2026-12-01\nOwner: @alice\n";

function fixture() {
  const ctx = setup();
  write(ctx.root, '.tmp/craft/super-code-learnings/revoked.yaml', REVOKED_YAML);
  write(ctx.root, '.tmp/craft/super-code-learnings/expired.json', EXPIRED_JSON);
  write(ctx.root, '.tmp/craft/super-code-learnings/fine.yaml', 'id: "fine"\nstatus: current\nttl_days: 3650\ncreated_at: "2026-12-01T00:00:00Z"\n');
  write(ctx.root, "docs/rules.md", RULES_MD);
  write(ctx.root, ".super-code/BRIEF.md", BRIEF_MD);
  write(ctx.root, ".super-code/CONSTRAINTS.md", CONSTRAINTS_MD);
  return ctx;
}

test("scan 覆盖状态作废、TTL 过期、作废标记行/章节与陈旧 Last verified", () => {
  const ctx = fixture();
  try {
    const list = scanJson(ctx.root);
    const find = (p, kind) => list.filter((item) => item.path === p && item.kind === kind);

    assert.equal(find('.tmp/craft/super-code-learnings/revoked.yaml', 'learning-status').length, 1);
    assert.equal(find('.tmp/craft/super-code-learnings/revoked.yaml', 'learning-status')[0].line, 3);
    const expired = find('.tmp/craft/super-code-learnings/expired.json', 'learning-expired');
    assert.equal(expired.length, 1);
    assert.equal(expired[0].line, 5);
    assert.ok(expired[0].age_days > 10);

    const section = find("docs/rules.md", "deprecated-section");
    assert.deepEqual(section.map((item) => item.line), [3]);
    assert.deepEqual(find("docs/rules.md", "deprecated-line").map((item) => item.line), [11, 13]);

    assert.deepEqual(find(".super-code/BRIEF.md", "stale-verification").map((item) => item.line), [4]);
    assert.equal(find(".super-code/CONSTRAINTS.md", "stale-verification").length, 0, "14 天未超 365 天");
    assert.equal(list.filter((item) => item.path.includes("fine.yaml")).length, 0, "正常记录不入选");

    const plain = cli(["--root", ctx.root], ctx.root);
    assert.equal(plain.code, 0, "不带命令默认 dry-run scan");
    assert.ok(plain.stdout.includes("只读"));
  } finally {
    ctx.cleanup();
  }
});

test("scan 参数错误与 --help", () => {
  const ctx = setup();
  try {
    const help = cli(["--help"], ctx.root);
    assert.equal(help.code, 0);
    assert.ok(help.stdout.includes("rules-gc.mjs"));

    const badData = cli(["scan", "--root", ctx.root, "--data", "{"], ctx.root);
    assert.equal(badData.code, 2);
    const badDate = cli(["scan", "--root", ctx.root, "--data", '{"today":"not-a-date"}'], ctx.root);
    assert.equal(badDate.code, 2);
    const unknown = cli(["scan", "--root", ctx.root, "--oops"], ctx.root);
    assert.equal(unknown.code, 2);
    const missingRoot = cli(["scan", "--root", path.join(ctx.root, "nope")], ctx.root);
    assert.equal(missingRoot.code, 2);
  } finally {
    ctx.cleanup();
  }
});

test("apply 拒绝缺确认字段或空 items 的清单（exit 1，不写文件）", () => {
  const cases = [
    { items: [{ path: "docs/rules.md", line: 3, kind: "deprecated-section" }], confirmed_at: TODAY },
    { items: [{ path: "docs/rules.md", line: 3, kind: "deprecated-section" }], confirmed_by: "alice" },
    { confirmed_by: "alice", confirmed_at: TODAY, items: [] },
  ];
  for (const manifest of cases) {
    const ctx = fixture();
    try {
      const res = apply(ctx.root, ctx.tmp, manifest);
      assert.equal(res.code, 1, JSON.stringify(manifest));
      assert.equal(res.stdout.trim(), "", "拒绝时 stdout 不输出结构化报告");
      assert.equal(read(ctx.root, "docs/rules.md"), RULES_MD, "拒绝时不修改文件");
      assert.equal(fs.existsSync(path.join(ctx.root, ".super-code", "gc-archive")), false, "拒绝时不归档");
    } finally {
      ctx.cleanup();
    }
  }
});

test("apply 归档整份文件后精确删除行/章节并保留上下文", () => {
  const ctx = fixture();
  try {
    const manifest = {
      confirmed_by: "alice",
      confirmed_at: TODAY,
      items: [
        { path: "docs/rules.md", line: 3, kind: "deprecated-section" },
        { path: "docs/rules.md", line: 11, kind: "deprecated-line" },
        { path: "docs/rules.md", line: 13, kind: "deprecated-line" },
        { path: '.tmp/craft/super-code-learnings/revoked.yaml', line: 3, kind: 'learning-status' },
        { path: ".super-code/BRIEF.md", line: 4, kind: "stale-verification" },
      ],
    };
    const res = apply(ctx.root, ctx.tmp, manifest);
    assert.equal(res.code, 0, res.stdout + res.stderr);
    assert.equal(res.stdout.trim().split(/\r?\n/).length, 1, "--json 只输出单行");
    const report = JSON.parse(res.stdout);
    assert.equal(report.archived.length, 3, "同一文件只归档一次");
    assert.equal(report.deleted.length, 5);
    assert.equal(report.skipped.length, 0);

    const rules = read(ctx.root, "docs/rules.md");
    assert.ok(rules.startsWith("# 规则\n\n## 现行规则\n"), "章节删除保留后续上下文");
    assert.ok(rules.includes("这是现行规则，保留。"));
    assert.ok(!rules.includes("Deprecated"), "章节标题已删");
    assert.ok(!rules.includes("已作废"), "标记行已删");
    assert.ok(!rules.includes("superseded by"), "标记行已删");
    assert.ok(!rules.includes("这条规则已经废弃，保留上下文。"), "章节正文一并删除");

    const yaml = read(ctx.root, '.tmp/craft/super-code-learnings/revoked.yaml');
    assert.ok(!yaml.includes("status: revoked"));
    assert.ok(yaml.includes('id: "revoked-1"'), "其他字段保留");
    assert.ok(!read(ctx.root, ".super-code/BRIEF.md").includes("Last verified"), "仅删目标行");

    assert.equal(read(ctx.root, ".super-code/gc-archive/docs/rules.md.2026-12-15.bak"), RULES_MD);
    assert.equal(read(ctx.root, '.super-code/gc-archive/.tmp/craft/super-code-learnings/revoked.yaml.2026-12-15.bak'), REVOKED_YAML);
    assert.equal(read(ctx.root, ".super-code/gc-archive/.super-code/BRIEF.md.2026-12-15.bak"), BRIEF_MD);

    const after = scanJson(ctx.root);
    assert.equal(after.some((item) => item.path.startsWith(".super-code/gc-archive/")), false, "归档目录不再被扫描");
  } finally {
    ctx.cleanup();
  }
});

test("apply 无法安全删除的条目进入 skipped 且不改原文件", () => {
  const ctx = setup();
  try {
    write(ctx.root, "docs/unsafe.md", "# 标题\n\n本行已作废，保留原文。\n");
    write(ctx.root, "docs/empty.md", "已作废\n");
    write(ctx.root, "docs/ok.md", "# 说明\n\n此段已作废。\n\n保留这段。\n");
    const manifest = {
      confirmed_by: "alice",
      confirmed_at: TODAY,
      items: [
        { path: "docs/unsafe.md", line: 99, kind: "deprecated-line" },
        { path: "docs/unsafe.md", line: 1, kind: "deprecated-line" },
        { path: "docs/empty.md", line: 1, kind: "deprecated-line" },
        { path: "../escape.md", line: 1, kind: "deprecated-line" },
        { path: "docs/ok.md", line: 3, kind: "deprecated-line" },
      ],
    };
    const res = apply(ctx.root, ctx.tmp, manifest);
    assert.equal(res.code, 1, "存在 skipped 时退出 1");
    const report = JSON.parse(res.stdout);
    assert.equal(report.deleted.length, 1, "有效条目仍被处理");
    assert.equal(report.skipped.length, 4);
    const reasons = report.skipped.map((item) => item.reason).join(" | ");
    assert.ok(reasons.includes("超出文件范围"));
    assert.ok(reasons.includes("该行内容与候选不符"));
    assert.ok(reasons.includes("删除后文件将为空"));
    assert.ok(reasons.includes("路径不合法"));

    assert.equal(read(ctx.root, "docs/unsafe.md"), "# 标题\n\n本行已作废，保留原文。\n");
    assert.equal(read(ctx.root, "docs/empty.md"), "已作废\n");
    const ok = read(ctx.root, "docs/ok.md");
    assert.ok(!ok.includes("此段已作废"));
    assert.ok(ok.includes("保留这段。"));
    assert.ok(fs.existsSync(path.join(ctx.root, ".super-code", "gc-archive", "docs", "ok.md.2026-12-15.bak")));
    assert.equal(fs.existsSync(path.join(ctx.root, ".super-code", "gc-archive", "docs", "unsafe.md.2026-12-15.bak")), false);
  } finally {
    ctx.cleanup();
  }
});

test("apply 归档已存在时整份文件不动；保留 CRLF 换行风格", () => {
  const ctx = setup();
  try {
    const doc = "## Deprecated 段\r\n\r\n作废内容。\r\n\r\n## 保留\r\n\r\n保留内容。\r\n";
    write(ctx.root, "docs/crlf.md", doc);
    const archive = path.join(ctx.root, ".super-code", "gc-archive", "docs", "crlf.md.2026-12-15.bak");
    fs.mkdirSync(path.dirname(archive), { recursive: true });
    fs.writeFileSync(archive, "旧备份\n");

    const manifest = {
      confirmed_by: "alice",
      confirmed_at: TODAY,
      items: [{ path: "docs/crlf.md", line: 1, kind: "deprecated-section" }],
    };
    const res = apply(ctx.root, ctx.tmp, manifest);
    assert.equal(res.code, 1);
    const report = JSON.parse(res.stdout);
    assert.equal(report.deleted.length, 0);
    assert.equal(report.skipped.length, 1);
    assert.ok(report.skipped[0].reason.includes("归档文件已存在"));
    assert.equal(read(ctx.root, "docs/crlf.md"), doc, "归档冲突不改原文件");
    assert.equal(read(ctx.root, ".super-code/gc-archive/docs/crlf.md.2026-12-15.bak"), "旧备份\n", "旧备份不覆盖");

    fs.rmSync(archive);
    const retry = apply(ctx.root, ctx.tmp, manifest);
    assert.equal(retry.code, 0, retry.stdout);
    const updated = read(ctx.root, "docs/crlf.md");
    assert.ok(!updated.includes("\n") || !updated.includes("\r\r"), "换行未损坏");
    assert.ok(updated.includes("保留内容。"), "上下文保留");
    assert.ok(!updated.includes("作废内容。"), "章节已删");
    assert.equal(read(ctx.root, ".super-code/gc-archive/docs/crlf.md.2026-12-15.bak"), doc, "归档为删除前原文");
  } finally {
    ctx.cleanup();
  }
});
