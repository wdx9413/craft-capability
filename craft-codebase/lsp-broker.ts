/**
 * Single-shot LSP 3.17 semantic query broker for `craft-cb`.
 *
 * Launches a configured language server on demand for one bounded query:
 *   initialize (with UTF-16/UTF-8 positionEncoding & capability negotiation)
 *   -> initialized -> textDocument/didOpen -> implementation / references
 *   -> shutdown -> exit -> reliable process termination.
 *
 * No background daemon or persistent idle process is kept alive.
 */
import { spawn, spawnSync, type ChildProcessWithoutNullStreams } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const envTimeout = Number(process.env.CRAFT_LSP_TIMEOUT_MS);
export const DEFAULT_LSP_QUERY_TIMEOUT_MS = Number.isFinite(envTimeout) && envTimeout >= 500 ? envTimeout : 12_000;

const KNOWN_LSP_CANDIDATES: Readonly<Record<string, readonly { command: string; args: readonly string[] }[]>> = {
  typescript: [{ command: "typescript-language-server", args: ["--stdio"] }],
  javascript: [{ command: "typescript-language-server", args: ["--stdio"] }],
  python: [
    { command: "pyright-langserver", args: ["--stdio"] },
    { command: "pylsp", args: [] },
  ],
  go: [{ command: "gopls", args: [] }],
  java: [{ command: "jdtls", args: [] }],
};

/** Best-effort detection of an installed local LSP binary on PATH when `.craft/config.yaml` omits an explicit entry. */
export function detectInstalledLspServer(
  language: string,
  env: NodeJS.ProcessEnv = process.env,
): { readonly command: string; readonly args: readonly string[] } | undefined {
  if (env.CRAFT_LSP_AUTODETECT === "off") return undefined;
  const candidates = KNOWN_LSP_CANDIDATES[language];
  if (!candidates) return undefined;
  const finder = process.platform === "win32" ? "where" : "which";
  for (const cand of candidates) {
    const res = spawnSync(finder, [cand.command], { env, encoding: "utf8", timeout: 1_000 });
    if (res.status === 0 && (res.stdout || "").trim()) return cand;
  }
  return undefined;
}

export type LspPositionEncoding = "utf-16" | "utf-8";

export type LspQueryStatus = "ok" | "unsupported" | "timeout" | "error" | "unconfigured";

export type LspSemanticItemKind = "implementation" | "reference";

export type LspRequestedMethod = "implementation" | "references";

export interface LspSemanticItem {
  readonly kind: LspSemanticItemKind;
  readonly relPath: string;
  readonly line: number;
  readonly column: number;
  readonly location: string;
  readonly uri: string;
}

export interface LspBrokerServerSpec {
  readonly language: string;
  readonly command: string;
  readonly args?: readonly string[];
  readonly cwd: string;
  readonly queryTimeoutMs?: number;
}

export interface LspDocumentTarget {
  readonly relPath: string;
  readonly line: number;
  readonly symbolName: string;
  readonly content?: string;
  readonly languageId?: string;
}

export interface LspSemanticQueryResult {
  readonly mode: "lsp" | "syntactic_fallback";
  readonly status: LspQueryStatus;
  readonly language: string;
  readonly positionEncoding: LspPositionEncoding;
  readonly reason: string | null;
  readonly items: readonly LspSemanticItem[];
  readonly rawItems: readonly unknown[];
}

export type LspTransport = (
  spec: LspBrokerServerSpec,
  method: string,
  params: Record<string, unknown>,
  timeoutMs: number,
) => Promise<unknown>;

interface JsonRpcErrorPayload {
  readonly code?: number;
  readonly message?: string;
}

interface JsonRpcMessage {
  readonly jsonrpc?: string;
  readonly id?: number | string;
  readonly method?: string;
  readonly params?: unknown;
  readonly result?: unknown;
  readonly error?: JsonRpcErrorPayload;
}

class LspRpcError extends Error {
  readonly status: "timeout" | "unsupported" | "error";

  constructor(status: "timeout" | "unsupported" | "error", message: string) {
    super(message);
    this.status = status;
  }
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
}

function maskInlineCommentsPreservingUtf16(line: string): string {
  let out = "";
  let inBlock = false;
  let quote: "\"" | "'" | "`" | null = null;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i]!;
    const next = line[i + 1];
    if (inBlock) {
      if (ch === "*" && next === "/") {
        inBlock = false;
        out += "  ";
        i += 1;
      } else {
        out += " ";
      }
      continue;
    }
    if (quote) {
      out += ch;
      if (ch === "\\" && i + 1 < line.length) {
        out += line[i + 1]!;
        i += 1;
      } else if (ch === quote) {
        quote = null;
      }
      continue;
    }
    if (ch === "/" && next === "/") {
      out += " ".repeat(line.length - i);
      break;
    }
    if (ch === "/" && next === "*") {
      inBlock = true;
      out += "  ";
      i += 1;
      continue;
    }
    if (ch === "\"" || ch === "'" || ch === "`") quote = ch;
    out += ch;
  }
  return out;
}

/** Convert a 0-based UTF-16 code unit offset on `lineText` to an LSP `character` in `encoding`. */
export function utf16OffsetToPositionCharacter(
  lineText: string,
  utf16Offset: number,
  encoding: LspPositionEncoding,
): number {
  const clamped = Math.max(0, Math.min(utf16Offset, lineText.length));
  if (encoding === "utf-8") {
    return Buffer.byteLength(lineText.slice(0, clamped), "utf8");
  }
  return clamped;
}

/** Convert a 0-based LSP `character` in `encoding` to a 1-based UTF-16 column on `lineText`. */
export function positionCharacterToColumn1Based(
  lineText: string,
  character: number,
  encoding: LspPositionEncoding,
): number {
  const safeChar = Math.max(0, Math.trunc(character));
  if (encoding === "utf-8" && lineText.length > 0) {
    const buf = Buffer.from(lineText, "utf8");
    const clamped = Math.min(safeChar, buf.length);
    return buf.subarray(0, clamped).toString("utf8").length + 1;
  }
  return safeChar + 1;
}

/** Locate the 0-based LSP `{ line, character }` of `symbolName` on `line1Based` using `encoding`. */
export function findSymbolIdentifierPosition(
  content: string,
  line1Based: number,
  symbolName: string,
  encoding: LspPositionEncoding,
): { line: number; character: number } {
  const lines = content.replace(/\r\n/gu, "\n").split("\n");
  const lineIdx = Math.max(0, Math.min(line1Based - 1, lines.length - 1));
  const lineText = lines[lineIdx] ?? "";
  const masked = maskInlineCommentsPreservingUtf16(lineText);
  const re = new RegExp(`(?<![\\w$])${escapeRegExp(symbolName)}(?![\\w$])`, "u");
  const match = masked.match(re);
  const utf16Offset = match?.index ?? 0;
  return {
    line: lineIdx,
    character: utf16OffsetToPositionCharacter(lineText, utf16Offset, encoding),
  };
}

function safeRealpath(targetPath: string): string {
  try {
    return fs.realpathSync(targetPath);
  } catch {
    return path.resolve(targetPath);
  }
}

function uriToPaths(uri: string, cwd: string): { absPath: string | null; relPath: string } {
  if (!uri.startsWith("file://")) {
    return { absPath: null, relPath: uri };
  }
  const fsPath = fileURLToPath(uri);
  const realCwd = safeRealpath(cwd);
  const realTarget = safeRealpath(fsPath);
  const rel = path.relative(realCwd, realTarget).split(path.sep).join("/");
  if (!rel.startsWith("..") && !path.isAbsolute(rel)) {
    return { absPath: realTarget, relPath: rel };
  }
  return { absPath: realTarget, relPath: fsPath.split(path.sep).join("/") };
}

function readCachedLine(absPath: string | null, line0: number, cache: Map<string, readonly string[] | null>): string {
  if (!absPath) return "";
  let lines = cache.get(absPath);
  if (lines === undefined) {
    lines = fs.existsSync(absPath)
      ? fs.readFileSync(absPath, "utf8").replace(/\r\n/gu, "\n").split("\n")
      : null;
    cache.set(absPath, lines);
  }
  return lines?.[line0] ?? "";
}

/** Normalize raw LSP `Location` / `Location[]` / `LocationLink[]` into jumpable `LspSemanticItem[]`. */
export function normalizeLspLocations(
  raw: unknown,
  kind: LspSemanticItemKind,
  cwd: string,
  encoding: LspPositionEncoding,
  fileLinesCache = new Map<string, readonly string[] | null>(),
): LspSemanticItem[] {
  const list = Array.isArray(raw) ? raw : raw ? [raw] : [];
  const items: LspSemanticItem[] = [];
  const seen = new Set<string>();

  for (const entry of list) {
    if (!entry || typeof entry !== "object") continue;
    const obj = entry as Record<string, unknown>;
    const uri = typeof obj.uri === "string"
      ? obj.uri
      : typeof obj.targetUri === "string"
        ? obj.targetUri
        : null;
    if (!uri) continue;

    const range = (obj.targetSelectionRange ?? obj.targetRange ?? obj.range) as
      | { start?: { line?: number; character?: number } }
      | undefined;
    const line0 = typeof range?.start?.line === "number"
      ? Math.max(0, Math.trunc(range.start.line))
      : typeof obj.line === "number"
        ? Math.max(0, Math.trunc(obj.line) - 1)
        : 0;
    const char0 = typeof range?.start?.character === "number"
      ? Math.max(0, Math.trunc(range.start.character))
      : 0;

    const { absPath, relPath } = uriToPaths(uri, cwd);
    const lineText = readCachedLine(absPath, line0, fileLinesCache);
    const line1 = line0 + 1;
    const col1 = positionCharacterToColumn1Based(lineText, char0, encoding);
    const location = `${relPath}:${line1}:${col1}`;
    const dedupKey = `${kind}\0${location}`;
    if (seen.has(dedupKey)) continue;
    seen.add(dedupKey);
    items.push({ kind, relPath, line: line1, column: col1, location, uri });
  }
  return items;
}

function encodeLspMessage(payload: Record<string, unknown>): Buffer {
  const body = Buffer.from(JSON.stringify(payload), "utf8");
  return Buffer.concat([Buffer.from(`Content-Length: ${body.length}\r\n\r\n`, "ascii"), body]);
}

function defaultSpawn(spec: LspBrokerServerSpec): ChildProcessWithoutNullStreams {
  return spawn(spec.command, [...(spec.args ?? [])], {
    cwd: spec.cwd,
    shell: false,
    stdio: ["pipe", "pipe", "pipe"],
    windowsHide: true,
  });
}

function classifyError(error: unknown): { status: "timeout" | "unsupported" | "error"; message: string } {
  if (error instanceof LspRpcError) {
    return { status: error.status, message: error.message };
  }
  const message = error instanceof Error ? error.message : String(error);
  const errCode = typeof (error as { code?: unknown })?.code === "number" ? (error as { code: number }).code : null;
  if (errCode === -32601 || /unsupported|method not found/iu.test(message)) {
    return { status: "unsupported", message };
  }
  if (/timed out/iu.test(message)) {
    return { status: "timeout", message };
  }
  return { status: "error", message };
}

interface PendingRpc {
  readonly method: string;
  readonly resolve: (value: unknown) => void;
  readonly reject: (error: Error) => void;
  readonly timer: ReturnType<typeof setTimeout>;
}

class SingleShotLspClient {
  readonly #child: ChildProcessWithoutNullStreams;
  readonly #pending = new Map<number, PendingRpc>();
  #nextId = 1;
  #buffer: Buffer = Buffer.alloc(0);
  #closedError: Error | null = null;

  constructor(child: ChildProcessWithoutNullStreams) {
    this.#child = child;
    child.stdin.on("error", () => {});
    child.stderr.resume();
    child.on("error", (err) => {
      this.failAll(new LspRpcError("error", `LSP spawn failed: ${err.message}`));
    });
    child.on("close", (code, signal) => {
      this.failAll(new LspRpcError("error", `LSP server exited unexpectedly (code=${String(code)}, signal=${signal ?? "none"})`));
    });
    child.stdout.on("data", (chunk: Buffer) => this.onData(chunk));
  }

  private failAll(error: Error): void {
    if (this.#closedError) return;
    this.#closedError = error;
    for (const req of this.#pending.values()) {
      clearTimeout(req.timer);
      req.reject(error);
    }
    this.#pending.clear();
  }

  private write(payload: Record<string, unknown>): void {
    if (!this.#child.stdin.destroyed && this.#child.stdin.writable) {
      this.#child.stdin.write(encodeLspMessage(payload));
    }
  }

  private onData(chunk: Buffer): void {
    this.#buffer = Buffer.concat([this.#buffer, chunk]);
    while (true) {
      const sep = this.#buffer.indexOf("\r\n\r\n");
      if (sep === -1) return;
      const header = this.#buffer.subarray(0, sep).toString("ascii");
      const lenMatch = header.match(/Content-Length:\s*(\d+)/iu);
      if (!lenMatch) {
        this.#buffer = this.#buffer.subarray(sep + 4);
        continue;
      }
      const len = Number(lenMatch[1]);
      const bodyEnd = sep + 4 + len;
      if (this.#buffer.length < bodyEnd) return;
      const jsonText = this.#buffer.subarray(sep + 4, bodyEnd).toString("utf8");
      this.#buffer = this.#buffer.subarray(bodyEnd);

      const msg = JSON.parse(jsonText) as JsonRpcMessage;
      if (msg.id !== undefined && msg.method !== undefined) {
        // Respond to server-initiated requests (e.g. workspace/configuration) so servers never block.
        this.write({ jsonrpc: "2.0", id: msg.id, result: null });
        continue;
      }
      if (typeof msg.id === "number") {
        const req = this.#pending.get(msg.id);
        if (!req) continue;
        this.#pending.delete(msg.id);
        clearTimeout(req.timer);
        if (msg.error) {
          const isUnsupported = msg.error.code === -32601 || /unsupported|method not found/iu.test(msg.error.message ?? "");
          req.reject(new LspRpcError(isUnsupported ? "unsupported" : "error", msg.error.message ?? `LSP error ${String(msg.error.code)}`));
        } else {
          req.resolve(msg.result);
        }
      }
    }
  }

  notify(method: string, params: Record<string, unknown>): void {
    this.write({ jsonrpc: "2.0", method, params });
  }

  request(method: string, params: Record<string, unknown>, timeoutMs: number): Promise<unknown> {
    if (this.#closedError) return Promise.reject(this.#closedError);
    const id = this.#nextId++;
    return new Promise<unknown>((resolve, reject) => {
      const boundedMs = Math.max(10, timeoutMs);
      const timer = setTimeout(() => {
        this.#pending.delete(id);
        reject(new LspRpcError("timeout", `LSP ${method} timed out after ${boundedMs}ms`));
      }, boundedMs);
      timer.unref?.();
      this.#pending.set(id, { method, resolve, reject, timer });
      this.write({ jsonrpc: "2.0", id, method, params });
    });
  }

  async shutdownAndClose(graceful: boolean): Promise<void> {
    if (graceful && !this.#closedError && this.#child.exitCode === null) {
      try {
        await this.request("shutdown", {}, 300);
      } catch {
        // Proceed straight to exit + termination.
      }
      this.notify("exit", {});
    }
    this.#child.stdin.end();
    if (this.#child.exitCode === null) {
      await new Promise<void>((resolve) => {
        const killTimer = setTimeout(() => {
          if (this.#child.exitCode === null && !this.#child.killed) {
            this.#child.kill("SIGTERM");
          }
          resolve();
        }, graceful ? 200 : 10);
        killTimer.unref?.();
        this.#child.once("close", () => {
          clearTimeout(killTimer);
          resolve();
        });
      });
    }
  }
}

export class LazyLspBroker {
  readonly #activeChildren = new Set<ChildProcessWithoutNullStreams>();
  readonly #spawnFn: (spec: LspBrokerServerSpec) => ChildProcessWithoutNullStreams;
  readonly #transport?: LspTransport;

  constructor(options: { spawn?: (spec: LspBrokerServerSpec) => ChildProcessWithoutNullStreams; transport?: LspTransport } = {}) {
    this.#spawnFn = options.spawn ?? defaultSpawn;
    this.#transport = options.transport;
  }

  /** Number of currently running single-shot language server processes (0 once queries complete). */
  activeCount(): number {
    return this.#activeChildren.size;
  }

  /**
   * Low-level single method query (primarily used with the injected `transport`
   * seam or custom LSP method invocations).
   */
  async query(spec: LspBrokerServerSpec, method: string, params: Record<string, unknown>): Promise<LspSemanticQueryResult> {
    const timeoutMs = Math.max(20, spec.queryTimeoutMs ?? DEFAULT_LSP_QUERY_TIMEOUT_MS);
    const kind: LspSemanticItemKind = method.includes("reference") ? "reference" : "implementation";

    if (this.#transport) {
      try {
        const raw = await new Promise<unknown>((resolve, reject) => {
          const timer = setTimeout(() => reject(new LspRpcError("timeout", `LSP query timed out after ${timeoutMs}ms`)), timeoutMs);
          timer.unref?.();
          this.#transport!(spec, method, params, timeoutMs)
            .then((res) => { clearTimeout(timer); resolve(res); })
            .catch((err) => { clearTimeout(timer); reject(err); });
        });
        const rawItems = Array.isArray(raw) ? raw : raw ? [raw] : [];
        const items = normalizeLspLocations(raw, kind, spec.cwd, "utf-16");
        return { mode: "lsp", status: "ok", language: spec.language, positionEncoding: "utf-16", reason: null, items, rawItems };
      } catch (error) {
        const classified = classifyError(error);
        return {
          mode: "syntactic_fallback",
          status: classified.status,
          language: spec.language,
          positionEncoding: "utf-16",
          reason: classified.message,
          items: [],
          rawItems: [],
        };
      }
    }

    const child = this.#spawnFn(spec);
    this.#activeChildren.add(child);
    const client = new SingleShotLspClient(child);
    let graceful = true;
    try {
      const rootUri = pathToFileURL(safeRealpath(spec.cwd)).href;
      const initResult = (await client.request("initialize", {
        processId: process.pid,
        rootUri,
        capabilities: { general: { positionEncodings: ["utf-16", "utf-8"] } },
      }, timeoutMs)) as { capabilities?: { positionEncoding?: string } } | null;
      const encoding: LspPositionEncoding = initResult?.capabilities?.positionEncoding === "utf-8" ? "utf-8" : "utf-16";
      client.notify("initialized", {});
      const raw = await client.request(method, params, timeoutMs);
      const rawItems = Array.isArray(raw) ? raw : raw ? [raw] : [];
      const items = normalizeLspLocations(raw, kind, spec.cwd, encoding);
      return { mode: "lsp", status: "ok", language: spec.language, positionEncoding: encoding, reason: null, items, rawItems };
    } catch (error) {
      const classified = classifyError(error);
      if (classified.status === "timeout") graceful = false;
      return {
        mode: "syntactic_fallback",
        status: classified.status,
        language: spec.language,
        positionEncoding: "utf-16",
        reason: classified.message,
        items: [],
        rawItems: [],
      };
    } finally {
      await client.shutdownAndClose(graceful);
      this.#activeChildren.delete(child);
    }
  }

  /**
   * Full single-shot LSP 3.17 query for a symbol declaration:
   * `initialize` -> `initialized` -> `textDocument/didOpen` ->
   * `textDocument/implementation` and/or `textDocument/references` ->
   * `shutdown` -> `exit` -> process termination.
   */
  async querySymbol(
    spec: LspBrokerServerSpec,
    target: LspDocumentTarget,
    options: { methods?: readonly LspRequestedMethod[] } = {},
  ): Promise<LspSemanticQueryResult> {
    const timeoutMs = Math.max(20, spec.queryTimeoutMs ?? DEFAULT_LSP_QUERY_TIMEOUT_MS);
    const methods = options.methods ?? ["implementation", "references"];
    const fullPath = path.resolve(spec.cwd, target.relPath);
    const content = target.content ?? fs.readFileSync(fullPath, "utf8");
    const fileUri = pathToFileURL(safeRealpath(fullPath)).href;
    const languageId = target.languageId ?? spec.language;

    if (this.#transport) {
      const position = findSymbolIdentifierPosition(content, target.line, target.symbolName, "utf-16");
      const allItems: LspSemanticItem[] = [];
      const allRaw: unknown[] = [];
      let unsupportedCount = 0;
      let lastUnsupportedReason: string | null = null;
      const fileCache = new Map<string, readonly string[] | null>();

      for (const reqKind of methods) {
        const rpcMethod = reqKind === "implementation" ? "textDocument/implementation" : "textDocument/references";
        const params: Record<string, unknown> = reqKind === "references"
          ? { textDocument: { uri: fileUri }, position, context: { includeDeclaration: false } }
          : { textDocument: { uri: fileUri }, position };
        const res = await this.query(spec, rpcMethod, params);
        if (res.status === "ok") {
          allRaw.push(...res.rawItems);
          allItems.push(...normalizeLspLocations(res.rawItems, reqKind === "implementation" ? "implementation" : "reference", spec.cwd, "utf-16", fileCache));
        } else if (res.status === "unsupported") {
          unsupportedCount += 1;
          lastUnsupportedReason = res.reason;
        } else {
          return res;
        }
      }
      if (unsupportedCount === methods.length) {
        return {
          mode: "syntactic_fallback",
          status: "unsupported",
          language: spec.language,
          positionEncoding: "utf-16",
          reason: lastUnsupportedReason ?? "LSP server does not support requested methods",
          items: [],
          rawItems: [],
        };
      }
      return {
        mode: "lsp",
        status: "ok",
        language: spec.language,
        positionEncoding: "utf-16",
        reason: null,
        items: allItems,
        rawItems: allRaw,
      };
    }

    const child = this.#spawnFn(spec);
    this.#activeChildren.add(child);
    const client = new SingleShotLspClient(child);
    const deadline = Date.now() + timeoutMs;
    const remainingMs = () => Math.max(10, deadline - Date.now());
    let graceful = true;
    let encoding: LspPositionEncoding = "utf-16";

    try {
      const rootUri = pathToFileURL(safeRealpath(spec.cwd)).href;
      const initResult = (await client.request(
        "initialize",
        {
          processId: process.pid,
          rootUri,
          workspaceFolders: [{ uri: rootUri, name: path.basename(spec.cwd) }],
          capabilities: {
            general: { positionEncodings: ["utf-16", "utf-8"] },
            textDocument: {
              implementation: { linkSupport: true },
              references: {},
            },
          },
        },
        remainingMs(),
      )) as {
        capabilities?: {
          positionEncoding?: string;
          implementationProvider?: unknown;
          referencesProvider?: unknown;
        };
      } | null;

      const caps = initResult?.capabilities ?? {};
      encoding = caps.positionEncoding === "utf-8" ? "utf-8" : "utf-16";
      const supportedMethods = methods.filter((m) =>
        m === "implementation" ? Boolean(caps.implementationProvider) : Boolean(caps.referencesProvider),
      );

      client.notify("initialized", {});

      if (supportedMethods.length === 0) {
        return {
          mode: "syntactic_fallback",
          status: "unsupported",
          language: spec.language,
          positionEncoding: encoding,
          reason: `LSP server does not advertise ${methods.join(" or ")} capability`,
          items: [],
          rawItems: [],
        };
      }

      client.notify("textDocument/didOpen", {
        textDocument: {
          uri: fileUri,
          languageId,
          version: 1,
          text: content,
        },
      });

      const position = findSymbolIdentifierPosition(content, target.line, target.symbolName, encoding);
      const fileCache = new Map<string, readonly string[] | null>();
      const allItems: LspSemanticItem[] = [];
      const allRaw: unknown[] = [];
      let unsupportedCount = 0;
      let lastUnsupportedReason: string | null = null;

      for (const reqKind of supportedMethods) {
        const rpcMethod = reqKind === "implementation" ? "textDocument/implementation" : "textDocument/references";
        const params: Record<string, unknown> = reqKind === "references"
          ? { textDocument: { uri: fileUri }, position, context: { includeDeclaration: false } }
          : { textDocument: { uri: fileUri }, position };
        try {
          const raw = await client.request(rpcMethod, params, remainingMs());
          const rawList = Array.isArray(raw) ? raw : raw ? [raw] : [];
          allRaw.push(...rawList);
          allItems.push(
            ...normalizeLspLocations(
              raw,
              reqKind === "implementation" ? "implementation" : "reference",
              spec.cwd,
              encoding,
              fileCache,
            ),
          );
        } catch (error) {
          const classified = classifyError(error);
          if (classified.status === "unsupported" || (reqKind === "implementation" && classified.status === "error" && supportedMethods.includes("references"))) {
            unsupportedCount += 1;
            lastUnsupportedReason = classified.message;
            continue;
          }
          throw error;
        }
      }

      if (unsupportedCount === supportedMethods.length) {
        return {
          mode: "syntactic_fallback",
          status: "unsupported",
          language: spec.language,
          positionEncoding: encoding,
          reason: lastUnsupportedReason ?? "LSP server rejected requested method as unsupported",
          items: [],
          rawItems: [],
        };
      }

      return {
        mode: "lsp",
        status: "ok",
        language: spec.language,
        positionEncoding: encoding,
        reason: null,
        items: allItems,
        rawItems: allRaw,
      };
    } catch (error) {
      const classified = classifyError(error);
      if (classified.status === "timeout") graceful = false;
      return {
        mode: "syntactic_fallback",
        status: classified.status,
        language: spec.language,
        positionEncoding: encoding,
        reason: classified.message,
        items: [],
        rawItems: [],
      };
    } finally {
      await client.shutdownAndClose(graceful);
      this.#activeChildren.delete(child);
    }
  }

  dispose(): void {
    for (const child of this.#activeChildren) {
      if (child.exitCode === null && !child.killed) child.kill("SIGTERM");
    }
    this.#activeChildren.clear();
  }
}
