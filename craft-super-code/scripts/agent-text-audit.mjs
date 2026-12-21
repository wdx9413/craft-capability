#!/usr/bin/env node
/**
 * agent-text-audit.mjs — inventory agent-facing text and score blinded ablations.
 *
 * Chapter 6 protocol, split so the script never pretends to run an experiment:
 *   1. inventory   — deterministic scan + classification + context-cost estimate
 *   2. prune       — host applies keep/condense/convert-to-code/delete advice
 *   3. ablate      — HOST-EXECUTED blinded A/B runs; script emits the protocol
 *   4. scorecard   — consume observed scores and emit keep/delete recommendations
 *
 * Usage:
 *   node scripts/agent-text-audit.mjs --mode inventory [--root DIR]
 *                                      [--output FILE] [--json] [--help]
 *   node scripts/agent-text-audit.mjs --mode scorecard --input FILE
 *                                      [--min-samples 3] [--min-gain 0.02]
 *                                      [--output FILE] [--json] [--help]
 *
 * Exit codes: 0 pass/help/inventory, 1 scorecard delete recommendation,
 * 2 usage/IO.
 */
import fs from "node:fs";
import path from "node:path";
import { nowIso, readJson, relativePath, walkFiles, writeJson } from "./lib/quality.mjs";

class UsageError extends Error {}

const SCHEMA = "super-code.agent-text-audit.v1";
const MODES = ["inventory", "scorecard"];
const CLASSIFICATIONS = new Set(["instruction", "context", "reference", "narrative", "generated"]);
const RECOMMENDATIONS = new Set(["keep", "condense", "convert-to-code", "delete", "ablate"]);
const CHECK_KINDS = new Set(["type", "lint", "test", "ci", "hook", "manual_gate"]);
const RULE_PATTERN = /\b(?:must|never|always|do not|don't|required|should)\b|必须|不得|禁止|不要|一律|只能|应该|务必/i;
const DEFAULT_INCLUDE = [
  "AGENTS.md", "CLAUDE.md", ".cursorrules", ".github/copilot-instructions.md",
  "skills/**/SKILL.md", "commands/*.md", "references/*.md", "docs/**/*.md",
  "README.md", "CONTEXT.md", "CONSTRAINTS.md", "DOD.md",
];
const DEFAULT_EXCLUDE = ['**/.tmp/craft/**', '**/.scratch/**', '**/.super-code/**', '**/node_modules/**', '**/dist/**', '**/.git/**'];

function usage() {
  return `agent-text-audit.mjs — inventory agent-facing text and score ablations

Usage:
  node scripts/agent-text-audit.mjs --mode inventory [options]
  node scripts/agent-text-audit.mjs --mode scorecard --input FILE [options]

Options:
  --mode MODE        inventory|scorecard (default: inventory)
  --root DIR         Project root for inventory (default: current directory)
  --input FILE       Observed ablation scores JSON (required for scorecard)
  --include GLOB     Repeatable agent-facing text glob; overrides defaults
  --exclude GLOB     Repeatable ignore glob; overrides defaults
  --min-samples N    Minimum paired samples per item (default: 3)
  --min-gain N       Minimum mean gain to justify keeping text (default: 0.02)
  --output FILE      Write the normalized report
  --advisory         Exit 0 even on scorecard delete recommendations
  --json             Print JSON
  --help             Show this help

Inventory output includes a blinded-ablation protocol template; the host runs it.
Exit codes: 0 pass/help/inventory, 1 scorecard delete recommendation, 2 usage/IO.`;
}

function parseArgs(argv) {
  const args = {
    mode: "inventory", root: process.cwd(), input: null, include: [], exclude: [],
    minSamples: 3, minGain: 0.02, output: null, json: false, advisory: false, help: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    switch (arg) {
      case "--mode":
        args.mode = argv[++i];
        if (!MODES.includes(args.mode)) throw new UsageError("--mode must be inventory|scorecard");
        break;
      case "--root": args.root = argv[++i]; if (!args.root) throw new UsageError("--root requires a value"); break;
      case "--input": args.input = argv[++i]; if (!args.input) throw new UsageError("--input requires a value"); break;
      case "--include": { const value = argv[++i]; if (!value) throw new UsageError("--include requires a value"); args.include.push(value); break; }
      case "--exclude": { const value = argv[++i]; if (!value) throw new UsageError("--exclude requires a value"); args.exclude.push(value); break; }
      case "--min-samples": {
        const value = Number(argv[++i]);
        if (!Number.isInteger(value) || value < 1) throw new UsageError("--min-samples must be >= 1");
        args.minSamples = value;
        break;
      }
      case "--min-gain": {
        const value = Number(argv[++i]);
        if (!Number.isFinite(value) || value < 0 || value > 1) throw new UsageError("--min-gain must be between 0 and 1");
        args.minGain = value;
        break;
      }
      case "--output": args.output = argv[++i]; if (!args.output) throw new UsageError("--output requires a value"); break;
      case "--advisory": args.advisory = true; break;
      case "--json": args.json = true; break;
      case "--help": case "-h": args.help = true; break;
      default:
        if (arg.startsWith("-")) throw new UsageError(`unknown option: ${arg}`);
        throw new UsageError(`unexpected argument: ${arg}`);
    }
  }
  return args;
}

function normalizeGlob(value) {
  return String(value).replace(/\\/g, "/").replace(/^\.\//, "");
}

function matchesPattern(file, pattern) {
  const normalized = normalizeGlob(pattern);
  let regexSource = "^";
  for (let i = 0; i < normalized.length; i += 1) {
    const char = normalized[i];
    if (char === "*") {
      if (normalized[i + 1] === "*") {
        // **/ matches zero or more directories; trailing ** matches any suffix.
        if (normalized[i + 2] === "/") { regexSource += "(?:[^/]+/)*"; i += 2; }
        else { regexSource += ".*"; i += 1; }
      } else {
        regexSource += "[^/]*";
      }
    } else if (char === "?") {
      regexSource += "[^/]";
    } else {
      regexSource += char.replace(/[.+^${}()|[\]\\]/g, "\\$&");
    }
  }
  return new RegExp(`${regexSource}$`).test(file);
}

function estimateTokens(text) {
  // Deterministic proxy only: compare relative context cost, do not call it a count.
  return Math.ceil(String(text).length / 4);
}

function classify(file, text) {
  const frontmatter = /^---\r?\n([\s\S]*?)\r?\n---\r?\n/.exec(text);
  const description = frontmatter ? (frontmatter[1].match(/^description:\s*(.+)$/im)?.[1] || "") : "";
  const body = frontmatter ? text.slice(frontmatter[0].length) : text;
  const head = `${description}\n${body.slice(0, 1200)}`;
  if (/generated|do not edit|auto-generated/i.test(head)) return "generated";

  const scores = {
    instruction: (head.match(/\b(?:do|must|never|always|stop|first|then)\b|必须|不得|禁止|不要|先|再|停|门禁/gi) || []).length,
    reference: (head.match(/\b(?:reference|schema|template|example|see also|lookup)\b|参考|模板|示例|参见/gi) || []).length,
    context: (head.match(/\b(?:overview|context|background|note)\b|事实|说明|注意|概述/gi) || []).length,
  };
  const ranked = Object.entries(scores).sort((left, right) => right[1] - left[1]);
  if (ranked[0][1] > 0) return ranked[0][0];
  if (/^(?:#|\d+\.|-)/m.test(body.trim())) return "context";
  return "narrative";
}

function recommend(item) {
  if (item.classification === "generated") return { recommendation: "delete", reason: "generated text should be regenerated, not carried as prose" };
  if (item.lines > 300) return { recommendation: "condense", reason: "large context cost; move detail to a reference" };
  if (item.classification === "instruction" && /\btest\b|\blint\b|check|门|检查|测试|验证/i.test(item.heading || "")) {
    return { recommendation: "convert-to-code", reason: "mechanical instruction; prefer a lint/test/gate" };
  }
  if (item.classification === "context") return { recommendation: "condense", reason: "context prose should be shortened or pointed to a reference" };
  return { recommendation: "ablate", reason: "needs blinded A/B evidence before keeping or deleting" };
}

function classifyRule(line) {
  if (/schema|type|interface|enum|字段|类型|枚举|null|undefined/i.test(line)) return "type";
  if (/lint|style|format|命名|import|禁止调用|禁用\s*api/i.test(line)) return "lint";
  if (/test|测试|断言|覆盖|红绿|属性|fixture/i.test(line)) return "test";
  if (/ci|门禁|gate|build|构建|检查脚本|quality-gates/i.test(line)) return "ci";
  if (/hook|写入前|拦截|protected|pre-?tool/i.test(line)) return "hook";
  return "manual_gate";
}

/**
 * Advisory line-level rule candidates. A rule that is repeated across prompts
 * is a candidate for a type/lint/test/CI/hook; judgment rules stay manual.
 * The script never decides correctness or deletes anything.
 */
function ruleCandidates(file, text) {
  const candidates = [];
  const lines = text.split(/\r?\n/);
  let inFrontmatter = false;
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index];
    if (index === 0 && line.trim() === "---") { inFrontmatter = true; continue; }
    if (inFrontmatter) { if (line.trim() === "---") inFrontmatter = false; continue; }
    if (!RULE_PATTERN.test(line)) continue;
    if (/^\s*(?:#|\||```)/.test(line)) continue;
    const rule = line.replace(/^\s*(?:[-*]|\d+\.)\s+/, "").trim();
    if (rule.length < 8) continue;
    candidates.push({
      file,
      line: index + 1,
      rule: rule.slice(0, 240),
      check_kind: classifyRule(rule),
      rationale: "mechanical rule candidate; verify a type/lint/test/CI/hook can enforce it, then ablate the prose",
    });
    if (candidates.length >= 12) break;
  }
  return candidates;
}

function splitBlocks(file, text) {
  const lines = text.split(/\r?\n/);
  const blocks = [];
  let currentHeading = "";
  let start = 1;
  let buffer = [];
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    const heading = /^(#{1,6})\s+(.+)$/.exec(line);
    if (heading && buffer.join("\n").trim()) {
      blocks.push({ file, line: start, heading: currentHeading, text: buffer.join("\n") });
      buffer = [];
    }
    if (heading) {
      currentHeading = heading[2].trim();
      start = i + 1;
    }
    buffer.push(line);
  }
  if (buffer.join("\n").trim()) {
    blocks.push({ file, line: start, heading: currentHeading, text: buffer.join("\n") });
  }
  return blocks;
}

function inventory(root, include, exclude) {
  const includes = include.length ? include.map(normalizeGlob) : DEFAULT_INCLUDE;
  const excludes = exclude.length ? exclude.map(normalizeGlob) : DEFAULT_EXCLUDE;
  const files = walkFiles(root)
    .map((file) => relativePath(root, file))
    .filter((file) => !excludes.some((pattern) => matchesPattern(file, pattern)))
    .filter((file) => includes.some((pattern) => matchesPattern(file, pattern)))
    .sort();

  const items = [];
  const allRuleCandidates = [];
  for (const file of files) {
    const text = fs.readFileSync(path.join(root, file), "utf8");
    const blocks = splitBlocks(file, text);
    const classification = classify(file, text);
    const tokens = estimateTokens(text);
    const headings = blocks.map((block) => block.heading).filter(Boolean).join(" ");
    const candidates = ruleCandidates(file, text);
    allRuleCandidates.push(...candidates);
    const item = {
      file,
      classification,
      lines: text.split(/\r?\n/).length,
      tokens_estimate: tokens,
      blocks: blocks.length,
      rule_candidates: candidates.length,
      ...recommend({ classification, lines: text.split(/\r?\n/).length, heading: headings }),
    };
    item.recommendation = item.recommendation === "ablate" && tokens < 200 ? "keep" : item.recommendation;
    items.push(item);
  }

  const counts = Object.fromEntries([...CLASSIFICATIONS].map((key) => [key, items.filter((item) => item.classification === key).length]));
  const recommendations = Object.fromEntries([...RECOMMENDATIONS].map((key) => [key, items.filter((item) => item.recommendation === key).length]));
  const checkKinds = Object.fromEntries([...CHECK_KINDS].map((key) => [key, allRuleCandidates.filter((candidate) => candidate.check_kind === key).length]));
  return {
    schema: SCHEMA,
    kind: "inventory",
    ok: true,
    root,
    generated_at: nowIso(),
    summary: {
      scanned: items.length,
      tokens_estimate: items.reduce((sum, item) => sum + item.tokens_estimate, 0),
      counts,
      recommendations,
      deterministic_rule_candidates: allRuleCandidates.length,
      check_kinds: checkKinds,
    },
    items,
    deterministic_rule_candidates: allRuleCandidates,
    ablation_protocol: {
      stage_range: "2-4",
      executed_by: "host",
      steps: [
        "Freeze two identical task sets; hide which run has the audited text (sealed A/B).",
        "Run baseline (text present) and ablated (text removed) with the same prompt/model/budget.",
        "Record per-item success, tool calls, tokens and qualitative failures; never let the audited agent grade itself.",
        "Feed the paired observations to --mode scorecard.",
      ],
      score_input_schema: {
        item: "path from inventory",
        with_text: { samples: "positive integer", successes: "0..samples", tokens: "number" },
        without_text: { samples: "positive integer", successes: "0..samples", tokens: "number" },
      },
    },
  };
}

function validateObservation(observation, index) {
  const errors = [];
  if (!observation || typeof observation !== "object" || Array.isArray(observation)) {
    return [`observations[${index}] must be an object`];
  }
  if (typeof observation.item !== "string" || !observation.item.trim()) errors.push(`observations[${index}].item is required`);
  for (const side of ["with_text", "without_text"]) {
    const value = observation[side];
    if (!value || typeof value !== "object" || Array.isArray(value)) {
      errors.push(`observations[${index}].${side} is required`);
      continue;
    }
    if (!Number.isInteger(value.samples) || value.samples < 1) errors.push(`observations[${index}].${side}.samples must be >= 1`);
    if (!Number.isInteger(value.successes) || value.successes < 0 || value.successes > value.samples) {
      errors.push(`observations[${index}].${side}.successes must be between 0 and samples`);
    }
    if (typeof value.tokens !== "number" || !Number.isFinite(value.tokens) || value.tokens < 0) {
      errors.push(`observations[${index}].${side}.tokens must be a non-negative number`);
    }
  }
  return errors;
}

function scorecard(input, options) {
  const raw = Array.isArray(input) ? input : input && Array.isArray(input.observations) ? input.observations : null;
  if (!raw) throw new UsageError('input must be an array or {"observations": [...]}');

  const errors = [];
  const scores = [];
  for (const [index, observation] of raw.entries()) {
    const found = validateObservation(observation, index);
    if (found.length) errors.push(...found);
    else scores.push(observation);
  }
  if (errors.length) {
    return {
      schema: SCHEMA,
      kind: "scorecard",
      ok: false,
      root: null,
      generated_at: nowIso(),
      summary: { raw: raw.length, valid: 0, scored: 0, errors: errors.length },
      items: [],
      errors,
    };
  }
  const valid = scores;

  const seen = new Set();
  const items = [];
  for (const observation of valid) {
    if (seen.has(observation.item)) {
      errors.push(`duplicate observation item: ${observation.item}`);
      continue;
    }
    seen.add(observation.item);

    const withRate = observation.with_text.successes / observation.with_text.samples;
    const withoutRate = observation.without_text.successes / observation.without_text.samples;
    const rawGain = withRate - withoutRate;
    const gain = Number(rawGain.toFixed(4));
    const tokenDelta = observation.with_text.tokens - observation.without_text.tokens;
    const enoughData = observation.with_text.samples >= options.minSamples
      && observation.without_text.samples >= options.minSamples;
    let recommendation;
    if (!enoughData) recommendation = "ablate";
    else if (rawGain >= options.minGain) recommendation = "keep";
    else recommendation = "delete";
    items.push({
      item: observation.item,
      with_text: { ...observation.with_text, success_rate: Number(withRate.toFixed(4)) },
      without_text: { ...observation.without_text, success_rate: Number(withoutRate.toFixed(4)) },
      gain,
      token_delta: tokenDelta,
      recommendation,
      reason: !enoughData
        ? `needs >= ${options.minSamples} paired samples per arm`
        : rawGain >= options.minGain
          ? `gain ${gain} >= threshold ${options.minGain}`
          : `gain ${gain} < threshold ${options.minGain}`,
    });
  }

  if (errors.length) {
    return {
      schema: SCHEMA,
      kind: "scorecard",
      ok: false,
      root: null,
      generated_at: nowIso(),
      summary: { raw: raw.length, valid: valid.length, scored: 0, errors: errors.length, counts: Object.fromEntries([...RECOMMENDATIONS].map((key) => [key, 0])) },
      items: [],
      errors,
    };
  }

  const counts = Object.fromEntries([...RECOMMENDATIONS].map((key) => [key, items.filter((item) => item.recommendation === key).length]));
  const thresholdHit = counts.delete > 0;
  return {
    schema: SCHEMA,
    kind: "scorecard",
    ok: errors.length === 0 && !thresholdHit,
    root: null,
    generated_at: nowIso(),
    summary: {
      raw: raw.length,
      valid: valid.length,
      scored: items.length,
      min_samples: options.minSamples,
      min_gain: options.minGain,
      counts,
      errors: errors.length,
    },
    items,
    errors,
  };
}

function emit(report, options) {
  if (options.output) writeJson(path.resolve(options.output), report);
  if (options.json) {
    console.log(JSON.stringify(report, null, 2));
    return;
  }
  if (report.kind === "inventory") {
    console.log(`agent-text-audit: ${report.summary.scanned} agent-facing file(s), ~${report.summary.tokens_estimate} context tokens`);
    for (const item of report.items) {
      console.log(`  ${item.recommendation.padEnd(16)} ${String(item.tokens_estimate).padStart(6)}t ${item.classification.padEnd(11)} ${item.file}`);
    }
    console.log(`Summary: ${JSON.stringify(report.summary.recommendations)} — blinded ablation must be run by the host`);
  } else {
    console.log(`agent-text-audit: ${report.summary.scored} scored item(s)`);
    for (const item of report.items) {
      console.log(`  ${item.recommendation.padEnd(16)} gain=${item.gain} ${item.item} — ${item.reason}`);
    }
    for (const error of report.errors) console.log(`  ERROR ${error}`);
    console.log(`Summary: ${JSON.stringify(report.summary.counts)} — ${report.ok ? "PASS" : "FAIL"}`);
  }
}

function main() {
  let options;
  try {
    options = parseArgs(process.argv.slice(2));
  } catch (err) {
    if (err instanceof UsageError) {
      console.error(`agent-text-audit: ${err.message}\n`);
      console.error(usage());
      process.exit(2);
    }
    throw err;
  }
  if (options.help) {
    console.log(usage());
    return;
  }

  let report;
  if (options.mode === "inventory") {
    report = inventory(path.resolve(options.root), options.include, options.exclude);
  } else {
    if (!options.input) throw new UsageError("--input is required for --mode scorecard");
    const inputPath = path.resolve(options.input);
    const input = readJson(inputPath);
    if (input === null) {
      console.error(`agent-text-audit: cannot read input: ${inputPath}`);
      process.exit(2);
    }
    report = scorecard(input, options);
    report.root = inputPath;
  }

  emit(report, options);
  process.exitCode = report.ok || (options.advisory && report.kind === "scorecard") ? 0 : 1;
}

try {
  main();
} catch (err) {
  if (err instanceof UsageError) {
    console.error(`agent-text-audit: ${err.message}\n`);
    console.error(usage());
    process.exit(2);
  }
  console.error(`agent-text-audit: unexpected error: ${err && err.stack ? err.stack : err}`);
  process.exit(2);
}
