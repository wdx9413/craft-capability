import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import '../craft-super-code/scripts/fixtures/isolated-state.mjs';
import { cleanupWorktreeSlot, pruneExpiredRuntime, readEnvProfile, resolveProjectAnchor, resetEnvProfile, writeEnvProfile } from "../shared/project-anchor.mjs";
import { detectMavenRetryAction, parsePomJavaVersion, prepareVerifyEnv } from "../craft-super-code/scripts/lib/env-learner.mjs";
import { runVerify } from "../craft-super-code/scripts/craft-verify.mjs";
import { runCoverageGate } from "../craft-super-code/scripts/craft-coverage.mjs";
import { runRollover } from "../craft-super-code/scripts/craft-handoff.mjs";
import { validateContent } from "../craft-super-code/scripts/handoff.mjs";
import { runWorktreeCli } from "../craft-super-code/scripts/craft-worktree.mjs";
import { searchHostKnowledge, searchSessionArchives, syncHostMemories } from "../craft-context/host-memory-sync.ts";
import { linkLocalBins } from "./link-local-bins.mjs";
import { runLegacyCleanup } from "./clean-legacy-craft-dirs.mjs";

function initGitRepo(dir) {
  fs.mkdirSync(dir, { recursive: true });
  execFileSync("git", ["init", "-q", "-b", "main"], { cwd: dir });
  fs.writeFileSync(path.join(dir, "README.md"), "# demo\n", "utf8");
  execFileSync("git", ["add", "README.md"], { cwd: dir });
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@local", "-c", "commit.gpgsign=false", "commit", "-qm", "init"], { cwd: dir });
}

/** Encode a real existing directory the way Claude Code names project folders. */
function encodeClaudeProjectDir(dir) {
  const abs = path.resolve(dir);
  const m = abs.match(/^([A-Za-z]):[\\/](.*)$/u);
  if (m) return `${m[1]}--${m[2].replace(/[\\/]/gu, "-")}`;
  return abs.replace(/[\\/]/gu, "-");
}

test("project-anchor enforces repository/workspace/ephemeral boundaries and zero-litter isolation", (t) => {
  // Use a non-tmp fake root inside user home cache? No, use a temp dir with custom homeDir/dataDir and override check via real repo inside workspace!
  const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), "craft-anchor-"));
  const dataDir = path.join(sandbox, "craft-data");
  t.after(() => fs.rmSync(sandbox, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));

  // Temp dirs always classify as ephemeral (never creating project dirs in ~/.craft_data/projects)
  const tmpAnchor = resolveProjectAnchor(sandbox, { dataDir });
  assert.equal(tmpAnchor.kind, "ephemeral");
  const longPath = resolveProjectAnchor(fs.realpathSync.native(sandbox), { dataDir });
  assert.equal(longPath.kind, 'ephemeral');
  assert.equal(longPath.worktreeTmpDir, tmpAnchor.worktreeTmpDir);
  assert.ok(tmpAnchor.projectDir.startsWith(path.join(fs.realpathSync(dataDir), "runtime", "ephemeral")));

  // Formal repo (this repo itself!) shares same slug across root and nested subfolder, with zero litter
  const capRoot = path.resolve(".");
  const aRoot = resolveProjectAnchor(capRoot, { dataDir });
  const aSub = resolveProjectAnchor(path.join(capRoot, "scripts"), { dataDir });
  assert.equal(aRoot.kind, "repository");
  assert.equal(aRoot.slug, aSub.slug);
  assert.equal(aRoot.wtHash, aSub.wtHash);
  assert.match(aRoot.slug, /^craft-capability-[a-f0-9]{8}$/);
  // Parent `my-craft` has multiple git repos -> valid Workspace parent!
  assert.ok(aRoot.parentWorkspaceSlug && aRoot.parentWorkspaceSlug.startsWith("my-craft-"));

  // Generic container directories (`project/`, `work/`) are rejected as workspaces
  const fakeParent = path.resolve(capRoot, "..");
  const wsAnchor = resolveProjectAnchor(fakeParent, { dataDir });
  assert.equal(wsAnchor.kind, "workspace");

  // Env profile read/write/reset + TTL cleanup
  writeEnvProfile(capRoot, { java: { version: "17", javaHome: "/tmp/jdk17" } }, { dataDir });
  assert.equal(readEnvProfile(capRoot, { dataDir }).env?.java?.version, "17");
  assert.equal(fs.existsSync(path.join(aRoot.projectDir, "project.json")), true);
  resetEnvProfile(capRoot, { dataDir });
  assert.equal(readEnvProfile(capRoot, { dataDir }).env, null);

  const staleDir = path.join(dataDir, "runtime", "ephemeral", "old-slot");
  fs.mkdirSync(staleDir, { recursive: true });
  fs.utimesSync(staleDir, 1, 1);
  assert.equal(pruneExpiredRuntime(dataDir), 1);
  assert.equal(fs.existsSync(staleDir), false);
});

test("env-learner auto-detects pom.xml JDK and self-heals Maven Aether filter into env.json", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "craft-env-"));
  const dataDir = path.join(root, ".data");
  const prevData = process.env.CRAFT_DATA_DIR;
  process.env.CRAFT_DATA_DIR = dataDir;
  t.after(() => {
    if (prevData === undefined) delete process.env.CRAFT_DATA_DIR;
    else process.env.CRAFT_DATA_DIR = prevData;
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });

  const repo = path.join(root, "svc");
  initGitRepo(repo);
  fs.writeFileSync(path.join(repo, "pom.xml"), "<project><properties><java.version>17</java.version></properties></project>", "utf8");
  assert.equal(parsePomJavaVersion(repo), "17");

  const retry = detectMavenRetryAction("mvn test -Dtest=FooTest", "Artifact filtered out by remoteRepositoryFilter", repo);
  assert.equal(retry?.kind, "aether_filter");
  assert.match(retry.command, /-Daether\.remoteRepositoryFilter\.prefixes=false/);

  let calls = 0;
  const res = runVerify(
    { root: repo, mode: "test", command: "mvn test -Dtest=FooTest", antiGaming: false, securityScan: false, reset: true },
    {
      resolveJavaHome: () => null,
      exec: (cmd) => {
        calls += 1;
        if (calls === 1) return { exitCode: 1, stdout: "", stderr: "filtered out by remoteRepositoryFilter", durationMs: 20, error: null };
        assert.match(cmd, /remoteRepositoryFilter\.prefixes=false/);
        return { exitCode: 0, stdout: "Tests run: 2, Failures: 0, Errors: 0", stderr: "", durationMs: 30, error: null };
      },
    },
  );
  assert.equal(res.exitCode, 0);
  assert.match(res.text, /env_learned\(aether_filter\)/);
  assert.equal(fs.existsSync(path.join(repo, ".craft")), false, "zero-litter: verify must not create .craft in repo");

  // Subsequent prepareVerifyEnv automatically injects learned Aether flags
  const prep = prepareVerifyEnv(repo, ["mvn test -Dtest=BarTest"], { dataDir, processEnv: {} });
  assert.match(prep.commands[0], /remoteRepositoryFilter\.prefixes=false/);
});

test("craft-coverage --coverage auto merges multi-module JaCoCo XML and warns on stale reports", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "craft-cov-auto-"));
  const dataDir = path.join(root, ".data");
  const prevData = process.env.CRAFT_DATA_DIR;
  process.env.CRAFT_DATA_DIR = dataDir;
  t.after(() => {
    if (prevData === undefined) delete process.env.CRAFT_DATA_DIR;
    else process.env.CRAFT_DATA_DIR = prevData;
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });

  const repo = path.join(root, "multi-mod");
  initGitRepo(repo);
  fs.mkdirSync(path.join(repo, "mod-a/src/main/java/demo"), { recursive: true });
  fs.mkdirSync(path.join(repo, "mod-b/src/main/java/demo"), { recursive: true });
  fs.writeFileSync(path.join(repo, "mod-a/src/main/java/demo/A.java"), "class A {\n  int a() { return 1; }\n}\n", "utf8");
  fs.writeFileSync(path.join(repo, "mod-b/src/main/java/demo/B.java"), "class B {\n  int b() { return 2; }\n}\n", "utf8");
  execFileSync("git", ["add", "."], { cwd: repo });
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@local", "-c", "commit.gpgsign=false", "commit", "-qm", "src"], { cwd: repo });
  fs.writeFileSync(path.join(repo, "mod-a/src/main/java/demo/A.java"), "class A {\n  int a() { return 10; }\n}\n", "utf8");
  fs.writeFileSync(path.join(repo, "mod-b/src/main/java/demo/B.java"), "class B {\n  int b() { return 20; }\n}\n", "utf8");

  const xmlA = '<report name="a"><package name="demo"><sourcefile name="A.java"><line nr="2" mi="0" ci="3" mb="0" cb="0"/></sourcefile></package></report>';
  const xmlB = '<report name="b"><package name="demo"><sourcefile name="B.java"><line nr="2" mi="0" ci="3" mb="0" cb="0"/></sourcefile></package></report>';
  const pathA = path.join(repo, "mod-a/target/site/jacoco/jacoco.xml");
  const pathB = path.join(repo, "mod-b/target/site/jacoco/jacoco.xml");
  fs.mkdirSync(path.dirname(pathA), { recursive: true });
  fs.mkdirSync(path.dirname(pathB), { recursive: true });
  fs.writeFileSync(pathA, xmlA, "utf8");
  fs.writeFileSync(pathB, xmlB, "utf8");
  const fresh = runCoverageGate({ root: repo, coverage: "auto", base: "HEAD", scope: "workspace" });
  assert.equal(fresh.exitCode, 0, fresh.text);
  // Make report B intentionally stale (older than modified source)
  fs.utimesSync(pathB, new Date(Date.now() - 60_000), new Date(Date.now() - 60_000));

  const res = runCoverageGate({ root: repo, coverage: "auto", base: "HEAD", scope: "workspace" });
  assert.equal(res.exitCode, 1);
  assert.match(res.text, /^UNVERIFIED/);
  assert.equal(res.report.mergedFiles.length, 2);
  assert.equal(res.report.lines.covered, 2);
  assert.equal(res.report.lines.total, 2);
  assert.ok(res.report.staleReports?.includes("mod-b/target/site/jacoco/jacoco.xml"));
  assert.match(res.text, /STALE_COVERAGE/);
  assert.equal(fs.existsSync(path.join(repo, ".craft")), false);
});

test("host-memory-sync separates Codex hot/cold layers, redacts PII, deduplicates same host, and supports --history", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "craft-host-sync-"));
  const dataDir = path.join(root, "data");
  const codexDir = path.join(root, "codex");
  const claudeDir = path.join(root, "claude");
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));

  fs.mkdirSync(path.join(codexDir, "rollout_summaries"), { recursive: true });
  const fakePhone = ["138", "1234", "5678"].join("");
  fs.writeFileSync(
    path.join(codexDir, "memory_summary.md"),
    `## User Profile\nPrefer concise Chinese docs. Contact ${fakePhone}.\n\n## General Tips\nUse incremental Maven tests with jacoco haltOnFailure false.\n`,
    "utf8",
  );
  fs.writeFileSync(
    path.join(codexDir, "rollout_summaries", "2026-12-23T10-00-00-abcd-helix_8747_fix.md"),
    "thread_id: t-1\nupdated_at: 2026-12-23T10:00:00Z\ncwd: /tmp/demo\nFixed Helix 8747 synthesis timeout.\n",
    "utf8",
  );
  // Only the project identity is read from the formal repository. All memory is synthetic.
  const claudeProj = path.resolve(import.meta.dirname, '..');
  const claudeMem = path.join(claudeDir, encodeClaudeProjectDir(claudeProj), "memory");
  fs.mkdirSync(claudeMem, { recursive: true });
  fs.writeFileSync(path.join(claudeMem, "deploy_rule.md"), "Always ask user before pushing to pre branch.\n", "utf8");

  const synced = syncHostMemories({ codexDir, claudeProjectsDir: claudeDir, dataDir });
  assert.equal(synced.updatedHot, 3);
  assert.equal(synced.updatedCold, 1);
  assert.equal(searchHostKnowledge('pre branch', { currentHost: 'codex', dataDir, cwd: claudeProj }).length, 1);
  assert.deepEqual(searchHostKnowledge('pre branch', { currentHost: 'codex', dataDir, cwd: root }), []);
  assert.deepEqual(searchHostKnowledge('pre branch', { currentHost: 'codex', dataDir }), []);
  // Second run skips unchanged files
  const second = syncHostMemories({ codexDir, claudeProjectsDir: claudeDir, dataDir });
  assert.equal(second.updatedHot, 0);
  assert.equal(second.updatedCold, 0);

  // Redaction check
  const prefFile = fs.readFileSync(path.join(dataDir, "global", "preferences.md"), "utf8");
  assert.equal(prefFile.includes(fakePhone), false);
  assert.match(prefFile, /REDACTED/);

  // Same-host dedupe: Codex skips codexHot; Antigravity sees both Codex & Claude hot items
  const inCodex = searchHostKnowledge("incremental Maven tests", { currentHost: "codex", dataDir });
  assert.equal(inCodex.length, 0);
  const inClaude = searchHostKnowledge("incremental Maven tests", { currentHost: "claude", dataDir });
  assert.equal(inClaude.length, 1);
  assert.equal(inClaude[0].sourceHost, "codex");

  // Cold archive is NOT in hot recall, only returned via searchSessionArchives
  assert.equal(searchHostKnowledge("Helix 8747", { currentHost: "antigravity", dataDir }).length, 0);
  assert.deepEqual(searchSessionArchives("Helix 8747", { dataDir }), []);
  assert.deepEqual(searchSessionArchives("Helix 8747", { dataDir, cwd: claudeProj }), []);
  const cold = searchSessionArchives("Helix 8747", { dataDir, allProjects: true });
  assert.equal(cold.length, 1);
  assert.equal(cold[0].threadId, "t-1");
});

test("craft-worktree resolve --apply executes one-shot and protects untouched repos in Workspace; link-local-bins writes wrappers", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "craft-wt-apply-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));

  const ws = path.join(root, "eval-ws");
  const repoA = path.join(ws, "svc-a");
  const repoB = path.join(ws, "svc-b");
  initGitRepo(repoA);
  initGitRepo(repoB);
  // Create a near-name diverged branch in svc-a (mirrors real feat/standard-sync-pre vs feat/csc-standard-sync-pre)
  execFileSync("git", ["checkout", "-qb", "feat/csc-sync-pre"], { cwd: repoA });
  fs.writeFileSync(path.join(repoA, "x.txt"), "1\n", "utf8");
  execFileSync("git", ["add", "x.txt"], { cwd: repoA });
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@local", "-c", "commit.gpgsign=false", "commit", "-qm", "diverge"], { cwd: repoA });
  execFileSync("git", ["checkout", "-q", "main"], { cwd: repoA });
  // Make svc-a dirty; keep svc-b clean
  fs.writeFileSync(path.join(repoA, "README.md"), "# dirty\n", "utf8");

  const wsRes = runWorktreeCli(["resolve", "--root", ws, "--group", "sync-pre", "--isolation", "branch", "--apply", "--json"]);
  assert.equal(wsRes.exitCode, 0);
  const parsed = JSON.parse(wsRes.output);
  assert.equal(parsed.multiRepo, true);
  assert.equal(parsed.repos.length, 1);
  assert.equal(parsed.repos[0].name, "svc-a");
  assert.equal(parsed.repos[0].applied, true);
  assert.ok(parsed.repos[0].divergenceWarnings?.some((w) => w.branch === "feat/csc-sync-pre"));
  assert.deepEqual(parsed.skippedRepos, ["svc-b"]);
  assert.equal(execFileSync("git", ["branch", "--show-current"], { cwd: repoB, encoding: "utf8" }).trim(), "main");

  // link-local-bins dry-run & isolated binDir
  const fakeSrc = path.join(root, "dist-plugins");
  const fakeBin = path.join(root, "local-bin");
  fs.mkdirSync(path.join(fakeSrc, "craft-super-code", "bin"), { recursive: true });
  fs.writeFileSync(path.join(fakeSrc, "craft-super-code", "bin", "craft-verify.mjs"), "#!/usr/bin/env node\n", "utf8");
  const linked = linkLocalBins({ sourceDir: fakeSrc, binDir: fakeBin });
  assert.equal(linked.linked.length, 1);
  assert.equal(fs.existsSync(path.join(fakeBin, "craft-verify")), true);

  // clean-legacy-craft-dirs removes generated .craft/{cache,tmp} & repo .craft_data, preserves user .craft/config.yaml
  const cleanRoot = path.join(root, "clean-ws");
  fs.mkdirSync(path.join(cleanRoot, "repo-a", ".craft", "cache"), { recursive: true });
  fs.writeFileSync(path.join(cleanRoot, "repo-a", ".craft", "cache", "codebase.sqlite"), "x", "utf8");
  fs.writeFileSync(path.join(cleanRoot, "repo-a", ".craft", "config.yaml"), "verify:\n  test: echo ok\n", "utf8");
  fs.mkdirSync(path.join(cleanRoot, "repo-b", ".craft", "tmp"), { recursive: true });
  fs.mkdirSync(path.join(cleanRoot, "repo-b", ".craft_data", "codebase"), { recursive: true });
  const dry = runLegacyCleanup({ roots: [cleanRoot], apply: false });
  assert.equal(dry.preservedConfigs.length, 1);
  assert.equal(dry.targets.length, 3);
  const applied = runLegacyCleanup({ roots: [cleanRoot], apply: true });
  assert.equal(applied.removedCount, 3);
  assert.equal(fs.existsSync(path.join(cleanRoot, "repo-a", ".craft", "config.yaml")), true);
  assert.equal(fs.existsSync(path.join(cleanRoot, "repo-a", ".craft", "cache")), false);
  assert.equal(fs.existsSync(path.join(cleanRoot, "repo-b", ".craft")), false);
  assert.equal(fs.existsSync(path.join(cleanRoot, "repo-b", ".craft_data")), false);
});

test("tri-host hook contract smoke: Codex/Claude/Antigravity schemas, same-host dedupe, zero SQLite warnings, zero repo litter", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "craft-trihost-"));
  const dataDir = path.join(root, "craft-data");
  const repo = path.join(root, "demo-repo");
  const codexDir = path.join(root, "codex-mem");
  const claudeDir = path.join(root, "claude-mem");
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));

  initGitRepo(repo);
  fs.mkdirSync(path.join(codexDir, "rollout_summaries"), { recursive: true });
  fs.writeFileSync(path.join(codexDir, "memory_summary.md"), "## General Tips\nPrefer incremental maven testing for faster feedback.\n", "utf8");
  // Only the project identity is read from the formal repository. All memory is synthetic.
  const claudeProj = path.resolve(import.meta.dirname, '..');
  const claudeMemDir = path.join(claudeDir, encodeClaudeProjectDir(claudeProj), "memory");
  fs.mkdirSync(claudeMemDir, { recursive: true });
  fs.writeFileSync(path.join(claudeMemDir, "tip.md"), "Always confirm before pushing to shared pre branch.\n", "utf8");
  syncHostMemories({ codexDir, claudeProjectsDir: claudeDir, dataDir });

  // Build fresh dist/plugins bundles if missing
  const pluginsRoot = path.resolve("dist/plugins");
  if (!fs.existsSync(path.join(pluginsRoot, "craft-context/bin/craft-ctx-hook.mjs"))) {
    execFileSync(process.execPath, [path.resolve("scripts/build-cli-plugins.mjs")], { encoding: "utf8" });
  }
  const env = { ...process.env, CRAFT_DATA_DIR: dataDir, CRAFT_DATASEC_DIR: path.join(root, 'datasec'),
    CRAFT_CTX_AUTO_LEARN: 'off', CRAFT_TRACE: 'off', CODEX_THREAD_ID: '' };
  const runHook = (relBin, args, payload) => {
    const r = spawnSync(process.execPath, [path.join(pluginsRoot, relBin), ...args], {
      cwd: repo,
      env,
      input: JSON.stringify(payload),
      encoding: "utf8",
    });
    assert.equal(r.status, 0, `${relBin} failed: ${r.stderr}`);
    assert.equal(/ExperimentalWarning:\s*SQLite/u.test(r.stderr), false, `${relBin} leaked SQLite warning: ${r.stderr}`);
    return JSON.parse(r.stdout.trim() || "{}");
  };

  // 1. craft-datasec PreToolUse on Codex rewrites input in place using the paired response in ADR-0005
  const fakePhone = ["139", "0000", "1111"].join("");
  const dsCodex = runHook("craft-datasec/bin/hook.mjs", ["codex", "PreToolUse"], {
    session_id: "s-codex",
    tool_name: "exec_command",
    tool_input: { cmd: `echo ${fakePhone}` },
  });
  assert.equal(dsCodex.hookSpecificOutput?.permissionDecision, "allow");
  assert.ok(!JSON.stringify(dsCodex).includes(fakePhone));
  const unchanged = runHook("craft-datasec/bin/hook.mjs", ["codex", "PreToolUse"], {
    session_id: "s-codex", tool_name: "exec_command", tool_input: { cmd: "echo plain" },
  });
  assert.equal(unchanged.hookSpecificOutput?.permissionDecision, undefined);
  assert.equal(unchanged.hookSpecificOutput?.updatedInput, undefined);
  assert.ok(dsCodex.hookSpecificOutput?.updatedInput);

  // 2. craft-slim PreToolUse on Codex pairs a real command rewrite with the same response
  const slimCodex = runHook("craft-slim/bin/craft-slim-hook.mjs", ["--host", "codex"], {
    cwd: repo,
    hook_event_name: "PreToolUse",
    tool_name: "exec_command",
    tool_input: { cmd: "git diff HEAD" },
  });
  assert.equal(slimCodex.hookSpecificOutput?.permissionDecision, "allow");
  assert.notEqual(slimCodex.hookSpecificOutput?.updatedInput?.cmd, "git diff HEAD");
  assert.ok(slimCodex.hookSpecificOutput?.updatedInput);

  // 3. craft-context hook respects explicit codex/claude/antigravity hostHint & deduplicates same-host memory
  const unrelated = runHook('craft-context/bin/craft-ctx-hook.mjs', ['codex'], {
    cwd: repo, session_id: 'foreign', hook_event_name: 'UserPromptSubmit', prompt: 'shared pre branch',
  });
  assert.deepEqual(unrelated, {});
  const ctxCodex = runHook("craft-context/bin/craft-ctx-hook.mjs", ["codex"], {
    cwd: claudeProj,
    session_id: "c1",
    hook_event_name: "UserPromptSubmit",
    prompt: "incremental maven testing and shared pre branch",
  });
  assert.match(ctxCodex.hookSpecificOutput?.additionalContext || "", /shared pre branch/);
  assert.doesNotMatch(ctxCodex.hookSpecificOutput?.additionalContext || "", /incremental maven testing/);

  const ctxClaude = runHook("craft-context/bin/craft-ctx-hook.mjs", ["claude"], {
    cwd: claudeProj,
    session_id: "c2",
    hook_event_name: "UserPromptSubmit",
    prompt: "incremental maven testing and shared pre branch",
  });
  assert.match(ctxClaude.hookSpecificOutput?.additionalContext || "", /incremental maven testing/);
  assert.doesNotMatch(ctxClaude.hookSpecificOutput?.additionalContext || "", /shared pre branch/);

  const ctxAgy = runHook("craft-context/bin/craft-ctx-hook.mjs", ["antigravity"], {
    cwd: claudeProj,
    conversationId: "a1",
    hookEventName: "PreInvocation",
    invocationNum: 0,
    lastUserInput: "incremental maven testing and shared pre branch",
  });
  const agyMsg = ctxAgy.injectSteps?.[0]?.systemMessage?.systemMessage || "";
  assert.match(agyMsg, /incremental maven testing/);
  assert.match(agyMsg, /shared pre branch/);

  // 4. craft-super-code hooks emit zero SQLite warnings & leave zero .craft/.tmp litter in repo
  runHook("craft-super-code/bin/session-start.mjs", ["codex"], { cwd: repo, session_id: "s1" });
  runHook("craft-super-code/bin/context-monitor.mjs", [], { cwd: repo, session_id: "s1", hook_event_name: "UserPromptSubmit", prompt: "hi" });
  runHook("craft-super-code/bin/stop-gate.mjs", ["--host", "codex"], { cwd: repo, session_id: "s1" });
  assert.equal(fs.existsSync(path.join(repo, ".craft")), false, "zero-litter: no .craft in repo");
  assert.equal(fs.existsSync(path.join(repo, ".tmp")), false, "zero-litter: no .tmp in repo");

  // 5. craft-handoff rich Markdown mode preserves technical terms/URLs, redacts real PII in place, and writes zero .tmp in repo
  const mdBody = [
    "## 已完成与实证",
    `- 修复了 \`token_utils.py\` 并发计算超时（参考 https://dforge-pre.example/case/14491，联系 ${fakePhone}）。`,
    "## 踩坑与已排除死胡同",
    "- 排查过增大等待超时无效，根因是先设日志级别再挂监听器。",
    "## 下一步",
    "- 运行 craft-verify 复测并提交评审。",
  ].join("\n");
  const ro = await runRollover(
    { root: repo, host: "codex", fromSession: "s-rich", focus: "完成增量覆盖率与评审", skills: ["craft-verify", "craft-code-review"], markdown: mdBody },
    { env },
  );
  assert.equal(ro.exitCode, 0);
  const savedMd = fs.readFileSync(ro.handoffPath, "utf8");
  assert.equal(validateContent(savedMd).ok, true);
  assert.match(savedMd, /生成时间/);
  assert.match(savedMd, /下轮聚焦.*完成增量覆盖率与评审/);
  assert.match(savedMd, /建议技能.*craft-verify.*craft-code-review/);
  assert.match(savedMd, /token_utils\.py/);
  assert.match(savedMd, /https:\/\/dforge-pre\.example\/case\/14491/);
  assert.equal(savedMd.includes(fakePhone), false);
  assert.match(savedMd, /REDACTED/);
  assert.doesNotMatch(ro.prompt, /--accept /);
  assert.equal(fs.existsSync(path.join(repo, ".tmp")), false);
});
