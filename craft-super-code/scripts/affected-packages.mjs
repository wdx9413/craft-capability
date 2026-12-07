#!/usr/bin/env node
/**
 * affected-packages.mjs — map changed files to workspace packages and their
 * transitive dependents.
 *
 * Supports package.json workspaces, pnpm-workspace.yaml and lerna.json.
 * Read-only: it does not run tests or install anything.
 *
 * Usage:
 *   node scripts/affected-packages.mjs [--root DIR] [--base REF]
 *                                      [--changed a,b] [--json] [--help]
 *
 * Exit codes: 0 ok, 2 usage/IO.
 */
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { globToRegExp, readJson, relativePath, walkFiles } from "./lib/quality.mjs";

class UsageError extends Error {}

function usage() {
  return `affected-packages.mjs — changed files -> workspace packages -> dependents

Usage:
  node scripts/affected-packages.mjs [options]

Options:
  --root DIR     Project root (default: current directory)
  --base REF     Git base for changed files (default: HEAD~1)
  --changed a,b  Use these files instead of a git diff
  --json         Print JSON
  --help         Show this help

Exit codes: 0 ok, 2 usage/IO.`;
}

function parseArgs(argv) {
  const args = { root: process.cwd(), base: "HEAD~1", changed: null, json: false, help: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    switch (arg) {
      case "--root": args.root = argv[++i]; if (!args.root) throw new UsageError("--root requires a value"); break;
      case "--base": args.base = argv[++i]; if (!args.base) throw new UsageError("--base requires a value"); break;
      case "--changed": args.changed = argv[++i].split(",").map((f) => f.trim()).filter(Boolean); if (!args.changed.length) throw new UsageError("--changed requires a value"); break;
      case "--json": args.json = true; break;
      case "--help": case "-h": args.help = true; break;
      default:
        if (arg.startsWith("-")) throw new UsageError(`unknown option: ${arg}`);
        throw new UsageError(`unexpected argument: ${arg}`);
    }
  }
  return args;
}

function workspacePatterns(root) {
  const patterns = [];
  const pkg = readJson(path.join(root, "package.json"));
  if (pkg) {
    if (Array.isArray(pkg.workspaces)) patterns.push(...pkg.workspaces);
    else if (pkg.workspaces && Array.isArray(pkg.workspaces.packages)) patterns.push(...pkg.workspaces.packages);
  }
  const pnpm = path.join(root, "pnpm-workspace.yaml");
  if (fs.existsSync(pnpm)) {
    const text = fs.readFileSync(pnpm, "utf8");
    const section = text.split(/^packages\s*:/m)[1];
    if (section) {
      for (const line of section.split(/\r?\n/)) {
        if (/^\S/.test(line) && !line.startsWith("-")) break;
        const match = line.match(/^\s*-\s*['"]?([^'"#]+?)['"]?\s*$/);
        if (match) patterns.push(match[1].trim());
      }
    }
  }
  const lerna = readJson(path.join(root, "lerna.json"));
  if (lerna && Array.isArray(lerna.packages)) patterns.push(...lerna.packages);
  return [...new Set(patterns)];
}

function discoverPackages(root, patterns) {
  const matchers = patterns.map((pattern) => globToRegExp(pattern));
  const packages = [];
  const manifests = walkFiles(root).filter((file) => path.basename(file) === "package.json");
  for (const manifest of manifests) {
    const dir = path.dirname(manifest);
    const rel = relativePath(root, dir);
    if (rel === "" || rel === ".") continue;
    if (matchers.length > 0 && !matchers.some((matcher) => matcher.test(rel))) continue;
    const pkg = readJson(manifest);
    if (!pkg || typeof pkg.name !== "string") continue;
    const deps = {
      ...(pkg.dependencies || {}),
      ...(pkg.devDependencies || {}),
      ...(pkg.peerDependencies || {}),
    };
    packages.push({ name: pkg.name, dir: rel, dependencies: Object.keys(deps) });
  }
  return packages.sort((left, right) => left.dir.localeCompare(right.dir));
}

function changedFiles(options, root) {
  if (options.changed) return options.changed;
  const diff = execFileSync("git", ["-C", root, "diff", "--name-only", "--no-color", options.base], {
    encoding: "utf8",
    maxBuffer: 16 * 1024 * 1024,
  });
  return diff.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
}

function main() {
  let options;
  try {
    options = parseArgs(process.argv.slice(2));
  } catch (err) {
    if (err instanceof UsageError) {
      console.error(`affected-packages: ${err.message}\n`);
      console.error(usage());
      process.exit(2);
    }
    throw err;
  }
  if (options.help) {
    console.log(usage());
    return;
  }

  const root = path.resolve(options.root);
  const patterns = workspacePatterns(root);
  if (patterns.length === 0) {
    console.error("affected-packages: no workspaces found (package.json workspaces / pnpm-workspace.yaml / lerna.json)");
    process.exit(2);
  }
  const packages = discoverPackages(root, patterns);
  let files;
  try {
    files = changedFiles(options, root);
  } catch (err) {
    console.error(`affected-packages: cannot read changed files: ${err && err.message ? err.message : err}`);
    process.exit(2);
  }

  const byDir = [...packages].sort((left, right) => right.dir.length - left.dir.length);
  const changed = new Map();
  for (const file of files) {
    const normalized = file.split(path.sep).join("/");
    const owner = byDir.find((pkg) => normalized === pkg.dir || normalized.startsWith(`${pkg.dir}/`));
    const key = owner ? owner.name : "(root)";
    const list = changed.get(key) || [];
    list.push(normalized);
    changed.set(key, list);
  }

  const byName = new Map(packages.map((pkg) => [pkg.name, pkg]));
  const dependents = new Map();
  for (const pkg of packages) {
    for (const dependency of pkg.dependencies) {
      if (!byName.has(dependency)) continue;
      const list = dependents.get(dependency) || [];
      list.push(pkg.name);
      dependents.set(dependency, list);
    }
  }

  const affected = new Set(changed.keys());
  const queue = [...affected];
  while (queue.length) {
    const name = queue.shift();
    for (const dependent of dependents.get(name) || []) {
      if (affected.has(dependent)) continue;
      affected.add(dependent);
      queue.push(dependent);
    }
  }

  const result = {
    schema: "super-code.affected-packages.v1",
    root,
    patterns,
    changed_files: files.length,
    changed_packages: [...changed.entries()].map(([name, list]) => ({ name, files: list })).sort((left, right) => left.name.localeCompare(right.name)),
    affected_packages: [...affected].sort(),
    packages: packages.map((pkg) => pkg.name),
  };

  if (options.json) console.log(JSON.stringify(result, null, 2));
  else {
    console.log(`affected-packages: ${files.length} changed file(s)`);
    for (const entry of result.changed_packages) console.log(`  CHANGED  ${entry.name} (${entry.files.length} file(s))`);
    console.log(`  AFFECTED ${result.affected_packages.join(", ") || "(none)"}`);
  }
}

try {
  main();
} catch (err) {
  if (err instanceof UsageError) {
    console.error(`affected-packages: ${err.message}\n`);
    console.error(usage());
    process.exit(2);
  }
  console.error(`affected-packages: unexpected error: ${err && err.stack ? err.stack : err}`);
  process.exit(2);
}