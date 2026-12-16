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
    // Empty diff returns LGTM
    const emptyRes = await runReview({ root, req: "", dryRun: false }, { diff: "" });
    assert.equal(emptyRes.verdict, "LGTM");
    assert.equal(emptyRes.exitCode, 0);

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
