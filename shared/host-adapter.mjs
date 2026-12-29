/**
 * Host-agnostic adapter interface & registry (`shared/host-adapter.mjs`).
 *
 * Centralizes host detection, session identity, context-usage sensing (with
 * adaptive tail-window JSONL reading for oversized lines), handoff command
 * generation, and rollover action syntax. Built-in adapters cover Claude Code,
 * Codex, and Antigravity; future hosts (e.g. cursor, dsh, trace) plug in via
 * `registerHostAdapter(...)` without modifying core logic.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const INITIAL_TAIL_BYTES = 64 * 1024;
const MAX_TAIL_BYTES = 4 * 1024 * 1024;

function positiveInt(value, fallback) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

function shellQuoteSingle(text) {
  return `'${String(text).replace(/'/gu, "'\"'\"'")}'`;
}

/**
 * Read the tail of a JSONL transcript with adaptive window expansion
 * (64KB -> 256KB -> 1MB -> 4MB). When starting mid-file, skips the first
 * potentially truncated partial line instead of failing silently on oversized
 * trailing lines.
 */
export function readTailJsonlUsage(transcriptPath, extractUsage, options = {}) {
  if (!transcriptPath || typeof transcriptPath !== "string") {
    return { tokens: null, capacity: null, parseErrors: 0, windowBytes: 0, error: "missing_path" };
  }
  const initialBytes = positiveInt(options.initialBytes, INITIAL_TAIL_BYTES);
  const maxBytes = Math.max(initialBytes, positiveInt(options.maxBytes, MAX_TAIL_BYTES));
  let fd;
  try {
    fd = fs.openSync(transcriptPath, "r");
    const size = fs.fstatSync(fd).size;
    if (size === 0) {
      return { tokens: null, capacity: null, parseErrors: 0, windowBytes: 0, error: null };
    }
    let windowBytes = Math.min(size, initialBytes);
    let parseErrors = 0;
    while (true) {
      const start = Math.max(0, size - windowBytes);
      const length = size - start;
      const buf = Buffer.alloc(length);
      fs.readSync(fd, buf, 0, length, start);
      let text = buf.toString("utf8");
      // When reading from mid-file, drop the leading partial line so JSON.parse
      // never chokes on a split record.
      if (start > 0) {
        const firstNewline = text.indexOf("\n");
        if (firstNewline === -1) {
          // Entire window is a single giant line; expand if budget allows.
          if (windowBytes >= size || windowBytes >= maxBytes) {
            // Try parsing the full line if we actually reached byte 0; otherwise report truncation.
            return { tokens: null, capacity: null, parseErrors: parseErrors + 1, windowBytes, error: "line_exceeds_window" };
          }
          windowBytes = Math.min(size, maxBytes, windowBytes * 4);
          continue;
        }
        text = text.slice(firstNewline + 1);
      }
      const lines = text.split("\n");
      parseErrors = 0;
      for (let i = lines.length - 1; i >= 0; i -= 1) {
        const line = lines[i].trim();
        if (!line) continue;
        let entry;
        try {
          entry = JSON.parse(line);
        } catch {
          parseErrors += 1;
          continue;
        }
        const extracted = extractUsage(entry);
        if (extracted && typeof extracted.tokens === "number" && Number.isFinite(extracted.tokens)) {
          return {
            tokens: extracted.tokens,
            capacity: typeof extracted.capacity === "number" && extracted.capacity > 0 ? extracted.capacity : null,
            parseErrors,
            windowBytes,
            error: null,
          };
        }
      }
      if (start === 0 || windowBytes >= maxBytes) {
        return { tokens: null, capacity: null, parseErrors, windowBytes, error: parseErrors > 0 ? "parse_errors" : null };
      }
      windowBytes = Math.min(size, maxBytes, windowBytes * 4);
    }
  } catch (err) {
    return { tokens: null, capacity: null, parseErrors: 0, windowBytes: 0, error: err?.code || "read_error" };
  } finally {
    if (fd !== undefined) {
      try { fs.closeSync(fd); } catch { /* ignore */ }
    }
  }
}

function extractClaudeUsage(entry) {
  const u = entry?.message?.usage;
  if (!u || typeof u.input_tokens !== "number") return null;
  const tokens = (u.input_tokens || 0) + (u.cache_creation_input_tokens || 0) + (u.cache_read_input_tokens || 0);
  return { tokens, capacity: null };
}

function extractCodexUsage(entry) {
  const payload = entry?.payload;
  if (!payload || typeof payload !== "object") return null;
  if (entry.type === "event_msg" && payload.type === "token_count" && payload.info && typeof payload.info === "object") {
    const u = payload.info.last_token_usage || payload.info.total_token_usage;
    if (u && typeof u.input_tokens === "number") {
      // OpenAI/Codex cached_input_tokens is already included inside input_tokens.
      const tokens = u.input_tokens;
      const capacity = typeof payload.info.model_context_window === "number" ? payload.info.model_context_window : null;
      return { tokens, capacity };
    }
  }
  if (entry.type === "token_usage_record" && payload.usage && typeof payload.usage.input_tokens === "number") {
    return { tokens: payload.usage.input_tokens, capacity: null };
  }
  return null;
}

function extractAntigravityUsage(entry) {
  if (!entry || typeof entry !== "object") return null;
  const src = (entry.usage && typeof entry.usage === "object"
    ? entry.usage
    : (entry.usageMetadata && typeof entry.usageMetadata === "object" ? entry.usageMetadata : entry));
  const inputTokens = src.input_tokens ?? src.promptTokenCount;
  if (typeof inputTokens !== "number" || !Number.isFinite(inputTokens)) return null;
  const cacheRead = typeof (src.cache_read_tokens ?? src.cachedContentTokenCount ?? src.cache_read_input_tokens) === "number"
    ? (src.cache_read_tokens ?? src.cachedContentTokenCount ?? src.cache_read_input_tokens) : 0;
  const cacheWrite = typeof (src.cache_write_tokens ?? src.cache_creation_input_tokens) === "number"
    ? (src.cache_write_tokens ?? src.cache_creation_input_tokens) : 0;
  // Avoid double-counting when promptTokenCount already includes cachedContentTokenCount.
  const tokens = src.input_tokens !== undefined ? inputTokens + cacheRead + cacheWrite : Math.max(inputTokens, cacheRead);
  const capacity = typeof (src.context_window_size ?? entry.context_window_size) === "number"
    ? (src.context_window_size ?? entry.context_window_size) : null;
  return { tokens, capacity };
}

function locateCodexTranscript(sessionId, env = process.env) {
  if (!sessionId) return null;
  const base = env.CODEX_HOME || path.join(os.homedir(), ".codex");
  const sessionsDir = path.join(base, "sessions");
  if (!fs.existsSync(sessionsDir)) return null;
  const safeId = String(sessionId).replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
  const exactRe = new RegExp(`(?:^|[-_.])${safeId}(?:\\.|[-_]|$)`, "u");
  // Bounded reverse scan: directories pushed ascending (LIFO pops newest date first),
  // files scanned descending so newest sessions are checked before the 120-entry cap.
  const queue = [sessionsDir];
  let visited = 0;
  let newestMatch = null;
  let newestMtime = -1;
  while (queue.length > 0 && visited < 120) {
    const dir = queue.pop();
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { continue; }
    const dirs = entries.filter((e) => e.isDirectory()).sort((a, b) => a.name.localeCompare(b.name));
    const files = entries.filter((e) => e.isFile() && e.name.endsWith(".jsonl")).sort((a, b) => b.name.localeCompare(a.name));
    for (const ent of dirs) {
      queue.push(path.join(dir, ent.name));
    }
    for (const ent of files) {
      visited += 1;
      if (visited > 120) break;
      if (!exactRe.test(ent.name)) continue;
      const full = path.join(dir, ent.name);
      try {
        const mtime = fs.statSync(full).mtimeMs;
        if (mtime > newestMtime) {
          newestMtime = mtime;
          newestMatch = full;
        }
      } catch { /* ignore */ }
    }
  }
  return newestMatch;
}

function locateAntigravityTranscript(conversationId, env = process.env) {
  if (!conversationId || /[\\/]/u.test(conversationId) || conversationId.includes("..")) return null;
  const roots = env.ANTIGRAVITY_DATA_DIR
    ? [path.join(env.ANTIGRAVITY_DATA_DIR, "brain")]
    : [
        path.join(os.homedir(), ".gemini", "antigravity-cli", "brain"),
        path.join(os.homedir(), ".gemini", "antigravity", "brain"),
        path.join(os.homedir(), ".gemini", "antigravity-ide", "brain"),
      ];
  for (const root of roots) {
    const candidate = path.join(root, conversationId, ".system_generated", "logs", "transcript.jsonl");
    if (fs.existsSync(candidate)) return candidate;
  }
  return null;
}

function resolveUsagePct(tokens, capacity, source, diagnostic) {
  if (tokens === null || !capacity || capacity <= 0) {
    return { pct: null, tokens, capacity: capacity || null, source, diagnostic };
  }
  return { pct: (tokens / capacity) * 100, tokens, capacity, source, diagnostic };
}

const ADAPTERS = new Map();

export function registerHostAdapter(adapter) {
  if (!adapter || typeof adapter.id !== "string" || !adapter.id.trim()) {
    throw new Error("Host adapter requires a non-empty id");
  }
  ADAPTERS.set(adapter.id.toLowerCase(), Object.freeze({ ...adapter, id: adapter.id.toLowerCase() }));
}

export function unregisterHostAdapter(id) {
  return ADAPTERS.delete(String(id || "").toLowerCase());
}

export function getHostAdapter(id) {
  return ADAPTERS.get(String(id || "").toLowerCase()) || null;
}

export function listHostAdapters() {
  return [...ADAPTERS.values()];
}

// Built-in host adapters: claude, codex, antigravity.
registerHostAdapter({
  id: "claude",
  detect(input, env = process.env) {
    return Boolean(env.CLAUDE_PLUGIN_ROOT || env.CLAUDECODE || input?.context_window?.context_window_size);
  },
  sessionId(input, env = process.env) {
    return env.SC_SESSION_ID || input?.session_id || input?.sessionId || "";
  },
  rolloverAction() {
    return "/craft-super-code:craft-rollover";
  },
  buildResumeCommand(promptOneLine, model = "") {
    const m = model ? ` --model ${shellQuoteSingle(model)}` : "";
    return `claude${m} ${shellQuoteSingle(promptOneLine)}`;
  },
  readContextUsage(input, env = process.env, options = {}) {
    if (typeof input?.context_usage_pct === "number" && Number.isFinite(input.context_usage_pct)) {
      return { pct: input.context_usage_pct, tokens: null, capacity: null, source: "explicit", diagnostic: null };
    }
    const capacity = positiveInt(input?.context_window?.context_window_size, positiveInt(env.SC_CONTEXT_WINDOW_TOKENS, 0));
    if (!input?.transcript_path || !capacity) {
      return { pct: null, tokens: null, capacity: capacity || null, source: "claude_unavailable", diagnostic: null };
    }
    const tail = readTailJsonlUsage(input.transcript_path, extractClaudeUsage, options);
    return resolveUsagePct(tail.tokens, tail.capacity || capacity, "claude_transcript", tail.error);
  },
});

registerHostAdapter({
  id: "codex",
  detect(input, env = process.env) {
    return Boolean(!env.CLAUDE_PLUGIN_ROOT && !env.CLAUDECODE && (env.CODEX_SANDBOX || env.CODEX_THREAD_ID || env.CODEX_HOME));
  },
  sessionId(input, env = process.env) {
    return env.SC_SESSION_ID || input?.session_id || env.CODEX_THREAD_ID || "";
  },
  rolloverAction() {
    return "$craft-rollover";
  },
  buildResumeCommand(promptOneLine, model = "") {
    const m = model ? ` -m ${shellQuoteSingle(model)}` : "";
    return `codex${m} ${shellQuoteSingle(promptOneLine)}`;
  },
  readContextUsage(input, env = process.env, options = {}) {
    if (typeof input?.context_usage_pct === "number" && Number.isFinite(input.context_usage_pct)) {
      return { pct: input.context_usage_pct, tokens: null, capacity: null, source: "explicit", diagnostic: null };
    }
    const session = this.sessionId(input, env);
    const tp = input?.transcript_path || locateCodexTranscript(session, env);
    if (!tp) return { pct: null, tokens: null, capacity: null, source: "codex_unavailable", diagnostic: null };
    const tail = readTailJsonlUsage(tp, extractCodexUsage, options);
    const capacity = tail.capacity || positiveInt(input?.context_window?.context_window_size, positiveInt(env.SC_CONTEXT_WINDOW_TOKENS, 200_000));
    return resolveUsagePct(tail.tokens, capacity, "codex_transcript", tail.error);
  },
});

registerHostAdapter({
  id: "antigravity",
  detect(input, env = process.env) {
    // Native Antigravity payload keys always identify Antigravity.
    if (input?.hookEventName || input?.conversationId || input?.toolCall || typeof input?.terminationReason === "string") {
      return true;
    }
    // When running Claude Code or Codex inside an Antigravity terminal, env vars from the
    // outer terminal must not hijack host detection.
    if (input?.hook_event_name || env.CLAUDECODE || env.CLAUDE_PLUGIN_ROOT || env.CODEX_THREAD_ID || env.CODEX_SANDBOX) {
      return false;
    }
    return Boolean(env.ANTIGRAVITY_DATA_DIR || env.PLUGIN_DATA);
  },
  sessionId(input, env = process.env) {
    return env.SC_SESSION_ID || input?.conversationId || input?.session_id || "";
  },
  rolloverAction() {
    return "/craft-rollover";
  },
  buildResumeCommand(promptOneLine, model = "") {
    const m = model ? ` --model ${shellQuoteSingle(model)}` : "";
    return `agy${m} -i ${shellQuoteSingle(promptOneLine)}`;
  },
  readContextUsage(input, env = process.env, options = {}) {
    if (typeof input?.context_usage_pct === "number" && Number.isFinite(input.context_usage_pct)) {
      return { pct: input.context_usage_pct, tokens: null, capacity: null, source: "explicit", diagnostic: null };
    }
    const convId = input?.conversationId || input?.session_id || "";
    const tp = input?.transcript_path || locateAntigravityTranscript(convId, env);
    if (!tp) return { pct: null, tokens: null, capacity: null, source: "antigravity_unavailable", diagnostic: null };
    const tail = readTailJsonlUsage(tp, extractAntigravityUsage, options);
    const capacity = tail.capacity || positiveInt(input?.context_window?.context_window_size, positiveInt(env.SC_CONTEXT_WINDOW_TOKENS, 1_000_000));
    return resolveUsagePct(tail.tokens, capacity, "antigravity_transcript", tail.error);
  },
});

/** Resolve the matching HostAdapter from explicit host hint, hook payload, or env. */
export function resolveHostAdapter(input = {}, options = {}) {
  const env = options.env || process.env;
  if (options.host) {
    const explicit = getHostAdapter(options.host);
    if (explicit) return explicit;
  }
  // Prefer Antigravity when native payload shape is present, then Codex, then Claude, then any registered plugin adapter.
  for (const preferred of ["antigravity", "codex", "claude"]) {
    const adapter = ADAPTERS.get(preferred);
    if (adapter && adapter.detect(input, env)) return adapter;
  }
  for (const adapter of ADAPTERS.values()) {
    if (!["antigravity", "codex", "claude"].includes(adapter.id) && adapter.detect(input, env)) return adapter;
  }
  return ADAPTERS.get("claude");
}

/** Build resume commands for all registered agent hosts that expose `buildResumeCommand`. */
export function buildAllResumeCommands(promptText, model = "") {
  const oneLine = String(promptText || "").replace(/\n+/gu, " ");
  const commands = {};
  for (const adapter of ADAPTERS.values()) {
    if (typeof adapter.buildResumeCommand === "function") {
      commands[adapter.id] = adapter.buildResumeCommand(oneLine, model);
    }
  }
  return commands;
}
