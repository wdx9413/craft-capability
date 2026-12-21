#!/usr/bin/env node
/**
 * run-evals.mjs — Tier 2 lexical routing eval runner for the Super Code pack.
 *
 * Zero dependencies. Node.js >= 18.
 *
 * This is a cheap lexical proxy, not a model judge. It loads every
 * skills/*\/SKILL.md, builds a term-frequency vector from each skill's
 * name + description, and ranks skills against trigger prompts with cosine
 * similarity. The tokenizer and vector code live in ./lib/lexical.mjs so the
 * held-out runner (run-holdout.mjs) measures with the exact same proxy. It
 * then checks:
 *
 *   - case-file schema (skill_name, trigger.positive, trigger.negative, evals);
 *   - every negative prompt declares an `owner` skill (hard error);
 *   - each positive prompt reaches its target skill within top_k
 *     (default top_k = 3; a signature ask is tightened to 1);
 *   - the overall rank-1 hit rate is >= --min-rank1 (default 80%);
 *   - collision adjacency for the named pairs:
 *       sc-model  <-> sc-requirements
 *       sc-review <-> sc-tdd
 *       sc-retro  <-> sc-learn
 *       sc-grill  <-> sc-requirements
 *     cosine is computed description-vs-description on the same tokenizer,
 *     warning at >= 0.5 and failing at >= 0.75.
 *
 * Case files live in evals/cases/*.json by default. A missing directory is a
 * skip (exit 0 with a warning) so the pack can adopt evals incrementally; use
 * --require-cases to turn that into a failure.
 *
 * Usage:
 *   node scripts/run-evals.mjs [--root DIR] [--cases PATH] [--min-rank1 N]
 *                              [--require-cases] [--json] [--verbose] [--help]
 *
 * Exit codes: 0 = pass, 1 = eval/schema/collision failure, 2 = usage/IO error.
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { cosine, loadSkills, makeVector, rankSkills, round } from './lib/lexical.mjs';

const DEFAULT_TOP_K = 3;
const DEFAULT_MIN_RANK1 = 90;
const WARN_COLLISION = 0.5;
const ERROR_COLLISION = 0.75;

const COLLISION_PAIRS = [
  ['sc-model', 'sc-requirements'],
  ['sc-review', 'sc-tdd'],
  ['sc-retro', 'sc-learn'],
  ['sc-grill', 'sc-requirements'],
  ['super-code', 'sc-classify'],
  ['sc-audit', 'sc-review'],
  ['sc-orchestrate', 'sc-plan'],
  ['sc-loop', 'sc-tdd'],
];

class UsageError extends Error {}

function usage() {
  return `run-evals.mjs — Tier 2 lexical routing eval runner

Usage:
  node scripts/run-evals.mjs [options]

Options:
  --root DIR        Package root (default: parent of this script)
  --cases PATH      Case file or directory (default: <root>/evals/cases)
  --min-rank1 N     Rank-1 floor in percent, 0-100 (default: ${DEFAULT_MIN_RANK1})
  --require-cases   Fail when no case files are found instead of skipping
  --json            Emit machine-readable JSON on stdout
  --verbose         Print every prompt's rank and score
  --help            Show this help and exit 0

Case-file schema:
  {
    "skill_name": "sc-model",
    "trigger": {
      "positive": [ { "prompt": "...", "top_k": 1, "signature": true } ],
      "negative": [ { "prompt": "...", "owner": "sc-review" } ]
    },
    "evals": [
      {
        "id": 1,
        "kind": "execution" | "dialogue",
        "prompt": "...",
        "expected_output": "...",
        "files": ["..."],
        "assertions": ["..."]
      }
    ]
  }

Rules:
  - top_k defaults to ${DEFAULT_TOP_K}; a signature ask (signature: true or top_k: 1)
    is tightened to top_k = 1.
  - every negative MUST declare owner; a missing owner is a hard error.
  - the rank-1 floor applies to the overall positive hit rate; per-case rates
    below the floor are reported as warnings.
  - collision thresholds: warn at cosine >= ${WARN_COLLISION}, error at >= ${ERROR_COLLISION}
    for the four named adjacent pairs.

Exit codes: 0 pass, 1 failures, 2 usage/IO error.`;
}

function parseArgs(argv) {
  const args = {
    root: null,
    cases: null,
    minRank1: DEFAULT_MIN_RANK1,
    requireCases: false,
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
      case '--cases':
        args.cases = argv[++i];
        if (!args.cases) throw new UsageError('--cases requires a value');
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
      case '--require-cases':
        args.requireCases = true;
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

function discoverCaseFiles(casesPath) {
  if (!fs.existsSync(casesPath)) {
    return { exists: false, files: [] };
  }

  const stat = fs.statSync(casesPath);
  if (stat.isFile()) {
    return { exists: true, files: [casesPath] };
  }

  const files = fs
    .readdirSync(casesPath, { withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith('.json'))
    .map((entry) => path.join(casesPath, entry.name))
    .sort((a, b) => a.localeCompare(b));

  return { exists: true, files };
}

function validatePositive(entry, index, errors, warnings) {
  const label = `trigger.positive[${index}]`;
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
    errors.push(`${label} must be an object`);
    return null;
  }

  const prompt = typeof entry.prompt === 'string' ? entry.prompt.trim() : '';
  if (!prompt) errors.push(`${label}.prompt must be a non-empty string`);

  let topK;
  if (entry.top_k !== undefined) {
    if (!Number.isInteger(entry.top_k) || entry.top_k < 1) {
      errors.push(`${label}.top_k must be an integer >= 1`);
    } else {
      topK = entry.top_k;
    }
  }

  if (entry.signature !== undefined && typeof entry.signature !== 'boolean') {
    errors.push(`${label}.signature must be a boolean`);
  }

  const signature = entry.signature === true || topK === 1;
  if (entry.signature === true && topK !== undefined && topK > 1) {
    warnings.push(`${label}: signature ask tightens top_k from ${topK} to 1`);
  }

  return {
    prompt,
    topK: signature ? 1 : topK !== undefined ? topK : DEFAULT_TOP_K,
    signature,
    declaredTopK: topK,
  };
}

function validateNegative(entry, index, errors, warnings, byName) {
  const label = `trigger.negative[${index}]`;
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
    errors.push(`${label} must be an object`);
    return null;
  }

  const prompt = typeof entry.prompt === 'string' ? entry.prompt.trim() : '';
  if (!prompt) errors.push(`${label}.prompt must be a non-empty string`);

  const owner = typeof entry.owner === 'string' ? entry.owner.trim() : '';
  if (!owner) {
    // Hard rule from the design: a negative without an owner tests nothing.
    errors.push(`${label}.owner is required: every negative must name the skill that should handle it`);
  } else if (!byName.has(owner)) {
    warnings.push(`${label}.owner "${owner}" is not a loaded skill (it may not be implemented yet)`);
  }

  return { prompt, owner };
}

function validateEval(entry, index, errors, warnings) {
  const label = `evals[${index}]`;
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
    errors.push(`${label} must be an object`);
    return null;
  }

  if (entry.id === undefined || (typeof entry.id !== 'string' && typeof entry.id !== 'number')) {
    errors.push(`${label}.id must be a string or number`);
  }

  if (entry.kind !== 'execution' && entry.kind !== 'dialogue') {
    errors.push(`${label}.kind must be "execution" or "dialogue"`);
  }

  const prompt = typeof entry.prompt === 'string' ? entry.prompt.trim() : '';
  if (!prompt) errors.push(`${label}.prompt must be a non-empty string`);

  if (entry.expected_output !== undefined && typeof entry.expected_output !== 'string') {
    errors.push(`${label}.expected_output must be a string when present`);
  }

  if (entry.files !== undefined) {
    if (!Array.isArray(entry.files)) {
      errors.push(`${label}.files must be an array when present`);
    } else if (entry.files.some((file) => typeof file !== 'string' || !file.trim())) {
      errors.push(`${label}.files must contain only non-empty strings`);
    }
  }

  if (entry.assertions !== undefined) {
    if (!Array.isArray(entry.assertions)) {
      errors.push(`${label}.assertions must be an array when present`);
    } else {
      if (entry.assertions.some((assertion) => typeof assertion !== 'string' || !assertion.trim())) {
        errors.push(`${label}.assertions must contain only non-empty strings`);
      }
      if (entry.kind === 'execution' && entry.assertions.length === 0) {
        warnings.push(`${label}: execution eval has no assertions`);
      }
    }
  } else if (entry.kind === 'execution') {
    warnings.push(`${label}: execution eval has no assertions`);
  }

  return {
    id: entry.id,
    kind: entry.kind,
    prompt,
    expectedOutput: entry.expected_output,
    files: entry.files || [],
    assertions: entry.assertions || [],
  };
}

function validateCaseFile(filePath, byName) {
  const errors = [];
  const warnings = [];
  let parsed;

  try {
    parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch (err) {
    return {
      file: filePath,
      skillName: null,
      positives: [],
      negatives: [],
      evals: [],
      errors: [`invalid JSON: ${err.message}`],
      warnings,
    };
  }

  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return {
      file: filePath,
      skillName: null,
      positives: [],
      negatives: [],
      evals: [],
      errors: ['case file must be a JSON object'],
      warnings,
    };
  }

  const skillName = typeof parsed.skill_name === 'string' ? parsed.skill_name.trim() : '';
  if (!skillName) {
    errors.push('skill_name must be a non-empty string');
  } else if (!byName.has(skillName)) {
    errors.push(`skill_name "${skillName}" does not match any loaded skill`);
  }

  const trigger = parsed.trigger;
  if (!trigger || typeof trigger !== 'object' || Array.isArray(trigger)) {
    errors.push('trigger must be an object');
  }

  const positives = [];
  if (!trigger || !Array.isArray(trigger.positive)) {
    errors.push('trigger.positive must be an array');
  } else if (trigger.positive.length === 0) {
    errors.push('trigger.positive must not be empty');
  } else {
    trigger.positive.forEach((entry, index) => {
      const positive = validatePositive(entry, index, errors, warnings);
      if (positive) positives.push(positive);
    });
  }

  const negatives = [];
  if (!trigger || !Array.isArray(trigger.negative)) {
    errors.push('trigger.negative must be an array (declare owners for every negative)');
  } else {
    if (trigger.negative.length === 0) {
      warnings.push('trigger.negative is empty; the design baseline is at least 2 negatives');
    }
    trigger.negative.forEach((entry, index) => {
      const negative = validateNegative(entry, index, errors, warnings, byName);
      if (negative) negatives.push(negative);
    });
  }

  const evals = [];
  if (!Array.isArray(parsed.evals)) {
    errors.push('evals must be an array');
  } else {
    if (parsed.evals.length === 0) warnings.push('evals is empty');
    const seenIds = new Set();
    parsed.evals.forEach((entry, index) => {
      const ev = validateEval(entry, index, errors, warnings);
      if (ev) {
        const key = String(ev.id);
        if (seenIds.has(key)) errors.push(`evals[${index}].id "${key}" is duplicated in this case file`);
        else seenIds.add(key);
        evals.push(ev);
      }
    });
  }

  const allowedTop = new Set(['skill_name', 'trigger', 'evals']);
  for (const key of Object.keys(parsed)) {
    if (!allowedTop.has(key)) warnings.push(`unknown top-level key "${key}"`);
  }

  return { file: filePath, skillName, positives, negatives, evals, errors, warnings };
}

/** Longest common contiguous substring of two strings. */
function longestCommonSubstring(a, b) {
  if (!a || !b) return '';
  let best = '';
  let prev = new Array(b.length + 1).fill(0);
  for (let i = 1; i <= a.length; i += 1) {
    const cur = new Array(b.length + 1).fill(0);
    for (let j = 1; j <= b.length; j += 1) {
      if (a[i - 1] === b[j - 1]) {
        cur[j] = prev[j - 1] + 1;
        if (cur[j] > best.length) best = a.slice(i - cur[j], i);
      }
    }
    prev = cur;
  }
  return best;
}

function longestCommonCjk(a, b) {
  let best = '';
  const runsA = a.match(/[㐀-鿿]+/g) || [];
  const runsB = b.match(/[㐀-鿿]+/g) || [];
  for (const ra of runsA) {
    for (const rb of runsB) {
      const candidate = longestCommonSubstring(ra, rb);
      if (candidate.length > best.length) best = candidate;
    }
  }
  return best;
}

function longestCommonWordRun(a, b) {
  const wa = (a.match(/[A-Za-z0-9]+/g) || []).map((x) => x.toLowerCase());
  const wb = (b.match(/[A-Za-z0-9]+/g) || []).map((x) => x.toLowerCase());
  let best = 0;
  for (let i = 0; i < wa.length; i += 1) {
    for (let j = 0; j < wb.length; j += 1) {
      let k = 0;
      while (i + k < wa.length && j + k < wb.length && wa[i + k] === wb[j + k]) k += 1;
      if (k > best) best = k;
    }
  }
  return best;
}

/** Is a positive prompt copying a phrase from the skill description? */
function measureCopy(prompt, description) {
  const cjk = longestCommonCjk(prompt, description);
  const words = longestCommonWordRun(prompt, description);
  if (cjk.length >= 10 || words >= 5) {
    return {
      level: 'error',
      detail: cjk.length >= 10 ? `CJK phrase "${cjk}" (${cjk.length} chars)` : `${words} consecutive words`,
    };
  }
  if (cjk.length >= 8 || words >= 4) {
    return {
      level: 'warn',
      detail: cjk.length >= 8 ? `CJK phrase "${cjk}" (${cjk.length} chars)` : `${words} consecutive words`,
    };
  }
  return { level: 'ok', detail: '' };
}

function evaluateCase(caseData, skills, byName, minRank1) {
  const result = {
    ...caseData,
    ranking: [],
    positives: [],
    negatives: [],
    rank1: { hits: 0, total: 0, rate: null },
    errors: [...caseData.errors],
    warnings: [...caseData.warnings],
  };

  const target = caseData.skillName ? byName.get(caseData.skillName) : null;
  if (!target) return result;

  for (const positive of caseData.positives) {
    const ranking = rankSkills(positive.prompt, skills);
    const rank = ranking.findIndex((item) => item.skill === target) + 1;
    const score = rank > 0 ? ranking[rank - 1].score : 0;
    const rank1 = rank === 1;
    const hitAtK = rank > 0 && rank <= positive.topK;

    result.positives.push({
      prompt: positive.prompt,
      topK: positive.topK,
      signature: positive.signature,
      rank,
      score: round(score),
      rank1,
      hitAtK,
    });

    if (result.rank1.total === 0) result.ranking = ranking.map((item) => ({
      skill: item.skill.name,
      score: round(item.score),
    }));

    result.rank1.total += 1;
    if (rank1) result.rank1.hits += 1;

    if (!hitAtK) {
      const ranked = rank > 0 ? `rank ${rank} (score ${round(score)})` : 'not ranked';
      result.errors.push(
        `positive prompt did not reach ${target.name} within top_k=${positive.topK}: ` +
          `${ranked}; prompt: "${positive.prompt}"`,
      );
    }
  }

  result.rank1.rate =
    result.rank1.total > 0 ? round((result.rank1.hits / result.rank1.total) * 100, 1) : null;

  if (
    result.rank1.rate !== null &&
    result.rank1.rate < minRank1
  ) {
    result.warnings.push(
      `case rank-1 rate ${result.rank1.rate}% is below the ${minRank1}% floor`,
    );
  }

  // Design §10.7 rule 2: positive prompts must not copy the target skill's
  // own description wording. Cosine is the wrong measure here — every natural
  // prompt in this domain shares vocabulary with its description. What the
  // design actually forbids is copying a PHRASE. So we look for the longest
  // verbatim run: a CJK substring or a run of consecutive English words.
  // Error at >= 10 CJK chars / >= 5 words (sentence-like copying), warn at
  // >= 8 chars / >= 4 words.
  for (const positive of result.positives) {
    const proximity = measureCopy(positive.prompt, target.description);
    if (proximity.level === 'error') {
      result.errors.push(
        `positive prompt copies a phrase from the target description (${proximity.detail}); ` +
          `rewrite it in different words: "${positive.prompt}"`,
      );
    } else if (proximity.level === 'warn') {
      result.warnings.push(
        `positive prompt may copy the description wording (${proximity.detail}): "${positive.prompt}"`,
      );
    }
  }

  for (const negative of caseData.negatives) {
    const ranking = rankSkills(negative.prompt, skills);
    const ownRank = ranking.findIndex((item) => item.skill === target) + 1;
    const ownerSkill = negative.owner ? byName.get(negative.owner) : null;
    const ownerRank = ownerSkill
      ? ranking.findIndex((item) => item.skill === ownerSkill) + 1
      : null;

    result.negatives.push({
      prompt: negative.prompt,
      owner: negative.owner,
      ownRank,
      ownerRank,
    });

    if (ownRank === 1) {
      result.errors.push(
        `negative prompt was routed to ${target.name} itself: "${negative.prompt}" ` +
          `(declared owner: ${negative.owner || 'missing'})`,
      );
    }

    if (!ownerSkill) {
      if (negative.owner) {
        result.warnings.push(
          `negative owner "${negative.owner}" is not installed; cannot check owner rank for: "${negative.prompt}"`,
        );
      }
    } else if (ownerRank !== 1) {
      result.warnings.push(
        `negative prompt's declared owner ${negative.owner} ranks ${ownerRank}, not rank 1: ` +
          `"${negative.prompt}"`,
      );
    }
  }

  return result;
}

function checkCollisions(skills, byName, cases) {
  const errors = [];
  const warnings = [];
  const pairs = [];

  for (const [aName, bName] of COLLISION_PAIRS) {
    const a = byName.get(aName);
    const b = byName.get(bName);

    if (!a || !b) {
      const missing = [!a ? aName : null, !b ? bName : null].filter(Boolean).join(', ');
      warnings.push(`collision pair ${aName} <-> ${bName} skipped: missing skill(s) ${missing}`);
      continue;
    }

    const similarity = cosine(a.descriptionVector, b.descriptionVector);
    const level = similarity >= ERROR_COLLISION ? 'error' : similarity >= WARN_COLLISION ? 'warn' : 'ok';

    pairs.push({
      a: aName,
      b: bName,
      similarity: round(similarity),
      level,
    });

    if (level === 'error') {
      errors.push(
        `collision ${aName} <-> ${bName}: cosine ${round(similarity)} >= ${ERROR_COLLISION}`,
      );
    } else if (level === 'warn') {
      warnings.push(
        `collision ${aName} <-> ${bName}: cosine ${round(similarity)} >= ${WARN_COLLISION}`,
      );
    }
  }

  // Collision coverage: each named pair should have a negative in both
  // directions when case files exist (design §10.7 rule 4). Warnings only:
  // lexical ranking is a proxy and does not replace behavioral evals.
  if (cases.some((c) => c.errors.length === 0 && c.positives.length > 0)) {
    for (const [aName, bName] of COLLISION_PAIRS) {
      const a = byName.get(aName);
      const b = byName.get(bName);
      if (!a || !b) continue;

      const aToB = cases.some(
        (c) => c.skillName === aName && c.negatives.some((n) => n.owner === bName),
      );
      const bToA = cases.some(
        (c) => c.skillName === bName && c.negatives.some((n) => n.owner === aName),
      );

      if (!aToB) warnings.push(`collision pair ${aName} <-> ${bName}: missing negative example ${aName} -> ${bName}`);
      if (!bToA) warnings.push(`collision pair ${aName} <-> ${bName}: missing negative example ${bName} -> ${aName}`);
    }
  }

  // Full adjacency matrix for the skills named in the collision pairs.
  const matrixNames = [...new Set(COLLISION_PAIRS.flat())]
    .filter((name) => byName.has(name))
    .sort((a, b) => a.localeCompare(b));

  const matrix = matrixNames.map((rowName) => {
    const row = byName.get(rowName);
    return {
      skill: rowName,
      scores: matrixNames.map((colName) => {
        const col = byName.get(colName);
        return rowName === colName ? 1 : round(cosine(row.descriptionVector, col.descriptionVector));
      }),
    };
  });

  return { pairs, matrix: { names: matrixNames, rows: matrix }, errors, warnings };
}

function printHuman(report, options) {
  console.log(`run-evals: root=${report.root}`);
  console.log(
    `skills=${report.skills.length} cases=${report.cases.length} ` +
      `rank-1 floor=${report.minRank1}%`,
  );

  if (report.noCases) {
    console.log(`\nNo case files found at ${report.casesPath}`);
    console.log('Tier 2 routing was not evaluated (use --require-cases to fail instead of skipping).');
  }

  for (const caseData of report.cases) {
    if (caseData.errors.length === 0 && caseData.warnings.length === 0) {
      console.log(
        `\nPASS ${caseData.file} (${caseData.skillName}): ` +
          `${caseData.positives.length} positive, ${caseData.negatives.length} negative, ` +
          `${caseData.evals.length} eval(s)`,
      );
    } else {
      const label = caseData.errors.length > 0 ? 'FAIL' : 'WARN';
      console.log(
        `\n${label} ${caseData.file} (${caseData.skillName || 'unknown skill'}): ` +
          `${caseData.positives.length} positive, ${caseData.negatives.length} negative, ` +
          `${caseData.evals.length} eval(s)`,
      );
      for (const err of caseData.errors) console.log(`  ERROR ${err}`);
      for (const warning of caseData.warnings) console.log(`  WARN  ${warning}`);
    }

    if (options.verbose) {
      for (const positive of caseData.positives) {
        const mark = positive.rank1 ? 'rank-1' : `rank ${positive.rank}`;
        console.log(
          `    positive top_k=${positive.topK}${positive.signature ? ' (signature)' : ''}: ` +
            `${mark}, score ${positive.score}; "${positive.prompt}"`,
        );
      }
      for (const negative of caseData.negatives) {
        console.log(
          `    negative owner=${negative.owner || 'MISSING'} ownRank=${negative.ownRank} ` +
            `ownerRank=${negative.ownerRank ?? 'n/a'}; "${negative.prompt}"`,
        );
      }
    }
  }

  const rank1 = report.rank1;
  const rank1Label = rank1.total === 0 ? 'n/a' : `${rank1.rate}%`;
  console.log(
    `\nRank-1: ${rank1.hits}/${rank1.total} = ${rank1Label} ` +
      `(floor ${report.minRank1}%) ${rank1.ok ? 'PASS' : 'FAIL'}`,
  );

  console.log('\nCollision adjacency (description <-> description cosine):');
  if (report.collisions.matrix.names.length === 0) {
    console.log('  (no collision-pair skills loaded)');
  } else {
    const names = report.collisions.matrix.names;
    const width = 12;
    console.log(`  ${'skill'.padEnd(width)}${names.map((n) => n.padStart(width)).join('')}`);
    for (const row of report.collisions.matrix.rows) {
      const cells = row.scores.map((score) => score.toFixed(3).padStart(width)).join('');
      console.log(`  ${row.skill.padEnd(width)}${cells}`);
    }

    if (report.collisions.pairs.length === 0) {
      console.log('  (named pairs skipped: skills missing)');
    }
    for (const pair of report.collisions.pairs) {
      console.log(
        `  ${pair.a} <-> ${pair.b}: ${pair.similarity.toFixed(3)} ` +
          `(${pair.level === 'error' ? 'ERROR' : pair.level === 'warn' ? 'WARN' : 'ok'}; ` +
          `warn >= ${WARN_COLLISION}, error >= ${ERROR_COLLISION})`,
      );
    }
  }

  for (const warning of report.collisions.warnings || []) console.log(`  WARN  ${warning}`);
  for (const err of report.collisions.errors || []) console.log(`  ERROR ${err}`);

  console.log(
    `\nSummary: ${report.errors.length} error(s), ${report.warnings.length} warning(s) — ` +
      `${report.ok ? 'PASS' : 'FAIL'}`,
  );
}

function main() {
  let options;
  try {
    options = parseArgs(process.argv.slice(2));
  } catch (err) {
    if (err instanceof UsageError) {
      console.error(`run-evals: ${err.message}\n`);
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
  const casesPath = options.cases
    ? path.resolve(options.cases)
    : path.join(root, 'evals', 'cases');

  let skills;
  let byName;
  try {
    ({ skills, byName } = loadSkills(root));
  } catch (err) {
    console.error(`run-evals: ${err.message}`);
    process.exit(2);
  }

  if (skills.length === 0) {
    console.error(`run-evals: no skills found under ${path.join(root, 'skills')}`);
    process.exit(2);
  }

  const discovered = discoverCaseFiles(casesPath);
  const caseFiles = discovered.files;
  const caseData = caseFiles.map((file) => validateCaseFile(file, byName));

  const errors = [];
  const warnings = [];

  if (!discovered.exists) {
    const message =
      `no case files found at ${casesPath}; Tier 2 routing was not evaluated` +
      (options.requireCases ? '' : ' (skipping)');
    if (options.requireCases) errors.push(message);
    else warnings.push(message);
  } else if (caseFiles.length === 0) {
    const message = `case directory exists but contains no .json files: ${casesPath}`;
    if (options.requireCases) errors.push(message);
    else warnings.push(message);
  }

  const evaluated = caseData.map((data) => evaluateCase(data, skills, byName, options.minRank1));

  let totalPositives = 0;
  let totalRank1 = 0;
  for (const caseResult of evaluated) {
    totalPositives += caseResult.rank1.total;
    totalRank1 += caseResult.rank1.hits;
    errors.push(...caseResult.errors);
    warnings.push(...caseResult.warnings);
  }

  const overallRate = totalPositives > 0 ? round((totalRank1 / totalPositives) * 100, 1) : null;
  const rank1 = {
    hits: totalRank1,
    total: totalPositives,
    rate: overallRate,
    min: options.minRank1,
    ok: totalPositives === 0 || overallRate >= options.minRank1,
  };

  if (!rank1.ok) {
    errors.push(
      `rank-1 hit rate ${overallRate}% is below the floor ${options.minRank1}%`,
    );
  }

  const collisions = checkCollisions(skills, byName, caseData);
  errors.push(...collisions.errors);
  warnings.push(...collisions.warnings);

  const report = {
    ok: errors.length === 0,
    root,
    casesPath,
    noCases: caseFiles.length === 0,
    minRank1: options.minRank1,
    skills: skills.map((skill) => ({
      name: skill.name,
      dirName: skill.dirName,
      descriptionChars: Array.from(skill.description).length,
    })),
    cases: evaluated.map((caseResult) => ({
      file: caseResult.file,
      skillName: caseResult.skillName,
      positives: caseResult.positives,
      negatives: caseResult.negatives,
      evals: caseResult.evals,
      rank1: caseResult.rank1,
      errors: caseResult.errors,
      warnings: caseResult.warnings,
    })),
    rank1,
    collisions: {
      pairs: collisions.pairs,
      matrix: collisions.matrix,
      warnings: collisions.warnings,
      errors: collisions.errors,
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
  console.error(`run-evals: unexpected error: ${err && err.stack ? err.stack : err}`);
  process.exit(2);
}
