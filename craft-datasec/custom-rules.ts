import fs from "node:fs";
import path from "node:path";
import { enabledBuiltinRules, type Rule } from "./rules.ts";

const RULE_NAME_RE = /^[a-z][a-z0-9_]{0,31}$/u;
const DEFAULT_PAUSE_TTL_MS = 30 * 60 * 1000;

function isRegularNonSymlink(filePath: string): boolean {
  try {
    const stat = fs.lstatSync(filePath);
    return stat.isFile() && !stat.isSymbolicLink();
  } catch {
    return false;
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
 * Load declarative project custom redaction rules from `.craft/datasec-rules.local.md`
 * or `.craft/datasec-rules/*.md` (hookify-style YAML frontmatter). Symlinks are rejected.
 */
export function loadCustomDatasecRules(repoRoot: string | undefined): Rule[] {
  if (!repoRoot) return [];
  const craftDir = path.join(repoRoot, ".craft");
  if (!isRegularDir(craftDir)) return [];

  const files: string[] = [];
  for (const name of ["datasec-rules.local.md", "datasec-rules.md"]) {
    const f = path.join(craftDir, name);
    if (isRegularNonSymlink(f)) files.push(f);
  }
  const rulesDir = path.join(craftDir, "datasec-rules");
  if (isRegularDir(rulesDir)) {
    for (const entry of fs.readdirSync(rulesDir).sort()) {
      if (!entry.endsWith(".md")) continue;
      const f = path.join(rulesDir, entry);
      if (isRegularNonSymlink(f)) files.push(f);
    }
  }

  const rules: Rule[] = [];
  for (const file of files) {
    const raw = fs.readFileSync(file, "utf8");
    const blocks = raw.split(/\n(?=---\s*\n\s*name\s*:)/u);
    for (const block of blocks) {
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
      if (!RULE_NAME_RE.test(rawName) || !pattern) continue;
      const flags = field("flags") || undefined;
      try {
        // Validate regex syntax eagerly so malformed user rules never crash hooks.
        new RegExp(pattern, flags);
      } catch {
        continue;
      }
      rules.push({ name: rawName, pattern, flags, enabled: true });
    }
  }
  return rules;
}

export function resolveActiveRules(repoRoot: string | undefined, env: NodeJS.ProcessEnv = process.env): readonly Rule[] {
  const requested = [env.CRAFT_DATASEC_RULES, env.CRAFT_DATASEC_PROFILE === "strict" ? "identity,bank" : ""].filter(Boolean);
  const disabled = new Set(env.CRAFT_DATASEC_DISABLED_RULES?.split(",").map(s => s.trim()));
  const base = enabledBuiltinRules(requested.join(",") || undefined, env.CRAFT_DATASEC_PROFILE === "strict")
    .map(rule => (disabled.has(rule.name) ? { ...rule, enabled: false } : rule));
  const custom = loadCustomDatasecRules(repoRoot);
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
