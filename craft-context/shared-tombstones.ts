/**
 * Shared, bodyless tombstone store for cross-host memory revocation.
 *
 * Lives at `<CRAFT_DATA_DIR>/global/tombstones.json` (or `<globalDir>/tombstones.json`
 * when a custom global directory is injected). It stores ONLY normalized content and
 * summary SHA-256 hashes (never bodies), and is consumed by:
 *   - `CraftContextStore.forget()` (writer + host-sync pruner)
 *   - `host-memory-sync.ts` (`syncHostMemories` skips tombstoned sources; `searchHostKnowledge`
 *     filters tombstoned host items)
 */
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { acquireLockDir, atomicWriteWithFsync, releaseLockDir } from './fs-lock.ts';
import { resolveCraftDataRoot } from "../shared/project-anchor.mjs";

export interface SharedTombstone {
  readonly id?: string;
  readonly summaryHash: string;
  readonly contentHash?: string;
  readonly forgottenAt: string;
  readonly scopeTier?: string;
  readonly hostOnly?: boolean;
}

export interface TombstoneStoreOptions {
  dataDir?: string;
  homeDir?: string;
  globalDir?: string;
}

/** Normalize text the same way for store tombstones and host-sync content hashes. */
export function normalizeTombstoneText(text: string): string {
  return String(text ?? "").trim().toLowerCase().replace(/\s+/gu, " ");
}

/** SHA-256 of normalized text (bodyless fingerprint). */
export function hashTombstoneText(text: string): string {
  return createHash("sha256").update(normalizeTombstoneText(text)).digest("hex");
}

/** Resolve `<CRAFT_DATA_DIR>/global/tombstones.json` or `<globalDir>/tombstones.json`. */
export function sharedTombstonesPath(options: TombstoneStoreOptions = {}): string {
  if (options.globalDir) return path.join(options.globalDir, "tombstones.json");
  return path.join(resolveCraftDataRoot({ dataDir: options.dataDir, homeDir: options.homeDir }), "global", "tombstones.json");
}

export function readSharedTombstones(options: TombstoneStoreOptions = {}): SharedTombstone[] {
  const file = sharedTombstonesPath(options);
  if (!fs.existsSync(file)) return [];
  try {
    if (!fs.lstatSync(file).isFile()) return [];
    const parsed = JSON.parse(fs.readFileSync(file, "utf8")) as unknown;
    const list: unknown[] = Array.isArray(parsed)
      ? parsed
      : (parsed && typeof parsed === "object" && Array.isArray((parsed as { tombstones?: unknown }).tombstones)
        ? (parsed as { tombstones: unknown[] }).tombstones
        : []);
    return list.filter((item): item is SharedTombstone => {
      if (!item || typeof item !== "object") return false;
      const row = item as Partial<SharedTombstone>;
      return typeof row.summaryHash === "string" && row.summaryHash.length > 0;
    });
  } catch {
    return [];
  }
}

export function addSharedTombstones(added: readonly SharedTombstone[], options: TombstoneStoreOptions = {}): SharedTombstone[] {
  const file = sharedTombstonesPath(options);
  const lock = acquireLockDir(file + '.lock');
  try {
    const existing = readSharedTombstones(options);
    const key = (t: SharedTombstone) => JSON.stringify([t.id, t.summaryHash, t.contentHash, t.hostOnly]);
    const merged = new Map(existing.map(row => [key(row), row]));
    for (const row of added) if (row.summaryHash && !merged.has(key(row))) merged.set(key(row), row);
    const result = [...merged.values()];
    if (result.length !== existing.length) atomicWriteWithFsync(file, JSON.stringify(result, null, 2) + '\n');
    return result;
  } finally { releaseLockDir(lock); }
}

/** True when `text`'s normalized hash matches a tombstoned content or summary hash. */
export function isTombstonedText(text: string, tombstones: readonly SharedTombstone[]): boolean {
  const normalized = normalizeTombstoneText(text);
  if (!normalized) return false;
  const hash = hashTombstoneText(text);
  return tombstones.some((t) => t.contentHash === hash || t.summaryHash === hash);
}

/** True when any hash in `tombstones` equals the hash of `text`. */
export function hashMatchesTombstone(hash: string, tombstones: readonly SharedTombstone[]): boolean {
  if (!hash) return false;
  return tombstones.some((t) => t.contentHash === hash || t.summaryHash === hash);
}
