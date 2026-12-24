/**
 * Zero-litter runtime path resolution for `craft-super-code`.
 *
 * Routes runtime receipts, logs, circuit-breaker state, and task directories to
 * `~/.craft_data/projects/<slug>/worktrees/<wtHash>/tmp/` (or `runtime/ephemeral/<hash>/tmp/`),
 * never creating `.craft/` inside repositories or worktrees.
 */
import fs from "node:fs";
import path from "node:path";
import { resolveProjectAnchor } from "../../../shared/project-anchor.mjs";

export function resolveRuntimeTmpDir(root = process.cwd(), options = {}) {
  const abs = path.resolve(root || process.cwd());
  if (process.env.CRAFT_LEGACY_REPO_TMP === "1") return path.join(abs, ".craft", "tmp");
  return resolveProjectAnchor(abs, options).worktreeTmpDir;
}

/** Read-only fallback lookup: prefers `~/.craft_data/.../tmp/<parts>`, falls back to legacy `<root>/.craft/tmp/<parts>`. */
export function findRuntimeFile(root, ...parts) {
  const primary = path.join(resolveRuntimeTmpDir(root), ...parts);
  if (fs.existsSync(primary)) return primary;
  const legacy = path.join(path.resolve(root || process.cwd()), ".craft", "tmp", ...parts);
  return fs.existsSync(legacy) ? legacy : primary;
}
