#!/usr/bin/env node
/**
 * promote-learnings.mjs — check the Super Code learning-record promotion gates.
 *
 * Zero dependencies. Node.js >= 18.
 *
 * Learning records live under .tmp/craft/super-code-learnings/ (one YAML or JSON
 * file per record) and follow the learn.v1 schema from the design doc §9.2.
 * This script is read-only: it reports whether a record is allowed to be in
 * its current state. It never rewrites records.
 *
 * Gates checked (design §9.3):
 *
 *   write gate
 *     - id / status / scope / source_kind / provenance_tier are valid;
 *     - title, trigger, action, fingerprint, confidence, ttl_days, created_at
 *       are present and well-formed;
 *     - at least one evidence entry has file + positive integer line + quote;
 *     - evidence file/quote are cross-checked when the file is resolvable;
 *     - secrets and credential-like text are rejected;
 *     - records have a byte ceiling.
 *
 *   validation gate (fresh agent refutes)
 *     - active_unreviewed and later states require validation.verdict=verified;
 *     - the validator must be marked independent and must not be the author.
 *     A script cannot run the fresh agent, so this gate checks the recorded
 *     evidence of that step and fails when it is absent.
 *
 *   promotion gate (to promoted / in-checklist / in-rubric / in-policy)
 *     - same fingerprint in >= 2 independent projects;
 *     - average confidence >= 0.8, capped by provenance tier;
 *     - explicit human approval, not an agent identity;
 *     - no unresolved contradictions;
 *     - web/agent-summary provenance cannot promote on its own.
 *     The design also expects a non-empty counter_example; this is reported
 *     as a warning so the three criteria above stay the hard gate.
 *
 *   revalidation gate
 *     - last_verified_ref is compared with the current source:
 *         git:<rev>            -> git diff for the evidence files
 *         file:<path>#<hash>   -> sha256 of that file
 *         sha256:<hex> / <hex> -> sha256 of source_path or evidence files
 *     A mismatch is an error for verified/promoted records and a warning for
 *     active_unreviewed. Unverifiable refs degrade to warnings, never crashes.
 *
 *   revocation gate
 *     - revoked records keep a readable audit trail (reason, time, actor);
 *     - superseded records name superseded_by;
 *     - unresolved contradictions are surfaced.
 *
 *   expiry job
 *     - observed/candidate records older than ttl_days are expired;
 *     - records within 7 days of ttl_days warn.
 *     With --expire, expired records are reported as errors (exit 1) so a
 *     scheduled job can fail loudly instead of silently deleting data.
 *
 * Usage:
 *   node scripts/promote-learnings.mjs [--dir DIR] [--repo DIR] [--target ID]
 *                                      [--expire] [--strict] [--json] [--help]
 *
 * Exit codes: 0 = pass, 1 = gate violations, 2 = usage/IO error.
 */

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';

const STATUSES = new Set([
  'observed',
  'candidate',
  'active_unreviewed',
  'verified',
  'promoted',
  'in-checklist',
  'in-rubric',
  'in-policy',
  'revoked',
  'superseded',
  'stale',
  'expired',
]);

const ADVANCED = new Set([
  'active_unreviewed',
  'verified',
  'promoted',
  'in-checklist',
  'in-rubric',
  'in-policy',
]);

const PROMOTED = new Set(['promoted', 'in-checklist', 'in-rubric', 'in-policy']);
const VALIDATED = new Set(['verified', 'promoted', 'in-checklist', 'in-rubric', 'in-policy']);
const REVALIDATED = new Set([...ADVANCED]);

const SCOPES = new Set(['project', 'global']);
const SOURCE_KINDS = new Set(['extracted', 'inferred', 'imported']);
const PROVENANCE_TIERS = new Set([
  'repo-source',
  'tool-output',
  'web',
  'user',
  'agent-summary',
]);

const PROVENANCE_CAPS = {
  'repo-source': 0.9,
  'tool-output': 0.7,
  user: 0.7,
  web: 0.5,
  'agent-summary': 0.5,
};

const CONFIDENCE_LABELS = {
  tentative: 0.3,
  low: 0.3,
  moderate: 0.5,
  medium: 0.5,
  strong: 0.7,
  high: 0.7,
  'near-certain': 0.9,
  certain: 0.9,
};

const KEBAB_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const MAX_RECORD_BYTES = 32768;

const STRONG_SECRETS = [
  { name: 'private key block', re: /-----BEGIN [A-Z ]*PRIVATE KEY-----/ },
  { name: 'AWS access key', re: /\bAKIA[0-9A-Z]{16}\b/ },
  { name: 'GitHub token', re: /\bgh[pousr]_[A-Za-z0-9]{20,}\b/ },
  { name: 'Slack token', re: /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/ },
  { name: 'API key (sk-)', re: /\bsk-[A-Za-z0-9_-]{16,}\b/ },
  { name: 'Google API key', re: /\bAIza[0-9A-Za-z_-]{35}\b/ },
  { name: 'JWT', re: /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/ },
];

const WEAK_SECRETS = [
  {
    name: 'credential assignment',
    re: /\b(?:password|passwd|secret|api[_-]?key|access[_-]?token)\s*[:=]\s*["']?[^\s"']{6,}/i,
  },
  { name: 'bearer token', re: /\bBearer\s+[A-Za-z0-9._-]{12,}/i },
];

class UsageError extends Error {}

function usage() {
  return `promote-learnings.mjs — check learning-record promotion gates

Usage:
  node scripts/promote-learnings.mjs [options]

Options:
  --dir DIR      Learning-record directory
                 (default: <cwd>/.tmp/craft/super-code-learnings)
  --repo DIR     Repository root used for evidence and source hashes (default: cwd)
  --target ID    Report only this record id (aggregation still sees all records)
  --expire       Fail on records whose candidate/observed age exceeds ttl_days
  --strict       Fail when the records directory is missing or empty
  --json         Emit machine-readable JSON on stdout
  --help         Show this help and exit 0

Record formats: .yaml, .yml, .json. YAML parsing is best-effort and supports
the learn.v1 schema (block maps/sequences, flow []/{} values, quoted scalars).

Gates: write, validation, promotion, revalidation, revocation, expiry.
Exit codes: 0 pass, 1 violations, 2 usage/IO error.`;
}

function parseArgs(argv) {
  const args = {
    dir: null,
    repo: process.cwd(),
    target: null,
    expire: false,
    strict: false,
    json: false,
    help: false,
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    switch (arg) {
      case '--dir':
        args.dir = argv[++i];
        if (!args.dir) throw new UsageError('--dir requires a value');
        break;
      case '--repo':
        args.repo = argv[++i];
        if (!args.repo) throw new UsageError('--repo requires a value');
        break;
      case '--target':
        args.target = argv[++i];
        if (!args.target) throw new UsageError('--target requires a value');
        break;
      case '--expire':
        args.expire = true;
        break;
      case '--strict':
        args.strict = true;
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

  args.dir = args.dir
    ? path.resolve(args.dir)
    : path.join(process.cwd(), '.tmp', 'craft', 'super-code-learnings');
  args.repo = path.resolve(args.repo);

  return args;
}

// ---------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------

function first(...values) {
  for (const value of values) {
    if (value === undefined || value === null) continue;
    if (String(value).trim() === '') continue;
    return value;
  }
  return null;
}

function round(value, digits = 3) {
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}

function normalizeWhitespace(text) {
  return String(text).replace(/\s+/g, ' ').trim();
}

function sha256(buffer) {
  return crypto.createHash('sha256').update(buffer).digest('hex');
}

function isAgentLike(name) {
  const value = String(name).trim();
  if (/^agent:/i.test(value)) return true;
  return /^(ai|agent|claude|gpt|codex|bot|system|assistant|llm)$/i.test(value);
}

function stripYamlComment(line) {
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
    else if (ch === '#' && (i === 0 || /\s/.test(line[i - 1]))) return line.slice(0, i);
  }

  return line;
}

// ---------------------------------------------------------------------------
// Best-effort YAML subset parser (records only)
// ---------------------------------------------------------------------------

function parseScalarValue(raw) {
  const s = raw.trim();
  if (s === '') return '';
  if (s === '~' || /^null$/i.test(s)) return null;
  if (/^(true|yes|on)$/i.test(s)) return true;
  if (/^(false|no|off)$/i.test(s)) return false;
  if (/^-?(?:0|[1-9]\d*)(?:\.\d+)?$/.test(s)) return Number(s);

  if (s.length >= 2 && s.startsWith('"') && s.endsWith('"')) {
    try {
      return JSON.parse(s);
    } catch {
      return s
        .slice(1, -1)
        .replace(/\\"/g, '"')
        .replace(/\\n/g, '\n')
        .replace(/\\t/g, '\t');
    }
  }
  if (s.length >= 2 && s.startsWith("'") && s.endsWith("'")) {
    return s.slice(1, -1).replace(/''/g, "'");
  }

  return s;
}

function parseFlowValue(source, lineNo, errors) {
  let pos = 0;

  function skipWhitespace() {
    while (pos < source.length && /\s/.test(source[pos])) pos += 1;
  }

  function parseQuoted() {
    const quote = source[pos];
    pos += 1;
    let out = '';

    while (pos < source.length) {
      const ch = source[pos];
      pos += 1;
      if (quote === '"') {
        if (ch === '\\') {
          const next = source[pos];
          pos += 1;
          if (next === 'n') out += '\n';
          else if (next === 't') out += '\t';
          else if (next === 'r') out += '\r';
          else out += next;
        } else if (ch === '"') {
          return out;
        } else {
          out += ch;
        }
      } else if (ch === "'") {
        if (source[pos] === "'") {
          out += "'";
          pos += 1;
        } else {
          return out;
        }
      } else {
        out += ch;
      }
    }

    errors.push({ line: lineNo, message: 'unterminated quoted scalar in flow value' });
    return out;
  }

  function parseArray() {
    pos += 1; // [
    const arr = [];
    skipWhitespace();
    if (source[pos] === ']') {
      pos += 1;
      return arr;
    }

    while (pos < source.length) {
      arr.push(parseValue([',', ']']));
      skipWhitespace();
      if (source[pos] === ',') {
        pos += 1;
        skipWhitespace();
        if (source[pos] === ']') {
          pos += 1;
          return arr;
        }
        continue;
      }
      if (source[pos] === ']') {
        pos += 1;
        return arr;
      }
      errors.push({ line: lineNo, message: 'expected "," or "]" in flow sequence' });
      return arr;
    }

    errors.push({ line: lineNo, message: 'unterminated flow sequence' });
    return arr;
  }

  function parseObject() {
    pos += 1; // {
    const obj = {};
    skipWhitespace();
    if (source[pos] === '}') {
      pos += 1;
      return obj;
    }

    while (pos < source.length) {
      skipWhitespace();
      let key;
      if (source[pos] === '"' || source[pos] === "'") {
        key = parseQuoted();
      } else {
        const start = pos;
        while (pos < source.length && ![':', '}', ','].includes(source[pos])) pos += 1;
        key = source.slice(start, pos).trim();
      }

      skipWhitespace();
      if (source[pos] !== ':') {
        errors.push({ line: lineNo, message: 'expected ":" in flow mapping' });
        return obj;
      }
      pos += 1;
      obj[key] = parseValue([',', '}']);
      skipWhitespace();

      if (source[pos] === ',') {
        pos += 1;
        skipWhitespace();
        if (source[pos] === '}') {
          pos += 1;
          return obj;
        }
        continue;
      }
      if (source[pos] === '}') {
        pos += 1;
        return obj;
      }
      errors.push({ line: lineNo, message: 'expected "," or "}" in flow mapping' });
      return obj;
    }

    errors.push({ line: lineNo, message: 'unterminated flow mapping' });
    return obj;
  }

  function parseValue(stopChars) {
    skipWhitespace();
    if (source[pos] === '[') return parseArray();
    if (source[pos] === '{') return parseObject();
    if (source[pos] === '"' || source[pos] === "'") return parseQuoted();

    const start = pos;
    while (pos < source.length && !stopChars.includes(source[pos])) pos += 1;
    return parseScalarValue(source.slice(start, pos));
  }

  const result = parseValue([]);
  skipWhitespace();
  if (pos < source.length) {
    errors.push({
      line: lineNo,
      message: `unexpected text after flow value: "${source.slice(pos)}"`,
    });
  }
  return result;
}

function parseYamlSubset(text) {
  const rawLines = text.split(/\r?\n/);
  const lines = [];
  const errors = [];

  for (let i = 0; i < rawLines.length; i += 1) {
    const line = stripYamlComment(rawLines[i]);
    if (!line.trim()) continue;
    if (line.trim() === '---' || line.trim() === '...') continue;

    const indentRaw = line.match(/^[ \t]*/)[0];
    if (indentRaw.includes('\t')) {
      errors.push({ line: i + 1, message: 'tab indentation is not supported; use spaces' });
    }
    const indent = indentRaw.replace(/\t/g, '  ').length;
    lines.push({ indent, content: line.slice(indentRaw.length), no: i + 1 });
  }

  if (lines.length === 0) return { value: null, errors };

  let idx = 0;

  function peek() {
    return lines[idx];
  }

  function parseBlock(indent) {
    const line = peek();
    if (!line) return null;
    if (line.content === '-' || line.content.startsWith('- ')) return parseSequence(indent);
    return parseMapping(indent);
  }

  function parseMapping(indent) {
    const obj = {};

    while (idx < lines.length) {
      const line = lines[idx];
      if (line.indent < indent) break;
      if (line.indent > indent) {
        errors.push({ line: line.no, message: 'unexpected indentation' });
        idx += 1;
        continue;
      }
      if (line.content === '-' || line.content.startsWith('- ')) break;

      const match = line.content.match(/^([^:]+):(?:\s*(.*))?$/);
      if (!match) {
        errors.push({ line: line.no, message: 'expected "key: value"' });
        idx += 1;
        continue;
      }

      const key = match[1].trim().replace(/^["']|["']$/g, '');
      const rest = (match[2] ?? '').trim();
      idx += 1;

      if (rest === '') {
        const next = peek();
        if (next && next.indent > indent) obj[key] = parseBlock(next.indent);
        else obj[key] = null;
      } else if (/^[|>][-+]?$/.test(rest)) {
        obj[key] = parseBlockScalar(indent, rest[0]);
      } else {
        obj[key] = parseFlowOrScalar(rest, line.no);
      }
    }

    return obj;
  }

  function parseSequence(indent) {
    const arr = [];

    while (idx < lines.length) {
      const line = lines[idx];
      if (line.indent < indent) break;
      if (line.indent > indent) {
        errors.push({ line: line.no, message: 'unexpected indentation' });
        idx += 1;
        continue;
      }
      if (!(line.content === '-' || line.content.startsWith('- '))) break;

      const rest = line.content === '-' ? '' : line.content.slice(2).trim();
      idx += 1;

      if (rest === '') {
        const next = peek();
        if (next && next.indent > indent) arr.push(parseBlock(next.indent));
        else arr.push(null);
      } else if (looksLikeMapping(rest)) {
        const obj = {};
        const next = peek();
        const itemIndent = next && next.indent > indent ? next.indent : indent + 2;
        parseMappingEntryInline(obj, rest, line.no, indent);

        while (idx < lines.length && lines[idx].indent === itemIndent) {
          const entry = lines[idx];
          if (entry.content === '-' || entry.content.startsWith('- ')) break;
          parseMappingEntryInline(obj, entry.content, entry.no, itemIndent);
          idx += 1;
        }

        arr.push(obj);
      } else {
        arr.push(parseFlowOrScalar(rest, line.no));
      }
    }

    return arr;
  }

  function looksLikeMapping(value) {
    return /^[^:{}\[\],]+:(\s|$)/.test(value);
  }

  function parseMappingEntryInline(obj, content, lineNo, parentIndent) {
    const match = content.match(/^([^:]+):(?:\s*(.*))?$/);
    if (!match) {
      errors.push({ line: lineNo, message: 'expected a mapping entry' });
      return;
    }

    const key = match[1].trim();
    const rest = (match[2] ?? '').trim();

    if (rest === '') {
      const next = peek();
      if (next && next.indent > parentIndent) obj[key] = parseBlock(next.indent);
      else obj[key] = null;
    } else if (/^[|>][-+]?$/.test(rest)) {
      obj[key] = parseBlockScalar(parentIndent, rest[0]);
    } else {
      obj[key] = parseFlowOrScalar(rest, lineNo);
    }
  }

  function parseBlockScalar(parentIndent, style) {
    const parts = [];
    while (idx < lines.length && lines[idx].indent > parentIndent) {
      parts.push(lines[idx].content);
      idx += 1;
    }
    return parts.join(style === '|' ? '\n' : ' ');
  }

  function parseFlowOrScalar(value, lineNo) {
    const s = value.trim();
    if (s.startsWith('[') || s.startsWith('{')) {
      return parseFlowValue(s, lineNo, errors);
    }
    return parseScalarValue(s);
  }

  const value = parseBlock(lines[0].indent);
  return { value, errors };
}

// ---------------------------------------------------------------------------
// Record loading
// ---------------------------------------------------------------------------

function walkRecordFiles(dir) {
  const files = [];
  const stack = [dir];

  while (stack.length) {
    const current = stack.pop();
    let entries;
    try {
      entries = fs.readdirSync(current, { withFileTypes: true });
    } catch {
      continue;
    }

    for (const entry of entries) {
      if (entry.name.startsWith('.')) continue;
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) {
        stack.push(full);
      } else if (entry.isFile() && /\.(json|ya?ml)$/i.test(entry.name)) {
        files.push(full);
      }
    }
  }

  return files.sort((a, b) => a.localeCompare(b));
}

function loadRecord(file) {
  const raw = fs.readFileSync(file, 'utf8');
  const entry = { file, raw, record: null, parseErrors: [] };

  if (/\.json$/i.test(file)) {
    try {
      const parsed = JSON.parse(raw);
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        entry.parseErrors.push('record must be a JSON object');
      } else {
        entry.record = parsed;
      }
    } catch (err) {
      entry.parseErrors.push(`invalid JSON: ${err.message}`);
    }
    return entry;
  }

  const parsed = parseYamlSubset(raw);
  for (const issue of parsed.errors) {
    entry.parseErrors.push(`YAML line ${issue.line}: ${issue.message}`);
  }
  if (parsed.value === null) {
    entry.parseErrors.push('record is empty');
  } else if (typeof parsed.value !== 'object' || Array.isArray(parsed.value)) {
    entry.parseErrors.push('record must be a YAML mapping');
  } else {
    entry.record = parsed.value;
  }

  return entry;
}

// ---------------------------------------------------------------------------
// Gates
// ---------------------------------------------------------------------------

function parseConfidenceRaw(record) {
  const raw = record.confidence;
  if (typeof raw === 'number' && Number.isFinite(raw)) {
    if (raw >= 0 && raw <= 1) return raw;
    return null;
  }
  if (typeof raw === 'string') {
    const key = raw.trim().toLowerCase().replace(/[_\s]+/g, '-');
    if (Object.prototype.hasOwnProperty.call(CONFIDENCE_LABELS, key)) {
      return CONFIDENCE_LABELS[key];
    }
    const numeric = Number(key);
    if (key !== '' && Number.isFinite(numeric) && numeric >= 0 && numeric <= 1) {
      return numeric;
    }
  }
  return null;
}

function confidenceValue(record) {
  const rawValue = parseConfidenceRaw(record);
  if (rawValue === null) return { value: null, raw: record.confidence, capped: false, cap: null };
  const cap = PROVENANCE_CAPS[record.provenance_tier] ?? 0.5;
  const value = Math.min(rawValue, cap);
  return {
    value,
    raw: record.confidence,
    capped: rawValue > cap,
    cap,
  };
}

function scanSecrets(text) {
  const strong = [];
  const weak = [];
  for (const pattern of STRONG_SECRETS) {
    if (pattern.re.test(text)) strong.push({ name: pattern.name });
  }
  for (const pattern of WEAK_SECRETS) {
    if (pattern.re.test(text)) weak.push({ name: pattern.name });
  }
  return { strong, weak };
}

function checkWriteGate(entry, repo) {
  const { record, raw } = entry;
  const errors = [];
  const warnings = [];

  if (!record || typeof record !== 'object' || Array.isArray(record)) {
    return { errors: ['write gate: record must be a mapping/object'], warnings };
  }

  if (typeof record.id !== 'string' || !record.id.trim()) {
    errors.push('write gate: missing non-empty string "id"');
  } else if (!/^lr_\d{8}_[A-Za-z0-9][A-Za-z0-9_-]*$/.test(record.id)) {
    warnings.push(`write gate: id "${record.id}" does not look like lr_YYYYMMDD_<slug>`);
  }

  if (!STATUSES.has(record.status)) {
    errors.push(
      `write gate: invalid status "${record.status}" (allowed: ${[...STATUSES].join(', ')})`,
    );
  }

  if (!SCOPES.has(record.scope)) {
    errors.push(`write gate: scope must be "project" or "global", got "${record.scope}"`);
  }

  if (!SOURCE_KINDS.has(record.source_kind)) {
    errors.push(
      `write gate: source_kind must be one of ${[...SOURCE_KINDS].join(', ')}, got "${record.source_kind}"`,
    );
  }

  if (!PROVENANCE_TIERS.has(record.provenance_tier)) {
    errors.push(
      `write gate: provenance_tier must be one of ${[...PROVENANCE_TIERS].join(', ')}, got "${record.provenance_tier}"`,
    );
  }

  if (record.schema_version !== undefined && record.schema_version !== 'learn.v1') {
    warnings.push(`write gate: schema_version "${record.schema_version}" is not "learn.v1"`);
  } else if (record.schema_version === undefined) {
    warnings.push('write gate: schema_version is missing (expected "learn.v1")');
  }

  if (record.domain !== undefined) {
    if (typeof record.domain !== 'string' || !KEBAB_RE.test(record.domain.trim())) {
      errors.push('write gate: domain must be a kebab-case slug');
    }
  }

  if (typeof record.fingerprint !== 'string' || !record.fingerprint.trim()) {
    errors.push('write gate: missing non-empty "fingerprint"');
  } else if (!record.fingerprint.includes('#') || !record.fingerprint.includes('::')) {
    warnings.push(
      'write gate: fingerprint usually has the form "<path>#<symbol>::<topic>"',
    );
  }

  for (const field of ['title', 'trigger', 'action']) {
    if (typeof record[field] !== 'string' || !record[field].trim()) {
      errors.push(`write gate: missing non-empty "${field}"`);
    }
  }

  if (typeof record.title === 'string' && record.title.length > 300) {
    warnings.push('write gate: title exceeds 300 characters');
  }
  if (typeof record.action === 'string' && record.action.length > 1000) {
    warnings.push('write gate: action exceeds 1000 characters');
  }

  if (record.confidence === undefined) {
    errors.push('write gate: missing "confidence"');
  } else if (parseConfidenceRaw(record) === null) {
    errors.push(
      'write gate: confidence must be a number 0..1 or one of tentative|moderate|strong|near-certain',
    );
  }

  if (!Number.isFinite(record.ttl_days) || record.ttl_days <= 0) {
    errors.push('write gate: ttl_days must be a positive number');
  }

  for (const field of ['created_at', 'last_verified_at']) {
    if (record[field] !== undefined) {
      if (typeof record[field] !== 'string' || Number.isNaN(Date.parse(record[field]))) {
        errors.push(`write gate: ${field} must be an ISO-8601 timestamp`);
      }
    }
  }

  if (typeof record.created_at !== 'string' || Number.isNaN(Date.parse(record.created_at))) {
    errors.push('write gate: created_at must be an ISO-8601 timestamp');
  }

  for (const field of ['observed_count', 'contradicted_count']) {
    if (record[field] !== undefined) {
      if (!Number.isInteger(record[field]) || record[field] < 0) {
        errors.push(`write gate: ${field} must be a non-negative integer`);
      }
    }
  }

  if (!Array.isArray(record.evidence) || record.evidence.length === 0) {
    errors.push('write gate: evidence must be a non-empty array (file + line + quote)');
  } else {
    record.evidence.forEach((evidence, index) => {
      const label = `evidence[${index}]`;
      if (!evidence || typeof evidence !== 'object' || Array.isArray(evidence)) {
        errors.push(`write gate: ${label} must be a mapping`);
        return;
      }

      if (typeof evidence.file !== 'string' || !evidence.file.trim()) {
        errors.push(`write gate: ${label}.file is required`);
      }
      if (!Number.isInteger(evidence.line) || evidence.line < 1) {
        errors.push(`write gate: ${label}.line must be an integer >= 1`);
      }
      if (typeof evidence.quote !== 'string' || !evidence.quote.trim()) {
        errors.push(`write gate: ${label}.quote is required`);
      } else if (evidence.quote.trim().length < 4) {
        warnings.push(`write gate: ${label}.quote is very short`);
      }

      if (typeof evidence.file !== 'string' || !evidence.file.trim()) return;

      const resolved = path.resolve(repo, evidence.file);
      if (!fs.existsSync(resolved)) {
        warnings.push(`write gate: ${label}.file not found under repo: ${evidence.file}`);
        return;
      }

      try {
        const fileText = fs.readFileSync(resolved, 'utf8');
        const lines = fileText.split(/\r?\n/);
        if (
          Number.isInteger(evidence.line) &&
          evidence.line > lines.length
        ) {
          warnings.push(
            `write gate: ${label}.line ${evidence.line} is beyond ${evidence.file} (${lines.length} lines)`,
          );
        }
        if (typeof evidence.quote === 'string' && evidence.quote.trim()) {
          const normalizedFile = normalizeWhitespace(fileText);
          const normalizedQuote = normalizeWhitespace(evidence.quote);
          if (!normalizedFile.includes(normalizedQuote)) {
            warnings.push(
              `write gate: ${label}.quote was not found in ${evidence.file}`,
            );
          }
        }
      } catch {
        warnings.push(`write gate: cannot read ${evidence.file} for evidence verification`);
      }
    });
  }

  const bytes = Buffer.byteLength(raw, 'utf8');
  if (bytes > MAX_RECORD_BYTES) {
    errors.push(`write gate: record is ${bytes} bytes (> ${MAX_RECORD_BYTES})`);
  } else if (bytes > 16384) {
    warnings.push(`write gate: record is ${bytes} bytes; consider splitting it`);
  }

  const secrets = scanSecrets(raw);
  for (const secret of secrets.strong) {
    errors.push(`write gate: possible secret in record (${secret.name}); remove it`);
  }
  for (const secret of secrets.weak) {
    warnings.push(
      `write gate: credential-like text in record (${secret.name}); verify it is not a secret`,
    );
  }

  return { errors, warnings };
}

function getValidation(record) {
  const validation = record.validation;

  if (typeof validation === 'string') {
    return {
      verdict: validation,
      independent: null,
      by: first(record.validated_by),
      at: first(record.validated_at),
    };
  }

  if (validation && typeof validation === 'object' && !Array.isArray(validation)) {
    return {
      verdict: first(
        validation.verdict,
        validation.result,
        validation.status,
        record.validation_verdict,
        record.validation_result,
      ),
      independent: first(
        validation.independent,
        validation.fresh,
        record.validator_independent,
      ),
      by: first(validation.by, validation.agent, validation.validator, record.validated_by),
      at: first(validation.at, validation.validated_at, record.validated_at),
    };
  }

  return {
    verdict: first(record.validation_verdict, record.validation_result),
    independent: first(record.validator_independent),
    by: first(record.validated_by),
    at: first(record.validated_at),
  };
}

function checkValidationGate(record) {
  const errors = [];
  const warnings = [];

  if (!ADVANCED.has(record.status)) return { errors, warnings };

  const validation = getValidation(record);

  if (!validation.verdict) {
    errors.push(
      `validation gate: status "${record.status}" requires a recorded verdict ` +
        '(validation.verdict / validation_result) from a fresh agent',
    );
  } else if (String(validation.verdict).trim().toLowerCase() !== 'verified') {
    errors.push(
      `validation gate: verdict "${validation.verdict}" is not "verified"; ` +
        'a fresh agent must try to refute the record before it can advance',
    );
  }

  if (validation.independent === false) {
    errors.push('validation gate: validator is marked independent: false');
  } else if (validation.independent === null) {
    warnings.push('validation gate: independent/fresh flag is not recorded');
  }

  if (!validation.by) {
    warnings.push('validation gate: validator identity is not recorded');
  }

  const author = first(record.author, record.created_by, record.written_by);
  if (
    author &&
    validation.by &&
    String(author).trim().toLowerCase() === String(validation.by).trim().toLowerCase()
  ) {
    errors.push('validation gate: validator must be a fresh agent, not the record author');
  }

  if (!validation.at) {
    warnings.push('validation gate: validation timestamp is not recorded');
  }

  return { errors, warnings };
}

function projectIds(record) {
  const ids = [];

  if (Array.isArray(record.projects)) {
    for (const project of record.projects) {
      if (typeof project === 'string' && project.trim()) ids.push(project.trim());
    }
  }

  for (const field of ['project', 'project_id', 'projectId', 'repo']) {
    if (typeof record[field] === 'string' && record[field].trim()) {
      ids.push(record[field].trim());
    }
  }

  return [...new Set(ids.map((id) => id.toLowerCase()))];
}

function getApproval(record) {
  const approval = record.approval;

  if (approval && typeof approval === 'object' && !Array.isArray(approval)) {
    return {
      by: first(approval.by, approval.approver, approval.approved_by, record.approved_by),
      at: first(approval.at, approval.approved_at, record.approved_at),
      decision: first(approval.decision, approval.status, record.approval_decision),
    };
  }

  return {
    by: first(record.approved_by, record.approver, record.promoted_by),
    at: first(record.approved_at, record.promoted_at),
    decision: first(record.approval_decision),
  };
}

function checkPromotionGate(record, byFingerprint) {
  const errors = [];
  const warnings = [];
  const info = {};

  if (!PROMOTED.has(record.status)) return { errors, warnings, info };

  const fingerprint = record.fingerprint;
  if (typeof fingerprint !== 'string' || !fingerprint.trim()) {
    errors.push('promotion gate: fingerprint is required');
    return { errors, warnings, info };
  }

  const group = (byFingerprint.get(fingerprint) || []).filter((item) =>
    VALIDATED.has(item.status),
  );

  const projects = new Set();
  const confidences = [];
  let hasPrimaryProvenance = false;

  for (const item of group) {
    for (const project of projectIds(item)) projects.add(project);

    const confidence = confidenceValue(item);
    if (confidence.value === null) {
      errors.push(
        `promotion gate: record ${item.id || '(no id)'} has invalid confidence "${item.confidence}"`,
      );
    } else {
      confidences.push(confidence.value);
      if (confidence.capped) {
        warnings.push(
          `promotion gate: record ${item.id || '(no id)'} confidence capped at ${confidence.cap} ` +
            `by provenance_tier "${item.provenance_tier}"`,
        );
      }
    }

    if (['repo-source', 'tool-output', 'user'].includes(item.provenance_tier)) {
      hasPrimaryProvenance = true;
    }
  }

  info.validatedRecords = group.length;
  info.projects = [...projects].sort();
  info.averageConfidence =
    confidences.length > 0
      ? round(confidences.reduce((sum, value) => sum + value, 0) / confidences.length)
      : null;

  if (group.length === 0) {
    errors.push('promotion gate: no validated records found for this fingerprint');
  }

  if (projects.size < 2) {
    errors.push(
      `promotion gate: fingerprint appears in ${projects.size} independent project(s); requires >= 2`,
    );
  }

  if (info.averageConfidence === null || info.averageConfidence < 0.8) {
    errors.push(
      `promotion gate: average confidence ${info.averageConfidence ?? 'n/a'} < 0.8 ` +
        `across ${confidences.length} validated record(s)`,
    );
  }

  if (!hasPrimaryProvenance) {
    errors.push(
      'promotion gate: web/agent-summary provenance cannot promote a rule on its own ' +
        '(no repo-source, tool-output, or user evidence)',
    );
  }

  const approval = getApproval(record);
  if (!approval.by) {
    errors.push(
      'promotion gate: human approval is required (record approved_by or approval.by)',
    );
  } else if (isAgentLike(approval.by)) {
    errors.push(`promotion gate: approval must come from a human, got "${approval.by}"`);
  }
  if (!approval.at) {
    warnings.push('promotion gate: approval timestamp is not recorded');
  }
  if (
    approval.decision &&
    !['approve', 'approved', 'promote', 'promoted'].includes(
      String(approval.decision).trim().toLowerCase(),
    )
  ) {
    errors.push(
      `promotion gate: approval decision "${approval.decision}" is not an approval`,
    );
  }

  const unresolved = group.filter(
    (item) =>
      Number(item.contradicted_count || 0) > 0 &&
      !item.contradictions_resolved &&
      !item.contradiction_resolved,
  );
  if (unresolved.length > 0) {
    errors.push(
      `promotion gate: unresolved contradictions in record(s) ` +
        unresolved.map((item) => item.id || '(no id)').join(', '),
    );
  }

  if (
    typeof record.counter_example !== 'string' ||
    !record.counter_example.trim()
  ) {
    warnings.push(
      'promotion gate: counter_example is empty (design §9.3 expects one)',
    );
  }

  return { errors, warnings, info };
}

function compareGitRef(rev, record, repo) {
  const resolved = spawnSync(
    'git',
    ['-C', repo, 'rev-parse', '--verify', `${rev}^{commit}`],
    { encoding: 'utf8', windowsHide: true },
  );

  if (resolved.error || resolved.status !== 0) {
    return { status: 'unverifiable', detail: `git ref not resolvable: ${rev}` };
  }

  const evidenceFiles = [
    ...new Set(
      (Array.isArray(record.evidence) ? record.evidence : [])
        .map((evidence) => evidence && evidence.file)
        .filter((file) => typeof file === 'string' && file.trim()),
    ),
  ];

  const existing = evidenceFiles
    .map((file) => path.resolve(repo, file))
    .filter((file) => fs.existsSync(file));

  if (existing.length === 0) {
    return {
      status: 'unverifiable',
      detail: 'no evidence files exist under the repo to compare',
    };
  }

  const changed = [];

  for (const file of existing) {
    const relative = path.relative(repo, file);
    const diff = spawnSync(
      'git',
      ['-C', repo, 'diff', '--quiet', rev, '--', relative],
      { encoding: 'utf8', windowsHide: true },
    );

    if (diff.error || diff.status === null) {
      return {
        status: 'unverifiable',
        detail: `git diff failed for ${relative}`,
      };
    }
    if (diff.status === 1) changed.push(relative);
    else if (diff.status !== 0) {
      return {
        status: 'unverifiable',
        detail: `git diff exited ${diff.status} for ${relative}`,
      };
    }
  }

  if (changed.length > 0) {
    return { status: 'mismatch', detail: `changed since ${rev}: ${changed.join(', ')}` };
  }

  return {
    status: 'match',
    detail: `${existing.length} evidence file(s) unchanged since ${rev}`,
  };
}

function compareRef(ref, record, repo) {
  if (ref.startsWith('git:')) {
    return compareGitRef(ref.slice(4), record, repo);
  }

  if (ref.startsWith('file:')) {
    const rest = ref.slice(5);
    const hashAt = rest.lastIndexOf('#');
    if (hashAt === -1) {
      return { status: 'unverifiable', detail: 'expected file:<path>#<sha256>' };
    }

    const relative = rest.slice(0, hashAt);
    const expected = rest.slice(hashAt + 1).trim().toLowerCase();
    const full = path.resolve(repo, relative);

    if (!fs.existsSync(full) || !fs.statSync(full).isFile()) {
      return { status: 'unverifiable', detail: `file not found: ${relative}` };
    }

    const actual = sha256(fs.readFileSync(full));
    if (actual.startsWith(expected) || expected.startsWith(actual)) {
      return { status: 'match', detail: `sha256 ${actual.slice(0, 12)}` };
    }
    return {
      status: 'mismatch',
      detail: `expected ${expected.slice(0, 12)}, actual ${actual.slice(0, 12)}`,
    };
  }

  let expected = ref;
  if (ref.startsWith('sha256:') || ref.startsWith('hash:')) {
    expected = ref.slice(ref.indexOf(':') + 1);
  }

  if (!/^[a-f0-9]{16,128}$/i.test(expected)) {
    return { status: 'unverifiable', detail: 'unrecognized last_verified_ref format' };
  }

  const sourcePath =
    typeof record.source_path === 'string' && record.source_path.trim()
      ? record.source_path
      : null;

  const files = sourcePath
    ? [sourcePath]
    : [
        ...new Set(
          (Array.isArray(record.evidence) ? record.evidence : [])
            .map((evidence) => evidence && evidence.file)
            .filter((file) => typeof file === 'string' && file.trim()),
        ),
      ];

  if (files.length === 0) {
    return {
      status: 'unverifiable',
      detail: 'cannot hash source: no source_path or evidence files',
    };
  }

  const existing = files
    .map((file) => path.resolve(repo, file))
    .filter((file) => fs.existsSync(file) && fs.statSync(file).isFile());

  if (existing.length === 0) {
    return {
      status: 'unverifiable',
      detail: 'no source/evidence files found under repo',
    };
  }

  let actual;
  if (existing.length === 1) {
    actual = sha256(fs.readFileSync(existing[0]));
  } else {
    const hash = crypto.createHash('sha256');
    for (const file of existing.slice().sort((a, b) => a.localeCompare(b))) {
      hash.update(path.relative(repo, file));
      hash.update('\0');
      hash.update(fs.readFileSync(file));
      hash.update('\0');
    }
    actual = hash.digest('hex');
  }

  if (actual.startsWith(expected.toLowerCase()) || expected.toLowerCase().startsWith(actual)) {
    return { status: 'match', detail: `sha256 ${actual.slice(0, 12)}` };
  }

  return {
    status: 'mismatch',
    detail: `expected ${expected.slice(0, 12)}, actual ${actual.slice(0, 12)}`,
  };
}

function checkRevalidationGate(record, repo) {
  const errors = [];
  const warnings = [];
  const info = {};

  if (!REVALIDATED.has(record.status)) return { errors, warnings, info };

  const ref = record.last_verified_ref;

  if (typeof ref !== 'string' || !ref.trim()) {
    if (record.status === 'active_unreviewed') {
      warnings.push('revalidation gate: last_verified_ref is not recorded');
    } else {
      errors.push(
        'revalidation gate: last_verified_ref is required for verified/promoted records',
      );
    }
    info.status = 'missing';
    return { errors, warnings, info };
  }

  const result = compareRef(ref.trim(), record, repo);
  info.status = result.status;
  info.detail = result.detail;

  if (result.status === 'mismatch') {
    const message =
      `revalidation gate: source changed since ${ref} (${result.detail}); ` +
      'the record must move to stale and be revalidated';
    if (record.status === 'active_unreviewed') warnings.push(message);
    else errors.push(message);
  } else if (result.status === 'unverifiable') {
    warnings.push(`revalidation gate: cannot verify ${ref}: ${result.detail}`);
  }

  return { errors, warnings, info };
}

function checkRevocationGate(record) {
  const errors = [];
  const warnings = [];

  if (record.status === 'revoked') {
    const reason = first(
      record.revocation_reason,
      record.revoke_reason,
      record.revocation && record.revocation.reason,
      record.reason,
    );
    if (!reason) {
      errors.push(
        'revocation gate: a revoked record must keep a readable audit trail with a reason',
      );
    }

    const at = first(record.revoked_at, record.revocation && record.revocation.at);
    if (!at) warnings.push('revocation gate: revoked_at is not recorded');

    const by = first(record.revoked_by, record.revocation && record.revocation.by);
    if (!by) warnings.push('revocation gate: revoked_by is not recorded');

    if (record.superseded_by) {
      warnings.push(
        'revocation gate: record is both revoked and superseded; choose one terminal state',
      );
    }
  }

  if (record.status === 'superseded') {
    if (typeof record.superseded_by !== 'string' || !record.superseded_by.trim()) {
      errors.push('revocation gate: a superseded record must name superseded_by');
    }
  }

  if (!['revoked', 'superseded', 'expired', 'stale'].includes(record.status)) {
    const contradicted = Number(record.contradicted_count || 0);
    if (
      contradicted > 0 &&
      !record.contradictions_resolved &&
      !record.contradiction_resolved
    ) {
      warnings.push(
        `revocation gate: ${contradicted} contradiction(s) recorded; resolve them or revoke the record`,
      );
    }
  }

  return { errors, warnings };
}

function checkExpiry(record, now, expireMode) {
  const errors = [];
  const warnings = [];
  const info = {};

  if (!['observed', 'candidate'].includes(record.status)) {
    return { errors, warnings, info, expired: false, expiring: false };
  }

  const ttl = Number(record.ttl_days);
  const created = Date.parse(record.created_at);

  if (!Number.isFinite(ttl) || ttl <= 0 || Number.isNaN(created)) {
    warnings.push('expiry gate: cannot compute age (ttl_days / created_at)');
    return { errors, warnings, info, expired: false, expiring: false };
  }

  const ageDays = (now - created) / 86400000;
  const soonThreshold = Math.max(0, ttl - 7);
  info.ageDays = round(ageDays, 1);
  info.ttlDays = ttl;
  info.expiresAt = new Date(created + ttl * 86400000).toISOString();

  if (ageDays > ttl) {
    const message =
      `expiry gate: age ${round(ageDays, 1)}d exceeds ttl_days ${ttl}; ` +
      `status "${record.status}" should become expired`;
    if (expireMode) errors.push(message);
    else warnings.push(message);
    return { errors, warnings, info, expired: true, expiring: false, message };
  }

  if (ageDays > soonThreshold) {
    const message = `expiry gate: age ${round(ageDays, 1)}d is within 7 days of ttl_days ${ttl}`;
    warnings.push(message);
    return { errors, warnings, info, expired: false, expiring: true, message };
  }

  return { errors, warnings, info, expired: false, expiring: false };
}

// ---------------------------------------------------------------------------
// Evaluation and reporting
// ---------------------------------------------------------------------------

function evaluateRecord(entry, byFingerprint, repo, now, expireMode) {
  if (entry.parseErrors.length > 0) {
    return {
      file: entry.file,
      id: null,
      status: null,
      fingerprint: null,
      gates: {
        parse: { errors: entry.parseErrors, warnings: [] },
      },
      errors: entry.parseErrors,
      warnings: [],
      expired: false,
    };
  }

  const record = entry.record;

  const gates = {
    write: checkWriteGate(entry, repo),
    validation: checkValidationGate(record),
    promotion: checkPromotionGate(record, byFingerprint),
    revalidation: checkRevalidationGate(record, repo),
    revocation: checkRevocationGate(record),
    expiry: checkExpiry(record, now, expireMode),
  };

  const errors = [];
  const warnings = [];
  for (const gate of Object.values(gates)) {
    errors.push(...gate.errors);
    warnings.push(...gate.warnings);
  }

  return {
    file: entry.file,
    id: record.id ?? null,
    status: record.status ?? null,
    fingerprint: record.fingerprint ?? null,
    gates,
    errors,
    warnings,
    expired: Boolean(gates.expiry.expired),
  };
}

function printHuman(report) {
  console.log(`promote-learnings: dir=${report.dir}`);
  console.log(`repo=${report.repo} records=${report.records.length}${report.expireMode ? ' (expire mode)' : ''}`);

  if (report.records.length === 0) {
    console.log('\nNo learning records found; nothing to check.');
  }

  for (const record of report.records) {
    const label =
      record.errors.length > 0 ? 'FAIL' : record.warnings.length > 0 ? 'WARN' : 'PASS';
    const id = record.id || '(no id)';
    const status = record.status || '(no status)';
    console.log(`\n${label} ${id} [${status}] ${record.file}`);

    for (const [name, gate] of Object.entries(record.gates)) {
      if (name === 'parse') continue;
      if (gate.info && Object.keys(gate.info).length > 0) {
        console.log(`  gate ${name}: ${JSON.stringify(gate.info)}`);
      }
    }

    for (const err of record.errors) console.log(`  ERROR ${err}`);
    for (const warning of record.warnings) console.log(`  WARN  ${warning}`);
  }

  if (report.expired.length > 0) {
    console.log('\nExpired candidate/observed records:');
    for (const item of report.expired) {
      console.log(`  EXPIRED ${item.id || '(no id)'} (${item.file})`);
    }
  }

  console.log(
    `\nSummary: ${report.summary.total} record(s), ${report.summary.errors} error(s), ` +
      `${report.summary.warnings} warning(s), ${report.summary.expired} expired — ` +
      `${report.ok ? 'PASS' : 'FAIL'}`,
  );
}

function main() {
  let options;
  try {
    options = parseArgs(process.argv.slice(2));
  } catch (err) {
    if (err instanceof UsageError) {
      console.error(`promote-learnings: ${err.message}\n`);
      console.error(usage());
      process.exit(2);
    }
    throw err;
  }

  if (options.help) {
    console.log(usage());
    return;
  }

  const errors = [];
  const warnings = [];

  const dirExists = fs.existsSync(options.dir);
  if (!dirExists) {
    const message = `records directory not found: ${options.dir}`;
    if (options.strict) errors.push(message);
    else warnings.push(`${message} (skipping; use --strict to fail)`);
  }

  let files = [];
  if (dirExists) {
    try {
      files = walkRecordFiles(options.dir);
    } catch (err) {
      console.error(`promote-learnings: cannot read records directory: ${err.message}`);
      process.exit(2);
    }
  }

  if (dirExists && files.length === 0) {
    const message = `no .yaml/.yml/.json records found in ${options.dir}`;
    if (options.strict) errors.push(message);
    else warnings.push(`${message} (skipping; use --strict to fail)`);
  }

  const entries = [];
  for (const file of files) {
    try {
      entries.push(loadRecord(file));
    } catch (err) {
      entries.push({
        file,
        raw: '',
        record: null,
        parseErrors: [`cannot read record: ${err.message}`],
      });
    }
  }

  const byFingerprint = new Map();
  for (const entry of entries) {
    if (entry.parseErrors.length > 0 || !entry.record) continue;
    const fingerprint = entry.record.fingerprint;
    if (typeof fingerprint !== 'string' || !fingerprint.trim()) continue;
    if (!byFingerprint.has(fingerprint)) byFingerprint.set(fingerprint, []);
    byFingerprint.get(fingerprint).push(entry.record);
  }

  const now = Date.now();
  let results = entries.map((entry) =>
    evaluateRecord(entry, byFingerprint, options.repo, now, options.expire),
  );

  if (options.target) {
    const matched = results.filter(
      (result) =>
        result.id === options.target ||
        path.basename(result.file).includes(options.target),
    );
    if (matched.length === 0) {
      console.error(
        `promote-learnings: target "${options.target}" not found under ${options.dir}`,
      );
      process.exit(2);
    }
    results = matched;
  }

  const recordErrors = results.flatMap((result) => result.errors);
  const recordWarnings = results.flatMap((result) => result.warnings);
  const expired = results
    .filter((result) => result.expired)
    .map((result) => ({ id: result.id, file: result.file }));

  const allErrors = [...errors, ...recordErrors];
  const allWarnings = [...warnings, ...recordWarnings];

  const summary = {
    total: results.length,
    passed: results.filter((result) => result.errors.length === 0).length,
    failed: results.filter((result) => result.errors.length > 0).length,
    errors: allErrors.length,
    warnings: allWarnings.length,
    expired: expired.length,
  };

  const report = {
    ok: allErrors.length === 0,
    dir: options.dir,
    repo: options.repo,
    expireMode: options.expire,
    target: options.target,
    records: results,
    summary,
    expired,
    errors: allErrors,
    warnings: allWarnings,
  };

  if (options.json) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    if (errors.length > 0) {
      for (const err of errors) console.log(`WARN  ${err}`);
    }
    printHuman(report);
  }

  process.exitCode = report.ok ? 0 : 1;
}

try {
  main();
} catch (err) {
  console.error(
    `promote-learnings: unexpected error: ${err && err.stack ? err.stack : err}`,
  );
  process.exit(2);
}
