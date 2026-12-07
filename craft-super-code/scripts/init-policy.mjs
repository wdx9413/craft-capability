#!/usr/bin/env node
/**
 * init-policy.mjs — create .super-code/policy.json from the Super Code template.
 *
 * Zero dependencies. Node.js >= 18.
 *
 * The emitted policy mirrors design §8.2 with one tier-dependent default:
 *
 *   - gates.requireModelConfirmation = true for L2/L3, false for L0/L1;
 *   - review.maxReviewers = 3 for L2/L3, 2 otherwise
 *     (the design widens the reviewer count for L2+).
 *
 * The script refuses to overwrite an existing policy unless --force is given.
 * Nothing outside the target policy path is created or modified.
 *
 * Usage:
 *   node scripts/init-policy.mjs [--dir DIR] [--path FILE] [--tier L0|L1|L2|L3]
 *                                [--detect] [--force] [--dry-run] [--json] [--help]
 *
 * Exit codes: 0 = created (or dry-run printed), 1 = refused/write failure,
 * 2 = usage error.
 */

import fs from 'node:fs';
import path from 'node:path';
import { detect } from './detect-stack.mjs';

const TIERS = new Set(['L0', 'L1', 'L2', 'L3']);
const DEFAULT_TIER = 'L1';

class UsageError extends Error {}

function usage() {
  return `init-policy.mjs — create .super-code/policy.json

Usage:
  node scripts/init-policy.mjs [options]

Options:
  --dir DIR        Project root; policy goes to <DIR>/.super-code/policy.json
                   (default: current working directory)
  --path FILE      Explicit policy path (overrides --dir)
  --tier LEVEL     L0 | L1 | L2 | L3 (default: ${DEFAULT_TIER})
  --detect         Read the project's manifests and fill checks.* from its own
                   declared commands (read-only; no package manager is run)
  --force          Overwrite an existing policy.json
  --dry-run        Print the policy without writing it
  --json           Emit machine-readable JSON on stdout
  --help           Show this help and exit 0

Tier defaults:
  L0/L1 -> gates.requireModelConfirmation = false, review.maxReviewers = 2
  L2/L3 -> gates.requireModelConfirmation = true,  review.maxReviewers = 3

Exit codes: 0 created/dry-run, 1 refused or write failure, 2 usage error.`;
}

function parseArgs(argv) {
  const args = {
    dir: process.cwd(),
    path: null,
    tier: DEFAULT_TIER,
    force: false,
    dryRun: false,
    json: false,
    help: false,
    detect: false,
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    switch (arg) {
      case '--dir':
        args.dir = argv[++i];
        if (!args.dir) throw new UsageError('--dir requires a value');
        break;
      case '--path':
        args.path = argv[++i];
        if (!args.path) throw new UsageError('--path requires a value');
        break;
      case '--tier':
        args.tier = argv[++i];
        if (!args.tier) throw new UsageError('--tier requires a value');
        if (!TIERS.has(args.tier)) {
          throw new UsageError(`--tier must be one of L0, L1, L2, L3; got "${args.tier}"`);
        }
        break;
      case '--force':
        args.force = true;
        break;
      case '--detect':
        args.detect = true;
        break;
      case '--dry-run':
        args.dryRun = true;
        break;
      case '--json':
        args.json = true;
        break;
      case '--help':
      case '-h':
        args.help = true;
        break;
      default:
        if (arg.startsWith('-')) throw new UsageError(`unknown option: ${arg}`);
        throw new UsageError(`unexpected argument: ${arg}`);
    }
  }

  return args;
}

function buildChecks(detected) {
  if (!detected || !detected.commands) {
    return {
      fast: ['pnpm lint', 'pnpm typecheck'],
      full: ['pnpm test'],
      docs: ['pnpm run docs:generate --check'],
    };
  }
  const fast = [detected.commands.lint, detected.commands.typecheck].filter(Boolean);
  const full = [detected.commands.test].filter(Boolean);
  const docs = detected.commands.docs
    ? [detected.commands.docs]
    : ['# TODO: wire the docs generator check for this project (see references/documentation.md)'];
  return {
    fast: fast.length ? fast : ['# TODO: set lint/typecheck commands (detect-stack found none)'],
    full: full.length ? full : ['# TODO: set test command (detect-stack found none)'],
    docs,
  };
}

function stackOf(detected) {
  if (!detected) return undefined;
  return {
    languages: detected.languages,
    frameworks: detected.frameworks || [],
    typescript: detected.typescript === true,
    packageManager: detected.packageManager,
    workspaces: detected.workspaces || [],
    workspaceTool: detected.workspaceTool || null,
  };
}

function buildPolicy(tier, detected) {
  const highTier = tier === 'L2' || tier === 'L3';

  return {
    version: 1,
    tier,
    stack: stackOf(detected),
    docs: {
      glossary: 'CONTEXT.md',
      contextMap: 'CONTEXT-MAP.md',
      adr: 'docs/adr',
      domain: 'docs/domain',
      data: 'docs/data',
      architecture: 'docs/architecture',
      issues: '.scratch',
      erGenerator: detected?.commands?.docs
        ? detected.commands.docs
        : '# TODO: wire the docs generator (see references/documentation.md)',
    },
    riskOverrides: {
      minTier: 'L1',
      paths: ['schema/**', 'migrations/**', 'infra/**', '.github/workflows/**'],
      topics: ['auth', 'permissions', 'tenant-isolation', 'public-api', 'pii'],
    },
    gates: {
      requireModelConfirmation: highTier,
      requireSeamConfirmation: true,
      requireTicketApproval: true,
      requireReview: true,
      requireHumanMerge: true,
    },
    protectedPaths: ['infra/**', 'schema/**', 'migrations/**', '.github/workflows/**'],
    requiredArtifacts: ['CONSTRAINTS.md'],
    checks: buildChecks(detected),
    review: {
      axes: ['standards', 'spec'],
      optionalAxes: ['model-drift', 'security'],
      maxReviewers: highTier ? 3 : 2,
    },
  };
}

function main() {
  let options;
  try {
    options = parseArgs(process.argv.slice(2));
  } catch (err) {
    if (err instanceof UsageError) {
      console.error(`init-policy: ${err.message}\n`);
      console.error(usage());
      process.exit(2);
    }
    throw err;
  }

  if (options.help) {
    console.log(usage());
    return;
  }

  const policyPath = options.path
    ? path.resolve(options.path)
    : path.join(path.resolve(options.dir), '.super-code', 'policy.json');

  let detected = null;
  if (options.detect) {
    detected = detect(path.resolve(options.dir));
    if (!options.json) {
      console.error(
        `init-policy: detected ${detected.languages.join(", ") || "(no manifest)"}; ` +
          `test=${detected.commands.test || "(none)"}`
      );
    }
  }

  const policy = buildPolicy(options.tier, detected);
  const serialized = `${JSON.stringify(policy, null, 2)}\n`;

  if (fs.existsSync(policyPath) && !options.force) {
    console.error(`init-policy: refusing to overwrite existing policy: ${policyPath}`);
    console.error('Use --force to replace it, or --dry-run to inspect the template.');
    process.exit(1);
  }

  if (options.dryRun) {
    if (options.json) {
      console.log(
        JSON.stringify(
          { ok: true, path: policyPath, wrote: false, policy },
          null,
          2,
        ),
      );
    } else {
      console.log(`# dry-run: would write ${policyPath}\n`);
      console.log(serialized);
    }
    return;
  }

  try {
    fs.mkdirSync(path.dirname(policyPath), { recursive: true });
    fs.writeFileSync(policyPath, serialized, {
      encoding: 'utf8',
      flag: options.force ? 'w' : 'wx',
    });
  } catch (err) {
    if (err && err.code === 'EEXIST') {
      console.error(`init-policy: refusing to overwrite existing policy: ${policyPath}`);
      process.exit(1);
    }
    console.error(`init-policy: cannot write ${policyPath}: ${err.message}`);
    process.exit(1);
  }

  if (options.json) {
    console.log(
      JSON.stringify(
        { ok: true, path: policyPath, wrote: true, policy },
        null,
        2,
      ),
    );
  } else {
    console.log(`Created ${policyPath}`);
    console.log(
      `  tier=${policy.tier} requireModelConfirmation=${policy.gates.requireModelConfirmation} ` +
        `maxReviewers=${policy.review.maxReviewers}`,
    );
    console.log('Review the policy before committing it; gates are project-specific.');
  }
}

try {
  main();
} catch (err) {
  console.error(`init-policy: unexpected error: ${err && err.stack ? err.stack : err}`);
  process.exit(2);
}
