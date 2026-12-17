import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { buildReviewPacket, extractSignaturesFromDiff, main as reviewMain, parseReviewArgs, resolveReviewModel, runReview } from "./craft-review.mjs";
import { collectSignals } from "./classify.mjs";

test("craft-review builds redacted bounded packet and enforces LGTM / findings verdicts", async () => {
  const sampleDiff = [
    "diff --git a/src/OrderService.java b/src/OrderService.java",
    "@@ -40,5 +40,8 @@ public CreateOrderResp create(CreateOrderReq req)",
    "+public void closeConnection() {",
    "+  String phone = \"13812345678\";",
    "+  String api_key = \"sk_live_abcdefgh12345678\";",
    "+}",
  ].join("\n");

  const sigs = extractSignaturesFromDiff(sampleDiff);
  assert.ok(sigs.some((s) => s.includes("create(CreateOrderReq req)")));
  assert.ok(sigs.some((s) => s.includes("closeConnection")));

  const packet = buildReviewPacket({ diff: sampleDiff, requirement: "Fix connection leak\nPreserve API" });
  assert.ok(packet.redactionCount >= 2);
  assert.equal(packet.userPrompt.includes("13812345678"), false);
  assert.equal(packet.userPrompt.includes("sk_live_abcdefgh12345678"), false);
  assert.match(packet.systemPrompt, /STRICT NEGATIVE LIST/);
  assert.match(packet.systemPrompt, /LGTM/);

  const root = fs.mkdtempSync(path.join(os.tmpdir(), "craft-review-"));
  try {
    // An empty diff cannot establish approval
    const emptyRes = await runReview({ root, req: "", dryRun: false }, { diff: "" });
    assert.equal(emptyRes.verdict, "EMPTY");
    assert.equal(emptyRes.exitCode, 2);

    // Dry run returns redacted packet without network call
    const dryRes = await runReview({ root, req: "Fix leak", dryRun: true }, { diff: sampleDiff });
    assert.equal(dryRes.verdict, "DRY_RUN");
    assert.equal(dryRes.exitCode, 0);

    // Unconfigured model returns exit 2
    const uncfg = await runReview({ root, req: "Fix leak", dryRun: false }, { diff: sampleDiff, endpoint: null });
    assert.equal(uncfg.exitCode, 2);

    // Injected transport LGTM vs findings
    const ep = { protocol: "openai-compatible", baseUrl: "http://127.0.0.1:9999/v1", model: "gpt-test", apiKey: "" };
    const lgtm = await runReview({ root, req: "Fix leak", dryRun: false }, { diff: sampleDiff, endpoint: ep, transport: async () => "LGTM" });
    assert.equal(lgtm.exitCode, 0);
    assert.equal(lgtm.verdict, "LGTM");

    const findings = await runReview({ root, req: "Fix leak", dryRun: false }, { diff: sampleDiff, endpoint: ep, transport: async () => "HIGH: connection leak on line 42" });
    assert.equal(findings.exitCode, 1);
    assert.equal(findings.verdict, "FINDINGS");

    // Resolve model from .craft/config.yaml
    fs.mkdirSync(path.join(root, ".craft"), { recursive: true });
    fs.writeFileSync(path.join(root, ".craft", "config.yaml"), "review:\n  model: deepseek-chat\n  base_url: https://api.deepseek.com/v1\n  api_key_env: DS_KEY\n", "utf8");
    const resolved = resolveReviewModel(root, null, { DS_KEY: "token-val" });
    assert.equal(resolved.model, "deepseek-chat");
    assert.equal(resolved.apiKey, "token-val");

    assert.equal(parseReviewArgs(["--staged", "--dry-run", "--req", "abc"]).staged, true);
    assert.throws(() => parseReviewArgs(["--unknown"]), /unknown option/);
    assert.equal(await reviewMain(["--help"]), 0);
    assert.equal(await reviewMain(["--unknown"]), 2);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("classify supports quantified L1/L2/L3 routing and >5 caller dynamic escalation", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "craft-classify-"));
  try {
    const l1 = collectSignals(root, { files: ["src/a.ts"], callers: 2 });
    assert.equal(l1.recommendedTier, "L1");
    assert.equal(l1.escalationRequired, false);

    // L1 escalates to L2 when callers > 5
    const escL2 = collectSignals(root, { files: ["src/a.ts"], callers: 7 });
    assert.equal(escL2.recommendedTier, "L2");
    assert.equal(escL2.escalationRequired, true);
    assert.ok(escL2.reasonCodes.includes("IMPACT_ESCALATION"));

    // L2 (3-8 files) escalates to L3 when callers > 5
    const escL3 = collectSignals(root, { files: ["a.ts", "b.ts", "c.ts"], callers: 10 });
    assert.equal(escL3.recommendedTier, "L3");
    assert.equal(escL3.escalationRequired, true);

    // >8 files is already L3
    const bigL3 = collectSignals(root, { files: Array.from({ length: 9 }, (_, i) => `f${i}.ts`) });
    assert.equal(bigL3.recommendedTier, "L3");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("review resolves local settings without silently substituting a requested model", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "craft-review-home-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const originalHome = process.env.HOME;
  process.env.HOME = root;
  try {
    assert.equal(resolveReviewModel(root, null, {}), null);
  } finally {
    process.env.HOME = originalHome;
  }
  const env = { HOME: root, LOCAL_KEY: "fixture" };
  assert.equal(resolveReviewModel(root, null, env), null);
  const dir = path.join(root, ".craft_data");
  fs.mkdirSync(dir);
  const local = { id: "local", model: "test", baseUrl: "http://localhost:8080/", apiKeyEnv: "LOCAL_KEY" };
  const second = { id: "second", model: "other", protocol: "anthropic", baseUrl: "http://localhost:8081", apiKey: "fixture" };
  const save = models => fs.writeFileSync(path.join(dir, "settings.json"), JSON.stringify({ models }));
  save([null, {}, { model: "partial", baseUrl: "" }]);
  assert.equal(resolveReviewModel(root, "partial", env), null);
  save([{ baseUrl: "http://localhost" }]);
  assert.equal(resolveReviewModel(root, null, env), null);
  save([local]);
  assert.deepEqual(resolveReviewModel(root, null, env), {
    protocol: "openai-compatible", baseUrl: "http://localhost:8080", model: "test", apiKeyEnv: "LOCAL_KEY", apiKey: "fixture",
  });
  save([local, second]);
  assert.equal(resolveReviewModel(root, null, env), null);
  assert.equal(resolveReviewModel(root, "missing", env), null);
  assert.equal(resolveReviewModel(root, "second", env).protocol, "anthropic");
  assert.equal(resolveReviewModel(root, "test", { HOME: root }).apiKey, "");
  save([{ ...second, baseUrl: "https://example.org" }]);
  assert.throws(() => resolveReviewModel(root, null, env), /loopback/);
});

test("blank model output cannot look like approval", async () => {
  const result = await runReview({ root: process.cwd() }, { diff: "+test", endpoint: {}, transport: async () => " " });
  assert.equal(result.exitCode, 1);
  assert.match(result.text, /empty response/);
});

test("partial, mixed and ambiguous review results cannot pass", async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "craft-partial-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const diff = "+测试内容";
  assert.throws(() => parseReviewArgs(["--staged", "--base", "main"]), /mutually exclusive/);
  const mixed = await runReview({ root }, { diff, endpoint: {}, transport: async () => "LGTM\nHIGH: leak" });
  assert.equal(mixed.exitCode, 1);
  fs.mkdirSync(path.join(root, ".craft"));
  fs.writeFileSync(path.join(root, ".craft/config.yaml"), "review:\n  max_diff_bytes: 5\n");
  const preview = await runReview({ root, dryRun: true }, { diff });
  assert.match(preview.text, /\+测\n\.\.\. \[diff truncated/);
  const partial = await runReview({ root }, { diff, endpoint: {}, transport: () => assert.fail("partial review sent") });
  assert.equal(partial.verdict, "TRUNCATED");
  assert.equal(partial.exitCode, 2);
});
