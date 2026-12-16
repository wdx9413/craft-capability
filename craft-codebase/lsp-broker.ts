/**
 * Lazy on-demand LSP broker for `craft-cb`.
 *
 * Spawns a language server only when deep semantic queries (polymorphic
 * interface implementations or cross-package call hierarchy) are requested,
 * reuses the warm process across queries, auto-recycles after 10 minutes of
 * inactivity, and falls back gracefully to `[syntactic]` on query timeout.
 */
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";

export const DEFAULT_LSP_IDLE_TIMEOUT_MS = 10 * 60 * 1000;
export const DEFAULT_LSP_QUERY_TIMEOUT_MS = 3_000;

export interface LspBrokerServerSpec {
  readonly language: string;
  readonly command: string;
  readonly args?: readonly string[];
  readonly cwd: string;
  readonly idleTimeoutMs?: number;
  readonly queryTimeoutMs?: number;
}

export interface LspSemanticQueryResult {
  readonly mode: "lsp" | "syntactic_fallback";
  readonly language: string;
  readonly reason: string | null;
  readonly items: readonly unknown[];
}

type LspTransport = (spec: LspBrokerServerSpec, method: string, params: Record<string, unknown>, timeoutMs: number) => Promise<unknown[]>;

interface SessionEntry {
  readonly spec: LspBrokerServerSpec;
  process: ChildProcessWithoutNullStreams | null;
  lastUsedAt: number;
  timer: ReturnType<typeof setTimeout> | null;
  nextId: number;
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

export class LazyLspBroker {
  readonly #sessions = new Map<string, SessionEntry>();
  readonly #spawnFn: (spec: LspBrokerServerSpec) => ChildProcessWithoutNullStreams;
  readonly #transport?: LspTransport;

  constructor(options: { spawn?: (spec: LspBrokerServerSpec) => ChildProcessWithoutNullStreams; transport?: LspTransport } = {}) {
    this.#spawnFn = options.spawn ?? defaultSpawn;
    this.#transport = options.transport;
  }

  /** Number of currently active warm language server sessions. */
  activeCount(): number {
    return this.#sessions.size;
  }

  private scheduleIdleRecycle(key: string, entry: SessionEntry): void {
    if (entry.timer) clearTimeout(entry.timer);
    const idleMs = Math.max(20, entry.spec.idleTimeoutMs ?? DEFAULT_LSP_IDLE_TIMEOUT_MS);
    entry.timer = setTimeout(() => {
      this.stop(key);
    }, idleMs);
    entry.timer.unref?.();
  }

  private ensureSession(spec: LspBrokerServerSpec): SessionEntry {
    const key = `${spec.language}:${spec.cwd}`;
    const existing = this.#sessions.get(key);
    if (existing) {
      existing.lastUsedAt = Date.now();
      this.scheduleIdleRecycle(key, existing);
      return existing;
    }
    const child = this.#transport ? null : this.#spawnFn(spec);
    const entry: SessionEntry = {
      spec,
      process: child,
      lastUsedAt: Date.now(),
      timer: null,
      nextId: 1,
    };
    this.#sessions.set(key, entry);
    this.scheduleIdleRecycle(key, entry);
    return entry;
  }

  /** Execute one bounded LSP semantic query; falls back to `[syntactic]` on timeout or error. */
  async query(spec: LspBrokerServerSpec, method: string, params: Record<string, unknown>): Promise<LspSemanticQueryResult> {
    const timeoutMs = Math.max(20, spec.queryTimeoutMs ?? DEFAULT_LSP_QUERY_TIMEOUT_MS);
    const entry = this.ensureSession(spec);
    const key = `${spec.language}:${spec.cwd}`;

    try {
      const items = await new Promise<unknown[]>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`LSP query timed out after ${timeoutMs}ms`)), timeoutMs);
        timer.unref?.();

        if (this.#transport) {
          this.#transport(spec, method, params, timeoutMs)
            .then((res) => { clearTimeout(timer); resolve(res); })
            .catch((err) => { clearTimeout(timer); reject(err); });
          return;
        }

        const child = entry.process!;
        const reqId = entry.nextId++;
        let buffer = Buffer.alloc(0);
        const onData = (chunk: Buffer) => {
          buffer = Buffer.concat([buffer, chunk]);
          const sep = buffer.indexOf("\r\n\r\n");
          if (sep === -1) return;
          const header = buffer.slice(0, sep).toString("ascii");
          const lenMatch = header.match(/Content-Length:\s*(\d+)/iu);
          if (!lenMatch) return;
          const len = Number(lenMatch[1]);
          if (buffer.length < sep + 4 + len) return;
          const jsonText = buffer.slice(sep + 4, sep + 4 + len).toString("utf8");
          cleanup();
          const parsed = JSON.parse(jsonText) as { result?: unknown };
          resolve(Array.isArray(parsed.result) ? parsed.result : parsed.result ? [parsed.result] : []);
        };
        const onError = (err: Error) => { cleanup(); reject(err); };
        const cleanup = () => {
          clearTimeout(timer);
          child.stdout.off("data", onData);
          child.off("error", onError);
        };
        child.stdout.on("data", onData);
        child.once("error", onError);
        child.stdin.write(encodeLspMessage({ jsonrpc: "2.0", id: reqId, method, params }));
      });

      this.scheduleIdleRecycle(key, entry);
      return { mode: "lsp", language: spec.language, reason: null, items };
    } catch (error) {
      return {
        mode: "syntactic_fallback",
        language: spec.language,
        reason: error instanceof Error ? error.message : String(error),
        items: [],
      };
    }
  }

  stop(key: string): void {
    const entry = this.#sessions.get(key);
    if (!entry) return;
    if (entry.timer) clearTimeout(entry.timer);
    if (entry.process && !entry.process.killed) entry.process.kill();
    this.#sessions.delete(key);
  }

  dispose(): void {
    for (const key of [...this.#sessions.keys()]) this.stop(key);
  }
}
