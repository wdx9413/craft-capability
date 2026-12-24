/**
 * 4-language log dehydrator (Java / TS-JS / Python / Go).
 *
 * Strips ANSI escape codes, download/build progress bars, and low-level
 * framework frames (Spring / Netty / JDK reflection / Node internals / pytest
 * internals / Go runtime) while preserving compiler errors, business stack
 * frames, and Expected/Actual assertions within 25-40 lines.
 */
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { resolveRuntimeTmpDir } from "./runtime-paths.mjs";

const ANSI_RE = /\u001b\[[0-9;]*[A-Za-z]|\r/gu;

const PROGRESS_NOISE_PATTERNS = [
  /^\s*(?:Downloading|Downloaded)\s+from\s+/iu,
  /^\s*Progress\s*\(\d+\):/iu,
  /^\s*\[INFO\]\s*(?:---|\s*$|Downloading|Downloaded|Building\s|Scanning for projects|Total time:|Finished at:)/iu,
  /^\s*>\s*Task\s+:\S+\s+(?:UP-TO-DATE|FROM-CACHE|NO-SOURCE)/u,
  /^\s*(?:Resolving|Fetching|Packages:|Progress: resolved)\b/u,
  /^\s*\d+%\s*[|█▓▒░=#-]+/u,
  /^\s*collected\s+\d+\s+items?\s*$/iu,
  /^\s*=== RUN\s+\S+\s*$/u,
];

const FRAMEWORK_FRAME_PATTERNS = [
  // Java Spring / Netty / JDK reflection / JUnit runner internals
  /^\s*at\s+(?:org\.springframework\.|io\.netty\.|java\.lang\.reflect\.|jdk\.internal\.|sun\.reflect\.|org\.junit\.platform\.|org\.junit\.jupiter\.engine\.|org\.apache\.maven\.surefire\.|org\.gradle\.)/u,
  // Node / Jest / Vitest internals
  /^\s*at\s+.*(?:\(node:|node:internal\/|node_modules\/(?:jest|@jest|vitest|@vitest|mocha|tsx|ts-node)\/)/u,
  // Python pytest / pluggy / unittest runner internals
  /^\s*File\s+"[^"]*(?:site-packages\/(?:_pytest|pluggy|pytest)|\/unittest\/)/u,
  // Go testing runner internals
  /^\s*testing\.tRunner\(/u,
];

const HIGH_SIGNAL_PATTERNS = [
  /(?:^|\s)(?:ERROR|FAIL|FAILED|FAILURE|AssertionError|TypeError|ReferenceError|SyntaxError|NullPointerException|Exception|panic:|fatal:)/u,
  /(?:error TS\d+:|\[ERROR\]|Cannot find|cannot find symbol|incompatible types)/u,
  /(?:Expected|Actual|expected|received|AssertionError|assert\s|E\s+assert|---\s*FAIL:|^\s*[-+]\s)/u,
  /(?:Caused by:)/u,
  /(?:\.(?:java|tsx?|jsx?|mjs|cjs|py|go):\d+)/u,
];

export function stripAnsi(raw) {
  return String(raw || "").replace(ANSI_RE, "");
}

function isNoiseLine(line) {
  const trimmed = line.trim();
  if (!trimmed) return true;
  if (PROGRESS_NOISE_PATTERNS.some((re) => re.test(line))) return true;
  if (FRAMEWORK_FRAME_PATTERNS.some((re) => re.test(line))) return true;
  return false;
}

/** Extract primary failing file and normalized error type for 3-strike circuit breaker hashing. */
export function extractErrorSignature(rawLog) {
  const clean = stripAnsi(rawLog);
  const lines = clean.split("\n").filter((l) => !isNoiseLine(l)).map((l) => l.trim()).filter(Boolean);
  let file = "unknown";
  let location;
  let errorType = "unknown_error";
  let headline = "";

  for (const line of lines) {
    if (file === "unknown") {
      const fileMatch = line.match(/([A-Za-z0-9_./-]+\.(?:java|tsx?|jsx?|mjs|cjs|py|go))(?::(\d+))?/u);
      if (fileMatch) {
        file = fileMatch[1];
        if (fileMatch[2]) location = Number(fileMatch[2]);
      }
    }
    if (errorType === "unknown_error") {
      const typeMatch = line.match(/(error TS\d+|AssertionError|TypeError|ReferenceError|SyntaxError|[A-Z][A-Za-z0-9]+Exception|panic|FAIL\s+\S+|compilation failed|cannot find symbol)/u);
      if (typeMatch) {
        errorType = typeMatch[1];
        headline = line.slice(0, 140);
      }
    }
    if (file !== "unknown" && errorType !== "unknown_error") break;
  }

  if (!headline) {
    headline = (lines.find((l) => HIGH_SIGNAL_PATTERNS.some((re) => re.test(l))) || lines[lines.length - 1] || "unknown").slice(0, 140);
  }
  const normalizedHeadline = headline.replace(/\d+/gu, "#").replace(/\s+/gu, " ").trim();
  const hash = createHash("sha256").update(`${file}|${errorType}|${normalizedHeadline}`).digest("hex").slice(0, 16);
  return { file, errorType, headline, hash, line: location };
}

/**
 * Dehydrate raw verification output to 25-40 high-signal lines.
 * Preserves compiler errors, business frames, and Expected/Actual diffs.
 */
export function dehydrateFailureLog(rawLog, options = {}) {
  const maxLines = Math.max(10, Math.min(40, options.maxLines ?? 35));
  const clean = stripAnsi(rawLog);
  const allLines = clean.split("\n");
  const totalLines = allLines.length;
  const filtered = allLines.filter((line) => !isNoiseLine(line));
  const droppedCount = Math.max(0, totalLines - filtered.length);

  if (filtered.length <= maxLines) {
    return {
      lines: filtered,
      totalLines,
      droppedCount,
      truncated: false,
      signature: extractErrorSignature(clean),
    };
  }

  // Prioritize high-signal lines while preserving original order, plus tail context.
  const chosenIdx = new Set();
  for (let i = 0; i < filtered.length; i += 1) {
    if (HIGH_SIGNAL_PATTERNS.some((re) => re.test(filtered[i]))) {
      chosenIdx.add(i);
      if (i + 1 < filtered.length) chosenIdx.add(i + 1);
    }
  }
  const tailStart = Math.max(0, filtered.length - 10);
  for (let i = tailStart; i < filtered.length; i += 1) chosenIdx.add(i);

  const ordered = [...chosenIdx].sort((a, b) => a - b).map((i) => filtered[i]);
  const kept = ordered.length <= maxLines
    ? ordered
    : [...ordered.slice(0, Math.floor(maxLines * 0.6)), "... [dehydrated middle frames] ...", ...ordered.slice(-(maxLines - Math.floor(maxLines * 0.6) - 1))];

  return {
    lines: kept,
    totalLines,
    droppedCount,
    truncated: true,
    signature: extractErrorSignature(clean),
  };
}

/** Persist full raw log under `~/.craft_data/.../tmp/verify-<ts>.log` and retain the 5 most recent logs. */
export function persistRawVerifyLog(repoRoot, rawLog, now = new Date(), taskId) {
  const tmpDir = path.join(resolveRuntimeTmpDir(repoRoot), ...(taskId ? ["tasks", taskId] : []));
  fs.mkdirSync(tmpDir, { recursive: true });
  const stamp = now.toISOString().replace(/[:.]/gu, "-");
  const fileName = `verify-${stamp}.log`;
  const fullPath = path.join(tmpDir, fileName);
  fs.writeFileSync(fullPath, stripAnsi(rawLog), {encoding:"utf8",mode:0o600,flag:"wx"});

  const existing = fs.readdirSync(tmpDir)
    .filter((name) => /^verify-.*\.log$/u.test(name))
    .sort();
  while (existing.length > 5) {
    const oldest = existing.shift();
    fs.rmSync(path.join(tmpDir, oldest), { force: true });
  }
  return { fullPath, relativePath: fullPath };
}
