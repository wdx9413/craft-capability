/**
 * Lightweight SQLite WAL incremental codebase index for `craft-cb`.
 *
 * Compares `(mtime_ms, size, sha256)` on query and re-parses only modified
 * files — zero background daemon, millisecond incremental latency.
 */
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { loadCraftConfig } from "craft-common-base/craft-config";
import { capOutputLines, DEFAULT_MAX_IMPACT_ITEMS, formatBoundedList, formatPipeLine, type BoundedListItem } from "craft-common-base/compact-output";
import {
  defaultStructuralBackend,
  detectLanguage,
  expandLeadingContext,
  type StructuralParserBackend,
} from "./structural-parser.ts";

const DEFAULT_EXCLUDES = new Set([
  ".git", "node_modules", "dist", "build", "target", ".craft", ".craft_data",
  "coverage", ".venv", "__pycache__", ".idea", ".gradle", "vendor", ".next",
]);

const TEST_FILE_PATTERN = /(?:Test\.java$|\.test\.[tj]sx?$|\.spec\.[tj]sx?$|^test_.*\.py$|_test\.py$|_test\.go$|(?:^|\/)(?:tests?|__tests__)\/)/iu;

export interface StructuralIndexOptions {
  readonly backend?: StructuralParserBackend;
  readonly dbPath?: string;
}

export interface ImpactOutput {
  readonly lines: readonly string[];
  readonly callerCount: number;
  readonly testCount: number;
  readonly escalate: boolean;
  readonly truncated: boolean;
  readonly summary: string | null;
}

export class StructuralCodebaseIndex {
  readonly repoRoot: string;
  readonly dbPath: string;
  readonly #backend: StructuralParserBackend;
  readonly #db: DatabaseSync;
  readonly #excludes: Set<string>;

  constructor(repoRoot: string, options: StructuralIndexOptions = {}) {
    this.repoRoot = path.resolve(repoRoot);
    this.#backend = options.backend ?? defaultStructuralBackend;
    const cfg = loadCraftConfig(this.repoRoot);
    this.#excludes = new Set([...DEFAULT_EXCLUDES, ...(cfg.codebase.exclude ?? [])]);
    this.dbPath = options.dbPath ?? path.join(this.repoRoot, ".craft", "cache", "codebase.sqlite");
    fs.mkdirSync(path.dirname(this.dbPath), { recursive: true });
    this.#db = new DatabaseSync(this.dbPath);
    this.#db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = NORMAL;
      PRAGMA busy_timeout = 3000;
      CREATE TABLE IF NOT EXISTS files (
        rel_path TEXT PRIMARY KEY,
        language TEXT NOT NULL,
        mtime_ms REAL NOT NULL,
        size INTEGER NOT NULL,
        sha256 TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS symbols (
        rel_path TEXT NOT NULL,
        name TEXT NOT NULL,
        kind TEXT NOT NULL,
        start_line INTEGER NOT NULL,
        end_line INTEGER NOT NULL,
        doc_start_line INTEGER NOT NULL,
        signature TEXT NOT NULL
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
    `);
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
    const stat = fs.statSync(startDir);
    if (stat.isFile()) {
      const rel = path.relative(this.repoRoot, startDir).split(path.sep).join("/");
      return detectLanguage(rel) ? [rel] : [];
    }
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
          found.push(path.relative(this.repoRoot, full).split(path.sep).join("/"));
        }
      }
    }
    return found.sort();
  }

  /** Incrementally refresh files whose `mtime_ms` + `size` + `sha256` changed. */
  sync(scopeRel?: string): { parsed: number; reused: number; removed: number } {
    const diskFiles = this.walkSourceFiles(scopeRel);
    const diskSet = new Set(diskFiles);
    const getFile = this.#db.prepare("SELECT mtime_ms, size, sha256 FROM files WHERE rel_path = ?");
    const upsertFile = this.#db.prepare("INSERT OR REPLACE INTO files (rel_path, language, mtime_ms, size, sha256) VALUES (?, ?, ?, ?, ?)");
    const deleteSymbols = this.#db.prepare("DELETE FROM symbols WHERE rel_path = ?");
    const deleteRefs = this.#db.prepare("DELETE FROM refs WHERE rel_path = ?");
    const insertSymbol = this.#db.prepare("INSERT INTO symbols (rel_path, name, kind, start_line, end_line, doc_start_line, signature) VALUES (?, ?, ?, ?, ?, ?, ?)");
    const insertRef = this.#db.prepare("INSERT INTO refs (rel_path, symbol_name, line, snippet) VALUES (?, ?, ?, ?)");

    let parsed = 0;
    let reused = 0;
    let removed = 0;

    this.#db.exec("BEGIN");
    try {
      for (const rel of diskFiles) {
        const full = path.join(this.repoRoot, rel);
        const st = fs.statSync(full);
        const existing = getFile.get(rel) as { mtime_ms: number; size: number; sha256: string } | undefined;
        if (existing && existing.mtime_ms === st.mtimeMs && existing.size === st.size) {
          reused += 1;
          continue;
        }
        const content = fs.readFileSync(full, "utf8");
        const sha = createHash("sha256").update(content, "utf8").digest("hex");
        if (existing && existing.sha256 === sha) {
          upsertFile.run(rel, detectLanguage(rel)!, st.mtimeMs, st.size, sha);
          reused += 1;
          continue;
        }
        const language = detectLanguage(rel)!;
        const result = this.#backend.parse(rel, content, language);
        upsertFile.run(rel, language, st.mtimeMs, st.size, sha);
        deleteSymbols.run(rel);
        deleteRefs.run(rel);
        for (const sym of result.symbols) {
          insertSymbol.run(rel, sym.name, sym.kind, sym.startLine, sym.endLine, sym.docStartLine, sym.signature);
        }
        for (const ref of result.references) {
          insertRef.run(rel, ref.symbolName, ref.line, ref.snippet);
        }
        parsed += 1;
      }

      if (!scopeRel) {
        const cached = this.#db.prepare("SELECT rel_path FROM files").all() as Array<{ rel_path: string }>;
        const delFile = this.#db.prepare("DELETE FROM files WHERE rel_path = ?");
        for (const row of cached) {
          if (!diskSet.has(row.rel_path)) {
            delFile.run(row.rel_path);
            deleteSymbols.run(row.rel_path);
            deleteRefs.run(row.rel_path);
            removed += 1;
          }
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
    const rel = path.relative(this.repoRoot, path.resolve(this.repoRoot, fileRel)).split(path.sep).join("/");
    this.sync(rel);
    const rows = this.#db.prepare(
      "SELECT rel_path, kind, start_line, end_line, signature FROM symbols WHERE rel_path = ? ORDER BY start_line ASC",
    ).all(rel) as Array<{ rel_path: string; kind: string; start_line: number; end_line: number; signature: string }>;
    return capOutputLines(rows.map((r) => formatPipeLine(`${r.rel_path}:${r.start_line}-${r.end_line}`, r.kind, r.signature)));
  }

  /** Command 2: `craft-cb symbol <name> [scope]` — locate symbol definitions in pipe format. */
  symbol(name: string, scopeRel?: string): string[] {
    this.sync(scopeRel);
    const rows = this.#db.prepare(
      "SELECT rel_path, kind, start_line, end_line, signature FROM symbols WHERE name = ? ORDER BY rel_path ASC, start_line ASC",
    ).all(name) as Array<{ rel_path: string; kind: string; start_line: number; end_line: number; signature: string }>;
    const filtered = scopeRel
      ? rows.filter((r) => r.rel_path === scopeRel || r.rel_path.startsWith(`${scopeRel.replace(/\/+$/u, "")}/`))
      : rows;
    return capOutputLines(filtered.map((r) => formatPipeLine(`${r.rel_path}:${r.start_line}-${r.end_line}`, r.kind, r.signature)));
  }

  /**
   * Command 3: `craft-cb read <file:start-end>` — slice code block while
   * automatically extending upward to capture contiguous doc comments and
   * annotations/decorators (`@Transactional`, `@Async`, Javadoc, JSDoc, etc.).
   */
  readSlice(spec: string, maxLines = 150): string[] {
    const match = spec.match(/^(.+):(\d+)-(\d+)$/u);
    if (!match) throw new Error(`read expects <file:start-end>, got: ${spec}`);
    const rel = path.relative(this.repoRoot, path.resolve(this.repoRoot, match[1]!)).split(path.sep).join("/");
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

  /**
   * Command 4: `craft-cb impact <symbol>` — direct callers + related test files,
   * hard-capped at 15-20 items with directory-level aggregated count summary.
   */
  impact(symbolName: string, options: { maxItems?: number } = {}): ImpactOutput {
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
      escalate: callerCount > 5,
      truncated: bounded.truncated,
      summary: bounded.summary,
    };
  }
}
