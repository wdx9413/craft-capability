import { createHash } from "node:crypto";
import { accessSync, closeSync, constants, existsSync, lstatSync, openSync, readFileSync, readSync, realpathSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";
import type { JsonObject } from 'craft-common-store-local/store';
import { stableDigest } from 'craft-common-base/digest';

export const CODEBASE_LSP_CONFIG = "codebase-lsp.json";
export const MAX_LSP_DOCUMENTS = 1_000;
export const MAX_RELATION_SYMBOLS = 1_000;
export const LSP_LANGUAGE_IDS: Readonly<Record<string, string>> = Object.freeze({
  ts: "typescript", mts: "typescript", cts: "typescript", tsx: "typescriptreact",
  js: "javascript", mjs: "javascript", cjs: "javascript", jsx: "javascriptreact",
  c: "c", h: "cpp", cc: "cpp", cpp: "cpp", cxx: "cpp", hpp: "cpp", hh: "cpp", hxx: "cpp", mm: "objective-cpp", m: "objective-c",
  java: "java", kt: "kotlin", kts: "kotlin", scala: "scala", sc: "scala", groovy: "groovy", go: "go", rs: "rust", cs: "csharp",
  py: "python", rb: "ruby", php: "php", swift: "swift", dart: "dart", lua: "lua", ex: "elixir", exs: "elixir", hs: "haskell", lhs: "haskell",
  ml: "ocaml", mli: "ocaml", clj: "clojure", cljs: "clojure", cljc: "clojure", pl: "perl", pm: "perl", r: "r", jl: "julia",
  zig: "zig", elm: "elm", erl: "erlang", hrl: "erlang", fs: "fsharp", fsi: "fsharp", fsx: "fsharp", sol: "solidity", nix: "nix",
  vue: "vue", svelte: "svelte", astro: "astro", html: "html", css: "css", scss: "scss", sass: "sass", less: "less", sql: "sql",
  proto: "proto", tf: "terraform", tfvars: "terraform", hcl: "terraform", sh: "shellscript", bash: "shellscript", ps1: "powershell", psm1: "powershell",
});

/** Environment variables that a language server may inherit from the host process. */
export const LSP_ENV_ALLOWLIST: readonly string[] = Object.freeze([
  "PATH", "HOME", "USERPROFILE", "TEMP", "TMP", "TMPDIR", "SystemRoot", "WINDIR",
  "COMSPEC", "PATHEXT", "LANG", "LC_ALL",
]);
/** Toolchain-specific variables allowed only when the caller explicitly supplies them (jdtls/gopls). */
const LSP_ENV_TOOLCHAIN_ALLOWLIST = new Set(["JAVA_HOME", "GOPATH", "GOMODCACHE", "GOCACHE", "GOPLSCACHE"]);
const LSP_ENV_FORBIDDEN = /(?:API[_-]?KEY|TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIAL|PRIVATE[_-]?KEY)|^(?:AWS_|GITHUB_|GH_|OPENAI_|ANTHROPIC_|AZURE_|GOOGLE_)/iu;

function readEnvValue(source: NodeJS.ProcessEnv, name: string): string | undefined {
  if (source[name] !== undefined) return source[name];
  if (process.platform === "win32") {
    const lower = name.toLowerCase();
    for (const key of Object.keys(source)) {
      if (key.toLowerCase() === lower && source[key] !== undefined) return source[key];
    }
  }
  return undefined;
}

/**
 * Build a minimal, secret-free environment for LSP subprocesses.
 *
 * Only the allowlisted host variables are inherited. Toolchain variables
 * (`JAVA_HOME` for jdtls, `GOPATH`/`GOMODCACHE`/`GOCACHE`/`GOPLSCACHE` for
 * gopls) are admitted only when the caller passes them explicitly in `extra`.
 * Anything that looks like a credential (`API_KEY`, `TOKEN`, `SECRET`,
 * `AWS_*`, `GITHUB_*`, ...) is always stripped, even from `extra`.
 */
export function minimalLspEnv(extra?: NodeJS.ProcessEnv, baseEnv: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = {};
  for (const name of LSP_ENV_ALLOWLIST) {
    const value = readEnvValue(baseEnv, name);
    if (value !== undefined) out[name] = value;
  }
  if (extra && typeof extra === "object") {
    for (const [rawName, rawValue] of Object.entries(extra)) {
      if (rawValue === undefined) continue;
      const upper = rawName.toUpperCase();
      const canonical = LSP_ENV_ALLOWLIST.find(name => name.toUpperCase() === upper)
        ?? [...LSP_ENV_TOOLCHAIN_ALLOWLIST].find(name => name.toUpperCase() === upper);
      if (!canonical) continue;
      if (LSP_ENV_FORBIDDEN.test(canonical)) continue;
      out[canonical] = rawValue;
    }
  }
  return out;
}

export type TrustedLspAdapter = { language: string; command: string; args: string[]; analyzer_version: string; relations: string[]; max_documents: number; relation_symbol_limit: number; request_timeout_ms: number; binary_digest?: string };
export type TrustedLspConfig = { path: string; digest: string; adapters: TrustedLspAdapter[]; diagnostics: JsonObject[] };

/** Keep Go language-server and compiler caches inside the owning project's Codebase data directory. */
export function configuredLspWorkerEnvironment(language: string, codebaseDataRoot: string, inherited: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const extra: NodeJS.ProcessEnv = {};
  if (language === "go") {
    extra.GOPLSCACHE = join(codebaseDataRoot, "gopls-cache");
    extra.GOCACHE = join(codebaseDataRoot, "go-build-cache");
    for (const name of ["GOPATH", "GOMODCACHE"]) {
      const value = readEnvValue(inherited, name);
      if (value !== undefined) extra[name] = value;
    }
  }
  if (language === "java") {
    const javaHome = readEnvValue(inherited, "JAVA_HOME");
    if (javaHome !== undefined) extra.JAVA_HOME = javaHome;
  }
  return minimalLspEnv(extra, inherited);
}

/** Digest of the resolved executable file (or the command string when it is not a readable file). */
function executableDigest(command: string): string {
  const hash = createHash("sha256");
  try {
    const stat = lstatSync(command);
    if (stat.isFile() && !stat.isSymbolicLink()) {
      const fd = openSync(command, "r");
      try {
        const buffer = Buffer.allocUnsafe(1024 * 1024);
        while (true) {
          const bytes = readSync(fd, buffer, 0, buffer.length, null);
          if (bytes <= 0) break;
          hash.update(buffer.subarray(0, bytes));
        }
      } finally {
        closeSync(fd);
      }
      return `sha256:${hash.digest("hex")}`;
    }
  } catch {
    // Fall back to the command string digest when the executable is not on disk.
  }
  return `sha256:${createHash("sha256").update(command, "utf8").digest("hex")}`;
}

/** Read only the user-managed config; repository files can never register executables. */
export function readTrustedLspConfig(configDir: string): TrustedLspConfig {
  const path = resolve(configDir, CODEBASE_LSP_CONFIG);
  if (!existsSync(path)) return { path, digest: "none", adapters: [], diagnostics: [] };
  try {
    if (!lstatSync(path).isFile() || lstatSync(path).isSymbolicLink()) throw new Error("config_not_regular_file");
    const raw = readFileSync(path, "utf8");
    if (Buffer.byteLength(raw) > 64 * 1024) throw new Error("config_exceeds_budget");
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("invalid_config_shape");
    const root = parsed as Record<string, unknown>;
    if (root.schema_version !== 1 || !Array.isArray(root.adapters) || root.adapters.length > 32) throw new Error("invalid_config_shape");
    const adapters: TrustedLspAdapter[] = [];
    const diagnostics: JsonObject[] = [];
    for (const candidate of (parsed as { adapters: unknown[] }).adapters) {
      try {
        const adapter = validateAdapter(candidate);
        if (adapters.some(existing => existing.language === adapter.language)) throw new Error("duplicate_language");
        adapters.push(adapter);
      }
      catch (error) { diagnostics.push({ status: "unavailable", reason: safeReason(error) }); }
    }
    // Binary content digests participate in the config identity digest so replacing
    // an executable invalidates cached semantic facts even when the JSON is unchanged.
    return { path, digest: stableDigest({ raw, binaries: adapters.map(adapter => [adapter.language, adapter.binary_digest ?? null]) }), adapters, diagnostics };
  } catch (error) {
    const reason = safeReason(error);
    return { path, digest: stableDigest({ error: reason }), adapters: [], diagnostics: [{ status: "unavailable", reason }] };
  }
}

function safeReason(error: unknown): string {
  return String(error).replace(/^(?:Error|TypeError): /u, "").slice(0, 80);
}

function validateAdapter(value: unknown): TrustedLspAdapter {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("invalid_adapter_shape");
  const item = value as Record<string, unknown>;
  const language = typeof item.language === "string" ? item.language : "";
  if (!/^[a-z][a-z0-9-]{0,31}$/u.test(language) || !Object.values(LSP_LANGUAGE_IDS).includes(language)) throw new Error("unsupported_language");
  if (typeof item.command !== "string" || !isAbsolute(item.command) || item.command.length > 1024) throw new Error("command_must_be_absolute");
  let command: string;
  try {
    command = realpathSync(item.command);
    accessSync(command, constants.X_OK);
  } catch { throw new Error("command_unavailable"); }
  const binary_digest = executableDigest(command);
  const args = item.args ?? [];
  if (!Array.isArray(args) || args.length > 32 || args.some(arg => typeof arg !== "string" || arg.length > 1024 || /[\0\r\n]/u.test(arg))) throw new Error("invalid_arguments");
  const analyzer_version = typeof item.analyzer_version === "string" && /^[\w.+-]{1,80}$/u.test(item.analyzer_version) ? item.analyzer_version : "1";
  const relations = item.relations ?? ["definitions", "references", "calls", "implementations", "type_definitions", "type_hierarchy"];
  const allowed = new Set(["definitions", "references", "calls", "implementations", "type_definitions", "type_hierarchy"]);
  if (!Array.isArray(relations) || relations.length > 6 || relations.some(relation => typeof relation !== "string" || !allowed.has(relation))) throw new Error("invalid_relations");
  const max_documents = item.max_documents ?? 100;
  if (typeof max_documents !== "number" || !Number.isInteger(max_documents) || max_documents < 1 || max_documents > MAX_LSP_DOCUMENTS) throw new Error("invalid_document_limit");
  const relation_symbol_limit = item.relation_symbol_limit ?? 100;
  if (typeof relation_symbol_limit !== "number" || !Number.isInteger(relation_symbol_limit) || relation_symbol_limit < 1 || relation_symbol_limit > MAX_RELATION_SYMBOLS) throw new Error("invalid_relation_symbol_limit");
  const request_timeout_ms = item.request_timeout_ms ?? 10_000;
  if (typeof request_timeout_ms !== "number" || !Number.isSafeInteger(request_timeout_ms) || request_timeout_ms < 1 || request_timeout_ms > 120_000) throw new Error("invalid_request_timeout");
  return { language, command, args: args as string[], analyzer_version, relations: relations as string[], max_documents, relation_symbol_limit, request_timeout_ms, binary_digest };
}

export function languageIdForFile(path: string): string | undefined {
  const extension = path.split(".").pop()?.toLowerCase();
  return extension ? LSP_LANGUAGE_IDS[extension] : undefined;
}
