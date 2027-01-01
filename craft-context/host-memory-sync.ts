/**
 * Cross-CLI Memory Hub (`craft-context`): read-only incremental ingestion of
 * Codex (`~/.codex/memories_v2/`) and Claude Code (`~/.claude/projects/.../memory/`)
 * into `~/.craft_data/` with Hot/Cold separation, Windows project-dir decoding,
 * unattributed isolation, source invalidation and shared tombstone revocation.
 */
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Sanitizer, EXTENDED_RULES } from "@craft/capability-datasec/rules";
import { isStaticCodeFact } from 'craft-common-ontology';
import { ensureProjectMeta, resolveCraftDataRoot, resolveProjectAnchor } from "../shared/project-anchor.mjs";
import { wrapUntrustedBlock, sanitizeBodyForContext } from "../shared/untrusted.mjs";
import { fitUntrustedBlocks } from "./recall.ts";
import { containsInstructionInjection } from "./context-governance.ts";
import { acquireLockDir, releaseLockDir, atomicWriteWithFsync } from "./fs-lock.ts";
import {
  readSharedTombstones,
  hashTombstoneText,
  type SharedTombstone,
  hashMatchesTombstone,
  isTombstonedText,
} from "./shared-tombstones.ts";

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
  quarantined?: boolean;
  expiresAt?: string;
  sourceContentHash?: string;
  /** Also match the marked list item and the original, possibly shortened, General Tips section. */
  tipAliases?: string[];
  sourceHostUpdatedAt?: string;
  sourceHostMtimeMs?: number;
  sourceHostSize?: number;
}

export interface SessionArchiveItem {
  id: string;
  sourceHost: HostSource;
  threadId: string;
  cwd: string;
  projectSlug: string | null;
  title: string;
  excerpt: string;
  sourceContentHash?: string;
  sourceFile: string;
  updatedAt: string;
}

export interface UnattributedClaudeItem {
  id: string;
  sourceFile: string;
  title: string;
  preview: string;
  updatedAt: string;
  reason: "undecodable_directory";
}

export interface HostSyncState {
  schema: "craft.host-sync.v1";
  syncedAt: string;
  files: Record<string, { mtimeMs: number; sha256: string; size?: number; sourceHost?: HostSource; projectSlug?: string | null }>;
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

interface DecodeOptions {
  fsExists?: (p: string) => boolean;
  pathImpl?: { join: (...parts: string[]) => string; sep: string };
  cwd?: string;
}

const HOT_CODEX_SECTIONS = new Set(["user profile", "user preferences", "general tips"]);
const ENGLISH_STOPWORDS = new Set([
  "the", "a", "an", "to", "of", "in", "on", "for", "is", "are", "was", "were", "be", "by", "with",
  "as", "at", "it", "this", "that", "these", "those", "and", "or", "not", "please", "can", "could",
  "should", "would", "will",
]);
const CHINESE_STOPWORDS = new Set(["的", "了", "是", "在", "和", "与", "请", "帮我", "一个", "这个", "那个", "进行", "需要"]);
const MIN_HOST_SCORE = 0.25;
const MAX_UNATTRIBUTED_ITEMS = 200;

function redactText(raw: string): string {
  const sanitizer = new Sanitizer(EXTENDED_RULES, (name) => `[REDACTED_${name.toUpperCase()}]`);
  return sanitizer.text(raw).trim();
}

function sha256(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

/** Normalized SHA-256 used for cross-source content deduplication. */
export function hostBodyHash(body: string): string {
  return hashTombstoneText(body);
}

function syncStatePath(options: { dataDir?: string; homeDir?: string } = {}): string {
  return path.join(resolveCraftDataRoot(options), "runtime", "host-memory-sync.json");
}

function unattributedDir(options: { dataDir?: string; homeDir?: string } = {}): string {
  return path.join(resolveCraftDataRoot(options), "runtime", "unattributed-claude");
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

/** Read-only listing of undecodable Claude memory items (never participates in auto recall). */
export function listUnattributed(options: { dataDir?: string; homeDir?: string; limit?: number } = {}): UnattributedClaudeItem[] {
  const dir = unattributedDir(options);
  if (!fs.existsSync(dir)) return [];
  const items: UnattributedClaudeItem[] = [];
  for (const name of fs.readdirSync(dir).filter((f) => f.endsWith(".json")).sort()) {
    try {
      const parsed = JSON.parse(fs.readFileSync(path.join(dir, name), "utf8")) as Partial<UnattributedClaudeItem>;
      if (typeof parsed.id === "string" && typeof parsed.title === "string") {
        items.push({
          id: parsed.id,
          sourceFile: typeof parsed.sourceFile === "string" ? parsed.sourceFile : "",
          title: parsed.title,
          preview: typeof parsed.preview === "string" ? parsed.preview : "",
          updatedAt: typeof parsed.updatedAt === "string" ? parsed.updatedAt : "",
          reason: "undecodable_directory",
        });
      }
    } catch {
      // Skip malformed records.
    }
  }
  return items.slice(0, options.limit ?? 100);
}

function storeUnattributed(filePath: string, title: string, body: string, dataRoot: string): void {
  const dir = unattributedDir({ dataDir: dataRoot });
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const hash = sha256(filePath);
  const id = 'unattributed_' + hash.slice(0, 12);
  const preview = sanitizeBodyForContext(body.replace(/\s+/gu, " ").slice(0, 160), 160);
  atomicWriteWithFsync(path.join(dir, `${hash}.json`), `${JSON.stringify({
    id,
    sourceFile: path.basename(filePath),
    title,
    preview,
    updatedAt: new Date().toISOString(),
    reason: "undecodable_directory",
  }, null, 2)}\n`);
}

function pruneUnattributed(dataRoot: string, active: Set<string>): void {
  const dir = unattributedDir({ dataDir: dataRoot });
  if (!fs.existsSync(dir)) return;
  const records = fs.readdirSync(dir).filter(name => /^(?:unattributed_[a-f0-9]{12}|[a-f0-9]{64})\.json$/u.test(name))
    .map(name => ({ name, path: path.join(dir, name), mtime: fs.lstatSync(path.join(dir, name)).mtimeMs }));
  let kept = 0;
  for (const record of records.sort((a, b) => b.mtime - a.mtime)) {
    if (!active.has(record.name) || ++kept > MAX_UNATTRIBUTED_ITEMS) fs.rmSync(record.path, { force: true });
  }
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

/**
 * Decode a Claude encoded project directory name by greedily matching existing
 * directories on disk (longest segment prefix first).
 *
 * Windows form: `D--work-demo-app` -> `D:\work\demo-app`
 * (double hyphen after the drive letter, single hyphens between segments).
 * POSIX form: `-Users-foo-work-app` -> `/Users/foo/work-app`.
 *
 * Returns `null` when the path cannot be proven to exist; callers MUST quarantine
 * rather than downgrade an undecodable project directory to `global`.
 */
export function decodeClaudeProjectDirWith(
  encoded: string,
  fsExists: (p: string) => boolean,
  options: DecodeOptions = {},
): string | null {
  const impl = options.pathImpl ?? path;
  if (typeof encoded !== 'string' || /[\\/]/u.test(encoded)) return null;
  const drive = encoded.match(/^([A-Za-z])--/u);
  if (!drive && !encoded.startsWith('-')) return null;
  let cur = drive ? drive[1] + ':' + impl.sep : impl.sep;
  if (drive && (impl.sep !== '\\' || !fsExists(cur))) return null;
  const segments = encoded.slice(drive ? 3 : 1).split('-').filter(Boolean);
  for (let i = 0; i < segments.length;) {
    let end = segments.length;
    while (end > i) {
      const segment = segments.slice(i, end).join('-');
      if (segment !== '.' && segment !== '..' && fsExists(impl.join(cur, segment))) {
        cur = impl.join(cur, segment);
        break;
      }
      end--;
    }
    if (end === i) return null;
    i = end;
  }
  return fsExists(cur) ? cur : null;
}

export function decodeClaudeProjectDir(encoded: string, options: DecodeOptions = {}): string | null {
  return decodeClaudeProjectDirWith(encoded, options.fsExists ?? (p => fs.statSync(p, { throwIfNoEntry: false })?.isDirectory() === true), options);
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
    sourceContentHash: hostBodyHash(raw),
    sourceFile: filePath,
    updatedAt: updatedAt || new Date().toISOString(),
  };
}

/** Reconcile only copies owned by the previous snapshot, including the old global Claude layout. */
function claudeCopies(dataRoot: string, items: readonly HotHostItem[]) {
  const copies = new Map<string, string>();
  for (const item of [...items].sort((a, b) => a.sourceFile.localeCompare(b.sourceFile))) {
    if (item.sourceHost !== 'claude' || item.quarantined) continue;
    const slug = item.projectSlug;
    if (slug && !/^[a-z0-9_-][a-z0-9_.-]*$/iu.test(slug)) continue;
    const dir = slug ? path.join(dataRoot, 'projects', slug, 'knowledge') : path.join(dataRoot, 'global', 'knowledge');
    const primary = path.join(dir, 'claude-' + path.basename(item.sourceFile));
    const file = copies.has(primary) ? path.join(dir, 'claude-' + sha256(item.sourceFile) + '.md') : primary;
    copies.set(file, item.body + '\n');
  }
  return copies;
}

function publishState(dataRoot: string, previous: HostSyncState, next: HostSyncState, sources: ReadonlySet<HostSource>) {
  if (sources.has('claude')) {
    const oldCopies = claudeCopies(dataRoot, previous.hotItems);
    const copies = claudeCopies(dataRoot, next.hotItems.filter(item => item.scope === 'project'));
    for (const [file, oldBody] of oldCopies) {
      if (!copies.has(file) && fs.lstatSync(file, { throwIfNoEntry: false })?.isFile() && fs.readFileSync(file, 'utf8') === oldBody) {
        fs.rmSync(file);
      }
    }
    for (const [file, body] of copies) {
      if (oldCopies.get(file) !== body || !fs.existsSync(file)) atomicWriteWithFsync(file, body);
    }
  }
  if (sources.has('codex')) {
    const file = path.join(dataRoot, 'global', 'preferences.md');
    const blocks = next.hotItems.filter(i => i.sourceHost === 'codex' && !i.quarantined)
      .map(i => '## ' + i.title.replace(/^Codex /u, '') + '\n\n' + i.body);
    const header = '# Preferences (Synced)\n\n';
    const previousText = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
    const text = blocks.length ? header + blocks.join('\n\n') + '\n' : '';
    if (previousText !== text && (!previousText || previousText.startsWith(header))) {
      if (text) atomicWriteWithFsync(file, text);
      else fs.rmSync(file);
    }
  }
  atomicWriteWithFsync(syncStatePath({ dataDir: dataRoot }), JSON.stringify(next, null, 2) + '\n');
}

const HOT_BODY_LIMIT = 1500;
const TIP_MARKER = /^(?:[-+*]|\d+[.)])[ \t]+/u;
const MASKED_TEXT = /\[REDACTED(?:_|\])|\*@/u;
const PROJECT_STACK = /^(?:(?:本|该|这个|当前)?(?:仓库|代码库|项目)\s*(?:目前)?(?:使用|采用|基于)\s*|(?:this |the )?(?:repo(?:sitory)?|project) uses\s+)/iu;

function tipParts(text: string): string[] {
  const parts: string[] = [];
  let lines: string[] = [];
  for (const line of text.split(/\r?\n/u)) {
    if (lines.length && (!line.trim() || TIP_MARKER.test(line.trimStart()))) {
      parts.push(lines.join('\n').trim());
      lines = [];
    }
    if (line.trim()) lines.push(line);
  }
  if (lines.length) parts.push(lines.join('\n').trim());
  return parts;
}

function isTipsSection(item: HotHostItem) {
  return item.sourceHost === 'codex' && item.title.toLowerCase() === 'codex general tips' && !item.tipAliases;
}

function tipSections(raw: string) {
  return parseMarkdownSections(raw).filter(s => s.heading.toLowerCase() === 'general tips')
    .map(({ body }) => ({ original: body, clean: redactText(body).slice(0, HOT_BODY_LIMIT), hash: hostBodyHash(body) }));
}

function legacyTipRows(item: HotHostItem, sections: ReturnType<typeof tipSections>) {
  const matches = sections.filter(s => item.sourceContentHash ? s.hash === item.sourceContentHash : s.clean === item.body);
  if (matches.length !== 1) return [];
  return hotRows(item, matches[0].original, matches[0].clean);
}

/** Expand v1 sections as well as new input. Only text redacted at section level may become a tip. */
function hotRows(item: HotHostItem, original?: string, clean = item.body): HotHostItem[] {
  if (!isTipsSection(item)) return [item];
  const shortened = item.body.length === HOT_BODY_LIMIT;
  if (!original && !item.sourceContentHash && (shortened || MASKED_TEXT.test(item.body))) return [];
  if (!item.quarantined && containsInstructionInjection(item.body)) item = { ...item, quarantined: true };
  const parts = tipParts(item.body);
  const verified = clean === item.body ? parts : tipParts(clean);
  const raw = original === undefined || original === item.body ? parts : tipParts(original);
  const section = hostBodyHash(item.body);
  const aliases = [item.sourceContentHash ?? hostBodyHash(original ?? item.body), section];
  return parts.flatMap((part, index) => {
    const body = part.replace(TIP_MARKER, '');
    if (!body || isStaticCodeFact(body.replace(PROJECT_STACK, '本项目使用 '))) return [];
    // A clipped or masked v1 fragment cannot prove its original hash until the next verified sync.
    const clipped = shortened && index === parts.length - 1;
    if (!original && item.sourceContentHash !== section && (clipped || MASKED_TEXT.test(part))) return [];
    const marked = raw[index];
    if (verified[index] !== part || !marked || (!marked.startsWith(part) && !redactText(marked).startsWith(part))) return [];
    const sourceContentHash = hostBodyHash(marked.replace(TIP_MARKER, ''));
    return [{ ...item, body, sourceContentHash,
      id: parts.length === 1 ? item.id : item.id + '-' + sourceContentHash.slice(0, 12),
      tipAliases: [...new Set([...aliases, sourceContentHash, hostBodyHash(marked), hostBodyHash(part)])],
    }];
  });
}

function revoked(item: HotHostItem | SessionArchiveItem, tombstones: readonly SharedTombstone[]) {
  return hashMatchesTombstone(item.sourceContentHash ?? '', tombstones)
    || ('body' in item && item.tipAliases?.some(hash => hashMatchesTombstone(hash, tombstones)))
    || isTombstonedText('body' in item ? item.body : item.excerpt, tombstones) || isTombstonedText(item.title, tombstones);
}

function withSyncLock<T>(dataRoot: string, work: () => T) {
  const lockDir = path.join(dataRoot, 'runtime', '.host-memory-sync.lock');
  const lock = acquireLockDir(lockDir, { owner: { scope: 'host-sync' } });
  try { return work(); } finally { releaseLockDir(lock); }
}

function revocationRows(state: HostSyncState, tombstones: readonly SharedTombstone[]) {
  const summaries = new Map<string, ReturnType<typeof tipSections>>();
  return state.hotItems.flatMap(item => {
    // A v1 section may match as a whole even when none of its fragments can be recalled.
    if (!isTipsSection(item) || revoked(item, tombstones)) return [item];
    const file = item.sourceFile;
    const stamp = state.files[file];
    if (!stamp || trackedHost(file, stamp) !== 'codex' || path.basename(file) !== 'memory_summary.md') return [];
    if (!summaries.has(file)) summaries.set(file, tipSections(readCurrentSource(state, file) ?? ''));
    return legacyTipRows(item, summaries.get(file)!);
  });
}

export function hostRevocationImpact(tombstones: readonly SharedTombstone[]) {
  const state = readHostSyncState();
  return [...revocationRows(state, tombstones), ...state.sessionArchives].filter(item => revoked(item, tombstones))
    .map(item => ({ id: item.id, scope: item.projectSlug, hash: item.sourceContentHash })).sort((a, b) => a.id.localeCompare(b.id));
}

export function pruneHostMemories(tombstones: readonly SharedTombstone[]): void {
  const dataRoot = resolveCraftDataRoot();
  if (!fs.existsSync(syncStatePath({ dataDir: dataRoot }))) return;
  withSyncLock(dataRoot, () => {
    const state = readHostSyncState({ dataDir: dataRoot });
    const expanded = revocationRows(state, tombstones);
    const hotItems = expanded.filter(i => !revoked(i, tombstones));
    const sessionArchives = state.sessionArchives.filter(i => !revoked(i, tombstones));
    if (hotItems.length !== expanded.length || sessionArchives.length !== state.sessionArchives.length) {
      publishState(dataRoot, state, { ...state, hotItems, sessionArchives }, new Set(['codex', 'claude']));
    }
  });
}

const ALL_HOSTS: readonly HostSource[] = ['codex', 'claude'];
function hostDirectories(options: SyncHostOptions) {
  const home = options.homeDir || os.homedir();
  return {
    codexDir: path.resolve(options.codexDir || path.join(home, '.codex', 'memories_v2')),
    claudeDir: path.resolve(options.claudeProjectsDir || path.join(home, '.claude', 'projects')),
    sources: new Set(options.sources ?? ALL_HOSTS),
  };
}

function trackedHost(file: string, stamp: HostSyncState['files'][string]): HostSource {
  return stamp.sourceHost ?? (path.basename(path.dirname(file)) === 'memory' ? 'claude' : 'codex');
}

/** The throttle and the full scan must agree on the set of files owned by each host. */
function* hostFiles(codexDir: string, claudeDir: string, sources: ReadonlySet<HostSource>) {
  const entries = (dir: string) => fs.lstatSync(dir, { throwIfNoEntry: false })?.isDirectory()
    ? fs.readdirSync(dir, { withFileTypes: true }) : [];
  if (sources.has('codex')) {
    const summary = path.join(codexDir, 'memory_summary.md');
    if (fs.lstatSync(summary, { throwIfNoEntry: false })?.isFile()) yield { file: summary, sourceHost: 'codex' as const, kind: 'summary' };
    const rollouts = path.join(codexDir, 'rollout_summaries');
    for (const e of entries(rollouts)) {
      if (e.isFile() && e.name.endsWith('.md')) yield { file: path.join(rollouts, e.name), sourceHost: 'codex' as const, kind: 'archive' };
    }
  }
  if (sources.has('claude')) {
    for (const project of entries(claudeDir)) {
      if (!project.isDirectory()) continue;
      const memory = path.join(claudeDir, project.name, 'memory');
      for (const e of entries(memory)) {
        if (e.isFile() && e.name.endsWith('.md') && e.name !== 'MEMORY.md') {
          yield { file: path.join(memory, e.name), sourceHost: 'claude' as const, kind: 'project', encoded: project.name };
        }
      }
    }
  }
}

/** Build a replacement snapshot for the selected hosts. Old rows cannot invalidate their replacements. */
export function syncHostMemories(options: SyncHostOptions = {}) {
  const dataRoot = resolveCraftDataRoot(options);
  const { codexDir, claudeDir, sources } = hostDirectories(options);
  return withSyncLock(dataRoot, () => {
    const state = readHostSyncState(options);
    const tombstones = readSharedTombstones(options);
    const files: HostSyncState['files'] = {};
    const reused = new Set<string>();
    const legacyTips = new Map<string, ReturnType<typeof tipSections>>();
    const activeReviews = new Set<string>();
    const hotItems: HotHostItem[] = [];
    const sessionArchives: SessionArchiveItem[] = [];
    const projects = new Map<string, ReturnType<typeof resolveProjectAnchor> | null>();
    let skipped = 0, quarantined = 0;
    for (const [file, stamp] of Object.entries(state.files)) {
      if (!sources.has(trackedHost(file, stamp))) files[file] = stamp;
    }
    for (const source of hostFiles(codexDir, claudeDir, sources)) {
      const { file, sourceHost, encoded } = source;
      const st = fs.statSync(file);
      const raw = fs.readFileSync(file, 'utf8');
      const digest = sha256(raw);
      if (encoded && !projects.has(encoded)) {
        const decoded = decodeClaudeProjectDir(encoded);
        const anchor = decoded && resolveProjectAnchor(decoded, options);
        projects.set(encoded, anchor && anchor.kind !== 'ephemeral' ? anchor : null);
      }
      const anchor = encoded && projects.get(encoded);
      const projectSlug = anchor ? anchor.slug : null;
      files[file] = { sourceHost, projectSlug, mtimeMs: st.mtimeMs, size: st.size, sha256: digest };
      const prev = state.files[file];
      const unchanged = prev?.sourceHost === sourceHost && prev.projectSlug === projectSlug
        && prev.mtimeMs === st.mtimeMs && prev.sha256 === digest;
      if (unchanged && !(encoded && !anchor)) {
        // Rebuild tip hashes without losing quarantine, expiry or scope from the cached row.
        if (source.kind === 'summary' && state.hotItems.some(isTipsSection)) {
          legacyTips.set(file, tipSections(raw));
        }
        reused.add(file);
        skipped++;
        continue;
      }
      if (source.kind === 'archive') {
        const archive = parseCodexRolloutSummary(file, raw, options);
        if (!revoked(archive, tombstones)) sessionArchives.push(archive);
        continue;
      }
      const sections = encoded ? [{ heading: path.basename(file, '.md'), body: raw }]
        : parseMarkdownSections(raw).filter(s => HOT_CODEX_SECTIONS.has(s.heading.toLowerCase()));
      for (const { heading, body } of sections) {
        const clean = redactText(body).slice(0, HOT_BODY_LIMIT);
        const title = encoded ? heading : 'Codex ' + heading;
        if (!clean || isTombstonedText(body, tombstones) || isTombstonedText(clean, tombstones) || isTombstonedText(title, tombstones)) continue;
        if (encoded && !anchor) {
          const name = sha256(file) + '.json';
          activeReviews.add(name);
          if (unchanged && fs.existsSync(path.join(unattributedDir(options), name))) skipped++;
          else if (!options.dryRun) storeUnattributed(file, title, clean, dataRoot);
          quarantined++;
          continue;
        }
        const injected = containsInstructionInjection(title + '\n' + clean);
        if (injected) quarantined++;
        if (anchor && !options.dryRun && !injected && !fs.existsSync(anchor.projectMetaFile)) ensureProjectMeta(anchor);
        const item: HotHostItem = {
          id: encoded ? 'claude-' + sha256(file).slice(0, 12) : 'codex-global-' + heading.toLowerCase().replace(/[^a-z0-9]+/gu, '-'),
          sourceHost, scope: encoded ? 'project' : 'global', projectSlug, title, body: clean, sourceFile: file,
          sourceContentHash: hostBodyHash(body),
          updatedAt: new Date(st.mtimeMs).toISOString(), ...(injected ? { quarantined: true } : {}),
        };
        hotItems.push(...hotRows(item, body).filter(i => !revoked(i, tombstones)));
      }
    }
    const updatedHot = hotItems.length, updatedCold = sessionArchives.length;
    const retain = (item: HotHostItem | SessionArchiveItem) => !sources.has(item.sourceHost)
      || (reused.has(item.sourceFile) && !revoked(item, tombstones));
    hotItems.push(...state.hotItems.flatMap(i => isTipsSection(i) && reused.has(i.sourceFile)
      ? legacyTipRows(i, legacyTips.get(i.sourceFile) ?? []) : [i]).filter(retain));
    sessionArchives.push(...state.sessionArchives.filter(retain));
    const retainedIds = new Set([...hotItems, ...sessionArchives].map(i => i.id));
    const removed = [...state.hotItems, ...state.sessionArchives].filter(i => !retainedIds.has(i.id)).length;
    if (!options.dryRun) {
      if (sources.has('claude')) pruneUnattributed(dataRoot, activeReviews);
      const syncedAt = ALL_HOSTS.every(host => sources.has(host)) ? new Date().toISOString() : state.syncedAt;
      publishState(dataRoot, state, { ...state, syncedAt, files, hotItems, sessionArchives }, sources);
    }
    return { dataRoot, dryRun: options.dryRun === true, updatedHot, updatedCold, skipped, removed, quarantined,
      totalHot: hotItems.length, totalCold: sessionArchives.length };
  });
}

export function maybeThrottledHostSync(options: SyncHostOptions & { minIntervalMs?: number } = {}): boolean {
  const state = readHostSyncState(options);
  const lastSync = Date.parse(state.syncedAt);
  if (Date.now() - lastSync < (options.minIntervalMs ?? 10 * 60 * 1000)) return false;
  const { codexDir, claudeDir, sources } = hostDirectories(options);
  if (lastSync > 0 && !hasHostMemoryFileChanges(state, codexDir, claudeDir, sources)) return false;
  syncHostMemories(options);
  return true;
}

export function hasHostMemoryFileChanges(state: HostSyncState, codexDir: string, claudeDir: string, sources = new Set(ALL_HOSTS)): boolean {
  if (sources.has('codex') && state.hotItems.some(isTipsSection)) return true;
  const pending = new Set(Object.keys(state.files).filter(file => sources.has(trackedHost(file, state.files[file]))));
  for (const { file, sourceHost } of hostFiles(codexDir, claudeDir, sources)) {
    const prev = state.files[file];
    if (prev?.sourceHost !== sourceHost || !currentSource(state, file)) return true;
    pending.delete(file);
  }
  return pending.size > 0;
}

/** Tokenize with English/Chinese stopword filtering and CJK 2-grams. */
function queryTokens(query: string): string[] {
  const raw = String(query || "").toLowerCase();
  const filteredAscii = (raw.match(/[a-z0-9_./-]+/gu) || []).map(w => w.replace(/^\.+|\.+$/gu, ""))
    .filter((w) => w.length >= 2 && !ENGLISH_STOPWORDS.has(w));
  const cjkRuns = raw.match(/[\u4e00-\u9fff]{2,}/gu) || [];
  const cjk = cjkRuns.flatMap((run) => {
    const grams: string[] = [];
    for (let i = 0; i <= run.length - 2; i += 1) {
      const gram = run.slice(i, i + 2);
      if (CHINESE_STOPWORDS.has(gram)) continue;
      grams.push(gram);
    }
    if (run.length >= 2 && !CHINESE_STOPWORDS.has(run) && !grams.includes(run)) grams.push(run);
    return grams;
  });
  return [...new Set([...filteredAscii, ...cjk])].slice(0, 24);
}

function escapeRegex(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
}

function scoreText(tokens: readonly string[], hay: string): number {
  if (tokens.length === 0) return 0;
  const lower = hay.toLowerCase();
  let hits = 0;
  for (const tok of tokens) {
    if (/^[a-z0-9_./-]+$/u.test(tok)) {
      if (!new RegExp(`(?<![a-z0-9_])${escapeRegex(tok)}(?![a-z0-9_])`, "iu").test(lower)) continue;
    } else if (!lower.includes(tok)) {
      continue;
    }
    hits += 1;
  }
  return hits / tokens.length;
}

type HostHit = HotHostItem & { score: number; sourceHosts?: readonly string[] };
export function hostRecallBlock(hit: HostHit): string {
  const hosts = hit.sourceHosts?.join('/') ?? hit.sourceHost;
  return wrapUntrustedBlock(hosts + '/' + hit.scope + ' ' + hit.title.replace(/\s+/gu, ' '), hit.body,
    { id: hit.id, revision: 1, source: hosts + ':' + path.basename(hit.sourceFile), score: hit.score });
}

export function formatHostRecallDocument(hits: readonly HostHit[], budget = 20_000): string {
  return fitUntrustedBlocks(hits.map(hostRecallBlock), budget).text;
}

// An in-place edit or a missing source invalidates an old result even between syncs.
function readCurrentSource(state: HostSyncState, file: string): string | undefined {
  const stamp = state.files[file];
  if (!stamp || !path.isAbsolute(file)) return;
  try {
    const stat = fs.lstatSync(file, { throwIfNoEntry: false });
    if (!stat?.isFile() || stat.mtimeMs !== stamp.mtimeMs || (stamp.size !== undefined && stat.size !== stamp.size)) return;
    const raw = fs.readFileSync(file, 'utf8');
    if (sha256(raw) === stamp.sha256) return raw;
  } catch { return; }
}

function currentSource(state: HostSyncState, file: string) {
  return readCurrentSource(state, file) !== undefined;
}

export interface SearchHostKnowledgeOptions {
  cwd?: string;
  currentHost?: string;
  limit?: number;
  dataDir?: string;
  homeDir?: string;
  excludeBodies?: readonly string[];
  seenBodyHashes?: ReadonlySet<string>;
  sessionId?: string;
  wrap?: boolean;
  nowMs?: number;
}

/** Search hot synced host knowledge with strict project isolation, tombstone/dedupe/validity filtering. */
export function searchHostKnowledge(
  query: string,
  options: SearchHostKnowledgeOptions = {},
): Array<HotHostItem & { score: number; sourceHosts: string[] }> {
  const tokens = queryTokens(query);
  if (tokens.length === 0) return [];
  const state = readHostSyncState(options);
  if (state.hotItems.length === 0) return [];
  const tombstones = readSharedTombstones(options);
  const anchor = options.cwd?.trim() ? resolveProjectAnchor(options.cwd, options) : null;
  const allowedSlugs = new Set<string>();
  // Ephemeral or missing cwd: only global-scope items may be recalled.
  if (anchor && anchor.kind !== "ephemeral") {
    allowedSlugs.add(anchor.slug);
    if (anchor.parentWorkspaceSlug) allowedSlugs.add(anchor.parentWorkspaceSlug);
  }
  const host = String(options.currentHost || "").toLowerCase();
  const nowMs = options.nowMs ?? Date.now();
  const excludeHashes = new Set((options.excludeBodies ?? []).map(hostBodyHash));
  const byBodyHash = new Map<string, HotHostItem & { score: number; sourceHosts: string[] }>();

  const sourceChecks = new Map<string, boolean>();
  for (const item of state.hotItems.flatMap(i => hotRows(i))) {
    if (!ALL_HOSTS.includes(item.sourceHost) || item.sourceHost === host || item.quarantined || (item.expiresAt && !(Date.parse(item.expiresAt) > nowMs))) continue;
    // Claude memories never have global provenance, including legacy undecodable snapshots.
    if (item.scope === 'project') {
      if (!item.projectSlug || !allowedSlugs.has(item.projectSlug)) continue;
    } else if (item.scope !== 'global' || item.sourceHost !== 'codex' || item.projectSlug) continue;
    const base = scoreText(tokens, item.tipAliases ? item.body : item.title + '\n' + item.body);
    if (base < MIN_HOST_SCORE || revoked(item, tombstones)) continue;
    if (!sourceChecks.has(item.sourceFile)) sourceChecks.set(item.sourceFile, currentSource(state, item.sourceFile));
    if (!sourceChecks.get(item.sourceFile)) continue;
    const boost = item.projectSlug && anchor?.slug === item.projectSlug ? 1.25 : 1;
    const finalScore = Number((base * boost).toFixed(3));

    const bodyHash = hostBodyHash(item.body);
    if (excludeHashes.has(bodyHash) || options.seenBodyHashes?.has(bodyHash)
        || item.tipAliases?.some(hash => excludeHashes.has(hash) || options.seenBodyHashes?.has(hash))) continue;
    const existing = byBodyHash.get(bodyHash);
    if (existing) {
      if (!existing.sourceHosts.includes(item.sourceHost)) existing.sourceHosts.push(item.sourceHost);
      if (finalScore > existing.score) existing.score = finalScore;
      continue;
    }
    byBodyHash.set(bodyHash, {
      ...item,
      score: finalScore,
      sourceHosts: [item.sourceHost],
    });
  }
  return [...byBodyHash.values()]
    .sort((a, b) => b.score - a.score || a.id.localeCompare(b.id))
    .slice(0, options.limit ?? 3);
}

/** Explicit cold-archive search over Codex rollout summaries (`--history`). */
export function searchSessionArchives(
  query: string,
  options: { cwd?: string; limit?: number; dataDir?: string; homeDir?: string; allProjects?: boolean } = {},
): Array<SessionArchiveItem & { score: number }> {
  const tokens = queryTokens(query);
  if (tokens.length === 0) return [];
  const anchor = options.cwd?.trim() ? resolveProjectAnchor(options.cwd, options) : null;
  const project = anchor && anchor.kind !== 'ephemeral' ? anchor.slug : null;
  if (!project && options.allProjects !== true) return [];
  const state = readHostSyncState(options);
  const tombstones = readSharedTombstones(options);
  const scored: Array<SessionArchiveItem & { score: number }> = [];
  for (const item of state.sessionArchives) {
    const local = project && item.projectSlug === project;
    if (!local && options.allProjects !== true) continue;
    const base = scoreText(tokens, `${item.title}\n${item.excerpt}\n${item.cwd}`);
    if (base < MIN_HOST_SCORE || revoked(item, tombstones) || !currentSource(state, item.sourceFile)) continue;
    const boost = local ? 1.2 : 1;
    scored.push({ ...item, score: Number((base * boost).toFixed(3)) });
  }
  return scored.sort((a, b) => b.score - a.score).slice(0, options.limit ?? 5);
}
