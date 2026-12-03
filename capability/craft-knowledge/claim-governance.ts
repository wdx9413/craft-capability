import { createHash, randomUUID } from "node:crypto";
import type { CraftStore, JsonObject } from 'craft-common-store-local/store';
import { stableDigest } from "craft-common-base/digest";
import { text } from 'craft-common-base/validation';
import { scopeEnvelope, scopeFromKey } from 'craft-common-base/scope-policy';
import { mapLegacyKind, validateConcept } from 'craft-common-ontology/validation';
import { claimReadable } from "./claim-access.ts";
import { knowledgeScenarioCanClassify, updateKnowledgeScenarioClaim, validateKnowledgeScenarioDefinition } from "./scenario-catalog.ts";
import { knowledgeDirectoryForScope } from "./project-knowledge-content.ts";
import { recordKnowledgeSessionEvidence } from "./session-evidence.ts";
import { withKnowledgeProjectFence } from "./project-write-fence.ts";
import { historicalReplayProjectionDigest, knowledgeSourceLineageDigest, knowledgeSourceLineageEvidenceIds,
  mergeKnowledgeSourceLineage, normalizeKnowledgeSourceLineage, validateHistoricalReplayProjection } from "./source-lineage.ts";
const KNOWLEDGE_KINDS = new Set(["fact", "rule", "decision", "term", "failure_mode"]);
/** `failure_mode` is accepted for compatibility and validated as a rule. */
const KNOWLEDGE_CONCEPT_KINDS = new Set(["fact", "rule", "decision", "term"]);
const KNOWLEDGE_REVIEW_EXIT_STATUSES = new Set(["disputed", "superseded", "expired", "stale"]);
function id(prefix: string): string { return `${prefix}_${randomUUID().replaceAll("-", "")}`; }
function valueDigest(value: unknown): string { return `sha256:${createHash("sha256").update(JSON.stringify(value)).digest("hex")}`; }
function rawContentDigest(value: string): string { return `sha256:${createHash("sha256").update(value).digest("hex")}`; }
const SECRET_ASSIGNMENT = /(?:api[_-]?key|authorization|cookie|password|secret|token)["']?\s*[:=]\s*[^\s]+/iu;
function document(value: unknown, name: string): string {
  if (typeof value !== "string" || !value.trim()) throw new Error(`${name} must not be empty`);
  return value;
}
function finiteInteger(value: unknown, name: string, fallback: number, minimum = 1, maximum = Number.MAX_SAFE_INTEGER): number {
  const number = value === undefined ? fallback : Number(value);
  if (!Number.isFinite(number) || !Number.isInteger(number) || number < minimum || number > maximum) {
    throw new Error(`${name} must be an integer between ${minimum} and ${maximum}`);
  }
  return number;
}
function uniqueTextArray(value: unknown, name: string, minimum = 1): string[] {
  const values = array(value, name).map((item) => text(item, name));
  if (values.length < minimum || new Set(values).size !== values.length) {
    throw new Error(`${name} must contain at least ${minimum} unique values`);
  }
  return values;
}
function optionalTextArray(value: unknown, name: string, fallback: string[] = []): string[] {
  if (value === undefined) return fallback;
  const values = array(value, name).map((item) => text(item, name));
  if (new Set(values).size !== values.length) throw new Error(`${name} must contain unique values`);
  return values;
}
function assertNoSecret(value: string, name: string): string {
  if (SECRET_ASSIGNMENT.test(value)) throw new Error(`${name} must not contain sensitive assignments`);
  return value;
}

function validIsoTime(value: unknown, name: string): number {
  const parsed = Date.parse(text(value, name));
  if (Number.isNaN(parsed)) throw new Error(`${name} must be an ISO timestamp`);
  return parsed;
}

function array(value: unknown, name: string): unknown[] {
  if (!Array.isArray(value)) throw new Error(`${name} must be an array`);
  return value;
}

function recordPayload(record: JsonObject): JsonObject {
  const { id: _id, version: _version, created_at: _created, updated_at: _updated, ...payload } = record;
  if (payload.content_ref !== undefined) delete payload.content;
  return payload;
}

export class KnowledgeClaimGovernance {
  readonly store: CraftStore;
  constructor(store: CraftStore) { this.store = store; }
  knowledgeSessionEvidenceRecord(args: JsonObject): JsonObject { return recordKnowledgeSessionEvidence(this.store, args); }
  knowledgeClaimSave(args: JsonObject): JsonObject {
    if (args.source_lineage !== undefined) throw new Error("Knowledge source_lineage can only be written through an owner-validated capture path");
    return this.saveClaim(args, []);
  }
  captureHistoricalReplayCandidate(args: JsonObject): JsonObject {
    if (args.dataset_partition !== "candidate_generation") throw new Error("historical Knowledge replay requires candidate_generation partition");
    const projectScopeId = text(args.project_scope_id, "project_scope_id");
    const sourceLineage = normalizeKnowledgeSourceLineage(args.source_lineage);
    if (!sourceLineage.length || sourceLineage.some(lineage => lineage.origin !== "historical_replay" || lineage.project_scope_id !== projectScopeId)) {
      throw new Error("historical Knowledge replay requires matching historical replay lineage");
    }
    const scope = text(args.scope, "scope");
    if (scope !== projectScopeId) throw new Error("historical Knowledge replay claim scope must match project_scope_id");
    const evidenceIds = knowledgeSourceLineageEvidenceIds(sourceLineage);
    for (const lineage of sourceLineage) for (const ref of lineage.evidence_refs as JsonObject[]) {
      const evidence = this.store.find("evidence", String(ref.id));
      if (!evidence || evidence.version !== ref.version) throw new Error("historical Knowledge replay Evidence is missing or changed");
      const metadata = validateHistoricalReplayProjection(evidence);
      if (metadata.replay_run_id !== lineage.replay_run_id || metadata.projection_status !== "active") {
        throw new Error("Historical Knowledge replay Evidence projection is unavailable or belongs to another run");
      }
    }
    const kind = text(args.kind ?? "fact", "kind");
    const content = document(args.content, "content");
    const claimId = String(args.claim_id ?? `knowledge_claim_replay_${stableDigest({ projectScopeId, kind, content_digest: rawContentDigest(content) }).slice(-32)}`);
    const existing = this.store.find("knowledge_claim", claimId);
    if (existing && normalizeKnowledgeSourceLineage(existing.source_lineage).length === 0) {
      throw new Error("Knowledge claim lineage is unavailable; replay must use an isolated candidate");
    }
    const accumulatedEvidenceIds = [...new Set([...(Array.isArray(existing?.evidence_ids) ? existing.evidence_ids.map(String) : []), ...evidenceIds])].sort();
    const result = this.saveClaim({ ...args, claim_id: claimId, kind, scope, content, evidence_ids: accumulatedEvidenceIds, proposed_by: "historical-replay" }, sourceLineage);
    const claim = result.claim as JsonObject;
    return { ...result, status: claim.status, auto_committed: false, promotion_blocked: true };
  }
  captureLiveHookCandidate(args: JsonObject): JsonObject {
    const scope = text(args.scope, "scope");
    const parsedScope = scopeFromKey(scope);
    if (parsedScope.kind !== "project") throw new Error("live Knowledge Hook capture requires a project scope");
    const projectScopeId = `project:${parsedScope.id}`;
    const sourceLineage = normalizeKnowledgeSourceLineage(args.source_lineage);
    if (!sourceLineage.length || sourceLineage.some(lineage => lineage.origin !== "live_hook" || lineage.project_scope_id !== projectScopeId)) {
      throw new Error("live Knowledge Hook capture requires matching live_hook lineage");
    }
    const evidenceIds = knowledgeSourceLineageEvidenceIds(sourceLineage);
    const suppliedEvidenceIds = uniqueTextArray(args.evidence_ids, "evidence_ids");
    if (valueDigest(suppliedEvidenceIds.slice().sort()) !== valueDigest(evidenceIds)) throw new Error("live Knowledge Hook evidence_ids must match lineage Evidence refs");
    for (const lineage of sourceLineage) for (const ref of lineage.evidence_refs as JsonObject[]) {
      const evidence = this.store.find("evidence", String(ref.id));
      if (!evidence || evidence.version !== ref.version) throw new Error("live Knowledge Hook Evidence is missing or changed");
    }
    const claim = String(args.claim_id ?? `knowledge_claim_hook_${stableDigest({ projectScopeId, session: sourceLineage.map(item => item.session_id), content_digest: rawContentDigest(document(args.content, "content")) }).slice(-32)}`);
    const saved = this.saveClaim({ ...args, claim_id: claim, scope, evidence_ids: evidenceIds, proposed_by: args.proposed_by ?? "live-hook" }, sourceLineage);
    const claimRecord = saved.claim as JsonObject;
    return { ...saved, candidate: claimRecord, status: claimRecord.status, auto_committed: false };
  }
  private saveClaim(args: JsonObject, sourceLineage: JsonObject[]): JsonObject {
    const scope = text(args.scope, "scope");
    return withKnowledgeProjectFence(this.store, scope, () => this.saveClaimFenced(args, sourceLineage));
  }

  private saveClaimFenced(args: JsonObject, sourceLineage: JsonObject[]): JsonObject {
    const kind = text(args.kind, "kind"); if (!KNOWLEDGE_KINDS.has(kind)) throw new Error("Knowledge claim kind is unsupported");
    const content = assertNoSecret(document(args.content, "content"), "content"); const scope = text(args.scope, "scope");
    // Every durable claim is a concept record: the shared taxonomy validates the
    // statement's readability so later readers get one clean sentence, not prose
    // that only made sense to the writer.
    // `failure_mode` is a historical name for a rule about how things break.
    // The shared mapping table owns that translation so every component agrees.
    const concept = validateConcept(mapLegacyKind("knowledge", kind), content);
    const evidenceIds = uniqueTextArray(args.evidence_ids, "evidence_ids"); evidenceIds.forEach((item) => this.store.get("evidence", item));
    const tags = optionalTextArray(args.tags, "tags"); const validUntil = args.valid_until === undefined ? null : new Date(validIsoTime(args.valid_until, "valid_until")).toISOString();
    const claimId = String(args.claim_id ?? id("knowledge_claim")); const existing = this.store.find("knowledge_claim", claimId);
    const contentDigest = valueDigest(content);
    const title = args.title === undefined ? undefined : assertNoSecret(text(args.title, "title"), "title");
    // Who put this claim forward. Kept outside `identity` on purpose: attribution
    // is not part of the claim's content identity, so adding it cannot change the
    // digest of a claim that already exists.
    const proposedBy = args.proposed_by === undefined ? null
      : assertNoSecret(text(args.proposed_by, "proposed_by"), "proposed_by");
    // The source is part of a claim's identity and must survive outside its Markdown
    // reference.  Otherwise a source revocation cannot stop an already-reviewed claim from
    // entering Context after a database reload or bundle import.
    const sourceId = String(args.source_id ?? "builtin.evidence-wiki");
    const envelope = scopeEnvelope(args.scope_envelope, scopeFromKey(scope));
    const scenarioKey = args.scenario_key === undefined ? undefined : text(args.scenario_key, "scenario_key");
    const coarseScenarioKey = args.coarse_scenario_key === undefined ? undefined : text(args.coarse_scenario_key, "coarse_scenario_key");
    const scenarioDefinition = validateKnowledgeScenarioDefinition(args.scenario_definition);
    const coarseScenarioDefinition = validateKnowledgeScenarioDefinition(args.coarse_scenario_definition);
    if (coarseScenarioDefinition && !coarseScenarioKey) throw new Error("coarse scenario definition requires coarse_scenario_key");
    if (coarseScenarioKey && !scenarioKey) throw new Error("coarse_scenario_key requires scenario_key");
    const scenarioScope = scopeFromKey(scope);
    // A project Source can only support a claim in that project. A broader
    // global claim needs an independently registered global Source and must
    // still pass the global promotion allowlist and target-scope evaluation.
    if (scenarioScope.kind === "global") {
      const source = this.store.find("knowledge_source", sourceId);
      const sourceScope = source?.scope && typeof source.scope === "object" && !Array.isArray(source.scope)
        ? source.scope as JsonObject : null;
      if (sourceScope?.kind === "project") throw new Error("Project Knowledge Source cannot create a global Claim");
    }
    if ((scenarioKey || coarseScenarioKey) && scenarioScope.kind !== "project" && scenarioScope.kind !== "global") {
      throw new Error("Knowledge scenario classification requires project or global scope");
    }
    const scenarioScopeKind = scenarioScope.kind === "global" ? "global" : "project";
    if ((scenarioKey && !/^[a-z0-9][a-z0-9._/-]{0,95}$/u.test(scenarioKey)) || (coarseScenarioKey && !/^[a-z0-9][a-z0-9._/-]{0,95}$/u.test(coarseScenarioKey))
      || scenarioKey !== undefined && scenarioKey === coarseScenarioKey) throw new Error("Knowledge scenario keys must be distinct bounded stable identifiers");
    const knowledgeDir = knowledgeDirectoryForScope(this.store, scope, {
      ...(typeof args.project_root === "string" ? { project_root: args.project_root } : {}),
      ...(typeof (existing?.content_ref as JsonObject | undefined)?.path === "string" ? { reference_path: String((existing!.content_ref as JsonObject).path) } : {}),
    });
    if (scenarioKey && !knowledgeScenarioCanClassify(knowledgeDir, scenarioScope.id, scenarioKey, scenarioScopeKind)
      || coarseScenarioKey && !knowledgeScenarioCanClassify(knowledgeDir, scenarioScope.id, coarseScenarioKey, scenarioScopeKind)) {
      throw new Error("Knowledge scenario is conflicted or retired and cannot receive classifications");
    }
    const identity = { kind, content_digest: contentDigest, scope, scope_envelope: envelope, source_id: sourceId, evidence_ids: evidenceIds, tags, valid_until: validUntil, ...(title ? { title } : {}) };
    if (existing) {
      if (sourceLineage.some(item => item.origin === "historical_replay") && existing.status === "reviewed") {
        throw new Error("Historical Knowledge replay cannot attach to an enabled reviewed Claim");
      }
      // v0.12.33 claims did not persist source_id in their identity.  Keep a
      // one-way compatibility match so a previously completed import remains
      // idempotent; it does not make the legacy record eligible for a newly
      // revoked external Source, because it still resolves as the built-in
      // source until a reviewed migration explicitly re-attributes it.
      const legacyIdentity = { kind, content_digest: contentDigest, scope, source_id: sourceId, evidence_ids: evidenceIds, tags, valid_until: validUntil, ...(title ? { title } : {}) };
      const olderIdentity = { kind, content_digest: contentDigest, scope, evidence_ids: evidenceIds, tags, valid_until: validUntil, ...(title ? { title } : {}) };
      const classifiedIdentity = { ...identity, ...(scenarioKey ? { scenario_key: scenarioKey } : {}), ...(coarseScenarioKey ? { coarse_scenario_key: coarseScenarioKey } : {}) };
      // Source-ingested Claims use a stronger Source Revision/Document/Fragment identity digest.
      // Allow only an exact match of the currently persisted claim fields so a classifier can add
      // scenario metadata without replacing that provenance identity or the review decision.
      const currentClaimIdentity = { kind: existing.kind, content_digest: existing.content_digest, scope: existing.scope,
        scope_envelope: existing.scope_envelope, source_id: existing.source_id,
        evidence_ids: Array.isArray(existing.evidence_ids) ? existing.evidence_ids : [],
        tags: Array.isArray(existing.tags) ? existing.tags : [], valid_until: existing.valid_until ?? null,
        ...(typeof existing.title === "string" ? { title: existing.title } : {}) };
      let ingestedBodyMatches = false;
      if (existing.ingest_generated === true && existing.content_ref) {
        try {
          ingestedBodyMatches = this.store.contentStore.readCompatSync(existing.content_ref as never, typeof existing.scope === "string" ? existing.scope : undefined).body === content
            && existing.content_digest === rawContentDigest(content);
        } catch { /* A missing or invalid protected body cannot authorize a classification write. */ }
      }
      const ingestedIdentity = { ...identity, content_digest: existing.content_digest };
      const exactIngestedClaim = ingestedBodyMatches && existing.ingest_generated === true
        && valueDigest(ingestedIdentity) === valueDigest(currentClaimIdentity);
      const existingEvidenceIds = Array.isArray(existing.evidence_ids) ? existing.evidence_ids.map(String) : [];
      const evidenceIdsExtendExisting = existingEvidenceIds.every(id => evidenceIds.includes(id));
      const sameReplayCandidateIdentity = sourceLineage.length > 0 && existing.ingest_generated !== true && existing.status === "candidate"
        && normalizeKnowledgeSourceLineage(existing.source_lineage).length > 0 && evidenceIdsExtendExisting
        && valueDigest({ ...identity, evidence_ids: [] }) === valueDigest({ ...currentClaimIdentity, evidence_ids: [] });
      if (existing.identity_digest !== valueDigest(identity) && existing.identity_digest !== valueDigest(classifiedIdentity)
        && existing.identity_digest !== valueDigest(legacyIdentity) && existing.identity_digest !== valueDigest(olderIdentity) && !exactIngestedClaim && !sameReplayCandidateIdentity) {
        throw new Error("Knowledge claim idempotency conflict");
      }
      let saved = existing;
      if (sourceLineage.length) {
        const mergedLineage = mergeKnowledgeSourceLineage(existing.source_lineage, sourceLineage);
        if (mergedLineage.changed || sameReplayCandidateIdentity && valueDigest(existingEvidenceIds) !== valueDigest(evidenceIds)) {
          saved = this.store.save("knowledge_claim", String(existing.id), { ...recordPayload(existing),
            ...(sameReplayCandidateIdentity && valueDigest(existingEvidenceIds) !== valueDigest(evidenceIds) ? { evidence_ids: evidenceIds, identity_digest: valueDigest(identity) } : {}),
            ...(mergedLineage.changed ? { source_lineage: mergedLineage.source_lineage } : {}) });
        }
      }
      let previousScenarioCatalog: JsonObject | null = null;
      if (scenarioKey && (existing.scenario_key !== scenarioKey || (existing.coarse_scenario_key ?? null) !== (coarseScenarioKey ?? null))) {
        if (typeof existing.scenario_key === "string") previousScenarioCatalog = updateKnowledgeScenarioClaim(knowledgeDir, existing, "inactive");
        saved = this.store.save("knowledge_claim", String(existing.id), { ...recordPayload(existing), scenario_key: scenarioKey,
          ...(coarseScenarioKey ? { coarse_scenario_key: coarseScenarioKey } : { coarse_scenario_key: null }) });
      }
      const scenarioCatalog = updateKnowledgeScenarioClaim(knowledgeDir, { ...saved,
        ...(scenarioDefinition ? { scenario_definition: scenarioDefinition } : {}), ...(coarseScenarioDefinition ? { coarse_scenario_definition: coarseScenarioDefinition } : {}) });
      return { claim: saved, idempotent: saved === existing, ...(scenarioCatalog ? { scenario_catalog: scenarioCatalog } : {}),
        ...(previousScenarioCatalog ? { previous_scenario_catalog: previousScenarioCatalog } : {}) };
    }
    const contentRef = this.store.contentStore.writeSync({ kind: "knowledge", record_id: claimId, version: 1, scope, status: "candidate", sensitivity: "internal", source_id: sourceId, title, body: content,
      ...(typeof args.project_root === "string" ? { project_root: args.project_root } : {}) });
    const claim = this.store.create("knowledge_claim", claimId, { ...identity, ...(scenarioKey ? { scenario_key: scenarioKey } : {}),
      ...(coarseScenarioKey ? { coarse_scenario_key: coarseScenarioKey } : {}), content_ref: contentRef, identity_digest: valueDigest(identity),
      // Concept tag is non-identity metadata: it never changes the claim's digest,
      // so the shared taxonomy can be extended without invalidating old records.
      concept_kind: concept.kind, status: "candidate", review: null, source_lineage: sourceLineage,
      ...(proposedBy === null ? {} : { proposed_by: proposedBy }) });
    const scenarioCatalog = updateKnowledgeScenarioClaim(knowledgeDir, { ...claim,
      ...(scenarioDefinition ? { scenario_definition: scenarioDefinition } : {}), ...(coarseScenarioDefinition ? { coarse_scenario_definition: coarseScenarioDefinition } : {}) });
    return { claim, idempotent: false, ...(scenarioCatalog ? { scenario_catalog: scenarioCatalog } : {}) };
  }
  historicalReplayCleanupPreview(args: JsonObject): JsonObject {
    const replayRunId = text(args.replay_run_id, "replay_run_id");
    const items: JsonObject[] = this.store.list("knowledge_claim", 100_000, claim => Array.isArray(claim.source_lineage)
      && (claim.source_lineage as JsonObject[]).some(item => item?.origin === "historical_replay" && item.replay_run_id === replayRunId), false)
      .map(claim => {
        const lineage = normalizeKnowledgeSourceLineage(claim.source_lineage);
        const retained = lineage.filter(item => !(item.origin === "historical_replay" && item.replay_run_id === replayRunId));
        return { kind: "knowledge_claim", id: String(claim.id), version: Number(claim.version), lineage_digest: knowledgeSourceLineageDigest(lineage),
          action: retained.length ? "remove_replay_lineage" : "revoke" };
      }).concat(this.store.list("evidence", 10_000, evidence => evidence.source_type === "historical_replay_projection", false).flatMap(evidence => {
        const metadata = validateHistoricalReplayProjection(evidence);
        return metadata.replay_run_id === replayRunId && metadata.projection_status === "active"
          ? [{ kind: "evidence_projection", id: String(evidence.id), version: Number(evidence.version),
              lineage_digest: historicalReplayProjectionDigest(evidence), action: "revoke" }]
          : [];
      })).sort((left, right) => left.kind.localeCompare(right.kind) || left.id.localeCompare(right.id));
    const owner = "knowledge";
    return { owner, replay_run_id: replayRunId, manifest_digest: stableDigest({ owner, replay_run_id: replayRunId, items }), items };
  }
  historicalReplayCleanupApply(args: JsonObject): JsonObject {
    const replayRunId = text(args.replay_run_id, "replay_run_id");
    const preview = this.historicalReplayCleanupPreview({ replay_run_id: replayRunId });
    const expectedDigest = text(args.expected_manifest_digest, "expected_manifest_digest");
    const receiptId = `knowledge_replay_cleanup_${stableDigest({ replay_run_id: replayRunId, manifest_digest: expectedDigest }).slice(-32)}`;
    if ((preview.items as JsonObject[]).length === 0) {
      const receipt = this.store.find("knowledge_replay_cleanup_receipt", receiptId);
      if (receipt) return { status: "cleaned", idempotent: true, receipt };
    }
    if (preview.manifest_digest !== expectedDigest) throw new Error("Knowledge replay cleanup manifest changed; preview again");
    const items = preview.items as JsonObject[];
    const currentRecords = items.map(item => {
      if (item.kind !== "knowledge_claim" && item.kind !== "evidence_projection") throw new Error("Knowledge replay cleanup object kind is unsupported");
      const storeKind = item.kind === "evidence_projection" ? "evidence" : "knowledge_claim";
      const claim = this.store.get(storeKind, String(item.id));
      if (item.kind === "evidence_projection") {
        if (claim.version !== item.version || historicalReplayProjectionDigest(claim) !== item.lineage_digest) {
          throw new Error("Knowledge replay Evidence projection changed after cleanup preview");
        }
        const metadata = validateHistoricalReplayProjection(claim);
        return { kind: item.kind, claim, next: { ...recordPayload(claim), confidence: "rejected",
          metadata: { ...metadata, projection_status: "revoked" } }, status: "revoked" };
      }
      const lineage = normalizeKnowledgeSourceLineage(claim.source_lineage);
      if (claim.version !== item.version || knowledgeSourceLineageDigest(lineage) !== item.lineage_digest) {
        throw new Error("Knowledge replay claim changed after cleanup preview");
      }
      const retained = lineage.filter(entry => !(entry.origin === "historical_replay" && entry.replay_run_id === replayRunId));
      const allEvidenceIds = new Set(lineage.flatMap(entry => (entry.evidence_refs as JsonObject[]).map(ref => String(ref.id))));
      if (!Array.isArray(claim.evidence_ids)) throw new Error("Knowledge Evidence lineage is incomplete; cleanup requires reconciliation");
      const evidenceIds = claim.evidence_ids.map(String);
      if (evidenceIds.some(id => !allEvidenceIds.has(id))) throw new Error("Knowledge Evidence lineage is incomplete; cleanup requires reconciliation");
      const retainedEvidence = new Set(retained.flatMap(entry => (entry.evidence_refs as JsonObject[]).map(ref => String(ref.id))));
      const nextEvidenceIds = evidenceIds.filter(id => retainedEvidence.has(id));
      const identity = { kind: claim.kind, content_digest: claim.content_digest, scope: claim.scope, scope_envelope: claim.scope_envelope,
        source_id: claim.source_id, evidence_ids: nextEvidenceIds, tags: claim.tags, valid_until: claim.valid_until ?? null,
        ...(typeof claim.title === "string" ? { title: claim.title } : {}) };
      const next: JsonObject = { ...recordPayload(claim), source_lineage: retained, evidence_ids: nextEvidenceIds, identity_digest: valueDigest(identity) };
      if (!retained.length) {
        next.status = "stale";
        next.revalidation_required = true;
        if (!claim.content_ref || typeof claim.content_ref !== "object") throw new Error("Knowledge replay Claim content cannot be safely redacted");
        const ref = claim.content_ref as JsonObject;
        const redactedRef = this.store.contentStore.rewriteSync({ kind: "knowledge", record_id: String(claim.id), version: Number(ref.version),
          scope: String(claim.scope), status: "stale", sensitivity: "internal", source_id: String(claim.source_id), ...(typeof claim.title === "string" ? { title: claim.title } : {}),
          body: "This historical replay Knowledge content was revoked.", current_path: String(ref.path) });
        next.content_ref = redactedRef;
        delete next.content;
      }
      return { kind: "knowledge_claim", claim, next, retained, status: next.status };
    });
    const { cleaned, receipt } = this.store.transaction(() => {
      const cleaned = currentRecords.map(({ kind, claim, next }) => ({ kind, record: this.store.updateIfVersion(kind === "evidence_projection" ? "evidence" : "knowledge_claim",
        String(claim.id), Number(claim.version), next) }));
      const receipt = this.store.create("knowledge_replay_cleanup_receipt", receiptId, { scope: "global:global", replay_run_id: replayRunId,
        manifest_digest: expectedDigest, owner: "knowledge", cleaned_object_count: cleaned.length, content_free: true, status: "cleaned" });
      return { cleaned, receipt };
    });
    for (const entry of cleaned) {
      const claim = entry.record;
      if (entry.kind === "knowledge_claim" && claim.status === "stale") updateKnowledgeScenarioClaim(knowledgeDirectoryForScope(this.store, String(claim.scope), {
        ...((claim.content_ref as JsonObject | undefined)?.path ? { reference_path: String((claim.content_ref as JsonObject).path) } : {}),
      }), claim, "inactive");
    }
    return { status: "cleaned", idempotent: false, receipt,
      cleaned: cleaned.map(entry => ({ kind: entry.kind, id: entry.record.id, version: entry.record.version })) };
  }
  knowledgeClaimGet(args: JsonObject): JsonObject {
    const id = text(args.claim_id, "claim_id");
    const current = this.store.get("knowledge_claim", id);
    if (!claimReadable(this.store, current, args)) throw new Error("Knowledge claim scope or audience denied");
    const claim = args.version === undefined ? current : this.store.get("knowledge_claim", id, finiteInteger(args.version, "version", 1));
    if (!claimReadable(this.store, claim, args) || claim.scope !== current.scope) throw new Error("Knowledge claim historical scope or audience denied");
    return { claim };
  }
  knowledgeClaimList(args: JsonObject): JsonObject {
    const query = String(args.query ?? "").toLowerCase();
    const scope = args.scope_kind === "project" && typeof args.scope_id === "string" && args.scope_id.trim()
      ? `project:${args.scope_id}` : undefined;
    const hydrated = new Map<string, JsonObject>();
    const selected = this.store.list("knowledge_claim", finiteInteger(args.limit, "limit", 20, 1, 1_000), claim => {
      if (!claimReadable(this.store, claim, args)) return false;
      const material = this.store.get("knowledge_claim", String(claim.id), Number(claim.version));
      if (query && !JSON.stringify(material).toLowerCase().includes(query)) return false;
      hydrated.set(String(claim.id), material); return true;
    }, false, undefined, scope);
    return { claims: selected.map(claim => hydrated.get(String(claim.id))!) };
  }
  knowledgeClaimReview(args: JsonObject): JsonObject {
    const claim = this.store.get("knowledge_claim", text(args.claim_id, "claim_id")); const status = text(args.status, "status");
    if (status === "reviewed") throw new Error("Formal Knowledge promotion requires managed Host review and independent effectiveness evaluation");
    if (!KNOWLEDGE_REVIEW_EXIT_STATUSES.has(status)) throw new Error("Knowledge claim review status is unsupported");
    const reviewer = text(args.reviewer, "reviewer"); const reason = assertNoSecret(document(args.reason, "reason"), "reason");
    const expectedVersion = args.expected_version === undefined ? Number(claim.version) : finiteInteger(args.expected_version, "expected_version", 1);
    const saved = this.store.updateIfVersion("knowledge_claim", String(claim.id), expectedVersion, { ...recordPayload(claim), status,
      review: { reviewer, reason_digest: valueDigest(reason), reviewed_at: new Date().toISOString() } });
    const scenarioCatalog = updateKnowledgeScenarioClaim(knowledgeDirectoryForScope(this.store, String(claim.scope ?? "global"), {
      ...((claim.content_ref as JsonObject | undefined)?.path ? { reference_path: String((claim.content_ref as JsonObject).path) } : {}),
    }), saved);
    return { claim: saved, ...(scenarioCatalog ? { scenario_catalog: scenarioCatalog } : {}) };
  }
  synchronize(args: JsonObject = {}): JsonObject {
    return this.runSynchronize(args);
  }

  /**
   * Reopen an exited claim (expired/stale/disputed) as a fresh `candidate`.
   *
   * Revival is NOT an in-place flip back to `reviewed`: the old lifecycle exit
   * is preserved in `reopened_from`, and the claim must re-earn `reviewed`
   * through the normal managed auto-review + independent effectiveness gate.
   * This keeps an audit trail of what was retired, when, and why it came back.
   */
  knowledgeClaimReopen(args: JsonObject): JsonObject {
    const claim = this.store.get("knowledge_claim", text(args.claim_id, "claim_id"));
    const status = String(claim.status);
    if (!["expired", "stale", "disputed", "superseded"].includes(status)) {
      throw new Error(`Only exited Knowledge claims can be reopened; found ${status}`);
    }
    const reviewer = text(args.reviewer, "reviewer");
    const reason = assertNoSecret(document(args.reason, "reason"), "reason");
    const expectedVersion = args.expected_version === undefined ? Number(claim.version) : finiteInteger(args.expected_version, "expected_version", 1);
    const saved = this.store.updateIfVersion("knowledge_claim", String(claim.id), expectedVersion, { ...recordPayload(claim),
      status: "candidate", revalidation_required: true,
      reopened_from: { status, synchronization_at: claim.synchronization_at ?? null, review: claim.review ?? null },
      reopen: { reviewer, reason_digest: valueDigest(reason), reopened_at: new Date().toISOString() } });
    const scenarioCatalog = updateKnowledgeScenarioClaim(knowledgeDirectoryForScope(this.store, String(saved.scope ?? "global"), {
      ...((saved.content_ref as JsonObject | undefined)?.path ? { reference_path: String((saved.content_ref as JsonObject).path) } : {}),
    }), saved, "candidate");
    return { claim: saved, ...(scenarioCatalog ? { scenario_catalog: scenarioCatalog } : {}) };
  }

  private runSynchronize(args: JsonObject = {}): JsonObject {
    const now = new Date(args.now === undefined ? Date.now() : text(args.now, "now"));
    if (!Number.isFinite(now.valueOf())) throw new Error("now must be an ISO timestamp");
    const affected: JsonObject[] = [];
    const dependencies = { source_ids: optionalTextArray(args.source_ids, "source_ids"), document_ids: optionalTextArray(args.document_ids, "document_ids") };
    const contradictions = new Set(this.store.list("knowledge_relation", 100_000, relation => relation.relation === "contradicts" && relation.valid_to === null && ["bounded", "confirmed"].includes(String(relation.confidence)), false).flatMap(relation => [relation.source, relation.target] as JsonObject[]).filter(ref => ref.kind === "knowledge_claim").map(ref => String(ref.id)));
    for (const claim of this.store.list("knowledge_claim", 100_000, item => item.status === "reviewed", false, dependencies)) {
      const source = this.store.find("knowledge_source", String(claim.source_id));
      const document = claim.document_id ? this.store.find("knowledge_document", String(claim.document_id)) : null;
      const status = claim.valid_until && Date.parse(String(claim.valid_until)) < now.valueOf() ? "expired"
        : !source || source.status !== "active" || source.trust === "untrusted" || (claim.review as JsonObject | null)?.source_digest !== undefined && (claim.review as JsonObject).source_digest !== source.content_digest
          || claim.document_id && (!document || document.status !== "current" || document.content_digest !== claim.document_digest) ? "stale"
        : contradictions.has(String(claim.id)) ? "disputed" : null;
      if (status) {
        const saved = this.store.save("knowledge_claim", String(claim.id), { ...recordPayload(claim), status, revalidation_required: true, synchronization_at: now.toISOString() });
        updateKnowledgeScenarioClaim(knowledgeDirectoryForScope(this.store, String(saved.scope ?? "global"), {
          ...((saved.content_ref as JsonObject | undefined)?.path ? { reference_path: String((saved.content_ref as JsonObject).path) } : {}),
        }), saved, "inactive");
        affected.push(saved);
      }
    }
    return { affected, count: affected.length, now: now.toISOString() };
  }

}
