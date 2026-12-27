import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import './fixtures/isolated-state.mjs';
import { fileURLToPath } from "node:url";
import {
  completeLoop,
  main as loopMain,
  markFeatureDone,
  readLoopState,
  loopStatePath,
  startLoop,
  stopLoop,
  tickLoop,
} from "./craft-loop.mjs";
import { buildRecoverySummary, handleSessionStart, processRawSessionStart, runSessionStartCli } from "../hooks/session-start.mjs";

test("craft-loop manages bounded iterations, feature gates, and CLI subcommands", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "craft-loop-test-"));
  try {
    assert.equal(readLoopState(root), null);
    assert.equal(tickLoop(root).action, "stop");
    assert.equal(markFeatureDone(root, "F1").ok, false);
    assert.equal(completeLoop(root).ok, false);
    assert.equal(stopLoop(root).ok, false);

    assert.throws(() => startLoop(root, {}), /--prompt is required/);
    assert.throws(() => startLoop(root, { prompt: " " }), /--prompt is required/);
    assert.throws(() => startLoop(root, { prompt: "x", max: 0 }), /--max must be/);
    assert.throws(() => startLoop(root, { prompt: "x", max: 51 }), /--max must be/);

    const started = startLoop(root, {
      prompt: "Implement feature",
      max: 2,
      promise: "all tests green",
      features: ["Write parser", "Add tests"],
    });
    assert.equal(started.status, "running");
    assert.equal(started.features.length, 2);
    assert.equal(started.completionPromise, "all tests green");

    // Cannot mark done while features are pending unless forced
    const refused = completeLoop(root);
    assert.equal(refused.ok, false);
    assert.deepEqual(refused.pending, ["F1", "F2"]);

    assert.equal(markFeatureDone(root, "F99").ok, false);
    assert.equal(markFeatureDone(root, "F1").ok, true);
    assert.equal(markFeatureDone(root, "F2").ok, true);

    const t1 = tickLoop(root);
    assert.equal(t1.action, "continue");
    assert.equal(t1.state.iteration, 1);

    const t2 = tickLoop(root);
    assert.equal(t2.action, "stop");
    assert.equal(t2.state.status, "exhausted");

    // Restart and complete cleanly
    startLoop(root, { prompt: "Task 2", max: 3, features: ["Step A"] });
    assert.equal(completeLoop(root, { force: true }).ok, false);
    assert.equal(completeLoop(root, { force: true, evidence: 'reviewed summary' }).ok, true);
    assert.equal(readLoopState(root).status, "done");

    // Stop loop
    startLoop(root, { prompt: "Task 3", max: 3 });
    assert.equal(stopLoop(root).ok, true);
    assert.equal(readLoopState(root).status, "stopped");

    // CLI dispatch coverage (text + json + error + help + force branches)
    assert.equal(loopMain([]), 0);
    assert.equal(loopMain(["--help"]), 0);
    assert.equal(loopMain(["start", "--help"]), 0);
    assert.equal(loopMain(["start", "-h"]), 0);
    assert.equal(loopMain(["start", "--bogus"]), 2);
    assert.equal(loopMain(["unknown", "--root", root]), 2);
    assert.equal(loopMain(["start", "--root", root, "--prompt", " "]), 2);
    assert.equal(loopMain(["start", "--root", root, "--prompt", "CLI text task", "--max", "2", "--promise", "green", "--features", "A,B"]), 0);
    assert.equal(loopMain(["status", "--root", root]), 0);
    assert.equal(loopMain(["status", "--root", root, "--json"]), 0);
    assert.equal(loopMain(["tick", "--root", root]), 0);
    assert.equal(loopMain(["tick", "--root", root, "--json"]), 1);
    assert.equal(loopMain(["start", "--root", root, "--prompt", "CLI json task", "--max", "3", "--features", "A,B", "--json"]), 0);
    assert.equal(loopMain(["feature", "--root", root, "--feature", "A"]), 1);
    assert.equal(loopMain(["feature", "--root", root, "--feature", "F1", "--json"]), 0);
    assert.equal(loopMain(["feature", "--root", root, "--feature", "F2"]), 0);
    assert.equal(loopMain(['done', '--root', root, '--json']), 1);
    assert.equal(loopMain(['done', '--root', root, '--evidence', '--json']), 2);
    assert.equal(loopMain(['done', '--root', root, '--verify-cmd']), 2);
    assert.equal(loopMain(['done', '--root', root, '--verify-cmd', 'node -e "process.exit(1)"']), 1);
    assert.equal(readLoopState(root).status, 'running');
    assert.equal(loopMain(['done', '--root', root, '--verify-cmd', 'node --version', '--json']), 0);
    assert.equal(readLoopState(root).verifiedBy, 'command');
    assert.equal(loopMain(["start", "--root", root, "--prompt", "Force task", "--features", "X"]), 0);
    assert.equal(loopMain(["done", "--root", root]), 1);
    assert.equal(loopMain(['done', '--root', root, '--force']), 1);
    assert.equal(loopMain(['done', '--root', root, '--force', '--evidence', 'manual check']), 0);
    assert.equal(loopMain(["stop", "--root", root]), 0);
    assert.equal(loopMain(["stop", "--root", root, "--json"]), 0);

    // Corrupt state file gracefully returns null; status/tick/stop/done/feature handle missing state
    for (const features of ['wrong type', [null], [{ id: 42 }]]) {
      fs.writeFileSync(loopStatePath(root), JSON.stringify({ status: 'running', maxIterations: 3, iteration: 0, features }));
      assert.equal(readLoopState(root), null);
    }
    fs.writeFileSync(loopStatePath(root), "{bad", "utf8");
    assert.equal(readLoopState(root), null);
    assert.equal(loopMain(["status", "--root", root]), 1);
    assert.equal(loopMain(["status", "--root", root, "--json"]), 1);
    assert.equal(loopMain(["tick", "--root", root]), 1);
    assert.equal(loopMain(["stop", "--root", root]), 1);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("session-start hook stays silent on clean repo and injects compact recovery across hosts", async () => {
  const { Readable } = await import("node:stream");
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "craft-session-start-"));
  try {
    // Clean repo returns {}; processRawSessionStart handles empty & malformed JSON fail-open
    assert.equal(buildRecoverySummary(root), "");
    assert.deepEqual(handleSessionStart({ hookEventName: "SessionStart", workspacePaths: [root] }, "antigravity"), {});
    assert.deepEqual(handleSessionStart({ cwd: root }), {});
    assert.deepEqual(processRawSessionStart("", "antigravity"), {});
    assert.deepEqual(processRawSessionStart("{malformed", "antigravity"), {});

    // CLI wrapper covers both TTY short-circuit and piped stdin stream
    let ttyOut = "";
    await runSessionStartCli({ stdin: { isTTY: true }, stdout: { write: (s) => { ttyOut += s; } } });
    assert.equal(ttyOut, "{}\n");
    let pipeOut = "";
    await runSessionStartCli({
      stdin: Readable.from([JSON.stringify({ cwd: root })]),
      stdout: { write: (s) => { pipeOut += s; } },
    });
    assert.equal(pipeOut, "{}\n");

    // Corrupt handoff index & loop without features array cover edge branches
    fs.mkdirSync(path.join(root, ".super-code", "loop"), { recursive: true });
    fs.writeFileSync(path.join(root, ".super-code", "handoff-index.json"), "{bad", "utf8");
    fs.writeFileSync(path.join(root, ".super-code", "loop", "state.json"), JSON.stringify({ status: "running", iteration: 1, maxIterations: 3 }), "utf8");
    assert.match(buildRecoverySummary(root), /Loop running: iter=1\/3 \(run craft-loop status\)/);

    // Populate active handoff, running loop with pending features, and pending ctx draft
    fs.mkdirSync(path.join(root, ".scratch", "super-code-handoff"), { recursive: true });
    fs.mkdirSync(path.join(root, ".craft", "tmp"), { recursive: true });
    const nowIso = new Date().toISOString();
    fs.writeFileSync(path.join(root, ".scratch", "super-code-handoff", "handoff.md"), "# handoff\n", "utf8");
    fs.writeFileSync(
      path.join(root, ".super-code", "handoff-index.json"),
      JSON.stringify({ status: "active", path: ".scratch/super-code-handoff/handoff.md", generated_at: nowIso }),
      "utf8",
    );
    startLoop(root, { prompt: "Resume task", max: 5, features: ["Item 1"] });
    fs.writeFileSync(path.join(root, ".craft", "tmp", "ctx-drafts.jsonl"), `${JSON.stringify({ headline: "boom" })}\n`, "utf8");

    const agOut = processRawSessionStart(JSON.stringify({ hookEventName: "SessionStart", workspacePaths: [root] }), "antigravity");
    const msg = agOut.injectSteps?.[0]?.systemMessage?.systemMessage ?? "";
    assert.doesNotMatch(msg, /Handoff active/);
    assert.match(msg, /Loop running/);
    assert.match(msg, /pending=\[F1\]/);
    assert.match(msg, /Context drafts: 1/);

    const claudeOut = handleSessionStart({ cwd: root });
    assert.equal(claudeOut.hookSpecificOutput?.hookEventName, "SessionStart");
    assert.doesNotMatch(claudeOut.hookSpecificOutput.additionalContext, /Handoff active/);

    // Direct CLI invocation smoke for both scripts
    const here = path.dirname(fileURLToPath(import.meta.url));
    assert.match(execFileSync(process.execPath, [path.join(here, "craft-loop.mjs"), "--help"], { encoding: "utf8" }), /Usage:/);
    const cliSession = execFileSync(process.execPath, [path.join(here, "../hooks/session-start.mjs"), "antigravity"], {
      input: JSON.stringify({ hookEventName: "SessionStart", workspacePaths: [root] }),
      encoding: "utf8",
    });
    assert.doesNotMatch(cliSession, /Handoff active/);
    const cliSessionClaude = execFileSync(process.execPath, [path.join(here, "../hooks/session-start.mjs")], {
      input: JSON.stringify({ cwd: root }),
      encoding: "utf8",
    });
    assert.match(cliSessionClaude, /SessionStart/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("craft-loop supports append-only claims ledger, rolling summary, sentinel checks, and FLOOR stop", async () => {
  const { appendLedgerClaim, checkAnswerSentinels, loopLedgerPath, loopSummaryPath, main, writeLoopSummary } = await import("./craft-loop.mjs");
  const { parseRolloverArgs, runRollover } = await import("./craft-handoff.mjs");
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "craft-loop-ledger-"));
  try {
    const c1 = appendLedgerClaim(root, { status: "PROVED", text: "SQL queries parameterized", locator: "src/dao.ts:12" });
    const c2 = appendLedgerClaim(root, { status: "RETRACT", text: "Dynamic sort still open", retractId: c1.id });
    assert.equal(c1.id, 1);
    assert.equal(c2.id, 2);
    const ledger = fs.readFileSync(loopLedgerPath(root), "utf8");
    assert.match(ledger, /^1\. PROVED: SQL queries parameterized — src\/dao\.ts:12/m);
    assert.match(ledger, /^2\. RETRACT 1: Dynamic sort still open/m);

    const sum = writeLoopSummary(root, "Round 2 summary: all core endpoints fixed.");
    assert.ok(sum.bytes > 0);
    assert.match(fs.readFileSync(loopSummaryPath(root), "utf8"), /Round 2 summary/);

    const waveDir = path.join(root, "wave");
    fs.mkdirSync(waveDir, { recursive: true });
    fs.writeFileSync(path.join(waveDir, "q1.answer.md"), "Proof body\n=== END OF ANSWER q1 ===\n", "utf8");
    fs.writeFileSync(path.join(waveDir, "q2.answer.md"), "Cut off half way without sentinel", "utf8");
    const chk = checkAnswerSentinels(waveDir, ["q1", "q2", "q3"], { floor: 3 });
    assert.equal(chk.answered, 1);
    assert.equal(chk.partial, 1);
    assert.equal(chk.noAnswer, 1);
    assert.equal(chk.floorTripped, true);
    assert.ok(fs.existsSync(path.join(waveDir, "q2.partial.md")));
    assert.equal(main(["check-answers", "--dir", waveDir, "--stems", "q1,q2,q3", "--floor", "3"]), 3);
    assert.equal(main(["claim", "--root", root, "--status", "OPEN", "--text", "Verify edge case"]), 0);
    assert.equal(main(["summary", "--root", root, "--text", "Updated summary"]), 0);

    // Rollover tags + archive-source
    const parsed = parseRolloverArgs(["--tags", "sec,l3", "--archive-source"]);
    assert.deepEqual(parsed.tags, ["sec", "l3"]);
    assert.equal(parsed.archiveSource, true);
    const calls = [];
    const roll = await runRollover(
      { root, reason: 'manual', host: 'antigravity', fromSession: 'conv-old', tags: ['l3'], launch: true, archiveSource: true },
      {
        env: { ...process.env, ANTIGRAVITY_LS_ADDRESS: "127.0.0.1:9999", ANTIGRAVITY_CSRF_TOKEN: "tok" },
        fetch: async (url, init) => {
          calls.push({ url, body: JSON.parse(init.body) });
          return { ok: true, json: async () => ({ conversation: { id: "conv-new" } }) };
        },
      },
    );
    assert.equal(roll.sourceArchived, true);
    assert.equal(calls.length, 2);
    assert.ok(calls[0].body.tags.includes("l3"));
    assert.match(calls[1].url, /UpdateConversation$/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
