#!/usr/bin/env node
/**
 * validate-skills.mjs — Tier 1 structural lint for Super Code SKILL.md files.
 *
 * Zero dependencies. Node.js >= 18.
 *
 * Checks, for every <skills>/*\/SKILL.md:
 *   - the file exists and starts with a YAML frontmatter block;
 *   - the frontmatter is structurally valid YAML-ish (delimiter, top-level
 *     "key: value" lines, no duplicates, balanced flow collections/quotes);
 *   - only the six spec-allowed top-level keys are used:
 *     name / description / license / compatibility / metadata / allowed-tools;
 *   - name is kebab-case and matches the directory name;
 *   - description is a non-empty scalar <= 1024 characters and contains a
 *     positive "Use when" trigger clause (negated clauses do not count);
 *   - the required sections exist: Overview, When to Use, The Process,
 *     Common Rationalizations, Red Flags, Verification (extra sections allowed);
 *   - warnings for > 500 lines and >= 20,000 bytes.
 *
 * This parser is deliberately permissive about YAML scalars: it accepts prose
 * descriptions that contain ": " without quotes, because the frontmatter
 * consumers in the pack are permissive and the live skills rely on it. It does
 * reject structural YAML breakage (unterminated quotes/flow, tabs, duplicates).
 *
 * Usage:
 *   node scripts/validate-skills.mjs [--root DIR] [--skills DIR]
 *                                    [--strict] [--json] [--quiet] [--help]
 *
 * Exit codes: 0 = pass (warnings allowed), 1 = errors (or warnings with
 * --strict), 2 = usage / IO error.
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ALLOWED_KEYS = new Set([
  'name',
  'description',
  'license',
  'compatibility',
  'metadata',
  'allowed-tools',
]);

const REQUIRED_SECTIONS = [
  'Overview',
  'When to Use',
  'The Process',
  'Common Rationalizations',
  'Red Flags',
  'Verification',
];

const MAX_LINES = 500;
const MAX_BYTES = 20000;
const MAX_DESCRIPTION_CHARS = 1024;
const MAX_COMPATIBILITY_CHARS = 500;
const KEBAB_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

class UsageError extends Error {}

function usage() {
  return `validate-skills.mjs — Tier 1 structural lint for Super Code SKILL.md files

Usage:
  node scripts/validate-skills.mjs [options]

Options:
  --root DIR      Package root (default: parent of this script)
  --skills DIR    Skills directory (default: <root>/skills)
  --strict        Treat warnings as errors
  --json          Emit machine-readable JSON on stdout
  --quiet         Only print failures and the summary
  --help          Show this help and exit 0

Checks:
  frontmatter delimiter + structure, allowed top-level keys, name/dir match,
  kebab-case name, description non-empty <= ${MAX_DESCRIPTION_CHARS} chars with a
  positive "Use when", required sections, > ${MAX_LINES} lines (warn),
  >= ${MAX_BYTES} bytes (warn).

Exit codes: 0 pass, 1 errors (or warnings with --strict), 2 usage/IO error.`;
}

function parseArgs(argv) {
  const args = {
    root: null,
    skills: null,
    strict: false,
    json: false,
    quiet: false,
    help: false,
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    switch (arg) {
      case '--root':
        args.root = argv[++i];
        if (!args.root) throw new UsageError('--root requires a value');
        break;
      case '--skills':
        args.skills = argv[++i];
        if (!args.skills) throw new UsageError('--skills requires a value');
        break;
      case '--strict':
        args.strict = true;
        break;
      case '--json':
        args.json = true;
        break;
      case '--quiet':
        args.quiet = true;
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

/**
 * Remove a YAML comment, respecting quoted scalars.
 * A '#' starts a comment only at line start or after whitespace.
 */
function stripComment(line) {
  let inSingle = false;
  let inDouble = false;
  let escaped = false;

  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];

    if (inDouble) {
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') inDouble = false;
      continue;
    }

    if (inSingle) {
      if (ch === "'") {
        if (line[i + 1] === "'") i += 1;
        else inSingle = false;
      }
      continue;
    }

    if (ch === '"') inDouble = true;
    else if (ch === "'") inSingle = true;
    else if (ch === '#' && (i === 0 || /\s/.test(line[i - 1]))) {
      return line.slice(0, i);
    }
  }

  return line;
}

/** Strip matching YAML quotes from a scalar. */
function unquote(value) {
  const s = value.trim();
  if (s.length >= 2 && s.startsWith('"') && s.endsWith('"')) {
    try {
      return JSON.parse(s);
    } catch {
      return s.slice(1, -1);
    }
  }
  if (s.length >= 2 && s.startsWith("'") && s.endsWith("'")) {
    return s.slice(1, -1).replace(/''/g, "'");
  }
  return s;
}

/**
 * Check balanced quotes and flow collections for a value that *starts* as a
 * quoted scalar or a flow collection. Plain scalars are intentionally not
 * inspected: prose may contain braces or apostrophes.
 */
function checkFlowBalance(value) {
  const s = value.trim();
  if (!s) return null;

  if (s.startsWith('"') || s.startsWith("'")) {
    const quote = s[0];
    let closed = -1;
    for (let i = 1; i < s.length; i += 1) {
      if (quote === '"' && s[i] === '\\') {
        i += 1;
        continue;
      }
      if (s[i] === quote) {
        if (quote === "'" && s[i + 1] === "'") {
          i += 1;
          continue;
        }
        closed = i;
        break;
      }
    }
    if (closed === -1) return 'unterminated quoted scalar';
    if (s.slice(closed + 1).trim() !== '') return 'unexpected text after quoted scalar';
    return null;
  }

  if (s.startsWith('{') || s.startsWith('[')) {
    const stack = [];
    let quote = null;
    for (let i = 0; i < s.length; i += 1) {
      const ch = s[i];
      if (quote) {
        if (quote === '"' && ch === '\\') {
          i += 1;
          continue;
        }
        if (ch === quote) quote = null;
        continue;
      }
      if (ch === '"' || ch === "'") {
        quote = ch;
        continue;
      }
      if (ch === '{' || ch === '[') stack.push(ch);
      else if (ch === '}' || ch === ']') {
        const open = stack.pop();
        if (!open) return 'unbalanced flow collection (unexpected closing bracket)';
        if (open === '{' && ch !== '}') return 'unbalanced flow collection (expected })';
        if (open === '[' && ch !== ']') return 'unbalanced flow collection (expected ])';
      }
    }
    if (quote) return 'unterminated quoted scalar in flow collection';
    if (stack.length) return 'unbalanced flow collection (missing closing bracket)';
  }

  return null;
}

/**
 * Parse the frontmatter lines between the two --- delimiters. This is a
 * structural parser, not a full YAML implementation: it extracts top-level
 * keys, validates their shape, and collects scalar values for name and
 * description. Nested metadata/allowed-tools blocks are accepted as-is.
 */
function parseFrontmatter(lines) {
  const errors = [];
  const data = {};
  const seen = new Map();

  for (let i = 0; i < lines.length; i += 1) {
    const lineNo = i + 2; // opening --- is line 1
    const raw = stripComment(lines[i]);
    if (!raw.trim()) continue;

    const indentMatch = raw.match(/^[ \t]*/);
    const indent = indentMatch[0];

    if (indent.length > 0) {
      if (indent.includes('\t')) {
        errors.push({ line: lineNo, message: 'tab indentation is not valid YAML; use spaces' });
      }
      // Indented content belongs to metadata / allowed-tools. Structural
      // validation of those blocks is intentionally out of scope here.
      continue;
    }

    const match = raw.match(/^([A-Za-z0-9_-]+)\s*:\s*(.*)$/);
    if (!match) {
      errors.push({
        line: lineNo,
        message: 'top-level frontmatter line is not a "key: value" mapping entry',
      });
      continue;
    }

    const key = match[1];
    let value = match[2].trim();

    if (seen.has(key)) {
      errors.push({
        line: lineNo,
        message: `duplicate top-level key "${key}" (first at line ${seen.get(key)})`,
      });
    } else {
      seen.set(key, lineNo);
    }

    if (!ALLOWED_KEYS.has(key)) {
      errors.push({
        line: lineNo,
        message: `disallowed top-level key "${key}" (allowed: ${[...ALLOWED_KEYS].join(', ')})`,
      });
    }

    // Block scalars: | (literal) and > (folded), optionally with chomping.
    if (/^[|>][-+]?$/.test(value)) {
      const parts = [];
      let j = i + 1;
      for (; j < lines.length; j += 1) {
        const next = lines[j];
        if (next.trim() === '') {
          parts.push('');
          continue;
        }
        const ind = next.match(/^[ \t]+/);
        if (!ind) break;
        parts.push(next.replace(/^[ \t]+/, ''));
      }
      value = parts.join(value.startsWith('|') ? '\n' : ' ');
      i = j - 1;
    }

    const balanceError = checkFlowBalance(value);
    if (balanceError) {
      errors.push({ line: lineNo, message: `${key}: ${balanceError}` });
    }

    data[key] = unquote(value);
  }

  return { data, errors, keys: [...seen.keys()] };
}

/**
 * True if the text contains at least one "Use when" occurrence that is not
 * negated in its own clause. "Not for use when ..." and "Don't use when ..."
 * do not count; "Use when: ..." and "Use when a seam ..." do.
 */
function hasPositiveUseWhen(text) {
  const lower = String(text).toLowerCase();
  const re = /use\s+when/gi;
  let match;

  while ((match = re.exec(lower)) !== null) {
    const before = lower.slice(Math.max(0, match.index - 60), match.index);
    const clause = before.split(/[.!?;:。！？；：]/).pop() || '';
    const negated = /\b(?:not|never|no|avoid|don'?t|doesn'?t|isn'?t|won'?t|without)\b/.test(clause);
    if (!negated) return true;
  }

  return false;
}

/** Normalize an H2 heading for comparison. */
function normalizeHeading(text) {
  let s = text.trim();
  s = s.replace(/^#+\s*/, '');
  s = s.replace(/^\d+(?:\.\d+)*[.)]?\s+/, '');
  s = s.replace(/[*_`]/g, '');
  s = s.replace(/[：:]\s*$/, '');
  return s.trim().toLowerCase().replace(/\s+/g, ' ');
}

/**
 * A router description must say what it routes to, not claim to perform the
 * stages itself. When a router description lists a stage as an action it takes
 * ("...and retro into learning records"), lexical routing sends that stage's
 * own prompts to the router. This happened once; the rule below is the
 * regression guard.
 */
const ROUTER_EXECUTION_PATTERNS = [
  /\bretro(?:s|ing)? into\b/i,
  /\brecord (?:a |the )?(?:defect|learning record)\b/i,
  /\bwrite (?:the |a |a short )?spec\b/i,
  /\bsplit (?:it )?into (?:tracer )?tickets\b/i,
  /\bred[- ]green\b/i,
  /\bpromote (?:a |the )?(?:rule|candidate|learning)\b/i,
  /复盘成/,
  /记录\s*(?:defect|learning)/i,
  /拆成\s*ticket/i,
  /红绿循环/,
  /晋升(?:为|成)?规则/,
];

function isRouterFrontmatter(fmLines, name) {
  if (name === 'super-code') return true;
  return fmLines.some((line) => /^\s+role:\s*["']?router["']?\s*$/i.test(line));
}

/**
 * The agentskills.io spec is narrow about two fields that hosts read
 * mechanically:
 *   - allowed-tools is a SPACE-SEPARATED STRING ("Read Grep Bash"), not a YAML
 *     list and not a JSON array;
 *   - metadata is a flat map from string keys to string values, so a nested
 *     mapping under metadata is out of spec.
 * Both are easy to write the wrong way and both break on a stricter host.
 */
function checkSpecFieldShapes(fmLines, data, error) {
  const allowedToolsIndex = fmLines.findIndex((line) => /^allowed-tools\s*:/.test(line));
  if (allowedToolsIndex !== -1) {
    const value = fmLines[allowedToolsIndex].replace(/^allowed-tools\s*:\s*/, '').trim();
    if (value.startsWith('[') || value.startsWith('{')) {
      error(
        'allowed-tools must be a space-separated string ("Read Grep Bash"), ' +
          'not a YAML list or flow collection',
      );
    } else if (/^[|>]/.test(value)) {
      error('allowed-tools must be a single-line space-separated string');
    } else if (value === '') {
      // An empty value followed by indented lines is a block list.
      const next = fmLines[allowedToolsIndex + 1];
      if (next !== undefined && /^[ \t]+\S/.test(next)) {
        error(
          'allowed-tools must be a space-separated string ("Read Grep Bash"), ' +
            'not an indented YAML list',
        );
      }
    }
  }

  const metaIndex = fmLines.findIndex((line) => /^metadata\s*:/.test(line));
  if (metaIndex !== -1) {
    const metaValue = fmLines[metaIndex].replace(/^metadata\s*:\s*/, '').trim();
    if (metaValue && metaValue !== '{}' && !metaValue.startsWith('{')) {
      error('metadata must be a mapping (leave it empty and use indented key: value lines)');
    }
    // A child line with an empty value opens a nested mapping: out of spec.
    for (let i = metaIndex + 1; i < fmLines.length; i += 1) {
      const line = fmLines[i];
      if (!/^[ \t]/.test(line)) break;
      if (!line.trim() || line.trim().startsWith('#')) continue;
      const indent = line.match(/^[ \t]*/)[0].length;
      if (indent !== 2) continue; // deeper lines belong to the nested block we just flagged
      if (/^[A-Za-z0-9_.-]+\s*:\s*$/.test(line.trim())) {
        error(
          'metadata values must be scalars; a nested mapping under metadata is out of spec ' +
            '(flatten it, e.g. "super-code-role: stage")',
        );
      }
    }
  }

  if ('compatibility' in data && countChars(String(data.compatibility)) > MAX_COMPATIBILITY_CHARS) {
    error(
      `"compatibility" is ${countChars(String(data.compatibility))} characters ` +
        `(> ${MAX_COMPATIBILITY_CHARS})`,
    );
  }
}

function checkRouterBoundary(description, fmLines, name, error) {
  if (!isRouterFrontmatter(fmLines, name)) return;

  for (const pattern of ROUTER_EXECUTION_PATTERNS) {
    const match = description.match(pattern);
    if (match) {
      error(
        `router description claims to perform a stage action ("${match[0]}"); ` +
          'a router names stages, it does not execute them — move that verb to the stage skill',
      );
    }
  }

  if (!/\bnot for\b/i.test(description) && !/不用于|不负责/.test(description)) {
    error(
      'router description must carry an explicit boundary clause ("Not for ..." / "不用于 ...") ' +
        'so post-stage prompts do not route to the router',
    );
  }
}

function countChars(text) {
  return Array.from(text).length;
}

function extractFrontmatter(text) {
  const lines = text.split(/\r?\n/);
  if (!lines.length || lines[0].trim() !== '---') {
    return { error: 'file must start with a YAML frontmatter delimiter "---"' };
  }

  let end = -1;
  for (let i = 1; i < lines.length; i += 1) {
    if (lines[i].trim() === '---') {
      end = i;
      break;
    }
  }

  if (end === -1) {
    return { error: 'unterminated frontmatter: missing closing "---"' };
  }

  return {
    lines: lines.slice(1, end),
    body: lines.slice(end + 1),
    bodyStart: end + 2,
  };
}

function validateSkill(skillsDir, dirName) {
  const filePath = path.join(skillsDir, dirName, 'SKILL.md');
  const result = {
    name: dirName,
    path: filePath,
    ok: true,
    errors: [],
    warnings: [],
    lines: 0,
    bytes: 0,
    descriptionChars: 0,
    sections: [],
  };

  const error = (message) => result.errors.push(message);
  const warn = (message) => result.warnings.push(message);

  if (!fs.existsSync(filePath)) {
    error('missing SKILL.md in skill directory');
    result.ok = false;
    return result;
  }

  let stat;
  try {
    stat = fs.statSync(filePath);
  } catch (err) {
    error(`cannot stat SKILL.md: ${err.message}`);
    result.ok = false;
    return result;
  }

  let text;
  try {
    text = fs.readFileSync(filePath, 'utf8');
  } catch (err) {
    error(`cannot read SKILL.md: ${err.message}`);
    result.ok = false;
    return result;
  }

  if (text.startsWith('﻿')) {
    warn('file starts with a UTF-8 BOM; remove it so frontmatter detection is portable');
    text = text.slice(1);
  }

  const trimmed = text.replace(/\r?\n$/, '');
  result.lines = trimmed ? trimmed.split(/\r?\n/).length : 0;
  result.bytes = stat.size;

  if (result.lines > MAX_LINES) {
    warn(`SKILL.md is ${result.lines} lines (> ${MAX_LINES}); consider splitting it`);
  }
  if (result.bytes >= MAX_BYTES) {
    warn(`SKILL.md is ${result.bytes} bytes (>= ${MAX_BYTES}); consider moving detail to references/`);
  }

  const fm = extractFrontmatter(text);
  if (fm.error) {
    error(fm.error);
    result.ok = false;
    return result;
  }

  const parsed = parseFrontmatter(fm.lines);
  for (const issue of parsed.errors) {
    error(`line ${issue.line}: ${issue.message}`);
  }

  const { data } = parsed;
  const topKeys = parsed.keys;

  // name
  if (!('name' in data)) {
    error('missing required frontmatter field "name"');
  } else {
    const name = String(data.name ?? '').trim();
    if (!name) {
      error('"name" must be a non-empty scalar');
    } else {
      if (!KEBAB_RE.test(name)) {
        error(`"name" must be kebab-case (lowercase letters/digits/hyphens), got "${name}"`);
      }
      if (name !== dirName) {
        error(`"name" ("${name}") must match the skill directory name ("${dirName}")`);
      }
    }
  }

  // description
  if (!('description' in data)) {
    error('missing required frontmatter field "description"');
  } else {
    const rawDescription = data.description;
    const description = typeof rawDescription === 'string' ? rawDescription.trim() : '';

    if (!description || /^(null|~)$/i.test(description)) {
      error('"description" must be a non-empty scalar');
    } else if (/^[{[]/.test(description)) {
      error('"description" must be a scalar string, not a mapping or sequence');
    } else {
      result.descriptionChars = countChars(description);
      if (result.descriptionChars > MAX_DESCRIPTION_CHARS) {
        error(
          `"description" is ${result.descriptionChars} characters (> ${MAX_DESCRIPTION_CHARS})`,
        );
      }
      if (!hasPositiveUseWhen(description)) {
        error('"description" must contain a positive "Use when" trigger clause');
      }
      checkRouterBoundary(description, fm.lines, data.name ? String(data.name).trim() : dirName, error);
    }

    checkSpecFieldShapes(fm.lines, data, error);
  }

  // allowed keys (reported above, but keep an explicit aggregate check)
  const unknown = topKeys.filter((key) => !ALLOWED_KEYS.has(key));
  if (unknown.length > 0 && parsed.errors.length === 0) {
    error(`disallowed top-level key(s): ${unknown.join(', ')}`);
  }

  // required sections
  const found = new Set();
  for (const line of fm.body) {
    const match = line.match(/^##\s+(.+?)\s*#*\s*$/);
    if (match) found.add(normalizeHeading(match[1]));
  }

  const missingSections = REQUIRED_SECTIONS.filter(
    (section) => !found.has(section.toLowerCase()),
  );
  if (missingSections.length > 0) {
    error(`missing required section(s): ${missingSections.join(', ')}`);
  }
  result.sections = [...found];

  result.ok = result.errors.length === 0;
  return result;
}

function printHuman(report, options) {
  const { results, skillsDir, summary } = report;

  if (!options.quiet) {
    console.log(`validate-skills: ${summary.total} skill(s) in ${skillsDir}`);
  }

  for (const result of results) {
    const stats = `${result.lines} lines, ${result.bytes} bytes`;
    if (result.ok && result.warnings.length === 0) {
      if (!options.quiet) console.log(`PASS  ${result.name}  (${stats})`);
      continue;
    }

    const label = result.ok ? 'WARN' : 'FAIL';
    console.log(`${label}  ${result.name}  (${stats})`);
    for (const err of result.errors) console.log(`  ERROR ${err}`);
    for (const warning of result.warnings) console.log(`  WARN  ${warning}`);
  }

  console.log(
    `\nSummary: ${summary.passed} passed, ${summary.failed} failed, ` +
      `${summary.errors} error(s), ${summary.warnings} warning(s)`,
  );

  if (summary.failed === 0 && summary.warnings > 0 && !options.strict) {
    console.log('Warnings do not fail the run; use --strict to make them fatal.');
  }
}

function main() {
  let options;
  try {
    options = parseArgs(process.argv.slice(2));
  } catch (err) {
    if (err instanceof UsageError) {
      console.error(`validate-skills: ${err.message}\n`);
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
  const skillsDir = options.skills
    ? path.resolve(options.skills)
    : path.join(root, 'skills');

  if (!fs.existsSync(skillsDir) || !fs.statSync(skillsDir).isDirectory()) {
    console.error(`validate-skills: skills directory not found: ${skillsDir}`);
    process.exit(2);
  }

  let entries;
  try {
    entries = fs.readdirSync(skillsDir, { withFileTypes: true });
  } catch (err) {
    console.error(`validate-skills: cannot read skills directory: ${err.message}`);
    process.exit(2);
  }

  const skillDirs = entries
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort((a, b) => a.localeCompare(b));

  if (skillDirs.length === 0) {
    console.error(`validate-skills: no skill directories found in ${skillsDir}`);
    process.exit(1);
  }

  const results = skillDirs.map((dirName) => validateSkill(skillsDir, dirName));

  const summary = {
    total: results.length,
    passed: results.filter((r) => r.ok).length,
    failed: results.filter((r) => !r.ok).length,
    errors: results.reduce((sum, r) => sum + r.errors.length, 0),
    warnings: results.reduce((sum, r) => sum + r.warnings.length, 0),
  };
  summary.ok = summary.errors === 0 && (!options.strict || summary.warnings === 0);

  const report = { ok: summary.ok, skillsDir, summary, results };

  if (options.json) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    printHuman(report, options);
  }

  process.exitCode = summary.ok ? 0 : 1;
}

try {
  main();
} catch (err) {
  console.error(`validate-skills: unexpected error: ${err && err.stack ? err.stack : err}`);
  process.exit(2);
}
