/**
 * Zero-litter runtime path resolution for `craft-super-code`.
 *
 * Routes runtime receipts, logs, loop/autopilot/rework state, handoff files,
 * and task directories to `~/.craft_data/projects/<slug>/worktrees/<wtHash>/tmp/`
 * (or `runtime/ephemeral/<hash>/tmp/`), never creating `.craft/`, `.tmp/craft/`
 * or `.super-code/<state>` inside repositories or worktrees.
 */
import fs from "node:fs";
import path from "node:path";
import { resolveProjectAnchor } from "../../../shared/project-anchor.mjs";

export function resolveRuntimeTmpDir(root = process.cwd(), options = {}) {
  const abs = path.resolve(root || process.cwd());
  const { dataRoot, worktreeTmpDir } = resolveProjectAnchor(abs, options);
  let dir = dataRoot;
  for (const part of path.relative(dataRoot, worktreeTmpDir).split(path.sep)) {
    dir = path.join(dir, part);
    if (fs.lstatSync(dir, { throwIfNoEntry: false })?.isSymbolicLink()) throw new Error('Unsafe runtime directory');
  }
  return worktreeTmpDir;
}

/** Read-only fallback lookup: prefers `~/.craft_data/.../tmp/<parts>`, falls back to legacy `<root>/.craft/tmp/<parts>`. */
export function findRuntimeFile(root, ...parts) {
  const primary = path.join(resolveRuntimeTmpDir(root, {deferCreate:true}), ...parts);
  if (fs.existsSync(primary)) return primary;
  const legacy = path.join(path.resolve(root || process.cwd()), ".craft", "tmp", ...parts);
  return fs.existsSync(legacy) ? legacy : primary;
}

/** Canonical runtime state path: `<worktreeTmp>/<parts...>` (zero-litter). */
export function resolveRuntimeStatePath(root, ...parts) {
  return path.join(resolveRuntimeTmpDir(root), ...parts);
}

/** Read-only legacy fallback for old repo-local `.super-code` / `.tmp/craft` state files. */
export function legacyRepoStatePath(root, ...parts) {
  return path.join(path.resolve(root || process.cwd()), ...parts);
}

/**
 * Locate an existing state file: primary runtime path first, then legacy repo path (read-only).
 * Returns the primary path when neither exists (so callers can report the canonical location).
 */
export function findRuntimeStateFile(root, runtimeParts, legacyParts = runtimeParts) {
  const primary = resolveRuntimeStatePath(root, ...runtimeParts);
  if (fs.existsSync(primary)) return primary;
  const legacy = legacyRepoStatePath(root, ...legacyParts);
  return fs.existsSync(legacy) ? legacy : primary;
}
