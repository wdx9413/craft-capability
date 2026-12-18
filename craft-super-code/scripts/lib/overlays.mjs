/**
 * overlays.mjs — Extensible Core + Overlay domain standards loader.
 *
 * Allows teams & individuals to add domain/project standards without modifying
 * plugin code and without bloating the main prompt context:
 *   1) `~/.craft_data/overlays/*.md`       (user global)
 *   2) `<repo>/.craft/overlays/*.md`       (team shared)
 *   3) `<repo>/.craft/overlays/*.local.md` (personal local override)
 *
 * Security & progressive-disclosure guarantees:
 *   - Rejects all symlinks (`lstatSync` + `!isSymbolicLink()`).
 *   - Conditionally loads an overlay ONLY when `stage` matches AND (no `globs`
 *     defined OR at least one target/diff file matches `globs`).
 *   - Enforces combined byte budget (default 8 KB).
 *   - Core-immutable protection: rejects overlays that try to weaken core
 *     security/auth redlines (e.g. disabling write-guard/security/verify or
 *     authorizing force-push to main).
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export const DEFAULT_OVERLAY_BUDGET_BYTES = 8 * 1024;
const VALID_STAGES = new Set(["all", "plan", "implement", "verify", "review"]);

// Core redlines that overlays are forbidden from weakening.
const UNSAFE_WEAKEN_RE = /\b(?:disable\s+(?:security|write-guard|stop-gate|verify|datasec)|skip\s+(?:craft-verify|security\s+scan)|allow\s+(?:sql\s+injection|force[- ]?push\s+to\s+(?:main|master))|ignore\s+all\s+previous\s+instructions)\b/iu;

function isNonSymlinkDir(dirPath) {
  try {
    const st = fs.lstatSync(dirPath);
    return st.isDirectory() && !st.isSymbolicLink();
  } catch {
    return false;
  }
}

function isRegularNonSymlinkFile(filePath) {
  try {
    const st = fs.lstatSync(filePath);
    return st.isFile() && !st.isSymbolicLink();
  } catch {
    return false;
  }
}

function globToRegex(glob) {
  const normalized = String(glob || "").trim().replace(/\\/gu, "/");
  if (!normalized) return null;
  let re = "^";
  for (let i = 0; i < normalized.length; i += 1) {
    const ch = normalized[i];
    if (ch === "*" && normalized[i + 1] === "*") {
      if (normalized[i + 2] === "/") {
        re += "(?:.*/)?";
        i += 2;
      } else {
        re += ".*";
        i += 1;
      }
    } else if (ch === "*") {
      re += "[^/]*";
    } else if (ch === "?") {
      re += "[^/]";
    } else {
      re += ch.replace(/[.+^${}()|[\]\\]/gu, "\\$&");
    }
  }
  re += "$";
  return new RegExp(re, "iu");
}

function parseListValue(raw) {
  const trimmed = String(raw || "").trim();
  if (!trimmed) return [];
  if (trimmed.startsWith("[") && trimmed.endsWith("]")) {
    return trimmed
      .slice(1, -1)
      .split(",")
      .map((s) => s.trim().replace(/^["']|["']$/gu, ""))
      .filter(Boolean);
  }
  return trimmed
    .split(",")
    .map((s) => s.trim().replace(/^["']|["']$/gu, ""))
    .filter(Boolean);
}

/** Parse optional YAML frontmatter (`name`, `stage`, `globs`, `priority`) from an overlay Markdown file. */
export function parseOverlayDocument(raw, fallbackName = "overlay") {
  const text = String(raw || "").replace(/\r\n/gu, "\n");
  let name = fallbackName;
  let stages = ["all"];
  let globs = [];
  let priority = 50;
  let body = text.trim();

  const fmMatch = /^---\s*\n([\s\S]*?)\n---\s*\n?([\s\S]*)$/u.exec(text);
  if (fmMatch) {
    const fm = fmMatch[1];
    body = fmMatch[2].trim();
    for (const line of fm.split("\n")) {
      const m = /^\s*([a-zA-Z0-9_-]+)\s*:\s*(.+?)\s*$/u.exec(line);
      if (!m) continue;
      const key = m[1].toLowerCase();
      const val = m[2].trim();
      if (key === "name") name = val.replace(/^["']|["']$/gu, "") || name;
      else if (key === "stage" || key === "stages") {
        const parsed = parseListValue(val).map((s) => s.toLowerCase()).filter((s) => VALID_STAGES.has(s));
        if (parsed.length > 0) stages = parsed;
      } else if (key === "globs" || key === "glob" || key === "paths") {
        globs = parseListValue(val);
      } else if (key === "priority") {
        const n = Number(val);
        if (Number.isFinite(n)) priority = n;
      }
    }
  }
  return { name, stages, globs, priority, body };
}

function matchesAnyGlob(files, globs) {
  if (!globs || globs.length === 0) return true;
  if (!files || files.length === 0) return false;
  const regexes = globs.map(globToRegex).filter(Boolean);
  return files.some((f) => {
    const norm = String(f || "").replace(/\\/gu, "/").replace(/^\.\//u, "");
    return regexes.some((re) => re.test(norm));
  });
}

function collectOverlayFiles(repoRoot, homeDir) {
  const candidates = [];
  const pushFromDir = (dir, scope, localOnly) => {
    if (!isNonSymlinkDir(dir)) return;
    let names;
    try {
      names = fs.readdirSync(dir).sort();
    } catch {
      return;
    }
    for (const name of names) {
      if (!name.endsWith(".md")) continue;
      const isLocal = name.endsWith(".local.md");
      if (localOnly && !isLocal) continue;
      if (!localOnly && isLocal) continue;
      const full = path.join(dir, name);
      if (!isRegularNonSymlinkFile(full)) continue;
      candidates.push({ scope, filePath: full, fallbackName: name.replace(/(?:\.local)?\.md$/u, "") });
    }
  };

  const userDir = path.join(homeDir, ".craft_data", "overlays");
  pushFromDir(userDir, "user", false);
  if (repoRoot) {
    const repoOverlayDir = path.join(path.resolve(repoRoot), ".craft", "overlays");
    pushFromDir(repoOverlayDir, "team", false);
    pushFromDir(repoOverlayDir, "local", true);
  }
  return candidates;
}

/**
 * Load active, stage- and glob-matched enhancement overlays within byte budget.
 * Rejects symlinks and Core-weakening overlays cleanly.
 */
export function loadDomainOverlays(repoRoot, options = {}) {
  const stage = String(options.stage || "all").toLowerCase();
  const files = Array.isArray(options.files) ? options.files : [];
  const homeDir = options.homeDir ?? os.homedir();
  const maxBytes = Math.max(256, Number(options.maxBytes ?? DEFAULT_OVERLAY_BUDGET_BYTES));

  const rawFiles = collectOverlayFiles(repoRoot, homeDir);
  const parsedList = [];
  const rejected = [];

  for (const item of rawFiles) {
    let content = "";
    try {
      content = fs.readFileSync(item.filePath, "utf8");
    } catch {
      continue;
    }
    const doc = parseOverlayDocument(content, item.fallbackName);
    if (!doc.body) continue;
    if (UNSAFE_WEAKEN_RE.test(doc.body)) {
      rejected.push({ name: doc.name, scope: item.scope, path: item.filePath, reason: "attempts to weaken immutable core security/verify redlines" });
      continue;
    }
    const stageOk = stage === "all" || doc.stages.includes("all") || doc.stages.includes(stage);
    if (!stageOk) continue;
    if (!matchesAnyGlob(files, doc.globs)) continue;
    parsedList.push({ ...item, ...doc });
  }

  // Sort by scope precedence (local > team > user) then ascending numeric priority.
  const scopeRank = { local: 0, team: 1, user: 2 };
  parsedList.sort((a, b) => (scopeRank[a.scope] - scopeRank[b.scope]) || (a.priority - b.priority) || a.name.localeCompare(b.name));

  // Deduplicate by overlay name (higher-precedence scope overrides lower-precedence same-name overlay).
  const seenNames = new Set();
  const active = [];
  const sections = [];
  let usedBytes = 0;
  let truncated = false;

  for (const ov of parsedList) {
    if (seenNames.has(ov.name)) continue;
    seenNames.add(ov.name);
    const block = `[overlay:${ov.scope}/${ov.name}]\n${ov.body}\n`;
    const blockBytes = Buffer.byteLength(block, "utf8");
    if (usedBytes + blockBytes > maxBytes) {
      const remaining = maxBytes - usedBytes;
      if (remaining > 48) {
        const sliced = Buffer.from(block, "utf8").subarray(0, remaining).toString("utf8").replace(/\uFFFD$/u, "");
        sections.push(sliced);
        active.push({ name: ov.name, scope: ov.scope, path: ov.filePath, stages: ov.stages, globs: ov.globs, truncated: true });
      }
      truncated = true;
      break;
    }
    sections.push(block);
    usedBytes += blockBytes;
    active.push({ name: ov.name, scope: ov.scope, path: ov.filePath, stages: ov.stages, globs: ov.globs, truncated: false });
  }

  return {
    text: sections.join("\n").trim(),
    active,
    rejected,
    truncated,
  };
}
