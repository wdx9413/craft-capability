import { captureGlobalInsight, correctGlobalInsight, insightContentUnsafe, proposeGlobalInsight } from "./global-insight.ts";
import { reportInsightConflict, resolveInsightConflict } from "./insight-conflict.ts";
import { validateGraphControl } from "./procedure-graph.ts";
/**
 * The routeable Procedure store for Experience.
 *
 * Observations and diagnostic patterns remain evidence-only.  This small state
 * machine is the only path that turns a bounded evolution proposal into a
 * routeable Procedure. Workflow and Graph keep a structured JSON definition
 * as their authority; Markdown is only their human-review view. Prompt
 * Procedures remain Markdown-native. All three stay separate from Skill
 * installation and active Capability Workflows.
 */
import { lstatSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import type { CraftStore, JsonObject } from 'craft-common-store-local/store';
import { stableDigest, payload } from 'craft-common-base/digest';
import { ProcedureDefinitionStore, procedureDefinitionRef, type ProcedureDefinition, type ProcedureKind } from "./procedure-definition.ts";
import { activeProcedure, belongsToRetiredScenario, preserveProcedureRelease, programMemoryProcedureVisible, updateProcedureRelease, selectedProcedure } from "./procedure-release.ts";
import { syncGraphVersionManifest } from "./graph-version-manifest.ts";
import { localSelfAttestedEnabled } from "./local-attestation.ts";
import { ProcedurePlanner, validateProcedureComposition } from "./procedure-composition.ts";
import { scopeAccess, scopeAllows, scopeEnvelope } from 'craft-common-base/scope-policy';
import { validateConcept } from 'craft-common-ontology/validation';
import { projectExperienceDirectory } from "./project-experience-directory.ts";
import { EvaluationContractKernel } from "craft-common-log/evaluation-contract";
import { procedureEvaluationBinding } from "./procedure-evaluation-binding.ts";
import { captureDocumentReference, captureScriptReference } from "./script-reference.ts";
import { captureTraceDistillationCandidate } from "./trace-distillation.ts";
import { withExperienceProjectFence, withExperienceRecordFence } from "./experience-project-fence.ts";

const STAGES = ["shadow", "held_out", "signoff", "canary"] as const;
type Stage = typeof STAGES[number];
const KINDS = new Set(["workflow", "graph", "prompt"]);
const RUNBOOK_FIELDS = ["applies_when", "exclude_when", "pitfall", "cause", "correct_method", "synthetic_example", "done_criteria", "failure_handling"] as const;
const RUNBOOK_SECRET = /(?:api[_-]?key|authorization|cookie|password|secret|token)\s*[:=]\s*[^\s]{8,}/iu;

function text(value: unknown, name: string): string {
  if (typeof value !== "string" || !value.trim()) throw new Error(`${name} must not be empty`);
  return value.trim();
}
function strings(value: unknown, name: string, minimum = 0): string[] {
  if (!Array.isArray(value)) throw new Error(`${name} must be an array`);
  const result = [...new Set(value.map((item) => text(item, name)))].sort();
  if (result.length < minimum) throw new Error(`${name} must contain at least ${minimum} unique values`);
  return result;
}
function yaml(value: unknown): string { return JSON.stringify(value); }
function scopeRef(value: string): { kind: string; id: string } {
  const separator = value.indexOf(":");
  if (separator < 1 || separator === value.length - 1) throw new Error("Experience Procedure scope is malformed");
  return { kind: value.slice(0, separator), id: value.slice(separator + 1) };
}

/**
 * Owns Craft-learned Procedure assets. It intentionally does not own installed
 * Capability Skills or Workflows: those stay in the Capability registry.
 */
export class ProcedureStore {
  readonly store: CraftStore;
  readonly definitions: ProcedureDefinitionStore;
  private programMemorySource: Pick<CraftStore, "get">;
  setProgramMemorySource(source: Pick<CraftStore, "get">): void { this.programMemorySource = source; }
  private contextSource: Pick<CraftStore, "get">;
  setContextSource(source: Pick<CraftStore, "get">): void { this.contextSource = source; }
  private unverifiedAuthorization: (scope: string, source: JsonObject) => boolean = () => false;
  setUnverifiedAuthorization(authorize: (scope: string, source: JsonObject) => boolean): void { this.unverifiedAuthorization = authorize; }
  private insightReviewAuthorization: (scope: string, args: JsonObject) => boolean = () => false;
  setInsightReviewAuthorization(authorize: (scope: string, args: JsonObject) => boolean): void { this.insightReviewAuthorization = authorize; }
  private evaluationSource: Pick<CraftStore, "get">;
  setEvaluationContractSource(source: Pick<CraftStore, "get">): void { this.evaluationSource = source; }
  private evaluationVerifier: { verifyTaskEffectEvaluation(input: JsonObject): JsonObject };
  private traceSource: Pick<CraftStore, "get">;
  constructor(store: CraftStore) {
    this.store = store; this.evaluationSource = store; this.programMemorySource = store; this.contextSource = store; this.traceSource = store; this.definitions = new ProcedureDefinitionStore(store);
    this.evaluationVerifier = new EvaluationContractKernel(store);
  }

  /** Use the Runtime's immutable evaluator trust registry for every promotion check. */
  setEvaluationVerifier(verifier: { verifyTaskEffectEvaluation(input: JsonObject): JsonObject }): void {
    if (!verifier || typeof verifier.verifyTaskEffectEvaluation !== "function") throw new Error("Procedure promotion requires the verified task-effect Evaluation Contract service");
    this.evaluationVerifier = verifier;
  }

  /** Save a sanitized, project-local Runbook candidate from one verified Host observation. */
  runbookCapture(args: JsonObject): JsonObject {
    if (args.decision === "capture_global_insight") return captureGlobalInsight(this.store, args);
    if (args.decision === "propose_global_insight") return proposeGlobalInsight(this.store, args, this.insightReviewAuthorization);
    if (args.decision === "report_insight_conflict") return reportInsightConflict(this.store, args, this.insightReviewAuthorization);
    if (args.decision === "resolve_insight_conflict") return resolveInsightConflict(this.store, args, this.insightReviewAuthorization);
    const observation = typeof args.observation_id === "string" ? this.store.find("workflow_evolution_observation", args.observation_id) : null;
    const source = observation?.source as JsonObject | undefined;
    const scope = source?.scope ?? args.scope;
    return withExperienceProjectFence(this.store, scope, () => {
      if (observation) {
        const current = this.store.get("workflow_evolution_observation", String(observation.id));
        if (current.version !== observation.version || stableDigest(current.source) !== stableDigest(observation.source)) throw new Error("Experience source scope or version changed during write; retry");
      }
      return this.store.transaction(() => this.captureRunbook(args));
    });
  }

  /** Internal Worker entry: the caller must revalidate the exact Host archive and project enrollment. */
  captureInsightFromHost(args: JsonObject): JsonObject {
    return withExperienceProjectFence(this.store, args.scope, () => this.store.transaction(() => {
      const scope = text(args.scope, "scope");
      if (!/^project:[a-f0-9]{64}$/u.test(scope)) throw new Error("Insight requires a canonical project scope");
      const source = args.source_ref as JsonObject | undefined;
      if (!source || source.kind !== "verified_host_archive" || source.project_scope_id !== scope
        || typeof source.task_id !== "string" || !source.task_id || typeof source.session_id !== "string" || !source.session_id
        || typeof source.turn_id !== "string" || !source.turn_id || typeof source.source_digest !== "string"
        || !/^sha256:[a-f0-9]{64}$/u.test(source.source_digest)) throw new Error("Insight Host source is invalid");
      const fields: Record<string, string> = {};
      for (const key of ["title", "applies_when", "insight", "uncertainty"]) {
        const value = text(args[key], key);
        if (value.length > (key === "title" ? 120 : 1000) || RUNBOOK_SECRET.test(value)
          || insightContentUnsafe.test(value)) throw new Error("Insight content is unsafe or oversized");
        fields[key] = value;
      }
      const envelope = scopeEnvelope(args.scope_envelope, scopeRef(scope));
      const sourceDigest = stableDigest({ scope, source });
      const identity = { experience_insight_candidate: true, scope, scope_envelope: envelope, source_ref: source, ...fields,
        evidence_ids: [], domain: null, lifecycle: "candidate", routeable: false, publication_allowed: false, execution_visible: false };
      const prior = this.store.list("experience_procedure", 1, item => item.experience_insight_source_digest === sourceDigest);
      if (prior.length) {
        if (prior[0]!.identity_digest !== stableDigest(identity)) throw new Error("Insight source already has a different candidate");
        return { candidate: prior[0], idempotent: true };
      }
      projectExperienceDirectory(this.store, scope, undefined, true);
      const id = `experience_insight_${sourceDigest.slice(-24)}`;
      const contentRef = this.writeInsightMarkdown(id, 1, scope, source.source_digest, fields);
      const candidate = this.store.create("experience_procedure", id, { ...identity, version: 1, content_ref: contentRef,
        content_digest: contentRef.digest, experience_insight_source_digest: sourceDigest, identity_digest: stableDigest(identity) });
      return { candidate, idempotent: false };
    }));
  }

  private writeInsightMarkdown(id: string, version: number, scope: string, sourceId: string, fields: Record<string, string>) {
    const markdown = `# ${fields.title}\n\n## 适用条件\n\n${fields.applies_when}\n\n## 经验\n\n${fields.insight}\n\n## 不确定性\n\n${fields.uncertainty}`;
    return this.store.contentStore.writeSync({ kind: "experience", record_id: `${id}-${stableDigest(markdown).slice(-16)}`,
      version, scope, status: "candidate", sensitivity: "internal", source_id: sourceId, title: fields.title, body: markdown });
  }

  /** Save a user-requested, content-limited Candidate from exact Host Trace references. */
  traceDistillationCapture(args: JsonObject): JsonObject {
    return captureTraceDistillationCandidate(this.store, args, this.evaluationSource, this.traceSource);
  }

  setTraceSource(source: Pick<CraftStore, "get">): void { this.traceSource = source; }

  private captureRunbook(args: JsonObject): JsonObject {
    if (["capture_global_script", "capture_document", "capture_unverified", "no_new_learning_unverified"].includes(String(args.decision))) return this.captureDeclaredRunbook(args);
    const observationId = text(args.observation_id, "observation_id");
    const observation = this.store.get("workflow_evolution_observation", observationId);
    const source = observation.source as JsonObject | undefined;
    const scope = typeof source?.scope === "string" ? source.scope : "";
    if (!/^project:[A-Za-z0-9_-]{1,96}$/u.test(scope) || observation.outcome !== "passed" || observation.lifecycle !== "accepted"
      || typeof source?.kind !== "string" || !source.kind.startsWith("host:") || typeof source.session_id !== "string" || !source.session_id) {
      throw new Error("Runbook capture requires one accepted, passing project-scoped Host observation");
    }
    projectExperienceDirectory(this.store, scope, undefined, true);
    const evidenceIds = strings(observation.evidence_ids, "observation.evidence_ids", 1);
    for (const id of evidenceIds) {
      const evidence = this.store.get("evidence", id), metadata = evidence.metadata as JsonObject | undefined;
      if (metadata?.provenance !== "host_completion_signal" || metadata?.verification_outcome !== "passed"
        || metadata?.project_scope_id !== scope || metadata?.source_session_id !== source.session_id || metadata?.task_id !== source.id
        || typeof metadata?.turn_id !== "string" || typeof metadata?.context_receipt_id !== "string" || metadata?.content_stored !== false) {
        throw new Error("Runbook capture Evidence is not a matching verified Host completion signal");
      }
    }
    const priorCandidate = this.store.list("experience_procedure", 1, item => item.runbook_candidate === true && item.observation_id === observation.id);
    const priorDecision = this.store.list("experience_runbook_decision", 1, item => item.observation_id === observation.id);
    if (args.decision === "no_new_learning") {
      if (priorCandidate.length) throw new Error("A Runbook candidate already exists for this Observation");
      const reason = text(args.reason, "reason");
      if (!["no_reusable_learning", "insufficient_evidence", "too_sensitive", "other"].includes(reason)) throw new Error("Runbook skip reason is unsupported");
      const identity = { observation_id: observation.id, observation_version: observation.version, scope, decision: "no_new_learning", reason };
      const id = `experience_runbook_decision_${stableDigest(identity).slice(-20)}`;
      const existing = this.store.find("experience_runbook_decision", id);
      if (existing) return { decision: existing, idempotent: true };
      if (priorDecision.length) throw new Error("A different no_new_learning decision already exists for this Observation");
      return { decision: this.store.create("experience_runbook_decision", id, { ...identity, content_stored: false }), idempotent: false };
    }
    if (args.decision !== "capture") throw new Error("Runbook decision must be capture or no_new_learning");
    if (priorDecision.length) throw new Error("A no_new_learning decision already exists for this Observation");
    const fields = {} as Record<(typeof RUNBOOK_FIELDS)[number], string>;
    for (const field of RUNBOOK_FIELDS) {
      const value = text(args[field], field);
      if (value.length > (field === "synthetic_example" ? 3_000 : 1_000) || RUNBOOK_SECRET.test(value) || /[\0]/u.test(value)) throw new Error(`${field} is unsafe or exceeds its size limit`);
      fields[field] = value;
    }
    const title = text(args.title, "title");
    if (title.length > 120 || RUNBOOK_SECRET.test(title)) throw new Error("Runbook title is unsafe or too long");
    const scriptRef = args.script_path === undefined ? undefined : captureScriptReference(this.store, scope, text(args.script_path, "script_path"));
    const signature = observation.scenario_signature as JsonObject | undefined;
    const domain = typeof signature?.domain === "string" ? signature.domain : null;
    const identity = { runbook_candidate: true, provenance: "verified_host_task", observation_id: observation.id, observation_version: observation.version,
      session_id: source.session_id, scope, title, ...fields, ...(scriptRef ? { script_ref: scriptRef } : {}), evidence_ids: evidenceIds, domain, scenario_signature: signature ?? null };
    const id = `experience_procedure_runbook_${stableDigest(identity).slice(-20)}`;
    const existing = this.store.find("experience_procedure", id);
    if (existing) {
      if (existing.identity_digest !== stableDigest(identity)) throw new Error("Runbook capture idempotency conflict");
      return { procedure: existing, idempotent: true };
    }
    if (priorCandidate.length) throw new Error("A different Runbook candidate already exists for this Observation");
    const body = ["# " + title, "", "> 待验证：仅供同项目参考，不是可执行 Procedure。", "",
      "## 适用范围", fields.applies_when, "", "## 不适用", fields.exclude_when, "", "## 踩坑现象", fields.pitfall,
      "", "## 原因", fields.cause, "", "## 正确做法", fields.correct_method, "", "## 合成示例", "```text", fields.synthetic_example, "```",
      "", "## 完成判据", fields.done_criteria, "", "## 失败处置", fields.failure_handling, "", "## 来源", `Observation: ${observation.id}@${observation.version}`,
      `Evidence: ${evidenceIds.join(", ")}`, "", "## 实测时间与规模", "未测量：捕获来源不包含可核验的时间或规模数据。", ""].join("\n");
    const contentRef = this.store.contentStore.writeSync({ kind: "experience", record_id: id, version: 1, scope, status: "candidate", sensitivity: "internal",
      source_id: `host-observation:${String(observation.id)}`, title, body, folder: "prompts", frontmatter: { runbook_candidate: "true", routeable: "false" } });
    const procedure = this.store.create("experience_procedure", id, { ...identity, version: 1, lifecycle: "candidate", completed_gates: [], procedure_kind: "prompt",
      trigger: fields.applies_when, preconditions: [fields.exclude_when], allowed_effects: ["read"], acceptance_ref: fields.done_criteria,
      failure_disposition: fields.failure_handling, evidence_ids: evidenceIds, content_ref: contentRef, content_digest: contentRef.digest,
      identity_digest: stableDigest(identity), concept_kind: "procedure", routeable: false, publication_allowed: false, execution_visible: false });
    return { procedure, idempotent: false, advisory_only: true };
  }

  /** Save caller-declared guidance with an exact source reference. */
  private captureDeclaredRunbook(args: JsonObject): JsonObject {
    if (args.decision === "capture_global_script" && args.scope !== "global:global") throw new Error("Explicit global scope is required");
    const isDocument = args.decision === "capture_document";
    const isUnverified = args.decision === "capture_unverified" || args.decision === "no_new_learning_unverified";
    const scope = isDocument || isUnverified ? text(args.scope, "scope") : "global:global";
    if ((isDocument || isUnverified) && !/^project:[A-Za-z0-9_-]{1,96}$/u.test(scope)) throw new Error("Declared project guidance requires project scope");
    const envelope = scopeEnvelope(args.scope_envelope, scopeRef(scope));
    if (!scopeAllows(envelope, scopeAccess(args))) throw new Error("Global script scope or audience denied");
    let unverifiedSource: JsonObject | undefined;
    let priorUnverified: JsonObject | undefined;
    if (isUnverified) {
      const host = text(args.host, "host"), sessionId = text(args.session_id, "session_id"), turnId = text(args.turn_id, "turn_id");
      const receiptId = text(args.context_receipt_id, "context_receipt_id");
      if (!/^[a-z][a-z0-9_-]{0,31}$/u.test(host) || [sessionId, turnId, receiptId].some(value => value.length > 200 || /[\x00-\x1f\x7f]/u.test(value))) {
        throw new Error("Unverified Runbook source identity is invalid");
      }
      const receipt = this.contextSource.get("context_resolution_receipt", receiptId);
      const receiptScope = receipt.canonical_scope as JsonObject | undefined ?? receipt.scope as JsonObject | undefined;
      const receiptTurn = receipt.host_turn as JsonObject | undefined;
      if (receiptTurn?.host !== host || receiptTurn.session_id !== sessionId || receiptTurn.turn_id !== turnId
        || receipt.status !== undefined && receipt.status !== "active"
        || receipt.expires_at_ms !== undefined && (typeof receipt.expires_at_ms !== "number" || !Number.isFinite(receipt.expires_at_ms) || receipt.expires_at_ms <= Date.now())) {
        throw new Error("Unverified Runbook receipt Host turn is unavailable or mismatched");
      }
      if (receiptScope?.kind !== "project" || typeof receiptScope.id !== "string"
        || (receiptScope.id !== scope && `project:${receiptScope.id}` !== scope) || receipt.execution_context === false) {
        throw new Error("Unverified Runbook receipt project scope does not match");
      }
      unverifiedSource = { kind: "caller_declared_host_turn", host, session_id: sessionId, turn_id: turnId, context_receipt_id: receiptId };
      if (!this.unverifiedAuthorization(scope, { ...unverifiedSource, project_binding: args.project_binding })) throw new Error("Unverified Runbook requires trusted Host project authorization");
      const sourceDigest = stableDigest({ scope, source: unverifiedSource });
      const existing = this.store.list("experience_procedure", 1, item => item.unverified_source_digest === sourceDigest);
      const decision = this.store.list("experience_runbook_decision", 1, item => item.unverified_source_digest === sourceDigest);
      if (args.decision === "no_new_learning_unverified") {
        if (existing.length) throw new Error("An unverified candidate already exists for this turn");
        const reason = text(args.reason, "reason");
        if (!["no_reusable_learning", "insufficient_evidence", "too_sensitive", "other"].includes(reason)) throw new Error("Runbook skip reason is unsupported");
        if (decision.length) {
          if (decision[0]!.reason !== reason) throw new Error("A different no-learning decision already exists for this turn");
          return { decision: decision[0], idempotent: true };
        }
        const id = `experience_runbook_decision_${sourceDigest.slice(-20)}`;
        return { decision: this.store.create("experience_runbook_decision", id, { scope, unverified_source_digest: sourceDigest, source_ref: unverifiedSource,
          decision: "no_new_learning", reason, content_stored: false }), idempotent: false };
      }
      if (decision.length) throw new Error("A no-learning decision already exists for this turn");
      priorUnverified = existing[0];
    }
    const title = text(args.title, "title");
    const fields = {} as Record<(typeof RUNBOOK_FIELDS)[number], string>;
    for (const field of RUNBOOK_FIELDS) {
      const value = text(args[field], field);
      if (value.length > (field === "synthetic_example" ? 3_000 : 1_000) || RUNBOOK_SECRET.test(value) || (args.decision === "capture_global_script" ? insightContentUnsafe.test(value) : /[\0]/u.test(value))) throw new Error(`${field} is unsafe or exceeds its size limit`);
      fields[field] = value;
    }
    if (title.length > 120 || RUNBOOK_SECRET.test(title) || args.decision === "capture_global_script" && insightContentUnsafe.test(title)) throw new Error("Runbook title is unsafe or too long");
    const sourceRef = isDocument ? captureDocumentReference(this.store, scope, text(args.source_path, "source_path"), text(args.source_excerpt, "source_excerpt")) : undefined;
    const scriptRef = isDocument || isUnverified && args.script_path === undefined ? undefined : captureScriptReference(this.store, scope, text(args.script_path, "script_path"));
    const identity = { runbook_candidate: true, provenance: "caller_declared", scope, scope_envelope: envelope, title, ...fields,
      ...(unverifiedSource ? { source_ref: unverifiedSource, unverified_source_digest: stableDigest({ scope, source: unverifiedSource }) }
        : sourceRef ? { source_ref: sourceRef } : {}), ...(scriptRef ? { script_ref: scriptRef } : {}) };
    if (priorUnverified) {
      if (priorUnverified.identity_digest !== stableDigest(identity)) throw new Error("A different unverified candidate already exists for this turn");
      return { procedure: priorUnverified, idempotent: true, advisory_only: true };
    }
    const id = `experience_procedure_script_${stableDigest(identity).slice(-20)}`;
    const existing = this.store.find("experience_procedure", id);
    if (existing) return { procedure: existing, idempotent: true, advisory_only: true };
    const body = ["# " + title, "", "> 待验证：调用方整理的内容，不授予执行权限。", "", "## 适用范围", fields.applies_when, "", "## 不适用", fields.exclude_when, "", "## 问题", fields.pitfall, "", "## 原因", fields.cause, "", "## 方法", fields.correct_method, "", "## 示例", fields.synthetic_example, "", "## 完成判据", fields.done_criteria, "", "## 失败处置", fields.failure_handling].join("\n");
    const contentRef = this.store.contentStore.writeSync({ kind: "experience", record_id: id, version: 1, scope, status: "candidate", sensitivity: "internal",
      source_id: "caller-declared", title, body, folder: "prompts", frontmatter: { runbook_candidate: "true", routeable: "false" } });
    const procedure = this.store.create("experience_procedure", id, { ...identity, version: 1, lifecycle: "candidate", completed_gates: [], procedure_kind: "prompt",
      trigger: fields.applies_when, preconditions: [fields.exclude_when], allowed_effects: ["read"], acceptance_ref: fields.done_criteria,
      failure_disposition: fields.failure_handling, evidence_ids: [], content_ref: contentRef, content_digest: contentRef.digest,
      identity_digest: stableDigest(identity), concept_kind: "procedure", routeable: false, publication_allowed: false, execution_visible: false });
    return { procedure, idempotent: false, advisory_only: true };
  }

  /** Explicit project-bound correction retains the original source and candidate status. */
  insightCorrect(args: JsonObject): JsonObject {
    if (args.decision === "correct_global_insight") return correctGlobalInsight(this.store, args);
    if (args.decision === "correct_global_script") return this.store.transaction(() => {
      if (args.scope !== "global:global") throw new Error("Explicit global scope is required");
      const current = this.store.get("experience_procedure", text(args.procedure_id, "procedure_id"));
      if (current.scope !== "global:global" || current.runbook_candidate !== true || current.lifecycle !== "candidate" || current.routeable !== false) throw new Error("Only a global script candidate can be corrected");
      if (!scopeAllows(scopeEnvelope(current.scope_envelope, { kind: "global", id: "global" }), scopeAccess(args))) throw new Error("Global script scope or audience denied");
      if (!Number.isSafeInteger(args.expected_version) || Number(args.expected_version) !== current.version) throw new Error("Global script candidate version is stale");
      const title = text(args.title, "title");
      if (title.length > 120 || insightContentUnsafe.test(title)) throw new Error("Runbook title is unsafe or too long");
      const fields: Record<string, string> = {};
      for (const key of RUNBOOK_FIELDS) {
        const value = text(args[key], key);
        if (value.length > (key === "synthetic_example" ? 3000 : 1000) || insightContentUnsafe.test(value)) throw new Error(`${key} is unsafe or exceeds its size limit`);
        fields[key] = value;
      }
      const scriptRef = captureScriptReference(this.store, "global:global", text(args.script_path, "script_path"));
      const body = ["# " + title, "", "> 待验证：调用方整理的内容，不授予执行权限。", ...RUNBOOK_FIELDS.flatMap(key => ["", `## ${key}`, fields[key]!])].join("\n");
      const contentId = `${String(current.id)}_correction_${stableDigest({ body, scriptRef }).slice(-24)}`;
      const contentRef = this.store.contentStore.writeSync({ kind: "experience", record_id: contentId, version: Number(current.version) + 1,
        scope: "global:global", status: "candidate", sensitivity: "internal", source_id: "caller-declared", title, body, folder: "prompts", frontmatter: { runbook_candidate: "true", routeable: "false" } });
      const candidate = this.store.updateIfVersion("experience_procedure", String(current.id), Number(current.version), { ...payload(current), ...fields,
        title, script_ref: scriptRef, content_ref: contentRef, content_digest: contentRef.digest, routeable: false, publication_allowed: false, execution_visible: false });
      return { candidate, corrected: true, advisory_only: true };
    });
    const candidate = this.store.get("experience_procedure", text(args.procedure_id, "procedure_id"));
    return withExperienceRecordFence(this.store, "experience_procedure", candidate, () => this.store.transaction(() => {
      const current = this.store.get("experience_procedure", text(args.procedure_id, "procedure_id"));
      if (current.experience_insight_candidate !== true || current.lifecycle !== "candidate" || current.routeable !== false
        || typeof current.scope !== "string" || !this.insightReviewAuthorization(current.scope, args)) throw new Error("Insight correction requires a trusted project binding");
      if (!scopeAllows(scopeEnvelope(current.scope_envelope, scopeRef(current.scope)), scopeAccess(args))) throw new Error("Insight scope or audience denied");
      if (!Number.isSafeInteger(args.expected_version) || Number(args.expected_version) !== current.version) throw new Error("Insight candidate version is stale");
      const fields: Record<string, string> = {};
      for (const key of ["title", "applies_when", "insight", "uncertainty"]) {
        const value = text(args[key], key);
        if (value.length > (key === "title" ? 120 : 1000) || RUNBOOK_SECRET.test(value)
          || insightContentUnsafe.test(value)) throw new Error("Insight content is unsafe or oversized");
        fields[key] = value;
      }
      const source = current.source_ref as JsonObject | undefined;
      const contentRef = source?.kind === "verified_host_archive" && typeof source.source_digest === "string"
        ? this.writeInsightMarkdown(String(current.id), Number(current.version) + 1, current.scope, source.source_digest, fields) : undefined;
      const corrected = this.store.updateIfVersion("experience_procedure", String(current.id), Number(current.version), {
        ...payload(current), ...fields, routeable: false, publication_allowed: false, execution_visible: false,
        corrected_by: "caller_declared", ...(contentRef ? { content_ref: contentRef, content_digest: contentRef.digest } : {}) });
      return { candidate: corrected, corrected: true };
    }));
  }

  /** Revoke an unpromoted Runbook candidate after human review. */
  runbookRevoke(args: JsonObject): JsonObject {
    const candidate = this.store.get("experience_procedure", text(args.procedure_id, "procedure_id"));
    return withExperienceRecordFence(this.store, "experience_procedure", candidate, () => this.store.transaction(() => this.revokeRunbook(args)));
  }

  private revokeRunbook(args: JsonObject): JsonObject {
    const id = text(args.procedure_id, "procedure_id"), current = this.store.get("experience_procedure", id);
    if (current.runbook_candidate !== true && current.experience_insight_candidate !== true || current.lifecycle !== "candidate" || current.routeable === true) throw new Error("Only an unpromoted Runbook or Experience insight candidate can be revoked");
    if (current.scope === "global:global") {
      if (args.decision !== "revoke_global_insight" || args.scope !== "global:global"
        || !scopeAllows(scopeEnvelope(current.scope_envelope, { kind: "global", id: "global" }), scopeAccess(args))) throw new Error("Explicit global experience review is required");
    }
    if (current.scope !== "global:global"
      && (typeof current.scope !== "string" || !this.insightReviewAuthorization(current.scope, args))) throw new Error("Insight review requires trusted project authorization");
    if (current.scope !== "global:global"
      && !scopeAllows(scopeEnvelope(current.scope_envelope, scopeRef(String(current.scope))), scopeAccess(args))) throw new Error("Insight scope or audience denied");
    if (!Number.isSafeInteger(args.expected_version) || Number(args.expected_version) !== current.version) throw new Error("Runbook candidate version is stale");
    const reason = text(args.reason, "reason");
    if (!["not_reusable", "unsafe_content", "incorrect", "duplicate", "other"].includes(reason)) throw new Error("Runbook revocation reason is unsupported");
    const procedure = this.store.updateIfVersion("experience_procedure", id, Number(current.version), { ...payload(current), lifecycle: "rolled_back",
      routeable: false, publication_allowed: false, revoked_by: "caller_declared", revocation_reason: reason });
    this.store.appendEvent(`experience-runbook:${id}`, "experience.runbook_revoked", { procedure_id: id, version: procedure.version, reason, content_stored: false });
    return { procedure, revoked: true };
  }

  /** Create a candidate Procedure from an existing bounded proposal record. */
  draft(args: JsonObject): JsonObject {
    const proposal = this.store.get("workflow_evolution_proposal", text(args.proposal_id, "proposal_id"));
    const request = this.store.get("workflow_evolution_request", String(proposal.request_id), Number(proposal.request_version));
    return withExperienceProjectFence(this.store, this.scope(request), () => {
      const currentProposal = this.store.get("workflow_evolution_proposal", String(proposal.id));
      const currentRequest = this.store.get("workflow_evolution_request", String(request.id), Number(request.version));
      if (currentProposal.version !== proposal.version || stableDigest(currentRequest) !== stableDigest(request)) throw new Error("Experience source scope or version changed during write; retry");
      const result = this.store.transaction(() => this.draftCandidate(args)), procedure = result.procedure as JsonObject;
      return procedureDefinitionRef(procedure.definition_ref) ? { ...result, ...syncGraphVersionManifest(this.store, String(procedure.id)) } : result;
    });
  }

  private draftCandidate(args: JsonObject): JsonObject {
    const proposal = this.store.get("workflow_evolution_proposal", text(args.proposal_id, "proposal_id"));
    const request = this.store.get("workflow_evolution_request", String(proposal.request_id), Number(proposal.request_version));
    const procedureKind = text(args.procedure_kind ?? proposal.procedure_kind ?? "workflow", "procedure_kind");
    if (!KINDS.has(procedureKind)) throw new Error("Experience Procedure kind is unsupported");
    const scenarioSignature = args.scenario_signature ?? request.scenario_signature;
    if (!scenarioSignature || typeof scenarioSignature !== "object" || Array.isArray(scenarioSignature)) throw new Error("Experience Procedure requires Scenario Signature");
    const signature = scenarioSignature as JsonObject;
    const project = signature.project as JsonObject | undefined;
    const projectId = typeof project?.id === "string" ? project.id.replace(/^project:/u, "") : "";
    if (projectId && typeof signature.scenario_key === "string"
      && belongsToRetiredScenario(this.store, { scope: `project:${projectId}`, scenario_signature: signature })) {
      throw new Error("Experience scenario is retired and cannot produce a Procedure");
    }
    const composition = proposal.composition === undefined ? null : validateProcedureComposition(procedureKind, proposal.composition, proposal.steps);
    const graph = proposal.graph as JsonObject | null;
    const control = graph?.graph_control === undefined ? null : validateGraphControl(graph.graph_control, graph.nodes, graph.edges);
    const procedureScope = this.scope(request);
    const envelope = scopeEnvelope(args.scope_envelope ?? request.scope_envelope, scopeRef(procedureScope));
    const identity = {
      proposal_id: proposal.id, proposal_version: proposal.version, request_id: request.id, request_version: request.version,
      procedure_kind: procedureKind, scenario_signature: scenarioSignature,
      scope: procedureScope, scope_envelope: envelope,
      ...(composition ? { entrypoints: composition.entries, exits: composition.exits } : {}),
      ...(control ? { scenario_id: control.scenario_id, graph_control: control, entrypoints: (control.entries as JsonObject[]).map(entry => ({ ...entry, routes: (control.subscenarios as JsonObject[]).filter(s => s.entry_id === entry.id).map(s => ({ exit_id: s.exit_id, subscenario_id: s.id })) })), exits: control.exits } : {}),
      trigger: text(args.trigger ?? request.scenario_key, "trigger"), preconditions: strings(args.preconditions ?? [], "preconditions"),
      allowed_effects: strings(args.allowed_effects ?? (control ? (graph!.nodes as JsonObject[]).map(node => node.side_effect) : composition ? (proposal.steps as JsonObject[]).map(step => step.side_effect) : ["read"]), "allowed_effects", 1),
      acceptance_ref: text(args.acceptance_ref ?? request.output_contract_ref, "acceptance_ref"),
      failure_disposition: text(args.failure_disposition ?? "checkpoint_and_handoff", "failure_disposition"),
      evidence_ids: strings(args.evidence_ids ?? (request.observation_refs as JsonObject[]).flatMap((item) => item.evidence_ids as string[]), "evidence_ids", 1),
      title: text(args.title ?? proposal.name, "title"), description: text(args.description ?? proposal.description, "description"),
    };
    // A Procedure is the taxonomy's `procedure` concept: its human-readable
    // name must pass the same readability contract as every other durable
    // record, or later readers get titles that only made sense to the writer.
    validateConcept("procedure", identity.title);
    const id = String(args.procedure_id ?? `experience_procedure_${stableDigest(identity).slice(-20)}`);
    const programMemory = this.store.find("program_memory_procedure_binding", String(request.id));
    if (programMemory && programMemory.procedure_id !== id) throw new Error("Program Memory request is bound to another Procedure");
    const existing = this.store.find("experience_procedure", id);
    const identityDigest = stableDigest(identity);
    if (existing) {
      if (existing.identity_digest === identityDigest) return { procedure: existing, idempotent: true };
      if (programMemory) throw new Error("Program Memory Procedure revisions require a new governed candidate");
      const sameScenario = existing.scope === procedureScope && existing.procedure_kind === procedureKind
        && stableDigest(existing.scenario_signature) === stableDigest(scenarioSignature);
      if (args.evolve !== true || !sameScenario) throw new Error("Experience Procedure idempotency conflict");
    }
    const version = Number(existing?.version ?? 0) + 1;
    const body = this.markdown(identity);
    const definition = procedureKind === "prompt" ? null : this.definition(id, version, procedureKind as ProcedureKind, identity, proposal);
    const definitionRef = definition ? this.definitions.write(definition, String(identity.title)) : null;
    const ref = this.store.contentStore.writeSync({ kind: "experience", record_id: id, version,
      scope: String(identity.scope), status: "candidate", sensitivity: "internal", source_id: `workflow-evolution:${String(proposal.id)}`,
      title: identity.title, body, folder: this.folder(procedureKind),
      frontmatter: {
        procedure_kind: procedureKind,
        trigger: String(identity.trigger),
        preconditions: JSON.stringify(identity.preconditions),
        allowed_effects: JSON.stringify(identity.allowed_effects),
        acceptance_ref: String(identity.acceptance_ref),
        failure_disposition: String(identity.failure_disposition),
        scenario_signature: JSON.stringify(identity.scenario_signature),
        evidence_refs: JSON.stringify(identity.evidence_ids),
        lifecycle: "candidate",
        procedure_digest: identityDigest,
        scope_envelope: JSON.stringify(envelope),
        definition_digest: definitionRef?.digest ?? "",
        revoked_by: "",
      } });
    const next = { ...identity, proposal_id: proposal.id, proposal_version: proposal.version, candidate_version: version, lifecycle: "candidate", completed_gates: [],
      content_ref: ref, content_digest: ref.digest, definition_ref: definitionRef, definition_digest: definitionRef?.digest ?? null,
      // Concept tag is non-identity metadata: the taxonomy already validated the
      // title as a procedure, so downstream context/relations can see it.
      concept_kind: "procedure", identity_digest: identityDigest, routeable: false, publication_allowed: false };
    if (existing?.routeable === true) preserveProcedureRelease(this.store, existing);
    const procedure = existing ? this.store.save("experience_procedure", id, next) : this.store.create("experience_procedure", id, next);
    return { procedure, idempotent: false };
  }

  /** Persist one independently evidenced promotion gate. Gates are ordered and append-only. */
  gate(args: JsonObject): JsonObject {
    if (args.release_channel === "current" && (args.passed !== false || args.stage !== "canary")) throw new Error("Current release operation only supports explicit canary revocation");
    const initial = this.store.get("experience_procedure", text(args.procedure_id, "procedure_id"));
    return withExperienceRecordFence(this.store, "experience_procedure", initial, () => {
    const result = this.store.transaction(() => {
      if (args.release_channel !== "current") return this.recordGate(args);
      if (args.passed !== false || args.stage !== "canary") throw new Error("Current release operation only supports explicit canary revocation");
      const active = activeProcedure(this.store, text(args.procedure_id, "procedure_id"));
      if (!active || args.expected_version !== active.version) throw new Error("Current release version conflict or unavailable");
      const evidenceIds = strings(args.evidence_ids, "evidence_ids", 1); evidenceIds.forEach(id => this.assertEvidence(id));
      preserveProcedureRelease(this.store, active);
      const release = this.store.get("experience_release", String(active.id));
      this.store.save("experience_release", String(active.id), { ...payload(release), status: "revoked", evidence_ids: evidenceIds });
      const latest = this.store.get("experience_procedure", String(active.id));
      if (latest.routeable === true) this.store.save("experience_procedure", String(active.id), { ...payload(latest), lifecycle: "rolled_back", routeable: false });
      return { procedure: this.store.get("experience_procedure", String(active.id)), release_revoked: true, candidate_preserved: latest.routeable !== true };
    }), procedure = result.procedure as JsonObject;
    return procedureDefinitionRef(procedure.definition_ref) ? { ...result, ...syncGraphVersionManifest(this.store, String(procedure.id)) } : result;
    });
  }

  private recordGate(args: JsonObject): JsonObject {
    const procedure = this.store.get("experience_procedure", text(args.procedure_id, "procedure_id"));
    if ((procedure.runbook_candidate === true || procedure.experience_insight_candidate === true) && args.passed === true) throw new Error("Runbook candidates cannot pass Procedure gates directly; submit their learning through the multi-observation evaluation flow");
    if (belongsToRetiredScenario(this.store, procedure)) throw new Error("Experience scenario is retired; Procedure cannot qualify");
    const stage = text(args.stage, "stage") as Stage; if (!(STAGES as readonly string[]).includes(stage)) throw new Error("Experience Procedure gate is unsupported");
    const expected = STAGES.indexOf(stage);
    const invalidated = procedure.lifecycle === "rejected" || procedure.lifecycle === "rolled_back";
    const completed = !invalidated && Array.isArray(procedure.completed_gates) ? procedure.completed_gates.map(String) : [];
    const evidenceIds = strings(args.evidence_ids, "evidence_ids", 1); for (const evidenceId of evidenceIds) this.assertEvidence(evidenceId);
    const passed = args.passed === true;
    const programMemory = this.store.find("program_memory_procedure_binding", String(procedure.request_id));
    if (passed && programMemory) {
      const candidate = this.programMemorySource.get("program_memory_candidate", String(programMemory.candidate_id));
      if ((candidate.status !== "submitted" && candidate.status !== "promoted") || candidate.digest !== programMemory.candidate_digest
        || candidate.request_id !== procedure.request_id || candidate.procedure_id !== procedure.id
        || candidate.procedure_candidate_version !== procedure.candidate_version) {
        throw new Error("Program Memory no longer authorizes this Procedure candidate");
      }
    }
    // Local weak trust: a self-attested evidence chain cannot satisfy the
    // independent task-effect contract, so it never fabricates a qualification.
    // It must also be the evaluator's own recorded evidence for a passed run of
    // THIS procedure revision - a caller-asserted record with the right labels
    // is not a self-attestation, it is a self-issued certificate.
    const selfAttested = localSelfAttestedEnabled() && evidenceIds.every(id => {
      const evidence = this.store.get("evidence", id);
      const metadata = evidence.metadata as JsonObject | undefined;
      if (evidence.record_origin !== "experience_evaluator" || metadata?.attestation_mode !== "local_self_attested"
        || metadata.independent_of_training !== false || metadata.evaluator_ref !== "local:self-attested"
        || metadata.status !== "passed") return false;
      const dispatchId = String(metadata.experience_evaluation_dispatch_id ?? "");
      const dispatch = dispatchId ? this.store.find("experience_evaluation_dispatch", dispatchId) : null;
      if (!dispatch || dispatch.procedure_id !== procedure.id || Number(dispatch.procedure_version) !== Number(procedure.version)
        || Number(metadata.procedure_version) !== Number(procedure.version) || metadata.definition_digest !== procedure.definition_digest) return false;
      // Signoff has no case runs, so an empty list is legitimate; any run that
      // is named must be this procedure's passed run of this exact dispatch.
      const runIds = Array.isArray(metadata.workflow_run_ids) ? metadata.workflow_run_ids.map(String) : [];
      return runIds.every(runId => {
        const run = this.store.find("workflow_run", runId);
        return Boolean(run && run.procedure_id === procedure.id && Number(run.procedure_version) === Number(procedure.version)
          && run.status === "passed" && run.evaluator_dispatch_id === dispatchId);
      });
    });
    let qualification: JsonObject | undefined;
    if (passed && stage === "held_out" && !selfAttested) {
      qualification = this.verifyProcedureEvaluation(procedure, text(args.evaluation_contract_id, "evaluation_contract_id"), text(args.evaluation_id, "evaluation_id"));
    } else if (passed && (stage === "signoff" || stage === "canary") && !selfAttested) {
      qualification = this.verifyProcedureEvaluation(procedure,
        text(args.evaluation_contract_id ?? procedure.evaluation_contract_id, "evaluation_contract_id"),
        text(args.evaluation_id ?? procedure.evaluation_id, "evaluation_id"), procedure);
    }
    const identity = { procedure_id: procedure.id, procedure_version: procedure.version, stage, evidence_ids: evidenceIds, passed,
      ...(qualification ? { qualification } : {}), verdict: text(args.verdict ?? (passed ? "passed" : "failed"), "verdict") };
    // A retry binds the request and immutable asset, not the version the first
    // successful transition itself incremented. Replays never reapply a gate.
    const requestDigest = stableDigest({ ...identity, procedure_version: null, asset_digest: procedure.identity_digest });
    const id = String(args.gate_id ?? `experience_procedure_gate_${requestDigest.slice(-20)}`);
    const existing = this.store.find("experience_procedure_gate", id);
    if (existing) {
      const matches = existing.request_digest === undefined
        ? existing.identity_digest === stableDigest({ ...identity, procedure_version: existing.procedure_version })
          && this.store.get("experience_procedure", String(procedure.id), Number(existing.procedure_version)).identity_digest === procedure.identity_digest
        : existing.request_digest === requestDigest;
      if (!matches) throw new Error("Experience Procedure gate idempotency conflict");
      return { gate: existing, procedure, idempotent: true };
    }
    if (args.expected_version !== undefined && (!Number.isSafeInteger(args.expected_version) || args.expected_version !== procedure.version)) throw new Error("Experience Procedure expected_version is invalid or stale");
    if (!STAGES.slice(0, expected).every(prior => completed.includes(prior))) throw new Error("Experience Procedure gate order is invalid");
    if (passed && Array.isArray(procedure.entrypoints)) {
      for (const entry of procedure.entrypoints as JsonObject[]) for (const route of entry.routes as JsonObject[]) {
        const covered = evidenceIds.some(id => {
          const metadata = this.store.get("evidence", id).metadata as JsonObject | undefined;
          return metadata?.procedure_definition_digest === procedure.definition_digest && metadata?.entry_id === entry.id
            && metadata?.exit_id === route.exit_id && (route.subscenario_id === undefined || metadata?.subscenario_id === route.subscenario_id) && metadata?.stage === stage && metadata?.status === "passed";
        });
        if (!covered) throw new Error(`Composition gate requires route Evidence: ${entry.id}/${route.exit_id}/${stage}`);
      }
    }
    const gate = this.store.create("experience_procedure_gate", id, { ...identity, identity_digest: stableDigest(identity), request_digest: requestDigest });
    // A failure invalidates the complete qualification. Rerunning an earlier
    // stage invalidates downstream passes even when the new result is positive.
    const next = passed ? [...STAGES.slice(0, expected), stage] : [];
    const lifecycle = !passed ? (stage === "canary" ? "rolled_back" : "rejected") : stage === "canary" ? "routeable" : "candidate";
    const resetQualification = !passed || stage === "shadow";
    const saved = this.store.save("experience_procedure", String(procedure.id), { ...payload(procedure), ...(qualification ?? {}),
      ...(resetQualification ? { evaluation_contract_id: null, evaluation_contract_digest: null, evaluation_id: null, candidate_ref: null } : {}),
      completed_gates: next, lifecycle, routeable: lifecycle === "routeable", rollback_gate_id: lifecycle === "rolled_back" ? gate.id : null });
    updateProcedureRelease(this.store, saved);
    this.refreshMarkdown(saved);
    return { gate, procedure: saved, idempotent: false };
  }

  private verifyProcedureEvaluation(procedure: JsonObject, contractId: string, evaluationId: string, prior?: JsonObject): JsonObject {
    const contract = this.evaluationSource.get("evaluation_contract", contractId);
    const programMemory = this.store.find("program_memory_procedure_binding", String(procedure.request_id));
    if (programMemory) {
      const design = this.evaluationSource.get("evaluation_contract", String(programMemory.design_id));
      const { candidate_ref: _candidateRef, ...taskEffectDesign } = (contract.task_effect ?? {}) as JsonObject;
      if (design.contract_digest !== programMemory.design_digest
        || stableDigest(contract.scope) !== stableDigest(programMemory.scope)
        || stableDigest((design.budget as JsonObject | undefined)?.task_effect_design ?? null) !== stableDigest(taskEffectDesign)) {
        throw new Error("Procedure Evaluation Contract does not match the frozen Program Memory design");
      }
    }
    const digest = String(procedure.definition_digest ?? procedure.content_digest ?? procedure.identity_digest ?? "");
    const candidateRef = { kind: "experience_procedure", id: String(procedure.id), version: Number(procedure.candidate_version ?? procedure.version), digest };
    const evaluation = this.evaluationVerifier.verifyTaskEffectEvaluation({ contract_id: contractId, evaluation_id: evaluationId, candidate_ref: candidateRef });
    return procedureEvaluationBinding({ procedure, contract, evaluation: evaluation as never, evaluationId, ...(prior ? { prior } : {}) });
  }

  plan(args: JsonObject): JsonObject {
    const procedure = this.store.get("experience_procedure", text(args.procedure_id, "procedure_id"));
    const binding = this.store.find("program_memory_procedure_binding", String(procedure.request_id));
    if (binding) {
      const candidate = this.programMemorySource.get("program_memory_candidate", String(binding.candidate_id));
      if (!["submitted", "promoted"].includes(String(candidate.status)) || candidate.digest !== binding.candidate_digest)
        throw new Error("Program Memory no longer authorizes this Procedure candidate");
    }
    return new ProcedurePlanner(this.store).plan(args);
  }

  get(args: JsonObject): JsonObject {
    const id = text(args.procedure_id, "procedure_id");
    const procedure = args.release_channel === undefined ? this.store.get("experience_procedure", id, args.version === undefined ? undefined : Number(args.version)) : selectedProcedure(this.store, id, args.release_channel);
    if (!procedure) throw new Error("Procedure release unavailable");
    if (procedure.insight_conflict === true) throw new Error("Procedure release unavailable");
    if (procedure.experience_insight_candidate === true && ["project_insight_candidate", "verified_host_archive"].includes(String((procedure.source_ref as JsonObject | undefined)?.kind)))
      throw new Error("Source-bound candidate requires source-verified Context recall");
    if (procedure.experience_insight_candidate === true && (typeof procedure.scope !== "string"
      || !scopeAllows(scopeEnvelope(procedure.scope_envelope, scopeRef(procedure.scope)), scopeAccess(args)))) throw new Error("Procedure release unavailable");
    if (procedure.provenance === "explicit_trace_distillation") {
      if (!procedure.content_ref) throw new Error("Trace distillation Candidate content is unavailable");
      if ((procedure.content_ref as JsonObject).digest !== procedure.content_digest) throw new Error("Trace distillation content digest mismatch");
      const content = this.store.contentStore.readCompatSync(procedure.content_ref as never);
      const active = activeProcedure(this.store, id);
      const routeable = active !== null && active.version === procedure.version
        && active.definition_digest === procedure.definition_digest;
      return { procedure, candidate: {
        status: routeable ? "已晋级" : procedure.lifecycle === "candidate" ? "待验证" : "不可用",
        executable: false,
        routeable,
        ...(routeable ? { usage_mode: "read_only_guidance" } : {}),
        body: content.body,
      } };
    }
    if (procedure.runbook_candidate === true && procedure.content_ref) {
      const content = this.store.contentStore.readCompatSync(procedure.content_ref as never);
      return { procedure, runbook: { status: "待验证", executable: false, body: content.body } };
    }
    return { procedure };
  }

  list(args: JsonObject = {}): JsonObject {
    const scope = args.scope === undefined ? null : text(args.scope, "scope");
    return { procedures: this.store.list("experience_procedure", Number(args.limit ?? 100), (item) =>
      item.insight_conflict !== true && (scope === null || item.scope === scope)
      && !(item.experience_insight_candidate === true && ["project_insight_candidate", "verified_host_archive"].includes(String((item.source_ref as JsonObject | undefined)?.kind)))
      && (item.experience_insight_candidate !== true || typeof item.scope === "string"
        && scopeAllows(scopeEnvelope(item.scope_envelope, scopeRef(item.scope)), scopeAccess(args)))
      && programMemoryProcedureVisible(this.store, item, args.program_memory_scope_id)) };
  }

  /** Export only a routeable Procedure and keep it disabled until a Host installs it. */
  skillExport(args: JsonObject): JsonObject {
    const procedure = activeProcedure(this.store, text(args.procedure_id, "procedure_id"));
    if (!procedure) return this.skillExportFenced(args);
    return withExperienceProjectFence(this.store, procedure.scope, () => {
      const current = activeProcedure(this.store, String(procedure.id));
      if (!current || current.version !== procedure.version || current.scope !== procedure.scope) throw new Error("Experience project scope or version changed during write; retry");
      return this.skillExportFenced(args);
    });
  }

  private skillExportFenced(args: JsonObject): JsonObject {
    const procedure = activeProcedure(this.store, text(args.procedure_id, "procedure_id"));
    if (!procedure || procedure.lifecycle !== "routeable" || procedure.routeable !== true) throw new Error("Only routeable Experience Procedures can be exported as Skills");
    const exportId = String(args.export_id ?? `experience_skill_export_${stableDigest({ procedure_id: procedure.id, version: procedure.version }).slice(-20)}`);
    const definition = procedureDefinitionRef(procedure.definition_ref) ? this.definitions.read(procedure.definition_ref) : null;
    if (!procedure.content_ref && !definition) throw new Error("Procedure has no checked export content");
    // User-authored configurations keep checked JSON as their content authority.
    const source = procedure.content_ref ? this.store.contentStore.readCompatSync(procedure.content_ref as never).body : this.markdown(procedure);
    const name = text(args.skill_name ?? String(procedure.id).replace(/^experience_procedure_/u, "craft-procedure-"), "skill_name");
    const markdown = `---\nname: ${yaml(name)}\ndescription: ${yaml(`Disabled Craft Procedure export: ${String(procedure.title)}`)}\ncraft_procedure_id: ${yaml(String(procedure.id))}\ncraft_procedure_version: ${Number(procedure.version)}\nenabled: false\n---\n\n# ${String(procedure.title)}\n\n${source}`;
    const contentDigest = stableDigest(markdown);
    const existing = this.store.find("experience_skill_export", exportId);
    if (existing) {
      if (existing.procedure_id !== procedure.id || existing.procedure_version !== procedure.version || existing.content_digest !== contentDigest) throw new Error("Experience Skill export idempotency conflict");
      return { export: existing, idempotent: true };
    }
    const root = resolve(this.store.paths.experienceDir);
    if (lstatSync(root).isSymbolicLink()) throw new Error("Experience export root must not be a symbolic link");
    const skills = join(root, "skills"); mkdirSync(skills, { recursive: true, mode: 0o700 });
    if (lstatSync(skills).isSymbolicLink()) throw new Error("Experience skills directory must not be a symbolic link");
    // IDs are ledger keys, never paths. Claim a new directory exclusively;
    // pre-existing files/directories (including symlinks) belong to their owner.
    const directory = join(skills, stableDigest(exportId).slice(7));
    mkdirSync(directory, { mode: 0o700 });
    const path = join(directory, "SKILL.md");
    const definitionPath = definition ? join(directory, "PROCEDURE.json") : null;
    try {
      writeFileSync(path, markdown, { encoding: "utf8", mode: 0o600, flag: "wx" });
      if (definitionPath) writeFileSync(definitionPath, `${JSON.stringify(definition, null, 2)}\n`, { encoding: "utf8", mode: 0o600, flag: "wx" });
      return { export: this.store.create("experience_skill_export", exportId, { procedure_id: procedure.id, procedure_version: procedure.version, path, definition_path: definitionPath, content_digest: contentDigest, enabled: false, status: "draft" }), idempotent: false };
    } catch (error) {
      rmSync(directory, { recursive: true, force: true });
      throw error;
    }
  }

  private scope(request: JsonObject): string {
    const observation = (request.observation_refs as JsonObject[])[0];
    const source = observation?.source as JsonObject | undefined;
    const scope = typeof source?.scope === "string" ? source.scope : null;
    return scope ?? "project:unresolved";
  }

  private folder(kind: string): "workflows" | "graphs" | "prompts" {
    if (kind === "workflow") return "workflows";
    if (kind === "graph") return "graphs";
    return "prompts";
  }

  private definition(id: string, version: number, kind: ProcedureKind, identity: JsonObject, proposal: JsonObject): ProcedureDefinition {
    const graph = proposal.graph as JsonObject | null;
    const definition = kind === "workflow"
      ? { inputs: ((proposal.inputs ?? []) as unknown[]).map(input => typeof input === "string" ? { name: input, required: true } : input), steps: proposal.steps ?? [], ...(proposal.composition === undefined ? {} : { composition: proposal.composition }) }
      : { inputs: proposal.inputs ?? [], nodes: graph?.nodes ?? [], edges: graph?.edges ?? [], outputs: graph?.outputs ?? {}, checkpoint_policy: graph?.checkpoint_policy ?? { mode: "step" }, ...(graph?.graph_control === undefined ? {} : { graph_control: graph.graph_control }) };
    return {
      schema_version: "craft.procedure.v1", procedure_id: id, procedure_version: version, kind,
      scope: String(identity.scope), trigger: String(identity.trigger), preconditions: identity.preconditions as string[],
      allowed_effects: identity.allowed_effects as string[], acceptance_ref: String(identity.acceptance_ref),
      failure_disposition: String(identity.failure_disposition), scenario_signature: identity.scenario_signature as JsonObject,
      evidence_ids: identity.evidence_ids as string[], proposal_ref: { id: String(proposal.id), version: Number(proposal.version) }, definition,
    };
  }

  private markdown(value: JsonObject): string {
    const contracts = Array.isArray(value.entrypoints) ? `\n\n## Entry / Exit contracts\n\n\`\`\`json\n${JSON.stringify({ entries: value.entrypoints, exits: value.exits }, null, 2)}\n\`\`\`` : "";
    return `# ${String(value.title)}\n\n## Trigger\n${String(value.trigger)}\n\n## Preconditions\n${((value.preconditions ?? []) as string[]).map((item) => `- ${item}`).join("\n") || "- None"}\n\n## Allowed effects\n${((value.allowed_effects ?? []) as string[]).map((item) => `- ${item}`).join("\n")}\n\n## Acceptance\n${String(value.acceptance_ref)}\n\n## Failure disposition\n${String(value.failure_disposition)}\n\n## Evidence\n${((value.evidence_ids ?? []) as string[]).map((item) => `- ${item}`).join("\n")}\n\n${String(value.description)}${contracts}`;
  }

  /** The Markdown review view stays human-inspectable after promotion. */
  private refreshMarkdown(procedure: JsonObject): void {
    const ref = procedure.content_ref as { kind?: string; record_id?: string; version?: number; path?: string } | undefined;
    const version = ref?.version;
    if (!ref || ref.kind !== "experience" || typeof ref.record_id !== "string" || typeof version !== "number" || !Number.isSafeInteger(version) || typeof ref.path !== "string") return;
    this.store.contentStore.rewriteSync({
      kind: "experience", record_id: ref.record_id, version, current_path: ref.path,
      scope: String(procedure.scope), status: String(procedure.lifecycle), sensitivity: "internal",
      source_id: `workflow-evolution:${String(procedure.proposal_id)}`, title: String(procedure.title), body: this.markdown(procedure),
      frontmatter: {
        procedure_kind: String(procedure.procedure_kind), trigger: String(procedure.trigger),
        preconditions: JSON.stringify(procedure.preconditions ?? []), allowed_effects: JSON.stringify(procedure.allowed_effects ?? []),
        acceptance_ref: String(procedure.acceptance_ref), failure_disposition: String(procedure.failure_disposition),
        scenario_signature: JSON.stringify(procedure.scenario_signature), evidence_refs: JSON.stringify(procedure.evidence_ids ?? []),
        lifecycle: String(procedure.lifecycle), procedure_digest: String(procedure.identity_digest),
        scope_envelope: JSON.stringify(procedure.scope_envelope ?? {}),
        definition_digest: procedure.definition_digest === null || procedure.definition_digest === undefined ? "" : String(procedure.definition_digest),
        revoked_by: procedure.rollback_gate_id === null || procedure.rollback_gate_id === undefined ? "" : String(procedure.rollback_gate_id),
      },
    });
  }

  private assertEvidence(id: string): void {
    const evidence = this.store.get("evidence", id);
    if (!["bounded", "confirmed"].includes(String(evidence.confidence))) throw new Error("Experience Procedure requires bounded or confirmed Evidence");
  }
}

/** @deprecated Internal compatibility name. Prefer `ProcedureStore`. */
export { ProcedureStore as ExperienceProcedureKernel };
