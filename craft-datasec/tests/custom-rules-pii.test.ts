import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { digestFiles, recordTrust } from "../../shared/trust.mjs";
import { enabledBuiltinRules, Sanitizer } from "../rules.ts";
import {
  getCustomRulesStatus, isSafeCustomPattern, loadCustomDatasecRules,
  MAX_CUSTOM_RULES, MAX_RULE_FILE_BYTES, readPauseState, setPauseState,
} from "../custom-rules.ts";
import { runDataSecCli } from "../cli.ts";

const TRUST_KIND = "datasec-custom-rules";

test('group prefixes, lazy modifiers, character classes and bounded repetition use the same safety budget', () => {
  for (const pattern of ['(?<=prefix)\\d+', '(?<!skip)foo', '(?<id>[a-z]+?)', '(?:code){2,2}', '(?i:code)', 'a{literal', '[^\\]]+']) {
    assert.equal(isSafeCustomPattern(pattern), true, pattern);
  }
  for (const pattern of ['(?<id>[a-z]+?)+', '(?i:a+){2,}', '(?:a{1,2}){2}', '(a{1,})+', '[unclosed', 'a{1,10000001}']) {
    assert.equal(isSafeCustomPattern(pattern), false, pattern);
  }
});

test('custom rule status evicts old projects and cannot reuse a previous grant', t => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'craft-rules-cache-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const root = path.join(tmp, 'repo');
  const rule = path.join(root, '.craft', 'datasec-rules.md');
  fs.mkdirSync(path.dirname(rule), { recursive: true });
  fs.writeFileSync(rule, '---\nname: local_id\npattern: PROJECT-[0-9]+\n---\n');
  const options = { dataDir: path.join(tmp, 'data') };
  const invalid = { dataDir: 32 as unknown as string };
  const unavailable = getCustomRulesStatus(root, invalid);
  assert.equal(unavailable.reason, 'trust_check_failed');
  assert.equal(unavailable.trusted, false);
  recordTrust(TRUST_KIND, root, digestFiles([rule]), options);
  assert.equal(getCustomRulesStatus(root, options).state, 'active');
  for (let i = 0; i < 256; i++) getCustomRulesStatus(path.join(tmp, String(i)), options);
  fs.unlinkSync(rule);
  assert.equal(getCustomRulesStatus(root).state, 'none');
});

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

test("isSafeCustomPattern rejects nested quantifiers and allows bounded linear patterns", () => {
  for (const evil of ["(a+)+$", "(a*)*", "(a+)*", "(.*)*", "(a?)+", "(a{1,3})+", "((ab)+)+", "(a+){2,}", "(a+)+?"]) {
    assert.equal(isSafeCustomPattern(evil), false, `should reject ${evil}`);
  }
  for (const benign of [
    "sk-live-[A-Za-z0-9]{16,}", "EMP-[0-9]{6}", "(?:[0-9]{4}-){3}[0-9]{4}",
    "(?:https?://)?", "[^\\s]+", "(?:ab|cd)+", "a{99999999}", "", "\\", "[abc",
  ]) {
    assert.equal(isSafeCustomPattern(benign), benign.length > 0 && benign.length <= 1024 && benign !== "a{99999999}" && benign !== "\\" && benign !== "[abc", `unexpected result for ${benign}`);
  }
});

test("declarative custom rules require datasec-custom-rules trust and obey size/flag/ReDoS limits", (t) => {
  // Use the same physical path as process.cwd() when binding trust to the file name.
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "craft-ds-custom-")));
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "craft-ds-state-"));
  t.after(() => {
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(stateDir, { recursive: true, force: true });
  });

  const craftDir = path.join(root, ".craft");
  fs.mkdirSync(craftDir, { recursive: true });
  const ruleFile = path.join(craftDir, "datasec-rules.local.md");
  const ruleContent = "---\nname: corp_emp_id\nenabled: true\npattern: EMP-[0-9]{6}\n---\nRedact internal employee IDs\n";
  fs.writeFileSync(ruleFile, ruleContent, "utf8");
  const digest = digestFiles([ruleFile]);

  // Untrusted: rules are ignored, status reports the digest and trust hint.
  assert.equal(loadCustomDatasecRules(root, { dataDir: stateDir }).length, 0);
  let status = getCustomRulesStatus(root, { dataDir: stateDir });
  assert.equal(status.state, "untrusted");
  assert.equal(status.trusted, false);
  assert.equal(status.count, 0);
  assert.equal(status.digest, digest);
  assert.match(status.hint ?? "", /datasec-custom-rules/u);
  assert.match(status.hint ?? "", /trust.mjs/u);
  assert.ok(status.hint?.includes(digest));
  assert.deepEqual(status.files, [".craft/datasec-rules.local.md"]);
  assert.deepEqual(getCustomRulesStatus(root), status);

  const env = { ...process.env, CRAFT_DATASEC_DIR: stateDir, CRAFT_DATA_DIR: stateDir };
  const untrustedRun = runDataSecCli(
    ["antigravity", "PreToolUse"],
    JSON.stringify({ conversationId: "c-custom", cwd: root, toolCall: { name: "run_command", args: { CommandLine: "echo EMP-123456" } } }),
    env,
  );
  assert.deepEqual(JSON.parse(untrustedRun.stdout!), {});
  const cwd = process.cwd();
  process.chdir(root);
  try {
    assert.equal(JSON.parse(runDataSecCli(["rules"], "", env).stdout!).customRules.state, "untrusted");
  } finally {
    process.chdir(cwd);
  }

  // Trust the exact digest: rules become active.
  recordTrust(TRUST_KIND, root, digest, { dataDir: stateDir });
  const custom = loadCustomDatasecRules(root, { dataDir: stateDir });
  assert.equal(custom.length, 1);
  assert.equal(custom[0]!.name, "corp_emp_id");
  status = getCustomRulesStatus(root);
  assert.equal(status.state, "active");
  assert.equal(status.trusted, true);
  assert.equal(status.count, 1);
  assert.equal(status.reason, "trusted_digest");

  const redacted = runDataSecCli(
    ["antigravity", "PreToolUse"],
    JSON.stringify({ conversationId: "c-custom", cwd: root, toolCall: { name: "run_command", args: { CommandLine: "echo EMP-123456" } } }),
    env,
  );
  const redactedObj = JSON.parse(redacted.stdout!);
  assert.equal(redactedObj.decision, undefined);
  assert.equal(redactedObj.overwrite.CommandLine.includes("EMP-123456"), false);
  assert.match(redactedObj.overwrite.CommandLine, /corp_emp_id/);

  // Any edit invalidates the digest and immediately disables the rules.
  fs.writeFileSync(ruleFile, ruleContent + "extra\n", "utf8");
  assert.equal(loadCustomDatasecRules(root, { dataDir: stateDir }).length, 0);
  assert.equal(getCustomRulesStatus(root).state, "untrusted");
  fs.writeFileSync(ruleFile, ruleContent, "utf8");
  assert.equal(loadCustomDatasecRules(root, { dataDir: stateDir }).length, 1);

  // Status surfaces in rules / doctor / status commands (all evaluated from the repo root).
  process.chdir(root);
  try {
    for (const cmd of ["rules", "doctor"] as const) {
      const output = JSON.parse(runDataSecCli([cmd], "", env).stdout!);
      assert.equal(output.customRules.state, "active");
      assert.equal(output.customRules.count, 1);
      assert.equal(output.customRules.digest, digest);
    }
    const statusOut = JSON.parse(runDataSecCli(["status", "--root", root], "", env).stdout!);
    assert.ok(statusOut.enabledRules.includes("corp_emp_id"));
    assert.equal(statusOut.customRules.state, "active");
  } finally {
    process.chdir(cwd);
  }

  // Unsafe flags, nested quantifiers, oversized files and symlinks are skipped even after trust.
  const unsafeFile = path.join(craftDir, "datasec-rules", "unsafe.md");
  fs.mkdirSync(path.dirname(unsafeFile), { recursive: true });
  fs.writeFileSync(unsafeFile, [
    "---\nname: re_dos\nenabled: true\npattern: (a+)+$\n---",
    "---\nname: bad_flags\nenabled: true\npattern: abc\nflags: gim\n---",
    "---\nname: weird_flags\nenabled: true\npattern: abc\nflags: ii\n---",
    "---\nname: multi_line\nenabled: true\npattern: abc\nflags: m\n---",
    "---\nname: valid_iu\nenabled: true\npattern: SECRET-[0-9]{4}\nflags: ui\n---",
  ].join("\n"), "utf8");
  const oversized = path.join(craftDir, "datasec-rules", "huge.md");
  fs.writeFileSync(oversized, "---\nname: huge\nenabled: true\npattern: HUGE\n---\n" + "x".repeat(MAX_RULE_FILE_BYTES));
  const link = path.join(craftDir, "datasec-rules", "linked.md");
  fs.symlinkSync(unsafeFile, link);

  const combinedDigest = digestFiles([ruleFile, unsafeFile]);
  recordTrust(TRUST_KIND, root, combinedDigest, { dataDir: stateDir });
  const filtered = loadCustomDatasecRules(root, { dataDir: stateDir });
  assert.deepEqual(filtered.map(rule => rule.name), ["corp_emp_id", "valid_iu"]);
  assert.equal(filtered[1]!.flags, "iu");
  status = getCustomRulesStatus(root);
  assert.equal(status.state, "active");
  assert.equal(status.rejectedRules, 4);
  assert.equal(status.skippedFiles, 1);
  assert.equal(status.digest, combinedDigest);

  // Rule count is capped at MAX_CUSTOM_RULES and sets truncated.
  const many = Array.from({ length: MAX_CUSTOM_RULES + 5 }, (_, i) =>
    `---\nname: bulk_${i}\nenabled: true\npattern: BULK-${i}-[0-9]{2}\n---`).join("\n\n");
  const capFile = path.join(craftDir, "datasec-rules", "many.md");
  fs.writeFileSync(capFile, many, "utf8");
  const capDigest = digestFiles([ruleFile, unsafeFile, capFile]);
  recordTrust(TRUST_KIND, root, capDigest, { dataDir: stateDir });
  const capped = loadCustomDatasecRules(root, { dataDir: stateDir });
  assert.equal(capped.length, MAX_CUSTOM_RULES);
  assert.equal(getCustomRulesStatus(root).truncated, true);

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
});

test("project rule budget is cumulative in bytes and only the approved snapshot is parsed", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "craft-ds-budget-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const options = { dataDir: path.join(root, "private") };
  const dir = path.join(root, ".craft");
  fs.mkdirSync(dir);
  const local = path.join(dir, "datasec-rules.local.md");
  const shared = path.join(dir, "datasec-rules.md");
  const first = "---\nname: local_id\npattern: ID-[0-9]{4}\n---\n" + "文".repeat(11000);
  const second = "---\nname: team_id\npattern: TEAM-[0-9]{4}\n---\n";
  fs.writeFileSync(local, first);
  fs.writeFileSync(shared, second.padEnd(MAX_RULE_FILE_BYTES - Buffer.byteLength(first)));
  const digest = digestFiles([local, shared]);
  recordTrust(TRUST_KIND, root, digest, options);
  assert.deepEqual(loadCustomDatasecRules(root, options).map(rule => rule.name), ["local_id", "team_id"]);
  assert.equal(getCustomRulesStatus(root).digest, digest);

  fs.appendFileSync(shared, "!");
  recordTrust(TRUST_KIND, root, digestFiles([local, shared]), options);
  assert.deepEqual(loadCustomDatasecRules(root, options), []);
  const status = getCustomRulesStatus(root);
  assert.equal(status.state, "rejected");
  assert.equal(status.reason, "total_size_exceeded");
  assert.equal(status.count, 0);
  assert.equal(status.skippedFiles, 2);

  fs.writeFileSync(shared, "---\nname: password\npattern: PROJECT-[0-9]{2}\n---\n");
  recordTrust(TRUST_KIND, root, digestFiles([local, shared]), options);
  const active = JSON.parse(runDataSecCli(["status", "--root", root], "", { CRAFT_DATA_DIR: options.dataDir, CRAFT_DATASEC_DIR: options.dataDir }).stdout!);
  assert.deepEqual(active.enabledRules, ["phone", "email", "local_id"]);
  assert.equal(active.customRules.rejectedRules, 1);
});

test("failed descriptor validation and short reads never authorize partial rules", t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "craft-ds-read-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const options = { dataDir: path.join(root, "private") };
  const file = path.join(root, ".craft", "datasec-rules.md");
  fs.mkdirSync(path.dirname(file));
  fs.writeFileSync(file, "---\nname: team_id\npattern: TEAM-[0-9]{4}\n---\n");
  recordTrust(TRUST_KIND, root, digestFiles([file]), options);
  const assertRejected = () => {
    assert.deepEqual(loadCustomDatasecRules(root, options), []);
    assert.equal(getCustomRulesStatus(root).reason, "rule_read_failed");
    assert.equal(getCustomRulesStatus(root).trusted, false);
  };
  const descriptor = t.mock.method(fs, "fstatSync", () => ({ isFile: () => false }));
  assertRejected();
  descriptor.mock.restore();
  const short = t.mock.method(fs, "readSync", () => 0);
  assertRejected();
  short.mock.restore();
  const read = fs.readSync;
  const change = t.mock.method(fs, "readSync", (fd: number, bytes: Buffer) => {
    const size = read(fd, bytes);
    fs.writeFileSync(file, "---\nname: changed\npattern: CHANGED\n---\n");
    return size;
  });
  assert.deepEqual(loadCustomDatasecRules(root, options).map(rule => rule.name), ["team_id"]);
  change.mock.restore();
  assert.deepEqual(loadCustomDatasecRules(root, options), []);
  assert.equal(getCustomRulesStatus(root).state, "untrusted");
});

test("custom rules ignore empty and oversized files and require a recorded digest even in tests", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "craft-ds-status-"));
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "craft-ds-status-state-"));
  t.after(() => {
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(stateDir, { recursive: true, force: true });
  });
  assert.equal(getCustomRulesStatus(undefined, { dataDir: stateDir }).state, "none");
  assert.equal(getCustomRulesStatus(root, { dataDir: stateDir }).reason, "no_custom_rules");
  const craftDir = path.join(root, ".craft");
  fs.mkdirSync(craftDir);
  fs.writeFileSync(path.join(craftDir, "datasec-rules.local.md"), "x".repeat(MAX_RULE_FILE_BYTES + 1), "utf8");
  const oversizedOnly = getCustomRulesStatus(root, { dataDir: stateDir });
  assert.equal(oversizedOnly.state, "none");
  assert.equal(oversizedOnly.skippedFiles, 1);
  assert.equal(loadCustomDatasecRules(root, { dataDir: stateDir }).length, 0);

  const previous = process.env.CRAFT_TRUST_ALL;
  process.env.CRAFT_TRUST_ALL = "1";
  try {
    const rulePath = path.join(craftDir, "datasec-rules.local.md");
    fs.writeFileSync(rulePath, "---\nname: env_rule\nenabled: true\npattern: ENV-[0-9]{4}\n---\n", "utf8");
    assert.deepEqual(loadCustomDatasecRules(root, { dataDir: stateDir }), []);
    recordTrust(TRUST_KIND, root, digestFiles([rulePath]), { dataDir: stateDir });
    assert.deepEqual(loadCustomDatasecRules(root, { dataDir: stateDir }).map(rule => rule.name), ['env_rule']);
  } finally {
    if (previous === undefined) delete process.env.CRAFT_TRUST_ALL;
    else process.env.CRAFT_TRUST_ALL = previous;
  }

  // Trusted files whose rules are all invalid report rejected/empty.
  const rulePath = path.join(craftDir, "datasec-rules.local.md");
  fs.writeFileSync(rulePath, "---\nname: bad\nenabled: true\npattern: (a+)+$\n---\n\n---\nname: broken\nenabled: true\npattern: (\n---\n", "utf8");
  const d = digestFiles([rulePath]);
  recordTrust(TRUST_KIND, root, d, { dataDir: stateDir });
  assert.deepEqual(loadCustomDatasecRules(root, { dataDir: stateDir }), []);
  const rejected = getCustomRulesStatus(root);
  assert.equal(rejected.state, "rejected");
  assert.equal(rejected.rejectedRules, 2);
  fs.writeFileSync(rulePath, "# no frontmatter rules here\n", "utf8");
  recordTrust(TRUST_KIND, root, digestFiles([rulePath]), { dataDir: stateDir });
  assert.deepEqual(loadCustomDatasecRules(root, { dataDir: stateDir }), []);
  assert.equal(getCustomRulesStatus(root).state, "empty");
});
