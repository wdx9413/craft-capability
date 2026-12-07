#!/usr/bin/env node
/**
 * smoke-real-logs.mjs — read-only smoke test for real host logs.
 *
 * Calls the installed @craft/capability-usage library API against the local
 * Claude Code / Codex transcript roots. It prints only aggregate counts and
 * schema/coverage metadata — never paths, prompts, or log content.
 *
 * Usage:
 *   node scripts/smoke-real-logs.mjs [--from ISO] [--to ISO] [--json] [--help]
 *
 * Exit codes: 0 = smoke ran (even with zero logs), 2 = usage/IO error.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '..');

function usage() {
  return `smoke-real-logs.mjs — read-only real-log smoke for @craft/capability-usage

Usage:
  node scripts/smoke-real-logs.mjs [--from ISO] [--to ISO] [--json] [--help]

Options:
  --from ISO     Inclusive UTC lower bound (optional)
  --to ISO       Inclusive UTC upper bound (optional)
  --json         Emit JSON summary
  --help         Show this help

The script uses resolveHostLogRoots(process.env), readHostLogs(), and
buildUsageReport() from the local dist/ build. It prints only:
  - report schema
  - per-host request counts and day counts
  - number of unavailable sources (no paths or reasons)
  - total overview rows
`;
}

export function parseSmokeArgs(argv) {
  const args = { from: undefined, to: undefined, json: false, help: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--from') args.from = argv[++i];
    else if (arg === '--to') args.to = argv[++i];
    else if (arg === '--json') args.json = true;
    else if (arg === '--help' || arg === '-h') args.help = true;
    else throw new Error(`unknown argument: ${arg}`);
  }
  return args;
}

async function main() {
  const args = parseSmokeArgs(process.argv.slice(2));
  if (args.help) { console.log(usage()); return; }

  // Prefer the compiled dist/ build when present; otherwise import the TypeScript
  // source directly (Node 24 strips types natively for .ts modules). This keeps
  // the smoke usable in copied workspaces where dist/ may be excluded.
  const distIndex = path.join(root, 'dist', 'index.js');
  const srcIndex = path.join(root, 'index.ts');
  let entry;
  if (fs.existsSync(distIndex)) entry = distIndex;
  else if (fs.existsSync(srcIndex)) entry = srcIndex;
  else throw new Error('neither dist/index.js nor index.ts found');

  const { resolveHostLogRoots, readHostLogs, buildUsageReport } = await import(pathToFileURL(entry).href);
  const roots = resolveHostLogRoots(process.env);
  const logs = await readHostLogs(roots, { from: args.from, to: args.to });
  const report = buildUsageReport({ logs, tzOffsetMinutes: new Date().getTimezoneOffset() });

  const summary = {
    schema: report.schema,
    hosts: {
      claude: { requests: report.coverage.claude.requests, days: report.coverage.claude.days },
      codex: { requests: report.coverage.codex.requests, days: report.coverage.codex.days },
    },
    overviewRows: { daily: report.overview.daily.length, hourly: report.overview.hourly.length },
    unavailableSources: report.unavailable_sources.length,
    unavailableMetrics: report.unavailable_metrics.length,
  };

  if (args.json) console.log(JSON.stringify(summary, null, 2));
  else {
    console.log(`smoke-real-logs: schema=${summary.schema}`);
    console.log(`  claude: ${summary.hosts.claude.requests} request(s), ${summary.hosts.claude.days} day(s)`);
    console.log(`  codex:  ${summary.hosts.codex.requests} request(s), ${summary.hosts.codex.days} day(s)`);
    console.log(`  overview rows: ${summary.overviewRows.daily} daily / ${summary.overviewRows.hourly} hourly`);
    console.log(`  unavailable: ${summary.unavailableSources} source(s), ${summary.unavailableMetrics} metric(s)`);
  }
}

const invokedDirectly =
  Boolean(process.argv[1]) && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (invokedDirectly) {
  main().catch((e) => {
    console.error(`smoke-real-logs: ${e && e.message ? e.message : e}`);
    process.exit(2);
  });
}
