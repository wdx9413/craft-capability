#!/usr/bin/env node
/**
 * Safe cleaner for obsolete repo-local `.craft_data/` and generated `.craft/{cache,tmp}`
 * folders (plus empty legacy dirs inside `~/.craft_data/`).
 *
 * SAFETY GUARANTEES:
 *   - Defaults to `--dry-run` (must pass `--apply` to delete anything).
 *   - NEVER deletes user-authored config inside `.craft/` (`config.yaml`, `config.local.yaml`,
 *     `security-rules*.md`, `datasec-rules*.md`, `ddl-rules*.yaml`, `overlays/`, `context/`).
 *   - NEVER deletes `~/.craft_data/` itself or `~/.craft-context/`.
 *
 * Usage:
 *   node scripts/clean-legacy-craft-dirs.mjs --roots /dir1,/dir2 [--clean-home] [--apply] [--json]
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const SKIP_WALK = new Set([".git", "node_modules", "target", "dist", "build", ".venv", "venv", "__pycache__"]);
const SAFE_CRAFT_SUBS = new Set(["cache", "tmp", ".DS_Store", "profile.json"]);
const HOME_EMPTY_LEGACY_DIRS = ["logs", "index", "config", "cache", "backups", "artifacts"];

function dirSizeBytes(target) {
  let total = 0;
  const walk = (p) => {
    let st;
    try { st = fs.lstatSync(p); } catch { return; }
    if (st.isSymbolicLink()) return;
    if (st.isFile()) { total += st.size; return; }
    if (st.isDirectory()) {
      let entries;
      try { entries = fs.readdirSync(p); } catch { return; }
      for (const name of entries) walk(path.join(p, name));
    }
  };
  walk(target);
  return total;
}

export function planLegacyCleanup(options = {}) {
  const homeDir = path.resolve(options.homeDir || os.homedir());
  const homeCraftData = path.join(homeDir, ".craft_data");
  const roots = (options.roots || []).map((r) => path.resolve(r)).filter((r) => fs.existsSync(r));
  const maxDepth = options.maxDepth ?? 5;
  const targets = [];
  const preservedConfigs = [];

  const scan = (dir, depth) => {
    if (depth > maxDepth) return;
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const entry of entries) {
      if (!entry.isDirectory() || entry.isSymbolicLink()) continue;
      const full = path.join(dir, entry.name);
      if (entry.name === ".craft_data") {
        if (path.resolve(full) === path.resolve(homeCraftData)) continue;
        targets.push({ kind: "legacy_repo_craft_data", path: full, bytes: dirSizeBytes(full) });
        continue;
      }
      if (entry.name === ".craft") {
        let kids = [];
        try { kids = fs.readdirSync(full); } catch { continue; }
        const removable = kids.filter((k) => SAFE_CRAFT_SUBS.has(k));
        const kept = kids.filter((k) => !SAFE_CRAFT_SUBS.has(k));
        if (kept.length === 0) {
          targets.push({ kind: "generated_craft_dir", path: full, bytes: dirSizeBytes(full) });
        } else {
          for (const k of removable) {
            const sub = path.join(full, k);
            targets.push({ kind: "generated_craft_sub", path: sub, bytes: dirSizeBytes(sub) });
          }
          preservedConfigs.push({ dir: full, kept });
        }
        continue;
      }
      if (SKIP_WALK.has(entry.name)) continue;
      scan(full, depth + 1);
    }
  };

  for (const r of roots) scan(r, 0);

  if (options.cleanHome && fs.existsSync(homeCraftData)) {
    for (const sub of HOME_EMPTY_LEGACY_DIRS) {
      const full = path.join(homeCraftData, sub);
      if (!fs.existsSync(full)) continue;
      try {
        if (fs.readdirSync(full).length === 0) {
          targets.push({ kind: "home_empty_legacy_dir", path: full, bytes: 0 });
        }
      } catch { /* ignore */ }
    }
    const oldProjectsDir = path.join(homeCraftData, "projects");
    if (fs.existsSync(oldProjectsDir)) {
      for (const e of fs.readdirSync(oldProjectsDir, { withFileTypes: true })) {
        // Only obsolete v0.27.0 double-dash 64-hex dirs (`name--<64hex>`)
        if (e.isDirectory() && /--[a-f0-9]{64}$/u.test(e.name)) {
          const full = path.join(oldProjectsDir, e.name);
          targets.push({ kind: "home_legacy_v027_project", path: full, bytes: dirSizeBytes(full) });
        }
      }
    }
  }

  const totalBytes = targets.reduce((sum, t) => sum + t.bytes, 0);
  return { targets, preservedConfigs, totalBytes };
}

export function runLegacyCleanup(options = {}) {
  const plan = planLegacyCleanup(options);
  const apply = options.apply === true;
  let removedCount = 0;
  let failed = [];
  if (apply) {
    for (const item of plan.targets) {
      try {
        fs.rmSync(item.path, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
        removedCount += 1;
      } catch (err) {
        failed.push({ path: item.path, error: err.message });
      }
    }
  }
  return { ...plan, apply, removedCount, failed };
}

const invokedDirectly = Boolean(process.argv[1])
  && fs.existsSync(process.argv[1])
  && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url);

if (invokedDirectly) {
  const argv = process.argv.slice(2);
  let roots = [];
  let apply = false;
  let cleanHome = false;
  let json = false;
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === "--roots") roots = String(argv[++i] || "").split(",").map((s) => s.trim()).filter(Boolean);
    else if (argv[i] === "--apply") apply = true;
    else if (argv[i] === "--clean-home") cleanHome = true;
    else if (argv[i] === "--json") json = true;
  }
  const res = runLegacyCleanup({ roots, apply, cleanHome });
  if (json) {
    process.stdout.write(`${JSON.stringify(res, null, 2)}\n`);
  } else {
    const mb = (res.totalBytes / (1024 * 1024)).toFixed(1);
    process.stdout.write(`${apply ? "CLEANED" : "DRY_RUN"} | targets=${res.targets.length} (${mb} MB) | preserved_configs=${res.preservedConfigs.length}${apply ? ` | removed=${res.removedCount} failed=${res.failed.length}` : ""}\n`);
    for (const t of res.targets) process.stdout.write(`  [${t.kind}] ${(t.bytes / (1024 * 1024)).toFixed(2)}MB ${t.path}\n`);
    for (const p of res.preservedConfigs) process.stdout.write(`  [PRESERVED] ${p.dir} (kept: ${p.kept.join(", ")})\n`);
  }
}
