#!/usr/bin/env node
/**
 * craft-slim — Zero-dependency live-zone tool output dehydrator (RTK-style).
 *
 * Only shrinks brand-new noisy stdout/stderr BEFORE it enters model context.
 * Never mutates historical turns, preserving 96%+ prompt cache hit rates.
 * Full raw output is saved losslessly under `.craft/tmp/slim/` when compressed.
 */
import { inspectStructured, opaqueAttachments } from '../craft-datasec/structured.ts';
import { EXTENDED_RULES, MAX_SCAN_CHARS, Sanitizer } from '../craft-datasec/rules.ts';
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
const VALID_KINDS = new Set(["auto", "diff", "status", "grep", "list", "json", "log"]);
const FATAL_ERROR_RE = /失败|超时|权限不足|异常|错误|拒绝|退出码[：: =]*[1-9]\d*|error|fail|exception|panic|assert|fatal|traceback|✖|✘|\bERR\b|\b(?:timeout|timed out|segmentation fault|out of memory|killed|permission denied|not ok|exit(?: code| status)?[=: ]+[1-9]\d*)\b/iu;

function isFailureLine(line) {
  // Node's spec reporter includes the test name even when a negative case passes.
  return !/^✔ .+ \(\d+(?:\.\d+)?ms\)$/u.test(line) && FATAL_ERROR_RE.test(line);
}

const WARN_RE = /\bwarn(?:ing)?\b|deprecated|⚠/iu;
const SLIM_LOG_FILE_RE = /^\d+-(?:[a-f0-9]{24}-)?[a-f0-9]{8}\.log$/u;

/** Prune `.craft/tmp/slim/*.log` so lossless raw logs never grow unbounded on disk. */
export function stripAnsi(text) {
  return String(text ?? "").replace(/\x1b\[[0-9;]*[A-Za-z]/gu, "");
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
      // not valid JSON
    }
  }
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

function compressGrep(lines, maxLines) {
  const byFile = new Map();
  const extra = [];
  for (const line of lines) {
    const m = line.match(/^([^\s:]+):(\d+):(.*)$/u);
    if (!m) {
      if (line.trim()) extra.push(line);
      continue;
    }
    const list = byFile.get(m[1]) ?? [];
    list.push(`${m[2]}:${m[3].trim().slice(0, 120)}`);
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

function findArrayOutliers(arr) {
  if (arr.length <= 4) return [];
  const outliers = [];
  const middle = arr.slice(2, -1);

  // 1) Keep error/failure-shaped objects hidden in the middle of large JSON arrays
  const errorIndices = new Set();
  for (let i = 0; i < middle.length && outliers.length < 3; i += 1) {
    const item = middle[i];
    if (item && typeof item === "object") {
      const flat = JSON.stringify(item);
      if (/"(?:error|err|exception|failed|fatal)"|"(?:status|statusCode|code)"\s*:\s*(?:[45]\d\d|"fail|"err)/iu.test(flat)) {
        outliers.push({ index: i + 2, reason: "error_item", value: summarizeJsonValue(item, 2) });
        errorIndices.add(i);
      }
    }
  }

  // 2) Keep statistical numeric outliers (> 2 sigma) when array contains numbers
  const numeric = middle.map((v, idx) => ({ v, idx })).filter((x) => typeof x.v === "number" && Number.isFinite(x.v));
  if (numeric.length >= 6 && outliers.length < 3) {
    const mean = numeric.reduce((s, x) => s + x.v, 0) / numeric.length;
    const variance = numeric.reduce((s, x) => s + (x.v - mean) ** 2, 0) / numeric.length;
    const sigma = Math.sqrt(variance);
    if (sigma > 0) {
      for (const x of numeric) {
        if (Math.abs(x.v - mean) > 2 * sigma && outliers.length < 3) {
          outliers.push({ index: x.idx + 2, reason: "statistical_outlier", value: x.v });
        }
      }
    }
  }

  // 3) Keep schema-divergent object items (extra unexpected keys vs first element)
  if (outliers.length < 3 && arr[0] && typeof arr[0] === "object" && !Array.isArray(arr[0])) {
    const baseKeys = new Set(Object.keys(arr[0]));
    for (let i = 0; i < middle.length && outliers.length < 3; i += 1) {
      if (errorIndices.has(i)) continue;
      const item = middle[i];
      if (item && typeof item === "object" && !Array.isArray(item)) {
        const extraKeys = Object.keys(item).filter((k) => !baseKeys.has(k));
        if (extraKeys.length > 0) {
          outliers.push({ index: i + 2, reason: `extra_keys:${extraKeys.slice(0, 3).join(",")}`, value: summarizeJsonValue(item, 2) });
        }
      }
    }
  }
  return outliers;
}

function summarizeJsonValue(val, depth = 0) {
  if (val === null || typeof val !== "object") {
    const s = String(val);
    return s.length > 120 ? `${s.slice(0, 117)}...` : val;
  }
  if (depth >= 2) return Array.isArray(val) ? `[Array(${val.length})]` : `{Object(${Object.keys(val).length} keys)}`;
  if (Array.isArray(val)) {
    if (val.length <= 4) return val.map((item) => summarizeJsonValue(item, depth + 1));
    const outliers = depth === 0 ? findArrayOutliers(val) : [];
    return {
      __arrayLength: val.length,
      first: val.slice(0, 2).map((item) => summarizeJsonValue(item, depth + 1)),
      ...(outliers.length > 0 ? { outliers } : {}),
      last: summarizeJsonValue(val[val.length - 1], depth + 1),
    };
  }
  const keys = Object.keys(val);
  const out = {};
  for (const key of keys.slice(0, 20)) {
    out[key] = summarizeJsonValue(val[key], depth + 1);
  }
  if (keys.length > 20) out.__omittedKeys = keys.length - 20;
  return out;
}

function compressJson(text, maxLines) {
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    return compressLog(text.split(/\r?\n/u), maxLines);
  }
  const slimLines = JSON.stringify(summarizeJsonValue(parsed), null, 2).split("\n");
  if (slimLines.length <= maxLines) return slimLines.join("\n");
  return [...slimLines.slice(0, maxLines - 1), `... (${slimLines.length - maxLines + 1} lines omitted)`].join("\n");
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
      if (!/^\s*(?:at\s+|File "|Caused by:)/u.test(deduped[i])) break;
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

export function checkSlimGitIgnore(root, execSyncFn = spawnSync) {
  try {
    const inside = execSyncFn("git", ["rev-parse", "--is-inside-work-tree"], {
      cwd: root,
      encoding: "utf8",
      timeout: 1000,
      windowsHide: true,
    });
    if (inside.status !== 0 || String(inside.stdout || "").trim() !== "true") {
      return null;
    }
    const ignored = execSyncFn("git", ["check-ignore", "-q", ".craft/tmp/slim"], {
      cwd: root,
      encoding: "utf8",
      timeout: 1000,
      windowsHide: true,
    });
    if (ignored.status === 1) {
      return "hint: .craft/tmp/slim is not gitignored (add .craft/tmp/ to .gitignore)";
    }
    return null;
  } catch {
    return null;
  }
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

function slimStorageDir(root) {
  return path.join(resolveProjectAnchor(root).worktreeTmpDir, "slim");
}

function persistRawLog(root, fileName, clean, options = {}) {
  const dir = slimStorageDir(root);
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
        if (depth > 0 && i + 1 < lines.length) i++;
        else break;
      } while (depth > 0);
      record = lines.slice(begin, i + 1).join('\n');
    }
    const prior = scan.count;
    try {
      inspectStructured(record.slice(start).replace(/,\s*$/u, ''), scan, true);
      output.push(scan.count === prior && !opaqueAttachments({ content: record }) ? record : '[REDACTED]');
    } catch {
      output.push('[REDACTED]');
    }
  }
  return output.join('\n');
}

function readSlimLog(root, ref) {
  const name = path.basename(ref);
  const dir = slimStorageDir(root);
  const expectedFile = path.join(dir, name);
  const validRef = ref === expectedFile || ref === `.craft/tmp/slim/${name}`;
  if (!SLIM_LOG_FILE_RE.test(name) || !validRef
      || !fs.existsSync(dir) || fs.lstatSync(dir).isSymbolicLink()
      || fs.realpathSync(dir) !== path.join(fs.realpathSync(path.dirname(dir)), path.basename(dir))) throw new Error('Invalid log path');
  const file = expectedFile;
  const stat = fs.lstatSync(file);
  if (!stat.isFile() || stat.nlink !== 1 || stat.size > DEFAULT_MAX_RAW_BYTES ||
      Date.now() - stat.mtimeMs > DEFAULT_MAX_RAW_AGE_MS) throw new Error('Unavailable log');
  const value = fs.readFileSync(file, 'utf8');
  const scan = new Sanitizer(EXTENDED_RULES, () => '');
  scan.text(value);
  if (scan.count || value.includes('[CRAFT_') || safeRecords(value, scan) !== value) throw new Error('Unsafe log');
  return value;
}

function expandLog(args) {
  const lines = readSlimLog(args.root, args.expand).split(/\r?\n/u);
  if (args.lines !== undefined) {
    const range = /^([1-9]\d*):([1-9]\d*)$/.exec(args.lines);
    if (!range || +range[1] > +range[2]) throw new Error('Expected START:END');
    return lines.slice(+range[1] - 1, +range[2]).join('\n');
  }
  if (args.errors) return lines.filter(isFailureLine).join('\n');
  return lines.filter(line => line.includes(args.contains ?? '')).join('\n');
}

function changedLines(root, previous, lines, maxLines) {
  const old = readSlimLog(root, '.craft/tmp/slim/' + previous).split(/\r?\n/u);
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
  const started = performance.now();
  const scan = new Sanitizer(EXTENDED_RULES, () => '[REDACTED]');
  const input = stripAnsi(rawText);
  let clean;
  let inspected;
  try {
    if (input.length > MAX_SCAN_CHARS) throw new Error('Oversized output');
    inspected = safeRecords(input, scan);
    clean = scan.text(inspected);
  } catch {
    return { text: '[craft-slim] Output withheld: sensitivity scan failed', compressed: false, rawPath: null };
  }
  if (options.failures) return failureSummary(clean.split(/\r?\n/u), scan.count > 0);
  // Adaptive compression under high context-window pressure (inspired by `headroom`)
  const pressurePct = Number(options.contextUsagePct ?? process.env.CRAFT_SLIM_CONTEXT_PCT ?? 0);
  const pressureScale = Number.isFinite(pressurePct) && pressurePct >= 70 ? 0.55 : 1;
  const baseMaxLines = Math.max(10, Number(options.maxLines || DEFAULT_MAX_LINES));
  const baseMaxChars = Math.max(400, Number(options.maxChars || DEFAULT_MAX_CHARS));
  let maxLines = Math.max(10, Math.round(baseMaxLines * pressureScale));
  let maxChars = Math.max(400, Math.round(baseMaxChars * pressureScale));
  const root = path.resolve(options.root || process.cwd());
  const taskId = (options.env ?? process.env).SC_TASK_ID;
  const taskMetric = taskId ? {
    task_hash: localTaskHash(root, taskId),
  } : {};
  const dir = slimStorageDir(root);
  const saveRaw = options.saveRaw !== false && inspected === input && scan.count === 0 && !clean.includes('[CRAFT_')
    && !fs.lstatSync(dir, { throwIfNoEntry: false })?.isSymbolicLink();
  const lines = clean.split(/\r?\n/u);
  const intent = (options.env ?? process.env).CRAFT_SLIM_INTENT;
  const hint = new Map([['review', 'diff'], ['diagnose', 'log'], ['search', 'grep']]).get(intent);
  const kind = detectKind(options.hint && options.hint !== 'auto' ? options.hint : hint, clean);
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

  const critical = new Set(lines.filter(isFailureLine));
  let body;
  if (kind === "diff") body = compressDiff(lines, maxLines);
  else if (kind === "status") body = compressStatus(lines, maxLines);
  else if (kind === "grep") body = compressGrep(lines, maxLines);
  else if (kind === "list") body = compressList(lines, maxLines);
  else if (kind === "json") body = compressJson(clean, maxLines);
  else body = compressLog(lines, maxLines);

  if (body.length > maxChars) {
    body = `${body.slice(0, maxChars - 40)}\n... [truncated to ${maxChars} chars]`;
  }

  const nowMs = Number.isFinite(options.nowMs) ? options.nowMs : Date.now();
  const focus = (options.env ?? process.env).CRAFT_SLIM_FOCUS;
  const scope = taskId ? taskMetric.task_hash.slice(0, 12) + createHash('sha256').update(JSON.stringify([kind, options.command])).digest('hex').slice(0, 12) + '-' : '';
  const hash = scope + createHash('sha256').update(taskId ? taskId + '\0' + clean : clean).digest('hex').slice(0, 8);
  let stamp = nowMs;
  while (saveRaw && fs.lstatSync(path.join(dir, `${stamp}-${hash}.log`), { throwIfNoEntry: false })) stamp++;
  if (saveRaw && taskId) {

    if (fs.existsSync(dir) && fs.lstatSync(dir).isDirectory()) {
      const files = fs.readdirSync(dir).filter((f) => SLIM_LOG_FILE_RE.test(f));
      const latest = files.filter((f) => f.includes(`-${scope}`))
        .sort((a, b) => parseInt(b, 10) - parseInt(a, 10))[0];
      if (latest) stamp = Math.max(stamp, parseInt(latest, 10) + 1);
      if (latest && !latest.endsWith('-' + hash + '.log')) {
        try {
          const delta = changedLines(root, latest, lines, maxLines);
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
  if (focus) {
    const hits = [];
    let remaining = maxChars;
    for (const line of lines) {
      const index = line.indexOf(focus);
      if (index < 0) continue;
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
    if (hits.length) body = [...hits, body].join('\n').slice(0, maxChars);
  }
  const retained = new Set(body.split(/\r?\n/u).map(line => line.trim().replace(/ \(x\d+\)$/, '')));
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
  const fileName = `${stamp}-${hash}.log`;
  const candidateRawPath = saveRaw ? path.join(dir, fileName) : null;
  const gitignoreHint = saveRaw && dir.startsWith(root + path.sep) ? checkSlimGitIgnore(root, options.gitCheckFn) : null;

  const slimLines = body.split(/\r?\n/u).length;
  const buildFooter = (pct) => {
    const parts = [`[craft-slim] ${lines.length}L->${slimLines}L (-${pct}%, kind=${kind})`];
    if (candidateRawPath) parts.push(`raw: ${candidateRawPath}`);
    if (gitignoreHint) parts.push(gitignoreHint);
    return parts.join(" | ");
  };

  let estTotal = body.length + 1 + buildFooter(0).length;
  let savedPct = Math.max(0, Math.round((1 - estTotal / Math.max(1, clean.length)) * 100));
  let footer = buildFooter(savedPct);
  let text = `${body}\n${footer}`;
  // Recompute once with actual footer length so net savings is exact.
  const netSavedChars = Math.max(0, clean.length - text.length);
  savedPct = Math.max(0, Math.round((netSavedChars / Math.max(1, clean.length)) * 100));
  footer = buildFooter(savedPct);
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
    const saved = persistRawLog(root, fileName, clean, { ...options, nowMs });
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
    else if (tok === '--hint') args.hint = argv[++i] || '';
    else if (tok === "--max-lines") args.maxLines = Number(argv[++i]);
    else if (tok === "--max-chars") args.maxChars = Number(argv[++i]);
    else if (tok === "--root") args.root = argv[++i] || process.cwd();
    else if (tok === '--expand') args.expand = argv[++i];
    else if (tok === '--lines') args.lines = argv[++i];
    else if (tok === '--errors') args.errors = true;
    else if (tok === '--file' || tok === '--contains') args.contains = argv[++i];
    else if (tok === "--no-save") args.saveRaw = false;
    else if (tok === "--json") args.json = true;
    else if (tok === "--help" || tok === "-h") args.help = true;
    else throw new Error(`unknown option: ${tok}`);
  }
  if (!VALID_KINDS.has(args.hint)) throw new Error(`invalid --hint: ${args.hint}`);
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
    const text = '[craft-slim] command interrupted or output incomplete';
    return { exitCode: res.error?.code === 'ETIMEDOUT' ? 124 : 1,
      result: { text, compressed: false, rawPath: null, reason: 'incomplete' } };
  }
  const combined = `${res.stdout || ""}${res.stderr ? (res.stdout ? "\n" : "") + res.stderr : ""}`;
  const result = compressOutput(combined, options);
  return { exitCode: typeof res.status === "number" ? res.status : 1, result };
}

export async function main(argv = process.argv.slice(2), io = {}) {
  const stdout = io.stdout || process.stdout;
  const stderr = io.stderr || process.stderr;
  let args;
  try {
    args = parseSlimArgs(argv);
  } catch (err) {
    stderr.write(`craft-slim: ${err.message}\n`);
    return 2;
  }
  if (args.help) {
    stdout.write('Usage: craft-slim [--failures] [--expand PATH [--lines START:END|--errors|--file NAME|--contains TEXT]] [--hint auto|diff|status|grep|list|json|log] [--max-lines N] [--max-chars N] [--root DIR] [--no-save] [--json] [-- <command...>]\n');
    return 0;
  }
  if (Object.hasOwn(args, 'expand')) {
    try {
      const start = performance.now();
      const text = expandLog(args);
      stdout.write(text + '\n');
      // An unscoped or foreign log still costs a read, but cannot train the current task.
      const task = process.env.SC_TASK_ID;
      const scoped = task && path.basename(args.expand).split('-')[1].startsWith(localTaskHash(args.root, task).slice(0, 12));
      recordTrace({ plugin: 'craft-slim',
        cmd: 'expand',
        outcome: 'ok',
        durationMs: performance.now() - start,
        repoRoot: args.root,
        metrics: { expanded_chars: text.length } }, { env: scoped ? process.env : { ...process.env, SC_TASK_ID: '' } });
      return 0;
    } catch {
      stderr.write('craft-slim: unavailable log or invalid range\n');
      return 2;
    }
  }
  if (args.command.length > 0) {
    const { exitCode, result } = runWrappedCommand(args.command, args, io.execSyncFn);
    stdout.write(`${args.json ? JSON.stringify(result, null, 2) : result.text}\n`);
    return exitCode;
  }
  const stdin = io.stdin || process.stdin;
  let raw = "";
  for await (const chunk of stdin) raw += chunk;
  const result = compressOutput(raw, args);
  stdout.write(`${args.json ? JSON.stringify(result, null, 2) : result.text}\n`);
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
