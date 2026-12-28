import assert from "node:assert/strict";
import test from "node:test";
import { EXTENDED_RULES, DEFAULT_RULES, Sanitizer, enabledBuiltinRules, enabledRuleNames, MAX_SCAN_CHARS, TOKEN_PREFIX } from '../rules.ts';

const P = (name: string, hex: string) => `[${TOKEN_PREFIX}${name}_${hex}]`;
const AT = String.fromCharCode(64);
const NUM = (value: string) => value.split("").map(d => String.fromCharCode(0xFF10 + Number(d))).join("");
const PHONE = ["138", "1234", "5678"].join("");
const PHONE_SPACED = ["138", "1234", "5678"].join(" ");
// Token digests are assembled from parts so no source line carries a complete token.
const HEX_A = ["be314214", "db951624", "86e25c19", "ad58611a"].join("");
const HEX_B = ["71b0842d", "90833420", "df420a15", "6dd61960"].join("");
// ls -l style columns: a group id followed by a 5-digit size.
const COLUMNS = ["197121", "14345"].join(" ");

test("built-in rules sanitize default and opt-in sensitive values", () => {
  const tokens: Array<[string, string]> = [];
  const sanitizer = new Sanitizer(DEFAULT_RULES.map(rule => ({ ...rule, enabled: true })), (name, value) => {
    tokens.push([name, value]);
    return `[TOKEN_${name}]`;
  });
  // A digest embedded in a token is not a phone number: the old rule matched an 11-digit
  // run inside the hex body, which is exactly the false positive this rule set removes.
  assert.equal(sanitizer.text(`call ${P("phone", HEX_A)}`), `call ${P("phone", HEX_A)}`);
  assert.equal(sanitizer.text(`mail u*${AT}example.com`), `mail u*${AT}example.com`);
  assert.equal(sanitizer.text(P("phone", "0123456789abcdef0123456789abcdef")), P("phone", "0123456789abcdef0123456789abcdef"));
  assert.equal(sanitizer.text(`phone ${PHONE}`), "phone [TOKEN_phone]");
  assert.equal(sanitizer.text(`overlap ${PHONE}${PHONE}`), `overlap ${PHONE}${PHONE}`);
  assert.deepEqual(tokens.slice(0, 1), [["phone", PHONE]]);
  assert.throws(() => enabledBuiltinRules("unknown"), /Unknown/u);
  assert.equal(enabledBuiltinRules("bank").some(rule => rule.name === "bank" && rule.enabled), true);
});

test('default contact policy is independent of explicit rule selections', () => {
  assert.deepEqual(enabledRuleNames(DEFAULT_RULES), ['phone', 'email']);
  assert.deepEqual(enabledRuleNames(enabledBuiltinRules('ipv4,password')), ['phone', 'email', 'ipv4', 'password']);
  assert.equal(enabledBuiltinRules(undefined, true), EXTENDED_RULES);
  assert.deepEqual(enabledRuleNames(enabledBuiltinRules('phone,email')), ['phone', 'email']);
});

test("phone matches grouped and ungrouped forms but not numeric column runs", () => {
  const sanitizer = new Sanitizer(DEFAULT_RULES, () => "[X]");
  assert.equal(sanitizer.text(PHONE), "[X]");
  assert.equal(sanitizer.text(`+86 ${PHONE_SPACED}`), "[X]");
  assert.equal(sanitizer.text(PHONE_SPACED), "[X]");
  assert.equal(sanitizer.text(`+86-${PHONE}`), "[X]");
  assert.equal(sanitizer.text(COLUMNS), COLUMNS);
  const digest = "a".repeat(20) + PHONE + "b".repeat(20);
  assert.equal(sanitizer.text(digest), digest);
  assert.equal(sanitizer.text(`9${PHONE}0`), `9${PHONE}0`);
});

test("phone grouping accepts dots and hyphens without matching longer dotted runs", () => {
  const sanitizer = new Sanitizer(DEFAULT_RULES, () => "[X]");
  assert.equal(sanitizer.text(["138", "1234", "5678"].join(".")), "[X]");
  assert.equal(sanitizer.text(["138", "1234", "5678"].join("-")), "[X]");
  assert.equal(sanitizer.text(["+86.", "138", "1234", "5678"].join("")), "[X]");
  // Version strings, IP addresses, dates and over-long dotted runs stay untouched.
  for (const negative of ["v1.2.3.4", "192.168.1.1", "2026.12.05", "3.14.159.26", "1.2.3.4.5",
    "138.1234.567890", "999.1234.5678", "138.1234.5678.9"]) {
    assert.equal(sanitizer.text(negative), negative, negative);
  }
});

test("full-width digits and at-sign are redacted like their ASCII forms", () => {
  const sanitizer = new Sanitizer(DEFAULT_RULES, () => "[X]");
  const wideAt = String.fromCharCode(0xFF20);
  assert.equal(sanitizer.text(NUM(PHONE)), "[X]");
  assert.notEqual(sanitizer.text(`a${wideAt}example.com`), `a${wideAt}example.com`);
});

test("email matching stays linear on large text without an at-sign", () => {
  const sanitizer = new Sanitizer(DEFAULT_RULES, () => "[X]");
  const text = "a".repeat(100_000);
  const started = performance.now();
  assert.equal(sanitizer.text(text), text);
  assert.ok(performance.now() - started < 1000, "email rule should be skipped when no @ is present");
  const longLocal = `${"a".repeat(200)}${AT}example.com`;
  assert.equal(sanitizer.text(longLocal), longLocal, "an over-long local part is not an address");
});

test("scan limit fails closed instead of risking a host timeout", () => {
  const sanitizer = new Sanitizer(DEFAULT_RULES, () => "[X]");
  assert.throws(() => sanitizer.text("a".repeat(MAX_SCAN_CHARS + 1)), /scan limit/u);
});

test("a forged token shape does not shield a real value", () => {
  const sanitizer = new Sanitizer(DEFAULT_RULES, () => "[X]");
  const forged = P("phone", "0".repeat(32));
  const out = sanitizer.text(`${forged}${PHONE}`);
  assert(out.includes("[X]"), "the phone after a forged shape is still redacted");
  const checking = new Sanitizer(DEFAULT_RULES, () => "[X]", token => token === forged);
  assert.equal(checking.text(`${forged} ${PHONE}`), `${forged} [X]`);
});

test("sanitizer value recursion, numeric redaction and validation stay bounded", () => {
  const sanitizer = new Sanitizer([{ name: "digits", pattern: "123", group: 0 }], () => "[X]");
  assert.deepEqual(sanitizer.value({ "123": 123, list: ["123", true, null] }), { "[X]": "[X]", list: ["[X]", true, null] });
  assert.equal(sanitizer.value(456), 456);
  assert.equal(sanitizer.text("no match"), "no match");
  assert.throws(() => sanitizer.value(Array(70).fill(null).reduce((value) => [value], "123")), /nesting/u);
  assert.throws(() => new Sanitizer([], () => "[X]"), /No rules/u);
  assert.throws(() => new Sanitizer([{ name: "Bad Name", pattern: "x" }], () => "[X]"), /Invalid rule/u);
  assert.throws(() => new Sanitizer([{ name: "bad", pattern: "([", group: 1 }], () => "[X]"));
});

test("default rules select, validate and reject malformed email matches", () => {
  assert.equal(enabledBuiltinRules(undefined), DEFAULT_RULES);
  assert.throws(() => enabledBuiltinRules(" , "), /Unknown/u);
  const sanitizer = new Sanitizer([{ name: "email", pattern: String.raw`\b[A-Z0-9@.-]+\b`, flags: "i" }], () => "[X]");
  assert.throws(() => sanitizer.text("@@bad"), /Invalid email/u);
});

test("numeric values stay numeric when no sanitizer rule matches", () => {
  const sanitizer = new Sanitizer([{ name: "letters", pattern: "[a-z]+" }], (name) => `[${name}]`);
  assert.equal(sanitizer.value(42), 42);
  assert.equal(sanitizer.value(true), true);
});

test("rule flags are deduplicated and grouped captures sanitize values", () => {
  const sanitizer = new Sanitizer([{ name: "secret", pattern: "value=([A-Z]+)", flags: "gi", group: 1 }], (name, value) => `[${name}:${value}]`);
  assert.equal(sanitizer.text("VALUE=abc value=XYZ"), "VALUE=[secret:abc] value=[secret:XYZ]");
});

test("sanitizer handles alternate rule flags and capture groups", () => {
  const sanitizer = new Sanitizer([{ name: "word", pattern: "X([0-9])", flags: "i", group: 1 }], (name, value) => `[${name}:${value}]`);
  assert.equal(sanitizer.text("x1"), "x[word:1]");
});

test("sanitizer leaves empty text and non-string leaves unchanged", () => {
  const sanitizer = new Sanitizer([{ name: "word", pattern: "x", flags: "g" }], () => "[X]");
  assert.equal(sanitizer.text(""), "");
  assert.equal(sanitizer.value(false), false);
  assert.equal(sanitizer.value(null), null);
});

test("email rule masks only the local part", () => {
  const sanitizer = new Sanitizer([{ name: "email", pattern: String.raw`[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}`, flags: "i" }], () => "[X]");
  assert.equal(sanitizer.text(`u*${AT}example.com`), `u*${AT}example.com`);
});

test("existing protected ranges are not sanitized twice", () => {
  const token = P("word", "0123456789abcdef0123456789abcdef");
  const sanitizer = new Sanitizer([{ name: "word", pattern: "[A-Za-z]+" }], () => "[X]");
  assert.equal(sanitizer.text(token), token);
});

test("protected ranges are swept linearly in every relative position", () => {
  const token = P("word", "0123456789abcdef0123456789abcdef");
  const sanitizer = new Sanitizer([
    { name: "digits", pattern: "[0-9]{3}" },
    { name: "word", pattern: "[A-Za-z]+" },
  ], (name) => `[${name}]`);
  // Match before a protected token, a match overlapping its interior, and a match after it.
  assert.equal(sanitizer.text(`123 ${token} 456`), `[digits] ${token} [digits]`);
  assert.equal(sanitizer.text(`abc${token}`), `[word]${token}`);
  assert.equal(sanitizer.text(`${token} 789`), `${token} [digits]`);
});

test("private_key redacts real PEM blocks with a bounded linear pattern", () => {
  const dash = "-----";
  const begin = dash + "BEGIN ";
  const end = dash + "END ";
  const sanitizer = new Sanitizer(enabledBuiltinRules("private_key"), () => "[KEY]");
  for (const kind of ["RSA ", "EC ", "DSA ", "OPENSSH ", "ENCRYPTED ", ""]) {
    const block = `${begin}${kind}PRIVATE KEY${dash}\nMIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8A\nline2\n${end}${kind}PRIVATE KEY${dash}`;
    assert.equal(sanitizer.text(block), "[KEY]", kind || "plain");
  }
  const unfinished = `${begin}PRIVATE KEY${dash}\nbody without end`;
  assert.equal(sanitizer.text(unfinished), unfinished);
  // A nested BEGIN marker cannot be swallowed by the outer block; only the inner block matches.
  const nested = `${begin}PRIVATE KEY${dash}\n${begin}PRIVATE KEY${dash}\nbody\n${end}PRIVATE KEY${dash}`;
  assert.equal(sanitizer.text(nested), `${begin}PRIVATE KEY${dash}\n[KEY]`);
  // The body is capped at 131072 characters.
  const body = "A".repeat(131072);
  assert.equal(sanitizer.text(`${begin}PRIVATE KEY${dash}${body}${end}PRIVATE KEY${dash}`), "[KEY]");
  const overCap = `${begin}PRIVATE KEY${dash}${body}A${end}PRIVATE KEY${dash}`;
  assert.equal(sanitizer.text(overCap), overCap);
});

test("repeated private_key BEGIN markers stay linear instead of backtracking", () => {
  const begin = "-----" + "BEGIN PRIVATE KEY" + "-----\n";
  const sanitizer = new Sanitizer(enabledBuiltinRules("private_key"), () => "[KEY]");
  for (const count of [1000, 2000, 4000, 8000, 16000]) {
    const text = begin.repeat(count);
    const times = Array.from({ length: 5 }, () => {
      const started = performance.now();
      const out = sanitizer.text(text);
      const elapsed = performance.now() - started;
      assert.equal(out, text);
      return elapsed;
    });
    const median = times.sort((a, b) => a - b)[2]!;
    assert.ok(median < 50, `${count} BEGIN markers took ${median.toFixed(1)}ms (median)`);
  }
  const bulk = begin.repeat(64000);
  const started = performance.now();
  assert.equal(sanitizer.text(bulk), bulk);
  assert.ok(performance.now() - started < 5000, "64k BEGIN markers should stay linear");
});

test("overlapping matches are ignored and later matches still sanitize", () => {
  const sanitizer = new Sanitizer([
    { name: "wide", pattern: "abcdef" },
    { name: "inner", pattern: "bcd" },
    { name: "tail", pattern: "xyz" },
  ], (name) => `[${name}]`);
  assert.equal(sanitizer.text("abcdef xyz"), "[wide] [tail]");
});

test("same-start matches prefer the longest match", () => {
  const sanitizer = new Sanitizer([
    { name: "short", pattern: "ab" },
    { name: "long", pattern: "abc" },
  ], (name) => `[${name}]`);
  assert.equal(sanitizer.text("abc"), "[long]");
});

test("a caller-approved value is left as-is, but email never has an approval path", () => {
  const approved = new Sanitizer(DEFAULT_RULES, () => "[X]", undefined, (name, value) => name === "phone" && value === PHONE);
  assert.equal(approved.text(`call ${PHONE}`), `call ${PHONE}`);
  assert.equal(approved.count, 0);
  const other = ["139", "8765", "4321"].join("");
  assert.equal(approved.text(`call ${other}`), "call [X]");
  const email = `a${AT}example.com`;
  const approving = new Sanitizer(DEFAULT_RULES, () => "[X]", undefined, () => true);
  assert.equal(approving.text(`mail ${email}`), `mail a*${AT}example.com`, "email is always partially masked");
  assert.equal(approving.text(`call ${PHONE}`), `call ${PHONE}`);
});

test("sanitizer records the rule names that matched", () => {
  const sanitizer = new Sanitizer(DEFAULT_RULES, () => "[X]");
  sanitizer.text(`${PHONE} a${AT}example.com`);
  assert.deepEqual([...sanitizer.names].sort(), ["email", "phone"]);
});

test('credentials are redacted in nested JSON and plain text', () => {
  const scan = new Sanitizer(EXTENDED_RULES, () => '[hidden]');
  assert.deepEqual(scan.value({ password: 'hunter2', child: { token: 'synthetic-secret' } }),
    { password: '[hidden]', child: { token: '[hidden]' } });
  assert.equal(scan.text('sk-' + 'a'.repeat(26)), '[hidden]');
});

test('structured credential values are indivisible, including spaces and punctuation', () => {
  const fields = { password: 'long phrase with spaces', token: 'a&b', pwd: '' };
  const scan = new Sanitizer(EXTENDED_RULES, () => 'safe');
  assert.deepEqual(scan.value(fields), { password: 'safe', token: 'safe', pwd: '' });
  assert.deepEqual(new Sanitizer(EXTENDED_RULES, () => 'safe', undefined, () => true).value(fields), fields);
  assert.deepEqual(new Sanitizer(DEFAULT_RULES.slice(0, 1), () => 'safe').value(fields), fields);
});

test('quoted fields include spaces and delimiters', () => {
  const scan = new Sanitizer(EXTENDED_RULES, () => 'safe');
  assert.equal(scan.text('{"password":"long phrase","token":"a&b"}'), '{"password":"safe","token":"safe"}');
});

test('escaped sensitive fragments never retain their encoded source', () => {
  const scan = new Sanitizer(EXTENDED_RULES, () => '[MASK]');
  const value = JSON.stringify({ password: 'fixture-only' }).replace('p', '\\u0070');
  assert.doesNotMatch(scan.text(JSON.stringify(value)), /fixture-only/);
  assert.equal(scan.text('a\\u0020b'), 'a\\u0020b');
  assert.equal(scan.text('normal'), 'normal');
  assert.throws(() => scan.text('\\'.repeat(64) + 'u0041'));
});

test("git SSH repository addresses are not misclassified as emails while real emails still redact", () => {
  const sanitizer = new Sanitizer(DEFAULT_RULES, () => "[X]");
  const remotes = [
    `git${AT}git.example.com:group/repository.git`,
    `git${AT}github.com:org/repo`,
    `git${AT}gitlab.corp.example.com:group/subgroup/repo_name-1.git`,
    `git${AT}git.example.com:/group/repo.git`,
    `git${AT}git.example.com:~owner/repo.git`,
    `git${AT}git.example.com:single-repo.git`,
    `git${AT}ssh.dev.azure.com:v3/org/project/repo`,
    `ssh://git${AT}git.example.com/group/repository.git`,
    `ssh://git${AT}git.example.com:22/group/repository`,
    `git+ssh://git${AT}github.com/org/repo.git#main`,
    `ssh://deploy${AT}git.example.com:2222/team/service.git`,
    `deploy${AT}git.example.com:team/service.git`,
    `仓库: git${AT}git.example.com:group/repo.git，请检查`,
    `{"remote":"git${AT}git.example.com:group/repository.git"}`,
    `(\`git${AT}git.example.com:group/repository.git\`).`,
  ];
  for (const remote of remotes) {
    const scan = new Sanitizer(DEFAULT_RULES, () => "[X]");
    assert.equal(scan.text(remote), remote, `should preserve git SSH remote: ${remote}`);
    assert.equal(scan.count, 0, `expected 0 hits for: ${remote}`);
  }

  // Real emails — including git@ without repo path, email:secret, non-git SCP without .git,
  // non-SSH URLs, mailto:, and emails embedded inside fake paths — must still be detected.
  const emails = [
    `git${AT}example.com`,
    `git${AT}git.example.com`,
    `git${AT}example.com: please reply`,
    `git${AT}example.com:secret123`,
    `git${AT}example.com:repo.git.txt`,
    `alice${AT}example.com`,
    `alice${AT}example.com:group/team`,
    `alice${AT}example.com:secret123`,
    `mailto:git${AT}git.example.com:group/repo.git`,
    `https://git${AT}git.example.com:8080/group/repo.git`,
    `notssh://git${AT}git.example.com/group/repo.git`,
    `ssh://alice${AT}example.com/profile`,
    `ssh://git${AT}example.com`,
    `git${AT}git.example.com:group/alice${AT}example.com`,
  ];
  for (const sample of emails) {
    const scan = new Sanitizer(DEFAULT_RULES, () => "[X]");
    assert.notEqual(scan.text(sample), sample, `should still redact email in: ${sample}`);
    assert.ok(scan.names.has("email"), `expected email rule hit for: ${sample}`);
  }

  // Mixed SmartSpace-style workspace context: 4 git SSH remotes + 1 real email => only the email hits.
  const mixed = [
    `repo1: git${AT}git.example.com:mkt/campaign-api.git`,
    `repo2: git${AT}git.example.com:mkt/campaign-web.git`,
    `repo3: ssh://git${AT}git.example.com:22/mkt/shared-sdk.git`,
    `repo4: git${AT}git.example.com:mkt/ops/deploy.git`,
    `owner: alice${AT}example.com`,
  ].join("\n");
  const out = sanitizer.text(mixed);
  assert.equal(sanitizer.count, 1);
  assert.ok(out.includes(`git${AT}git.example.com:mkt/campaign-api.git`));
  assert.ok(out.includes(`a*${AT}example.com`));
  assert.ok(!out.includes(`alice${AT}example.com`));
});

test("Git repository templates require an explicit git user, namespace and .git suffix", () => {
  const host = "git" + AT + "example.org";
  for (const suffix of [
    ':org/{name}.git"', ':org/sub/${repo}.git', ':team/" + name + ".git"',
    ":org/' + repo_name + '.git'", ':org/{repo}.git',
  ]) {
    const scan = new Sanitizer(DEFAULT_RULES, () => "[X]");
    assert.equal(scan.text(host + suffix), host + suffix);
  }
  for (const value of [
    host, host + ":org/", host + ":org/{name}", host + ":org/{name}.git.txt",
    "mailto:" + host + ":org/{name}.git", "user" + AT + "example.org:org/{repo}.git",
    host + ":org/{x + y}.git", host + ':org/" + name + .git',
  ]) {
    const scan = new Sanitizer(DEFAULT_RULES, () => "[X]");
    assert.notEqual(scan.text(value), value);
  }
});
