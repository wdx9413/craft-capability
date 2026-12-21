#!/usr/bin/env node
/**
 * check-artifacts.mjs — verify the Super Code §7.2 artifact registry.
 *
 * Zero dependencies. Node.js >= 18.
 *
 * The design doc §7.2 is the single source of truth for artifacts: every row
 * must declare a class (derived / synthesis / decision), a canonical path, a
 * generator, a confirmer, and a staleness rule. This script carries that
 * 21-row registry as data and validates it. With --root DIR it also checks the
 * artifacts that actually exist in a project:
 *
 *   - derived artifacts (.md) must contain "Generated from:" — a missing marker
 *     means someone hand-edited a generated file;
 *   - synthesis / decision artifacts must carry the three-line header:
 *       Status: current | stale | superseded
 *       Last verified: YYYY-MM-DD
 *       Owner: @human
 *   - a Last verified date older than 90 days warns;
 *   - an Owner that looks like a team ("team", "group", ...) warns;
 *   - files that do not exist warn (many projects legitimately omit some of
 *     the 21 artifacts); --strict turns those warnings into errors.
 *
 * Dynamic paths such as docs/domain/states/<entity>.md or
 * .craft/tmp/tasks/<task>/state.json are validated in the registry but skipped for
 * project existence checks.
 *
 * Usage:
 *   node scripts/check-artifacts.mjs [--registry FILE] [--root DIR]
 *                                    [--strict] [--list] [--json] [--help]
 *
 * Exit codes: 0 = pass, 1 = registry/artifact errors, 2 = usage/IO error.
 */

import fs from 'node:fs';
import path from 'node:path';

const CLASS_ALIASES = new Map([
  ['derived', 'derived'],
  ['派生型', 'derived'],
  ['synthesis', 'synthesis'],
  ['综合型', 'synthesis'],
  ['decision', 'decision'],
  ['决策型', 'decision'],
]);

// §7.2 decision table, rows 1-21.
const BUILTIN_REGISTRY = [
  {
    no: 1,
    id: 'glossary',
    title: 'Ubiquitous Language glossary',
    class: 'decision',
    canonicalPath: 'CONTEXT.md',
    generator: 'AI proposes',
    confirmer: 'domain expert (human)',
    stalenessRule:
      'update on any term change; never delete, mark Deprecated; a term change is a model change and goes through review',
    scope: 'when affected',
  },
  {
    no: 2,
    id: 'bounded-context-canvas',
    title: 'Bounded Context Canvas',
    class: 'synthesis',
    canonicalPath: 'src/<context>/CONTEXT.md',
    generator: 'AI drafts',
    confirmer: 'architecture owner (human)',
    stalenessRule: 'on boundary change; quarterly review',
    scope: 'domain boundary changes',
  },
  {
    no: 3,
    id: 'context-map',
    title: 'Context Map',
    class: 'synthesis',
    canonicalPath: 'CONTEXT-MAP.md',
    generator: 'AI drafts',
    confirmer: 'architecture owner (human)',
    stalenessRule: 'on new context; quarterly review',
    scope: 'domain boundary changes',
  },
  {
    no: 4,
    id: 'aggregate-catalog',
    title: 'Aggregate catalog',
    class: 'synthesis',
    canonicalPath: 'docs/domain/aggregates.md',
    generator: 'AI extracts from grill and code',
    confirmer: 'domain expert (human)',
    stalenessRule: 'changes with ADRs; verify invariants on entity changes',
    scope: 'domain boundary changes',
  },
  {
    no: 5,
    id: 'domain-events',
    title: 'Domain event catalog',
    class: 'synthesis',
    canonicalPath: 'docs/domain/events.md',
    generator: 'AI distills from code and conversation',
    confirmer: 'domain expert (human)',
    stalenessRule: 'on event contract change',
    scope: 'domain boundary changes',
  },
  {
    no: 6,
    id: 'logical-er',
    title: 'Logical ER model',
    class: 'synthesis',
    canonicalPath: 'docs/data/logical-er.md',
    generator: 'AI drafts',
    confirmer: 'data owner (human)',
    stalenessRule: 'on model change; requires Last verified',
    scope: 'when affected',
  },
  {
    no: 7,
    id: 'physical-erd',
    title: 'Physical ERD',
    class: 'derived',
    canonicalPath: 'docs/data/physical-er.md',
    generator: 'script from DDL/migrations (docs:generate)',
    confirmer: 'none — review the schema; CI diffs the output',
    stalenessRule: 'CI regenerates; a non-empty diff fails',
    scope: 'when affected',
  },
  {
    no: 8,
    id: 'data-dictionary',
    title: 'Data dictionary',
    class: 'synthesis',
    canonicalPath: 'docs/data/data-dictionary.md',
    generator: 'script for structural columns; AI for semantic columns',
    confirmer: 'data owner (human)',
    stalenessRule:
      'structural columns are checked in CI; semantic columns carry Last verified',
    scope: 'when affected',
  },
  {
    no: 9,
    id: 'state-machines',
    title: 'State machine',
    class: 'synthesis',
    canonicalPath: 'docs/domain/states/<entity>.md',
    generator: 'AI',
    confirmer: 'domain expert (human)',
    stalenessRule: 'on code enum change',
    scope: 'when affected',
  },
  {
    no: 10,
    id: 'c4-context-container',
    title: 'C4 Context / Container',
    class: 'synthesis',
    canonicalPath: 'docs/architecture/c4-*.md',
    generator: 'AI generates',
    confirmer: 'architecture owner (human)',
    stalenessRule: 'quarterly or on a major change',
    scope: 'domain boundary changes',
  },
  {
    no: 11,
    id: 'c4-component-code',
    title: 'C4 Component / Code',
    class: 'derived',
    canonicalPath: '(not committed — generated on demand)',
    generator: 'script from code, on demand',
    confirmer: 'none',
    stalenessRule: 'never committed',
    scope: 'n/a',
  },
  {
    no: 12,
    id: 'api-contract',
    title: 'API contract',
    class: 'decision',
    canonicalPath: 'openapi.yaml',
    generator: 'human designs; AI drafts',
    confirmer: 'API owner (human)',
    stalenessRule: 'CI lint plus breaking-change check',
    scope: 'when external consumers exist',
  },
  {
    no: 13,
    id: 'adr',
    title: 'Architecture Decision Record',
    class: 'decision',
    canonicalPath: 'docs/adr/NNNN-*.md',
    generator: 'AI drafts',
    confirmer: 'human signs',
    stalenessRule: 'immutable; only superseded',
    scope: 'when hard to reverse',
  },
  {
    no: 14,
    id: 'requirements',
    title: '需求说明',
    class: 'synthesis',
    canonicalPath: '.craft/tmp/tasks/<task>/state.json',
    generator: 'AI',
    confirmer: 'human confirms key choices in manual mode, agent checks acceptance criteria',
    stalenessRule: 'refresh on plan change',
    scope: 'when affected',
  },
  {
    no: 15,
    id: 'delivery-plan',
    title: '实施计划',
    class: 'synthesis',
    canonicalPath: '.craft/tmp/tasks/<task>/stages.json',
    generator: 'AI',
    confirmer: 'human confirms key choices in manual mode, agent checks dependencies and scope',
    stalenessRule: 'refresh on plan or dependency change',
    scope: 'when affected',
  },
  {
    no: 16,
    id: 'definition-of-done',
    title: 'Definition of Done',
    class: 'decision',
    canonicalPath: 'CONSTRAINTS.md',
    generator: 'human',
    confirmer: 'human',
    stalenessRule: 'quarterly review; can only tighten',
    scope: 'project once',
  },
  {
    no: 17,
    id: 'learning-record',
    title: 'Learning record',
    class: 'synthesis',
    canonicalPath: '.tmp/craft/super-code-learnings/',
    generator: 'AI proposes',
    confirmer: 'human promotes',
    stalenessRule: 'see §9.3 state machine; ttl_days and last_verified_ref',
    scope: 'every retro',
  },
  {
    no: 18,
    id: 'migration-plan',
    title: 'Migration plan',
    class: 'synthesis',
    canonicalPath: 'docs/data/migrations/NN-*.md',
    generator: 'AI drafts',
    confirmer: 'data owner (human)',
    stalenessRule: 'archived after migration',
    scope: 'on schema change',
  },
  {
    no: 19,
    id: 'runbook',
    title: 'Release and rollback runbook',
    class: 'synthesis',
    canonicalPath: 'docs/runbooks/<feature>.md',
    generator: 'AI drafts',
    confirmer: 'operations owner (human)',
    stalenessRule: 'review before every release',
    scope: 'cross-module or risky change',
  },
  {
    no: 20,
    id: 'observability',
    title: 'Observability notes',
    class: 'synthesis',
    canonicalPath: 'docs/runbooks/<feature>.md#observability',
    generator: 'AI drafts',
    confirmer: 'operations owner (human)',
    stalenessRule: 'same lifecycle as the runbook',
    scope: 'new critical path',
  },
  {
    no: 21,
    id: 'data-classification-pii',
    title: 'Data classification / PII notes',
    class: 'synthesis',
    canonicalPath: 'docs/data/data-dictionary.md#semantic',
    generator: 'AI drafts',
    confirmer: 'data owner (human)',
    stalenessRule: 'same lifecycle as the data dictionary',
    scope: 'new persisted field',
  },
];

const STATUS_RE =
  /^\s*(?:#{1,6}\s+)?(?:\*\*)?(?:<!--\s*)?(?:#|\/\/|\/\*|\*)?\s*(?:\*\*)?Status:(?:\*\*)?\s*(current|stale|superseded)\b/im;
const VERIFIED_RE =
  /^\s*(?:#{1,6}\s+)?(?:\*\*)?(?:<!--\s*)?(?:#|\/\/|\/\*|\*)?\s*(?:\*\*)?Last verified:(?:\*\*)?\s*(\d{4}-\d{2}-\d{2})\b/im;
const OWNER_RE =
  /^\s*(?:#{1,6}\s+)?(?:\*\*)?(?:<!--\s*)?(?:#|\/\/|\/\*|\*)?\s*(?:\*\*)?Owner:(?:\*\*)?\s*([^\n]+)/im;
const GENERATED_RE = /Generated from:\s*\S+/i;

const STALE_AFTER_DAYS = 90;

class UsageError extends Error {}

function usage() {
  return `check-artifacts.mjs — verify the §7.2 artifact registry

Usage:
  node scripts/check-artifacts.mjs [options]

Options:
  --registry FILE  Validate an external registry JSON instead of the built-in
                   21-row §7.2 table (accepts [ ... ] or { "artifacts": [ ... ] })
  --root DIR       Project root to check existing artifacts in
  --strict         Treat missing artifacts as errors
  --list           Print the validated registry
  --json           Emit machine-readable JSON on stdout
  --help           Show this help and exit 0

Registry requirements per artifact:
  class (derived|synthesis|decision), canonical path, generator, confirmer,
  staleness rule. Class rules:
    derived   -> generator must be a script/generator, not AI authorship
    synthesis -> AI-drafted or script-assisted, with a human confirmer
    decision  -> human-confirmed/signed

Project checks (with --root):
  derived .md files must contain "Generated from:".
  synthesis/decision files must contain Status / Last verified / Owner.
  90-day-old Last verified and team-like Owner values warn.
  Missing artifacts warn unless --strict.

Exit codes: 0 pass, 1 errors, 2 usage/IO error.`;
}

function parseArgs(argv) {
  const args = {
    registry: null,
    root: null,
    strict: false,
    list: false,
    json: false,
    help: false,
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    switch (arg) {
      case '--registry':
        args.registry = argv[++i];
        if (!args.registry) throw new UsageError('--registry requires a value');
        break;
      case '--root':
        args.root = argv[++i];
        if (!args.root) throw new UsageError('--root requires a value');
        break;
      case '--strict':
        args.strict = true;
        break;
      case '--list':
        args.list = true;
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

function normalizeClass(value) {
  if (typeof value !== 'string') return null;
  return CLASS_ALIASES.get(value.trim().toLowerCase()) || null;
}

function isSentinelPath(value) {
  return /^\(.*\)$/.test(value.trim());
}

function isDynamicPath(value) {
  return /[<*]/.test(value);
}

function pickString(entry, keys) {
  for (const key of keys) {
    if (typeof entry[key] === 'string' && entry[key].trim()) return entry[key].trim();
  }
  return '';
}

function validateRegistry(rawArtifacts, source) {
  const errors = [];
  const warnings = [];
  const artifacts = [];

  if (!Array.isArray(rawArtifacts)) {
    return {
      source,
      artifacts,
      errors: ['registry must be an array or an object with an "artifacts" array'],
      warnings,
    };
  }

  if (rawArtifacts.length === 0) errors.push('registry is empty');

  const seenIds = new Map();
  const seenPaths = new Map();

  rawArtifacts.forEach((entry, index) => {
    const fallback = entry && entry.no !== undefined ? `#${entry.no}` : `#${index + 1}`;
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
      errors.push(`artifact[${index}] must be an object`);
      return;
    }

    const id = pickString(entry, ['id', 'artifact', 'name']) || fallback;
    const label = `artifact ${id}`;

    const artifact = {
      no: entry.no,
      id,
      title: pickString(entry, ['title', 'name']),
      class: normalizeClass(entry.class ?? entry.type),
      canonicalPath: pickString(entry, [
        'canonicalPath',
        'canonical_path',
        'path',
        'canonical',
      ]),
      generator: pickString(entry, ['generator', 'generatedBy', 'generated_by']),
      confirmer: pickString(entry, ['confirmer', 'confirmedBy', 'confirmed_by']),
      stalenessRule: pickString(entry, [
        'stalenessRule',
        'staleness_rule',
        'staleness',
        'expiryRule',
        'expiry_rule',
      ]),
      scope: entry.scope,
    };

    if (seenIds.has(id)) {
      errors.push(`${label}: duplicate id (first at index ${seenIds.get(id)})`);
    } else {
      seenIds.set(id, index);
    }

    if (!artifact.class) {
      errors.push(
        `${label}: class must be derived|synthesis|decision (or 派生型|综合型|决策型), got "${entry.class ?? entry.type}"`,
      );
    }

    for (const field of ['canonicalPath', 'generator', 'confirmer', 'stalenessRule']) {
      if (!artifact[field]) errors.push(`${label}: missing non-empty ${field}`);
    }

    if (artifact.canonicalPath) {
      const pathKey = artifact.canonicalPath.toLowerCase();
      if (seenPaths.has(pathKey)) {
        errors.push(
          `${label}: duplicate canonicalPath "${artifact.canonicalPath}" (first at index ${seenPaths.get(pathKey)})`,
        );
      } else {
        seenPaths.set(pathKey, index);
      }

      if (!isSentinelPath(artifact.canonicalPath)) {
        if (/\\/.test(artifact.canonicalPath)) {
          warnings.push(`${label}: canonicalPath uses backslashes; use forward slashes`);
        }
        if (path.isAbsolute(artifact.canonicalPath)) {
          errors.push(
            `${label}: canonicalPath must be repo-relative, got absolute "${artifact.canonicalPath}"`,
          );
        }
        if (artifact.canonicalPath.split('/').includes('..')) {
          errors.push(`${label}: canonicalPath must not escape the repo with ".."`);
        }
      }
    }

    if (artifact.stalenessRule && artifact.stalenessRule.length < 10) {
      warnings.push(`${label}: stalenessRule is very short`);
    }

    if (artifact.class === 'derived') {
      if (!/script|generat|derive|ci|on demand/i.test(artifact.generator)) {
        errors.push(
          `${label}: derived artifacts must name a script/generator, got "${artifact.generator}"`,
        );
      }
    } else if (artifact.class === 'synthesis') {
      if (!/AI|script/i.test(artifact.generator)) {
        errors.push(
          `${label}: synthesis artifacts must be AI-drafted or script-assisted, got "${artifact.generator}"`,
        );
      }
      if (!/human|owner|expert|architect|reviewer|review|sign/i.test(artifact.confirmer)) {
        errors.push(
          `${label}: synthesis artifacts need a human confirmer, got "${artifact.confirmer}"`,
        );
      }
    } else if (artifact.class === 'decision') {
      if (!/human|owner|expert|architect|sign|review/i.test(artifact.confirmer)) {
        errors.push(
          `${label}: decision artifacts must be human-confirmed/signed, got "${artifact.confirmer}"`,
        );
      }
    }

    artifacts.push(artifact);
  });

  return { source, artifacts, errors, warnings };
}

function loadRegistry(registryPath) {
  let parsed;
  try {
    parsed = JSON.parse(fs.readFileSync(path.resolve(registryPath), 'utf8'));
  } catch (err) {
    throw new UsageError(`cannot read registry ${registryPath}: ${err.message}`);
  }

  const artifacts = Array.isArray(parsed) ? parsed : parsed && parsed.artifacts;
  return validateRegistry(artifacts, path.resolve(registryPath));
}

function daysSince(dateString) {
  const date = new Date(`${dateString}T00:00:00Z`);
  if (Number.isNaN(date.getTime())) return null;
  return (Date.now() - date.getTime()) / 86400000;
}

function checkProjectArtifacts(artifacts, root, strict) {
  const errors = [];
  const warnings = [];
  const checks = [];
  const seenFiles = new Map();

  for (const artifact of artifacts) {
    const check = {
      id: artifact.id,
      class: artifact.class,
      path: artifact.canonicalPath,
      status: 'ok',
      errors: [],
      warnings: [],
      notes: [],
    };

    if (isSentinelPath(artifact.canonicalPath)) {
      check.status = 'skipped';
      check.notes.push('not committed / generated on demand');
      checks.push(check);
      continue;
    }

    if (isDynamicPath(artifact.canonicalPath)) {
      check.status = 'skipped';
      check.notes.push('dynamic path; existence and header checks skipped');
      checks.push(check);
      continue;
    }

    const withoutFragment = artifact.canonicalPath.split('#')[0];
    const isDirectory = withoutFragment.endsWith('/');
    const relative = withoutFragment.replace(/\/+$/, '');
    const resolved = path.resolve(root, relative);
    const fileKey = resolved.toLowerCase();

    if (seenFiles.has(fileKey)) {
      check.status = 'skipped';
      check.notes.push(`shares a file with artifact ${seenFiles.get(fileKey)}`);
      checks.push(check);
      continue;
    }
    seenFiles.set(fileKey, artifact.id);

    if (!fs.existsSync(resolved)) {
      const message = `missing artifact ${artifact.id} at ${artifact.canonicalPath}`;
      if (strict) {
        errors.push(message);
        check.status = 'error';
        check.errors.push(message);
      } else {
        warnings.push(message);
        check.status = 'missing';
        check.warnings.push(message);
      }
      checks.push(check);
      continue;
    }

    let stat;
    try {
      stat = fs.statSync(resolved);
    } catch (err) {
      const message = `cannot stat ${artifact.canonicalPath}: ${err.message}`;
      errors.push(message);
      check.status = 'error';
      check.errors.push(message);
      checks.push(check);
      continue;
    }

    if (isDirectory || stat.isDirectory()) {
      check.status = 'skipped';
      check.notes.push('directory artifact; header check not applicable');
      checks.push(check);
      continue;
    }

    let head;
    try {
      head = fs.readFileSync(resolved, 'utf8').split(/\r?\n/).slice(0, 40).join('\n');
    } catch (err) {
      const message = `cannot read ${artifact.canonicalPath}: ${err.message}`;
      errors.push(message);
      check.status = 'error';
      check.errors.push(message);
      checks.push(check);
      continue;
    }

    const addError = (message) => {
      errors.push(`${artifact.id}: ${message}`);
      check.errors.push(message);
    };
    const addWarning = (message) => {
      warnings.push(`${artifact.id}: ${message}`);
      check.warnings.push(message);
    };

    if (artifact.class === 'derived') {
      if (/\.md$/i.test(withoutFragment)) {
        if (!GENERATED_RE.test(head)) {
          addError(
            'derived artifact is missing the "Generated from:" header; it may have been hand-edited',
          );
        }
      } else {
        check.notes.push('non-markdown derived artifact; generated-marker check skipped');
      }
    } else {
      const status = head.match(STATUS_RE);
      const verified = head.match(VERIFIED_RE);
      const owner = head.match(OWNER_RE);

      if (!status) {
        addError(
          'missing "Status: current|stale|superseded" header (synthesis/decision artifact)',
        );
      } else if (status[1].toLowerCase() !== 'current') {
        addWarning(`artifact is marked Status: ${status[1]}`);
      }

      if (!verified) {
        addError('missing "Last verified: YYYY-MM-DD" header');
      } else {
        const age = daysSince(verified[1]);
        if (age === null) {
          addError(`invalid Last verified date "${verified[1]}"`);
        } else if (age > STALE_AFTER_DAYS) {
          addWarning(
            `Last verified ${verified[1]} is ${Math.round(age)} days old (> ${STALE_AFTER_DAYS}); mark stale or re-verify`,
          );
        }
      }

      if (!owner) {
        addError('missing "Owner:" header');
      } else {
        const ownerName = owner[1].trim();
        if (/^(team|the team|group|everyone|all|tbd|n\/a|none)$/i.test(ownerName) || /\bteam\b/i.test(ownerName)) {
          addWarning(`Owner "${ownerName}" looks like a team; the registry requires a person`);
        }
      }
    }

    check.status = check.errors.length > 0 ? 'error' : check.warnings.length > 0 ? 'warn' : 'ok';
    checks.push(check);
  }

  return { checks, errors, warnings };
}

function printRegistry(artifacts) {
  for (const artifact of artifacts) {
    const number = artifact.no !== undefined ? `#${artifact.no} ` : '';
    console.log(`${number}${artifact.id} [${artifact.class}] ${artifact.canonicalPath}`);
    console.log(`   generator: ${artifact.generator}`);
    console.log(`   confirmer: ${artifact.confirmer}`);
    console.log(`   staleness: ${artifact.stalenessRule}`);
  }
}

function printHuman(report, options) {
  console.log(
    `check-artifacts: registry=${report.registry.source} ` +
      `(${report.registry.artifacts.length} artifact(s))`,
  );

  if (options.list) printRegistry(report.registry.artifacts);

  for (const err of report.registry.errors) console.log(`  REGISTRY ERROR ${err}`);
  for (const warning of report.registry.warnings) console.log(`  REGISTRY WARN  ${warning}`);

  if (report.project) {
    console.log(`\nProject: ${report.project.root}`);
    for (const check of report.project.checks) {
      if (check.errors.length === 0 && check.warnings.length === 0) continue;
      console.log(`  ${check.status.toUpperCase()} ${check.id} (${check.path})`);
      for (const err of check.errors) console.log(`    ERROR ${err}`);
      for (const warning of check.warnings) console.log(`    WARN  ${warning}`);
    }
    console.log(
      `\nProject checks: ${report.project.checks.length} artifact(s), ` +
        `${report.project.errors.length} error(s), ${report.project.warnings.length} warning(s)`,
    );
  } else {
    console.log('\nNo --root given; only the registry contract was validated.');
  }

  console.log(
    `\nSummary: ${report.summary.errors} error(s), ${report.summary.warnings} warning(s) — ` +
      `${report.ok ? 'PASS' : 'FAIL'}`,
  );
}

function main() {
  let options;
  try {
    options = parseArgs(process.argv.slice(2));
  } catch (err) {
    if (err instanceof UsageError) {
      console.error(`check-artifacts: ${err.message}\n`);
      console.error(usage());
      process.exit(2);
    }
    throw err;
  }

  if (options.help) {
    console.log(usage());
    return;
  }

  let registry;
  try {
    registry = options.registry
      ? loadRegistry(options.registry)
      : validateRegistry(BUILTIN_REGISTRY, 'builtin §7.2');
  } catch (err) {
    console.error(`check-artifacts: ${err.message}`);
    process.exit(2);
  }

  let project = null;
  if (options.root) {
    const root = path.resolve(options.root);
    if (!fs.existsSync(root) || !fs.statSync(root).isDirectory()) {
      console.error(`check-artifacts: project root not found: ${root}`);
      process.exit(2);
    }
    const checked = checkProjectArtifacts(registry.artifacts, root, options.strict);
    project = { root, ...checked, notes: [] };
  }

  const errors = [
    ...registry.errors,
    ...(project ? project.errors : []),
  ];
  const warnings = [
    ...registry.warnings,
    ...(project ? project.warnings : []),
  ];

  const report = {
    ok: errors.length === 0,
    registry: {
      source: registry.source,
      artifacts: registry.artifacts,
      errors: registry.errors,
      warnings: registry.warnings,
    },
    project: project
      ? {
          root: project.root,
          checks: project.checks,
          errors: project.errors,
          warnings: project.warnings,
        }
      : null,
    summary: {
      artifacts: registry.artifacts.length,
      errors: errors.length,
      warnings: warnings.length,
      registryErrors: registry.errors.length,
      projectErrors: project ? project.errors.length : 0,
    },
    errors,
    warnings,
  };

  if (options.json) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    printHuman(report, options);
  }

  process.exitCode = report.ok ? 0 : 1;
}

try {
  main();
} catch (err) {
  console.error(
    `check-artifacts: unexpected error: ${err && err.stack ? err.stack : err}`,
  );
  process.exit(2);
}
