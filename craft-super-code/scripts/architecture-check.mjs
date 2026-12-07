#!/usr/bin/env node
/**
 * architecture-check.mjs — dependency-rule fitness function.
 *
 * Reads .super-code/architecture.json and checks imports in TS/JS, Python and
 * Java files against forbidden edges. Relative imports are resolved to
 * project-relative paths; package imports are matched as specifiers.
 *
 * Config (super-code.architecture.v1):
 * {
 *   "schema": "super-code.architecture.v1",
 *   "rules": [
 *     {"id": "ui-must-not-import-db", "from": ["src/ui/**"], "to": ["src/db/**"], "allow": false}
 *   ]
 * }
 *
 * Usage:
 *   node scripts/architecture-check.mjs [--root DIR] [--config FILE]
 *                                        [--json] [--help]
 *
 * Exit codes: 0 pass, 1 violations, 2 usage/IO.
 */
import fs from "node:fs";
import path from "node:path";
import { matchesGlob, readJson, relativePath, walkFiles } from "./lib/quality.mjs";

class UsageError extends Error {}

const SOURCE_EXTENSIONS = new Set([".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs", ".py", ".java"]);

function usage() {
  return `architecture-check.mjs — dependency-rule fitness function

Usage:
  node scripts/architecture-check.mjs [options]

Options:
  --root DIR     Project root (default: current directory)
  --config FILE  Rules file (default: <root>/.super-code/architecture.json)
  --json         Print JSON
  --help         Show this help

Exit codes: 0 pass, 1 violations, 2 usage/IO.`;
}

function parseArgs(argv) {
  const args = { root: process.cwd(), config: null, json: false, help: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    switch (arg) {
      case "--root": args.root = argv[++i]; if (!args.root) throw new UsageError("--root requires a value"); break;
      case "--config": args.config = argv[++i]; if (!args.config) throw new UsageError("--config requires a value"); break;
      case "--json": args.json = true; break;
      case "--help": case "-h": args.help = true; break;
      default:
        if (arg.startsWith("-")) throw new UsageError(`unknown option: ${arg}`);
        throw new UsageError(`unexpected argument: ${arg}`);
    }
  }
  return args;
}

export function parseImports(file, text) {
  const imports = [];
  const ext = path.extname(file).toLowerCase();
  const lines = text.split(/\r?\n/);
  if (ext === ".py") {
    for (const [index, line] of lines.entries()) {
      let match = line.match(/^\s*from\s+([A-Za-z0-9_.]+)\s+import\b/);
      if (match) imports.push({ spec: match[1], line: index + 1 });
      match = line.match(/^\s*import\s+(.+)$/);
      if (match) {
        for (const part of match[1].split(",")) {
          const name = part.trim().split(/\s+as\s+/)[0].trim();
          if (name) imports.push({ spec: name, line: index + 1 });
        }
      }
    }
    return imports;
  }
  if (ext === ".java") {
    for (const [index, line] of lines.entries()) {
      const match = line.match(/^\s*import\s+(?:static\s+)?([A-Za-z0-9_.]+)\s*;/);
      if (match) imports.push({ spec: match[1], line: index + 1 });
    }
    return imports;
  }
  for (const [index, line] of lines.entries()) {
    let match = line.match(/^\s*(?:import|export)\s+(?:[^'"]*?\s+from\s+)?["']([^"']+)["']/);
    if (match) imports.push({ spec: match[1], line: index + 1 });
    match = line.match(/\brequire\s*\(\s*["']([^"']+)["']\s*\)/);
    if (match) imports.push({ spec: match[1], line: index + 1 });
  }
  return imports;
}

function resolveImport(root, file, spec) {
  if (spec.startsWith(".")) {
    const base = path.resolve(path.dirname(path.join(root, file)), spec);
    const candidates = [base, `${base}.ts`, `${base}.tsx`, `${base}.js`, `${base}.jsx`, `${base}.py`, `${base}.java`, path.join(base, "index.ts"), path.join(base, "index.js")];
    for (const candidate of candidates) {
      if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
        return relativePath(root, candidate);
      }
    }
    return relativePath(root, base);
  }
  return spec;
}

function main() {
  let options;
  try {
    options = parseArgs(process.argv.slice(2));
  } catch (err) {
    if (err instanceof UsageError) {
      console.error(`architecture-check: ${err.message}\n`);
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
  const configPath = options.config ? path.resolve(options.config) : path.join(root, ".super-code", "architecture.json");
  const config = fs.existsSync(configPath) ? readJson(configPath) : null;
  if (!config || !Array.isArray(config.rules)) {
    console.error(`architecture-check: rules file not found or invalid: ${configPath}`);
    console.error('Create .super-code/architecture.json with {"schema":"super-code.architecture.v1","rules":[...]}');
    process.exit(2);
  }

  const files = walkFiles(root)
    .filter((file) => SOURCE_EXTENSIONS.has(path.extname(file).toLowerCase()))
    .map((file) => relativePath(root, file));
  const violations = [];
  let scanned = 0;

  for (const file of files) {
    const text = fs.readFileSync(path.join(root, file), "utf8");
    const imports = parseImports(file, text);
    if (imports.length === 0) continue;
    scanned += 1;
    for (const rule of config.rules) {
      if (!rule || !Array.isArray(rule.from) || !Array.isArray(rule.to) || rule.allow === true) continue;
      if (!rule.from.some((glob) => matchesGlob(file, glob))) continue;
      for (const item of imports) {
        const target = resolveImport(root, file, item.spec);
        if (rule.to.some((glob) => matchesGlob(target, glob) || matchesGlob(item.spec, glob))) {
          violations.push({
            rule: rule.id || "(unnamed)",
            file,
            line: item.line,
            import: item.spec,
            target,
          });
        }
      }
    }
  }

  const report = {
    schema: "super-code.architecture.v1",
    root,
    config: path.relative(root, configPath).split(path.sep).join("/"),
    scanned_files: scanned,
    rules: config.rules.length,
    violations,
    ok: violations.length === 0,
  };

  if (options.json) console.log(JSON.stringify(report, null, 2));
  else {
    console.log(`architecture-check: ${scanned} file(s), ${config.rules.length} rule(s)`);
    for (const violation of violations) {
      console.log(`  VIOLATION ${violation.rule} ${violation.file}:${violation.line} -> ${violation.import} (${violation.target})`);
    }
    console.log(`Summary: ${violations.length} violation(s) — ${report.ok ? "PASS" : "FAIL"}`);
  }
  process.exitCode = report.ok ? 0 : 1;
}

try {
  main();
} catch (err) {
  if (err instanceof UsageError) {
    console.error(`architecture-check: ${err.message}\n`);
    console.error(usage());
    process.exit(2);
  }
  console.error(`architecture-check: unexpected error: ${err && err.stack ? err.stack : err}`);
  process.exit(2);
}