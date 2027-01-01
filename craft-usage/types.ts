/**
 * Host-neutral token-usage records.
 *
 * These types are the seam between the host log readers (`transcripts.ts`) and
 * the aggregation (`aggregate.ts`). They carry no host-specific shape: the
 * readers normalise Claude and Codex logs into the same record so aggregation
 * never branches on which host produced a row.
 */

export type HostName = "claude" | "codex" | "antigravity";

/**
 * Craft plugin identities that have a dedicated usage bucket.
 *
 * `craft-context` is the legacy bucket; `craft-codebase` separates MCP calls
 * made to the craft-codebase server. Other/legacy `attributionPlugin` strings
 * are still accepted via `PluginIdentity` below.
 */
export type CraftPlugin = "craft-context" | "craft-codebase" | "craft-super-code";

/**
 * Any plugin identity found in a host log: one of the canonical Craft plugins
 * or an opaque legacy/third-party string.
 */
export type PluginIdentity = CraftPlugin | (string & {});

/**
 * Raw per-response usage. Every field is optional: a missing metric is
 * unknown (reported as `null`), never zero.
 */
export interface TokenUsage {
  readonly input_tokens?: number;
  readonly output_tokens?: number;
  readonly cache_read_tokens?: number;
  readonly cache_write_tokens?: number;
  readonly reasoning_tokens?: number;
}

export interface RequestAttribution {
  readonly task: string;
  readonly stage: string;
  readonly agent: string;
  /** Zero is the initial attempt. Absent means no retry evidence. */
  readonly retry?: number;
}

export interface RequestMetadata {
  readonly inputKind?: 'separate';
  readonly sessionKey?: string;
  /** File placement, never inferred from the model or from words in a prompt. */
  readonly logRole?: 'main' | 'subagent';
  readonly turnKey?: string;
  readonly attribution?: RequestAttribution;
  readonly provider?: string;
  readonly traceId?: string;
  readonly spanId?: string;
  readonly parentSpanId?: string;
  readonly startedAt?: string;
  readonly endedAt?: string;
  readonly durationMs?: number;
  /** Gemini candidates exclude thoughts, unlike a total output count. */
  readonly outputKind?: 'visible';
}

/**
 * One billed model response after de-duplication.
 *
 * `at` is the single attribution instant: for Claude it is the earliest
 * timestamp among the content blocks that repeat the same usage, so a response
 * can never be split across two hour/day buckets.
 */
export interface UsageRecord extends RequestMetadata {
  readonly host: HostName;
  /** Stable de-duplication key: Claude `requestRef`/`message.id`, Codex `response_id`. */
  readonly id: string;
  /** UTC ISO timestamp. */
  readonly at: string;
  /** Normalised model slug; `(unknown)` when no host record carries one. */
  readonly model: string;
  readonly usage: TokenUsage;
  /** Legacy single-attribution field, set when the response belongs to one plugin. */
  readonly plugin?: PluginIdentity;
  /**
   * All plugin identities this response was attributed to. A single response
   * that called both craft-context and craft-codebase lists both here. Absent
   * for un-attributed responses; consumers should treat `plugins` (when present)
   * as authoritative and fall back to `plugin` for legacy records.
   */
  readonly plugins?: readonly PluginIdentity[];
}

/** Which craft-context cost semantics a context event belongs to. */
export type ContextCostKind = "injection" | "tool_result";

/**
 * One context injection or tool-result backfeed observed in a host log.
 *
 * These carry CHARACTER counts, not tokens: unlike a model response there is
 * no billed usage row for them, so their token cost is estimated from chars
 * (see `AggregateOptions.charsPerToken`).
 */
export interface ContextCostEvent {
  readonly host: HostName;
  readonly at: string;
  readonly kind: ContextCostKind;
  readonly chars: number;
  /**
   * Plugin that owns this injection/tool-result. When present, the event must
   * be bucketed under that plugin (e.g. `craft-codebase`) rather than hoisted
   * into craft_context. Absent means legacy craft-context attribution.
   */
  readonly plugin?: PluginIdentity;
}

/** One instruction-file injection observed in a host log. */
export interface InstructionInjection {
  readonly host: HostName;
  readonly at: string;
  /** Absolute path of the instruction file, or a synthetic label for system instructions. */
  readonly path: string;
  /** `Project` / `AutoMem` / `System` / `Skills` … */
  readonly kind: string;
  readonly chars: number;
}

export interface HostLogRoots {
  readonly claude: readonly string[];
  readonly codex: readonly string[];
  readonly antigravity?: readonly string[];
}

export interface UsageRange {
  /** Inclusive lower bound, UTC ISO. Undefined means unbounded. */
  readonly from?: string;
  /** Inclusive upper bound, UTC ISO. Undefined means unbounded. */
  readonly to?: string;
}

/** A reader failure that must be surfaced, not silently dropped. */
export interface UnavailableReason {
  readonly host: HostName;
  readonly path: string;
  readonly reason: string;
}
