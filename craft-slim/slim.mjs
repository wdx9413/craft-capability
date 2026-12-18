#!/usr/bin/env node
/**
 * craft-slim — Zero-dependency live-zone tool output dehydrator (RTK-style).
 *
 * Only shrinks brand-new noisy stdout/stderr BEFORE it enters model context.
 * Never mutates historical turns, preserving 96%+ prompt cache hit rates.
 * Full raw output is saved losslessly under `.craft/tmp/slim/` when compressed.
 */
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { recordTrace } from "craft-common-base/trace";

const DEFAULT_MAX_LINES = 80;
const DEFAULT_MAX_CHARS = 6000;
const DEFAULT_SLIM_MAX_FILES = 20;
const DEFAULT_SLIM_MAX_TOTAL_BYTES = 20 * 1024 * 1024;
const VALID_KINDS = new Set(["auto", "diff", "status", "grep", "list", "json", "log"]);
const ERROR_LINE_RE = /error|fail|exception|panic|assert|fatal|traceback|warn|✖|✘|\bERR\b/iu;

/** Prune `.craft/tmp/slim/*.log` so lossless raw logs never grow unbounded on disk. */
export function pruneSlimLogs(dir, options = {}) {
  const maxFiles = Math.max(1, Number(options.maxFiles ?? process.env.CRAFT_SLIM_MAX_FILES ?? DEFAULT_SLIM_MAX_FILES));
  const maxBytes = Math.max(1024, Number(options.maxBytes ?? DEFAULT_SLIM_MAX_TOTAL_BYTES));
  let entries;
  try {
    entries = fs.readdirSync(dir)
      .filter((name) => name.endsWith(".log"))
      .map((name) => {
        const full = path.join(dir, name);
        const st = fs.statSync(full);
        return { name, full, mtimeMs: st.mtimeMs, size: st.size };
      })
      .sort((a, b) => b.mtimeMs - a.mtimeMs || b.name.localeCompare(a.name));
  } catch {
    return 0;
  }
  let removed = 0;
  let keptBytes = 0;
  for (let i = 0; i < entries.length; i += 1) {
    const item = entries[i];
    if (i >= maxFiles || (i > 0 && keptBytes + item.size > maxBytes)) {
      try {
        fs.rmSync(item.full, { force: true });
        removed += 1;
      } catch {
        // ignore concurrent unlink
      }
    } else {
      keptBytes += item.size;
    }
  }
  return removed;
}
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

function compressDiff(lines, maxLines) {
  const fileStats = new Map();
  let currentFile = "(unknown)";
  const kept = [];
  for (const line of lines) {
    if (line.startsWith("diff --git ")) {
      const m = line.match(/b\/(.+)$/u);
      currentFile = m ? m[1] : line;
      fileStats.set(currentFile, { add: 0, del: 0 });
      if (kept.length < maxLines) kept.push(line);
      continue;
    }
    if (line.startsWith("+") && !line.startsWith("+++")) {
      const st = fileStats.get(currentFile);
      if (st) st.add += 1;
    } else if (line.startsWith("-") && !line.startsWith("---")) {
      const st = fileStats.get(currentFile);
      if (st) st.del += 1;
    }
    if (kept.length < maxLines) {
      kept.push(line);
    }
  }
  if (fileStats.size > 0) {
    kept.push("--- diff summary ---");
    for (const [file, st] of [...fileStats.entries()].slice(0, 30)) {
      kept.push(`  ${file} (+${st.add}/-${st.del})`);
    }
  }
  return kept.join("\n");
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
  const parsed = JSON.parse(text);
  const slimLines = JSON.stringify(summarizeJsonValue(parsed), null, 2).split("\n");
  if (slimLines.length <= maxLines) return slimLines.join("\n");
  return [...slimLines.slice(0, maxLines - 1), `... (${slimLines.length - maxLines + 1} lines omitted)`].join("\n");
}

function compressLog(lines, maxLines) {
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
  const headCount = Math.min(6, deduped.length);
  const tailStart = Math.max(0, deduped.length - 15);
  for (let i = 0; i < headCount; i += 1) keepIdx.add(i);
  for (let i = tailStart; i < deduped.length; i += 1) keepIdx.add(i);
  const STACK_FRAME_RE = /^\s+(?:at\s+|File\s+"|Caused by:|goroutine\s+|\.{3}\s+\d+\s+more)/u;
  for (let i = 0; i < deduped.length; i += 1) {
    if (ERROR_LINE_RE.test(deduped[i])) {
      if (i > 0) keepIdx.add(i - 1);
      keepIdx.add(i);
      if (i + 1 < deduped.length) keepIdx.add(i + 1);
      // Preserve contiguous stack trace frames following an error line (up to 10 frames)
      for (let j = i + 1; j < Math.min(deduped.length, i + 12); j += 1) {
        if (STACK_FRAME_RE.test(deduped[j])) keepIdx.add(j);
        else break;
      }
    }
  }
  const sorted = [...keepIdx].sort((a, b) => a - b).slice(0, maxLines);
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

export function compressOutput(rawText, options = {}) {
  const started = performance.now();
  const clean = stripAnsi(rawText);
  // Adaptive compression under high context-window pressure (inspired by `headroom`)
  const pressurePct = Number(options.contextUsagePct ?? process.env.CRAFT_SLIM_CONTEXT_PCT ?? 0);
  const pressureScale = Number.isFinite(pressurePct) && pressurePct >= 70 ? 0.55 : 1;
  const baseMaxLines = Math.max(10, Number(options.maxLines || DEFAULT_MAX_LINES));
  const baseMaxChars = Math.max(400, Number(options.maxChars || DEFAULT_MAX_CHARS));
  const maxLines = Math.max(10, Math.round(baseMaxLines * pressureScale));
  const maxChars = Math.max(400, Math.round(baseMaxChars * pressureScale));
  const root = path.resolve(options.root || process.cwd());
  const saveRaw = options.saveRaw !== false;
  const lines = clean.split(/\r?\n/u);
  const kind = detectKind(options.hint || "auto", clean);

  if (lines.length <= maxLines && clean.length <= maxChars) {
    return {
      text: clean,
      compressed: false,
      kind,
      rawLines: lines.length,
      slimLines: lines.length,
      rawChars: clean.length,
      slimChars: clean.length,
      tokensBeforeEst: Math.ceil(clean.length / 3.5),
      tokensAfterEst: Math.ceil(clean.length / 3.5),
      savedPct: 0,
      rawPath: null,
    };
  }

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

  let rawPath = null;
  if (saveRaw) {
    const dir = path.join(root, ".craft", "tmp", "slim");
    fs.mkdirSync(dir, { recursive: true });
    const hash = createHash("sha256").update(clean).digest("hex").slice(0, 8);
    const file = path.join(dir, `${Date.now()}-${hash}.log`);
    fs.writeFileSync(file, clean, "utf8");
    pruneSlimLogs(dir, { maxFiles: options.maxRawFiles, maxBytes: options.maxRawBytes });
    rawPath = path.relative(root, file).split(path.sep).join("/");
  }

  const slimLines = body.split(/\r?\n/u).length;
  const savedPct = Math.max(0, Math.round((1 - body.length / Math.max(1, clean.length)) * 100));
  const tokensBeforeEst = Math.ceil(clean.length / 3.5);
  const tokensAfterEst = Math.ceil(body.length / 3.5);
  const footer = `[craft-slim] ${lines.length}L->${slimLines}L (~${tokensBeforeEst}->${tokensAfterEst} tok, -${savedPct}%, kind=${kind})${rawPath ? ` | raw: ${rawPath}` : ""}`;
  const text = `${body}\n${footer}`;

  recordTrace({
    plugin: "craft-slim",
    cmd: "slim",
    outcome: "ok",
    durationMs: performance.now() - started,
    repoRoot: root,
    metrics: { kind, raw_chars: clean.length, slim_chars: text.length, tokens_before_est: tokensBeforeEst, tokens_after_est: tokensAfterEst, saved_pct: savedPct },
  }, { env: options.env });

  return {
    text,
    compressed: true,
    kind,
    rawLines: lines.length,
    slimLines,
    rawChars: clean.length,
    slimChars: text.length,
    tokensBeforeEst,
    tokensAfterEst,
    savedPct,
    rawPath,
  };
}

export function parseSlimArgs(argv) {
  const args = {
    hint: "auto",
    maxLines: DEFAULT_MAX_LINES,
    maxChars: DEFAULT_MAX_CHARS,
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
    if (tok === "--hint") args.hint = argv[++i] || "";
    else if (tok === "--max-lines") args.maxLines = Number(argv[++i]);
    else if (tok === "--max-chars") args.maxChars = Number(argv[++i]);
    else if (tok === "--root") args.root = argv[++i] || process.cwd();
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
    stdout.write("Usage: craft-slim [--hint auto|diff|status|grep|list|json|log] [--max-lines N] [--max-chars N] [--root DIR] [--no-save] [--json] [-- <command...>]\n");
    return 0;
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
