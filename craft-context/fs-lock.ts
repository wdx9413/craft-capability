/**
 * Cross-process directory lock + crash-safe atomic file helpers shared by
 * `craft-context` store and host-memory sync.
 */
import fs from "node:fs";
import { randomUUID } from 'node:crypto';
import path from "node:path";

export const DEFAULT_LOCK_STALE_MS = 10 * 60 * 1000;

/** Check whether a process id is currently running (works on Windows and POSIX). */
export function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    return code === "EPERM";
  }
}

/**
 * A lock directory is stale when its recorded owner process is gone OR its owner
 * timestamp / directory mtime is older than `staleMs` (default 10 minutes).
 */
export function isLockStale(lockDir: string, staleMs = DEFAULT_LOCK_STALE_MS, nowMs = Date.now()): boolean {
  try {
    const ownerFile = path.join(lockDir, "owner.json");
    if (fs.existsSync(ownerFile)) {
      try {
        const owner = JSON.parse(fs.readFileSync(ownerFile, "utf8")) as { pid?: unknown; at?: unknown };
        if (typeof owner.pid === "number" && Number.isInteger(owner.pid) && !isProcessAlive(owner.pid)) return true;
        if (typeof owner.at === "string") {
          const atMs = Date.parse(owner.at);
          if (Number.isFinite(atMs) && nowMs - atMs > staleMs) return true;
        }
      } catch {
        // Malformed owner metadata: fall through to directory mtime.
      }
    }
    const stat = fs.statSync(lockDir);
    return nowMs - stat.mtimeMs > staleMs;
  } catch {
    return false;
  }
}

export interface AcquireLockOptions {
  retries?: number;
  waitMs?: number;
  staleMs?: number;
  owner?: Record<string, unknown>;
}

/**
 * Acquire a directory lock (`mkdir` atomic). Writes `owner.json` (`{pid, at}`),
 * reclaims stale locks (dead pid or older than 10 minutes) and retries up to
 * `retries` × `waitMs` (default 80 × 10ms).
 */
export function acquireLockDir(lockDir: string, options: AcquireLockOptions = {}): { dir: string; token: string } {
  const retries = options.retries ?? 80;
  const waitMs = options.waitMs ?? 10;
  fs.mkdirSync(path.dirname(lockDir), { recursive: true, mode: 0o700 });
  let staleReclaims = 0;
  for (let n = 0; ; n += 1) {
    try {
      fs.mkdirSync(lockDir, { mode: 0o700 });
      const token = randomUUID();
      try {
        fs.writeFileSync(
          path.join(lockDir, "owner.json"),
          JSON.stringify({ ...options.owner, pid: process.pid, at: new Date().toISOString(), token }),
          { mode: 0o600, flag: 'wx' },
        );
      } catch (error) {
        try { fs.rmdirSync(lockDir); } catch { /* Preserve another owner's files. */ }
        throw error;
      }
      return { dir: lockDir, token };
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
      if (isLockStale(lockDir, options.staleMs) && staleReclaims < 5) {
        staleReclaims += 1;
        try { fs.rmSync(lockDir, { recursive: true, force: true }); } catch { /* ignore */ }
        continue;
      }
      if (n >= retries) throw err;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, waitMs);
    }
  }
}

export function releaseLockDir(lock: ReturnType<typeof acquireLockDir>): void {
  const file = path.join(lock.dir, 'owner.json');
  try {
    if (JSON.parse(fs.readFileSync(file, 'utf8')).token !== lock.token) return;
    fs.unlinkSync(file);
    fs.rmdirSync(lock.dir);
  } catch {
    // Missing or unreadable ownership must never authorize deleting a replacement lock.
  }
}

/** Best-effort directory fsync (not supported on Windows). */
export function fsyncDirBestEffort(dir: string): void {
  try {
    const fd = fs.openSync(dir, "r");
    try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
  } catch {
    // Ignore unsupported platforms.
  }
}

/**
 * Atomic write: write temp file (0600) -> fsync file descriptor -> close -> rename
 * -> best-effort fsync of the parent directory.
 */
export function atomicWriteWithFsync(filePath: string, content: string, options: { mode?: number } = {}): void {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tmpPath = path.join(
    dir,
    `.${path.basename(filePath)}.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2, 8)}.tmp`,
  );
  const fd = fs.openSync(tmpPath, 'wx', options.mode ?? 0o600);
  try {
    try {
      fs.writeFileSync(fd, content, 'utf8');
      fs.fsyncSync(fd);
    } finally { fs.closeSync(fd); }
    fs.renameSync(tmpPath, filePath);
    fsyncDirBestEffort(dir);
  } catch (error) {
    fs.rmSync(tmpPath, { force: true });
    throw error;
  }
}
