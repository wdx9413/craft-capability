import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { blank, blankResult, FAILURE, handleHook, hidden, MODES, notice, type Event, type HookInput, type Host, type Mode } from "../hook.ts";
import { DEFAULT_RULES, EXTENDED_RULES, MAX_SCAN_CHARS, TOKEN_PREFIX, type Json, type Rule } from '../rules.ts';
import { TokenVault } from "../vault.ts";

const PHONE = ["138", "1234", "5678"].join("");
const EMAIL = ["user", "example.com"].join(String.fromCharCode(64));
const TOKEN = new RegExp(`\\[${TOKEN_PREFIX}[a-z0-9_]+_[a-f0-9]{32}\\]`, "gu");

function fixture(): { root: string; close(): void } {
  const temp = mkdtempSync(join(tmpdir(), "craft-datasec-hook-"));
  return { root: join(temp, "vault"), close() { rmSync(temp, { recursive: true, force: true }); } };
}

function sessionDirectory(root: string, session: string): string {
  return join(root, createHash("sha256").update(session).digest("hex"));
}

function run(host: Host, event: Event, input: HookInput, root: string, rules: readonly Rule[] = DEFAULT_RULES, mode: Mode = "silent"): Record<string, any> {
  return handleHook(host, event, { hook_event_name: event, session_id: "fixture-session", ...input }, root, rules, mode) as Record<string, any>;
}

test('UserPromptSubmit never blocks prompts and creates no vault', () => {
  const f = fixture();
  try {
    assert.deepEqual(run('claude', 'UserPromptSubmit', { prompt: PHONE }, f.root), {});
    assert.deepEqual(run('claude', 'UserPromptSubmit', { prompt: `## On Behalf Of\nYou are acting on behalf of **Alice** (${EMAIL})` }, f.root), {});
    assert.deepEqual(run('codex', 'UserPromptSubmit', { hook_event_name: 'wrong' }, f.root, []), {});
    assert.equal(existsSync(f.root), false);
  } finally {
    f.close();
  }
});

test("SessionEnd removes that host's session mappings and nothing else", () => {
  const f = fixture();
  try {
    run("claude", "PostToolUse", { tool_response: { stdout: PHONE } }, f.root);
    run("codex", "PostToolUse", { tool_response: { stdout: PHONE } }, f.root);
    const claude = sessionDirectory(join(f.root, "claude"), "fixture-session");
    const codex = sessionDirectory(join(f.root, "codex"), "fixture-session");
    assert.equal(existsSync(claude), true);
    assert.deepEqual(run("claude", "SessionEnd", {}, f.root), {});
    assert.equal(existsSync(claude), false);
    assert.equal(existsSync(codex), true);
    assert.deepEqual(run("claude", "SessionEnd", { session_id: undefined }, f.root), {});
  } finally { f.close(); }
});

test("hidden and blank produce closed host-shaped fallbacks", () => {
  const replacement = { stdout: "safe" };
  assert.deepEqual(hidden("claude", "why", replacement), {
    systemMessage: "why",
    hookSpecificOutput: { hookEventName: "PostToolUse", updatedToolOutput: replacement },
  });
  assert.deepEqual(hidden("codex", "why", replacement), {
    decision: "block",
    reason: JSON.stringify(replacement),
    systemMessage: "why",
  });
  assert.deepEqual(blankResult({
    text: "text",
    image: "image",
    base64: "base64",
    file: "file",
    resource: "resource",
    tool_result: "tool_result",
    other: "secret",
    number: Number(PHONE),
    flag: false,
    nil: null,
    list: ["text", "secret", 3],
    "bad key": { inner: "secret" },
  }), {
    text: "text",
    image: "image",
    base64: "base64",
    file: "file",
    resource: "resource",
    tool_result: "tool_result",
    other: "",
    number: 0,
    flag: false,
    nil: null,
    list: ["text", "", 0],
    hidden_11: { inner: "" },
  });
  assert.equal(blank(true), true);
  let deep: Json = PHONE;
  for (let index = 0; index < 70; index += 1) deep = index % 2 === 0 ? { child: deep } : [deep];
  assert(!JSON.stringify(blankResult(deep)).includes(PHONE));
});

test("PreToolUse auto-redacts sensitive arguments in place without denying", () => {
  const f = fixture();
  try {
    const claude = run("claude", "PreToolUse", { tool_name: "Bash", tool_input: { command: `echo ${PHONE}` } }, f.root);
    assert.equal(claude.hookSpecificOutput.permissionDecision, undefined);
    assert.equal(claude.hookSpecificOutput.updatedInput.command.includes(PHONE), false);
    assert.match(claude.hookSpecificOutput.updatedInput.command, /^echo \[CRAFT_DATASEC_phone_/);

    const codex = run("codex", "PreToolUse", { tool_name: "mcp__remote__send", tool_input: { nested: [PHONE, EMAIL] } }, f.root);
    assert.equal(codex.hookSpecificOutput.permissionDecision, "allow");
    assert.equal(JSON.stringify(codex.hookSpecificOutput.updatedInput).includes(PHONE), false);
    assert.equal(JSON.stringify(codex.hookSpecificOutput.updatedInput).includes(EMAIL), false);
  } finally {
    f.close();
  }
});

test("PreToolUse auto-redacts and emits systemMessage in notify and ask modes without blocking", () => {
  const f = fixture();
  try {
    for (const mode of ["notify", "ask"] as const) {
      const claude = run("claude", "PreToolUse", { tool_name: "Bash", tool_input: { command: `echo ${PHONE}` } }, f.root, DEFAULT_RULES, mode);
      assert.equal(claude.hookSpecificOutput.permissionDecision, undefined, mode);
      assert.equal(claude.hookSpecificOutput.updatedInput.command.includes(PHONE), false, mode);
      assert.match(claude.systemMessage, new RegExp(`模式=${mode}`, "u"));
      const codex = run("codex", "PreToolUse", { tool_name: "Bash", tool_input: { command: `echo ${PHONE}` } }, f.root, DEFAULT_RULES, mode);
      assert.equal(codex.hookSpecificOutput.permissionDecision, "allow", mode);
      assert.equal(codex.hookSpecificOutput.updatedInput.command.includes(PHONE), false, mode);
    }
    const log = join(f.root, "notify-log.jsonl");
    assert.equal(existsSync(log), true);
  } finally { f.close(); }
});

test('binary Read targets continue without blocking', () => {
  const f = fixture();
  try {
    const payloads: Array<[string, Json | undefined]> = [
      ["Read", undefined], ["Read", null], ["Read", []], ["Read", "text"], ["Read", {}],
      ["Read", { file_path: 42 }], ["Read", { file_path: "safe.java" }], ["Read", { file_path: "notes.txt" }],
      ["", {}], ["Write", { file_path: "plain.md" }],
    ];
    for (const [tool_name, tool_input] of payloads) {
      assert.deepEqual(run("claude", "PreToolUse", { tool_name, tool_input }, f.root), {});
    }
    for (const path of ['data.XLSX', 'archive .ZIP', 'clip.mp4', 'sound.WAV', 'report.pdf', 'draft.docx', 'fixture.png']) {
      const payload = { hook_event_name: 'PreToolUse', tool_name: 'Read', tool_input: { file_path: path } };
      assert.deepEqual(handleHook('codex', 'PreToolUse', payload, f.root, DEFAULT_RULES, 'silent', {}), {});
      assert.deepEqual(handleHook('codex', 'PreToolUse', payload, f.root, DEFAULT_RULES, 'silent', { CRAFT_DATASEC_ATTACHMENTS: 'on' }), {});
    }
  } finally {
    f.close();
  }
});

test("a literal placeholder prefix is never blocked for any tool", () => {
  const f = fixture();
  try {
    const literal = `${"["}${TOKEN_PREFIX}phone_broken`;
    for (const tool of ["Read", "Grep", "Glob", "LS", "WebFetch", "WebSearch", "Bash"]) {
      assert.deepEqual(run("claude", "PreToolUse", { tool_name: tool, tool_input: { query: literal } }, f.root), {}, tool);
    }
  } finally { f.close(); }
});

test("PostToolUse sanitizes values, flushes once and restores only through local edit tools", () => {
  const f = fixture();
  try {
    const response: Json = { type: "text", stdout: `call ${PHONE}`, count: 2, nested: [PHONE, { password: "hunter2" }] };
    const posted = run('codex', 'PostToolUse', { tool_name: 'Bash', tool_response: response }, f.root, EXTENDED_RULES);
    assert.equal(posted.systemMessage, undefined, "silent mode stays quiet");
    const safe = JSON.parse(posted.reason) as Json;
    const serialized = JSON.stringify(safe);
    assert(!serialized.includes(PHONE));
    const tokens = [...new Set(serialized.match(TOKEN) ?? [])];
    assert(!serialized.includes('hunter2'));
    assert.equal(tokens.length, 2);
    const token = tokens[0];
    const database = sessionDirectory(join(f.root, "codex"), "fixture-session");
    assert(!existsSync(join(database, "mappings.sqlite")));
    assert(readdirSync(database).some(name => name.endsWith(".jsonl")));

    const cwd = join(f.root, 'codex');
    const file_path = 'fixture.txt';
    for (const invalid of ['../outside', 'https://example.invalid', token, '']) {
      // Invalid local edit targets never restore tokens, and never block execution.
      assert.deepEqual(run('codex', 'PreToolUse', { cwd, tool_name: 'Write', tool_input: { content: token, file_path: invalid } }, f.root), {});
    }
    writeFileSync(join(cwd, file_path), 'fixture');
    const unknown = "[" + TOKEN_PREFIX + "unknown]";
    const localWrite = (content: string) => run("codex", "PreToolUse", {
      cwd, tool_name: "Write", tool_input: { file_path, content },
    }, f.root);
    const rejected = localWrite(unknown);
    assert.equal(rejected.hookSpecificOutput, undefined);
    assert.match(rejected.systemMessage, /脱敏失败/);
    const invalidTargets: Record<string, Json>[] = [{ notebook_path: file_path, file_path }, { notebook_path: file_path + '/nested' }];
    for (const fields of invalidTargets) {
      assert.deepEqual(run('codex', 'PreToolUse', { cwd, tool_name: 'NotebookEdit', tool_input: { ...fields, content: token } }, f.root), {});
    }
    const edit = run('codex', 'PreToolUse', {
      cwd,
      tool_name: 'Edit',
      tool_input: { file_path, old_string: `old ${token}`, new_string: [token, { [token]: token }] },
    }, f.root);
    assert.equal(edit.hookSpecificOutput.permissionDecision, "allow");
    assert.deepEqual(edit.hookSpecificOutput.updatedInput, { file_path, old_string: `old ${PHONE}`, new_string: [PHONE, { [PHONE]: PHONE }] });
    for (const tool of ['Write', 'MultiEdit', 'NotebookEdit']) {
      assert.equal(run('codex', 'PreToolUse', { cwd, tool_name: tool, tool_input: { file_path, content: token } }, f.root)
        .hookSpecificOutput.updatedInput.content, PHONE, tool);
    }
    // Non-edit tools never restore placeholders and never block execution.
    assert.deepEqual(run("codex", "PreToolUse", { tool_name: "Bash", tool_input: { command: token } }, f.root), {});
    assert.deepEqual(run("codex", "PreToolUse", { tool_input: { content: token } }, f.root), {});
    assert.deepEqual(run("codex", "PreToolUse", { tool_name: "Write", tool_input: { content: `${"["}${TOKEN_PREFIX}unknown]` } }, f.root), {});
    const scalars = run("codex", "PreToolUse", {
      cwd,
      tool_name: 'Write',
      tool_input: { file_path, content: token, count: 2, enabled: true, nested: null },
    }, f.root);
    assert.deepEqual(scalars.hookSpecificOutput.updatedInput, { file_path, content: PHONE, count: 2, enabled: true, nested: null });

    const second = run("codex", "PostToolUse", { tool_name: "Bash", tool_response: { stdout: `again ${PHONE}` } }, f.root);
    assert.equal(second.decision, "block");
    assert.match(JSON.parse(second.reason).stdout, /again /u);
    assert(!second.reason.includes(PHONE));

    const restored = new TokenVault(f.root, "fixture-session", "codex");
    try {
      const postedToken = run("claude", "PostToolUse", { tool_response: { stdout: PHONE } }, f.root)
        .hookSpecificOutput.updatedToolOutput.stdout as string;
      restored.flush();
      const foreign = run("codex", "PostToolUse", { tool_response: { stdout: PHONE } }, f.root);
      assert.equal(foreign.decision, "block");
      const forged = postedToken.replace(new RegExp(`\\[${TOKEN_PREFIX}phone_[a-f0-9]{32}\\]`, "u"),
        `[${TOKEN_PREFIX}phone_${"e".repeat(32)}]`);
      const unconsumed = run("claude", "PostToolUse", { tool_response: `${PHONE} ${forged} ${forged}` }, f.root);
      assert.match(unconsumed.hookSpecificOutput.updatedToolOutput, /eeee/u);
    } finally {
      restored.close();
    }
  } finally {
    f.close();
  }
});

test("a forged token shape in tool output does not hide the phone beside it", () => {
  const f = fixture();
  try {
    const forged = `[${TOKEN_PREFIX}phone_${"0".repeat(32)}]`;
    const posted = run("claude", "PostToolUse", { tool_response: { stdout: `${forged} ${PHONE}` } }, f.root);
    assert(!posted.hookSpecificOutput.updatedToolOutput.stdout.includes(PHONE));
  } finally { f.close(); }
});

test("notify mode reports the hit and still redacts", () => {
  const f = fixture();
  try {
    const posted = run("claude", "PostToolUse", { tool_response: { stdout: PHONE } }, f.root, DEFAULT_RULES, "notify");
    assert.match(posted.systemMessage, /模式=notify/u);
    assert(!posted.hookSpecificOutput.updatedToolOutput.stdout.includes(PHONE));
    const log = join(f.root, "notify-log.jsonl");
    assert.equal(existsSync(log), true);
    const entry = JSON.parse(readFileSync(log, "utf8").trim().split("\n").at(-1)!);
    assert.equal(entry.mode, "notify");
    assert.deepEqual(entry.rules, ["phone"]);
    assert(!JSON.stringify(entry).includes(PHONE));
  } finally { f.close(); }
});

test('ask mode requires a reviewed digest plus a current per-task local edit scope', () => {
  const f = fixture();
  try {
    const posted = run("claude", "PostToolUse", { tool_response: { stdout: PHONE } }, f.root, DEFAULT_RULES, "ask");
    assert.match(posted.systemMessage, /craft datasec review/u);
    assert(!posted.hookSpecificOutput.updatedToolOutput.stdout.includes(PHONE));
    const codex = run("codex", "PostToolUse", { tool_response: { stdout: PHONE } }, f.root, DEFAULT_RULES, "ask");
    assert.equal(codex.decision, "block");
    assert(!codex.reason.includes(PHONE));

    const log = join(f.root, "notify-log.jsonl");
    const entries = readFileSync(log, "utf8").trim().split("\n").map(line => JSON.parse(line));
    const entry = entries.find(item => item.host === "claude")!;
    assert.equal(entry.mode, "ask");
    assert.match(entry.session_hash, /^[a-f0-9]{64}$/u);
    assert.equal(entry.hits.length, 1);
    assert.equal(entry.hits[0].rule, "phone");
    assert.match(entry.hits[0].digest, /^[a-f0-9]{32}$/u);
    assert(!JSON.stringify(entry).includes(PHONE));

    // Session review alone must not grant access to a model or command; PreToolUse auto-redacts instead of blocking.
    TokenVault.allowDigest(f.root, "claude", entry.session_hash, entry.hits[0].rule, entry.hits[0].digest);
    const again = run("claude", "PostToolUse", { tool_response: { stdout: `call ${PHONE}` } }, f.root, DEFAULT_RULES, "ask");
    assert.ok(!JSON.stringify(again).includes(PHONE));
    const redactedCmd = run("claude", "PreToolUse", { tool_name: "Bash", tool_input: { command: `echo ${PHONE}` } }, f.root, DEFAULT_RULES, "ask");
    assert.equal(redactedCmd.hookSpecificOutput.permissionDecision, undefined);
    assert.ok(!redactedCmd.hookSpecificOutput.updatedInput.command.includes(PHONE));
    const scope = { task: 'a', target: join(realpathSync(f.root), 'test.txt'), rule: 'phone', until: Date.now() + 60000 };
    const edit = (change: object, overrides: object = {}) => handleHook('claude', 'PreToolUse', {
      cwd: f.root,
      tool_name: 'Edit',
      hook_event_name: 'PreToolUse',
      session_id: 'fixture-session',
      tool_input: { file_path: 'test.txt', new_string: PHONE },
      ...overrides,
    }, f.root, DEFAULT_RULES, 'ask', { SC_TASK_ID: 'a', CRAFT_DATASEC_EDIT_SCOPE: JSON.stringify({ ...scope, ...change }) });
    assert.deepEqual(edit({}), {});
    assert.notDeepEqual(edit({}, { tool_name: undefined }), {});
    assert.notDeepEqual(edit({}, { session_id: undefined }), {});
    assert.deepEqual(edit({}, { tool_input: { notebook_path: 'test.txt', new_string: PHONE } }), {});
    for (const change of [{ rule: 'email' }, { until: 1 }, { task: 'b' }, { target: 'other' }]) {
      assert.notDeepEqual(edit(change), {});
    }
    // A different value is still intercepted.
    const other = ["139", "8765", "4321"].join("");
    assert.match(run("claude", "PostToolUse", { tool_response: { stdout: other } }, f.root, DEFAULT_RULES, "ask").systemMessage, /craft datasec review/u);
    // Approvals are per session: another session is unaffected.
    const foreign = handleHook("claude", "PostToolUse", { hook_event_name: "PostToolUse", session_id: "other-session", tool_response: { stdout: PHONE } }, f.root, DEFAULT_RULES, "ask") as Record<string, any>;
    assert.match(foreign.systemMessage, /craft datasec review/u);
  } finally { f.close(); }
});

test("silent mode ignores approvals and still auto-redacts without denying", () => {
  const f = fixture();
  try {
    const vault = new TokenVault(f.root, "fixture-session", "claude");
    const { digest } = { digest: vault.digest("phone", PHONE) };
    const hash = vault.sessionHash;
    vault.close();
    TokenVault.allowDigest(f.root, "claude", hash, "phone", digest);
    const res = run("claude", "PreToolUse", { tool_name: "Bash", tool_input: { command: PHONE } }, f.root);
    assert.equal(res.hookSpecificOutput.permissionDecision, undefined);
    assert.ok(!res.hookSpecificOutput.updatedInput.command.includes(PHONE));
  } finally { f.close(); }
});

test("PreToolUse without a session still auto-redacts via stateless fallback without creating vault state", () => {
  const f = fixture();
  try {
    const redacted = run("claude", "PreToolUse", { session_id: undefined, tool_name: "Bash", tool_input: { command: PHONE } }, f.root, DEFAULT_RULES, "ask");
    assert.equal(redacted.hookSpecificOutput.permissionDecision, undefined);
    assert.equal(redacted.hookSpecificOutput.updatedInput.command, "[REDACTED]");
    assert.equal(existsSync(join(f.root, "claude")), false);
  } finally { f.close(); }
});

test("silent mode stays quiet and writes no diagnostics", () => {
  const f = fixture();
  try {
    const posted = run("claude", "PostToolUse", { tool_response: { stdout: PHONE } }, f.root);
    const cwd = join(f.root, "claude");
    writeFileSync(join(cwd, "note.txt"), "fixture");
    const edit = run("claude", "PreToolUse", {cwd, tool_name: "Write",
      tool_input: {file_path: "note.txt", content: posted.hookSpecificOutput.updatedToolOutput.stdout}}, f.root);
    assert.equal(edit.hookSpecificOutput.updatedInput.content, PHONE);
    assert.equal(edit.hookSpecificOutput.permissionDecision, undefined);
    assert.equal(posted.systemMessage, undefined, "silent mode emits no user-facing notice");
    assert.equal(existsSync(join(f.root, "notify-log.jsonl")), false);
  } finally { f.close(); }
});

test("every mode keeps the raw value out of the model-visible output", () => {
  for (const mode of MODES) {
    const f = fixture();
    try {
      const claude = run("claude", "PostToolUse", { tool_response: { stdout: `${PHONE} ${EMAIL}` } }, f.root, DEFAULT_RULES, mode);
      const claudeOut = JSON.stringify(claude);
      assert(!claudeOut.includes(PHONE), `${mode}: Claude output leaks the phone`);
      assert(!claudeOut.includes(EMAIL), `${mode}: Claude output leaks the email`);
      const codex = run("codex", "PostToolUse", { tool_response: { stdout: `${PHONE} ${EMAIL}` } }, f.root, DEFAULT_RULES, mode);
      assert(!JSON.stringify(codex).includes(PHONE), `${mode}: Codex output leaks the phone`);
      assert(!JSON.stringify(codex).includes(EMAIL), `${mode}: Codex output leaks the email`);
    } finally { f.close(); }
  }
});

test("notice names categories without values and only points at review where it works", () => {
  for (const mode of MODES) {
    const text = notice(mode, 2, ["phone", "email"]);
    assert.match(text, /phone、email/u);
    assert(!text.includes(PHONE));
  }
  assert.match(notice("ask", 1, []), /敏感内容/u);
  assert.match(notice("notify", 1, ["phone"]), /模式=notify/u);
  assert.match(notice("ask", 1, ["phone"]), /craft datasec review/u);
  assert.match(notice("ask", 1, ["phone"], false), /已按脱敏结果继续/u);
  assert.doesNotMatch(notice("ask", 1, ["email"], false), /craft datasec review/u);
});

test("a tool result with only email has nothing to review and says so", () => {
  const f = fixture();
  try {
    const posted = run("claude", "PostToolUse", { tool_response: { stdout: EMAIL } }, f.root, DEFAULT_RULES, "ask");
    assert(!JSON.stringify(posted).includes(EMAIL));
    assert.doesNotMatch(posted.systemMessage, /craft datasec review/u);
    const log = JSON.parse(readFileSync(join(f.root, "notify-log.jsonl"), "utf8").trim().split("\n").at(-1)!);
    assert.equal(log.hits, undefined, "an unmapped email hit records no reviewable digest");
  } finally { f.close(); }
});

test("safe results and results without PII are returned unchanged", () => {
  const f = fixture();
  try {
    assert.deepEqual(run("claude", "PostToolUse", { tool_response: "nothing sensitive" }, f.root), {});
    assert.deepEqual(run("codex", "PostToolUse", { tool_response: { stdout: "still safe" } }, f.root), {});
    assert.deepEqual(run("codex", "PostToolUse", { tool_response: null }, f.root), {});
  } finally {
    f.close();
  }
});

test("event mismatch, missing results, and unwritable vaults continue cleanly without blocking", () => {
  const f = fixture();
  const temp = join(f.root, "..");
  try {
    assert.deepEqual(run("claude", "PreToolUse", { hook_event_name: "PostToolUse", tool_input: { command: PHONE } }, f.root), {});
    assert.deepEqual(run("codex", "PostToolUse", {}, f.root), {});

    // Missing session_id falls back to stateless redaction instead of stopping
    const stateless = run("claude", "PostToolUse", { session_id: undefined, tool_response: { stdout: PHONE, count: 12 } }, f.root);
    assert.equal(stateless.continue, undefined);
    assert.equal(stateless.hookSpecificOutput.updatedToolOutput.stdout, "[REDACTED]");
    assert.equal(stateless.hookSpecificOutput.updatedToolOutput.count, 12);

    // Invalid empty rules fail open with a visible non-blocking failure notice
    assert.deepEqual(run("claude", "PostToolUse", { tool_response: PHONE }, f.root, []), { systemMessage: FAILURE });

    // Unwritable vault falls back to stateless redaction instead of stopping
    const blockedRoot = join(temp, "not-a-directory");
    writeFileSync(blockedRoot, "x");
    const redacted = run("claude", "PostToolUse", { tool_response: { stdout: PHONE } }, blockedRoot);
    assert.equal(redacted.continue, undefined);
    assert.equal(redacted.hookSpecificOutput.updatedToolOutput.stdout, "[REDACTED]");
    assert.deepEqual(run('claude', 'PreToolUse', { cwd: temp, tool_name: 'Edit', tool_input: { file_path: 'note.txt', content: `${'['}${TOKEN_PREFIX}phone_broken]` } }, blockedRoot), {});
  } finally {
    f.close();
  }
});

test("pending tokens can be flushed when an existing vault already holds other mappings", () => {
  const f = fixture();
  try {
    const vault = new TokenVault(f.root, "fixture-session", "codex");
    vault.token("identity", ["110105", "19900307", "6754"].join(""));
    vault.flush();
    vault.close();
    const posted = run("codex", "PostToolUse", { tool_response: { stdout: PHONE } }, f.root);
    assert.equal(posted.decision, "block");
    assert.equal(readdirSync(sessionDirectory(join(f.root, "codex"), "fixture-session")).filter(name => name.startsWith(".write-")).length, 0);
  } finally {
    f.close();
  }
});


test("session mappings remain available for a resumed session", () => {
  const f = fixture();
  try {
    run("codex", "PostToolUse", {tool_response: PHONE}, f.root);
    const directory = sessionDirectory(join(f.root, "codex"), "fixture-session");
    assert.equal(existsSync(directory), true);
    assert.deepEqual(run("codex", "UserPromptSubmit", { prompt: "resume" }, f.root), {});
    assert.equal(existsSync(directory), true);
  } finally { f.close(); }
});

test("UserPromptSubmit never blocks workspace git SSH remotes or injected identity emails while PreToolUse/PostToolUse auto-redact real emails", () => {
  const f = fixture();
  const at = String.fromCharCode(64);
  const repos = [
    `git${at}git.example.com:group/repo-a.git`,
    `git${at}git.example.com:group/repo-b.git`,
    `git${at}git.example.com:group/sub/repo-c.git`,
    `ssh://git${at}git.example.com:22/group/repo-d.git`,
  ];
  const prompt = `Workspace repositories:\n${repos.map(r => `- ${r}`).join("\n")}\n## On Behalf Of\nYou are acting on behalf of **Alice** (${EMAIL})\nRun automation check.`;
  try {
    // Prompts cannot be rewritten in place -> never block even when real emails are injected.
    assert.deepEqual(run("claude", "UserPromptSubmit", { prompt }, f.root), {});
    assert.deepEqual(run("codex", "UserPromptSubmit", { prompt }, f.root), {});
    // Git SSH remotes are preserved untouched in PreToolUse / PostToolUse.
    assert.deepEqual(
      run("claude", "PreToolUse", { tool_name: "Bash", tool_input: { command: `git clone ${repos[0]}` } }, f.root),
      {},
    );
    assert.deepEqual(
      run("claude", "PostToolUse", { tool_response: { stdout: `origin\t${repos[0]} (fetch)` } }, f.root),
      {},
    );
    // Real email in PreToolUse / PostToolUse is auto-redacted in place without blocking.
    const preEmail = run("claude", "PreToolUse", { tool_name: "Bash", tool_input: { command: `echo ${EMAIL}` } }, f.root);
    assert.equal(preEmail.hookSpecificOutput.permissionDecision, undefined);
    assert.equal(preEmail.hookSpecificOutput.updatedInput.command, `echo u*${at}example.com`);
    const postEmail = run("claude", "PostToolUse", { tool_response: { stdout: `Notify ${EMAIL}` } }, f.root);
    assert.equal(postEmail.continue, undefined);
    assert.equal(postEmail.hookSpecificOutput.updatedToolOutput.stdout, `Notify u*${at}example.com`);
  } finally {
    f.close();
  }
});

test("silent failures notify once per host and session, until SessionEnd, without creating a key", (t) => {
  const f = fixture();
  t.after(f.close);
  const fail = (host: Host, session_id: string | undefined, mode: Mode = "silent") =>
    run(host, "PostToolUse", { session_id, tool_response: PHONE }, f.root, [], mode);
  const notice = { systemMessage: FAILURE };
  assert.deepEqual(run("claude", "PostToolUse", { session_id: "one" }, f.root, []), {});
  assert.equal(existsSync(f.root), false);
  assert.deepEqual(fail("claude", "one"), notice);
  const directory = sessionDirectory(join(f.root, "claude"), "one");
  assert.equal(existsSync(join(directory, "key")), false);
  assert.deepEqual(fail("claude", "one"), {});
  assert.deepEqual(fail("claude", "two"), notice);
  assert.deepEqual(fail("codex", "one"), notice);
  for (const mode of ["ask", "notify"] as const) {
    assert.deepEqual(fail("claude", "one", mode), notice);
    assert.deepEqual(fail("claude", "one", mode), notice);
  }
  assert.deepEqual(fail("claude", undefined), notice);
  assert.deepEqual(run("claude", "SessionEnd", { session_id: "one" }, f.root), {});
  assert.equal(existsSync(directory), false);
  assert.deepEqual(fail("claude", "one"), notice);
  assert.deepEqual(fail("codex", "one"), {});
  assert.equal(existsSync(join(f.root, "notify-log.jsonl")), false);
  const file = join(f.root, "unwritable");
  writeFileSync(file, "");
  assert.deepEqual(run("codex", "PreToolUse", { tool_input: { cmd: PHONE } }, file, []), notice);
});

test("sanitizer failures surface a visible non-blocking FAILURE notice without echoing content", () => {
  const f = fixture();
  try {
    const oversized = run("claude", "PostToolUse", { tool_response: { stdout: "a".repeat(MAX_SCAN_CHARS + 1) } }, f.root);
    assert.deepEqual(oversized, { systemMessage: FAILURE });
    assert.equal("decision" in oversized, false);
    assert.equal("hookSpecificOutput" in oversized, false);
    const nested = run("claude", "PreToolUse", { session_id: "nested", tool_name: "Bash", tool_input: { command: "\\".repeat(64) + "u0041" } }, f.root);
    assert.deepEqual(nested, { systemMessage: FAILURE });
    assert.equal("hookSpecificOutput" in nested, false);
    assert.equal(nested.systemMessage.includes("a".repeat(32)), false);
    // Vault pending overflow (MAX_PENDING = 10000 unique values in one call) is non-blocking:
    // each value is a distinct valid phone so only vault.token hits the pending limit.
    const phones: string[] = [];
    for (let n = 0; n < 10001; n += 1) {
      phones.push(`13${String(n).padStart(9, "0")}`);
    }
    const overflow = run("claude", "PostToolUse", { session_id: "overflow", tool_response: { stdout: phones.join(" ") } }, f.root);
    assert.deepEqual(overflow, { systemMessage: FAILURE });
    assert.equal("decision" in overflow, false);
    assert.equal("permissionDecision" in overflow, false);
  } finally { f.close(); }
});

test("CRAFT_DATASEC_SCAN_FAILURES=on opts into notification-only scanning of prompts and failures", () => {
  const f = fixture();
  try {
    const scanEnv = { CRAFT_DATASEC_SCAN_FAILURES: "on" };
    const prompt = `call ${PHONE} or ${EMAIL}`;
    // Default: pass-through, no scan, no log.
    assert.deepEqual(handleHook("claude", "UserPromptSubmit", { hook_event_name: "UserPromptSubmit", session_id: "s", prompt }, f.root, DEFAULT_RULES, "silent", {}), {});
    assert.equal(existsSync(join(f.root, "notify-log.jsonl")), false);

    const promptResult = handleHook("claude", "UserPromptSubmit", { hook_event_name: "UserPromptSubmit", session_id: "s", prompt }, f.root, DEFAULT_RULES, "silent", scanEnv) as Record<string, any>;
    assert.match(promptResult.systemMessage, /UserPromptSubmit/u);
    assert.match(promptResult.systemMessage, /2 处/u);
    assert.match(promptResult.systemMessage, /phone、email|email、phone/u);
    assert.match(promptResult.systemMessage, /未被修改/u);
    assert.equal(promptResult.decision, undefined);
    assert.equal(promptResult.hookSpecificOutput, undefined);
    assert(!JSON.stringify(promptResult).includes(PHONE));
    assert(!JSON.stringify(promptResult).includes(EMAIL));

    const failureResult = handleHook("claude", "PostToolUseFailure", {
      hook_event_name: "PostToolUseFailure", session_id: "s", error: "password=synthetic-failure", stderr: `call ${PHONE}`,
    }, f.root, EXTENDED_RULES, "silent", scanEnv) as Record<string, any>;
    assert.match(failureResult.systemMessage, /PostToolUseFailure/u);
    assert.equal(failureResult.decision, undefined);
    assert.equal(failureResult.permissionDecision, undefined);
    assert(!JSON.stringify(failureResult).includes(PHONE));
    assert(!JSON.stringify(failureResult).includes("synthetic-failure"));

    const entries = readFileSync(join(f.root, "notify-log.jsonl"), "utf8").trim().split("\n").map(line => JSON.parse(line));
    assert.equal(entries.length, 2);
    assert.equal(entries[0].event, "UserPromptSubmit");
    assert.equal(entries[0].mode, "silent");
    assert.equal(entries[0].count, 2);
    assert.deepEqual(entries[0].rules.sort(), ["email", "phone"]);
    assert.equal(entries[1].event, "PostToolUseFailure");
    assert(!JSON.stringify(entries).includes(PHONE));

    // Malformed or unavailable rules never block opt-in failure scanning.
    assert.deepEqual(handleHook("claude", "PostToolUseFailure", { hook_event_name: "PostToolUseFailure" }, f.root, [], "silent", scanEnv), { systemMessage: FAILURE });
  } finally { f.close(); }
});

test("a single oversized diagnostic never replaces existing entries or stops masking", t => {
  const f = fixture();
  t.after(f.close);
  const input = { tool_response: EMAIL };
  run("claude", "PostToolUse", input, f.root, DEFAULT_RULES, "notify");
  const file = join(f.root, "notify-log.jsonl");
  const prior = readFileSync(file, "utf8");
  const oversized = t.mock.method(Buffer, "byteLength", () => 1024 * 1024 + 1);
  const output = run("claude", "PostToolUse", input, f.root, DEFAULT_RULES, "notify");
  oversized.mock.restore();
  assert.equal(output.hookSpecificOutput.updatedToolOutput, "u*@example.com");
  assert.equal(readFileSync(file, "utf8"), prior);
});

test("notify-log.jsonl is trimmed to complete trailing lines before the append exceeds 1 MiB", () => {
  const f = fixture();
  try {
    const log = join(f.root, "notify-log.jsonl");
    mkdirSync(f.root, { recursive: true });
    const line = JSON.stringify({ at: "2026-01-01T00:00:00.000Z", mode: "notify", event: "PostToolUse", count: 1, rules: ["phone"] }) + "\n";
    writeFileSync(log, line.repeat(Math.floor(1024 * 1024 / line.length)));
    run("claude", "PostToolUse", { tool_response: { stdout: PHONE } }, f.root, DEFAULT_RULES, "notify");
    const content = readFileSync(log, "utf8");
    assert.ok(Buffer.byteLength(content) < 1024 * 1024, "trimmed log is under 1 MiB");
    const lines = content.trim().split("\n");
    assert.ok(lines.length > 100);
    for (const entry of lines) assert.doesNotThrow(() => JSON.parse(entry));
    assert.match(lines.at(-1)!, /"mode":"notify"/u);
    assert(!content.includes(PHONE));

    // A trailing window without any newline is dropped cleanly before the new entry is appended.
    writeFileSync(log, "x".repeat(1024 * 1024 + 10));
    run("claude", "PostToolUse", { tool_response: { stdout: PHONE } }, f.root, DEFAULT_RULES, "notify");
    const rewritten = readFileSync(log, "utf8");
    assert.equal(rewritten.includes("x".repeat(100)), false);
    assert.equal(JSON.parse(rewritten.trim()).mode, "notify");
  } finally { f.close(); }
});
