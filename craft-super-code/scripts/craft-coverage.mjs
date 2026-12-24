#!/usr/bin/env node
/**
 * craft-coverage — Diff-scoped executable line & branch coverage gate (default 100% / 100%).
 *
 * Parses LCOV (JS/TS/Node), Cobertura XML (Python), or JaCoCo XML (Java),
 * intersects with changed lines from `git diff --unified=0 <base>` (plus optional
 * untracked files), persists `.craft/tmp/coverage-last.json` for `stop-gate`,
 * and fails with exact uncovered line & branch locations when below threshold.
 */
import { marketplaceBuild } from './lib/marketplace-build.mjs';
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { recordTrace } from "craft-common-base/trace";
import { isInternalMetaPath, classifyChangedFiles, computeTargetFingerprint } from './lib/diff-fingerprint.mjs';
import { projectPolicy } from './lib/project-policy.mjs';
import { meetsThreshold, readTaskState, recordTaskEvidence } from './lib/task-state.mjs';

class UsageError extends Error {}

function normalizePath(p) {
  return String(p).replace(/\\/gu, "/").replace(/^\.\//u, "");
}

function getOrCreateFileCov(map, file) {
  const key = normalizePath(file);
  let rec = map.get(key);
  if (!rec) {
    rec = { lines: new Map(), branches: [] };
    map.set(key, rec);
  }
  return rec;
}

export function parseLcov(text) {
  const map = new Map();
  let cur = null;
  for (const line of String(text).split(/\r?\n/u)) {
    if (line.startsWith("SF:")) {
      cur = getOrCreateFileCov(map, line.slice(3).trim());
    } else if (cur && line.startsWith("DA:")) {
      const [ln, hits] = line.slice(3).split(",").map(Number);
      cur.lines.set(ln, (cur.lines.get(ln) || 0) + hits);
    } else if (cur && line.startsWith("BRDA:")) {
      const [lnRaw, block, branch, hitsRaw] = line.slice(5).split(",");
      cur.branches.push({
        line: Number(lnRaw),
        id: `${block}:${branch}`,
        hits: hitsRaw === "-" ? 0 : Number(hitsRaw),
      });
    } else if (line === "end_of_record") {
      cur = null;
    }
  }
  return map;
}

export function parseCobertura(xml) {
  const map = new Map();
  const classRe = /<class\b[^>]*\bfilename="([^"]+)"[^>]*>([\s\S]*?)<\/class>/gu;
  let cls;
  while ((cls = classRe.exec(String(xml))) !== null) {
    const rec = getOrCreateFileCov(map, cls[1]);
    const lineRe = /<line\b([^>]+)\/?>/gu;
    let lnMatch;
    while ((lnMatch = lineRe.exec(cls[2])) !== null) {
      const attrs = lnMatch[1];
      const num = /number="(\d+)"/u.exec(attrs);
      const hits = /hits="(\d+)"/u.exec(attrs);
      if (!num || !hits) continue;
      const lineNo = Number(num[1]);
      rec.lines.set(lineNo, (rec.lines.get(lineNo) || 0) + Number(hits[1]));
      const cond = /condition-coverage="[^"]*\((\d+)\/(\d+)\)"/u.exec(attrs);
      if (cond) {
        const covered = Number(cond[1]);
        const total = Number(cond[2]);
        for (let idx = 0; idx < total; idx += 1) {
          rec.branches.push({ line: lineNo, id: `c${idx}`, hits: idx < covered ? 1 : 0 });
        }
      }
    }
  }
  return map;
}

export function parseJacoco(xml) {
  const map = new Map();
  const pkgRe = /<package\b[^>]*\bname="([^"]*)"[^>]*>([\s\S]*?)<\/package>/gu;
  let pkg;
  while ((pkg = pkgRe.exec(String(xml))) !== null) {
    const pkgName = pkg[1];
    const srcRe = /<sourcefile\b[^>]*\bname="([^"]+)"[^>]*>([\s\S]*?)<\/sourcefile>/gu;
    let src;
    while ((src = srcRe.exec(pkg[2])) !== null) {
      const file = pkgName ? `${pkgName}/${src[1]}` : src[1];
      const rec = getOrCreateFileCov(map, file);
      const lineRe = /<line\b[^>]*\bnr="(\d+)"[^>]*\bmi="(\d+)"[^>]*\bci="(\d+)"[^>]*\bmb="(\d+)"[^>]*\bcb="(\d+)"/gu;
      let ln;
      while ((ln = lineRe.exec(src[2])) !== null) {
        const lineNo = Number(ln[1]);
        const coveredInstr = Number(ln[3]);
        const missedBr = Number(ln[4]);
        const coveredBr = Number(ln[5]);
        rec.lines.set(lineNo, (rec.lines.get(lineNo) || 0) + coveredInstr);
        const totalBr = missedBr + coveredBr;
        for (let idx = 0; idx < totalBr; idx += 1) {
          rec.branches.push({ line: lineNo, id: `b${idx}`, hits: idx < coveredBr ? 1 : 0 });
        }
      }
    }
  }
  return map;
}

export function parseCoveragePyJson(text) {
  const map = new Map();
  const data = JSON.parse(text);
  for (const [file, info] of Object.entries(data.files || {})) {
    const rec = getOrCreateFileCov(map, file);
    for (const ln of info.executed_lines || []) rec.lines.set(Number(ln), 1);
    for (const ln of info.missing_lines || []) rec.lines.set(Number(ln), 0);
    for (const [from, to] of info.executed_branches || []) rec.branches.push({ line: Number(from), id: `${from}->${to}`, hits: 1 });
    for (const [from, to] of info.missing_branches || []) rec.branches.push({ line: Number(from), id: `${from}->${to}`, hits: 0 });
  }
  return map;
}

export function mergeCoverageMaps(target, source) {
  for (const [file, rec] of source) {
    const dst = getOrCreateFileCov(target, file);
    for (const [ln, hits] of rec.lines) dst.lines.set(ln, (dst.lines.get(ln) || 0) + hits);
    const brIndex = new Map(dst.branches.map((b, i) => [`${b.line}:${b.id}`, i]));
    for (const br of rec.branches) {
      const key = `${br.line}:${br.id}`;
      const idx = brIndex.get(key);
      if (idx === undefined) {
        brIndex.set(key, dst.branches.length);
        dst.branches.push({ ...br });
      } else if (br.hits > dst.branches[idx].hits) {
        dst.branches[idx].hits = br.hits;
      }
    }
  }
  return target;
}

const COV_SKIP_DIRS = new Set([".git", "node_modules", ".worktrees", ".scratch", ".craft", ".super-code", "dist", "build"]);

/** Discover multi-module JaCoCo / LCOV / Cobertura / coverage.py reports inside `root`. */
export function discoverCoverageReports(root, limit = 60) {
  const found = [];
  const walk = (dir) => {
    if (found.length >= limit) return;
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      if (found.length >= limit) return;
      if (COV_SKIP_DIRS.has(e.name)) continue;
      const full = path.join(dir, e.name);
      if (e.isDirectory()) {
        walk(full);
      } else {
        const rel = normalizePath(path.relative(root, full));
        if (/(?:^|\/)target\/site\/jacoco\/jacoco\.xml$/u.test(rel)
            || /(?:^|\/)coverage\/lcov\.info$/u.test(rel)
            || /(?:^|\/)lcov\.info$/u.test(rel)
            || /(?:^|\/)coverage\.xml$/u.test(rel)) {
          found.push(full);
        }
      }
    }
  };
  walk(root);
  return found.sort();
}

export function detectCoverageFormat(text) {
  const head = String(text).trimStart().slice(0, 200);
  if (head.startsWith("TN:") || /^SF:/mu.test(text)) return "lcov";
  if (/<coverage\b/u.test(head)) return "cobertura";
  if (/<report\b/u.test(head)) return "jacoco";
  if (head.startsWith("{")) {
    try {
      const parsed = JSON.parse(text);
      if (parsed && typeof parsed.files === "object" && parsed.files !== null) return "coveragepy-json";
    } catch {
      // invalid JSON
    }
  }
  return "unknown";
}

export function parseChangedLines(diffText) {
  const changed = new Map();
  let current = null;
  for (const line of String(diffText).split(/\r?\n/u)) {
    if (line.startsWith("+++ ")) {
      const val = line.slice(4).trim();
      current = val === "/dev/null" ? null : normalizePath(val.replace(/^b\//u, ""));
      continue;
    }
    if (!current) continue;
    const hunk = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/u.exec(line);
    if (!hunk) continue;
    const start = Number(hunk[1]);
    const count = hunk[2] === undefined ? 1 : Number(hunk[2]);
    let set = changed.get(current);
    if (!set) {
      set = new Set();
      changed.set(current, set);
    }
    for (let offset = 0; offset < count; offset += 1) set.add(start + offset);
  }
  return changed;
}

function lookupFileCoverage(covMap, relFile) {
  const norm = normalizePath(relFile);
  if (covMap.has(norm)) return covMap.get(norm);
  for (const [key, rec] of covMap) {
    if (key.endsWith(`/${norm}`) || norm.endsWith(`/${key}`)) return rec;
  }
  return null;
}

export function evaluateDiffCoverage(covMap, changedMap, { lineThreshold = 100, branchThreshold = 100 } = {}) {
  let lineTotal = 0;
  let lineCovered = 0;
  let branchTotal = 0;
  let branchCovered = 0;
  const uncoveredLines = [];
  const uncoveredBranches = [];

  for (const [file, changedLines] of changedMap) {
    const rec = lookupFileCoverage(covMap, file);
    if (!rec) continue;
    for (const [ln, hits] of [...rec.lines.entries()].sort((a, b) => a[0] - b[0])) {
      if (!changedLines.has(ln)) continue;
      lineTotal += 1;
      if (hits > 0) lineCovered += 1;
      else uncoveredLines.push({ file, line: ln });
    }
    for (const br of rec.branches) {
      if (!changedLines.has(br.line)) continue;
      branchTotal += 1;
      if (br.hits > 0) branchCovered += 1;
      else uncoveredBranches.push({ file, line: br.line, branch: br.id });
    }
  }

  const lineRate = lineTotal === 0 ? 100 : Math.round((lineCovered / lineTotal) * 10000) / 100;
  const branchRate = branchTotal === 0 ? 100 : Math.round((branchCovered / branchTotal) * 10000) / 100;
  const ok = meetsThreshold(lineCovered, lineTotal, lineThreshold)
    && meetsThreshold(branchCovered, branchTotal, branchThreshold);

  return {
    ok,
    lineThreshold,
    branchThreshold,
    lines: { covered: lineCovered, total: lineTotal, rate: lineRate, uncovered: uncoveredLines },
    branches: { covered: branchCovered, total: branchTotal, rate: branchRate, uncovered: uncoveredBranches },
  };
}

function addUntrackedFiles(root, changedMap) {
  const out = execFileSync("git", ["-C", root, "ls-files", "--others", "--exclude-standard"], { encoding: "utf8" });
  for (const rel of out.split(/\r?\n/u).map((s) => s.trim()).filter(Boolean)) {
    if (isInternalMetaPath(rel)) continue;
    const abs = path.join(root, rel);
    const totalLines = fs.readFileSync(abs, "utf8").split(/\r?\n/u).length;
    const set = new Set();
    for (let i = 1; i <= totalLines; i += 1) set.add(i);
    changedMap.set(normalizePath(rel), set);
  }
}

export function parseCoverageArgs(argv) {
  const args = {
    coverage: null,
    root: process.cwd(),
    base: "HEAD",
    scope: "workspace",
    taskId: null,
    diff: null,
    includeUntracked: false,

    json: false,
    help: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--coverage") {
      const next = argv[++i];
      args.coverage = args.coverage ? `${args.coverage},${next}` : next;
    }
    else if (arg === '--marketplace-build') {
      const sha = argv[++i];
      if (args.marketplaceBuild || !/^[a-f0-9]{64}$/u.test(sha)) throw new UsageError('Expected one independent build digest');
      args.marketplaceBuild = sha;
    } else if (arg === '--root') args.root = argv[++i];
    else if (arg === "--base") args.base = argv[++i];
    else if (arg === "--scope") args.scope = argv[++i] || "";
    else if (arg === "--task-id") args.taskId = argv[++i] || null;
    else if (arg === "--diff") args.diff = argv[++i];
    else if (arg === "--include-untracked") args.includeUntracked = true;
    else if (arg === "--line-threshold") args.lineThreshold = Number(argv[++i]);
    else if (arg === "--branch-threshold") args.branchThreshold = Number(argv[++i]);
    else if (arg === "--json") args.json = true;
    else if (arg === "--help" || arg === "-h") args.help = true;
    else throw new UsageError(`unknown option: ${arg}`);
  }
  if (!args.help) {
    if (!args.coverage) throw new UsageError("--coverage is required");
    if (!["workspace", "staged", "commit"].includes(args.scope)) {
      throw new UsageError(`invalid --scope: ${args.scope}`);
    }
    if (!Number.isFinite(args.lineThreshold ?? 100) || args.lineThreshold < 0 || args.lineThreshold > 100) {
      throw new UsageError("--line-threshold must be 0..100");
    }
    if (!Number.isFinite(args.branchThreshold ?? 100) || args.branchThreshold < 0 || args.branchThreshold > 100) {
      throw new UsageError("--branch-threshold must be 0..100");
    }
  }
  return args;
}

export function runCoverageGate(options) {
  const started = performance.now();
  const root = path.resolve(options.root);
  const scope = options.scope || "workspace";
  const baseRef = options.base || "HEAD";
  const taskId = options.taskId || process.env.SC_TASK_ID || readTaskState(root).taskId || null;
  const beforeFp = computeTargetFingerprint(root, { scope, baseRef });

  const rawSpecs = Array.isArray(options.coverage)
    ? options.coverage
    : String(options.coverage || "").split(",").map((s) => s.trim()).filter(Boolean);
  const coveragePaths = rawSpecs.length === 1 && rawSpecs[0].toLowerCase() === "auto"
    ? discoverCoverageReports(root)
    : rawSpecs.map((spec) => path.resolve(root, spec));
  if (coveragePaths.length === 0) {
    return { exitCode: 2, text: `craft-coverage: no coverage reports discovered under ${root}` };
  }
  const missingReport = coveragePaths.find((p) => !fs.existsSync(p));
  if (missingReport) {
    return { exitCode: 2, text: `craft-coverage: coverage file not found: ${missingReport}` };
  }

  const covMap = new Map();
  const formats = new Set();
  for (const cp of coveragePaths) {
    const rawCov = fs.readFileSync(cp, "utf8");
    const fmt = detectCoverageFormat(rawCov);
    let part;
    if (fmt === "lcov") part = parseLcov(rawCov);
    else if (fmt === "cobertura") part = parseCobertura(rawCov);
    else if (fmt === "jacoco") part = parseJacoco(rawCov);
    else if (fmt === "coveragepy-json") part = parseCoveragePyJson(rawCov);
    else return { exitCode: 2, text: `craft-coverage: unsupported coverage format in ${cp} (expected lcov, Cobertura XML, JaCoCo XML, or coverage.py JSON)` };
    formats.add(fmt);
    mergeCoverageMaps(covMap, part);
  }
  const format = [...formats].join("+");

  const diffArgs = scope === "staged"
    ? ["-C", root, "diff", "--cached", "--unified=0", "--no-color", baseRef]
    : ["-C", root, "diff", "--unified=0", "--no-color", baseRef, ...(scope === "commit" ? ["HEAD"] : [])];
  const diffText = options.diff
    ? fs.readFileSync(path.resolve(root, options.diff), "utf8")
    : execFileSync("git", diffArgs, { encoding: "utf8", maxBuffer: 16 * 1024 * 1024 });
  const changed = parseChangedLines(diffText);
  if (!options.diff && (options.includeUntracked || taskId) && scope === "workspace") addUntrackedFiles(root, changed);

  // Stale coverage detection: warn if any merged report is older than the latest modified source file.
  let latestSourceMtime = 0;
  for (const relFile of changed.keys()) {
    const absFile = path.join(root, relFile);
    if (fs.existsSync(absFile)) {
      try {
        const m = fs.statSync(absFile).mtimeMs;
        if (m > latestSourceMtime) latestSourceMtime = m;
      } catch { /* ignore */ }
    }
  }
  const staleReports = [];
  if (latestSourceMtime > 0 && (rawSpecs[0]?.toLowerCase() === "auto" || coveragePaths.length > 1)) {
    for (const cp of coveragePaths) {
      try {
        if (fs.statSync(cp).mtimeMs + 2000 < latestSourceMtime) {
          staleReports.push(normalizePath(path.relative(root, cp)));
        }
      } catch { /* ignore */ }
    }
  }

  let generated;
  if (options.marketplaceBuild) {
    try {
      if (scope !== 'workspace' || options.diff) throw Error('Workspace only');
      generated = marketplaceBuild(root, options.marketplaceBuild, changed);
      for (const file of generated.files) changed.delete(file);
    } catch {
      return { exitCode: 2, text: 'Cannot verify generated plugin copies against the requested build' };
    }
  }
  const task = taskId ? readTaskState(root, { taskId }).task : null;
  const config = projectPolicy(root, task ? {} : options, task?.configuration);
  if (task?.configuration && JSON.stringify(config) !== JSON.stringify(task.configuration))
    return {exitCode:2,text:'Configuration changed. Replan before verification.'};
  const thresholds = task?.thresholds ?? config.thresholds;
  const evalRes = evaluateDiffCoverage(covMap, changed, thresholds);
  const afterFp = computeTargetFingerprint(root, { scope, baseRef });
  const mutatedDuringRun = Boolean(beforeFp.ok && afterFp.ok && beforeFp.digest !== afterFp.digest);
  const fileClasses = classifyChangedFiles(root, { fingerprint: afterFp });
  const missingFiles = fileClasses.executableFiles.filter(f=>changed.get(f)?.size && !lookupFileCoverage(covMap,f));
  let status;
  let ok = evalRes.ok;
  if (taskId && (options.diff || !beforeFp.ok || !afterFp.ok || missingFiles.length ||
      (fileClasses.requiresCoverage && !evalRes.lines.total && !evalRes.branches.total))) {
    status = "unverified";
    ok = false;
  } else if (mutatedDuringRun) {
    status = "unverified";
    ok = false;
  } else if (!evalRes.ok) {
    status = "fail";
  } else if (evalRes.lines.total === 0 && evalRes.branches.total === 0 && fileClasses.isPureDocs) {
    status = "not_applicable";
  } else {
    status = "pass";
  }

  const report = {
    schema: "super-code.coverage.v2",
    at: new Date().toISOString(),
    root,
    missingFiles,
    mergedFiles: coveragePaths.map((cp) => normalizePath(path.relative(root, cp))),
    ...(staleReports.length > 0 ? { staleReports } : {}),
    generated,
    format,
    base: options.diff ? null : baseRef,
    scope,
    baseSha: afterFp.baseSha,
    branch: afterFp.branch,
    beforeDigest: beforeFp.digest,
    afterDigest: afterFp.digest,
    diffHash: afterFp.ok ? afterFp.digest : null,
    targetStatus: afterFp.status,
    mutatedDuringRun,
    status,
    ...(taskId ? { taskId } : {}),
    ...evalRes,
    ok,
  };

  recordTaskEvidence(root, "coverage", report, { taskId });

  recordTrace({
    plugin: "craft-super-code",
    cmd: "coverage",
    outcome: report.ok ? "ok" : "fail",
    durationMs: performance.now() - started,
    repoRoot: root,
    metrics: {
      format,
      line_rate: report.lines.rate,
      branch_rate: report.branches.rate,
      line_total: report.lines.total,
      branch_total: report.branches.total,
    },
  });

  const mergedTag = coveragePaths.length > 1 ? ` [${coveragePaths.length} files merged]` : "";
  const lines = [
    `${report.ok ? "PASS" : "FAIL"} | diff-coverage (${format}${mergedTag}) lines=${report.lines.covered}/${report.lines.total} (${report.lines.rate}%) branches=${report.branches.covered}/${report.branches.total} (${report.branches.rate}%)`,
  ];
  for (const stale of staleReports) lines.push(`  STALE_COVERAGE | ${stale} is older than modified source file(s)`);
  for (const item of report.lines.uncovered.slice(0, 20)) lines.push(`  UNCOVERED_LINE | ${item.file}:${item.line}`);
  for (const item of report.branches.uncovered.slice(0, 20)) lines.push(`  UNCOVERED_BRANCH | ${item.file}:${item.line} [${item.branch}]`);
  return { exitCode: report.ok ? 0 : 1, report, text: lines.join("\n") };
}

export function main(argv = process.argv.slice(2)) {
  let options;
  try {
    options = parseCoverageArgs(argv);
  } catch (err) {
    process.stderr.write(`craft-coverage: ${err.message}\n`);
    return 2;
  }
  if (options.help) {
    process.stdout.write('Usage: craft-coverage --coverage FILE|a,b|auto [--root DIR] [--base HEAD] [--diff FILE] [--include-untracked] [--marketplace-build DIGEST] [--line-threshold 100] [--branch-threshold 100] [--json]\n');
    return 0;
  }
  const result = runCoverageGate(options);
  process.stdout.write(`${options.json && result.report ? JSON.stringify(result.report, null, 2) : result.text}\n`);
  return result.exitCode;
}

const invokedDirectly =
  Boolean(process.argv[1])
  && fs.existsSync(process.argv[1])
  && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)
  && path.basename(process.argv[1]) === "craft-coverage.mjs";
if (invokedDirectly) {
  process.exitCode = main();
}
