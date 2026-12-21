#!/usr/bin/env node
/**
 * learnings-aggregate.mjs — aggregate learning records across projects.
 *
 * Scans `<root>/.scratch/super-code-learnings/` and `<root>/.super-code/learnings/`
 * for .json/.yaml/.yml records, groups them by fingerprint, and reports
 * duplicates, expired candidates, and cross-project promotion candidates.
 *
 * Usage:
 *   node scripts/learnings-aggregate.mjs [--roots a,b] [--strict]
 *                                        [--json] [--help]
 *
 * Exit codes: 0 pass, 1 --strict and expired/duplicate records exist, 2 usage/IO.
 */
import fs from "node:fs";
import path from "node:path";

class UsageError extends Error {}

function usage() {
  return `learnings-aggregate.mjs — aggregate learning records across projects

Usage:
  node scripts/learnings-aggregate.mjs [options]

Options:
  --roots a,b   Project roots (default: current directory)
  --strict      Fail on expired candidates or duplicate fingerprints
  --json        Print JSON
  --help        Show this help

Exit codes: 0 pass, 1 strict violations, 2 usage/IO.`;
}

function parseArgs(argv) {
  const args = { roots: [process.cwd()], strict: false, json: false, help: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    switch (arg) {
      case "--roots": {
        args.roots = argv[++i].split(",").map((item) => item.trim()).filter(Boolean);
        if (!args.roots.length) throw new UsageError("--roots requires a value");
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

function field(text, key) {
  const match = text.match(new RegExp(`^${key}:\\s*(.+)$`, "m"));
  if (!match) return null;
  return match[1].trim().replace(/^["']|["']$/g, "");
}

function parseRecord(file, text) {
  if (file.endsWith(".json")) {
    try {
      const value = JSON.parse(text);
      return {
        id: value.id ?? null,
        fingerprint: value.fingerprint ?? null,
        title: value.title ?? null,
        status: value.status ?? null,
        confidence: value.confidence ?? null,
        scope: value.scope ?? null,
        ttl_days: typeof value.ttl_days === "number" ? value.ttl_days : null,
        created_at: value.created_at ?? null,
        superseded_by: value.superseded_by ?? null,
      };
    } catch {
      return null;
    }
  }
  const id = field(text, "id");
  if (!id) return null;
  return {
    id,
    fingerprint: field(text, "fingerprint"),
    title: field(text, "title"),
    status: field(text, "status"),
    confidence: field(text, "confidence"),
    scope: field(text, "scope"),
    ttl_days: Number(field(text, "ttl_days")) || null,
    created_at: field(text, "created_at"),
    superseded_by: field(text, "superseded_by"),
  };
}

function learningFiles(root) {
  const dirs = [
    path.join(root, '.tmp', 'craft', 'super-code-learnings'),
    path.join(root, ".scratch", "super-code-learnings"),
    path.join(root, ".super-code", "learnings"),
  ];
  const files = [];
  for (const dir of dirs) {
    if (!fs.existsSync(dir)) continue;
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (!entry.isFile()) continue;
      if (!/\.(?:json|ya?ml)$/i.test(entry.name)) continue;
      files.push(path.join(dir, entry.name));
    }
  }
  return files;
}

function main() {
  let options;
  try {
    options = parseArgs(process.argv.slice(2));
  } catch (err) {
    if (err instanceof UsageError) {
      console.error(`learnings-aggregate: ${err.message}\n`);
      console.error(usage());
      process.exit(2);
    }
    throw err;
  }
  if (options.help) {
    console.log(usage());
    return;
  }

  const records = [];
  for (const rootInput of options.roots) {
    const root = path.resolve(rootInput);
    for (const file of learningFiles(root)) {
      const parsed = parseRecord(file, fs.readFileSync(file, "utf8"));
      if (!parsed) continue;
      records.push({ ...parsed, root, file: path.relative(root, file).split(path.sep).join("/") });
    }
  }

  const now = Date.now();
  for (const record of records) {
    const created = Date.parse(record.created_at || "");
    record.age_days = Number.isFinite(created) ? Math.round((now - created) / 86400000) : null;
    record.expired = ["candidate", "observed"].includes(record.status)
      && typeof record.ttl_days === "number"
      && record.age_days !== null
      && record.age_days > record.ttl_days;
  }

  const byFingerprint = new Map();
  for (const record of records) {
    if (!record.fingerprint) continue;
    const group = byFingerprint.get(record.fingerprint) || [];
    group.push(record);
    byFingerprint.set(record.fingerprint, group);
  }
  const duplicates = [...byFingerprint.entries()]
    .filter(([, group]) => group.length > 1)
    .map(([fingerprint, group]) => ({ fingerprint, ids: group.map((record) => record.id), roots: [...new Set(group.map((record) => record.root))] }));
  const promotionCandidates = duplicates.filter((entry) => entry.roots.length >= 2);
  const expired = records.filter((record) => record.expired);
  const byStatus = {};
  for (const record of records) byStatus[record.status || "(unknown)"] = (byStatus[record.status || "(unknown)"] || 0) + 1;

  const report = {
    schema: "super-code.learnings-aggregate.v1",
    roots: options.roots.map((root) => path.resolve(root)),
    total: records.length,
    by_status: byStatus,
    duplicates,
    promotion_candidates: promotionCandidates,
    expired,
    ok: !options.strict || (duplicates.length === 0 && expired.length === 0),
    records,
  };

  if (options.json) console.log(JSON.stringify(report, null, 2));
  else {
    console.log(`learnings-aggregate: ${records.length} record(s) across ${options.roots.length} root(s)`);
    console.log(`  status: ${Object.entries(byStatus).map(([key, value]) => `${key}=${value}`).join(", ") || "(none)"}`);
    for (const duplicate of duplicates) console.log(`  DUPLICATE ${duplicate.fingerprint} ids=${duplicate.ids.join(",")}`);
    for (const candidate of promotionCandidates) console.log(`  PROMOTION ${candidate.fingerprint} roots=${candidate.roots.length}`);
    for (const record of expired) console.log(`  EXPIRED ${record.id} age=${record.age_days}d ttl=${record.ttl_days}d`);
    console.log(`Summary: ${duplicates.length} duplicate(s), ${expired.length} expired — ${report.ok ? "PASS" : "FAIL"}`);
  }
  process.exitCode = report.ok ? 0 : 1;
}

try {
  main();
} catch (err) {
  if (err instanceof UsageError) {
    console.error(`learnings-aggregate: ${err.message}\n`);
    console.error(usage());
    process.exit(2);
  }
  console.error(`learnings-aggregate: unexpected error: ${err && err.stack ? err.stack : err}`);
  process.exit(2);
}