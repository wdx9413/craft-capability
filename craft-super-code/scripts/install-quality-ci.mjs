#!/usr/bin/env node
/**
 * install-quality-ci.mjs — vendor the quality scripts into a project and wire
 * CI plus git hooks.
 *
 * The pack is distributed as a plugin, which CI cannot always load. This
 * script copies the zero-dependency quality scripts into `.super-code/ci/`,
 * writes a GitHub Actions workflow, and installs pre-commit/pre-push hooks.
 * It never overwrites an existing hook or workflow without --force.
 *
 * Usage:
 *   node scripts/install-quality-ci.mjs [--root DIR] [--force] [--dry-run]
 *                                        [--json] [--help]
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

class UsageError extends Error {}

const HERE = path.dirname(fileURLToPath(import.meta.url));

const SCRIPTS = [
  "quality-gates.mjs",
  "ddl-check.mjs",
  "quality-budget.mjs",
  "coverage-gate.mjs",
  "flaky-quarantine.mjs",
  "test-quality-check.mjs",
  "mutation-gate.mjs",
  "architecture-check.mjs",
  "docs-drift.mjs",
  "review-report.mjs",
  "quality-trend.mjs",
  "learnings-aggregate.mjs",
  "reviewer-calibration.mjs",
  "affected-packages.mjs",
];

const WORKFLOW = `name: super-code-quality

on:
  pull_request:
  push:
    branches: [main]

jobs:
  quality:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
        with:
          # coverage-gate and other diff-based checks need history.
          fetch-depth: 0
      - uses: actions/setup-node@v4
        with:
          node-version: "24"
      - name: DDL conventions on changed SQL
        run: |
          # 本地 hook 可被 --no-verify 绕过，CI 才是权威。
          if [ -f .super-code/ci/ddl-check.mjs ]; then
            base="origin/\${GITHUB_BASE_REF:-main}"
            if git rev-parse --verify "$base" >/dev/null 2>&1; then
              node .super-code/ci/ddl-check.mjs --root . --base "$base"
            else
              echo "ddl-check: base ref $base unavailable; skipping (not a pass)"
            fi
          fi
      - name: Quality gates
        run: |
          if [ -f .super-code/policy.json ]; then
            node .super-code/ci/quality-gates.mjs --mode all --check --report .super-code/quality-report.json
          else
            echo "no .super-code/policy.json; run init-policy.mjs first"
          fi
      - name: Quality budget
        run: |
          if [ -f .super-code/quality-budget.json ]; then
            node .super-code/ci/quality-budget.mjs
          fi
      - name: Architecture rules
        run: |
          if [ -f .super-code/architecture.json ]; then
            node .super-code/ci/architecture-check.mjs --check
          fi
      - name: Docs drift
        run: |
          if [ -f CONTEXT.md ] || [ -d docs ]; then
            node .super-code/ci/docs-drift.mjs --strict
          fi
`;

function usage() {
  return `install-quality-ci.mjs — vendor quality scripts, CI and git hooks

Usage:
  node scripts/install-quality-ci.mjs [options]

Options:
  --root DIR   Project root (default: current directory)
  --force      Overwrite existing hooks/workflow (existing files are backed up)
  --dry-run    Print actions without writing
  --json       Print a JSON summary
  --help       Show this help

Exit codes: 0 installed (or dry-run), 1 refused/write failure, 2 usage/IO.`;
}

function parseArgs(argv) {
  const args = { root: process.cwd(), force: false, dryRun: false, json: false, help: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    switch (arg) {
      case "--root": args.root = argv[++i]; if (!args.root) throw new UsageError("--root requires a value"); break;
      case "--force": args.force = true; break;
      case "--dry-run": args.dryRun = true; break;
      case "--json": args.json = true; break;
      case "--help": case "-h": args.help = true; break;
      default:
        if (arg.startsWith("-")) throw new UsageError(`unknown option: ${arg}`);
        throw new UsageError(`unexpected argument: ${arg}`);
    }
  }
  return args;
}

function ensureDir(dir, dryRun) {
  if (!dryRun) fs.mkdirSync(dir, { recursive: true });
}

function backup(file, dryRun) {
  if (!fs.existsSync(file)) return null;
  const backupPath = `${file}.bak-${Date.now()}`;
  if (!dryRun) fs.copyFileSync(file, backupPath);
  return backupPath;
}

function writeFile(file, content, options) {
  if (options.dryRun) return { file, action: fs.existsSync(file) ? "would-overwrite" : "would-write" };
  fs.mkdirSync(path.dirname(file), { recursive: true });
  if (fs.existsSync(file) && !options.force) return { file, action: "skipped-existing" };
  const backupPath = fs.existsSync(file) ? backup(file, false) : null;
  fs.writeFileSync(file, content);
  return { file, action: backupPath ? "overwritten" : "written", backup: backupPath };
}

function hookScript(mode) {
  // pre-commit：fast 质量门；若本次暂存了 SQL，先跑 DDL 规范扫描（硬拦截）。
  // pre-push：full 质量门。DDL 检查只在 pre-commit 做一次，避免 push 时重复。
  const ddlStep = mode === "fast"
    ? `# 暂存的 SQL 先过 DDL 规范扫描（无 SQL 时脚本自身 exit 0）。
if [ -f .super-code/ci/ddl-check.mjs ]; then
  node .super-code/ci/ddl-check.mjs --staged --root . || exit 1
fi
`
    : "";
  return `#!/bin/sh
# Installed by Super Code. Remove this file to disable.
${ddlStep}exec node .super-code/ci/quality-gates.mjs --mode ${mode} --check
`;
}

function main() {
  let options;
  try {
    options = parseArgs(process.argv.slice(2));
  } catch (err) {
    if (err instanceof UsageError) {
      console.error(`install-quality-ci: ${err.message}\n`);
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
  if (!fs.existsSync(root) || !fs.statSync(root).isDirectory()) {
    console.error(`install-quality-ci: project root not found: ${root}`);
    process.exit(2);
  }

  const actions = [];
  const ciDir = path.join(root, ".super-code", "ci");
  const libDir = path.join(ciDir, "lib");
  ensureDir(libDir, options.dryRun);

  for (const name of SCRIPTS) {
    const source = path.join(HERE, name);
    if (!fs.existsSync(source)) continue;
    const target = path.join(ciDir, name);
    if (options.dryRun) actions.push({ file: target, action: "would-copy" });
    else {
      fs.mkdirSync(ciDir, { recursive: true });
      fs.copyFileSync(source, target);
      actions.push({ file: target, action: "copied" });
    }
  }
  const libSource = path.join(HERE, "lib", "quality.mjs");
  if (fs.existsSync(libSource)) {
    const target = path.join(libDir, "quality.mjs");
    if (options.dryRun) actions.push({ file: target, action: "would-copy" });
    else {
      fs.mkdirSync(libDir, { recursive: true });
      fs.copyFileSync(libSource, target);
      actions.push({ file: target, action: "copied" });
    }
  }

  const workflow = path.join(root, ".github", "workflows", "super-code.yml");
  actions.push(writeFile(workflow, WORKFLOW, options));

  const gitDir = path.join(root, ".git");
  if (fs.existsSync(gitDir)) {
    const hooksDir = path.join(gitDir, "hooks");
    ensureDir(hooksDir, options.dryRun);
    for (const [name, mode] of [["pre-commit", "fast"], ["pre-push", "full"]]) {
      const hook = path.join(hooksDir, name);
      const result = writeFile(hook, hookScript(mode), options);
      actions.push(result);
      if (!options.dryRun && result.action !== "skipped-existing") {
        try {
          fs.chmodSync(hook, 0o755);
        } catch {
          // Windows may not support chmod; Git for Windows still runs hooks.
        }
      }
    }
  } else {
    actions.push({ file: path.join(root, ".git"), action: "skipped-no-git" });
  }

  const summary = {
    ok: true,
    root,
    dryRun: options.dryRun,
    actions,
    next: [
      "Review .github/workflows/super-code.yml and .git/hooks/*",
      "Add .super-code/quality-budget.json if you want metric ratchets",
      "Commit .super-code/ci/ and the workflow",
    ],
  };
  if (options.json) console.log(JSON.stringify(summary, null, 2));
  else {
    console.log(`install-quality-ci: ${root}${options.dryRun ? " (dry-run)" : ""}`);
    for (const action of actions) console.log(`  ${action.action.padEnd(18)} ${path.relative(root, action.file) || action.file}`);
    console.log("\nNext:");
    for (const line of summary.next) console.log(`  - ${line}`);
  }
}

try {
  main();
} catch (err) {
  console.error(`install-quality-ci: unexpected error: ${err && err.stack ? err.stack : err}`);
  process.exit(2);
}