#!/usr/bin/env node
/**
 * craft-coverage — Diff-scoped executable line & branch coverage gate (normal 90% / 85%).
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
import { stripTypeScriptTypes } from 'node:module';
import { recordTrace } from "craft-common-base/trace";
import { isInternalMetaPath, classifyChangedFiles, computeTargetFingerprint } from './lib/diff-fingerprint.mjs';
import { coverageForPath, projectPolicy, coverageRisks } from './lib/project-policy.mjs';
import { coverageDecision, hasBehavior, meetsThreshold, readTaskEvidence, readTaskState, recordTaskEvidence, resolveCoverageBase } from './lib/task-state.mjs';
import { isTestFile } from './test-quality-check.mjs';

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
    } else if (cur && /^LF:\d+$/u.test(line)) {
      cur.lineCount = Number(line.slice(3));
    } else if (cur && /^BRF:\d+$/u.test(line)) {
      cur.branchCount = Number(line.slice(4));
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
  for (const rec of map.values()) {
    rec.lineData = rec.lineCount === undefined || rec.lineCount === rec.lines.size;
    rec.branchData = rec.branchCount === undefined ? rec.branches.length > 0 : rec.branchCount === rec.branches.length;
  }
  return map;
}

export function parseCobertura(xml) {
  const map = new Map();
  const classRe = /<class\b[^>]*\bfilename="([^"]+)"[^>]*>([\s\S]*?)<\/class>/gu;
  let cls;
  while ((cls = classRe.exec(String(xml))) !== null) {
    const rec = getOrCreateFileCov(map, cls[1]);
    rec.branchData = /\bbranches-valid="\d+"/u.test(xml) || /(?:branch="false"|condition-coverage=")/u.test(cls[2]);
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
      if (!cond && /\bbranch="true"/u.test(attrs)) rec.branchData = false;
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
      rec.branchData = true;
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
    rec.branchData = data.meta?.branch_coverage !== false && Array.isArray(info.executed_branches) && Array.isArray(info.missing_branches);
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
    dst.lineData = dst.lineData !== false && rec.lineData !== false;
    if (rec.lineCount !== undefined) dst.lineCount = dst.lineCount === undefined || dst.lineCount === rec.lineCount ? rec.lineCount : -1;
    dst.branchData = (dst.branchData ?? true) && rec.branchData;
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
  const matches = [...covMap.keys()].filter(key => key.endsWith(`/${norm}`) || norm.endsWith(`/${key}`));
  return matches.length === 1 ? covMap.get(matches[0]) : null;
}

// Node's mapped LCOV counts erased TypeScript declarations in LF, but omits their DA records.
// Check the entire file before accepting this discrepancy. Unmapped statements still block.
export function executableChanges(file, source, changedLines, rec, scope = 'workspace') {
  const raw = source.split(/\r?\n/u);
  let lines = raw;
  if (scope === 'workspace' && /\.[cm]?ts$/u.test(file) && rec && (rec.lineData === false || [...changedLines].some(ln => !rec.lines.has(ln)))) {
    try { lines = stripTypeScriptTypes(source).split(/\r?\n/u); }
    catch { return changedLines; }
  }
  const trivia = (line) => /^\s*(?:[{}];?|\/\/.*|\/\*.*\*\/)?\s*$/u.test(line) || (file.endsWith('.py') && /^\s*#/u.test(line));
  if (lines !== raw && rec.lineData === false && rec.lineCount === raw.length - Number(source.endsWith('\n')) &&
      lines.every((line, index) => rec.lines.has(index + 1) || trivia(line))) rec.lineData = true;
  return new Set([...changedLines].filter(ln => rec?.lines.has(ln) || lines[ln - 1] === undefined || !trivia(lines[ln - 1])));
}

export function evaluateDiffCoverage(covMap, changedMap, { lineThreshold = coverageRisks.normal.lineThreshold, branchThreshold = coverageRisks.normal.branchThreshold } = {}) {
  let lineTotal = 0;
  let lineCovered = 0;
  let branchTotal = 0;
  let branchCovered = 0;
  const uncoveredLines = [];
  const uncoveredBranches = [];
  const missingFiles = [], missingBranchData = [], missingLineData = [];
  const seen = new Map();
  for (const [file, changedLines] of changedMap) {
    if (!changedLines.size) continue;
    const rec = lookupFileCoverage(covMap, file);
    if (!rec || seen.has(rec)) {
      if (rec) missingFiles.push(seen.get(rec));
      missingFiles.push(file);
      continue;
    }
    seen.set(rec, file);
    if (!rec.branchData) missingBranchData.push(file);
    const before = lineTotal;
    for (const [ln, hits] of [...rec.lines.entries()].sort((a, b) => a[0] - b[0])) {
      if (!changedLines.has(ln)) continue;
      lineTotal += 1;
      if (hits > 0) lineCovered += 1;
      else uncoveredLines.push({ file, line: ln });
    }
    if (rec.lineData === false || before === lineTotal || [...changedLines].some(ln => !rec.lines.has(ln))) missingLineData.push(file);
    for (const br of rec.branches) {
      if (!changedLines.has(br.line)) continue;
      branchTotal += 1;
      if (br.hits > 0) branchCovered += 1;
      else uncoveredBranches.push({ file, line: br.line, branch: br.id });
    }
  }

  function metric(covered, total, threshold, uncovered, missing) {
    const status = missingFiles.length || missing.length ? 'unverified' : !total ? 'not_applicable'
      : meetsThreshold(covered, total, threshold) ? 'pass' : 'fail';
    return { covered, total, rate: total ? Math.round(covered / total * 10000) / 100 : null, status, uncovered };
  }
  const lines = metric(lineCovered, lineTotal, lineThreshold, uncoveredLines, missingLineData);
  const branches = metric(branchCovered, branchTotal, branchThreshold, uncoveredBranches, missingBranchData);
  const ok = [lines, branches].every(m => m.status === 'pass' || m.status === 'not_applicable');
  return { ok, lineThreshold, branchThreshold, lines, branches, missingFiles, missingLineData, missingBranchData };
}

function evaluatePolicy(covMap, changed, config) {
  const result = evaluateDiffCoverage(covMap, changed, config.thresholds);
  result.sources = config.sources;
  const groups = new Map();
  for (const [file, lines] of changed) {
    const policy = coverageForPath(config, file);
    const group = groups.get(policy.risk) ?? { ...policy, files: new Map() };
    group.files.set(file, lines);
    groups.set(policy.risk, group);
  }
  result.groups = [...groups.values()].map(({ files, thresholds, ...policy }) => ({
    ...policy, files: [...files.keys()], ...evaluateDiffCoverage(covMap, files, thresholds),
  }));
  if (result.groups.length === 1) {
    const { lineThreshold, branchThreshold, sources, risk } = result.groups[0];
    Object.assign(result, { lineThreshold, branchThreshold, sources, risk });
  }
  for (const key of ['lines', 'branches']) {
    if (result[key].status !== 'unverified' && result[key].total) {
      result[key].status = result.groups.some(group => group[key].status === 'fail') ? 'fail' : 'pass';
    }
  }
  result.ok = !result.missingFiles.length && result.groups.every(group => group.ok);
  return result;
}

function addUntrackedFiles(root, changedMap) {
  const out = execFileSync("git", ["-C", root, "ls-files", "-z", "--others", "--exclude-standard"], { encoding: "utf8" });
  for (const rel of out.split('\0').filter(Boolean)) {
    if (isInternalMetaPath(rel) || !classifyChangedFiles(root, { files: [rel] }).requiresCoverage) continue;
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
    else if (arg === '--coverage-risk') {
      args.coverageRisk = argv[++i];
      if (!Object.hasOwn(coverageRisks, args.coverageRisk)) throw new UsageError('invalid --coverage-risk');
    }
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
  const requestedTask = options.taskId || process.env.SC_TASK_ID;
  const taskState = readTaskState(root, { taskId: requestedTask });
  const taskId = requestedTask || taskState.taskId;
  const task = taskState.task;
  const ref = options.diff || baseRef === 'HEAD' ? 'HEAD' : resolveCoverageBase(root, baseRef);
  if (!ref) return { exitCode: 2, text: 'craft-coverage: invalid --base commit' };
  const beforeFp = computeTargetFingerprint(root, { scope, baseRef: ref });
  const baseSha = options.diff ? null : ref === 'HEAD' ? beforeFp.baseSha : ref;
  const baseMismatch = !options.diff && baseSha !== beforeFp.baseSha;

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

  const diff = (...args) => execFileSync('git', ['-C', root, '-c', 'core.quotePath=false', 'diff', '--no-ext-diff', '--no-textconv', ...args,
    ...(scope === 'staged' ? ['--cached'] : []), '--end-of-options', baseSha, ...(scope === 'commit' ? [beforeFp.headSha] : []), '--'],
    { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 });
  const diffText = options.diff
    ? fs.readFileSync(path.resolve(root, options.diff), 'utf8')
    : diff('--unified=0', '--no-color', '--src-prefix=a/', '--dst-prefix=b/');
  const changed = parseChangedLines(diffText);
  if (!options.diff && scope === 'workspace') addUntrackedFiles(root, changed);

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
  const config = projectPolicy(root, task ? (task.configuration ? {} : task.thresholds) : options, task?.configuration);
  if (task?.configuration && JSON.stringify(config) !== JSON.stringify(task.configuration))
    return {exitCode:2,text:'Configuration changed. Replan before verification.'};
  const fileClasses = classifyChangedFiles(root, { files: [...changed.keys()] });
  const executable = new Map(fileClasses.executableFiles.filter(f => changed.get(f)?.size).map(f => [f, changed.get(f)]));
  // The default Node runner omits its test modules from LCOV. Only separate tests whose
  // executed assertions are linked to a measured production change in this very run.
  const verify = Object.hasOwn(options, 'verifyReceipt') ? options.verifyReceipt : readTaskEvidence(root, 'verify', { taskId });
  const executedTests = [];
  if (!options.diff && hasBehavior(verify,taskState,beforeFp) && Array.isArray(verify.behaviorLinks)) {
    for (const {test,file} of verify.behaviorLinks) {
      if (isTestFile(test) && !isTestFile(file) && executable.has(file) && executable.delete(test)) executedTests.push(test);
    }
  }
  const excluded = [...changed.keys(), ...(generated?.files ?? [])].filter(file => !executable.has(file));
  const unaccounted = options.diff ? [] : classifyChangedFiles(root, { fingerprint: beforeFp }).executableFiles
    .filter(file => !executable.has(file) && !excluded.includes(file));
  if (unaccounted.length && !baseMismatch) {
    // Deleted, empty and rename-only files have no hunk. Require an explicit zero-added numstat row.
    const stats = diff('--numstat', '-z').split('\0');
    for (let i = 0; i < stats.length; i++) {
      const row = /^(\d+|-)\t(?:\d+|-)\t(.*)$/su.exec(stats[i]);
      if (!row) continue;
      if (!row[2]) i += 2; // Rename rows carry the old and new paths as two more NUL-delimited fields.
      const file = row[2] || stats[i];
      if (row[1] === '0' && unaccounted.includes(file)) excluded.push(file);
    }
  }
  const missingDiffFiles = unaccounted.filter(file => !excluded.includes(file));
  let latest = 0;
  for (const [file, changedLines] of executable) {
    if (path.isAbsolute(file) || file.split('/').includes('..')) return { exitCode: 2, text: 'Invalid diff path' };
    const full = path.join(root, file);
    const stat = fs.lstatSync(full, { throwIfNoEntry: false });
    if (stat && !stat.isFile()) return { exitCode: 2, text: 'Expected regular source file' };
    // Never use unstaged edits as evidence that a staged change contains only trivia.
    if (!options.diff && scope !== 'commit') {
      const source = scope === 'staged'
        ? execFileSync('git', ['-C', root, 'cat-file', 'blob', `:${file}`], { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 })
        : fs.readFileSync(full, 'utf8');
      const selected = executableChanges(file, source, changedLines, lookupFileCoverage(covMap, file), scope);
      if (!selected.size) { executable.delete(file); excluded.push(file); continue; }
      executable.set(file, selected);
    }
    if (stat) latest = Math.max(latest, stat.mtimeMs);
  }
  const staleReports = coveragePaths.filter(cp => fs.statSync(cp).mtimeMs < latest).map(cp => normalizePath(path.relative(root, cp)));
  const evalRes = evaluatePolicy(covMap, executable, config);
  const afterFp = computeTargetFingerprint(root, { scope, baseRef: ref });
  const mutatedDuringRun = beforeFp.digest !== afterFp.digest || beforeFp.baseSha !== afterFp.baseSha || beforeFp.branch !== afterFp.branch;
  const incomplete = missingDiffFiles.length || staleReports.length || mutatedDuringRun || (taskId && options.diff) ||
    (!options.diff && (!beforeFp.ok || !afterFp.ok)) || evalRes.lines.status === 'unverified' || evalRes.branches.status === 'unverified';
  const base = options.diff ? null : baseRef;
  const decision = baseMismatch ? { status: 'unverified', reason: 'base_mismatch' }
    : incomplete ? { status: 'unverified', reason: 'incomplete_coverage' }
    : !executable.size ? { status: 'not_applicable', reason: 'no_executable_changes' }
    : coverageDecision({ ...evalRes, excluded, executedTests, base }, config, { fp: afterFp, taskState, verify });
  const { status } = decision;
  const ok = status === 'pass' || status === 'not_applicable';

  const report = {
    schema: "super-code.coverage.v2",
    at: new Date().toISOString(),
    root,
    excluded,
    executedTests,
    headSha: afterFp.headSha,
    mergedFiles: coveragePaths.map((cp) => normalizePath(path.relative(root, cp))),
    ...(staleReports.length > 0 ? { staleReports } : {}),
    generated,
    format,
    base,
    scope,
    baseSha,
    missingDiffFiles,
    branch: afterFp.branch,
    beforeDigest: beforeFp.digest,
    afterDigest: afterFp.digest,
    diffHash: afterFp.ok && !baseMismatch && !options.diff ? afterFp.digest : null,
    targetStatus: afterFp.status,
    mutatedDuringRun,
    ...decision,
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
    `${status.toUpperCase()} | diff-coverage (${format}${mergedTag}) base=${report.base || 'patch'} lines=${report.lines.covered}/${report.lines.total} (${report.lines.status}) branches=${report.branches.covered}/${report.branches.total} (${report.branches.status})`,
    ...(baseMismatch ? [`  BASE_MISMATCH | ${baseSha} differs from ${scope} base ${beforeFp.baseSha}`] : []),
    ...missingDiffFiles.map(file => `  MISSING_DIFF | ${file}`),
    ...report.missingFiles.map(file => `  MISSING_FILE | ${file}`),
    ...report.missingLineData.map(file => `  MISSING_LINE_DATA | ${file}`),
    ...report.missingBranchData.map(file => `  MISSING_BRANCH_DATA | ${file}`),
  ];
  for (const group of report.groups) lines.push(`  ${group.risk} | ${group.lineThreshold}/${group.branchThreshold} | ${group.files.join(', ')}`);
  if (report.smallChange?.lines || report.smallChange?.branches) {
    lines.push(`  SMALL_CHANGE | ${report.smallChange.reason} | waived=${report.smallChange.applied}`);
  }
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
    process.stdout.write('Usage: craft-coverage --coverage FILE|a,b|auto [--root DIR] [--base HEAD] [--diff FILE] [--include-untracked] [--marketplace-build DIGEST] [--coverage-risk critical|high|normal|low] [--line-threshold 90] [--branch-threshold 85] [--json]\n');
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
