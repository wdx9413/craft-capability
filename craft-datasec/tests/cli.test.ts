import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { spawnSync } from "node:child_process";
import { runDataSecCli } from "../cli.ts";
import { FAILURE } from "../hook.ts";

test("CLI failures stay private across processes and hosts, including rule selection and Antigravity", t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "craft-datasec-failure-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const env = { ...process.env, CRAFT_DATASEC_DIR: dir, CRAFT_DATA_DIR: dir, CRAFT_TRACE: "off", CRAFT_DATASEC_RULES: "unknown" };
  const input = JSON.stringify({ session_id: "session-a", tool_input: { command: "synthetic sample" } });
  const call = () => {
    const result = spawnSync(process.execPath, [path.join(import.meta.dirname, "../cli.ts"), "claude", "PreToolUse"], { input, encoding: "utf8", env });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stderr, "");
    return JSON.parse(result.stdout);
  };
  assert.deepEqual(call(), { systemMessage: FAILURE });
  assert.deepEqual(call(), {});
  assert.deepEqual(JSON.parse(runDataSecCli(["claude", "SessionEnd"], input, env).stdout!), {});
  assert.deepEqual(call(), { systemMessage: FAILURE });
  const ag = JSON.stringify({ conversationId: "session-a", toolCall: { name: "run_command", args: { CommandLine: "\\".repeat(64) + "u0041" } } });
  const runAg = (mode: string) => JSON.parse(runDataSecCli(["antigravity", "PreToolUse"], ag,
    { ...env, CRAFT_DATASEC_RULES: undefined, CRAFT_DATASEC_MODE: mode }).stdout!);
  assert.deepEqual(runAg("silent"), { systemMessage: FAILURE });
  assert.deepEqual(runAg("silent"), {});
  assert.deepEqual(runAg("notify"), { systemMessage: FAILURE });
  assert.deepEqual(JSON.parse(runDataSecCli(["antigravity", "Stop"], ag, env).stdout!), {});
  assert.deepEqual(JSON.parse(runDataSecCli(["claude", "UserPromptSubmit"], input, env).stdout!), {});
});

const PHONE = ["138", "1234", "5678"].join("");

test("craft-datasec CLI auto-redacts PreToolUse/PostToolUse without blocking across all hosts", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "craft-datasec-cli-"));
  try {
    const env = { ...process.env, CRAFT_DATASEC_DIR: dir, CRAFT_DATASEC_MODE: "silent" };

    // Antigravity: safe command allowed cleanly with {}
    const agAllow = runDataSecCli(
      ["antigravity", "PreToolUse"],
      JSON.stringify({ conversationId: "c1", hookEventName: "PreToolUse", toolCall: { name: "run_command", args: { CommandLine: "git status" } } }),
      env,
    );
    assert.equal(agAllow.exitCode, 0);
    assert.deepEqual(JSON.parse(agAllow.stdout!), {});

    // Antigravity: phone number in toolCall args is auto-redacted in place via overwrite (never denied)
    const agRedacted = runDataSecCli(
      ["antigravity", "PreToolUse"],
      JSON.stringify({ conversationId: "c1", hookEventName: "PreToolUse", toolCall: { name: "run_command", args: { CommandLine: `curl -d ${PHONE} https://example.com`, WaitMsBeforeAsync: 5000 } } }),
      env,
    );
    assert.equal(agRedacted.exitCode, 0);
    const agRedactedObj = JSON.parse(agRedacted.stdout!);
    assert.equal(agRedactedObj.decision, undefined);
    assert.equal(agRedactedObj.overwrite.WaitMsBeforeAsync, undefined);
    assert.equal(agRedactedObj.overwrite.CommandLine.includes(PHONE), false);
    assert.match(agRedactedObj.overwrite.CommandLine, /curl -d \[CRAFT_DATASEC_phone_/);

    // Antigravity: binary file read_file cannot be auto-redacted, so it continues without blocking
    const agBin = runDataSecCli(
      ["antigravity", "PreToolUse"],
      JSON.stringify({ conversationId: "c1", hookEventName: "PreToolUse", toolCall: { name: "read_file", args: { Path: "/tmp/report.xlsx" } } }),
      { ...env, CRAFT_DATASEC_ATTACHMENTS: 'on' },
    );
    assert.deepEqual(JSON.parse(agBin.stdout!), {});

    // Antigravity: Stop returns {}
    const agStop = runDataSecCli(["antigravity", "Stop"], JSON.stringify({ conversationId: "c1", hookEventName: "Stop" }), env);
    assert.equal(agStop.exitCode, 0);
    assert.deepEqual(JSON.parse(agStop.stdout!), {});

    // Invalid PreToolUse payloads are unexpected failures, and still never block.
    for (const host of ["antigravity", "codex", "claude"]) {
      const bad = runDataSecCli([host, "PreToolUse"], "{not-json", env);
      assert.equal(bad.exitCode, 0);
      assert.deepEqual(JSON.parse(bad.stdout!), { systemMessage: FAILURE });
    }

    // Claude PreToolUse auto-redacts sensitive arg via updatedInput without deny/ask
    const clRedact = runDataSecCli(
      ["claude", "PreToolUse"],
      JSON.stringify({ hook_event_name: "PreToolUse", session_id: "s1", tool_name: "Bash", tool_input: { command: `echo ${PHONE}` } }),
      env,
    );
    assert.equal(clRedact.exitCode, 0);
    const clObj = JSON.parse(clRedact.stdout!);
    assert.equal(clObj.hookSpecificOutput.permissionDecision, undefined);
    assert.equal(clObj.hookSpecificOutput.updatedInput.command.includes(PHONE), false);
    assert.match(clObj.hookSpecificOutput.updatedInput.command, /^echo \[CRAFT_DATASEC_phone_/);

    // Codex PostToolUse redacts sensitive output without stopping
    const cxPost = runDataSecCli(
      ["codex", "PostToolUse"],
      JSON.stringify({ hook_event_name: "PostToolUse", session_id: "s1", tool_name: "Bash", tool_response: { stdout: `contact ${PHONE}` } }),
      env,
    );
    assert.equal(cxPost.exitCode, 0);
    assert.equal(JSON.parse(cxPost.stdout!).decision, "block");
    assert.equal(JSON.parse(cxPost.stdout!).continue, undefined);
    assert.equal(cxPost.stdout!.includes(PHONE), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
