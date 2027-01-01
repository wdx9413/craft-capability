import { pipelineQuality, scoredFeedback, suggestCases } from "./memory-quality.ts";
/**
 * Unified lightweight CLI store for `craft-ctx`.
 *
 * Composes all 4 Craft Context members (`memory`, `knowledge`, `experience`,
 * `notes`) onto the shared `craft-common-ontology` 6-concept taxonomy, with:
 *   - Zero-litter storage: global (`~/.craft_data/global/`) + project
 *     (`~/.craft_data/projects/<projectId>/`) + worktree runtime
 *     (`~/.craft_data/projects/<slug>/worktrees/<wtHash>/tmp/`); NEVER writes
 *     inside a repository `.craft/` (legacy repo-local directories are read-only
 *     and only consumed during explicit `migrate-project`)
 *   - Worktree-stable `repoId` (derived from `git rev-parse --git-common-dir`) isolating same-basename repos
 *   - Pure reads: `search()`, `show()`, `history()`, and `hook.ts` NEVER mutate `index.yaml`
 *   - Local append-only event log under `runtimeTmpDir()` (`context-events.jsonl`, bounded to 4 MiB)
 *   - Atomic file writes (fsync + rename) + optimistic `expectedRevision` conflict checks +
 *     index corruption backup & deterministic rebuild
 *   - Zero-LLM local retrieval: exact path/error/symbol/scope > BM25 (CJK 2-gram + English stemming) > guarded engineering synonyms
 *     with optional injectable semantic `RetrievalPort` (`--semantic`)
 *   - Deterministic 4-redline gate + `craft-datasec` redaction + anti-replay bodyless forget tombstones
 *     shared with host-synced memory (`<CRAFT_DATA_DIR>/global/tombstones.json`)
 *   - Full self-evolution loop: `distill` (`## Decided` & `## Decisions`, verify drafts, diagnose ledger, corrections) -> `promote` (stable candidateId, independent-task evidence, `--confirm-share`) -> `use` -> `feedback` (per-entry settlement, counter-example pause & narrow/split) -> `revoke`
 */
import { recordTrace, taskSignals } from 'craft-common-base/trace';
import { collectionPaused, consumeVerifications, currentTaskScope, matchesTaskScope, sameScope, pendingFailures, recurrenceKey, retrospectiveKey, VERIFICATION_QUEUE, VERIFY_FRESHNESS_MS,
  type PendingVerification } from './verification-receipts.ts';
export { collectionPaused };
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import {
  wrapUntrustedBlock,
  sanitizeBodyForContext,
} from "../shared/untrusted.mjs";
import { fitUntrustedBlocks } from "./recall.ts";
export { fitUntrustedBlocks };
import { LocalEmbeddingPort } from "./local-retrieval.ts";
import { memoryQuality, timeBlock, validInstant } from './memory-quality.ts';
import { rejectsCredentials } from './permission-boundary.ts';
import { hostRevocationImpact, pruneHostMemories } from "./host-memory-sync.ts";
import { containsInstructionInjection } from "./context-governance.ts";
import { acquireLockDir, releaseLockDir, atomicWriteWithFsync } from "./fs-lock.ts";
import {
  addSharedTombstones,
  hashTombstoneText as hashNormalizedText,
  type SharedTombstone,
} from "./shared-tombstones.ts";
import type { RetrievalPort, RetrievalHit, RetrievalExecution } from "craft-common-base/retrieval-port";

export type { RetrievalPort, RetrievalHit, RetrievalExecution };

let cachedSqliteDb: typeof DatabaseSync | undefined;
function getSqliteDatabaseSync(): typeof DatabaseSync {
  if (!cachedSqliteDb) {
    const req = createRequire(import.meta.url);
    cachedSqliteDb = (req("node:sqlite") as { DatabaseSync: typeof DatabaseSync }).DatabaseSync;
  }
  return cachedSqliteDb;
}
import { portableRule, portableSource, recordProof, reopenProof, reviewRule } from './portable-experience.ts';
import { projectIdentity } from 'craft-common-base';
import { selectContextProject } from './project-selection.ts';
import { resolveCraftDataRoot, resolveProjectAnchor } from '../shared/project-anchor.mjs';
import { Bm25Index } from "craft-common-base/bm25";
import { loadCraftConfig } from "craft-common-base/craft-config";
import { formatPipeLine } from "craft-common-base/compact-output";
import {
  checkConceptConsistency,
  checkWriteRedlines,
  isConceptKind,
  isStaticCodeFact,
  isTransientFlake,
  type ConceptConsistencyIssue,
  type ConceptKind,
  type ThreeSectionNoteInput,
} from "craft-common-ontology";
import { Sanitizer, EXTENDED_RULES, TOKEN_PREFIX } from '@craft/capability-datasec/rules';
import { assessDistillCandidate, type DistillActionTier, type DistillConfidence } from "./context-governance.ts";

export type ContextMember = "memory" | "knowledge" | "experience" | "notes";
export type ContextScopeTier = "global" | "team" | "local";
export type ContextEntryStatus = "active" | "stale" | "superseded";
export type ContextTrustState = "draft" | "candidate" | "trial" | "active" | "paused" | "stale" | "superseded" | "forgotten";
export type ContextFeedbackOutcome = "hit" | "fail" | "misleading" | "unknown";

import { knowledgeEntries, NOTE_SUBJECTS, trustedNote, type NoteSubjectType } from 'craft-common-base/context-assets';
export type { NoteSubjectType };

export interface ContextRelation {
  readonly sourceRevision?: number;
  readonly kind: "supersedes" | "contradicts" | "supports" | "derives_from";
  readonly targetId: string;
}

interface RecoveryHints {
  readonly fileHashes?: readonly string[];
  readonly testSource?: string;
}

export interface ContextEvidenceRef extends RecoveryHints {
  readonly evidenceId: string;
  readonly taskId?: string;
  readonly targetDigest?: string;
  readonly changeDigest?: string;
  readonly caseIds?: readonly string[];
  readonly kind?: "verify" | "fail_to_pass" | "authoritative" | "user_confirmed" | "use_feedback" | "counter_example" | "legacy";
  readonly summary?: string;
  readonly recordedAt: string;
}

export interface ContextCounterExample {
  readonly id: string;
  readonly text: string;
  readonly taskId?: string;
  readonly evidenceId?: string;
  readonly revision: number;
  readonly recordedAt: string;
}

export interface ContextIndexEntry {
  readonly id: string;
  readonly revision?: number;
  readonly repoId?: string;
  readonly member: ContextMember;
  readonly concept: ConceptKind;
  readonly scopeTier: ContextScopeTier;
  readonly scopeTag: string;
  readonly tags: readonly string[];
  readonly summary: string;
  readonly verified: boolean;
  readonly status: ContextEntryStatus;
  readonly trustState?: ContextTrustState;
  readonly needsVerification?: boolean;
  readonly sourceSummary?: string;
  readonly evidenceRefs?: readonly ContextEvidenceRef[];
  readonly counterExamples?: readonly ContextCounterExample[];
  readonly hitCount: number;
  readonly failCount: number;
  readonly consecutiveFails: number;
  readonly impressionCount?: number;
  readonly alwaysTop?: boolean;
  readonly updatedAt: string;
  readonly file: string;
  readonly supersedes?: string;
  readonly supersededBy?: string;
  readonly subjectType?: NoteSubjectType;
  readonly targetPath?: string;
  readonly sourceHead?: string;
  readonly memoryTask?: string;
  readonly validFrom?: string;
  readonly expiresAt?: string;
  readonly sourceDigest?: string;
  readonly branchRef?: string;
  readonly worktreePath?: string;
  readonly scenarioKey?: string;
  readonly relations?: readonly ContextRelation[];
}

export interface ContextTombstone {
  readonly id: string;
  readonly summaryHash: string;
  readonly contentHash?: string;
  readonly forgottenAt: string;
  readonly scopeTier: ContextScopeTier;
}

export interface ContextDraftRecord {
  readonly scope?: string;
  readonly validation?: string;
  readonly invalidation?: string;
  readonly at: string;
  readonly command: string;
  readonly file: string;
  readonly errorType: string;
  readonly headline: string;
  readonly strikes: number;
  readonly taskId?: string;
  readonly evidenceId?: string;
  readonly source?: string;
}

export interface ContextStaleCandidate {
  readonly id: string;
  readonly scopeTier: ContextScopeTier;
  readonly reason: "target_missing" | "code_changed" | "branch_deleted" | "worktree_missing" | "aged_unused" | "readme_bloat" | "duplicate_summary" | "unused_impressions" | "paused_review";
  readonly detail: string;
}

export interface ContextDistillCandidate {
  readonly invalidation?: string;
  readonly fromArchive?: boolean;
  readonly candidateId: string;
  readonly source: 'retrospective' | 'verify_draft' | 'handoff_decision' | 'diagnose_root_cause' | 'user_correction';
  readonly member: ContextMember;
  readonly concept: ConceptKind;
  readonly trustState: "draft" | "candidate" | "trial";
  readonly stage?: "fact" | "knowledge";
  readonly confidence?: DistillConfidence;
  readonly actionTier?: DistillActionTier;
  readonly summary: string;
  readonly conclusion: string;
  readonly boundary: string;
  readonly verification: string;
  readonly detail: string;
  readonly targetScope: ContextScopeTier;
  readonly scopeTag: string;
  readonly tags: readonly string[];
  readonly scenarioKey?: string;
  readonly targetPath?: string;
  readonly evidenceRefs: readonly ContextEvidenceRef[];
  readonly evidenceCount: number;
  readonly missingConditions: readonly string[];
  readonly conflictIds: readonly string[];
  readonly suggestedCommand: string;
}

export interface ContextDistillResult {
  readonly count: number;
  readonly candidates: readonly ContextDistillCandidate[];
  readonly skippedTombstoned: number;
}

export interface ContextRegressionCaseDraft {
  readonly entryId: string;
  readonly revision: number;
  readonly triggerCondition: string;
  readonly positiveCase: string;
  readonly negativeCase: string;
  readonly rollbackMethod: string;
}

export interface ContextPromoteInput {
  readonly confirmedByUser?: boolean;
  readonly candidateId?: string;
  readonly entryId?: string;
  readonly scopeTier?: ContextScopeTier;
  readonly confirmShare?: boolean;
  readonly expectedRevision?: number;
  readonly conclusion?: string;
  readonly boundary?: string;
  readonly verification?: string;
  readonly taskId?: string;
  readonly evidenceId?: string;
  readonly action?: "create" | "update" | "supersede";
  readonly targetId?: string;
  readonly nowIso?: string;
}

export interface ContextPromoteResult {
  readonly ok: boolean;
  readonly status: "promoted" | "confirmation_required" | "conflict_paused" | "revision_conflict" | "insufficient_evidence" | "rejected";
  readonly entry?: ContextIndexEntry;
  readonly missingConditions?: readonly string[];
  readonly conflictIds?: readonly string[];
  readonly regressionCaseDraft?: ContextRegressionCaseDraft;
  readonly message: string;
}

export interface ContextMaintainResult {
  readonly ok: boolean;
  readonly applied: boolean;
  readonly activeCount: number;
  readonly staleCount: number;
  readonly staleCandidates: readonly ContextStaleCandidate[];
  readonly demotedIds: readonly string[];
  readonly consistencyIssues: readonly ConceptConsistencyIssue[];
  readonly pendingDrafts: readonly ContextDraftRecord[];
  readonly autoReconciledFeedback?: number;
}

export interface ContextSearchResult {
  readonly entry: ContextIndexEntry;
  readonly body: string;
  readonly score: number;
  readonly hitReason: readonly string[];
}

export interface ContextSearchResponse {
  readonly automaticReason?: 'no_active' | 'out_of_scope' | 'needs_review' | 'seen' | 'no_match' | 'filtered' | 'matched' | 'scan_budget';
  readonly scanTruncated?: boolean;
  readonly items: readonly ContextSearchResult[];
  readonly globalAccessible: boolean;
  readonly note: string | null;
  readonly synonymsEnabled: boolean;
  readonly recallId?: string;
  readonly retrieval_mode?: 'lexical' | 'semantic';
  readonly semantic_fallback_reason?: 'provider_unconfigured' | 'provider_unavailable';
  readonly retrievalMode?: "lexical" | "semantic";
  readonly semanticFallbackReason?: "provider_unconfigured" | "provider_unavailable";
}

interface SearchOptions {
  automatic?: { seen: ReadonlySet<string>; visible: readonly string[]; globalOnly: boolean };
  ranking?: 'weighted' | 'bm25';
  scopeTags?: readonly string[];
  currentPath?: string;
  limit?: number;
  includeStale?: boolean;
  includeDrafts?: boolean;
  allProjects?: boolean;
  errorKey?: string;
  taskId?: string;
  noSynonyms?: boolean;
  recordRecall?: boolean;
  reconciled?: boolean;
  previewOnly?: boolean;
  nowMs?: number;
  semantic?: boolean;
}

type RetrievalResult = Awaited<ReturnType<RetrievalPort['search']>>;

const verifiedInternally = Symbol('verified by promotion workflow');
const promotedRetrospective = Symbol('promoted retrospective candidate ID');
type RecoveryTarget = { targetDigest: string; changeDigest: string };
const recoveryProof = Symbol('matched recovery receipt');
export interface ContextUpsertInput {
  readonly [verifiedInternally]?: true;
  readonly [promotedRetrospective]?: string;
  readonly [recoveryProof]?: RecoveryTarget & RecoveryHints & { caseIds: string[] };
  readonly confirmedByUser?: boolean;
  readonly confirmShare?: boolean;
  readonly validFrom?: string;
  readonly expiresAt?: string;
  readonly member: ContextMember;
  readonly concept: ConceptKind;
  readonly scopeTier: ContextScopeTier;
  readonly scopeTag: string;
  readonly tags: readonly string[];
  readonly summary: string;
  readonly sections: ThreeSectionNoteInput;
  readonly verified: boolean;
  readonly draft?: boolean;
  readonly trustState?: ContextTrustState;
  readonly expectedRevision?: number;
  readonly sourceSummary?: string;
  readonly evidenceId?: string;
  readonly taskId?: string;
  readonly counterExample?: string;
  readonly action?: "create" | "update" | "supersede";
  readonly targetId?: string;
  readonly forceNew?: boolean;
  readonly nowIso?: string;
  readonly subjectType?: NoteSubjectType;
  readonly targetPath?: string;
  readonly branchRef?: string;
  readonly worktreePath?: string;
  readonly scenarioKey?: string;
  readonly alwaysTop?: boolean;
  readonly relations?: readonly ContextRelation[];
}

export interface ContextUpsertResponse {
  readonly ok: boolean;
  readonly status: "created" | "updated" | "superseded" | "duplicate_check_required" | "revision_conflict" | "rejected";
  readonly entry?: ContextIndexEntry;
  readonly similar?: readonly ContextIndexEntry[];
  readonly violations?: readonly { code: string; message: string }[];
  readonly warnings?: readonly ConceptConsistencyIssue[];
  readonly consumedDrafts?: number;
  readonly message: string;
}

function fileSetDigest(root: string, files: readonly string[], useId: string) {
  if (files.length < 2 || files.length > 32) return;
  const seen = new Set<string>();
  const hashes = [];
  const base = fs.realpathSync.native(root);
  for (const file of files) {
    const target = path.resolve(base, file);
    const stat = fs.lstatSync(target, {throwIfNoEntry:false});
    // Reject links before expanding Windows short names. Deduplicate by the physical name.
    if (!stat?.isFile() || stat.nlink !== 1 || fs.realpathSync(target) !== target) return;
    const physical = fs.realpathSync.native(target);
    if (!physical.startsWith(base + path.sep) || seen.has(physical) || collectionPaused(path.dirname(physical))) return;
    seen.add(physical);
    const digest = sourceDigest(base, physical);
    if (!digest) return;
    hashes.push(digest);
  }
  return createHash('sha256').update(JSON.stringify([useId, hashes.sort()])).digest('hex');
}

export interface ContextUseInput {
  readonly host?: string;
  readonly preserve?: readonly string[];
  readonly id: string;
  readonly taskId: string;
  readonly actionId: string;
  readonly revision?: number;
  readonly recallId?: string;
  readonly sessionId?: string;
  readonly nowIso?: string;
}

export interface ContextUseResult {
  readonly recallId?: string;
  readonly ok: boolean;
  readonly useId?: string;
  readonly entryId?: string;
  readonly revision?: number;
  readonly taskId?: string;
  readonly actionId?: string;
  readonly message: string;
}

const boundVerification = Symbol('bound test receipt');
export interface ContextFeedbackOptions {
  readonly [boundVerification]?: 'tests' | 'assertions';
  readonly [recoveryProof]?: RecoveryTarget;
  readonly taskId?: string;
  readonly useId?: string;
  readonly evidenceId?: string;
  readonly counterExample?: string;
  readonly narrowBoundary?: string;
  readonly splitScenario?: {
    readonly summary: string;
    readonly conclusion: string;
    readonly boundary: string;
    readonly verification: string;
    readonly tags?: readonly string[];
  };
  readonly revision?: number;
  readonly source?: "direct" | "use" | "session" | "verify";
}

export interface ContextFeedbackResult {
  readonly ok: boolean;
  readonly skipped?: boolean;
  readonly eventId?: string;
  readonly entry?: ContextIndexEntry;
  readonly demoted: boolean;
  readonly paused?: boolean;
  readonly promotionEligible?: boolean;
  readonly affectedDerivedIds?: readonly string[];
  readonly splitEntry?: ContextIndexEntry;
  readonly message: string;
}

export interface SessionFeedbackResult {
  readonly scoredUse?: string;
  readonly scoredOutcome?: string;
  readonly ok: boolean;
  readonly skipped: boolean;
  readonly results: readonly { id: string; ok: boolean; demoted: boolean; paused?: boolean; skipped?: boolean; message: string }[];
  readonly message: string;
}

function invalidFeedbackSelection(message: string): SessionFeedbackResult {
  return { ok: false, skipped: true, results: [], message: `FEEDBACK | ${message}` };
}

function emptyFeedbackSelection(ids?: readonly string[]) {
  return ids !== undefined && (!ids.length || ids.some(id => !id.trim()));
}

export interface ContextShowResult {
  readonly ok: boolean;
  readonly entry?: ContextIndexEntry;
  readonly body?: string;
  readonly message: string;
}

export interface ContextHistoryResult {
  readonly ok: boolean;
  readonly entry?: ContextIndexEntry;
  readonly revisions: readonly ContextLocalEvent[];
  readonly uses: readonly ContextLocalEvent[];
  readonly feedbacks: readonly ContextLocalEvent[];
  readonly revokes: readonly ContextLocalEvent[];
  readonly incomingRelations: readonly { fromId: string; kind: ContextRelation["kind"] }[];
  readonly message: string;
}

export interface ContextRevokeResult {
  readonly ok: boolean;
  readonly entry?: ContextIndexEntry;
  readonly revokedEventId?: string;
  readonly message: string;
}

export interface ContextForgetResult {
  readonly ok: boolean;
  readonly applied: boolean;
  readonly targetId: string;
  readonly scopeTier?: ContextScopeTier;
  readonly derivedIds: readonly string[];
  readonly affectedIds: readonly string[];
  readonly tombstoneHashes?: readonly string[];
  readonly eventCount: number;
  readonly message: string;
}

export interface ContextMigrateResult {
  readonly planned: number;
  readonly manifest: readonly { id: string; member: ContextMember; scope: string; sha256: string }[];
  readonly imported: number;
  readonly skipped: number;
  readonly failed: number;
  readonly snapshotPath: string | null;
  readonly sources: readonly string[];
}

export interface ContextLocalEvent {
  readonly planDigest?: string;
  readonly branchDigest?: string;
  readonly priorTrustState?: ContextTrustState;
  readonly eventId: string;
  readonly baseline?: { pass: boolean; evidence: string };
  readonly workflowState?: 'passed' | 'failed' | 'enabled' | 'disabled';
  readonly visibility?: string;
  readonly storeBodyHashes?: readonly string[];
  readonly pointers?: readonly string[];
  readonly fileDigest?: string;
  readonly type: 'attention' | 'file-check' | 'visibility' | 'workflow' | 'recall' | 'display' | 'use' | 'use-link' | 'feedback' | 'revoke' | 'revision';
  readonly at: string;
  readonly recallId?: string;
  readonly useId?: string;
  readonly taskId?: string;
  readonly sessionId?: string;
  readonly actionId?: string;
  readonly entryId?: string;
  readonly revision?: number;
  readonly query?: string;
  readonly host?: string;
  readonly truncated?: boolean;
  readonly entries?: readonly { id: string; revision: number }[];
  readonly hostBodyHashes?: readonly string[];
  readonly outcome?: ContextFeedbackOutcome;
  readonly verification?: 'tests' | 'assertions';
  readonly supplemental?: boolean;
  readonly recoveryProof?: RecoveryTarget;
  readonly evidenceId?: string;
  readonly counterExample?: string;
  readonly source?: "direct" | "use" | "session" | "verify";
  readonly revokedEventId?: string;
  readonly action?: "create" | "update" | "supersede" | "promote" | "narrow";
  readonly summary?: string;
  readonly boundary?: string;
  readonly sourceSummary?: string;
}

interface SessionReceipt {
  recallId?: string;
  at?: string;
  taskId?: string;
  query?: string;
  injectedIds?: unknown;
  entries?: Array<{ id: string; revision: number }>;
  hostBodyHashes?: string[];
  consumed?: boolean;
  settledIds?: Record<string, { outcome: string; at: string; eventId?: string; revision?: number }>;
  feedbackOutcome?: string;
  feedbackIds?: string[];
  feedbackAt?: string;
}

interface DistillState {
  seenFingerprints: Record<string, string>;
  rejectedIds: string[];
  promotedIds: Record<string, string>;
  candidates: Record<string, ContextDistillCandidate>;
}

const VALID_MEMBERS = new Set<ContextMember>(["memory", "knowledge", "experience", "notes"]);

/**
 * Curated ~25-group engineering synonym map for zero-LLM bilingual recall.
 * Synonyms are always downweighted relative to exact/primary BM25 matches and
 * preserve `hitReason` so callers can inspect or disable them (`--no-synonyms`).
 */
export const ENGINEERING_SYNONYM_GROUPS: Readonly<Record<string, readonly string[]>> = {
  auth: ["auth", "authentication", "authorization", "oauth", "jwt", "token", "鉴权", "认证", "授权", "登录态"],
  test: ["test", "unittest", "pytest", "vitest", "jest", "junit", "单测", "测试", "单元测试", "用例"],
  build: ["build", "compile", "bundle", "webpack", "vite", "gradle", "maven", "构建", "编译", "打包"],
  cache: ["cache", "redis", "memo", "ttl", "缓存", "过期缓存"],
  migration: ["migration", "migrate", "ddl", "schema", "alter", "迁移", "表结构"],
  perf: ["perf", "performance", "latency", "slow", "oom", "gc", "性能", "慢查询", "延迟", "内存溢出"],
  db: ["db", "database", "sql", "mysql", "postgres", "sqlite", "数据库", "查库", "锁表"],
  tx: ["tx", "transaction", "transactional", "rollback", "事务", "回滚"],
  git: ["git", "worktree", "branch", "commit", "merge", "rebase", "分支", "提交", "合并", "工作树"],
  stage: ["staged", "staging", "暂存", "暂存区"],
  untracked: ["untracked", "workspace", "working-tree", "未跟踪", "工作区"],
  fingerprint: ["fingerprint", "digest", "hash", "checksum", "指纹", "摘要", "哈希"],
  docker: ["docker", "container", "colima", "k8s", "kubernetes", "容器", "镜像"],
  lock: ["lock", "deadlock", "mutex", "contention", "busy_timeout", "死锁", "锁冲突", "锁超时"],
  config: ["config", "env", "dotenv", "yaml", "settings", "配置", "环境变量"],
  log: ["log", "logging", "trace", "stacktrace", "日志", "堆栈", "链路"],
  error: ["error", "exception", "panic", "crash", "fail", "bug", "报错", "异常", "故障", "失败"],
  lint: ["lint", "eslint", "prettier", "typecheck", "tsc", "静态检查", "类型检查"],
  ci: ["ci", "pipeline", "workflow", "流水线", "持续集成"],
  security: ["security", "secret", "credential", "redact", "pii", "安全", "脱敏", "凭据", "密钥"],
  api: ["api", "endpoint", "route", "rest", "grpc", "graphql", "接口", "路由", "契约"],
  async: ["async", "concurrent", "race", "parallel", "thread", "并发", "竞态", "异步"],
  dep: ["dependency", "deps", "package", "pnpm", "npm", "yarn", "lockfile", "依赖", "锁文件"],
  coverage: ["coverage", "jacoco", "istanbul", "覆盖率"],
  review: ["review", "audit", "gate", "verify", "验收", "评审", "门禁", "校验"],
};

const SYNONYM_TERM_TO_GROUPS = (() => {
  const map = new Map<string, string[]>();
  for (const [group, terms] of Object.entries(ENGINEERING_SYNONYM_GROUPS)) {
    for (const raw of terms) {
      const term = raw.toLowerCase();
      const list = map.get(term) ?? [];
      list.push(group);
      map.set(term, list);
    }
  }
  return map;
})();

export function normalizeFact(value: string) {
  return value.normalize('NFKC').toLowerCase().replace(/[\s\p{Cf}]+/gu,'').replace(/[。.!！]+$/u,'');
}

function sanitizeNoteText(text: string): string {
  const sanitizer = new Sanitizer(EXTENDED_RULES, (name) => `[REDACTED_${name.toUpperCase()}]`);
  return sanitizer.text(text);
}

function portableText(summary: string, body: string) {
  const text = summary + '\n' + body;
  return !containsInstructionInjection(text) && !rejectsCredentials(text).rejected
    && !text.includes('[' + TOKEN_PREFIX) && !/\[REDACTED(?:_|\])/u.test(text) && sanitizeNoteText(text) === text;
}

// The CLI resolves the project root, while a host may preserve a path such
// as /var on macOS. Keep the recorded path and compare existing directories.
function sameWorktree(root: string, value: string): boolean {
  const resolved = path.resolve(root, value);
  if (resolved === root) return true;
  try { return fs.realpathSync(resolved) === fs.realpathSync(root); } catch { return false; }
}

function sourceDigest(root: string, target: string): string | undefined {
  try {
    const base = fs.realpathSync(root);
    const file = fs.realpathSync(path.resolve(base, target));
    if (!file.startsWith(base + path.sep)) return undefined;
    const stat = fs.statSync(file);
    if (!stat.isFile() || stat.size > 2_000_000) return undefined;
    return createHash('sha256').update(fs.readFileSync(file)).digest('hex');
  } catch { return undefined; }
}

function checkKey(commands: unknown, compact = false) {
  if (!Array.isArray(commands) || commands.length !== 1 || typeof commands[0] !== 'string'
      || !commands[0].trim()) return;
  return compact ? 'check_' + commands[0].slice(0,12) : makeShortId('check', commands[0]);
}

function behavioralReceipt(run: { checks?: { behavior?: string; tests?: string } }) {
  return run.checks === undefined || (run.checks?.behavior === 'pass' && run.checks.tests === 'pass');
}

export interface VerifyReceipt {
  branch?: string;
  planHash?: string;
  planVersion?: number;
  at?: unknown;
  taskId?: unknown;
  ctxSessionIds?: unknown;
  ctxUseId?: string;
  checks?: { behavior?: string; tests?: string };
  ok?: unknown;
  status?: string;
  exitCode?: number;
  antiGaming?: boolean;
  mutatedDuringRun?: boolean;
  diffHash?: string;
  implementationDigest?: string;
  baseSha?: string;
  beforeDigest?: string;
  afterDigest?: string;
  commands?: unknown;
  testCommands?: string[];
  executed?: Array<{ command: string; kind: string; status: string; exitCode: number; caseIds?: string[]; testSource?: string }>;
  assertionEvidence?: Array<{ reason: string; expected: number; missing: number }>;
  signature?: { file?: string; errorType?: string; headline?: string };
  evidenceId?: unknown;
  recoveredFromFailure?: boolean;
  recovery?: { evidenceId: string; commandHash: string; caseIds: string[] };
}

function ranRecoveryCases(run: VerifyReceipt, caseIds: readonly string[] | undefined) {
  const commands = run.ok ? run.testCommands : run.commands;
  if (!Array.isArray(commands) || !Array.isArray(run.executed) || !Array.isArray(caseIds) || !caseIds.length
      || !caseIds.every(id => typeof id === 'string' && /^[a-f0-9]{16}$/u.test(id))) return false;
  const test = run.executed.find(row => row?.kind === 'tests' && row.command === commands[0] && row.status === run.status);
  if (!Array.isArray(test?.caseIds) || test.exitCode !== run.exitCode || run.checks?.tests !== run.status) return false;
  const observed = new Set(test.caseIds);
  return run.ok ? caseIds.every(id => observed.has(id)) : caseIds.some(id => observed.has(id));
}

// A different task or timestamp cannot make the same baseline and diff independent.
function recoveryTarget(run: VerifyReceipt, caseIds: readonly string[] | undefined): RecoveryTarget | undefined {
  if (run.exitCode !== 0 || typeof run.baseSha !== 'string' || !run.baseSha.trim()
      || (run.beforeDigest !== undefined && run.beforeDigest !== run.diffHash)
      || (run.afterDigest !== undefined && run.afterDigest !== run.diffHash)
      || !Array.isArray(run.assertionEvidence) || !run.assertionEvidence.length
      || !run.assertionEvidence.every(p => p?.reason === 'verified' && p.expected > 0 && p.missing === 0)
      || !ranRecoveryCases(run, caseIds)) return;
  // The workspace diff also changes with staging or unrelated files. Count only exercised source changes.
  if (typeof run.implementationDigest !== 'string' || !/^[\da-f]{64}$/u.test(run.implementationDigest)) return;
  const changeDigest = createHash('sha256').update(JSON.stringify([run.baseSha, run.diffHash])).digest('hex');
  return { targetDigest: run.implementationDigest, changeDigest };
}

function verifiedRunId(run: VerifyReceipt) {
  if (!behavioralReceipt(run) || run.ok !== true || run.status !== 'pass' || run.antiGaming !== true || run.mutatedDuringRun !== false
      || typeof run.at !== 'string' || typeof run.diffHash !== 'string' || !run.diffHash.trim() || !Array.isArray(run.testCommands)
      || !run.testCommands.length || !run.testCommands.every(cmd => typeof cmd === 'string' && cmd.trim())) return;
  const age = Date.now() - Date.parse(run.at);
  if (!(age >= 0 && age <= VERIFY_FRESHNESS_MS)) return;
  return makeShortId('verify', JSON.stringify([run.at, run.diffHash, run.testCommands]));
}

const recoveryGuidance = new Map([
  ['AssertionError', '断言失败时保留实际值与预期值，修复后重跑原断言并检查边界输入'],
  ['TypeError', '类型错误时保留触发输入，修复后用同一入口验证类型和空值边界'],
  ['ReferenceError', '引用错误时保留原加载顺序，再从干净进程验证依赖初始化'],
]);

// Recovery templates share generic text. Use the producer's case identity and
// local filename fingerprints for matching, never the original command or log.
function recoveryMatch(entry: ContextIndexEntry, body: string, query: string, automatic: boolean) {
  const origin = entry.evidenceRefs?.find(ref => ref.kind === 'fail_to_pass');
  const tokens = new Set([query, ...query.match(/[\w-]+(?:\.[\w-]+)*/gu) ?? []]);
  for (const token of tokens) {
    if (origin?.fileHashes?.includes(hashNormalizedText(token))) return 'recovery_file';
    if (origin?.testSource) {
      const id = createHash('sha256').update(JSON.stringify([origin.testSource, token])).digest('hex').slice(0, 16);
      if (origin.caseIds?.includes(id)) return 'recovery_case';
    }
  }
  // The fixed guidance also identifies a known error category in older entries.
  for (const [type, guidance] of recoveryGuidance) {
    if (body.includes(guidance) && (tokens.has(type) || query.includes(guidance.split('时')[0]))) return 'recovery_error';
  }
  if (/回归(?:验证|测试|用例)/u.test(query) || (!automatic && (entry.summary.includes(query) ||
      body.includes(query) || entry.scenarioKey?.includes(query)))) return 'recovery_topic';
}

function makeShortId(prefix: string, seed: string): string {
  return `${prefix}_${createHash("sha256").update(seed).digest("hex").slice(0, 12)}`;
}

function draftSummary(headline: string) {
  return sanitizeNoteText(headline).replace(/"/gu, "'").trim().slice(0, 100);
}

function legacyDraftEvidenceId(draft: ContextDraftRecord, source: string, summary?: string) {
  return draft.evidenceId ?? makeShortId('ev', `${source}|${draft.file}|${draft.command}|${draft.at}|${summary ?? draftSummary(draft.headline)}`);
}

function retrospectiveCandidateId(draft: Partial<ContextDraftRecord>) {
  return makeShortId('cand', retrospectiveKey(draft));
}

function recoverySummary(candidateId: string) {
  return `回归验证已从失败恢复，复用前请核对触发条件（${candidateId}）`;
}

function atomicWriteFileSync(filePath: string, content: string): void {
  atomicWriteWithFsync(filePath, content);
}

const MAX_EVENT_LOG_BYTES = 4 * 1024 * 1024;
// Reserve time for dependency checks and other hooks. Valid 300-character notes
// fit comfortably with their front matter. Skip oversized files on the prompt path.
const AUTO_SCAN_MS = 1_500;
const AUTO_NOTE_BYTES = 16 * 1024;
const MAX_EVENT_LOG_KEEP_BYTES = 2 * 1024 * 1024;
const REVIEW_OWNER_UNSUPPORTED = process.platform === "win32" && process.getuid === undefined;

/** Compute worktree-stable repository identity and canonical repo name. */
export function computeRepoIdentity(repoRoot: string): { repoId: string; repoName: string; defaultRepoScope: string; gitCommonDir?: string } {
  const resolved = path.resolve(repoRoot);
  const res = spawnSync("git", ["rev-parse", "--git-common-dir"], {
    cwd: resolved,
    encoding: "utf8",
    timeout: 3_000,
    windowsHide: true,
  });
  let identityPath = resolved;
  let repoName = path.basename(resolved);
  if (res.status === 0 && res.stdout.trim()) {
    const commonDir = path.resolve(resolved, res.stdout.trim());
    identityPath = commonDir;
    repoName = path.basename(commonDir) === ".git" ? path.basename(path.dirname(commonDir)) : path.basename(commonDir);
  }
  try {
    // Use the same physical Windows path as project selection, including 8.3 aliases.
    identityPath = fs.realpathSync.native(identityPath);
  } catch {
    // keep resolved path if symlink resolution fails
  }
  const repoId = makeShortId("repo", identityPath);
  return { repoId, repoName, gitCommonDir: res.status===0 ? identityPath : undefined, defaultRepoScope: `repo/${repoName.toLowerCase()}` };
}

/** Lightweight zero-LLM English suffix stemmer preserving original tokens. */
export function stemEnglishWord(word: string): string {
  const lower = word.toLowerCase();
  if (lower.length < 4 || !/^[a-z]+$/u.test(lower)) return lower;
  if (lower.endsWith("ies") && lower.length > 4) return `${lower.slice(0, -3)}y`;
  if (lower.endsWith("ing") && lower.length > 5) return lower.slice(0, -3);
  if (lower.endsWith("ed") && lower.length > 4) return lower.slice(0, -2);
  if (lower.endsWith("es") && lower.length > 4) return lower.slice(0, -2);
  if (lower.endsWith("s") && !lower.endsWith("ss") && lower.length > 3) return lower.slice(0, -1);
  return lower;
}

/** Expand text with CJK 2-grams and English stems while preserving original terms. */
export function expandPrimaryText(text: string): string {
  const parts: string[] = [text];
  const asciiWords = text.toLowerCase().match(/[a-z]{4,}/gu) ?? [];
  for (const w of asciiWords) {
    const stem = stemEnglishWord(w);
    if (stem !== w) parts.push(stem);
  }
  const hanRuns = text.match(/\p{Script=Han}{2,}/gu) ?? [];
  for (const run of hanRuns) {
    for (let i = 0; i < run.length - 1; i += 1) {
      parts.push(run.slice(i, i + 2));
    }
  }
  return parts.join(" ");
}

/** Detect matching engineering synonym groups for downweighted recall expansion. */
export function detectSynonymGroups(text: string, disabledGroups?: ReadonlySet<string>): string[] {
  const lower = text.toLowerCase();
  const matched = new Set<string>();
  const words = lower.match(/[a-z0-9_-]+/gu) ?? [];
  for (const w of words) {
    const direct = SYNONYM_TERM_TO_GROUPS.get(w);
    if (direct) {
      for (const g of direct) {
        if (!disabledGroups?.has(g)) matched.add(g);
      }
    }
    const stemmed = stemEnglishWord(w);
    if (stemmed !== w) {
      const fromStem = SYNONYM_TERM_TO_GROUPS.get(stemmed);
      if (fromStem) {
        for (const g of fromStem) {
          if (!disabledGroups?.has(g)) matched.add(g);
        }
      }
    }
  }
  for (const [group, terms] of Object.entries(ENGINEERING_SYNONYM_GROUPS)) {
    if (disabledGroups?.has(group) || matched.has(group)) continue;
    for (const term of terms) {
      if (/\p{Script=Han}/u.test(term) && lower.includes(term)) {
        matched.add(group);
        break;
      }
    }
  }
  return [...matched].sort();
}

function extractQuerySymbols(query: string): string[] {
  const raw = query.match(/(?:@[A-Za-z_]\w*|[A-Za-z_][\w.-]*[/_.:-][\w./:-]+|[a-z]+(?:[A-Z][a-z0-9]+)+|[A-Z]{2,}[0-9]{2,}|[A-Za-z]+_[A-Za-z0-9_]+)/gu) ?? [];
  return [...new Set(raw.map((s) => s.toLowerCase()))];
}

function normalizeEntry(raw: ContextIndexEntry): ContextIndexEntry {
  const revision = typeof raw.revision === "number" && raw.revision >= 1 ? raw.revision : 1;
  const trustState: ContextTrustState = raw.trustState
    ?? (raw.status === "superseded" ? "superseded" : raw.status === "stale" ? "stale" : "active");
  const hasProvenance = Boolean(raw.sourceSummary || raw.evidenceRefs?.length || raw.sourceDigest ||
    raw.relations?.some(r => r.kind === 'derives_from' && r.sourceRevision));
  const needsVerification = raw.needsVerification !== undefined ? raw.needsVerification : !hasProvenance;
  return {
    ...raw,
    revision,
    trustState,
    needsVerification,
  };
}

function serializeIndexYaml(entries: readonly ContextIndexEntry[]): string {
  const header = "# craft-ctx compact index (one logical record per entry, generated deterministically)\nentries:\n";
  if (entries.length === 0) return `${header}  []\n`;
  const lines: string[] = [header.trimEnd()];
  for (const e of entries) {
    lines.push(`  - ${JSON.stringify(e)}`);
  }
  return `${lines.join("\n")}\n`;
}

function parseIndexYamlStrict(raw: string): { ok: true; entries: ContextIndexEntry[] } | { ok: false; error: string } {
  const normalized = raw.replace(/\r\n/gu, "\n");
  const lines = normalized.split("\n");
  let sawEntriesHeader = false;
  const entries: ContextIndexEntry[] = [];
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    if (trimmed === "entries:") {
      sawEntriesHeader = true;
      continue;
    }
    if (!sawEntriesHeader) {
      return { ok: false, error: `unexpected line before entries header: ${trimmed.slice(0, 40)}` };
    }
    if (trimmed === "[]") continue;
    if (!trimmed.startsWith("- ")) {
      return { ok: false, error: `malformed index line: ${trimmed.slice(0, 40)}` };
    }
    try {
      const parsed = JSON.parse(trimmed.slice(2)) as Partial<ContextIndexEntry>;
      if (!parsed || typeof parsed !== "object" || typeof parsed.id !== "string" || typeof parsed.member !== "string" || typeof parsed.summary !== "string") {
        return { ok: false, error: "index record missing required fields (id, member, summary)" };
      }
      entries.push(parsed as ContextIndexEntry);
    } catch {
      return { ok: false, error: `invalid JSON in index record: ${trimmed.slice(0, 40)}` };
    }
  }
  if (!sawEntriesHeader) {
    return { ok: false, error: "missing entries: header" };
  }
  return { ok: true, entries };
}

function freshnessFactor(updatedAt: string, nowMs: number): number {
  const ts = Date.parse(updatedAt);
  if (!Number.isFinite(ts)) return 0.7;
  const ageDays = Math.max(0, (nowMs - ts) / 86_400_000);
  return Math.max(0.35, Math.pow(0.5, ageDays / 90));
}

function readGitHeadShort(repoRoot: string): string | undefined {
  const res = spawnSync("git", ["rev-parse", "--short", "HEAD"], {
    cwd: repoRoot,
    encoding: "utf8",
    timeout: 3_000,
    windowsHide: true,
  });
  return res.status === 0 ? res.stdout.trim() : undefined;
}

function hasGitPathChanged(repoRoot: string, fromHead: string, targetPath: string): boolean {
  const res = spawnSync("git", ["diff", "--name-only", `${fromHead}..HEAD`, "--", targetPath], {
    cwd: repoRoot,
    encoding: "utf8",
    timeout: 3_000,
    windowsHide: true,
  });
  return res.status === 0 && res.stdout.trim().length > 0;
}

function isGitRepository(repoRoot: string): boolean {
  const res = spawnSync("git", ["rev-parse", "--is-inside-work-tree"], {
    cwd: repoRoot,
    encoding: "utf8",
    timeout: 3_000,
    windowsHide: true,
  });
  return res.status === 0 && res.stdout.trim() === "true";
}

function doesGitBranchExist(repoRoot: string, branchRef: string): boolean {
  for (const ref of [`refs/heads/${branchRef}`, `refs/remotes/origin/${branchRef}`]) {
    const res = spawnSync("git", ["show-ref", "--verify", "--quiet", ref], {
      cwd: repoRoot,
      encoding: "utf8",
      timeout: 3_000,
      windowsHide: true,
    });
    if (res.status === 0) return true;
  }
  return false;
}

function extractConclusionLine(body: string): string {
  const match = /^做法结论[：:]\s*(.+)$/mu.exec(body);
  return match ? match[1]!.trim() : "";
}

function replaceBoundaryLine(body: string, newBoundary: string): string {
  if (/^触发边界[：:]\s*.+$/mu.test(body)) {
    return body.replace(/^触发边界[：:]\s*.+$/mu, `触发边界：${newBoundary}`);
  }
  return `${body}\n触发边界：${newBoundary}`;
}

// A lookup or a display does not tell us whether the advice helped.
function feedbackFactor(entry: ContextIndexEntry): number {
  const positive = Math.min(0.4, entry.hitCount * 0.05);
  const penalty = Math.min(0.6, entry.failCount * 0.25);
  return 1 + positive - penalty;
}

function distinctTaskEvidenceCount(refs: readonly ContextEvidenceRef[] | undefined): number {
  if (!refs || refs.length === 0) return 0;
  const keys = new Set<string>();
  for (const r of refs) {
    if (r.kind === "counter_example") continue;
    keys.add(r.taskId ? 'task:' + r.taskId : 'ev:' + r.evidenceId);
  }
  return keys.size;
}

function promotionEvidenceCount(entry: ContextIndexEntry, refs = entry.evidenceRefs): number {
  if (!entry.scenarioKey?.startsWith('recovery:')) return distinctTaskEvidenceCount(refs?.filter(r => r.taskId && r.evidenceId));
  const origin = refs?.find(ref => ref.kind === 'fail_to_pass');
  if (!origin?.targetDigest || !origin.changeDigest || !origin.taskId || !origin.caseIds?.length) return 0;
  const adopted = refs?.filter(ref => ref.kind === 'use_feedback' && ref.taskId && ref.taskId !== origin.taskId
    && ref.targetDigest && ref.targetDigest !== origin.targetDigest && ref.changeDigest
    && ref.changeDigest !== origin.changeDigest && ref.evidenceId !== origin.evidenceId);
  return 1 + distinctTaskEvidenceCount(adopted);
}

function parseNoteFrontmatter(raw: string): { meta: Record<string, string>; body: string } {
  const norm = raw.replace(/\r\n/gu, "\n");
  if (!norm.startsWith("---\n")) return { meta: {}, body: norm.trim() };
  const endIdx = norm.indexOf("\n---\n", 4);
  if (endIdx === -1) return { meta: {}, body: norm.trim() };
  const header = norm.slice(4, endIdx);
  const body = norm.slice(endIdx + 5).trim();
  const meta: Record<string, string> = {};
  for (const line of header.split("\n")) {
    const colon = line.indexOf(":");
    if (colon === -1) continue;
    meta[line.slice(0, colon).trim()] = line.slice(colon + 1).trim();
  }
  return { meta, body };
}

export class CraftContextStore {
  private readonly preventRepair: boolean;
  readonly repoRoot: string;
  private readonly legacyRepoId: string;
  private readonly worktreeId?: string;
  private readonly repositoryId?: string;
  private readonly projectDir?: string;
  private readonly runtime: ReturnType<typeof resolveProjectAnchor>;
  private readonly sharedTasks?: string;
  readonly repoId: string;
  readonly defaultRepoScope: string;
  readonly globalDir: string;
  readonly staleFailThreshold: number;
  readonly maxItems: number;
  readonly synonymsEnabledDefault: boolean;

  constructor(
    repoRoot: string,
    options: { readOnly?: boolean; globalDir?: string; staleFailThreshold?: number; maxItems?: number; synonymsEnabled?: boolean } = {},
  ) {
    this.preventRepair = Boolean(options.readOnly);
    this.repoRoot = path.resolve(repoRoot);
    for (const sub of [".craft", ".craft/context", ".craft/tmp", ".craft/tmp/tasks"]) {
      if (fs.lstatSync(path.join(this.repoRoot, sub), {throwIfNoEntry:false})?.isSymbolicLink()) throw new Error("Context directory symlink rejected");
    }
    this.runtime = resolveProjectAnchor(this.repoRoot);
    const identity = computeRepoIdentity(this.repoRoot);

    if (identity.gitCommonDir) this.sharedTasks = path.join(identity.gitCommonDir,"craft","worktrees.json");
    this.defaultRepoScope = identity.defaultRepoScope;
    const cfg = loadCraftConfig(this.repoRoot).context;
    const unifiedGlobal = path.join(resolveCraftDataRoot(), "global");
    const legacyGlobal = path.join(os.homedir(), ".craft-context");
    const defaultGlobal = process.env.CRAFT_DATA_DIR || fs.existsSync(path.join(unifiedGlobal, "index.yaml")) || !fs.existsSync(path.join(legacyGlobal, "index.yaml"))
      ? unifiedGlobal
      : legacyGlobal;
    const rawGlobal = options.globalDir ?? process.env.CRAFT_CTX_GLOBAL_DIR ?? defaultGlobal;
    this.globalDir = path.resolve(rawGlobal.startsWith("~/") ? path.join(os.homedir(), rawGlobal.slice(2)) : rawGlobal);
    if (fs.lstatSync(this.globalDir, { throwIfNoEntry: false })?.isSymbolicLink()) throw new Error('Project symlink rejected');
    if (!identity.gitCommonDir && (process.env.CRAFT_CTX_PROJECT_BINDING || fs.existsSync(path.join(this.repoRoot, '.git')))) {
      throw new Error('Cannot verify Git project identity');
    }
    if (identity.gitCommonDir) {
      const { projectId, repositoryId, worktreeId, gitVerified } = projectIdentity(this.repoRoot,
        process.env.CRAFT_CTX_PROJECT_BINDING);
      if (!gitVerified) throw new Error('Cannot verify Git project identity');
      this.repositoryId = repositoryId;
      this.worktreeId = worktreeId;
      const privateRoot = this.globalDir;
      this.projectDir = path.join(privateRoot, 'projects', projectId);
      for (const dir of [privateRoot, path.dirname(this.projectDir), this.projectDir]) {
        if (fs.lstatSync(dir, { throwIfNoEntry: false })?.isSymbolicLink()) throw new Error('Project symlink rejected');
      }
    }
    this.legacyRepoId = identity.repoId;
    this.repoId = this.repositoryId ?? identity.repoId;
    this.staleFailThreshold = Math.max(1, options.staleFailThreshold ?? cfg.staleFailThreshold ?? 2);
    this.maxItems = Math.max(1, Math.min(3, options.maxItems ?? cfg.maxItems ?? 3));
    const envNoSyn = process.env.CRAFT_CTX_NO_SYNONYMS === "1" || process.env.CRAFT_CTX_NO_SYNONYMS === "true";
    this.synonymsEnabledDefault = options.synonymsEnabled ?? !envNoSyn;
  }

  tierDir(tier: ContextScopeTier): string {
    if (tier === "global") return this.globalDir;
    if (tier === "team") {
      // ADR-0002 removed the team tier; keep it in the user's private data dir, never inside the repo.
      return path.join(this.globalDir, "shared-team", this.repoId);
    }
    const legacy = path.join(this.repoRoot, '.craft', 'context', 'local');
    if (fs.existsSync(legacy) && !(this.projectDir && fs.existsSync(path.join(this.projectDir, 'migrated-' + this.worktreeId)))) return legacy;
    return this.projectDir ?? path.join(this.runtime.projectDir, 'context', 'local');
  }

  // Historical SQLite migrations tagged entries by SHA-256(real project root).
  // A matching path is a review hint only. Never adopt the original body or ID.
  reviewLegacy(input: { id?: string; path?: string; summary?: string; apply?: boolean; plan?: string; confirmed?: boolean }) {
    const root = fs.realpathSync(this.repoRoot);
    const git = fs.lstatSync(path.join(root, '.git'), { throwIfNoEntry: false });
    if (!this.repositoryId || !(git?.isFile() || git?.isDirectory()) || this.tierDir('local') !== this.projectDir) { throw Error('Expected a Git root with a private project store'); }
    const hash = (s: string) => createHash('sha256').update(s).digest('hex');
    const tag = 'project/' + hash(root);
    const old = this.readTierEntries('global', false);
    const local = this.readTierEntries('local', false);
    if (!old.accessible || !local.accessible) throw Error('Private index unavailable');
    const forgotten = this.readAllTombstones();
    const marker = (e: ContextIndexEntry) => '历史资料复核 ' + e.id + '@' + e.revision;
    const existing = new Map(local.entries.map((e) => [e.sourceSummary, e]));
    const candidates = old.entries.filter((e) => e.scopeTag === tag && !e.repoId && e.member === 'knowledge' &&
      /^mig_[0-9a-f]{10}$/u.test(e.id) && e.tags.includes('migrated') && !this.isTombstoned(forgotten, e.id, e.summary));
    const status = (e: ContextIndexEntry) => {
      if (existing.has(marker(e))) return 'reviewed';
      const inactive = e.status !== 'active' || e.trustState !== 'active' || timeBlock(e) || e.failCount || e.counterExamples?.length;
      return inactive ? 'inactive' : 'needs_source';
    };
    if (!input.id && !input.apply && !input.path && !input.summary) {
      return { items: candidates.map((e) => ({ id: e.id, revision: e.revision, status: status(e) })) };
    }
    const matches = candidates.filter((e) => e.id === input.id);
    if (matches.length !== 1 || status(matches[0]) === 'inactive') throw Error('No eligible historical record in this project');
    const entry = matches[0];
    const target = input.path || '';
    const quote = (input.summary || '').trim();
    const file = path.join(root, target);
    // A subdirectory may become private or a separate worktree after preview.
    if (!target || path.isAbsolute(target) || /[\\\r\n]/u.test(target) ||
        target.split('/').some((part) => !part || part.startsWith('.')) || fs.realpathSync(file) !== file ||
        (process.env.CRAFT_CTX_PRIVATE_DIRS && collectionPaused(file)) ||
        selectContextProject(path.dirname(file)) !== root || !sourceDigest(root, target)) throw Error('Expected a current project file');
    const source = fs.readFileSync(file, 'utf8');
    const note = fs.lstatSync(this.notePath('global', entry), { throwIfNoEntry: false });
    if (!note?.isFile() || note.size > 16 * 1024) throw Error('Historical note unavailable');
    const body = this.readBody(entry);
    if (quote.length > 120 || normalizeFact(quote).length < 8 || /\s{2,}|[\r\n]/u.test(quote) ||
        !portableText(quote, '') || !source.includes(quote) || !extractConclusionLine(body).includes(quote) ||
        this.isTombstoned(forgotten, entry.id, quote, body)) throw Error('A safe matching quotation is required');
    const digest = hash(source);
    const plan = hash(JSON.stringify([this.repoId, this.worktreeId, this.projectDir, entry, hash(body), target, digest, quote]));
    if (!input.apply) return { status: 'plan', plan };
    if (this.preventRepair || !input.confirmed || plan !== input.plan) throw Error('Review this exact plan and confirm before saving');
    const prior = existing.get(marker(entry));
    if (prior) {
      if (prior.summary !== quote || prior.targetPath !== target || prior.sourceDigest !== digest ||
          prior.status !== 'active' || this.isTombstoned(forgotten, prior.id, prior.summary)) throw Error('Review the existing record');
      return { status: 'existing', id: prior.id };
    }
    const result = this.upsert({ scopeTier: 'local',
      scopeTag: this.defaultRepoScope,
      member: 'knowledge',
      concept: 'rule',
      summary: quote,
      tags: [],
      verified: false,
      draft: true,
      targetPath: target,
      sourceSummary: marker(entry),
      sections: { conclusion: quote, boundary: '仅适用于当前项目中引用的资料', verification: '对照当前文件原文复核适用条件' } });
    const saved = result.entry && this.show(result.entry.id).entry;
    if (!result.ok || !saved || saved.trustState !== 'draft' || saved.sourceDigest !== digest) { throw Error('Draft not confirmed. Check current source and duplicates.'); }
    return { status: 'draft', id: saved.id };
  }

  migrateProject(apply: boolean) {
    const source = this.tierDir('local');
    const target = this.projectDir;
    if (!target || target === source) throw new Error('Requires a legacy Git project store');
    const files = ['index.yaml'];
    const read = (file: string) => {
      const full = path.join(source, file);
      if (!fs.lstatSync(full).isFile()) throw new Error('Unsafe migration file');
      return fs.readFileSync(full);
    };
    for (const dir of [source, path.join(source, 'notes')]) {
      if (!fs.lstatSync(dir).isDirectory()) throw new Error('Unsafe migration directory');
    }
    const parsed = parseIndexYamlStrict(read('index.yaml').toString());
    if (!parsed.ok) throw new Error('Repair local index before migration');
    for (const entry of parsed.entries) {
      this.notePath('local', entry);
      files.push(entry.file);
    }
    if (fs.existsSync(this.tombstonesPath('local'))) {
      if (!Array.isArray(JSON.parse(read('tombstones.json').toString()))) throw new Error('Invalid tombstones');
      files.push('tombstones.json');
    }
    if (fs.readdirSync(path.join(source, 'notes')).some((file) => !files.includes(`notes/${file}`))) throw Error('Unindexed notes');
    const snapshot = files.map((file) => ({ file, data: read(file) }));
    if (fs.existsSync(target)) {
      const index = path.join(target, 'index.yaml');
      const notes = path.join(target, 'notes');
      if (!fs.lstatSync(notes).isDirectory() || !fs.lstatSync(index).isFile()) throw Error('Unsafe project store');
      const current = parseIndexYamlStrict(fs.readFileSync(index, 'utf8'));
      if (!current.ok) throw Error('Repair project index before merging');
      const forgotten = [...this.readTierTombstones('local'), ...this.readSharedTombstones(target)];
      const additions: ContextIndexEntry[] = [];
      const existing = new Map(current.entries
        .filter((entry) => !this.isTombstoned(forgotten, entry.id, entry.summary))
        .map((entry) => [entry.id, entry]));
      for (const entry of parsed.entries) {
        const data = read(entry.file);
        if (this.isTombstoned(forgotten, entry.id, entry.summary, data.toString())) continue;
        const dest = path.join(target, entry.file);
        const prior = existing.get(entry.id);
        if (prior && JSON.stringify(prior) !== JSON.stringify(entry)) throw Error('Project entry conflict');
        if (fs.existsSync(dest) && (!fs.lstatSync(dest).isFile() || !fs.readFileSync(dest).equals(data))) {
          throw Error('Project note conflict');
        }
        if (!prior) additions.push(entry);
        existing.set(entry.id, entry);
      }
      if (apply) {
        // The original directory remains the recovery copy. Publish index only after every note matches.
        for (const entry of additions) {
          const dest = path.join(target, entry.file);
          const data = read(entry.file);
          if (fs.existsSync(dest)) continue;
          const stage = fs.mkdtempSync(path.join(target, '.copy-'));
          try {
            const copy = path.join(stage, entry.id);
            fs.writeFileSync(copy, data, { flag: 'wx', mode: 0o600 });
            if (!fs.readFileSync(copy).equals(data)) throw Error('Project copy mismatch');
            fs.linkSync(copy, dest);
          } finally { fs.rmSync(stage, { recursive: true, force: true }); }
        }
        atomicWriteFileSync(path.join(target, 'tombstones.json'), JSON.stringify(forgotten));
        atomicWriteFileSync(index, serializeIndexYaml([...existing.values()]));
        atomicWriteFileSync(path.join(target, `migrated-${this.worktreeId}`), '');
      }
      return { applied: apply, entries: additions.length, files: files.length, merged: true };
    }
    if (apply) {
      fs.mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 });
      const stage = fs.mkdtempSync(`${target}-stage-`);
      try {
        fs.mkdirSync(path.join(stage, 'notes'));
        for (const { file, data } of snapshot) {
          const copy = path.join(stage, file);
          fs.writeFileSync(copy, data, { mode: 0o600 });
          if (!fs.readFileSync(copy).equals(data) || !read(file).equals(data)) throw new Error('Migration mismatch');
        }
        fs.writeFileSync(path.join(stage, `migrated-${this.worktreeId}`), '');
        fs.renameSync(stage, target);
      } finally { fs.rmSync(stage, { recursive: true, force: true }); }
    }
    return { applied: apply, entries: parsed.entries.length, files: files.length };
  }

  // Serialize CLI writers across the entire read/modify/write, including global entries.
  withWriter<T>(work: () => T): T {
    const locks: ReturnType<typeof acquireLockDir>[] = [];
    try {
      // Lock beside the global store so first writers need no empty global directory.
      const globalLock = `${this.globalDir}.context-writer.lock`;
      for (const lock of [path.join(this.runtimeTmpDir(), '.context-writer.lock'), globalLock]) {
        locks.push(acquireLockDir(lock));
      }
      return work();
    } finally {
      for (const lock of locks.reverse()) releaseLockDir(lock);
    }
  }

  // Hooks must not attribute an inherited task to a different lease owner.
  hookBinding(session: string, host: string, explicit = process.env.SC_TASK_ID) {
    const unbound = { task: undefined, capture: false };
    try {
      if (this.sharedTasks && fs.lstatSync(this.sharedTasks,{throwIfNoEntry:false})) {
        const task = this.sessionTask(session,host);
        return !task || (explicit && explicit !== task) ? unbound : { task, capture:true };
      }
      // Legacy standalone CLI invocations may supply an explicit task without a registry.
      if (explicit && session && process.env.SC_SESSION_ID !== session) return unbound;
      return {task:explicit,capture:true};
    } catch { return unbound; }
  }

  // Bind only to a live lease owned by this host session. Never infer from the last task in a repo.
  sessionTask(session: string, host: string, purpose: 'recall' | 'queued' = 'recall'): string | undefined {
    if (!session || !this.sharedTasks || process.env.SC_CONTINUITY === 'off') return;
    try {
      const file = this.sharedTasks;
      const stat = fs.lstatSync(file,{throwIfNoEntry:false});
      if (!stat?.isFile() || stat.size > 8*1024*1024 || fs.realpathSync(file)!==file) return;
      const registry = JSON.parse(fs.readFileSync(file,'utf8'));
      if (registry?.version !== 1 || !Array.isArray(registry.tasks) || !registry.tasks.length) return;
      const key = createHash('sha256').update(session).digest('hex').slice(0,24);
      // Only rule out impossible bindings here. Other sessions still count toward worktree ambiguity below.
      if (!registry.tasks.some((task: { archivedAt?: unknown; lease?: { key?: unknown } }) =>
        !task.archivedAt && task.lease?.key === key)) return;
      const root = selectContextProject(this.repoRoot);
      if (!root) return;
      const matches = registry.tasks.filter((task:Record<string,unknown>) =>
        !task.archivedAt && task.worktreePath === root);
      if (matches.length !== 1) return;
      const task = matches[0];
      if (task.lease?.key !== key || !(Date.parse(task.lease.until)>Date.now()) ||
          ![host,'cli'].includes(task.lease.host) || !/^task-[a-f0-9-]+$/u.test(task.taskId)) return;
      const branch = spawnSync('git',['symbolic-ref','--short','HEAD'],{cwd:root,encoding:'utf8',timeout:1000});
      if (branch.status!==0 || branch.stdout.trim()!==task.branch) return;
      const gate = path.join(root === this.repoRoot ? this.runtimeTmpDir() : resolveProjectAnchor(root).worktreeTmpDir, 'task-gate.json');
      const info=fs.lstatSync(gate,{throwIfNoEntry:false});
      if (!info) return task.gateId || purpose === 'queued' ? undefined : task.taskId;
      if (!info.isFile() || info.size>512*1024 || fs.realpathSync(gate)!==gate) return;
      const state=JSON.parse(fs.readFileSync(gate,'utf8'));
      if (state.branch !== task.branch || typeof state.taskId !== 'string' || !/^[\w-][\w.-]{0,127}$/u.test(state.taskId)) return;
      if (purpose === 'queued') {
        if (task.gateId && state.taskId !== task.gateId) return;
        if (process.env.SC_SESSION_ID && session !== process.env.SC_SESSION_ID) return;
        if (process.env.SC_TASK_ID && state.taskId !== process.env.SC_TASK_ID) return;
        if (this.taskScope(state.taskId)?.planDigest) return state.taskId;
      } else if (state.taskId === task.gateId && state.deliveryStatus !== 'completed' && state.action !== 'READY') return state.taskId;
    } catch { return; }
  }

  runtimeTmpDir(): string {
    return this.runtime.worktreeTmpDir;
  }

  private eventsPath(): string {
    return path.join(this.runtimeTmpDir(), "context-events.jsonl");
  }

  private taskScope(taskId: string) {
    return currentTaskScope(this.repoRoot, path.dirname(this.sessionReceiptPath(taskId)), taskId);
  }

  private sessionReceiptPath(taskId?: string): string {
    if (taskId) {
      if (!/^[\w-][\w.-]*$/u.test(taskId)) throw new Error("Invalid task id");
      const dir = path.join(this.runtimeTmpDir(), "tasks", taskId);
      for (const candidate of [path.dirname(dir), dir]) {
        if (fs.lstatSync(candidate, { throwIfNoEntry: false })?.isSymbolicLink()) throw new Error('Task symlink rejected');
      }
      return path.join(dir, "ctx-session.json");
    }
    return path.join(this.runtimeTmpDir(), "ctx-session.json");
  }

  private distillStatePath(): string {
    return path.join(this.runtimeTmpDir(), "ctx-distill-state.json");
  }

  private tombstonesPath(tier: ContextScopeTier): string {
    return path.join(this.tierDir(tier), "tombstones.json");
  }

  private portableSnapshot(tier: 'global' | 'local') {
    if (tier !== 'local' && tier !== 'global') throw Error('Invalid portable tier');
    const loaded = this.readTierEntries(tier, false);
    if (!loaded.accessible) throw Error('Unreadable portable index');
    const forgotten = this.readSharedTombstones(this.tierDir(tier))
      .filter((row: SharedTombstone) => !row.hostOnly && row.scopeTier === tier);
    return { entries: loaded.entries, forgotten };
  }

  portableNotes(tier: 'global' | 'local') {
    const { entries, forgotten } = this.portableSnapshot(tier);
    const tombstones = this.readAllTombstones();
    const hidden = new Set<string>();
    for (const event of this.readLocalEvents()) {
      if (event.type !== 'visibility') continue;
      const key = event.entryId + '@' + event.revision;
      if (event.visibility === 'hide' || event.visibility === 'archive') hidden.add(key);
      else hidden.delete(key);
    }
    const eligible = entries.filter(e => e.status === 'active' && e.trustState === 'active' && e.verified
      && !hidden.has(e.id + '@' + e.revision)
      && (!!e.sourceDigest || !e.needsVerification) && !e.memoryTask && !e.worktreePath && !timeBlock(e) && !e.expiresAt
      && e.subjectType !== 'device' && !e.scopeTag.toLowerCase().startsWith('device/')
      && (tier === 'global' ? ['global', 'global/user', 'personal', 'user'].includes(e.scopeTag) && !e.repoId && !e.targetPath
        : !this.projectScope(e, new Set([this.defaultRepoScope])).isForeignProjectScope)
      && !this.isTombstoned(tombstones, e.id, e.summary));
    const check = this.sourceCheck(eligible);
    const notes = eligible.flatMap(entry => {
      if (check(entry)) return [];
      if (!fs.lstatSync(this.notePath(tier, entry)).isFile()) throw Error('Missing portable note');
      const body = this.readBody(entry);
      return !portableText(entry.summary, body) || this.isTombstoned(tombstones, entry.id, entry.summary, body) ? [] : [{ entry, body }];
    });
    return { notes, forgotten };
  }

  portableClassifier(tier: 'global' | 'local') {
    const { entries } = this.portableSnapshot(tier);
    const markers = this.readAllTombstones();
    const ids = new Map(entries.map(e => [e.id, e]));
    const summaries = new Set(entries.map(e => hashNormalizedText(e.summary)));
    let bodies: Set<string> | undefined;
    return (id: string, summary: string, body: string) => {
      if (this.isTombstoned(markers, id, summary, body)) return 'forgotten';
      const sameId = ids.get(id);
      if (sameId) return sameId.summary === summary && this.readBody(sameId) === body ? 'duplicate' : 'conflict';
      bodies ??= new Set(entries.map(e => this.readBody(e)));
      if (bodies.has(body)) return 'duplicate';
      return summaries.has(hashNormalizedText(summary)) ? 'conflict' : 'new';
    };
  }

  portableConflict(tier: 'global' | 'local', id: string, summary: string, body: string) {
    return this.portableClassifier(tier)(id, summary, body);
  }

  portableRevocationImpact(markers: readonly ContextTombstone[]) {
    if (!markers.length) return { notes: [], hosts: [] };
    const notes = (['local', 'team', 'global'] as const).flatMap(tier => {
      const loaded = this.readTierEntries(tier, false);
      if (!loaded.accessible) throw Error('Unreadable revocation scope');
      return loaded.entries.flatMap(entry => {
        const body = this.readBody(entry);
        if (!this.isTombstoned(markers, entry.id, entry.summary, body)) return [];
        return [{ tier, id: entry.id, revision: entry.revision, digest: hashNormalizedText(JSON.stringify([entry.summary, body])) }];
      });
    });
    return { notes, hosts: hostRevocationImpact(markers) };
  }

  importPortable(tier: 'global' | 'local', rows: Array<{id: string; member: ContextMember; summary: string; body: string}>, tombstones: ContextTombstone[]) {
    const { entries, forgotten } = this.portableSnapshot(tier);
    const safeId = /^[\w-][\w.-]{0,127}$/u;
    const digest = /^[0-9a-f]{64}$/u;
    const markers = tombstones.map(({ id, scopeTier, summaryHash, contentHash, forgottenAt }) => {
      if (scopeTier !== tier || typeof id !== 'string' || !safeId.test(id) || !digest.test(summaryHash) || (contentHash !== undefined && !digest.test(contentHash))
          || !Number.isFinite(Date.parse(forgottenAt))) throw Error('Invalid portable tombstone');
      return { id, scopeTier, summaryHash, contentHash, forgottenAt };
    }).filter(row => !forgotten.some(e => e.id === row.id && e.summaryHash === row.summaryHash));
    for (const row of rows) {
      if (typeof row.id !== 'string' || !safeId.test(row.id) || !VALID_MEMBERS.has(row.member) || !row.summary.trim() || /[\r\n]/u.test(row.summary)
          || !row.body.trim() || row.body !== row.body.trim() || !portableText(row.summary, row.body)) throw Error('Invalid portable draft');
    }
    if (markers.length) this.appendTombstones(tier, markers);
    // Repair a previous interrupted host cleanup even when the tier marker already exists.
    this.publishTombstones(tier === 'global' ? tombstones : tombstones.map(row => ({ ...row, hostOnly: true })));
    let imported = 0, conflicts = 0;
    for (const { id, summary, member, body } of rows) {
      const state = this.portableConflict(tier, id, summary, body);
      if (state === 'conflict') conflicts++;
      if (state !== 'new') continue;
      const draft: ContextIndexEntry = { id, summary, member, revision: 1, scopeTier: tier,
        concept: member === 'experience' ? 'procedure' : member === 'memory' ? 'preference' : 'fact',
        ...(tier === 'local' ? { repoId: this.repoId, scopeTag: this.defaultRepoScope } : { scopeTag: 'personal' }),
        updatedAt: new Date().toISOString(), verified: false, needsVerification: true, trustState: 'draft', status: 'active',
        tags: [], hitCount: 0, failCount: 0, consecutiveFails: 0, file: `notes/${id}.md` };
      if (fs.existsSync(this.notePath(tier, draft))) { conflicts++; continue; }
      this.writeNoteFile(draft, body);
      entries.push(draft);
      this.writeTierEntries(tier, entries);
      if (this.portableConflict(tier, id, summary, body) !== 'duplicate') throw Error('Portable draft readback failed');
      imported++;
    }
    return { imported, forgotten: markers.length, conflicts };
  }

  exportNotes(file: string, ids: readonly string[], snapshot = false) {
    const notes = this.readTierEntries('local');
    if (!notes.accessible) throw new Error('Unreadable local index');
    const forgotten = this.readTierTombstones('local');
    const records = notes.entries.filter(e => (snapshot || e.status === 'active') && !this.isTombstoned(forgotten, e.id, e.summary)
      && !e.memoryTask && !e.validFrom && !e.expiresAt && (!ids.length || ids.includes(e.id))).map(e => ({
      id: e.id,
      member: e.member,
      concept: e.concept,
      tags: e.tags,
      summary: e.summary,
      body: this.readBody(e),
      ...(snapshot ? { entry: e } : {}),
    }));
    const payload = JSON.stringify({ schema: snapshot ? 'craft.context.backup.v2' : 'craft.context.notes.v1',
      records,
      forgotten,
      ...(snapshot ? { origin: this.repoId } : {}) });
    if (sanitizeNoteText(payload) !== payload || payload.includes('[' + TOKEN_PREFIX)) throw new Error('Sensitive archive content');
    const digest = createHash('sha256').update(payload).digest('hex');
    const bytes = JSON.stringify({ digest, payload });
    if (Buffer.byteLength(bytes) > 8_000_000) throw new Error('Archive exceeds size limit');
    fs.writeFileSync(file, bytes, { flag: 'wx', mode: 0o600 });
    if (fs.readFileSync(file, 'utf8') !== bytes) throw new Error('Archive readback failed');
    return { count: records.length, digest };
  }

  importNotes(file: string, apply: boolean, trustedDigest?: string) {
    const stat = fs.lstatSync(file);
    if (!stat.isFile() || stat.size > 8_000_000) throw new Error('Invalid archive file');
    const { digest, payload } = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (typeof payload !== 'string' || createHash('sha256').update(payload).digest('hex') !== digest ||
        sanitizeNoteText(payload) !== payload) throw new Error('Archive integrity or sensitivity check failed');
    const { schema, records, forgotten, origin } = JSON.parse(payload);
    const snapshot = schema === 'craft.context.backup.v2';
    const exact = trustedDigest !== undefined;
    if (exact && (!snapshot || origin !== this.repoId || digest !== trustedDigest)) throw new Error('Backup identity mismatch');
    if ((!snapshot && schema !== 'craft.context.notes.v1') || !Array.isArray(records) || !Array.isArray(forgotten)) {
      throw new Error('Unsupported archive');
    }
    const tombstones = this.readAllTombstones();
    const additions: ContextTombstone[] = [];
    const hash = /^[a-f0-9]{64}$/;
    for (const item of forgotten) {
      if (!item || typeof item.summaryHash !== 'string' || typeof item.forgottenAt !== 'string' || typeof item.id !== 'string' || !/^[\w.-]{1,128}$/.test(item.id)
          || !hash.test(item.summaryHash) || (item.contentHash !== undefined && (typeof item.contentHash !== 'string' || !hash.test(item.contentHash)))
          || !['local', 'global', 'team'].includes(item.scopeTier) || !Number.isFinite(Date.parse(item.forgottenAt))) {
        throw new Error('Invalid archive tombstone');
      }
      if (tombstones.some(t => t.id === item.id && t.summaryHash === item.summaryHash)) continue;
      const marker = { id: item.id,
        summaryHash: item.summaryHash,
        contentHash: item.contentHash,
        forgottenAt: item.forgottenAt,
        scopeTier: item.scopeTier };
      additions.push(marker);
      tombstones.push(marker);
    }
    const seen = new Set<string>();
    let conflicts = 0;
    const recovered: Array<{ entry: ContextIndexEntry; body: string }> = [];
    const drafts: ContextUpsertInput[] = [];
    for (const row of records) {
      if (!row || !VALID_MEMBERS.has(row.member) || !isConceptKind(row.concept) ||
          ![row.id, row.summary, row.body].every(v => typeof v === 'string' && v.trim()) ||
          !Array.isArray(row.tags) || !row.tags.every((tag: unknown) => typeof tag === 'string' && !/[\r\n]/.test(tag))) {
        throw new Error('Invalid archive record');
      }
      if (this.isTombstoned(tombstones, row.id, row.summary, row.body)) continue;
      const fingerprint = hashNormalizedText(row.summary);
      if (seen.has(row.id) || seen.has(fingerprint) || this.findEntryAcrossTiers(row.id)
          || this.findSimilar('local', this.defaultRepoScope, row.tags, row.summary).length) {
        conflicts++;
        continue;
      }
      seen.add(row.id);
      seen.add(fingerprint);
      if (exact) {
        const entry = row.entry as ContextIndexEntry;
        if (!entry || entry.id !== row.id || entry.summary !== row.summary || entry.member !== row.member) throw new Error('Inconsistent snapshot');
        const target = this.notePath('local', entry);
        if (fs.existsSync(target)) {
          conflicts++;
          continue;
        }
        recovered.push({ entry, body: row.body });
        continue;
      }
      drafts.push({ member: row.member,
        concept: row.concept,
        scopeTier: 'local',
        scopeTag: this.defaultRepoScope,
        tags: row.tags,
        summary: row.summary,
        draft: true,
        verified: false,
        sections: { conclusion: extractConclusionLine(row.body) || row.summary,
          boundary: /^触发边界[：:]\s*(.+)$/mu.exec(row.body)?.[1] ?? this.defaultRepoScope,
          verification: /^验证方式[：:]\s*(.+)$/mu.exec(row.body)?.[1] ?? '待复核' } });
    }
    let imported = 0;
    let backup: string | undefined;
    if (apply && (drafts.length || additions.length || recovered.length)) {
      const snapshots = path.join(this.tierDir('local'), '.snapshots');
      if (fs.lstatSync(snapshots, { throwIfNoEntry: false })?.isSymbolicLink()) throw new Error('Unsafe archive directory');
      fs.mkdirSync(snapshots, { recursive: true, mode: 0o700 });
      backup = path.join(fs.mkdtempSync(path.join(snapshots, 'import-')), 'notes.json');
      this.exportNotes(backup, [], true);
      if (additions.length) this.appendTombstones('local', additions);
      if (recovered.length) {
        const current = this.readTierEntries('local').entries;
        for (const row of recovered) this.writeNoteFile(row.entry, row.body);
        this.writeTierEntries('local', [...current, ...recovered.map(row => row.entry)]);
        for (const row of recovered) {
          if (this.show(row.entry.id).body !== row.body) throw new Error('Restore readback failed');
          imported++;
        }
      }
      for (const draft of drafts) {
        const result = this.upsert(draft);
        if (result.ok && result.entry && this.show(result.entry.id).entry?.trustState === 'draft') imported++;
      }
    }
    return { preview: !apply,
      total: records.length,
      exact,
      candidates: drafts.length + recovered.length,
      forgotten: additions.length,
      conflicts,
      imported,
      backup };
  }

  readLocalEvents() {
    const { events, truncatedLog } = this.readEventLog();
    return Object.assign(events, truncatedLog ? { truncatedLog } : {});
  }

  /** Read the bounded event log; reports `truncatedLog` when only the tail was read. */
  readEventLog(limitBytes = MAX_EVENT_LOG_BYTES): { events: ContextLocalEvent[]; truncatedLog: boolean } {
    const p = this.eventsPath();
    if (!fs.existsSync(p)) return { events: [], truncatedLog: false };
    const stat = fs.statSync(p);
    let raw: string;
    let truncatedLog = false;
    if (stat.size > limitBytes) {
      truncatedLog = true;
      const fd = fs.openSync(p, "r");
      try {
        const buf = Buffer.alloc(limitBytes);
        const bytesRead = fs.readSync(fd, buf, 0, limitBytes, stat.size - limitBytes);
        raw = buf.subarray(0, bytesRead).toString("utf8");
        const firstNewline = raw.indexOf("\n");
        raw = firstNewline >= 0 ? raw.slice(firstNewline + 1) : "";
      } finally {
        fs.closeSync(fd);
      }
    } else {
      raw = fs.readFileSync(p, "utf8");
    }
    const events: ContextLocalEvent[] = [];
    for (const line of raw.split(/\r?\n/u)) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      try {
        const parsed = JSON.parse(trimmed) as ContextLocalEvent;
        if (parsed && typeof parsed.eventId === "string" && typeof parsed.type === "string") {
          events.push(parsed);
        }
      } catch {
        // ignore malformed / partial event line
      }
    }
    // A retry can supply missing session attribution. Fold the link into the
    // original use in memory, preserving its time, identity and any feedback.
    if (events.some((e) => e.type === 'use-link')) {
      const uses = new Map<string, ContextLocalEvent>();
      for (const e of events) {
        if (e.type === 'use' && e.useId) uses.set(e.useId, e);
        if (e.type !== 'use-link' || !e.useId) continue;
        const use = uses.get(e.useId);
        if (use && !use.recallId && e.taskId === use.taskId && e.entryId === use.entryId && e.revision === use.revision &&
            (!use.host || use.host === e.host) && (!use.sessionId || use.sessionId === e.sessionId)) { Object.assign(use, { recallId: e.recallId, sessionId: e.sessionId, host: e.host }); }
      }
    }
    return { events, truncatedLog };
  }

  /** Bound `context-events.jsonl` to MAX_EVENT_LOG_BYTES, keeping the last ~2 MiB of complete lines. */
  private boundEventLog(): void {
    const p = this.eventsPath();
    if (!fs.existsSync(p)) return;
    let size: number;
    try {
      size = fs.lstatSync(p).size;
      if (size <= MAX_EVENT_LOG_BYTES) return;
      const fd = fs.openSync(p, "r");
      let raw: string;
      try {
        const buf = Buffer.alloc(MAX_EVENT_LOG_KEEP_BYTES);
        const read = fs.readSync(fd, buf, 0, MAX_EVENT_LOG_KEEP_BYTES, size - MAX_EVENT_LOG_KEEP_BYTES);
        raw = buf.subarray(0, read).toString("utf8");
      } finally {
        fs.closeSync(fd);
      }
      const firstNewline = raw.indexOf("\n");
      const tailLines = (firstNewline >= 0 ? raw.slice(firstNewline + 1) : "").split(/\r?\n/u);
      const complete = tailLines.slice(0, Math.max(0, tailLines.length - 1)).filter((l) => l.trim());
      atomicWriteFileSync(p, complete.length ? `${complete.join("\n")}\n` : "");
    } catch {
      // Best-effort bound.
    }
  }

  private appendLocalEvent(event: ContextLocalEvent): void {
    const p = this.eventsPath();
    if (fs.lstatSync(p,{throwIfNoEntry:false})?.isSymbolicLink()) throw new Error("Unsafe event log");
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.appendFileSync(p, `${JSON.stringify(event)}\n`, "utf8");
    this.boundEventLog();
  }

  private readSharedTombstones(target: string): ContextTombstone[] {
    const file = path.join(target, 'tombstones.json');
    if (!fs.existsSync(file)) return [];
    if (!fs.lstatSync(file).isFile()) throw Error('Unsafe project tombstones');
    const data = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (!Array.isArray(data) || data.some((item) => !item?.id || !item.summaryHash)) throw Error('Invalid project tombstones');
    return data;
  }

  private readTierTombstones(tier: ContextScopeTier): ContextTombstone[] {
    if (tier === 'local' && this.projectDir) return this.readSharedTombstones(this.tierDir(tier));
    const p = this.tombstonesPath(tier);
    if (!fs.existsSync(p)) return [];
    try {
      const parsed = JSON.parse(fs.readFileSync(p, "utf8")) as unknown;
      return Array.isArray(parsed) ? (parsed as ContextTombstone[]) : [];
    } catch {
      return [];
    }
  }

  private readAllTombstones(): ContextTombstone[] {
    const out: ContextTombstone[] = [];
    if (this.projectDir && this.projectDir !== this.tierDir('local')) out.push(...this.readSharedTombstones(this.projectDir));
    for (const tier of ["local", "team", "global"] as const) {
      out.push(...this.readTierTombstones(tier));
    }
    return out.filter((item: SharedTombstone) => !item.hostOnly);
  }

  private appendTombstones(tier: ContextScopeTier, added: readonly ContextTombstone[]): void {
    const existing = this.readTierTombstones(tier);
    const seen = new Set(existing.map((t) => `${t.id}:${t.summaryHash}`));
    const merged = [...existing];
    for (const item of added) {
      const key = `${item.id}:${item.summaryHash}`;
      if (!seen.has(key)) {
        seen.add(key);
        merged.push(item);
      }
    }
    atomicWriteFileSync(this.tombstonesPath(tier), `${JSON.stringify(merged, null, 2)}\n`);
  }

  private isTombstoned(tombstones: readonly ContextTombstone[], id?: string, summary?: string, body?: string): boolean {
    const sumHash = summary ? hashNormalizedText(summary) : "";
    const bodyHash = body ? hashNormalizedText(body) : "";
    return tombstones.some((t) =>
      (id && t.id === id)
      || (sumHash && t.summaryHash === sumHash)
      || (bodyHash && t.contentHash && t.contentHash === bodyHash),
    );
  }

  private rebuildTierIndex(tier: ContextScopeTier): ContextIndexEntry[] {
    const notesDir = path.join(this.tierDir(tier), "notes");
    if (!fs.existsSync(notesDir)) return [];
    const tombstones = this.readAllTombstones();
    const events = this.readLocalEvents();
    const revokedIds = new Set(events.filter((e) => e.type === "revoke" && e.revokedEventId).map((e) => e.revokedEventId!));
    const votes = scoredFeedback(events, revokedIds);

    const rebuilt: ContextIndexEntry[] = [];
    const files = fs.readdirSync(notesDir).filter((f) => f.endsWith(".md")).sort();
    for (const fname of files) {
      if (!fs.lstatSync(path.join(notesDir, fname)).isFile()) continue;
      const raw = fs.readFileSync(path.join(notesDir, fname), "utf8");
      const { meta, body } = parseNoteFrontmatter(raw);
      const id = meta.id || path.basename(fname, ".md");
      if (fname !== id + ".md") continue;
      const conclusion = extractConclusionLine(body);
      const summary = meta.summary || conclusion || body.split("\n")[0]?.slice(0, 120) || id;
      if (this.isTombstoned(tombstones, id, summary, body)) continue;

      const member: ContextMember = VALID_MEMBERS.has(meta.member as ContextMember) ? (meta.member as ContextMember) : "notes";
      const concept: ConceptKind = isConceptKind(meta.concept ?? "") ? (meta.concept as ConceptKind) : "fact";
      const status: ContextEntryStatus = meta.status === "stale" || meta.status === "superseded" ? meta.status : "active";
      const trustState: ContextTrustState = (meta.trust_state as ContextTrustState) || (status === "superseded" ? "superseded" : status === "stale" ? "stale" : "active");
      const revision = Number(meta.revision) >= 1 ? Number(meta.revision) : 1;
      const tags = meta.tags ? meta.tags.split(",").map((t) => t.trim()).filter(Boolean) : [];

      let hitCount = 0;
      let failCount = 0;
      let consecutiveFails = 0;
      let effectiveStatus = status;
      let effectiveTrust = trustState;
      const counterExamples: ContextCounterExample[] = [];
      for (const ev of votes) {
        if (ev.entryId !== id) continue;
        if (ev.revision !== undefined && ev.revision !== revision) continue;
        if (ev.outcome === "hit") {
          hitCount += 1;
          consecutiveFails = 0;
        } else if (ev.outcome === "fail") {
          failCount += 1;
          consecutiveFails += 1;
          if (consecutiveFails >= this.staleFailThreshold) {
            effectiveStatus = "stale";
            effectiveTrust = "stale";
          }
        } else if (ev.outcome === "misleading") {
          failCount += 1;
          effectiveTrust = "paused";
          if (ev.counterExample) {
            counterExamples.push({
              id: makeShortId("ce", `${id}|${ev.eventId}`),
              text: ev.counterExample,
              taskId: ev.taskId,
              evidenceId: ev.evidenceId,
              revision: ev.revision ?? revision,
              recordedAt: ev.at,
            });
          }
        }
      }

      rebuilt.push(normalizeEntry({
        id,
        revision,
        ...(meta.repo_id ? { repoId: meta.repo_id } : {}),
        member,
        concept,
        scopeTier: tier,
        scopeTag: meta.scope || this.defaultRepoScope,
        tags,
        summary,
        verified: meta.verified === "true",
        status: effectiveStatus,
        trustState: effectiveTrust,
        ...(meta.source_summary ? { sourceSummary: meta.source_summary } : {}),
        ...(counterExamples.length > 0 ? { counterExamples } : {}),
        hitCount,
        failCount,
        consecutiveFails,
        updatedAt: meta.updated_at || new Date().toISOString(),
        file: `notes/${fname}`,
        ...(meta.memory_task ? { memoryTask: meta.memory_task } : {}),
        ...(meta.valid_from ? { validFrom: meta.valid_from } : {}),
        ...(meta.expires_at ? { expiresAt: meta.expires_at } : {}),
        ...(meta.worktree_path ? { worktreePath: JSON.parse(meta.worktree_path) } : {}),
        ...(meta.relations ? { relations: JSON.parse(meta.relations) } : {}),
        ...(meta.source_digest ? { sourceDigest: meta.source_digest } : {}),
        ...(NOTE_SUBJECTS.includes(meta.subject_type as NoteSubjectType) ? {subjectType:meta.subject_type as NoteSubjectType} : {}),
        ...(meta.target_path ? { targetPath: meta.target_path } : {}),
        ...(meta.scenario_key ? { scenarioKey: meta.scenario_key } : {}),
        ...(meta.always_top === "true" ? { alwaysTop: true } : {}),
      }));
    }
    return rebuilt;
  }

  private notePath(tier: ContextScopeTier, entry: ContextIndexEntry): string {
    if (entry.scopeTier !== tier || !/^[a-zA-Z0-9_-][a-zA-Z0-9_.-]*$/u.test(entry.id)
        || entry.file !== `notes/${entry.id}.md`) throw new Error("Invalid note path or tier");
    const full = path.join(this.tierDir(tier), entry.file);
    if (fs.lstatSync(full, { throwIfNoEntry: false })?.isSymbolicLink()) throw new Error("Note symlink rejected");
    return full;
  }

  private readTierEntries(tier: ContextScopeTier, recover = true): { entries: ContextIndexEntry[]; accessible: boolean; recovered?: boolean } {
    const dir = this.tierDir(tier);
    const idxPath = path.join(dir, "index.yaml");
    for (const item of [dir, idxPath, path.join(dir, "notes")]) {
      if (fs.lstatSync(item, { throwIfNoEntry: false })?.isSymbolicLink()) throw new Error("Unsafe context symlink");
    }
    let raw: string;
    try {
      if (!fs.existsSync(idxPath)) return { entries: [], accessible: true };
      raw = fs.readFileSync(idxPath, "utf8");
    } catch {
      return { entries: [], accessible: false };
    }
    const parsed = parseIndexYamlStrict(raw);
    if (parsed.ok) {
      for (const entry of parsed.entries) this.notePath(tier, entry);
      return { entries: parsed.entries.map(normalizeEntry), accessible: true };
    }
    if (this.preventRepair || !recover) throw Error('Invalid portable index; repair before transfer');
    // Index corruption recovery: preserve corrupt backup first, then deterministically rebuild from notes/*.md + local event log!
    const ts = Date.now();
    let backupPath = path.join(dir, `index.yaml.corrupt-${ts}`);
    let seq = 1;
    while (fs.existsSync(backupPath)) {
      backupPath = path.join(dir, `index.yaml.corrupt-${ts}-${seq++}`);
    }
    fs.copyFileSync(idxPath, backupPath);
    const rebuilt = this.rebuildTierIndex(tier);
    atomicWriteFileSync(idxPath, serializeIndexYaml(rebuilt));
    return { entries: rebuilt, accessible: true, recovered: true };
  }

  private writeTierEntries(tier: ContextScopeTier, entries: readonly ContextIndexEntry[]): void {
    const dir = this.tierDir(tier);
    atomicWriteFileSync(path.join(dir, "index.yaml"), serializeIndexYaml(entries));
  }

  private readBody(entry: ContextIndexEntry): string {
    const full = this.notePath(entry.scopeTier, entry);
    if (!fs.existsSync(full)) return entry.summary;
    const raw = fs.readFileSync(full, "utf8");
    const parts = raw.split(/^---$/mu);
    return (parts.length >= 3 ? parts.slice(2).join("---") : raw).trim();
  }

  private writeNoteFile(entry: ContextIndexEntry, body: string): void {
    const norm = normalizeEntry(entry);
    const lines = [
      "---",
      `id: ${norm.id}`,
      `revision: ${norm.revision}`,
      ...(norm.repoId ? [`repo_id: ${norm.repoId}`] : []),
      `member: ${norm.member}`,
      `concept: ${norm.concept}`,
      `scope: ${norm.scopeTag}`,
      ...(norm.tags.length > 0 ? [`tags: ${norm.tags.join(",")}`] : []),
      `summary: ${norm.summary}`,
      `status: ${norm.status}`,
      `trust_state: ${norm.trustState}`,
      `verified: ${norm.verified}`,
      ...(norm.sourceSummary ? [`source_summary: ${norm.sourceSummary}`] : []),
      ...(norm.memoryTask ? [`memory_task: ${norm.memoryTask}`] : []),
      ...(norm.validFrom ? [`valid_from: ${norm.validFrom}`] : []),
      ...(norm.expiresAt ? [`expires_at: ${norm.expiresAt}`] : []),
      ...(norm.worktreePath && norm.scopeTier === 'local' ? [`worktree_path: ${JSON.stringify(norm.worktreePath)}`] : []),
      ...(norm.relations?.length ? [`relations: ${JSON.stringify(norm.relations)}`] : []),
      ...(norm.sourceDigest ? [`source_digest: ${norm.sourceDigest}`] : []),
      ...(norm.subjectType ? [`subject_type: ${norm.subjectType}`] : []),
      ...(norm.targetPath ? [`target_path: ${norm.targetPath}`] : []),
      ...(norm.scenarioKey ? [`scenario_key: ${norm.scenarioKey}`] : []),
      ...(norm.alwaysTop ? ["always_top: true"] : []),
      `updated_at: ${norm.updatedAt}`,
      "---",
      "",
      body,
      "",
    ];
    atomicWriteFileSync(this.notePath(norm.scopeTier, norm), lines.join("\n"));
  }

  private findEntryAcrossTiers(id: string): { tier: ContextScopeTier; entries: ContextIndexEntry[]; index: number; entry: ContextIndexEntry } | null {
    for (const tier of ["team", "local", "global"] as const) {
      const loaded = this.readTierEntries(tier);
      const index = loaded.entries.findIndex((e) => e.id === id);
      if (index !== -1) {
        if (this.isTombstoned(this.readAllTombstones(), id, loaded.entries[index]!.summary)) return null;
        return { tier, entries: loaded.entries, index, entry: loaded.entries[index]! };
      }
    }
    return null;
  }

  private projectScope(entry: ContextIndexEntry, activeScopeTags: Set<string>) {
      const scopeTagLower = entry.scopeTag.toLowerCase();
      const isProjectScoped = /^(?:project|repo)\//u.test(scopeTagLower);
      const foreignByRepoId = Boolean(isProjectScoped && entry.repoId
        && entry.repoId !== this.repoId
        && entry.repoId !== this.legacyRepoId);
      const sameByRepoId = Boolean(isProjectScoped && entry.repoId
        && (entry.repoId === this.repoId || entry.repoId === this.legacyRepoId));
      const scopeExact = !foreignByRepoId && (sameByRepoId || activeScopeTags.has(scopeTagLower)) ? 1 : 0;
      const isForeignProjectScope = isProjectScoped && (foreignByRepoId || scopeExact === 0);
      const boundLocal = entry.scopeTier === 'local' && this.projectDir && entry.repoId && (!entry.targetPath || entry.repoId === this.legacyRepoId);
      return {scopeExact,isForeignProjectScope,boundLocal};
  }

  profile(target?: string, review = false) {
    const { entries } = this.loadAllActive({ includeDrafts: true, includeStale: true });
    const hidden = new Map<string,string>();
    for (const event of this.readLocalEvents()) if (event.type === 'visibility' && event.visibility)
      hidden.set(event.entryId+'@'+event.revision,event.visibility);
    const tags = new Set([this.defaultRepoScope,'repo/'+path.basename(this.repoRoot).toLowerCase(),'device/'+process.platform]);
    const local = entries.filter(e => {
      const scope = this.projectScope(e,tags);
      return (!scope.isForeignProjectScope || scope.boundLocal) &&
      (!e.scopeTag.startsWith('device/') || tags.has(e.scopeTag.toLowerCase())) &&
      e.scopeTier !== 'global' && !e.memoryTask &&
      !['archive','hide'].includes(hidden.get(e.id+'@'+e.revision) || '') &&
      (!e.worktreePath || sameWorktree(this.repoRoot, e.worktreePath));
    });
    const check = this.sourceCheck(local);
    const prefix = path.resolve(this.repoRoot, target || '.');
    const items = local.flatMap(entry => {
      const file = path.resolve(this.repoRoot, entry.targetPath || '.');
      if (target && file !== prefix && !file.startsWith(prefix + path.sep)) return [];
      const reason = check(entry) || (!entry.sourceDigest && !entry.evidenceRefs?.length &&
        !entry.relations?.some(r=>r.kind==='derives_from') ? 'missing-source' : null) || timeBlock(entry) || (
        !entry.verified ? 'unverified' : entry.trustState !== 'active' ? entry.trustState :
          entry.needsVerification ? 'needs-review' : null);
      return Boolean(reason) === review ? [{ ...entry, blockedBy: reason }] : [];
    });
    const documents = knowledgeEntries(this.repoRoot, target ? [target] : []);
    return { project: this.defaultRepoScope, documents, review, items };
  }

  /** Cache only during a single operation. A pending node blocks dependency cycles. */
  private sourceCheck(entries: ContextIndexEntry[], nowMs = Date.now()) {
    const sources = new Map(entries.map((entry) => [entry.id, entry]));
    const disputed = new Set<string>();
    for (const e of entries) for (const link of e.relations ?? []) {
      if (link.kind === 'contradicts' && e.member !== 'experience' && e.trustState === 'active') {
        disputed.add(e.id);
        disputed.add(link.targetId);
      }
    }
    const checked = new Map<string, string | null>();
    const check = (entry: ContextIndexEntry, depth = 0): string | null => {
      if (depth > 64 || disputed.has(entry.id) || (entry.member === 'notes' && entry.consecutiveFails > 0) ||
          (depth && timeBlock(entry, nowMs)) ||
          (depth && (!entry.verified || entry.needsVerification || entry.trustState !== 'active' || entry.memoryTask)) ||
          (entry.member === 'notes' && entry.trustState === 'active' &&
           !trustedNote(entry.status, entry.verified, Boolean(entry.sourceDigest || entry.evidenceRefs?.length)))) return entry.id;
      if (checked.has(entry.id)) return checked.get(entry.id)!;
      checked.set(entry.id, entry.id);
      if (entry.worktreePath
          && !sameWorktree(this.repoRoot, entry.worktreePath)) return entry.id;
      if (entry.sourceDigest && entry.targetPath
          && sourceDigest(this.repoRoot, entry.targetPath) !== entry.sourceDigest) return entry.id;
      for (const relation of entry.relations ?? []) {
        if (relation.kind !== 'derives_from') continue;
        const source = sources.get(relation.targetId);
        const issue = !source
          || (relation.sourceRevision !== undefined && source.revision !== relation.sourceRevision)
          ? relation.targetId : check(source, depth + 1);
        if (issue) {
          checked.set(entry.id, issue);
          return issue;
        }
      }
      checked.set(entry.id, null);
      return null;
    };
    return check;
  }

  private bindSources(relations: readonly ContextRelation[]) {
    return relations.map((relation) => {
      if (relation.kind !== 'derives_from') return relation;
      const source = this.findEntryAcrossTiers(relation.targetId);
      return { ...relation, sourceRevision: source?.entry.revision };
    });
  }

  private loadAllActive(options: { includeStale?: boolean; includeDrafts?: boolean; readOnly?: boolean } = {}): { entries: ContextIndexEntry[]; globalAccessible: boolean } {
    const all: ContextIndexEntry[] = [];
    const tombstones = this.readAllTombstones();
    let globalAccessible = true;
    for (const tier of ["team", "local", "global"] as const) {
      const loaded = this.readTierEntries(tier,!options.readOnly);
      if (tier === "global" && !loaded.accessible) globalAccessible = false;
      for (const entry of loaded.entries) {
        if (this.isTombstoned(tombstones, entry.id, entry.summary)) continue;
        const ts = entry.trustState ?? "active";
        if (entry.status === "superseded" || ts === "superseded" || ts === "forgotten") continue;
        if (!options.includeStale && (entry.status === "stale" || ts === "stale" || ts === "paused")) continue;
        if (!options.includeDrafts && (ts === "draft" || ts === "candidate")) continue;
        all.push(entry);
      }
    }
    return { entries: all, globalAccessible };
  }

  /**
   * Record actually displayed entries (e.g. after hook output truncation) in the
   * local event log and session receipt without touching any team index files.
   */
  recordDisplayEvent(input: {
    storeBodyHashes?: readonly string[];
    pointers?: readonly string[];
    sessionId?: string;
    query: string;
    items: readonly { id: string; revision: number }[];
    hostBodyHashes?: readonly string[];
    host?: string;
    taskId?: string;
    truncated?: boolean;
    nowMs?: number;
  }): string | null {
    if (input.items.length === 0 && !input.hostBodyHashes?.length && !input.pointers?.length) return null;
    const nowIso = new Date(input.nowMs ?? Date.now()).toISOString();
    const recallId = makeShortId("rec", `${nowIso}|${input.query}|${input.items.map((i) => `${i.id}@${i.revision}`).join(",")}`);
    this.appendLocalEvent({
      eventId: makeShortId("evt", `display|${recallId}|${Math.random()}`),
      type: "display",
      ...(input.taskId && this.taskScope(input.taskId)),
      ...(input.pointers?.length ? {pointers:input.pointers} : {}),
      ...(input.storeBodyHashes?.length ? {storeBodyHashes: input.storeBodyHashes} : {}),
      ...(input.sessionId ? { sessionId: input.sessionId } : {}),
      at: nowIso,
      recallId,
      ...(input.taskId ? { taskId: input.taskId } : {}),
      ...(input.host ? { host: input.host } : {}),
      query: hashNormalizedText(input.query),
      truncated: input.truncated === true,
      entries: input.items.map((i) => ({ id: i.id, revision: i.revision })),
      ...(input.hostBodyHashes?.length ? { hostBodyHashes: [...new Set(input.hostBodyHashes)] } : {}),
    });
    const receipt: SessionReceipt = {
      recallId,
      at: nowIso,
      ...(input.taskId ? { taskId: input.taskId } : {}),
      query: hashNormalizedText(input.query),
      injectedIds: input.items.map((i) => i.id),
      entries: input.items.map((i) => ({ id: i.id, revision: i.revision })),
      ...(input.hostBodyHashes?.length ? { hostBodyHashes: [...new Set(input.hostBodyHashes)] } : {}),
      settledIds: {},
    };
    atomicWriteFileSync(this.sessionReceiptPath(input.taskId), `${JSON.stringify(receipt, null, 2)}\n`);
    return recallId;
  }

  /**
   * Pure-read zero-LLM weighted recall:
   *   always-top memory > exact error/path/symbol/scope > BM25 (CJK 2-gram + EN stem) > downweighted synonyms.
   * NEVER mutates `team/index.yaml`, `local/index.yaml`, or `global/index.yaml`.
   */
  search(query: string, options: SearchOptions = {}): ContextSearchResponse {
    if (!options.semantic) return { ...this.searchCore(query, options), retrieval_mode: 'lexical' };
    const { documents, finish } = this.semanticSearch(query, options);
    let result: RetrievalResult | undefined;
    try { result = new LocalEmbeddingPort().searchSync(query, documents); } catch { /* lexical fallback */ }
    return finish(result);
  }

  async searchAsync(query: string, options: SearchOptions & { retrievalPort?: RetrievalPort } = {}): Promise<ContextSearchResponse> {
    if (!options.semantic || !options.retrievalPort) return this.search(query, options);
    const { documents } = this.semanticSearch(query, options);
    let result: RetrievalResult | undefined;
    try { result = await options.retrievalPort.search(query, documents); } catch { /* lexical fallback */ }
    // A note may have been revoked or revised while the injected provider was running.
    const current = this.semanticSearch(query, { ...options, reconciled: true });
    const original = new Map(documents.map(d => [d.id, d.body]));
    const changed = current.documents.some(doc => original.get(doc.id) !== doc.body);
    return current.finish(changed ? undefined : result);
  }

  private semanticSearch(query: string, options: SearchOptions) {
    const pool: ContextSearchResult[] = [];
    const lexical = this.searchCore(query, { ...options, recordRecall: false }, pool);
    const documents = pool.map(({ entry, body }) => ({ id: entry.id, body: entry.summary + '\n' + body }));
    const finish = (result?: RetrievalResult): ContextSearchResponse => {
      const execution = result?.execution;
      const used = execution?.used === 'semantic' || execution?.used === 'vector';
      const fallback = execution?.unavailable_reason === 'provider_unconfigured' ? 'provider_unconfigured' : 'provider_unavailable';
      let items = lexical.items;
      if (used) {
        const scores = new Map(result?.hits.filter(hit => Number.isFinite(hit.score) && hit.score >= 0.25).map(hit => [hit.id, hit]));
        const limit = Math.max(1, Math.min(3, options.limit ?? this.maxItems));
        items = pool.flatMap(candidate => {
          const hit = scores.get(candidate.entry.id);
          if (!hit) return candidate.score > 0 ? [candidate] : [];
          return [{ ...candidate, score: Number((candidate.score + hit.score).toFixed(4)),
            hitReason: [...candidate.hitReason, 'semantic:' + hit.reason] }];
        }).sort((a, b) => b.score - a.score).slice(0, limit);
      }
      const mode = used ? 'semantic' : 'lexical';
      const recallId = items.length && options.recordRecall !== false
        ? this.recordRecallEvent(query, items, options.nowMs ?? Date.now(), options.taskId) : undefined;
      return { ...lexical, items, retrieval_mode: mode, retrievalMode: mode,
        ...(recallId ? { recallId } : {}),
        ...(used ? {} : { semantic_fallback_reason: fallback, semanticFallbackReason: fallback }) };
    };
    return { documents, finish };
  }

  private recordRecallEvent(query: string, selected: readonly ContextSearchResult[], nowMs: number, taskId?: string): string {
    const nowIso = new Date(nowMs).toISOString();
    const entryRefs = selected.map((s) => ({ id: s.entry.id, revision: s.entry.revision ?? 1 }));
    const recallId = makeShortId("rec", `${nowIso}|${query}|${entryRefs.map((e) => `${e.id}@${e.revision}`).join(",")}`);
    this.appendLocalEvent({
      eventId: makeShortId("evt", `recall|${recallId}|${Math.random()}`),
      type: "recall",
      ...(taskId && this.taskScope(taskId)),
      at: nowIso,
      recallId,
      ...(taskId ? { taskId } : {}),
      query: hashNormalizedText(query),
      entries: entryRefs,
    });
    const receipt: SessionReceipt = {
      recallId,
      at: nowIso,
      ...(taskId ? { taskId } : {}),
      query: hashNormalizedText(query),
      injectedIds: selected.map((s) => s.entry.id),
      entries: entryRefs,
      settledIds: {},
    };
    atomicWriteFileSync(this.sessionReceiptPath(taskId), `${JSON.stringify(receipt, null, 2)}\n`);
    return recallId;
  }

  private searchCore(
    query: string,
    options: SearchOptions,
    pool?: ContextSearchResult[],
  ): ContextSearchResponse {
    const deadline = options.automatic ? performance.now() + AUTO_SCAN_MS : Infinity;
    const limit = Math.max(1, Math.min(3, options.limit ?? this.maxItems));
    const nowMs = options.nowMs ?? Date.now();
    if (options.taskId && !options.previewOnly && !options.reconciled && process.env.CRAFT_CTX_AUTO_LEARN !== 'off') {
      this.withWriter(() =>
        this.feedbackFromVerify(new Date(nowMs).toISOString(), undefined, {
          taskId: options.taskId,
        }));
    }
    const synonymsEnabled = options.noSynonyms === true ? false : this.synonymsEnabledDefault;
    const currentPathNorm = (options.currentPath ? path.relative(this.repoRoot, path.resolve(this.repoRoot, options.currentPath)) : "")
      .replace(/\\/gu, "/")
      .replace(/^\.\//u, "");
    const activeScopeTags = new Set<string>([
      this.defaultRepoScope,
      `repo/${path.basename(this.repoRoot).toLowerCase()}`,
      `device/${process.platform}`,
      ...(options.scopeTags ?? []).map((t) => t.toLowerCase()),
    ]);

    const { entries: active, globalAccessible } = this.loadAllActive({
      includeStale: options.includeStale === true,
      includeDrafts: options.includeDrafts === true,
      readOnly: Boolean(options.automatic),
    });
    const entries = active.filter((entry) => (!entry.worktreePath
      || sameWorktree(this.repoRoot, entry.worktreePath))
      && (!entry.scopeTag.startsWith('device/') || activeScopeTags.has(entry.scopeTag.toLowerCase()))
      && (!entry.memoryTask || entry.memoryTask === options.taskId)
      && !timeBlock(entry, nowMs));
    if (entries.length === 0) {
      return {
        ...(options.automatic && {automaticReason: active.length ? 'out_of_scope' as const : 'no_active' as const}),
        items: [],
        globalAccessible,
        synonymsEnabled,
        note: globalAccessible ? null : "global ~/.craft-context unavailable in sandbox; searched repo context only",
      };
    }

    const queryLower = query.toLowerCase();
    const querySymbols = extractQuerySymbols(query);
    const errorKeyLower = (options.errorKey ?? "").trim().toLowerCase();
    const localEvents = this.readLocalEvents();

    const visibility = new Map<string, string>();
    const workflowStates = new Map<string, boolean>();
    for (const event of localEvents) {
      if (event.type === 'visibility' && event.visibility) visibility.set(event.entryId + '@' + event.revision, event.visibility);
      if (event.entryId && event.revision && (event.type === 'workflow' || ['misleading', 'fail'].includes(event.outcome ?? ''))) {
        workflowStates.set(event.entryId + '@' + event.revision, event.workflowState === 'enabled');
      }
    }

    // Filter visibility & foreign project scope BEFORE reading any markdown bodies from disk.
    const scopeInfoById = new Map<string, ReturnType<CraftContextStore['projectScope']>>();
    const eligible: ContextIndexEntry[] = [];
    for (const entry of entries) {
      const preference = visibility.get(entry.id + '@' + entry.revision);
      if (preference === 'archive' || (preference === 'hide' && !options.previewOnly)) continue;
      const scopeInfo = this.projectScope(entry, activeScopeTags);
      if (scopeInfo.isForeignProjectScope && !scopeInfo.boundLocal && options.allProjects !== true) continue;
      scopeInfoById.set(entry.id, scopeInfo);
      eligible.push(entry);
    }
    if (eligible.length === 0) {
      return {
        ...(options.automatic && {automaticReason:'out_of_scope' as const}),
        items: [],
        globalAccessible,
        synonymsEnabled,
        note: globalAccessible ? null : "global ~/.craft-context unavailable in sandbox; searched repo context only",
      };
    }

    const effectiveQuery = query.trim() || (options.errorKey ?? "").trim();
    const querySynGroups = synonymsEnabled && effectiveQuery ? detectSynonymGroups(effectiveQuery) : [];

    // Score eligible bodies before capping the vector pool. A term may occur only
    // in the boundary or verification section, even in a large collection.
    const automatic = options.automatic;
    const candidates = !automatic ? eligible : eligible.filter(e =>
      (!automatic.globalOnly || e.scopeTier === 'global') && e.verified && !e.needsVerification &&
      !e.consecutiveFails && !automatic.seen.has(e.id + '@' + e.revision));
    if (automatic) {
      const priority = new Set(candidates.filter(e => e.alwaysTop || visibility.get(e.id + '@' + e.revision) === 'pin'
        || e.scenarioKey?.startsWith('recovery:') || e.summary.toLowerCase().includes(queryLower)
        || e.tags.some(tag => queryLower.includes(tag.toLowerCase()))));
      candidates.sort((a,b) => Number(priority.has(b)) - Number(priority.has(a)) || b.updatedAt.localeCompare(a.updatedAt));
    }

    let scanTruncated = false;
    const bodyById = new Map<string, string>();
    const primaryBm25 = new Bm25Index();
    const synonymBm25 = new Bm25Index();
    const entrySynGroups = new Map<string, string[]>();

    for (const entry of candidates) {
      if (automatic) {
        if (performance.now() >= deadline) {
          scanTruncated = true;
          break;
        }
        const file = fs.lstatSync(this.notePath(entry.scopeTier, entry), { throwIfNoEntry: false });
        if (!file?.isFile()) continue;
        if (file.size > AUTO_NOTE_BYTES) {
          scanTruncated = true;
          continue;
        }
      }
      const body = this.readBody(entry);
      bodyById.set(entry.id, body);
      const rawDoc = `${entry.scopeTag} ${entry.tags.join(" ")} ${entry.summary} ${entry.member} ${entry.concept} ${entry.scenarioKey ?? ""} ${entry.targetPath ?? ""} ${body}`;
      primaryBm25.add(entry.id, expandPrimaryText(rawDoc));
      if (synonymsEnabled) {
        const groups = detectSynonymGroups(rawDoc);
        entrySynGroups.set(entry.id, groups);
        if (groups.length > 0) {
          synonymBm25.add(entry.id, groups.map((g) => `syngrp_${g}`).join(" "));
        }
      }
    }

    const primaryMap = effectiveQuery
      ? new Map(primaryBm25.score(expandPrimaryText(effectiveQuery)).map((h) => [h.id, h.score]))
      : new Map<string, number>();

    const synonymMap = synonymsEnabled && querySynGroups.length > 0 && synonymBm25.size > 0
      ? new Map(synonymBm25.score(querySynGroups.map((g) => `syngrp_${g}`).join(" ")).map((h) => [h.id, h.score]))
      : new Map<string, number>();

    const scored: ContextSearchResult[] = [];
    for (const entry of candidates) {
      const { scopeExact, isForeignProjectScope } = scopeInfoById.get(entry.id)!;

      const body = bodyById.get(entry.id);
      if (body === undefined) continue;
      const searchableLower = `${entry.scenarioKey ?? ""} ${entry.tags.join(" ")} ${entry.summary} ${entry.targetPath ?? ""} ${body}`.toLowerCase();
      const textScore = primaryMap.get(entry.id) ?? 0;
      if (options.ranking === 'bm25') {
        if (textScore > 0) scored.push({ entry, body, score: textScore, hitReason: ['bm25'] });
        continue;
      }
      const recovery = entry.member === 'experience' && entry.scenarioKey?.startsWith('recovery:') && effectiveQuery;
      const signal = recovery && recoveryMatch(entry, body, effectiveQuery, Boolean(automatic));
      if (recovery && !signal) continue;
      const synScore = synonymMap.get(entry.id) ?? 0;
      const queryTagHits = entry.tags.filter((t) => queryLower.includes(t.toLowerCase())).length;
      const tagHits = entry.tags.filter((t) => queryLower.includes(t.toLowerCase()) || activeScopeTags.has(t.toLowerCase())).length;
      const notePathMatch = entry.member === "notes" && entry.targetPath
        ? (
          entry.targetPath === "."
          || (currentPathNorm && (currentPathNorm === entry.targetPath || currentPathNorm.startsWith(`${entry.targetPath.replace(/\/+$/u, "")}/`)))
            ? 1
            : 0
        )
        : 0;
      const specificNotePathMatch = entry.member === "notes" && entry.targetPath && entry.targetPath !== "."
        && Boolean(currentPathNorm && (currentPathNorm === entry.targetPath || currentPathNorm.startsWith(`${entry.targetPath.replace(/\/+$/u, "")}/`)));
      const scenarioMatch = entry.member === "experience" && entry.scenarioKey && queryLower.includes(entry.scenarioKey.toLowerCase()) ? 1 : 0;
      const errorMatch = errorKeyLower && searchableLower.includes(errorKeyLower) ? 1 : 0;
      const symbolMatch = querySymbols.some((sym) => searchableLower.includes(sym)) ? 1 : 0;
      const alwaysTopBoost = entry.alwaysTop === true && entry.member === "memory" ? 1 : 0;

      // Require at least one query-relevant signal (or alwaysTop / specific subdir note) when a non-empty query is given,
      // preventing repo-wide scopeExact or "." directory notes from injecting unrelated noise on every prompt.
      if (
        query.trim()
        && !signal
        && textScore === 0
        && synScore === 0
        && queryTagHits === 0
        && !specificNotePathMatch
        && scenarioMatch === 0
        && errorMatch === 0
        && symbolMatch === 0
        && alwaysTopBoost === 0
      ) {
        // Keep eligible vector-only candidates out of the lexical fallback.
        if (pool) scored.push({ entry, body, score: 0, hitReason: [] });
        continue;
      }

      const hitReason: string[] = [];
      if (signal) hitReason.push(signal);
      if (alwaysTopBoost) hitReason.push("always_top");
      if (errorMatch) hitReason.push("exact_error");
      if (notePathMatch) hitReason.push("exact_path");
      if (symbolMatch) hitReason.push("exact_symbol");
      if (scenarioMatch) hitReason.push("exact_scenario");
      if (scopeExact) hitReason.push("exact_scope");
      if (textScore > 0) hitReason.push("bm25");
      if (synScore > 0) {
        const overlap = querySynGroups.filter((g) => (entrySynGroups.get(entry.id) ?? []).includes(g));
        for (const g of overlap) hitReason.push(`synonym:${g}`);
      }
      if (tagHits > 0) hitReason.push("tag_overlap");

      const trustBonus = entry.trustState === "trial" ? 1.5 : (entry.verified ? 2.5 : 0.5);
      const scopePenalty = isForeignProjectScope ? 0.25 : 1;
      const errorWeight = entry.member === "experience" ? 14 : 10;
      const workflow = workflowStates.get(entry.id + '@' + entry.revision);
      if (workflow) hitReason.push('workflow');
      const base =
        (signal === 'recovery_file' || signal === 'recovery_case' ? errorWeight : 0) +
        (workflow ? 3 : 0) + (alwaysTopBoost * 15)
        + (errorMatch * errorWeight)
        + (scopeExact * 12)
        + (notePathMatch * 10)
        + (scenarioMatch * 8)
        + (symbolMatch * 6)
        + (textScore * 3)
        + (synScore * 1.2)
        + (tagHits * 2)
        + trustBonus;
      const finalScore = Number((base * scopePenalty * freshnessFactor(entry.updatedAt, nowMs) * feedbackFactor(entry)).toFixed(4));
      scored.push({ entry, body, score: finalScore, hitReason });
    }

    // On equal evidence prefer reviewed knowledge over experiments during automatic injection.
    const pending = (entry:ContextIndexEntry) => Number(automatic && entry.trustState === 'trial' || false);
    const pinned = (entry: ContextIndexEntry) => Number(visibility.get(entry.id + '@' + entry.revision) === 'pin');
    scored.sort((a, b) => pinned(b.entry) - pinned(a.entry) || b.score - a.score || pending(a.entry) - pending(b.entry) || a.entry.id.localeCompare(b.entry.id));
    // Check only ranked candidates and their dependencies. Unrelated sources need no disk reads.
    const blockedBy = this.sourceCheck(eligible, nowMs);
    const selected: ContextSearchResult[] = [];
    const emitted = new Set<string>();
    for (const candidate of scored.slice(0, pool || automatic ? 24 : limit * 3)) {
      const { entry } = candidate;
      if (blockedBy(entry)) continue;
      if (automatic) {
        const fingerprint = hashNormalizedText(candidate.body);
        if (!candidate.body || emitted.has(fingerprint) || automatic.visible.some(text => text.includes(candidate.body))
            || !fs.lstatSync(this.notePath(entry.scopeTier,entry),{throwIfNoEntry:false})?.isFile()
            || containsInstructionInjection(candidate.body)) continue;
        emitted.add(fingerprint);
      }
      pool?.push(candidate);
      if (candidate.score > 0 && selected.length < limit) selected.push(candidate);
      if (!pool && selected.length === limit) break;
    }

    let recallId: string | undefined;
    if (selected.length > 0 && options.recordRecall !== false) {
      recallId = this.recordRecallEvent(query, selected, nowMs, options.taskId);
    }

    return {
      items: selected,
      ...(scanTruncated && { scanTruncated }),
      automaticReason: !automatic ? undefined : selected.length ? 'matched' :
        scanTruncated ? 'scan_budget' :
        scored.some(item=>item.score>0) ? 'filtered' : candidates.length ? 'no_match' :
        eligible.some(e=>automatic.seen.has(e.id+'@'+e.revision)) ? 'seen' : 'needs_review',
      globalAccessible,
      synonymsEnabled,
      ...(recallId ? { recallId } : {}),
      note: globalAccessible ? null : "global ~/.craft-context unavailable in sandbox; searched repo context only",
    };
  }

  /** Pure read of an entry's metadata and full markdown body (never records adoption or impressions). */
  explain(id: string, query: string, options: Parameters<CraftContextStore['search']>[1] = {}) {
    const history = this.history(id);
    const entry = history.entry;
    if (!entry) throw new Error('Unknown entry');
    const selected = this.search(query, { ...options, recordRecall: false, previewOnly: true }).items.find(row => row.entry.id === id);
    const reasons: string[] = [];
    const active = this.loadAllActive(options).entries;
    const blockedBy = this.sourceCheck(active, options.nowMs)(entry);
    if (!selected) {
      if (entry.memoryTask && entry.memoryTask !== options.taskId) reasons.push('different-task');
      const timing = timeBlock(entry, options.nowMs);
      if (timing) reasons.push(timing);
      if (entry.trustState === 'paused') reasons.push('paused');
      if (blockedBy) {
        reasons.push('source-changed-or-unavailable');
      }
      if (!active.some((row) => row.id === id)) reasons.push('inactive-or-excluded');
      if (!reasons.length) reasons.push('outside-query-scope-or-rank');
    }
    return {
      id,
      revision: entry.revision,
      state: entry.trustState,
      selected: Boolean(selected),
      blockedBy,
      score: selected?.score ?? null,
      reasons: selected?.hitReason ?? reasons,
      uses: history.uses.filter(event => event.revision === entry.revision).length,
      feedback: history.feedbacks.filter(event => event.revision === entry.revision).length,
    };
  }

  show(id: string): ContextShowResult {
    const found = this.findEntryAcrossTiers(id);
    if (!found) {
      return { ok: false, message: `note not found: ${id}` };
    }
    return {
      ok: true,
      entry: found.entry,
      body: this.readBody(found.entry),
      message: `SHOW | ${found.entry.id}@r${found.entry.revision ?? 1} [${found.entry.scopeTier}:${found.entry.scopeTag}] ${found.entry.trustState}`,
    };
  }

  rebind(id: string, target: string, apply: boolean, expected?: number) {
    const found = this.findEntryAcrossTiers(id);
    if (!found || found.tier !== 'local' || found.entry.member !== 'notes' || !found.entry.sourceDigest
        || !target || path.isAbsolute(target) || target.split(/[\\/]/).includes('..') || /[\r\n]/.test(target)) {
      throw new Error('Expected an indexed local file note and repository-relative path');
    }
    const entry = found.entry;
    const matches = sourceDigest(this.repoRoot, target) === entry.sourceDigest;
    const revision = entry.revision!;
    if (apply) {
      if (!matches || expected !== revision) throw new Error('File content or note revision changed');
      const next = { ...entry, targetPath: target, revision: revision + 1, updatedAt: new Date().toISOString() };
      const body = this.readBody(entry);
      this.writeNoteFile(next, body);
      found.entries[found.index] = next;
      this.writeTierEntries('local', found.entries);
      const saved = this.show(id).entry;
      if (saved?.targetPath !== target) throw new Error('Rebind readback failed');
    }
    return { id, revision, previous: entry.targetPath, target, matches, applied: apply };
  }

  workflow(id: string, action: string, raw: string, apply: boolean) {
    const { entry, body } = this.show(id);
    if (!entry || entry.member !== 'experience' || entry.status !== 'active' || entry.trustState !== 'active') {
      throw new Error('Active experience required');
    }
    const events = this.readLocalEvents();
    const revoked = new Set(events.map(event => event.revokedEventId));
    const revision = entry.revision ?? 1;
    const current = events.filter(event => event.entryId === entry.id && event.revision === revision && !revoked.has(event.eventId));
    const uses = new Map(current.filter(e => e.type === 'use' && e.useId).map(e => [e.useId, e.taskId]));
    const tasks = new Set<string>();
    const evidence = new Set<string>();
    for (const event of current) {
      if (event.type !== 'feedback' || event.outcome !== 'hit' || !event.taskId || !event.evidenceId ||
          !event.useId || uses.get(event.useId) !== event.taskId || tasks.has(event.taskId) || evidence.has(event.evidenceId)) continue;
      tasks.add(event.taskId);
      evidence.add(event.evidenceId);
    }
    const candidate = tasks.size >= 3 && !current.some(e => e.outcome === 'misleading' || e.outcome === 'fail');
    const draft = candidate ? '# ' + entry.summary + '\n\n' + body : null;
    const fingerprint = createHash('sha256').update(JSON.stringify([id, revision, draft])).digest('hex');
    const history = current.filter(event => event.type === 'workflow' && event.sourceSummary === fingerprint);
    let state = history.at(-1)?.workflowState;
    if (action !== 'status') {
      if (!apply || !candidate) throw new Error('Workflow change requires an eligible revision and --apply');
      let comparison: ContextLocalEvent['baseline'];
      let taskId: string | undefined;
      let evidenceId: string | undefined;
      if (action === 'evaluate') {
        const pair = JSON.parse(raw);
        const { baseline, trial } = pair;
        if (pair.fingerprint !== fingerprint || typeof pair.task !== 'string' || !/^[\w.-]{1,128}$/.test(pair.task) ||
            current.some(e => e.taskId === pair.task) || ![baseline, trial].every(item =>
          typeof item?.evidence === 'string' && /^[\w.-]{1,128}$/.test(item.evidence)
              && !evidence.has(item.evidence) && typeof item.pass === 'boolean')
            || baseline.evidence === trial.evidence) throw new Error('Expected independent paired holdout evidence');
        comparison = { pass: baseline.pass, evidence: baseline.evidence };
        taskId = pair.task;
        evidenceId = trial.evidence;
        state = trial.pass ? 'passed' : 'failed';
      } else if (action === 'enable' && state === 'passed') state = 'enabled';
      else if (action === 'disable' && state === 'enabled') state = 'disabled';
      else throw new Error('Invalid workflow transition');
      this.appendLocalEvent({ type: 'workflow',
        eventId: makeShortId('wf', fingerprint + history.length),
        entryId: id,
        at: new Date().toISOString(),
        revision,
        sourceSummary: fingerprint,
        taskId,
        evidenceId,
        baseline: comparison,
        workflowState: state });
    }
    return { candidate, independentTasks: tasks.size, fingerprint, enabled: state === 'enabled', state, draft };
  }

  noteSuggestions(id: string) {
    const notes = this.loadAllActive().entries.filter(row => row.member === 'notes' && row.scopeTier === 'local');
    const note = notes.find(row => row.id === id);
    if (!note) throw new Error('Expected active local note');
    const related = notes.filter(row => row.id !== id && row.scopeTag === note.scopeTag &&
      (row.targetPath === note.targetPath || row.tags.some(tag => note.tags.includes(tag))))
      .slice(0, 10).map(row => row.id);
    const paths: string[] = [];
    let truncated = false;
    if (note.targetPath && note.sourceDigest && sourceDigest(this.repoRoot, note.targetPath) !== note.sourceDigest) {
      const git = spawnSync('git', ['ls-files', '-z', '--cached', '--others', '--exclude-standard'], {
        cwd: this.repoRoot, timeout: 3000, maxBuffer: 1024 * 1024, encoding: 'utf8' });
      if (git.status !== 0) return { related, paths, truncated: true };
      const files = git.stdout.split('\0').filter(name => name && !name.startsWith('.') &&
        !name.includes('/.') && path.extname(name) === path.extname(note.targetPath!));
      truncated = files.length > 64;
      for (const file of files.slice(0, 64)) {
        if (sourceDigest(this.repoRoot, file) === note.sourceDigest && sanitizeNoteText(file) === file) paths.push(file);
      }
    }
    return { related, paths, truncated };
  }

  visibility(id: string, action: string, apply: boolean, expected?: number) {
    const found = this.findEntryAcrossTiers(id);
    if (!found || !['pin', 'hide', 'archive', 'normal'].includes(action) ||
      (apply && (!expected || found.entry.revision !== expected))) throw new Error('Check action, entry and revision');
    const revision = found.entry.revision;
    const state = () => this.readLocalEvents().findLast(event =>
      event.type === 'visibility' && event.entryId === id && event.revision === revision)?.visibility ?? 'normal';
    const before = state();
    if (apply && before !== action) {
      const at = new Date().toISOString();
      this.appendLocalEvent({ eventId: makeShortId('vis', JSON.stringify([id, revision, at, action])),
        type: 'visibility',
        entryId: id,
        revision,
        at,
        visibility: action });
    }
    return { before, current: state(), requested: action, revision, apply };
  }

  /** Resolve a brief's opaque use reference locally without exporting note content. */
  resolveUse(task: string, ref: string) {
    const unavailable = { status: 'unavailable' };
    const file = this.eventsPath();
    const stat = fs.lstatSync(file, { throwIfNoEntry: false });
    if (!stat?.isFile() || stat.size > 8 * 1024 * 1024) return unavailable;
    const matches = this.readLocalEvents().filter(e => e.type === 'use' && e.taskId === task &&
      typeof e.useId === 'string' && createHash('sha256').update(JSON.stringify(e.useId)).digest('hex') === ref);
    const [event] = matches;
    if (matches.length !== 1 || !event?.entryId || !event.actionId || !Number.isSafeInteger(event.revision) ||
      event.revision! < 1 || !(Date.parse(event.at) <= Date.now())) return unavailable;
    const active = this.loadAllActive().entries;
    const entries = active.filter((e) => e.id === event.entryId);
    const [entry] = entries;
    if (entries.length !== 1 || !entry || (entry.memoryTask && entry.memoryTask !== task) ||
      timeBlock(entry)) return unavailable;
    const current = entry.revision;
    if (current === undefined || !Number.isSafeInteger(current) || current < event.revision!) return unavailable;
    const versions = { adoptedRevision: event.revision, currentRevision: current };
    if (current !== event.revision) return { status: 'revision-changed', ...versions };
    if (this.sourceCheck(active)(entry)) {
      return { status: 'source-changed-or-unavailable', ...versions };
    }
    return { status: 'current', ...versions };
  }

  // Only the lead acknowledges a delivered question. A resolution is a pointer, never permission.
  attention(kind: string, task: string, decision: string, impact: string) {
    if (kind === 'routine') return {route:'silent'};
    if (kind === 'later') return {route:'review'};
    if (!['blocked','critical','asked','asked-critical','resolved','resolved-critical'].includes(kind)
      || ![task, decision, impact].every(v=>/^[a-zA-Z0-9_.:-]{1,128}$/u.test(v))) throw Error('Invalid attention request');
    const key = createHash('sha256').update(JSON.stringify([task,decision,impact,kind.includes('critical')])).digest('hex');
    const previous = this.readLocalEvents().findLast(e=>e.type==='attention' && e.evidenceId===key);
    if (previous?.actionId==='resolved') return {route:'check-source'};
    const state = kind.startsWith('asked') ? 'asked' : kind.startsWith('resolved') ? 'resolved' : 'reserved';
    const now = Date.now();
    if (state === 'reserved' && previous && (previous.actionId==='asked'
      || now - Date.parse(previous.at) < 60_000)) return {route:'waiting'};
    if (state==='reserved' || state!==previous?.actionId) {
      this.appendLocalEvent({type:'attention',actionId:state,evidenceId:key,at:new Date(now).toISOString(),
        eventId:makeShortId('evt',key+state+now)});
    }
    return {route:state==='reserved' ? 'ask' : state==='resolved' ? 'check-source' : 'waiting'};
  }

  checkFiles(task: string, useId: string, files: readonly string[]) {
    const events = this.readLocalEvents();
    const revoked = new Set(events.filter(e=>e.type==='revoke').map(e=>e.revokedEventId));
    const live = events.filter(e=>!revoked.has(e.eventId));
    const use = live.find(e=>e.type==='use' && e.useId===useId && e.taskId===task);
    const scope = this.taskScope(task);
    if (!use?.fileDigest || !use.entryId || !scope || !sameScope(scope, use)) return 'unavailable';
    const active = this.loadAllActive().entries;
    const entry = active.find(e=>e.id===use.entryId && e.revision===use.revision);
    if (!entry || this.sourceCheck(active)(entry) || timeBlock(entry)) return 'unavailable';
    const digest = fileSetDigest(this.repoRoot, files, useId);
    if (!digest) return 'unavailable';
    const outcome = digest === use.fileDigest ? 'hit' : 'fail';
    const last = live.findLast(e=>e.type==='file-check' && e.useId===useId);
    if (last?.outcome !== outcome) this.appendLocalEvent({
      type:'file-check', taskId:task, useId, entryId:use.entryId, revision:use.revision, outcome,
      at:new Date().toISOString(), eventId:makeShortId('evt', JSON.stringify([useId,outcome,last?.eventId]))
    });
    return outcome === 'hit' ? 'preserved' : 'changed';
  }

  /** Record explicit adoption of a specific entry revision within a task & action. */
  use(input: ContextUseInput): ContextUseResult {
    const found = this.findEntryAcrossTiers(input.id);
    if (!found) {
      return { ok: false, message: `note not found: ${input.id}` };
    }
    const nowIso = input.nowIso ?? new Date().toISOString();
    if ((found.entry.memoryTask && found.entry.memoryTask !== input.taskId)
        || timeBlock(found.entry)) {
      return { ok: false, message: 'Temporary note outside task or lifetime' };
    }
    const revision = input.revision ?? found.entry.revision ?? 1;
    if (revision !== (found.entry.revision ?? 1)) return {ok:false,message:"Entry revision changed"};
    const tags = new Set([this.defaultRepoScope, 'repo/' + path.basename(this.repoRoot).toLowerCase()]);
    const active = this.loadAllActive().entries.filter((entry) => {
      const scope = this.projectScope(entry, tags);
      return (!scope.isForeignProjectScope || scope.boundLocal) &&
        (!entry.scopeTag.startsWith('device/') || entry.scopeTag === 'device/' + process.platform);
    });
    if (!found.entry.verified || found.entry.needsVerification ||
        !active.some((row) => row.id === input.id) || this.sourceCheck(active)(found.entry)) {
      return { ok: false, message: 'Entry or source unavailable. Review the dependency chain with explain.' };
    }
    const events = this.readLocalEvents();
    const visibility = events.findLast((e) => e.type === 'visibility' && e.entryId === input.id && e.revision === revision)?.visibility;
    if (visibility === 'hide' || visibility === 'archive') return { ok: false, message: 'Restore visibility before adopting this entry' };
    const revoked = new Set(events.filter(e=>e.type==='revoke').map(e=>e.revokedEventId));
    const scope = this.taskScope(input.taskId);
    if (!scope) return { ok: false, message: 'Task state does not match the current worktree' };
    const prior = events.find((e) => e.type === 'use' && sameScope(scope, e) && e.entryId === input.id && e.revision === revision
      && e.taskId === input.taskId && e.actionId === input.actionId && !revoked.has(e.eventId));
    if ((prior?.sessionId && input.sessionId && prior.sessionId !== input.sessionId) ||
        (prior?.host && input.host && prior.host !== input.host)) { return { ok: false, message: 'This action already belongs to a different host or session' }; }
    const host = prior?.host || input.host || undefined;
    const sessionId = prior?.sessionId || input.sessionId;
    const useId = prior?.useId ?? makeShortId("use", `${input.taskId}|${input.id}|${revision}|${input.actionId}|${nowIso}|${Math.random()}`);
    const fileDigest = input.preserve && fileSetDigest(this.repoRoot, input.preserve, useId);
    if ((input.preserve && !fileDigest) || (prior && prior.fileDigest !== fileDigest))
      return {ok:false,message:'Unavailable or conflicting file baseline'};
    // Search results and full displays have separate provenance. Never link a
    // later lookup to an earlier action, even if both share a millisecond.
    const earlier = prior ? events.slice(0, events.indexOf(prior)) : events;
    const display = earlier.findLast((e) => (e.type === 'display' || e.type === 'recall') && !revoked.has(e.eventId)
      && (e.taskId ? e.taskId === input.taskId && sameScope(scope, e) :
        Boolean(e.type === 'display' && host && host === e.host && sessionId && sessionId === e.sessionId))
      && (!input.recallId || e.recallId === input.recallId) && Date.parse(e.at) <= Date.parse(prior?.at ?? nowIso)
      && e.entries?.some(ref=>ref.id===input.id && ref.revision===revision));
    if (input.recallId && (!display || (prior?.recallId && prior.recallId !== input.recallId))) { return { ok: false, message: 'Recall does not match this adoption' }; }
    if (prior && !prior.recallId && display?.recallId) {
      this.appendLocalEvent({ type: 'use-link',
        eventId: makeShortId('evt', 'link|' + useId),
        at: nowIso,
        taskId: input.taskId,
        entryId: input.id,
        revision,
        useId,
        recallId: display.recallId,
        host: host ?? display.host,
        sessionId });
    }
    if (!prior) this.appendLocalEvent({
      fileDigest,
      ...scope,
      eventId: makeShortId("evt", `use|${useId}`),
      type: "use",
      at: nowIso,
      useId,
      taskId: input.taskId,
      sessionId,
      recallId: display?.recallId,
      host: host ?? display?.host,
      entryId: found.entry.id,
      revision,
      actionId: input.actionId,
    });
    return {
      ok: true,
      useId,
      recallId: prior?.recallId ?? display?.recallId,
      entryId: found.entry.id,
      revision,
      taskId: input.taskId,
      actionId: input.actionId,
      message: `USE | ${useId} | ${found.entry.id}@r${revision} task=${input.taskId} action=${input.actionId}`,
    };
  }

  /** Find Top 1-2 most similar active or stale notes in the same tier for mandatory Upsert dedup / stale revival. */
  findSimilar(tier: ContextScopeTier, scopeTag: string, tags: readonly string[], summary: string, member?: ContextMember): ContextIndexEntry[] {
    const candidates = this.readTierEntries(tier).entries.filter((e) => e.status === "active" || e.status === "stale");
    if (candidates.length === 0) return [];
    const query = `${tags.join(" ")} ${summary}`.trim();
    if (!query) return [];
    // An identical conclusion warrants review across members. Fuzzy overlap is only
    // meaningful within a member: a preference and a procedure can share a phrase.
    const fact = normalizeFact(summary);
    const exact = candidates.filter(e => normalizeFact(e.summary) === fact);
    if (exact.length) return exact.slice(0, 2);
    const bm25 = new Bm25Index();
    for (const entry of candidates) {
      if (member && entry.member !== member) continue;
      bm25.add(entry.id, `${entry.tags.join(" ")} ${entry.summary}`);
    }
    const byId = new Map(candidates.map((e) => [e.id, e]));
    const scopeLower = scopeTag.toLowerCase();
    const hits = bm25
      .score(query)
      .filter((h) => {
        const entry = byId.get(h.id)!;
        const sameScope = entry.scopeTag.toLowerCase() === scopeLower;
        return h.score > (sameScope ? 0.5 : 1.2);
      })
      .slice(0, 2);
    return hits.map((h) => byId.get(h.id)!);
  }

  private collectConsistencyWarnings(entry: ContextIndexEntry): readonly ConceptConsistencyIssue[] {
    if (entry.member !== "knowledge" && entry.concept !== "rule" && entry.concept !== "decision") return [];
    return this.checkConsistency().issues.filter((issue) => issue.recordIds.includes(entry.id));
  }

  /**
   * Enforce 4 write redlines + datasec redaction + optimistic revision check +
   * mandatory Top 1-2 Upsert (`UPDATE` / `SUPERSEDE`) before persisting.
   */
  private persistVerified(input: ContextUpsertInput): ContextUpsertResponse {
    return this.upsert({...input,[verifiedInternally]:true});
  }

  private draftSourcesAvailable(relations: readonly ContextRelation[] = []): boolean {
    const origins = relations.filter(link => link.kind === 'derives_from');
    if (!origins.length) return true;
    const local = this.profile().items.filter(row => row.scopeTier === 'local');
    return origins.every(link => local.some(row => row.id === link.targetId &&
      (!link.sourceRevision || link.sourceRevision === row.revision)));
  }

  // A suspension does not turn an unproven experience into an established one.
  private awaitingReuse(entry: ContextIndexEntry, events?: readonly ContextLocalEvent[]) {
    if (entry.member !== 'experience' || entry.trustState === 'active') return false;
    if (entry.trustState !== 'paused' && entry.trustState !== 'stale') return true;
    const prior = (events ?? this.readLocalEvents()).findLast((e) => e.entryId === entry.id && e.revision === entry.revision &&
      e.type === 'feedback' && (e.priorTrustState === 'active' || e.priorTrustState === 'trial'));
    return prior?.priorTrustState !== 'active';
  }

  upsert(input: ContextUpsertInput): ContextUpsertResponse {
    let bindingVerified = false;
    if (!input[verifiedInternally] && input.verified && !input.draft && !input.confirmedByUser &&
        (input.member === 'knowledge' || input.member === 'experience')) {
      const quote = input.sections.conclusion.trim();
      const matches = quote.length >= 4 && quote === input.summary.trim();
      const file = input.targetPath;
      const cited = matches && file && sourceDigest(this.repoRoot,file) &&
        fs.readFileSync(path.resolve(this.repoRoot,file),'utf8').includes(quote);
      const derived = matches && input.relations?.some(link => {
        if (link.kind !== 'derives_from') return false;
        const source = this.show(link.targetId).entry;
        return source?.verified && source.trustState === 'active' && source.summary === quote;
      });
      if (!cited && !derived) {
        if (input.scopeTier !== 'local') return {ok:false,status:'rejected',message:'Missing project evidence'};
        input = {...input,draft:true};
      } else bindingVerified = true;
    }
    if (input.confirmedByUser && input.verified) input = {...input, evidenceId: input.evidenceId || 'user-confirmation'};
    if (input.member === 'notes') {
      if (!NOTE_SUBJECTS.includes(input.subjectType ?? 'note')) {
        return {ok:false, status:'rejected', message:'Unknown note subject'};
      }
      if (input.verified && !input.draft && !input.confirmedByUser) {
        const file = input.targetPath;
        const quote = input.sections.conclusion.trim();
        if (input.subjectType === 'device' || !file || !sourceDigest(this.repoRoot, file) ||
            quote.length < 4 || quote !== input.summary.trim() ||
            !fs.readFileSync(path.resolve(this.repoRoot,file),'utf8').includes(quote)) {
          return {ok:false, status:'rejected', message:'Use a private draft or cite a matching project source'};
        }
        bindingVerified = true;
      }
    }
    if (!VALID_MEMBERS.has(input.member)) {
      return { ok: false, status: "rejected", message: `invalid member: ${input.member}` };
    }
    if (!isConceptKind(input.concept)) {
      return { ok: false, status: "rejected", message: `invalid concept kind: ${input.concept}` };
    }
    if (input.scopeTier === 'team' && !input.confirmShare)
      return {ok:false,status:'rejected',message:'Explicit team sharing confirmation required'};
    if ((input.draft === true || input.trustState === 'draft') && input.scopeTier === "team") {
      return { ok: false, status: "rejected", message: "draft observations can only be saved to local/global scope, not team" };
    }

    const previous = input.action === 'update' ? this.findEntryAcrossTiers(input.targetId ?? '')?.entry : undefined;
    const start = input.validFrom ?? previous?.validFrom;
    const end = input.expiresAt ?? previous?.expiresAt;
    if ((start !== undefined && !validInstant(start)) || (end !== undefined && !validInstant(end))
        || (start && end && Date.parse(start) >= Date.parse(end))) {
      return { ok: false, status: 'rejected', message: 'Invalid applicability window: expected validFrom < expiresAt' };
    }
    const temporary = ['memory', 'notes'].includes(input.member) &&
      (input.expiresAt !== undefined || /这次|暂时|本次|仅本轮/.test(input.summary + input.sections.boundary));
    if (temporary && (input.scopeTier !== 'local' || !input.taskId || !/^[\w.-]{1,128}$/.test(input.taskId)
        || (input.expiresAt !== undefined && !(Date.parse(input.expiresAt) > Date.now())))) {
      return { ok: false, status: 'rejected', message: 'Temporary preferences require local --task and a valid future expiry' };
    }
    if (temporary && input.member === 'memory' && input.verified) bindingVerified = true;
    const binding = {
      ...(start ? { validFrom: new Date(start).toISOString() } : {}),
      ...(end || temporary ? { expiresAt: new Date(end ?? Date.now() + 86400000).toISOString() } : {}),
      ...(temporary ? { memoryTask: input.taskId } : {}),
    };
    const isDraft = input.draft === true || input.trustState === "draft";
    if (isDraft && !this.draftSourcesAvailable(input.relations ?? previous?.relations))
      return {ok:false, status:'rejected', message:'Review the local source before deriving a draft'};
    if (input.member === 'memory' && !isDraft && !temporary && !input.confirmedByUser)
      return {ok:false,status:'rejected',message:'Durable memory requires user confirmation'};
    const summaryClean = sanitizeNoteText(input.summary).trim().replace(/\s+/gu, " ").slice(0, 120);
    const injectionDetected = containsInstructionInjection(
      `${input.summary}\n${input.sections.conclusion}\n${input.sections.boundary}\n${input.sections.verification}`,
    );
    if (injectionDetected && !input.confirmedByUser) {
      return {
        ok: false,
        status: "rejected",
        violations: [{ code: "instruction_injection", message: "instruction-like text rejected; quarantine as draft or confirm manually" }],
        message: "write rejected by instruction-injection filter: quarantine as draft or use explicit --confirm-user",
      };
    }
    const sanitizedSections: ThreeSectionNoteInput = {
      conclusion: sanitizeNoteText(injectionDetected ? "[REDACTED_INSTRUCTION_INJECTION]" : input.sections.conclusion || (isDraft ? summaryClean : "")),
      boundary: sanitizeNoteText(injectionDetected ? "[REDACTED_INSTRUCTION_INJECTION]" : input.sections.boundary || (isDraft ? (input.targetPath || input.scopeTag || "本地观察") : "")),
      verification: sanitizeNoteText(injectionDetected ? "[REDACTED_INSTRUCTION_INJECTION]" : input.sections.verification || (isDraft ? "待核实草稿" : "")),
    };
    const redline = checkWriteRedlines({
      text: summaryClean,
      verified: isDraft ? true : input.verified,
      sections: sanitizedSections,
      requireThreeSections: true,
    });
    if (!redline.allowed) {
      return {
        ok: false,
        status: "rejected",
        violations: redline.violations,
        message: `write rejected by redlines: ${redline.violations.map((v) => `${v.code}(${v.message})`).join("; ")}`,
      };
    }

    const nowIso = input.nowIso ?? new Date().toISOString();
    const tierEntries = this.readTierEntries(input.scopeTier).entries;
    const action = input.action ?? "create";

    if (action === "create" && !input.forceNew) {
      // Recovery entries share a fixed template. Their identity comes from the
      // checked scenario and candidate, not the words in that template.
      const similar = input[recoveryProof]
        ? tierEntries.filter(e => e.status !== 'superseded' &&
            (e.scenarioKey === input.scenarioKey || e.summary === summaryClean)).slice(0, 2)
        : this.findSimilar(input.scopeTier, input.scopeTag, input.tags, summaryClean, input.member);
      if (similar.length > 0) {
        return {
          ok: false,
          status: "duplicate_check_required",
          similar,
          message: `found ${similar.length} similar note(s); re-run with --action update --target <id> or --action supersede --target <id> (or --force-new)`,
        };
      }
    }

    const newEvidenceRef: ContextEvidenceRef | undefined = input.evidenceId
      ? {
        evidenceId: input.evidenceId,
        ...(input.taskId ? { taskId: input.taskId } : {}),
        kind: input[recoveryProof] ? 'fail_to_pass' :
          input.confirmedByUser && (input[verifiedInternally] || input.evidenceId === 'user-confirmation') ? 'user_confirmed' : 'verify',
        ...input[recoveryProof],
        summary: sanitizeNoteText(input.sections.verification || "verified"),
        recordedAt: nowIso,
      }
      : undefined;

    const shouldStampRepoId = input.scopeTag.toLowerCase() === this.defaultRepoScope
      || input.scopeTag.toLowerCase() === `repo/${path.basename(this.repoRoot).toLowerCase()}`;

    if (action === "update") {
      const idx = tierEntries.findIndex((e) => e.id === input.targetId);
      if (idx === -1) return { ok: false, status: "rejected", message: `target note not found: ${input.targetId ?? "(none)"}` };
      const old = normalizeEntry(tierEntries[idx]!);
      const currentRev = old.revision ?? 1;
      if (input.expectedRevision !== undefined && currentRev !== input.expectedRevision) {
        return {
          ok: false,
          status: "revision_conflict",
          entry: old,
          message: `revision conflict on ${old.id}: expected r${input.expectedRevision}, actual r${currentRev}; please re-read before retrying`,
        };
      }
      const nextRev = currentRev + 1;
      const normTargetPath = input.targetPath !== undefined ? input.targetPath.replace(/\\/gu, "/").replace(/^\.\//u, "") : old.targetPath;
      const sourceHead = normTargetPath ? readGitHeadShort(this.repoRoot) : undefined;
      const digest = normTargetPath && sourceDigest(this.repoRoot, normTargetPath);
      if (old.sourceDigest && !digest && normTargetPath !== old.targetPath) {
        return { ok: false, status: 'rejected', message: 'Source file unavailable. Restore or rebind before review.' };
      }
      const mergedEvidence = newEvidenceRef ? [newEvidenceRef] : [];
      const nextCounterExamples = input.counterExample
        ? [
          ...(old.counterExamples ?? []),
          {
            id: makeShortId("ce", `${old.id}|${nextRev}|${input.counterExample}`),
            text: sanitizeNoteText(input.counterExample),
            ...(input.taskId ? { taskId: input.taskId } : {}),
            ...(input.evidenceId ? { evidenceId: input.evidenceId } : {}),
            revision: nextRev,
            recordedAt: nowIso,
          },
        ]
        : old.counterExamples;
      let nextTrust: ContextTrustState = isDraft ? 'draft' : (input.trustState ?? 'active');
      if (!isDraft && input.member === 'experience' && this.awaitingReuse(old)) nextTrust = 'trial';
      const updated = normalizeEntry({
        ...old,
        ...binding,
        revision: nextRev,
        ...(old.repoId ? { repoId: old.repoId } : (shouldStampRepoId ? { repoId: this.repoId } : {})),
        member: input.member,
        concept: input.concept,
        scopeTag: input.scopeTag,
        tags: [...new Set(input.tags.map((t) => t.trim()).filter(Boolean))],
        summary: summaryClean,
        verified: isDraft ? false : input.verified,
        status: "active",
        trustState: nextTrust,
        needsVerification: isDraft || !(bindingVerified || input.sourceSummary || old.sourceSummary || mergedEvidence.length),
        ...(input.sourceSummary !== undefined ? { sourceSummary: sanitizeNoteText(input.sourceSummary) } : {}),
        ...(mergedEvidence ? { evidenceRefs: mergedEvidence } : {}),
        ...(nextCounterExamples ? { counterExamples: nextCounterExamples } : {}),
        hitCount: 0, failCount: 0, impressionCount: 0, consecutiveFails: 0,
        updatedAt: nowIso,
        ...(input.subjectType !== undefined ? { subjectType: input.subjectType } : {}),
        ...(input.targetPath !== undefined ? { targetPath: normTargetPath } : {}),
        ...(sourceHead ? { sourceHead } : {}),
        ...(digest ? { sourceDigest: digest } : {}),
        ...(input.branchRef !== undefined ? { branchRef: input.branchRef.trim() || undefined } : {}),
        ...(input.worktreePath !== undefined ? {
          worktreePath: input.worktreePath.trim()
            ? path.resolve(this.repoRoot, input.worktreePath.trim()) : undefined,
        } : {}),
        ...(input.scenarioKey !== undefined ? { scenarioKey: input.scenarioKey } : {}),
        relations: this.bindSources(input.relations ?? old.relations ?? []),
      });
      tierEntries[idx] = updated;
      this.writeNoteFile(updated, redline.formattedBody);
      this.writeTierEntries(input.scopeTier, tierEntries);
      this.appendLocalEvent({
        eventId: makeShortId("evt", `rev|${updated.id}|${nextRev}|${nowIso}`),
        type: "revision",
        at: nowIso,
        entryId: updated.id,
        revision: nextRev,
        action: "update",
        summary: updated.summary,
        boundary: sanitizedSections.boundary,
        ...(updated.sourceSummary ? { sourceSummary: updated.sourceSummary } : {}),
        ...(input.taskId ? { taskId: input.taskId } : {}),
        ...(input.evidenceId ? { evidenceId: input.evidenceId } : {}),
      });
      const consumedDrafts = this.consumeMatchingDrafts(updated, redline.formattedBody, input.taskId, input[promotedRetrospective]);
      const warnings = this.collectConsistencyWarnings(updated);
      return {
        ok: true,
        status: "updated",
        entry: updated,
        ...(warnings.length > 0 ? { warnings } : {}),
        ...(consumedDrafts > 0 ? { consumedDrafts } : {}),
        message: `UPDATED | ${updated.id}@r${nextRev} | ${updated.summary}`,
      };
    }

    let initialTrust: ContextTrustState = isDraft ? 'draft' : (input.trustState ?? 'active');
    if (action === "supersede") {
      const idx = tierEntries.findIndex((e) => e.id === input.targetId);
      if (idx === -1) return { ok: false, status: "rejected", message: `target note not found for supersede: ${input.targetId ?? "(none)"}` };
      const old = normalizeEntry(tierEntries[idx]!);
      if (!isDraft && input.member === 'experience' && this.awaitingReuse(old)) initialTrust = 'trial';
      if (input.expectedRevision !== undefined && (old.revision ?? 1) !== input.expectedRevision) {
        return {
          ok: false,
          status: "revision_conflict",
          entry: old,
          message: `revision conflict on ${old.id}: expected r${input.expectedRevision}, actual r${old.revision ?? 1}; please re-read before retrying`,
        };
      }
    }

    const id = `${input.member.slice(0, 3)}_${createHash("sha256").update(`${input.scopeTag}|${summaryClean}|${nowIso}|${Math.random()}`).digest("hex").slice(0, 10)}`;
    const file = `notes/${id}.md`;
    const normTargetPath = input.targetPath ? input.targetPath.replace(/\\/gu, "/").replace(/^\.\//u, "") : undefined;
    const sourceHead = normTargetPath ? readGitHeadShort(this.repoRoot) : undefined;
    const counterExamples: ContextCounterExample[] | undefined = input.counterExample
      ? [{
        id: makeShortId("ce", `${id}|1|${input.counterExample}`),
        text: sanitizeNoteText(input.counterExample),
        ...(input.taskId ? { taskId: input.taskId } : {}),
        ...(input.evidenceId ? { evidenceId: input.evidenceId } : {}),
        revision: 1,
        recordedAt: nowIso,
      }]
      : undefined;

    const created = normalizeEntry({
      id,
      revision: 1,
      ...(shouldStampRepoId ? { repoId: this.repoId } : {}),
      member: input.member,
      concept: input.concept,
      scopeTier: input.scopeTier,
      scopeTag: input.scopeTag,
      ...binding,
      tags: [...new Set(input.tags.map((t) => t.trim()).filter(Boolean))],
      summary: summaryClean,
      verified: isDraft ? false : input.verified,
      status: "active",
      trustState: initialTrust,
      needsVerification: isDraft || !(bindingVerified || input.sourceSummary || newEvidenceRef),
      ...(input.sourceSummary ? { sourceSummary: sanitizeNoteText(input.sourceSummary) } : {}),
      ...(newEvidenceRef ? { evidenceRefs: [newEvidenceRef] } : {}),
      ...(counterExamples ? { counterExamples } : {}),
      hitCount: 0,
      failCount: 0,
      consecutiveFails: 0,
      updatedAt: nowIso,
      file,
      ...(action === "supersede" && input.targetId
        ? { supersedes: input.targetId,
          relations: [...this.bindSources(input.relations ?? []), { kind: 'supersedes' as const, targetId: input.targetId }] }
        : (input.relations?.length ? { relations: this.bindSources(input.relations) } : {})),
      ...(input.subjectType ? { subjectType: input.subjectType } : {}),
      ...(normTargetPath ? { targetPath: normTargetPath } : {}),
      ...(sourceHead ? { sourceHead } : {}),
      ...(normTargetPath ? { sourceDigest: sourceDigest(this.repoRoot, normTargetPath) } : {}),
      ...(input.branchRef?.trim() ? { branchRef: input.branchRef.trim() } : {}),
      ...(input.worktreePath?.trim() ? {
        worktreePath: path.resolve(this.repoRoot, input.worktreePath.trim()),
      } : {}),
      ...(input.scenarioKey ? { scenarioKey: input.scenarioKey } : {}),
      ...(input.alwaysTop ? { alwaysTop: true } : {}),
    });

    if (action === "supersede") {
      const idx = tierEntries.findIndex((e) => e.id === input.targetId);
      tierEntries[idx] = { ...tierEntries[idx]!, status: "superseded", trustState: "superseded", supersededBy: id, updatedAt: nowIso };
      this.writeNoteFile(tierEntries[idx], this.readBody(tierEntries[idx]));
    }

    tierEntries.push(created);
    this.writeNoteFile(created, redline.formattedBody);
    this.writeTierEntries(input.scopeTier, tierEntries);
    this.appendLocalEvent({
      eventId: makeShortId("evt", `rev|${created.id}|1|${nowIso}`),
      type: "revision",
      at: nowIso,
      entryId: created.id,
      revision: 1,
      action: action === "supersede" ? "supersede" : "create",
      summary: created.summary,
      boundary: sanitizedSections.boundary,
      ...(created.sourceSummary ? { sourceSummary: created.sourceSummary } : {}),
      ...(input.taskId ? { taskId: input.taskId } : {}),
      ...(input.evidenceId ? { evidenceId: input.evidenceId } : {}),
    });
    const consumedDrafts = this.consumeMatchingDrafts(created, redline.formattedBody, input.taskId, input[promotedRetrospective]);
    const warnings = this.collectConsistencyWarnings(created);
    return {
      ok: true,
      status: action === "supersede" ? "superseded" : "created",
      entry: created,
      ...(warnings.length > 0 ? { warnings } : {}),
      ...(consumedDrafts > 0 ? { consumedDrafts } : {}),
      message: `${action === "supersede" ? "SUPERSEDED" : "CREATED"} | ${created.id}@r1 [${created.trustState}] | ${created.summary}`,
    };
  }

  /** No recovery writes, body content, paths or prompt text in this diagnostic. */
  pipeline(taskId?: string) {
    const localMembers = { knowledge:0, memory:0, experience:0, notes:0 };
    let unboundProjectRecords = 0;
    const states: Record<string,number> = {};
    const scopes = {local:0,team:0,global:0};
    const unavailable: ContextScopeTier[] = [];
    let missingProvenance = 0, missingEvidence = 0, projectScopedGlobal = 0, expired = 0, portable = 0;
    for (const tier of ['local','team','global'] as const) {
      let index;
      try { index = this.readTierEntries(tier,false); }
      catch { unavailable.push(tier); continue; }
      if (!index.accessible) unavailable.push(tier);
      for (const row of index.entries) {
        scopes[tier]++;
        if (tier === 'local') localMembers[row.member]++;
        const state = row.trustState ?? row.status;
        states[state] = (states[state] ?? 0) + 1;
        if (!row.sourceDigest && !row.sourceSummary && !row.evidenceRefs?.length &&
            !row.relations?.some(link=>link.kind==='derives_from')) missingProvenance++;
        if (row.needsVerification || !row.verified) missingEvidence++;
        if (timeBlock(row) === 'expired') expired++;
        if (tier === 'global' && /^(repo|project)\//iu.test(row.scopeTag)) {
          projectScopedGlobal++;
          if (!row.repoId) unboundProjectRecords++;
        }
        if (tier === 'global' && row.sourceSummary === portableSource && state === 'active') portable++;
      }
    }
    const {events,truncatedLog} = this.readEventLog();
    const revoked = new Set(events.filter(e=>e.type==='revoke').map(e=>e.revokedEventId));
    const live = events.filter(e=>!revoked.has(e.eventId));
    const displays = live.filter(e=>e.type==='display' && (e.entries?.length || e.hostBodyHashes?.length));
    const pointers = live.reduce((n,e)=>n+(e.type==='display' ? e.pointers?.length ?? 0 : 0),0);
    const uses = live.filter(e=>e.type==='use' && e.useId && e.taskId);
    const displayed = new Set(displays.flatMap(e=>(e.entries ?? []).map(ref=>
      JSON.stringify([e.recallId,ref.id,ref.revision,e.taskId ?? null,e.taskId ? null : e.sessionId,e.taskId ? null : e.host]))));
    const searches = live.filter((e) => e.type === 'recall' && e.taskId && e.recallId);
    const searched = new Set(searches.flatMap((e) => (e.entries ?? []).map((ref) =>
      JSON.stringify([e.recallId, ref.id, ref.revision, e.taskId]))));
    const offered = new Set([...searches, ...displays].filter((e) => e.taskId).flatMap((e) =>
      (e.entries ?? []).map((ref) => JSON.stringify([ref.id, ref.revision, e.taskId]))));
    const adopted = new Set<string>();
    let linkedUses = 0;
    let linkedSearchUses = 0;
    for (const e of uses) {
      if (!e.recallId) continue;
      if (searched.has(JSON.stringify([e.recallId, e.entryId, e.revision, e.taskId]))) linkedSearchUses++;
      else if (!displayed.has(JSON.stringify([e.recallId, e.entryId, e.revision, e.taskId, null, null]))) {
        if (e.host && e.sessionId && displayed.has(JSON.stringify([e.recallId, e.entryId, e.revision, null, e.sessionId, e.host]))) linkedUses++;
        continue;
      }
      adopted.add(JSON.stringify([e.entryId, e.revision, e.taskId]));
      linkedUses++;
    }
    const checks = new Map(live.filter(e=>e.type==='file-check').map(e=>[e.useId,e.outcome]));
    const fileChecks = uses.filter(e=>checks.get(e.useId)==='hit').length;
    const settled = live.filter(e=>e.type==='feedback');
    const { settledUses, totals } = pipelineQuality(live);
    const unresolved = uses.filter(e=>!settledUses.has(e.useId!) && !checks.has(e.useId));
    const scope = taskId ? this.taskScope(taskId) : undefined;
    return { scopes, states, localMembers, unboundProjectRecords, unavailable, missingProvenance, cases:suggestCases(events),
      ...(taskId && { pending: unresolved.filter((e) => e.taskId === taskId && scope && sameScope(e, scope)).map((e) => ({ id: e.entryId, revision: e.revision, useId: e.useId })) }),
      splitIndexes:[path.join(os.homedir(),'.craft-context'),path.join(resolveCraftDataRoot(),'global')]
        .every(dir=>fs.existsSync(path.join(dir,'index.yaml'))), missingEvidence, projectScopedGlobal, expired, portable,
      storage: this.globalDir === path.join(os.homedir(),'.craft-context') ? 'legacy' : 'configured',
      events:{ truncatedLog, pointers, interruptions:live.filter(e=>e.type==="attention" && e.actionId==="asked").length, displays:displays.length, unboundDisplays:displays.filter(e=>!e.taskId).length,
        uses: uses.length,
        linkedUses,
        linkedSearchUses,
        offered: offered.size,
        linkedAdoptions: adopted.size,
        adoptionRate: offered.size ? adopted.size / offered.size : null,
        unknownUses: unresolved.length,
        fileChecks,
        fileChanges: uses.filter((e) => checks.get(e.useId) === 'fail').length,
        feedback: settled.length,
        ...totals,
        counterexamples:settled.filter(e=>e.outcome==='misleading').length } };
  }

  quality(id: string, revision?: number) {
    const entry = this.findEntryAcrossTiers(id)?.entry;
    if (!entry?.revision) return;
    const current = entry.revision;
    const selected = revision ?? current;
    if (!Number.isSafeInteger(selected) || selected < 1 || selected > current) return;
    const { events, truncatedLog } = this.readEventLog();
    return { id, currentRevision: current, truncatedLog, ...memoryQuality(events, id, selected) };
  }

  effect(id: string) {
    const quality = this.quality(id);
    if (!quality) return;
    const { revision, displayed, adopted, successful, failed } = quality;
    return { revision, displayed, adopted, successful, failed, unknown: adopted - successful - failed };
  }

  /** Apply feedback bound to a prior `use` event ID. */
  feedbackFromUse(
    useId: string,
    outcome: ContextFeedbackOutcome,
    nowIso = new Date().toISOString(),
    options: Omit<ContextFeedbackOptions, "useId" | "source"> = {},
  ): ContextFeedbackResult {
    const useEv = this.readLocalEvents().find((e) => e.type === "use" && e.useId === useId);
    if (!useEv || !useEv.entryId) {
      return { ok: false, demoted: false, message: `use record not found: ${useId}` };
    }
    if ((options.taskId && options.taskId !== useEv.taskId) || (options.revision && options.revision !== useEv.revision)) {
      return { ok:false, demoted:false, message:"Use belongs to a different task or revision" };
    }
    return this.feedback(useEv.entryId, outcome, nowIso, {
      ...options,
      useId,
      taskId: options.taskId ?? useEv.taskId,
      revision: options.revision ?? useEv.revision,
      source: "use",
    });
  }

  /**
   * Apply per-entry settled feedback to notes recorded in `ctx-session.json`.
   * Uses a per-entry `settledIds` map (Breakpoint 3 fix) so settling id1 never blocks id2
   * and retrying an already-settled ID never double-counts.
   */
  feedbackFromSession(
    outcome: ContextFeedbackOutcome,
    nowIso = new Date().toISOString(),
    onlyIds?: readonly string[],
    options: Omit<ContextFeedbackOptions, "source"> = {},
  ): SessionFeedbackResult {
    if (emptyFeedbackSelection(onlyIds) || options.useId) return invalidFeedbackSelection('expected session entry IDs');
    const receiptPath = this.inputPath('ctx-session.json', options.taskId);
    if (!fs.existsSync(receiptPath)) {
      return { ok: true, skipped: true, results: [], message: "FEEDBACK | no active ctx-session.json receipt" };
    }
    let receipt: SessionReceipt;
    try {
      receipt = JSON.parse(fs.readFileSync(receiptPath, "utf8")) as SessionReceipt;
    } catch {
      return { ok: false, skipped: true, results: [], message: "FEEDBACK | malformed ctx-session.json receipt" };
    }
    if (options.taskId && receipt.taskId && receipt.taskId !== options.taskId) {
      return { ok: true, skipped: true, results: [], message: 'FEEDBACK | unrelated session receipt' };
    }
    // Backward compat for legacy boolean-consumed receipts lacking settledIds map
    if (receipt.consumed === true && !receipt.settledIds) {
      return { ok: true, skipped: true, results: [], message: "FEEDBACK | current session receipt already recorded" };
    }
    const settledIds: Record<string, { outcome: string; at: string; eventId?: string; revision?: number }> = { ...(receipt.settledIds ?? {}) };
    const revById = new Map((receipt.entries ?? []).map((e) => [e.id, e.revision]));
    let ids = Array.isArray(receipt.injectedIds)
      ? [...new Set(receipt.injectedIds.filter((v): v is string => typeof v === "string" && v.trim().length > 0))]
      : [];
    // Check the entire receipt before excluding settled entries. A retry must never target a sibling.
    if (options.counterExample?.trim()) outcome = 'misleading';
    if (onlyIds) {
      const allow = new Set(onlyIds);
      ids = ids.filter(id => allow.has(id));
      if (ids.length !== allow.size) return invalidFeedbackSelection('requested IDs are not in this session');
    } else if (ids.length !== 1 && (outcome === 'fail' || outcome === 'misleading' || options.narrowBoundary || options.splitScenario)) {
      return invalidFeedbackSelection('select the affected session entries with --id ID or --ids A,B');
    }
    if (ids.length === 0) {
      return { ok: true, skipped: true, results: [], message: "FEEDBACK | no matching injected note IDs in session receipt" };
    }
    const pendingIds = ids.filter((id) => !settledIds[id]);
    if (pendingIds.length === 0) {
      return { ok: true, skipped: true, results: [], message: "FEEDBACK | current session receipt already recorded for requested IDs" };
    }

    const results = pendingIds.map((id) => {
      const res = this.feedback(id, outcome, nowIso, {
        ...options,
        taskId: options.taskId ?? receipt.taskId,
        revision: options.revision ?? revById.get(id),
        source: "session",
      });
      if (res.ok && !res.skipped) {
        settledIds[id] = { outcome, at: nowIso, eventId: res.eventId, revision: revById.get(id) };
      }
      return { id, ok: res.ok, demoted: res.demoted, paused: res.paused, skipped: res.skipped, message: res.message };
    });

    const allInjected = Array.isArray(receipt.injectedIds) ? receipt.injectedIds.filter((v): v is string => typeof v === "string") : [];
    const allSettled = allInjected.length > 0 && allInjected.every((id) => Boolean(settledIds[id]));
    atomicWriteFileSync(
      this.sessionReceiptPath(options.taskId),
      `${JSON.stringify({ ...receipt, settledIds, consumed: allSettled, feedbackOutcome: outcome, feedbackAt: nowIso }, null, 2)}\n`,
    );
    const ok = results.every((r) => r.ok);
    const skippedAll = results.every((r) => r.skipped === true);
    return { ok, skipped: skippedAll, results, message: results.map((r) => r.message).join("\n") };
  }

  /** Remove only drafts captured into the verified note. */
  private consumeMatchingDrafts(entry: ContextIndexEntry, body: string, taskId?: string, retrospectiveId?: string): number {
    const draftsPath = this.inputPath('ctx-drafts.jsonl', taskId, true);
    if (!fs.existsSync(draftsPath)) return 0;
    const rawLines = fs.readFileSync(draftsPath, "utf8").split(/\r?\n/u).filter((l) => l.trim());
    if (rawLines.length === 0) return 0;
    const entrySummaryLower = entry.summary.toLowerCase();
    const entryBodyLower = body.toLowerCase();
    const entryTargetLower = (entry.targetPath ?? "").toLowerCase();
    const entryScenarioLower = (entry.scenarioKey ?? "").toLowerCase();
    const entryTagsLower = new Set(entry.tags.map((t) => t.toLowerCase()));

    const kept: string[] = [];
    let removed = 0;
    for (const line of rawLines) {
      let matched = false;
      try {
        const draft = JSON.parse(line) as Partial<ContextDraftRecord>;
        // Retrospectives share a tag and file. Only the reviewed candidate can consume one.
        if (retrospectiveId || draft.source === 'retrospective') {
          if (draft.source === 'retrospective' && (!draft.taskId || draft.taskId === taskId) &&
              retrospectiveId === retrospectiveCandidateId(draft)) removed++;
          else kept.push(line);
          continue;
        }
        const err = typeof draft.errorType === "string" ? draft.errorType.trim().toLowerCase() : "";
        const file = typeof draft.file === "string" ? draft.file.trim().toLowerCase() : "";
        const headline = typeof draft.headline === "string" ? draft.headline.trim().toLowerCase() : "";
        const errMatch = Boolean(err && err !== "unknown_error" && (entryScenarioLower === err || entryTagsLower.has(err)));
        const fileMatch = Boolean(file && file !== "unknown" && (
          entryTargetLower === file
          || entrySummaryLower.includes(file)
          || entryBodyLower.includes(file)
        ));
        const headPrefix = headline.slice(0, 40);
        const sumPrefix = entrySummaryLower.slice(0, 40);
        const headlineMatch = headline.length >= 8 && (
          (headPrefix.length >= 8 && entrySummaryLower.includes(headPrefix))
          || (sumPrefix.length >= 8 && headline.includes(sumPrefix))
        );
        const sameTarget = !entry.targetPath || !file || file === 'unknown' ||
          entry.targetPath === draft.file?.replace(/\\/gu, '/').replace(/^\.\//u, '');
        matched = sameTarget && (!draft.taskId || draft.taskId === taskId) && (errMatch || fileMatch || headlineMatch);
      } catch {
        matched = false;
      }
      if (matched) removed += 1;
      else kept.push(line);
    }
    if (removed > 0) {
      // Shadow a consumed legacy ledger, even when empty, without mutating it or resurrecting old drafts.
      const taskScoped = path.basename(path.dirname(path.dirname(draftsPath))) === 'tasks';
      const target = taskScoped ? path.dirname(this.sessionReceiptPath(taskId)) : this.runtimeTmpDir();
      atomicWriteFileSync(path.join(target, 'ctx-drafts.jsonl'), kept.length ? kept.join('\n') + '\n' : '');
    }
    return removed;
  }

  /**
   * Apply verified feedback from `verify-last.json` (Breakpoint 2 fix):
   * Validates freshness (<= 24h and not older than recall), task/usage binding,
   * and deduplicates by `(taskId, entryId, revision, evidenceId)`.
   * Warns and skips cleanly when receipt is stale, unrelated, or lacks binding.
   */
  feedbackFromVerify(
    nowIso = new Date().toISOString(),
    onlyIds?: readonly string[],
    options: { taskId?: string } = {},
  ): SessionFeedbackResult {
    if (emptyFeedbackSelection(onlyIds)) return invalidFeedbackSelection('expected non-empty verification entry IDs');
    const verifyPath = this.inputPath('verify-last.json', options.taskId, true);
    if (!fs.existsSync(verifyPath)) {
      return { ok: true, skipped: true, results: [], message: "FEEDBACK | no verify-last.json outcome found" };
    }
    let verifyData: VerifyReceipt;
    try {
      verifyData = JSON.parse(fs.readFileSync(verifyPath, "utf8")) as typeof verifyData;
    } catch {
      return { ok: false, skipped: true, results: [], message: "FEEDBACK | malformed verify-last.json" };
    }
    const task = options.taskId;
    if (task && verifyData.taskId === task && verifyData.ok && verifyData.ctxUseId) {
      // The explicit --from-verify path must not promote before a pending
      // recurrence for another action on this same entry has been checked.
      const use = this.readLocalEvents().find(e=>e.type==='use' && e.taskId===task && e.useId===verifyData.ctxUseId);
      if (use?.entryId && (!onlyIds || onlyIds.includes(use.entryId))) {
        const dir = path.dirname(this.sessionReceiptPath(task));
        for (const row of pendingFailures(dir,task)) {
          this.scoreVerification(path.join(dir,VERIFICATION_QUEUE),row,nowIso,[use.entryId],options,row);
        }
      }
    }
    return this.scoreVerification(verifyPath, verifyData, nowIso, onlyIds, options);
  }

  private scoreVerification(verifyPath:string, verifyData:VerifyReceipt, nowIso:string,
    onlyIds:readonly string[] | undefined, options:{taskId?:string}, queued?:PendingVerification): SessionFeedbackResult {
    const started = performance.now();
    if (typeof verifyData.ok !== "boolean") {
      return { ok: false, skipped: true, results: [], message: "FEEDBACK | verify-last.json missing boolean ok" };
    }

    const nowMs = Date.parse(nowIso);
    const verifyAtStr = typeof verifyData.at === "string" ? verifyData.at : "";
    const verifyMs = verifyAtStr ? Date.parse(verifyAtStr) : Number.NaN;
    if (!Number.isFinite(verifyMs)) {
      return {
        ok: true,
        skipped: true,
        results: [],
        message: "FEEDBACK | WARN verify-last.json lacks valid timestamp/evidence binding; skipped scoring (supply --use-id or --evidence-id)",
      };
    }
    if (nowMs - verifyMs > VERIFY_FRESHNESS_MS || verifyMs - nowMs > 60_000) {
      return {
        ok: true,
        skipped: true,
        results: [],
        message: `FEEDBACK | WARN verify-last.json is stale (${verifyAtStr}); skipped scoring`,
      };
    }

    const receiptPath = this.inputPath('ctx-session.json', options.taskId);
    let receipt: SessionReceipt | null = null;
    if (fs.existsSync(receiptPath)) {
      try {
        receipt = JSON.parse(fs.readFileSync(receiptPath, "utf8")) as SessionReceipt;
      } catch {
        receipt = null;
      }
    }

    const verifyTaskId = typeof verifyData.taskId === "string" && verifyData.taskId.trim() ? verifyData.taskId.trim() : undefined;
    const requestedTaskId = options.taskId ?? receipt?.taskId;
    if (verifyTaskId && requestedTaskId && verifyTaskId !== requestedTaskId) {
      return {
        ok: true,
        skipped: true,
        results: [],
        message: `FEEDBACK | WARN verify-last.json belongs to unrelated task (${verifyTaskId} != ${requestedTaskId}); skipped scoring`,
      };
    }

    const effectiveTaskId = verifyTaskId ?? requestedTaskId;
    const verifyCtxIds = Array.isArray(verifyData.ctxSessionIds)
      ? verifyData.ctxSessionIds.filter((v): v is string => typeof v === "string" && v.trim().length > 0)
      : [];
    const events = this.readLocalEvents();
    const revoked = new Set(events.filter(e=>e.type==='revoke').map(e=>e.revokedEventId));
    const taskUses = effectiveTaskId
      ? events.filter((e) => e.type === "use" && e.taskId === effectiveTaskId && e.entryId && !revoked.has(e.eventId))
      : [];
    const hasBinding = Boolean(verifyData.evidenceId) || verifyCtxIds.length > 0 || taskUses.length > 0 || Boolean(verifyTaskId && receipt?.taskId === verifyTaskId);
    if (!hasBinding) {
      return {
        ok: true,
        skipped: true,
        results: [],
        message: "FEEDBACK | WARN verify-last.json lacks task/usage/session binding; skipped scoring (run craft-ctx use or provide evidence)",
      };
    }

    if (receipt?.at) {
      const recallMs = Date.parse(receipt.at);
      if (Number.isFinite(recallMs) && verifyMs < recallMs - 5_000 && taskUses.length === 0) {
        return {
          ok: true,
          skipped: true,
          results: [],
          message: `FEEDBACK | WARN verify-last.json (${verifyAtStr}) predates current recall (${receipt.at}); skipped scoring`,
        };
      }
    }

    // Only a check explicitly linked to a prior action may score that revision.
    const use = taskUses.find(e => e.useId && e.useId === verifyData.ctxUseId);
    if (!verifyTaskId || !use?.entryId || !use.actionId || !use.revision || !Number.isFinite(Date.parse(use.at))
        || Date.parse(use.at) > verifyMs) {
      return { ok: true, skipped: true, results: [], message: "FEEDBACK | no verified action binding; skipped scoring" };
    }
    if (!matchesTaskScope(this.repoRoot, path.dirname(this.sessionReceiptPath(verifyTaskId)), verifyTaskId, verifyData, queued, use)) { return { ok: true, skipped: true, results: [], message: 'FEEDBACK | task scope changed; skipped scoring' }; }
    const bound = this.findEntryAcrossTiers(use.entryId)?.entry;
    const scenario = bound?.scenarioKey;
    const checked = verifiedRunId(verifyData);
    const runKey = checked && (queued?.runKey ?? checked);
    let evidenceId = typeof verifyData.evidenceId === 'string' && verifyData.evidenceId.trim()
      ? verifyData.evidenceId.trim() : (runKey ?? use.useId!);
    const skip = { ok: true, skipped: true, results: [], message: 'FEEDBACK | check outside recovery scope' };
    const proofs = verifyData.assertionEvidence;
    // The adopting task can settle another action on the just-promoted revision,
    // but cannot score an edited revision or add a new vote to the old one.
    const justPromoted = bound?.revision === use.revision + 1 &&
      events.some(e=>e.type==='revision' && e.action==='promote' && e.entryId===use.entryId &&
        e.revision===bound.revision && e.taskId===use.taskId) &&
      (verifyData.ok ? events.some(e=>e.type==='feedback' && e.entryId===use.entryId && e.revision===use.revision &&
        e.taskId===use.taskId && e.outcome==='hit' && !revoked.has(e.eventId)) : scenario?.startsWith('recovery:'));
    if (!bound || (bound.revision !== use.revision && !justPromoted) || bound.trustState === 'paused' || timeBlock(bound, nowMs)
        || this.sourceCheck(this.loadAllActive().entries, nowMs)(bound) || verifyData.mutatedDuringRun === true
        || (verifyData.ok && (!behavioralReceipt(verifyData) || (verifyData.exitCode !== undefined && verifyData.exitCode !== 0)))
        || (proofs !== undefined && (!Array.isArray(proofs) || proofs.some(proof => proof?.reason !== 'verified'
          || !(proof.expected > 0) || proof.missing !== 0)))) return skip;
    let target: RecoveryTarget | undefined;
    if (scenario?.startsWith('recovery:')) {
      if (bound.scopeTier !== 'local' || bound.repoId !== this.repoId || !verifyPath.startsWith(this.runtimeTmpDir() + path.sep)
          || bound.status !== 'active' || process.env.CRAFT_CTX_AUTO_PROMOTE === 'off') return skip;
      const [, check, failure] = scenario.split(':');
      const origin = bound.evidenceRefs?.find(ref => ref.kind === 'fail_to_pass');
      if (verifyData.ok) {
        if (!runKey || checkKey(verifyData.testCommands, !!queued) !== check || !origin?.targetDigest || !origin.changeDigest || !origin.taskId) return skip;
        const candidate = recoveryTarget(verifyData, origin.caseIds);
        if (!candidate || bound.evidenceRefs?.some(ref => (ref.kind !== 'use_feedback' || ref.taskId !== verifyTaskId) &&
          (ref.targetDigest === candidate.targetDigest || ref.changeDigest === candidate.changeDigest))) return skip;
        target = candidate;
        evidenceId = runKey;
      } else {
        const { signature } = verifyData;
        const observed = queued?.failureKey ?? (signature?.file && signature.errorType && typeof signature.headline === 'string'
          ? recurrenceKey(signature.file, signature.errorType, signature.headline) : undefined);
        if (verifyData.status !== 'fail' || verifyData.exitCode !== 1 || verifyData.mutatedDuringRun !== false
            || !verifyData.diffHash || checkKey(verifyData.commands, !!queued) !== check || !ranRecoveryCases(verifyData, origin?.caseIds)
            || !observed || observed !== failure) {
          return skip;
        }
        // Retries and multiple use IDs in one task represent one adverse observation.
        evidenceId = makeShortId('recurrence', JSON.stringify([verifyTaskId, scenario]));
      }
    } else if (verifyData.status && (verifyData.status !== 'pass' || !verifyData.ok)) return skip;
    const verified = verifyData.ok ? runKey : scenario?.startsWith('recovery:');
    if ((queued && !verified) || events.some(e=>e.type==='feedback' && e.useId===use.useId
        && e.evidenceId===evidenceId && revoked.has(e.eventId))) return skip;
    const outcome: ContextFeedbackOutcome = verifyData.ok ? "hit" : "fail";
    const candidateIds = [use.entryId].filter(id => !onlyIds || onlyIds.includes(id));
    const revById = new Map([[use.entryId, use.revision]]);
    if (candidateIds.length === 0) {
      return { ok: true, skipped: true, results: [], message: "FEEDBACK | no bound note IDs to score from verify-last.json" };
    }

    const results = candidateIds.map((id) => {
      const res = this.feedback(id, outcome, nowIso, {
        useId: use.useId,
        taskId: effectiveTaskId,
        evidenceId,
        revision: revById.get(id),
        source: "verify",
        [recoveryProof]: target,
        ...(verified && verifyPath.startsWith(this.runtimeTmpDir() + path.sep)
          ? { [boundVerification]: proofs?.length ? 'assertions' : 'tests' } : {}),
      });
      return { id, ok: res.ok, demoted: res.demoted, paused: res.paused, skipped: res.skipped, message: res.message };
    });

    if (receipt && receipt.taskId === effectiveTaskId && fs.existsSync(receiptPath)) {
      const settledIds = { ...(receipt.settledIds ?? {}) };
      for (const r of results) {
        if (r.ok && !r.skipped) {
          settledIds[r.id] = { outcome, at: nowIso, revision: revById.get(r.id) };
        }
      }
      atomicWriteFileSync(this.sessionReceiptPath(options.taskId), `${JSON.stringify({ ...receipt, settledIds, feedbackAt: nowIso }, null, 2)}\n`);
    }

    const skippedAll = results.every((r) => r.skipped === true);
    const ok = results.every((r) => r.ok);
    if (ok && !skippedAll) {
      const demoted = results.filter(r=>r.demoted).length;
      recordTrace({
        plugin:'craft-context', cmd:'feedback', taskId:effectiveTaskId, repoRoot:this.repoRoot,
        outcome:demoted ? 'stale' : 'ok', durationMs:performance.now()-started,
        metrics:{from_verify:true, use_ref:createHash('sha256').update(use.useId!).digest('hex'),
          feedback_outcome:outcome, count:results.length, demoted_stale:demoted}
      });
    }
    return { ok, skipped: skippedAll, results,
      ...(ok && !skippedAll && { scoredUse:use.useId, scoredOutcome:outcome }), message: results.map((r) => r.message).join("\n") };
  }

  reviewPortable(summary: string, boundary: string, revised: string, confirmation: string, apply: boolean) {
    if (!this.projectDir || path.dirname(path.dirname(this.projectDir)) !== this.globalDir) throw Error('Use a private Git context');
    return reviewRule(this.globalDir, summary, boundary, revised, confirmation, apply);
  }

  recheck(id: string, expectedRevision: number | undefined, apply: boolean) {
    const found = this.findEntryAcrossTiers(id);
    if (!found || found.entry.revision !== expectedRevision) throw Error('Expected current suspended template');
    const { entry, tier } = found;
    const rule = portableRule(this.globalDir, entry.summary);
    if (!rule || (tier === 'global' && entry.scenarioKey !== rule.id)) throw Error('Unsupported template');
    const boundary = rule.revised;
    const proofKey = rule.id ?? entry.summary;
    // The first counterexample can precede the creation of any global entry.
    if (tier === 'local') {
      const global = this.readTierEntries('global');
      if (!this.projectDir || path.dirname(path.dirname(this.projectDir)) !== this.globalDir
          || entry.member !== 'experience' || entry.concept !== 'procedure' || entry.targetPath
          || !global.accessible || global.entries.some((e) => e.summary === entry.summary)) throw Error('Use suspended global template');
      reopenProof(this.globalDir, proofKey, apply, () => {
        const result = this.persistVerified({ scopeTier: 'global',
          member: 'experience',
          concept: 'procedure',
          summary: entry.summary,
          forceNew: true,
          verified: true,
          trustState: 'paused',
          scopeTag: 'personal',
          tags: ['通用经验'],
          scenarioKey: rule.id,
          sourceSummary: portableSource,
          sections: { conclusion: entry.summary, boundary, verification: '待两个独立项目复验' } });
        if (!result.ok) throw Error('Cannot stage reviewed template');
      });
    } else {
      if (tier !== 'global' || entry.sourceSummary !== portableSource || entry.trustState !== 'paused') throw Error('Expected suspended template');
      const next = { ...entry, revision: expectedRevision! + 1, updatedAt: new Date().toISOString() };
      reopenProof(this.globalDir, proofKey, apply, () => {
        const body = this.readBody(entry).replace(/^触发边界[：:].*$/mu, `触发边界：${boundary}`);
        this.writeNoteFile(next, body);
        found.entries[found.index] = next;
        this.writeTierEntries('global', found.entries);
      });
    }
    return { id, boundary, applied: apply, requiredProjects: 2 };
  }

  private recordPortableExperience(entry: ContextIndexEntry, blocked: boolean, task = '', evidence = '') {
    if (!this.projectDir
        || path.dirname(path.dirname(this.projectDir)) !== this.globalDir
        || !this.repositoryId || entry.scopeTier !== 'local'
        || entry.member !== 'experience' || entry.concept !== 'procedure' || entry.targetPath) return;
    const global = this.readTierEntries('global');
    const existing = global.entries.findIndex((e) => e.summary === entry.summary
      && e.sourceSummary === portableSource);
    const prior = global.entries[existing];
    // A revoked local approval must never suppress a counterexample to an already shared rule.
    const rule = blocked && prior ? { id: prior.scenarioKey, summary: prior.summary, boundary: '', revised: '' } : portableRule(this.globalDir, entry.summary);
    if (!rule || (prior && prior.scenarioKey !== rule.id)) return;
    let { boundary } = rule;
    const { revised, summary } = rule;
    if (prior && this.readBody(prior).includes(`触发边界：${revised}`)) boundary = revised;
    const body = this.readBody(entry);
    if (!blocked && (extractConclusionLine(body) !== entry.summary
        || /^触发边界[：:]\s*(.+)$/mu.exec(body)?.[1]?.trim() !== boundary)) return;
    const ready = recordProof(this.globalDir, rule.id ?? summary, path.basename(this.projectDir),
      this.repositoryId, task, evidence, blocked);
    if (!global.accessible) return;
    if (prior && (blocked || (ready && prior.trustState === 'paused' && boundary === revised))) {
      const paused: ContextIndexEntry = { ...prior, trustState: blocked ? 'paused' : 'active', needsVerification: blocked };
      global.entries[existing] = paused;
      this.writeNoteFile(paused, this.readBody(paused));
      this.writeTierEntries('global', global.entries);
    }
    if (!ready || global.entries.some((item) => item.summary === summary) || this.isTombstoned(this.readTierTombstones('global'), undefined, entry.summary)) return;
    this.persistVerified({ scopeTier: 'global',
      member: 'experience',
      concept: 'procedure',
      summary,
      forceNew: true,
      verified: true,
      scopeTag: 'personal',
      tags: ['通用经验'],
      scenarioKey: rule.id,
      sourceSummary: portableSource,
      sections: { conclusion: summary, boundary, verification: portableSource } });
  }

  /**
   * Record per-entry feedback (`hit` | `fail` | `misleading` | `unknown`), with:
   *   - Deduplication by `(taskId, entryId, revision, evidenceId)`
   *   - Immediate `paused` trustState on explicit counter-example (`misleading` or `--counter-example`) + derived entry check
   *   - Optional boundary narrowing & split-scenario creation preserving unaffected scope
   *   - Auto-demotion to `stale` after `staleFailThreshold` consecutive failures
   */
  feedback(
    id: string,
    reportedOutcome: ContextFeedbackOutcome,
    nowIso = new Date().toISOString(),
    options: ContextFeedbackOptions = {},
  ): ContextFeedbackResult {
    const found = this.findEntryAcrossTiers(id);
    if (!found) {
      return { ok: false, demoted: false, message: `note not found: ${id}` };
    }
    const { tier, entries, index } = found;
    const current = normalizeEntry(found.entry);
    const currentRev = current.revision ?? 1;
    const targetRev = options.revision ?? currentRev;

    // Persist an explicit counterexample as negative evidence even after neutral feedback.
    const outcome = options.counterExample?.trim() ? 'misleading' : reportedOutcome;
    // Changing the evidence ID on a retry does not create another independent task.
    const taskFailure = outcome === 'fail' && Boolean(options.taskId);
    if (taskFailure && !options.evidenceId?.trim()) {
      return { ok: true,
        skipped: true,
        entry: current,
        demoted: false,
        message: 'FEEDBACK | provide task failure evidence before scoring' };
    }
    const events = this.readLocalEvents();
    const revoked = new Set(events.filter(e => e.type === 'revoke').map(e => e.revokedEventId));
    const prior = events.filter(e => e.type === 'feedback' && e.entryId === id && e.revision === targetRev && !revoked.has(e.eventId));
    const task = prior.filter(e => e.taskId === options.taskId);
    const verification = options[boundVerification];
    // Settle every adoption once, independently of the single task-level vote.
    const sameOutcome = task.filter(e => e.outcome === outcome);
    const supplemental = !!options.taskId && !options.narrowBoundary && (sameOutcome.length > 0 ||
      (outcome === 'hit' && task.some(e => e.outcome === 'fail' || e.outcome === 'misleading')));
    const skip = { ok: true, skipped: true, entry: current, demoted: false, message: 'FEEDBACK | duplicate or unbound outcome' };
    if (targetRev > currentRev || !Number.isSafeInteger(targetRev) || targetRev < 1) return skip;
    if (targetRev === currentRev && (!current.verified || current.trustState === 'draft' || current.trustState === 'candidate')) {
      return { ...skip, message: 'FEEDBACK | Review the draft before giving feedback' };
    }
    const trial = this.awaitingReuse(current, events);
    if (outcome === 'hit' && trial && !options.useId && !options.narrowBoundary) {
      return { ...skip, message: 'FEEDBACK | Trial experience requires a bound --use-id' };
    }
    if (options.narrowBoundary && outcome !== 'misleading') {
      const before = /^触发边界[：:]\s*(.+)$/mu.exec(this.readBody(current))?.[1] ?? '';
      const after = normalizeFact(sanitizeNoteText(options.narrowBoundary));
      if (current.member === 'memory' || !after || after === normalizeFact(before) || containsInstructionInjection(options.narrowBoundary)) {
        return { ...skip, message: 'FEEDBACK | Review the boundary with an explicit update' };
      }
    }
    if (outcome === 'hit' && current.scenarioKey?.startsWith('recovery:') && !options[recoveryProof] && !options.narrowBoundary) {
      return { ...skip, message: 'FEEDBACK | 恢复经验需用原测试在不同变更上复验，再用 --from-verify 反馈' };
    }
    if (options.useId && !events.some(e => e.type === 'use' && e.useId === options.useId && e.entryId === id
        && e.taskId === options.taskId && e.revision === targetRev && e.actionId && Date.parse(e.at) <= Date.parse(nowIso))) return skip;
    if (outcome === 'hit' && options.useId && !verification && options.source !== 'verify'
        && (!options.evidenceId?.trim() || options.evidenceId === options.useId)) return skip;
    if (outcome === 'misleading' && !options.taskId && task.some(e => e.outcome === 'misleading'
        && e.counterExample === options.counterExample)) return skip;
    if (options.taskId && !options.narrowBoundary && sameOutcome.some(e =>
      (!options.useId || e.useId === options.useId) && (!verification || e.verification))) return skip;
    if (options.evidenceId && !options.narrowBoundary) {
      if (outcome !== 'misleading' && prior.some(e => e.evidenceId === options.evidenceId && e.taskId !== options.taskId)) return skip;
      const duplicate = task.some(e => e.outcome === outcome && e.evidenceId === options.evidenceId);
      const repeatedHit = outcome === 'hit' && !options.counterExample
        && current.evidenceRefs?.some((ref) =>
          ref.evidenceId === options.evidenceId
          || (options.taskId && ref.taskId === options.taskId));
      if (!supplemental && (duplicate || repeatedHit)) {
        return {
          ok: true,
          skipped: true,
          entry: current,
          demoted: false,
          message: `FEEDBACK | skipped duplicate evidence (${options.evidenceId}) for ${current.id}@r${targetRev}`,
        };
      }
    }

    const eventId = makeShortId("evt", `fb|${current.id}|${targetRev}|${outcome}|${options.evidenceId ?? ""}|${nowIso}|${Math.random()}`);
    this.appendLocalEvent({
      eventId,
      type: "feedback",
      priorTrustState: current.trustState,
      at: nowIso,
      entryId: current.id,
      revision: targetRev,
      outcome,
      ...(options.taskId ? { taskId: options.taskId } : {}),
      ...(options.useId ? { useId: options.useId } : {}),
      ...(options.evidenceId ? { evidenceId: options.evidenceId } : {}),
      ...(options.counterExample ? { counterExample: sanitizeNoteText(options.counterExample) } : {}),
      source: options.source ?? "direct",
      ...(verification ? { verification } : {}),
      ...(supplemental ? { supplemental } : {}),
      ...(supplemental && options[recoveryProof] ? { recoveryProof: options[recoveryProof] } : {}),
    });

    // Late adverse evidence belongs to the adopted revision. Flag the current
    // revision for review without attributing the old failure to it.
    if (targetRev !== currentRev) {
      const review = outcome === 'misleading' || (outcome === 'fail' && !!verification);
      if (review) {
        this.recordPortableExperience(current,true);
        entries[index] = { ...current, needsVerification: true };
        this.writeTierEntries(tier, entries);
      }
      return {
        ok: true,
        skipped: !(supplemental && verification && outcome === 'hit'),
        eventId,
        entry: entries[index],
        demoted: false,
        message: review
          ? `FEEDBACK | 已保留 r${targetRev} 的负反馈，当前修订 r${currentRev} 需复核`
          : `FEEDBACK | 已记录 r${targetRev} 的反馈，当前修订 r${currentRev} 计数不变`,
      };
    }

    if (supplemental) return { ok: true, eventId, entry: current, demoted: false, message: 'FEEDBACK | action linked' };
    if (outcome === "unknown") {
      return {
        ok: true,
        eventId,
        entry: current,
        demoted: false,
        message: `FEEDBACK | ${current.id}@r${currentRev} | outcome=unknown (neutral; hits=${current.hitCount} fails=${current.failCount})`,
      };
    }

    const hasCounterExample = outcome === 'misleading';
    const nextEvidenceRefs = [...(current.evidenceRefs ?? [])];
    if (options.evidenceId && options.evidenceId !== options.useId && outcome === 'hit' && !options.narrowBoundary) {
      const dupEv = nextEvidenceRefs.some((e) => e.evidenceId === options.evidenceId && (e.taskId ?? "") === (options.taskId ?? ""));
      if (!dupEv) {
        nextEvidenceRefs.push({
          evidenceId: options.evidenceId,
          ...(options.taskId ? { taskId: options.taskId } : {}),
          kind: options.useId ? "use_feedback" : "verify",
          ...options[recoveryProof],
          recordedAt: nowIso,
        });
      }
    }

    const nextCounterExamples = [...(current.counterExamples ?? [])];
    if (hasCounterExample) {
      const ceText = sanitizeNoteText(options.counterExample || "marked misleading");
      nextCounterExamples.push({
        id: makeShortId("ce", `${current.id}|${currentRev}|${eventId}`),
        text: ceText,
        ...(options.taskId ? { taskId: options.taskId } : {}),
        ...(options.evidenceId ? { evidenceId: options.evidenceId } : {}),
        revision: currentRev,
        recordedAt: nowIso,
      });
    }

    const isFailLike = outcome === "fail" || outcome === "misleading";
    const consecutiveFails = outcome === "fail" ? current.consecutiveFails + 1 : (outcome === "hit" ? 0 : current.consecutiveFails);
    const demoted = outcome === "fail" && consecutiveFails >= this.staleFailThreshold;
    let nextRevision = currentRev;
    let nextTrust: ContextTrustState = current.trustState ?? "active";
    let nextStatus: ContextEntryStatus = current.status;
    let paused = false;

    if (hasCounterExample) {
      nextTrust = "paused";
      paused = true;
    } else if (demoted) {
      nextStatus = "stale";
      nextTrust = "stale";
    }

    // Check derived entries across all tiers when a counter-example pauses an entry
    const affectedDerivedIds: string[] = [];
    if (hasCounterExample) {
      for (const t of ["team", "local", "global"] as const) {
        const loaded = t === tier ? entries : this.readTierEntries(t).entries;
        let mutated = false;
        for (let i = 0; i < loaded.length; i += 1) {
          const item = loaded[i]!;
          if (item.relations?.some((r) => r.kind === "derives_from" && r.targetId === current.id)) {
            affectedDerivedIds.push(item.id);
            if (!item.needsVerification) {
              loaded[i] = { ...item, needsVerification: true, updatedAt: nowIso };
              mutated = true;
            }
          }
        }
        if (mutated && t !== tier) this.writeTierEntries(t, loaded);
      }
    }

    // Optional immediate boundary narrowing to keep unaffected scope active while recording counter-example
    let bodyToWrite: string | null = null;
    if (options.narrowBoundary && !hasCounterExample && current.sourceSummary !== portableSource) {
      const cleanBoundary = sanitizeNoteText(options.narrowBoundary);
      bodyToWrite = replaceBoundaryLine(this.readBody(current), cleanBoundary);
      nextRevision = currentRev + 1;
      nextTrust = trial || (current.scenarioKey?.startsWith('recovery:') && promotionEvidenceCount(current) < 2)
        ? 'trial' : 'active';
      nextStatus = "active";
      paused = false;
      this.appendLocalEvent({
        eventId: makeShortId("evt", `narrow|${current.id}|${nextRevision}|${nowIso}`),
        type: "revision",
        at: nowIso,
        entryId: current.id,
        revision: nextRevision,
        action: "narrow",
        summary: current.summary,
        boundary: cleanBoundary,
        ...(options.taskId ? { taskId: options.taskId } : {}),
        ...(options.evidenceId ? { evidenceId: options.evidenceId } : {}),
      });
    }

    // The new boundary needs a fresh adoption. Keep only the original source proof on a trial.
    const evidenceRefs = bodyToWrite && nextTrust === 'trial'
      ? nextEvidenceRefs.filter((ref) => ref.kind !== 'use_feedback').slice(0, 1) : nextEvidenceRefs;
    const updated = normalizeEntry({
      ...current,
      revision: nextRevision,
      hitCount: bodyToWrite ? 0 : current.hitCount + Number(outcome === 'hit'),
      failCount: bodyToWrite ? 0 : current.failCount + Number(isFailLike),
      consecutiveFails: bodyToWrite ? 0 : consecutiveFails,
      status: nextStatus,
      trustState: nextTrust,
      evidenceRefs,
      ...(nextCounterExamples.length > 0 ? { counterExamples: nextCounterExamples } : {}),
      updatedAt: nowIso,
    });
    entries[index] = updated;
    if (bodyToWrite !== null || paused || demoted) this.writeNoteFile(updated, bodyToWrite ?? this.readBody(current));
    this.writeTierEntries(tier, entries);

    // Optional split-scenario entry for counter-example (so both scenarios recall the right entry!)
    let splitEntry: ContextIndexEntry | undefined;
    if (options.splitScenario) {
      const splitRes = this.persistVerified({
        member: current.member,
        concept: current.concept,
        scopeTier: current.scopeTier,
        scopeTag: current.scopeTag,
        tags: [...new Set([...(options.splitScenario.tags ?? current.tags), "counter-example"])],
        summary: options.splitScenario.summary,
        sections: {
          conclusion: options.splitScenario.conclusion,
          boundary: options.splitScenario.boundary,
          verification: options.splitScenario.verification,
        },
        verified: true,
        trustState: trial ? 'trial' : 'active',
        sourceSummary: `split counter-example from ${current.id}@r${currentRev}`,
        evidenceId: options.evidenceId,
        taskId: options.taskId,
        relations: [{ kind: "contradicts", targetId: current.id }],
        forceNew: true,
        nowIso,
      });
      if (splitRes.ok) splitEntry = splitRes.entry;
    }

    const promotionEligible = updated.trustState === "trial" && promotionEvidenceCount(updated) >= 2;
    if (promotionEligible && process.env.CRAFT_CTX_AUTO_PROMOTE !== 'off' && tier === 'local'
        && current.member === 'experience' && current.status === 'active' && current.verified
        && !nextCounterExamples.some((ce) => ce.revision === nextRevision) && outcome === 'hit' && options.useId && options.taskId && options.evidenceId?.trim()
        && options.evidenceId !== options.useId
        && !options.narrowBoundary && !current.needsVerification && !current.failCount
        && current.evidenceRefs?.some((ref) => ref.taskId && ref.taskId !== options.taskId
          && ref.evidenceId !== options.evidenceId && ['fail_to_pass', 'use_feedback', 'verify', 'user_confirmed'].includes(ref.kind ?? ''))
        && !current.evidenceRefs.some((ref) => ref.evidenceId === options.evidenceId)) {
      const result = this.promote({
        entryId: id,
        expectedRevision: currentRev,
        taskId: options.taskId,
        nowIso,
      });
      if (result.ok && result.entry) {
        // A reported success may guide the local project, but cannot prove a cross-project rule.
        if (verification) this.recordPortableExperience(result.entry, false, options.taskId, options.evidenceId);
        return {
          ok: true,
          eventId,
          entry: result.entry,
          demoted: false,
          promotionEligible,
          message: result.message,
        };
      }
    }
    if (hasCounterExample || demoted) this.recordPortableExperience(current, true);
    else if (verification && outcome === 'hit' && updated.trustState === 'active' && updated.verified &&
        !updated.needsVerification && !updated.failCount && !updated.counterExamples?.some((ce) => ce.revision === updated.revision) &&
        options.taskId && options.evidenceId && options.useId && promotionEvidenceCount(updated) >= 2 &&
        process.env.CRAFT_CTX_AUTO_PROMOTE !== 'off') {
      this.recordPortableExperience(updated, false, options.taskId, options.evidenceId);
    }
    const message = paused
      ? `PAUSED | ${updated.id}@r${updated.revision} paused due to counter-example${affectedDerivedIds.length > 0 ? ` (derived to re-verify: ${affectedDerivedIds.join(",")})` : ""}`
      : demoted
        ? `STALE | ${updated.id} auto-demoted after ${consecutiveFails} consecutive failures`
        : options.narrowBoundary
          ? `NARROWED | ${updated.id}@r${updated.revision} boundary narrowed & counter-example preserved${splitEntry ? ` (split=${splitEntry.id})` : ""}`
          : `FEEDBACK | ${updated.id}@r${updated.revision} | hits=${updated.hitCount} fails=${updated.failCount}${promotionEligible ? " [promotion-eligible]" : ""}`;

    return {
      ok: true,
      eventId,
      entry: updated,
      demoted,
      paused,
      promotionEligible,
      ...(affectedDerivedIds.length > 0 ? { affectedDerivedIds } : {}),
      ...(splitEntry ? { splitEntry } : {}),
      message,
    };
  }

  /** Show revisions, uses, feedbacks, revokes, evidence, and relations for an entry (pure read). */
  history(id: string): ContextHistoryResult {
    const found = this.findEntryAcrossTiers(id);
    if (!found) {
      return { ok: false, revisions: [], uses: [], feedbacks: [], revokes: [], incomingRelations: [], message: `note not found: ${id}` };
    }
    const events = this.readLocalEvents().filter((e) => e.entryId === id);
    const revisions = events.filter((e) => e.type === "revision");
    const uses = events.filter((e) => e.type === "use");
    const feedbacks = events.filter((e) => e.type === "feedback");
    const revokes = events.filter((e) => e.type === "revoke");

    const incomingRelations: { fromId: string; kind: ContextRelation["kind"] }[] = [];
    for (const tier of ["team", "local", "global"] as const) {
      for (const other of this.readTierEntries(tier).entries) {
        for (const rel of other.relations ?? []) {
          if (rel.targetId === id) {
            incomingRelations.push({ fromId: other.id, kind: rel.kind });
          }
        }
      }
    }
    return {
      ok: true,
      entry: found.entry,
      revisions,
      uses,
      feedbacks,
      revokes,
      incomingRelations,
      message: `HISTORY | ${found.entry.id}@r${found.entry.revision ?? 1} [${found.entry.trustState}] revisions=${revisions.length} uses=${uses.length} feedbacks=${feedbacks.length} revokes=${revokes.length}`,
    };
  }

  /** Undo a mistaken feedback event and deterministically recompute hit/fail/trustState. */
  revoke(id: string, eventId?: string, nowIso = new Date().toISOString()): ContextRevokeResult {
    const found = this.findEntryAcrossTiers(id);
    if (!found) {
      return { ok: false, message: `note not found: ${id}` };
    }
    const events = this.readLocalEvents();
    const alreadyRevoked = new Set(events.filter((e) => e.type === "revoke" && e.entryId === id && e.revokedEventId).map((e) => e.revokedEventId!));
    const activeFeedbacks = events.filter((e) => e.type === "feedback" && e.entryId === id && !alreadyRevoked.has(e.eventId));
    const target = eventId
      ? activeFeedbacks.find((e) => e.eventId === eventId)
      : activeFeedbacks[activeFeedbacks.length - 1];
    if (!target) {
      return { ok: false, message: `no revocable feedback event found for ${id}${eventId ? ` (event=${eventId})` : ""}` };
    }

    this.appendLocalEvent({
      eventId: makeShortId("evt", `revoke|${id}|${target.eventId}|${nowIso}`),
      type: "revoke",
      at: nowIso,
      entryId: id,
      revokedEventId: target.eventId,
    });

    const current = normalizeEntry(found.entry);
    // A revoked verification invalidates the project proof even if manual votes keep it active.
    if (target.verification && target.outcome === 'hit' && found.tier === 'local' && current.member === 'experience')
      this.recordPortableExperience(current, true);
    const promotion = target.outcome === 'hit' && events.some(e => e.entryId === id && e.action === 'promote' && e.revision === current.revision
      && target.revision === e.revision! - 1);
    const feedback = events.filter(e => e.type === 'feedback' && e.entryId === id);
    if ((target.revision !== current.revision && !promotion) || !scoredFeedback(feedback, alreadyRevoked).includes(target)) {
      return { ok: true, entry: current, revokedEventId: target.eventId, message: 'REVOKED | historical feedback' };
    }
    alreadyRevoked.add(target.eventId);
    const votes = scoredFeedback(feedback, alreadyRevoked);
    const replacement = target.taskId && votes.find(e => e.taskId === target.taskId && e.revision === target.revision
      && e.outcome === target.outcome);
    if (replacement) {
      // Retire only the withdrawn action. The surviving vote remains at its original position.
      const updated = normalizeEntry({
        ...current,
        evidenceRefs: current.evidenceRefs?.map(ref => target.outcome === 'hit' && replacement.evidenceId &&
          ref.evidenceId === target.evidenceId && ref.recordedAt === target.at
          ? {kind:'use_feedback' as const, taskId:replacement.taskId, evidenceId:replacement.evidenceId,
              recordedAt:replacement.at, ...replacement.recoveryProof} : ref),
        counterExamples: current.counterExamples?.map(ce => target.outcome === 'misleading' &&
          (ce.id === makeShortId('ce', `${id}|${current.revision}|${target.eventId}`) || ce.id === makeShortId('ce', `${id}|${target.eventId}`))
          ? {...ce,id:makeShortId('ce', `${id}|${current.revision}|${replacement.eventId}`),
              recordedAt:replacement.at,text:replacement.counterExample || 'marked misleading',evidenceId:replacement.evidenceId} : ce),
        updatedAt:nowIso,
      });
      found.entries[found.index] = updated;
      this.writeTierEntries(found.tier, found.entries);
      return {ok:true,entry:updated,revokedEventId:target.eventId,message:'REVOKED | retained another action in this task'};
    }
    const remaining = votes.filter(e => e.revision === current.revision);
    const nextHitCount = target.outcome === "hit" ? Math.max(0, current.hitCount - 1) : current.hitCount;
    const nextFailCount = target.outcome === "fail" || target.outcome === "misleading"
      ? Math.max(0, current.failCount - 1)
      : current.failCount;

    let consecutiveFails = 0;
    for (const ev of remaining) {
      if (ev.outcome === "fail") consecutiveFails += 1;
      else if (ev.outcome === "hit") consecutiveFails = 0;
    }

    const nextEvidenceRefs = target.evidenceId
      ? (current.evidenceRefs ?? []).filter((ref) => !(ref.evidenceId === target.evidenceId && ref.recordedAt === target.at))
      : current.evidenceRefs;
    const nextCounterExamples = target.outcome === "misleading" || target.counterExample
      ? (current.counterExamples ?? []).filter((ce) => ce.id !== makeShortId("ce", `${id}|${current.revision}|${target.eventId}`) && ce.id !== makeShortId("ce", `${id}|${target.eventId}`))
      : current.counterExamples;

    let nextStatus = current.status;
    let nextTrust = current.trustState ?? "active";
    if (target.outcome === "fail" && nextStatus === "stale" && consecutiveFails < this.staleFailThreshold) {
      nextStatus = "active";
      nextTrust = "active";
    }
    if (target.outcome === "misleading" && nextTrust === "paused" && !nextCounterExamples?.some(ce => ce.revision === current.revision)) {
      nextTrust = "active";
    }

    // Revoking a suspension cannot promote a trial. The initial event may already
    // be revoked when multiple independent counterexamples are withdrawn in turn.
    if (nextTrust === 'active' && events.some(e => e.entryId === id && e.revision === current.revision &&
        e.type === 'feedback' && e.priorTrustState === 'trial')) nextTrust = 'trial';
    if (nextTrust === 'active' && !current.verified) nextTrust = 'draft';
    const withdrawnHit = target.outcome === 'hit' && current.member === 'experience' && found.tier === 'local' && target.evidenceId;
    if ((withdrawnHit || current.scenarioKey?.startsWith('recovery:')) && promotionEvidenceCount(current, nextEvidenceRefs) < 2) {
      if (withdrawnHit && !target.verification) this.recordPortableExperience(current, true);
      if (nextTrust === 'active') nextTrust = 'trial';
    }
    const updated = normalizeEntry({
      ...current,
      hitCount: nextHitCount,
      failCount: nextFailCount,
      consecutiveFails,
      status: nextStatus,
      trustState: nextTrust,
      ...(nextEvidenceRefs ? { evidenceRefs: nextEvidenceRefs } : {}),
      ...(nextCounterExamples ? { counterExamples: nextCounterExamples } : {}),
      updatedAt: nowIso,
    });
    found.entries[found.index] = updated;
    if (updated.trustState !== current.trustState) {
      this.writeNoteFile(updated, this.readBody(current));
    }
    this.writeTierEntries(found.tier, found.entries);
    return {
      ok: true,
      entry: updated,
      revokedEventId: target.eventId,
      message: `REVOKED | ${target.eventId} on ${updated.id} | hits=${updated.hitCount} fails=${updated.failCount} trust=${updated.trustState}`,
    };
  }

  /**
   * Preview (`apply=false`) or execute (`apply=true`) forgetting an entry and its
   * derived records, writing bodyless anti-replay hash tombstones so old handoffs
   * or drafts can never resurrect the forgotten content.
   */
  forget(id: string, apply = false, nowIso = new Date().toISOString()): ContextForgetResult {
    const found = this.findEntryAcrossTiers(id);
    if (!found) {
      return { ok: false, applied: false, targetId: id, derivedIds: [], affectedIds: [], eventCount: 0, message: `note not found: ${id}` };
    }

    // Collect derived entries transitively across all tiers
    const allById = new Map<string, { tier: ContextScopeTier; entry: ContextIndexEntry }>();
    for (const tier of ["team", "local", "global"] as const) {
      for (const e of this.readTierEntries(tier).entries) {
        allById.set(e.id, { tier, entry: e });
      }
    }
    const derivedIds: string[] = [];
    const queue = [id];
    const visited = new Set<string>([id]);
    while (queue.length > 0) {
      const cur = queue.shift()!;
      for (const [otherId, info] of allById.entries()) {
        if (visited.has(otherId)) continue;
        if ((info.entry.sourceSummary === portableSource
            && info.entry.summary === allById.get(cur)?.entry.summary)
            || info.entry.relations?.some((r) => r.kind === 'derives_from' && r.targetId === cur)) {
          visited.add(otherId);
          derivedIds.push(otherId);
          queue.push(otherId);
        }
      }
    }

    const affectedIds = [id, ...derivedIds];
    const eventCount = this.readLocalEvents().filter((e) => e.entryId && visited.has(e.entryId)).length;

    if (!apply) {
      return {
        ok: true,
        applied: false,
        targetId: id,
        scopeTier: found.tier,
        derivedIds,
        affectedIds,
        eventCount,
        message: `FORGET_PREVIEW | ${id} [${found.tier}:${found.entry.scopeTag}] derived=${derivedIds.length} events=${eventCount} (re-run with --apply to erase)`,
      };
    }

    const tombstoneHashes: string[] = [];
    const sharedTombstones: SharedTombstone[] = [];
    const byTier = new Map<ContextScopeTier, Set<string>>();
    for (const aid of affectedIds) {
      const info = allById.get(aid)!;
      const body = this.readBody(info.entry);
      const summaryHash = hashNormalizedText(info.entry.summary);
      const contentHash = hashNormalizedText(body);
      const tombstone: ContextTombstone = {
        id: aid,
        summaryHash,
        contentHash,
        forgottenAt: nowIso,
        scopeTier: info.tier,
      };
      tombstoneHashes.push(summaryHash, contentHash);
      sharedTombstones.push(tombstone);
      this.appendTombstones(info.tier, [tombstone]);
      if (info.tier !== "local") {
        this.appendTombstones("local", [tombstone]);
      }
      const set = byTier.get(info.tier) ?? new Set<string>();
      set.add(aid);
      byTier.set(info.tier, set);
    }
    this.publishTombstones(sharedTombstones);
    for (const aid of affectedIds) {
      const info = allById.get(aid)!;
      this.recordPortableExperience(info.entry, true);
      const notePath = this.notePath(info.tier, info.entry);
      if (fs.existsSync(notePath)) fs.rmSync(notePath, { force: true });
    }

    for (const [tier, idSet] of byTier.entries()) {
      const remaining = this.readTierEntries(tier).entries.filter((e) => !idSet.has(e.id));
      this.writeTierEntries(tier, remaining);
    }

    // Scrub affected IDs from local session receipt cache
    const taskDir = path.join(this.runtimeTmpDir(), "tasks");
    const taskReceipts = fs.existsSync(taskDir) ? fs.readdirSync(taskDir, {withFileTypes:true})
      .filter(d=>d.isDirectory() && /^[\w-][\w.-]*$/u.test(d.name)).map(d=>this.sessionReceiptPath(d.name)) : [];
    for (const receiptPath of [this.sessionReceiptPath(), ...taskReceipts]) {
      if (!fs.existsSync(receiptPath)) continue;
      try {
        const receipt = JSON.parse(fs.readFileSync(receiptPath, "utf8")) as SessionReceipt;
        const filteredIds = Array.isArray(receipt.injectedIds)
          ? receipt.injectedIds.filter((v) => typeof v === "string" && !visited.has(v))
          : [];
        const filteredEntries = (receipt.entries ?? []).filter((e) => !visited.has(e.id));
        atomicWriteFileSync(receiptPath, `${JSON.stringify({ ...receipt, injectedIds: filteredIds, entries: filteredEntries }, null, 2)}\n`);
      } catch {
        // ignore malformed cache
      }
    }

    // Scrub matching candidates from distill state cache
    const state = this.readDistillState();
    const tombstones = this.readAllTombstones();
    let stateMutated = false;
    for (const [cid, cand] of Object.entries(state.candidates)) {
      if (this.isTombstoned(tombstones, undefined, cand.summary, cand.conclusion)) {
        delete state.candidates[cid];
        stateMutated = true;
      }
    }
    if (stateMutated) this.writeDistillState(state);

    return {
      ok: true,
      applied: true,
      targetId: id,
      scopeTier: found.tier,
      derivedIds,
      affectedIds,
      tombstoneHashes,
      eventCount,
      message: `FORGOTTEN | ${id} (+${derivedIds.length} derived) erased and tombstoned`,
    };
  }

  private publishTombstones(rows: readonly SharedTombstone[]) {
    if (!rows.length) return;
    addSharedTombstones(rows, { globalDir: this.globalDir });
    if (this.globalDir !== path.join(this.runtime.dataRoot, 'global')) {
      addSharedTombstones(rows.map(row => ({ ...row, hostOnly: true })));
    }
    pruneHostMemories(rows);
  }

  /**
   * Read-only, snapshot-first, idempotent migration bridge from legacy `~/.craft_data/` SQLite
   * stores into `craft-ctx` `index.yaml` + Markdown, respecting forget tombstones.
   */
  migrateFromLegacy(legacyDataDir: string, targetTier: ContextScopeTier = "global", dryRun = false): ContextMigrateResult {
    const rootDir = path.resolve(legacyDataDir);
    const dbCandidates = [
      path.join(rootDir, "db", "craft.db"),
      path.join(rootDir, "memory", "memory.db"),
      path.join(rootDir, "knowledge", "knowledge.db"),
      path.join(rootDir, "experience", "experience.db"),
    ].filter((p) => fs.existsSync(p));

    const kindMap: Record<string, { member: ContextMember; concept: ConceptKind }> = {
      memory_ledger: { member: "memory", concept: "preference" },
      knowledge_claim: { member: "knowledge", concept: "rule" },
      experience_procedure: { member: "experience", concept: "procedure" },
      craft_note: { member: "notes", concept: "fact" },
      craft_notes_location: { member: "notes", concept: "fact" },
    };

    // Snapshot-first: back up existing index.yaml before mutating targetTier
    const tierDir = this.tierDir(targetTier);
    const idxPath = path.join(tierDir, "index.yaml");
    const snapshots = path.join(tierDir, ".snapshots");
    for (const location of [tierDir, idxPath, snapshots, path.join(tierDir,"notes")]) {
      if (fs.lstatSync(location,{throwIfNoEntry:false})?.isSymbolicLink()) throw new Error("Unsafe migration target");
    }
    const original = fs.existsSync(idxPath) ? fs.readFileSync(idxPath,"utf8") : serializeIndexYaml([]);
    const parsed = parseIndexYamlStrict(original);
    if (!parsed.ok) throw new Error("Repair target index before migration");
    const existing = parsed.entries.map(normalizeEntry);
    for (const entry of existing) this.notePath(targetTier,entry);
    let snapshotPath: string | null = null;
    if (!dryRun) {
      fs.mkdirSync(snapshots,{recursive:true,mode:0o700});
      snapshotPath = path.join(fs.mkdtempSync(path.join(snapshots,"pre-migrate-")), "index.yaml");
      fs.writeFileSync(snapshotPath,original,{flag:"wx",mode:0o600});
    }
    const pending: {entry:ContextIndexEntry;body:string}[] = [];
    const boundedSource = (source:string) => {
      const real = fs.realpathSync(path.resolve(rootDir,source));
      const relative = path.relative(fs.realpathSync(rootDir),real);
      if (relative.startsWith("..") || path.isAbsolute(relative) || !fs.statSync(real).isFile()) {
        throw new Error("Legacy source outside data directory");
      }
      return real;
    };
    const seenIds = new Set(existing.map((e) => e.id));
    const tombstones = this.readAllTombstones();
    let imported = 0;
    let skipped = 0;
    let failed = 0;
    const nowIso = new Date().toISOString();

    for (const dbFile of dbCandidates) {
      let db: DatabaseSync | null = null;
      try {
        const SqliteDb = getSqliteDatabaseSync();
        db = new SqliteDb(boundedSource(dbFile), { readOnly: true });
        const tables = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'records'").all();
        if (tables.length === 0) continue;
        const cols = (db.prepare("PRAGMA table_info(records)").all() as Array<{ name: string }>).map((c) => c.name);
        const payloadCol = cols.includes("payload_json") ? "payload_json" : cols.includes("payload") ? "payload" : null;
        if (!payloadCol) continue;
        const rows = db.prepare(`SELECT kind, id, ${payloadCol} AS payload FROM records ORDER BY version DESC`).all() as Array<{ kind: string; id: string; payload: string }>;
        const latestSeen = new Set<string>();
        for (const row of rows) {
          const mapped = kindMap[row.kind];
          if (!mapped) continue;
          const dedupKey = `${row.kind}:${row.id}`;
          if (latestSeen.has(dedupKey)) continue;
          latestSeen.add(dedupKey);

          let payload: Record<string, unknown>;
          try { payload = JSON.parse(row.payload) as Record<string, unknown>; } catch { failed += 1; continue; }
          const status = String(payload.status ?? "active");
          if (["revoked", "expired", "superseded", "rejected", "archived"].includes(status)) { skipped += 1; continue; }

          let rawText = String(payload.statement ?? payload.content ?? payload.note ?? payload.summary ?? payload.title ?? "").trim();
          if (!rawText && payload.content_ref && typeof payload.content_ref === "object") {
            const refPath = (payload.content_ref as Record<string, unknown>).path;
            if (typeof refPath === "string" && fs.existsSync(path.resolve(rootDir,refPath))) {
              rawText = fs.readFileSync(boundedSource(refPath), "utf8").replace(/^---[\s\S]*?---/u, "").trim();
            }
          }
          if (!rawText) { skipped += 1; continue; }
          if (/^#\s+/u.test(rawText) && rawText.length > 160) { skipped += 1; continue; }
          const sanitized = sanitizeNoteText(rawText).replace(/\s+/gu, " ").slice(0, 260);
          if (isStaticCodeFact(sanitized) || isTransientFlake(sanitized)) { skipped += 1; continue; }
          const migratedId = `mig_${createHash("sha256").update(dedupKey).digest("hex").slice(0, 10)}`;
          if (seenIds.has(migratedId) || this.isTombstoned(tombstones, migratedId, sanitized.slice(0, 120), sanitized)) {
            skipped += 1;
            continue;
          }

          const conceptRaw = typeof payload.concept_kind === "string" && isConceptKind(payload.concept_kind) ? payload.concept_kind : mapped.concept;
          const scopeObj = payload.scope && typeof payload.scope === "object" ? payload.scope as Record<string, unknown> : {};
          const scopeTag = typeof scopeObj.id === "string" && scopeObj.id ? `${String(scopeObj.kind ?? "project")}/${scopeObj.id}` : `legacy/${mapped.member}`;
          const entry = normalizeEntry({
            id: migratedId,
            revision: 1,
            member: mapped.member,
            concept: conceptRaw,
            scopeTier: targetTier,
            scopeTag,
            tags: [mapped.member, "migrated"],
            summary: sanitized.slice(0, 120),
            verified: status === "confirmed" || status === "reviewed" || status === "active",
            status: "active",
            trustState: "active",
            needsVerification: true,
            sourceSummary: `migrated from ${row.kind}:${row.id}`,
            hitCount: 0,
            failCount: 0,
            consecutiveFails: 0,
            updatedAt: typeof payload.updated_at === "string" ? payload.updated_at : nowIso,
            file: `notes/${migratedId}.md`,
          });
          const body = `做法结论：${sanitized}\n触发边界：自历史 ${row.kind} (${row.id}) 迁移\n验证方式：历史已确认记录`;
          if (fs.existsSync(this.notePath(targetTier,entry))) throw new Error("Would overwrite a note");
          pending.push({entry,body:body.slice(0,300)});
          existing.push(entry);
          seenIds.add(migratedId);
          imported += 1;
        }
      } catch {
        failed += 1;
      } finally {
        db?.close();
      }
    }

    const manifest = pending.map(({entry,body}) => ({
      id:entry.id,member:entry.member,scope:entry.scopeTag,
      sha256:createHash("sha256").update(body).digest("hex"),
    }));
    if (!dryRun && !failed && imported > 0) {
      const created:string[] = [];
      try {
        for (const {entry,body} of pending) {
          this.writeNoteFile(entry,body);
          created.push(this.notePath(targetTier,entry));
          if (this.readBody(entry) !== body.trim()) throw new Error("Note readback mismatch");
        }
        this.writeTierEntries(targetTier, existing);
      } catch (error) {
        for (const file of created) fs.rmSync(file,{force:true});
        throw error;
      }
    }
    return { planned:pending.length,manifest,imported:dryRun || failed ? 0 : imported, skipped, failed, snapshotPath, sources: dbCandidates };
  }

  /** Read pending troubleshooting experience drafts captured by `craft-verify` after FAIL -> PASS recovery. */
  readPendingDrafts(taskId?: string): ContextDraftRecord[] {
    const draftsPath = this.inputPath('ctx-drafts.jsonl', taskId, true);
    if (!fs.existsSync(draftsPath)) return [];
    const drafts: ContextDraftRecord[] = [];
    for (const line of fs.readFileSync(draftsPath, "utf8").split(/\r?\n/u)) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      try {
        const parsed = JSON.parse(trimmed) as Partial<ContextDraftRecord>;
        if (typeof parsed.headline === "string" && parsed.headline.trim()) {
          drafts.push({
            at: typeof parsed.at === "string" ? parsed.at : "",
            command: typeof parsed.command === "string" ? parsed.command : "",
            file: typeof parsed.file === "string" ? parsed.file : "unknown",
            errorType: typeof parsed.errorType === "string" ? parsed.errorType : "unknown_error",
            headline: parsed.headline,
            strikes: typeof parsed.strikes === "number" ? parsed.strikes : 0,
            ...(typeof parsed.scope === "string" ? { scope: parsed.scope.trim() } : {}),
            ...(typeof parsed.validation === "string" ? { validation: parsed.validation.trim() } : {}),
            ...(typeof parsed.invalidation === "string" ? { invalidation: parsed.invalidation.trim() } : {}),
            ...(typeof parsed.taskId === "string" ? { taskId: parsed.taskId } : {}),
            ...(typeof parsed.evidenceId === "string" ? { evidenceId: parsed.evidenceId } : {}),
            ...(typeof parsed.source === "string" ? { source: parsed.source } : {}),
          });
        }
      } catch {
        // ignore malformed draft line
      }
    }
    return drafts;
  }

  /**
   * Zero-LLM maintenance pass (code-anchored staleness, unused-age decay,
   * ontology conflict audit, and pending draft summary).
   */
  maintain(options: { staleDays?: number; apply?: boolean; nowMs?: number } = {}): ContextMaintainResult {
    const staleDays = Math.max(1, options.staleDays ?? 180);
    const apply = options.apply === true;
    const nowMs = options.nowMs ?? Date.now();
    const nowIso = new Date(nowMs).toISOString();
    const autoReconciledFeedback = apply && process.env.SC_TASK_ID ? this.feedbackFromVerify(nowIso, undefined, {taskId:process.env.SC_TASK_ID}).results.length : 0;
    const consistency = this.checkConsistency();
    const gitRepo = isGitRepository(this.repoRoot);
    const currentRepoScope = `repo/${path.basename(this.repoRoot).toLowerCase()}`;
    const blockedBy = this.sourceCheck(this.loadAllActive().entries);
    const staleCandidates: ContextStaleCandidate[] = [];
    const demotedIds: string[] = [];
    const revoked: SharedTombstone[] = [];

    for (const tier of ["team", "local", "global"] as const) {
      const entries = this.readTierEntries(tier).entries;
      const seenSummaryKeys = new Set<string>();
      let mutated = false;
      for (let i = 0; i < entries.length; i += 1) {
        const entry = entries[i]!;
        if (entry.status !== "active") continue;
        let candidate: ContextStaleCandidate | null = null;

        if (entry.trustState === "paused") {
          candidate = { id: entry.id, scopeTier: tier, reason: "paused_review", detail: "entry paused pending counter-example review" };
        }
        if (!candidate && entry.tags.includes("migrated") && /^#\s+/u.test(entry.summary)) {
          candidate = { id: entry.id, scopeTier: tier, reason: "readme_bloat", detail: "migrated Markdown README heading excerpt" };
        }
        // Promotion can override the candidate's conditions. Compare the actual reviewed note.
        const reviewBody = entry.sourceSummary?.startsWith('distilled from retrospective (') ? this.readBody(entry) : undefined;
        const summaryKey = JSON.stringify([entry.scopeTag.toLowerCase(), entry.summary.trim().toLowerCase(), reviewBody]);
        if (!candidate && seenSummaryKeys.has(summaryKey)) {
          candidate = { id: entry.id, scopeTier: tier, reason: "duplicate_summary", detail: `duplicate summary in ${entry.scopeTag}` };
        }
        seenSummaryKeys.add(summaryKey);

        const inWorktree = !entry.worktreePath
          || sameWorktree(this.repoRoot, entry.worktreePath);
        if (!candidate && inWorktree && tier !== 'global' && entry.targetPath) {
          const absTarget = path.resolve(this.repoRoot, entry.targetPath);
          const relCheck = path.relative(this.repoRoot, absTarget);
          const insideRepo = relCheck !== "" && !relCheck.startsWith("..") && !path.isAbsolute(relCheck);
          if (insideRepo) {
            if (!fs.existsSync(absTarget)) {
              candidate = { id: entry.id, scopeTier: tier, reason: "target_missing", detail: `target path removed: ${entry.targetPath}` };
            } else if (entry.sourceHead && hasGitPathChanged(this.repoRoot, entry.sourceHead, entry.targetPath)) {
              candidate = { id: entry.id, scopeTier: tier, reason: "code_changed", detail: `${entry.targetPath} changed since ${entry.sourceHead}` };
            }
          }
        }

        if (!candidate && tier === 'local' && inWorktree) {
          const source = blockedBy(entry);
          if (source) candidate = { id: entry.id, scopeTier: tier, reason: 'code_changed', detail: `Review source ${source}` };
        }

        const belongsToCurrentRepo = tier !== "global" || entry.scopeTag.toLowerCase() === currentRepoScope;
        if (!candidate && belongsToCurrentRepo && gitRepo && entry.branchRef) {
          if (!doesGitBranchExist(this.repoRoot, entry.branchRef)) {
            candidate = { id: entry.id, scopeTier: tier, reason: "branch_deleted", detail: `git branch deleted: ${entry.branchRef}` };
          }
        }
        if (!candidate && belongsToCurrentRepo && entry.worktreePath) {
          const absWt = path.isAbsolute(entry.worktreePath) ? entry.worktreePath : path.resolve(this.repoRoot, entry.worktreePath);
          if (!fs.existsSync(absWt)) {
            candidate = { id: entry.id, scopeTier: tier, reason: "worktree_missing", detail: `worktree removed: ${entry.worktreePath}` };
          }
        }

        if (!candidate && entry.hitCount === 0) {
          const ts = Date.parse(entry.updatedAt);
          if (Number.isFinite(ts) && (nowMs - ts) / 86_400_000 >= staleDays) {
            candidate = { id: entry.id, scopeTier: tier, reason: "aged_unused", detail: `unused for >= ${staleDays} days` };
          }
        }

        if (candidate) {
          staleCandidates.push(candidate);
          if (apply && candidate.reason !== "paused_review") {
            entries[i] = { ...entry, status: "stale", trustState: "stale", updatedAt: nowIso };
            demotedIds.push(entry.id);
            // A stale note remains reviewable and can be re-verified. Only its host copies are revoked.
            revoked.push({ id: entry.id, scopeTier: tier, forgottenAt: nowIso, hostOnly: true,
              summaryHash: hashNormalizedText(entry.summary), contentHash: hashNormalizedText(this.readBody(entry)) });
            mutated = true;
          }
        }
      }
      if (mutated) this.writeTierEntries(tier, entries);
    }

    this.publishTombstones(revoked);
    const pendingDrafts = this.readPendingDrafts();
    return {
      ok: consistency.issues.length === 0 && staleCandidates.length === 0,
      applied: apply,
      activeCount: consistency.activeCount - demotedIds.length,
      staleCount: consistency.staleCount + demotedIds.length,
      staleCandidates,
      demotedIds,
      consistencyIssues: consistency.issues,
      pendingDrafts,
      ...(autoReconciledFeedback > 0 ? { autoReconciledFeedback } : {}),
    };
  }

  private readDistillState(): DistillState {
    const p = this.distillStatePath();
    if (!fs.existsSync(p)) {
      return { seenFingerprints: {}, rejectedIds: [], promotedIds: {}, candidates: {} };
    }
    try {
      const parsed = JSON.parse(fs.readFileSync(p, "utf8")) as Partial<DistillState>;
      return {
        seenFingerprints: parsed.seenFingerprints ?? {},
        rejectedIds: Array.isArray(parsed.rejectedIds) ? parsed.rejectedIds : [],
        promotedIds: parsed.promotedIds ?? {},
        candidates: parsed.candidates ?? {},
      };
    } catch {
      return { seenFingerprints: {}, rejectedIds: [], promotedIds: {}, candidates: {} };
    }
  }

  private writeDistillState(state: DistillState): void {
    atomicWriteFileSync(this.distillStatePath(), `${JSON.stringify(state, null, 2)}\n`);
  }

  private detectCandidateConflicts(summary: string, conclusion: string, concept: ConceptKind, subject: string): string[] {
    const active = this.loadAllActive({ includeStale: false, includeDrafts: false }).entries;
    const records: Array<{ id: string; concept_kind: ConceptKind; statement: string; subject: string }> = [
      { id: "__candidate__", concept_kind: concept, statement: summary, subject },
    ];
    if (conclusion && conclusion.toLowerCase() !== summary.toLowerCase()) {
      records.push({ id: "__candidate__", concept_kind: concept, statement: conclusion, subject });
    }
    for (const entry of active) {
      const entrySub = entry.tags[0] ?? entry.scopeTag;
      records.push({ id: entry.id, concept_kind: entry.concept, statement: entry.summary, subject: entrySub });
      const c = extractConclusionLine(this.readBody(entry));
      if (c && c.toLowerCase() !== entry.summary.toLowerCase()) {
        records.push({ id: entry.id, concept_kind: entry.concept, statement: c, subject: entrySub });
      }
    }
    const issues = checkConceptConsistency(records);
    const conflictIds = new Set<string>();
    const normalize = (v: string) => v.trim().toLowerCase().replace(/^(?:never |do not |禁止|严禁)/u, "");
    for (const entry of active) {
      if (normalize(entry.summary) === normalize(summary)
        && entry.summary.trim().toLowerCase() !== summary.trim().toLowerCase()) conflictIds.add(entry.id);
    }
    for (const issue of issues) {
      if (issue.recordIds.includes("__candidate__")) {
        for (const rid of issue.recordIds) {
          if (rid !== "__candidate__") conflictIds.add(rid);
        }
      }
    }
    return [...conflictIds];
  }

  /** Reject a distilled candidate by stable `candidateId` so it is excluded from future distill output. */
  rejectCandidate(candidateId: string): { ok: boolean; message: string } {
    const state = this.readDistillState();
    if (!state.rejectedIds.includes(candidateId)) {
      state.rejectedIds.push(candidateId);
    }
    delete state.candidates[candidateId];
    this.writeDistillState(state);
    return { ok: true, message: `REJECTED | ${candidateId}` };
  }

  /**
   * Distill candidate lessons from:
   * Runtime recovery drafts, active handoff decisions, confirmed diagnoses and user corrections.
   * Assigns deterministic stable `candidateId`, deduplicates across repeated runs via event cursor,
   * respects forget tombstones, and keeps unconfirmed decisions as `draft`.
   */
  private archivedDecisions(selectedTask?:string): Array<{taskId:string;raw:string}> {
    const file=this.sharedTasks;
    if (!file || !fs.existsSync(file)) return [];
    try {
      const stat=fs.lstatSync(file);
      if (!stat.isFile() || stat.size>8*1024*1024 || fs.realpathSync(file)!==file) return [];
      const data=JSON.parse(fs.readFileSync(file,"utf8"));
      if (data?.version!==1 || !Array.isArray(data.tasks)) return [];
      return data.tasks.flatMap((task:Record<string,unknown>)=>{
        if (typeof task.taskId!=="string" || !/^task-[a-f0-9-]+$/u.test(task.taskId) ||
            !task.archivedAt || !task.mergedInto || !Array.isArray(task.decisions) ||
            (selectedTask && selectedTask!==task.taskId && selectedTask!==task.gateId)) return [];
        const lines=task.decisions.filter(d=>typeof d==="string" && !/[\r\n]/u.test(d) && d!=="[redacted]");
        return [{taskId:task.taskId,raw:"## Decisions\n"+lines.map(d=>"- "+d).join("\n")}];
      });
    } catch { return []; }
  }

  // Mirror Usage's expansion threshold. Never adopt an external suggestion or persist it as knowledge.
  usageTrial(taskId: string | undefined, forDisplay = false) {
    if (!taskId || process.env.CRAFT_CTX_AUTO_LEARN === 'off' || process.env.CRAFT_CTX_USAGE_ADVICE === 'off') return;
    const report = taskSignals(this.repoRoot, taskId, { recentExpansionsOnly: true });
    const { counts, source } = report.signals.compression;
    if (report.incomplete || source !== 'trace' || !counts || !(counts.expansions >= 2)
        || (forDisplay && counts.advised)) return;
    return {
      advisory: true,
      strategy: 'retain_more_context',
      expansions: counts.expansions,
      expandedChars: counts.expandedChars,
      stage: 'trial',
    };
  }

  reconcile(taskId: string) {
    const capture = this.capturePending(taskId);
    const { entries } = this.loadAllActive();
    const blockedBy = this.sourceCheck(entries);
    let direct = 0;
    let derived = 0;
    for (const entry of entries) {
      const issue = blockedBy(entry);
      if (issue === entry.id) direct++;
      else if (issue) derived++;
    }
    return { capture, direct, derived, optimization: this.usageTrial(taskId) };
  }

  /** Only inputs may fall back to pre-migration paths. All receipts and cursors use sessionReceiptPath. */
  private inputPath(name: string, taskId?: string, workspaceFallback = false): string {
    const dir = path.dirname(this.sessionReceiptPath(taskId));
    const current = path.join(dir, name);
    const legacyDir = path.join(this.repoRoot, '.craft', 'tmp', path.relative(this.runtimeTmpDir(), dir));
    const legacy = path.join(legacyDir, name);
    if (fs.lstatSync(legacyDir, { throwIfNoEntry: false })?.isSymbolicLink()) throw Error('Task symlink rejected');
    for (const file of [current, legacy]) {
      const stat = fs.lstatSync(file, { throwIfNoEntry: false });
      if (stat?.isSymbolicLink()) throw Error('Evidence symlink rejected');
      if (stat) return file;
    }
    return taskId && workspaceFallback ? this.inputPath(name) : current;
  }

  private handoffPath(): string | undefined {
    const tmp = this.runtimeTmpDir();
    const legacy = path.join(this.repoRoot, '.tmp', 'craft');
    const metadata = path.join(this.repoRoot, '.super-code');
    const index = [tmp, metadata].map(dir => path.join(dir, 'handoff-index.json')).find(f => fs.existsSync(f));
    const current = path.join(tmp, 'handoff', 'handoff.md');
    let file = fs.existsSync(current) ? current : path.join(legacy, 'super-code-handoff', 'handoff.md');
    if (index) {
      const stat = fs.lstatSync(index);
      if (!stat.isFile() || stat.size > 65536 || fs.realpathSync(index) !== index) return;
      let data;
      try { data = JSON.parse(fs.readFileSync(index, 'utf8')); } catch { return; }
      if (data?.status !== 'active' || typeof data.path !== 'string') return;
      file = path.resolve(this.repoRoot, data.path);
    }
    if (!file.endsWith('.md') || !fs.existsSync(file)) return;
    if (![tmp, legacy, metadata].some(dir => file.startsWith(dir + path.sep)) || fs.realpathSync(file) !== file) return;
    return file;
  }

  captureAtStop(taskId: string) {
    if (process.env.CRAFT_CTX_AUTO_LEARN === 'off') return 'disabled';
    const dir = path.dirname(this.sessionReceiptPath(taskId));
    if (fs.lstatSync(path.join(dir,VERIFICATION_QUEUE),{throwIfNoEntry:false})?.isFile()) return this.capturePending(taskId);
    const receipt = path.join(dir, 'verify-last.json');
    const info = fs.lstatSync(receipt,{throwIfNoEntry:false});
    if (!info?.isFile() || info.size > 256*1024) return 'empty';
    const run = JSON.parse(fs.readFileSync(receipt,'utf8'));
    if (run?.taskId!==taskId || (!run.ctxUseId && !run.recoveredFromFailure)) return 'unbound';
    return this.capturePending(taskId);
  }

  capturePending(taskId?: string) {
    if (process.env.CRAFT_CTX_AUTO_LEARN === 'off') return 'disabled';
    const target = path.dirname(this.sessionReceiptPath(taskId));
    const handoff = this.handoffPath();
    const inputs = [...(this.sharedTasks ? [this.sharedTasks] : []), this.inputPath('diagnose-ledger.json', taskId),
      this.inputPath('ctx-drafts.jsonl', taskId, true), this.inputPath('ctx-corrections.jsonl', taskId, true),
      ...(handoff ? [handoff] : [])];
    const queueIndex = inputs.length;
    if (taskId) inputs.push(path.join(target,VERIFICATION_QUEUE), this.inputPath('verify-last.json', taskId));
    const files = inputs.map(file => fs.lstatSync(file, { throwIfNoEntry: false }));
    if (!files.some(Boolean)) return 'empty';
    if (files.some(f => f && (!f.isFile() || f.size > 256 * 1024))) {
      // A large unrelated ledger must not suppress feedback on a bounded task receipt.
      if (taskId && files.slice(-2).some(file=>file?.isFile() && file.size<=256*1024)) {
        this.withWriter(() => this.learn(taskId, false));
        return 'feedback-only';
      }
      return 'unavailable';
    }

    // A workspace-wide distillation timestamp can hide another task's older receipt.
    const cursor = path.join(target, 'ctx-capture.json');
    const fingerprint = () => hashNormalizedText(JSON.stringify([process.env.CRAFT_CTX_AUTO_PROMOTE, inputs,
      files.map(f => f && [f.ino, f.size, f.ctimeMs, f.mtimeMs])]));
    const key = fingerprint();
    const stat = fs.lstatSync(cursor, { throwIfNoEntry: false });
    if (stat?.isFile() && stat.size < 256 && fs.readFileSync(cursor, 'utf8') === JSON.stringify(key)
        && fs.existsSync(this.distillStatePath())) return 'unchanged';
    return this.withWriter(() => {
      const trial = this.learn(taskId);
      // Acknowledgement removes a drained queue. Never checkpoint new receipts
      // or other files that a producer may have changed while we were learning.
      if (taskId && files[queueIndex] && !fs.lstatSync(inputs[queueIndex], { throwIfNoEntry: false })) {
        files[queueIndex] = undefined;
      }
      atomicWriteFileSync(cursor, JSON.stringify(fingerprint()));
      return trial ? 'trial' : 'processed';
    });
  }

  // Super Code may finish its checkpoint after Context's own Stop. This narrow
  // handoff never reads a conversation, a handoff file or a sibling task.
  // Count acknowledged receipts, including those rejected by the scoring rules.
  settleVerifications(taskId: string): number {
    if (this.preventRepair || process.env.CRAFT_CTX_AUTO_LEARN === 'off' || collectionPaused(this.repoRoot)) return 0;
    const dir = path.dirname(this.sessionReceiptPath(taskId));
    const file = path.join(dir, VERIFICATION_QUEUE);
    if (!fs.lstatSync(file, { throwIfNoEntry: false })?.isFile()) return 0;
    let consumed = 0;
    this.withWriter(() => consumeVerifications(dir, taskId, (row) => {
      let candidates: readonly ContextDistillCandidate[] = [];
      if (row.recovery?.evidenceId && process.env.CRAFT_CTX_AUTO_PROMOTE !== 'off') {
        const drafts = this.inputPath('ctx-drafts.jsonl', taskId, true);
        const info = fs.lstatSync(drafts, { throwIfNoEntry: false });
        if (!drafts.startsWith(this.runtimeTmpDir() + path.sep) || !info?.isFile() || info.size > 256 * 1024) {
          this.learnFromReceipt(taskId, candidates, file, row, row);
          return false;
        }
        candidates = this.distill(undefined, taskId, row.recovery.evidenceId).candidates;
      }
      this.learnFromReceipt(taskId, candidates, file, row, row);
      consumed++;
    }));
    return consumed;
  }

  // A draft alone is not evidence. Only one matching task-bound recovery may enter project trial.
  learn(taskId?: string, includeDrafts = true) {
    const candidates = includeDrafts ? this.distill(undefined, taskId).candidates : [];
    if (!taskId) return;
    const receipt = this.inputPath('verify-last.json', taskId);
    const stat = fs.lstatSync(receipt, { throwIfNoEntry: false });
    const latest: VerifyReceipt | undefined = stat?.isFile() && stat.size<=256*1024
      ? JSON.parse(fs.readFileSync(receipt, 'utf8')) : undefined;
    const dir = path.dirname(this.sessionReceiptPath(taskId));
    let trial: ContextIndexEntry | undefined;
    // A failure may only exist in verify-last (legacy runner or queue write failure).
    if (latest?.taskId===taskId && !latest.ok) this.learnFromReceipt(taskId,candidates,receipt,latest);
    consumeVerifications(dir,taskId,row=>{
      const defer = !includeDrafts && !!row.recovery;
      if (latest?.taskId===taskId && latest.at===row.at && latest.ok===row.ok && latest.diffHash===row.diffHash && latest.ctxUseId===row.ctxUseId
          && latest.recovery?.evidenceId===row.recovery?.evidenceId) return !defer;
      trial = this.learnFromReceipt(taskId,candidates,path.join(dir,VERIFICATION_QUEUE),row,row) ?? trial;
      return !defer;
    });
    if (latest?.taskId===taskId && latest.ok) trial = this.learnFromReceipt(taskId,candidates,receipt,latest) ?? trial;
    return trial;
  }

  private learnFromReceipt(taskId:string,candidates:readonly ContextDistillCandidate[],receipt:string,
    check:VerifyReceipt, queued?:PendingVerification) {
    // Feedback carries its own action/scope checks, independent of creating a new trial.
    if (check.ctxUseId) this.scoreVerification(receipt,check,new Date().toISOString(),undefined,{taskId},queued);
    if (process.env.CRAFT_CTX_AUTO_PROMOTE === 'off' || !check.recovery ||
        !matchesTaskScope(this.repoRoot, path.dirname(this.sessionReceiptPath(taskId)), taskId, check, queued)) return;
    const verified = verifiedRunId(check);
    if (!verified) return;
    const evidenceId = queued?.runKey ?? verified;
    const command = checkKey(check.testCommands, !!queued);
    const submitted = check.testCommands?.[0];
    const recovery = check.recovery;
    const digest = (value:string)=>createHash('sha256').update(value).digest('hex');
    if (!command || !submitted || check.recoveredFromFailure !== true || !this.projectDir || !recovery?.evidenceId
        || !receipt.startsWith(this.runtimeTmpDir() + path.sep)
        || recovery.commandHash !== (queued ? submitted : digest(submitted))) return;
    const target = recoveryTarget(check, recovery.caseIds);
    if (!target) return;
    const matches = candidates.filter((c) => c.source === 'verify_draft' && c.trustState === 'trial'
      && c.conflictIds.length === 0 && c.evidenceRefs.some(ref => ref.kind === 'fail_to_pass'
        && ref.taskId === taskId && ref.recordedAt === check.at && ref.evidenceId === recovery.evidenceId
        && ref.summary === c.verification && digest(c.verification) === recovery.commandHash));
    if (matches.length !== 1) return;
    const [candidate] = matches;
    const failure = candidate.targetPath && candidate.scenarioKey !== 'unknown_error'
      ? recurrenceKey(candidate.targetPath, candidate.tags[0], candidate.summary) : 'unattributed';
    const guidance = recoveryGuidance.get(candidate.tags[0]);
    const files = candidate.verification.split(/[\s'"]+/u).filter(token => /\.[cm]?[jt]sx?$/u.test(token));
    if (candidate.targetPath) files.push(candidate.targetPath);
    const fileHashes = [...new Set(files.map(file => hashNormalizedText(path.win32.basename(file))))];
    const testSource = check.executed?.find(row => row.kind === 'tests' && row.command === submitted)?.testSource;
    const summary = recoverySummary(candidate.candidateId);
    if (this.isTombstoned(this.readAllTombstones(), undefined, summary)) return;
    const result = this.persistVerified({
      member: 'experience',
      concept: 'procedure',
      scopeTier: 'local',
      scopeTag: this.defaultRepoScope,
      trustState: 'trial',
      verified: true,
      taskId,
      evidenceId,
      [recoveryProof]: { ...target, caseIds: recovery.caseIds, fileHashes,
        ...(typeof testSource === 'string' && /^[a-f0-9]{64}$/u.test(testSource) ? { testSource } : {}) },
      summary,
      tags: ['回归验证'],
      scenarioKey: `recovery:${command}:${failure}`,
      sourceSummary: candidate.candidateId,
      sections: { conclusion: guidance ?? '保留失败样本，使用相同测试入口复核修复',
        boundary: '本项目同一回归场景',
        verification: '独立任务采用后复验' },
    });
    if (!result.entry) return;
    const state = this.readDistillState();
    state.promotedIds[candidate.candidateId] = result.entry.id;
    delete state.candidates[candidate.candidateId];
    this.writeDistillState(state);
    return result.entry;
  }

  distill(nowIso = new Date().toISOString(), selectedTask?: string, recoveryEvidence?: string): ContextDistillResult {
    if (selectedTask && !/^[\w-][\w.-]*$/u.test(selectedTask)) throw new Error('Invalid task');
    const repoScope = this.defaultRepoScope;
    const tombstones = this.readAllTombstones();
    const state = this.readDistillState();
    const rejectedSet = new Set(state.rejectedIds);
    const rejectInjection = (text: string, id: string) => {
      if (!containsInstructionInjection(text)) return false;
      rejectedSet.add(id);
      return true;
    };
    const candidatesById = new Map<string, ContextDistillCandidate>();
    let skippedTombstoned = 0;

    // Seed with existing un-promoted, un-rejected, non-tombstoned candidates from cursor state
    for (const [cid, existing] of Object.entries(recoveryEvidence ? {} : state.candidates)) {
      if (rejectedSet.has(cid) || state.promotedIds[cid] || rejectInjection(JSON.stringify(existing), cid)) continue;
      if (this.isTombstoned(tombstones, undefined, existing.summary, existing.conclusion) ||
          (existing.source === 'verify_draft' && this.isTombstoned(tombstones, undefined, recoverySummary(cid)))) {
        skippedTombstoned += 1;
        continue;
      }
      candidatesById.set(cid, existing);
    }

    const upsertCandidate = (
      cand: Omit<ContextDistillCandidate, "evidenceCount" | "conflictIds">,
      sourceFingerprint: string,
    ): void => {
      if (this.isTombstoned(tombstones, undefined, cand.summary, cand.conclusion)) {
        skippedTombstoned += 1;
        return;
      }
      if (rejectedSet.has(cand.candidateId) || state.promotedIds[cand.candidateId]
          || rejectInjection(JSON.stringify(cand), cand.candidateId)) return;
      const existing = candidatesById.get(cand.candidateId);
      const alreadySeenFp = Boolean(state.seenFingerprints[sourceFingerprint]);
      state.seenFingerprints[sourceFingerprint] = cand.candidateId;

      const mergedEvidence: ContextEvidenceRef[] = [...(existing?.evidenceRefs ?? [])];
      if (!alreadySeenFp || !existing) {
        for (const ev of cand.evidenceRefs) {
          if (mergedEvidence.some(e => e.evidenceId === ev.evidenceId)) continue;
          const prior = ev.taskId ? mergedEvidence.findIndex(e => e.taskId === ev.taskId) : -1;
          if (prior < 0) mergedEvidence.push(ev);
          // Only the latest recovery can match verify-last.json. A retry still counts as one task.
          else if (ev.kind === 'fail_to_pass' && ev.recordedAt >= mergedEvidence[prior].recordedAt) mergedEvidence[prior] = ev;
        }
      }

      const subject = cand.tags[0] ?? cand.scopeTag;
      const conflictIds = this.detectCandidateConflicts(cand.summary, cand.conclusion, cand.concept, subject);
      candidatesById.set(cand.candidateId, {
        ...cand,
        ...assessDistillCandidate({source:cand.source,detail:cand.detail,
          hasCommandEvidence: cand.evidenceRefs.some(ref => ref.kind === 'fail_to_pass' && !!ref.summary)}),
        evidenceRefs: mergedEvidence,
        evidenceCount: distinctTaskEvidenceCount(mergedEvidence),
        conflictIds,
      });
    };

    // 1. Verify recovery drafts & inline corrections from ctx-drafts.jsonl
    const drafts = this.readPendingDrafts(selectedTask);
    const priorReviews = new Map<string, Set<string>>();
    const priorDecisionApplies = (priorId: string, candidateId: string) => {
      // A legacy decision only covers conditions seen when it was made. Without a
      // matching ledger fingerprint we cannot safely narrow that decision.
      let reviewed = priorReviews.get(priorId);
      if (!reviewed) {
        reviewed = new Set(drafts.filter(row => {
          if (row.source !== 'retrospective') return false;
          const evidenceId = legacyDraftEvidenceId(row, row.source);
          return state.seenFingerprints[hashNormalizedText(`${priorId}|${row.taskId ?? ''}|${evidenceId}`)] === priorId;
        }).map(retrospectiveCandidateId));
        priorReviews.set(priorId, reviewed);
      }
      return !reviewed.size || reviewed.has(candidateId);
    };
    for (const draft of drafts) {
      if (selectedTask && draft.taskId && draft.taskId !== selectedTask) continue;
      if (recoveryEvidence && (draft.taskId !== selectedTask || draft.evidenceId !== recoveryEvidence ||
          (draft.source && draft.source !== 'verify_draft'))) continue;
      const safeSummary = draftSummary(draft.headline);
      if (!safeSummary) continue;
      const isCorrection = draft.source === "user_correction";
      const retrospective = draft.source === 'retrospective';
      const origin = isCorrection ? 'user_correction' : 'verify_draft';
      const source = retrospective ? 'retrospective' : origin;
      const keySeed = `${source}|${draft.errorType.toLowerCase()}|${safeSummary.toLowerCase()}`;
      const priorId = makeShortId("cand", keySeed);
      const file = draft.file.replace(/\\/gu, '/').replace(/^\.\//u, '');
      const candidateId = retrospective ? retrospectiveCandidateId(draft) :
        source === 'verify_draft' ? makeShortId('cand', JSON.stringify([keySeed, file])) : priorId;
      if (retrospective || source === 'verify_draft') {
        // Rebuild pooled evidence from the ledger, preserving decisions made with the old ID.
        candidatesById.delete(priorId);
        if ((rejectedSet.has(priorId) || state.promotedIds[priorId]) &&
            (!retrospective || priorDecisionApplies(priorId, candidateId))) {
          candidatesById.delete(candidateId);
          continue;
        }
      }
      if (source === 'verify_draft') {
        if (this.isTombstoned(tombstones, undefined, recoverySummary(priorId)) ||
            this.isTombstoned(tombstones, undefined, recoverySummary(candidateId))) {
          skippedTombstoned++;
          continue;
        }
      }
      if (rejectInjection([draft.headline, draft.command, draft.file, draft.errorType, draft.scope,
          draft.validation, draft.invalidation].join('\n'), candidateId)) continue;
      const evidenceId = retrospective
        ? draft.evidenceId?.trim() || makeShortId('ev', JSON.stringify([candidateId, draft.taskId]))
        : legacyDraftEvidenceId(draft, source, safeSummary);
      const fp = hashNormalizedText(`${candidateId}|${draft.taskId ?? ""}|${evidenceId}`);
      const recovery = source === 'verify_draft' && !!draft.command.trim() && !!draft.evidenceId?.trim() && !!draft.taskId?.trim();
      const incomplete = source === 'verify_draft' && !recovery;
      const verification = retrospective ? draft.validation : draft.command;
      const applicability = retrospective ? draft.scope : draft.file;
      upsertCandidate(
        {
          candidateId,
          source,
          member: isCorrection ? "memory" : "experience",
          concept: isCorrection ? "preference" : "procedure",
          trustState: isCorrection || retrospective ? 'candidate' : recovery ? 'trial' : 'draft',
          summary: safeSummary,
          conclusion: safeSummary,
          boundary: sanitizeNoteText(applicability && applicability !== 'unknown' ? applicability : repoScope),
          verification: sanitizeNoteText(verification || (isCorrection ? '用户纠正，待确认' : '待核实草稿')),
          ...(retrospective && draft.invalidation ? { invalidation: sanitizeNoteText(draft.invalidation) } : {}),
          detail: sanitizeNoteText(`${draft.file} [${draft.errorType}] (cmd: ${draft.command})`),
          targetScope: "local",
          scopeTag: repoScope,
          tags: [draft.errorType],
          scenarioKey: draft.errorType,
          ...(!retrospective && draft.file && draft.file !== 'unknown' ? { targetPath: draft.file } : {}),
          evidenceRefs: incomplete || (retrospective && !draft.taskId?.trim()) ? [] : [{
            evidenceId,
            ...(draft.taskId ? { taskId: draft.taskId } : {}),
            ...(retrospective ? {} : { kind: isCorrection ? 'user_confirmed' as const : 'fail_to_pass' as const }),
            summary: sanitizeNoteText(verification || '待核实草稿'),
            recordedAt: draft.at || nowIso,
          }],
          missingConditions: incomplete ? ['recovery_evidence'] : recovery ? [] : ['confirm_user'],
          suggestedCommand: incomplete ? '补齐同一任务的验证记录后重新提炼' :
            `craft-ctx promote --candidate ${candidateId} --scope local ${recovery ? '--conclusion "<root-cause & fix>"' : '--confirm-user'}`,
        },
        fp,
      );
    }

    if (recoveryEvidence) {
      const candidates = [...candidatesById.values()];
      return { count: candidates.length, candidates, skippedTombstoned };
    }

    // 2. Handoff decisions: parse BOTH `## Decided` (handoff.mjs) AND `## Decisions` -> identical stable candidateId!
    const handoffPath = this.handoffPath();
    const handoffs: Array<{taskId?:string;raw:string}>=this.archivedDecisions(selectedTask);
    const archiveIds = new Set(handoffs.map(h => h.taskId));
    if (handoffPath) {
      const raw = fs.readFileSync(handoffPath, 'utf8');
      if (!/^---\r?\n/u.test(raw) || /^status:\s*active\s*$/mu.test(raw)) handoffs.push({ raw });
    }
    for (const {raw,taskId:archiveTask} of handoffs) {
      const sectionRe = /^##[ \t]+(?:Decided|Decisions)[ \t]*\r?\n([\s\S]*?)(?=^##[ \t]+|(?![\s\S]))/gimu;
      let match: RegExpExecArray | null;
      while ((match = sectionRe.exec(raw)) !== null) {
        const section = match[1]!;
        for (const line of section.split(/\r?\n/u)) {
          const item = line.replace(/^\s*[-*]\s+/u, "").trim();
          if (item.length < 8 || /^[(（].*[)）]$/u.test(item)) continue;
          const safeSummary = sanitizeNoteText(item).replace(/"/gu, "'").trim().slice(0, 100);
          const normItem = safeSummary.toLowerCase().replace(/\s+/gu, " ");
          const candidateId = makeShortId("cand", `handoff_decision|${normItem}`);
          if (rejectInjection(item, candidateId)) continue;
          const fp = hashNormalizedText(`handoff_decision|${archiveTask??""}|${normItem}`);
          upsertCandidate(
            {
              candidateId,
              source: "handoff_decision",
              member: "knowledge",
              concept: "decision",
              trustState: "draft",
              summary: safeSummary,
              conclusion: safeSummary,
              boundary: repoScope,
              verification: "pending decision confirmation",
              ...(archiveTask ? {fromArchive:true} : {}),
              detail: archiveTask ? "archived task decision (unconfirmed draft)" : "from active handoff ## Decided/Decisions (unconfirmed draft)",
              targetScope: "local",
              scopeTag: repoScope,
              tags: ["decision"],
              evidenceRefs: [{
                evidenceId: makeShortId("ev", `handoff|${archiveTask??""}|${normItem}`),
                ...(archiveTask ? {taskId:archiveTask} : {}),
                kind: "legacy",
                summary: "handoff decision draft",
                recordedAt: nowIso,
              }],
              missingConditions: ["confirm_decision"],
              suggestedCommand: `craft-ctx promote --candidate ${candidateId} --scope local --confirm-user`,
            },
            fp,
          );
        }
      }
    }

    // 3. Confirmed root causes from `diagnose-ledger.json`
    const ledgerPath = this.inputPath('diagnose-ledger.json', selectedTask);
    if (fs.existsSync(ledgerPath)) {
      try {
        const parsed = JSON.parse(fs.readFileSync(ledgerPath, "utf8")) as unknown;
        const list = Array.isArray(parsed)
          ? parsed
          : (parsed && typeof parsed === "object" && Array.isArray((parsed as { hypotheses?: unknown }).hypotheses)
            ? (parsed as { hypotheses: unknown[] }).hypotheses
            : []);
        for (const rawItem of list) {
          if (!rawItem || typeof rawItem !== "object") continue;
          const h = rawItem as Record<string, unknown>;
          if (h.status !== "confirmed" && h.confirmed !== true) continue;
          const rawText = String(h.text ?? h.conclusion ?? h.summary ?? "").trim();
          if (!rawText) continue;
          if (selectedTask && h.taskId && h.taskId !== selectedTask) continue;
          const safeSummary = sanitizeNoteText(rawText).replace(/"/gu, "'").slice(0, 100);
          const normText = safeSummary.toLowerCase().replace(/\s+/gu, " ");
          const candidateId = makeShortId("cand", `diagnose_root_cause|${normText}`);
          if (rejectInjection(rawText, candidateId)) continue;
          const taskId = typeof h.taskId === "string" ? h.taskId : selectedTask;
          const evText = String(h.evidence ?? h.verification ?? "diagnose hypothesis confirmed");
          const evidenceId = typeof h.id === "string" ? `diag_${h.id}` : makeShortId("ev", `diag|${normText}`);
          const fp = hashNormalizedText(`diagnose_root_cause|${taskId ?? ""}|${evidenceId}|${normText}`);
          const errorSig = typeof h.errorSig === "string" ? h.errorSig : "diagnose";
          upsertCandidate(
            {
              candidateId,
              source: "diagnose_root_cause",
              member: "experience",
              concept: "procedure",
              trustState: "trial",
              summary: safeSummary,
              conclusion: safeSummary,
              boundary: typeof h.file === "string" ? h.file : repoScope,
              verification: sanitizeNoteText(evText),
              detail: `confirmed diagnose root cause (${evidenceId})`,
              targetScope: "local",
              scopeTag: repoScope,
              tags: [errorSig, "diagnose"],
              scenarioKey: errorSig,
              ...(typeof h.file === "string" ? { targetPath: h.file } : {}),
              evidenceRefs: [{
                evidenceId,
                ...(taskId ? { taskId } : {}),
                kind: "fail_to_pass",
                summary: sanitizeNoteText(evText),
                recordedAt: typeof h.updatedAt === "string" ? h.updatedAt : nowIso,
              }],
              missingConditions: [],
              suggestedCommand: `craft-ctx promote --candidate ${candidateId} --scope local`,
            },
            fp,
          );
        }
      } catch {
        // ignore malformed diagnose ledger
      }
    }

    // 4. Explicit user-correction drafts from `ctx-corrections.jsonl`
    const correctionsPath = this.inputPath('ctx-corrections.jsonl', selectedTask, true);
    if (fs.existsSync(correctionsPath)) {
      for (const line of fs.readFileSync(correctionsPath, "utf8").split(/\r?\n/u)) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        try {
          const item = JSON.parse(trimmed) as Record<string, unknown>;
          const rawSummary = String(item.summary ?? item.conclusion ?? "").trim();
          if (!rawSummary) continue;
          if (selectedTask && item.taskId && item.taskId !== selectedTask) continue;
          const safeSummary = sanitizeNoteText(rawSummary).replace(/"/gu, "'").slice(0, 100);
          const norm = safeSummary.toLowerCase().replace(/\s+/gu, " ");
          const candidateId = makeShortId("cand", `user_correction|${norm}`);
          if (rejectInjection(rawSummary, candidateId)) continue;
          const taskId = typeof item.taskId === "string" ? item.taskId : undefined;
          const evidenceId = typeof item.evidenceId === "string" ? item.evidenceId : makeShortId("ev", `corr|${norm}`);
          const fp = hashNormalizedText(`user_correction|${taskId ?? ""}|${evidenceId}|${norm}`);
          const member: ContextMember = VALID_MEMBERS.has(item.member as ContextMember) ? (item.member as ContextMember) : "memory";
          const concept: ConceptKind = isConceptKind(String(item.concept ?? "")) ? (item.concept as ConceptKind) : "preference";
          upsertCandidate(
            {
              candidateId,
              source: "user_correction",
              member,
              concept,
              trustState: "candidate",
              summary: safeSummary,
              conclusion: sanitizeNoteText(String(item.conclusion ?? safeSummary)),
              boundary: sanitizeNoteText(String(item.boundary ?? repoScope)),
              verification: "用户明确纠正",
              detail: "from user correction draft",
              targetScope: "local",
              scopeTag: typeof item.scopeTag === "string" ? item.scopeTag : repoScope,
              tags: ["correction"],
              evidenceRefs: [{
                evidenceId,
                ...(taskId ? { taskId } : {}),
                kind: "user_confirmed",
                summary: "user correction",
                recordedAt: typeof item.at === "string" ? item.at : nowIso,
              }],
              missingConditions: ["confirm_user"],
              suggestedCommand: `craft-ctx promote --candidate ${candidateId} --scope local --confirm-user`,
            },
            fp,
          );
        } catch {
          // ignore malformed correction line
        }
      }
    }

    state.rejectedIds = [...rejectedSet];
    const candidates = [...candidatesById.values()].filter(c => !rejectedSet.has(c.candidateId));
    state.candidates = Object.fromEntries(candidates.map((c) => [c.candidateId, c]));
    this.writeDistillState(state);
    const visible = selectedTask ? candidates.filter(c => c.evidenceRefs.some(e => c.fromArchive
      ? archiveIds.has(e.taskId) : !e.taskId || e.taskId === selectedTask)) : candidates;
    return { count: visible.length, candidates:visible, skippedTombstoned };
  }

  /**
   * Promote a distilled candidate (by stable `candidateId`, NEVER numeric index)
   * or an existing entry (by `entryId`, e.g. `trial` -> `active` or `local` -> `team`).
   * Enforces independent-task evidence dedup, conflict pause, and explicit `--confirm-share`
   * for `team` or `global` scope.
   */
  promote(input: ContextPromoteInput): ContextPromoteResult {
    const nowIso = input.nowIso ?? new Date().toISOString();
    if (input.candidateId !== undefined && /^\d+$/u.test(input.candidateId.trim())) {
      return {
        ok: false,
        status: "rejected",
        message: "promote requires a stable candidateId (cand_...) or --id <entryId>; numeric list index promotion is forbidden",
      };
    }

    if (input.candidateId) {
      this.distill(nowIso);
      const state = this.readDistillState();
      const cand = state.candidates[input.candidateId];
      if (!cand) {
        return { ok: false, status: "rejected", message: `candidate not found: ${input.candidateId}` };
      }
      const targetScope = input.scopeTier ?? cand.targetScope;
      if ((targetScope === "team" || targetScope === "global") && input.confirmShare !== true) {
        return {
          ok: false,
          status: "confirmation_required",
          missingConditions: ["confirm_share"],
          message: `promoting to ${targetScope} scope requires explicit --confirm-share authorization`,
        };
      }
      if (targetScope === 'global') return {ok:false,status:'rejected',message:'Review locally first. Use review-rule for cross-project experience.'};
      if (cand.source === 'verify_draft' && (cand.trustState !== 'trial' ||
          !cand.evidenceRefs.some(ref => ref.kind === 'fail_to_pass' && ref.taskId && ref.summary &&
            ref.summary === cand.verification && ref.evidenceId.trim()))) {
        return {ok:false,status:'insufficient_evidence',message:'A recovery needs a task, test command and evidence'};
      }
      const confirmation = cand.source === 'handoff_decision' || cand.source === 'user_correction' || cand.source === 'retrospective';
      if (confirmation && !input.confirmedByUser) {
        return {ok:false,status:'confirmation_required',missingConditions:cand.missingConditions,message:'Review the candidate and pass --confirm-user'};
      }
      if (cand.conflictIds.length > 0 && input.action !== "supersede") {
        // Pause conflicting active entries and refuse blind overwrite
        for (const cid of cand.conflictIds) {
          const found = this.findEntryAcrossTiers(cid);
          if (found && found.entry.trustState !== "paused") {
            found.entries[found.index] = { ...found.entry, trustState: "paused", updatedAt: nowIso };
            this.writeTierEntries(found.tier, found.entries);
          }
        }
        return {
          ok: false,
          status: "conflict_paused",
          conflictIds: cand.conflictIds,
          message: `promotion paused due to conflict with existing entry (${cand.conflictIds.join(",")}); resolve via --action supersede --target <id>`,
        };
      }

      const conclusion = input.conclusion?.trim() || cand.conclusion;
      const scope = input.boundary?.trim() || cand.boundary;
      const boundary = cand.invalidation ? `${scope}（失效条件：${cand.invalidation}）` : scope;
      const verification = input.verification?.trim() || (cand.source === 'handoff_decision' || cand.source === 'user_correction'
        ? '用户已明确确认' : cand.verification);
      const evRefs: ContextEvidenceRef[] = confirmation
        ? [{ kind:'user_confirmed', evidenceId:input.evidenceId || 'user-confirmation',
            taskId:input.taskId ?? cand.evidenceRefs[0]?.taskId, recordedAt:nowIso }]
        : [...cand.evidenceRefs];
      if (input.evidenceId && !evRefs.some((e) => e.evidenceId === input.evidenceId)) {
        evRefs.push({
          evidenceId: input.evidenceId,
          ...(input.taskId ? { taskId: input.taskId } : {}),
          kind: "verify",
          recordedAt: nowIso,
        });
      }
      // Distilled observations cannot substitute for independent use of the actual entry.
      const distinctEvidence = evRefs.some(r => r.kind === 'use_feedback') ? distinctTaskEvidenceCount(evRefs) : 0;
      const trustState: ContextTrustState = cand.member === "experience"
        ? (distinctEvidence >= 2 ? "active" : "trial")
        : "active";

      const upsertRes = this.persistVerified({
        [promotedRetrospective]: cand.source === 'retrospective' ? cand.candidateId : undefined,
        member: cand.member,
        confirmedByUser: confirmation && input.confirmedByUser,
        concept: cand.concept,
        scopeTier: targetScope,
        confirmShare: input.confirmShare,
        scopeTag: cand.scopeTag,
        tags: cand.tags,
        summary: cand.summary,
        sections: { conclusion, boundary, verification },
        verified: true,
        trustState,
        sourceSummary: `distilled from ${cand.source} (${cand.candidateId})`,
        evidenceId: evRefs[0]?.evidenceId,
        taskId: input.taskId ?? evRefs[0]?.taskId,
        expectedRevision: input.expectedRevision,
        action: input.action ?? "create",
        targetId: input.targetId,
        targetPath: cand.targetPath,
        scenarioKey: cand.scenarioKey,
        forceNew: input.action === undefined,
        nowIso,
      });

      if (!upsertRes.ok || !upsertRes.entry) {
        return {
          ok: false,
          status: upsertRes.status === "revision_conflict" ? "revision_conflict" : "rejected",
          message: upsertRes.message,
        };
      }

      // Persist full deduplicated evidenceRefs onto the promoted entry
      if (evRefs.length > 1) {
        const found = this.findEntryAcrossTiers(upsertRes.entry.id);
        if (found) {
          found.entries[found.index] = { ...found.entry, evidenceRefs: evRefs };
          this.writeTierEntries(found.tier, found.entries);
        }
      }

      state.promotedIds[cand.candidateId] = upsertRes.entry.id;
      delete state.candidates[cand.candidateId];
      this.writeDistillState(state);

      return {
        ok: true,
        status: "promoted",
        entry: upsertRes.entry,
        message: `PROMOTED | ${cand.candidateId} -> ${upsertRes.entry.id}@r${upsertRes.entry.revision ?? 1} [${targetScope}:${trustState}]`,
      };
    }

    if (!input.entryId) {
      return { ok: false, status: "rejected", message: "promote requires --candidate <candidateId> or --id <entryId>" };
    }

    const found = this.findEntryAcrossTiers(input.entryId);
    if (!found) {
      return { ok: false, status: "rejected", message: `note not found: ${input.entryId}` };
    }
    const current = normalizeEntry(found.entry);
    const currentRev = current.revision ?? 1;
    if (input.expectedRevision !== undefined && currentRev !== input.expectedRevision) {
      return {
        ok: false,
        status: "revision_conflict",
        entry: current,
        message: `revision conflict on ${current.id}: expected r${input.expectedRevision}, actual r${currentRev}; please re-read before retrying`,
      };
    }

    if (current.sourceSummary === portableSource && current.trustState === 'paused') {
      return { ok: false, status: 'rejected', message: 'Use recheck and revalidate in two independent projects' };
    }
    if (current.trustState === 'paused' || timeBlock(current)) {
      return { ok: false, status: 'rejected', message: 'Revalidate or narrow this entry before promotion' };
    }
    const targetScope = input.scopeTier ?? found.tier;
    if (current.status !== 'active' || current.trustState === 'stale' || current.counterExamples?.some((ce) => ce.revision === currentRev) ||
        current.consecutiveFails > 0 || (current.trustState === 'trial' && current.failCount > 0) || current.memoryTask || current.supersededBy) {
      return { ok:false, status:'rejected', message:'Resolve negative evidence, scope or expiry before promotion' };
    }
    const draft = current.trustState === 'draft' || current.trustState === 'candidate';
    if (draft) {
      if (targetScope !== 'local' || found.tier !== 'local' || !input.confirmedByUser ||
          input.expectedRevision !== currentRev || !current.sourceSummary?.trim()) {
        return {ok:false,status:'confirmation_required',message:'Review this sourced draft locally with --expected-revision and --confirm-user'};
      }
      if (current.member === 'experience' && (!input.taskId?.trim() || !input.evidenceId?.trim())) {
        return {ok:false,status:'insufficient_evidence',message:'Trial experience requires --task and --evidence-id'};
      }
      if (!this.draftSourcesAvailable(current.relations)) {
        return {ok:false,status:'rejected',message:'Draft source changed or unavailable. Review again.'};
      }
    } else if (!current.verified || current.needsVerification || this.sourceCheck(this.loadAllActive().entries)(current)) {
      return {ok:false,status:'rejected',message:'Recheck provenance before promotion'};
    }
    if (targetScope === 'global' && found.tier !== 'global' && input.confirmShare) {
      return {ok:false,status:'rejected',message:'Use review-rule and independent projects for reusable rules. Keep project content local.'};
    }
    if (targetScope !== found.tier && (targetScope === "team" || targetScope === "global") && input.confirmShare !== true) {
      return {
        ok: false,
        status: "confirmation_required",
        missingConditions: ["confirm_share"],
        message: `expanding ${current.id} to ${targetScope} scope requires explicit --confirm-share authorization`,
      };
    }

    const evidenceCount = promotionEvidenceCount(current);
    if (current.member === "experience" && current.trustState === "trial" &&
        (evidenceCount < 2 || !current.evidenceRefs?.some(ref=>ref.taskId && ref.kind==='use_feedback'))) {
      return {
        ok: false,
        status: "insufficient_evidence",
        missingConditions: ["independent_task_reuse_evidence"],
        message: `cannot promote trial experience ${current.id} to active: requires >= 2 independent task evidences (current=${evidenceCount})`,
      };
    }

    const body = this.readBody(current);
    if (draft && (extractConclusionLine(body) !== current.summary || !/^做法结论[：:]\s*\S/mu.test(body) || !/^触发边界[：:]\s*\S/mu.test(body)
        || !/^验证方式[：:]\s*\S/mu.test(body) || /待核实草稿|本地观察/u.test(body) || containsInstructionInjection(body))) {
      return {ok:false,status:'rejected',message:'Review conclusion, boundary and verification in the source draft'};
    }
    const alreadyPromoted = targetScope === found.tier && current.trustState === 'active'
      && this.readLocalEvents().some((e) => e.entryId === current.id && e.revision === currentRev && e.action === 'promote');
    const nextRev = alreadyPromoted ? currentRev : currentRev + 1;
    const regressionCaseDraft: ContextRegressionCaseDraft | undefined = current.member === "experience"
      ? {
        entryId: current.id,
        revision: nextRev,
        triggerCondition: current.scenarioKey || current.tags.join(",") || current.scopeTag,
        positiveCase: `Verify conclusion holds within boundary: ${current.summary}`,
        negativeCase: current.counterExamples?.[0]?.text ?? "Verify scope outside boundary is not falsely matched",
        rollbackMethod: `craft-ctx revoke --id ${current.id} or craft-ctx upsert --action update --target ${current.id} --expected-revision ${nextRev}`,
      }
      : undefined;

    if (alreadyPromoted) return { ok: true, status: 'promoted', entry: current, regressionCaseDraft, message: 'Already promoted' };
    // Cross-tier promotion creates a derived entry in target tier with explicit provenance
    if (targetScope !== found.tier) {
      const conclusionMatch = /^做法结论[：:]\s*(.+)$/mu.exec(body);
      const boundaryMatch = /^触发边界[：:]\s*(.+)$/mu.exec(body);
      const verifyMatch = /^验证方式[：:]\s*(.+)$/mu.exec(body);
      const created = this.persistVerified({
        member: current.member,
        concept: current.concept,
        scopeTier: targetScope,
        confirmShare: input.confirmShare,
        scopeTag: current.scopeTag,
        tags: current.tags,
        summary: current.summary,
        sections: {
          conclusion: input.conclusion ?? conclusionMatch?.[1] ?? current.summary,
          boundary: input.boundary ?? boundaryMatch?.[1] ?? current.scopeTag,
          verification: input.verification ?? verifyMatch?.[1] ?? "independent task verified",
        },
        verified: true,
        trustState: "active",
        sourceSummary: `promoted from ${current.scopeTier}:${current.id}@r${currentRev}`,
        relations: [{ kind: "derives_from", targetId: current.id }],
        scenarioKey: current.scenarioKey,
        validFrom: current.validFrom,
        expiresAt: current.expiresAt,
        targetPath: current.targetPath,
        forceNew: true,
        nowIso,
      });
      if (!created.ok || !created.entry) {
        return { ok: false, status: "rejected", message: created.message };
      }
      return {
        ok: true,
        status: "promoted",
        entry: created.entry,
        ...(regressionCaseDraft ? { regressionCaseDraft } : {}),
        message: `PROMOTED | ${current.id} -> ${created.entry.id}@r1 [${targetScope}:active]`,
      };
    }

    const promoted = normalizeEntry({
      ...current,
      revision: nextRev,
      verified: true,
      status: "active",
      trustState: draft && current.member === 'experience' ? 'trial' : 'active',
      ...(draft && { evidenceRefs: [{ kind:'user_confirmed' as const, evidenceId:input.evidenceId || 'user-confirmation',
        taskId:input.taskId, recordedAt:nowIso }] }),
      needsVerification: false,
      updatedAt: nowIso,
    });
    if (draft && this.sourceCheck([...this.loadAllActive().entries, promoted])(promoted)) {
      return {ok:false,status:'rejected',message:'Draft source changed or unavailable. Review again.'};
    }
    found.entries[found.index] = promoted;
    this.writeNoteFile(promoted, body);
    this.writeTierEntries(found.tier, found.entries);
    this.appendLocalEvent({
      eventId: makeShortId("evt", `promote|${promoted.id}|${nextRev}|${nowIso}`),
      type: "revision",
      at: nowIso,
      entryId: promoted.id,
      revision: nextRev,
      action: "promote",
      summary: promoted.summary,
      ...(input.taskId ? { taskId: input.taskId } : {}),
      ...(input.evidenceId ? { evidenceId: input.evidenceId } : {}),
    });
    return {
      ok: true,
      status: "promoted",
      entry: promoted,
      ...(regressionCaseDraft ? { regressionCaseDraft } : {}),
      message: `PROMOTED | ${promoted.id}@r${nextRev} [${found.tier}:${promoted.trustState}]`,
    };
  }

  /** Run read-only Knowledge/Ontology consistency diagnostics across active entries (summary + conclusion body). */
  checkConsistency(): { ok: boolean; activeCount: number; staleCount: number; issues: readonly ConceptConsistencyIssue[] } {
    const active = this.loadAllActive({ includeStale: false, includeDrafts: false }).entries;
    const allInclStale = this.loadAllActive({ includeStale: true, includeDrafts: false }).entries;
    const staleCount = allInclStale.length - active.length;
    const records: Array<{ id: string; concept_kind: ConceptKind; statement: string; subject: string }> = [];
    for (const entry of active) {
      const subject = entry.tags[0] ?? entry.scopeTag;
      records.push({ id: entry.id, concept_kind: entry.concept, statement: entry.summary, subject });
      const conclusion = extractConclusionLine(this.readBody(entry));
      if (conclusion && conclusion.toLowerCase() !== entry.summary.trim().toLowerCase()) {
        records.push({ id: entry.id, concept_kind: entry.concept, statement: conclusion, subject });
      }
    }
    const rawIssues = checkConceptConsistency(records);
    const issues = rawIssues
      .map((issue) => ({ ...issue, recordIds: [...new Set(issue.recordIds)] }))
      .filter((issue) => issue.recordIds.length > 1);
    return { ok: issues.length === 0, activeCount: active.length, staleCount, issues };
  }
}

/** One `<untrusted-data>` block per recalled entry; the metadata line rides INSIDE the
 * block body so `sanitizeBodyForContext` prefixes it (`> `) and it can never impersonate
 * real provenance headers, while body/summary keywords stay matchable. */
export function storeRecallBlock(item: ContextSearchResult): string {
  const e = item.entry;
  const reasonTag = item.hitReason.length > 0 ? `, via=${item.hitReason.join("+")}` : "";
  const stateTag = e.trustState && e.trustState !== "active" ? `, state=${e.trustState}` : "";
  const meta = formatPipeLine(
    `${e.id}@r${e.revision ?? 1} [${e.scopeTier}:${e.scopeTag}]`,
    `${e.member}/${e.concept}`,
    `${e.summary} (score=${item.score}, verified=${e.verified}${stateTag}${reasonTag}${e.needsVerification ? ', 当前修订需复核' : ''})`,
  );
  return wrapUntrustedBlock(`${e.member}/${e.concept}`, `${meta}\n${item.body}`, {
    id: e.id,
    revision: e.revision ?? 1,
    source: `${e.scopeTier}:${e.scopeTag}`,
  });
}

// Only offer a pointer when the top entry cannot fit even by itself.
export function automaticBlocks(items: readonly ContextSearchResult[], budget: number) {
  const blocks = items.map(storeRecallBlock);
  const first = items[0];
  if (!first || fitUntrustedBlocks([blocks[0]], budget).fitted) return { blocks, pointer: false };
  const e = first.entry;
  if (e.summary.length > 180 || containsInstructionInjection(e.summary) || rejectsCredentials(e.summary).rejected)
    return { blocks, pointer: false };
  const pointer = wrapUntrustedBlock('检索线索',
    e.summary + '\n仅索引，使用前核对原文、适用条件和反例。craft-ctx show ' + e.id + '（修订 ' + (e.revision ?? 1) + '）',
    {id:e.id,revision:e.revision ?? 1,source:e.scopeTier});
  blocks[0] = pointer;
  return { blocks, pointer:true };
}

export function formatSearchResults(res: ContextSearchResponse, options: { wrap?: boolean; budget?: number } = {}): string {
  const wrap = options.wrap !== false;
  const lines: string[] = [];
  if (res.note) lines.push(`NOTE | ${res.note}`);
  if (res.items.length === 0) {
    lines.push("(no relevant context notes recalled for this query/scope; verify current code directly)");
    return lines.join("\n");
  }
  if (wrap) {
    return fitUntrustedBlocks(res.items.map(storeRecallBlock), options.budget ?? 20_000).text;
  }
  for (const item of res.items) {
    const e = item.entry;
    const reasonTag = item.hitReason.length > 0 ? `, via=${item.hitReason.join("+")}` : "";
    const stateTag = e.trustState && e.trustState !== "active" ? `, state=${e.trustState}` : "";
    lines.push(formatPipeLine(
      `${e.id}@r${e.revision ?? 1} [${e.scopeTier}:${e.scopeTag}]`,
      `${e.member}/${e.concept}`,
      `${e.summary} (score=${item.score}, verified=${e.verified}${stateTag}${reasonTag}${e.needsVerification ? ', 当前修订需复核' : ''})`,
    ));
    lines.push(sanitizeBodyForContext(item.body));
  }
  return lines.join("\n");
}
