import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, lstatSync, readFileSync, realpathSync } from "node:fs";
import { extname, isAbsolute, join, resolve } from "node:path";
import { homedir } from "node:os";

export type RepositoryFile = { path: string; digest: string; content: string; language: string; file_version?: string };
export type RepositoryContextFile = { path: string; digest: string; content: string; file_version?: string };
export type RepositoryFiles = { root: string; state: "ready" | "disabled" | "not_repository"; files: RepositoryFile[]; context_files: RepositoryContextFile[]; context_files_omitted: number; omitted: number; omitted_by_language: Record<string, number>;
  /** Why files were dropped, so a missing central class cannot silently degrade resolution. */
  omitted_by_reason: Record<string, number>;
  /** Up to 100 sample relative paths per omission reason, so callers can see which files were dropped. */
  omitted_paths: Record<string, string[]>;
  omitted_paths_truncated: boolean;
  omitted_files: { path: string; reason: string }[];
  omitted_files_truncated: boolean };
export type RepositoryGitRunner = (root: string, args: string[], input?: string) => string;
const LANGUAGE_EXTENSIONS: Readonly<Record<string, readonly string[]>> = Object.freeze({
  "typescript-javascript": [".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs"],
  python: [".py"], java: [".java"], go: [".go"], rust: [".rs"], "c-cpp": [".c", ".h", ".cc", ".cxx", ".c++", ".hh", ".hpp", ".hxx", ".cpp", ".mm", ".m"],
  csharp: [".cs"], ruby: [".rb"], php: [".php"], jvm: [".kt", ".kts", ".scala", ".sc", ".groovy"],
  swift: [".swift"], dart: [".dart"], lua: [".lua"], shell: [".sh", ".bash"], elixir: [".ex", ".exs"],
  haskell: [".hs", ".lhs"], ocaml: [".ml", ".mli"], clojure: [".clj", ".cljs", ".cljc", ".edn"], perl: [".pl", ".pm"],
  r: [".r"], julia: [".jl"], zig: [".zig"], elm: [".elm"], erlang: [".erl", ".hrl"], fsharp: [".fs", ".fsi", ".fsx"],
  solidity: [".sol"], terraform: [".tf", ".tfvars", ".hcl"], nix: [".nix"], web: [".vue", ".svelte", ".astro", ".html", ".css", ".scss", ".sass", ".less"],
  sql: ['.sql'],
  powershell: ['.ps1', '.psm1'],
  graphql: ['.graphql', '.gql'],
  protobuf: ['.proto'],
  config: ['.toml', '.yaml', '.yml'],
});
const LANGUAGE_GROUPS: Readonly<Record<string, string>> = Object.freeze(Object.fromEntries(
  Object.entries(LANGUAGE_EXTENSIONS).flatMap(([group, extensions]) => extensions.map(extension => [extension, group])),
));
const EXTENSIONS = new Set(Object.keys(LANGUAGE_GROUPS));
const GENERATED = /(^|\/)(?:node_modules|vendor|dist|build|target|\.git|\.craft_data|\.next|venv|\.venv|virtualenv|__pycache__)(\/|$)/u;
// Craft's own first-party TypeScript tree is 1111 files / 14.15 MiB with a
// single 560 KiB outlier (core/application/craft-service.ts). The old 512 KiB
// per-file cap dropped exactly that file, which declares CraftService itself:
// every `declare module "../craft-service.ts" { interface CraftService }`
// augmentation then had no base class, so ~107k relations (including all
// `service.method()` calls) became unresolvable. The caps stay bounded but must
// admit the largest first-party source and the whole first-party tree.
export const REPOSITORY_SELECTION_LIMITS = Object.freeze({
  maxFiles: 1500,
  maxFileBytes: 1024 * 1024,
  maxTotalBytes: 24 * 1024 * 1024,
});
const MAX_FILES = REPOSITORY_SELECTION_LIMITS.maxFiles;
const MAX_FILE_BYTES = REPOSITORY_SELECTION_LIMITS.maxFileBytes;
const MAX_TOTAL_BYTES = REPOSITORY_SELECTION_LIMITS.maxTotalBytes;
const GO_CONTEXT_FILES = new Set(["go.mod", "go.sum", "go.work", "go.work.sum"]);
const MAX_CONTEXT_FILE_BYTES = 512 * 1024;
const MAX_CONTEXT_TOTAL_BYTES = 1024 * 1024;
const git: RepositoryGitRunner = (root, args, input) => execFileSync("git", ["-C", root, ...args], { encoding: "utf8", input, timeout: 5000, maxBuffer: 8 * 1024 * 1024, stdio: ["pipe", "pipe", "ignore"] });
const fileVersion = (stat: { dev: number; ino: number; size: number; mtimeMs: number; ctimeMs: number }): string =>
  [stat.dev, stat.ino, stat.size, stat.mtimeMs, stat.ctimeMs].join(":");

export interface RepositoryPolicySnapshot {
  readonly root: string;
  readonly digest: string;
  readonly config_path: string;
  readonly config_digest: string;
  readonly ignore_files: readonly (readonly [string, string])[];
  readonly info_exclude_path: string;
  readonly configured_excludes: readonly string[];
  readonly default_exclude_path: string;
  readonly auto_index: string | null;
}

/** Digest repository selection policy once and retain cheap inputs for fast-path revalidation. */
export function repositoryPolicySnapshot(root: string, runGit: RepositoryGitRunner = git): RepositoryPolicySnapshot {
  root = realpathSync(root);
  const configPath = join(root, ".craft-codebase.json");
  let config = "missing";
  if (existsSync(configPath)) {
    const stat = lstatSync(configPath);
    if (stat.isSymbolicLink() || !stat.isFile()) throw new Error("Repository config must be a regular file");
    config = createHash("sha256").update(readFileSync(configPath)).digest("hex");
  }
  const paths = [...new Set(runGit(root, ["ls-files", "--cached", "--others", "--exclude-standard", "-z"]).split("\0").filter(Boolean))].sort();
  const policyFiles = paths.filter(path => path === ".gitignore" || path.endsWith("/.gitignore"));
  const infoExclude = resolve(root, runGit(root, ["rev-parse", "--git-path", "info/exclude"]).trim());
  const configured = (() => {
    try { return runGit(root, ["config", "--path", "--get-all", "core.excludesfile"]).split(/\r?\n/u).filter(Boolean); }
    catch (error) { if ((error as { status?: number }).status === 1) return []; throw error; }
  })();
  const defaultExclude = join(process.env.XDG_CONFIG_HOME ?? join(homedir(), ".config"), "git", "ignore");
  const fileDigest = (path: string): string => {
    try { return createHash("sha256").update(readFileSync(path)).digest("hex"); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return "missing"; throw error; }
  };
  const ignores = [...new Set([...policyFiles.map(path => join(root, path)), infoExclude, ...configured.map(path => resolve(root, path)), defaultExclude])]
    .sort().map(path => [path, fileDigest(path)] as const);
  const autoIndex = process.env.CRAFT_CODEBASE_AUTO_INDEX ?? null;
  return { root, digest: createHash("sha256").update(JSON.stringify({ config, ignores, auto_index: autoIndex })).digest("hex"),
    config_path: configPath, config_digest: config, ignore_files: ignores, info_exclude_path: infoExclude,
    configured_excludes: configured.map(path => resolve(root, path)).sort(), default_exclude_path: defaultExclude, auto_index: autoIndex };
}

/** Revalidate a previously captured policy without enumerating every repository path again. */
export function repositoryPolicySnapshotCurrent(snapshot: RepositoryPolicySnapshot, runGit: RepositoryGitRunner = git): boolean {
  const root = realpathSync(snapshot.root);
  if (root !== snapshot.root || (process.env.CRAFT_CODEBASE_AUTO_INDEX ?? null) !== snapshot.auto_index) return false;
  let config = "missing";
  if (existsSync(snapshot.config_path)) {
    const stat = lstatSync(snapshot.config_path);
    if (stat.isSymbolicLink() || !stat.isFile()) throw new Error("Repository config must be a regular file");
    config = createHash("sha256").update(readFileSync(snapshot.config_path)).digest("hex");
  }
  if (config !== snapshot.config_digest) return false;
  const infoExclude = resolve(root, runGit(root, ["rev-parse", "--git-path", "info/exclude"]).trim());
  const configured = (() => {
    try { return runGit(root, ["config", "--path", "--get-all", "core.excludesfile"]).split(/\r?\n/u).filter(Boolean).map(path => resolve(root, path)).sort(); }
    catch (error) { if ((error as { status?: number }).status === 1) return []; throw error; }
  })();
  const defaultExclude = join(process.env.XDG_CONFIG_HOME ?? join(homedir(), ".config"), "git", "ignore");
  if (infoExclude !== snapshot.info_exclude_path || JSON.stringify(configured) !== JSON.stringify(snapshot.configured_excludes)
    || defaultExclude !== snapshot.default_exclude_path) return false;
  for (const [path, expectedDigest] of snapshot.ignore_files) {
    let currentDigest: string;
    try { currentDigest = createHash("sha256").update(readFileSync(path)).digest("hex"); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") currentDigest = "missing"; else throw error; }
    if (currentDigest !== expectedDigest) return false;
  }
  return true;
}

/** Digest only repository selection policy, without reading source bodies. */
export function repositoryPolicyDigest(root: string, runGit: RepositoryGitRunner = git): string {
  return repositoryPolicySnapshot(root, runGit).digest;
}

export function hasSymlinkPath(root: string, path: string): boolean {
  let current = root;
  for (const component of path.split("/")) {
    current = join(current, component);
    try { if (lstatSync(current).isSymbolicLink()) return true; }
    catch { return false; }
  }
  return false;
}

/** Only the current repository is discovered. No parent-directory or home scan. */
export function repositoryRoot(path: unknown, runGit: RepositoryGitRunner = git): { root: string; isRepository: boolean } {
  if (typeof path !== "string" || !path.trim()) throw new Error("project_root is required");
  const current = realpathSync(path);
  if (!lstatSync(current).isDirectory()) throw new Error("project_root must be a directory");
  try { return { root: realpathSync(runGit(current, ["rev-parse", "--show-toplevel"]).trim()), isRepository: true }; }
  catch { return { root: current, isRepository: false }; }
}

/** Git ignore rules, local opt-out and language-balanced bounded source selection precede content reads. */
export function repositoryFiles(root: string, _query = '', runGit: RepositoryGitRunner = git, includeManifests = false): RepositoryFiles {
  if (typeof _query !== 'string') throw new Error('Expected text query');
  root = realpathSync(root);
  const configPath = join(root, ".craft-codebase.json");
  if (existsSync(configPath) && lstatSync(configPath).isSymbolicLink()) throw new Error("Repository config must be a regular file");
  const config = existsSync(configPath) ? JSON.parse(readFileSync(configPath, "utf8")) : {};
  if (!config || typeof config !== "object" || Array.isArray(config)) throw new Error("Invalid .craft-codebase.json");
  if (config.enabled !== undefined && typeof config.enabled !== "boolean") throw new Error("enabled must be boolean");
  const excludes: unknown = config.exclude_paths ?? [];
  if (!Array.isArray(excludes) || excludes.some(p => typeof p !== "string" || !p || isAbsolute(p) || p.includes("\\") || p.split("/").includes(".."))) throw new Error("exclude_paths must contain repository-relative paths");
  if (config.enabled === false || process.env.CRAFT_CODEBASE_AUTO_INDEX === "0") return { root, state: "disabled", files: [], context_files: [], context_files_omitted: 0, omitted: 0, omitted_by_language: {}, omitted_by_reason: {}, omitted_paths: {}, omitted_paths_truncated: false, omitted_files: [], omitted_files_truncated: false };
  const paths = [...new Set(runGit(root, ["ls-files", "--cached", "--others", "--exclude-standard", "-z"]).split("\0").filter(Boolean))].sort();
  const symlinkPaths = new Set(paths.filter(path => {
    const extension = extname(path).toLowerCase();
    return EXTENSIONS.has(extension) && !GENERATED.test(path)
      && !excludes.some(p => path === p || path.startsWith(`${String(p).replace(/\/$/u, "")}/`))
      && hasSymlinkPath(root, path);
  }));
  // --exclude-standard applies only to untracked paths in ls-files. Recheck
  // tracked paths too, before reading bodies; NUL input preserves legal names.
  let ignored = "";
  try { ignored = runGit(root, ["check-ignore", "--no-index", "-z", "--stdin"], paths.filter(path => !symlinkPaths.has(path)).map(path => `${path}\0`).join("")); }
  catch (error) { if ((error as { status?: number }).status !== 1) throw error; }
  const ignoredPaths = new Set(ignored.split("\0"));
  const context_files: RepositoryContextFile[] = [];
  let contextFilesBytes = 0, context_files_omitted = 0;
  for (const path of paths) {
    const manifest = includeManifests && /(?:^|\/)(?:package\.json|pom\.xml|pyproject\.toml|Cargo\.toml|.*\.schema\.json|(?:openapi|swagger)\.json)$/i.test(path);
    if ((!manifest && !GO_CONTEXT_FILES.has(path.split('/').pop()!)) || ignoredPaths.has(path)
      || GENERATED.test(path) || excludes.some(p => path === p || path.startsWith(`${String(p).replace(/\/$/u, "")}/`))) continue;
    const absolute = join(root, path);
    if (!existsSync(absolute) || hasSymlinkPath(root, path)) { context_files_omitted++; continue; }
    const stat = lstatSync(absolute);
    if (!stat.isFile() || stat.size > MAX_CONTEXT_FILE_BYTES || contextFilesBytes + stat.size > MAX_CONTEXT_TOTAL_BYTES) { context_files_omitted++; continue; }
    const content = readFileSync(absolute, "utf8");
    if (content.includes("\0")) { context_files_omitted++; continue; }
    contextFilesBytes += stat.size;
    context_files.push({ path, content, digest: createHash("sha256").update(content).digest("hex"), file_version: fileVersion(stat) });
  }
  // A task query changes a Context view, never the repository fact snapshot.
  // Keep the bounded source set stable across Hosts and repeated queries.
  const candidates = new Map<string, Array<{ path: string; absolute: string; size: number; extension: string; file_version: string }>>();
  const omitted_by_language: Record<string, number> = {};
  const omitted_by_reason: Record<string, number> = {};
  const omitted_paths: Record<string, string[]> = {};
  const MAX_OMITTED_PATH_SAMPLES = 100;
  let omitted_paths_truncated = false;
  const recordOmittedPath = (reason: string, path: string): void => {
    const list = omitted_paths[reason] ?? (omitted_paths[reason] = []);
    if (list.length < MAX_OMITTED_PATH_SAMPLES) list.push(path);
    else omitted_paths_truncated = true;
  };
  const omit = (extension: string, reason = "unspecified", path?: string): void => {
    const group = LANGUAGE_GROUPS[extension]!;
    omitted_by_language[group] = (omitted_by_language[group] ?? 0) + 1;
    omitted_by_reason[reason] = (omitted_by_reason[reason] ?? 0) + 1;
    if (path !== undefined) recordOmittedPath(reason, path);
  };
  for (const path of paths) {
    const extension = extname(path).toLowerCase();
    if (ignoredPaths.has(path) || !EXTENSIONS.has(extension) || GENERATED.test(path) || excludes.some(p => path === p || path.startsWith(`${String(p).replace(/\/$/u, "")}/`))) continue;
    const absolute = join(root, path);
    if (!existsSync(absolute)) { if (symlinkPaths.has(path)) omit(extension, "symlink", path); continue; }
    const stat = lstatSync(absolute);
    // Reject links, including a symlinked ancestor, before reading source bodies.
    if (!stat.isFile() || hasSymlinkPath(root, path)) { omit(extension, "symlink", path); continue; }
    if (stat.size > MAX_FILE_BYTES) { omit(extension, "too_large", path); continue; }
    const group = LANGUAGE_GROUPS[extension]!;
    const queue = candidates.get(group) ?? [];
    queue.push({ path, absolute, size: stat.size, extension, file_version: fileVersion(stat) });
    candidates.set(group, queue);
  }
  // Rotate across language families before applying the shared file/byte limits.
  // This keeps a large TypeScript tree from consuming the entire snapshot before
  // later-sorting Java, Go, Rust, Python, or C/C++ sources are considered.
  const groups = [...candidates.keys()].sort();
  const cursors = new Map(groups.map(group => [group, 0]));
  const files: RepositoryFile[] = [];
  let bytes = 0;
  let progressed = true;
  while (files.length < MAX_FILES && bytes < MAX_TOTAL_BYTES && progressed) {
    progressed = false;
    for (const group of groups) {
      // Re-check inside the round: another language family in the same round
      // may have just filled the shared file budget.
      if (files.length >= MAX_FILES || bytes >= MAX_TOTAL_BYTES) break;
      const queue = candidates.get(group)!;
      const cursor = cursors.get(group)!;
      if (cursor >= queue.length) continue;
      progressed = true;
      const candidate = queue[cursor]!;
      cursors.set(group, cursor + 1);
      if (bytes + candidate.size > MAX_TOTAL_BYTES) { omit(candidate.extension, "total_budget", candidate.path); continue; }
      const content = readFileSync(candidate.absolute, "utf8");
      if (content.includes("\0")) { omit(candidate.extension, "binary", candidate.path); continue; }
      bytes += candidate.size;
      files.push({ path: candidate.path, content, digest: createHash("sha256").update(content).digest("hex"), language: candidate.extension.slice(1), file_version: candidate.file_version });
    }
  }
  for (const [group, queue] of candidates) {
    const cursor = cursors.get(group)!;
    const remaining = queue.length - cursor;
    if (remaining > 0) {
      omitted_by_language[group] = (omitted_by_language[group] ?? 0) + remaining;
      // Distinguish which limit stopped the selection: a byte budget needs a
      // different remedy from a file-count budget.
      const reason = bytes >= MAX_TOTAL_BYTES ? "total_budget" : "file_budget";
      omitted_by_reason[reason] = (omitted_by_reason[reason] ?? 0) + remaining;
      for (let index = cursor; index < queue.length; index += 1) recordOmittedPath(reason, queue[index]!.path);
    }
  }
  for (const reason of Object.keys(omitted_paths)) omitted_paths[reason]!.sort();
  // Git paths are unique here; code-unit comparison is locale-independent
  // across Hosts and produces the same checkpoint set on every machine.
  files.sort((left, right) => left.path < right.path ? -1 : 1);
  const omitted = Object.values(omitted_by_language).reduce((sum, count) => sum + count, 0);
  // context files retain the already sorted Git path order from `paths`.
  const omitted_files = Object.entries(omitted_paths).flatMap(([reason, paths]) => paths.map(path => ({ path, reason }))).slice(0, MAX_OMITTED_PATH_SAMPLES);
  return { root, state: "ready", files, context_files, context_files_omitted, omitted, omitted_by_language, omitted_by_reason, omitted_paths, omitted_paths_truncated,
    omitted_files, omitted_files_truncated: omitted > omitted_files.length };
}
