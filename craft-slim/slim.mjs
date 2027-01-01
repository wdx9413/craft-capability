#!/usr/bin/env node
/**
 * craft-slim — Zero-dependency live-zone tool output dehydrator (RTK-style).
 *
 * Only shrinks brand-new noisy stdout/stderr BEFORE it enters model context.
 * Never mutates historical turns, preserving 96%+ prompt cache hit rates.
 * Raw output is saved losslessly (when saving is enabled and no sensitive
 * content was found) under `resolveProjectAnchor(root).worktreeTmpDir/slim`
 * (`~/.craft_data/projects/<slug>/worktrees/<wtHash>/tmp/slim/`, or the
 * ephemeral slot `~/.craft_data/runtime/ephemeral/<hash>/tmp/slim/`).
 * Never writes `.craft/` inside the repository or worktree.
 */
import { containsRedaction, inspectStructured, opaqueAttachments } from '../craft-datasec/structured.ts';
import { collectEvidence, renderEvidence, resolveStrategy, positiveLimit } from './strategy.ts';
import { EXTENDED_RULES, MAX_SCAN_CHARS, Sanitizer } from '../craft-datasec/rules.ts';
import { resolveActiveRules } from '../craft-datasec/custom-rules.ts';
import { isSensitiveCommand } from './hook.mjs';
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { resolveProjectAnchor } from "../shared/project-anchor.mjs";
import { recordTrace, taskSignals } from 'craft-common-base/trace';

const DEFAULT_MAX_LINES = 80;
const DEFAULT_MAX_CHARS = 6000;
const DEFAULT_MAX_RAW_BYTES = 8 * 1024 * 1024;
const DEFAULT_MAX_RAW_FILES = 50;
const DEFAULT_MAX_RAW_AGE_MS = 7 * 24 * 60 * 60 * 1000;

const DEFAULT_SLIM_MAX_TOTAL_BYTES = 20 * 1024 * 1024;
const VALID_KINDS = new Set(["auto", "diff", "status", "grep", "list", "json", "ndjson", "log"]);
const FATAL_ERROR_RE = /失败|超时|权限不足|异常|错误|拒绝|崩溃|段错误|内存不足|レベル|エラー|失敗|오류|실패|退出码[：: =]*-?[1-9]\d*|[✖✗✕✘❌]|error|fail|exception|panic|assert|fatal|traceback|\b(?:ERR\b|ERR_[A-Z0-9_]+|FATAL|SEVERE|CRITICAL|CRIT|EMERG|PANIC|AssertionError|RuntimeError|NullPointerException|TypeError|ReferenceError|SyntaxError|TimeoutError|OutOfMemoryError|Segmentation fault|core dumped|FAILED|FAILURE|Error:|Exception)\b|\b(?:timeout|timed out|segmentation fault|out of memory|killed|permission denied|not ok|exit(?:ed)?(?:[ _-]+(?:with )?(?:code|status))?[=: ]+-?[1-9]\d*)\b/iu;
const STACK_FRAME_RE = /^\s*(?:at\s+|File "|Caused by:)/u;

function isPassTestLine(line) {
  const s = String(line).trimStart();
  // Node's spec reporter includes the test name even when a negative case passes.
  if (/^✔ .+ \(\d+(?:\.\d+)?ms\)$/u.test(s)) return true;
  // ✓ / √ (Vitest, Mocha, Jest verbose) and PASS (Jest) mark passes even when the test name mentions Error.
  if (/^(?:✓|√|PASS\s)\s*/u.test(s)) return true;
  return false;
}

export function isFailureLine(line) {
  return !isPassTestLine(line) && FATAL_ERROR_RE.test(line);
}

const WARN_RE = /\bwarn(?:ing)?\b|deprecated|⚠/iu;
const SLIM_LOG_FILE_RE = /^\d+-(?:[a-f0-9]{24}-)?[a-f0-9]{8}\.log$/u;
const SCOPED_SLIM_LOG_RE = /^\d+-([a-f0-9]{12})[a-f0-9]{12}-[a-f0-9]{8}\.log$/u;
const GREP_SHORT_LINE_MAX = 160;
const GREP_CONTEXT_WINDOW = 120;
const NDJSON_LONG_LINE_CHARS = 4096;
const INCOMPLETE_RECORD = '[REDACTED] [truncated or invalid JSON]';
const MAX_ERROR_FIELD_CHARS = 600;
const MAX_ERROR_DEPTH = 5;
const ERROR_VALUE_KEYS = new Set([
  "error", "message", "msg", "err", "exception", "stack", "trace", "reason",
  "detail", "cause", "code", "status", "statuscode", "status_code", "httpstatus", "http_status",
  "exitcode", "exit_code", "exitstatus", "exit_status", "stacktrace", "traceback", "type", "name",
  "level", "severity", "failed", "fatal", "iserror", "is_error", "success", "ok",
]);
const NESTED_ERROR_KEYS = new Set(["error", "err", "exception", "cause", "errors", "failures"]);

export function stripAnsi(text) {
  return String(text ?? "").replace(/\x1b\[[0-9;]*[A-Za-z]/gu, "");
}

function isNdjson(text) {
  const nonEmpty = String(text).split(/\r?\n/u).map((line) => line.trim()).filter(Boolean);
  if (nonEmpty.length === 0) return false;
  let invalid = 0;
  for (const line of nonEmpty) {
    if (/^[{[]/u.test(line)) {
      try {
        JSON.parse(line);
        continue;
      } catch { /* Count incomplete records below. */ }
    }
    if (++invalid * 5 > nonEmpty.length) return false;
  }
  return true;
}

export function detectKind(hint, text) {
  if (hint && hint !== "auto" && VALID_KINDS.has(hint)) return hint;
  const trimmed = text.trim();
  if (!trimmed) return "log";
  if (/^diff --git /mu.test(trimmed) || /^@@ -\d+/mu.test(trimmed)) return "diff";
  if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
    try {
      JSON.parse(trimmed);
      return "json";
    } catch {
      // not valid single-document JSON; NDJSON is checked below
    }
  }
  if (isNdjson(trimmed)) return "ndjson";
  const nonEmpty = trimmed.split(/\r?\n/u).filter(Boolean);
  const sample = nonEmpty.slice(0, 40);
  const grepHits = sample.filter((l) => /^[^\s:]+:\d+:/u.test(l)).length;
  if (grepHits > sample.length * 0.5) return "grep";
  const statusHits = sample.filter((l) => /^[ MADRCU?!]{2}\s+\S/u.test(l)).length;
  if (statusHits > sample.length * 0.5) return "status";
  const listHits = sample.filter((l) => /^[^\s]+\/[^\s]+$/u.test(l)).length;
  if (listHits > sample.length * 0.7) return "list";
  return "log";
}

function allocateEvenQuotas(counts, budget) {
  const quotas = new Array(counts.length).fill(0);
  if (budget <= 0 || counts.length === 0) return quotas;
  const remaining = new Set(counts.map((_, idx) => idx));
  let left = budget;
  while (remaining.size > 0 && left > 0) {
    const share = Math.floor(left / remaining.size);
    if (share === 0) {
      for (const idx of remaining) {
        if (left <= 0) break;
        if (quotas[idx] < counts[idx]) {
          quotas[idx] += 1;
          left -= 1;
        }
      }
      break;
    }
    let progressed = false;
    for (const idx of [...remaining]) {
      const need = counts[idx] - quotas[idx];
      if (need <= share) {
        quotas[idx] = counts[idx];
        left -= need;
        remaining.delete(idx);
        progressed = true;
      }
    }
    if (!progressed) {
      for (const idx of remaining) {
        quotas[idx] += share;
        left -= share;
      }
      for (const idx of remaining) {
        if (left <= 0) break;
        if (quotas[idx] < counts[idx]) {
          quotas[idx] += 1;
          left -= 1;
        }
      }
      break;
    }
  }
  return quotas;
}

function compressDiff(lines, maxLines) {
  const sections = [];
  const preamble = [];
  let current = null;
  for (const line of lines) {
    if (line.startsWith("diff --git ")) {
      const m = line.match(/b\/(.+)$/u);
      current = { file: m ? m[1] : line, add: 0, del: 0, lines: [line] };
      sections.push(current);
      continue;
    }
    if (current) {
      if (line.startsWith("+") && !line.startsWith("+++")) current.add += 1;
      else if (line.startsWith("-") && !line.startsWith("---")) current.del += 1;
      current.lines.push(line);
    } else {
      preamble.push(line);
    }
  }

  if (sections.length === 0) {
    if (preamble.length <= maxLines) return preamble.join("\n");
    const keep = Math.max(1, maxLines - 1);
    return [...preamble.slice(0, keep), `... (${preamble.length - keep} lines omitted)`].join("\n");
  }

  const out = [`--- diff summary (${sections.length} files) ---`];
  for (const sec of sections) {
    out.push(`  ${sec.file} (+${sec.add}/-${sec.del})`);
  }

  const remainingBudget = Math.max(0, maxLines - out.length);
  if (remainingBudget === 0) {
    const totalDiffLines = sections.reduce((acc, s) => acc + s.lines.length, 0);
    out.push(`... (${totalDiffLines} diff lines omitted across ${sections.length} files)`);
    return out.join("\n");
  }

  const quotas = allocateEvenQuotas(sections.map((s) => s.lines.length), remainingBudget);
  let skippedFiles = 0;
  let skippedLines = 0;
  for (let i = 0; i < sections.length; i += 1) {
    const sec = sections[i];
    const quota = quotas[i];
    if (quota <= 0) {
      skippedFiles += 1;
      skippedLines += sec.lines.length;
      continue;
    }
    if (sec.lines.length <= quota) {
      out.push(...sec.lines);
    } else if (quota >= 2) {
      const keep = quota - 1;
      out.push(...sec.lines.slice(0, keep));
      out.push(`  ... (${sec.lines.length - keep} lines omitted in ${sec.file})`);
    } else {
      out.push(`  ... (${sec.lines.length} lines omitted in ${sec.file})`);
    }
  }
  if (skippedFiles > 0) {
    out.push(`... (${skippedLines} diff lines omitted across ${skippedFiles} files)`);
  }
  return out.join("\n");
}

function groupByTopDir(paths) {
  const dirs = new Map();
  for (const p of paths) {
    const seg = p.includes("/") ? p.split("/")[0] : ".";
    dirs.set(seg, (dirs.get(seg) ?? 0) + 1);
  }
  return [...dirs.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
}

function compressStatus(lines, maxLines) {
  const nonEmpty = lines.filter(Boolean);
  const paths = nonEmpty.map((l) => l.slice(3).trim());
  const head = nonEmpty.slice(0, Math.max(10, maxLines - 12));
  const summary = groupByTopDir(paths).slice(0, 10).map(([d, n]) => `${d}/:${n}`).join(", ");
  return [...head, `... (${nonEmpty.length} total; dirs: ${summary})`].join("\n");
}

function inferGrepPattern(options = {}) {
  const env = options.env ?? process.env;
  const explicit = options.pattern ?? env.CRAFT_SLIM_GREP_PATTERN ?? process.env.CRAFT_SLIM_GREP_PATTERN;
  if (typeof explicit === "string" && explicit.length > 0) return explicit;
  const cmd = Array.isArray(options.command) ? options.command.map(String) : [];
  if (cmd.length === 0) return null;
  const tool = path.basename(cmd[0]).replace(/\.exe$/iu, "").toLowerCase();
  if (!["rg", "grep", "ag"].includes(tool)) return null;
  const valueFlags = new Set([
    "-e", "--regexp", "-f", "--file", "-g", "--glob", "-t", "--type", "-T", "--type-not",
    "-m", "--max-count", "-A", "--after-context", "-B", "--before-context", "-C", "--context",
    "-d", "--max-depth", "--include", "--exclude", "--exclude-dir", "--color",
  ]);
  for (let i = 1; i < cmd.length; i += 1) {
    const arg = cmd[i];
    if (arg === "--") return i + 1 < cmd.length ? cmd[i + 1] : null;
    if (arg.startsWith("--regexp=")) return arg.slice("--regexp=".length);
    if (arg.startsWith("-") && arg.length > 1) {
      if (arg === "-e" || arg === "--regexp") return i + 1 < cmd.length ? cmd[i + 1] : null;
      if (arg.startsWith("-e") && arg.length > 2) return arg.slice(2);
      if (valueFlags.has(arg)) { i += 1; continue; }
      continue;
    }
    return arg;
  }
  return null;
}

function formatGrepContent(content, pattern) {
  const text = content.trim();
  if (text.length <= GREP_SHORT_LINE_MAX) return text;
  if (pattern) {
    let idx = text.indexOf(pattern);
    if (idx < 0) idx = text.toLowerCase().indexOf(pattern.toLowerCase());
    if (idx >= 0) {
      const patternLen = Math.min(pattern.length, GREP_CONTEXT_WINDOW);
      const before = Math.floor((GREP_CONTEXT_WINDOW - patternLen) / 2);
      const start = Math.max(0, Math.min(text.length - GREP_CONTEXT_WINDOW, idx - before));
      const end = Math.min(text.length, start + GREP_CONTEXT_WINDOW);
      return `${start > 0 ? "..." : ""}${text.slice(start, end)}${end < text.length ? "..." : ""}`;
    }
  }
  return `${text.slice(0, 60)}...${text.slice(-60)}`;
}

function compressGrep(lines, maxLines, options = {}) {
  const pattern = inferGrepPattern(options);
  const byFile = new Map();
  const extra = [];
  for (const line of lines) {
    const m = line.match(/^([^\s:]+):(\d+):(.*)$/u);
    if (!m) {
      if (line.trim()) extra.push(line);
      continue;
    }
    const list = byFile.get(m[1]) ?? [];
    list.push(`${m[2]}:${formatGrepContent(m[3], pattern)}`);
    byFile.set(m[1], list);
  }
  const out = [];
  for (const [file, hits] of byFile.entries()) {
    if (out.length >= maxLines - 2) break;
    out.push(`${file} (${hits.length} hits)`);
    for (const h of hits.slice(0, 3)) {
      if (out.length >= maxLines - 2) break;
      out.push(`  ${h}`);
    }
    if (hits.length > 3) out.push(`  ... +${hits.length - 3} more`);
  }
  if (extra.length > 0 && out.length < maxLines - 1) out.push(extra[0]);
  out.push(`--- grep summary: ${lines.filter(Boolean).length} lines across ${byFile.size} files ---`);
  return out.join("\n");
}

function compressList(lines, maxLines) {
  const nonEmpty = lines.filter(Boolean);
  const head = nonEmpty.slice(0, Math.max(10, maxLines - 12));
  const summary = groupByTopDir(nonEmpty).slice(0, 10).map(([d, n]) => `${d}/:${n}`).join(", ");
  return [...head, `... (${nonEmpty.length} paths; dirs: ${summary})`].join("\n");
}

function truncateErrorString(value) {
  return value.length > MAX_ERROR_FIELD_CHARS ? `${value.slice(0, MAX_ERROR_FIELD_CHARS)}…` : value;
}

function hasErrorBearingKey(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value)
    && Object.keys(value).some((key) => ERROR_VALUE_KEYS.has(key.toLowerCase()) || NESTED_ERROR_KEYS.has(key.toLowerCase()));
}

function isErrorItem(item, depth = 0) {
  if (typeof item === "string") return isFailureLine(item);
  if (!item || typeof item !== "object" || depth > 24) return false;
  if (Array.isArray(item)) return item.some((entry) => isErrorItem(entry, depth + 1));
  for (const [key, value] of Object.entries(item)) {
    const lower = key.toLowerCase();
    if (["error", "errors", "err", "exception", "stack", "stacktrace", "traceback"].includes(lower)) {
      if (value !== null && value !== undefined && value !== "" && value !== false
          && !(Array.isArray(value) && value.length === 0)) return true;
    }
    if (["status", "statuscode", "httpstatus", "http_status", "status_code"].includes(lower)) {
      const numeric = Number(value);
      if ((Number.isFinite(numeric) && numeric >= 400 && numeric < 600)
          || /^(?:fail|error|fatal|exception)/iu.test(String(value))) return true;
    }
    if ((lower === "ok" || lower === "success") && value === false) return true;
    if (/^exit_?(?:code|status)$/u.test(lower) && /^-?[1-9]\d*$/u.test(String(value))) return true;
    if (["failed", "fatal", "iserror", "is_error"].includes(lower)) {
      if (value === true || (typeof value === "string" && value.length > 0 && value !== "false")
          || (typeof value === "number" && value !== 0)) return true;
    }
    if (lower === "level" || lower === "severity") {
      if (/^(?:error|err|fatal|critical|crit|emerg|panic|severe)$/iu.test(String(value))) return true;
    }
    if (lower === "code" && typeof value === "string" && /(?:err|fail|exception)/iu.test(value)) return true;
    if (isErrorItem(value, depth + 1)) return true;
  }
  return false;
}

/**
 * Summarize an error/failure record while preserving its diagnostic fields.
 * Error-bearing strings stay intact up to 600 chars; nested error objects recurse down to depth 5.
 */
export function summarizeErrorRecord(val, depth = 0, errorOnly = false) {
  if (val === null || val === undefined) return val;
  if (typeof val === "string") return truncateErrorString(val);
  if (typeof val !== "object") return val;
  // At the depth limit keep the checked subtree intact instead of losing its diagnostics.
  if (depth >= MAX_ERROR_DEPTH) return val;
  if (Array.isArray(val)) return val.map(item => summarizeErrorRecord(item, depth + 1, errorOnly));
  const keys = Object.keys(val);
  const priority = [];
  const other = [];
  for (const key of keys) {
    const lower = key.toLowerCase();
    if (ERROR_VALUE_KEYS.has(lower) || NESTED_ERROR_KEYS.has(lower) || isErrorItem(val[key])) priority.push(key);
    else other.push(key);
  }
  const keep = errorOnly && priority.length ? [] : other.slice(0, Math.max(0, 24 - priority.length));
  const out = Object.fromEntries([
    ...priority.map(key => [key, summarizeErrorRecord(val[key], depth + 1, errorOnly)]),
    ...keep.map(key => [key, summarizeJsonValue(val[key], 1)]),
  ]);
  if (other.length > keep.length) out.__omittedKeys = other.length - keep.length;
  return out;
}

function findArrayOutliers(arr, maxOutliers = 8) {
  if (!Array.isArray(arr) || arr.length <= 4) return [];
  const cap = Math.max(1, Number(maxOutliers) || 8);
  const outliers = [];
  const middle = arr.slice(2, -1);
  const seen = new Set();

  // The sample cap only applies to optional outliers. Errors must all fit, or we fall back.
  for (let i = 0; i < middle.length; i += 1) {
    const item = middle[i];
    if (isErrorItem(item)) {
      outliers.push({ index: i + 2, reason: "error_item", kind: "error", item });
      seen.add(i);
    }
  }

  // 2) Keep statistical numeric outliers (> 2 sigma) when array contains numbers
  const numeric = middle.map((v, idx) => ({ v, idx })).filter((x) => typeof x.v === "number" && Number.isFinite(x.v));
  if (numeric.length >= 6 && outliers.length < cap) {
    const mean = numeric.reduce((s, x) => s + x.v, 0) / numeric.length;
    const variance = numeric.reduce((s, x) => s + (x.v - mean) ** 2, 0) / numeric.length;
    const sigma = Math.sqrt(variance);
    if (sigma > 0) {
      for (const x of numeric) {
        if (Math.abs(x.v - mean) > 2 * sigma && outliers.length < cap) {
          outliers.push({ index: x.idx + 2, reason: "statistical_outlier", kind: "numeric", item: x.v });
        }
      }
    }
  }

  // 3) Keep schema-divergent object items (extra unexpected keys vs first element)
  if (outliers.length < cap && arr[0] && typeof arr[0] === "object" && !Array.isArray(arr[0])) {
    const baseKeys = new Set(Object.keys(arr[0]));
    for (let i = 0; i < middle.length && outliers.length < cap; i += 1) {
      if (seen.has(i)) continue;
      const item = middle[i];
      if (item && typeof item === "object" && !Array.isArray(item)) {
        const extraKeys = Object.keys(item).filter((k) => !baseKeys.has(k));
        if (extraKeys.length > 0) {
          outliers.push({ index: i + 2, reason: `extra_keys:${extraKeys.slice(0, 3).join(",")}`, kind: "schema", item });
        }
      }
    }
  }
  return outliers;
}

function formatOutlier(outlier, level = 0) {
  if (outlier.kind === "numeric") {
    return { index: outlier.index, reason: outlier.reason, value: outlier.item };
  }
  if (outlier.kind === "error" || isErrorItem(outlier.item) || hasErrorBearingKey(outlier.item)) {
    return {
      index: outlier.index,
      reason: outlier.reason,
      value: summarizeErrorRecord(outlier.item, 0, level >= 2),
    };
  }
  return { index: outlier.index, reason: outlier.reason, value: summarizeJsonValue(outlier.item, 2) };
}

function summarizeJsonValue(val, depth = 0, maxOutliers = 8) {
  if (val === null || typeof val !== "object") {
    if (typeof val === "string" && isFailureLine(val)) return truncateErrorString(val);
    if (typeof val === "string") return val.length > 120 ? `${val.slice(0, 117)}...` : val;
    return val;
  }
  // Never collapse an object that carries error-bearing keys to `{Object(N keys)}`.
  if (!Array.isArray(val) && (hasErrorBearingKey(val) || isErrorItem(val))) {
    return summarizeErrorRecord(val, depth);
  }
  if (depth >= 4) return Array.isArray(val) ? `[Array(${val.length})]` : `{Object(${Object.keys(val).length} keys)}`;
  if (Array.isArray(val)) {
    if (val.length <= 4) return val.map((item) => summarizeJsonValue(item, depth + 1, maxOutliers));
    const outliers = findArrayOutliers(val, maxOutliers);
    return {
      __arrayLength: val.length,
      first: val.slice(0, 2).map((item) => summarizeJsonValue(item, depth + 1, maxOutliers)),
      ...(outliers.length > 0 ? { outliers: outliers.map((outlier) => formatOutlier(outlier, 0)) } : {}),
      last: summarizeJsonValue(val[val.length - 1], depth + 1, maxOutliers),
    };
  }
  const keys = Object.keys(val);
  const out = {};
  for (const key of keys.slice(0, 20)) {
    out[key] = summarizeJsonValue(val[key], depth + 1, maxOutliers);
  }
  if (keys.length > 20) out.__omittedKeys = keys.length - 20;
  return out;
}

function stringifySummaryObject(summary) {
  const entries = Object.entries(summary);
  const lines = ["{"];
  entries.forEach(([key, value], index) => {
    const comma = index < entries.length - 1 ? "," : "";
    if (Array.isArray(value) && value.some((item) => item !== null && typeof item === "object")) {
      lines.push(`  ${JSON.stringify(key)}: [`);
      value.forEach((item, itemIndex) => {
        lines.push(`    ${JSON.stringify(item)}${itemIndex < value.length - 1 ? "," : ""}`);
      });
      lines.push(`  ]${comma}`);
    } else {
      lines.push(`  ${JSON.stringify(key)}: ${JSON.stringify(value)}${comma}`);
    }
  });
  lines.push("}");
  return lines.join("\n");
}

function stringifyTopLevelLines(summary) {
  if (!summary || typeof summary !== "object" || Array.isArray(summary)) return JSON.stringify(summary);
  const entries = Object.entries(summary);
  const lines = ["{"];
  entries.forEach(([key, value], index) => {
    lines.push(`  ${JSON.stringify(key)}: ${JSON.stringify(value)}${index < entries.length - 1 ? "," : ""}`);
  });
  lines.push("}");
  return lines.join("\n");
}

function fitsBudget(candidate, maxLines, maxChars) {
  return candidate.length <= maxChars && candidate.split("\n").length <= maxLines;
}

function compactSummaryValue(value, aggressive, depth = 0) {
  if (typeof value === "string") {
    const limit = aggressive ? 48 : 80;
    return value.length > limit ? `${value.slice(0, limit - 3)}...` : value;
  }
  if (value === null || typeof value !== "object") return value;
  if (hasErrorBearingKey(value)) return value;
  if (depth >= 3) return Array.isArray(value) ? `[Array(${value.length})]` : `{Object(${Object.keys(value).length} keys)}`;
  if (Array.isArray(value)) {
    const limit = aggressive ? 1 : 2;
    const head = value.slice(0, limit).map((item) => compactSummaryValue(item, aggressive, depth + 1));
    if (value.length > limit) head.push(`... (+${value.length - limit})`);
    return head;
  }
  const keys = Object.keys(value);
  const limit = aggressive ? 6 : 10;
  const out = {};
  for (const key of keys.slice(0, limit)) {
    if (key === "outliers" && Array.isArray(value[key])) {
      const errors = value[key].filter((entry) => entry && (entry.reason === "error_item" || hasErrorBearingKey(entry.value)));
      out[key] = errors.map((entry) => compactSummaryValue(entry, aggressive, depth + 1));
    } else {
      out[key] = compactSummaryValue(value[key], aggressive, depth + 1);
    }
  }
  if (keys.length > limit) out.__omittedKeys = keys.length - limit;
  return out;
}

function compressNdjson(text, options = {}) {
  const maxLines = Math.max(1, Number(options.maxLines) || DEFAULT_MAX_LINES);
  const maxChars = Math.max(200, Number(options.maxChars) || DEFAULT_MAX_CHARS);
  const rawLines = text.split(/\r?\n/u);
  const records = [];
  for (let i = 0; i < rawLines.length; i += 1) {
    const raw = rawLines[i];
    if (!raw.trim()) continue;
    let parsed;
    let parseOk = false;
    try {
      parsed = JSON.parse(raw);
      parseOk = parsed !== null && typeof parsed === "object";
    } catch {
      // truncated or non-JSON line
    }
    const http = parseOk ? extractHttpStatus(parsed) : { status: null, non2xx: false };
    records.push({
      lineNo: i + 1,
      raw,
      parsed,
      parseOk,
      isLong: raw.length > NDJSON_LONG_LINE_CHARS,
      non2xx: http.non2xx,
      error: parseOk ? isErrorItem(parsed) || http.non2xx : isFailureLine(raw),
    });
  }
  const total = records.length;
  const errorCount = records.filter((record) => record.error).length;
  const non2xxCount = records.filter((record) => record.non2xx).length;
  const unparsedCount = records.filter((record) => !record.parseOk).length;

  const emitted = new Set();
  const errorEntries = [];
  const firstEntries = [];
  const lastEntries = [];
  // Reserve lines and chars for the header and footer hint.
  const headerReserve = 140;
  const footerReserve = 160;
  let remainingLines = Math.max(0, maxLines - 2);
  let remainingChars = Math.max(0, maxChars - headerReserve - footerReserve - 2);
  let longOmitted = records.filter(record => record.isLong).length;
  const truncated = records.filter(record => record.raw === INCOMPLETE_RECORD).length;

  const emitRaw = (record, index, bucket) => {
    if (emitted.has(index) || remainingLines <= 0 || record.raw.length + 1 > remainingChars) return false;
    emitted.add(index);
    remainingLines -= 1;
    remainingChars -= record.raw.length + 1;
    bucket.push(record.raw);
    if (record.isLong) longOmitted -= 1;
    return true;
  };

  // 1) Error lines first: critical evidence wins the budget.
  for (let index = 0; index < records.length; index += 1) {
    const record = records[index];
    if (!record.error) continue;
    if (emitRaw(record, index, errorEntries)) continue;
    if (record.parseOk && remainingLines > 0) {
      const compactError = JSON.stringify(summarizeErrorRecord(record.parsed, 0, true));
      if (compactError.length + 1 <= remainingChars) {
        emitted.add(index);
        remainingLines -= 1;
        remainingChars -= compactError.length + 1;
        errorEntries.push(compactError);
        continue;
      }
    }
    return { text, handled: true, errors: errorCount };
  }

  // 2) First 2 + last 1 samples with leftover budget.
  const sampleIndexes = [];
  for (let i = 0; i < Math.min(2, total); i += 1) sampleIndexes.push(i);
  if (total > 2 && !sampleIndexes.includes(total - 1)) sampleIndexes.push(total - 1);
  for (const index of sampleIndexes) {
    if (emitted.has(index)) continue;
    const record = records[index];
    const bucket = total > 2 && index === total - 1 ? lastEntries : firstEntries;
    if (!record.isLong && emitRaw(record, index, bucket)) continue;
    if (record.parseOk && remainingLines > 0) {
      const compact = JSON.stringify(summarizeJsonValue(record.parsed, 0, 3));
      if (compact.length + 1 <= remainingChars) {
        emitted.add(index);
        remainingLines -= 1;
        remainingChars -= compact.length + 1;
        bucket.push(compact);
      }
    }
  }

  const omittedCount = total - emitted.size;
  const header = `[ndjson] records=${total} errors=${errorCount} non2xx=${non2xxCount} omitted=${omittedCount} unparsed=${unparsedCount} long_omitted=${longOmitted} truncated=${truncated}`;
  const out = [header, ...firstEntries, ...errorEntries, ...lastEntries];
  if (omittedCount || longOmitted) out.push(`... (${omittedCount} records omitted; ${longOmitted} long lines not shown in full; expand: --expand PATH --contains TEXT)`);
  return {
    text: out.join("\n"),
    handled: true,
    records: total,
    errors: errorCount,
    non2xx: non2xxCount,
    omitted: omittedCount,
    longOmitted,
  };
}

function extractHttpStatus(record, depth = 0) {
  if (!record || typeof record !== "object" || depth > 3) return { status: null, non2xx: false };
  if (Array.isArray(record)) {
    for (const item of record.slice(0, 8)) {
      const found = extractHttpStatus(item, depth + 1);
      if (found.non2xx || found.status !== null) return found;
    }
    return { status: null, non2xx: false };
  }
  let status = null;
  for (const key of ["status", "statusCode", "status_code", "httpStatus", "http_status"]) {
    if (Object.hasOwn(record, key)) {
      const numeric = Number(record[key]);
      if (Number.isInteger(numeric) && numeric >= 100 && numeric <= 599) {
        if (numeric < 200 || numeric >= 300) return { status: numeric, non2xx: true };
        if (status === null) status = numeric;
      }
    }
  }
  for (const value of Object.values(record)) {
    if (value && typeof value === "object") {
      const found = extractHttpStatus(value, depth + 1);
      if (found.non2xx) return found;
      if (status === null && found.status !== null) status = found.status;
    }
  }
  return { status, non2xx: false };
}

function compressJson(text, { maxLines, maxChars }) {
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    if (isNdjson(text)) return compressNdjson(text, { maxLines, maxChars });
    return { text: compressLog(text.split(/\r?\n/u), maxLines), handled: false };
  }

  const errors = isErrorItem(parsed);
  const result = candidate => ({ text: candidate, handled: true, errors });
  const outlierCap = Math.min(8, Math.max(1, maxLines - 8));

  if (Array.isArray(parsed) && parsed.length > 4) {
    const outliers = findArrayOutliers(parsed, outlierCap);
    const firstRaw = parsed.slice(0, 2);
    const lastRaw = parsed[parsed.length - 1];
    const summarizeEntry = (item, errorOnly = false) => {
      if (isErrorItem(item) || hasErrorBearingKey(item)) return summarizeErrorRecord(item, 0, errorOnly);
      return summarizeJsonValue(item, 1, outlierCap);
    };
    const buildSummary = (level) => {
      const errorOnly = level >= 2;
      const keptOutliers = level >= 1
        ? outliers.filter((outlier) => outlier.kind === "error" || isErrorItem(outlier.item) || hasErrorBearingKey(outlier.item))
        : outliers;
      const first = firstRaw.filter((item, index) => !errorOnly || index === 0 || isErrorItem(item))
        .map((item) => summarizeEntry(item, errorOnly));
      const outlierEntries = keptOutliers.map((outlier) => formatOutlier(outlier, level));
      const last = summarizeEntry(lastRaw, errorOnly);
      const keptCount = first.length + outlierEntries.length + 1;
      return {
        __arrayLength: parsed.length,
        ...(first.length > 0 ? { first } : {}),
        ...(outlierEntries.length > 0 ? { outliers: outlierEntries } : {}),
        last,
        __omitted: Math.max(0, parsed.length - keptCount),
      };
    };
    for (const level of [0, 1, 2]) {
      const summary = buildSummary(level);
      for (const candidate of [stringifySummaryObject(summary), JSON.stringify(summary)]) {
        if (fitsBudget(candidate, maxLines, maxChars)) return result(candidate);
      }
    }
    // Critical error records cannot fit even after compaction: return full cleaned JSON.
    if (errors) return result(text);
    const compact = JSON.stringify(compactSummaryValue(buildSummary(2), true));
    if (fitsBudget(compact, maxLines, maxChars)) return { text: compact, handled: true };
    const sliced = `${compact.slice(0, Math.max(0, maxChars - 80))}\n... [truncated to ${maxChars} chars; use --expand PATH --contains TEXT]`;
    return { text: sliced, handled: true };
  }

  const summary = summarizeJsonValue(parsed, 0, outlierCap);
  for (const candidate of [
    JSON.stringify(summary, null, 2),
    stringifyTopLevelLines(summary),
    JSON.stringify(summary),
  ]) {
    if (fitsBudget(candidate, maxLines, maxChars)) return result(candidate);
  }
  // Generic compaction samples arrays and can drop critical entries.
  if (errors) return result(text);
  for (const aggressive of [false, true]) {
    const compact = JSON.stringify(compactSummaryValue(summary, aggressive));
    if (fitsBudget(compact, maxLines, maxChars)) return { text: compact, handled: true };
  }
  const compact = JSON.stringify(compactSummaryValue(summary, true));
  const sliced = `${compact.slice(0, Math.max(0, maxChars - 80))}\n... [truncated to ${maxChars} chars; use --expand PATH --contains TEXT]`;
  return { text: sliced, handled: true };
}

function compressLog(lines, maxLines, extraLines = 0) {
  // Deduplicate consecutive identical lines first.
  const deduped = [];
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    let repeat = 1;
    while (i + 1 < lines.length && lines[i + 1] === line) {
      repeat += 1;
      i += 1;
    }
    deduped.push(repeat > 1 ? `${line} (x${repeat})` : line);
  }

  const keepIdx = new Set();
  const addIdx = (idx) => {
    if (idx >= 0 && idx < deduped.length && keepIdx.size < maxLines) {
      keepIdx.add(idx);
    }
  };

  // Tier 1: bounded head + tail so head/tail cannot crowd out fatal errors.
  const headCount = Math.min(6, Math.max(2, Math.floor(maxLines * 0.2)), deduped.length);
  const tailCount = Math.min(15, Math.max(3, Math.floor(maxLines * 0.35)), deduped.length);
  const tailStart = Math.max(0, deduped.length - tailCount);
  for (let i = 0; i < headCount; i += 1) addIdx(i);
  for (let i = tailStart; i < deduped.length; i += 1) addIdx(i);

  // Tier 2: fatal error lines FIRST, then their ±1 neighbor context.
  const fatalIndices = [];
  for (let i = 0; i < deduped.length; i += 1) {
    if (isFailureLine(deduped[i])) fatalIndices.push(i);
  }
  for (const idx of fatalIndices) addIdx(idx);
  for (const idx of fatalIndices) {
    addIdx(idx - 1);
    addIdx(idx + 1);
    for (let i = idx + 1; i < deduped.length && keepIdx.size < maxLines; i += 1) {
      if (!STACK_FRAME_RE.test(deduped[i])) break;
      addIdx(i);
    }
  }

  // Tier 3: warning / deprecation lines ONLY if remaining budget permits.
  if (keepIdx.size < maxLines) {
    for (let i = 0; i < deduped.length && keepIdx.size < maxLines; i += 1) {
      if (!keepIdx.has(i) && WARN_RE.test(deduped[i])) {
        addIdx(i);
      }
    }
  }

  // Sample the omitted middle only after critical context and warnings.
  for (let i = 1; i <= extraLines; i++) {
    addIdx(Math.floor(i * deduped.length / (extraLines + 1)));
  }
  const sorted = [...keepIdx].sort((a, b) => a - b);
  const out = [];
  let prev = -1;
  for (const idx of sorted) {
    if (prev >= 0 && idx > prev + 1) {
      out.push(`... (${idx - prev - 1} lines omitted) ...`);
    }
    out.push(deduped[idx]);
    prev = idx;
  }
  return out.join("\n");
}

export function checkSlimGitIgnore(root) {
  // Raw logs live under resolveProjectAnchor(root).worktreeTmpDir/slim (`~/.craft_data/...`),
  // never under `<root>/.craft/tmp/slim`, so repo .gitignore checks are obsolete.
  return null;
}

export function pruneSlimLogs(dir, options = {}) {
  const maxFiles = Math.max(1, Number(options.maxRawFiles || options.maxFiles || process.env.CRAFT_SLIM_MAX_FILES || DEFAULT_MAX_RAW_FILES));
  const maxAgeMs = Math.max(1, Number(options.maxRawAgeMs || DEFAULT_MAX_RAW_AGE_MS));
  const nowMs = Number.isFinite(options.nowMs) ? options.nowMs : Date.now();
  let removed = 0;
  try {
    const entries = fs.readdirSync(dir).filter((name) => SLIM_LOG_FILE_RE.test(name));
    const kept = [];
    for (const name of entries) {
      const full = path.join(dir, name);
      const st = fs.lstatSync(full);
      if (!st.isFile() || st.isSymbolicLink()) continue;
      if (nowMs - st.mtimeMs > maxAgeMs) {
        fs.rmSync(full, { force: true });
        removed += 1;
      } else {
        kept.push({ name, full, size: st.size, mtimeMs: st.mtimeMs });
      }
    }
    kept.sort((a, b) => b.mtimeMs - a.mtimeMs || b.name.localeCompare(a.name));
    const limit = Math.max(1024, Number(options.maxBytes ?? DEFAULT_SLIM_MAX_TOTAL_BYTES));
    let bytes = 0;
    for (const [index,old] of kept.entries()) {
      if (index < maxFiles && bytes + old.size <= limit) {
        bytes += old.size;
        continue;
      }
      fs.rmSync(old.full, { force: true });
      removed += 1;
    }
  } catch {
    return removed;
  }
  return removed;
}

function slimStorageDir(root, env) {
  return path.join(resolveProjectAnchor(root, { dataDir: env.CRAFT_DATA_DIR }).worktreeTmpDir, "slim");
}

function persistRawLog(dir, fileName, clean, options = {}) {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (process.platform !== "win32") {
    try { fs.chmodSync(dir, 0o700); } catch { /* ignore */ }
  }
  const maxRawBytes = Math.max(64, Number(options.maxRawBytes || DEFAULT_MAX_RAW_BYTES));
  let buf = Buffer.from(clean, "utf8");
  let rawTruncated = false;
  if (buf.byteLength > maxRawBytes) {
    rawTruncated = true;
    const note = Buffer.from(`\n... [craft-slim raw log capped at ${maxRawBytes} bytes]\n`, "utf8");
    const keep = Math.max(0, maxRawBytes - note.byteLength);
    buf = Buffer.concat([buf.subarray(0, keep), note.subarray(0, maxRawBytes - keep)]);
  }
  const file = path.join(dir, fileName);
  fs.writeFileSync(file, buf, { mode: 0o600, flag: 'wx' });
  if (process.platform !== "win32") {
    try { fs.chmodSync(file, 0o600); } catch { /* ignore */ }
  }
  pruneSlimLogs(dir, options);
  return {
    rawPath: file,
    rawTruncated,
  };
}

// Strip only unsafe records. Splitting on every newline would miss pretty-printed envelopes.
function safeRecords(input, scan) {
  if (!/[{[]|data:/iu.test(input)) return input;
  const lines = input.split('\n');
  const ndjson = lines.length > 1 && isNdjson(input);
  const output = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    // A lone brace in a source diff is not evidence of an object.
    let start = line.search(/\{\s*"|\[\s*\{|"\s*[[{]\\/u);
    if (start < 0 && /\{\s*$/u.test(line)) {
      let next = i + 1;
      while (next < lines.length && !lines[next].trim()) next++;
      if (/^\s*"(?:[^"\\]|\\.)*"\s*:/u.test(lines[next])) start = line.lastIndexOf('{');
    }
    if (start < 0) {
      output.push(opaqueAttachments({ content: line }) ? '[REDACTED]' : line);
      continue;
    }
    let record = line;
    if (/[[{,:]\s*$/u.test(line)) {
      let depth = 0;
      const begin = i;
      do {
        const chunk = lines[i].replace(/"(?:\\.|[^"\\])*"/gu, '');
        depth += chunk.split(/[[{]/u).length - chunk.split(/[\]}]/u).length;
        if (depth <= 0 || i + 1 >= lines.length) break;
        // An unfinished object expecting a property cannot consume the next independent record.
        if (ndjson && depth === 1 && line[start] === '{' && !/:\s*$/u.test(chunk) && /^\s*[[{]/u.test(lines[i + 1])) break;
        i++;
      } while (depth > 0);
      record = lines.slice(begin, i + 1).join('\n');
    }
    const prior = scan.count;
    try {
      inspectStructured(record.slice(start).replace(/,\s*$/u, ''), scan, true);
      output.push(scan.count === prior && !opaqueAttachments({ content: record }) ? record : '[REDACTED]');
    } catch (error) {
      output.push(error instanceof SyntaxError ? INCOMPLETE_RECORD : '[REDACTED]');
    }
  }
  return output.join('\n');
}

function readSlimLog(root, ref, { env, crossTask = false }) {
  const name = path.basename(ref);
  const dir = slimStorageDir(root, env);
  const expectedFile = path.join(dir, name);
  const validRef = ref === expectedFile || ref === `.craft/tmp/slim/${name}`;
  if (!SLIM_LOG_FILE_RE.test(name) || !validRef
      || !fs.existsSync(dir) || fs.lstatSync(dir).isSymbolicLink()
      || fs.realpathSync(dir) !== path.join(fs.realpathSync(path.dirname(dir)), path.basename(dir))) {
    throw new Error('Invalid log path: expected a private craft-slim raw log in the project anchor');
  }
  const file = expectedFile;
  const stat = fs.lstatSync(file);
  if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1 ||
      stat.size > DEFAULT_MAX_RAW_BYTES || Date.now() - stat.mtimeMs > DEFAULT_MAX_RAW_AGE_MS) {
    throw new Error('Unavailable log: symlinks, hardlinks, oversized or expired raw logs are rejected');
  }
  const actual = fs.realpathSync(file);
  if (path.resolve(actual) !== path.resolve(path.join(fs.realpathSync(dir), name))) {
    throw new Error('Invalid log path: symlink/hardlink redirection not allowed');
  }
  const taskId = env.SC_TASK_ID;
  const allowCrossTask = crossTask === true || env.CRAFT_SLIM_CROSS_TASK === "1";
  const scopeMatch = SCOPED_SLIM_LOG_RE.exec(name);
  if (scopeMatch && !allowCrossTask && (!taskId || scopeMatch[1] !== localTaskHash(root, taskId).slice(0, 12))) {
    throw new Error('Cross-task log expansion denied: pass --cross-task or CRAFT_SLIM_CROSS_TASK=1');
  }
  const value = fs.readFileSync(file, 'utf8');
  const scan = new Sanitizer(slimRules(root, env), () => '');
  scan.text(value);
  if (scan.count || containsRedaction(value) || safeRecords(value, scan) !== value) throw new Error('Unsafe log');
  return value;
}

function evidenceFor(text) {
  return collectEvidence(text, { isFailureLine, isErrorItem, non2xx: item => extractHttpStatus(item).non2xx });
}

function expandLog(args) {
  const raw = readSlimLog(args.root, args.expand, {
    env: args.env ?? process.env,
    crossTask: args.crossTask === true,
  });
  if (args.cluster || args.errors) {
    const evidence = evidenceFor(raw);
    if (args.cluster && args.cluster > evidence.groups.length) throw new Error('Unknown cluster');
    return evidence.records.filter(row => args.cluster ? row.cluster === args.cluster : row.cluster)
      .map(row => row.text).join('\n');
  }
  const lines = raw.split(/\r?\n/u);
  if (args.lines !== undefined) {
    const range = /^([1-9]\d*):([1-9]\d*)$/.exec(args.lines);
    if (!range || +range[1] > +range[2]) throw new Error('Expected START:END');
    return lines.slice(+range[1] - 1, +range[2]).join('\n');
  }
  return lines.filter(line => line.includes(args.contains ?? '')).join('\n');
}

function changedLines(root, previous, lines, maxLines, env) {
  const old = readSlimLog(root, '.craft/tmp/slim/' + previous, { env }).split(/\r?\n/u);
  let start = 0;
  while (start < lines.length && lines[start] === old[start]) start++;
  let end = lines.length;
  let oldEnd = old.length;
  while (end > start && oldEnd > start && lines[end - 1] === old[oldEnd - 1]) { end--; oldEnd--; }
  if (end - start + 5 > maxLines) return null;
  const before = new Set(old.filter(isFailureLine));
  const after = new Set(lines.filter(isFailureLine));
  const persistent = [...after].filter(line => before.has(line)).length;
  return ['[craft-slim] changed lines ' + (start + 1) + ' (removed ' + (oldEnd - start) + ', added ' + (end - start) + ')',
    `failure lines: added=${after.size - persistent} persistent=${persistent} absent=${before.size - persistent}`,
    ...lines.slice(Math.max(0, start - 2), end + 2)].join('\n');
}

// Pair facts only within a single record. Interleaved jobs may share the same stream.
function failureSummary(lines, redacted) {
  const failures = [];
  let complete = !redacted;
  for (const [index, line] of lines.entries()) {
    const exits = [...line.matchAll(/\bexit(?:ed)?(?:[ _-]+(?:with )?(?:code|status))?[ :=]+(-?\d+)(?=$|[,;\s])/giu)];
    if (!isFailureLine(line) && !exits.some((match) => Number(match[1]) !== 0)) continue;
    const modules = [...line.matchAll(/\bmodule[ :=]+([\w@./-]{1,128})(?=$|[,;\s])/giu)];
    const module = modules.length === 1 ? modules[0][1] : null;
    const code = exits.length === 1 ? Number(exits[0][1]) : null;
    const exitCode = Number.isSafeInteger(code) && code !== 0 ? code : null;
    if (!module || !exitCode) complete = false;
    failures.push({ line: index + 1, module, exitCode });
  }
  complete = complete && failures.length > 0;
  const text = [complete ? 'complete' : 'incomplete: check missing or ambiguous module / exit code',
    ...failures.map((row) => `L${row.line} module=${row.module ?? '?'} exit=${row.exitCode ?? '?'}`)].join('\n');
  return { text, failures, complete, rawPath: null };
}

function localTaskHash(root, taskId) {
  return createHash('sha256').update(JSON.stringify([path.resolve(root), taskId])).digest('hex').slice(0, 24);
}

// Use local, deduplicated expansion receipts only. One default line costs 75 characters.
function retentionBonus(root, taskId, options) {
  const env = options.env ?? process.env;
  if (!taskId || env.CRAFT_SLIM_FEEDBACK !== 'on' || options.maxLines !== undefined || options.maxChars !== undefined) return 0;
  const report = taskSignals(root, taskId, { env, traceDir: options.traceDir, recentExpansionsOnly: true });
  const { source, counts } = report.signals.compression;
  if (report.incomplete || source !== 'trace' || !(counts.expansions >= 2)) return 0;
  return Math.min(DEFAULT_MAX_LINES / 2, Math.floor(counts.expandedChars * DEFAULT_MAX_LINES / DEFAULT_MAX_CHARS));
}

export function compressOutput(rawText, options = {}) {
  const env = options.env ?? process.env;
  const strategy = resolveStrategy(options.strategy ?? options.policy ?? env.CRAFT_SLIM_STRATEGY ?? env.CRAFT_SLIM_POLICY);
  const result = compressChecked(rawText, { ...options, strategy, env });
  const expansion = result.rawPath ? (result.rawTruncated ? 'partial' : 'full') : 'unavailable';
  if (options.retry) {
    recordTrace({ plugin: 'craft-slim', cmd: 'retry', outcome: 'ok', repoRoot: options.root ?? process.cwd(),
      metrics: { retry: true, retry_chars: result.text.length } }, { env, traceDir: options.traceDir });
  }
  return { ...result, strategy, expansion, expandable: expansion !== 'unavailable', exitCode: options.exitCode };
}

function slimRules(root, env) {
  const required = new Set(EXTENDED_RULES.filter(rule => rule.enabled !== false).map(rule => rule.name));
  return [...EXTENDED_RULES, ...resolveActiveRules(root, env).filter(rule => rule.enabled !== false && !required.has(rule.name))];
}

function compressChecked(rawText, options) {
  const started = performance.now();
  const { strategy, env } = options;
  const hard = strategy === 'hard';
  const pressurePct = Number(options.contextUsagePct ?? env.CRAFT_SLIM_CONTEXT_PCT ?? 0);
  const pressureScale = Number.isFinite(pressurePct) && pressurePct >= 70 ? 0.55 : 1;
  const maxLines = Math.max(strategy === 'fidelity' ? 10 : 1, Math.round(positiveLimit(options.maxLines ?? DEFAULT_MAX_LINES) * pressureScale));
  const maxChars = Math.max(strategy === 'fidelity' ? 400 : 1, Math.round(positiveLimit(options.maxChars ?? DEFAULT_MAX_CHARS) * pressureScale));
  const root = path.resolve(options.root || process.cwd());
  let clean;
  let sensitive;
  try {
    const input = stripAnsi(typeof rawText === 'object' && rawText !== null ? JSON.stringify(rawText) : rawText);
    if (input.length > MAX_SCAN_CHARS) throw new Error('Oversized output');
    const scan = new Sanitizer(slimRules(root, env), () => '[REDACTED]');
    const inspected = safeRecords(input, scan);
    clean = scan.text(inspected);
    const command = options.command?.join(' ') ?? '';
    scan.text(command);
    sensitive = inspected !== input || scan.count > 0 || containsRedaction(clean) || containsRedaction(command) || isSensitiveCommand(command);
  } catch {
    const message = '[craft-slim] Output withheld: sensitivity scan failed';
    return { text: hard ? message.slice(0, maxChars) : message, compressed: false, rawPath: null, reason: 'scan-failed' };
  }
  if (options.failures && strategy === 'fidelity') return failureSummary(clean.split(/\r?\n/u), sensitive);
  const taskId = env.SC_TASK_ID;
  const taskMetric = taskId ? {
    task_hash: localTaskHash(root, taskId),
  } : {};
  const dir = slimStorageDir(root, env);
  const focus = env.CRAFT_SLIM_FOCUS;
  const saveRaw = options.saveRaw !== false && !options.failures && !sensitive
    && !fs.lstatSync(dir, { throwIfNoEntry: false })?.isSymbolicLink();
  const lines = clean.split(/\r?\n/u);
  const intent = (options.env ?? process.env).CRAFT_SLIM_INTENT;
  const hint = new Map([['review', 'diff'], ['diagnose', 'log'], ['search', 'grep']]).get(intent);
  const kind = detectKind(options.hint && options.hint !== 'auto' ? options.hint : hint, clean);
  const nowMs = Number.isFinite(options.nowMs) ? options.nowMs : Date.now();
  const scope = taskId ? taskMetric.task_hash.slice(0, 12) + createHash('sha256').update(JSON.stringify([kind, options.command])).digest('hex').slice(0, 12) + '-' : '';
  const hash = scope + createHash('sha256').update(taskId ? taskId + '\0' + clean : clean).digest('hex').slice(0, 8);
  let stamp = nowMs;
  const rawFileName = () => `${stamp}-${hash}.log`;
  while (saveRaw && fs.lstatSync(path.join(dir, rawFileName()), { throwIfNoEntry: false })) stamp++;
  if (strategy !== 'fidelity') {
    const evidence = evidenceFor(clean);
    const fits = !options.failures && fitsBudget(clean, maxLines, maxChars);
    let rawPath = null;
    let rawTruncated = false;
    let unavailableReason = sensitive ? 'sensitive' : fits ? 'not-needed' : 'disabled';
    if (saveRaw && !fits) {
      try {
        const saved = persistRawLog(dir, `${stamp}-${hash}.log`, clean, { ...options, nowMs });
        if (fs.existsSync(saved.rawPath)) ({ rawPath, rawTruncated } = saved);
        else unavailableReason = 'pruned';
      } catch { unavailableReason = 'write-failed'; }
    }
    const expansion = rawPath ? (rawTruncated ? 'partial' : 'full') : 'unavailable';
    const report = fits ? { text: clean, records: evidence.records.length, clusters: evidence.groups.length,
      errors: evidence.errors, omittedErrors: 0, omittedClusters: 0, omittedRecords: 0 }
      : renderEvidence(evidence, { strategy, maxLines, maxChars, rawPath, expansion, focus, exitCode: options.exitCode });
    const slimChars = report.text.length;
    const savedChars = Math.max(0, clean.length - slimChars);
    recordTrace({ plugin: 'craft-slim', cmd: 'slim', outcome: 'ok', repoRoot: root, durationMs: performance.now() - started,
      metrics: { ...taskMetric, kind, strategy, raw_chars: clean.length, slim_chars: slimChars, saved_chars: savedChars,
        omitted_errors: report.omittedErrors, omitted_records: report.omittedRecords, expansion } }, { env, traceDir: options.traceDir });
    return { ...report, kind, rawPath, rawTruncated, ...(rawPath ? {} : { unavailableReason }), compressed: savedChars > 0,
      rawLines: lines.length, slimLines: report.text.split('\n').length, rawChars: clean.length, slimChars, savedChars,
      savedPct: Math.round(savedChars * 100 / Math.max(1, clean.length)), tokensBeforeEst: Math.ceil(clean.length / 3.5),
      tokensAfterEst: Math.ceil(slimChars / 3.5), overBudget: !fitsBudget(report.text, maxLines, maxChars) };
  }
  const tool = options.command?.[0];
  const breaker = saveRaw && tool && path.join(dir,
    'disabled-' + createHash('sha256').update(JSON.stringify([tool, kind])).digest('hex').slice(0, 24));
  const marker = breaker && fs.lstatSync(breaker, { throwIfNoEntry: false });
  if (marker && Date.now() - marker.mtimeMs < 86400000) {
    return { text: clean, kind, compressed: false, rawPath: null, savedChars: 0, reason: 'quality-breaker' };
  }

  const extraLines = saveRaw && pressureScale === 1 && (lines.length > maxLines || clean.length > maxChars)
    ? retentionBonus(root, taskId, options) : 0;
  const expandedChars = maxChars + extraLines * DEFAULT_MAX_CHARS / DEFAULT_MAX_LINES;
  const policy = extraLines ? { retention_bonus_lines: extraLines } : {};
  if (lines.length <= maxLines + extraLines && clean.length <= expandedChars) {
    if (extraLines) {
      recordTrace({
        plugin: 'craft-slim',
        cmd: 'slim',
        outcome: 'ok',
        repoRoot: root,
        durationMs: performance.now() - started,
        metrics: { ...taskMetric, ...policy, raw_chars: clean.length, slim_chars: clean.length, saved_chars: 0 } },
      { env: options.env, traceDir: options.traceDir });
    }
    return {
      text: clean,
      compressed: false,
      kind,
      rawLines: lines.length,
      slimLines: lines.length,
      rawChars: clean.length,
      slimChars: clean.length,
      savedChars: 0,
      tokensBeforeEst: Math.ceil(clean.length / 3.5),
      tokensAfterEst: Math.ceil(clean.length / 3.5),
      savedPct: 0,
      rawPath: null,
    };
  }

  const jsonOptions = { maxLines, maxChars, pattern: options.pattern, env: options.env ?? process.env, command: options.command };
  const structural = kind === "json" || kind === "ndjson" ? compressJson(clean, jsonOptions) : null;
  // Structured compressors preserve JSON error fields and NDJSON error records themselves;
  // raw line-level failure matching would treat a minified JSON line as an atomic must-keep line.
  const critical = new Set(structural?.handled ? [] : lines.filter(line => isFailureLine(line) || STACK_FRAME_RE.test(line)));
  let body;
  if (structural) body = structural.text;
  else if (kind === "diff") body = compressDiff(lines, maxLines);
  else if (kind === "status") body = compressStatus(lines, maxLines);
  else if (kind === "grep") body = compressGrep(lines, maxLines, jsonOptions);
  else if (kind === "list") body = compressList(lines, maxLines);
  else body = compressLog(lines, maxLines);

  const gitignoreHint = checkSlimGitIgnore(root);
  const buildFooter = (slimLines, pct) => {
    const parts = [`[craft-slim] ${lines.length}L->${slimLines}L (-${pct}%, kind=${kind})`];
    if (saveRaw) parts.push(`raw: ${path.join(dir, rawFileName())}`);
    if (gitignoreHint) parts.push(gitignoreHint);
    return parts.join(" | ");
  };

  const retainedLines = (rows) => new Set(rows.map(line => line.trim().replace(/ \(x\d+\)$/u, '')));
  // Reserve space for the summary even when deduplication alone brings the body under the limit.
  // Each retained line, including the truncation notice, pays for its own newline.
  const budget = maxChars - buildFooter(lines.length + 1, 100).length;
  if (!structural?.handled && body.length + 1 > budget) {
    const bodyLines = body.split(/\r?\n/u);
    const notice = `... [truncated to ${maxChars} chars; expand --contains TEXT]`;
    let remaining = budget;
    // The final evidence check restores failures omitted by the line limit.
    if (critical.size) {
      const shown = retainedLines(bodyLines);
      for (const line of critical) if (!shown.has(line.trim())) remaining -= line.length + 1;
    }
    const kept = bodyLines.map((line) => {
      const required = isFailureLine(line) || STACK_FRAME_RE.test(line) || /^\[ndjson\]|"error_item"/u.test(line);
      if (required) remaining -= line.length + 1;
      return required;
    });
    if (remaining >= 0) {
      const showNotice = remaining > notice.length;
      if (showNotice) remaining -= notice.length + 1;
      const take = (i) => {
        if (kept[i]) return true;
        const cost = bodyLines[i].length + 1;
        if (cost > remaining) return false;
        remaining -= cost;
        kept[i] = true;
        return true;
      };
      let headEnd = 0;
      while (headEnd < bodyLines.length && take(headEnd)) headEnd++;
      for (let i = bodyLines.length - 1; i > headEnd; i--) take(i);
      const selected = bodyLines.filter((_, i) => kept[i]);
      if (showNotice) selected.push(notice);
      body = selected.join("\n");
    } else if (kind === "log" || kind === "json" || kind === "ndjson") {
      // Never truncate failure evidence to make room for a summary.
      body = clean;
    } else {
      body = compressLog(lines, maxLines, 0);
      if (body.length + 1 > budget) body = clean;
    }
  }

  // Deltas and identical-output notices would hide failures already selected by the JSON compressor.
  if (saveRaw && taskId && !structural?.errors) {
    if (fs.existsSync(dir) && fs.lstatSync(dir).isDirectory()) {
      const files = fs.readdirSync(dir).filter((f) => SLIM_LOG_FILE_RE.test(f));
      const latest = files.filter((f) => f.includes(`-${scope}`))
        .sort((a, b) => parseInt(b, 10) - parseInt(a, 10))[0];
      if (latest) stamp = Math.max(stamp, parseInt(latest, 10) + 1);
      if (latest && !latest.endsWith('-' + hash + '.log')) {
        try {
          const delta = changedLines(root, latest, lines, maxLines, env);
          if (delta && delta.length <= maxChars) body = delta;
        } catch { /* Ignore unavailable history and use the current output. */ }
      }
      // A task-salted content digest permits reuse across tools. Only compare deltas within a command.
      const previous = latest ?? files.find((f) => f.endsWith(`-${hash.slice(-8)}.log`) && f.split('-')[1].startsWith(scope.slice(0, 12)));
      if (previous && !focus && !critical.size && previous.endsWith(`-${hash.slice(-8)}.log`)) {
        const file = path.join(dir, previous);
        const stat = fs.lstatSync(file);
        if (stat.isFile() && stat.nlink === 1 && nowMs - stat.mtimeMs <= DEFAULT_MAX_RAW_AGE_MS &&
            stat.size === Buffer.byteLength(clean) && fs.readFileSync(file, 'utf8') === clean) {
          const rawPath = path.join(dir, previous);
          const notice = '[craft-slim] identical ' + lines.length + ' lines | raw: ' + rawPath;
          // Only a verified repeat warrants additional sampling of an oversized log.
          if (extraLines && kind === 'log') body = compressLog(lines, maxLines + extraLines, extraLines).slice(0, expandedChars);
          const text = extraLines && body.length + notice.length + 1 < clean.length ? body + '\n' + notice : notice;
          recordTrace({ plugin: 'craft-slim',
            cmd: 'compress',
            outcome: 'ok',
            repoRoot: root,
            durationMs: performance.now() - started,
            metrics: { ...taskMetric, ...policy, raw_chars: clean.length, slim_chars: text.length, saved_chars: clean.length - text.length, repeated: true } },
          { env: options.env, traceDir: options.traceDir });
          return { text,
            rawPath,
            compressed: true,
            kind,
            rawChars: clean.length,
            slimChars: text.length,
            savedChars: clean.length - text.length,
            repeated: true };
        }
      }
    }
  }
  let retained = retainedLines(body.split(/\r?\n/u));
  if (focus && !structural?.errors) {
    const hits = [];
    let remaining = maxChars;
    for (const line of lines) {
      const index = line.indexOf(focus);
      if (index < 0 || retained.has(line.trim())) continue;
      if (line.length >= remaining) {
        if (hits.length) continue;
        const start = Math.max(0, index - Math.max(0, Math.floor((remaining - focus.length) / 2)));
        hits.push(line.slice(start, start + remaining));
        break;
      }
      hits.push(line);
      remaining -= line.length + 1;
      if (hits.length === 5) break;
    }
    if (hits.length) {
      const combined = [...hits, body].join("\n");
      if (combined.length <= maxChars) body = combined;
      else {
        // Focus lines take priority; keep body only if it fits the remaining budget.
        const prefix = hits.join("\n");
        const reserve = maxChars - prefix.length - 1;
        const keptBody = body.split("\n").filter((line) => line.length <= reserve).join("\n");
        body = `${prefix}\n${keptBody}`.slice(0, maxChars);
      }
      retained = retainedLines(body.split(/\r?\n/u));
    }
  }
  const missing = [...critical].filter(line => !retained.has(line.trim()));
  if (missing.length && missing.length <= maxLines && body.length + missing.join('\n').length < maxChars) {
    body += '\n' + missing.join('\n');
  } else if (missing.length) {
    if (breaker) {
      try {
        fs.mkdirSync(path.dirname(breaker), { recursive: true, mode: 0o700 });
        if (marker?.isFile()) fs.unlinkSync(breaker);
        fs.writeFileSync(breaker, '', { flag: 'wx', mode: 0o600 });
      } catch { /* A read-only workspace still gets the complete checked result. */ }
    }
    return { text: clean,
      kind,
      compressed: false,
      rawPath: null,
      savedChars: 0,
      reason: 'missing-critical-evidence' };
  }
  const slimLines = body.split(/\r?\n/u).length;
  const estTotal = body.length + 1 + buildFooter(slimLines, 0).length;
  let savedPct = Math.max(0, Math.round((1 - estTotal / Math.max(1, clean.length)) * 100));
  let footer = buildFooter(slimLines, savedPct);
  let text = `${body}\n${footer}`;
  // Recompute once with actual footer length so net savings is exact.
  const netSavedChars = Math.max(0, clean.length - text.length);
  savedPct = Math.max(0, Math.round((netSavedChars / Math.max(1, clean.length)) * 100));
  footer = buildFooter(slimLines, savedPct);
  text = `${body}\n${footer}`;

  if (text.length >= clean.length) {
    return {
      text: clean,
      compressed: false,
      kind,
      rawLines: lines.length,
      slimLines: lines.length,
      rawChars: clean.length,
      slimChars: clean.length,
      savedChars: 0,
      savedPct: 0,
      rawPath: null,
      ...(gitignoreHint ? { gitignore_hint: gitignoreHint } : {}),
    };
  }

  let rawPath = null;
  let rawTruncated = false;
  if (saveRaw) {
    const saved = persistRawLog(dir, rawFileName(), clean, { ...options, nowMs });
    rawPath = saved.rawPath;
    rawTruncated = saved.rawTruncated;
  }

  const savedChars = Math.max(0, clean.length - text.length);
  savedPct = Math.max(0, Math.round((savedChars / Math.max(1, clean.length)) * 100));

  const tokensBeforeEst = Math.ceil(clean.length / 3.5);
  const tokensAfterEst = Math.ceil(text.length / 3.5);
  recordTrace({
    plugin: "craft-slim",
    cmd: "slim",
    outcome: "ok",
    durationMs: performance.now() - started,
    repoRoot: root,
    metrics: { ...taskMetric, kind, tokens_before_est: tokensBeforeEst, tokens_after_est: tokensAfterEst, raw_chars: clean.length, slim_chars: text.length, saved_chars: savedChars, saved_pct: savedPct },
  }, { env: options.env, traceDir: options.traceDir });

  return {
    text,
    compressed: true,
    kind,
    rawLines: lines.length,
    slimLines,
    rawChars: clean.length,
    slimChars: text.length,
    savedChars,
    tokensBeforeEst,
    tokensAfterEst,
    savedPct,
    rawPath,
    ...(rawTruncated ? { rawTruncated: true } : {}),
    ...(gitignoreHint ? { gitignore_hint: gitignoreHint } : {}),
  };
}

export function parseSlimArgs(argv) {
  const args = {
    hint: "auto",
    root: process.cwd(),
    saveRaw: true,
    json: false,
    help: false,
    command: [],
  };
  for (let i = 0; i < argv.length; i += 1) {
    const tok = argv[i];
    if (tok === "--") {
      args.command = argv.slice(i + 1);
      break;
    }
    if (tok === '--failures') args.failures = true;
    else if (tok === '--strategy' || tok === '--policy') args.strategy = resolveStrategy(argv[++i] ?? '');
    else if (tok === '--cluster') args.cluster = positiveLimit(Number(argv[++i]));
    else if (tok === '--context-pressure') args.contextUsagePct = 70;
    else if (tok === '--retry') args.retry = true;
    else if (tok === '--hint') args.hint = argv[++i] || '';
    else if (tok === "--max-lines") args.maxLines = Number(argv[++i]);
    else if (tok === "--max-chars") args.maxChars = Number(argv[++i]);
    else if (tok === "--root") args.root = argv[++i] || process.cwd();
    else if (tok === '--expand') args.expand = argv[++i];
    else if (tok === '--lines') args.lines = argv[++i];
    else if (tok === '--errors') args.errors = true;
    else if (tok === '--file' || tok === '--contains') args.contains = argv[++i];
    else if (tok === "--no-save") args.saveRaw = false;
    else if (tok === "--save") args.saveRaw = true;
    else if (tok === "--cross-task") args.crossTask = true;
    else if (tok === "--pattern") args.pattern = argv[++i];
    else if (tok === "--json") args.json = true;
    else if (tok === "--help" || tok === "-h") args.help = true;
    else throw new Error(`unknown option: ${tok}`);
  }
  if (!VALID_KINDS.has(args.hint)) throw new Error(`invalid --hint: ${args.hint}`);
  if (args.maxLines !== undefined) positiveLimit(args.maxLines);
  if (args.maxChars !== undefined) positiveLimit(args.maxChars);
  if (args.cluster && (!args.expand || args.lines || args.errors || args.contains !== undefined)) throw new Error('Use --cluster N with --expand PATH only');
  return args;
}

export function runWrappedCommand(cmdArgs, options = {}, execSyncFn = spawnSync) {
  const res = execSyncFn(cmdArgs[0], cmdArgs.slice(1), {
    cwd: path.resolve(options.root || process.cwd()),
    encoding: "utf8",
    maxBuffer: 32 * 1024 * 1024,
    windowsHide: true,
  });
  if (res.error || res.signal) {
    const message = '[craft-slim] command interrupted or output incomplete';
    /** @type {NodeJS.ErrnoException | undefined} */
    const error = res.error;
    const exitCode = error?.code === 'ETIMEDOUT' ? 124 : 1;
    const env = options.env ?? process.env;
    const strategy = resolveStrategy(options.strategy ?? options.policy ?? env.CRAFT_SLIM_STRATEGY ?? env.CRAFT_SLIM_POLICY);
    const text = strategy === 'hard' ? message.slice(0, options.maxChars) : message;
    return { exitCode, result: { text, exitCode, strategy, expansion: 'unavailable', expandable: false,
      compressed: false, rawPath: null, reason: 'incomplete' } };
  }
  const combined = `${res.stdout || ""}${res.stderr ? (res.stdout ? "\n" : "") + res.stderr : ""}`;
  const exitCode = typeof res.status === 'number' ? res.status : 1;
  const result = compressOutput(combined, { ...options, command: cmdArgs, exitCode });
  return { exitCode, result };
}

export async function main(argv = process.argv.slice(2), io = {}) {
  const stdout = io.stdout || process.stdout;
  const stderr = io.stderr || process.stderr;
  let args;
  try {
    args = parseSlimArgs(argv);
    args.env = io.env ?? process.env;
    args.strategy = resolveStrategy(args.strategy ?? args.env.CRAFT_SLIM_STRATEGY ?? args.env.CRAFT_SLIM_POLICY);
  } catch (err) {
    stderr.write(`craft-slim: ${err.message}\n`);
    return 2;
  }
  if (args.help) {
    stdout.write('Usage: craft-slim [--strategy fidelity|layered|hard] [--retry] [--failures] [--expand PATH [--lines START:END|--errors|--cluster N|--file NAME|--contains TEXT]] [--cross-task] [--hint auto|diff|status|grep|list|json|ndjson|log] [--max-lines N] [--max-chars N] [--pattern REGEX] [--root DIR] [--no-save|--save] [--json] [-- <command...>]\n');
    return 0;
  }
  if (Object.hasOwn(args, 'expand')) {
    try {
      const start = performance.now();
      const taskEnv = args.env;
      const text = expandLog(args);
      stdout.write((args.json ? JSON.stringify({ text, expandedChars: text.length, tokensEst: Math.ceil(text.length / 3.5) }) : text) + '\n');
      // An unscoped or foreign log still costs a read, but cannot train the current task.
      const task = taskEnv.SC_TASK_ID;
      const scopeMatch = SCOPED_SLIM_LOG_RE.exec(path.basename(args.expand));
      const scoped = task && scopeMatch && scopeMatch[1] === localTaskHash(args.root, task).slice(0, 12);
      recordTrace({ plugin: 'craft-slim',
        cmd: 'expand',
        outcome: 'ok',
        durationMs: performance.now() - start,
        repoRoot: args.root,
        metrics: { expanded_chars: text.length } }, { env: scoped ? taskEnv : { ...taskEnv, SC_TASK_ID: '' } });
      return 0;
    } catch (err) {
      stderr.write(`craft-slim: unavailable log or invalid range (${err instanceof Error ? err.message : String(err)})\n`);
      return 2;
    }
  }
  const writeResult = result => {
    if (args.json) stdout.write(JSON.stringify(result, null, 2) + '\n');
    else stdout.write(result.text + (args.strategy === 'hard' ? '' : '\n'));
  };
  if (args.command.length > 0) {
    const { exitCode, result } = runWrappedCommand(args.command, args, io.execSyncFn);
    writeResult(result);
    return exitCode;
  }
  const stdin = io.stdin || process.stdin;
  let raw = "";
  for await (const chunk of stdin) raw += chunk;
  const result = compressOutput(raw, args);
  writeResult(result);
  return 0;
}

const invokedDirectly =
  Boolean(process.argv[1])
  && fs.existsSync(process.argv[1])
  && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)
  && (path.basename(process.argv[1]) === "craft-slim.mjs" || path.basename(process.argv[1]) === "slim.mjs");
if (invokedDirectly) {
  process.exitCode = await main();
}
