import { createCipheriv, createDecipheriv, createHash, createHmac, randomBytes } from "node:crypto";
import { constants, closeSync, existsSync, fstatSync, fsyncSync, linkSync, lstatSync, mkdirSync, openSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync, writeSync } from "node:fs";
import { createRequire } from "node:module";
import { basename, join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { TOKEN_PREFIX } from "./rules.ts";

let cachedDatabaseSync: typeof DatabaseSync | undefined;
function getDatabaseSync(): typeof DatabaseSync {
  if (!cachedDatabaseSync) {
    const req = createRequire(import.meta.url);
    cachedDatabaseSync = (req("node:sqlite") as { DatabaseSync: typeof DatabaseSync }).DatabaseSync;
  }
  return cachedDatabaseSync;
}

const TOKEN = new RegExp(`\\[${TOKEN_PREFIX}[a-z0-9_]+_[a-f0-9]{32}\\]`, "g");
const TOKEN_SHAPE = new RegExp(`^\\[${TOKEN_PREFIX}[a-z0-9_]+_[a-f0-9]{32}\\]$`);
const LOG = /^m-[a-z0-9]+(?:-[a-f0-9]{8})?\.jsonl$/;
const ALLOW = "allow.jsonl";
const RULE = /^[a-z][a-z0-9_]{0,31}$/;
const DIGEST = /^[a-f0-9]{32}$/;
const TTL_MS = 7 * 24 * 60 * 60 * 1000;
const SWEEP_MS = 60 * 60 * 1000;
/** A single hook processes one tool result. More unique values than this in one call is not a
 * plausible result and would mean an attacker-controlled blob is trying to exhaust the flush
 * budget; the hook fails closed instead. */
export const MAX_PENDING = 10_000;
type PrivateStat = { isDirectory(): boolean; isSymbolicLink(): boolean; isFile(): boolean; mode: number; uid: number };

/** POSIX mode/uid checks are meaningless on Windows, where they are not enforced.
 * Windows support is best-effort: the vault never claims 0600/0700 there. */
export function isPrivateDirectory(stat: Pick<PrivateStat, "isDirectory" | "isSymbolicLink" | "mode" | "uid">,
  platform: NodeJS.Platform = process.platform, uid: number | undefined = process.getuid?.()): boolean {
  if (!stat.isDirectory() || stat.isSymbolicLink()) return false;
  return platform === "win32" || ((stat.mode & 0o077) === 0 && stat.uid === uid);
}

export function isPrivateFile(stat: Pick<PrivateStat, "isFile" | "mode" | "uid">,
  platform: NodeJS.Platform = process.platform, uid: number | undefined = process.getuid?.()): boolean {
  if (!stat.isFile()) return false;
  return platform === "win32" || ((stat.mode & 0o077) === 0 && stat.uid === uid);
}
function privateDirectory(path: string): void {
  mkdirSync(path, { recursive: true, mode: 0o700 });
  const stat = lstatSync(path);
  if (!isPrivateDirectory(stat)) throw new Error("Unsafe vault directory");
}
function openPrivate(path: string, flags = constants.O_RDONLY): number {
  const fd = openSync(path, flags | constants.O_NOFOLLOW, 0o600);
  try {
    const stat = fstatSync(fd);
    if (!isPrivateFile(stat)) throw new Error("Unsafe vault file");
    return fd;
  } catch (error) { closeSync(fd); throw error; }
}
function readPrivate(path: string): Buffer {
  const fd = openPrivate(path);
  try { return readFileSync(fd); } finally { closeSync(fd); }
}

/** Read-only approval lookup for PreToolUse: it never creates the session directory or key.
 * An absent session means no approval can exist, so the predicate is false without I/O. */
export type VaultHost = "claude" | "codex" | "antigravity";

function isValidVaultHost(host: unknown): host is VaultHost {
  return host === "claude" || host === "codex" || host === "antigravity";
}

export function readApprovals(root: string, session: string, host?: VaultHost): (name: string, value: string) => boolean {
  if (!session) return () => false;
  let base = root;
  if (host !== undefined) {
    if (!isValidVaultHost(host)) throw new Error("Invalid vault Host");
    base = join(root, host);
  }
  const directory = join(base, createHash("sha256").update(session).digest("hex"));
  let key: Buffer;
  try {
    if (!isPrivateDirectory(lstatSync(directory))) return () => false;
    key = readPrivate(join(directory, "key"));
  } catch { return () => false; }
  if (key.length !== 32) return () => false;
  const allowed = new Set<string>();
  try {
    for (const line of readPrivate(join(directory, ALLOW)).toString("utf8").split("\n")) {
      if (!line) continue;
      try {
        const record = JSON.parse(line) as { schema?: unknown; rule?: unknown; digest?: unknown };
        if (record.schema !== "craft.datasec.allow.v1" || typeof record.rule !== "string" || !RULE.test(record.rule)
          || typeof record.digest !== "string" || !DIGEST.test(record.digest)) continue;
        allowed.add(`${record.rule}\0${record.digest}`);
      } catch { /* A torn line must not revoke other approvals. */ }
    }
  } catch { /* No allowlist yet. */ }
  return (name, value) => allowed.has(`${name}\0${createHmac("sha256", key).update(`${name}\0${value}`).digest("hex").slice(0, 32)}`);
}

/** Display-only masking for the review CLI. The full value never leaves the vault. */
export function maskValue(value: string): string {
  if (value.length <= 6) return "*".repeat(Math.max(value.length, 1));
  return value.slice(0, 2) + "*".repeat(Math.min(value.length - 4, 8)) + value.slice(-2);
}

export interface MappingPreview { rule: string; digest: string; preview: string }

function sessionDirectory(root: string, host: VaultHost | undefined, sessionHash: string): string {
  if (!/^[a-f0-9]{64}$/.test(sessionHash)) throw new Error("Invalid session hash");
  let directory = root;
  if (host !== undefined) {
    if (!isValidVaultHost(host)) throw new Error("Invalid vault Host");
    directory = join(root, host);
  }
  directory = join(directory, sessionHash);
  if (!existsSync(directory)) throw new Error("Unknown session directory");
  if (!isPrivateDirectory(lstatSync(directory))) throw new Error("Unsafe vault directory");
  return directory;
}

/** Decrypts this session's mappings to give the review CLI a masked preview and the digest the
 * allowlist uses. A preview is never the raw value. */
export function listSessionMappings(root: string, host: VaultHost | undefined, sessionHash: string): MappingPreview[] {
  const directory = sessionDirectory(root, host, sessionHash);
  const key = readPrivate(join(directory, "key"));
  if (key.length !== 32) throw new Error("Invalid vault key");
  let files: string[];
  try { files = readdirSync(directory).filter(name => LOG.test(name)); } catch { return []; }
  const seen = new Map<string, MappingPreview>();
  for (const name of files.sort()) {
    let content: string;
    try { content = readPrivate(join(directory, name)).toString("utf8"); } catch { continue; }
    for (const line of content.split("\n")) {
      if (!line) continue;
      try {
        const record = JSON.parse(line) as { schema?: unknown; token?: unknown; nonce?: unknown; ciphertext?: unknown; tag?: unknown };
        if (record.schema !== "craft.datasec.mapping.v2" || typeof record.token !== "string" || typeof record.nonce !== "string"
          || typeof record.ciphertext !== "string" || typeof record.tag !== "string") continue;
        const decipher = createDecipheriv("aes-256-gcm", key, Buffer.from(record.nonce, "base64"));
        decipher.setAAD(Buffer.from(record.token));
        decipher.setAuthTag(Buffer.from(record.tag, "base64"));
        const value = JSON.parse(Buffer.concat([decipher.update(Buffer.from(record.ciphertext, "base64")), decipher.final()]).toString("utf8")) as { name?: unknown; value?: unknown };
        if (typeof value.name !== "string" || !RULE.test(value.name) || typeof value.value !== "string") continue;
        const digest = createHmac("sha256", key).update(`${value.name}\0${value.value}`).digest("hex").slice(0, 32);
        if (record.token !== `[${TOKEN_PREFIX}${value.name}_${digest}]`) continue;
        const id = `${value.name}\0${digest}`;
        if (!seen.has(id)) seen.set(id, { rule: value.name, digest, preview: maskValue(value.value) });
      } catch { /* Skip a torn or corrupt line. */ }
    }
  }
  return [...seen.values()];
}
/** One authenticated append per approval. The value itself is never written: only the rule
 * name and the HMAC digest, which the vault can recompute from a value it sees again. */
function writeAllow(directory: string, rule: string, digest: string): void {
  if (!RULE.test(rule) || !DIGEST.test(digest)) throw new Error("Invalid allow record");
  const line = JSON.stringify({ schema: "craft.datasec.allow.v1", rule, digest }) + "\n";
  const fd = openSync(join(directory, ALLOW), constants.O_WRONLY | constants.O_CREAT | constants.O_APPEND | constants.O_NOFOLLOW, 0o600);
  try { writeSync(fd, line); fsyncSync(fd); } finally { closeSync(fd); }
}

/** Session directories untouched for TTL_MS are removed. The marker file keeps the
 * readdir+lstat pass off the per-hook path; each hook is a fresh process. */
function sweep(root: string, now = Date.now()): void {
  const marker = join(root, ".sweep");
  try {
    if (now - statSync(marker).mtimeMs < SWEEP_MS) return;
  } catch { /* No marker: sweep now. */ }
  let entries: string[];
  try { entries = readdirSync(root); } catch { return; }
  for (const entry of entries) {
    if (entry.startsWith(".")) continue;
    const path = join(root, entry);
    try {
      const stat = lstatSync(path);
      if (!stat.isDirectory() || stat.isSymbolicLink() || now - stat.mtimeMs < TTL_MS) continue;
      if (!isPrivateDirectory(stat)) continue;
      rmSync(path, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
    } catch { /* One unreadable session must not stop the sweep. */ }
  }
  try { writeFileSync(marker, "", { mode: 0o600 }); } catch { /* Best effort. */ }
}

function ensureSessionDirectory(root: string, session: string, host?: VaultHost): string {
  if (!session) throw new Error("Missing session identity");
  privateDirectory(root);
  if (host !== undefined) {
    if (!isValidVaultHost(host)) throw new Error("Invalid vault Host");
    root = join(root, host);
    privateDirectory(root);
  }
  sweep(root);
  const directory = join(root, createHash("sha256").update(session).digest("hex"));
  privateDirectory(directory);
  return directory;
}

/** Independent hook processes compete for one empty marker, without creating a mapping key. */
export function firstSessionFailure(root: string, session: string, host: VaultHost): boolean {
  let marker: string | undefined;
  try {
    marker = join(ensureSessionDirectory(root, session, host), ".failure-notified");
    writeFileSync(marker, "", { flag: "wx", mode: 0o600 });
    return true;
  } catch (error) {
    return !marker || (error as NodeJS.ErrnoException).code !== "EEXIST";
  }
}

export class TokenVault {
  private readonly directory: string;
  /** Directory name for this session: the hash the review CLI needs, never the session id. */
  readonly sessionHash: string;
  private readonly key: Buffer;
  private database: DatabaseSync | undefined;
  private readonly cache = new Map<string, string>();
  private readonly pending = new Map<string, { name: string; value: string }>();
  private readonly allowed = new Set<string>();
  private readonly log: string;
  private closed = false;
  constructor(root: string, session: string, host?: VaultHost) {
    this.directory = ensureSessionDirectory(root, session, host);
    this.sessionHash = basename(this.directory);
    this.publishKey();
    this.key = readPrivate(join(this.directory, "key"));
    if (this.key.length !== 32) throw new Error("Invalid vault key");
    this.migrateLegacy();
    this.log = join(this.directory, `m-${process.pid}-${randomBytes(4).toString("hex")}.jsonl`);
    this.loadAllowed();
    const file = join(this.directory, "mappings.sqlite");
    if (existsSync(file)) {
      closeSync(openPrivate(file));
      const SqliteDb = getDatabaseSync();
      const database = new SqliteDb(file, { readOnly: true });
      try {
        database.exec("PRAGMA busy_timeout=1500;");
        const mappings = database.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='mappings'").get();
        if (mappings) {
          database.prepare("SELECT token, name, value FROM mappings LIMIT 0").all();
          this.database = database;
        } else database.close();
      }
      catch (error) { database.close(); throw error; }
    }
  }

  /** The key is created once and never replaced. Concurrent first hooks race on the link, so
   * exactly one key wins and every process reads the same bytes. */
  private publishKey(): void {
    const file = join(this.directory, "key");
    if (existsSync(file)) return;
    const temp = join(this.directory, `.key-${randomBytes(8).toString("hex")}`);
    try {
      const fd = openSync(temp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
      try { writeSync(fd, randomBytes(32)); fsyncSync(fd); }
      finally { closeSync(fd); }
      try { linkSync(temp, file); }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
    } finally { rmSync(temp, { force: true }); }
  }

  /** Re-encrypt legacy plaintext SQLite rows into the append log, then remove the plaintext
   * database and its sidecars. A failed migration keeps the read-only fallback so that an
   * interrupted upgrade never blocks editing; the next start retries. */
  private migrateLegacy(): void {
    const file = join(this.directory, "mappings.sqlite");
    if (!existsSync(file)) return;
    let database: DatabaseSync | undefined;
    try {
      closeSync(openPrivate(file));
      const SqliteDb = getDatabaseSync();
      database = new SqliteDb(file, { readOnly: true });
      database.exec("PRAGMA busy_timeout=1500;");
      if (!database.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='mappings'").get()) return;
      const rows = database.prepare("SELECT token, name, value FROM mappings").all() as Array<{ token: string; name: string; value: string }>;
      const lines = rows.filter(row => typeof row.token === "string" && typeof row.name === "string" && typeof row.value === "string")
        .map(row => this.envelope(row.token, { name: row.name, value: row.value }));
      if (lines.length) {
        const fd = openSync(join(this.directory, "m-legacy.jsonl"), constants.O_WRONLY | constants.O_CREAT | constants.O_APPEND | constants.O_NOFOLLOW, 0o600);
        try { writeSync(fd, lines.join("\n") + "\n"); fsyncSync(fd); } finally { closeSync(fd); }
      }
      database.close();
      database = undefined;
      for (const suffix of ["", "-wal", "-shm"]) rmSync(`${file}${suffix}`, { force: true });
    } catch {
      // Keep the legacy database readable; the next start retries the migration.
    } finally {
      database?.close();
    }
  }

  private envelope(token: string, record: { name: string; value: string }): string {
    const nonce = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", this.key, nonce);
    cipher.setAAD(Buffer.from(token));
    const encrypted = Buffer.concat([cipher.update(JSON.stringify(record), "utf8"), cipher.final()]);
    return JSON.stringify({ schema: "craft.datasec.mapping.v2", token, nonce: nonce.toString("base64"),
      ciphertext: encrypted.toString("base64"), tag: cipher.getAuthTag().toString("base64") });
  }

  private decode(line: string, token: string): { name: string; value: string } | undefined {
    const record = JSON.parse(line);
    if (record.schema !== "craft.datasec.mapping.v2" || record.token !== token || typeof record.nonce !== "string"
      || typeof record.ciphertext !== "string" || typeof record.tag !== "string") return undefined;
    const decipher = createDecipheriv("aes-256-gcm", this.key, Buffer.from(record.nonce, "base64"));
    decipher.setAAD(Buffer.from(token));
    decipher.setAuthTag(Buffer.from(record.tag, "base64"));
    const value = JSON.parse(Buffer.concat([decipher.update(Buffer.from(record.ciphertext, "base64")), decipher.final()]).toString("utf8"));
    if (typeof value.name !== "string" || typeof value.value !== "string") return undefined;
    // A record whose content no longer hashes to its token is not this token's mapping.
    // Skipping it keeps a corrupt or forged line from poisoning the session.
    const expected = `[${TOKEN_PREFIX}${value.name}_${createHmac("sha256", this.key).update(`${value.name}\0${value.value}`).digest("hex").slice(0, 32)}]`;
    return expected === token ? value : undefined;
  }

  /** Scans the append logs; the first authenticated record wins. Malformed lines are skipped
   * so a single torn append cannot poison the session. */
  private readMapping(token: string): { name: string; value: string } | undefined {
    let files: string[];
    try { files = readdirSync(this.directory).filter(name => LOG.test(name)); } catch { files = []; }
    files.sort();
    for (const name of files) {
      let content: string;
      try { content = readPrivate(join(this.directory, name)).toString("utf8"); } catch { continue; }
      for (const line of content.split("\n")) {
        if (!line.includes(token)) continue;
        try {
          const value = this.decode(line, token);
          if (value) return value;
        } catch { /* Skip a torn or corrupt line. */ }
      }
    }
    return this.database?.prepare("SELECT name, value FROM mappings WHERE token = ?").get(token) as { name: string; value: string } | undefined;
  }

  /** The placeholder digest doubles as the review key: it is an HMAC of the value under the
   * per-session key, so it can be logged and stored for a review decision without the value. */
  digest(name: string, value: string): string {
    this.assertOpen();
    return createHmac("sha256", this.key).update(`${name}\0${value}`).digest("hex").slice(0, 32);
  }

  /** Records appended by `craft datasec review` for this session. */
  private loadAllowed(): void {
    let content: string;
    try { content = readPrivate(join(this.directory, ALLOW)).toString("utf8"); } catch { return; }
    for (const line of content.split("\n")) {
      if (!line) continue;
      try {
        const record = JSON.parse(line) as { schema?: unknown; rule?: unknown; digest?: unknown };
        if (record.schema !== "craft.datasec.allow.v1" || typeof record.rule !== "string" || !RULE.test(record.rule)
          || typeof record.digest !== "string" || !DIGEST.test(record.digest)) continue;
        this.allowed.add(`${record.rule}\0${record.digest}`);
      } catch { /* A torn line must not revoke other approvals. */ }
    }
  }

  /** True when the user approved the raw value for this session and rule. */
  isAllowed(name: string, value: string): boolean {
    return !this.closed && this.allowed.has(`${name}\0${this.digest(name, value)}`);
  }

  /** Used by the review CLI: it knows the session directory hash, never the raw value. */
  static allowDigest(root: string, host: VaultHost | undefined, sessionHash: string, rule: string, digest: string): void {
    writeAllow(sessionDirectory(root, host, sessionHash), rule, digest);
  }

  token(name: string, value: string): string {
    this.assertOpen();
    const cacheKey = `${name}\0${value}`;
    const cached = this.cache.get(cacheKey);
    if (cached) return cached;
    if (this.pending.size >= MAX_PENDING) throw new Error("Too many unique values to redact in one call");
    const token = `[${TOKEN_PREFIX}${name}_${this.digest(name, value)}]`;
    this.pending.set(token, { name, value });
    this.cache.set(cacheKey, token);
    return token;
  }

  /** True only for a placeholder this vault can authenticate. Forged token shapes are not
   * protected and are therefore redacted like any other text. */
  isKnown(token: string): boolean {
    if (this.closed || !TOKEN_SHAPE.test(token)) return false;
    try {
      const record = this.pending.get(token) ?? this.readMapping(token);
      if (!record) return false;
      const expected = `[${TOKEN_PREFIX}${record.name}_${createHmac("sha256", this.key).update(`${record.name}\0${record.value}`).digest("hex").slice(0, 32)}]`;
      return expected === token;
    } catch { return false; }
  }

  /** One append per process: per-record file publication cost 5.6 ms on NTFS and exhausted
   * the host hook budget at a few hundred unique values. */
  flush(): void {
    this.assertOpen();
    if (!this.pending.size) return;
    const lines = [...this.pending].map(([token, record]) => this.envelope(token, record));
    const fd = openSync(this.log, constants.O_WRONLY | constants.O_CREAT | constants.O_APPEND | constants.O_NOFOLLOW, 0o600);
    try { writeSync(fd, lines.join("\n") + "\n"); fsyncSync(fd); }
    finally { closeSync(fd); }
    this.pending.clear();
  }
  close(): void {
    if (!this.closed) {
      this.database?.close();
      this.pending.clear();
      this.cache.clear();
      this.allowed.clear();
      this.key.fill(0);
      this.closed = true;
    }
  }

  private assertOpen(): void {
    if (this.closed) throw new Error("Vault is closed");
  }

  /** Session-end cleanup removes the mapping and key together. */
  static removeSession(root: string, session: string, host?: VaultHost): void {
    if (!session) throw new Error("Missing session identity");
    if (!existsSync(root)) return;
    if (!isPrivateDirectory(lstatSync(root))) throw new Error("Unsafe vault directory");
    if (host !== undefined) {
      if (!isValidVaultHost(host)) throw new Error("Invalid vault Host");
      root = join(root, host);
      if (!existsSync(root)) return;
      if (!isPrivateDirectory(lstatSync(root))) throw new Error("Unsafe vault directory");
    }
    const directory = join(root, createHash("sha256").update(session).digest("hex"));
    if (!existsSync(directory)) return;
    if (!isPrivateDirectory(lstatSync(directory))) throw new Error("Unsafe vault directory");
    // The allowlist lives in the session directory, so removing the session revokes every
    // approval with it.
    rmSync(directory, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
  }

  restore(text: string): string {
    this.assertOpen();
    const restored = text.replace(TOKEN, token => {
      const record = this.pending.get(token) ?? this.readMapping(token);
      if (!record) throw new Error("Unknown mapping");
      const expected = `[${TOKEN_PREFIX}${record.name}_${createHmac("sha256", this.key).update(`${record.name}\0${record.value}`).digest("hex").slice(0, 32)}]`;
      if (expected !== token) throw new Error("Invalid mapping");
      return record.value;
    });
    // Reject truncated/edited placeholders instead of silently writing them into a source file.
    if (restored.includes(`[${TOKEN_PREFIX}`)) throw new Error("Unknown placeholder");
    return restored;
  }
}
