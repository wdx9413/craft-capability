import { payload, stableDigest } from "craft-common-base/digest";
import { scopeAccess, scopeAllows, scopeEnvelope } from "craft-common-base/scope-policy";
import type { CraftStore, JsonObject } from "craft-common-store-local/store";

const GLOBAL_SCOPE = "global:global";
const GLOBAL_REF = { kind: "global", id: "global" };
export const insightContentUnsafe = /[\0]|(?:api[_-]?key|authorization|cookie|password|secret|token)\s*[:=]\s*[^\s]{8,}|\bbearer\s+\S+|[\w.+-]+@[\w.-]+\.[A-Za-z]{2,}|https?:\/\/|(?:\/[\w.-]+){2,}|(?<!\d)(?:\+?86[ -]?)?1[3-9](?:[ -]?\d){9}(?!\d)|(?:密钥|密码|口令|令牌|凭证)\s*[:=：]\s*\S+/iu;

function field(value: unknown, name: string, limit: number): string {
  if (typeof value !== "string" || !value.trim() || value.length > limit || insightContentUnsafe.test(value)) throw new Error(`${name} is missing, unsafe or oversized`);
  return value.trim();
}

function authorize(args: JsonObject, decision: string): void {
  if (args.decision !== decision || args.scope !== GLOBAL_SCOPE) throw new Error("Explicit global insight decision and scope are required");
}

function fields(args: JsonObject): JsonObject {
  return { title: field(args.title, "title", 120), applies_when: field(args.applies_when, "applies_when", 1000),
    insight: field(args.insight, "insight", 1000), uncertainty: field(args.uncertainty, "uncertainty", 1000) };
}

/** Explicitly declared global guidance stays a non-executable candidate. */
export function captureGlobalInsight(store: CraftStore, args: JsonObject): JsonObject {
  authorize(args, "capture_global_insight");
  const envelope = scopeEnvelope(args.scope_envelope, GLOBAL_REF);
  if (!scopeAllows(envelope, scopeAccess(args))) throw new Error("Global insight scope or audience denied");
  const source = { kind: "caller_declared", description: field(args.source_description, "source_description", 500) };
  const identity = { experience_insight_candidate: true, scope: GLOBAL_SCOPE, scope_envelope: envelope, source_ref: source,
    ...fields(args), evidence_ids: [], domain: null, lifecycle: "candidate", routeable: false, publication_allowed: false, execution_visible: false };
  const digest = stableDigest(identity), id = `experience_global_insight_${digest.slice(-24)}`;
  return store.transaction(() => {
    const prior = store.find("experience_procedure", id);
    if (prior) {
      if (prior.identity_digest !== digest || prior.lifecycle !== "candidate" || prior.version !== 1) throw new Error("Global insight identity conflicts with an existing record");
      return { candidate: prior, idempotent: true, advisory_only: true };
    }
    const candidate = store.create("experience_procedure", id, { ...identity, identity_digest: digest });
    return { candidate, idempotent: false, advisory_only: true };
  });
}

/** Propose global guidance without treating project evidence as cross-project verification. */
export function proposeGlobalInsight(store: CraftStore, args: JsonObject, authorizeProject: (scope: string, args: JsonObject) => boolean): JsonObject {
  authorize(args, "propose_global_insight");
  const sourceId = field(args.source_procedure_id, "source_procedure_id", 200);
  return store.transaction(() => {
    const source = store.get("experience_procedure", sourceId);
    if (typeof source.scope !== "string" || !/^project:[a-f0-9]{64}$/u.test(source.scope)
      || source.experience_insight_candidate !== true || source.lifecycle !== "candidate" || source.routeable !== false
      || !Number.isSafeInteger(args.source_version) || source.version !== args.source_version
      || !authorizeProject(source.scope, args)) throw new Error("A current project insight and authorized project binding are required");
    const projectRef = { kind: "project", id: source.scope };
    const sourceEnvelope = scopeEnvelope(source.scope_envelope, projectRef);
    if (!scopeAllows(sourceEnvelope, scopeAccess(args))) throw new Error("Project insight scope or audience denied");
    const envelope = scopeEnvelope(args.scope_envelope, GLOBAL_REF);
    if (!scopeAllows(envelope, scopeAccess(args))) throw new Error("Global insight scope or audience denied");
    if (sourceEnvelope.tenant_id !== null && envelope.tenant_id !== sourceEnvelope.tenant_id) throw new Error("Global insight cannot widen source tenant");
    if (sourceEnvelope.audience.principal_ids.length > 0 && (envelope.audience.mode === "public"
      || envelope.audience.principal_ids.length === 0 || envelope.audience.principal_ids.some(id => !sourceEnvelope.audience.principal_ids.includes(id))))
      throw new Error("Global insight cannot widen source audience");
    const sourceRef = { kind: "project_insight_candidate", project_scope_id: source.scope, procedure_id: sourceId,
      version: source.version, digest: stableDigest(source), generalization_basis: field(args.generalization_basis, "generalization_basis", 500) };
    const identity = { experience_insight_candidate: true, scope: GLOBAL_SCOPE, scope_envelope: envelope, source_ref: sourceRef,
      ...fields(args), evidence_ids: [], domain: null, lifecycle: "candidate", routeable: false, publication_allowed: false, execution_visible: false,
      provenance: "caller_declared" };
    const digest = stableDigest(identity), id = `experience_global_insight_${digest.slice(-24)}`;
    const prior = store.find("experience_procedure", id);
    if (prior) {
      if (prior.identity_digest !== digest || prior.lifecycle !== "candidate" || prior.version !== 1) throw new Error("Global insight identity conflicts with an existing record");
      return { candidate: prior, idempotent: true, advisory_only: true };
    }
    return { candidate: store.create("experience_procedure", id, { ...identity, identity_digest: digest }), idempotent: false, advisory_only: true };
  });
}

/** Explicit user correction preserves lineage and applies optimistic concurrency. */
export function correctGlobalInsight(store: CraftStore, args: JsonObject): JsonObject {
  authorize(args, "correct_global_insight");
  const id = field(args.procedure_id, "procedure_id", 200);
  return store.transaction(() => {
    const current = store.get("experience_procedure", id);
    if (current.scope !== GLOBAL_SCOPE || current.experience_insight_candidate !== true || current.lifecycle !== "candidate" || current.routeable !== false)
      throw new Error("Only an active global insight candidate can be corrected");
    if (!scopeAllows(scopeEnvelope(current.scope_envelope, GLOBAL_REF), scopeAccess(args))) throw new Error("Global insight scope or audience denied");
    if (!Number.isSafeInteger(args.expected_version) || args.expected_version !== current.version) throw new Error("Global insight candidate version is stale");
    const correction = fields(args);
    const candidate = store.updateIfVersion("experience_procedure", id, Number(current.version), { ...payload(current), ...correction,
      correction_source: "caller_declared", routeable: false, publication_allowed: false, execution_visible: false });
    return { candidate, corrected: true, advisory_only: true };
  });
}
