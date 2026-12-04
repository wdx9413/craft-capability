import { createHash, randomUUID } from "node:crypto";
import { CraftStore, type JsonObject } from 'craft-common-store-local/store';
import type { MemoryLedgerKernel } from "./memory-ledger.ts";
import { scopeAccess, scopeAllows, scopeEnvelope } from 'craft-common-base/scope-policy';
import { retrievalTerms } from 'craft-common-base/retrieval-terms';
import { SCOPE_KINDS } from 'craft-common-base/validation';
import { temporalMemorySelect } from 'craft-common-base/memory-temporal-policy';
import { mapLegacyKind, validateConcept } from 'craft-common-ontology/validation';
import { mergeSourceLineage, normalizeSourceLineage } from "./source-lineage.ts";
import { memoryProjectId, withMemoryProjectFence, withMemoryRecordFence } from "./memory-project-fence.ts";

const SECRET = /(?:api[_-]?key|authorization|cookie|password|passwd|secret|token)\s*[:=]\s*[^\s]{6,}/iu;
/**
 * Who put a memory forward. It is shown as provenance on several surfaces, so a
 * blank, multi-line or credential-shaped value must be refused rather than stored
 * and rendered. Machine writers keep an explicit label instead of an empty string.
 */
function proposer(value: unknown, fallback: string): string {
  if (value === undefined || value === null || value === "") return fallback;
  if (typeof value !== "string") throw new Error("proposed_by must be a string");
  const result = value.trim();
  if (!result) throw new Error("proposed_by must not be blank when supplied");
  if (result.length > 120 || /[\r\n\0]/u.test(result)) throw new Error("proposed_by must be a single bounded line");
  if (SECRET.test(result)) throw new Error("proposed_by must not contain credentials");
  return result;
}
const KINDS = new Set(["working", "episodic", "preference", "procedural"]);
const STATUSES = new Set(["candidate", "approved", "rejected", "superseded", "conflict_pending", "expired"]);
const CONFIDENCE = new Set(["confirmed", "bounded", "unverified"]);
const POLICY_MODES = new Set(["off", "propose", "governed"]);
const POLICY_CONFIDENCE = new Set(["confirmed", "bounded"]);
function id(prefix: string): string { return `${prefix}_${randomUUID().replaceAll("-", "")}`; }
function text(v: unknown, name: string): string { if (typeof v !== "string" || !v.trim()) throw new Error(`${name} must not be empty`); return v.trim(); }
function digest(v: unknown): string { return `sha256:${createHash("sha256").update(JSON.stringify(v)).digest("hex")}`; }
function noSecret(v: string, name: string): string { if (SECRET.test(v)) throw new Error(`${name} must not contain credentials or secrets`); return v; }
function payload(r: JsonObject): JsonObject { const { id: _id, version: _version, created_at: _created, updated_at: _updated, ...p } = r; return p; }
function evidenceIds(v: unknown): string[] { if (v === undefined) return []; if (!Array.isArray(v)) throw new Error("evidence_ids must be an array"); const values = v.map((x) => text(x, "evidence_ids")); if (new Set(values).size !== values.length) throw new Error("evidence_ids must be unique"); return values.sort(); }
function candidateSemanticIdentity(value: JsonObject): JsonObject {
  const { evidence_ids: _evidenceIds, source_lineage: _sourceLineage, id: _id, version: _version, created_at: _created, updated_at: _updated,
    content: _content, status: _status, conflict_ids: _conflicts, conflicting_memory_ids: _memoryConflicts, proposed_by: _proposedBy,
    independent_evaluation_required: _evaluationRequired,
    concept_kind: _conceptKind, identity_digest: _identityDigest, review: _review, ledger_memory_id: _ledgerMemoryId, ...identity } = value;
  return identity;
}

/** Latest explicit confirmation for this exact content revision, never an expiry extension. */
export function latestMemoryConfirmation(store: CraftStore, memory: JsonObject, now: string): string | null {
  const row = store.database.prepare(`SELECT MAX(created_at) AS confirmed_at FROM records r
    WHERE kind='memory_confirmation'
      AND version=(SELECT MAX(version) FROM records WHERE kind=r.kind AND id=r.id)
      AND json_extract(payload_json,'$.memory_id')=? AND json_extract(payload_json,'$.memory_version')=?
      AND json_extract(payload_json,'$.content_digest')=? AND julianday(created_at)<=julianday(?)`)
    .get(String(memory.id), Number(memory.version), String(memory.content_digest), now) as { confirmed_at: string | null };
  return row.confirmed_at;
}

/** Candidate-first memory governance. It is deliberately separate from the legacy projections. */
export class MemoryGovernanceKernel {
  readonly store: CraftStore;
  readonly ledger: MemoryLedgerKernel;
  private evaluationVerifier?: { verifyTaskEffectEvaluation(input: JsonObject): JsonObject };
  constructor(store: CraftStore, ledger: MemoryLedgerKernel) { this.store = store; this.ledger = ledger; }

  setEvaluationVerifier(verifier: { verifyTaskEffectEvaluation(input: JsonObject): JsonObject }): void {
    this.evaluationVerifier = verifier;
  }

  private verifyIndependentEvaluation(candidate: JsonObject, binding: JsonObject): void {
    if (!this.evaluationVerifier) throw new Error("Memory independent evaluation verifier is unavailable");
    const candidateRef = binding.candidate_ref as JsonObject | undefined;
    if (!candidateRef || candidateRef.kind !== "memory_candidate" || candidateRef.id !== candidate.id
      || !Number.isSafeInteger(candidateRef.version) || candidateRef.digest !== candidate.content_digest)
      throw new Error("Memory evaluation must bind the exact candidate");
    const evaluated = this.store.get("memory_candidate", String(candidate.id), Number(candidateRef.version));
    if (evaluated.identity_digest !== candidate.identity_digest || evaluated.independent_evaluation_required !== true)
      throw new Error("Memory evaluated candidate version is unavailable or changed");
    const verified = this.evaluationVerifier.verifyTaskEffectEvaluation({
      contract_id: text(binding.contract_id, "contract_id"), evaluation_id: text(binding.evaluation_id, "evaluation_id"), candidate_ref: candidateRef,
    });
    const verifiedRef = verified.candidate_ref as JsonObject | undefined;
    if (verified.valid !== true || verified.eligible !== true || verified.routeable !== true
      || !verifiedRef || digest(verifiedRef) !== digest(candidateRef))
      throw new Error("Memory independent evaluation did not pass for this candidate");
  }

  policyGet(args: JsonObject = {}): JsonObject {
    const policyId = text(args.policy_id ?? "default", "policy_id");
    const stored = this.store.find("memory_policy", policyId);
    return { policy: stored ?? { id: policyId, version: 1, mode: "governed", min_confidence: "bounded", auto_commit: true, source: "builtin" } };
  }

  policySave(args: JsonObject): JsonObject {
    const policyId = text(args.policy_id ?? "default", "policy_id");
    const mode = text(args.mode, "mode"); if (!POLICY_MODES.has(mode)) throw new Error("memory policy mode is unsupported");
    const minConfidence = text(args.min_confidence ?? (mode === "governed" ? "bounded" : "confirmed"), "min_confidence");
    if (!POLICY_CONFIDENCE.has(minConfidence)) throw new Error("min_confidence must be confirmed or bounded");
    const updatedBy = noSecret(text(args.updated_by ?? "operator", "updated_by"), "updated_by");
    const identity = { mode, min_confidence: minConfidence, auto_commit: mode === "governed" };
    const existing = this.store.find("memory_policy", policyId);
    if (existing && existing.identity_digest === digest(identity)) return { policy: existing, idempotent: true };
    const payloadValue = { ...identity, updated_by: updatedBy, identity_digest: digest(identity), status: "active" };
    return { policy: existing
      ? this.store.save("memory_policy", policyId, { ...payload(existing), ...payloadValue, policy_revision: Number(existing.policy_revision ?? 1) + 1 })
      : this.store.create("memory_policy", policyId, { ...payloadValue, policy_revision: 1 }), idempotent: false };
  }

  propose(args: JsonObject): JsonObject {
    return withMemoryProjectFence(this.store, { kind: args.scope_kind, id: args.scope_id }, () => this.proposeFenced(args));
  }

  private proposeFenced(args: JsonObject): JsonObject {
    const policy = this.policyGet().policy as JsonObject;
    if (policy.mode === "off") return { candidate: null, conflicts: [], auto_committed: false, status: "disabled", policy };
    const kind = text(args.kind, "kind"); if (!KINDS.has(kind)) throw new Error("memory kind is unsupported");
    const scopeKind = text(args.scope_kind, "scope_kind"); if (!SCOPE_KINDS.has(scopeKind)) throw new Error("scope_kind is unsupported");
    if (scopeKind !== "project" && scopeKind !== "global" && scopeKind !== "user") throw new Error("Memory candidate requires project, user, or global scope");
    const scopeId = text(args.scope_id, "scope_id"); const scope = { kind: scopeKind, id: scopeId }; const envelope = scopeEnvelope(args.scope_envelope, scope); const content = noSecret(text(args.content, "content"), "content");
    if (scopeKind === "user" && (envelope.audience.mode !== "private" || envelope.audience.principal_ids.length !== 1 || envelope.audience.principal_ids[0] !== scopeId
      || envelope.custody.kind !== "user" || envelope.custody.id !== scopeId)) throw new Error("User Memory requires private owner custody and audience");
    // The proposal path is the main way a memory is written, so it must enforce
    // the same readability contract as direct capture. Without this, a caller
    // could store prose that later readers cannot use.
    // The proposal path enforces the same readability contract as direct
    // capture; Memory tier names map onto the shared concept taxonomy the same
    // way the capture path does.
    const concept = validateConcept(mapLegacyKind("memory", kind), content);
    const confidence = text(args.confidence ?? "unverified", "confidence"); if (!CONFIDENCE.has(confidence)) throw new Error("confidence is unsupported");
    const ids = evidenceIds(args.evidence_ids); ids.forEach((e) => this.store.get("evidence", e));
    const sourceId = text(args.source_id, "source_id"); const source = this.store.get("knowledge_source", sourceId);
    if (source.status !== "active" || source.trust === "untrusted") throw new Error("Memory Source is unavailable");
    const candidateId = String(args.candidate_id ?? id("memory_candidate")); const existing = this.store.find("memory_candidate", candidateId);
    const sourceLineage = normalizeSourceLineage(args.source_lineage);
    let validUntil: string | null = existing && args.valid_until === undefined
      ? (typeof existing.valid_until === "string" ? existing.valid_until : null)
      : null;
    if (args.valid_until !== undefined && args.valid_until !== null) { const parsed = new Date(text(args.valid_until, "valid_until")); if (Number.isNaN(parsed.valueOf())) throw new Error("valid_until must be an ISO timestamp"); validUntil = parsed.toISOString(); }
    if (validUntil === null && kind === "working") validUntil = new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString();
    if (validUntil === null && kind === "episodic") validUntil = new Date(Date.now() + 30 * 24 * 60 * 60 * 1000).toISOString();
    if (kind === "procedural" && !ids.length) throw new Error("procedural memory requires Evidence");
    const topic = args.topic === undefined ? "" : text(args.topic, "topic");
    const nowMillis = Date.now();
    const observedAt = args.observed_at === undefined && typeof existing?.observed_at === "string"
      ? existing.observed_at
      : (args.observed_at === undefined ? new Date().toISOString() : new Date(text(args.observed_at, "observed_at")).toISOString());
    const effectiveFrom = args.effective_from === undefined && typeof existing?.effective_from === "string"
      ? existing.effective_from
      : (args.effective_from === undefined ? observedAt : new Date(text(args.effective_from, "effective_from")).toISOString());
    const supportRefs = this.ledger.validatePromotionSupport({ ...args, scope_kind: scopeKind, scope_id: scopeId, kind, content, topic });
    const identity = { source_id: sourceId, kind, scope, scope_envelope: envelope, topic, content_digest: digest(content), sensitivity: String(args.sensitivity ?? "internal"), confidence, evidence_ids: ids, valid_until: validUntil, observed_at: observedAt, effective_from: effectiveFrom,
      ...(supportRefs.length ? { promotion_support_refs: supportRefs } : {}) };
    if (existing) {
      const existingLineage = normalizeSourceLineage(existing.source_lineage);
      const incomingReplay = sourceLineage.some(item => item.origin === "historical_replay");
      if (incomingReplay && existingLineage.length === 0) throw new Error("Memory candidate lineage is unavailable; replay reconciliation is required");
      const sameIdentity = existing.identity_digest === digest(identity);
      const sameClaim = existingLineage.length > 0 && digest(candidateSemanticIdentity(existing)) === digest(candidateSemanticIdentity(identity as JsonObject));
      if (!sameIdentity && !sameClaim) throw new Error("Memory candidate idempotency conflict");
      const mergedLineage = mergeSourceLineage(existing.source_lineage, sourceLineage);
      const mergedEvidence = sameIdentity ? ids : [...new Set([...(Array.isArray(existing.evidence_ids) ? existing.evidence_ids.map(String) : []), ...ids])].sort();
      if (sameIdentity && !mergedLineage.changed) return { candidate: existing, idempotent: true };
      const updatedIdentity = { ...candidateSemanticIdentity(existing), evidence_ids: mergedEvidence };
      const candidate = this.store.save("memory_candidate", candidateId, { ...payload(existing), evidence_ids: mergedEvidence,
        source_lineage: mergedLineage.source_lineage, identity_digest: digest(updatedIdentity) });
      return { candidate, idempotent: true };
    }
    // Empty subjects are deliberately *not* treated as mutually contradictory.
    // A missing classifier must cause less automation, not turn every preference in
    // a scope into one impossible conflict set.
    const conflicts = topic ? this.store.listScoped("memory_candidate", [scope], 10_000, (item) => Boolean(!["rejected", "superseded", "expired"].includes(String(item.status)) && (!item.valid_until || Date.parse(String(item.valid_until)) >= nowMillis) && item.scope && JSON.stringify(item.scope) === JSON.stringify(identity.scope) && item.topic === topic && item.content_digest !== identity.content_digest)) : [];
    const conflictingMemories = topic ? this.store.listScoped("memory_ledger", [scope], 10_000, (item) => Boolean(item.status === "active" && (!item.valid_until || Date.parse(String(item.valid_until)) >= nowMillis) && item.topic === topic && item.scope && JSON.stringify(item.scope) === JSON.stringify(identity.scope) && item.content_digest !== identity.content_digest)) : [];
    const status = conflicts.length || conflictingMemories.length ? "conflict_pending" : "candidate";
    const candidate = this.store.create("memory_candidate", candidateId, { ...identity, content, status, conflict_ids: conflicts.map((x) => x.id), conflicting_memory_ids: conflictingMemories.map((x) => x.id), proposed_by: proposer(args.proposed_by, "agent"), concept_kind: concept.kind, source_lineage: sourceLineage, identity_digest: digest(identity),
      ...(args.independent_evaluation_required === true ? { independent_evaluation_required: true } : {}) });
    for (const conflict of conflicts) this.store.save("memory_candidate", String(conflict.id), { ...payload(conflict), status: "conflict_pending", conflict_ids: [...new Set([...(conflict.conflict_ids as string[] ?? []), candidate.id])] });
    const eligible = args.proposal_only !== true && !sourceLineage.some(item => item.origin === "historical_replay")
      && policy.mode === "governed" && conflicts.length === 0 && conflictingMemories.length === 0 && ids.length > 0 && ids.every((e) => {
      const confidenceValue = String(this.store.get("evidence", e).confidence);
      return policy.min_confidence === "bounded" ? ["bounded", "confirmed"].includes(confidenceValue) : confidenceValue === "confirmed";
    });
    if (eligible) {
      const approved = this.store.save("memory_candidate", candidateId, { ...payload(candidate), status: "approved", review: { reviewer: "governed-policy", reason_digest: digest("policy threshold"), reviewed_at: new Date().toISOString() } });
      const memory = this.remember({ candidate_id: approved.id, ...(args.memory_id === undefined ? {} : { memory_id: args.memory_id }) }).memory as JsonObject;
      return { candidate: approved, conflicts, conflicting_memories: conflictingMemories, memory, auto_committed: true, idempotent: false, policy };
    }
    return { candidate, conflicts, conflicting_memories: conflictingMemories, auto_committed: false, idempotent: false, policy };
  }

  review(args: JsonObject): JsonObject {
    const candidate = this.store.get("memory_candidate", text(args.candidate_id, "candidate_id"));
    return withMemoryRecordFence(this.store, "memory_candidate", String(candidate.id), candidate.scope, candidate.version, () => this.reviewFenced(args));
  }

  private reviewFenced(args: JsonObject): JsonObject {
    const candidate = this.store.get("memory_candidate", text(args.candidate_id, "candidate_id")); const decision = text(args.decision, "decision");
    if (!new Set(["approve", "reject"]).has(decision)) throw new Error("decision must be approve or reject");
    if (decision === "approve" && normalizeSourceLineage(candidate.source_lineage).some(item => item.origin === "historical_replay")) {
      throw new Error("Historical Memory replay candidates cannot be approved; create a separately sourced live candidate");
    }
    const reviewer = text(args.reviewer, "reviewer"); const reason = noSecret(text(args.reason, "reason"), "reason");
    if (decision === "approve") {
      if (candidate.independent_evaluation_required === true) {
        const binding = args.evaluation_binding;
        if (!binding || typeof binding !== "object" || Array.isArray(binding)) throw new Error("Memory candidate requires independent evaluation before approval");
        if (Number(((binding as JsonObject).candidate_ref as JsonObject | undefined)?.version) !== candidate.version)
          throw new Error("Memory evaluation must bind the current candidate version");
        this.verifyIndependentEvaluation(candidate, binding as JsonObject);
      }
      const ids = candidate.evidence_ids as string[]; const trusted = ids.some((e) => ["bounded", "confirmed"].includes(String(this.store.get("evidence", e).confidence)));
      if (!trusted) throw new Error("Memory candidate approval requires bounded or confirmed Evidence");
      if (candidate.status === "conflict_pending") throw new Error("Resolve Memory conflict before approval");
    }
    const saved = this.store.save("memory_candidate", String(candidate.id), { ...payload(candidate), status: decision === "approve" ? "approved" : "rejected",
      ...(decision === "approve" && candidate.independent_evaluation_required === true ? { evaluation_binding: args.evaluation_binding } : {}),
      review: { reviewer, reason_digest: digest(reason), reviewed_at: new Date().toISOString() } });
    return { candidate: saved };
  }

  remember(args: JsonObject): JsonObject {
    const candidate = this.store.get("memory_candidate", text(args.candidate_id, "candidate_id"));
    return withMemoryRecordFence(this.store, "memory_candidate", String(candidate.id), candidate.scope, candidate.version, () => this.rememberFenced(args));
  }

  private rememberFenced(args: JsonObject): JsonObject {
    return this.store.transaction(() => {
      const candidate = this.store.get("memory_candidate", text(args.candidate_id, "candidate_id"));
      if (candidate.status !== "approved") throw new Error("Only approved Memory candidates can enter the Ledger");
      if (candidate.independent_evaluation_required === true) {
        if (!candidate.evaluation_binding || typeof candidate.evaluation_binding !== "object" || Array.isArray(candidate.evaluation_binding))
          throw new Error("Memory candidate requires independent evaluation before commit");
        this.verifyIndependentEvaluation(candidate, candidate.evaluation_binding as JsonObject);
      }
      if (normalizeSourceLineage(candidate.source_lineage).some(item => item.origin === "historical_replay")) {
        throw new Error("Historical Memory replay candidates cannot enter the Ledger");
      }
      // A candidate has exactly one Ledger identity, even across processes and
      // retries after a rolled-back publication. Immutable content files left by
      // a failed transaction are safely reused by ContentStore on that retry.
      const memoryId = candidate.ledger_memory_id ?? args.memory_id ?? `memory_ledger_candidate_${digest(candidate.id).slice(-32)}`;
      if (candidate.ledger_memory_id) {
        if (this.store.get("knowledge_source", String(candidate.source_id)).status !== "active") throw new Error("Knowledge Source is not active");
        if (args.memory_id !== undefined && args.memory_id !== memoryId) throw new Error("Memory candidate Ledger identity conflict");
        const memory = this.store.get("memory_ledger", String(memoryId));
        return { candidate, memory, superseded: [], idempotent: true };
      }
      const result = this.ledger.remember({ memory_id: memoryId, source_id: candidate.source_id, kind: candidate.kind, scope_kind: (candidate.scope as JsonObject).kind, scope_id: (candidate.scope as JsonObject).id, scope_envelope: candidate.scope_envelope, content: candidate.content, topic: candidate.topic || undefined, sensitivity: candidate.sensitivity, confidence: candidate.confidence, evidence_ids: candidate.evidence_ids, valid_until: candidate.valid_until, observed_at: candidate.observed_at, effective_from: candidate.effective_from,
        proposed_by: candidate.proposed_by, promotion_support_refs: candidate.promotion_support_refs, source_lineage: candidate.source_lineage });
      const memory = result.memory as JsonObject;
      const supersededMemoryIds = Array.isArray(candidate.supersedes_memory_ids) ? candidate.supersedes_memory_ids as string[] : [];
      const superseded = supersededMemoryIds.map((memoryId) => {
        const previous = this.store.get("memory_ledger", memoryId);
        if (previous.status !== "active") return previous;
        const scope = previous.scope as JsonObject;
        return this.ledger.transitionForGovernance({ memory_id: previous.id, scope_kind: scope.kind, scope_id: scope.id,
          status: "superseded", replacement_id: memory.id, reason: `superseded by ${memory.id}` }).memory as JsonObject;
      });
      const saved = this.store.save("memory_candidate", String(candidate.id), { ...payload(candidate), ledger_memory_id: memory.id, status: "approved" });
      return { candidate: saved, memory, superseded, idempotent: result.idempotent };
    });
  }

  /** Topic recommendations require confirmation; no inferred topic overwrites durable Memory. */
  topicSuggestions(args: JsonObject): JsonObject {
    const content = text(args.content, "content"), query = retrievalTerms(content), scope = { kind: text(args.scope_kind, "scope_kind"), id: text(args.scope_id, "scope_id") };
    const eligible = this.store.listScoped("memory_ledger", [scope], 10_001, item => item.status === "active" && this.ledger.promotionSupported(item)
      && (item.sensitivity !== "restricted" || args.allow_restricted === true) && scopeAllows(scopeEnvelope(item.scope_envelope, scope), scopeAccess(args)));
    const scored = temporalMemorySelect(eligible, new Date(), false).selected.map(item => {
      const languageHint = /\b(?:python|java|javascript|typescript|rust|golang)\b/iu.test(content) && /\b(?:python|java|javascript|typescript|rust|golang)\b/iu.test(String(item.content));
      return { topic: item.topic || (languageHint ? "programming-language" : null), memory_id: item.id, memory_version: item.version, content_digest: item.content_digest, score: query.filter(term => String(item.content).toLowerCase().includes(term)).length + Number(languageHint), classification: "confirmation_required_hint" };
    }).filter(item => item.score > 0).sort((a, b) => b.score - a.score || String(a.topic).localeCompare(String(b.topic)));
    return { suggestions: scored.slice(0, 5), requires_confirmation: true, changes_memory: false };
  }

  confirm(args: JsonObject): JsonObject {
    const memory = typeof args.memory_id === "string" ? this.store.find("memory_ledger", args.memory_id) : null;
    return memory ? withMemoryRecordFence(this.store, "memory_ledger", String(memory.id), memory.scope, memory.version, () => this.confirmFenced(args)) : this.confirmFenced(args);
  }

  private confirmFenced(args: JsonObject): JsonObject {
    return this.store.transaction(() => {
      if (args.explicit_consent !== true) throw new Error("Memory confirmation requires explicit consent");
      const memory = this.ledger.get(args).memory as JsonObject;
      if (memory.status !== "active" || args.expected_version !== memory.version) throw new Error("Memory confirmation version conflict or inactive entry");
      const ids = evidenceIds(args.evidence_ids);
      if (!ids.some(id => { const proof = this.store.get("evidence", id); return proof.source_type === "human" && ["bounded", "confirmed"].includes(String(proof.confidence)); })) throw new Error("Memory confirmation requires user Evidence");
      const identity = { memory_id: memory.id, memory_version: memory.version, content_digest: memory.content_digest, evidence_ids: ids, scope: memory.scope };
      const confirmationId = `memory_confirmation_${digest(identity).slice(-24)}`;
      return { confirmation: this.store.find("memory_confirmation", confirmationId) ?? this.store.create("memory_confirmation", confirmationId, identity), changes_content: false };
    });
  }

  governanceTasks(args: JsonObject): JsonObject {
    const scope = { kind: text(args.scope_kind, "scope_kind"), id: text(args.scope_id, "scope_id") };
    const candidates = this.store.listScoped("memory_candidate", [scope], 100, candidate => ["candidate", "conflict_pending"].includes(String(candidate.status)) && scopeAllows(scopeEnvelope(candidate.scope_envelope, scope), scopeAccess(args)));
    const corrections = this.store.list("context_correction_task", 100, task => task.status === "pending_review" && (task.asset_ref as JsonObject).member === "memory" && JSON.stringify((task.asset_ref as JsonObject).scope) === JSON.stringify(scope));
    return { candidates, corrections, changes_memory: false };
  }

  listConflicts(args: JsonObject = {}): JsonObject { return { conflicts: this.store.list("memory_candidate", Number(args.limit ?? 100), (x) => x.status === "conflict_pending") }; }
  resolveConflict(args: JsonObject): JsonObject {
    const candidate = this.store.get("memory_candidate", text(args.candidate_id, "candidate_id"));
    return withMemoryRecordFence(this.store, "memory_candidate", String(candidate.id), candidate.scope, candidate.version, () => this.resolveConflictFenced(args));
  }

  private resolveConflictFenced(args: JsonObject): JsonObject {
    const candidate = this.store.get("memory_candidate", text(args.candidate_id, "candidate_id")); const resolution = text(args.resolution, "resolution");
    if (!new Set(["keep", "supersede", "dismiss"]).has(resolution)) throw new Error("resolution is unsupported");
    const reason = noSecret(text(args.reason, "reason"), "reason"); const conflictIds = Array.isArray(candidate.conflict_ids) ? candidate.conflict_ids as string[] : [];
    const conflictingMemoryIds = Array.isArray(candidate.conflicting_memory_ids) ? candidate.conflicting_memory_ids as string[] : [];
    // This records a *selection*, not an unproved mutation.  Actual Ledger
    // supersession happens in `remember` only after the selected candidate has
    // passed review and acquired its own immutable body/version.
    const saved = this.store.save("memory_candidate", String(candidate.id), { ...payload(candidate), status: resolution === "dismiss" ? "rejected" : "candidate", conflict_resolution: { resolution, actor: text(args.actor, "actor"), reason_digest: digest(reason), at: new Date().toISOString() }, conflict_ids: [], conflicting_memory_ids: [], ...(resolution === "supersede" ? { supersedes_memory_ids: conflictingMemoryIds, supersedes_candidate_ids: conflictIds } : {}) });
    for (const conflictId of conflictIds) { const other = this.store.find("memory_candidate", String(conflictId)); if (other) this.store.save("memory_candidate", String(other.id), { ...payload(other), conflict_ids: (other.conflict_ids as string[] ?? []).filter((x) => x !== candidate.id), status: "candidate" }); }
    const policy = this.policyGet().policy as JsonObject;
    const evidence = (saved.evidence_ids as string[] | undefined) ?? [];
    const qualityMet = evidence.length > 0 && evidence.every(id => {
      const confidence = String(this.store.get("evidence", id).confidence);
      return policy.min_confidence === "bounded" ? ["bounded", "confirmed"].includes(confidence) : confidence === "confirmed";
    });
    if (resolution === "supersede" && policy.mode === "governed" && qualityMet && saved.independent_evaluation_required !== true) {
      const approved = this.review({ candidate_id: saved.id, decision: "approve", reviewer: "governed-conflict-resolution", reason: "Conflict explicitly resolved; governed Evidence threshold met." }).candidate as JsonObject;
      const committed = this.remember({ candidate_id: approved.id });
      return { ...committed, conflict_resolution: resolution, auto_committed: true, policy };
    }
    return { candidate: saved, conflict_resolution: resolution, auto_committed: false, policy };
  }

  expirySweep(args: JsonObject = {}): JsonObject {
    const now = new Date(args.now === undefined ? Date.now() : text(args.now, "now")); if (Number.isNaN(now.valueOf())) throw new Error("now must be an ISO timestamp");
    const limit = args.limit === undefined ? 100 : Number(args.limit);
    if (!Number.isInteger(limit) || limit < 1 || limit > 1_000) throw new Error("limit must be an integer between 1 and 1000");
    const expired: JsonObject[] = [];
    const candidates = this.store.list("memory_candidate", 10_000, (x) => (x.status === "candidate" || x.status === "approved") && Boolean(x.valid_until && Date.parse(String(x.valid_until)) < now.valueOf()));
    for (const candidate of candidates.slice(0, limit)) expired.push(this.store.save("memory_candidate", String(candidate.id), { ...payload(candidate), status: "expired" }));
    const remaining = limit - expired.length;
    if (remaining > 0) {
      const memories = this.store.list("memory_ledger", 10_000, (x) => Boolean(x.status === "active" && x.valid_until && Date.parse(String(x.valid_until)) < now.valueOf()));
      for (const memory of memories.slice(0, remaining)) expired.push(this.ledger.transitionForGovernance({ memory_id: memory.id, status: "expired", reason: "valid_until elapsed" }).memory as JsonObject);
    }
    return { expired, count: expired.length, limit, now: now.toISOString() };
  }

  sessionFinalize(args: JsonObject): JsonObject {
    const sessionId = text(args.session_id, "session_id"); const summary = noSecret(text(args.summary, "summary"), "summary");
    const candidateIds = evidenceIds(args.candidate_ids); const candidates = candidateIds.map((candidateId) => this.store.get("memory_candidate", candidateId));
    if (args.session_host !== undefined) text(args.session_host, "session_host");
    const archive = { status: "not_persisted", reason: "session_storage_disabled" };
    return { session_id: sessionId, summary_digest: digest(summary), candidates: candidates.map((candidate) => ({ candidate_id: candidate.id, status: candidate.status })), archive, content_free: true };
  }
  consolidate(args: JsonObject): JsonObject {
    const ids = evidenceIds(args.candidate_ids);
    if (ids.length < 2) return this.consolidateFenced(args);
    const candidates = ids.map(candidateId => this.store.get("memory_candidate", candidateId));
    const first = memoryProjectId(candidates[0]!.scope);
    const normalized = (id: string | undefined) => id?.replace(/^project:/u, "");
    if (!first || candidates.some(candidate => normalized(memoryProjectId(candidate.scope)) !== normalized(first))) return this.consolidateFenced(args);
    return withMemoryProjectFence(this.store, candidates[0]!.scope, () => {
      if (candidates.some(candidate => { const current = this.store.get("memory_candidate", String(candidate.id)); return normalized(memoryProjectId(current.scope)) !== normalized(first) || current.version !== candidate.version; })) throw new Error("Memory project scope or version changed during write; retry");
      return this.consolidateFenced(args);
    });
  }

  private consolidateFenced(args: JsonObject): JsonObject {
    const ids = evidenceIds(args.candidate_ids); if (ids.length < 2) throw new Error("candidate_ids must contain at least two ids"); const candidates = ids.map((candidateId) => this.store.get("memory_candidate", candidateId));
    if (candidates.some((candidate) => candidate.status !== "approved")) throw new Error("Only approved candidates can be consolidated");
    const consolidationId = String(args.consolidation_id ?? id("memory_consolidation")); const identity = { candidate_ids: ids, summary_digest: digest(noSecret(text(args.summary, "summary"), "summary")) }; const existing = this.store.find("memory_consolidation", consolidationId);
    if (existing) { if (existing.identity_digest !== digest(identity)) throw new Error("Memory consolidation idempotency conflict"); return { consolidation: existing, idempotent: true }; }
    return { consolidation: this.store.create("memory_consolidation", consolidationId, { ...identity, identity_digest: digest(identity), status: "candidate", ledger_memory_id: null, content_free: true }), idempotent: false };
  }
}
