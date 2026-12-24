/**
 * Cross-CLI Memory Hub (`craft-context`): read-only incremental ingestion of
 * Codex (`~/.codex/memories_v2/`) and Claude Code (`~/.claude/projects/.../memory/`)
 * into `~/.craft_data/` with Hot/Cold separation, parent-workspace penetration,
 * and same-host deduplication.
 */
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Sanitizer, EXTENDED_RULES } from "@craft/capability-datasec/rules";
import { ensureProjectMeta, resolveCraftDataRoot, resolveProjectAnchor } from "../shared/project-anchor.mjs";

export type HostSource = "codex" | "claude";

export interface HotHostItem {
  id: string;
  sourceHost: HostSource;
  scope: "global" | "project";
  projectSlug: string | null;
  title: string;
  body: string;
  sourceFile: string;
  updatedAt: string;
}

export interface SessionArchiveItem {
  id: string;
  sourceHost: HostSource;
  threadId: string;
  cwd: string;
  projectSlug: string | null;
  title: string;
  excerpt: string;
  sourceFile: string;
  updatedAt: string;
}

export interface HostSyncState {
  schema: "craft.host-sync.v1";
  syncedAt: string;
  files: Record<string, { mtimeMs: number; sha256: string }>;
  hotItems: HotHostItem[];
  sessionArchives: SessionArchiveItem[];
}

export interface SyncHostOptions {
  sources?: readonly HostSource[];
  codexDir?: string;
  claudeProjectsDir?: string;
  dataDir?: string;
  homeDir?: string;
  dryRun?: boolean;
}

const HOT_CODEX_SECTIONS = new Set(["user profile", "user preferences", "general tips"]);

function redactText(raw: string): string {
  const sanitizer = new Sanitizer(EXTENDED_RULES, (name) => `[REDACTED_${name.toUpperCase()}]`);
  return sanitizer.text(raw).trim();
}

function sha256(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

function syncStatePath(options: { dataDir?: string; homeDir?: string } = {}): string {
  return path.join(resolveCraftDataRoot(options), "runtime", "host-memory-sync.json");
}

export function readHostSyncState(options: { dataDir?: string; homeDir?: string } = {}): HostSyncState {
  const file = syncStatePath(options);
  if (!fs.existsSync(file)) {
    return { schema: "craft.host-sync.v1", syncedAt: "", files: {}, hotItems: [], sessionArchives: [] };
  }
  try {
    const parsed = JSON.parse(fs.readFileSync(file, "utf8")) as Partial<HostSyncState>;
    return {
      schema: "craft.host-sync.v1",
      syncedAt: typeof parsed.syncedAt === "string" ? parsed.syncedAt : "",
      files: parsed.files && typeof parsed.files === "object" ? parsed.files : {},
      hotItems: Array.isArray(parsed.hotItems) ? parsed.hotItems : [],
      sessionArchives: Array.isArray(parsed.sessionArchives) ? parsed.sessionArchives : [],
    };
  } catch {
    return { schema: "craft.host-sync.v1", syncedAt: "", files: {}, hotItems: [], sessionArchives: [] };
  }
}

function writeAtomic(filePath: string, content: string): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, content, { encoding: "utf8", mode: 0o600 });
  fs.renameSync(tmp, filePath);
}

function parseMarkdownSections(text: string): Array<{ heading: string; body: string }> {
  const sections: Array<{ heading: string; body: string }> = [];
  let heading = "";
  let buf: string[] = [];
  for (const line of text.split(/\r?\n/u)) {
    const m = line.match(/^##\s+(.+)$/u);
    if (m) {
      if (heading && buf.join("\n").trim()) sections.push({ heading, body: buf.join("\n").trim() });
      heading = m[1].trim();
      buf = [];
    } else if (heading) {
      buf.push(line);
    }
  }
  if (heading && buf.join("\n").trim()) sections.push({ heading, body: buf.join("\n").trim() });
  return sections;
}

/** Decode Claude encoded project folder name (e.g. `-Users-foo-work-app`) back to an existing path if possible. */
export function decodeClaudeProjectDir(encoded: string): string | null {
  if (!encoded.startsWith("-")) return null;
  const segments = encoded.slice(1).split("-").filter(Boolean);
  let cur = "/";
  let i = 0;
  while (i < segments.length) {
    let matched = false;
    for (let end = segments.length; end > i; end -= 1) {
      const candidate = path.join(cur, segments.slice(i, end).join("-"));
      if (fs.existsSync(candidate)) {
        cur = candidate;
        i = end;
        matched = true;
        break;
      }
    }
    if (!matched) return null;
  }
  return fs.existsSync(cur) ? cur : null;
}

function parseCodexRolloutSummary(filePath: string, raw: string, options: SyncHostOptions): SessionArchiveItem {
  const lines = raw.split(/\r?\n/u);
  let threadId = "";
  let updatedAt = "";
  let cwd = "";
  let bodyStart = 0;
  for (let i = 0; i < Math.min(lines.length, 15); i += 1) {
    const line = lines[i].trim();
    if (line.startsWith("thread_id:")) { threadId = line.slice("thread_id:".length).trim(); bodyStart = i + 1; }
    else if (line.startsWith("updated_at:")) { updatedAt = line.slice("updated_at:".length).trim(); bodyStart = i + 1; }
    else if (line.startsWith("cwd:")) { cwd = line.slice("cwd:".length).trim(); bodyStart = i + 1; }
    else if (line.startsWith("rollout_path:")) { bodyStart = i + 1; }
  }
  const stem = path.basename(filePath, ".md");
  const title = stem.replace(/^\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-[A-Za-z0-9]+-/u, "").replace(/_/gu, " ").trim() || stem;
  const body = redactText(lines.slice(bodyStart).join("\n")).slice(0, 900);
  const anchor = cwd && fs.existsSync(cwd) ? resolveProjectAnchor(cwd, options) : null;
  const projectSlug = anchor && anchor.kind !== "ephemeral" ? anchor.slug : null;
  return {
    id: `codex-session-${sha256(filePath).slice(0, 12)}`,
    sourceHost: "codex",
    threadId,
    cwd,
    projectSlug,
    title,
    excerpt: body,
    sourceFile: filePath,
    updatedAt: updatedAt || new Date().toISOString(),
  };
}

/** Incrementally ingest Codex & Claude memories into `~/.craft_data/` (read-only on host dirs). */
export function syncHostMemories(options: SyncHostOptions = {}) {
  const homeDir = options.homeDir || os.homedir();
  const dataRoot = resolveCraftDataRoot({ dataDir: options.dataDir, homeDir });
  const sources = new Set<HostSource>(options.sources && options.sources.length ? options.sources : ["codex", "claude"]);
  const codexDir = options.codexDir || path.join(homeDir, ".codex", "memories_v2");
  const claudeProjectsDir = options.claudeProjectsDir || path.join(homeDir, ".claude", "projects");

  const state = readHostSyncState({ dataDir: dataRoot, homeDir });
  const hotById = new Map<string, HotHostItem>(state.hotItems.map((item) => [item.id, item]));
  const archiveById = new Map<string, SessionArchiveItem>(state.sessionArchives.map((item) => [item.id, item]));
  const nextFiles = { ...state.files };
  let updatedHot = 0;
  let updatedCold = 0;
  let skipped = 0;

  const isUnchanged = (filePath: string, mtimeMs: number, digest: string): boolean => {
    const prev = nextFiles[filePath];
    return Boolean(prev && prev.mtimeMs === mtimeMs && prev.sha256 === digest);
  };

  // 1. Codex: Hot = memory_summary.md core sections; Cold = rollout_summaries/*.md
  if (sources.has("codex") && fs.existsSync(codexDir)) {
    const summaryPath = path.join(codexDir, "memory_summary.md");
    if (fs.existsSync(summaryPath)) {
      const st = fs.statSync(summaryPath);
      const raw = fs.readFileSync(summaryPath, "utf8");
      const digest = sha256(raw);
      if (isUnchanged(summaryPath, st.mtimeMs, digest)) {
        skipped += 1;
      } else {
        const sections = parseMarkdownSections(raw).filter((s) => HOT_CODEX_SECTIONS.has(s.heading.toLowerCase()));
        const prefBlocks: string[] = [];
        for (const sec of sections) {
          const clean = redactText(sec.body).slice(0, 1_500);
          if (!clean) continue;
          const id = `codex-global-${sec.heading.toLowerCase().replace(/[^a-z0-9]+/gu, "-")}`;
          hotById.set(id, {
            id,
            sourceHost: "codex",
            scope: "global",
            projectSlug: null,
            title: `Codex ${sec.heading}`,
            body: clean,
            sourceFile: summaryPath,
            updatedAt: new Date(st.mtimeMs).toISOString(),
          });
          prefBlocks.push(`## ${sec.heading}\n\n${clean}`);
          updatedHot += 1;
        }
        if (!options.dryRun && prefBlocks.length > 0) {
          writeAtomic(path.join(dataRoot, "global", "preferences.md"), `# Preferences (Synced)\n\n${prefBlocks.join("\n\n")}\n`);
        }
        nextFiles[summaryPath] = { mtimeMs: st.mtimeMs, sha256: digest };
      }
    }

    const rolloutsDir = path.join(codexDir, "rollout_summaries");
    if (fs.existsSync(rolloutsDir)) {
      for (const name of fs.readdirSync(rolloutsDir).filter((f) => f.endsWith(".md")).sort()) {
        const full = path.join(rolloutsDir, name);
        let st: fs.Stats;
        try { st = fs.statSync(full); } catch { continue; }
        const prev = nextFiles[full];
        if (prev && prev.mtimeMs === st.mtimeMs) {
          skipped += 1;
          continue;
        }
        const raw = fs.readFileSync(full, "utf8");
        const digest = sha256(raw);
        if (isUnchanged(full, st.mtimeMs, digest)) {
          skipped += 1;
          continue;
        }
        const archive = parseCodexRolloutSummary(full, raw, { dataDir: dataRoot, homeDir });
        archiveById.set(archive.id, archive);
        nextFiles[full] = { mtimeMs: st.mtimeMs, sha256: digest };
        updatedCold += 1;
      }
    }
  }

  // 2. Claude Code: Hot = ~/.claude/projects/<encoded>/memory/*.md
  if (sources.has("claude") && fs.existsSync(claudeProjectsDir)) {
    for (const dirEntry of fs.readdirSync(claudeProjectsDir, { withFileTypes: true })) {
      if (!dirEntry.isDirectory()) continue;
      const memDir = path.join(claudeProjectsDir, dirEntry.name, "memory");
      if (!fs.existsSync(memDir)) continue;
      const decoded = decodeClaudeProjectDir(dirEntry.name);
      const anchor = decoded ? resolveProjectAnchor(decoded, { dataDir: dataRoot, homeDir }) : null;
      const formal = anchor && anchor.kind !== "ephemeral" ? anchor : null;

      for (const fileName of fs.readdirSync(memDir).filter((f) => f.endsWith(".md")).sort()) {
        if (fileName === "MEMORY.md") continue;
        const full = path.join(memDir, fileName);
        let st: fs.Stats;
        try { st = fs.statSync(full); } catch { continue; }
        const prev = nextFiles[full];
        if (prev && prev.mtimeMs === st.mtimeMs) {
          skipped += 1;
          continue;
        }
        const raw = fs.readFileSync(full, "utf8");
        const digest = sha256(raw);
        if (isUnchanged(full, st.mtimeMs, digest)) {
          skipped += 1;
          continue;
        }
        const clean = redactText(raw).slice(0, 1_500);
        if (!clean) continue;
        const id = `claude-${sha256(full).slice(0, 12)}`;
        const item: HotHostItem = {
          id,
          sourceHost: "claude",
          scope: formal ? "project" : "global",
          projectSlug: formal ? formal.slug : null,
          title: path.basename(fileName, ".md"),
          body: clean,
          sourceFile: full,
          updatedAt: new Date(st.mtimeMs).toISOString(),
        };
        hotById.set(id, item);
        if (!options.dryRun) {
          const outDir = formal ? formal.knowledgeDir : path.join(dataRoot, "global", "knowledge");
          if (formal) ensureProjectMeta(formal);
          writeAtomic(path.join(outDir, `claude-${path.basename(fileName)}`), `${clean}\n`);
        }
        nextFiles[full] = { mtimeMs: st.mtimeMs, sha256: digest };
        updatedHot += 1;
      }
    }
  }

  const nextState: HostSyncState = {
    schema: "craft.host-sync.v1",
    syncedAt: new Date().toISOString(),
    files: nextFiles,
    hotItems: [...hotById.values()],
    sessionArchives: [...archiveById.values()],
  };
  if (!options.dryRun) {
    writeAtomic(syncStatePath({ dataDir: dataRoot, homeDir }), `${JSON.stringify(nextState, null, 2)}\n`);
  }
  return {
    dataRoot,
    dryRun: options.dryRun === true,
    updatedHot,
    updatedCold,
    skipped,
    totalHot: nextState.hotItems.length,
    totalCold: nextState.sessionArchives.length,
  };
}

/** Fast <1ms throttle check for SessionStart auto-sync (checks both Codex & Claude memory mtimes). */
export function maybeThrottledHostSync(options: SyncHostOptions & { minIntervalMs?: number } = {}): boolean {
  const homeDir = options.homeDir || os.homedir();
  const dataRoot = resolveCraftDataRoot({ dataDir: options.dataDir, homeDir });
  const minIntervalMs = options.minIntervalMs ?? 10 * 60 * 1000;
  const state = readHostSyncState({ dataDir: dataRoot, homeDir });
  const lastSync = state.syncedAt ? Date.parse(state.syncedAt) : 0;
  if (Number.isFinite(lastSync) && Date.now() - lastSync < minIntervalMs) return false;
  const codexSummary = path.join(options.codexDir || path.join(homeDir, ".codex", "memories_v2"), "memory_summary.md");
  const prevSummaryMtime = state.files[codexSummary]?.mtimeMs ?? 0;
  const curSummaryMtime = fs.existsSync(codexSummary) ? fs.statSync(codexSummary).mtimeMs : 0;
  let claudeChanged = false;
  const claudeDir = options.claudeProjectsDir || path.join(homeDir, ".claude", "projects");
  if (fs.existsSync(claudeDir)) {
    try {
      for (const entry of fs.readdirSync(claudeDir, { withFileTypes: true })) {
        if (!entry.isDirectory()) continue;
        const memDir = path.join(claudeDir, entry.name, "memory");
        if (fs.existsSync(memDir) && fs.statSync(memDir).mtimeMs > lastSync) {
          claudeChanged = true;
          break;
        }
      }
    } catch { /* ignore */ }
  }
  if (lastSync > 0 && curSummaryMtime <= prevSummaryMtime && !claudeChanged) return false;
  syncHostMemories({ ...options, dataDir: dataRoot, homeDir });
  return true;
}

function queryTokens(query: string): string[] {
  const raw = String(query || "").toLowerCase();
  const ascii = raw.match(/[a-z0-9_./-]{2,}/gu) || [];
  const cjkRuns = raw.match(/[\u4e00-\u9fff]{2,}/gu) || [];
  const cjk = cjkRuns.flatMap((run) => {
    const grams: string[] = [run];
    for (let i = 0; i < run.length - 1; i += 1) grams.push(run.slice(i, i + 2));
    return grams;
  });
  return [...new Set([...ascii, ...cjk])].slice(0, 24);
}

function scoreText(tokens: readonly string[], hay: string): number {
  if (tokens.length === 0) return 0;
  const lower = hay.toLowerCase();
  let hits = 0;
  for (const tok of tokens) {
    if (lower.includes(tok)) hits += 1;
  }
  return hits / tokens.length;
}

/** Search hot synced host knowledge with parent-workspace penetration and same-host dedupe. */
export function searchHostKnowledge(
  query: string,
  options: { cwd?: string; currentHost?: string; limit?: number; dataDir?: string; homeDir?: string } = {},
): Array<HotHostItem & { score: number }> {
  const tokens = queryTokens(query);
  if (tokens.length === 0) return [];
  const state = readHostSyncState(options);
  if (state.hotItems.length === 0) return [];
  const anchor = options.cwd ? resolveProjectAnchor(options.cwd, options) : null;
  const allowedSlugs = new Set<string>();
  if (anchor && anchor.kind !== "ephemeral") {
    allowedSlugs.add(anchor.slug);
    if (anchor.parentWorkspaceSlug) allowedSlugs.add(anchor.parentWorkspaceSlug);
  }
  const host = String(options.currentHost || "").toLowerCase();
  const scored: Array<HotHostItem & { score: number }> = [];
  for (const item of state.hotItems) {
    // Same-host dedupe: Codex already injects its native memory; Claude already injects its native memory.
    if (host && item.sourceHost === host) continue;
    if (item.scope === "project" && item.projectSlug && allowedSlugs.size > 0 && !allowedSlugs.has(item.projectSlug)) {
      continue;
    }
    const base = scoreText(tokens, `${item.title}\n${item.body}`);
    if (base <= 0) continue;
    const boost = item.projectSlug && anchor?.slug === item.projectSlug ? 1.25 : 1;
    scored.push({ ...item, score: Number((base * boost).toFixed(3)) });
  }
  return scored.sort((a, b) => b.score - a.score).slice(0, options.limit ?? 3);
}

/** Explicit cold-archive search over Codex rollout summaries (`--history`). */
export function searchSessionArchives(
  query: string,
  options: { cwd?: string; limit?: number; dataDir?: string; homeDir?: string } = {},
): Array<SessionArchiveItem & { score: number }> {
  const tokens = queryTokens(query);
  if (tokens.length === 0) return [];
  const state = readHostSyncState(options);
  const anchor = options.cwd ? resolveProjectAnchor(options.cwd, options) : null;
  const scored: Array<SessionArchiveItem & { score: number }> = [];
  for (const item of state.sessionArchives) {
    const base = scoreText(tokens, `${item.title}\n${item.excerpt}\n${item.cwd}`);
    if (base <= 0) continue;
    const boost = anchor && item.projectSlug && (item.projectSlug === anchor.slug || item.projectSlug === anchor.parentWorkspaceSlug) ? 1.2 : 1;
    scored.push({ ...item, score: Number((base * boost).toFixed(3)) });
  }
  return scored.sort((a, b) => b.score - a.score).slice(0, options.limit ?? 5);
}
