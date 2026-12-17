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
      member: "knowledge",
      concept: "fact",
      scopeTier: "team",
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
      member: "experience",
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
    const created1 = store.upsert({
      member: "notes",
      concept: "rule",
      scopeTier: "global",
      scopeTag: `device/${process.platform}`,
      tags: ["docker", "arm64"],
      summary: "Apple Silicon 跑集成测试需显式指定 linux/amd64",
      sections: {
        conclusion: "运行容器集成测试前设置 DOCKER_DEFAULT_PLATFORM=linux/amd64（联系人 13812345678）",
        boundary: "仅本机 ARM64 运行 x86 镜像时",
        verification: "craft-verify 集成测试 12/12 PASS",
      },
      verified: true,
    });
    assert.equal(created1.ok, true);
    assert.equal(created1.status, "created");

    const created2 = store.upsert({
      member: "knowledge",
      concept: "decision",
      scopeTier: "team",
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
      member: "knowledge",
      concept: "decision",
      scopeTier: "team",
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
      member: "knowledge",
      concept: "decision",
      scopeTier: "team",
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
      member: "knowledge",
      concept: "decision",
      scopeTier: "team",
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

      const foundLegacy = runCraftCtx(["search", "Redis db=3", "--root", root, "--global-dir", globalDir]);
      assert.match(foundLegacy.output, /Redis/);
      assert.equal(foundLegacy.output.includes("13900001111"), false);
    } finally {
      fs.rmSync(legacyDir, { recursive: true, force: true });
    }

    // craft-notes directory path auto-matching + craft-experience scenario matching
    const dirNote = runCraftCtx([
      "note", "--subject", "directory", "--path", "services/billing", "--scope", "team",
      "--summary", "billing 目录禁止直接连主库写操作", "--conclusion", "billing 目录写操作必须走 Outbox 异步表",
      "--boundary", "services/billing 下所有 Service", "--verify", "BillingOutboxTest PASS", "--verified",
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
      "upsert", "--member", "knowledge", "--kind", "rule", "--scope", "team", "--scope-tag", "repo/conflict",
      "--tags", "pkg", "--summary", "Use pnpm", "--conclusion", "本项目必须使用 pnpm 管理依赖避免锁文件冲突",
      "--boundary", "全仓依赖管理", "--verify", "CI 通过", "--verified", "--force-new", "--root", root, "--global-dir", globalDir,
    ]);
    runCraftCtx([
      "upsert", "--member", "knowledge", "--kind", "rule", "--scope", "team", "--scope-tag", "repo/conflict",
      "--tags", "pkg", "--summary", "Never use pnpm", "--conclusion", "严禁在该子仓使用 pnpm 避免工具链冲突",
      "--boundary", "全仓依赖管理", "--verify", "CI 通过", "--verified", "--force-new", "--root", root, "--global-dir", globalDir,
    ]);
    const checkRes = runCraftCtx(["check", "--root", root, "--global-dir", globalDir]);
    assert.equal(checkRes.exitCode, 1);
    assert.match(checkRes.output, /conflicting_rule/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(globalDir, { recursive: true, force: true });
  }
});

test("craft-ctx full self-evolution loop: session feedback, stale revival dedup, extended update fields, and write-time conflict warnings", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "craft-ctx-loop-"));
  const globalDir = fs.mkdtempSync(path.join(os.tmpdir(), "craft-ctx-loop-global-"));
  try {
    const store = new CraftContextStore(root, { globalDir });

    // 1. Create an experience note with scenarioKey and targetPath
    const created = store.upsert({
      member: "experience",
      concept: "procedure",
      scopeTier: "team",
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
      "upsert", "--member", "experience", "--kind", "procedure", "--scope", "team",
      "--scope-tag", `repo/${path.basename(root).toLowerCase()}`, "--tags", "gradle,build",
      "--summary", "Gradle daemon OOM 需设置 Xmx4g 与 Metaspace",
      "--conclusion", "将 org.gradle.jvmargs 提升到 -Xmx4g -XX:MaxMetaspaceSize=1g",
      "--boundary", "本地大仓 Gradle 编译阶段", "--verify", "./gradlew test PASS",
      "--verified", "--root", root, "--global-dir", globalDir,
    ]);
    assert.equal(dupStale.exitCode, 1);
    assert.match(dupStale.output, new RegExp(`SIMILAR \\| ${id} \\[stale\\]`));

    // 5. UPDATE revives the stale note and updates scenarioKey / targetPath / subjectType / relations
    const revived = store.upsert({
      member: "experience",
      concept: "procedure",
      scopeTier: "team",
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
      "upsert", "--member", "knowledge", "--kind", "rule", "--scope", "team", "--scope-tag", "repo/k",
      "--tags", "deps", "--summary", "Use yarn", "--conclusion", "子仓库必须统一使用 yarn 安装依赖",
      "--boundary", "所有前端包", "--verify", "CI PASS", "--verified", "--force-new", "--root", root, "--global-dir", globalDir,
    ]);
    assert.equal(k1.exitCode, 0);
    const k2 = runCraftCtx([
      "upsert", "--member", "knowledge", "--kind", "rule", "--scope", "team", "--scope-tag", "repo/k",
      "--tags", "deps", "--summary", "Never use yarn", "--conclusion", "禁止在该仓库使用 yarn 避免锁文件冲突",
      "--boundary", "所有前端包", "--verify", "CI PASS", "--verified", "--force-new", "--root", root, "--global-dir", globalDir,
    ]);
    assert.equal(k2.exitCode, 0);
    assert.match(k2.output, /CONFLICT \| conflicting_rule/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(globalDir, { recursive: true, force: true });
  }
});
