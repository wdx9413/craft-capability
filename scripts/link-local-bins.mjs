#!/usr/bin/env node
/**
 * Create version-free executable wrappers in `~/.local/bin/` for core Craft CLIs
 * so agents and developers can run `craft-verify`, `craft-cb`, `craft-ctx`, etc.
 * directly from PATH without hunting versioned plugin cache paths.
 *
 * Usage:
 *   node scripts/link-local-bins.mjs [--source-dir DIR] [--bin-dir DIR] [--dry-run] [--json]
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_SOURCE_DIR = path.resolve(HERE, "..", "dist", "plugins");
const DEFAULT_BIN_DIR = path.join(os.homedir(), ".local", "bin");

export const CORE_BINS = [
  { name: "craft-verify", plugin: "craft-super-code", file: "bin/craft-verify.mjs" },
  { name: "craft-coverage", plugin: "craft-super-code", file: "bin/craft-coverage.mjs" },
  { name: "craft-worktree", plugin: "craft-super-code", file: "bin/craft-worktree.mjs" },
  { name: "craft-security", plugin: "craft-super-code", file: "bin/craft-security.mjs" },
  { name: "craft-review", plugin: "craft-super-code", file: "bin/craft-review.mjs" },
  { name: "craft-handoff", plugin: "craft-super-code", file: "bin/craft-handoff.mjs" },
  { name: "craft-ddl-check", plugin: "craft-super-code", file: "bin/craft-ddl-check.mjs" },
  { name: "craft-cb", plugin: "craft-codebase", file: "bin/craft-cb.mjs" },
  { name: "craft-ctx", plugin: "craft-context", file: "bin/craft-ctx.mjs" },
  { name: "craft-slim", plugin: "craft-slim", file: "bin/craft-slim.mjs" },
  { name: "craft-datasec", plugin: "craft-datasec", file: "bin/hook.mjs" },
  { name: "craft-usage", plugin: "craft-usage", file: "bin/craft-usage.mjs" },
];

export function linkLocalBins(options = {}) {
  const sourceDir = path.resolve(options.sourceDir || DEFAULT_SOURCE_DIR);
  const binDir = path.resolve(options.binDir || DEFAULT_BIN_DIR);
  const dryRun = options.dryRun === true;
  if (!dryRun) fs.mkdirSync(binDir, { recursive: true });

  const linked = [];
  const missing = [];
  for (const spec of CORE_BINS) {
    const target = path.join(sourceDir, spec.plugin, spec.file);
    if (!fs.existsSync(target)) {
      missing.push({ name: spec.name, expected: target });
      continue;
    }
    const wrapperPath = path.join(binDir, spec.name);
    const body = `#!/usr/bin/env bash\nexec node "${target}" "$@"\n`;
    if (!dryRun) {
      fs.writeFileSync(wrapperPath, body, { encoding: "utf8", mode: 0o755 });
      if (process.platform !== "win32") fs.chmodSync(wrapperPath, 0o755);
    }
    linked.push({ name: spec.name, wrapperPath, target });
  }
  return { sourceDir, binDir, dryRun, linked, missing };
}

const invokedDirectly = Boolean(process.argv[1])
  && fs.existsSync(process.argv[1])
  && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url);

if (invokedDirectly) {
  const argv = process.argv.slice(2);
  let sourceDir = DEFAULT_SOURCE_DIR;
  let binDir = DEFAULT_BIN_DIR;
  let dryRun = false;
  let json = false;
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === "--source-dir") sourceDir = argv[++i] || sourceDir;
    else if (argv[i] === "--bin-dir") binDir = argv[++i] || binDir;
    else if (argv[i] === "--dry-run") dryRun = true;
    else if (argv[i] === "--json") json = true;
  }
  const res = linkLocalBins({ sourceDir, binDir, dryRun });
  process.stdout.write(json
    ? `${JSON.stringify(res, null, 2)}\n`
    : `LINKED ${res.linked.length} bins -> ${res.binDir}${res.missing.length ? ` (missing=${res.missing.length})` : ""}${dryRun ? " [dry-run]" : ""}\n`);
}
