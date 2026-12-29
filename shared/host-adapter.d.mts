export interface ContextUsageReading {
  readonly pct: number | null;
  readonly tokens: number | null;
  readonly capacity: number | null;
  readonly source: string;
  readonly diagnostic: string | null;
}

export interface HostAdapter {
  readonly id: string;
  detect(input?: Record<string, unknown>, env?: Record<string, string | undefined>): boolean;
  sessionId(input?: Record<string, unknown>, env?: Record<string, string | undefined>): string;
  rolloverAction(): string;
  buildResumeCommand?(promptOneLine: string, model?: string): string;
  readContextUsage(input?: Record<string, unknown>, env?: Record<string, string | undefined>, options?: Record<string, unknown>): ContextUsageReading;
}

export function readTailJsonlUsage(
  transcriptPath: string,
  extractUsage: (entry: Record<string, unknown>) => { tokens: number; capacity: number | null } | null,
  options?: { initialBytes?: number; maxBytes?: number },
): { tokens: number | null; capacity: number | null; parseErrors: number; windowBytes: number; error: string | null };

export function registerHostAdapter(adapter: HostAdapter): void;
export function unregisterHostAdapter(id: string): boolean;
export function getHostAdapter(id: string): HostAdapter | null;
export function listHostAdapters(): HostAdapter[];
export function resolveHostAdapter(input?: Record<string, unknown>, options?: { host?: string; env?: Record<string, string | undefined> }): HostAdapter;
export function buildAllResumeCommands(promptText: string, model?: string): Record<string, string>;
