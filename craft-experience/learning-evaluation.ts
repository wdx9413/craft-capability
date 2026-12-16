import type { CraftStore, JsonObject } from 'craft-common-store-local/store';
import { activeProcedure, belongsToRetiredScenario, programMemoryProcedureVisible } from "./procedure-release.ts";
import { stableDigest, payload } from 'craft-common-base/digest';
import { lstatSync, readFileSync, realpathSync } from "node:fs";
import { dirname, isAbsolute, join } from "node:path";
import { ProcedureDefinitionStore, procedureDefinitionRef } from "./procedure-definition.ts";
import { ExperienceLearningWorkItemOwner } from "./learning-work-item.ts";
import { AUTOMATIC_SIGNOFF_POLICY, validateReadOnlyEvaluationSteps, validateScenarioEvaluation } from "./scenario-evaluation.ts";
import { projectExperienceDirectory } from "./project-experience-directory.ts";

const STAGES = ["shadow", "held_out", "signoff", "canary"] as const;
type Stage = typeof STAGES[number];

import { localSelfAttestedEnabled } from "./local-attestation.ts";

function selfAttestedProjectRoot(store: CraftStore, scopeId: string): string {
  const roots = [...new Set(store.list("scope_alias", 10_000, item => item.status === "active" && item.alias_kind === "path"
    && (item.scope as JsonObject | undefined)?.kind === "project" && (item.scope as JsonObject | undefined)?.id === scopeId)
    .filter(item => typeof item.alias === "string" && isAbsolute(item.alias))
    .map(item => { try { return realpathSync(item.alias as string); } catch { return ""; } }).filter(Boolean))];
  if (roots.length !== 1) throw new Error("Experience project root is unavailable");
  return roots[0]!;
}
function text(value: unknown, name: string): string {
  if (typeof value !== "string" || !value.trim()) throw new Error(`${name} must not be empty`);
  return value.trim();
}

function isScenarioCatalogFailure(error: unknown): boolean {
  return error instanceof Error && error.message.startsWith("Experience scenario catalog");
}

function retiredForEvaluation(store: CraftStore, procedure: JsonObject): boolean {
  try { return belongsToRetiredScenario(store, procedure); }
  // Dispatch creation is non-executing. Let the evaluator's strict catalog
  // reader report malformed or linked catalogs at the execution boundary.
  catch (error) { if (isScenarioCatalogFailure(error)) return false; throw error; }
}

function currentForEvaluation(store: CraftStore, procedureId: string): JsonObject | null {
  try { return activeProcedure(store, procedureId); }
  catch (error) { if (isScenarioCatalogFailure(error)) return null; throw error; }
}

/** Adapter-neutral, evidence-bound orchestration for Experience qualification. */
export class ExperienceLearningEvaluation {
  readonly store: CraftStore;
  readonly workItems: ExperienceLearningWorkItemOwner;
  constructor(store: CraftStore) { this.store = store; this.workItems = new ExperienceLearningWorkItemOwner(store); }

  setEvaluationContractSource(source: Pick<CraftStore, "get">): void {
    this.workItems.setEvaluationContractSource(source);
  }

  /** Claim one durable Candidate item and create its exact next-stage dispatch. */
  dispatchNext(args: JsonObject): JsonObject {
    return this.store.transaction(() => {
      const claim = this.workItems.claimNext(args);
      if (claim.status !== "claimed" || !claim.work_item) return claim;
      const item = claim.work_item as JsonObject;
      const candidateRef = item.candidate_ref as JsonObject;
      const dispatched = this.createDispatch({ ...args, procedure_id: candidateRef.id, work_item_id: item.id,
        lease_token: claim.lease_token });
      return { status: "dispatched", work_item: this.workItems.get({ work_item_id: item.id }).work_item,
        dispatch: dispatched.dispatch, lease_token: claim.lease_token, idempotent: dispatched.idempotent };
    });
  }

  blockWorkItem(args: JsonObject): JsonObject {
    return this.workItems.block(args);
  }

  resumeWorkItem(args: JsonObject): JsonObject {
    return this.workItems.resume(args);
  }

  listPending(args: JsonObject = {}): JsonObject {
    const limit = args.limit === undefined ? 100 : Number(args.limit);
    if (!Number.isInteger(limit) || limit < 1 || limit > 1_000) throw new Error("limit must be an integer between 1 and 1000");
    const dispatches = this.store.list("experience_evaluation_dispatch", limit, item => {
      if (item.status !== "awaiting_adapter") return false;
      if (typeof item.learning_work_item_id === "string") {
        const workItem = this.store.find("experience_learning_work_item", item.learning_work_item_id, undefined, false);
        const active = workItem?.active_dispatch_ref as JsonObject | null | undefined;
        if (!workItem || workItem.status !== "processing" || active?.id !== item.id || typeof workItem.lease_expires_at !== "string"
          || !Number.isFinite(Date.parse(workItem.lease_expires_at)) || Date.parse(workItem.lease_expires_at) <= Date.now()) return false;
      }
      const procedure = typeof item.procedure_id === "string"
        ? this.store.find("experience_procedure", item.procedure_id, Number(item.procedure_version), false) : null;
      return !procedure || programMemoryProcedureVisible(this.store, procedure, args.program_memory_scope_id);
    });
    return { dispatches, count: dispatches.length };
  }

  run(args: JsonObject, execute: (input: JsonObject) => JsonObject,
    validateProjectRoot: (root: string, projectId: string) => void,
    recordEvidence: (input: JsonObject) => JsonObject, gate: (input: JsonObject) => JsonObject): JsonObject {
    const id = text(args.dispatch_id, "dispatch_id"), dispatch = this.store.get("experience_evaluation_dispatch", id);
    if (dispatch.status !== "awaiting_adapter") throw new Error("Experience evaluation dispatch is already resolved");
    this.assertDispatchLease(dispatch, args);
    const procedure = this.store.get("experience_procedure", String(dispatch.procedure_id), Number(dispatch.procedure_version));
    if (retiredForEvaluation(this.store, procedure)) throw new Error("Experience scenario is retired; evaluation cannot execute");
    if (procedure.definition_digest !== dispatch.definition_digest) throw new Error("Experience evaluation candidate definition drifted");
    // A local read-only assertion is useful for Shadow/Canary regression checks,
    // but it is not an independent paired task-effect evaluation. The trusted
    // evaluator reports this stage through craft_experience_learning_evaluation_result.
    if (dispatch.stage === "held_out" && !localSelfAttestedEnabled()) return { dispatch, status: "awaiting_adapter", reason: "trusted_task_effect_evaluation_required" };
    if (procedure.procedure_kind !== "workflow" || !procedureDefinitionRef(procedure.definition_ref)) return { dispatch, status: "awaiting_adapter", reason: "automatic_evaluator_supports_read_only_workflows_only" };
    const definition = new ProcedureDefinitionStore(this.store).read(procedure.definition_ref);
    if (stableDigest(definition) !== procedure.definition_digest) throw new Error("Experience evaluation definition digest does not match the candidate");
    const selfAttested = localSelfAttestedEnabled();
    if (!selfAttested) validateReadOnlyEvaluationSteps(definition.definition.steps);
    const routes = Array.isArray(procedure.entrypoints) ? (procedure.entrypoints as JsonObject[]).flatMap(entry =>
      (entry.routes as JsonObject[]).map(route => ({ entry_id: entry.id, exit_id: route.exit_id, ...(route.subscenario_id ? { subscenario_id: route.subscenario_id } : {}) }))) : [];
    if (routes.length > 1 && !selfAttested) return { dispatch, status: "awaiting_adapter", reason: "composition_requires_individual_route_evaluation" };

    let baseline: { procedure: JsonObject; definition: ReturnType<ProcedureDefinitionStore["read"]> } | null = null;
    if (!selfAttested && dispatch.stage === "canary" && dispatch.baseline_version !== null && dispatch.baseline_version !== undefined) {
      const current = currentForEvaluation(this.store, String(procedure.id));
      if (!current || current.version !== dispatch.baseline_version) throw new Error("Canary baseline changed after this dispatch was created");
      if (current.procedure_kind !== "workflow" || !procedureDefinitionRef(current.definition_ref)) return { dispatch, status: "awaiting_adapter", reason: "canary_baseline_requires_external_adapter" };
      const baselineDefinition = new ProcedureDefinitionStore(this.store).read(current.definition_ref);
      validateReadOnlyEvaluationSteps(baselineDefinition.definition.steps);
      baseline = { procedure: current, definition: baselineDefinition };
    }
    const signature = procedure.scenario_signature as JsonObject | undefined;
    const scenarioKey = typeof signature?.scenario_key === "string" ? signature.scenario_key : "";
    const project = signature?.project as JsonObject | undefined;
    const projectId = typeof project?.id === "string" ? project.id.replace(/^project:/u, "") : "";
    const effectiveProjectId = projectId || (selfAttested ? String(procedure.scope).replace(/^project:/u, "") : "");
    const effectiveScenarioKey = scenarioKey || (selfAttested ? `self:${String(procedure.scenario_id ?? procedure.id)}` : "");
    if (!/^[A-Za-z0-9_-]{1,96}$/u.test(effectiveProjectId) || !effectiveScenarioKey) return { dispatch, status: "awaiting_adapter", reason: "scenario_identity_is_not_evaluable" };
    let evaluation = this.readScenarioEvaluation(effectiveProjectId, effectiveScenarioKey);
    if (!evaluation && selfAttested) {
      const projectRoot = selfAttestedProjectRoot(this.store, `project:${effectiveProjectId}`);
      const caseSet = (label: string) => ({ case_set_ref: stableDigest({ label, projectRoot, projectId: effectiveProjectId }),
        cases: [{ case_id: `${label}:self`, project_root: projectRoot, inputs: {} }] });
      const shadow = caseSet("shadow"), heldOut = caseSet("held-out"), canary = caseSet("canary");
      evaluation = { schema: "craft.experience-evaluation.v1", signoff_policy_ref: AUTOMATIC_SIGNOFF_POLICY,
        stages: { shadow, held_out: { ...heldOut, independent_of_training: false, training_set_digest: shadow.case_set_ref }, canary } } as unknown as ReturnType<typeof validateScenarioEvaluation>;
    }
    if (!evaluation) return { dispatch, status: "awaiting_adapter", reason: "project_scenario_evaluator_not_configured" };
    const evaluationContractDigest = stableDigest(evaluation);
    const completedStages = Array.isArray(procedure.completed_gates) ? procedure.completed_gates.map(String) : [];
    for (const priorStage of completedStages) {
      const priorGate = this.store.list("experience_procedure_gate", 10_000,
        item => item.procedure_id === procedure.id && item.stage === priorStage)
        .sort((a, b) => Number(b.procedure_version) - Number(a.procedure_version))[0];
      const evidenceIds = Array.isArray(priorGate?.evidence_ids) ? priorGate.evidence_ids.map(String) : [];
      if (!evidenceIds.length || evidenceIds.some(evidenceId =>
        (this.store.get("evidence", evidenceId).metadata as JsonObject | undefined)?.evaluation_contract_digest !== evaluationContractDigest)) {
        throw new Error("Experience scenario evaluation contract changed after an earlier gate");
      }
    }
    const stage = String(dispatch.stage);
    const caseSet = stage === "signoff" ? null : evaluation.stages[stage as "shadow" | "held_out" | "canary"];
    if (stage === "signoff") {
      const completed = Array.isArray(procedure.completed_gates) ? procedure.completed_gates.map(String) : [];
      if (!completed.includes("shadow") || !completed.includes("held_out")) throw new Error("Automatic Signoff requires passed Shadow and Held-out gates");
    }
    const runs: JsonObject[] = [];
    if (caseSet) for (const testCase of caseSet.cases) {
      validateProjectRoot(testCase.project_root, effectiveProjectId);
      let baselineRun: JsonObject | null = null;
      if (baseline) {
        try { baselineRun = execute({ procedure_id: baseline.procedure.id, procedure_version: baseline.procedure.version,
          definition_digest: baseline.procedure.definition_digest, definition: baseline.definition.definition, project_id: effectiveProjectId,
          project_root: testCase.project_root, inputs: testCase.inputs, case_id: `${testCase.case_id}:current` }); }
        catch (error) { baselineRun = { passed: false, failure_kind: error instanceof Error ? error.name : "Error" }; }
      }
      try {
        const candidateRun = execute({ procedure_id: procedure.id, procedure_version: procedure.version,
          definition_digest: procedure.definition_digest, definition: definition.definition, project_id: effectiveProjectId,
          project_root: testCase.project_root, inputs: testCase.inputs, case_id: testCase.case_id,
          ...(selfAttested ? { local_self_attested: true } : {}) });
        runs.push({ ...candidateRun, ...(baselineRun ? { baseline_passed: baselineRun.passed === true,
          baseline_workflow_run_id: baselineRun.workflow_run_id ?? null, baseline_failure_kind: baselineRun.failure_kind ?? null,
          baseline_inputs_match: baselineRun.inputs_digest === candidateRun.inputs_digest,
          baseline_environment_digest: baselineRun.environment_digest ?? null } : {}) });
      } catch (error) { runs.push({ passed: false, failure_kind: error instanceof Error ? error.name : "Error",
        ...(baselineRun ? { baseline_passed: baselineRun.passed === true, baseline_workflow_run_id: baselineRun.workflow_run_id ?? null,
          baseline_failure_kind: baselineRun.failure_kind ?? null, baseline_inputs_match: false,
          baseline_environment_digest: baselineRun.environment_digest ?? null } : {}) }); }
    }
    const passed = stage === "signoff" || runs.length > 0 && runs.every(item => item.passed === true && item.baseline_inputs_match !== false);
    const environmentDigest = stableDigest({ evaluator: "craft-read-only-workflow-evaluator.v1", definition_digest: procedure.definition_digest,
      project_id: effectiveProjectId, stage, case_set_ref: caseSet?.case_set_ref ?? null,
      case_environment_digests: runs.map(item => ({ candidate: item.environment_digest ?? null, baseline: item.baseline_environment_digest ?? null })), baseline_version: dispatch.baseline_version ?? null });
    const metadata: JsonObject = { experience_evaluation_dispatch_id: id, procedure_id: procedure.id, procedure_version: procedure.version,
      definition_digest: procedure.definition_digest, baseline_version: dispatch.baseline_version ?? null, stage,
      ...(routes.length ? { procedure_definition_digest: procedure.definition_digest, ...routes[0] } : {}),
      evaluation_contract_digest: evaluationContractDigest,
      ...(selfAttested ? { attestation_mode: "local_self_attested", independent_of_training: false } : {}),
      status: passed ? "passed" : "failed", evaluator_ref: selfAttested ? "local:self-attested" : "craft-read-only-workflow-evaluator.v1", environment_digest: environmentDigest,
      workflow_run_ids: runs.flatMap(item => typeof item.workflow_run_id === "string" ? [item.workflow_run_id] : []),
      baseline_workflow_run_ids: runs.flatMap(item => typeof item.baseline_workflow_run_id === "string" ? [item.baseline_workflow_run_id] : []),
      case_count: runs.length, case_results_digest: stableDigest(runs.map(item => ({ passed: item.passed === true, failure_kind: item.failure_kind ?? null,
        baseline_passed: item.baseline_passed ?? null, baseline_failure_kind: item.baseline_failure_kind ?? null,
        baseline_inputs_match: item.baseline_inputs_match ?? null }))) };
    if (stage === "held_out") { metadata.held_out_set_ref = caseSet!.case_set_ref; metadata.independent_of_training = !selfAttested; }
    if (stage === "signoff") metadata.signoff_policy_ref = evaluation.signoff_policy_ref;
    const evidenceId = `experience_eval_evidence_${stableDigest({ dispatch: id, metadata }).slice(-20)}`;
    const evidence = recordEvidence({ evidence_id: evidenceId, source_type: "program", confidence: "confirmed",
      claim: `Pinned Experience ${stage} evaluation ${passed ? "passed" : "failed"}.`, metadata });
    return this.result({ ...args, dispatch_id: id, evidence_ids: [String(evidence.id)] }, gate);
  }

  private readScenarioEvaluation(projectId: string, scenarioKey: string): ReturnType<typeof validateScenarioEvaluation> | null {
    let directory: string;
    try { directory = projectExperienceDirectory(this.store, `project:${projectId}`); }
    catch (error) {
      if (error instanceof Error && error.message.includes("not registered")) return null;
      throw error;
    }
    const path = join(directory, "experience-scenarios.json");
    try {
      for (const entry of [dirname(directory), directory, path]) {
        if (lstatSync(entry).isSymbolicLink()) throw new Error("Experience scenario catalog must not use symbolic links");
      }
      if (lstatSync(path).size > 16_384) throw new Error("Experience scenario catalog exceeds 16384 bytes");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw error;
    }
    const parsed: unknown = JSON.parse(readFileSync(path, "utf8"));
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("Experience scenario catalog is invalid");
    const catalog = parsed as JsonObject;
    if (catalog.schema !== "craft.experience-scenario-catalog.v1" || !Array.isArray(catalog.scenarios) || catalog.scenarios.length > 64) throw new Error("Experience scenario catalog is invalid");
    const matches = catalog.scenarios.filter(item => item && typeof item === "object" && !Array.isArray(item) && (item as JsonObject).scenario_key === scenarioKey) as JsonObject[];
    if (!matches.length) return null;
    if (matches.length !== 1) throw new Error("Experience scenario key is ambiguous in the catalog");
    return matches[0]!.evaluation === undefined ? null : validateScenarioEvaluation(matches[0]!.evaluation);
  }

  dispatch(args: JsonObject): JsonObject {
    return this.store.transaction(() => this.createDispatch(args));
  }

  private createDispatch(args: JsonObject): JsonObject {
    const procedure = this.store.get("experience_procedure", text(args.procedure_id, "procedure_id"));
    if (retiredForEvaluation(this.store, procedure)) throw new Error("Experience scenario is retired; candidate cannot be evaluated");
    if (procedure.lifecycle !== "candidate" || procedure.routeable === true) throw new Error("Only an unpublished candidate can enter automatic evaluation");
    const completed = Array.isArray(procedure.completed_gates) ? procedure.completed_gates.map(String) : [];
    const stage = STAGES.find(item => !completed.includes(item));
    if (!stage) throw new Error("Experience candidate has no remaining evaluation stage");
    const workItem = procedure.provenance === "explicit_trace_distillation"
      ? this.workItems.assertDispatchClaim(args, stage, procedure) : null;
    const current = currentForEvaluation(this.store, String(procedure.id));
    const identity = { procedure_id: procedure.id, procedure_version: procedure.version, definition_digest: procedure.definition_digest,
      stage, baseline_version: current?.version ?? null, scenario_signature: procedure.scenario_signature, content_free: true,
      trace_id: `experience-learning:${stableDigest({ procedure_id: procedure.id, definition_digest: procedure.definition_digest, stage, baseline_version: current?.version ?? null }).slice(-20)}`,
      ...(workItem ? { learning_work_item_id: workItem.id, lease_token_digest: stableDigest(args.lease_token) } : {}),
      automatic_evaluator_supported: procedure.procedure_kind === "workflow" };
    const id = String(args.dispatch_id ?? `experience_evaluation_dispatch_${stableDigest(identity).slice(-20)}`);
    const prior = this.store.find("experience_evaluation_dispatch", id);
    if (prior) {
      if (prior.identity_digest !== stableDigest(identity)) throw new Error("Experience evaluation dispatch idempotency conflict");
      if (workItem) this.workItems.attachEvaluationDispatch({ ...args, work_item_id: workItem.id, dispatch_id: id });
      return { dispatch: prior, idempotent: true };
    }
    const dispatch = this.store.create("experience_evaluation_dispatch", id, { ...identity, identity_digest: stableDigest(identity), status: "awaiting_adapter" });
    if (workItem) this.workItems.attachEvaluationDispatch({ ...args, work_item_id: workItem.id, dispatch_id: id });
    this.store.appendEvent(`experience:${procedure.id}`, "experience.evaluation_dispatched", { dispatch_id: id, stage, trace_id: dispatch.trace_id, procedure_version: procedure.version, definition_digest: procedure.definition_digest });
    return { dispatch, idempotent: false };
  }

  result(args: JsonObject, gate: (input: JsonObject) => JsonObject): JsonObject {
    return this.store.transaction(() => this.applyResult(args, gate));
  }

  private applyResult(args: JsonObject, gate: (input: JsonObject) => JsonObject): JsonObject {
    const id = text(args.dispatch_id, "dispatch_id");
    const dispatch = this.store.get("experience_evaluation_dispatch", id);
    if (dispatch.status !== "awaiting_adapter") {
      const replayEvidence = Array.isArray(args.evidence_ids) ? [...new Set(args.evidence_ids.map(value => text(value, "evidence_ids")))].sort() : [];
      const replayBinding = { evidence_ids: replayEvidence, evaluation_contract_id: args.evaluation_contract_id ?? null, evaluation_id: args.evaluation_id ?? null };
      const savedBinding = { evidence_ids: dispatch.evidence_ids, evaluation_contract_id: dispatch.evaluation_contract_id ?? null, evaluation_id: dispatch.evaluation_id ?? null };
      if (!["passed", "failed"].includes(String(dispatch.status)) || stableDigest(replayBinding) !== stableDigest(savedBinding)) throw new Error("Experience evaluation dispatch is already resolved with different evidence");
      const procedure = this.store.get("experience_procedure", String(dispatch.procedure_id));
      const recordedGate = this.store.get("experience_procedure_gate", String(dispatch.gate_id));
      return { dispatch, gate: recordedGate, procedure, next_dispatch: null,
        current: dispatch.stage === "canary" && dispatch.status === "passed" ? activeProcedure(this.store, String(procedure.id)) : null, idempotent: true };
    }
    this.assertDispatchLease(dispatch, args);
    const procedure = this.store.get("experience_procedure", String(dispatch.procedure_id), Number(dispatch.procedure_version));
    if (belongsToRetiredScenario(this.store, procedure)) throw new Error("Experience scenario is retired; evaluation result cannot qualify");
    if (procedure.definition_digest !== dispatch.definition_digest) throw new Error("Experience evaluation candidate definition drifted");
    if (!Array.isArray(args.evidence_ids) || args.evidence_ids.length === 0 || args.evidence_ids.length > 20) throw new Error("evidence_ids must contain between 1 and 20 values");
    const evidenceIds = [...new Set(args.evidence_ids.map(value => text(value, "evidence_ids")))].sort();
    if (evidenceIds.length !== args.evidence_ids.length) throw new Error("evidence_ids must be unique");
    for (const evidenceId of evidenceIds) {
      const evidence = this.store.get("evidence", evidenceId);
      const metadata = evidence.metadata as JsonObject | undefined;
      if (evidence.record_origin !== "experience_evaluator" || evidence.source_type !== "program"
        || evidence.confidence !== "confirmed" || metadata?.experience_evaluation_dispatch_id !== id
        || metadata.procedure_id !== procedure.id || metadata.procedure_version !== procedure.version || metadata.definition_digest !== procedure.definition_digest
        || metadata.baseline_version !== dispatch.baseline_version || metadata.stage !== dispatch.stage || !["passed", "failed"].includes(String(metadata.status))
        || typeof metadata.evaluator_ref !== "string" || typeof metadata.environment_digest !== "string") {
        throw new Error("Experience evaluation Evidence is not confirmed and bound to this dispatch");
      }
      if (dispatch.stage === "held_out" && (typeof metadata.held_out_set_ref !== "string" || !metadata.held_out_set_ref
        || metadata.attestation_mode !== "local_self_attested" && metadata.independent_of_training !== true)) throw new Error("Held-out gate requires a pinned independent case set");
      if (dispatch.stage === "signoff" && metadata.signoff_policy_ref !== AUTOMATIC_SIGNOFF_POLICY) throw new Error("Signoff gate requires the configured automatic policy Evidence");
    }
    if (dispatch.stage === "canary") {
      const current = activeProcedure(this.store, String(procedure.id));
      if ((current?.version ?? null) !== (dispatch.baseline_version ?? null)) throw new Error("Canary baseline changed after this dispatch was created");
    }
    const passed = evidenceIds.every(id => (this.store.get("evidence", id).metadata as JsonObject).status === "passed");
    const selfAttested = evidenceIds.every(id => (this.store.get("evidence", id).metadata as JsonObject).attestation_mode === "local_self_attested");
    const evaluationContractId = typeof args.evaluation_contract_id === "string" ? text(args.evaluation_contract_id, "evaluation_contract_id") : undefined;
    const evaluationId = typeof args.evaluation_id === "string" ? text(args.evaluation_id, "evaluation_id") : undefined;
    if (dispatch.stage === "held_out" && passed && !selfAttested && (!evaluationContractId || !evaluationId)) throw new Error("Held-out Procedure promotion requires a trusted task-effect Evaluation Contract result");
    if (dispatch.learning_work_item_id && dispatch.stage === "held_out" && passed && !selfAttested) {
      const item = this.store.get("experience_learning_work_item", String(dispatch.learning_work_item_id));
      const contractRef = item.evaluation_contract_ref as JsonObject | null;
      if (!contractRef || contractRef.id !== evaluationContractId) throw new Error("Held-out result must use the Learning Work Item's pre-bound Evaluation Contract");
    }
    const gateResult = gate({ procedure_id: procedure.id, stage: dispatch.stage, passed, verdict: passed ? "adapter_evaluated_pass" : "adapter_evaluated_fail",
      evidence_ids: evidenceIds, expected_version: procedure.version,
      ...(evaluationContractId ? { evaluation_contract_id: evaluationContractId } : {}), ...(evaluationId ? { evaluation_id: evaluationId } : {}),
      gate_id: `experience_auto_gate_${stableDigest({ dispatch: id, evidenceIds, passed, evaluationContractId: evaluationContractId ?? null, evaluationId: evaluationId ?? null }).slice(-20)}` });
    const savedDispatch = this.store.save("experience_evaluation_dispatch", id, { ...payload(dispatch), status: passed ? "passed" : "failed", evidence_ids: evidenceIds,
      evaluation_contract_id: evaluationContractId ?? null, evaluation_id: evaluationId ?? null, gate_id: (gateResult.gate as JsonObject).id });
    const learningWorkItem = typeof dispatch.learning_work_item_id === "string"
      ? (passed ? this.workItems.advanceInTransaction({ ...args, work_item_id: dispatch.learning_work_item_id, gate_id: (gateResult.gate as JsonObject).id })
        : this.workItems.failFromGate({ ...args, work_item_id: dispatch.learning_work_item_id, gate_id: (gateResult.gate as JsonObject).id }))
      : null;
    const next = passed && dispatch.stage !== "canary" && !dispatch.learning_work_item_id ? this.dispatch({ procedure_id: procedure.id }) : null;
    const updated = gateResult.procedure as JsonObject;
    this.store.appendEvent(`experience:${procedure.id}`, "experience.evaluation_result_recorded", { dispatch_id: id, gate_id: (gateResult.gate as JsonObject).id, stage: dispatch.stage, status: passed ? "passed" : "failed", evidence_ids: evidenceIds, trace_id: dispatch.trace_id });
    return { dispatch: savedDispatch, gate: gateResult.gate, procedure: updated, next_dispatch: next?.dispatch ?? null,
      ...(learningWorkItem ? { learning_work_item: learningWorkItem.work_item } : {}),
      current: dispatch.stage === "canary" && passed ? activeProcedure(this.store, String(procedure.id)) : null, idempotent: false };
  }

  private assertDispatchLease(dispatch: JsonObject, args: JsonObject): void {
    if (typeof dispatch.learning_work_item_id !== "string") return;
    const item = this.store.get("experience_learning_work_item", dispatch.learning_work_item_id);
    const active = item.active_dispatch_ref as JsonObject | null | undefined;
    if (item.status !== "processing" || args.worker_id !== item.lease_owner || typeof args.lease_token !== "string"
      || args.lease_token !== item.lease_token || stableDigest(args.lease_token) !== dispatch.lease_token_digest
      || active?.id !== dispatch.id || typeof item.lease_expires_at !== "string" || !Number.isFinite(Date.parse(item.lease_expires_at))
      || Date.parse(item.lease_expires_at) <= (typeof args.now === "string" ? Date.parse(args.now) : Date.now())) throw new Error("Experience evaluation dispatch requires its active Work Item lease");
  }
}
