/**
 * Safe `index.md`-guided Markdown & Obsidian Wiki retrieval provider (`craft-context`).
 *
 * Absorbs `melos-recall` into `craft-context` (R2) and adds Obsidian `[[slug]]`
 * wiki index support (R4) under one deterministic, zero-dependency provider:
 *   - Only indexes Markdown pages explicitly linked from `index.md`.
 *   - Strips YAML frontmatter, fenced/indented code blocks, inline code, and HTML comments.
 *   - Supports standard Markdown links (`[label](path.md)`, `[label]: path.md`) AND
 *     Obsidian wikilinks (`[[slug]]`, `[[slug|alias]]`, `[[dir/slug]]`).
 *   - Enforces strict root containment and rejects symlinks, absolute targets, URLs,
 *     control chars, and path traversal.
 */
import fs from "node:fs";
import path from "node:path";

const CONTROL_RE = /[\x00-\x1f\x7f-\x9f\u2028\u2029]/u;
const FENCE_RE = /^ {0,3}(`{3,}|~{3,})/u;
const MD_LINK_RE = /(!?)\[([^\]]*)\]\(([^)\s]+)(?:\s+(?:"[^"]*"|'[^']*'))?\)/gu;
const REF_DEF_RE = /^ {0,3}\[([^\]]+)\]:[ \t]*<?([^>\s]+)>?(?:[ \t]+(?:"[^"]*"|'[^']*'))?[ \t]*$/u;
const REF_USE_RE = /(!?)\[([^\]]+)\]\[([^\]]*)\]/gu;
const WIKILINK_RE = /(!?)\[\[([^\]|#\r\n]+)(?:#[^\]|\r\n]*)?(?:\|[^\]\r\n]*)?\]\]/gu;
const MAX_INDEX_BYTES = 1024 * 1024;
const MAX_VISITED_FILES = 4000;
const MAX_INDEXED_PAGES = 500;

function stripFrontmatter(lines: string[]): string[] {
  if (lines[0]?.trim() !== "---") return lines;
  for (let i = 1; i < lines.length; i += 1) {
    if (lines[i].trim() === "---") return lines.slice(i + 1);
  }
  return lines;
}

/** Yield visible lines outside frontmatter, code blocks, inline code, and HTML comments. */
export function visibleIndexLines(text: string): string[] {
  const rawLines = stripFrontmatter(text.replace(/\r\n?/gu, "\n").split("\n"));
  const out: string[] = [];
  let fence = "";
  let inComment = false;

  for (const line of rawLines) {
    if (fence) {
      const closeRe = new RegExp(`^ {0,3}${fence[0]}{${fence.length},}[ \\t]*$`, "u");
      if (closeRe.test(line)) fence = "";
      continue;
    }
    if (!inComment) {
      if (line.replace(/\t/gu, "    ").startsWith("    ")) continue;
      const open = FENCE_RE.exec(line);
      if (open) {
        fence = open[1];
        continue;
      }
    }
    let cleaned = "";
    let i = 0;
    while (i < line.length) {
      if (inComment) {
        const end = line.indexOf("-->", i);
        if (end === -1) break;
        inComment = false;
        i = end + 3;
        cleaned += "\0";
        continue;
      }
      if (line.startsWith("<!--", i)) {
        inComment = true;
        i += 4;
        cleaned += "\0";
        continue;
      }
      if (line[i] === "`") {
        let ticks = 1;
        while (line[i + ticks] === "`") ticks += 1;
        const delim = "`".repeat(ticks);
        const close = line.indexOf(delim, i + ticks);
        if (close !== -1) {
          i = close + ticks;
          cleaned += "\0";
          continue;
        }
      }
      cleaned += line[i];
      i += 1;
    }
    out.push(cleaned);
  }
  return out;
}

export function extractIndexTargets(indexText: string): { markdownTargets: string[]; wikiSlugs: string[] } {
  const lines = visibleIndexLines(indexText);
  const definitions = new Map<string, string>();
  const contentLines: string[] = [];

  for (const line of lines) {
    const def = REF_DEF_RE.exec(line);
    if (def) {
      const key = def[1].trim().replace(/\s+/gu, " ").toLowerCase();
      if (key && !key.includes("\0") && def[2] && !definitions.has(key)) {
        definitions.set(key, def[2]);
      }
      continue;
    }
    contentLines.push(line);
  }

  const markdownTargets: string[] = [];
  const wikiSlugs: string[] = [];

  for (const line of contentLines) {
    for (const m of line.matchAll(MD_LINK_RE)) {
      if (m[1] === "!") continue; // ignore image embeds
      const raw = m[3].replace(/^<|>$/gu, "").trim();
      if (raw) markdownTargets.push(raw);
    }
    for (const m of line.matchAll(REF_USE_RE)) {
      if (m[1] === "!") continue;
      const key = (m[3] || m[2]).trim().replace(/\s+/gu, " ").toLowerCase();
      const target = definitions.get(key);
      if (target) markdownTargets.push(target);
    }
    for (const m of line.matchAll(WIKILINK_RE)) {
      if (m[1] === "!") continue;
      const slug = m[2].trim();
      if (slug) wikiSlugs.push(slug);
    }
  }
  return { markdownTargets, wikiSlugs };
}

function safeRelativeMarkdownPath(rootReal: string, rawTarget: string): string | null {
  if (!rawTarget || CONTROL_RE.test(rawTarget) || rawTarget.startsWith("/") || rawTarget.includes("\\")) return null;
  if (/^[a-z][a-z0-9+.-]*:/iu.test(rawTarget)) return null;
  const withoutHash = rawTarget.split("#")[0].split("?")[0];
  let decoded: string;
  try {
    decoded = decodeURIComponent(withoutHash);
  } catch {
    return null;
  }
  if (!decoded || CONTROL_RE.test(decoded) || decoded.startsWith("/") || decoded.includes("\\") || /^[a-z][a-z0-9+.-]*:/iu.test(decoded)) {
    return null;
  }
  if (!/\.(?:md|markdown)$/iu.test(decoded)) return null;

  let current = rootReal;
  for (const part of decoded.split("/")) {
    if (!part || part === ".") continue;
    if (part !== ".." && (part.startsWith(".") || /[\\:*?"<>|\p{Cc}]|[ .]$/u.test(part) || /^(?:con|aux|prn|nul|lpt[1-9]|com[1-9])(?:\.|$)/iu.test(part))) {
      return null;
    }
    if (!fs.existsSync(current) || !fs.lstatSync(current).isDirectory()) return null;
    if (part === "..") {
      if (current === rootReal) return null;
      current = path.dirname(current);
    } else {
      current = path.join(current, part);
      const st = fs.lstatSync(current, { throwIfNoEntry: false });
      if (!st || st.isSymbolicLink()) return null;
    }
  }
  const st = fs.lstatSync(current, { throwIfNoEntry: false });
  if (!st || !st.isFile() || st.isSymbolicLink() || st.nlink !== 1 || st.size > MAX_INDEX_BYTES) return null;
  const resolved = fs.realpathSync.native(current);
  const rel = path.relative(rootReal, resolved);
  if (!rel || rel.length > 440 || path.isAbsolute(rel) || rel === ".." || rel.startsWith(`..${path.sep}`)) return null;
  return rel.split(path.sep).join("/");
}

function buildWikiSlugMap(rootReal: string): Map<string, string[]> {
  const bySlug = new Map<string, string[]>();
  let visited = 0;
  function walk(dir: string, prefix: string) {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      visited += 1;
      if (visited > MAX_VISITED_FILES) return;
      if (entry.name.startsWith(".") || entry.isSymbolicLink()) continue;
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full, rel);
      } else if (entry.isFile() && /\.(?:md|markdown)$/iu.test(entry.name) && rel.toLowerCase() !== "index.md") {
        const stem = entry.name.replace(/\.(?:md|markdown)$/iu, "").toLowerCase();
        const relNoExt = rel.replace(/\.(?:md|markdown)$/iu, "").toLowerCase();
        for (const key of new Set([stem, relNoExt])) {
          const list = bySlug.get(key) ?? [];
          list.push(rel);
          bySlug.set(key, list);
        }
      }
    }
  }
  walk(rootReal, "");
  return bySlug;
}

/**
 * List all safe relative Markdown paths explicitly linked from `<root>/index.md`.
 * Rejects symlinked root or symlinked index.md.
 */
export function listIndexedMarkdownPages(baseDir: string): string[] {
  const rootStat = fs.lstatSync(baseDir, { throwIfNoEntry: false });
  if (!rootStat || rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
    throw new Error("invalid_index_directory");
  }
  const rootReal = fs.realpathSync.native(baseDir);
  const indexPath = path.join(rootReal, "index.md");
  const indexStat = fs.lstatSync(indexPath, { throwIfNoEntry: false });
  if (!indexStat || indexStat.isSymbolicLink() || !indexStat.isFile() || indexStat.size > MAX_INDEX_BYTES) {
    throw new Error("missing_or_invalid_index_md");
  }
  const indexText = fs.readFileSync(indexPath, "utf8").replace(/^\uFEFF/u, "");
  const { markdownTargets, wikiSlugs } = extractIndexTargets(indexText);

  const seen = new Set<string>();
  const pages: string[] = [];
  const pushPage = (rel: string) => {
    if (rel.toLowerCase() === "index.md" || seen.has(rel) || pages.length >= MAX_INDEXED_PAGES) return;
    seen.add(rel);
    pages.push(rel);
  };

  for (const target of markdownTargets) {
    const rel = safeRelativeMarkdownPath(rootReal, target);
    if (rel) pushPage(rel);
  }

  if (wikiSlugs.length > 0) {
    const slugMap = buildWikiSlugMap(rootReal);
    for (const slug of wikiSlugs) {
      if (CONTROL_RE.test(slug) || slug.includes("\\") || slug.includes("..")) continue;
      const direct = safeRelativeMarkdownPath(rootReal, /\.(?:md|markdown)$/iu.test(slug) ? slug : `${slug}.md`);
      if (direct) {
        pushPage(direct);
        continue;
      }
      const matches = slugMap.get(slug.toLowerCase());
      if (matches && matches.length > 0) {
        for (const rel of matches) pushPage(rel);
      }
    }
  }

  return pages;
}
