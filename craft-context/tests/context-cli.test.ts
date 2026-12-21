import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { DatabaseSync } from "node:sqlite";
import { CraftContextStore } from "../context-cli-store.ts";
import { runCraftCtx } from "../cli.ts";
import { handleContextHookPayload } from "../hook.ts";

test("craft-ctx enforces 4 redlines, datasec redaction, Top-2 Upsert dedup, weighted recall, and 2-fail stale demotion", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "craft-ctx-repo-"));
  const globalDir = fs.mkdtempSync(path.join(os.tmpdir(), "craft-ctx-global-"));
  try {
    const store = new CraftContextStore(root, { globalDir });

    // Redline 1: static code fact rejected
    const staticRej = store.upsert({
      member: "knowledge", confirmedByUser: true,
      concept: "fact",
      scopeTier: "team", confirmShare: true,
      scopeTag: "repo/demo",
      tags: ["schema"],
      summary: "表 orders 包含 id 字段",
      sections: { conclusion: "表 orders 包含 id 字段", boundary: "全仓", verification: "读源码" },
      verified: true,
    });
    assert.equal(staticRej.ok, false);
    assert.equal(staticRej.status, "rejected");

    // Redline 3: transient flake rejected
    const flakeRej = store.upsert({
      member: "experience", confirmedByUser: true,
      concept: "procedure",
      scopeTier: "local",
      scopeTag: "device/darwin",
      tags: ["net"],
      summary: "下载报 ETIMEDOUT",
      sections: { conclusion: "重试解决 ETIMEDOUT 偶发超时", boundary: "CI", verification: "重试通过" },
      verified: true,
    });
    assert.equal(flakeRej.ok, false);

    // Valid create across members (notes + experience + knowledge) with datasec redaction on phone
    const providerKey = 'sk-' + 'x'.repeat(25);
    const created1 = store.upsert({
      member: "notes", confirmedByUser: true,
      concept: "rule",
      scopeTier: "global",
      scopeTag: `device/${process.platform}`,
      tags: ["docker", "arm64"],
      summary: "Apple Silicon 跑集成测试需显式指定 linux/amd64",
      sections: {
        conclusion: "运行容器集成测试前设置 DOCKER_DEFAULT_PLATFORM=linux/amd64（联系人 13812345678）",
        boundary: "仅本机 ARM64 运行 x86 镜像时",
        verification: 'craft-verify 集成测试 12/12 PASS ' + providerKey,
      },
      verified: true,
    });
    assert.equal(created1.ok, true);
    assert.equal(created1.status, "created");

    const created2 = store.upsert({
      member: "knowledge", confirmedByUser: true,
      concept: "decision",
      scopeTier: "team", confirmShare: true,
      scopeTag: `repo/${path.basename(root).toLowerCase()}`,
      tags: ["spring", "tx"],
      summary: "禁止同类内部直接调用 @Transactional 方法",
      sections: {
        conclusion: "Spring 事务方法必须经代理对象调用，禁止同类内部 self-call",
        boundary: "所有 Spring Service 事务写路径",
        verification: "OrderServiceTest 回滚断言 PASS",
      },
      verified: true,
    });
    assert.equal(created2.ok, true);

    // Duplicate check forces UPDATE or SUPERSEDE instead of blind create
    const dup = store.upsert({
      member: "knowledge", confirmedByUser: true,
      concept: "decision",
      scopeTier: "team", confirmShare: true,
      scopeTag: `repo/${path.basename(root).toLowerCase()}`,
      tags: ["spring", "tx"],
      summary: "禁止同类内部调用 @Transactional 方法避免失效",
      sections: {
        conclusion: "拆分独立 Bean 或注入 self 代理避免 Spring 事务失效",
        boundary: "Spring Service 写操作",
        verification: "craft-verify PASS",
      },
      verified: true,
    });
    assert.equal(dup.ok, false);
    assert.equal(dup.status, "duplicate_check_required");
    assert.equal(dup.similar?.length, 1);
    assert.equal(dup.similar?.[0]?.id, created2.entry?.id);

    // SUPERSEDE archives old entry and links supersedes
    const superseded = store.upsert({
      member: "knowledge", confirmedByUser: true,
      concept: "decision",
      scopeTier: "team", confirmShare: true,
      scopeTag: `repo/${path.basename(root).toLowerCase()}`,
      tags: ["spring", "tx"],
      summary: "Spring 事务方法需拆分 Bean 禁止同类自调用",
      sections: {
        conclusion: "拆分为独立 Bean 调用以保证 Spring AOP 事务生效",
        boundary: "所有 @Transactional 写路径",
        verification: "craft-verify 15/15 PASS",
      },
      verified: true,
      action: "supersede",
      targetId: created2.entry!.id,
    });
    assert.equal(superseded.ok, true);
    assert.equal(superseded.status, "superseded");
    assert.equal(superseded.entry?.supersedes, created2.entry!.id);

    // Recall returns Top <= 3, redacted phone, excludes superseded old entry, writes session receipt
    const recall = store.search("Spring @Transactional 容器 docker");
    assert.ok(recall.items.length >= 1 && recall.items.length <= 3);
    assert.equal(recall.items.some((i) => i.entry.id === created2.entry!.id), false);
    assert.equal(recall.items.some((i) => i.entry.id === superseded.entry!.id), true);
    const armNote = recall.items.find((i) => i.entry.id === created1.entry!.id);
    assert.ok(armNote);
    assert.equal(armNote.body.includes(providerKey), false);
    assert.match(armNote.body, /REDACTED_PROVIDER_KEY/u);
    assert.equal(armNote.body.includes("13812345678"), false);
    assert.equal(fs.existsSync(path.join(root, ".craft", "tmp", "ctx-session.json")), true);

    // Feedback: 1st fail keeps active; 2nd consecutive fail auto-demotes to stale & stops injection
    const fb1 = store.feedback(superseded.entry!.id, "fail");
    assert.equal(fb1.ok, true);
    assert.equal(fb1.demoted, false);
    const fb2 = store.feedback(superseded.entry!.id, "fail");
    assert.equal(fb2.ok, true);
    assert.equal(fb2.demoted, true);
    assert.equal(fb2.entry?.status, "stale");

    const recallAfterStale = store.search("Spring @Transactional");
    assert.equal(recallAfterStale.items.some((i) => i.entry.id === superseded.entry!.id), false);

    // UPDATE revives a stale note with verified fix
    const revived = store.upsert({
      member: "knowledge", confirmedByUser: true,
      concept: "decision",
      scopeTier: "team", confirmShare: true,
      scopeTag: `repo/${path.basename(root).toLowerCase()}`,
      tags: ["spring", "tx"],
      summary: "Spring 事务拆 Bean 并显式指定 rollbackFor=Exception",
      sections: {
        conclusion: "拆分独立 Bean 且声明 rollbackFor = Exception.class",
        boundary: "所有受检异常事务路径",
        verification: "craft-verify 18/18 PASS",
      },
      verified: true,
      action: "update",
      targetId: superseded.entry!.id,
    });
    assert.equal(revived.ok, true);
    assert.equal(revived.entry?.status, "active");

    // CLI entry smoke
    assert.equal(runCraftCtx(["--help"]).exitCode, 0);
    const cliSearch = runCraftCtx(["search", "Spring", "--root", root, "--global-dir", globalDir]);
    assert.equal(cliSearch.exitCode, 0);
    assert.match(cliSearch.output, /rollbackFor/);
    const cliFb = runCraftCtx(["feedback", "--id", revived.entry!.id, "--outcome", "hit", "--root", root, "--global-dir", globalDir]);
    assert.equal(cliFb.exitCode, 0);
    assert.match(cliFb.output, /hits=1/);

    // Migrate from legacy ~/.craft_data SQLite store (read-only, idempotent, redacts secrets, skips revoked)
    const legacyDir = fs.mkdtempSync(path.join(os.tmpdir(), "craft-legacy-data-"));
    try {
      fs.mkdirSync(path.join(legacyDir, "db"), { recursive: true });
      const db = new DatabaseSync(path.join(legacyDir, "db", "craft.db"));
      db.exec("CREATE TABLE records (kind TEXT, id TEXT, version INTEGER, payload TEXT);");
      const ins = db.prepare("INSERT INTO records (kind, id, version, payload) VALUES (?, ?, ?, ?)");
      ins.run("memory_ledger", "mem_1", 1, JSON.stringify({ status: "active", statement: "测试环境跑 Redis 需指定 db=3（联系 13900001111）", concept_kind: "rule", scope: { kind: "project", id: "demo" } }));
      ins.run("knowledge_claim", "kn_old", 1, JSON.stringify({ status: "revoked", statement: "已废弃规则" }));
      db.close();

      const mig1 = runCraftCtx(["migrate", "--from", legacyDir, "--scope", "global", "--root", root, "--global-dir", globalDir]);
      assert.equal(mig1.exitCode, 0);
      assert.match(mig1.output, /imported=1 skipped=1/);

      // Second migrate is idempotent (0 duplicates)
      const mig2 = runCraftCtx(["migrate", "--from", legacyDir, "--scope", "global", "--root", root, "--global-dir", globalDir]);
      assert.match(mig2.output, /imported=0/);

      const foundLegacy = runCraftCtx(["search", "Redis db=3", "--all-projects", "--root", root, "--global-dir", globalDir]);
      assert.match(foundLegacy.output, /Redis/);
      assert.equal(foundLegacy.output.includes("13900001111"), false);
    } finally {
      fs.rmSync(legacyDir, { recursive: true, force: true, maxRetries: 4 });
    }

    // craft-notes directory path auto-matching + craft-experience scenario matching
    const dirNote = runCraftCtx([
      "note", "--subject", "directory", "--path", "services/billing", "--scope", "team", "--confirm-share",
      "--summary", "billing 目录禁止直接连主库写操作", "--conclusion", "billing 目录写操作必须走 Outbox 异步表",
      "--boundary", "services/billing 下所有 Service", "--verify", "BillingOutboxTest PASS", "--verified", "--confirm-user",
      "--root", root, "--global-dir", globalDir,
    ]);
    assert.equal(dirNote.exitCode, 0);
    const pathRecall = runCraftCtx(["search", "写操作", "--path", "services/billing/Order.java", "--root", root, "--global-dir", globalDir]);
    assert.match(pathRecall.output, /Outbox/);

    // UserPromptSubmit lightweight hook injects compact additionalContext
    const hookOut = handleContextHookPayload({ hook_event_name: "UserPromptSubmit", prompt: "Spring rollbackFor 事务", cwd: root }, globalDir);
    assert.match(String((hookOut.hookSpecificOutput as Record<string, unknown>)?.additionalContext ?? ""), /rollbackFor/);
    assert.deepEqual(handleContextHookPayload({ hook_event_name: "Stop", prompt: "x", cwd: root }, globalDir), {});

    // Antigravity PreInvocation hook injects systemMessage ONLY on invocationNum === 0
    const agHook0 = handleContextHookPayload({ hookEventName: "PreInvocation", invocationNum: 0, lastUserInput: "Spring rollbackFor 事务", cwd: root }, globalDir, "antigravity");
    const agSteps = agHook0.injectSteps as Array<{ systemMessage?: { systemMessage?: string } }>;
    assert.equal(Array.isArray(agSteps), true);
    assert.match(String(agSteps[0]?.systemMessage?.systemMessage ?? ""), /rollbackFor/);
    assert.deepEqual(
      handleContextHookPayload({ hookEventName: "PreInvocation", invocationNum: 1, lastUserInput: "Spring rollbackFor 事务", cwd: root }, globalDir, "antigravity"),
      {},
    );

    // craft-ctx check detects conflicting rules via craft-common-ontology checkConceptConsistency
    runCraftCtx([
      "upsert", "--member", "knowledge", "--kind", "rule", "--scope", "team", "--confirm-share", "--scope-tag", "repo/conflict",
      "--tags", "pkg", "--summary", "Use pnpm", "--conclusion", "本项目必须使用 pnpm 管理依赖避免锁文件冲突",
      "--boundary", "全仓依赖管理", "--verify", "CI 通过", "--verified", "--confirm-user", "--force-new", "--root", root, "--global-dir", globalDir,
    ]);
    runCraftCtx([
      "upsert", "--member", "knowledge", "--kind", "rule", "--scope", "team", "--confirm-share", "--scope-tag", "repo/conflict",
      "--tags", "pkg", "--summary", "Never use pnpm", "--conclusion", "严禁在该子仓使用 pnpm 避免工具链冲突",
      "--boundary", "全仓依赖管理", "--verify", "CI 通过", "--verified", "--confirm-user", "--force-new", "--root", root, "--global-dir", globalDir,
    ]);
    const checkRes = runCraftCtx(["check", "--root", root, "--global-dir", globalDir]);
    assert.equal(checkRes.exitCode, 1);
    assert.match(checkRes.output, /conflicting_rule/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 4 });
    fs.rmSync(globalDir, { recursive: true, force: true, maxRetries: 4 });
  }
});

test("craft-ctx full self-evolution loop: session feedback, stale revival dedup, extended update fields, and write-time conflict warnings", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "craft-ctx-loop-"));
  const globalDir = fs.mkdtempSync(path.join(os.tmpdir(), "craft-ctx-loop-global-"));
  try {
    const store = new CraftContextStore(root, { globalDir });

    // 1. Create an experience note with scenarioKey and targetPath
    const created = store.upsert({
      member: "experience", confirmedByUser: true,
      concept: "procedure",
      scopeTier: "team", confirmShare: true,
      scopeTag: `repo/${path.basename(root).toLowerCase()}`,
      tags: ["gradle", "build"],
      summary: "Gradle daemon OOM 需设置 org.gradle.jvmargs=-Xmx2g",
      sections: {
        conclusion: "在 gradle.properties 中限制 daemon 堆内存为 2g",
        boundary: "本地大仓 Gradle 编译阶段",
        verification: "./gradlew test PASS",
      },
      verified: true,
      scenarioKey: "gradle_oom",
      subjectType: "directory",
      targetPath: "services/order",
    });
    assert.equal(created.ok, true);
    const id = created.entry!.id;

    // 2. Session 1 recall -> feedback --from-session --outcome fail (strike 1); duplicate call in same session is skipped
    const r1 = runCraftCtx(["search", "gradle_oom", "--path", "services/order/App.java", "--root", root, "--global-dir", globalDir]);
    assert.equal(r1.exitCode, 0);
    assert.match(r1.output, /Xmx2g/);

    const sf1 = runCraftCtx(["feedback", "--from-session", "--outcome", "fail", "--root", root, "--global-dir", globalDir]);
    assert.equal(sf1.exitCode, 0);
    assert.match(sf1.output, /fails=1/);
    const sf1Dup = runCraftCtx(["feedback", "--from-session", "--outcome", "fail", "--root", root, "--global-dir", globalDir]);
    assert.equal(sf1Dup.exitCode, 0);
    assert.match(sf1Dup.output, /already recorded/);

    // 3. Session 2 recall -> feedback --from-session --outcome fail (strike 2 -> auto-demoted to stale)
    runCraftCtx(["search", "gradle_oom", "--root", root, "--global-dir", globalDir]);
    const sf2 = runCraftCtx(["feedback", "--from-session", "--outcome", "fail", "--root", root, "--global-dir", globalDir]);
    assert.equal(sf2.exitCode, 0);
    assert.match(sf2.output, /STALE/);

    // 4. Attempting to create a similar note catches the STALE entry so it can be revived instead of duplicated
    const dupStale = runCraftCtx([
      "upsert", "--member", "experience", "--kind", "procedure", "--scope", "team", "--confirm-share",
      "--scope-tag", `repo/${path.basename(root).toLowerCase()}`, "--tags", "gradle,build",
      "--summary", "Gradle daemon OOM 需设置 Xmx4g 与 Metaspace",
      "--conclusion", "将 org.gradle.jvmargs 提升到 -Xmx4g -XX:MaxMetaspaceSize=1g",
      "--boundary", "本地大仓 Gradle 编译阶段", "--verify", "./gradlew test PASS",
      "--verified", "--confirm-user", "--root", root, "--global-dir", globalDir,
    ]);
    assert.equal(dupStale.exitCode, 1);
    assert.match(dupStale.output, new RegExp(`SIMILAR \\| ${id} \\[stale\\]`));

    // 5. UPDATE revives the stale note and updates scenarioKey / targetPath / subjectType / relations
    const revived = store.upsert({
      member: "experience", confirmedByUser: true,
      concept: "procedure",
      scopeTier: "team", confirmShare: true,
      scopeTag: `repo/${path.basename(root).toLowerCase()}`,
      tags: ["gradle", "build"],
      summary: "Gradle daemon OOM 需设置 Xmx4g 与 Metaspace",
      sections: {
        conclusion: "将 org.gradle.jvmargs 提升到 -Xmx4g -XX:MaxMetaspaceSize=1g",
        boundary: "本地大仓 Gradle 编译阶段",
        verification: "./gradlew test PASS",
      },
      verified: true,
      action: "update",
      targetId: id,
      scenarioKey: "gradle_oom_v2",
      subjectType: "file",
      targetPath: "gradle.properties",
      relations: [{ kind: "supports", targetId: "ref_1" }],
    });
    assert.equal(revived.ok, true);
    assert.equal(revived.entry?.status, "active");
    assert.equal(revived.entry?.scenarioKey, "gradle_oom_v2");
    assert.equal(revived.entry?.subjectType, "file");
    assert.equal(revived.entry?.targetPath, "gradle.properties");
    assert.deepEqual(revived.entry?.relations, [{ kind: "supports", targetId: "ref_1" }]);

    // 6. Session 3 recall + positive feedback via --from-session increments hitCount
    runCraftCtx(["search", "gradle_oom_v2", "--root", root, "--global-dir", globalDir]);
    const sfHit = runCraftCtx(["feedback", "--from-session", "--outcome", "hit", "--root", root, "--global-dir", globalDir]);
    assert.equal(sfHit.exitCode, 0);
    assert.match(sfHit.output, /hits=1/);

    // 7. Writing a conflicting knowledge rule immediately surfaces a non-blocking CONFLICT warning
    const k1 = runCraftCtx([
      "upsert", "--member", "knowledge", "--kind", "rule", "--scope", "team", "--confirm-share", "--scope-tag", "repo/k",
      "--tags", "deps", "--summary", "Use yarn", "--conclusion", "子仓库必须统一使用 yarn 安装依赖",
      "--boundary", "所有前端包", "--verify", "CI PASS", "--verified", "--confirm-user", "--force-new", "--root", root, "--global-dir", globalDir,
    ]);
    assert.equal(k1.exitCode, 0);
    const k2 = runCraftCtx([
      "upsert", "--member", "knowledge", "--kind", "rule", "--scope", "team", "--confirm-share", "--scope-tag", "repo/k",
      "--tags", "deps", "--summary", "Never use yarn", "--conclusion", "禁止在该仓库使用 yarn 避免锁文件冲突",
      "--boundary", "所有前端包", "--verify", "CI PASS", "--verified", "--confirm-user", "--force-new", "--root", root, "--global-dir", globalDir,
    ]);
    assert.equal(k2.exitCode, 0);
    assert.match(k2.output, /CONFLICT \| conflicting_rule/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 4 });
    fs.rmSync(globalDir, { recursive: true, force: true, maxRetries: 4 });
  }
});

test("craft-ctx fixes same-repo false-positive dedup, supports --from-verify/--ids attribution, and runs code-anchored maintain", async () => {
  const { execFileSync } = await import("node:child_process");
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "craft-ctx-maint-"));
  const globalDir = fs.mkdtempSync(path.join(os.tmpdir(), "craft-ctx-maint-global-"));
  try {
    const git = (...args: string[]) => execFileSync("git", args, { cwd: root });
    git("init", "-q");
    git("config", "user.name", "Test");
    git("config", "user.email", "test-local");
    fs.mkdirSync(path.join(root, "src"), { recursive: true });
    fs.writeFileSync(path.join(root, "src", "service.ts"), "export const v = 1;\n", "utf8");
    fs.writeFileSync(path.join(root, "src", "removed.ts"), "export const old = 1;\n", "utf8");
    git("add", ".");
    git("commit", "-qm", "init");

    const repoScope = `repo/${path.basename(root).toLowerCase()}`;
    const store = new CraftContextStore(root, { globalDir });

    // Empty query in findSimilar returns []
    assert.deepEqual(store.findSimilar("local", repoScope, [], "   "), []);

    // Two completely unrelated notes in the SAME repo scope must NOT trigger duplicate_check_required
    const n1 = store.upsert({
      member: "experience", confirmedByUser: true,
      concept: "procedure",
      scopeTier: "local",
      scopeTag: repoScope,
      tags: ["vitest", "pool"],
      summary: "Vitest 集成测试需使用 forks 避免死锁",
      sections: { conclusion: "运行 Vitest 必须使用 --pool=forks 避免死锁", boundary: "macOS 集成测试", verification: "npm test PASS" },
      verified: true,
      targetPath: "src/service.ts",
    });
    assert.equal(n1.ok, true);
    assert.ok(n1.entry?.sourceHead);
    // Empty query with non-empty candidates still returns []
    assert.deepEqual(store.findSimilar("local", repoScope, [], "   "), []);

    const n2 = store.upsert({
      member: "knowledge", confirmedByUser: true,
      concept: "rule",
      scopeTier: "local",
      scopeTag: repoScope,
      tags: ["sqlite", "wal"],
      summary: "SQLite 只读连接禁止在热路径频繁开关",
      sections: { conclusion: "必须复用只读连接池避免文件句柄泄漏", boundary: "查询服务", verification: "压测 10m PASS" },
      verified: true,
      targetPath: "src/removed.ts",
    });
    assert.equal(n2.ok, true);
    assert.equal(n2.status, "created");

    // Old unused note (>180d) triggers aged_unused
    const n3 = store.upsert({
      member: "memory", confirmedByUser: true,
      concept: "preference",
      scopeTier: "local",
      scopeTag: repoScope,
      tags: ["format", "cli"],
      summary: "CLI 诊断优先输出单行管道摘要",
      sections: { conclusion: "必须保持单行管道输出避免淹没上下文", boundary: "所有 CLI 命令", verification: "snapshot PASS" },
      verified: true,
      nowIso: "2024-01-01T00:00:00.000Z",
    });
    assert.equal(n3.ok, true);

    // Cross-scope high-overlap still surfaces in findSimilar when tags+summary match strongly
    const crossDup = store.findSimilar("local", "repo/other", ["vitest", "pool"], "Vitest 集成测试需使用 forks 避免死锁");
    assert.equal(crossDup.length, 1);

    // Body conclusion conflict detection (different summaries, opposite conclusions)
    const c1 = store.upsert({
      member: "knowledge", confirmedByUser: true,
      concept: "rule",
      scopeTier: "team", confirmShare: true,
      scopeTag: "repo/body-conflict",
      tags: ["security"],
      summary: "动态执行规则A",
      sections: { conclusion: "允许使用 eval 执行公式", boundary: "规则引擎", verification: "单测通过" },
      verified: true,
      forceNew: true,
    });
    const c2 = store.upsert({
      member: "knowledge", confirmedByUser: true,
      concept: "rule",
      scopeTier: "team", confirmShare: true,
      scopeTag: "repo/body-conflict",
      tags: ["security"],
      summary: "动态执行规则B",
      sections: { conclusion: "禁止使用 eval 执行公式", boundary: "规则引擎", verification: "审计通过" },
      verified: true,
      forceNew: true,
    });
    assert.equal(c1.ok, true);
    assert.equal(c2.ok, true);
    assert.equal(c2.warnings?.some((w) => w.kind === "conflicting_rule"), true);

    // Feedback from verify-last.json: missing -> skipped, malformed -> error, missing ok -> error, ok=true -> hit with --ids attribution
    assert.match(runCraftCtx(["feedback", "--from-verify", "--root", root, "--global-dir", globalDir]).output, /no verify-last/);
    const tmpDir = path.join(root, ".craft", "tmp");
    fs.mkdirSync(tmpDir, { recursive: true });
    fs.writeFileSync(path.join(tmpDir, "verify-last.json"), "{bad", "utf8");
    assert.equal(runCraftCtx(["feedback", "--from-verify", "--root", root, "--global-dir", globalDir]).exitCode, 1);
    fs.writeFileSync(path.join(tmpDir, "verify-last.json"), JSON.stringify({ exitCode: 0 }), "utf8");
    assert.equal(runCraftCtx(["feedback", "--from-verify", "--root", root, "--global-dir", globalDir]).exitCode, 1);

    // Recall both n1 and n2: bare verify-last.json without timestamp/binding warns & skips scoring (Breakpoint 2 fix)
    store.search("Vitest SQLite", { limit: 3, taskId: "task-maint" });
    fs.writeFileSync(path.join(tmpDir, "verify-last.json"), JSON.stringify({ ok: true }), "utf8");
    const fvBare = runCraftCtx(["feedback", "--from-verify", "--ids", n1.entry!.id, "--root", root, "--global-dir", globalDir]);
    assert.equal(fvBare.exitCode, 0);
    assert.match(fvBare.output, /WARN.*skipped/);

    // Fresh task-bound verify-last.json selectively attributes hit ONLY to n1 via --from-verify --ids
    const use0 = store.use({id: n1.entry!.id, taskId: "task-maint", actionId:"check"});
    fs.writeFileSync(
      path.join(tmpDir, "verify-last.json"),
      JSON.stringify({ ok: true, at: new Date().toISOString(), taskId: "task-maint", ctxUseId: use0.useId, evidenceId: "ev-maint-1", ctxSessionIds: [n1.entry!.id, n2.entry!.id] }),
      "utf8",
    );
    const fvHit = runCraftCtx(["feedback", "--from-verify", "--ids", n1.entry!.id, "--root", root, "--global-dir", globalDir]);
    assert.equal(fvHit.exitCode, 0);
    assert.match(fvHit.output, new RegExp(`${n1.entry!.id}.*hits=1`));
    assert.equal(fvHit.output.includes(n2.entry!.id), false);

    // Recall again and apply ok=false from verify-last.json with distinct evidenceIds (twice to hit demoted/stale branch)
    store.search("SQLite", { limit: 1, taskId: "task-maint-f1" });
    const use1 = store.use({id: n2.entry!.id, taskId: "task-maint-f1", actionId:"check"});
    fs.writeFileSync(
      path.join(tmpDir, "verify-last.json"),
      JSON.stringify({ ok: false, at: new Date().toISOString(), taskId: "task-maint-f1", ctxUseId: use1.useId, evidenceId: "ev-fail-1", ctxSessionIds: [n2.entry!.id] }),
      "utf8",
    );
    const fvFail = runCraftCtx(["feedback", "--from-verify", "--root", root, "--global-dir", globalDir, "--json"]);
    assert.equal(fvFail.exitCode, 0);
    assert.match(fvFail.output, /fails=1/);
    store.search("SQLite", { limit: 1, taskId: "task-maint-f2" });
    const use2 = store.use({id: n2.entry!.id, taskId: "task-maint-f2", actionId:"check"});
    fs.writeFileSync(
      path.join(tmpDir, "verify-last.json"),
      JSON.stringify({ ok: false, at: new Date().toISOString(), taskId: "task-maint-f2", ctxUseId: use2.useId, evidenceId: "ev-fail-2", ctxSessionIds: [n2.entry!.id] }),
      "utf8",
    );
    const fvStale = runCraftCtx(["feedback", "--from-verify", "--root", root, "--global-dir", globalDir]);
    assert.equal(fvStale.exitCode, 0);
    assert.match(fvStale.output, /STALE/);

    // Missing id/from-session/from-verify returns exit 2
    assert.equal(runCraftCtx(["feedback", "--outcome", "hit", "--root", root, "--global-dir", globalDir]).exitCode, 2);

    // Update without targetPath preserves existing targetPath & re-records sourceHead
    const updKeepPath = store.upsert({
      member: "experience", confirmedByUser: true,
      concept: "procedure",
      scopeTier: "local",
      scopeTag: repoScope,
      tags: ["vitest", "pool"],
      summary: "Vitest 集成测试需使用 forks 避免死锁",
      sections: { conclusion: "Vitest 集成测试需使用 forks 避免死锁", boundary: "macOS 集成测试", verification: "npm test PASS" },
      verified: true,
      action: "update",
      targetId: n1.entry!.id,
    });
    assert.equal(updKeepPath.ok, true);
    assert.equal(updKeepPath.entry?.targetPath, "src/service.ts");

    // Mutate service.ts (git commit), delete removed.ts, and add ctx-drafts.jsonl (full, minimal, and malformed lines)
    fs.writeFileSync(path.join(root, "src", "service.ts"), "export const v = 2;\n", "utf8");
    fs.rmSync(path.join(root, "src", "removed.ts"));
    git("add", "src/service.ts");
    git("commit", "-qm", "modify service");
    fs.writeFileSync(
      path.join(tmpDir, "ctx-drafts.jsonl"),
      `${JSON.stringify({ at: "2026-12-17T00:00:00.000Z", command: "npm test", file: "src/service.ts", errorType: "TypeError", headline: "boom", strikes: 2 })}\n${JSON.stringify({ headline: "minimal draft" })}\n{malformed}\n\n`,
      "utf8",
    );

    // Dry-run maintain detects code_changed + aged_unused + conflict + drafts (n2 already stale via verify fail)
    const mDry = runCraftCtx(["maintain", "--stale-days", "180", "--root", root, "--global-dir", globalDir]);
    assert.equal(mDry.exitCode, 1);
    assert.match(mDry.output, /code_changed/);
    assert.match(mDry.output, /aged_unused/);
    assert.match(mDry.output, /DRAFT \| src\/service\.ts \| TypeError/);

    // Revive n2 so target_missing is also exercised by maintain
    store.upsert({
      member: "knowledge", confirmedByUser: true,
      concept: "rule",
      scopeTier: "local",
      scopeTag: repoScope,
      tags: ["sqlite", "wal"],
      summary: "SQLite 只读连接禁止在热路径频繁开关",
      sections: { conclusion: "必须复用只读连接池避免文件句柄泄漏", boundary: "查询服务", verification: "压测 10m PASS" },
      verified: true,
      action: "update",
      targetId: n2.entry!.id,
    });

    // Apply maintain with default options demotes all 3 candidates to stale
    const mDefault = store.maintain();
    assert.equal(mDefault.staleCandidates.some((c) => c.reason === "target_missing"), true);
    const mApply = runCraftCtx(["maintain", "--apply", "--json", "--root", root, "--global-dir", globalDir]);
    const parsed = JSON.parse(mApply.output);
    assert.equal(parsed.applied, true);
    assert.equal(parsed.demotedIds.length, 3);
    assert.equal(parsed.pendingDrafts.length, 2);

    // Clean repo with non-three-section note file returns maintain OK (exit 0) and handles non-git readGitHeadShort
    const cleanRoot = fs.mkdtempSync(path.join(os.tmpdir(), "craft-ctx-clean-"));
    const cleanGlobal = fs.mkdtempSync(path.join(os.tmpdir(), "craft-ctx-clean-g-"));
    try {
      const cleanStore = new CraftContextStore(cleanRoot, { globalDir: cleanGlobal });
      const nonGitNote = cleanStore.upsert({
        member: "notes", confirmedByUser: true,
        concept: "rule",
        scopeTier: "local",
        scopeTag: "repo/clean",
        tags: [],
        summary: "禁止提交临时构建日志",
        sections: { conclusion: "禁止提交临时构建日志", boundary: "全仓", verification: "git status clean" },
        verified: true,
        targetPath: "README.md",
      });
      assert.equal(nonGitNote.ok, true);
      assert.equal(nonGitNote.entry?.sourceHead, undefined);
      fs.writeFileSync(path.join(cleanRoot, "README.md"), "# ok\n", "utf8");
      // Replace body with plain text lacking "做法结论：" to cover extractConclusionLine miss branch
      fs.writeFileSync(path.join(cleanStore.tierDir("local"), nonGitNote.entry!.file), "---\nid: x\n---\nplain body\n", "utf8");
      const mOk = runCraftCtx(["maintain", "--root", cleanRoot, "--global-dir", cleanGlobal]);
      assert.equal(mOk.exitCode, 0);
      assert.match(mOk.output, /— OK/);
      const mOkJson = runCraftCtx(["maintain", "--json", "--root", cleanRoot, "--global-dir", cleanGlobal]);
      assert.equal(mOkJson.exitCode, 0);
      assert.equal(JSON.parse(mOkJson.output).ok, true);
    } finally {
      fs.rmSync(cleanRoot, { recursive: true, force: true, maxRetries: 4 });
      fs.rmSync(cleanGlobal, { recursive: true, force: true, maxRetries: 4 });
    }

    // Static tech-stack three-section note is rejected by fixed redline
    const staticThree = runCraftCtx([
      "upsert", "--member", "knowledge", "--kind", "fact", "--scope", "local", "--scope-tag", repoScope,
      "--tags", "stack", "--summary", "本项目使用 React", "--conclusion", "本项目使用 React",
      "--boundary", "前端目录", "--verify", "查看 package.json", "--verified", "--confirm-user", "--root", root, "--global-dir", globalDir,
    ]);
    assert.equal(staticThree.exitCode, 1);
    assert.match(staticThree.output, /static_code_fact/);

    // Legacy migrate supports payload_json column, content_ref.path external markdown, and skips static/flake noise
    const legacyV2 = fs.mkdtempSync(path.join(os.tmpdir(), "craft-legacy-v2-"));
    try {
      fs.mkdirSync(path.join(legacyV2, "db"), { recursive: true });
      fs.mkdirSync(path.join(legacyV2, "memory"), { recursive: true });
      const refMd = path.join(legacyV2, "ref-good.md");
      fs.writeFileSync(refMd, "---\ntitle: tip\n---\n高并发场景必须启用 WAL 模式避免锁表\n", "utf8");
      const refStatic = path.join(legacyV2, "ref-static.md");
      fs.writeFileSync(refStatic, "本项目使用 React\n", "utf8");
      const refFlake = path.join(legacyV2, "ref-flake.md");
      fs.writeFileSync(refFlake, "构建报 ETIMEDOUT 偶发超时\n", "utf8");
      const refReadme = path.join(legacyV2, "ref-readme.md");
      fs.writeFileSync(refReadme, `# 大模型演示应用\n${"介绍文案".repeat(60)}\n`, "utf8");
      const db2 = new DatabaseSync(path.join(legacyV2, "db", "craft.db"));
      db2.exec("CREATE TABLE records (kind TEXT, id TEXT, version INTEGER, payload_json TEXT);");
      const ins2 = db2.prepare("INSERT INTO records (kind, id, version, payload_json) VALUES (?, ?, ?, ?)");
      ins2.run("knowledge_claim", "k_good", 1, JSON.stringify({ scope: { kind: "project", id: "p1" }, content_ref: { path: refMd } }));
      ins2.run("knowledge_claim", "k_static", 1, JSON.stringify({ content_ref: { path: refStatic } }));
      ins2.run("knowledge_claim", "k_flake", 1, JSON.stringify({ content_ref: { path: refFlake } }));
      ins2.run("knowledge_claim", "k_readme", 1, JSON.stringify({ content_ref: { path: refReadme } }));
      ins2.run("knowledge_claim", "k_missing", 1, JSON.stringify({ content_ref: { path: path.join(legacyV2, "nope.md") } }));
      db2.close();
      // DB with records table lacking payload/payload_json is skipped safely
      const dbBad = new DatabaseSync(path.join(legacyV2, "memory", "memory.db"));
      dbBad.exec("CREATE TABLE records (kind TEXT, id TEXT);");
      dbBad.close();

      const migV2 = runCraftCtx(["migrate", "--from", legacyV2, "--scope", "local", "--root", root, "--global-dir", globalDir]);
      assert.equal(migV2.exitCode, 0);
      assert.match(migV2.output, /imported=1 skipped=4/);

      // Foreign project scope notes are strictly isolated by default, and down-weighted when --all-projects is enabled
      const localSame = store.upsert({
        member: "knowledge", confirmedByUser: true,
        concept: "rule",
        scopeTier: "local",
        scopeTag: repoScope,
        tags: ["wal"],
        summary: "高并发场景启用 WAL 避免锁表",
        sections: { conclusion: "高并发场景启用 WAL 模式避免锁表", boundary: "本仓", verification: "压测 PASS" },
        verified: true,
        forceNew: true,
      });
      assert.equal(localSame.ok, true);
      const isolatedRes = store.search("WAL 锁表", { limit: 3 });
      assert.equal(isolatedRes.items.length, 1);
      assert.equal(isolatedRes.items[0]?.entry.id, localSame.entry!.id);
      const allProjRes = store.search("WAL 锁表", { limit: 3, allProjects: true });
      assert.equal(allProjRes.items.length, 2);
      assert.equal(allProjRes.items[0]?.entry.id, localSame.entry!.id);
      assert.ok(allProjRes.items[0]!.score > (allProjRes.items[1]?.score ?? 0) * 2);

      // Four-member differentiation: --always-top memory, --error experience fingerprint, repo-root directory note
      const memTop = runCraftCtx([
        "upsert", "--member", "memory", "--kind", "preference", "--scope", "global", "--scope-tag", "global/user",
        "--tags", "style", "--summary", "回复必须结论先行并附文件路径",
        "--conclusion", "简体中文结论先行，代码引用给可点击路径", "--boundary", "全部会话", "--verify", "用户明确偏好",
        "--verified", "--confirm-user", "--always-top", "--root", root, "--global-dir", globalDir,
      ]);
      assert.equal(memTop.exitCode, 0);
      const expErr = runCraftCtx([
        "upsert", "--member", "experience", "--kind", "procedure", "--scope", "local", "--scope-tag", repoScope,
        "--tags", "maven,skiptests", "--scenario", "skipTests", "--summary", "Maven 单测被 skipTests 跳过需加 -DskipTests=false",
        "--conclusion", "运行 mvn test -DskipTests=false 覆盖 pom 默认 skipTests=true", "--boundary", "Java Maven 模块", "--verify", "mvn test PASS",
        "--verified", "--confirm-user", "--force-new", "--root", root, "--global-dir", globalDir,
      ]);
      assert.equal(expErr.exitCode, 0);
      const expNoScenario = runCraftCtx([
        "upsert", "--member", "experience", "--kind", "procedure", "--scope", "local",
        "--tags", "sqlite", "--summary", "SQLite 锁超时设置 busy_timeout",
        "--conclusion", "配置 busy_timeout=5000 避免锁表失败", "--boundary", "本地库", "--verify", "单测 PASS",
        "--verified", "--confirm-user", "--force-new", "--root", root, "--global-dir", globalDir,
      ]);
      assert.equal(expNoScenario.exitCode, 0);
      const dirNote = runCraftCtx([
        "note", "--subject", "directory", "--path", ".", "--scope", "local",
        "--summary", "根目录执行全量构建前需先清理临时缓存", "--conclusion", "先清理 .craft/tmp 残留后再跑全量校验",
        "--boundary", "工作区根目录", "--verify", "构建通过", "--verified", "--confirm-user", "--force-new", "--root", root, "--global-dir", globalDir,
      ]);
      assert.equal(dirNote.exitCode, 0);
      const devNote = runCraftCtx([
        "note", "--subject", "device", "--path", "/opt/homebrew", "--scope", "global",
        "--summary", "本机跑容器测试需开启 Colima 后台", "--conclusion", "运行集成测试前先执行 colima start",
        "--boundary", "本机容器测试", "--verify", "docker ps PASS", "--verified", "--confirm-user", "--force-new", "--root", root, "--global-dir", globalDir,
      ]);
      assert.equal(devNote.exitCode, 0);

      const errSearch = runCraftCtx(["search", "--error", "skipTests", "--all-projects", "--root", root, "--global-dir", globalDir]);
      assert.equal(errSearch.exitCode, 0);
      assert.match(errSearch.output, /skipTests/);
      const errSearchEmptyFlag = runCraftCtx(["search", "--root", root, "--global-dir", globalDir, "--error"]);
      assert.equal(errSearchEmptyFlag.exitCode, 0);
      assert.ok(store.search("").items.length >= 1);

      // Zero-hit impression decay & unused_impressions maintenance demotion
      for (let k = 0; k < 10; k += 1) {
        store.search("WAL 锁表", { limit: 3 });
      }
      const mImp = store.maintain({ apply: false });
      assert.ok(mImp.staleCandidates.some((c) => c.id === localSame.entry!.id && c.reason === "unused_impressions"));

      // Distill empty -> handoff without Decisions -> drafts + handoff Decisions
      const cleanDistillRoot = fs.mkdtempSync(path.join(os.tmpdir(), "craft-distill-empty-"));
      try {
        const cleanStore = new CraftContextStore(cleanDistillRoot, { globalDir });
        assert.equal(cleanStore.distill().count, 0);
        fs.mkdirSync(path.join(cleanDistillRoot, '.tmp/craft', 'super-code-handoff'), { recursive: true });
        fs.writeFileSync(path.join(cleanDistillRoot, '.tmp/craft', 'super-code-handoff', 'handoff.md'), '---\nstatus: active\n---\n\n## Goal\n- demo\n', 'utf8');
        assert.equal(cleanStore.distill().count, 0);
      } finally {
        fs.rmSync(cleanDistillRoot, { recursive: true, force: true, maxRetries: 4 });
      }

      // Distill candidates from verify drafts + active handoff ## Decisions (deduplicated)
      fs.mkdirSync(path.join(root, ".craft", "tmp"), { recursive: true });
      fs.writeFileSync(
        path.join(root, ".craft", "tmp", "ctx-drafts.jsonl"),
        `${JSON.stringify({ at: "2026-12-17", command: "mvn test", file: "App.java", errorType: "NPE", headline: "Null check missing on user.id", strikes: 1 })}\n`
        + `${JSON.stringify({ at: "2026-12-17", command: "", file: "App.java", errorType: "NPE", headline: "Null check missing on user.id", strikes: 1 })}\n`
        + `${JSON.stringify({ at: "2026-12-17", command: "", file: "B.java", errorType: "TIMEOUT", headline: "Timeout on db connect", strikes: 1 })}\n`,
        "utf8",
      );
      fs.mkdirSync(path.join(root, '.tmp/craft', 'super-code-handoff'), { recursive: true });
      fs.writeFileSync(
        path.join(root, '.tmp/craft', 'super-code-handoff', 'handoff.md'),
        "---\nstatus: active\n---\n\n## Decisions\n- 采用 WAL 隔离读并发并禁用手改锁文件\n- 采用 WAL 隔离读并发并禁用手改锁文件\n- (placeholder)\n- short\n\n## Next\n- done\n",
        "utf8",
      );
      const distillTxt = runCraftCtx(["distill", "--root", root, "--global-dir", globalDir]);
      assert.equal(distillTxt.exitCode, 0);
      assert.match(distillTxt.output, /DISTILL \| candidates=3/);
      assert.match(distillTxt.output, /verify_draft/);
      assert.match(distillTxt.output, /handoff_decision/);
      const distillJson = runCraftCtx(["distill", "--json", "--root", root, "--global-dir", globalDir]);
      assert.equal(JSON.parse(distillJson.output).count, 3);

      // maintain() detects migrated README bloat and duplicate active summaries, and demotes them on --apply
      const localIndexPath = path.join(store.tierDir('local'), 'index.yaml');
      const extraLines = [
        {
          id: "mig_readme_01", member: "knowledge", concept: "rule", scopeTier: "local", scopeTag: "project/x",
          tags: ["knowledge", "migrated"], summary: "# Sample README Heading Excerpt", verified: false, status: "active",
          hitCount: 0, failCount: 0, consecutiveFails: 0, updatedAt: new Date().toISOString(), file: "notes/mig_readme_01.md",
        },
        {
          id: "mig_dup_01", member: "knowledge", concept: "rule", scopeTier: "local", scopeTag: repoScope,
          tags: ["wal"], summary: "高并发场景启用 WAL 避免锁表", verified: true, status: "active",
          hitCount: 0, failCount: 0, consecutiveFails: 0, updatedAt: new Date().toISOString(), file: "notes/mig_dup_01.md",
        },
      ].map((e) => `  - ${JSON.stringify(e)}`).join("\n");
      fs.appendFileSync(localIndexPath, `${extraLines}\n`, "utf8");
      // Search with allProjects covers unverified (0.5) scoring weight too
      assert.ok(store.search("README", { allProjects: true }).items.length >= 1);
      const mCleanup = store.maintain({ apply: true });
      assert.ok(mCleanup.staleCandidates.some((c) => c.id === "mig_readme_01" && c.reason === "readme_bloat"));
      assert.ok(mCleanup.staleCandidates.some((c) => c.id === "mig_dup_01" && c.reason === "duplicate_summary"));
      assert.ok(mCleanup.demotedIds.includes("mig_readme_01"));
      assert.ok(mCleanup.demotedIds.includes("mig_dup_01"));
    } finally {
      fs.rmSync(legacyV2, { recursive: true, force: true, maxRetries: 4 });
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 4 });
    fs.rmSync(globalDir, { recursive: true, force: true, maxRetries: 4 });
  }
});
