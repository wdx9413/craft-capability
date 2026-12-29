import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  detectCoverageFormat,
  evaluateDiffCoverage,
  main as coverageMain,
  parseChangedLines,
  parseCobertura,
  parseCoverageArgs,
  parseCoveragePyJson,
  parseJacoco,
  parseLcov,
  runCoverageGate,
} from "./craft-coverage.mjs";
import { resolveRuntimeTmpDir } from "./lib/runtime-paths.mjs";
import { decideWriteGuard, processRawWriteGuard, runWriteGuardCli } from "../hooks/write-guard.mjs";
import { decideStopGate, processRawStopGate, runStopGateCli } from '../hooks/stop-gate.mjs';
import { handleContextMonitor, processRawContextMonitor, runContextMonitorCli } from "../hooks/context-monitor.mjs";
import { buildResumeCommands, buildRolloverPrompt, collectMultiRepoSummary, main as handoffCliMain, parseRolloverArgs, runRollover } from "./craft-handoff.mjs";
import { computeTargetFingerprint, computeWorkspaceDiffFingerprint } from "./lib/diff-fingerprint.mjs";
import { startLoop } from "./craft-loop.mjs";

import './fixtures/isolated-state.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));

test("craft-coverage evaluates changed lines AND branches across LCOV, Cobertura, and JaCoCo", () => {
  const lcov = [
    "TN:",
    "SF:src/a.ts",
    "DA:1,2",
    "DA:2,0",
    "DA:99,1",
    "BRDA:1,0,0,1",
    "BRDA:1,0,1,0",
    "BRDA:2,1,0,-",
    "BRDA:99,9,0,1",
    "end_of_record",
  ].join("\n");
  assert.equal(detectCoverageFormat(lcov), "lcov");
  const lcovMap = parseLcov(lcov);
  const diff = [
    "+++ /dev/null",
    "@@ -1,2 +0,0 @@",
    "+++ b/src/a.ts",
    "@@ -1 +1,2 @@",
    "+++ b/src/untracked-no-cov.ts",
    "@@ -0,0 +1 @@",
  ].join("\n");
  const changed = parseChangedLines(diff);
  const evalFail = evaluateDiffCoverage(lcovMap, changed);
  assert.equal(evalFail.ok, false);
  assert.equal(evalFail.lines.covered, 1);
  assert.equal(evalFail.lines.total, 2);
  assert.equal(evalFail.branches.covered, 1);
  assert.equal(evalFail.branches.total, 3);

  // Cobertura XML
  const cob = `<coverage><packages><package><classes><class filename="pkg/mod.py"><lines><line number="10" hits="1" condition-coverage="50% (1/2)"/><line number="11" hits="1"/><line bad="1"/></lines></class></classes></package></packages></coverage>`;
  assert.equal(detectCoverageFormat(cob), "cobertura");
  const cobMap = parseCobertura(cob);
  const cobRes = evaluateDiffCoverage(cobMap, new Map([["pkg/mod.py", new Set([10, 11])]]));
  assert.equal(cobRes.lines.rate, 100);
  assert.equal(cobRes.branches.rate, 50);

  // JaCoCo XML (with and without package name)
  const jac = `<report><package name="com/demo"><sourcefile name="App.java"><line nr="5" mi="0" ci="4" mb="0" cb="2"/></sourcefile></package><package name=""><sourcefile name="Root.java"><line nr="1" mi="1" ci="0" mb="1" cb="0"/></sourcefile></package></report>`;
  assert.equal(detectCoverageFormat(jac), "jacoco");
  const jacMap = parseJacoco(jac);
  const jacRes = evaluateDiffCoverage(jacMap, new Map([["src/main/java/com/demo/App.java", new Set([5])]]));
  assert.equal(jacRes.ok, true);
  assert.equal(jacRes.branches.covered, 2);
  const jacMiss = evaluateDiffCoverage(jacMap, new Map([["Root.java", new Set([1])]]));
  assert.equal(jacMiss.ok, false);
  assert.equal(detectCoverageFormat('{"files":{}}'), "coveragepy-json");
  assert.equal(detectCoverageFormat("{bad json"), "unknown");
  assert.equal(detectCoverageFormat('{"other":1}'), "unknown");
  assert.equal(detectCoverageFormat("plain text"), "unknown");

  // Python coverage.py JSON format (lines + branches)
  const pyJson = JSON.stringify({
    files: {
      "service/copy.py": {
        executed_lines: [1, 2],
        missing_lines: [3],
        executed_branches: [[2, 4]],
        missing_branches: [[2, 5]],
      },
      "service/empty.py": {},
    },
  });
  const pyMap = parseCoveragePyJson(pyJson);
  assert.equal(pyMap.get("service/copy.py").lines.get(1), 1);
  assert.equal(pyMap.get("service/copy.py").lines.get(3), 0);
  assert.equal(pyMap.get("service/copy.py").branches.length, 2);
  assert.equal(parseCoveragePyJson("{}").size, 0);

  // Empty changed lines defaults to 100%
  assert.equal(evaluateDiffCoverage(lcovMap, new Map()).ok, true);

  // CLI & repo integration (git diff + --include-untracked + --diff + error paths)
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "craft-cov-"));
  try {
    execFileSync("git", ["init", "-q"], { cwd: root });
    execFileSync("git", ["config", "user.name", "Test"], { cwd: root });
    execFileSync("git", ["config", "user.email", "test-local"], { cwd: root });
    fs.writeFileSync(path.join(root, "a.js"), "export const a = 1;\n", "utf8");
    execFileSync("git", ["add", "."], { cwd: root });
    execFileSync("git", ["commit", "-qm", "init"], { cwd: root });
    fs.writeFileSync(path.join(root, "a.js"), "export const a = 2;\n", "utf8");
    fs.writeFileSync(path.join(root, "new.js"), "export const b = 1;\n", "utf8");

    const lcovFile = path.join(root, "cov.lcov");
    fs.writeFileSync(lcovFile, "SF:a.js\nDA:1,1\nBRDA:1,0,0,1\nend_of_record\nSF:new.js\nDA:1,1\nBRF:0\nend_of_record\n", "utf8");
    const passRes = runCoverageGate({ coverage: lcovFile, root, base: "HEAD", diff: null, includeUntracked: true, lineThreshold: 100, branchThreshold: 100 });
    assert.equal(passRes.exitCode, 0);
    assert.equal(JSON.parse(fs.readFileSync(path.join(resolveRuntimeTmpDir(root), "coverage-last.json"), "utf8")).ok, true);

    // Cobertura & JaCoCo via runCoverageGate + --diff
    const diffFile = path.join(root, "d.patch");
    fs.writeFileSync(diffFile, '+++ b/pkg/mod.py\n@@ -11 +11 @@\n', 'utf8');
    fs.writeFileSync(path.join(root, 'absent.patch'), diff, 'utf8');
    assert.equal(runCoverageGate({ root, coverage: lcovFile, diff: 'absent.patch' }).report.status, 'unverified');
    const cobFile = path.join(root, "cob.xml");
    fs.writeFileSync(cobFile, cob, "utf8");
    assert.equal(runCoverageGate({ coverage: cobFile, root, base: "HEAD", diff: diffFile, includeUntracked: false, lineThreshold: 100, branchThreshold: 100 }).exitCode, 0);
    const pyFile = path.join(root, "ds.json");
    fs.writeFileSync(pyFile, pyJson, "utf8");
    const pyDiffFile = path.join(root, "py.patch");
    fs.writeFileSync(pyDiffFile, "+++ b/service/copy.py\n@@ -1,0 +1,2 @@\n", "utf8");
    const pyGate = runCoverageGate({ coverage: pyFile, root, base: "HEAD", diff: pyDiffFile, includeUntracked: false, lineThreshold: 100, branchThreshold: 100 });
    assert.equal(pyGate.exitCode, 1);
    assert.equal(pyGate.report.format, "coveragepy-json");
    assert.equal(pyGate.report.lines.rate, 100);
    assert.equal(pyGate.report.branches.rate, 50);
    fs.writeFileSync(diffFile, '+++ b/com/demo/App.java\n@@ -5 +5 @@\n', 'utf8');
    const jacFile = path.join(root, "jac.xml");
    fs.writeFileSync(jacFile, jac, "utf8");
    assert.equal(runCoverageGate({ coverage: jacFile, root, base: "HEAD", diff: diffFile, includeUntracked: false, lineThreshold: 100, branchThreshold: 100 }).exitCode, 0);

    const badFmt = path.join(root, "bad.txt");
    fs.writeFileSync(badFmt, "hello", "utf8");
    assert.equal(runCoverageGate({ coverage: badFmt, root, base: "HEAD", diff: null, includeUntracked: false, lineThreshold: 100, branchThreshold: 100 }).exitCode, 2);
    assert.equal(runCoverageGate({ coverage: "missing.lcov", root, base: "HEAD", diff: null, includeUntracked: false, lineThreshold: 100, branchThreshold: 100 }).exitCode, 2);

    // Fail path prints uncovered lines and branches
    fs.writeFileSync(diffFile, '+++ b/src/a.ts\n@@ -1 +1,2 @@\n', 'utf8');
    fs.writeFileSync(lcovFile, lcov, "utf8");
    const failRun = runCoverageGate({ coverage: lcovFile, root, base: "HEAD", diff: diffFile, includeUntracked: false, lineThreshold: 100, branchThreshold: 100 });
    assert.equal(failRun.exitCode, 1);
    assert.match(failRun.text, /UNCOVERED_LINE/);
    assert.match(failRun.text, /UNCOVERED_BRANCH/);

    // CLI args & main
    assert.equal(coverageMain(["--help"]), 0);
    assert.equal(coverageMain(["--bogus"]), 2);
    assert.equal(coverageMain([]), 2);
    assert.throws(() => parseCoverageArgs(["--coverage", "x", "--line-threshold", "101"]), /line-threshold/);
    assert.throws(() => parseCoverageArgs(["--coverage", "x", "--branch-threshold", "-1"]), /branch-threshold/);
    assert.equal(coverageMain(["--coverage", lcovFile, "--root", root, "--base", "HEAD", "--diff", diffFile, "--line-threshold", "50", "--branch-threshold", "30", "--json"]), 0);
    assert.equal(coverageMain(["--coverage", lcovFile, "--root", root, "--include-untracked"]), 1);
    assert.match(execFileSync(process.execPath, [path.join(here, "craft-coverage.mjs"), "--help"], { encoding: "utf8" }), /Usage:/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 });
  }
});

test("write-guard blocks generated/lock files and unapproved WAIT_PLAN edits across hosts", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "craft-wg-"));
  try {
    // Non-PreToolUse, empty payload, missing tool name, non-write tool, missing path, SC_WRITE_GUARD=off all allow
    assert.deepEqual(decideWriteGuard({}), { continue: true });
    assert.deepEqual(decideWriteGuard({ hookEventName: "PreToolUse" }, { host: "antigravity" }), {});
    assert.deepEqual(decideWriteGuard({ hookEventName: "Stop" }, { host: "antigravity" }), {});
    assert.deepEqual(decideWriteGuard({ hookEventName: "PreToolUse", toolCall: { name: "read_file", args: { Path: "pnpm-lock.yaml" } } }, { host: "antigravity" }), {});
    assert.deepEqual(decideWriteGuard({ hookEventName: "PreToolUse", toolCall: { name: "write_file", args: {} } }, { host: "antigravity" }), {});
    assert.deepEqual(decideWriteGuard({ hookEventName: "PreToolUse", toolCall: { name: "write_file", args: null } }, { host: "antigravity" }), {});
    assert.deepEqual(decideWriteGuard({ hookEventName: "PreToolUse", toolCall: { name: "write_file", args: { Path: "pnpm-lock.yaml" } } }, { host: "antigravity", env: { SC_WRITE_GUARD: "off" } }), {});
    // Exercise cwd fallback without inheriting a developer's live worktree lease.
    const previous = process.cwd();
    process.chdir(root);
    try {
      const toolCall = { name: 'write_file', args: { Path: 'src/ok.ts' } };
      assert.deepEqual(decideWriteGuard({ hookEventName: 'PreToolUse', toolCall }, { host: 'antigravity' }), {});
    } finally {
      process.chdir(previous);
    }

    // Blocks lockfile & dist/ on Antigravity and Claude
    const lockDeny = decideWriteGuard({ hookEventName: "PreToolUse", workspacePaths: [root], toolCall: { name: "write_file", args: { Path: path.join(root, "pnpm-lock.yaml") } } }, { host: "antigravity" });
    assert.equal(lockDeny.decision, "deny");
    const claudeDeny = decideWriteGuard({ hook_event_name: "PreToolUse", cwd: root, tool_name: "Edit", tool_input: { file_path: "dist/out.js" } });
    assert.equal(claudeDeny.hookSpecificOutput?.permissionDecision, "deny");
    // Codex apply_patch target extraction (input, patch, missing header) + bash-guard Codex exec_command cmd field
    const patchDeny = decideWriteGuard({ hook_event_name: "PreToolUse", cwd: root, tool_name: "apply_patch", tool_input: { input: "*** Begin Patch\n*** Update File: dist/app.js\n@@\n*** End Patch" } });
    assert.equal(patchDeny.hookSpecificOutput?.permissionDecision, "deny");
    const patchAlt = decideWriteGuard({ hook_event_name: "PreToolUse", cwd: root, tool_name: "apply_patch", tool_input: { patch: "*** Add File: src/ok.ts\n+1" } });
    assert.equal(patchAlt.continue, true);
    const patchEmpty = decideWriteGuard({ hook_event_name: "PreToolUse", cwd: root, tool_name: "apply_patch", tool_input: { patch: "no header" } });
    assert.equal(patchEmpty.continue, true);
    const codexBashDeny = spawnSync(process.execPath, [path.join(here, "../hooks/bash-guard.mjs"), "--host", "codex"], {
      input: JSON.stringify({ hook_event_name: "PreToolUse", cwd: root, tool_name: "exec_command", tool_input: { cmd: "rm -rf /" } }),
      encoding: "utf8",
    });
    assert.equal(JSON.parse(codexBashDeny.stdout).hookSpecificOutput?.permissionDecision, "deny");
    const codexBashEmpty = spawnSync(process.execPath, [path.join(here, "../hooks/bash-guard.mjs"), "--host", "codex"], {
      input: JSON.stringify({ hook_event_name: "PreToolUse", cwd: root, tool_name: "exec_command", tool_input: {} }),
      encoding: "utf8",
    });
    assert.equal(JSON.parse(codexBashEmpty.stdout).continue, true);
    const agBashDeny = spawnSync(process.execPath, [path.join(here, "../hooks/bash-guard.mjs"), "--host", "antigravity"], {
      input: JSON.stringify({ hookEventName: "PreToolUse", cwd: root, toolCall: { name: "run_command", args: { CommandLine: "rm -rf /" } } }),
      encoding: "utf8",
    });
    assert.equal(JSON.parse(agBashDeny.stdout).decision, "deny");
    // SC_ALLOW_GENERATED=1 allows generated file
    assert.deepEqual(decideWriteGuard({ hookEventName: "PreToolUse", cwd: root, toolCall: { name: "edit_file", args: { Path: "dist/out.js" } } }, { host: "antigravity", env: { SC_ALLOW_GENERATED: "1" } }), {});

    // Unapproved WAIT_PLAN gate blocks source edits, allows .craft/ metadata; corrupt gate fails open
    fs.mkdirSync(path.join(root, ".craft", "tmp"), { recursive: true });
    fs.writeFileSync(path.join(root, ".craft", "tmp", "task-gate.json"), "{bad", "utf8");
    assert.deepEqual(decideWriteGuard({ hookEventName: "PreToolUse", cwd: root, toolCall: { name: "edit_file", args: { Path: "src/app.ts" } } }, { host: "antigravity" }), {});

    fs.writeFileSync(path.join(root, '.craft', 'tmp', 'task-gate.json'), JSON.stringify({ gate: 'plan', approved: false }), 'utf8');
    const planDeny = decideWriteGuard({ hookEventName: "PreToolUse", cwd: root, toolCall: { name: "edit_file", args: { Path: "src/app.ts" } } }, { host: "antigravity" });
    assert.equal(planDeny.decision, "deny");
    assert.match(planDeny.reason, /WAIT_PLAN/);
    // Metadata under .craft/ is allowed even during WAIT_PLAN
    assert.deepEqual(decideWriteGuard({ hookEventName: "PreToolUse", cwd: root, toolCall: { name: "write_file", args: { Path: ".craft/tmp/note.txt" } } }, { host: "antigravity" }), {});

    // Approved plan allows source edits
    fs.writeFileSync(path.join(root, '.craft', 'tmp', 'task-gate.json'), JSON.stringify({ gate: 'plan', approved: true }), 'utf8');
    assert.deepEqual(decideWriteGuard({ hookEventName: "PreToolUse", cwd: root, toolCall: { name: "edit_file", args: { Path: "src/app.ts" } } }, { host: "antigravity" }), {});

    // Raw + CLI helpers
    assert.deepEqual(processRawWriteGuard("", { host: "antigravity" }), {});
    assert.deepEqual(processRawWriteGuard("{bad", { host: "antigravity" }), {});
    assert.deepEqual(processRawWriteGuard("{bad", {}), { continue: true });
    let out1 = "";
    await runWriteGuardCli({ stdin: { isTTY: true }, stdout: { write: (s) => { out1 += s; } }, host: "antigravity" });
    assert.equal(out1, "{}\n");
    let out2 = "";
    await runWriteGuardCli({ stdin: { isTTY: true }, stdout: { write: (s) => { out2 += s; } } });
    assert.equal(out2, "{\"continue\":true}\n");
    let out3 = "";
    await runWriteGuardCli({ stdin: Readable.from([JSON.stringify({ hookEventName: "PreToolUse", cwd: root, toolCall: { name: "edit_file", args: { Path: "src/app.ts" } } })]), stdout: { write: (s) => { out3 += s; } }, host: "antigravity" });
    assert.equal(out3, "{}\n");
    const subOut = execFileSync(process.execPath, [path.join(here, "../hooks/write-guard.mjs"), "--host", "antigravity"], { input: JSON.stringify({ hookEventName: "PreToolUse", cwd: root, toolCall: { name: "write_file", args: { Path: "pnpm-lock.yaml" } } }), encoding: "utf8" });
    assert.equal(JSON.parse(subOut).decision, "deny");
    const subDefault = execFileSync(process.execPath, [path.join(here, "../hooks/write-guard.mjs")], { input: JSON.stringify({}), encoding: "utf8" });
    assert.equal(JSON.parse(subDefault).continue, true);
  } finally {
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 });
  }
});

test('stop-gate allows high context and enforces loop/quality, loop tick, verify/coverage rework, and anti-infinite-loop caps', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "craft-sg-"));
  try {
    // Off / non-NO_TOOL_CALL allow
    assert.deepEqual(decideStopGate({}, { host: "antigravity", env: { SC_STOP_GATE: "off" } }), {});
    assert.deepEqual(decideStopGate({ hookEventName: "Stop", terminationReason: "USER_CANCELED" }, { host: "antigravity" }), {});

    for (const context_usage_pct of [70, 75, 85, 95, 100]) {
      assert.deepEqual(decideStopGate({ cwd: root, context_usage_pct }, { host: 'antigravity' }), {});
      assert.deepEqual(decideStopGate({ cwd: root, context_usage_pct }), { continue: true });
    }

    // 2) Active loop continues on Stop
    startLoop(root, { prompt: "Iterate tests", max: 2 });
    const l1 = decideStopGate({ cwd: root, context_usage_pct: 95 });
    assert.equal(l1.decision, "block");
    assert.match(l1.reason, /有界循环迭代 1\/2/);
    // Next tick exhausts loop -> passes through
    assert.equal(decideStopGate({ cwd: root }).continue, true);

    // Non-git task has no verifiable Git snapshot
    const tmpDir = resolveRuntimeTmpDir(root);
    fs.mkdirSync(tmpDir, { recursive: true });
    fs.writeFileSync(path.join(tmpDir, "task-gate.json"), JSON.stringify({ gate: "plan", approved: true }), "utf8");
    assert.deepEqual(decideStopGate({ hookEventName: "Stop", terminationReason: "NO_TOOL_CALL", cwd: root }, { host: "antigravity" }).reason.includes("target_unknown"), true);

    // 3) Approved dev task with source edits: missing verify -> fail verify -> breaker(3) allows -> coverage fail -> all pass
    execFileSync("git", ["init", "-q"], { cwd: root });
    execFileSync("git", ["config", "user.name", "Test"], { cwd: root });
    execFileSync("git", ["config", "user.email", "test-local"], { cwd: root });
    fs.writeFileSync(path.join(root, "app.ts"), "export const x = 1;\n", "utf8");
    execFileSync("git", ["add", "app.ts"], { cwd: root });
    execFileSync("git", ["commit", "-qm", "init"], { cwd: root });
    fs.writeFileSync(path.join(root, "app.ts"), "export const x = 2;\n", "utf8");

    const noVerify = decideStopGate({ hookEventName: "Stop", terminationReason: "NO_TOOL_CALL", cwd: root }, { host: "antigravity" });
    assert.equal(noVerify.decision, "continue");
    assert.match(noVerify.reason, /尚未执行 craft-verify/);

    fs.writeFileSync(path.join(tmpDir, "verify-last.json"), JSON.stringify({ ok: false, exitCode: 1 }), "utf8");
    const failVerify = decideStopGate({ hookEventName: "Stop", terminationReason: "NO_TOOL_CALL", cwd: root }, { host: "antigravity", env: { SC_MAX_REWORK_ROUNDS: "5" } });
    assert.equal(failVerify.decision, "continue");
    assert.match(failVerify.reason, /最近一次验证失败/);

    // 3-strike breaker allows stop to hand off to human
    fs.writeFileSync(path.join(tmpDir, "verify-last.json"), JSON.stringify({ ok: false, exitCode: 3 }), "utf8");
    assert.deepEqual(decideStopGate({ hookEventName: "Stop", terminationReason: "NO_TOOL_CALL", cwd: root }, { host: "antigravity" }), {});

    // Verify pass + coverage fail -> blocks for rework, capped at 1
    fs.writeFileSync(path.join(tmpDir, "verify-last.json"), JSON.stringify({ ok: true, exitCode: 0, diffHash: computeWorkspaceDiffFingerprint(root) }), "utf8");
    fs.writeFileSync(path.join(tmpDir, "coverage-last.json"), JSON.stringify({ ok: false, lines: { rate: 80 }, branches: { rate: 50 } }), "utf8");
    const failCov = decideStopGate({ hookEventName: "Stop", terminationReason: "NO_TOOL_CALL", cwd: root }, { host: "antigravity", env: { SC_MAX_REWORK_ROUNDS: "1" } });
    assert.equal(failCov.decision, "continue");
    assert.match(failCov.reason, /增量覆盖率量具未达标/);
    // Second consecutive hit exceeds cap=1 -> allows stop (with auto-review disabled to isolate coverage cap)
    assert.deepEqual(decideStopGate({ hookEventName: "Stop", terminationReason: "NO_TOOL_CALL", cwd: root }, { host: "antigravity", env: { SC_MAX_REWORK_ROUNDS: "1", SC_AUTO_REVIEW: "off" } }), {});

    // Coverage pass -> smart review allows small low-risk diff by default, while SC_AUTO_REVIEW=always enforces review-last.json & diffHash
    fs.writeFileSync(path.join(tmpDir, "coverage-last.json"), JSON.stringify({ ok: true, lines: { total: 2, covered: 2 }, branches: { total: 0, covered: 0 }, diffHash: computeWorkspaceDiffFingerprint(root) }), "utf8");
    assert.deepEqual(decideStopGate({ hookEventName: "Stop", terminationReason: "NO_TOOL_CALL", cwd: root }, { host: "antigravity" }), {});
    const noRev = decideStopGate({ hookEventName: "Stop", terminationReason: "NO_TOOL_CALL", cwd: root }, { host: "antigravity", env: { SC_AUTO_REVIEW: "always" } });
    assert.equal(noRev.decision, "continue");
    assert.match(noRev.reason, /尚未对当前增量改动执行子代理 Code Review/);

    // FINDINGS blocks (even under smart mode!)
    const fp = computeWorkspaceDiffFingerprint(root);
    assert.ok(fp);
    fs.writeFileSync(path.join(tmpDir, "review-last.json"), JSON.stringify({ verdict: "FINDINGS", diffHash: fp }), "utf8");
    const findRev = decideStopGate({ hookEventName: "Stop", terminationReason: "NO_TOOL_CALL", cwd: root }, { host: "antigravity", env: { SC_MAX_REWORK_ROUNDS: "5" } });
    assert.equal(findRev.decision, "continue");
    assert.match(findRev.reason, /FINDINGS/);

    // Stale diffHash blocks under always mode (capped cleanly when max=1)
    fs.writeFileSync(path.join(tmpDir, "review-last.json"), JSON.stringify({ verdict: "LGTM", diffHash: "stale-hash" }), "utf8");
    const staleRev = decideStopGate({ hookEventName: "Stop", terminationReason: "NO_TOOL_CALL", cwd: root }, { host: "antigravity", env: { SC_MAX_REWORK_ROUNDS: "5", SC_AUTO_REVIEW: "always" } });
    assert.equal(staleRev.decision, "continue");
    assert.match(staleRev.reason, /新改动/);
    // Cap reached on review rework -> allows stop
    assert.deepEqual(decideStopGate({ hookEventName: "Stop", terminationReason: "NO_TOOL_CALL", cwd: root }, { host: "antigravity", env: { SC_MAX_REWORK_ROUNDS: "1", SC_AUTO_REVIEW: "always" } }), {});

    // SC_AUTO_REVIEW=off bypasses review gate
    assert.deepEqual(decideStopGate({ hookEventName: "Stop", terminationReason: "NO_TOOL_CALL", cwd: root }, { host: "antigravity", env: { SC_AUTO_REVIEW: "off" } }), {});

    for (const mode of ['manual', 'auto']) {
      fs.writeFileSync(path.join(tmpDir, 'task-gate.json'), JSON.stringify({ gate: 'plan', approved: true, mode }));
      assert.equal(decideStopGate({ hookEventName: 'Stop', terminationReason: 'NO_TOOL_CALL', cwd: root }, { host: 'antigravity', env: { SC_MAX_REWORK_ROUNDS: '12', SC_AUTO_REVIEW: 'always' } }).decision, 'continue');
    }
    fs.writeFileSync(path.join(tmpDir, 'task-gate.json'), JSON.stringify({ gate: 'plan', approved: true, mode: 'manual' }), 'utf8');
    // Matching LGTM review receipt -> clean allow!
    fs.writeFileSync(path.join(tmpDir, "review-last.json"), JSON.stringify({ verdict: "LGTM", diffHash: fp }), "utf8");
    assert.deepEqual(decideStopGate({ hookEventName: "Stop", terminationReason: "NO_TOOL_CALL", cwd: root }, { host: "antigravity" }), {});

    assert.equal(JSON.parse(fs.readFileSync(path.join(tmpDir, 'task-gate.json'), 'utf8')).deliveryStatus, 'pending');

    // Soft-start bypass protection: without task-gate.json, dirty edits + failed verify-last.json STILL block stop
    fs.rmSync(path.join(tmpDir, "task-gate.json"), { force: true });
    fs.writeFileSync(path.join(tmpDir, "verify-last.json"), JSON.stringify({ ok: false, exitCode: 1 }), "utf8");
    const softBlock = decideStopGate({ hookEventName: "Stop", terminationReason: "NO_TOOL_CALL", cwd: root }, { host: "antigravity", env: { SC_MAX_REWORK_ROUNDS: "5" } });
    assert.equal(softBlock.decision, "continue");
    assert.match(softBlock.reason, /即使未开启 task-gate/);
    // Breaker exit 3 still allows stop even without task-gate
    fs.writeFileSync(path.join(tmpDir, "verify-last.json"), JSON.stringify({ ok: false, exitCode: 3 }), "utf8");
    assert.deepEqual(decideStopGate({ hookEventName: "Stop", terminationReason: "NO_TOOL_CALL", cwd: root }, { host: "antigravity" }), {});
    // Restore passing verify-last.json for cleanup checks below
    fs.writeFileSync(path.join(tmpDir, "verify-last.json"), JSON.stringify({ ok: true, exitCode: 0 }), "utf8");

    // Clean git repo fingerprint returns null; untracked-only repo produces non-null hash with empty tracked diff
    execFileSync("git", ["checkout", "--", "app.ts"], { cwd: root });
    assert.equal(computeWorkspaceDiffFingerprint(root), null);
    fs.writeFileSync(path.join(root, "untracked.ts"), "export const u = 1;\n", "utf8");
    assert.ok(computeWorkspaceDiffFingerprint(root));
    fs.rmSync(path.join(root, "untracked.ts"), { force: true });

    // Corrupt json read + raw + CLI helpers
    fs.writeFileSync(path.join(tmpDir, "task-gate.json"), "{bad", "utf8");
    assert.deepEqual(decideStopGate({ hookEventName: "Stop", terminationReason: "NO_TOOL_CALL", cwd: root }, { host: "antigravity" }), {});
    assert.deepEqual(processRawStopGate("", { host: "antigravity" }), {});
    assert.deepEqual(processRawStopGate("{bad", { host: "antigravity" }), {});
    assert.deepEqual(processRawStopGate("{bad", {}), { continue: true });
    let ttyA = "";
    await runStopGateCli({ stdin: { isTTY: true }, stdout: { write: (s) => { ttyA += s; } }, host: "antigravity" });
    assert.equal(ttyA, "{}\n");
    let ttyC = "";
    await runStopGateCli({ stdin: { isTTY: true }, stdout: { write: (s) => { ttyC += s; } } });
    assert.equal(ttyC, "{\"continue\":true}\n");
    let pipeOut = "";
    await runStopGateCli({ stdin: Readable.from([JSON.stringify({ cwd: root })]), stdout: { write: (s) => { pipeOut += s; } } });
    assert.equal(pipeOut, "{\"continue\":true}\n");
    const subStop = execFileSync(process.execPath, [path.join(here, "../hooks/stop-gate.mjs"), "--host", "antigravity"], { input: JSON.stringify({ hookEventName: "Stop", terminationReason: "NO_TOOL_CALL", cwd: root }), encoding: "utf8" });
    assert.equal(subStop.trim(), "{}");
    const subStopDef = execFileSync(process.execPath, [path.join(here, "../hooks/stop-gate.mjs")], { input: JSON.stringify({ cwd: root }), encoding: "utf8" });
    assert.equal(JSON.parse(subStopDef).continue, true);
  } finally {
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 });
  }
});

test('craft-handoff rollover generates handoff and only explicitly spawns same-workspace Antigravity conversation or falls back cleanly', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "craft-rollover-"));
  try {
    assert.match(buildRolloverPrompt('.tmp/craft/super-code-handoff/handoff.md'), /Next/);
    assert.match(buildRolloverPrompt('.tmp/craft/super-code-handoff/handoff.md', 'sess-99'), /来源会话引用：sess-99/);
    const cmdsPlain = buildResumeCommands("line1\nline2");
    assert.match(cmdsPlain.antigravity, /^agy -i '/);
    assert.match(cmdsPlain.claude, /^claude '/);
    assert.match(cmdsPlain.codex, /^codex '/);
    const cmdsModel = buildResumeCommands("it's ok", "o3");
    assert.match(cmdsModel.codex, /-m 'o3'/);
    assert.throws(() => parseRolloverArgs(["--bogus"]), /unknown option/);
    assert.throws(() => parseRolloverArgs(["--host"]), /invalid --host/);
    assert.throws(() => parseRolloverArgs(["--host", "bogus"]), /invalid --host/);
    const parsedRo = parseRolloverArgs(["--root", root, "--reason", "handover", "--host", "codex", "--from-session", "s1", "--title", "T", "--model", "pro", "--data", "{\"goal\":\"G\"}", "--dry-run", "--json"]);
    assert.equal(parsedRo.dryRun, true);
    assert.equal(parsedRo.host, "codex");
    assert.equal(parsedRo.fromSession, "s1");
    assert.equal(parseRolloverArgs(["--from-session"]).fromSession, "");
    assert.equal(parseRolloverArgs(["-h"]).help, true);

    // Dry run (default deps covers process.env fallback)
    const dryDefault = await runRollover({ root, reason: "context-threshold", title: "Demo", model: "pro", data: JSON.stringify({ goal: "Finish X" }), dryRun: true });
    assert.equal(dryDefault.exitCode, 0);
    const dry = await runRollover({ root, reason: "context-threshold", title: "Demo", model: "pro", data: JSON.stringify({ goal: "Finish X" }), dryRun: true }, { env: {} });
    assert.equal(dry.exitCode, 0);
    assert.equal(dry.mode, "dry_run");
    assert.equal(dry.antigravityReady, false);

    // Invalid root fails generation
    const badRoot = await runRollover({ root: path.join(root, "missing"), reason: "context-threshold", title: "", model: "", data: null, dryRun: false }, { env: {} });
    assert.equal(badRoot.exitCode, 2);

    assert.equal(fs.existsSync(path.join(root, '.tmp/craft')), false);
    const agEnv = { ANTIGRAVITY_LS_ADDRESS: 'localhost', ANTIGRAVITY_CSRF_TOKEN: 'test', ANTIGRAVITY_CONVERSATION_ID: 'ag1' };
    let calls = 0;
    const prepare = () => runRollover({ root, reason: 'manual' }, { env: agEnv, fetch: () => { calls++; } });
    const first = await prepare();
    assert.equal(first.targetHost, 'antigravity');
    assert.notEqual(first.handoffPath, (await prepare()).handoffPath);
    assert.ok(fs.existsSync(path.resolve(root, first.handoffPath)));
    assert.equal(fs.existsSync(path.join(root, '.super-code', 'handoff-index.json')), false);
    assert.equal(calls, 0);
    // Antigravity CreateConversation success
    let capturedBody = null;
    const agOk = await runRollover(
      { root, launch: true, reason: 'context-threshold', title: '', model: 'flash', data: null, dryRun: false },
      {
        env: { ANTIGRAVITY_LS_ADDRESS: "127.0.0.1:9999", ANTIGRAVITY_CSRF_TOKEN: "tok", ANTIGRAVITY_PROJECT_ID: "proj-1" },
        fetch: async (_url, opts) => {
          capturedBody = JSON.parse(opts.body);
          return { ok: true, json: async () => ({ conversation: { id: "conv-123" } }) };
        },
      },
    );
    assert.equal(agOk.mode, "antigravity_created");
    assert.equal(agOk.conversationId, "conv-123");
    assert.equal(capturedBody.projectId, "proj-1");
    assert.equal(capturedBody.model, "flash");

    // Antigravity HTTP error & network error fall back to manual_resume
    const agHttpErr = await runRollover(
      { root, launch: true, reason: 'context-threshold', title: 'X', model: '', data: null, dryRun: false },
      {
        env: { ANTIGRAVITY_LS_ADDRESS: "127.0.0.1:9999", ANTIGRAVITY_CSRF_TOKEN: "tok" },
        fetch: async () => ({ ok: false, status: 403 }),
      },
    );
    assert.equal(agHttpErr.mode, "manual_resume");
    assert.match(agHttpErr.fallbackReason, /HTTP 403/);

    const agNetErr = await runRollover(
      { root, launch: true, reason: 'context-threshold', title: 'X', model: '', data: null, dryRun: false },
      {
        env: { ANTIGRAVITY_LS_ADDRESS: "127.0.0.1:9999", ANTIGRAVITY_CSRF_TOKEN: "tok" },
        fetch: async () => { throw "refused"; },
      },
    );
    assert.equal(agNetErr.mode, "manual_resume");
    assert.equal(agNetErr.fallbackReason, "refused");

    // Non-Antigravity manual_resume (Claude & Codex auto-detection + explicit --host)
    const manual = await runRollover({ root, reason: "context-threshold", title: "", model: "", data: null, dryRun: false }, { env: {} });
    assert.equal(manual.mode, "manual_resume");
    assert.equal(manual.targetHost, "claude");
    assert.match(manual.command, / claude '/);

    const codexAuto = await runRollover({ root, reason: "context-threshold", title: "", model: "", data: null, dryRun: false }, { env: { CODEX_THREAD_ID: "cx-1" } });
    assert.equal(codexAuto.targetHost, "codex");
    assert.equal(codexAuto.sourceSession, "cx-1");
    assert.match(codexAuto.command, / codex '/);

    const claudeExplicit = await runRollover({ root, reason: "manual", host: "claude", title: "", model: "", data: null, dryRun: false }, { env: { ANTIGRAVITY_LS_ADDRESS: "127.0.0.1:9999", ANTIGRAVITY_CSRF_TOKEN: "tok" } });
    assert.equal(claudeExplicit.mode, "manual_resume");
    assert.equal(claudeExplicit.targetHost, "claude");

    // Multi-repo aggregation (--repos) in collectMultiRepoSummary & rollover
    const wsRoot = fs.mkdtempSync(path.join(os.tmpdir(), "craft-ws-"));
    try {
      const repoA = path.join(wsRoot, "repo-a");
      const repoB = path.join(wsRoot, "repo-b");
      fs.mkdirSync(repoA, { recursive: true });
      fs.mkdirSync(repoB, { recursive: true });
      execFileSync("git", ["init", "-q"], { cwd: repoA });
      execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t", "-c", "commit.gpgsign=false", "commit", "-qm", "init", "--allow-empty"], { cwd: repoA });
      fs.writeFileSync(path.join(repoA, "x.ts"), "1\n", "utf8");
      fs.mkdirSync(path.join(repoA, ".craft", "tmp"), { recursive: true });
      fs.writeFileSync(path.join(repoA, ".craft", "tmp", "verify-last.json"), JSON.stringify({ ok: true, exitCode: 0 }), "utf8");
      fs.writeFileSync(path.join(repoA, ".craft", "tmp", "coverage-last.json"), JSON.stringify({ ok: true }), "utf8");
      fs.writeFileSync(path.join(repoA, ".craft", "tmp", "review-last.json"), JSON.stringify({ verdict: "LGTM" }), "utf8");
      fs.mkdirSync(path.join(repoB, ".craft", "tmp"), { recursive: true });
      fs.writeFileSync(path.join(repoB, ".craft", "tmp", "verify-last.json"), JSON.stringify({ ok: false, exitCode: 1 }), "utf8");
      fs.writeFileSync(path.join(repoB, ".craft", "tmp", "coverage-last.json"), JSON.stringify({ ok: false }), "utf8");
      const repoC = path.join(wsRoot, "repo-c");
      fs.mkdirSync(path.join(repoC, ".craft", "tmp"), { recursive: true });
      fs.writeFileSync(path.join(repoC, ".craft", "tmp", "coverage-last.json"), "{bad", "utf8");
      const sum = collectMultiRepoSummary(wsRoot, ["repo-a", repoB, repoC, "missing-repo"]);
      assert.equal(sum[0].verify, "unverified");
      assert.equal(sum[0].coverage, "unverified");
      assert.equal(sum[0].review, "unverified");
      assert.equal(sum[0].dirty, 1);
      const fp = computeTargetFingerprint(repoA);
      assert.ok(fp.ok && fp.digest);
      const binding = { diffHash: fp.digest, baseSha: fp.baseSha, branch: fp.branch, scope: fp.scope, status: 'pass' };
      const save = (kind, data) => fs.writeFileSync(path.join(repoA, '.craft', 'tmp', `${kind}-last.json`),
        JSON.stringify({ ...binding, ...data }));
      save('verify', { ok: true, exitCode: 0, checks: { tests: 'pass', behavior: 'pass' } });
      save('review', { verdict: 'LGTM' });
      const current = () => collectMultiRepoSummary(wsRoot, ['repo-a'])[0];
      const fresh = current();
      assert.equal(fresh.verify, 'PASS');
      assert.equal(fresh.review, 'LGTM');
      fs.writeFileSync(path.join(repoA, 'x.ts'), '2\n');
      const changed = current();
      assert.equal(changed.verify, 'unverified');
      assert.equal(changed.review, 'unverified');
      assert.equal(sum[1].verify, "FAIL(1)");
      assert.equal(sum[1].coverage, "FAIL");
      assert.equal(sum[2].verify, "none");
      assert.equal(sum[3].exists, false);

      assert.deepEqual(parseRolloverArgs(["--repos", "repo-a,repo-b"]).repos, ["repo-a", "repo-b"]);
      assert.deepEqual(parseRolloverArgs(["--repos"]).repos, []);
      const wsRo = await runRollover({ root: wsRoot, reason: "manual", repos: ["repo-a", "repo-b"], data: JSON.stringify({ verified: ["manual check"] }), dryRun: true }, { env: {} });
      assert.equal(wsRo.multiRepo.length, 2);
      const wsRoNoData = await runRollover({ root: wsRoot, reason: "manual", repos: ["repo-a"], dryRun: true }, { env: {} });
      assert.equal(wsRoNoData.multiRepo.length, 1);
    } finally {
      fs.rmSync(wsRoot, { recursive: true, force: true, maxRetries: 5 });
    }

    assert.equal(await handoffCliMain(["rollover", "--root", root, "--host", "codex"], { env: {} }), 0);

    // CLI main dispatch (help, passthrough, unknown, rollover text/json/created)
    assert.equal(await handoffCliMain([]), 0);
    assert.equal(await handoffCliMain(['validate', '--root', root, '--input', path.resolve(root, first.handoffPath)]), 0);
    assert.equal(await handoffCliMain(['rollover', '--root', root, '--data', JSON.stringify({ generated_at: 'invalid' })]), 2);
    assert.equal(await handoffCliMain(["unknown"]), 2);
    assert.equal(await handoffCliMain(['rollover', '--root', root, '--data', '{']), 2);
    assert.equal(await handoffCliMain(['rollover', '--root', root, '--reason', 'bogus']), 2);
    assert.equal(await handoffCliMain(["rollover", "--bogus"]), 2);
    assert.equal(await handoffCliMain(["rollover", "--help"]), 0);
    assert.equal(await handoffCliMain(["rollover", "--root", root, "--dry-run", "--json"], { env: {} }), 0);
    assert.equal(await handoffCliMain(["rollover", "--root", root, "--dry-run"], { env: {} }), 0);
    assert.equal(
      await handoffCliMain(['rollover', '--root', root, '--launch'], {
        env: { ANTIGRAVITY_LS_ADDRESS: "127.0.0.1:9999", ANTIGRAVITY_CSRF_TOKEN: "tok" },
        fetch: async () => ({ ok: true, json: async () => ({ conversation: { conversationId: "c-2" } }) }),
      }),
      0,
    );
    assert.equal(
      await handoffCliMain(['rollover', '--root', root, '--launch'], {
        env: { ANTIGRAVITY_LS_ADDRESS: "127.0.0.1:9999", ANTIGRAVITY_CSRF_TOKEN: "tok" },
        fetch: async () => ({ ok: true, json: async () => ({ conversation: {} }) }),
      }),
      0,
    );
    assert.match(execFileSync(process.execPath, [path.join(here, "craft-handoff.mjs"), "--help"], { encoding: "utf8" }), /Usage:/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 });
  }
});

test('PostCompact counts are isolated and advisory only at normal Stop', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'rollover-advice-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const env = { XDG_STATE_HOME: root };
  // Isolate the compaction counter from the independent high-usage trigger.
  const input = { cwd: root, session_id: 'example', context_usage_pct: 40 };
  const options = { env, host: 'codex' };
  const compact = { cwd: root, session_id: input.session_id, hook_event_name: 'PostCompact' };
  const stop = () => decideStopGate(input, options);
  for (let i = 0; i < 2; i++) {
    assert.deepEqual(handleContextMonitor(compact, options), {});
    assert.deepEqual(stop(), { continue: true });
  }
  handleContextMonitor(compact, options);
  assert.deepEqual(decideStopGate({ ...input, session_id: 'other' }, options), { continue: true });
  assert.deepEqual(handleContextMonitor({ ...input, session_id: 'other' }, { ...options, state: { taskId: 'other' }, stop: true }), {});
  assert.deepEqual(handleContextMonitor(input, { ...options, state: { task: { mode: 'auto', deliveryStatus: 'passed' } }, stop: true }), {});
  const advice = stop();
  const pending = { ...options, state: { task: { mode: 'manual', deliveryStatus: 'passed' } }, stop: true };
  assert.match(handleAdviceForPending(), /上下文占用较高.*95%.*换个会话继续/);
  function handleAdviceForPending() {
    const event = { ...compact, session_id: 'pending', context_usage_pct: 80 };
    handleContextMonitor(event, options);
    return handleContextMonitor({ ...input, session_id: 'pending', context_usage_pct: 95 }, pending).systemMessage;
  }
  assert.equal(advice.continue, true);
  assert.match(advice.systemMessage, /3 次.*\$craft-rollover/);
  assert.deepEqual(stop(), { continue: true });
  assert.deepEqual(handleContextMonitor({ ...compact, session_id: 'high', context_usage_pct: 80 }, options), {});
  const high = { ...input, session_id: 'high', context_usage_pct: 95 };
  assert.match(decideStopGate(high, { env, host: 'claude' }).systemMessage, /上下文占用较高.*95%.*craft-super-code:craft-rollover/);
  assert.deepEqual(decideStopGate(high, { env, host: 'claude' }), { continue: true });
  assert.deepEqual(handleContextMonitor({ ...input, agent_id: 'sub' }, options), {});
  assert.deepEqual(handleContextMonitor(compact, { env: { SC_CONTEXT_MONITOR: 'off' } }), {});
  assert.deepEqual(handleContextMonitor(input, options), {});
  assert.deepEqual(processRawContextMonitor('invalid'), {});
  assert.deepEqual(processRawContextMonitor(''), {});
  assert.deepEqual(handleContextMonitor(compact, { env: { XDG_STATE_HOME: import.meta.filename } }), {});
  for (const stdin of [{ isTTY: true }, Readable.from(['{}'])]) {
    const output = [];
    await runContextMonitorCli({ stdin, stdout: { write: (chunk) => output.push(chunk) } });
    assert.equal(output.length, 1);
    assert.equal(output[0], '{}\n');
  }
});

test('without compaction events only unique completed turns count', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'rollover-turns-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const env = { XDG_STATE_HOME: root };
  for (const host of ['antigravity', 'codex']) {
    const options = { env, host, state: {}, stop: true };
    const pre = { hookEventName: 'PreInvocation', workspacePaths: [root], conversationId: host, invocationNum: 0 };
    for (let i = 0; i < 39; i++) {
      const turn = { cwd: root, conversationId: host, turn_id: String(i) };
      assert.deepEqual(handleContextMonitor(turn, options), {});
      assert.deepEqual(handleContextMonitor(turn, options), {});
    }
    if (host === 'antigravity') {
      assert.deepEqual(handleContextMonitor({ ...pre, invocationNum: 1 }, { env }), {});
      const reminder = handleContextMonitor(pre, { env }).injectSteps[0].systemMessage.systemMessage;
      assert.match(reminder, /不要启动会话.*已完成 39 轮对话/);
      assert.match(reminder, /换个会话继续.*继续当前会话.*查看交接详情/);
      assert.deepEqual(handleContextMonitor(pre, { env }), {});
      assert.deepEqual(decideStopGate({ cwd: root, conversationId: host }, { env, host }), {});
    } else {
      assert.match(handleContextMonitor({ cwd: root, session_id: host }, options).systemMessage, /40 轮/);
    }
  }
});

test('a selected handoff takes precedence over a workspace index', async t => {
  const { buildRecoverySummary } = await import('../hooks/session-start.mjs');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'rollover-index-'));
  const old = process.env;
  process.env = { ...old };
  t.after(() => {
    process.env = old;
    fs.rmSync(root, { recursive: true, force: true });
  });
  const prepared = await runRollover({ root, host: 'claude' }, { env: {} });
  process.env.SC_HANDOFF_FILE = prepared.handoffPath;
  assert.ok(buildRecoverySummary(root).includes(prepared.handoffPath));
  fs.unlinkSync(path.resolve(root, prepared.handoffPath));
  assert.ok(!buildRecoverySummary(root).includes(prepared.handoffPath));
  process.env.SC_HANDOFF_FILE = '../invalid';
  assert.ok(!buildRecoverySummary(root).includes('../invalid'));
  const env = { XDG_STATE_HOME: root };
  assert.deepEqual(handleContextMonitor({ hookEventName: 'PreInvocation', invocationNum: 0, conversationId: 'fresh' }, { env }), {});
  const out = execFileSync(process.execPath, [path.join(here, '../hooks/context-monitor.mjs')], { cwd: root, input: '{}', encoding: 'utf8' });
  assert.deepEqual(JSON.parse(out), {});
  const read = fs.readFileSync;
  t.mock.method(fs, 'readFileSync', (file, ...args) => (String(file).endsWith('.md') ? 'corrupted' : read(file, ...args)));
  await assert.rejects(runRollover({ root, host: 'claude' }, { env: {} }), /readback/);
});

test('scope applies to every patch path including moves and read-only plans', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'guard-targets-'));
  t.after(() => fs.rmSync(root, { recursive: true }));
  fs.mkdirSync(path.join(root, '.craft/tmp'), { recursive: true });
  const gate = constraints => fs.writeFileSync(path.join(root, '.craft/tmp/task-gate.json'),
    JSON.stringify({ approved: true, constraints, scopeFiles: ['a.ts'], updatedAt: new Date().toISOString() }));
  const apply = input => decideWriteGuard({ cwd: root,
    hook_event_name: 'PreToolUse',
    tool_name: 'apply_patch',
    tool_input: { input } }, { env: {} });
  const patch = '*** Update File: a.ts\n+example\n';
  assert.equal(apply(patch + '*** Add File: dist/output.js').hookSpecificOutput.permissionDecision, 'deny');
  gate(['read-only']);
  assert.equal(apply(patch).hookSpecificOutput.permissionDecision, 'deny');
  gate(['scope-only']);
  assert.equal(apply(patch).continue, true);
  assert.equal(apply(patch + '*** Move to: b.ts').hookSpecificOutput.permissionDecision, 'deny');
  assert.equal(apply(patch + '*** Update File: b.ts').hookSpecificOutput.permissionDecision, 'deny');
});
