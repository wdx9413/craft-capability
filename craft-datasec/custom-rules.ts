import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import { isTrusted } from "../shared/trust.mjs";
import { DEFAULT_RULES, enabledBuiltinRules, type Rule } from "./rules.ts";

const RULE_NAME_RE = /^[a-z][a-z0-9_]{0,31}$/u;
const DEFAULT_PAUSE_TTL_MS = 30 * 60 * 1000;
const TRUST_KIND = "datasec-custom-rules";
const FLAGS_RE = /^[iu]{1,2}$/u;

/** Custom rule safety budget (ADR-0005): bounded file size, file count, rule count,
 * pattern length and flags. Anything outside the budget is ignored and reported. */
export const MAX_RULE_FILE_BYTES = 64 * 1024;
export const MAX_RULE_FILES = 32;
export const MAX_CUSTOM_RULES = 50;
export const MAX_PATTERN_CHARS = 1024;

export interface CustomRulesOptions {
  readonly dataDir?: string;
}

export type CustomRulesState = "none" | "active" | "untrusted" | "rejected" | "empty";

export interface CustomRulesStatus {
  readonly state: CustomRulesState;
  readonly trusted: boolean;
  readonly count: number;
  readonly digest: string;
  readonly reason: string;
  readonly files: readonly string[];
  readonly skippedFiles: number;
  readonly rejectedRules: number;
  readonly truncated: boolean;
  readonly hint?: string;
}

function isRegularNonSymlink(filePath: string): boolean {
  return regularFile(filePath) !== undefined;
}

function regularFile(filePath: string): fs.Stats | undefined {
  try {
    const stat = fs.lstatSync(filePath);
    return stat.isFile() && !stat.isSymbolicLink() ? stat : undefined;
  } catch {
    return undefined;
  }
}

function isRegularDir(dirPath: string): boolean {
  try {
    const stat = fs.lstatSync(dirPath);
    return stat.isDirectory() && !stat.isSymbolicLink();
  } catch {
    return false;
  }
}

/**
 * Linear-time ReDoS heuristic for trusted custom rules. Character classes and escapes are
 * atomic tokens. Rejects any quantifier that can repeat more than once (unbounded `*`/`+`/`{n,}`
 * or bounded `{m,n}`/`?` with max > 1) applied to a group whose body contains a variable-length
 * quantifier (`*`, `+`, `?`, `{n,}`, `{m,n}` with m != n), e.g. `(a+)+`, `(a*)*`, `(a+)*`,
 * `(.*)*`, `(a?)+`, `(a{1,3})+` and `(a+){2,}`. Exact fixed repetitions like `{6}` are allowed.
 */
export function isSafeCustomPattern(pattern: string): boolean {
  if (typeof pattern !== "string" || !pattern || pattern.length > MAX_PATTERN_CHARS) return false;
  const groups: boolean[] = []; // per open group: contains a variable-length quantifier
  let lastGroupVariable = false; // last closed group contained a variable-length quantifier
  let closedGroup = false; // previous token was a group close ")"
  let afterQuantifier = false; // previous token was a quantifier (a following "?" is lazy)
  let i = 0;
  while (i < pattern.length) {
    const ch = pattern[i]!;
    if (ch === "\\") {
      if (i + 1 >= pattern.length) return false;
      i += 2;
      closedGroup = false;
      afterQuantifier = false;
      continue;
    }
    if (ch === "[") {
      let j = i + 1;
      if (pattern[j] === "^") j += 1;
      // In JS regex a "]" right after "[" or "[^" closes an empty class.
      while (j < pattern.length && pattern[j] !== "]") {
        if (pattern[j] === "\\") j += 1;
        j += 1;
      }
      if (j >= pattern.length) return false;
      i = j + 1;
      closedGroup = false;
      afterQuantifier = false;
      continue;
    }
    if (ch === "(") {
      groups.push(false);
      i += 1;
      if (pattern[i] === "?") {
        i += 1;
        if (pattern[i] === "<") {
          i += 1;
          if (pattern[i] === "=" || pattern[i] === "!") i += 1;
          else {
            while (i < pattern.length && pattern[i] !== ">") i += 1;
            if (i < pattern.length) i += 1;
          }
        } else if (pattern[i] === ":" || pattern[i] === "=" || pattern[i] === "!") {
          i += 1;
        } else {
          while (i < pattern.length && /[a-z-]/u.test(pattern[i]!)) i += 1;
          if (pattern[i] === ":") i += 1;
        }
      }
      closedGroup = false;
      afterQuantifier = false;
      continue;
    }
    if (ch === ")") {
      const inner = groups.pop();
      if (inner !== undefined && inner && groups.length > 0) groups[groups.length - 1] = true;
      lastGroupVariable = inner === true;
      closedGroup = inner !== undefined;
      afterQuantifier = false;
      i += 1;
      continue;
    }
    if (ch === "?" && afterQuantifier) {
      // Lazy modifier of the previous quantifier, not a new quantifier.
      afterQuantifier = false;
      i += 1;
      continue;
    }
    if (ch === "*" || ch === "+" || ch === "?" || ch === "{") {
      let min = 0;
      let max = Infinity;
      let length = 0;
      let variable = true;
      if (ch === "*" || ch === "+") {
        length = 1;
      } else if (ch === "?") {
        max = 1;
        length = 1;
      } else {
        const m = /^\{(\d+)(?:,(\d*))?\}/u.exec(pattern.slice(i));
        if (!m) {
          // A literal "{" is an ordinary atom.
          closedGroup = false;
          afterQuantifier = false;
          i += 1;
          continue;
        }
        min = Number(m[1]);
        if (m[2] === undefined) {
          max = min;
          variable = false;
        } else if (m[2] === "") {
          max = Infinity;
        } else {
          max = Number(m[2]);
          variable = max !== min;
        }
        length = m[0].length;
      }
      if (min > 1_000_000 || (Number.isFinite(max) && max > 10_000_000)) return false;
      if (closedGroup && lastGroupVariable && max > 1) return false;
      if (variable && groups.length > 0) groups[groups.length - 1] = true;
      closedGroup = false;
      afterQuantifier = true;
      i += length;
      continue;
    }
    closedGroup = false;
    afterQuantifier = false;
    i += 1;
  }
  return true;
}

const statusCache = new Map<string, CustomRulesStatus>();

function cacheKey(repoRoot: string | undefined): string {
  return repoRoot ? path.resolve(repoRoot) : "";
}

function rememberStatus(repoRoot: string | undefined, status: CustomRulesStatus): CustomRulesStatus {
  const key = cacheKey(repoRoot);
  if (!statusCache.has(key) && statusCache.size >= 256) {
    const oldest = statusCache.keys().next().value;
    if (oldest !== undefined) statusCache.delete(oldest);
  }
  statusCache.set(key, status);
  return status;
}

function trustHint(digest: string): string {
  return `项目自定义规则未获授权，未加载。请用户核对规则后在项目根目录执行 node "<插件目录>/bin/craft-trust.mjs" trust --kind ${TRUST_KIND} --digest ${digest} --root .`;
}

function parseCustomRules(contents: readonly Buffer[]): { rules: Rule[]; rejectedRules: number; truncated: boolean } {
  const rules: Rule[] = [];
  let rejectedRules = 0;
  let truncated = false;
  for (const content of contents) {
    if (rules.length >= MAX_CUSTOM_RULES) {
      truncated = true;
      break;
    }
    const raw = content.toString("utf8");
    const blocks = raw.split(/\n(?=---\s*\n\s*name\s*:)/u);
    for (const block of blocks) {
      if (rules.length >= MAX_CUSTOM_RULES) {
        truncated = true;
        break;
      }
      const m = /^---\s*\n([\s\S]*?)\n---/u.exec(block.trim());
      if (!m) continue;
      const fm = m[1]!;
      const field = (key: string): string => {
        const hit = new RegExp(`^${key}\\s*:\\s*(.+)$`, "mu").exec(fm);
        return hit ? hit[1]!.trim().replace(/^["']|["']$/gu, "") : "";
      };
      if (field("enabled").toLowerCase() === "false") continue;
      const rawName = field("name").toLowerCase().replace(/[^a-z0-9_]/gu, "_");
      const pattern = field("pattern");
      // Built-in names select special masking behavior, even when their rules are disabled.
      if (!RULE_NAME_RE.test(rawName) || !pattern || DEFAULT_RULES.some(rule => rule.name === rawName)) {
        rejectedRules += 1;
        continue;
      }
      const rawFlags = field("flags");
      let flags: string | undefined;
      if (rawFlags) {
        // Only i/u are allowed from project rules; g/d are rebuilt by the Sanitizer and
        // other flags (m/s/y) are not accepted.
        if (!FLAGS_RE.test(rawFlags) || new Set(rawFlags).size !== rawFlags.length) {
          rejectedRules += 1;
          continue;
        }
        flags = [...rawFlags].sort().join("");
      }
      if (pattern.length > MAX_PATTERN_CHARS || !isSafeCustomPattern(pattern)) {
        rejectedRules += 1;
        continue;
      }
      try {
        // Validate regex syntax eagerly so malformed user rules never crash hooks.
        new RegExp(pattern, flags);
      } catch {
        rejectedRules += 1;
        continue;
      }
      rules.push({ name: rawName, pattern, flags, enabled: true });
    }
  }
  return { rules, rejectedRules, truncated };
}

interface Evaluation {
  readonly status: CustomRulesStatus;
  readonly rules: Rule[];
}

function evaluateCustomRules(repoRoot: string | undefined, options: CustomRulesOptions = {}): Evaluation {
  if (!repoRoot) {
    return {
      status: rememberStatus(undefined, {
        state: "none", trusted: true, count: 0, digest: "", reason: "no_repo_root",
        files: [], skippedFiles: 0, rejectedRules: 0, truncated: false,
      }),
      rules: [],
    };
  }
  const root = path.resolve(repoRoot);
  const craftDir = path.join(root, ".craft");
  if (!isRegularDir(craftDir)) {
    return {
      status: rememberStatus(root, {
        state: "none", trusted: true, count: 0, digest: "", reason: "no_custom_rules",
        files: [], skippedFiles: 0, rejectedRules: 0, truncated: false,
      }),
      rules: [],
    };
  }

  const candidates: string[] = [];
  for (const name of ["datasec-rules.local.md", "datasec-rules.md"]) {
    const f = path.join(craftDir, name);
    if (isRegularNonSymlink(f)) candidates.push(f);
  }
  const rulesDir = path.join(craftDir, "datasec-rules");
  if (isRegularDir(rulesDir)) {
    try {
      for (const entry of fs.readdirSync(rulesDir).sort()) {
        if (!entry.endsWith(".md")) continue;
        const f = path.join(rulesDir, entry);
        if (isRegularNonSymlink(f)) candidates.push(f);
      }
    } catch { /* Unreadable rules directory is ignored. */ }
  }

  let skippedFiles = 0;
  const files: string[] = [];
  for (const file of candidates) {
    const stat = regularFile(file);
    if (!stat || stat.size > MAX_RULE_FILE_BYTES || files.length >= MAX_RULE_FILES) {
      skippedFiles += 1;
      continue;
    }
    files.push(file);
  }
  const displayFiles = files.map(file => path.relative(root, file).replace(/\\/gu, "/"));
  if (!files.length) {
    return {
      status: rememberStatus(root, {
        state: "none", trusted: true, count: 0, digest: "", reason: "no_custom_rules",
        files: [], skippedFiles, rejectedRules: 0, truncated: false,
      }),
      rules: [],
    };
  }

  // Match shared/trust.digestFiles byte-for-byte, then parse the same snapshot after approval.
  const snapshot = new Map<string, Buffer>();
  const hash = createHash("sha256");
  let remaining = MAX_RULE_FILE_BYTES;
  try {
    for (const file of [...files].sort()) {
      const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
      try {
        const stat = fs.fstatSync(fd);
        if (!stat.isFile()) throw new Error("Not a regular file");
        remaining -= stat.size;
        if (remaining < 0) break;
        const bytes = Buffer.alloc(stat.size);
        if (fs.readSync(fd, bytes) !== bytes.length) throw new Error("Incomplete rule file");
        snapshot.set(file, bytes);
        hash.update(file.replace(/\\/gu, "/")).update("\0").update(bytes).update("\0");
      } finally {
        fs.closeSync(fd);
      }
    }
  } catch { /* A failed read invalidates the entire snapshot. */ }
  if (snapshot.size !== files.length) {
    return {
      status: rememberStatus(root, {
        state: "rejected", trusted: false, count: 0, digest: "",
        reason: remaining < 0 ? "total_size_exceeded" : "rule_read_failed",
        files: displayFiles, skippedFiles: skippedFiles + files.length, rejectedRules: 0, truncated: false,
      }),
      rules: [],
    };
  }
  const digest = "sha256:" + hash.digest("hex");
  let verdict: { trusted: boolean; reason?: string };
  try {
    verdict = isTrusted(TRUST_KIND, root, digest, { dataDir: options.dataDir });
  } catch {
    verdict = { trusted: false, reason: "trust_check_failed" };
  }
  if (!verdict.trusted) {
    return {
      status: rememberStatus(root, {
        state: "untrusted", trusted: false, count: 0, digest, reason: verdict.reason || "not_trusted",
        files: displayFiles, skippedFiles, rejectedRules: 0, truncated: false, hint: trustHint(digest),
      }),
      rules: [],
    };
  }

  const { rules, rejectedRules, truncated } = parseCustomRules(files.map(file => snapshot.get(file)!));
  const state: CustomRulesState = rules.length > 0 ? "active" : rejectedRules > 0 ? "rejected" : "empty";
  return {
    status: rememberStatus(root, {
      state, trusted: true, count: rules.length, digest, reason: verdict.reason || "trusted_digest",
      files: displayFiles, skippedFiles, rejectedRules, truncated,
    }),
    rules,
  };
}

/**
 * Load declarative project custom redaction rules from `.craft/datasec-rules.local.md`,
 * `.craft/datasec-rules.md` or `.craft/datasec-rules/*.md` (hookify-style YAML frontmatter).
 * Symlinks and files over 64 KiB are rejected. Rules are only loaded when the combined file
 * digest is trusted for kind `datasec-custom-rules` (ADR-0005); otherwise [] is returned.
 */
export function loadCustomDatasecRules(repoRoot: string | undefined, options: CustomRulesOptions = {}): Rule[] {
  return evaluateCustomRules(repoRoot, options).rules;
}

/** Status of project custom rules for CLI `rules` / `status` / `doctor` output. Returns the
 * most recent evaluation cached for `repoRoot` (populated by `loadCustomDatasecRules` /
 * `resolveActiveRules`) or evaluates fresh when no cached status exists or options are given. */
export function getCustomRulesStatus(repoRoot: string | undefined, options?: CustomRulesOptions): CustomRulesStatus {
  const key = cacheKey(repoRoot);
  if (options === undefined && statusCache.has(key)) return statusCache.get(key)!;
  return evaluateCustomRules(repoRoot, options).status;
}

export function resolveActiveRules(repoRoot: string | undefined, env: NodeJS.ProcessEnv = process.env): readonly Rule[] {
  const requested = [env.CRAFT_DATASEC_RULES, env.CRAFT_DATASEC_PROFILE === "strict" ? "identity,bank" : ""].filter(Boolean);
  const disabled = new Set(env.CRAFT_DATASEC_DISABLED_RULES?.split(",").map(s => s.trim()));
  const base = enabledBuiltinRules(requested.join(",") || undefined, env.CRAFT_DATASEC_PROFILE === "strict")
    .map(rule => (disabled.has(rule.name) ? { ...rule, enabled: false } : rule));
  const custom = loadCustomDatasecRules(repoRoot, { dataDir: env.CRAFT_DATA_DIR });
  return custom.length > 0 ? [...base, ...custom] : base;
}

export interface PauseState {
  readonly paused: boolean;
  readonly expiresAt?: string;
  readonly reason?: string;
  readonly autoResumed?: boolean;
}

function pauseStatePath(root: string): string {
  return path.join(root, "pause-state.json");
}

/** Pause redaction temporarily with a mandatory TTL so protection auto-resumes. */
export function setPauseState(root: string, paused: boolean, options: { ttlMs?: number; reason?: string; nowMs?: number } = {}): PauseState {
  const file = pauseStatePath(root);
  if (!paused) {
    if (fs.existsSync(file)) fs.rmSync(file, { force: true });
    return { paused: false };
  }
  const nowMs = options.nowMs ?? Date.now();
  const ttlMs = Math.max(60_000, Math.min(options.ttlMs ?? DEFAULT_PAUSE_TTL_MS, 4 * 60 * 60 * 1000));
  const state: PauseState = {
    paused: true,
    expiresAt: new Date(nowMs + ttlMs).toISOString(),
    reason: (options.reason || "manual temporary pause").slice(0, 120),
  };
  fs.mkdirSync(root, { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify(state, null, 2)}\n`, "utf8");
  return state;
}

/** Read pause state; automatically clears and resumes once TTL expires. */
export function readPauseState(root: string, nowMs = Date.now()): PauseState {
  const file = pauseStatePath(root);
  if (!fs.existsSync(file)) return { paused: false };
  try {
    const parsed = JSON.parse(fs.readFileSync(file, "utf8")) as PauseState;
    if (!parsed.paused) return { paused: false };
    const exp = parsed.expiresAt ? Date.parse(parsed.expiresAt) : 0;
    if (!Number.isFinite(exp) || exp <= nowMs) {
      fs.rmSync(file, { force: true });
      return { paused: false, autoResumed: true };
    }
    return parsed;
  } catch {
    return { paused: false };
  }
}
