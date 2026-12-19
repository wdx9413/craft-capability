#!/usr/bin/env node
/**
 * craft-security — Unified security scanner, SARIF exporter, org guidance loader,
 * and Verifier Panel vote tally for Craft Super Code.
 *
 * Subcommands:
 *   scan-changes  [--root .] [--base REF | --staged] [--sarif out.sarif] [--report-dir dir] [--json]
 *   scan-codebase [--root .] [--scope a,b] [--include-tests] [--sarif out.sarif] [--report-dir dir] [--json]
 *   verify-finding --finding '<json>' --votes '<json>' [--json]
 *   guidance      [--root .] [--json]
 *
 * Exit codes:
 *   0 — clean (no blocking findings)
 *   1 — blocking security findings detected
 *   2 — usage / git / parse error
 */
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Sanitizer, enabledBuiltinRules } from "@craft/capability-datasec/rules";
import { recordTrace } from "craft-common-base/trace";
import {
  loadSecurityGuidance,
  scanContentForSecurity,
  scanDiffForSecurity,
  tallyVerifierVotes,
  toSarif,
} from "./lib/security-patterns.mjs";

const REPORT_REDACTION_RULES = enabledBuiltinRules("phone,email,api_key,password,jwt,private_key");
const SKIP_DIRS = new Set([".git", "node_modules", "dist", "build", "vendor", ".craft", ".super-code", ".scratch", "coverage", "target"]);
const MAX_SCAN_FILE_BYTES = 512 * 1024;

function redactReportText(text) {
  const sanitizer = new Sanitizer(REPORT_REDACTION_RULES, (name) => `[REDACTED_${name.toUpperCase()}]`);
  return { text: sanitizer.text(String(text || "")), count: sanitizer.count };
}

function redactFinding(finding) {
  return {
    ...finding,
    snippet: redactReportText(finding.snippet).text,
  };
}

export function parseSecurityArgs(argv) {
  const args = {
    cmd: argv[0] && !argv[0].startsWith("-") ? argv[0] : "scan-changes",
    root: process.cwd(),
    base: null,
    staged: false,
    scope: [],
    includeTests: false,
    sarif: null,
    reportDir: null,
    findingJson: null,
    votesJson: null,
    json: false,
    help: false,
  };
  const startIdx = argv[0] && !argv[0].startsWith("-") ? 1 : 0;
  for (let i = startIdx; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--root") args.root = argv[++i] || "";
    else if (arg === "--base") args.base = argv[++i] || "";
    else if (arg === "--staged") args.staged = true;
    else if (arg === "--scope") args.scope = String(argv[++i] || "").split(",").map((s) => s.trim()).filter(Boolean);
    else if (arg === "--include-tests") args.includeTests = true;
    else if (arg === "--sarif") args.sarif = argv[++i] || "";
    else if (arg === "--report-dir") args.reportDir = argv[++i] || "";
    else if (arg === "--finding") args.findingJson = argv[++i] || "";
    else if (arg === "--votes") args.votesJson = argv[++i] || "";
    else if (arg === "--json") args.json = true;
    else if (arg === "--help" || arg === "-h") args.help = true;
    else throw new Error(`unknown option: ${arg}`);
  }
  if (args.staged && args.base) throw new Error("--base and --staged are mutually exclusive");
  return args;
}

function runGit(repoRoot, gitArgs) {
  return spawnSync("git", gitArgs, {
    cwd: repoRoot,
    encoding: "utf8",
    maxBuffer: 8 * 1024 * 1024,
    windowsHide: true,
    env: { ...process.env, GIT_TERMINAL_PROMPT: "0", GIT_CONFIG_GLOBAL: process.env.GIT_CONFIG_GLOBAL ?? "/dev/null" },
  });
}

function listUntrackedFiles(repoRoot) {
  const res = runGit(repoRoot, ["ls-files", "--others", "--exclude-standard"]);
  if (res.status !== 0) return [];
  return res.stdout.split(/\r?\n/u).map((s) => s.trim()).filter(Boolean);
}

/** Collect incremental security findings from git diff (tracked + renamed) and untracked files. */
export function scanChanges(repoRoot, options = {}) {
  const gitArgs = ["diff", "--unified=1", "--find-renames"];
  if (options.staged) gitArgs.push("--staged");
  else if (options.base) gitArgs.push(`${options.base}...HEAD`);
  else gitArgs.push("HEAD");

  let diffText = "";
  const diffRes = runGit(repoRoot, gitArgs);
  if (diffRes.status === 0) {
    diffText = diffRes.stdout || "";
  } else if (!options.staged && !options.base) {
    const fallback = runGit(repoRoot, ["diff", "--unified=1"]);
    if (fallback.status === 0) diffText = fallback.stdout || "";
  }

  const findings = scanDiffForSecurity(diffText, { repoRoot, includeTests: options.includeTests });

  if (!options.staged && !options.base) {
    for (const rel of listUntrackedFiles(repoRoot)) {
      const full = path.join(repoRoot, rel);
      try {
        const stat = fs.lstatSync(full);
        if (!stat.isFile() || stat.isSymbolicLink() || stat.size > MAX_SCAN_FILE_BYTES) continue;
        const content = fs.readFileSync(full, "utf8");
        findings.push(...scanContentForSecurity(rel, content, { repoRoot, includeTests: options.includeTests }));
      } catch {
        // skip unreadable file
      }
    }
  }
  return findings.map(redactFinding);
}

function walkFiles(baseDir, relPrefix, out) {
  for (const entry of fs.readdirSync(baseDir, { withFileTypes: true })) {
    if (entry.isSymbolicLink()) continue;
    if (entry.isDirectory()) {
      if (SKIP_DIRS.has(entry.name)) continue;
      walkFiles(path.join(baseDir, entry.name), relPrefix ? `${relPrefix}/${entry.name}` : entry.name, out);
    } else if (entry.isFile()) {
      out.push(relPrefix ? `${relPrefix}/${entry.name}` : entry.name);
    }
  }
}

export function scanCodebase(repoRoot, options = {}) {
  const roots = Array.isArray(options.scope) && options.scope.length > 0 ? options.scope : ["."];
  const relFiles = [];
  for (const s of roots) {
    const target = path.resolve(repoRoot, s);
    if (!fs.existsSync(target)) continue;
    const stat = fs.lstatSync(target);
    if (stat.isSymbolicLink()) continue;
    if (stat.isFile()) {
      relFiles.push(path.relative(repoRoot, target).replace(/\\/gu, "/"));
    } else if (stat.isDirectory()) {
      const prefix = path.relative(repoRoot, target).replace(/\\/gu, "/");
      walkFiles(target, prefix === "." ? "" : prefix, relFiles);
    }
  }

  const findings = [];
  for (const rel of relFiles) {
    const full = path.join(repoRoot, rel);
    try {
      const stat = fs.lstatSync(full);
      if (stat.size > MAX_SCAN_FILE_BYTES) continue;
      const content = fs.readFileSync(full, "utf8");
      if (content.includes("\0")) continue;
      findings.push(...scanContentForSecurity(rel, content, { repoRoot, includeTests: options.includeTests }));
    } catch {
      // skip unreadable file
    }
  }
  return { filesScanned: relFiles.length, findings: findings.map(redactFinding) };
}

export function writeSecurityArtifacts(reportDir, findings, meta = {}) {
  fs.mkdirSync(reportDir, { recursive: true });
  fs.writeFileSync(path.join(reportDir, ".gitignore"), "*\n", "utf8");

  const sarif = toSarif(findings);
  const sarifPath = path.join(reportDir, "CRAFT-SECURITY-RESULTS.sarif");
  const jsonlPath = path.join(reportDir, "CRAFT-SECURITY-RESULTS.jsonl");
  const mdPath = path.join(reportDir, "CRAFT-SECURITY-RESULTS.md");
  const stampPath = path.join(reportDir, "revision-stamp.json");

  const mdLines = [
    "# Craft Security Scan Report",
    "",
    `- Mode: ${meta.mode || "scan-changes"}`,
    `- Generated: ${new Date().toISOString()}`,
    `- Findings: ${findings.length} (blocking: ${findings.filter((f) => f.action === "block").length})`,
    "",
    findings.length === 0
      ? "No security findings detected."
      : findings.map((f, idx) => `${idx + 1}. **[${f.severity}] ${f.ruleName}** (${f.cwe}) — \`${f.file}:${f.line}\`\n   - Snippet: \`${f.snippet}\`\n   - Fix: ${f.fixHint}`).join("\n"),
    "",
  ];

  fs.writeFileSync(sarifPath, `${redactReportText(JSON.stringify(sarif, null, 2)).text}\n`, "utf8");
  fs.writeFileSync(jsonlPath, findings.map((f) => redactReportText(JSON.stringify(f)).text).join("\n") + (findings.length ? "\n" : ""), "utf8");
  fs.writeFileSync(mdPath, `${redactReportText(mdLines.join("\n")).text}\n`, "utf8");
  fs.writeFileSync(stampPath, `${JSON.stringify({ schema: "super-code.security-stamp.v1", at: new Date().toISOString(), ...meta, totalFindings: findings.length }, null, 2)}\n`, "utf8");
  return { reportDir, mdPath, jsonlPath, sarifPath, stampPath };
}

function formatTextResult(mode, findings, extra = {}) {
  const blocking = findings.filter((f) => f.action === "block").length;
  if (findings.length === 0) {
    return `SECURITY PASS | ${mode} | 0 findings${extra.filesScanned !== undefined ? ` (${extra.filesScanned} files)` : ""}`;
  }
  const header = `SECURITY ${blocking > 0 ? "FAIL" : "WARN"} | ${mode} | ${findings.length} finding(s) (${blocking} blocking)`;
  const rows = findings.slice(0, 30).map((f) => `- [${f.severity}/${f.action}] ${f.ruleName} (${f.cwe}) ${f.file}:${f.line} — ${f.fixHint}`);
  return [header, ...rows].join("\n");
}

function printHelp() {
  return [
    "Usage: craft-security <scan-changes|scan-codebase|verify-finding|guidance> [options]",
    "",
    "Options:",
    "  --root <dir>          Target repository root (default: cwd)",
    "  --base <ref>          Base git ref for scan-changes",
    "  --staged              Scan staged git diff only",
    "  --scope <a,b>         Comma-separated dirs/files for scan-codebase",
    "  --include-tests       Include test/fixture paths in scan",
    "  --sarif <file>        Write SARIF 2.1.0 output to file",
    "  --report-dir <dir>    Write MD/JSONL/SARIF/stamp bundle with .gitignore",
    "  --finding <json>      Candidate finding JSON (for verify-finding)",
    "  --votes <json>        Verifier Panel votes JSON array (for verify-finding)",
    "  --json                Print JSON output",
  ].join("\n");
}

export function runSecurityCli(argv = process.argv.slice(2), io = {}) {
  const stdout = io.stdout || process.stdout;
  const stderr = io.stderr || process.stderr;
  let args;
  try {
    args = parseSecurityArgs(argv);
  } catch (err) {
    stderr.write(`craft-security error: ${err.message}\n`);
    return 2;
  }
  if (args.help) {
    stdout.write(`${printHelp()}\n`);
    return 0;
  }

  const started = performance.now();
  const repoRoot = path.resolve(args.root);

  if (args.cmd === "guidance") {
    const res = loadSecurityGuidance(repoRoot);
    stdout.write(args.json ? `${JSON.stringify(res, null, 2)}\n` : `${res.text || "(no security-guidance.md configured)"}\n`);
    return 0;
  }

  if (args.cmd === "verify-finding") {
    try {
      const finding = JSON.parse(args.findingJson || "{}");
      const votes = JSON.parse(args.votesJson || "[]");
      const result = tallyVerifierVotes(finding, votes);
      stdout.write(`${JSON.stringify(result, null, 2)}\n`);
      return result.verdict === "TRUE_POSITIVE" ? 1 : 0;
    } catch (err) {
      stderr.write(`craft-security verify-finding error: ${err.message}\n`);
      return 2;
    }
  }

  let findings = [];
  let filesScanned;
  if (args.cmd === "scan-changes") {
    findings = scanChanges(repoRoot, { base: args.base, staged: args.staged, includeTests: args.includeTests });
  } else if (args.cmd === "scan-codebase") {
    const res = scanCodebase(repoRoot, { scope: args.scope, includeTests: args.includeTests });
    findings = res.findings;
    filesScanned = res.filesScanned;
  } else {
    stderr.write(`craft-security error: unknown subcommand: ${args.cmd}\n`);
    return 2;
  }

  let artifacts = null;
  if (args.sarif) {
    const sarifOut = path.resolve(args.sarif);
    fs.mkdirSync(path.dirname(sarifOut), { recursive: true });
    fs.writeFileSync(sarifOut, `${redactReportText(JSON.stringify(toSarif(findings), null, 2)).text}\n`, "utf8");
  }
  if (args.reportDir) {
    artifacts = writeSecurityArtifacts(path.resolve(args.reportDir), findings, { mode: args.cmd, filesScanned });
  }

  const blockingCount = findings.filter((f) => f.action === "block").length;
  const payload = {
    ok: blockingCount === 0,
    mode: args.cmd,
    totalFindings: findings.length,
    blockingCount,
    ...(filesScanned !== undefined ? { filesScanned } : {}),
    ...(artifacts ? { artifacts } : {}),
    findings,
  };

  recordTrace({
    plugin: "craft-super-code",
    cmd: `craft-security:${args.cmd}`,
    outcome: blockingCount === 0 ? "ok" : "fail",
    durationMs: performance.now() - started,
    repoRoot,
    metrics: { total_findings: findings.length, blocking: blockingCount },
  });

  stdout.write(args.json ? `${JSON.stringify(payload, null, 2)}\n` : `${formatTextResult(args.cmd, findings, { filesScanned })}\n`);
  return blockingCount === 0 ? 0 : 1;
}

const invokedDirectly =
  Boolean(process.argv[1])
  && fs.existsSync(process.argv[1])
  && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)
  && path.basename(fileURLToPath(import.meta.url)) === 'craft-security.mjs';
if (invokedDirectly) {
  process.exitCode = runSecurityCli(process.argv.slice(2));
}
