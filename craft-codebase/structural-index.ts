import { behavior } from './behavior.ts';
/**
 * Lightweight SQLite WAL incremental codebase index for `craft-cb`.
 *
 * Compares `(mtime_ms, size, sha256)` on query and re-parses only modified
 * files — zero background daemon, millisecond incremental latency.
 */
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { loadCraftConfig } from "craft-common-base/craft-config";
import { hasSymlinkPath } from "./repository-files.ts";
import { resolveProjectAnchor } from "../shared/project-anchor.mjs";
import { isTrusted, digestValue } from "../shared/trust.mjs";
import { capOutputLines, DEFAULT_MAX_IMPACT_ITEMS, formatBoundedList, formatPipeLine, type BoundedListItem } from "craft-common-base/compact-output";
import {
  defaultStructuralBackend,
  detectLanguage,
  expandLeadingContext,
  type ParsedSymbol,
  type StructuralParserBackend,
} from "./structural-parser.ts";

const DEFAULT_EXCLUDES = new Set([
  ".git", "node_modules", "dist", "build", "target", ".craft", ".craft_data",
  "coverage", ".venv", "__pycache__", ".idea", ".gradle", "vendor", ".next",
]);

const TEST_FILE_PATTERN = /(?:Test\.java$|\.test\.[tj]sx?$|\.spec\.[tj]sx?$|^test_.*\.py$|_test\.py$|_test\.go$|(?:^|\/)(?:tests?|__tests__)\/)/iu;

const JS_TS_EXTENSIONS = [".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs"];
const JS_TO_TS_SWAP: ReadonlyArray<readonly [string, readonly string[]]> = [
  [".js", [".ts", ".tsx"]],
  [".jsx", [".tsx", ".ts"]],
  [".mjs", [".mts"]],
  [".cjs", [".cts"]],
];

export interface StructuralIndexOptions {
  readonly backend?: StructuralParserBackend;
  readonly dbPath?: string;
}

export interface SymbolLocation {
  readonly relPath: string;
  readonly name: string;
  readonly kind: string;
  readonly startLine: number;
  readonly endLine: number;
  readonly signature: string;
}

export interface ImpactOutput {
  readonly verification?: { lines: string[]; truncated: boolean; confidence: string };
  readonly lines: readonly string[];
  readonly callerCount: number;
  readonly testCount: number;
  readonly escalate: boolean;
  readonly truncated: boolean;
  readonly summary: string | null;
}

export interface DepEdge {
  readonly target: string;
  readonly resolvedPath: string | null;
  readonly kind: string;
  readonly line: number;
  readonly external: boolean;
}

export interface ImportedByEdge {
  readonly file: string;
  readonly target: string;
  readonly kind: string;
  readonly line: number;
}

export interface DepsOutput {
  readonly file: string;
  readonly imports: readonly DepEdge[];
  readonly importedBy: readonly ImportedByEdge[];
  readonly lines: readonly string[];
}

export interface DiffImpactOptions {
  readonly baseRef?: string;
  readonly staged?: boolean;
  readonly maxItems?: number;
}

export interface DiffChangedSymbol {
  readonly file: string;
  readonly name: string;
  readonly kind: string;
  readonly status: "added" | "modified" | "deleted" | "renamed";
  readonly renamedFrom?: string;
  readonly startLine: number;
  readonly endLine: number;
}

export interface DiffCallSite {
  readonly symbol: string;
  readonly definedIn: string;
  readonly file: string;
  readonly line: number;
  readonly snippet: string;
  readonly classification: "resolved" | "candidate" | "test";
}

export interface DiffImpactOutput {
  readonly baseRef: string;
  readonly staged: boolean;
  readonly changedFiles: readonly string[];
  readonly changedSymbols: readonly DiffChangedSymbol[];
  readonly resolvedCalls: readonly DiffCallSite[];
  readonly textCandidates: readonly DiffCallSite[];
  readonly tests: readonly DiffCallSite[];
  readonly callerCount: number;
  readonly testCount: number;
  readonly escalate: boolean;
  readonly truncated: boolean;
  readonly summary: string | null;
  readonly lines: readonly string[];
}

interface LineRange {
  readonly start: number;
  readonly end: number;
}

interface ParsedFileDiff {
  readonly oldPath: string | null;
  readonly newPath: string | null;
  readonly status: "added" | "modified" | "deleted" | "renamed";
  readonly oldRanges: LineRange[];
  readonly newRanges: LineRange[];
}

function normalizePosixPath(p: string): string {
  return p.split(path.sep).join("/");
}

function readGoModuleName(repoRoot: string): string | null {
  const goModPath = path.join(repoRoot, "go.mod");
  if (!fs.existsSync(goModPath)) return null;
  const text = fs.readFileSync(goModPath, "utf8");
  const m = text.match(/^\s*module\s+(\S+)/mu);
  return m ? m[1]! : null;
}

/** Resolve an import target into zero or more repo-relative file paths. */
export function resolveImportTargets(
  fromRelPath: string,
  target: string,
  kind: string,
  repoFiles: ReadonlySet<string>,
  goModule: string | null = null,
): string[] {
  if (kind === "es" || kind === "reexport" || kind === "require" || kind === "dynamic") {
    if (!target.startsWith(".")) return [];
    const fromDir = path.posix.dirname(fromRelPath);
    const base = path.posix.normalize(path.posix.join(fromDir, target));
    if (repoFiles.has(base)) return [base];
    for (const [jsExt, tsExts] of JS_TO_TS_SWAP) {
      if (base.endsWith(jsExt)) {
        const stem = base.slice(0, -jsExt.length);
        for (const tsExt of tsExts) {
          if (repoFiles.has(`${stem}${tsExt}`)) return [`${stem}${tsExt}`];
        }
      }
    }
    for (const ext of JS_TS_EXTENSIONS) {
      if (repoFiles.has(`${base}${ext}`)) return [`${base}${ext}`];
    }
    for (const ext of JS_TS_EXTENSIONS) {
      if (repoFiles.has(`${base}/index${ext}`)) return [`${base}/index${ext}`];
    }
    return [];
  }

  if (kind === "python") {
    if (target.startsWith(".")) {
      const dots = target.match(/^\.+/u)![0].length;
      const rest = target.slice(dots).replace(/\./gu, "/");
      let dir = path.posix.dirname(fromRelPath);
      for (let i = 1; i < dots; i += 1) {
        dir = path.posix.dirname(dir);
      }
      const base = dir === "." ? rest : rest ? path.posix.join(dir, rest) : dir;
      if (repoFiles.has(`${base}.py`)) return [`${base}.py`];
      if (repoFiles.has(`${base}/__init__.py`)) return [`${base}/__init__.py`];
      return [];
    }
    const modPath = target.replace(/\./gu, "/");
    for (const candidate of [`${modPath}.py`, `${modPath}/__init__.py`, `src/${modPath}.py`, `src/${modPath}/__init__.py`]) {
      if (repoFiles.has(candidate)) return [candidate];
    }
    return [];
  }

  if (kind === "go") {
    const goFilesByDir = new Map<string, string[]>();
    for (const f of repoFiles) {
      if (!f.endsWith(".go") || f.endsWith("_test.go")) continue;
      const d = path.posix.dirname(f);
      const list = goFilesByDir.get(d) ?? [];
      list.push(f);
      goFilesByDir.set(d, list);
    }
    if (goModule && target.startsWith(`${goModule}/`)) {
      const relDir = target.slice(goModule.length + 1);
      return (goFilesByDir.get(relDir) ?? []).sort();
    }
    if (target.includes("/")) {
      const segments = target.split("/");
      for (let i = 1; i < segments.length; i += 1) {
        const suffix = segments.slice(i).join("/");
        const matched = goFilesByDir.get(suffix);
        if (matched) return matched.sort();
      }
    }
    return [];
  }

  // Java
  const javaFiles = [...repoFiles].filter((f) => f.endsWith(".java"));
  if (target.endsWith(".*")) {
    const pkgDir = target.slice(0, -2).replace(/\./gu, "/");
    return javaFiles
      .filter((f) => {
        const dir = path.posix.dirname(f);
        return dir === pkgDir || dir.endsWith(`/${pkgDir}`);
      })
      .sort();
  }
  const exactSuffix = `${target.replace(/\./gu, "/")}.java`;
  const direct = javaFiles.filter((f) => f === exactSuffix || f.endsWith(`/${exactSuffix}`));
  if (direct.length > 0) return direct.sort();

  const lastDot = target.lastIndexOf(".");
  if (lastDot > 0) {
    const parentSuffix = `${target.slice(0, lastDot).replace(/\./gu, "/")}.java`;
    return javaFiles.filter((f) => f === parentSuffix || f.endsWith(`/${parentSuffix}`)).sort();
  }
  return [];
}

function parseUnifiedDiff(diffText: string): ParsedFileDiff[] {
  const results: ParsedFileDiff[] = [];
  const lines = diffText.replace(/\r\n/gu, "\n").split("\n");
  let current: {
    oldPath: string | null;
    newPath: string | null;
    isAdded: boolean;
    isDeleted: boolean;
    oldRanges: LineRange[];
    newRanges: LineRange[];
  } | null = null;

  const flush = (): void => {
    if (!current) return;
    const status: ParsedFileDiff["status"] = current.isAdded
      ? "added"
      : current.isDeleted
        ? "deleted"
        : current.oldPath && current.newPath && current.oldPath !== current.newPath
          ? "renamed"
          : "modified";
    results.push({
      oldPath: current.oldPath,
      newPath: current.newPath,
      status,
      oldRanges: current.oldRanges,
      newRanges: current.newRanges,
    });
  };

  for (const line of lines) {
    const header = line.match(/^diff --git a\/(.+) b\/(.+)$/u);
    if (header) {
      flush();
      current = {
        oldPath: header[1]!,
        newPath: header[2]!,
        isAdded: false,
        isDeleted: false,
        oldRanges: [],
        newRanges: [],
      };
      continue;
    }
    if (!current) continue;
    if (line === "--- /dev/null") {
      current.isAdded = true;
      current.oldPath = null;
      continue;
    }
    if (line === "+++ /dev/null") {
      current.isDeleted = true;
      current.newPath = null;
      continue;
    }
    const hunk = line.match(/^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/u);
    if (hunk) {
      const oldStart = Number(hunk[1]);
      const oldCount = hunk[2] === undefined ? 1 : Number(hunk[2]);
      const newStart = Number(hunk[3]);
      const newCount = hunk[4] === undefined ? 1 : Number(hunk[4]);
      if (oldCount > 0) current.oldRanges.push({ start: oldStart, end: oldStart + oldCount - 1 });
      if (newCount > 0) current.newRanges.push({ start: newStart, end: newStart + newCount - 1 });
    }
  }
  flush();
  return results;
}

function overlapsAny(startLine: number, endLine: number, ranges: readonly LineRange[]): boolean {
  for (const r of ranges) {
    if (startLine <= r.end && endLine >= r.start) return true;
  }
  return false;
}

export class StructuralCodebaseIndex {
  readonly repoRoot: string;
  readonly dbPath: string;
  /** Repository `.craft/config.yaml` LSP entries are never executed without explicit `lsp` trust. */
  readonly lspConfigStatus: { readonly status: "none" | "trusted" | "untrusted"; readonly digest: string | null; readonly trusted: boolean | null };
  readonly #backend: StructuralParserBackend;
  readonly #db: DatabaseSync;
  readonly #excludes: Set<string>;

  constructor(repoRoot: string, options: StructuralIndexOptions = {}) {
    this.repoRoot = path.resolve(repoRoot);
    this.#backend = options.backend ?? defaultStructuralBackend;
    let cfg: ReturnType<typeof loadCraftConfig> | undefined;
    try { cfg = loadCraftConfig(this.repoRoot); }
    catch { cfg = undefined; }
    const lspConfig = cfg?.codebase.lsp;
    if (!lspConfig || Object.keys(lspConfig).length === 0) {
      this.lspConfigStatus = { status: "none", digest: null, trusted: null };
    } else {
      const digest = digestValue(lspConfig);
      const trusted = isTrusted("lsp", this.repoRoot, digest).trusted;
      this.lspConfigStatus = { status: trusted ? "trusted" : "untrusted", digest, trusted };
    }
    this.#excludes = new Set([...DEFAULT_EXCLUDES, ...(cfg?.codebase.exclude ?? [])]);
    this.dbPath = options.dbPath ?? resolveProjectAnchor(this.repoRoot).codeIndexDb;
    fs.mkdirSync(path.dirname(this.dbPath), { recursive: true });
    this.#db = new DatabaseSync(this.dbPath);
    this.#db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = NORMAL;
      PRAGMA busy_timeout = 5000;
      CREATE TABLE IF NOT EXISTS files (
        rel_path TEXT PRIMARY KEY,
        language TEXT NOT NULL,
        mtime_ms REAL NOT NULL,
        size INTEGER NOT NULL,
        sha256 TEXT NOT NULL,
        imports_indexed INTEGER NOT NULL DEFAULT 1
      );
      CREATE TABLE IF NOT EXISTS symbols (
        rel_path TEXT NOT NULL,
        name TEXT NOT NULL,
        kind TEXT NOT NULL,
        start_line INTEGER NOT NULL,
        end_line INTEGER NOT NULL,
        doc_start_line INTEGER NOT NULL,
        signature TEXT NOT NULL,
        qualified_name TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_symbols_name ON symbols(name);
      CREATE INDEX IF NOT EXISTS idx_symbols_path ON symbols(rel_path);
      CREATE TABLE IF NOT EXISTS refs (
        rel_path TEXT NOT NULL,
        symbol_name TEXT NOT NULL,
        line INTEGER NOT NULL,
        snippet TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_refs_name ON refs(symbol_name);
      CREATE INDEX IF NOT EXISTS idx_refs_path ON refs(rel_path);
      CREATE TABLE IF NOT EXISTS imports (
        rel_path TEXT NOT NULL,
        target TEXT NOT NULL,
        kind TEXT NOT NULL,
        line INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_imports_path ON imports(rel_path);
      CREATE INDEX IF NOT EXISTS idx_imports_target ON imports(target);
    `);

    // Legacy DB migration: mark pre-existing file rows as needing import backfill.
    const cols = this.#db.prepare("PRAGMA table_info(files)").all() as Array<{ name: string }>;
    if (!cols.some((c) => c.name === "imports_indexed")) {
      this.#db.exec("ALTER TABLE files ADD COLUMN imports_indexed INTEGER NOT NULL DEFAULT 0");
    }
    const symCols = this.#db.prepare("PRAGMA table_info(symbols)").all() as Array<{ name: string }>;
    if (!symCols.some((c) => c.name === "qualified_name")) {
      this.#db.exec("ALTER TABLE symbols ADD COLUMN qualified_name TEXT");
      this.#db.exec("UPDATE files SET imports_indexed = 0");
    }
    this.#db.exec("CREATE INDEX IF NOT EXISTS idx_symbols_qname ON symbols(qualified_name)");
  }

  behavior(mode: string, target: string, limit?: number) {
    return behavior(this.#db, this.repoRoot, mode, target, limit);
  }

  close(): void {
    try {
      this.#db.exec("PRAGMA wal_checkpoint(PASSIVE);");
    } catch {
      // ignore if another reader holds a lock
    }
    this.#db.close();
  }

  private walkSourceFiles(scopeRel?: string): string[] {
    const startDir = scopeRel ? path.resolve(this.repoRoot, scopeRel) : this.repoRoot;
    if (!fs.existsSync(startDir)) return [];
    const relativeToRepo = normalizePosixPath(path.relative(this.repoRoot, startDir));
    if (relativeToRepo.startsWith("..") || path.isAbsolute(relativeToRepo)) return [];
    const gitFiles = this.gitListedSourceFiles();
    if (gitFiles) {
      const scopePrefix = relativeToRepo === "." ? "" : relativeToRepo;
      return gitFiles.filter((rel) => {
        if (scopePrefix && rel !== scopePrefix && !rel.startsWith(`${scopePrefix}/`)) return false;
        return Boolean(detectLanguage(rel)) && !rel.split("/").some((segment) => this.#excludes.has(segment))
          && fs.existsSync(path.join(this.repoRoot, rel)) && !hasSymlinkPath(this.repoRoot, rel);
      }).sort();
    }
    if (fs.lstatSync(startDir).isFile()) return detectLanguage(relativeToRepo) ? [relativeToRepo] : [];
    const found: string[] = [];
    const stack = [startDir];
    while (stack.length > 0) {
      const dir = stack.pop()!;
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        if (this.#excludes.has(entry.name)) continue;
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          stack.push(full);
        } else if (entry.isFile() && detectLanguage(entry.name)) {
          found.push(normalizePosixPath(path.relative(this.repoRoot, full)));
        }
      }
    }
    return found.sort();
  }

  /**
   * Enumerate repository source files through Git so `.gitignore` and other
   * standard excludes are honored. Returns `null` outside a Git work tree so
   * the caller can fall back to the directory walk.
   */
  private gitListedSourceFiles(): string[] | null {
    let raw: string;
    try {
      raw = execFileSync("git", ["ls-files", "-z", "--cached", "--others", "--exclude-standard"], {
        cwd: this.repoRoot,
        encoding: "utf8",
        timeout: 10_000,
        maxBuffer: 32 * 1024 * 1024,
        stdio: ["ignore", "pipe", "ignore"],
      });
    } catch {
      return null;
    }
    const paths = [...new Set(raw.split("\0").filter(Boolean))].map((entry) => normalizePosixPath(entry));
    if (!paths.length) return [];
    // `--exclude-standard` only filters untracked paths; recheck tracked paths
    // against ignore rules, best-effort, so tracked-but-ignored files are skipped too.
    let ignored = new Set<string>();
    try {
      const checked = execFileSync("git", ["check-ignore", "--no-index", "-z", "--stdin"], {
        cwd: this.repoRoot,
        input: paths.map((entry) => `${entry}\0`).join(""),
        encoding: "utf8",
        timeout: 10_000,
        maxBuffer: 32 * 1024 * 1024,
        stdio: ["pipe", "pipe", "ignore"],
      });
      ignored = new Set(checked.split("\0").filter(Boolean).map((entry) => normalizePosixPath(entry)));
    } catch (error) {
      // Exit status 1 simply means no paths were ignored.
      const status = (error as { status?: number }).status;
      if (status !== undefined && status !== 0 && status !== 1) return paths.filter((entry) => !entry.startsWith("../"));
    }
    return paths.filter((entry) => !ignored.has(entry) && !entry.startsWith("../") && !path.isAbsolute(entry));
  }

  /** Incrementally refresh files whose content digest changed, or backfill legacy DB imports. */
  sync(scopeRel?: string): { parsed: number; reused: number; removed: number } {
    const diskFiles = this.walkSourceFiles(scopeRel);
    const diskSet = new Set(diskFiles);
    const getFile = this.#db.prepare("SELECT mtime_ms, size, sha256, imports_indexed FROM files WHERE rel_path = ?");
    const upsertFile = this.#db.prepare("INSERT OR REPLACE INTO files (rel_path, language, mtime_ms, size, sha256, imports_indexed) VALUES (?, ?, ?, ?, ?, 1)");
    const deleteSymbols = this.#db.prepare("DELETE FROM symbols WHERE rel_path = ?");
    const deleteRefs = this.#db.prepare("DELETE FROM refs WHERE rel_path = ?");
    const deleteImports = this.#db.prepare("DELETE FROM imports WHERE rel_path = ?");
    const insertSymbol = this.#db.prepare("INSERT INTO symbols (rel_path, name, kind, start_line, end_line, doc_start_line, signature, qualified_name) VALUES (?, ?, ?, ?, ?, ?, ?, ?)");
    const insertRef = this.#db.prepare("INSERT INTO refs (rel_path, symbol_name, line, snippet) VALUES (?, ?, ?, ?)");
    const insertImport = this.#db.prepare("INSERT INTO imports (rel_path, target, kind, line) VALUES (?, ?, ?, ?)");

    let parsed = 0;
    let reused = 0;
    let removed = 0;

    this.#db.exec("BEGIN IMMEDIATE");
    try {
      for (const rel of diskFiles) {
        const full = path.join(this.repoRoot, rel);
        const st = fs.statSync(full);
        const existing = getFile.get(rel) as { mtime_ms: number; size: number; sha256: string; imports_indexed: number } | undefined;
        // Always verify the current content digest before trusting cached
        // symbols/dependencies: `touch` and same-size edits can keep mtime/size
        // identical (or within coarse timestamp resolution), so mtime+size alone
        // must never bypass the digest check.
        const content = fs.readFileSync(full, "utf8");
        const sha = createHash("sha256").update(content, "utf8").digest("hex");
        const language = detectLanguage(rel)!;
        if (existing && existing.imports_indexed === 1 && existing.sha256 === sha) {
          if (existing.mtime_ms !== st.mtimeMs || existing.size !== st.size) {
            upsertFile.run(rel, language, st.mtimeMs, st.size, sha);
          }
          reused += 1;
          continue;
        }
        const result = this.#backend.parse(rel, content, language);
        upsertFile.run(rel, language, st.mtimeMs, st.size, sha);
        deleteSymbols.run(rel);
        deleteRefs.run(rel);
        deleteImports.run(rel);
        for (const sym of result.symbols) {
          insertSymbol.run(rel, sym.name, sym.kind, sym.startLine, sym.endLine, sym.docStartLine, sym.signature, sym.qualifiedName ?? sym.name);
        }
        for (const ref of result.references) {
          insertRef.run(rel, ref.symbolName, ref.line, ref.snippet);
        }
        for (const imp of result.imports) {
          insertImport.run(rel, imp.target, imp.kind, imp.line);
        }
        parsed += 1;
      }

      const cached = this.#db.prepare("SELECT rel_path FROM files").all() as Array<{ rel_path: string }>;
      const delFile = this.#db.prepare("DELETE FROM files WHERE rel_path = ?");
      for (const row of cached) {
        if (scopeRel && row.rel_path !== scopeRel && !row.rel_path.startsWith(`${scopeRel}/`)) continue;
        if (!diskSet.has(row.rel_path)) {
          delFile.run(row.rel_path);
          deleteSymbols.run(row.rel_path);
          deleteRefs.run(row.rel_path);
          deleteImports.run(row.rel_path);
          removed += 1;
        }
      }
      this.#db.exec("COMMIT");
    } catch (error) {
      this.#db.exec("ROLLBACK");
      throw error;
    }
    return { parsed, reused, removed };
  }

  /** Command 1: `craft-cb outline <file>` — pipe-delimited skeleton without bodies. */
  outline(fileRel: string): string[] {
    const rel = normalizePosixPath(path.relative(this.repoRoot, path.resolve(this.repoRoot, fileRel)));
    this.sync(rel);
    const rows = this.#db.prepare(
      "SELECT rel_path, kind, start_line, end_line, signature FROM symbols WHERE rel_path = ? ORDER BY start_line ASC",
    ).all(rel) as Array<{ rel_path: string; kind: string; start_line: number; end_line: number; signature: string }>;
    return capOutputLines(rows.map((r) => formatPipeLine(`${r.rel_path}:${r.start_line}-${r.end_line}`, r.kind, r.signature)));
  }

  /** Structured symbol definition lookup used by `symbol` and `--lsp` positioning. */
  findSymbolLocations(name: string, scopeRel?: string): SymbolLocation[] {
    this.sync(scopeRel);
    const isQualified = name.includes(".");
    const rows = (isQualified
      ? this.#db.prepare(
        "SELECT rel_path, name, kind, start_line, end_line, signature FROM symbols WHERE qualified_name = ? ORDER BY rel_path ASC, start_line ASC",
      ).all(name)
      : this.#db.prepare(
        "SELECT rel_path, name, kind, start_line, end_line, signature FROM symbols WHERE name = ? ORDER BY rel_path ASC, start_line ASC",
      ).all(name)) as Array<{ rel_path: string; name: string; kind: string; start_line: number; end_line: number; signature: string }>;
    const filtered = scopeRel
      ? rows.filter((r) => r.rel_path === scopeRel || r.rel_path.startsWith(`${scopeRel.replace(/\/+$/u, "")}/`))
      : rows;
    return filtered.map((r) => ({
      relPath: r.rel_path,
      name: r.name,
      kind: r.kind,
      startLine: r.start_line,
      endLine: r.end_line,
      signature: r.signature,
    }));
  }

  /** Command 2: `craft-cb symbol <name> [scope]` — locate symbol definitions in pipe format. */
  symbol(name: string, scopeRel?: string): string[] {
    const locs = this.findSymbolLocations(name, scopeRel);
    return capOutputLines(locs.map((r) => formatPipeLine(`${r.relPath}:${r.startLine}-${r.endLine}`, r.kind, r.signature)));
  }

  /**
   * Command 3: `craft-cb read <file:start-end>` — slice code block while
   * automatically extending upward to capture contiguous doc comments and
   * annotations/decorators (`@Transactional`, `@Async`, Javadoc, JSDoc, etc.).
   */
  readSlice(spec: string, maxLines = 150): string[] {
    const match = spec.match(/^(.+):(\d+)-(\d+)$/u);
    if (!match) throw new Error(`read expects <file:start-end>, got: ${spec}`);
    const rel = normalizePosixPath(path.relative(this.repoRoot, path.resolve(this.repoRoot, match[1]!)));
    const reqStart = Math.max(1, Number(match[2]));
    const reqEnd = Math.max(reqStart, Number(match[3]));
    const fullPath = path.join(this.repoRoot, rel);
    if (!fs.existsSync(fullPath)) throw new Error(`file not found: ${rel}`);

    const lines = fs.readFileSync(fullPath, "utf8").replace(/\r\n/gu, "\n").split("\n");
    const lang = detectLanguage(rel) ?? "typescript";
    const expandedStart = expandLeadingContext(lines, reqStart, lang);
    const boundedEnd = Math.min(lines.length, reqEnd);
    const header = formatPipeLine(`${rel}:${expandedStart}-${boundedEnd}`, "slice", expandedStart < reqStart ? `expanded_from:${reqStart}` : "exact");
    const numbered: string[] = [header];
    for (let ln = expandedStart; ln <= boundedEnd; ln += 1) {
      numbered.push(`${String(ln).padStart(4, " ")} | ${lines[ln - 1]!}`);
    }
    return capOutputLines(numbered, maxLines);
  }

  callers(target: string, testsOnly: boolean, limit = DEFAULT_MAX_IMPACT_ITEMS) {
    if (!Number.isInteger(limit) || limit < 1 || limit > 500) throw new Error('Invalid traversal limit');
    this.sync();
    return this.traceCallers(target, testsOnly, limit);
  }

  private traceCallers(target: string, testsOnly: boolean, limit: number) {
    const refs = this.#db.prepare('SELECT rel_path, line FROM refs WHERE symbol_name = ? ORDER BY rel_path, line LIMIT ?');
    const enclosing = this.#db.prepare('SELECT name FROM symbols WHERE rel_path = ? AND start_line <= ? AND end_line >= ? ORDER BY start_line DESC, end_line LIMIT 1');
    const queue = [[target]];
    const seen = new Set<string>();
    const lines: string[] = [];
    let visited = 0;
    while (queue.length) {
      const chain = queue.shift()!;
      const name = chain[chain.length - 1];
      if (seen.has(name)) continue;
      seen.add(name);
      const sites = refs.all(name, limit * 4 + 1) as Array<{ rel_path: string; line: number }>;
      for (const site of sites) {
        if (++visited > limit * 4 || lines.length >= limit) return { lines, truncated: true, confidence: 'candidate' };
        const test = TEST_FILE_PATTERN.test(site.rel_path);
        const owner = enclosing.get(site.rel_path, site.line, site.line) as { name: string } | undefined;
        if (!test && owner) queue.push([...chain, owner.name]);
        if (test === testsOnly) {
          const reason = chain.join(' <- ');
          lines.push(formatPipeLine(site.rel_path + ':' + site.line, test ? 'test' : 'caller', reason));
        }
      }
    }
    return { lines, truncated: false, confidence: 'candidate' };
  }

  /**
   * Command 4: `craft-cb impact <symbol>` — direct callers + related test files,
   * hard-capped at 15-20 items with directory-level aggregated count summary.
   */
  impact(symbolName: string, options: { maxItems?: number; traceTests?: boolean } = {}): ImpactOutput {
    this.sync();
    const refRows = this.#db.prepare(
      "SELECT rel_path, line, snippet FROM refs WHERE symbol_name = ? ORDER BY rel_path ASC, line ASC",
    ).all(symbolName) as Array<{ rel_path: string; line: number; snippet: string }>;

    const items: BoundedListItem[] = [];
    const testFiles = new Set<string>();
    let callerCount = 0;

    for (const row of refRows) {
      const isTest = TEST_FILE_PATTERN.test(row.rel_path);
      if (isTest) testFiles.add(row.rel_path);
      else callerCount += 1;
      items.push({
        path: row.rel_path,
        line: formatPipeLine(`${row.rel_path}:${row.line}`, isTest ? "test" : "caller", row.snippet),
      });
    }

    // Also include related test files matching symbol stem even if not invoking symbol directly.
    const allFiles = this.#db.prepare("SELECT rel_path FROM files").all() as Array<{ rel_path: string }>;
    const stem = symbolName.toLowerCase();
    for (const f of allFiles) {
      if (TEST_FILE_PATTERN.test(f.rel_path) && f.rel_path.toLowerCase().includes(stem) && !testFiles.has(f.rel_path)) {
        testFiles.add(f.rel_path);
        items.push({
          path: f.rel_path,
          line: formatPipeLine(`${f.rel_path}:1`, "test", `related test for ${symbolName}`),
        });
      }
    }

    const bounded = formatBoundedList(items, { maxItems: options.maxItems ?? DEFAULT_MAX_IMPACT_ITEMS });
    return {
      lines: bounded.lines,
      callerCount,
      testCount: testFiles.size,
      verification: options.traceTests
        ? this.traceCallers(symbolName, true, Math.min(500, options.maxItems ?? DEFAULT_MAX_IMPACT_ITEMS))
        : undefined,
      escalate: callerCount > 5,
      truncated: bounded.truncated,
      summary: bounded.summary,
    };
  }

  /**
   * Command 5: `craft-cb deps <file>` — forward imports (local + external) and
   * reverse `importedBy` files across TS/JS, Python, Go, and Java.
   */
  deps(fileRel: string): DepsOutput {
    const rel = normalizePosixPath(path.relative(this.repoRoot, path.resolve(this.repoRoot, fileRel)));
    if (!fs.existsSync(path.join(this.repoRoot, rel))) {
      throw new Error(`file not found: ${rel}`);
    }
    this.sync();

    const allFileRows = this.#db.prepare("SELECT rel_path FROM files").all() as Array<{ rel_path: string }>;
    const repoFiles = new Set(allFileRows.map((r) => r.rel_path));
    const goModule = readGoModuleName(this.repoRoot);

    const forwardRows = this.#db.prepare(
      "SELECT target, kind, line FROM imports WHERE rel_path = ? ORDER BY line ASC, target ASC",
    ).all(rel) as Array<{ target: string; kind: string; line: number }>;

    const imports: DepEdge[] = forwardRows.map((row) => {
      const resolved = resolveImportTargets(rel, row.target, row.kind, repoFiles, goModule);
      return {
        target: row.target,
        resolvedPath: resolved[0] ?? null,
        kind: row.kind,
        line: row.line,
        external: resolved.length === 0,
      };
    });

    const otherRows = this.#db.prepare(
      "SELECT rel_path, target, kind, line FROM imports WHERE rel_path != ? ORDER BY rel_path ASC, line ASC",
    ).all(rel) as Array<{ rel_path: string; target: string; kind: string; line: number }>;

    const importedBy: ImportedByEdge[] = [];
    for (const row of otherRows) {
      const resolved = resolveImportTargets(row.rel_path, row.target, row.kind, repoFiles, goModule);
      if (resolved.includes(rel)) {
        importedBy.push({
          file: row.rel_path,
          target: row.target,
          kind: row.kind,
          line: row.line,
        });
      }
    }

    const lines: string[] = [
      ...imports.map((imp) =>
        formatPipeLine(
          `${rel}:${imp.line}`,
          "import",
          imp.resolvedPath ? `${imp.target} -> ${imp.resolvedPath}` : `${imp.target} (external)`,
        ),
      ),
      ...importedBy.map((rev) =>
        formatPipeLine(`${rev.file}:${rev.line}`, "imported_by", rev.target),
      ),
    ];

    return {
      file: rel,
      imports,
      importedBy,
      lines: capOutputLines(lines),
    };
  }

  private readGitText(args: readonly string[]): string {
    return execFileSync("git", [...args], {
      cwd: this.repoRoot,
      encoding: "utf8",
      stdio: ["pipe", "pipe", "pipe"],
    });
  }

  private readOldFileAtRef(ref: string, relPath: string): string | null {
    try {
      return this.readGitText(["show", `${ref}:${relPath}`]);
    } catch {
      return null;
    }
  }

  /**
   * Command 6: `craft-cb diff-impact [--base REF] [--staged]` — maps changed
   * line ranges (plus old-version symbols for deletions/renames) to direct
   * callers, distinguishing import-resolved calls from syntactic text candidates.
   */
  diffImpact(options: DiffImpactOptions = {}): DiffImpactOutput {
    const baseRef = options.baseRef ?? "HEAD";
    const staged = Boolean(options.staged);
    this.sync();

    const diffArgs = staged
      ? ["diff", "--cached", "--unified=0", "--no-color", "--no-ext-diff"]
      : ["diff", "--unified=0", "--no-color", "--no-ext-diff", baseRef];
    const diffText = this.readGitText(diffArgs);
    const fileDiffs = parseUnifiedDiff(diffText);

    const seenNewPaths = new Set(fileDiffs.map((d) => d.newPath).filter((p): p is string => Boolean(p)));
    if (!staged) {
      const untrackedRaw = this.readGitText(["ls-files", "--others", "--exclude-standard"]);
      for (const rawLine of untrackedRaw.split("\n")) {
        const rel = rawLine.trim();
        if (!rel || seenNewPaths.has(rel) || !detectLanguage(rel)) continue;
        fileDiffs.push({
          oldPath: null,
          newPath: rel,
          status: "added",
          oldRanges: [],
          newRanges: [{ start: 1, end: Number.MAX_SAFE_INTEGER }],
        });
      }
    }

    const oldVersionRef = staged ? "HEAD" : baseRef;
    const changedFiles: string[] = [];
    const changedSymbols: DiffChangedSymbol[] = [];
    const deletedFiles = new Set<string>();

    const getCurSymbols = this.#db.prepare(
      "SELECT name, kind, start_line, end_line, doc_start_line FROM symbols WHERE rel_path = ? ORDER BY start_line ASC",
    );

    for (const diff of fileDiffs) {
      const displayPath = diff.newPath ?? diff.oldPath!;
      const lang = detectLanguage(displayPath);
      if (!lang) continue;
      changedFiles.push(displayPath);
      if (diff.status === "deleted" && diff.oldPath) deletedFiles.add(diff.oldPath);

      const curRows = diff.newPath
        ? (getCurSymbols.all(diff.newPath) as Array<{ name: string; kind: string; start_line: number; end_line: number; doc_start_line: number }>)
        : [];
      const curByName = new Map(curRows.map((s) => [s.name, s]));

      let oldSymbols: readonly ParsedSymbol[] = [];
      if (diff.oldPath && diff.status !== "added") {
        const oldContent = this.readOldFileAtRef(oldVersionRef, diff.oldPath);
        if (oldContent !== null) {
          oldSymbols = this.#backend.parse(diff.oldPath, oldContent, lang).symbols;
        }
      }
      const oldByName = new Map(oldSymbols.map((s) => [s.name, s]));
      const removedOld = oldSymbols.filter((s) => !curByName.has(s.name));
      const matchedRemoved = new Set<string>();

      for (const cur of curRows) {
        const touched = diff.status === "added" || overlapsAny(cur.doc_start_line, cur.end_line, diff.newRanges);
        if (!touched) continue;
        if (oldByName.has(cur.name)) {
          changedSymbols.push({
            file: diff.newPath!,
            name: cur.name,
            kind: cur.kind,
            status: "modified",
            startLine: cur.start_line,
            endLine: cur.end_line,
          });
          continue;
        }
        const renameCandidate = removedOld.find(
          (old) =>
            !matchedRemoved.has(old.name)
            && old.kind === cur.kind
            && overlapsAny(old.docStartLine, old.endLine, diff.oldRanges),
        );
        if (renameCandidate) {
          matchedRemoved.add(renameCandidate.name);
          changedSymbols.push({
            file: diff.newPath!,
            name: cur.name,
            kind: cur.kind,
            status: "renamed",
            renamedFrom: renameCandidate.name,
            startLine: cur.start_line,
            endLine: cur.end_line,
          });
        } else {
          changedSymbols.push({
            file: diff.newPath!,
            name: cur.name,
            kind: cur.kind,
            status: "added",
            startLine: cur.start_line,
            endLine: cur.end_line,
          });
        }
      }

      for (const old of removedOld) {
        if (matchedRemoved.has(old.name)) continue;
        changedSymbols.push({
          file: diff.oldPath!,
          name: old.name,
          kind: old.kind,
          status: "deleted",
          startLine: old.startLine,
          endLine: old.endLine,
        });
      }
    }

    // Build repo-wide resolved import edges (including deleted files so stale importers resolve cleanly).
    const allFileRows = this.#db.prepare("SELECT rel_path FROM files").all() as Array<{ rel_path: string }>;
    const repoFiles = new Set<string>([...allFileRows.map((r) => r.rel_path), ...deletedFiles]);
    const goModule = readGoModuleName(this.repoRoot);
    const allImportRows = this.#db.prepare("SELECT rel_path, target, kind FROM imports").all() as Array<{
      rel_path: string;
      target: string;
      kind: string;
    }>;
    const importedFilesByFile = new Map<string, Set<string>>();
    for (const row of allImportRows) {
      const targets = resolveImportTargets(row.rel_path, row.target, row.kind, repoFiles, goModule);
      if (targets.length === 0) continue;
      const set = importedFilesByFile.get(row.rel_path) ?? new Set<string>();
      for (const t of targets) set.add(t);
      importedFilesByFile.set(row.rel_path, set);
    }

    const queryRefs = this.#db.prepare(
      "SELECT rel_path, line, snippet FROM refs WHERE symbol_name = ? ORDER BY rel_path ASC, line ASC",
    );

    const resolvedCalls: DiffCallSite[] = [];
    const textCandidates: DiffCallSite[] = [];
    const tests: DiffCallSite[] = [];
    const seenSites = new Set<string>();
    const testFiles = new Set<string>();

    const collectForSymbol = (symbolName: string, definedIn: string): void => {
      const refRows = queryRefs.all(symbolName) as Array<{ rel_path: string; line: number; snippet: string }>;
      for (const row of refRows) {
        const siteKey = `${symbolName}\0${row.rel_path}\0${row.line}`;
        if (seenSites.has(siteKey)) continue;
        seenSites.add(siteKey);

        if (TEST_FILE_PATTERN.test(row.rel_path)) {
          testFiles.add(row.rel_path);
          tests.push({ symbol: symbolName, definedIn, file: row.rel_path, line: row.line, snippet: row.snippet, classification: "test" });
          continue;
        }
        const isResolved = row.rel_path === definedIn || Boolean(importedFilesByFile.get(row.rel_path)?.has(definedIn));
        if (isResolved) {
          resolvedCalls.push({ symbol: symbolName, definedIn, file: row.rel_path, line: row.line, snippet: row.snippet, classification: "resolved" });
        } else {
          textCandidates.push({ symbol: symbolName, definedIn, file: row.rel_path, line: row.line, snippet: row.snippet, classification: "candidate" });
        }
      }

      const stem = symbolName.toLowerCase();
      for (const f of allFileRows) {
        if (TEST_FILE_PATTERN.test(f.rel_path) && f.rel_path.toLowerCase().includes(stem) && !testFiles.has(f.rel_path)) {
          testFiles.add(f.rel_path);
          tests.push({
            symbol: symbolName,
            definedIn,
            file: f.rel_path,
            line: 1,
            snippet: `related test for ${symbolName}`,
            classification: "test",
          });
        }
      }
    };

    for (const sym of changedSymbols) {
      collectForSymbol(sym.name, sym.file);
      if (sym.renamedFrom) collectForSymbol(sym.renamedFrom, sym.file);
    }

    const boundedItems: BoundedListItem[] = [
      ...resolvedCalls.map((c) => ({
        path: c.file,
        line: formatPipeLine(`${c.file}:${c.line}`, "resolved_call", `${c.symbol} | ${c.snippet}`),
      })),
      ...textCandidates.map((c) => ({
        path: c.file,
        line: formatPipeLine(`${c.file}:${c.line}`, "text_candidate", `${c.symbol} | ${c.snippet}`),
      })),
      ...tests.map((c) => ({
        path: c.file,
        line: formatPipeLine(`${c.file}:${c.line}`, "test", `${c.symbol} | ${c.snippet}`),
      })),
    ];

    const bounded = formatBoundedList(boundedItems, { maxItems: options.maxItems ?? DEFAULT_MAX_IMPACT_ITEMS });
    const symbolLines = changedSymbols.map((s) =>
      formatPipeLine(
        `${s.file}:${s.startLine}-${s.endLine}`,
        `symbol:${s.status}`,
        s.renamedFrom ? `${s.renamedFrom} -> ${s.name}` : s.name,
      ),
    );
    const callerCount = resolvedCalls.length + textCandidates.length;

    return {
      baseRef,
      staged,
      changedFiles,
      changedSymbols,
      resolvedCalls,
      textCandidates,
      tests,
      callerCount,
      testCount: testFiles.size,
      escalate: callerCount > 5,
      truncated: bounded.truncated,
      summary: bounded.summary,
      lines: [...symbolLines, ...bounded.lines],
    };
  }
}
