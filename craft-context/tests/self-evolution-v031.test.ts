import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { DatabaseSync } from "node:sqlite";
import { CraftContextStore, detectSynonymGroups, stemEnglishWord } from "../context-cli-store.ts";
import { runCraftCtx } from "../cli.ts";
import { handleContextHookPayload } from "../hook.ts";

function makeTempDirs(prefix: string): { root: string; globalDir: string; cleanup: () => void } {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), `${prefix}-repo-`));
  const globalDir = fs.mkdtempSync(path.join(os.tmpdir(), `${prefix}-global-`));
  return {
    root,
    globalDir,
    cleanup: () => {
      fs.rmSync(root, { recursive: true, force: true, maxRetries: 4 });
      fs.rmSync(globalDir, { recursive: true, force: true, maxRetries: 4 });
    },
  };
}

test("3-task A/B/C full self-evolution replay: untracked-file fingerprint Note -> local trial -> independent reuse promotion -> staged-only counter-example narrow & split", () => {
  const { root, globalDir, cleanup } = makeTempDirs("craft-ctx-abc");
  try {
    const tmpDir = path.join(root, ".craft", "tmp");
    fs.mkdirSync(tmpDir, { recursive: true });

    // ==================== TASK A: First investigation ====================
    // 1. Record local observation Note as --draft (not injected as active directive by default)
    const noteDraftRes = runCraftCtx([
      "note", "--draft", "--subject", "file", "--path", "scripts/lib/diff-fingerprint.mjs",
      "--scope", "local", "--tags", "fingerprint,untracked",
      "--summary", "同路径未跟踪文件改变时指纹不变",
      "--root", root, "--global-dir", globalDir, "--json",
    ]);
    assert.equal(noteDraftRes.exitCode, 0);
    const draftNote = JSON.parse(noteDraftRes.output);
    assert.equal(draftNote.entry.trustState, "draft");

    // Draft observation is excluded from default directive recall, included only with --include-drafts
    const defaultRecallA = runCraftCtx(["search", "未跟踪文件 指纹", "--root", root, "--global-dir", globalDir, "--json"]);
    assert.equal(JSON.parse(defaultRecallA.output).items.length, 0);
    const withDraftRecallA = runCraftCtx(["search", "未跟踪文件 指纹", "--include-drafts", "--root", root, "--global-dir", globalDir, "--json"]);
    assert.equal(JSON.parse(withDraftRecallA.output).items.length, 1);

    // 2. Fail -> pass fix captured as verify recovery draft in task-A, distilled and promoted to local trial experience
    fs.writeFileSync(
      path.join(tmpDir, "ctx-drafts.jsonl"),
      `${JSON.stringify({
        at: new Date().toISOString(),
        command: "node --test test-diff-fingerprint.mjs",
        file: "scripts/lib/diff-fingerprint.mjs",
        errorType: "untracked_fingerprint_miss",
        headline: "工作区验收需检查未跟踪文件内容是否进入指纹摘要",
        strikes: 1,
        taskId: "task-A",
        evidenceId: "ev-task-A-fail-to-pass",
      })}\n`,
      "utf8",
    );

    const distillA = runCraftCtx(["distill", "--root", root, "--global-dir", globalDir, "--json"]);
    assert.equal(distillA.exitCode, 0);
    const parsedDistillA = JSON.parse(distillA.output);
    assert.equal(parsedDistillA.count, 1);
    const candA = parsedDistillA.candidates[0];
    assert.ok(candA.candidateId.startsWith("cand_"));
    assert.equal(candA.trustState, "trial");

    const promoteA = runCraftCtx([
      "promote", "--candidate", candA.candidateId, "--scope", "local",
      "--conclusion", "计算工作区差异指纹时必须对未跟踪文件内容做哈希摘要，避免同路径改写漏检",
      "--boundary", "工作区验收与未跟踪文件指纹计算",
      "--verify", "修改未跟踪文件内容后复测指纹变化 PASS",
      "--task", "task-A", "--root", root, "--global-dir", globalDir, "--json",
    ]);
    assert.equal(promoteA.exitCode, 0);
    const expA = JSON.parse(promoteA.output).entry;
    assert.equal(expA.trustState, "trial");
    assert.equal(expA.scopeTier, "local");
    assert.equal(expA.evidenceRefs.length, 1);
    assert.equal(expA.evidenceRefs[0].taskId, "task-A");

    // 3. Independent check after session restart: fresh CraftContextStore instance finds it, single evidence, team store untouched
    assert.equal(fs.existsSync(path.join(root, ".craft", "context", "team", "index.yaml")), false);
    const restartedStore = new CraftContextStore(root, { globalDir });
    const recallAfterRestart = restartedStore.search("检查未跟踪内容是否进入摘要", { taskId: "task-B" });
    assert.equal(recallAfterRestart.items.length, 1);
    assert.equal(recallAfterRestart.items[0]!.entry.id, expA.id);
    assert.equal(recallAfterRestart.items[0]!.entry.trustState, "trial");
    assert.equal(recallAfterRestart.items[0]!.entry.evidenceRefs?.length, 1);

    // Attempting to promote trial -> active with only 1 task's evidence is rejected
    const earlyPromo = runCraftCtx(["promote", "--id", expA.id, "--root", root, "--global-dir", globalDir, "--json"]);
    assert.equal(earlyPromo.exitCode, 1);
    assert.equal(JSON.parse(earlyPromo.output).status, "insufficient_evidence");

    // ==================== TASK B: Independent reuse on a second tool ====================
    // Explicit adoption via `use`, then verified hit feedback via `--use-id`
    const useB = runCraftCtx([
      "use", "--id", expA.id, "--task", "task-B", "--action", "check-tool-b-untracked-digest",
      "--revision", "1", "--root", root, "--global-dir", globalDir, "--json",
    ]);
    assert.equal(useB.exitCode, 0);
    const useIdB = JSON.parse(useB.output).useId;
    assert.ok(useIdB.startsWith("use_"));

    // Verify `use` alone does NOT increment hitCount
    assert.equal(JSON.parse(runCraftCtx(["show", expA.id, "--root", root, "--global-dir", globalDir, "--json"]).output).entry.hitCount, 0);

    const fbB = runCraftCtx([
      "feedback", "--use-id", useIdB, "--outcome", "hit",
      "--evidence-id", "ev-task-B-tool2-pass", "--task", "task-B",
      "--root", root, "--global-dir", globalDir, "--json",
    ]);
    assert.equal(fbB.exitCode, 0);
    const parsedFbB = JSON.parse(fbB.output);
    assert.equal(parsedFbB.entry.hitCount, 1);
    assert.equal(parsedFbB.promotionEligible, true);

    // Replaying same evidence in task-B does NOT double-count
    const fbBDup = runCraftCtx([
      "feedback", "--use-id", useIdB, "--outcome", "hit",
      "--evidence-id", "ev-task-B-tool2-pass", "--task", "task-B",
      "--root", root, "--global-dir", globalDir, "--json",
    ]);
    assert.equal(fbBDup.exitCode, 0);
    assert.equal(JSON.parse(fbBDup.output).skipped, true);
    assert.equal(JSON.parse(runCraftCtx(["show", expA.id, "--root", root, "--global-dir", globalDir, "--json"]).output).entry.hitCount, 1);

    // Promote trial -> active now that 2 independent tasks (task-A + task-B) confirmed it; generates reviewable regressionCaseDraft
    const promoteB = runCraftCtx(["promote", "--id", expA.id, "--root", root, "--global-dir", globalDir, "--json"]);
    assert.equal(promoteB.exitCode, 0);
    const parsedPromoteB = JSON.parse(promoteB.output);
    assert.equal(parsedPromoteB.entry.trustState, "active");
    assert.equal(parsedPromoteB.entry.revision, 2);
    assert.ok(parsedPromoteB.regressionCaseDraft);
    assert.equal(parsedPromoteB.regressionCaseDraft.entryId, expA.id);

    // ==================== TASK C: Counter-example (staged-only verification) ====================
    const useC = runCraftCtx([
      "use", "--id", expA.id, "--task", "task-C", "--action", "staged-only-verify",
      "--revision", "2", "--root", root, "--global-dir", globalDir, "--json",
    ]);
    const useIdC = JSON.parse(useC.output).useId;

    // 1. Explicit counter-example pauses r2 immediately
    const fbPause = runCraftCtx([
      "feedback", "--use-id", useIdC, "--outcome", "misleading",
      "--evidence-id", "ev-task-C-staged-only", "--task", "task-C",
      "--counter-example", "仅暂存区验收时工作区未跟踪文件不属于目标，不应触发失败",
      "--root", root, "--global-dir", globalDir, "--json",
    ]);
    assert.equal(fbPause.exitCode, 0);
    const parsedPause = JSON.parse(fbPause.output);
    assert.equal(parsedPause.paused, true);
    assert.equal(parsedPause.entry.trustState, "paused");

    // While paused, default search excludes it
    const whilePaused = restartedStore.search("工作区 未跟踪文件 指纹");
    assert.equal(whilePaused.items.some((i) => i.entry.id === expA.id), false);

    // 2. Narrow boundary to workspace verification + split staged-only scenario preserving counter-example
    const narrowed = restartedStore.feedback(expA.id, "hit", new Date().toISOString(), {
      taskId: "task-C",
      evidenceId: "ev-task-C-narrowed",
      narrowBoundary: "仅工作区验收（working-tree含未跟踪文件），不含仅暂存区验收",
      splitScenario: {
        summary: "仅暂存区验收时忽略工作区未跟踪文件",
        conclusion: "仅暂存区验收（staged-only）只校验 git index 暂存树，工作区未跟踪文件不属于目标",
        boundary: "仅暂存区验收（staged-only）场景",
        verification: "staged-only 验收测试忽略未跟踪文件 PASS",
        tags: ["staged", "git", "untracked"],
      },
    });
    assert.equal(narrowed.ok, true);
    assert.equal(narrowed.entry?.trustState, "active");
    assert.equal(narrowed.entry?.revision, 3);
    assert.ok((narrowed.entry?.counterExamples?.length ?? 0) >= 1);
    assert.ok(narrowed.splitEntry);

    // 3. Re-querying BOTH scenarios hits the right entry #1!
    const workspaceQuery = restartedStore.search("工作区 验收 未跟踪文件 指纹");
    assert.equal(workspaceQuery.items[0]?.entry.id, expA.id);
    assert.match(workspaceQuery.items[0]!.body, /仅工作区验收/);

    const stagedQuery = restartedStore.search("仅暂存区 验收 staged-only 未跟踪文件");
    assert.equal(stagedQuery.items[0]?.entry.id, narrowed.splitEntry!.id);
    assert.match(stagedQuery.items[0]!.body, /staged-only/);
  } finally {
    cleanup();
  }
});

test("Breakpoint 1, 2, 3 regression suite: Decided/Decisions identical candidateId, stale/unrelated verify guard, per-entry session settlement", () => {
  const { root, globalDir, cleanup } = makeTempDirs("craft-ctx-bp");
  try {
    const store = new CraftContextStore(root, { globalDir });
    const handoffDir = path.join(root, ".scratch", "super-code-handoff");
    const tmpDir = path.join(root, ".craft", "tmp");
    fs.mkdirSync(handoffDir, { recursive: true });
    fs.mkdirSync(tmpDir, { recursive: true });

    // ---------- Breakpoint 1: `## Decided` vs `## Decisions` ----------
    const decisionText = "所有数据库迁移脚本必须附带回滚方案并先走预演环境";
    fs.writeFileSync(path.join(handoffDir, "handoff.md"), `---\nstatus: active\n---\n\n## Decided\n- ${decisionText}\n\n## Next\n- ship\n`, "utf8");
    const d1 = store.distill();
    assert.equal(d1.count, 1);
    const cidDecided = d1.candidates[0]!.candidateId;
    assert.equal(d1.candidates[0]!.trustState, "draft");
    assert.equal(d1.candidates[0]!.evidenceCount, 1);

    // Switch heading to `## Decisions` and re-run distill -> SAME deterministic candidateId, NO count inflation
    fs.writeFileSync(path.join(handoffDir, "handoff.md"), `---\nstatus: active\n---\n\n## Decisions\n- ${decisionText}\n`, "utf8");
    const d2 = store.distill();
    assert.equal(d2.count, 1);
    assert.equal(d2.candidates[0]!.candidateId, cidDecided);
    assert.equal(d2.candidates[0]!.evidenceCount, 1);

    // Also verify diagnose-ledger.json (confirmed only) and ctx-corrections.jsonl + --reject
    fs.writeFileSync(
      path.join(tmpDir, "diagnose-ledger.json"),
      JSON.stringify({
        hypotheses: [
          { id: "h1", status: "confirmed", text: "连接池未归还导致超时需在 finally 释放", evidence: "heapdump PASS", errorSig: "PoolExhausted", file: "src/db.ts", taskId: "task-diag" },
          { id: "h2", status: "rejected", text: "无关假设不应提炼" },
        ],
      }),
      "utf8",
    );
    fs.writeFileSync(
      path.join(tmpDir, "ctx-corrections.jsonl"),
      `${JSON.stringify({ summary: "报告中禁止使用英文缩写替代中文术语", conclusion: "对外汇报使用完整中文术语", boundary: "全部周报", taskId: "task-corr" })}\n{bad}\n`,
      "utf8",
    );
    const d3 = store.distill();
    assert.equal(d3.count, 3);
    assert.ok(d3.candidates.some((c) => c.source === "diagnose_root_cause"));
    assert.ok(d3.candidates.some((c) => c.source === "user_correction"));

    // Reject a candidate by stable candidateId -> excluded from future distill
    const rejRes = runCraftCtx(["distill", "--reject", cidDecided, "--root", root, "--global-dir", globalDir]);
    assert.equal(rejRes.exitCode, 0);
    assert.equal(store.distill().candidates.some((c) => c.candidateId === cidDecided), false);

    // ---------- Breakpoint 2: Stale 2020 & unrelated task verify-last.json ----------
    const e1 = store.upsert({
      member: "experience", concept: "procedure", scopeTier: "local", scopeTag: store.defaultRepoScope,
      tags: ["bp2", "alpha"], summary: "断点二测试条目 Alpha",
      sections: { conclusion: "Alpha 必须显式配置超时时间", boundary: "服务 A", verification: "单测 PASS" },
      verified: true, forceNew: true,
    }).entry!;
    const e2 = store.upsert({
      member: "experience", concept: "procedure", scopeTier: "local", scopeTag: store.defaultRepoScope,
      tags: ["bp2", "beta"], summary: "断点二测试条目 Beta",
      sections: { conclusion: "Beta 必须开启连接保活避免断开", boundary: "服务 B", verification: "单测 PASS" },
      verified: true, forceNew: true,
    }).entry!;

    // Stale 2020 verify receipt across two rounds of search + feedback --from-verify MUST NOT increment hitCount!
    fs.writeFileSync(
      path.join(tmpDir, "verify-last.json"),
      JSON.stringify({ ok: true, at: "2020-01-01T00:00:00.000Z", taskId: "task-2020", evidenceId: "ev-2020", ctxSessionIds: [e1.id] }),
      "utf8",
    );
    store.search("bp2 Alpha", { taskId: "task-now" });
    const stale1 = store.feedbackFromVerify(new Date().toISOString(), undefined, { taskId: "task-now" });
    assert.equal(stale1.skipped, true);
    assert.match(stale1.message, /stale/);
    store.search("bp2 Alpha", { taskId: "task-now" });
    const stale2 = store.feedbackFromVerify(new Date().toISOString(), undefined, { taskId: "task-now" });
    assert.equal(stale2.skipped, true);
    assert.equal(store.show(e1.id).entry?.hitCount, 0);

    // Unrelated task verify receipt MUST NOT score
    fs.writeFileSync(
      path.join(tmpDir, "verify-last.json"),
      JSON.stringify({ ok: true, at: new Date().toISOString(), taskId: "task-OTHER", evidenceId: "ev-other", ctxSessionIds: [e1.id] }),
      "utf8",
    );
    const unrel = store.feedbackFromVerify(new Date().toISOString(), undefined, { taskId: "task-now" });
    assert.equal(unrel.skipped, true);
    assert.match(unrel.message, /unrelated task/);
    assert.equal(store.show(e1.id).entry?.hitCount, 0);

    // Fresh verify receipt lacking task/usage/session binding warns & skips
    fs.writeFileSync(path.join(tmpDir, "verify-last.json"), JSON.stringify({ ok: true, at: new Date().toISOString() }), "utf8");
    const unbound = store.feedbackFromVerify(new Date().toISOString());
    assert.equal(unbound.skipped, true);
    assert.match(unbound.message, /lacks task\/usage\/session binding/);

    // Verify receipt predating recall warns & skips
    const recallNowMs = Date.now();
    store.search("bp2 Alpha", { taskId: "task-pre", nowMs: recallNowMs });
    fs.writeFileSync(
      path.join(tmpDir, "verify-last.json"),
      JSON.stringify({ ok: true, at: new Date(recallNowMs - 60_000).toISOString(), taskId: "task-pre", evidenceId: "ev-pre", ctxSessionIds: [e1.id] }),
      "utf8",
    );
    const predating = store.feedbackFromVerify(new Date(recallNowMs).toISOString(), undefined, { taskId: "task-pre" });
    assert.equal(predating.skipped, true);
    assert.match(predating.message, /predates current recall/);

    assert.equal(store.feedbackFromVerify(new Date(recallNowMs).toISOString()).skipped, true);
    const adopted = store.use({ id:e1.id, taskId:"task-pre", actionId:"check", nowIso:new Date(recallNowMs).toISOString() });
    // Fresh bound verify receipt scores once, and replaying across a second search deduplicates cleanly!
    fs.writeFileSync(
      path.join(tmpDir, "verify-last.json"),
      JSON.stringify({ ok: true, at: new Date(recallNowMs + 1000).toISOString(), taskId: "task-pre", evidenceId: "ev-fresh-1", ctxUseId: adopted.useId, ctxSessionIds: [e1.id] }),
      "utf8",
    );
    const fresh1 = store.feedbackFromVerify(new Date(recallNowMs + 2000).toISOString(), undefined, { taskId: "task-pre" });
    assert.equal(fresh1.skipped, false);
    assert.equal(store.show(e1.id).entry?.hitCount, 1);
    store.search("bp2 Alpha", { taskId: "task-pre", nowMs: recallNowMs + 1000 });
    const fresh2 = store.feedbackFromVerify(new Date(recallNowMs + 3000).toISOString(), undefined, { taskId: "task-pre" });
    assert.equal(fresh2.skipped, true);
    assert.equal(store.show(e1.id).entry?.hitCount, 1);

    // ---------- Breakpoint 3: Per-entry feedback settlement ----------
    const recalledBoth = store.search("bp2 Alpha Beta", { limit: 3 });
    assert.equal(recalledBoth.items.length, 2);

    const settle1 = runCraftCtx(["feedback", "--from-session", "--ids", e1.id, "--outcome", "hit", "--root", root, "--global-dir", globalDir]);
    assert.equal(settle1.exitCode, 0);
    assert.match(settle1.output, new RegExp(`${e1.id}.*hits=2`));

    // Settling e2 after e1 SUCCEEDS (no whole-receipt consumed block!)
    const settle2 = runCraftCtx(["feedback", "--from-session", "--ids", e2.id, "--outcome", "hit", "--root", root, "--global-dir", globalDir]);
    assert.equal(settle2.exitCode, 0);
    assert.match(settle2.output, new RegExp(`${e2.id}.*hits=1`));

    // Retrying e1 is idempotent and does NOT double-count
    const retry1 = runCraftCtx(["feedback", "--from-session", "--ids", e1.id, "--outcome", "hit", "--root", root, "--global-dir", globalDir]);
    assert.equal(retry1.exitCode, 0);
    assert.match(retry1.output, /already recorded/);
    assert.equal(store.show(e1.id).entry?.hitCount, 2);
  } finally {
    cleanup();
  }
});

test("Pure reads never mutate team files, hook records only displayed truncated entries, and worktree shares repoId while same-basename repos stay isolated", () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "craft-ctx-iso-"));
  const globalDir = path.join(base, "global");
  const repoA = path.join(base, "dir-a", "same-name");
  const repoB = path.join(base, "dir-b", "same-name");
  const wtA = path.join(base, "worktrees", "wt-feat-1");
  fs.mkdirSync(repoA, { recursive: true });
  fs.mkdirSync(repoB, { recursive: true });
  fs.mkdirSync(globalDir, { recursive: true });
  try {
    // Initialize repoA as a git repo and create a real worktree wtA
    const gitA = (...args: string[]) => execFileSync("git", args, { cwd: repoA });
    gitA("init", "-q");
    gitA("config", "user.name", "Test");
    gitA("config", "user.email", "test@local");
    fs.writeFileSync(path.join(repoA, "a.ts"), "export const a = 1;\n", "utf8");
    gitA("add", ".");
    gitA("commit", "-qm", "init");
    gitA("worktree", "add", "-q", "-b", "feat/wt-test", wtA);

    const storeA = new CraftContextStore(repoA, { globalDir });
    const storeWt = new CraftContextStore(wtA, { globalDir });
    const storeB = new CraftContextStore(repoB, { globalDir });

    // Worktree shares exact same repoId; same-basename repoB has a DIFFERENT repoId!
    assert.equal(storeA.repoId, storeWt.repoId);
    assert.notEqual(storeA.repoId, storeB.repoId);

    // Save project-scoped entry into globalDir from repoA
    const globalProj = storeA.upsert({
      member: "knowledge", concept: "rule", scopeTier: "global", scopeTag: "repo/same-name",
      tags: ["isolation"], summary: "仅属于 dir-a/same-name 的专有构建约束",
      sections: { conclusion: "dir-a 构建必须开启 STRICT_MODE=1", boundary: "dir-a/same-name", verification: "CI PASS" },
      verified: true,
    }).entry!;

    // Worktree of repoA CAN recall it; same-basename repoB CANNOT!
    assert.equal(storeWt.search("STRICT_MODE").items.some((i) => i.entry.id === globalProj.id), true);
    assert.equal(storeB.search("STRICT_MODE").items.some((i) => i.entry.id === globalProj.id), false);

    // Pure reads (search, show, history, hook) NEVER mutate team/index.yaml
    const team1 = storeA.upsert({
      member: "knowledge", concept: "rule", scopeTier: "team", scopeTag: storeA.defaultRepoScope,
      tags: ["teamread"], summary: "团队规范一：必须通过事务代理调用数据库写入并记录完整审计日志",
      sections: { conclusion: "写入路径一律走事务代理并附带完整审计字段以保证可追溯性", boundary: "全部核心写服务模块", verification: "TeamAuditTest PASS" },
      verified: true, forceNew: true,
    }).entry!;
    const team2 = storeA.upsert({
      member: "knowledge", concept: "rule", scopeTier: "team", scopeTag: storeA.defaultRepoScope,
      tags: ["teamread"], summary: "团队规范二：禁止在循环中发起远程同步 RPC 调用避免雪崩",
      sections: { conclusion: "批量拉取远端数据必须合并为单次批处理接口调用并设置超时", boundary: "所有 RPC 消费方", verification: "RpcBatchTest PASS" },
      verified: true, forceNew: true,
    }).entry!;

    const teamIndexPath = path.join(repoA, ".craft", "context", "team", "index.yaml");
    const rawBefore = fs.readFileSync(teamIndexPath, "utf8");
    const mtimeBefore = fs.statSync(teamIndexPath).mtimeMs;

    storeA.search("teamread");
    storeA.show(team1.id);
    storeA.history(team1.id);

    // Hook with tight maxInjectChars that fits ONLY the 1st entry, truncating the 2nd
    const hookRes = handleContextHookPayload(
      { hook_event_name: "UserPromptSubmit", prompt: "teamread 事务代理", cwd: repoA },
      globalDir,
      "claude",
      180,
    );
    assert.ok((hookRes.hookSpecificOutput as Record<string, unknown>)?.additionalContext);

    // Verify team/index.yaml was NEVER rewritten!
    assert.equal(fs.readFileSync(teamIndexPath, "utf8"), rawBefore);
    assert.equal(fs.statSync(teamIndexPath).mtimeMs, mtimeBefore);

    // Verify hook display event recorded ONLY the 1st actually displayed entry (not truncated 2nd)
    const displayEvents = storeA.readLocalEvents().filter((e) => e.type === "display");
    assert.equal(displayEvents.length, 1);
    assert.equal(displayEvents[0]!.truncated, true);
    assert.equal(displayEvents[0]!.entries?.length, 1);
    assert.equal(displayEvents[0]!.entries?.[0]?.id, team1.id);
    assert.equal(displayEvents[0]!.entries?.some((e) => e.id === team2.id), false);

    // Antigravity hook truncation path too
    const agRes = handleContextHookPayload(
      { hookEventName: "PreInvocation", invocationNum: 0, lastUserInput: "teamread 事务代理", workspacePaths: [repoA] },
      globalDir,
      "antigravity",
      180,
    );
    assert.ok(Array.isArray(agRes.injectSteps));
    assert.equal(fs.readFileSync(teamIndexPath, "utf8"), rawBefore);
  } finally {
    fs.rmSync(base, { recursive: true, force: true, maxRetries: 4 });
  }
});

test("Storage resilience & governance: optimistic revision conflict, index corruption backup & rebuild, forget anti-replay tombstones, revoke, unauthorized share blocked, and bilingual synonym recall", () => {
  const { root, globalDir, cleanup } = makeTempDirs("craft-ctx-gov");
  try {
    const store = new CraftContextStore(root, { globalDir });

    // 1. Optimistic revision conflict on update, supersede, and promote
    const baseEntry = store.upsert({
      member: "knowledge", concept: "rule", scopeTier: "local", scopeTag: store.defaultRepoScope,
      tags: ["auth", "jwt"], summary: "JWT authentication tokens must verify issuer claim",
      sections: { conclusion: "Always validate iss and aud claims during JWT authentication", boundary: "All auth middleware", verification: "AuthTest PASS" },
      verified: true, sourceSummary: "security review", evidenceId: "ev-auth-1", taskId: "task-1",
    }).entry!;
    assert.equal(baseEntry.revision, 1);
    assert.equal(baseEntry.needsVerification, false);

    const updOk = runCraftCtx([
      "upsert", "--member", "knowledge", "--kind", "rule", "--scope", "local", "--tags", "auth,jwt",
      "--summary", "JWT authentication tokens must verify issuer and audience",
      "--conclusion", "Always validate iss, aud, and exp during JWT authentication",
      "--boundary", "All auth middleware", "--verify", "AuthTest PASS", "--verified",
      "--action", "update", "--target", baseEntry.id, "--expected-revision", "1",
      "--root", root, "--global-dir", globalDir, "--json",
    ]);
    assert.equal(updOk.exitCode, 0);
    assert.equal(JSON.parse(updOk.output).entry.revision, 2);

    // Stale writer with expectedRevision=1 gets revision_conflict!
    const updConflict = runCraftCtx([
      "upsert", "--member", "knowledge", "--kind", "rule", "--scope", "local", "--tags", "auth,jwt",
      "--summary", "Stale overwrite", "--conclusion", "Stale", "--boundary", "All", "--verify", "x", "--verified",
      "--action", "update", "--target", baseEntry.id, "--expected-revision", "1",
      "--root", root, "--global-dir", globalDir, "--json",
    ]);
    assert.equal(updConflict.exitCode, 1);
    assert.equal(JSON.parse(updConflict.output).status, "revision_conflict");

    const supConflict = store.upsert({
      member: "knowledge", concept: "rule", scopeTier: "local", scopeTag: store.defaultRepoScope,
      tags: ["auth"], summary: "Supersede conflict", sections: { conclusion: "X", boundary: "Y", verification: "Z" },
      verified: true, action: "supersede", targetId: baseEntry.id, expectedRevision: 1,
    });
    assert.equal(supConflict.status, "revision_conflict");

    const promoConflict = store.promote({ entryId: baseEntry.id, expectedRevision: 1 });
    assert.equal(promoConflict.status, "revision_conflict");

    // 2. Bilingual CJK 2-gram + English stem + guarded synonym recall & --no-synonyms disable switch
    assert.equal(stemEnglishWord("retries"), "retry");
    assert.equal(stemEnglishWord("authenticating"), "authenticat");
    assert.equal(stemEnglishWord("cached"), "cach");
    assert.equal(stemEnglishWord("boxes"), "box");
    assert.equal(stemEnglishWord("tokens"), "token");
    assert.ok(detectSynonymGroups("鉴权失败").includes("auth"));

    const synHit = runCraftCtx(["search", "鉴权", "--root", root, "--global-dir", globalDir, "--json"]);
    const synParsed = JSON.parse(synHit.output);
    assert.equal(synParsed.synonymsEnabled, true);
    assert.equal(synParsed.items.length, 1);
    assert.equal(synParsed.items[0].entry.id, baseEntry.id);
    assert.ok(synParsed.items[0].hitReason.includes("synonym:auth"));

    // Disable synonyms -> Chinese "鉴权" no longer matches English-only JWT entry unless scopeExact applies; test on a global/user entry!
    const globalEnOnly = store.upsert({
      member: "knowledge", concept: "rule", scopeTier: "global", scopeTag: "global/shared",
      tags: ["cache"], summary: "Redis TTL must be jittered",
      sections: { conclusion: "Add random jitter to Redis cache TTL to avoid stampede", boundary: "High traffic cache", verification: "LoadTest PASS" },
      verified: true, forceNew: true,
    }).entry!;
    const withSyn = store.search("缓存 过期缓存", { limit: 3 });
    assert.ok(withSyn.items.some((i) => i.entry.id === globalEnOnly.id && i.hitReason.includes("synonym:cache")));
    const noSyn = store.search("缓存 过期缓存", { limit: 3, noSynonyms: true });
    assert.equal(noSyn.synonymsEnabled, false);
    assert.equal(noSyn.items.some((i) => i.entry.id === globalEnOnly.id), false);

    // 3. Feedback `unknown` is neutral, `misleading` pauses + flags derived entry, and `revoke` restores state
    const derivedEntry = store.upsert({
      member: "notes", concept: "rule", scopeTier: "local", scopeTag: store.defaultRepoScope,
      tags: ["auth"], summary: "派生自 JWT 规则的网关检查清单",
      sections: { conclusion: "网关转发前校验 JWT 签发者", boundary: "api-gateway", verification: "GatewayTest PASS" },
      verified: true, sourceSummary: "derived", relations: [{ kind: "derives_from", targetId: baseEntry.id }], forceNew: true,
    }).entry!;

    const unkRes = runCraftCtx(["feedback", "--id", baseEntry.id, "--outcome", "unknown", "--root", root, "--global-dir", globalDir]);
    assert.equal(unkRes.exitCode, 0);
    assert.match(unkRes.output, /neutral/);

    const misRes = store.feedback(baseEntry.id, "misleading", new Date().toISOString(), { counterExample: "内部健康检查接口无 JWT" });
    assert.equal(misRes.paused, true);
    assert.deepEqual(misRes.affectedDerivedIds, [derivedEntry.id]);
    assert.equal(store.show(derivedEntry.id).entry?.needsVerification, true);

    // Revoke the mistaken misleading feedback -> restores active state & decrements failCount!
    const revokeRes = runCraftCtx(["revoke", "--id", baseEntry.id, "--event", misRes.eventId!, "--root", root, "--global-dir", globalDir, "--json"]);
    assert.equal(revokeRes.exitCode, 0);
    const revokedEntry = JSON.parse(revokeRes.output).entry;
    assert.equal(revokedEntry.trustState, "active");
    assert.equal(revokedEntry.failCount, 0);

    // History command displays revisions, feedbacks, revokes, and incoming relations
    const histRes = runCraftCtx(["history", baseEntry.id, "--root", root, "--global-dir", globalDir]);
    assert.equal(histRes.exitCode, 0);
    assert.match(histRes.output, /HISTORY/);
    assert.match(histRes.output, /REVOKED/);
    assert.match(histRes.output, /<- derives_from/);

    // 4. Unauthorized team/global share blocked + numeric candidate index rejected + conflict pause
    assert.equal(runCraftCtx(["promote", "--candidate", "0", "--root", root, "--global-dir", globalDir]).exitCode, 1);

    const blockShare = runCraftCtx(["promote", "--id", baseEntry.id, "--scope", "team", "--root", root, "--global-dir", globalDir, "--json"]);
    assert.equal(blockShare.exitCode, 1);
    assert.equal(JSON.parse(blockShare.output).status, "confirmation_required");

    const okShare = runCraftCtx(["promote", "--id", baseEntry.id, "--scope", "team", "--confirm-share", "--root", root, "--global-dir", globalDir, "--json"]);
    assert.equal(okShare.exitCode, 0);
    const sharedTeamEntry = JSON.parse(okShare.output).entry;
    assert.equal(sharedTeamEntry.scopeTier, "team");

    // Conflict pause during candidate promotion
    store.upsert({
      member: "knowledge", concept: "rule", scopeTier: "local", scopeTag: store.defaultRepoScope,
      tags: ["decision"], summary: "Use pnpm for package installs",
      sections: { conclusion: "本项目必须使用 pnpm 管理依赖", boundary: "全仓", verification: "CI PASS" },
      verified: true, forceNew: true,
    });
    fs.mkdirSync(path.join(root, ".scratch", "super-code-handoff"), { recursive: true });
    fs.writeFileSync(
      path.join(root, ".scratch", "super-code-handoff", "handoff.md"),
      "---\nstatus: active\n---\n\n## Decided\n- Never use pnpm for package installs\n",
      "utf8",
    );
    const conflictCand = store.distill().candidates.find((c) => c.summary.includes("Never use pnpm"))!;
    assert.ok(conflictCand.conflictIds.length >= 1);
    const blockTeamCand = store.promote({ candidateId: conflictCand.candidateId, scopeTier: "team" });
    assert.equal(blockTeamCand.status, "confirmation_required");
    const pausedConflict = store.promote({ candidateId: conflictCand.candidateId, scopeTier: "local" });
    assert.equal(pausedConflict.status, "conflict_paused");

    // 5. Index corruption backup & deterministic rebuild from notes/*.md + local event log
    const localIdxPath = path.join(root, ".craft", "context", "local", "index.yaml");
    store.feedback(baseEntry.id, "hit", new Date().toISOString(), { evidenceId: "ev-before-corrupt" });
    fs.writeFileSync(localIdxPath, "corrupt {{{ not valid yaml\n", "utf8");

    const afterCorrupt = store.show(baseEntry.id);
    assert.equal(afterCorrupt.ok, true);
    assert.equal(afterCorrupt.entry?.hitCount, 1);
    const backups = fs.readdirSync(path.join(root, ".craft", "context", "local")).filter((f) => f.startsWith("index.yaml.corrupt-"));
    assert.equal(backups.length, 1);

    // 6. Forget preview + --apply + bodyless anti-replay tombstones (handoff & legacy migrate cannot resurrect!)
    const secretPhrase = "敏感内部发布窗口必须在周二凌晨两点关闭";
    fs.writeFileSync(
      path.join(root, ".scratch", "super-code-handoff", "handoff.md"),
      `---\nstatus: active\n---\n\n## Decided\n- ${secretPhrase}\n`,
      "utf8",
    );
    const candForget = store.distill().candidates.find((c) => c.summary.includes(secretPhrase))!;
    const promotedForget = store.promote({ candidateId: candForget.candidateId, scopeTier: "local" }).entry!;
    const derivedForget = store.upsert({
      member: "notes", concept: "rule", scopeTier: "local", scopeTag: store.defaultRepoScope,
      tags: ["release"], summary: "派生发布窗口提醒",
      sections: { conclusion: "派生提醒内容", boundary: "release", verification: "ok" },
      verified: true, relations: [{ kind: "derives_from", targetId: promotedForget.id }], forceNew: true,
    }).entry!;

    // Preview does not delete anything
    const fPreview = runCraftCtx(["forget", "--id", promotedForget.id, "--root", root, "--global-dir", globalDir, "--json"]);
    assert.equal(fPreview.exitCode, 0);
    assert.equal(JSON.parse(fPreview.output).applied, false);
    assert.deepEqual(JSON.parse(fPreview.output).derivedIds, [derivedForget.id]);
    assert.equal(store.show(promotedForget.id).ok, true);

    // Apply deletes entry + derived entry + writes bodyless tombstone
    const fApply = runCraftCtx(["forget", "--id", promotedForget.id, "--apply", "--root", root, "--global-dir", globalDir, "--json"]);
    assert.equal(fApply.exitCode, 0);
    assert.equal(JSON.parse(fApply.output).applied, true);
    assert.equal(store.show(promotedForget.id).ok, false);
    assert.equal(store.show(derivedForget.id).ok, false);

    const tombstoneRaw = fs.readFileSync(path.join(root, ".craft", "context", "local", "tombstones.json"), "utf8");
    assert.equal(tombstoneRaw.includes(secretPhrase), false); // bodyless!

    // Re-running distill with the SAME old handoff.md MUST NOT resurrect the forgotten entry!
    const reDistill = store.distill();
    assert.equal(reDistill.candidates.some((c) => c.summary.includes(secretPhrase)), false);
    assert.ok(reDistill.skippedTombstoned >= 1);

    // Legacy migrate creates pre-migrate snapshot, reports failed malformed JSON, and skips forgotten tombstones!
    const legacyDir = fs.mkdtempSync(path.join(os.tmpdir(), "craft-legacy-tomb-"));
    try {
      fs.mkdirSync(path.join(legacyDir, "db"), { recursive: true });
      const db = new DatabaseSync(path.join(legacyDir, "db", "craft.db"));
      db.exec("CREATE TABLE records (kind TEXT, id TEXT, version INTEGER, payload TEXT);");
      const ins = db.prepare("INSERT INTO records (kind, id, version, payload) VALUES (?, ?, ?, ?)");
      ins.run("knowledge_claim", "k_forgotten", 1, JSON.stringify({ status: "active", statement: secretPhrase }));
      ins.run("knowledge_claim","good",1,JSON.stringify({statement:"Use WAL for lock contention"}));
      ins.run("knowledge_claim", "k_badjson", 1, "{not-json");
      ins.run("knowledge_claim","external",1,JSON.stringify({content_ref:{path:import.meta.filename}}));
      db.close();
      const migRes = store.migrateFromLegacy(legacyDir, "local");
      assert.equal(migRes.imported, 0);
      assert.equal(migRes.skipped, 1);
      assert.equal(migRes.planned,1);
      assert.equal(migRes.failed, 2);
      const preview = store.migrateFromLegacy(legacyDir,"local",true);
      assert.equal(preview.snapshotPath,null);
      assert.deepEqual(preview.manifest,migRes.manifest);
      assert.ok(migRes.snapshotPath && fs.existsSync(migRes.snapshotPath));
    } finally {
      fs.rmSync(legacyDir, { recursive: true, force: true, maxRetries: 4 });
    }
  } finally {
    cleanup();
  }
});
