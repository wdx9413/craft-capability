import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { enabledBuiltinRules, Sanitizer } from "../rules.ts";
import { loadCustomDatasecRules, readPauseState, setPauseState } from "../custom-rules.ts";
import { runDataSecCli } from "../cli.ts";

test("extended CN & international PII rules redact 400 numbers, plates, landlines, SSN, IBAN, and addresses", () => {
  const rules = enabledBuiltinRules("service_400,landline,license_plate,us_ssn,iban,cn_address");
  const s = new Sanitizer(rules, (name) => `[${name.toUpperCase()}]`);
  const sample = [
    "call 400-800-1234 or 010-62345678",
    "plate 京A88888",
    "ssn 123-45-6789",
    "iban GB29NWBK60161331926819",
    "addr 北京市朝阳区望京SOHO1201室",
  ].join(" | ");
  const out = s.text(sample);
  assert.match(out, /\[SERVICE_400\]/);
  assert.match(out, /\[LANDLINE\]/);
  assert.match(out, /\[LICENSE_PLATE\]/);
  assert.match(out, /\[US_SSN\]/);
  assert.match(out, /\[IBAN\]/);
  assert.match(out, /\[CN_ADDRESS\]/);
});

test("declarative .craft/datasec-rules.local.md and TTL auto-resume pause work cleanly", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "craft-ds-custom-"));
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "craft-ds-state-"));
  t.after(() => {
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(stateDir, { recursive: true, force: true });
  });

  fs.mkdirSync(path.join(root, ".craft"), { recursive: true });
  fs.writeFileSync(
    path.join(root, ".craft", "datasec-rules.local.md"),
    "---\nname: corp_emp_id\nenabled: true\npattern: EMP-[0-9]{6}\n---\nRedact internal employee IDs\n",
    "utf8",
  );
  const custom = loadCustomDatasecRules(root);
  assert.equal(custom.length, 1);
  assert.equal(custom[0]!.name, "corp_emp_id");

  const env = { ...process.env, CRAFT_DATASEC_DIR: stateDir };
  const redacted = runDataSecCli(
    ["antigravity", "PreToolUse"],
    JSON.stringify({ conversationId: "c-custom", cwd: root, toolCall: { name: "run_command", args: { CommandLine: "echo EMP-123456" } } }),
    env,
  );
  const redactedObj = JSON.parse(redacted.stdout!);
  assert.equal(redactedObj.decision, undefined);
  assert.equal(redactedObj.overwrite.CommandLine.includes("EMP-123456"), false);
  assert.match(redactedObj.overwrite.CommandLine, /corp_emp_id/);

  // Temporary pause with TTL auto-resumes after expiry
  const paused = runDataSecCli(["pause", "--minutes", "5"], "", env);
  assert.equal(JSON.parse(paused.stdout!).paused, true);
  const allowedWhilePaused = runDataSecCli(
    ["antigravity", "PreToolUse"],
    JSON.stringify({ cwd: root, toolCall: { name: "run_command", args: { CommandLine: "echo EMP-123456" } } }),
    env,
  );
  assert.deepEqual(JSON.parse(allowedWhilePaused.stdout!), {});

  // Force expired check via readPauseState with future timestamp
  const expired = readPauseState(stateDir, Date.now() + 3600_000);
  assert.equal(expired.paused, false);
  assert.equal(expired.autoResumed, true);

  setPauseState(stateDir, true, { ttlMs: 60_000 });
  const resumed = runDataSecCli(["resume"], "", env);
  assert.equal(JSON.parse(resumed.stdout!).paused, false);

  const status = runDataSecCli(["status", "--root", root], "", env);
  assert.ok(JSON.parse(status.stdout!).enabledRules.includes("corp_emp_id"));
});
