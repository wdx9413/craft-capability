/**
 * Incremental test targeting and lightweight diff simplicity hints for `craft-verify`.
 *
 * Defaults to running only tests affected by the current git diff; falls back to
 * full suite only when `--full` / `policy.verify.scope === "full"` or global
 * build/dependency manifests changed. Zero external dependencies.
 */
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import { randomInt } from 'node:crypto';
import path from "node:path";

const GLOBAL_BUILD_RE = /(?:^|\/)(?:pom\.xml|package\.json|package-lock\.json|pnpm-lock\.yaml|yarn\.lock|go\.mod|go\.sum|pyproject\.toml|pytest\.ini|setup\.py|setup\.cfg|build\.gradle(?:\.kts)?|settings\.gradle(?:\.kts)?|tsconfig(?:\.[^/]+)?\.json|(?:vitest|jest)\.config\.[^/]+)$/iu;
const SKIP_DIRS = new Set([".git", "node_modules", "target", "build", "dist", ".venv", "venv", "__pycache__", ".idea", ".craft", ".super-code"]);
const TEST_FILE_RE = /(?:^|\/)(?:tests?|__tests__|src\/test)\/|(?:\.(?:test|spec)\.[cm]?[jt]sx?|Test(?:s)?\.(?:java|kt)|IT\.(?:java|kt)|_test\.(?:go|py)|test_[^/]+\.py|test-[^/]+\.[cm]?[jt]sx?)$/u;
const CODE_EXT_RE = /\.(?:[cm]?[jt]sx?|java|kt|go|py)$/u;
const DOC_OR_CONFIG_RE = /\.(?:md|txt|rst|json|ya?ml|toml|ini|svg|png|jpg|css|scss|less|html)$/iu;

function gitLines(repoRoot, args) {
  const res = spawnSync("git", args, { cwd: repoRoot, encoding: "utf8", timeout: 8_000, windowsHide: true });
  if (res.status !== 0) return null;
  return res.stdout.split("\0").filter(Boolean);
}

/** Collect staged, unstaged, untracked, and optional base-diff changed repo-relative paths. */
export function collectChangedFiles(repoRoot, baseRef = "HEAD") {
  const status = gitLines(repoRoot, ["status", "--porcelain", "--no-renames", "-z", "-uall"]);
  if (status === null) return null;
  const files = new Set(status.map((line) => line.slice(3)));
  if (baseRef && baseRef !== "HEAD") {
    const diffFiles = gitLines(repoRoot, ["diff", "--name-only", "-z", "--end-of-options", baseRef, "--"]);
    for (const file of diffFiles || []) files.add(file);
  }
  return [...files];
}

function walkFiles(dir, relBase, matcher, out, limit = 600) {
  if (out.length >= limit || !fs.existsSync(dir)) return;
  let entries;
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
  for (const entry of entries) {
    if (out.length >= limit) return;
    if (SKIP_DIRS.has(entry.name)) continue;
    const full = path.join(dir, entry.name);
    const rel = relBase ? `${relBase}/${entry.name}` : entry.name;
    if (entry.isDirectory()) walkFiles(full, rel, matcher, out, limit);
    else if (entry.isFile() && matcher(rel)) out.push(rel);
  }
}

function findTestFiles(repoRoot, extRe) {
  const out = [];
  walkFiles(repoRoot, "", (rel) => extRe.test(rel) && TEST_FILE_RE.test(rel), out, 500);
  return out;
}

function stemOf(file) {
  return path.basename(file).replace(/(?:\.(?:test|spec))?\.[cm]?[jt]sx?$|\.(?:java|kt|go|py)$/u, "");
}

// Only plain relative filenames can become shell arguments. Otherwise keep the approved full command.
function unsafeTarget(file) {
  return !/^[\p{L}\p{N}_.@+][\p{L}\p{N}_.@+/-]*$/u.test(file) || file.split("/").includes("..");
}

function selectTests(root, files, ext, { selection, history = [], sample = 0 }) {
  const tests = findTestFiles(root, ext);
  const sources = files.filter(f => !TEST_FILE_RE.test(f));
  const unmatched = new Set(sources);
  const patterns = sources.map(file => {
    const stem = stemOf(file).replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');
    return { file, name: new RegExp(`(?:^|[_/-])${stem}(?:Tests?|IT|Spec)?(?:\\.|_|$)`, 'iu'),
      ref: new RegExp(`\\b${stem}\\b`, 'u') };
  });
  const selected = new Set(files.filter(f => TEST_FILE_RE.test(f)));
  for (const test of selected) selection.selected.push({ test, reason: 'changed' });
  // Observations rank candidates only. Never replay commands or paths from an old receipt.
  const workers = Array.isArray(history) ? history.flatMap(group => group?.truncated || !Array.isArray(group?.workers) ? [] : group.workers) : [];
  if (tests.length > 120) selection.risks.push('bounded_scan');
  for (const [index, test] of tests.entries()) {
    let text = '';
    if (index < 120 && sources.length) {
      try {
        const file = path.join(root, test);
        if (fs.statSync(file).size > 262144) selection.risks.push('oversized_test');
        else text = fs.readFileSync(file, 'utf8');
      } catch { selection.risks.push('unreadable_test'); }
    }
    const imports = new Set([...text.matchAll(/\b(?:from\s*|(?:require|import)\s*\(?\s*)['"](\.[^'"]+)['"]/gu)]
      .map(m => path.posix.join(path.posix.dirname(test), m[1])));
    for (const { file, name, ref } of patterns) {
      const reason = workers.some(w => w?.test === test && Array.isArray(w.files) && w.files.includes(file)) ? 'observed'
        : imports.has(file) || imports.has(file.replace(/\.[cm]?[jt]sx?$/u, '')) ? 'dependency'
        : ref.test(text) ? 'reference' : name.test(test) ? 'name' : null;
      if (!reason) continue;
      unmatched.delete(file);
      selected.add(test);
      selection.selected.push({ test, file, reason });
    }
  }
  selection.unmapped.push(...unmatched);
  const others = tests.filter(test => !selected.has(test) && !unsafeTarget(test));
  for (let i = 0; i < sample && others.length; i++) {
    const [test] = others.splice(randomInt(others.length), 1);
    selection.selected.push({ test, reason: 'sample' });
    selected.add(test);
  }
  return [...selected];
}

function findMavenModules(repoRoot, files) {
  const rootPom = path.join(repoRoot, "pom.xml");
  if (!fs.existsSync(rootPom)) return [];
  const pomText = fs.readFileSync(rootPom, "utf8");
  if (!/<modules>/iu.test(pomText)) return [];
  const modules = new Set();
  for (const f of files) {
    let dir = path.dirname(path.join(repoRoot, f));
    while (dir.startsWith(repoRoot) && dir !== repoRoot) {
      if (fs.existsSync(path.join(dir, "pom.xml"))) {
        modules.add(path.relative(repoRoot, dir).replace(/\\/gu, "/"));
        break;
      }
      dir = path.dirname(dir);
    }
  }
  return [...modules];
}

function isStandardFullTestCmd(cmd) {
  const c = String(cmd || "").trim();
  if (/^mvn\s+test(?:\s+-DskipTests=false)?$/u.test(c)) return "maven";
  if (/^(?:\.\/gradlew|gradle)\s+test$/u.test(c)) return "gradle";
  if (/^go\s+test\s+\.\/\.\.\.$/u.test(c)) return "go";
  if (/^(?:python3?\s+-m\s+)?pytest(?:\s+-q)?$/u.test(c)) return "python";
  if (/^(?:npm|pnpm|yarn)\s+test$/u.test(c)) return "node";
  if (/^(?:npx\s+)?(?:vitest(?:\s+run)?|jest)$/u.test(c)) return "node";
  if (/^node\s+--test$/u.test(c)) return "node";
  return null;
}

function detectNodeRunner(repoRoot, originalCmd) {
  if (/vitest/u.test(originalCmd)) return "vitest";
  if (/jest/u.test(originalCmd)) return "jest";
  if (/node\s+--test/u.test(originalCmd)) return "node-test";
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(repoRoot, "package.json"), "utf8"));
    const script = String(pkg?.scripts?.test || "");
    const deps = { ...pkg?.dependencies, ...pkg?.devDependencies };
    if (/\bvitest\b/u.test(script) || deps.vitest) return "vitest";
    if (/\bjest\b/u.test(script) || deps.jest) return "jest";
    if (/node\s+--test/u.test(script)) return "node-test";
  } catch { /* ignore */ }
  return null;
}

function resolveForStack(repoRoot, stack, originalCmd, changedFiles, options) {
  const mavenDisableJacoco = options.mavenDisableJacocoCheck !== false;
  if (stack === "maven" || stack === "gradle") {
    const jvmFiles = changedFiles.filter((f) => /\.(?:java|kt)$/u.test(f));
    const mapped = selectTests(repoRoot, jvmFiles, /\.(?:java|kt)$/u, options);
    const classNames = mapped.map((f) => path.basename(f).replace(/\.(?:java|kt)$/u, ""));
    if (stack === "maven") {
      const modules = findMavenModules(repoRoot, jvmFiles.length ? jvmFiles : changedFiles);
      const plFlag = modules.length > 0 ? ` -pl ${modules.join(",")} -am` : "";
      const skipFlag = /-DskipTests=false/u.test(originalCmd) ? " -DskipTests=false" : "";
      const jacocoFlag = mavenDisableJacoco ? " -Djacoco.haltOnFailure=false" : "";
      if (classNames.length > 0) {
        return {
          command: `mvn test${plFlag}${skipFlag} -Dtest=${classNames.join(",")} -DfailIfNoTests=false${jacocoFlag}`,
          note: `incremental(${classNames.length} test class${classNames.length === 1 ? "" : "es"})`,
          matchedTests: classNames,
        };
      }
      return {
        command: `mvn test-compile${plFlag}`,
        note: "incremental: no mapped tests (ran mvn test-compile; add unit test or pass --cmd/--full)",
        matchedTests: [],
        noMappedTests: true,
      };
    }
    const runner = originalCmd.startsWith("./gradlew") ? "./gradlew" : "gradle";
    if (classNames.length > 0) {
      return {
        command: `${runner} test ${classNames.map((c) => `--tests '*${c}'`).join(" ")}`,
        note: `incremental(${classNames.length} test class${classNames.length === 1 ? "" : "es"})`,
        matchedTests: classNames,
      };
    }
    return {
      command: `${runner} testClasses`,
      note: "incremental: no mapped tests (ran testClasses; add unit test or pass --cmd/--full)",
      matchedTests: [],
      noMappedTests: true,
    };
  }

  if (stack === "go") {
    const goFiles = changedFiles.filter((f) => f.endsWith(".go"));
    const dirs = [...new Set(goFiles.map((f) => path.dirname(f)))];
    const testableDirs = dirs.filter((d) => {
      const abs = path.join(repoRoot, d);
      return fs.existsSync(abs) && fs.readdirSync(abs).some((n) => n.endsWith("_test.go"));
    });
    const pkgArgs = (testableDirs.length ? testableDirs : dirs).map((d) => (d === "." ? "." : `./${d}`));
    options.selection.unmapped.push(...goFiles.filter(f => !testableDirs.includes(path.dirname(f))));
    if (testableDirs.length > 0) {
      for (const test of pkgArgs) options.selection.selected.push({ test, reason: 'package' });
      return { command: `go test ${pkgArgs.join(" ")}`, note: `incremental(${pkgArgs.length} Go pkg)`, matchedTests: pkgArgs };
    }
    if (pkgArgs.length > 0) {
      return {
        command: `go vet ${pkgArgs.join(" ")}`,
        note: "incremental: no mapped *_test.go (ran go vet; add test or pass --cmd/--full)",
        matchedTests: [],
        noMappedTests: true,
      };
    }
    return { command: "go vet ./...", note: "incremental: non-Go changes only (ran go vet)", matchedTests: [], noMappedTests: true };
  }

  if (stack === "python") {
    const pyFiles = changedFiles.filter((f) => f.endsWith(".py"));
    const prodFiles = pyFiles.filter((f) => !TEST_FILE_RE.test(f));
    const matched = selectTests(repoRoot, pyFiles, /\.py$/u, options);
    if (matched.length > 0) {
      return { command: `pytest -q ${matched.join(" ")}`, note: `incremental(${matched.length} test file${matched.length === 1 ? "" : "s"})`, matchedTests: matched };
    }
    if (prodFiles.length > 0) {
      return {
        command: `python3 -m py_compile ${prodFiles.join(" ")}`,
        note: "incremental: no mapped pytest files (ran py_compile; add test or pass --cmd/--full)",
        matchedTests: [],
        noMappedTests: true,
      };
    }
    return null;
  }

  if (stack === "node") {
    const runner = detectNodeRunner(repoRoot, originalCmd);
    if (!runner) return null;
    const jsFiles = changedFiles.filter((f) => /\.[cm]?[jt]sx?$/u.test(f));
    const prodFiles = jsFiles.filter((f) => !TEST_FILE_RE.test(f));
    const matched = selectTests(repoRoot, jsFiles, /\.[cm]?[jt]sx?$/u, options);
    const syntax = prodFiles.filter(f => options.selection.unmapped.includes(f) && /\.[cm]?js$/u.test(f))
      .map(f => `node --check ${f}`);
    if (matched.length > 0) {
      const cmd = runner === "vitest"
        ? `npx vitest run ${matched.join(" ")}`
        : runner === "jest"
          ? `npx jest ${matched.join(" ")}`
          : `node --test ${matched.join(" ")}`;
      return { commands: [...syntax, cmd], note: `incremental(${matched.length} test file${matched.length === 1 ? "" : "s"})`, matchedTests: matched };
    }
    if (prodFiles.some((f) => /\.tsx?$/u.test(f)) && fs.existsSync(path.join(repoRoot, "tsconfig.json"))) {
      return {
        commands: [...syntax, "npx tsc --noEmit"],
        note: "incremental: no mapped tests (ran tsc --noEmit; add test or pass --cmd/--full)",
        matchedTests: [],
        noMappedTests: true,
      };
    }
    if (jsFiles.length === 0) return null;
    return {
      commands: syntax,
      note: "incremental: no mapped tests (ran syntax check; add test or pass --cmd/--full)",
      matchedTests: [],
      noMappedTests: true,
    };
  }
  return null;
}

/**
 * Rewrite standard full-suite commands to incremental targets based on git diff.
 * Returns `{ commands, incremental, notes, reason }`.
 */
export function refineCommandsIncrementally(repoRoot, commands, options = {}) {
  if (options.explicitCmd) return { commands, incremental: false, notes: [], reason: "explicit_cmd" };
  if (options.full || options.verifyScope === "full") return { commands, incremental: false, notes: [], reason: "full_requested" };
  if (options.mode && options.mode !== "all" && options.mode !== "test") {
    return { commands, incremental: false, notes: [], reason: "non_test_mode" };
  }

  const changedFiles = Array.isArray(options.changedFiles)
    ? options.changedFiles
    : collectChangedFiles(repoRoot, options.baseRef || "HEAD");
  if (!changedFiles || changedFiles.length === 0) {
    return { commands, incremental: false, notes: [], reason: "no_changes" };
  }
  if (changedFiles.some(unsafeTarget)) return { commands, incremental: false, notes: ["full_suite(unsafe target path)"], reason: "unsafe_target" };
  const globalTrigger = changedFiles.find((f) => GLOBAL_BUILD_RE.test(f));
  if (globalTrigger) {
    return { commands, incremental: false, notes: [`full_suite(${globalTrigger} changed)`], reason: "global_config_changed" };
  }

  const refined = [];
  const notes = [];
  let anyIncremental = false;
  let noMappedTests = false;
  const selection = { selected: [], unmapped: [], risks: ['indirect_or_dynamic_dependencies'],
    expand: 'Use --full for shared code, incomplete mapping or a failing sample; --sample N checks omitted tests.' };
  for (const cmd of commands) {
    const stack = isStandardFullTestCmd(cmd);
    if (!stack) {
      refined.push(cmd);
      continue;
    }
    const plan = resolveForStack(repoRoot, stack, cmd, changedFiles, { ...options, selection });
    if (plan?.matchedTests.some(unsafeTarget)) return { commands, incremental: false, notes: ['full_suite(unsafe test path)'], reason: 'unsafe_target' };
    if (!plan) {
      refined.push(cmd);
      continue;
    }
    refined.push(...(plan.commands ?? [plan.command]));
    noMappedTests ||= Boolean(plan.noMappedTests);
    notes.push(plan.note);
    anyIncremental = true;
  }
  if (!anyIncremental) return { commands, incremental: false, notes, reason: 'fallback_full' };
  const reasons = [...new Set(selection.selected.map(row => row.reason))];
  if (selection.unmapped.length) selection.risks.push('unmapped_sources');
  notes.push(`selection=${reasons.join(',') || 'none'}; risks=${selection.risks.join(',')}; ${selection.expand}`);
  return { commands: refined, incremental: true, notes, reason: 'incremental', selection,
    noMappedTests: noMappedTests || selection.unmapped.length > 0 };

}

const SUPPRESS_RE = /(?:@ts-ignore|@ts-expect-error|eslint-disable|#\s*noqa\b|#\s*type:\s*ignore|@SuppressWarnings\s*\(\s*"all"\s*\))/u;
const EMPTY_CATCH_RE = /\bcatch\s*(?:\([^)]*\))?\s*\{\s*\}/u;
const FUNC_DECL_RE = /^\s*(?:export\s+)?(?:async\s+)?(?:function\s+\w+|(?:public|private|protected|static|final|\s)+[\w<>[\], ?]+\s+\w+\s*\(|def\s+\w+\s*\(|func\s+(?:\([^)]+\)\s*)?\w+\s*\()/u;

/** Non-blocking simplicity scan over added production lines in git diff. */
export function scanDiffSimplicity(repoRoot, baseRef = "HEAD", diffTextOverride = null) {
  let diffText = diffTextOverride;
  if (diffText === null) {
    const res = spawnSync("git", ["diff", "--unified=0", "--end-of-options", baseRef || "HEAD", "--"], {
      cwd: repoRoot,
      encoding: "utf8",
      timeout: 8_000,
      maxBuffer: 4 * 1024 * 1024,
      windowsHide: true,
    });
    if (res.status !== 0 || !res.stdout) return [];
    diffText = res.stdout;
  }

  const findings = [];
  let file = null;
  let lineNo = 0;
  let funcStartLine = 0;
  let funcAddedLines = 0;

  const flushFunc = () => {
    if (file && funcStartLine > 0 && funcAddedLines > 60) {
      findings.push({ file, line: funcStartLine, kind: "long_added_fn", detail: `${funcAddedLines}L` });
    }
    funcStartLine = 0;
    funcAddedLines = 0;
  };

  for (const raw of String(diffText).split(/\r?\n/u)) {
    if (raw.startsWith("diff --git ")) {
      flushFunc();
      const m = raw.match(/ b\/(.+)$/u);
      const candidate = m ? m[1] : null;
      file = candidate && CODE_EXT_RE.test(candidate) && !TEST_FILE_RE.test(candidate) && !DOC_OR_CONFIG_RE.test(candidate)
        ? candidate
        : null;
      continue;
    }
    if (!file) continue;
    if (raw.startsWith("@@ ")) {
      flushFunc();
      const m = raw.match(/\+(\d+)/u);
      lineNo = m ? Number(m[1]) : 0;
      continue;
    }
    if (raw.startsWith("+") && !raw.startsWith("+++")) {
      const code = raw.slice(1);
      if (EMPTY_CATCH_RE.test(code)) findings.push({ file, line: lineNo, kind: "empty_catch" });
      if (SUPPRESS_RE.test(code)) findings.push({ file, line: lineNo, kind: "lint_suppress" });
      if (FUNC_DECL_RE.test(code)) {
        flushFunc();
        funcStartLine = lineNo;
        funcAddedLines = 1;
      } else if (funcStartLine > 0 && code.trim()) {
        funcAddedLines += 1;
      }
      lineNo += 1;
    }
  }
  flushFunc();
  return findings.slice(0, 6);
}
