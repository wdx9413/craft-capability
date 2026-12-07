/**
 * Shared helpers for the Super Code quality gates.
 *
 * Zero dependencies. Commands come from the project's own policy and are
 * executed through the platform shell; they are trusted project configuration,
 * not untrusted input.
 */
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

export function readJson(filePath) {
  try {
    return JSON.parse(fs.readFileSync(filePath, "utf8"));
  } catch {
    return null;
  }
}

export function writeJson(filePath, value) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, JSON.stringify(value, null, 2) + "\n");
}

export function truncate(text, max = 4000) {
  const value = String(text || "");
  return value.length <= max ? value : `${value.slice(0, max)}\n…[truncated]`;
}

export function readPolicy(root) {
  return readJson(path.join(root, ".super-code", "policy.json"));
}

export function isPlaceholder(command) {
  return typeof command !== "string" || !command.trim() || command.trim().startsWith("#");
}

/** Run one shell command with a timeout and bounded output. */
export function runShell(command, options = {}) {
  const cwd = options.cwd || process.cwd();
  const timeout = options.timeout || 120000;
  const env = options.env || process.env;
  const started = Date.now();
  // Passing the whole command with shell:true lets Node build the correct
  // platform invocation; passing it as an argv element breaks cmd.exe quoting.
  const result = spawnSync(command, {
    shell: true,
    cwd,
    timeout,
    env,
    encoding: "utf8",
    maxBuffer: 8 * 1024 * 1024,
    windowsHide: true,
  });
  const duration = Date.now() - started;
  const exitCode = result.error ? 1 : result.status === null ? 1 : result.status;
  return {
    command,
    exit_code: exitCode,
    duration_ms: duration,
    stdout: truncate(result.stdout),
    stderr: truncate(result.stderr),
    error: result.error ? String(result.error.message) : null,
  };
}

export function globToRegExp(glob) {
  const escaped = String(glob)
    .replace(/[.+^${}()|[\]\\]/g, "\\$&")
    .replace(/\*\*/g, "\u0000")
    .replace(/\*/g, "[^/]*")
    .replace(/\u0000/g, ".*");
  return new RegExp(`^${escaped}$`);
}

export function matchesGlob(file, glob) {
  return globToRegExp(glob).test(file.split(path.sep).join("/"));
}

export function walkFiles(root, options = {}) {
  const ignore = new Set([".git", "node_modules", ".craft_data", "dist", "build", ".venv", "__pycache__"]);
  const files = [];
  const stack = [root];
  while (stack.length) {
    const current = stack.pop();
    let entries;
    try {
      entries = fs.readdirSync(current, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (ignore.has(entry.name)) continue;
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) stack.push(full);
      else if (entry.isFile()) files.push(full);
    }
  }
  return files;
}

export function relativePath(root, file) {
  return path.relative(root, file).split(path.sep).join("/");
}

export function nowIso() {
  return new Date().toISOString();
}

/** Simple ISO timestamp age in days; null when unparseable. */
export function ageDays(iso, now = Date.now()) {
  const time = Date.parse(iso);
  if (!Number.isFinite(time)) return null;
  return (now - time) / 86400000;
}
