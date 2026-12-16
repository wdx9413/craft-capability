/**
 * Local weak-trust completion for Knowledge.
 *
 * The strong promotion path requires a controlled paired host-task effect
 * assessment. That proof cannot be produced by a single local checkout, so it
 * used to leave every Hook-captured Claim as a permanent candidate. This module
 * defines an explicitly weaker, local-only path:
 *
 * - a deterministic *retrieval self-check* proves that the exact Claim revision
 *   is reachable inside its own scope; it proves nothing about task benefit;
 * - the resulting receipt is marked `attestation_mode: "local_self_attested"`
 *   and `independent: false`, so it can never be confused with a paired
 *   task-effect assessment;
 * - the whole path is disabled when `CRAFT_TRUSTED_EVALUATORS` names a real
 *   trust root, so a configured trust root always wins.
 *
 * Nothing here writes a signature, a human confirmation, or an independent
 * evaluation label.
 */
import type { CraftStore, JsonObject } from 'craft-common-store-local/store';
import { stableDigest } from 'craft-common-base/digest';

export const KNOWLEDGE_LOCAL_ATTESTATION_POLICY = "craft.knowledge-local-attestation.v1";
export const KNOWLEDGE_LOCAL_ATTESTATION_MODE = "local_self_attested";
export const KNOWLEDGE_LOCAL_RUN_PREFIX = "knowledge_local_run_";
export const KNOWLEDGE_LOCAL_EVALUATOR = "craft-local-retrieval-self-check";

export function knowledgeLocalSelfAttestedEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.CRAFT_LOCAL_SELF_ATTESTED === "1" && !env.CRAFT_TRUSTED_EVALUATORS;
}

function claimRef(claim: JsonObject): JsonObject {
  return { claim_id: String(claim.id), claim_version: Number(claim.version),
    identity_digest: claim.identity_digest ?? null, content_digest: claim.content_digest ?? null };
}

export function knowledgeLocalAttestationId(claim: JsonObject): string {
  return `knowledge_local_attestation_${stableDigest({ claim_id: claim.id, claim_version: claim.version,
    content_digest: claim.content_digest ?? null }).slice(-40)}`;
}

export function knowledgeLocalRunId(claim: JsonObject): string {
  return `${KNOWLEDGE_LOCAL_RUN_PREFIX}${stableDigest({ claim_id: claim.id, claim_version: claim.version,
    content_digest: claim.content_digest ?? null }).slice(-40)}`;
}

/** Everything authority-bearing about the attestation, in one digest. */
export function knowledgeLocalAttestationIdentity(record: JsonObject): JsonObject {
  return {
    policy: record.policy, claim_id: record.claim_id, claim_version: record.claim_version,
    claim_identity_digest: record.claim_identity_digest, claim_content_digest: record.claim_content_digest,
    scope: record.scope, source_id: record.source_id, source_version: record.source_version,
    source_digest: record.source_digest, evidence_refs: record.evidence_refs, retrieval: record.retrieval,
    run_id: record.run_id, run_version: record.run_version, run_digest: record.run_digest,
    attestation_mode: record.attestation_mode, independent: record.independent,
    evaluator: record.evaluator, status: record.status,
  };
}

export function knowledgeLocalAttestationDigest(record: JsonObject): string {
  return stableDigest(knowledgeLocalAttestationIdentity(record));
}

/** Verify one persisted attestation against the exact current Claim revision. */
export function knowledgeLocalAttestationVerified(store: CraftStore, claim: JsonObject,
  env: NodeJS.ProcessEnv = process.env): JsonObject | null {
  if (!knowledgeLocalSelfAttestedEnabled(env)) return null;
  try {
    const record = store.find("knowledge_local_attestation", knowledgeLocalAttestationId(claim), undefined, false);
    if (!record) return null;
    if (record.policy !== KNOWLEDGE_LOCAL_ATTESTATION_POLICY || record.status !== "eligible"
      || record.attestation_mode !== KNOWLEDGE_LOCAL_ATTESTATION_MODE || record.independent !== false
      || record.evaluator !== KNOWLEDGE_LOCAL_EVALUATOR) return null;
    if (record.claim_id !== claim.id || Number(record.claim_version) !== Number(claim.version)
      || record.claim_identity_digest !== (claim.identity_digest ?? null)
      || record.claim_content_digest !== (claim.content_digest ?? null)
      || record.scope !== claim.scope) return null;
    const source = typeof claim.source_id === "string"
      ? store.find("knowledge_source", claim.source_id, undefined, false) : null;
    if (!source || source.status !== "active" || source.trust === "untrusted"
      || record.source_id !== source.id || Number(record.source_version) !== Number(source.version)
      || record.source_digest !== source.content_digest) return null;
    if (!Array.isArray(record.evidence_refs) || !record.evidence_refs.length) return null;
    for (const value of record.evidence_refs) {
      if (!value || typeof value !== "object" || Array.isArray(value)) return null;
      const ref = value as JsonObject;
      if (typeof ref.id !== "string") return null;
      const evidence = store.find("evidence", ref.id, undefined, false);
      if (!evidence || Number(evidence.version) !== Number(ref.version)) return null;
    }
    const retrieval = record.retrieval;
    if (!retrieval || typeof retrieval !== "object" || Array.isArray(retrieval)) return null;
    const retrievalValue = retrieval as JsonObject;
    if (retrievalValue.included !== true || typeof retrievalValue.query_digest !== "string"
      || !/^sha256:[a-f0-9]{64}$/u.test(String(retrievalValue.query_digest))) return null;
    const run = typeof record.run_id === "string"
      ? store.find("knowledge_evaluation_run", record.run_id, undefined, false) : null;
    if (!run || Number(run.version) !== Number(record.run_version) || stableDigest(run) !== record.run_digest) return null;
    if (record.identity_digest !== knowledgeLocalAttestationDigest(record)) return null;
    return record;
  } catch { return null; }
}

/**
 * The exact Claim revision a local run evaluated.
 *
 * Promotion advances the Claim version, so a verified run must be checked
 * against the revision named by the run itself, not only against "current".
 */
export function knowledgeLocalRunClaimRevision(store: CraftStore, run: JsonObject): JsonObject | null {
  try {
    const refs = Array.isArray(run.candidate_claim_refs) ? run.candidate_claim_refs as JsonObject[] : [];
    if (refs.length !== 1 || typeof refs[0]!.claim_id !== "string") return null;
    const revision = store.get("knowledge_claim", String(refs[0]!.claim_id), Number(refs[0]!.claim_version));
    return stableDigest(claimRef(revision)) === stableDigest(refs[0]) ? revision : null;
  } catch { return null; }
}

/** Verify that a persisted local run is bound to the Claim revision it names. */
export function knowledgeLocalRunVerified(store: CraftStore, run: JsonObject,
  env: NodeJS.ProcessEnv = process.env): boolean {
  if (!knowledgeLocalSelfAttestedEnabled(env)) return false;
  if (run.attestation_mode !== KNOWLEDGE_LOCAL_ATTESTATION_MODE || run.independent !== false
    || run.mode !== "candidate_shadow" || run.status !== "eligible") return false;
  const revision = knowledgeLocalRunClaimRevision(store, run);
  if (!revision) return false;
  const attestation = knowledgeLocalAttestationVerified(store, revision, env);
  if (!attestation) return false;
  if (run.local_attestation_id !== attestation.id || attestation.run_id !== run.id) return false;
  const metrics = run.metrics as JsonObject | undefined;
  if (!metrics || metrics.effect_scope !== "retrieval_only" || metrics.local_retrieval_eligible !== true) return false;
  return true;
}

/** The local run that may stand in for a paired effect assessment, if any. */
export function knowledgeLocalEffectivenessRun(store: CraftStore, claim: JsonObject,
  env: NodeJS.ProcessEnv = process.env): JsonObject | null {
  if (!knowledgeLocalSelfAttestedEnabled(env)) return null;
  const attestation = knowledgeLocalAttestationVerified(store, claim, env);
  if (!attestation) return null;
  try {
    const run = store.find("knowledge_evaluation_run", String(attestation.run_id), undefined, false);
    return run && knowledgeLocalRunVerified(store, run, env) ? run : null;
  } catch { return null; }
}

/** Verify a local run from the run alone (used by the shared effect gate). */
export function knowledgeLocalRunEvidenceVerified(store: CraftStore, run: JsonObject,
  env: NodeJS.ProcessEnv = process.env): boolean {
  if (!knowledgeLocalSelfAttestedEnabled(env) || !run || run.attestation_mode !== KNOWLEDGE_LOCAL_ATTESTATION_MODE) return false;
  return knowledgeLocalRunVerified(store, run, env);
}
