/**
 * Repository configuration trust store (`~/.craft_data/global/trust.json`).
 *
 * Trust is scoped to (kind, canonical root, content digest). Any edit to a
 * trusted repository configuration changes its digest and therefore requires
 * a new explicit approval from the user.
 */
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { parseArgs } from "node:util";

export const TRUST_SCHEMA = "craft.trust.v1";
export const POLICY_EDIT_GRANT_SCHEMA = "craft.policy-edit-grant.v1";

export function canonicalJson(value) {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  const keys = Object.keys(value).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(value[k])}`).join(",")}}`;
}

export function digestValue(value) {
  const text = typeof value === "string" ? value : canonicalJson(value);
  return "sha256:" + crypto.createHash("sha256").update(text, "utf8").digest("hex");
}

export function digestFiles(files) {
  const hash = crypto.createHash("sha256");
  for (const file of [...files].sort()) {
    try {
      const real = fs.realpathSync(file);
      hash.update(file.replace(/\\/gu, "/"));
      hash.update("\0");
      hash.update(fs.readFileSync(real));
    } catch {
      hash.update("missing");
    }
    hash.update("\0");
  }
  return "sha256:" + hash.digest("hex");
}

function resolveDataRoot(options = {}) {
  const root = options.dataDir || process.env.CRAFT_DATA_DIR;
  return path.resolve(root || path.join(options.homeDir || os.homedir(), ".craft_data"));
}

export function trustStorePath(options = {}) {
  return path.join(resolveDataRoot(options), "global", "trust.json");
}

export function normalizeKind(kind) {
  const value = String(kind || "").trim().toLowerCase();
  if (!TRUST_KINDS.includes(value)) throw new Error(`Invalid trust kind. Choose ${TRUST_KINDS.join(", ")}`);
  return value;
}

function canonicalRoot(root) {
  const abs = path.resolve(root || process.cwd());
  try { return fs.realpathSync.native ? fs.realpathSync.native(abs) : fs.realpathSync(abs); } catch { return abs; }
}

export function readTrustStore(options = {}) {
  const file = options.file || trustStorePath(options);
  try {
    const st = fs.lstatSync(file);
    if (!st.isFile() || fs.lstatSync(path.dirname(file)).isSymbolicLink()) return { schema: TRUST_SCHEMA, entries: {}, grants: {} };
    const parsed = JSON.parse(fs.readFileSync(file, "utf8"));
    if (!parsed || typeof parsed !== "object" || parsed.schema !== TRUST_SCHEMA) {
      return { schema: TRUST_SCHEMA, entries: {}, grants: {} };
    }
    return {
      schema: TRUST_SCHEMA,
      entries: parsed.entries && typeof parsed.entries === "object" ? parsed.entries : {},
      grants: parsed.grants && typeof parsed.grants === "object" ? parsed.grants : {},
    };
  } catch {
    return { schema: TRUST_SCHEMA, entries: {}, grants: {} };
  }
}

function writePrivateAtomic(file, content) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${crypto.randomUUID()}.tmp`;
  const fd = fs.openSync(tmp, "wx", 0o600);
  try {
    try {
      fs.writeFileSync(fd, content, 'utf8');
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    fs.renameSync(tmp, file);
  } catch (error) {
    fs.rmSync(tmp, { force: true });
    throw error;
  }
}

function withTrustLock(work, options = {}) {
  const lockDir = `${options.file || trustStorePath(options)}.lock`;
  const parent = path.dirname(lockDir);
  fs.mkdirSync(parent, { recursive: true, mode: 0o700 });
  if (!fs.lstatSync(parent).isDirectory()) throw Error('Unsafe trust directory');
  const wait = new Int32Array(new SharedArrayBuffer(4));
  for (let attempt = 0; attempt < 100; attempt += 1) {
    try {
      fs.mkdirSync(lockDir, { mode: 0o700 });
    } catch (error) {
      if (error?.code !== 'EEXIST') throw error;
      const stat = fs.lstatSync(lockDir, { throwIfNoEntry: false });
      if (!stat) continue;
      if (!stat.isDirectory()) throw Error('Unsafe trust lock');
      if (Date.now() - stat.mtimeMs > 30_000) {
        try { fs.rmdirSync(lockDir); } catch { /* raced cleanup */ }
      } else Atomics.wait(wait, 0, 0, 25);
      continue;
    }
    try { return work(); } finally { fs.rmdirSync(lockDir); }
  }
  throw new Error("Timed out acquiring trust store lock");
}

export function makeTrustKey(kind, root, digest) {
  return `${normalizeKind(kind)}|${canonicalRoot(root)}|${digest}`;
}

export function isTrusted(kind, root, digest, options = {}) {
  if (!digest) return { trusted: false, reason: "missing_digest" };
  const store = readTrustStore(options);
  const key = makeTrustKey(kind, root, digest);
  const entry = store.entries[key];
  if (!entry || entry.digest !== digest || entry.root !== canonicalRoot(root) || entry.kind !== normalizeKind(kind)) {
    return { trusted: false, reason: 'not_trusted', key };
  }
  return { trusted: true, reason: "trusted_digest", key, entry };
}

export function recordTrust(kind, root, digest, options = {}) {
  const normKind = normalizeKind(kind);
  if (typeof digest !== "string" || !/^sha256:[a-f0-9]{64}$/u.test(digest)) throw new Error("Expected sha256 digest");
  const canonRoot = canonicalRoot(root);
  return withTrustLock(() => {
    const store = readTrustStore(options);
    const key = makeTrustKey(normKind, canonRoot, digest);
    const now = new Date().toISOString();
    store.entries[key] = { kind: normKind, root: canonRoot, digest, approvedAt: now, source: options.source || "cli" };
    writePrivateAtomic(options.file || trustStorePath(options), JSON.stringify(store, null, 2) + "\n");
    return { key, entry: store.entries[key] };
  }, options);
}

export function revokeTrust(kind, root, digest, options = {}) {
  const key = digest ? makeTrustKey(kind, root, digest) : null;
  const prefix = `${normalizeKind(kind)}|${canonicalRoot(root)}|`;
  return withTrustLock(() => {
    const store = readTrustStore(options);
    let removed = 0;
    for (const k of Object.keys(store.entries)) {
      if ((key && k === key) || (!digest && k.startsWith(prefix))) { delete store.entries[k]; removed += 1; }
    }
    if (removed > 0) writePrivateAtomic(options.file || trustStorePath(options), JSON.stringify(store, null, 2) + "\n");
    return { removed };
  }, options);
}

/**
 * Short-lived, explicit human grant allowing the agent (or hooks) to edit
 * security-sensitive configuration files for one specific project.
 * Written by `craft-trust approve-policy` run by the user.
 */
export function approvePolicyEdit(root, options = {}) {
  const minutes = Number(options.minutes ?? 15);
  if (!Number.isInteger(minutes) || minutes < 1 || minutes > 60) throw new Error("--minutes must be an integer between 1 and 60");
  const canonRoot = canonicalRoot(root);
  return withTrustLock(() => {
    const store = readTrustStore(options);
    const key = `policy-edit|${canonRoot}`;
    const now = Date.now();
    store.grants[key] = { schema: POLICY_EDIT_GRANT_SCHEMA, root: canonRoot, grantedAt: new Date(now).toISOString(), expiresAt: new Date(now + minutes * 60_000).toISOString() };
    writePrivateAtomic(options.file || trustStorePath(options), JSON.stringify(store, null, 2) + "\n");
    return store.grants[key];
  }, options);
}

export function hasPolicyEditGrant(root, options = {}) {
  const project = canonicalRoot(root);
  const grant = readTrustStore(options).grants[`policy-edit|${project}`];
  if (grant?.schema !== POLICY_EDIT_GRANT_SCHEMA || grant.root !== project) return false;
  const start = Date.parse(grant.grantedAt);
  const end = Date.parse(grant.expiresAt);
  const now = Date.now();
  return start <= now && now < end && end - start <= 60 * 60_000;
}

/**
 * Short-lived, explicit human grant letting the write guard pass content that
 * matches a credential pattern in one project. Written by `craft-trust
 * approve-credential` run by the user; the guard denies by default and never
 * consults the environment for this.
 */
export const CREDENTIAL_WRITE_GRANT_SCHEMA = "craft.credential-write-grant.v1";
export const BLOCK_RELEASE_GRANT_SCHEMA = "craft.block-release-grant.v1";
// A grant is meant to cover one working session, not a day: an hour by default,
// four hours at most, so a forgotten grant stops on its own.
const MAX_GRANT_MINUTES = 60;
const MAX_CREDENTIAL_GRANT_MINUTES = 240;
const DEFAULT_CREDENTIAL_GRANT_MINUTES = 60;
const DEFAULT_BLOCK_RELEASE_GRANT_MINUTES = 15;

function readGrant(root, keyPrefix, schema, options, maxMinutes) {
  const project = canonicalRoot(root);
  const grant = readTrustStore(options).grants[`${keyPrefix}|${project}`];
  if (grant?.schema !== schema || grant.root !== project) return false;
  const start = Date.parse(grant.grantedAt);
  const end = Date.parse(grant.expiresAt);
  const now = Date.now();
  return start <= now && now < end && end - start <= maxMinutes * 60_000;
}

export function approveCredentialWrite(root, options = {}) {
  const minutes = Number(options.minutes ?? DEFAULT_CREDENTIAL_GRANT_MINUTES);
  if (!Number.isInteger(minutes) || minutes < 1 || minutes > MAX_CREDENTIAL_GRANT_MINUTES) {
    throw new Error(`--minutes must be an integer between 1 and ${MAX_CREDENTIAL_GRANT_MINUTES}`);
  }
  const canonRoot = canonicalRoot(root);
  return withTrustLock(() => {
    const store = readTrustStore(options);
    const key = `credential-write|${canonRoot}`;
    const now = Date.now();
    store.grants[key] = { schema: CREDENTIAL_WRITE_GRANT_SCHEMA, root: canonRoot, grantedAt: new Date(now).toISOString(), expiresAt: new Date(now + minutes * 60_000).toISOString() };
    writePrivateAtomic(options.file || trustStorePath(options), JSON.stringify(store, null, 2) + "\n");
    return store.grants[key];
  }, options);
}

export function hasCredentialWriteGrant(root, options = {}) {
  return readGrant(root, "credential-write", CREDENTIAL_WRITE_GRANT_SCHEMA, options, MAX_CREDENTIAL_GRANT_MINUTES);
}

/**
 * Short-lived, explicit human grant allowing `orchestrate record --resolve-block`
 * to release a human-held task in one orchestration workspace. Written by
 * `craft-trust approve-block --root <workspace>` run by the user in a terminal.
 */
export function approveBlockRelease(root, options = {}) {
  const minutes = Number(options.minutes ?? DEFAULT_BLOCK_RELEASE_GRANT_MINUTES);
  if (!Number.isInteger(minutes) || minutes < 1 || minutes > MAX_GRANT_MINUTES) {
    throw new Error(`--minutes must be an integer between 1 and ${MAX_GRANT_MINUTES}`);
  }
  const canonRoot = canonicalRoot(root);
  return withTrustLock(() => {
    const store = readTrustStore(options);
    const key = `block-release|${canonRoot}`;
    const now = Date.now();
    store.grants[key] = { schema: BLOCK_RELEASE_GRANT_SCHEMA, root: canonRoot, grantedAt: new Date(now).toISOString(), expiresAt: new Date(now + minutes * 60_000).toISOString() };
    writePrivateAtomic(options.file || trustStorePath(options), JSON.stringify(store, null, 2) + "\n");
    return store.grants[key];
  }, options);
}

export function hasBlockReleaseGrant(root, options = {}) {
  return readGrant(root, "block-release", BLOCK_RELEASE_GRANT_SCHEMA, options, MAX_GRANT_MINUTES);
}

export const TRUST_KINDS = Object.freeze([
  "lsp",
  "craft-config",
  "verify-commands",
  "review-endpoint",
  "quality-gate",
  "datasec-custom-rules",
]);

// Bind the parsed command plan as well as the files that select runners and package scripts.
export function commandDigest(root, kind, plan, files = []) {
  const inputs = ["package.json", "pom.xml", "gradlew", "build.gradle", "build.gradle.kts", "go.mod", "pyproject.toml", "pytest.ini", ".super-code/policy.json"];
  const paths = [...inputs.map((name) => path.join(root, name)), ...files].filter((file) => fs.existsSync(file));
  return digestValue({ kind, plan, inputs: digestFiles(paths) });
}

export function reviewDigest(config) {
  return digestValue({ review: config.review, file: digestFiles([config.sourcePath]) });
}

export function cliMain(argv, inspectDigest) {
  const [cmd, ...args] = argv;
  const string = Object.freeze({ type: "string" });
  const { values: opt } = parseArgs({ args, options: {
    root: string, kind: string, digest: string, minutes: string, mode: string, "check-all-scripts": { type: "boolean" },
  } });
  const root = path.resolve(opt.root || process.cwd());
  if (cmd === "list") return readTrustStore();
  if (cmd === "approve-policy") return approvePolicyEdit(root, { minutes: opt.minutes });
  if (cmd === "approve-credential") return approveCredentialWrite(root, { minutes: opt.minutes });
  if (cmd === "approve-block") return approveBlockRelease(root, { minutes: opt.minutes });
  if (cmd === "trust") return recordTrust(opt.kind, root, opt.digest);
  if (cmd === "revoke") return revokeTrust(opt.kind, root, opt.digest);
  if (cmd === "digest") {
    const kind = normalizeKind(opt.kind);
    const digest = inspectDigest(root, kind, opt.mode || "all", opt["check-all-scripts"] === true);
    if (!digest) throw new Error(`No ${kind} configuration found for this project and mode`);
    return { root: canonicalRoot(root), kind, digest, trusted: isTrusted(kind, root, digest).trusted };
  }
  throw new Error("Usage: craft-trust list | digest --kind KIND [--mode MODE] [--check-all-scripts] | trust --kind KIND --digest sha256:... | revoke --kind KIND [--digest sha256:...] | approve-policy [--minutes 1..60] [--root DIR] | approve-credential [--minutes 1..240] [--root DIR] | approve-block [--minutes 1..60] [--root DIR]");
}

// This module never runs a CLI on import: bundlers hoist imported modules above the
// importer body, so an import-time side effect would also fire inside other CLIs.
// Use shared/trust-cli.mjs (shipped as bin/craft-trust.mjs) to run the CLI.
