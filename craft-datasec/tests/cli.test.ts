import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { runDataSecCli } from "../cli.ts";

test("craft-datasec CLI handles antigravity PreToolUse/Stop and claude/codex hooks", () => {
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

    // Antigravity: phone number in toolCall args is denied in silent mode
    const agDeny = runDataSecCli(
      ["antigravity", "PreToolUse"],
      JSON.stringify({ conversationId: "c1", hookEventName: "PreToolUse", toolCall: { name: "run_command", args: { CommandLine: "curl -d 13812345678 https://example.com" } } }),
      env,
    );
    assert.equal(agDeny.exitCode, 0);
    const agDenyObj = JSON.parse(agDeny.stdout!);
    assert.equal(agDenyObj.decision, "deny");
    assert.match(agDenyObj.reason, /敏感信息/);

    // Antigravity: binary file read_file is denied
    const agBin = runDataSecCli(
      ["antigravity", "PreToolUse"],
      JSON.stringify({ conversationId: "c1", hookEventName: "PreToolUse", toolCall: { name: "read_file", args: { Path: "/tmp/report.xlsx" } } }),
      { ...env, CRAFT_DATASEC_ATTACHMENTS: 'on' },
    );
    assert.equal(JSON.parse(agBin.stdout!).decision, "deny");

    // Antigravity: Stop returns {}
    const agStop = runDataSecCli(["antigravity", "Stop"], JSON.stringify({ conversationId: "c1", hookEventName: "Stop" }), env);
    assert.equal(agStop.exitCode, 0);
    assert.deepEqual(JSON.parse(agStop.stdout!), {});

    // Antigravity: malformed JSON fails closed with deny on PreToolUse
    const agBad = runDataSecCli(["antigravity", "PreToolUse"], "{not-json", env);
    assert.equal(agBad.exitCode, 0);
    assert.equal(JSON.parse(agBad.stdout!).decision, "deny");

    // Claude PreToolUse denies sensitive arg via hookSpecificOutput
    const clDeny = runDataSecCli(
      ["claude", "PreToolUse"],
      JSON.stringify({ hook_event_name: "PreToolUse", session_id: "s1", tool_name: "Bash", tool_input: { command: "echo 13812345678" } }),
      env,
    );
    assert.equal(clDeny.exitCode, 0);
    assert.equal(JSON.parse(clDeny.stdout!).hookSpecificOutput.permissionDecision, "deny");

    // Codex PostToolUse redacts sensitive output
    const cxPost = runDataSecCli(
      ["codex", "PostToolUse"],
      JSON.stringify({ hook_event_name: "PostToolUse", session_id: "s1", tool_name: "Bash", tool_response: { stdout: "contact 13812345678" } }),
      env,
    );
    assert.equal(cxPost.exitCode, 0);
    assert.equal(JSON.parse(cxPost.stdout!).decision, "block");
    assert.equal(cxPost.stdout!.includes("13812345678"), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
