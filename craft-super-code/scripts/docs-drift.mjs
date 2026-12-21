#!/usr/bin/env node
/**
 * docs-drift.mjs — broken links, stale verification and missing ownership.
 *
 * Complements check-artifacts.mjs (which validates the §7.2 registry) with a
 * repository-wide scan of Markdown links and the three-line freshness header.
 *
 * Usage:
 *   node scripts/docs-drift.mjs [--root DIR] [--max-age-days 90]
 *                                [--strict] [--json] [--help]
 *
 * Exit codes: 0 pass (warnings allowed), 1 errors (or stale with --strict),
 * 2 usage/IO.
 */
import { computeTargetFingerprint } from './lib/diff-fingerprint.mjs';
import { projectPolicy } from './lib/project-policy.mjs';
import { missingDocuments, documentImpact, relevantDocument, substantive } from './lib/document-impact.mjs';
import fs from "node:fs";
import path from "node:path";
import { ageDays, readJson, relativePath, walkFiles } from "./lib/quality.mjs";

class UsageError extends Error {}

const STATUS_RE = /^\s*(?:#{1,6}\s+)?(?:\*\*)?Status:(?:\*\*)?\s*(current|stale|superseded)\b/im;
const VERIFIED_RE = /^\s*(?:#{1,6}\s+)?(?:\*\*)?Last verified:(?:\*\*)?\s*(\d{4}-\d{2}-\d{2})\b/im;
const OWNER_RE = /^\s*(?:#{1,6}\s+)?(?:\*\*)?Owner:(?:\*\*)?\s*([^\n]+)/im;
const LINK_RE = /\[[^\]]*\]\(([^)]+)\)/g;

function usage() {
  return `docs-drift.mjs — broken links, stale verification, missing ownership

Usage:
  node scripts/docs-drift.mjs [options]

Options:
  --root DIR        Project root (default: current directory)
  --max-age-days N  Stale threshold for Last verified (default: 90)
  --strict          Fail on broken links and stale documents
  --json            Print JSON
  --help            Show this help

Exit codes: 0 pass, 1 errors (or stale with --strict), 2 usage/IO.`;
}

function parseArgs(argv) {
  const args = { root: process.cwd(), maxAgeDays: 90, strict: false, json: false, help: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    switch (arg) {
      case "--root": args.root = argv[++i]; if (!args.root) throw new UsageError("--root requires a value"); break;
      case "--max-age-days": {
        const value = Number(argv[++i]);
        if (!Number.isInteger(value) || value < 1) throw new UsageError("--max-age-days must be >= 1");
        args.maxAgeDays = value;
        break;
      }
      case "--strict": args.strict = true; break;
      case "--json": args.json = true; break;
      case "--help": case "-h": args.help = true; break;
      default:
        if (arg.startsWith("-")) throw new UsageError(`unknown option: ${arg}`);
        throw new UsageError(`unexpected argument: ${arg}`);
    }
  }
  return args;
}

function isMarkdown(file) {
  return path.extname(file).toLowerCase() === ".md";
}

function isExemptLinkTarget(target) {
  const value = String(target).trim();
  return !value
    || value.startsWith("#")
    || /^[a-z][a-z0-9+.-]*:/i.test(value)
    || value.startsWith("/")
    || /[<>{}*]/.test(value);
}

function checkLinks(root, file, text) {
  const findings = [];
  const dir = path.dirname(path.join(root, file));
  for (const match of text.matchAll(LINK_RE)) {
    const raw = match[1].split("#")[0].trim();
    if (isExemptLinkTarget(raw)) continue;
    const target = path.resolve(dir, raw);
    if (!fs.existsSync(target)) {
      findings.push({ kind: "broken-link", file, target: raw });
    }
  }
  return findings;
}

function main() {
  let options;
  try {
    options = parseArgs(process.argv.slice(2));
  } catch (err) {
    if (err instanceof UsageError) {
      console.error(`docs-drift: ${err.message}\n`);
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
  const {docs,authoritative} = projectPolicy(root);
  const fp = computeTargetFingerprint(root);
  const impact = documentImpact(fp.files);
  const files = walkFiles(root)
    .filter((file) => isMarkdown(file))
    .map((file) => relativePath(root, file))
    .filter((file) => file === "CONTEXT.md" || file === "CONSTRAINTS.md" || file === "DOD.md" || file.startsWith("docs/") ||
      ['AGENTS.md','README.md'].includes(file) || Object.values(docs).some(dir=>file.startsWith(dir+'/')));
  const findings = [];

  for (const file of files) {
    const text = fs.readFileSync(path.join(root, file), "utf8");
    const head = text.split(/\r?\n/).slice(0, 40).join("\n");
    const status = head.match(STATUS_RE);
    const verified = head.match(VERIFIED_RE);
    const owner = head.match(OWNER_RE);

    for (const link of text.matchAll(LINK_RE)) {
      const raw = link[1].split('#')[0].trim();
      if (isExemptLinkTarget(raw)) continue;
      const target = path.relative(root,path.resolve(root,path.dirname(file),raw));
      if (impact.sources.includes(target) && !fp.files.includes(file)) {
        findings.push({kind:'source-changed',file,target,severity:'error'});
      }
    }
    if (['README.md','AGENTS.md'].includes(file)) {
      findings.push(...checkLinks(root,file,text).map(f=>({...f,severity:'error'})));
      continue;
    }
    if (!status) findings.push({ kind: "missing-status", severity: "warning", file });
    if (!owner) findings.push({ kind: "missing-owner", severity: "warning", file });
    if (!verified) {
      findings.push({ kind: "missing-last-verified", severity: "warning", file });
    } else {
      const age = ageDays(`${verified[1]}T00:00:00Z`);
      if (age !== null && age > options.maxAgeDays) {
        findings.push({ kind: "stale", severity: "warning", file, last_verified: verified[1], age_days: Math.round(age) });
      }
    }
    findings.push(...checkLinks(root, file, text).map((finding) => ({ ...finding, severity: "error" })));
  }

  const changedDocs = files.filter(f=>fp.files.includes(f) && relevantDocument(f,impact,docs,authoritative));
  const updated = fp.ok ? changedDocs.filter(file=>substantive(root,file,fp.baseSha)) : [];
  const missing = missingDocuments(updated,impact,docs,authoritative);
  const required = impact.targets.some(k=>['domain','contracts'].includes(k));
  if (fp.ok && (missing.length || (required && !updated.length)))
    findings.push({kind:'missing-document-update',missing,file:impact.sources.join(', '),severity:'error'});
  const errors = findings.filter((finding) => finding.severity === "error");
  const stale = findings.filter((finding) => finding.kind === "stale");
  const warnings = findings.filter((finding) => finding.severity === "warning");
  const ok = errors.length === 0 && (!options.strict || stale.length === 0);
  const report = {
    schema: "super-code.docs-drift.v1",
    root,
    impact, updated, maintenance: !fp.ok ? 'unknown' : errors.length ? 'pending' :
      updated.length ? 'updated-needs-review' : impact.sources.length ? 'unknown' : 'no-code-change',
    scanned: files.length,
    findings,
    summary: { errors: errors.length, stale: stale.length, warnings: warnings.length },
    ok,
  };

  if (options.json) console.log(JSON.stringify(report, null, 2));
  else {
    console.log(`docs-drift: ${files.length} markdown file(s)`);
    for (const finding of findings) {
      const detail = finding.target ? ` -> ${finding.target}` : finding.last_verified ? ` (${finding.last_verified}, ${finding.age_days}d)` : "";
      console.log(`  ${finding.severity.toUpperCase().padEnd(7)} ${finding.kind.padEnd(20)} ${finding.file}${detail}`);
    }
    console.log(`Summary: ${errors.length} error(s), ${stale.length} stale, ${warnings.length} warning(s) — ${ok ? "PASS" : "FAIL"}`);
  }
  process.exitCode = ok ? 0 : 1;
}

try {
  main();
} catch (err) {
  if (err instanceof UsageError) {
    console.error(`docs-drift: ${err.message}\n`);
    console.error(usage());
    process.exit(2);
  }
  console.error(`docs-drift: unexpected error: ${err && err.stack ? err.stack : err}`);
  process.exit(2);
}