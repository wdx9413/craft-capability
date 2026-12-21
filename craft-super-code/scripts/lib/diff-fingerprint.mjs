import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

export const EMPTY_TREE_SHA = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";
export const DEFAULT_MAX_FILE_BYTES = 4 * 1024 * 1024;
export const VALID_SCOPES = ["workspace", "staged", "commit", "merge-preview"];

const INTERNAL_META_RE = /^(?:\.craft|\.super-code|\.tmp\/craft|\.scratch)\//u;
const DOC_EXT_RE = /\.(?:md|mdx|txt|rst|adoc)$/iu;
const DOC_BASENAME_RE = /^(?:LICENSE|NOTICE|AUTHORS|CONTRIBUTORS|CHANGELOG|HISTORY|README)(?:\.[A-Za-z0-9_-]+)?$/iu;
const EXECUTABLE_EXT_RE = /\.(?:ts|tsx|mts|cts|js|jsx|mjs|cjs|py|java|kt|kts|go|rs|c|cc|cpp|h|hpp|cs|rb|php|swift|scala|sh|bash|zsh|vue|svelte)$/iu;
const CONFIG_CI_PATH_RE = /(?:^|\/)(?:\.github\/workflows\/|\.gitlab-ci\.yml$|Jenkinsfile$|\.circleci\/|Dockerfile(?:\..+)?$|docker-compose[^/]*\.ya?ml$|Makefile$|nginx[^/]*$|routes?\.[^/]+$|pom\.xml$|build\.gradle(?:\.kts)?$|\.(?:env)(?:\..+)?$)|\.(?:ya?ml|json|toml|ini|conf|cfg|sql|graphql|proto|xml)$/iu;

export function normalizeRelPath(filePath) {
  return String(filePath).replace(/\\/gu, "/").replace(/^\.\//u, "");
}

export function isInternalMetaPath(filePath) {
  return INTERNAL_META_RE.test(normalizeRelPath(filePath));
}

function defaultRunGit(root, args, { maxBuffer = 8 * 1024 * 1024, timeout = 5_000 } = {}) {
  const res = spawnSync("git", args, {
    cwd: root,
    encoding: "utf8",
    timeout,
    maxBuffer,
    windowsHide: true,
  });
  return {
    status: res.error ? 128 : (res.status ?? 1),
    stdout: res.stdout || "",
    stderr: res.stderr || "",
  };
}

function gitTrim(runGit, root, args) {
  const res = runGit(root, args);
  if (res.status !== 0) return null;
  const trimmed = res.stdout.trim();
  return trimmed || null;
}

/**
 * Parse `git status --porcelain=v1 -z -uall` output into structured entries.
 * In `-z` format: `XY PATH\0`, and for rename/copy (`R`/`C` in X or Y) a second
 * `ORIG_PATH\0` follows immediately.
 */
export function parsePorcelainZ(stdout) {
  const entries = [];
  const tokens = String(stdout || "").split("\0");
  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i];
    if (token.length < 4) continue;
    const xy = token.slice(0, 2);
    const filePath = normalizeRelPath(token.slice(3));
    let origPath = null;
    if (xy[0] === "R" || xy[0] === "C" || xy[1] === "R" || xy[1] === "C") {
      const next = tokens[i + 1];
      if (next !== undefined) {
        origPath = normalizeRelPath(next);
        i += 1;
      }
    }
    if (isInternalMetaPath(filePath)) continue;
    entries.push({ xy, path: filePath, origPath });
  }
  entries.sort((a, b) => a.path.localeCompare(b.path) || a.xy.localeCompare(b.xy));
  return entries;
}

/**
 * Parse `git diff --raw -z` output into structured entries.
 * Format: `:oldMode newMode oldSha newSha status\0path\0[destPath\0]`
 */
export function parseRawDiffZ(stdout) {
  const entries = [];
  const tokens = String(stdout || "").split("\0");
  for (let i = 0; i < tokens.length; i += 1) {
    const header = tokens[i];
    if (!header.startsWith(":")) continue;
    const parts = header.slice(1).split(" ");
    const status = parts[4] || "";
    const firstPath = tokens[i + 1];
    if (firstPath === undefined) break;
    i += 1;
    let filePath = normalizeRelPath(firstPath);
    let origPath = null;
    if (status.startsWith("R") || status.startsWith("C")) {
      const destPath = tokens[i + 1];
      if (destPath !== undefined) {
        origPath = filePath;
        filePath = normalizeRelPath(destPath);
        i += 1;
      }
    }
    if (isInternalMetaPath(filePath)) continue;
    entries.push({
      oldMode: parts[0],
      newMode: parts[1],
      oldSha: parts[2],
      newSha: parts[3],
      status,
      path: filePath,
      origPath,
    });
  }
  entries.sort((a, b) => a.path.localeCompare(b.path) || a.status.localeCompare(b.status));
  return entries;
}

function parseBinaryNumstatZ(stdout) {
  const binaries = [];
  const tokens = String(stdout || "").split("\0");
  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i];
    if (!token.startsWith("-\t-\t")) continue;
    let filePath = token.slice(4);
    if (!filePath) {
      // Rename in numstat -z: "-\t-\t\0old\0new\0"
      const dest = tokens[i + 2];
      if (dest) filePath = dest;
      i += 2;
    }
    const norm = normalizeRelPath(filePath);
    if (norm && !isInternalMetaPath(norm)) binaries.push(norm);
  }
  return [...new Set(binaries)].sort();
}

function parseIndexBlobsZ(stdout) {
  const map = new Map();
  for (const record of String(stdout || "").split("\0")) {
    if (!record) continue;
    const tabIdx = record.indexOf("\t");
    if (tabIdx < 0) continue;
    const meta = record.slice(0, tabIdx).split(" ");
    const filePath = normalizeRelPath(record.slice(tabIdx + 1));
    map.set(filePath, `${meta[0]}:${meta[1]}`);
  }
  return map;
}

function isBinaryBuffer(buf) {
  const limit = Math.min(buf.length, 8192);
  for (let i = 0; i < limit; i += 1) {
    if (buf[i] === 0) return true;
  }
  return false;
}

function hashWorktreeFile(absPath, maxBytes, fsOps) {
  let stat;
  try {
    stat = fsOps.lstatSync(absPath);
  } catch (err) {
    if (err && err.code === "ENOENT") {
      return { ok: true, kind: "deleted", digest: "DELETED", binary: false };
    }
    return { ok: false, reason: "unreadable" };
  }
  if (stat.isSymbolicLink()) {
    try {
      const target = fsOps.readlinkSync(absPath, "utf8");
      const digest = createHash("sha256").update(`SYMLINK\0${target}`).digest("hex");
      return { ok: true, kind: "symlink", digest, binary: false };
    } catch {
      return { ok: false, reason: "unreadable" };
    }
  }
  if (!stat.isFile()) {
    return { ok: false, reason: "unsupported_entry" };
  }
  if (stat.size > maxBytes) {
    return { ok: false, reason: "too_large" };
  }
  try {
    const buf = fsOps.readFileSync(absPath);
    const binary = isBinaryBuffer(buf);
    const digest = createHash("sha256").update(buf).digest("hex");
    return { ok: true, kind: "file", digest, binary };
  } catch {
    return { ok: false, reason: "unreadable" };
  }
}

function makeUnknownResult({ scope, baseSha = null, headSha = null, treeSha = null, branch = null, files = [], untrackedHashed = [], binaryFiles = [], unknownReasons }) {
  return {
    ok: false,
    status: "unknown",
    scope,
    baseSha,
    headSha,
    treeSha,
    branch,
    digest: null,
    clean: false,
    files,
    untrackedHashed,
    binaryFiles,
    unknownReasons,
  };
}

function computeRawScopedFingerprint({ runGit, root, scope, baseSha, targetSha, headSha, treeSha, branch, rawArgs, numstatArgs }) {
  const rawRes = runGit(root, rawArgs);
  if (rawRes.status !== 0) {
    return makeUnknownResult({ scope, baseSha, headSha, treeSha, branch, unknownReasons: [`git_diff_failed:${scope}`] });
  }
  const entries = parseRawDiffZ(rawRes.stdout);
  if (entries.length === 0) {
    return {
      ok: true,
      status: "ok",
      scope,
      baseSha,
      headSha,
      treeSha,
      branch,
      digest: null,
      clean: true,
      files: [],
      untrackedHashed: [],
      binaryFiles: [],
      unknownReasons: [],
    };
  }
  const numRes = runGit(root, numstatArgs);
  const binaryFiles = numRes.status === 0 ? parseBinaryNumstatZ(numRes.stdout) : [];
  const hasher = createHash("sha256")
    .update(`scope=${scope}\0base=${baseSha}\0target=${targetSha || ""}\0`);
  for (const e of entries) {
    hasher.update(`${e.status}\t${e.oldMode}\t${e.newMode}\t${e.oldSha}\t${e.newSha}\t${e.path}\t${e.origPath || ""}\0`);
  }
  return {
    ok: true,
    status: "ok",
    scope,
    baseSha,
    headSha,
    treeSha,
    branch,
    digest: hasher.digest("hex").slice(0, 16),
    clean: false,
    files: entries.map((e) => e.path),
    untrackedHashed: [],
    binaryFiles,
    unknownReasons: [],
  };
}

/**
 * Compute a content-aware fingerprint for workspace, staged, commit, or merge-preview scope.
 * Never hashes only untracked filenames; unreadable or oversized files produce `status: "unknown"`.
 */
export function computeTargetFingerprint(root, options = {}) {
  const scope = options.scope || "workspace";
  const maxBytes = Number.isSafeInteger(options.maxBytes) && options.maxBytes > 0
    ? options.maxBytes
    : DEFAULT_MAX_FILE_BYTES;
  const runGit = options.runGit || defaultRunGit;
  const fsOps = options.fsOps || fs;

  if (!VALID_SCOPES.includes(scope)) {
    return makeUnknownResult({ scope, unknownReasons: [`invalid_scope:${scope}`] });
  }

  const branch = gitTrim(runGit, root, ["rev-parse", "--abbrev-ref", "HEAD"]);
  const headSha = gitTrim(runGit, root, ["rev-parse", "--verify", "HEAD"]);
  const treeSha = headSha ? gitTrim(runGit, root, ["rev-parse", "--verify", "HEAD^{tree}"]) : null;

  if (scope === "staged") {
    const baseSha = headSha || EMPTY_TREE_SHA;
    return computeRawScopedFingerprint({
      runGit,
      root,
      scope,
      baseSha,
      targetSha: "INDEX",
      headSha,
      treeSha,
      branch,
      rawArgs: ["diff", "--cached", "--raw", "-z", baseSha],
      numstatArgs: ["diff", "--cached", "--numstat", "-z", baseSha],
    });
  }

  if (scope === "commit") {
    const targetRef = options.targetRef || "HEAD";
    const resolvedTarget = gitTrim(runGit, root, ["rev-parse", "--verify", targetRef]);
    if (!resolvedTarget) {
      return makeUnknownResult({ scope, headSha, treeSha, branch, unknownReasons: [`invalid_target_ref:${targetRef}`] });
    }
    let resolvedBase;
    if (options.baseRef) {
      resolvedBase = gitTrim(runGit, root, ["rev-parse", "--verify", options.baseRef]);
      if (!resolvedBase) {
        return makeUnknownResult({ scope, headSha, treeSha, branch, unknownReasons: [`invalid_base_ref:${options.baseRef}`] });
      }
    } else {
      resolvedBase = gitTrim(runGit, root, ["rev-parse", "--verify", `${resolvedTarget}~1`]) || EMPTY_TREE_SHA;
    }
    return computeRawScopedFingerprint({
      runGit,
      root,
      scope,
      baseSha: resolvedBase,
      targetSha: resolvedTarget,
      headSha,
      treeSha,
      branch,
      rawArgs: ["diff", "--raw", "-z", resolvedBase, resolvedTarget],
      numstatArgs: ["diff", "--numstat", "-z", resolvedBase, resolvedTarget],
    });
  }

  if (scope === "merge-preview") {
    const baseRef = options.baseRef || "HEAD";
    const targetRef = options.targetRef || "HEAD";
    const resolvedBase = gitTrim(runGit, root, ["rev-parse", "--verify", baseRef]);
    const resolvedTarget = gitTrim(runGit, root, ["rev-parse", "--verify", targetRef]);
    if (!resolvedBase || !resolvedTarget) {
      return makeUnknownResult({
        scope,
        baseSha: resolvedBase,
        headSha,
        treeSha,
        branch,
        unknownReasons: ["invalid_merge_refs"],
      });
    }
    const mt = runGit(root, ["merge-tree", "--write-tree", resolvedBase, resolvedTarget]);
    if (mt.status === 1) {
      return makeUnknownResult({
        scope,
        baseSha: resolvedBase,
        headSha,
        treeSha,
        branch,
        unknownReasons: ["merge_conflict"],
      });
    }
    if (mt.status !== 0) {
      return makeUnknownResult({
        scope,
        baseSha: resolvedBase,
        headSha,
        treeSha,
        branch,
        unknownReasons: ["merge_tree_failed"],
      });
    }
    const mergedTree = mt.stdout.trim().split(/\r?\n/u)[0].trim();
    const res = computeRawScopedFingerprint({
      runGit,
      root,
      scope,
      baseSha: resolvedBase,
      targetSha: mergedTree,
      headSha,
      treeSha: mergedTree,
      branch,
      rawArgs: ["diff", "--raw", "-z", resolvedBase, mergedTree],
      numstatArgs: ["diff", "--numstat", "-z", resolvedBase, mergedTree],
    });
    return res;
  }

  // Default scope: "workspace"
  const statusRes = runGit(root, ["status", "--porcelain=v1", "-z", "-uall"]);
  if (statusRes.status !== 0) {
    return makeUnknownResult({ scope, headSha, treeSha, branch, unknownReasons: ["git_status_failed"] });
  }
  const baseSha = headSha || EMPTY_TREE_SHA;
  const entries = parsePorcelainZ(statusRes.stdout);
  if (entries.length === 0) {
    return {
      ok: true,
      status: "ok",
      scope,
      baseSha,
      headSha,
      treeSha,
      branch,
      digest: null,
      clean: true,
      files: [],
      untrackedHashed: [],
      binaryFiles: [],
      unknownReasons: [],
    };
  }

  const trackedPaths = entries.filter((e) => e.xy !== "??").map((e) => e.path);
  let indexBlobs = new Map();
  if (trackedPaths.length > 0) {
    const lsRes = runGit(root, ["ls-files", "-s", "-z", "--", ...trackedPaths]);
    if (lsRes.status === 0) indexBlobs = parseIndexBlobsZ(lsRes.stdout);
  }

  const untrackedHashed = [];
  const binaryFiles = [];
  const unknownReasons = [];
  const hasher = createHash("sha256").update(`scope=workspace\0base=${baseSha}\0`);

  for (const entry of entries) {
    const absPath = path.join(root, entry.path);
    const fileRes = hashWorktreeFile(absPath, maxBytes, fsOps);
    if (!fileRes.ok) {
      unknownReasons.push(`${entry.xy === "??" ? "untracked" : "file"}_${fileRes.reason}:${entry.path}`);
      continue;
    }
    if (entry.xy === "??") untrackedHashed.push(entry.path);
    if (fileRes.binary) binaryFiles.push(entry.path);
    const indexBlob = indexBlobs.get(entry.path) || "NOINDEX";
    hasher.update(`${entry.xy}\t${entry.path}\t${entry.origPath || ""}\t${indexBlob}\t${fileRes.kind}\t${fileRes.digest}\0`);
  }

  const files = entries.map((e) => e.path);
  if (unknownReasons.length > 0) {
    return makeUnknownResult({
      scope,
      baseSha,
      headSha,
      treeSha,
      branch,
      files,
      untrackedHashed,
      binaryFiles,
      unknownReasons,
    });
  }

  return {
    ok: true,
    status: "ok",
    scope,
    baseSha,
    headSha,
    treeSha,
    branch,
    digest: hasher.digest("hex").slice(0, 16),
    clean: false,
    files,
    untrackedHashed,
    binaryFiles,
    unknownReasons: [],
  };
}

/**
 * Backward-compatible helper: returns the 16-char content-aware workspace digest,
 * or `null` when clean or when fingerprint status is unknown.
 */
export function computeWorkspaceDiffFingerprint(root, options = {}) {
  const snap = computeTargetFingerprint(root, { ...options, scope: "workspace" });
  return snap.ok ? snap.digest : null;
}

/**
 * Classify changed files into pure documentation, executable source, CI/runtime config,
 * and other files so pure doc edits are exempt from code coverage while CI/routing/runtime
 * configs still require verification.
 */
export function classifyChangedFiles(root, options = {}) {
  let files;
  let status = "ok";
  let ok = true;
  if (Array.isArray(options.files)) {
    files = [...new Set(options.files.map(normalizeRelPath).filter((f) => f && !isInternalMetaPath(f)))].sort();
  } else {
    const fp = options.fingerprint || computeTargetFingerprint(root, options);
    ok = fp.ok;
    status = fp.status;
    files = fp.files;
  }

  const docFiles = [];
  const executableFiles = [];
  const configOrCiFiles = [];
  const otherFiles = [];

  for (const rel of files) {
    const base = path.posix.basename(rel);
    if (DOC_EXT_RE.test(rel) || DOC_BASENAME_RE.test(base)) {
      docFiles.push(rel);
    } else if (EXECUTABLE_EXT_RE.test(rel)) {
      executableFiles.push(rel);
    } else if (CONFIG_CI_PATH_RE.test(rel)) {
      configOrCiFiles.push(rel);
    } else {
      otherFiles.push(rel);
    }
  }

  const hasAnyChanges = files.length > 0;
  const isPureDocs = hasAnyChanges && docFiles.length === files.length;
  const hasExecutableChanges = executableFiles.length > 0;
  const requiresVerification = hasAnyChanges && !isPureDocs;
  const requiresCoverage = hasExecutableChanges;

  return {
    ok,
    status,
    files,
    docFiles,
    executableFiles,
    configOrCiFiles,
    otherFiles,
    hasAnyChanges,
    isPureDocs,
    hasExecutableChanges,
    requiresVerification,
    requiresCoverage,
  };
}
