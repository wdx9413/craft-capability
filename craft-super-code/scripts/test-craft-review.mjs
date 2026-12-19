import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { buildReviewPacket, chunkDiffByFiles, commandExists, extractSignaturesFromDiff, filterDiffFiles, main as reviewMain, parseReviewArgs, resolveHostCliBackend, resolveReviewModel, runHostCliTransport, runReview, splitDiffByFile } from "./craft-review.mjs";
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

    // Unconfigured model (no API endpoint and no host CLI) returns exit 2
    const uncfg = await runReview({ root, req: "Fix leak", dryRun: false }, { diff: sampleDiff, endpoint: null, hasCommand: () => false });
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

test('blank model output cannot look like approval', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'craft-review-empty-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const result = await runReview({ root }, { diff: '+test', endpoint: {}, transport: async () => ' ' });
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
  fs.mkdirSync(path.join(root, ".craft"), { recursive: true });
  fs.writeFileSync(path.join(root, ".craft/config.yaml"), "review:\n  max_diff_bytes: 5\n");
  const preview = await runReview({ root, dryRun: true }, { diff });
  assert.match(preview.text, /\+测\n\.\.\. \[diff truncated/);
  const partial = await runReview({ root }, { diff, endpoint: {}, transport: () => assert.fail("partial review sent") });
  assert.equal(partial.verdict, "TRUNCATED");
  assert.equal(partial.exitCode, 2);

  // Impact & context-file injection with redaction, plus missing context-file error
  fs.rmSync(path.join(root, ".craft", "config.yaml"));
  const ctxFile = path.join(root, "impact.txt");
  const samplePhone = ["138", "0013", "8000"].join("");
  fs.writeFileSync(ctxFile, `caller: src/api.ts (contact ${samplePhone})\n`, "utf8");
  const parsed = parseReviewArgs(["--impact", "2 callers", "--context-file", ctxFile, "--dry-run"]);
  assert.equal(parsed.impact, "2 callers");
  assert.equal(parsed.contextFile, ctxFile);
  const withImpact = await runReview({ root, impact: "2 callers", contextFile: ctxFile, dryRun: true }, { diff });
  assert.equal(withImpact.exitCode, 0);
  assert.match(withImpact.text, /Caller Impact & Context/);
  assert.match(withImpact.text, /2 callers/);
  assert.equal(withImpact.text.includes(samplePhone), false);

  const missingCtx = await runReview({ root, contextFile: "nonexistent.txt" }, { diff });
  assert.equal(missingCtx.exitCode, 2);
  assert.match(missingCtx.text, /context file not found/);
});

test("craft-review falls back to isolated host CLI (codex/claude) with heterogeneous preference", async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "craft-cli-rev-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const diff = "+export const x = 1;";

  assert.equal(parseReviewArgs(["--backend", "codex"]).backend, "codex");
  assert.throws(() => parseReviewArgs(["--backend"]), /invalid --backend/);
  assert.throws(() => parseReviewArgs(["--backend", "bogus"]), /invalid --backend/);
  assert.equal(commandExists("node"), true);
  assert.equal(commandExists("definitely_missing_binary_xyz_999"), false);
  assert.equal(commandExists("codex", "win32", (bin) => ({ status: bin === "where" ? 0 : 1 })), true);

  // Heterogeneous resolution
  assert.equal(resolveHostCliBackend("api", {}, () => true), null);
  assert.equal(resolveHostCliBackend("codex", {}, (c) => c === "codex"), "codex");
  assert.equal(resolveHostCliBackend("claude", {}, () => false), null);
  assert.equal(resolveHostCliBackend("auto", { CODEX_THREAD_ID: "t1" }, () => true), "claude");
  assert.equal(resolveHostCliBackend("auto", {}, () => true), "codex");
  assert.equal(resolveHostCliBackend("auto", {}, () => false), null);

  // Codex CLI transport: -o file read, stdout fallback (incl. nullish), error exit
  const pkt = buildReviewPacket({ diff, requirement: "test" });
  const codexFromFile = runHostCliTransport("codex", "o3", pkt, root, (_cmd, args) => {
    const outPath = args[args.indexOf("-o") + 1];
    fs.writeFileSync(outPath, "LGTM\n", "utf8");
    return { status: 0, stdout: "", stderr: "" };
  });
  assert.equal(codexFromFile, "LGTM");
  const codexFromStdout = runHostCliTransport("codex", null, pkt, root, () => ({ status: 0, stdout: "LGTM\n", stderr: "" }));
  assert.equal(codexFromStdout, "LGTM");
  assert.equal(runHostCliTransport("codex", null, pkt, root, () => ({ status: 0 })), "");
  assert.throws(() => runHostCliTransport("codex", null, pkt, root, () => ({ status: 1, stdout: "", stderr: "auth fail" })), /codex exec failed/);
  assert.throws(() => runHostCliTransport("codex", null, pkt, root, () => ({ status: 1 })), /codex exec failed/);

  // Claude CLI transport: success with model, nullish stdout & failure
  const claudeOk = runHostCliTransport("claude", "sonnet", pkt, root, () => ({ status: 0, stdout: "LGTM\n", stderr: "" }));
  assert.equal(claudeOk, "LGTM");
  assert.equal(runHostCliTransport("claude", null, pkt, root, () => ({ status: 0 })), "");
  assert.throws(() => runHostCliTransport("claude", null, pkt, root, () => ({ status: 1, stdout: "err", stderr: null })), /claude -p failed/);

  // Auto-resolve endpoint returns null in isolated HOME, then falls back to CLI backend
  const viaAuto = await runReview(
    { root },
    { diff, env: { HOME: root }, hasCommand: (c) => c === "codex", cliRunner: () => "LGTM" },
  );
  assert.equal(viaAuto.exitCode, 0);
  assert.equal(viaAuto.model, "codex-cli");

  // runReview uses CLI backend when API endpoint is unconfigured, and returns UNCONFIGURED when neither exists
  const viaCli = await runReview(
    { root, backend: "codex", model: "o3" },
    { diff, cliBackend: "codex", cliRunner: () => "LGTM" },
  );
  assert.equal(viaCli.exitCode, 0);
  assert.equal(viaCli.verdict, "LGTM");
  assert.equal(viaCli.model, "codex-cli:o3");

  const viaCliNoModel = await runReview(
    { root, backend: "claude" },
    { diff, cliBackend: "claude", cliRunner: () => "HIGH: leak" },
  );
  assert.equal(viaCliNoModel.exitCode, 1);
  assert.equal(viaCliNoModel.model, "claude-cli");

  const noneAvail = await runReview(
    { root, backend: "api" },
    { diff, endpoint: null, cliBackend: null },
  );
  assert.equal(noneAvail.exitCode, 2);
  assert.equal(noneAvail.verdict, "UNCONFIGURED");

  // --record-verdict for in-host isolated subagent review + diff fingerprint binding
  assert.equal(parseReviewArgs(["--record-verdict", "lgtm", "--summary", "clean"]).recordVerdict, "LGTM");
  assert.throws(() => parseReviewArgs(["--record-verdict"]), /invalid --record-verdict/);
  assert.throws(() => parseReviewArgs(["--record-verdict", "MAYBE"]), /invalid --record-verdict/);
  assert.equal(parseReviewArgs(["--summary"]).summary, "");

  const recOk = await runReview({ root, recordVerdict: "LGTM", summary: "Spec+Standards OK" }, { diff });
  assert.equal(recOk.exitCode, 0);
  assert.equal(recOk.model, "subagent");
  const saved = JSON.parse(fs.readFileSync(path.join(root, ".craft", "tmp", "review-last.json"), "utf8"));
  assert.equal(saved.verdict, "LGTM");
  assert.equal(saved.diffHash, recOk.diffHash);

  const recFail = await runReview({ root, recordVerdict: "FINDINGS", model: "subagent-research" }, {});
  assert.equal(recFail.exitCode, 1);
  assert.equal(recFail.text, "FINDINGS");

  const directHelp = spawnSync(process.execPath, [path.resolve("craft-super-code/scripts/craft-review.mjs"), "--help"], { encoding: "utf8" });
  assert.equal(directHelp.status, 0);
  assert.match(directHelp.stdout, /--record-verdict/);

  // Scoped review (--files, --code-only) and automatic file-boundary chunking
  const multiDiff = [
    "diff --git a/src/a.ts b/src/a.ts",
    "@@ -1,1 +1,2 @@",
    "+export const a = 1;",
    "diff --git a/src/b.ts b/src/b.ts",
    "@@ -1,1 +1,2 @@",
    "+export const b = 2;",
    "diff --git a/tests/a.test.ts b/tests/a.test.ts",
    "@@ -1,1 +1,2 @@",
    "+test('a', () => {});",
    "diff --git no-b-header",
    "+x",
  ].join("\n");
  assert.equal(splitDiffByFile("").length, 0);
  assert.equal(splitDiffByFile(multiDiff).length, 4);
  assert.equal(filterDiffFiles("+plain", { codeOnly: true }), "+plain");
  assert.equal(filterDiffFiles(multiDiff, {}).includes("tests/a.test.ts"), true);
  assert.equal(filterDiffFiles(multiDiff, { codeOnly: true }).includes("tests/a.test.ts"), false);
  assert.equal(filterDiffFiles(multiDiff, { files: ["src/a.ts"] }).includes("src/b.ts"), false);

  const parsedScoped = parseReviewArgs(["--files", "src/a.ts, src/b.ts", "--code-only"]);
  assert.deepEqual(parsedScoped.files, ["src/a.ts", "src/b.ts"]);
  assert.equal(parsedScoped.codeOnly, true);
  assert.deepEqual(parseReviewArgs(["--files"]).files, []);

  // Chunking: fits in 1 chunk, splits into 2-3 chunks, rejects oversized single file or >maxChunks
  assert.equal(chunkDiffByFiles(multiDiff, 10_000).length, 1);
  const twoChunks = chunkDiffByFiles(multiDiff.split("diff --git no-b-header")[0].trim(), 130, 4);
  assert.ok(twoChunks && twoChunks.length >= 2);
  assert.equal(chunkDiffByFiles("diff --git a/a.ts b/a.ts\n+1234567890", 5), null);
  assert.equal(chunkDiffByFiles(multiDiff, 10, 4), null);
  assert.equal(chunkDiffByFiles(multiDiff, 130, 1), null);

  // Auto-chunked runReview across multiple files: all LGTM vs partial findings
  fs.mkdirSync(path.join(root, ".craft"), { recursive: true });
  fs.writeFileSync(path.join(root, ".craft", "config.yaml"), "review:\n  max_diff_bytes: 130\n", "utf8");
  const twoFileDiff = [
    "diff --git a/src/a.ts b/src/a.ts",
    "@@ -1,1 +1,2 @@",
    "+export const a = 1111111111111111;",
    "diff --git a/src/b.ts b/src/b.ts",
    "@@ -1,1 +1,2 @@",
    "+export const b = 2222222222222222;",
  ].join("\n");
  let callCount = 0;
  const chunkedLgtm = await runReview(
    { root, backend: "codex" },
    { diff: twoFileDiff, cliBackend: "codex", cliRunner: () => { callCount += 1; return "LGTM"; } },
  );
  assert.equal(chunkedLgtm.exitCode, 0);
  assert.equal(chunkedLgtm.chunks, 2);
  assert.equal(callCount, 2);

  let idx = 0;
  const chunkedFindings = await runReview(
    { root, backend: "codex" },
    { diff: twoFileDiff, cliBackend: "codex", cliRunner: () => (++idx === 1 ? "LGTM" : "") },
  );
  assert.equal(chunkedFindings.exitCode, 1);
  assert.match(chunkedFindings.text, /\[chunk 2\/2\]/);

  // Real git diff collection path (deps.diff omitted)
  spawnSync("git", ["init", "-q"], { cwd: root });
  spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t", "-c", "commit.gpgsign=false", "commit", "-qm", "init", "--allow-empty"], { cwd: root });
  const liveEmpty = await runReview({ root, dryRun: true });
  assert.equal(liveEmpty.verdict, "EMPTY");
});
