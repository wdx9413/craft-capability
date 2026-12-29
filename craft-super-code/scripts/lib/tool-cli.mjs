import fs from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";
import { execFileSync } from "node:child_process";
import { recordTrace } from "craft-common-base/trace";
import { resolveRuntimeTmpDir } from "./runtime-paths.mjs";

export function requireInput(condition, message) {
  if (!condition) throw Object.assign(new Error(message), { exitCode: 2 });
}
export async function runTool(name, strings, flags, handler) {
  const start = performance.now();
  let root = process.cwd();
  let result;
  try {
    const options = {};
    for (const key of ["root", "task-id", ...strings]) options[key] = { type: "string" };
    for (const key of ["json", "help", ...flags]) options[key] = { type: "boolean" };
    const { values, positionals } = parseArgs({ options, allowPositionals: true });
    root = fs.realpathSync(values.root || root);
    const git = (...args) => execFileSync("git", args, { cwd: root, encoding: "utf8", timeout: 30000,
      stdio: ["ignore","pipe","pipe"], maxBuffer: 16 * 1024 * 1024 }).trimEnd();
    const resolveRef = ref => git("rev-parse", "--verify", "--end-of-options", ref + "^{commit}");
    result = await handler({ root, git, resolveRef, args: positionals, opts: values });
    process.exitCode = result.code ?? 0;
    process.stdout.write((values.json ? JSON.stringify(result) : result.text ?? JSON.stringify(result, null, 2)) + "\n");
  } catch (error) {
    process.exitCode = error.exitCode ?? (error.code?.startsWith("ERR_PARSE_ARGS") ? 2 : 3);
    process.stderr.write(name + ": " + error.message + "\n");
  }
  // Do not count a successfully recorded observation again as a generic CLI event.
  if (name === 'delivery' && result?.recorded === true &&
      (result.runId || result.observation || result.decisionId)) return;
  recordTrace({ plugin: "craft-super-code", cmd: name, outcome: process.exitCode ? "error" : "ok",
    repoRoot: root,
    durationMs: performance.now() - start,
    metrics: {
      exit_code: process.exitCode,
      ...(result?.analysis?.performed ? { local_analyses: result.analysis.performed } : {}),
    } });
}

// Internal state only. User-supplied reports, staging paths and test names stay repository-scoped.
export function safeRuntimePath(root, file) {
  return safePath(resolveRuntimeTmpDir(root), file);
}

export function safePath(root, file) {
  const full = path.resolve(root, file);
  const rel = path.relative(root, full);
  requireInput(rel && !rel.startsWith("..") && !path.isAbsolute(rel) && !rel.split(path.sep).some(p => p.toLowerCase() === '.git'), "unsafe path");
  let cursor = root;
  for (const part of rel.split(path.sep)) {
    cursor = path.join(cursor, part);
    requireInput(!fs.lstatSync(cursor, { throwIfNoEntry: false })?.isSymbolicLink(), "symlink not allowed");
  }
  return full;
}
