import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { decideWriteGuard } from "../craft-super-code/hooks/write-guard.mjs";
import { decideStopGate } from "../craft-super-code/hooks/stop-gate.mjs";
import { startTask, checkOwner } from "../craft-super-code/scripts/lib/continuity.mjs";
import { writeTaskState, recordTaskEvidence, evaluateDeliveryEvidence } from "../craft-super-code/scripts/lib/task-state.mjs";
import { resolveBranchDecision, resolveMultiRepoDecision } from "../craft-super-code/scripts/lib/git-topology.mjs";
import { decideSlimHook, analyzeSlimCommand } from "../craft-slim/hook.mjs";
import { runDataSecCli } from "../craft-datasec/cli.ts";
import { TokenVault } from "../craft-datasec/vault.ts";
import { estimateCostUsd, matchModelPrice } from "../craft-usage/pricing.ts";
import { parseCodexLines } from "../craft-usage/transcripts.ts";
import { parseSourceStructure } from "../craft-codebase/structural-parser.ts";
import { StructuralCodebaseIndex } from "../craft-codebase/structural-index.ts";
import { runCraftCbAsync } from "../craft-codebase/cli.ts";
import { LazyLspBroker } from "../craft-codebase/lsp-broker.ts";
import { CraftContextStore } from "../craft-context/context-cli-store.ts";

import { isolatedState } from '../craft-super-code/scripts/fixtures/isolated-state.mjs';
import { recordTrust } from '../shared/trust.mjs';
import { getCustomRulesStatus } from '../craft-datasec/custom-rules.ts';

const CAP_ROOT = path.resolve(import.meta.dirname, "..");
const CLASSIFY_BIN = path.resolve(import.meta.dirname, "../craft-super-code/scripts/classify.mjs");
const BASH_GUARD_BIN = path.resolve(import.meta.dirname, "../craft-super-code/hooks/bash-guard.mjs");

function initGitRepo(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "sc-v041-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
  execFileSync("git", ["init", "-q", "-b", "main"], { cwd: root });
  execFileSync("git", ["config", "user.email", ["test", "example.invalid"].join("@")], { cwd: root });
  execFileSync("git", ["config", "user.name", "Test"], { cwd: root });
  fs.writeFileSync(path.join(root, "README.md"), "# demo\n");
  execFileSync("git", ["add", "."], { cwd: root });
  execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: root });
  return root;
}

test("default auto plan allows direct editing without 15-stage write-guard lock while --strict-lifecycle enforces it", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "sc-auto-free-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
  execFileSync("git", ["init", "-q", "-b", "main"], { cwd: root });
  execFileSync("git", ["config", "user.email", ["test", "example.invalid"].join("@")], { cwd: root });
  execFileSync("git", ["config", "user.name", "Test"], { cwd: root });
  fs.writeFileSync(path.join(root, "app.js"), "export const x = 0;\n");
  execFileSync("git", ["add", "."], { cwd: root });
  execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: root });
  const plan = (...args) => JSON.parse(spawnSync(process.execPath, [CLASSIFY_BIN, "--root", root, "--gate", "plan", "--json", "--files", "app.js", "--acceptance", "ok", ...args], { encoding: "utf8" }).stdout);

  const normal = plan("--task-id", "t-auto");
  assert.equal(normal.action, "IMPLEMENT");
  const allowed = decideWriteGuard({
    cwd: root, hook_event_name: "PreToolUse", tool_name: "Write",
    tool_input: { file_path: path.join(root, "app.js"), content: "export const x = 1;\n" },
  }, { env: { SC_TASK_ID: "t-auto", SC_CONTINUITY: "off" } });
  assert.equal(allowed.continue, true);

  const strict = plan("--task-id", "t-strict", "--strict-lifecycle");
  assert.equal(strict.action, "IMPLEMENT");
  const denied = decideWriteGuard({
    cwd: root, hook_event_name: "PreToolUse", tool_name: "Write",
    tool_input: { file_path: path.join(root, "app.js"), content: "export const x = 1;\n" },
  }, { env: { SC_TASK_ID: "t-strict", SC_CONTINUITY: "off" } });
  assert.equal(denied.hookSpecificOutput.permissionDecision, "deny");
  assert.match(denied.hookSpecificOutput.permissionDecisionReason, /请先完成/);

  // Re-planning without --strict-lifecycle clears the flag cleanly.
  const relaxed = plan("--task-id", "t-strict");
  assert.equal(relaxed.action, "IMPLEMENT");
  const allowedAfterRelax = decideWriteGuard({
    cwd: root, hook_event_name: "PreToolUse", tool_name: "Write",
    tool_input: { file_path: path.join(root, "app.js"), content: "export const x = 1;\n" },
  }, { env: { SC_TASK_ID: "t-strict", SC_CONTINUITY: "off" } });
  assert.equal(allowedAfterRelax.continue, true);
});

test("write-guard slices multi-file apply_patch per file and stop-gate never invents fake command names", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "sc-patch-slice-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
  const goodPatch = [
    "*** Begin Patch",
    "*** Add File: src/app.ts",
    "+export const label = 'CREATE INDEX should only be checked in sql';",
    "*** Add File: db/ok.sql",
    "+ALTER TABLE order_info ADD INDEX idx_user_id (user_id);",
    "*** End Patch",
  ].join("\n");
  const allowRes = decideWriteGuard({
    cwd: root, hook_event_name: "PreToolUse", tool_name: "apply_patch", tool_input: { input: goodPatch },
  }, { env: { SC_CONTINUITY: "off" } });
  assert.equal(allowRes.continue, true);

  const badPatch = [
    "*** Begin Patch",
    "*** Add File: src/app.ts",
    "+export const ok = 1;",
    "*** Add File: db/bad.sql",
    "+CREATE INDEX idx_bad ON order_01 (a);",
    "*** End Patch",
  ].join("\n");
  const denyRes = decideWriteGuard({
    cwd: root, hook_event_name: "PreToolUse", tool_name: "apply_patch", tool_input: { input: badPatch },
  }, { env: { SC_CONTINUITY: "off" } });
  assert.equal(denyRes.hookSpecificOutput.permissionDecision, "deny");
  assert.match(denyRes.hookSpecificOutput.permissionDecisionReason, /DDL AUTO-FIX/);

  // Stop-gate emits real craft-delivery.mjs instead of non-existent craft-map.mjs / craft-qa.mjs
  execFileSync("git", ["init", "-q"], { cwd: root });
  execFileSync("git", ["config", "user.email", ["test", "example.invalid"].join("@")], { cwd: root });
  execFileSync("git", ["config", "user.name", "Test"], { cwd: root });
  fs.writeFileSync(path.join(root, "app.js"), "export const v = 1;\n");
  execFileSync("git", ["add", "."], { cwd: root });
  execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: root });
  writeTaskState(root, { taskId: "sg", mode: "auto", lifecycle: true, scopeFiles: ["app.js"], acceptanceItems: ["works"], approved: true }, { approvePlan: true });
  fs.writeFileSync(path.join(root, "app.js"), "export const v = 2;\n");
  const fpDigest = JSON.parse(spawnSync(process.execPath, ["-e", `
    import { computeTargetFingerprint } from "./craft-super-code/scripts/lib/diff-fingerprint.mjs";
    console.log(JSON.stringify(computeTargetFingerprint(${JSON.stringify(root)})));
  `], { cwd: path.resolve(import.meta.dirname, ".."), encoding: "utf8" }).stdout).digest;
  recordTaskEvidence(root, "verify", { ok: true, exitCode: 0, diffHash: fpDigest }, { taskId: "sg" });
  recordTaskEvidence(root, "coverage", { ok: true, diffHash: fpDigest, lines: { total: 1, covered: 1 }, branches: { total: 0, covered: 0 } }, { taskId: "sg" });
  recordTaskEvidence(root, "review", { ok: true, verdict: "LGTM", diffHash: fpDigest }, { taskId: "sg" });
  const stopRes = decideStopGate({ cwd: root, hook_event_name: "Stop" }, { env: { SC_TASK_ID: "sg", SC_CONTINUITY: "off" } });
  assert.equal(stopRes.decision, "block");
  assert.doesNotMatch(stopRes.reason, /craft-(?:map|qa|documentation)\.mjs/);
  assert.match(stopRes.reason, /craft-delivery\.mjs/);
});

test("continuity lock recovers from stale dead-PID writer.lock without permanent deadlock", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "sc-lock-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 4 }));
  execFileSync("git", ["init", "-q", "-b", "main"], { cwd: root });
  execFileSync("git", ["config", "user.email", ["test", "example.invalid"].join("@")], { cwd: root });
  execFileSync("git", ["config", "user.name", "Test"], { cwd: root });
  fs.writeFileSync(path.join(root, "a.txt"), "1");
  execFileSync("git", ["add", "."], { cwd: root });
  execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: root });
  execFileSync("git", ["checkout", "-q", "-b", "feat/demo"], { cwd: root });
  const lockDir = path.join(root, ".git", "craft");
  fs.mkdirSync(lockDir, { recursive: true });
  fs.writeFileSync(path.join(lockDir, "writer.lock"), "99999999:0");
  const wtPath = path.join(os.tmpdir(), `sc-wt-${Date.now()}`);
  t.after(() => fs.rmSync(wtPath, { recursive: true, force: true }));
  const started = startTask(root, { baseBranch: "main", branch: "feat/demo-wt", worktreePath: wtPath }, { topic: "demo", owner: "sess-1" });
  assert.ok(started.taskId);
  assert.doesNotThrow(() => checkOwner(started.worktreePath, "sess-1", true));
});

test("bash-guard unwraps craft-slim wrappers and craft-slim defers to custom datasec rules & blocks destructive find", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "sc-slim-sec-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
  for (const dangerous of [
    'node "/opt/craft-slim.mjs" --hint list -- rm -rf /',
    '/usr/local/bin/node /opt/craft-slim.mjs --hint list -- rm -rf /',
    'node --no-warnings /opt/craft-slim/slim.mjs --hint list -- rm -rf /',
  ]) {
    const guardOut = spawnSync(process.execPath, [BASH_GUARD_BIN], {
      input: JSON.stringify({ hook_event_name: "PreToolUse", tool_name: "Bash", tool_input: { command: dangerous } }),
      encoding: "utf8",
    });
    assert.equal(JSON.parse(guardOut.stdout).hookSpecificOutput?.permissionDecision, "deny", dangerous);
  }

  assert.equal(analyzeSlimCommand("find . -name '*.tmp' -delete"), null);
  assert.equal(analyzeSlimCommand("find . -exec rm {} +"), null);
  assert.equal(analyzeSlimCommand("node --test tests/a.test.mjs")?.hint, "log");

  fs.mkdirSync(path.join(root, ".craft"), { recursive: true });
  fs.writeFileSync(path.join(root, ".craft", "datasec-rules.local.md"), "---\nname: custom_emp\npattern: EMP-[0-9]{6}\n---\n");
  const decide = () => decideSlimHook({
    cwd: root,
    tool_input: { command: "git log --grep EMP-123456" },
  }, { env: isolatedState });
  assert.match(decide().hookSpecificOutput.updatedInput.command, /--no-save/);
  const options = { dataDir: isolatedState.CRAFT_DATA_DIR };
  const status = getCustomRulesStatus(root, options);
  assert.equal(status.state, 'untrusted');
  recordTrust('datasec-custom-rules', root, status.digest, options);
  assert.equal(getCustomRulesStatus(root, options).count, 1);
  assert.deepEqual(decide(), {});
});

test("craft-datasec doctor succeeds under default rules and Antigravity Stop preserves TokenVault", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sc-ds-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const doc = runDataSecCli(["doctor"], "", { CRAFT_DATASEC_DIR: dir });
  assert.equal(doc.exitCode, 0);
  const parsed = JSON.parse(doc.stdout);
  assert.ok(parsed.count >= 2);

  const vault = new TokenVault(dir, "conv-keep", "antigravity");
  const tok = vault.token("phone", ["138", "0013", "8000"].join(""));
  vault.flush();
  vault.close();
  const stopOut = runDataSecCli(["antigravity", "Stop"], JSON.stringify({ conversationId: "conv-keep" }), { CRAFT_DATASEC_DIR: dir });
  assert.equal(stopOut.exitCode, 0);
  const reopened = new TokenVault(dir, "conv-keep", "antigravity");
  assert.equal(reopened.isKnown(tok), true);
  reopened.close();
});

test("craft-usage avoids OpenAI double-charging, respects tier suffixes, and parses Codex token_count events", () => {
  assert.equal(matchModelPrice("gpt-5-mini-2026-01", { "gpt-5": { input: 1.25, output: 10 }, "gpt-5-mini": { input: 0.25, output: 2 } })?.key, "gpt-5-mini");
  assert.equal(matchModelPrice("gpt-5-mini", { "gpt-5": { input: 1.25, output: 10 } }), null);
  const opus46 = estimateCostUsd("claude-opus-4-6", { input_tokens: 1_000_000, output_tokens: 0 });
  assert.equal(opus46.usd, 5);
  const openaiCost = estimateCostUsd("gpt-5", { input_tokens: 1_000_000, cache_read_tokens: 800_000, output_tokens: 100_000, reasoning_tokens: 60_000 });
  // 200k uncached input ($0.25) + 800k cached ($0.10) + 100k total output ($1.00) = $1.35 (not $2.95)
  assert.equal(openaiCost.usd, 1.35);

  const parsed = parseCodexLines([
    JSON.stringify({ type: "turn_context", payload: { turn_id: "t1", model: "gpt-5" } }),
    JSON.stringify({
      type: "event_msg",
      timestamp: "2026-12-22T10:00:00Z",
      payload: { type: "token_count", turn_id: "t1", info: { total_token_usage: { input_tokens: 500, output_tokens: 100 }, last_token_usage: { input_tokens: 500, cached_input_tokens: 200, output_tokens: 100 } } },
    }),
    // Duplicate snapshot with later timestamp must be deduplicated
    JSON.stringify({
      type: "event_msg",
      timestamp: "2026-12-22T10:00:01Z",
      payload: { type: "token_count", turn_id: "t1", info: { total_token_usage: { input_tokens: 500, output_tokens: 100 }, last_token_usage: { input_tokens: 500, cached_input_tokens: 200, output_tokens: 100 } } },
    }),
  ]);
  assert.equal(parsed.usage.length, 1);
  assert.equal(parsed.usage[0]?.usage.input_tokens, 500);

  // When token_usage_record is present, event_msg:token_count must not double-count
  const mixed = parseCodexLines([
    JSON.stringify({ type: "turn_context", payload: { turn_id: "t1", model: "gpt-5" } }),
    JSON.stringify({ type: "token_usage_record", timestamp: "2026-12-22T10:00:00Z", payload: { response_id: "r1", turn_id: "t1", usage: { input_tokens: 500, output_tokens: 100 } } }),
    JSON.stringify({ type: "event_msg", timestamp: "2026-12-22T10:00:00Z", payload: { type: "token_count", turn_id: "t1", info: { last_token_usage: { input_tokens: 500, output_tokens: 100 } } } }),
  ]);
  assert.equal(mixed.usage.length, 1);
});

test("craft-codebase parses multiline signatures, Java package/interface methods, Go type groups, qualified names, and multi-def LSP", async (t) => {
  const tsParsed = parseSourceStructure("svc.ts", [
    "export class OrderService {",
    "  // fakeCall() inside comment must be ignored",
    "  async createOrder(",
    "    userId: string,",
    "    amount: number,",
    "  ): Promise<void> {",
    "    realCall(userId);",
    "  }",
    "}",
  ].join("\n"), "typescript");
  const createSym = tsParsed.symbols.find((s) => s.name === "createOrder");
  assert.ok(createSym);
  assert.equal(createSym.qualifiedName, "OrderService.createOrder");
  assert.ok(tsParsed.references.some((r) => r.symbolName === "realCall"));
  assert.ok(!tsParsed.references.some((r) => r.symbolName === "fakeCall"));

  const javaParsed = parseSourceStructure("OrderService.java", [
    "class OrderService {",
    "  OrderService(OrderRepo repo) {",
    "    initRepo(repo);",
    "  }",
    "  Order createOrder(",
    "    Order req",
    "  ) {",
    "    validateOrder(req);",
    "    return buildResult(req);",
    "  }",
    "}",
    "interface OrderRepo {",
    "  Order findById(",
    "    long id",
    "  );",
    "  void deleteById(long id);",
    "}",
  ].join("\n"), "java");
  assert.ok(javaParsed.symbols.some((s) => s.qualifiedName === "OrderService.OrderService" && s.kind === "constructor"));
  assert.ok(javaParsed.symbols.some((s) => s.qualifiedName === "OrderService.createOrder"));
  assert.ok(!javaParsed.symbols.some((s) => s.name === "validateOrder" || s.name === "buildResult"));
  assert.ok(javaParsed.references.some((r) => r.symbolName === "validateOrder"));
  assert.ok(javaParsed.references.some((r) => r.symbolName === "buildResult"));
  assert.ok(javaParsed.symbols.some((s) => s.qualifiedName === "OrderRepo.findById"));
  assert.ok(javaParsed.symbols.some((s) => s.qualifiedName === "OrderRepo.deleteById"));

  const goParsed = parseSourceStructure("types.go", [
    "package demo",
    "type (",
    "  User struct {",
    "    ID int",
    "    Name string",
    "  }",
    "  Alias = string",
    "  Handler func(int) error",
    ")",
    "func (u *User) Save(",
    "  ctx Context,",
    ") error {",
    "  return nil",
    "}",
  ].join("\n"), "go");
  assert.ok(goParsed.symbols.some((s) => s.name === "User" && s.kind === "struct"));
  assert.ok(!goParsed.symbols.some((s) => s.name === "ID" || s.name === "Name"));
  assert.ok(goParsed.symbols.some((s) => s.name === "Alias"));
  assert.ok(goParsed.symbols.some((s) => s.name === "Handler"));
  assert.ok(goParsed.symbols.some((s) => s.qualifiedName === "User.Save"));

  const root = fs.mkdtempSync(path.join(os.tmpdir(), "sc-cb-multi-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
  fs.mkdirSync(path.join(root, ".craft"), { recursive: true });
  fs.writeFileSync(path.join(root, ".craft", "config.yaml"), "codebase:\n  lsp:\n    typescript:\n      command: mock-ts\n");
  fs.writeFileSync(path.join(root, "a.ts"), "export class A {\n  run() { return 1; }\n}\n");
  fs.writeFileSync(path.join(root, "b.ts"), "export class B {\n  run() { return 2; }\n}\n");
  const idx = new StructuralCodebaseIndex(root);
  assert.equal(idx.findSymbolLocations("A.run").length, 1);
  assert.equal(idx.findSymbolLocations("run").length, 2);
  idx.close();

  const queries = [];
  const broker = new LazyLspBroker({
    transport: async (_spec, method, params) => {
      if (method === "textDocument/references") {
        queries.push(String(params.textDocument.uri));
        return [{ uri: params.textDocument.uri, range: { start: { line: 0, character: 0 } } }];
      }
      return [];
    },
  });
  const query = () => runCraftCbAsync(['impact', 'run', '--root', root, '--lsp', '--json'], root, broker);
  assert.equal(JSON.parse((await query()).output).lsp.status, 'untrusted_config');
  assert.deepEqual(queries, []);
  recordTrust('lsp', root, idx.lspConfigStatus.digest);
  const res = await query();
  assert.equal(res.exitCode, 0);
  assert.equal(queries.length, 2);
  assert.match(JSON.parse(res.output).lsp.note, /\[lsp:typescript\] 2 semantic/);
});

test("craft-context search suppresses unrelated repo-scope noise on mismatched queries", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "sc-ctx-noise-"));
  const globalDir = fs.mkdtempSync(path.join(os.tmpdir(), "sc-ctx-global-"));
  t.after(() => {
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(globalDir, { recursive: true, force: true });
  });
  const store = new CraftContextStore(root, { globalDir });
  const res = store.upsert({
    member: "knowledge",
    concept: "rule",
    scopeTier: "local",
    scopeTag: `repo/${path.basename(root).toLowerCase()}`,
    tags: ["mysql", "sharding"],
    summary: "订单表按 user_id 分片规则",
    sections: {
      conclusion: "禁止跨分片 JOIN 查询",
      boundary: "订单服务",
      verification: "查看 sharding.yaml",
    },
    verified: true,
    confirmedByUser: true,
  });
  assert.equal(res.ok, true);
  const unrelated = store.search("帮我写一个快速排序算法", { currentPath: root, recordRecall: false });
  assert.equal(unrelated.items.length, 0);
  const related = store.search("订单表分片规则", { currentPath: root, recordRecall: false });
  assert.equal(related.items.length, 1);
});

test("smart review skips low-risk small diffs & pure tests while blocking large or high-risk diffs, and docs default to zh-CN with override", (t) => {
  const root = initGitRepo(t);
  // 1) Default docs.language is zh-CN and policy supports review config
  fs.mkdirSync(path.join(root, ".super-code"), { recursive: true });
  const initZh = spawnSync(process.execPath, [path.join(CAP_ROOT, "craft-super-code/scripts/init-docs.mjs"), "--root", root], { encoding: "utf8" });
  assert.equal(initZh.status, 0, initZh.stderr);
  assert.match(fs.readFileSync(path.join(root, "CONTEXT.md"), "utf8"), /# 术语表/);

  // Override via .super-code/policy.json docs.language = "en"
  fs.writeFileSync(path.join(root, ".super-code/policy.json"), JSON.stringify({
    version: 1,
    docs: { language: "en" },
    review: { mode: "smart", maxSmallFiles: 2, maxSmallLines: 80 },
  }), "utf8");
  const initEn = spawnSync(process.execPath, [path.join(CAP_ROOT, "craft-super-code/scripts/init-docs.mjs"), "--root", root, "--force"], { encoding: "utf8" });
  assert.equal(initEn.status, 0, initEn.stderr);
  assert.match(fs.readFileSync(path.join(root, "CONTEXT.md"), "utf8"), /# Glossary/);

  // 2) Small low-risk diff -> smart review marks review not_applicable (low_risk_small_diff)
  const smallRepo = initGitRepo(t);
  fs.writeFileSync(path.join(smallRepo, "src.ts"), "export const x = 1;\n");
  const smallEv = evaluateDeliveryEvidence(smallRepo, { env: {} });
  assert.equal(smallEv.checks.review.status, "not_applicable");
  assert.equal(smallEv.checks.review.reason, "low_risk_small_diff");

  // 3) Pure test edit -> smart review marks review not_applicable (pure_tests)
  const testOnlyRepo = initGitRepo(t);
  fs.writeFileSync(path.join(testOnlyRepo, "foo.test.ts"), Array.from({ length: 120 }, (_, i) => `const t${i} = ${i};`).join("\n"));
  const testOnlyEv = evaluateDeliveryEvidence(testOnlyRepo, { env: {} });
  assert.equal(testOnlyEv.checks.review.status, "not_applicable");
  assert.equal(testOnlyEv.checks.review.reason, "pure_tests");

  // 4) High-risk path (auth / sql) -> smart review still requires independent review
  const riskRepo = initGitRepo(t);
  fs.mkdirSync(path.join(riskRepo, "src/auth"), { recursive: true });
  fs.writeFileSync(path.join(riskRepo, "src/auth/login.ts"), "export const ok = true;\n");
  const riskEv = evaluateDeliveryEvidence(riskRepo, { env: {} });
  assert.equal(riskEv.checks.review.status, "unverified");
  assert.equal(riskEv.checks.review.reason, "missing_review");

  // 5) Large diff (>2 files) -> smart review requires independent review
  const bigRepo = initGitRepo(t);
  fs.writeFileSync(path.join(bigRepo, "a.ts"), "export const a = 1;\n");
  fs.writeFileSync(path.join(bigRepo, "b.ts"), "export const b = 2;\n");
  fs.writeFileSync(path.join(bigRepo, "c.ts"), "export const c = 3;\n");
  const bigEv = evaluateDeliveryEvidence(bigRepo, { env: {} });
  assert.equal(bigEv.checks.review.status, "unverified");
  assert.equal(bigEv.checks.review.reason, "missing_review");

  // 6) Problem-group worktree reuse: sole active unmerged worktree is reused by default; --new (forceNew) creates a new branch
  const wtBase = fs.mkdtempSync(path.join(os.tmpdir(), "sc-wt-reuse-"));
  t.after(() => fs.rmSync(wtBase, { recursive: true, force: true, maxRetries: 4 }));
  const wtRepo = path.join(wtBase, "repo");
  fs.mkdirSync(wtRepo, { recursive: true });
  execFileSync("git", ["init", "-q", "-b", "main"], { cwd: wtRepo });
  execFileSync("git", ["config", "user.email", ["test", "example.invalid"].join("@")], { cwd: wtRepo });
  execFileSync("git", ["config", "user.name", "Test"], { cwd: wtRepo });
  fs.writeFileSync(path.join(wtRepo, "README.md"), "# demo\n");
  execFileSync("git", ["add", "."], { cwd: wtRepo });
  execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: wtRepo });
  const wt1 = path.join(wtBase, "wt-1");
  execFileSync("git", ["worktree", "add", "-q", "-b", "feat/csc-20261223-group-a", wt1, "main"], { cwd: wtRepo });
  fs.writeFileSync(path.join(wt1, "a.ts"), "export const a = 1;\n");
  execFileSync("git", ["add", "."], { cwd: wt1 });
  execFileSync("git", ["commit", "-q", "-m", "feat: step 1"], { cwd: wt1 });
  const reused = resolveBranchDecision(wtRepo, { demandType: "bugfix", topic: "完全不同措辞的同组子问题" });
  assert.equal(reused.action, "reuse_existing_worktree");
  assert.equal(reused.branch, "feat/csc-20261223-group-a");
  assert.equal(reused.reuseReason, "sole_active_worktree");
  const explicitNew = resolveBranchDecision(wtRepo, { demandType: "bugfix", topic: "全新独立需求", forceNew: true });
  assert.equal(explicitNew.action, "create_worktree");

  // 7) git.isolation="branch" checks out branch directly without .worktrees, and multi-repo --group aligns sibling repos
  const multiRoot = fs.mkdtempSync(path.join(os.tmpdir(), "sc-multi-repo-"));
  t.after(() => fs.rmSync(multiRoot, { recursive: true, force: true, maxRetries: 4 }));
  for (const name of ["svc-a", "svc-b"]) {
    const sub = path.join(multiRoot, name);
    fs.mkdirSync(sub, { recursive: true });
    execFileSync("git", ["init", "-q", "-b", "main"], { cwd: sub });
    execFileSync("git", ["config", "user.email", ["test", "example.invalid"].join("@")], { cwd: sub });
    execFileSync("git", ["config", "user.name", "Test"], { cwd: sub });
    fs.writeFileSync(path.join(sub, "README.md"), "# " + name + "\n");
    execFileSync("git", ["add", "."], { cwd: sub });
    execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: sub });
  }
  const multiAligned = resolveMultiRepoDecision(multiRoot, { group: "standard-sync-pre", isolation: "branch" });
  assert.equal(multiAligned.multiRepo, true);
  assert.equal(multiAligned.repos.length, 2);
  assert.equal(multiAligned.repos[0].action, "checkout_branch");
  assert.equal(multiAligned.repos[0].branch, "feat/standard-sync-pre");
  assert.equal(multiAligned.repos[1].action, "checkout_branch");
  assert.equal(multiAligned.repos[1].branch, "feat/standard-sync-pre");
});
