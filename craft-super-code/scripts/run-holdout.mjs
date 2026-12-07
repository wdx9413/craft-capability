#!/usr/bin/env node
/**
 * run-holdout.mjs — held-out confirmation for the Super Code lexical router.
 *
 * Zero dependencies. Node.js >= 18.
 *
 * Design §10.7 rule 7 requires a description-optimization loop that is tuned
 * only on a train set and confirmed on queries that never entered the loop.
 * evals/cases/*.json is the train set (it is edited when a description is
 * tuned). evals/holdout/routing.json is the confirmation set: its prompts are
 * NEVER edited to fix a ranking, and they are never copied into a case file.
 *
 * This runner uses the same ./lib/lexical.mjs proxy as run-evals.mjs, so the
 * two numbers are comparable. It reports rank-1 and top-3 rates per skill and
 * overall, and exits 1 only when the holdout is *structurally* broken or drops
 * below --min-rank1. A low-but-real holdout score is data, not a build
 * failure: a TF-cosine proxy over short Chinese prompts is expected to miss
 * some paraphrases. Tier 2.5 (real-agent behavioral trigger) is the real gate.
 *
 * Usage:
 *   node scripts/run-holdout.mjs [--root DIR] [--file PATH] [--min-rank1 N]
 *                                [--json] [--verbose] [--help]
 *
 * Exit codes: 0 = pass (or below floor without --strict-floor), 1 = structural
 * error or floor failure, 2 = usage/IO error.
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadSkills, rankSkills, round } from './lib/lexical.mjs';

const DEFAULT_MIN_RANK1 = 60;
const DEFAULT_TOP_K = 3;

class UsageError extends Error {}

function usage() {
  return `run-holdout.mjs — held-out confirmation for the lexical router

Usage:
  node scripts/run-holdout.mjs [options]

Options:
  --root DIR        Package root (default: parent of this script)
  --file PATH       Holdout JSON file (default: <root>/evals/holdout/routing.json)
  --min-rank1 N     Holdout rank-1 floor in percent (default: ${DEFAULT_MIN_RANK1})
  --strict-floor    Fail when the floor is missed (default: report only)
  --json            Emit machine-readable JSON on stdout
  --verbose         Print every prompt's rank and top-3
  --help            Show this help and exit 0

Holdout file schema:
  {
    "description": "why these prompts are held out",
    "frozen": true,
    "prompts": [
      { "prompt": "...", "expect": "sc-retro", "top_k": 3 }
    ]
  }

Rules:
  - every prompt declares exactly one expected skill; a missing/unknown skill is
    a hard error;
  - "frozen": true is required — this file must never be tuned against;
  - top_k defaults to ${DEFAULT_TOP_K};
  - a miss is reported as a miss, never auto-fixed.

Exit codes: 0 pass, 1 structural error or floor failure (with --strict-floor),
2 usage/IO error.`;
}

function parseArgs(argv) {
  const args = {
    root: null,
    file: null,
    minRank1: DEFAULT_MIN_RANK1,
    strictFloor: false,
    json: false,
    verbose: false,
    help: false,
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    switch (arg) {
      case '--root':
        args.root = argv[++i];
        if (!args.root) throw new UsageError('--root requires a value');
        break;
      case '--file':
        args.file = argv[++i];
        if (!args.file) throw new UsageError('--file requires a value');
        break;
      case '--min-rank1': {
        const raw = argv[++i];
        if (!raw) throw new UsageError('--min-rank1 requires a value');
        const value = Number(raw);
        if (!Number.isFinite(value) || value < 0 || value > 100) {
          throw new UsageError('--min-rank1 must be a number between 0 and 100');
        }
        args.minRank1 = value;
        break;
      }
      case '--strict-floor':
        args.strictFloor = true;
        break;
      case '--json':
        args.json = true;
        break;
      case '--verbose':
        args.verbose = true;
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

function loadHoldout(filePath, byName) {
  const errors = [];
  let parsed;

  try {
    parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch (err) {
    return { errors: [`cannot read holdout file: ${err.message}`], prompts: [], description: '' };
  }

  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { errors: ['holdout file must be a JSON object'], prompts: [], description: '' };
  }

  if (parsed.frozen !== true) {
    errors.push('holdout file must set "frozen": true — it is never tuned against');
  }

  const prompts = [];
  if (!Array.isArray(parsed.prompts) || parsed.prompts.length === 0) {
    errors.push('holdout file must contain a non-empty "prompts" array');
  } else {
    parsed.prompts.forEach((entry, index) => {
      const label = `prompts[${index}]`;
      if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
        errors.push(`${label} must be an object`);
        return;
      }
      const prompt = typeof entry.prompt === 'string' ? entry.prompt.trim() : '';
      if (!prompt) errors.push(`${label}.prompt must be a non-empty string`);

      const expect = typeof entry.expect === 'string' ? entry.expect.trim() : '';
      if (!expect) errors.push(`${label}.expect must name the skill that should handle it`);
      else if (!byName.has(expect)) errors.push(`${label}.expect "${expect}" is not a loaded skill`);

      let topK = DEFAULT_TOP_K;
      if (entry.top_k !== undefined) {
        if (!Number.isInteger(entry.top_k) || entry.top_k < 1) {
          errors.push(`${label}.top_k must be an integer >= 1`);
        } else {
          topK = entry.top_k;
        }
      }

      if (prompt && expect) prompts.push({ prompt, expect, topK });
    });
  }

  return { errors, prompts, description: typeof parsed.description === 'string' ? parsed.description : '' };
}

function main() {
  let options;
  try {
    options = parseArgs(process.argv.slice(2));
  } catch (err) {
    if (err instanceof UsageError) {
      console.error(`run-holdout: ${err.message}\n`);
      console.error(usage());
      process.exit(2);
    }
    throw err;
  }

  if (options.help) {
    console.log(usage());
    return;
  }

  const here = path.dirname(fileURLToPath(import.meta.url));
  const root = options.root ? path.resolve(options.root) : path.resolve(here, '..');
  const filePath = options.file
    ? path.resolve(options.file)
    : path.join(root, 'evals', 'holdout', 'routing.json');

  if (!fs.existsSync(filePath)) {
    console.error(`run-holdout: holdout file not found: ${filePath}`);
    process.exit(2);
  }

  let skills;
  let byName;
  try {
    ({ skills, byName } = loadSkills(root));
  } catch (err) {
    console.error(`run-holdout: ${err.message}`);
    process.exit(2);
  }

  const holdout = loadHoldout(filePath, byName);
  const errors = [...holdout.errors];
  const misses = [];

  const results = holdout.prompts.map((entry) => {
    const ranking = rankSkills(entry.prompt, skills);
    const rank = ranking.findIndex((item) => item.skill.name === entry.expect) + 1;
    const score = rank > 0 ? ranking[rank - 1].score : 0;
    const hitAtK = rank > 0 && rank <= entry.topK;

    if (!hitAtK) {
      misses.push(
        `expected ${entry.expect}, got rank ${rank} (top_k=${entry.topK}): "${entry.prompt}"`,
      );
    }

    return {
      prompt: entry.prompt,
      expect: entry.expect,
      topK: entry.topK,
      rank,
      score: round(score),
      rank1: rank === 1,
      hitAtK,
      top3: ranking.slice(0, 3).map((item) => ({
        skill: item.skill.name,
        score: round(item.score),
      })),
    };
  });

  const total = results.length;
  const rank1Hits = results.filter((r) => r.rank1).length;
  const topKHits = results.filter((r) => r.hitAtK).length;
  const rank1Rate = total > 0 ? round((rank1Hits / total) * 100, 1) : null;
  const topKRate = total > 0 ? round((topKHits / total) * 100, 1) : null;
  const floorMet = rank1Rate === null || rank1Rate >= options.minRank1;

  if (!floorMet && options.strictFloor) {
    errors.push(`holdout rank-1 ${rank1Rate}% is below the floor ${options.minRank1}%`);
  }

  const report = {
    ok: errors.length === 0,
    root,
    file: filePath,
    description: holdout.description,
    minRank1: options.minRank1,
    strictFloor: options.strictFloor,
    rank1: { hits: rank1Hits, total, rate: rank1Rate, floorMet },
    topK: { hits: topKHits, total, rate: topKRate, k: DEFAULT_TOP_K },
    results,
    misses,
    errors,
  };

  if (options.json) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    console.log(`run-holdout: ${filePath}`);
    if (holdout.description) console.log(`  ${holdout.description}`);
    console.log(`  ${total} frozen prompt(s), top_k=${DEFAULT_TOP_K}\n`);
    for (const r of results) {
      const mark = r.rank1 ? 'OK  ' : r.hitAtK ? 'TOP-K' : 'MISS';
      console.log(`${mark} rank ${r.rank} want ${r.expect} | ${r.prompt}`);
      if (!r.rank1 && options.verbose) {
        console.log(`       top: ${r.top3.map((t) => `${t.skill}:${t.score}`).join(' ')}`);
      }
    }
    console.log(
      `\nHoldout rank-1: ${rank1Hits}/${total} = ${rank1Rate}% ` +
        `(floor ${options.minRank1}%${options.strictFloor ? ', strict' : ', reported only'})`,
    );
    console.log(`Holdout top-${DEFAULT_TOP_K}: ${topKHits}/${total} = ${topKRate}%`);
    for (const miss of misses) console.log(`  MISS  ${miss}`);
    for (const err of errors) console.log(`  ERROR ${err}`);
    console.log(`\nSummary: ${errors.length} error(s) — ${report.ok ? 'PASS' : 'FAIL'}`);
  }

  process.exitCode = report.ok ? 0 : 1;
}

try {
  main();
} catch (err) {
  console.error(`run-holdout: unexpected error: ${err && err.stack ? err.stack : err}`);
  process.exit(2);
}
