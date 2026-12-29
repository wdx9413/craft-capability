/**
 * Single source of truth for Craft's zero-litter `~/.craft_data/` storage layout,
 * canonical ProjectAnchor resolution (`repository` | `workspace` | `ephemeral`),
 * worktree-isolated runtime slots, and machine-local `env.json` profiles.
 */
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const BLACKLIST_SEGMENTS = new Set([
  ".scratch",
  "backups",
  "node_modules",
  "target",
  "dist",
]);
const BLACKLIST_SEGMENT_RE = /(?:^worktree-backup|^backup-)/iu;
const CONTAINER_NAMES = new Set([
  "project",
  "projects",
  "work",
  "works",
  "workspace",
  "workspaces",
  "code",
  "repos",
  "git",
  "src",
]);
const WORKSPACE_MARKERS = [
  "AGENTS.md",
  "CLAUDE.md",
  "pnpm-workspace.yaml",
  "settings.gradle",
  "settings.gradle.kts",
  ".worktrees",
  "craft-workspace.json",
];
const EPHEMERAL_TTL_MS = 7 * 24 * 60 * 60 * 1000;

function safeRealpath(p) {
  const abs = path.resolve(p || process.cwd());
  try {
    // Git for Windows reports long names, whereas os.tmpdir() may contain 8.3 aliases.
    return fs.realpathSync.native(abs);
  } catch {
    return abs;
  }
}

function sha(text, len = 8) {
  return createHash("sha256").update(String(text)).digest("hex").slice(0, len);
}

function slugName(raw) {
  const clean = String(raw || "project")
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/gu, "-")
    .replace(/^-+|-+$/gu, "");
  return (clean || "project").slice(0, 40);
}

function isWritableDir(dir) {
  try {
    fs.mkdirSync(dir, { recursive: true });
    fs.accessSync(dir, fs.constants.W_OK);
    return true;
  } catch {
    return false;
  }
}

/** Resolve writable root for `~/.craft_data` (respects `CRAFT_DATA_DIR`, falls back to `os.tmpdir()/craft-data`). */
export function resolveCraftDataRoot(options = {}) {
  const preferred = options.dataDir
    || process.env.CRAFT_DATA_DIR
    || path.join(options.homeDir || os.homedir(), ".craft_data");
  // Looking for active task state on a fresh host should not create an empty data root.
  if (options.deferCreate) {
    try {
      if (!fs.lstatSync(preferred, { throwIfNoEntry: false })) {
        const parent = path.dirname(preferred);
        fs.accessSync(parent, fs.constants.W_OK | fs.constants.X_OK);
        return path.join(fs.realpathSync(parent), path.basename(preferred));
      }
    } catch { /* preserve existing fallback selection */ }
  }
  if (isWritableDir(preferred)) return fs.realpathSync(preferred);
  const fallback = path.join(os.tmpdir(), "craft-data");
  try { fs.mkdirSync(fallback, { recursive: true }); } catch { /* best-effort */ }
  return fallback;
}

function isBlacklistedPath(realPath, homeDir = os.homedir()) {
  const norm = realPath.replace(/\\/gu, "/");
  const homeReal = safeRealpath(homeDir).replace(/\\/gu, "/");
  const tmpReal = safeRealpath(os.tmpdir()).replace(/\\/gu, "/");
  if (norm === "/" || norm === homeReal) return true;
  if (norm === tmpReal || norm.startsWith(`${tmpReal}/`)) return true;
  if (norm === "/tmp" || norm.startsWith("/tmp/") || norm === "/private/tmp" || norm.startsWith("/private/tmp/")) return true;
  if (norm.startsWith("/var/folders/") || norm.startsWith("/private/var/folders/")) return true;
  if (norm === `${homeReal}/Downloads` || norm.startsWith(`${homeReal}/Downloads/`)) return true;
  if (norm === `${homeReal}/Desktop` || norm.startsWith(`${homeReal}/Desktop/`)) return true;
  const parts = norm.split("/").filter(Boolean);
  for (const part of parts) {
    if (BLACKLIST_SEGMENTS.has(part) || BLACKLIST_SEGMENT_RE.test(part)) return true;
  }
  return false;
}

function gitRevParse(cwd) {
  const res = spawnSync("git", ["-C", cwd, "rev-parse", "--git-common-dir", "--show-toplevel"], {
    encoding: "utf8",
    timeout: 3_000,
    windowsHide: true,
  });
  if (res.error || res.status !== 0) return null;
  const lines = String(res.stdout || "").split(/\r?\n/u).map((l) => l.trim()).filter(Boolean);
  if (lines.length < 2) return null;
  const commonRaw = lines[0];
  const topRaw = lines[1];
  const commonDir = safeRealpath(path.isAbsolute(commonRaw) ? commonRaw : path.resolve(cwd, commonRaw));
  const toplevel = safeRealpath(topRaw);
  const primaryRoot = path.basename(commonDir) === ".git" ? path.dirname(commonDir) : toplevel;
  return { commonDir, toplevel, primaryRoot };
}

function isLegalWorkspaceDir(dir, homeDir = os.homedir()) {
  const real = safeRealpath(dir);
  if (isBlacklistedPath(real, homeDir)) return false;
  const base = path.basename(real).toLowerCase();
  if (CONTAINER_NAMES.has(base)) return false;
  if (!fs.existsSync(real)) return false;
  if (WORKSPACE_MARKERS.some((m) => fs.existsSync(path.join(real, m)))) return true;
  let gitChildren = 0;
  try {
    for (const entry of fs.readdirSync(real, { withFileTypes: true })) {
      if (!entry.isDirectory() || entry.name.startsWith(".")) continue;
      if (fs.existsSync(path.join(real, entry.name, ".git"))) {
        gitChildren += 1;
        if (gitChildren >= 2) return true;
      }
    }
  } catch { /* ignore */ }
  return false;
}

function liftFromWorktreesFolder(realPath) {
  const parts = realPath.split(path.sep);
  const idx = parts.lastIndexOf(".worktrees");
  if (idx > 0) return parts.slice(0, idx).join(path.sep) || path.sep;
  return realPath;
}

/** Resolve canonical ProjectAnchor for any directory, worktree, or subfolder. */
export function resolveProjectAnchor(cwd = process.cwd(), options = {}) {
  const homeDir = options.homeDir || os.homedir();
  const dataRoot = resolveCraftDataRoot(options);
  const realCwd = safeRealpath(cwd);
  const slimDir = path.join(dataRoot, "runtime", "slim");
  const ephemeralRoot = path.join(dataRoot, "runtime", "ephemeral");

  const makeEphemeral = () => {
    const hash = sha(realCwd, 12);
    const dir = path.join(ephemeralRoot, hash);
    return {
      kind: "ephemeral",
      slug: `ephemeral-${hash}`,
      name: path.basename(realCwd) || "ephemeral",
      anchorPath: realCwd,
      primaryRoot: realCwd,
      worktreeRoot: realCwd,
      wtHash: hash,
      parentWorkspaceSlug: null,
      dataRoot,
      projectDir: dir,
      knowledgeDir: path.join(dataRoot, "global", "knowledge"),
      envFile: path.join(dir, "env.json"),
      projectMetaFile: path.join(dir, "project.json"),
      worktreeDir: dir,
      worktreeTmpDir: path.join(dir, "tmp"),
      codeIndexDb: path.join(dir, "code-index.sqlite"),
      slimDir,
      ephemeralDir: ephemeralRoot,
    };
  };

  if (isBlacklistedPath(realCwd, homeDir)) return makeEphemeral();

  const gitInfo = gitRevParse(realCwd);
  if (gitInfo) {
    if (isBlacklistedPath(gitInfo.primaryRoot, homeDir)) return makeEphemeral();
    const name = path.basename(gitInfo.primaryRoot);
    const slug = `${slugName(name)}-${sha(gitInfo.commonDir, 8)}`;
    const wtHash = sha(gitInfo.toplevel, 12);
    const parentDir = path.dirname(gitInfo.primaryRoot);
    const parentWorkspaceSlug = isLegalWorkspaceDir(parentDir, homeDir)
      ? `${slugName(path.basename(parentDir))}-${sha(safeRealpath(parentDir), 8)}`
      : null;
    const projectDir = path.join(dataRoot, "projects", slug);
    const worktreeDir = path.join(projectDir, "worktrees", wtHash);
    return {
      kind: "repository",
      slug,
      name,
      anchorPath: gitInfo.commonDir,
      primaryRoot: gitInfo.primaryRoot,
      worktreeRoot: gitInfo.toplevel,
      wtHash,
      parentWorkspaceSlug,
      dataRoot,
      projectDir,
      knowledgeDir: path.join(projectDir, "knowledge"),
      envFile: path.join(projectDir, "env.json"),
      projectMetaFile: path.join(projectDir, "project.json"),
      worktreeDir,
      worktreeTmpDir: path.join(worktreeDir, "tmp"),
      codeIndexDb: path.join(worktreeDir, "code-index.sqlite"),
      slimDir,
      ephemeralDir: ephemeralRoot,
    };
  }

  const candidateWs = liftFromWorktreesFolder(realCwd);
  if (isLegalWorkspaceDir(candidateWs, homeDir)) {
    const wsReal = safeRealpath(candidateWs);
    const name = path.basename(wsReal);
    const slug = `${slugName(name)}-${sha(wsReal, 8)}`;
    const wtHash = sha(wsReal, 12);
    const projectDir = path.join(dataRoot, "projects", slug);
    const worktreeDir = path.join(projectDir, "worktrees", wtHash);
    return {
      kind: "workspace",
      slug,
      name,
      anchorPath: wsReal,
      primaryRoot: wsReal,
      worktreeRoot: wsReal,
      wtHash,
      parentWorkspaceSlug: null,
      dataRoot,
      projectDir,
      knowledgeDir: path.join(projectDir, "knowledge"),
      envFile: path.join(projectDir, "env.json"),
      projectMetaFile: path.join(projectDir, "project.json"),
      worktreeDir,
      worktreeTmpDir: path.join(worktreeDir, "tmp"),
      codeIndexDb: path.join(worktreeDir, "code-index.sqlite"),
      slimDir,
      ephemeralDir: ephemeralRoot,
    };
  }

  return makeEphemeral();
}

function writeJsonAtomic(filePath, data) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
  fs.renameSync(tmp, filePath);
}

/** Persist `project.json` for formal `repository`/`workspace` anchors (no-op for `ephemeral`). */
export function ensureProjectMeta(anchor) {
  if (!anchor || anchor.kind === "ephemeral") return null;
  const meta = {
    schema: "craft.project.v1",
    kind: anchor.kind,
    slug: anchor.slug,
    name: anchor.name,
    anchorPath: anchor.anchorPath,
    primaryRoot: anchor.primaryRoot,
    parentWorkspaceSlug: anchor.parentWorkspaceSlug,
    updatedAt: new Date().toISOString(),
  };
  writeJsonAtomic(anchor.projectMetaFile, meta);
  return meta;
}

export function readEnvProfile(cwd = process.cwd(), options = {}) {
  const anchor = options.anchor || resolveProjectAnchor(cwd, options);
  if (!fs.existsSync(anchor.envFile)) return { anchor, env: null };
  try {
    const parsed = JSON.parse(fs.readFileSync(anchor.envFile, "utf8"));
    return { anchor, env: parsed && typeof parsed === "object" ? parsed : null };
  } catch {
    return { anchor, env: null };
  }
}

export function writeEnvProfile(cwd = process.cwd(), patch = {}, options = {}) {
  const anchor = options.anchor || resolveProjectAnchor(cwd, options);
  const existing = readEnvProfile(cwd, { ...options, anchor }).env || {};
  const next = {
    schema: "craft.env.v1",
    ...existing,
    ...patch,
    ...(existing.java || patch.java ? { java: { ...(existing.java || {}), ...(patch.java || {}) } } : {}),
    ...(existing.maven || patch.maven ? { maven: { ...(existing.maven || {}), ...(patch.maven || {}) } } : {}),
    updatedAt: new Date().toISOString(),
  };
  ensureProjectMeta(anchor);
  writeJsonAtomic(anchor.envFile, next);
  return { anchor, env: next };
}

export function resetEnvProfile(cwd = process.cwd(), options = {}) {
  const anchor = options.anchor || resolveProjectAnchor(cwd, options);
  if (fs.existsSync(anchor.envFile)) fs.rmSync(anchor.envFile, { force: true });
  return { anchor, removed: true };
}

/** Remove the worktree-scoped slot under `~/.craft_data/projects/<slug>/worktrees/<wtHash>`. */
export function cleanupWorktreeSlot(repoRoot, worktreePath, options = {}) {
  const anchor = resolveProjectAnchor(repoRoot, options);
  if (anchor.kind !== "repository") return false;
  const wtHash = sha(safeRealpath(worktreePath), 12);
  const slot = path.join(anchor.projectDir, "worktrees", wtHash);
  if (!fs.existsSync(slot)) return false;
  fs.rmSync(slot, { recursive: true, force: true, maxRetries: 5 });
  return true;
}

/** Best-effort TTL garbage collection for `runtime/ephemeral` and `runtime/slim`. */
export function pruneExpiredRuntime(dataRoot, ttlMs = EPHEMERAL_TTL_MS, nowMs = Date.now()) {
  let removed = 0;
  for (const sub of ["ephemeral", "slim"]) {
    const dir = path.join(dataRoot, "runtime", sub);
    if (!fs.existsSync(dir)) continue;
    try {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        const st = fs.statSync(full);
        if (nowMs - st.mtimeMs > ttlMs) {
          fs.rmSync(full, { recursive: true, force: true, maxRetries: 3 });
          removed += 1;
        }
      }
    } catch { /* ignore */ }
  }
  return removed;
}
