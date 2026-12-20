import assert from "node:assert/strict";
import test from "node:test";
import { DEFAULT_RULES, Sanitizer, enabledBuiltinRules, enabledRuleNames, MAX_SCAN_CHARS, TOKEN_PREFIX } from "../rules.ts";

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

test('default policy includes credentials', () => {
  assert.deepEqual(enabledRuleNames(DEFAULT_RULES), ['phone', 'email', 'api_key', 'password', 'provider_key', 'jwt', 'private_key']);
  assert.deepEqual(enabledRuleNames(enabledBuiltinRules('ipv4,password')), ['phone', 'email', 'ipv4', 'api_key', 'password', 'provider_key', 'jwt', 'private_key']);
  assert.deepEqual(enabledRuleNames(enabledBuiltinRules(undefined)), ['phone', 'email', 'api_key', 'password', 'provider_key', 'jwt', 'private_key']);
  assert.deepEqual(enabledRuleNames(enabledBuiltinRules('phone,email')), ['phone', 'email', 'api_key', 'password', 'provider_key', 'jwt', 'private_key']);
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
  const scan = new Sanitizer(DEFAULT_RULES, () => '[hidden]');
  assert.deepEqual(scan.value({ password: 'hunter2', child: { token: 'synthetic-secret' } }),
    { password: '[hidden]', child: { token: '[hidden]' } });
  assert.equal(scan.text('sk-' + 'a'.repeat(26)), '[hidden]');
});

test('structured credential values are indivisible, including spaces and punctuation', () => {
  const fields = { password: 'long phrase with spaces', token: 'a&b', pwd: '' };
  const scan = new Sanitizer(DEFAULT_RULES, () => 'safe');
  assert.deepEqual(scan.value(fields), { password: 'safe', token: 'safe', pwd: '' });
  assert.deepEqual(new Sanitizer(DEFAULT_RULES, () => 'safe', undefined, () => true).value(fields), fields);
  assert.deepEqual(new Sanitizer(DEFAULT_RULES.slice(0, 1), () => 'safe').value(fields), fields);
});

test('quoted fields include spaces and delimiters', () => {
  const scan = new Sanitizer(DEFAULT_RULES, () => 'safe');
  assert.equal(scan.text('{"password":"long phrase","token":"a&b"}'), '{"password":"safe","token":"safe"}');
});

test('escaped sensitive fragments never retain their encoded source', () => {
  const scan = new Sanitizer(DEFAULT_RULES, () => '[MASK]');
  const value = JSON.stringify({ password: 'fixture-only' }).replace('p', '\\u0070');
  assert.doesNotMatch(scan.text(JSON.stringify(value)), /fixture-only/);
  assert.equal(scan.text('a\\u0020b'), 'a\\u0020b');
  assert.equal(scan.text('normal'), 'normal');
  assert.throws(() => scan.text('\\'.repeat(64) + 'u0041'));
});
