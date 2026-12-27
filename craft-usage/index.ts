export { normalizeTokens, summarizeMetering, type NormalizedTokens, type Measurement, type MeasurementState, type Metering } from './metering.ts';
export { reconcileTask } from './task.ts';
export { requestCostEvidence } from './pricing.ts';
export type {
  RequestAttribution,
  RequestMetadata,
  ContextCostEvent,
  ContextCostKind,
  CraftPlugin,
  HostLogRoots,
  HostName,
  InstructionInjection,
  PluginIdentity,
  TokenUsage,
  UnavailableReason,
  UsageRange,
  UsageRecord,
} from "./types.ts";
export {
  isCraftCodebaseServer,
  isCraftContextServer,
  normalizeModel,
  parseClaudeLine,
  parseClaudeLines,
  parseCodexLines,
  readHostLogs,
  resolveHostLogRoots,
  type ClaudeUsageBlock,
  type CodexUsageBlock,
  type HostLogs,
  type ParsedClaude,
  type ParsedCodex,
} from "./transcripts.ts";
export {
  addUsage,
  aggregateCodebaseCost,
  aggregateContextCost,
  aggregateCraftCodebase,
  aggregateCraftContext,
  aggregateInstructions,
  aggregateOverview,
  bucketKey,
  dedupeClaude,
  dedupeCodex,
  emptyTotals,
  METRIC_KEYS,
  type AggregateOptions,
  type ContextRow,
  type InstructionsRow,
  type MetricKey,
  type MetricTotals,
  type TokenRow,
} from "./aggregate.ts";
export {
  buildUsageReport,
  recordsFromLogs,
  totalTokens,
  USAGE_REPORT_SCHEMA,
  type HostCoverage,
  type MissingMetric,
  type UsageReport,
  type UsageReportInput,
} from "./report.ts";
export {
  parseAntigravityLines,
  readAntigravityLogs,
  resolveAntigravityLogRoots,
  type ParsedAntigravity,
} from "./antigravity-transcripts.ts";
export {
  DEFAULT_PRICING_TABLE,
  estimateCostUsd,
  getPricingSourceInfo,
  loadPricingTable,
  matchModelPrice,
  PRICING_NOTE,
  type ModelPricePerMillion,
  type PricingSourceInfo,
  type PricingTable,
} from "./pricing.ts";
export {
  buildGenAiOtlpPayload,
  parseOtelRecords,
  serializeOtel,
  type BuildGenAiOtlpPayloadOptions,
  type OtlpAttribute,
  type OtlpSpan,
} from "./otel.ts";
export {
  buildTraceHealthReport,
  formatTraceHealthReport,
  type PluginTraceSummary,
  type TraceHealthReport,
} from "./trace-report.ts";
export {
  collectGitReceipt,
  sanitizeRepoLabel,
  type CollectGitReceiptOptions,
  type GitReceiptSummary,
} from "./git-receipt.ts";
export {
  renderUsageHtmlReport,
  writeUsageHtmlReport,
  type HtmlFindingItem,
} from "./html-report.ts";
