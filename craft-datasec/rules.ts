/** Local text rules. These are heuristics, not a classifier or a binary-file scanner. */
export interface Rule { name: string; pattern: string; flags?: string; group?: number; enabled?: boolean }

/** Token prefix, assembled so that no source file carries the literal marker. */
export const TOKEN_PREFIX = `${"CRAFT"}_${"DATASEC"}_`;

/** Maximum length of an email local part (RFC 5321). Bounding it keeps the pattern linear;
 * the unbounded form took 5.5 s on 50 KB of text without an "@" and blew the hook timeout. */
const EMAIL_LOCAL_MAX = 64;

/** A single string larger than this fails closed instead of risking a host timeout. */
export const MAX_SCAN_CHARS = 8 * 1024 * 1024;

/** Phone: 11 digits, optionally +86-prefixed, optionally grouped 3-4-4 with spaces, hyphens
 * or dots (138.1234.5678). Alphanumeric boundaries keep 11-digit runs inside hex digests from
 * matching, and the grouping branch does not allow separators between arbitrary digits. The dot
 * form is deliberately excluded from the negative lookahead only at the boundaries, so a longer
 * dotted run such as 192.168.1.1 or 138.1234.567890 is still rejected. */
const PHONE = String.raw`(?<![0-9A-Za-z])(?:\+?86[ .-]?)?1[3-9]\d(?:\d{8}|[ .-]\d{4}[ .-]\d{4})(?![0-9A-Za-z]|\.\d)`;

/** Email: bounded local part, anchored on both sides. */
const EMAIL = String.raw`(?<![A-Z0-9._%+-])[A-Z0-9][A-Z0-9._%+-]{0,${EMAIL_LOCAL_MAX}}@[A-Z0-9-]+(?:\.[A-Z0-9-]+)*\.[A-Z]{2,}(?![A-Z0-9.-])`;

const SSH_SCHEME = /(?:^|[^A-Za-z0-9+.-])(?:git\+)?ssh:\/\/$/i;
const OTHER_SCHEME = /(?::\/\/|mailto:)$/i;
const GIT_SSH_URL_PATH = /^(?::\d{1,5})?\/~?[A-Za-z0-9._+-]+(?:\/[A-Za-z0-9._+-]+)*(?![A-Za-z0-9_/@+-]|\.[A-Za-z0-9_/@+-])/;
const GIT_SSH_URL_DOTGIT_PATH = /^(?::\d{1,5})?\/~?[A-Za-z0-9._+-]+(?:\/[A-Za-z0-9._+-]+)*\.git(?![A-Za-z0-9_/@+-]|\.[A-Za-z0-9_/@+-])/i;
const GIT_SCP_PATH = /^:\/?~?[A-Za-z0-9._+-]+(?:(?:\/[A-Za-z0-9._+-]+)+(?![A-Za-z0-9_/@+-]|\.[A-Za-z0-9_/@+-])|\.git(?![A-Za-z0-9_/@+-]|\.[A-Za-z0-9_/@+-]))/i;
const GIT_SCP_DOTGIT_PATH = /^:\/?~?[A-Za-z0-9._+-]+(?:\/[A-Za-z0-9._+-]+)*\.git(?![A-Za-z0-9_/@+-]|\.[A-Za-z0-9_/@+-])/i;

// Only exempt a complete template for a repository, never a bare email or path prefix.
const GIT_SCP_TEMPLATE = /^:(?:[A-Za-z0-9._+-]+\/)+(?:\$?\{[A-Za-z_]\w*\}|(["'])[ \t]*\+[ \t]*[A-Za-z_]\w*[ \t]*\+[ \t]*\1)\.git(?=$|[\s"'\x60),;\]}])/;

/** Recognize Git SSH remote addresses (SCP-like `git@host:org/repo[.git]` and `ssh://` /
 * `git+ssh://` URLs) so the email rule skips repository remotes while still catching real
 * email addresses. */
export function isGitSshAddress(subject: string, start: number, end: number): boolean {
  const local = subject.slice(start, subject.indexOf("@", start)).toLowerCase();
  const prefix = subject.slice(Math.max(0, start - 11), start);
  const after = subject.slice(end, end + 512);
  if (SSH_SCHEME.test(prefix)) {
    return (local === "git" ? GIT_SSH_URL_PATH : GIT_SSH_URL_DOTGIT_PATH).test(after);
  }
  if (OTHER_SCHEME.test(prefix)) return false;
  if (local === "git" && GIT_SCP_TEMPLATE.test(after)) return true;
  return (local === "git" ? GIT_SCP_PATH : GIT_SCP_DOTGIT_PATH).test(after);
}

export const EXTENDED_RULES: readonly Rule[] = [
  { name: "phone", pattern: PHONE },
  { name: "identity", pattern: String.raw`(?<!\d)[1-9]\d{5}(?:19|20)\d{2}(?:0[1-9]|1[0-2])(?:0[1-9]|[12]\d|3[01])\d{3}[\dXx](?!\d)` , enabled: false },
  { name: "email", pattern: EMAIL, flags: "i" },
  { name: "ipv4", pattern: String.raw`(?<![\d.])(?:(?:25[0-5]|2[0-4]\d|1\d{2}|[1-9]?\d)\.){3}(?:25[0-5]|2[0-4]\d|1\d{2}|[1-9]?\d)(?![\d.])` , enabled: false },
  { name: "bank", pattern: String.raw`(?<!\d)(?:62|4|5[1-5])\d{14,17}(?!\d)` , enabled: false },
  { name: 'api_key', pattern: String.raw`\b(?:api[_-]?(?:key|secret)|(?:access[_-]?)?token|secret[_-]?key|authorization)\b["']?\s*[:=]\s*["']?(?:Bearer\s+)?([A-Z0-9_./+=~-]{8,})`, flags: 'i', group: 1 },
  { name: 'password', pattern: String.raw`\b(?:password|passwd|pwd)\b["']?\s*[:=]\s*["']?([^\s"'\x60,;}{]{4,})`, flags: 'i', group: 1 },
  { name: 'provider_key', pattern: String.raw`\b(?:sk-[\w-]{24,}|gh[pousr]_[\w]{30,}|AKIA[A-Z0-9]{16})\b` },
  { name: 'jwt', pattern: String.raw`\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}` },
  // A private key block cannot contain another BEGIN marker. The negative lookahead stops
  // each attempt at the next BEGIN and the body is capped, so repeated BEGIN markers without
  // an END stay linear instead of backtracking quadratically over the whole text.
  { name: 'private_key', pattern: String.raw`-----BEGIN (?:RSA |EC |DSA |OPENSSH |ENCRYPTED )?PRIVATE KEY-----(?:(?!-----BEGIN )[\s\S]){0,131072}?-----END (?:RSA |EC |DSA |OPENSSH |ENCRYPTED )?PRIVATE KEY-----` },
  { name: "chinese_name", pattern: String.raw`姓名["'\s:：]+([\p{Script=Han}]{2,4})`, flags: "u", group: 1, enabled: false },
  { name: "service_400", pattern: String.raw`(?<!\d)400[ -]?\d{3}[ -]?\d{4}(?!\d)`, enabled: false },
  { name: "landline", pattern: String.raw`(?<!\d)0(?:10|2\d|[3-9]\d{2})[ -]?\d{7,8}(?!\d)`, enabled: false },
  { name: "license_plate", pattern: String.raw`[京津沪渝冀豫云辽黑湘皖鲁新苏浙赣鄂桂甘晋蒙陕吉闽贵粤青藏川宁琼][A-Z][A-HJ-NP-Z0-9]{5,6}`, flags: "u", enabled: false },
  { name: "us_ssn", pattern: String.raw`(?<!\d)\d{3}-\d{2}-\d{4}(?!\d)`, enabled: false },
  { name: "iban", pattern: String.raw`\b[A-Z]{2}\d{2}[A-Z0-9]{11,30}\b`, enabled: false },
  { name: "cn_address", pattern: String.raw`(?:[\p{Script=Han}]{2,6}(?:省|市|自治区))[\p{Script=Han}0-9]{2,20}(?:区|县|市)[\p{Script=Han}0-9A-Za-z-]{2,30}(?:路|街|道|巷|弄|号|栋|楼|室)`, flags: "u", enabled: false },
];

/** DataSec checks contact details by default. Other plugins can opt into the broader policy. */
export const DEFAULT_RULES: readonly Rule[] = EXTENDED_RULES.map(rule =>
  (rule.name === 'phone' || rule.name === 'email' ? rule : { ...rule, enabled: false }));

/** Enable named built-in rules in addition to the default protections. */
export function enabledBuiltinRules(names: string | undefined, extended = false): readonly Rule[] {
  const base = extended ? EXTENDED_RULES : DEFAULT_RULES;
  if (names === undefined) return base;
  const requested = names.split(",").map(name => name.trim()).filter(Boolean);
  if (!requested.length || requested.some(name => !DEFAULT_RULES.some(rule => rule.name === name))) throw new Error("Unknown or empty built-in rule selection");
  return base.map(rule => (requested.includes(rule.name) ? { ...rule, enabled: true } : rule));
}

/** Rule names currently enabled; used by policy snapshots and diagnostics. */
export function enabledRuleNames(rules: readonly Rule[]): string[] {
  return rules.filter(rule => rule.enabled !== false).map(rule => rule.name);
}

export type Json = null | boolean | number | string | Json[] | { [key: string]: Json };

/** A token-shaped span counts as a placeholder only when the caller can authenticate it.
 * Without this check a forged shape would shield a real value from PostToolUse redaction. */
export type ProtectedTokenCheck = (token: string) => boolean;

/** A caller-approved value. Returning true leaves the match untouched: the user explicitly
 * allowed this value for this session (ask mode, "放行原文"). */
export type ValueBypass = (name: string, value: string) => boolean;

/** Full-width digits and @ are folded to ASCII for matching only. The mapping is 1:1, so
 * match offsets still index the original text. */
const FULLWIDTH = /[０-９＠]/;
function fold(text: string): string {
  return text.replace(/[０-９＠]/g, c => String.fromCharCode(c.charCodeAt(0) - 0xFEE0));
}

const TOKEN_PATTERN = new RegExp(`\\[${TOKEN_PREFIX}[a-z0-9_]+_[a-f0-9]{32}\\]`, "g");

export class Sanitizer {
  private readonly rules: Array<{ name: string; regex: RegExp; group: number; needsAt: boolean }>;
  private readonly token: (name: string, value: string) => string;
  private readonly isProtected: ProtectedTokenCheck | undefined;
  private readonly bypass: ValueBypass | undefined;
  count = 0;
  readonly names = new Set<string>();
  /** Every replaced span, in order. Ask mode uses it to record per-value review digests. */
  readonly values: Array<{ name: string; value: string }> = [];
  constructor(rules: readonly Rule[], token: (name: string, value: string) => string,
    isProtected?: ProtectedTokenCheck, bypass?: ValueBypass) {
    this.token = token;
    this.isProtected = isProtected;
    this.bypass = bypass;
    const active = rules.filter(rule => rule.enabled !== false);
    for (const rule of DEFAULT_RULES) {
      if ((rule.name === 'password' || rule.name === 'api_key') && active.some(item => item.name === rule.name)) {
        const prefix = rule.pattern.split(String.raw`\s*[:=]`)[0];
        active.push({ ...rule, pattern: prefix + String.raw`\s*[:=]\s*(["'])((?:\\.|(?!\1)[^\\\r\n])+)\1`, group: 2 });
      }
    }
    this.rules = active.map(rule => {
      const group = rule.group ?? 0;
      if (!/^[a-z][a-z0-9_]{0,31}$/.test(rule.name) || !rule.pattern || !Number.isInteger(group) || group < 0) throw new Error("Invalid rule");
      return { name: rule.name, regex: new RegExp(rule.pattern, [...new Set(`gd${rule.flags ?? ""}`)].join("")), group, needsAt: rule.pattern.includes("@") };
    });
    if (!this.rules.length) throw new Error("No rules enabled");
  }
  text(text: string): string {
    if (text.length > MAX_SCAN_CHARS) throw new Error("Text exceeds the redaction scan limit");
    // Decoding changes offsets. Withhold the whole fragment if decoded text contains a match.
    if (/\\(?:u[\da-f]{4}|")/iu.test(text)) {
      let decoded = text;
      for (let depth = 0; depth < 5; depth++) {
        const next = decoded.replace(/\\(u[\da-f]{4}|["\\/])/giu, (_, escape) =>
          (escape.length === 1 ? escape : String.fromCharCode(parseInt(escape.slice(1), 16))));
        if (next === decoded) break;
        decoded = next;
      }
      if (/\\(?:u[\da-f]{4}|")/iu.test(decoded)) throw Error('Nested escape limit');
      const previous = this.count;
      this.text(decoded);
      if (this.count > previous) return '[REDACTED]';
    }
    const subject = FULLWIDTH.test(text) ? fold(text) : text;
    const hasAt = subject.includes("@");
    const protectedRanges = [...subject.matchAll(TOKEN_PATTERN)]
      .filter(match => this.isProtected === undefined || this.isProtected(match[0]))
      .map(match => [match.index, match.index + match[0].length] as const);
    const matches: Array<{ start: number; end: number; name: string }> = [];
    for (const rule of this.rules) {
      // A rule that requires "@" cannot match text without one; skipping it keeps long
      // inputs linear.
      if (rule.needsAt && !hasAt) continue;
      for (const match of subject.matchAll(rule.regex)) {
        const range = match.indices![rule.group];
        if (range && range[0] < range[1]) matches.push({ start: range[0], end: range[1], name: rule.name });
      }
    }
    matches.sort((a, b) => a.start - b.start || b.end - a.end);
    let end = 0, result = "";
    // TOKEN_PATTERN is global, so protectedRanges are already sorted by start and disjoint.
    // Both lists are ordered by start, so a single sweep pointer replaces a per-match scan of
    // every protected range (linear instead of matches x ranges).
    let protectedIndex = 0;
    for (const match of matches) {
      if (match.start < end) continue;
      while (protectedIndex < protectedRanges.length && protectedRanges[protectedIndex][1] <= match.start) protectedIndex += 1;
      if (protectedIndex < protectedRanges.length && match.end > protectedRanges[protectedIndex][0]) continue;
      // Offsets index the folded subject; slice the original text so full-width input is
      // preserved around the replacement.
      const value = text.slice(match.start, match.end);
      const candidate = subject.slice(match.start, match.end);
      if (match.name === "email" && !/^[^@]+@[^@]+$/.test(candidate)) throw new Error("Invalid email rule match");
      if (match.name === "email" && isGitSshAddress(subject, match.start, match.end)) continue;
      // A value the user explicitly allowed for this session is left as-is. Email is only
      // partially masked and never mapped, so it has no approval path.
      if (match.name !== "email" && this.bypass?.(match.name, value)) continue;
      // The masked address is rebuilt from the folded form so that a full-width "@" still
      // yields an ASCII address.
      const replacement = match.name === "email"
        ? `${candidate[0]}*@${candidate.slice(candidate.indexOf("@") + 1)}`
        : this.token(match.name, value);
      result += text.slice(end, match.start) + replacement;
      end = match.end;
      this.count++;
      this.names.add(match.name);
      this.values.push({ name: match.name, value });
    }
    return result + text.slice(end);
  }
  private field(key: string, value: Json, depth: number): Json {
    if (typeof value === 'string' && /^(?:password|passwd|pwd|api[_-]?(?:key|secret)|(?:access[_-]?)?token|secret[_-]?key|authorization)$/i.test(key)) {
      const name = /^(?:password|passwd|pwd)$/i.test(key) ? 'password' : 'api_key';
      if (value && this.rules.some(rule => rule.name === name)) {
        if (this.bypass?.(name, value)) return value;
        this.count++;
        this.names.add(name);
        this.values.push({ name, value });
        return this.token(name, value);
      }
    }
    return this.value(value, depth);
  }
  value(value: Json, depth = 0): Json {
    if (depth > 64) throw new Error("Result nesting exceeds text redaction limit");
    if (typeof value === "string") return this.text(value);
    if (typeof value === "number") {
      const safe = this.text(String(value));
      return safe === String(value) ? value : safe;
    }
    if (Array.isArray(value)) return value.map(item => this.value(item, depth + 1));
    if (value !== null && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([key, item]) => [this.text(key), this.field(key, item, depth + 1)]));
    return value;
  }
}
