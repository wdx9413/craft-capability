#!/usr/bin/env node
/**
 * test-context-guard.mjs — fixture tests for hooks/context-guard.mjs。
 *
 * 上下文守卫必须在达阈值时阻断、有新鲜交接时不重复阻断、无数据时 fail-open。
 * 测试通过 stdin 注入 JSON，并在临时目录中生成交接清单；绝不污染源目录。
 *
 * Usage:
 *   node --test scripts/test-context-guard.mjs
 *   node scripts/test-context-guard.mjs --help
 */

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, "..");
const guard = path.join(root, "hooks", "context-guard.mjs");
const handoffScript = path.join(root, "scripts", "handoff.mjs");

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

function runHook(input, env = {}) {
  try {
    const stdout = execFileSync(process.execPath, [guard], {
      input: typeof input === "string" ? input : JSON.stringify(input),
      encoding: "utf8",
      stdio: ["pipe", "pipe", "ignore"],
      env: { ...process.env, ...env },
      cwd: project,
    });
    return { code: 0, json: JSON.parse(stdout.trim() || "{}") };
  } catch (err) {
    return { code: typeof err.status === "number" ? err.status : 2, stdout: String(err.stdout || "") };
  }
}

function generateHandoff(generatedAt) {
  const payload = JSON.stringify({ generated_at: generatedAt, goal: "测试目标" });
  execFileSync(process.execPath, [handoffScript, "generate", "--root", project, "--data", payload, "--json"], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
}

function clearHandoff() {
  const index = path.join(project, ".super-code", "handoff-index.json");
  if (fs.existsSync(index)) fs.rmSync(index, { force: true });
}

describe("context-guard.mjs", () => {
  it("达阈值且无新鲜交接：输出 block 并给出 generate 指令", () => {
    clearHandoff();
    const env = { SC_CONTEXT_USAGE_PCT: "0.85", SC_CONTEXT_THRESHOLD: "0.8" };
    const result = runHook({ hook_event_name: "UserPromptSubmit", cwd: project }, env);
    assert.equal(result.code, 0);
    assert.equal(result.json.decision, "block");
    assert.match(result.json.stopReason || result.json.reason, /上下文已达 85%/);
    assert.match(result.json.stopReason || result.json.reason, /handoff\.mjs"? generate --root \. --reason context-threshold/);
  });

  it("未达阈值：advisory 放行", () => {
    clearHandoff();
    const result = runHook({ cwd: project, context_usage_pct: 0.5 }, {});
    assert.equal(result.code, 0);
    assert.equal(result.json.continue, true);
    assert.match(result.json.reason, /below threshold/);
  });

  it("transcript 生产者：从最后一条 assistant usage 折算占用率", () => {
    clearHandoff();
    const transcript = path.join(tmp, "transcript.jsonl");
    fs.writeFileSync(transcript, [
      JSON.stringify({ type: "user", message: { role: "user", content: "hi" } }),
      JSON.stringify({ type: "assistant", message: { role: "assistant", usage: {
        input_tokens: 1000, cache_read_input_tokens: 159000, output_tokens: 1000,
      } } }),
    ].join("\n"));
    const result = runHook(
      { hook_event_name: "UserPromptSubmit", cwd: project, transcript_path: transcript },
      { SC_CONTEXT_WINDOW: "200000", SC_CONTEXT_THRESHOLD: "0.8" },
    );
    assert.equal(result.code, 0);
    assert.equal(result.json.decision, "block");
    assert.equal(result.json.source, "transcript.usage/context_window");
    assert.match(result.json.stopReason || result.json.reason, /上下文已达 81%/);
  });

  it("payload 来源优先：context_usage 与 context.tokens/max_tokens 生效", () => {
    clearHandoff();
    const byUsage = runHook({ cwd: project, context_usage: 0.9 }, {});
    assert.equal(byUsage.json.decision, "block");
    const byTokens = runHook({ cwd: project, context: { tokens: 90, max_tokens: 100 } }, {});
    assert.equal(byTokens.json.decision, "block");
    assert.match(byTokens.json.stopReason || byTokens.json.reason, /90%/);
  });

  it("已有 active 且新鲜交接：达阈值也不重复阻断", () => {
    // 用真实当前时间，确保 handoff 相对 context-guard 的 Date.now() 新鲜。
    generateHandoff(new Date(Date.now() - 60 * 60 * 1000).toISOString());
    const result = runHook({ cwd: project, context_usage_pct: 0.95 }, {});
    assert.equal(result.code, 0);
    assert.equal(result.json.decision, undefined);
    assert.equal(result.json.continue, true);
    assert.match(result.json.reason, /fresh handoff/);
  });

  it("交接过期（>24h）：达阈值仍阻断", () => {
    generateHandoff(new Date(Date.now() - 25 * 60 * 60 * 1000).toISOString());
    const result = runHook({ cwd: project, context_usage_pct: 0.9 }, {});
    assert.equal(result.json.decision, "block");
  });

  it("无用量数据：fail-open 且 reason 为 context usage unavailable", () => {
    clearHandoff();
    const result = runHook({ cwd: project, hook_event_name: "Stop" }, {});
    assert.equal(result.code, 0);
    assert.equal(result.json.continue, true);
    assert.equal(result.json.reason, "context usage unavailable");
  });

  it("错误输入 fail-open：非法 JSON 不阻断会话", () => {
    const result = runHook("{not json", {});
    assert.equal(result.code, 0);
    assert.equal(result.json.continue, true);
  });
});
