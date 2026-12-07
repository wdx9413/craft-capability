import { scriptReferenceStatus } from "./script-reference.ts";
import { ProcedureDefinitionStore, procedureDefinitionRef } from "./procedure-definition.ts";
import { observeOperation } from 'craft-common-log/index';
/**
 * The Experience read side: routeable Procedures and explicitly non-executable,
 * same-project Runbook candidates are the only Experience material eligible for Context.
 *
 * This is the constraint that shapes the whole file, and it is not a policy choice — it is what
 * the ledger's data model permits. `compile` stores
 * `hypothesis_digest` / `applicability_digest` / `counterexample_digest` and records
 * `content_free: true`; the prose a compiler wrote is **never persisted**. Every pattern also
 * carries `status: "diagnostic_only"` and `execution_visible: false`, and `craft_experience_ledger_compile`
 * says of itself: *"execution Hosts never receive it directly."*
 *
 * Diagnostic patterns remain in the Experience ledger for maintenance, evaluation and
 * reconsideration. They are not Context: a model must not mistake a partial diagnosis for a
 * reusable procedure. A procedure becomes usable Context only after shadow, held-out,
 * signoff and canary gates make it routeable.
 */
import type { ContextRequest, ContextContribution, ContextContributionProvider } from 'craft-common-base/capability-protocol';
import { contextFeedbackWeights } from "./context-feedback-weight.ts";
import { experienceGatePenalty } from "./gate-signals.ts";
import type { CraftStore, JsonObject } from 'craft-common-store-local/store';
import { scopeAllows, scopeEnvelope, type ScopeAccess } from 'craft-common-base/scope-policy';
import { activeProcedure, programMemoryProcedureVisible } from "./procedure-release.ts";
import { retrievalTerms } from 'craft-common-base/retrieval-terms';
import { contextAssetMatches, contextAssetRef } from 'craft-common-base/context-assets';
import { stableDigest } from 'craft-common-base/digest';
import { randomUUID } from 'node:crypto';

/** Tokenize a query the same way `ContextResolutionKernel.resolve` does, so matching agrees. */
function terms(query: string): string[] {
  return retrievalTerms(query);
}

function recordScope(value: unknown): { kind: string; id: string } {
  const [kind, ...rest] = String(value).split(":");
  return { kind, id: rest.join(":") };
}

function scopeKey(scope: { kind: string; id: string }): string {
  return scope.id.startsWith(`${scope.kind}:`) ? scope.id : `${scope.kind}:${scope.id}`;
}

function matchesScope(stored: unknown, scope: { kind: string; id: string }): boolean {
  return stored === scopeKey(scope) || stored === `${scope.kind}:${scope.id}`;
}

export type InsightSourceVerifier = (source: JsonObject, scope: string) => Promise<"current" | "changed" | "unavailable" | "unknown">;
export type ForeignInsightVerifier = (challenge: JsonObject) => Promise<JsonObject>;

export class ExperienceContribution implements ContextContributionProvider {
  readonly member = "experience" as const;
  readonly store: CraftStore;
  readonly verifyInsightSource?: InsightSourceVerifier;
  readonly verifyForeignInsight?: ForeignInsightVerifier;
  constructor(store: CraftStore, verifyInsightSource?: InsightSourceVerifier, verifyForeignInsight?: ForeignInsightVerifier) {
    this.store = store; this.verifyInsightSource = verifyInsightSource; this.verifyForeignInsight = verifyForeignInsight;
  }

  /**
   * Select routeable Procedures and same-project advisory Runbooks that match this decision point.
   *
   * Matching is deliberately scoped and bounded. Experience is a Context member alongside
   * Knowledge and Memory, but it never reads an unscoped legacy record or a diagnostic pattern.
   */
  async contribute(request: ContextRequest & { program_memory_scope_id?: string }): Promise<ContextContribution> {
    return observeOperation(this.store, "experience", "contribute", request, () => this.readContribution(request));
  }

  private async readContribution(request: ContextRequest & { program_memory_scope_id?: string }): Promise<ContextContribution> {
    const wanted = terms(request.query);
    const scopes = request.scope_stack ?? [{ kind: request.scope_kind, id: request.scope_id }];
    const access: ScopeAccess = { principal_id: request.principal_id, principal_ids: request.principal_ids, tenant_id: request.tenant_id, purpose: request.cognitive_purpose };
    const allowedMetadata = (selectedScopes: typeof scopes) => (metadata: JsonObject) => {
      try { return selectedScopes.some(scope => matchesScope(metadata.scope, scope)) && scopeAllows(scopeEnvelope(metadata.scope_envelope, recordScope(metadata.scope)), access); } catch { return false; }
    };
    // Filter the complete collection before applying the candidate cap. Store.list
    // still scans all records; unrelated projects must not consume this scope's budget.
    // A self-evolved procedure only applies within the domain it was evaluated
    // in. When the caller names a domain, untagged and other-domain procedures
    // are excluded so a coding lesson cannot steer a quant or writing task.
    const domainOf = (procedure: JsonObject): string | null => {
      const signature = procedure.scenario_signature as JsonObject | undefined;
      return typeof signature?.domain === "string" ? signature.domain : null;
    };
    const scoped = this.store.listScoped("experience_procedure", scopes, 10_001, procedure =>
      procedure.insight_conflict !== true && scopes.some(scope => matchesScope(procedure.scope, scope))
      && scopeAllows(scopeEnvelope(procedure.scope_envelope, recordScope(procedure.scope)), access)
      && programMemoryProcedureVisible(this.store, procedure, request.program_memory_scope_id)
      && (request.domain === undefined ? domainOf(procedure) === null : domainOf(procedure) === request.domain), undefined, { metadataPredicate: allowedMetadata(scopes) });
    const hasDraft = this.store.listScoped("experience_graph_draft", scopes, 1, draft =>
      scopes.some(scope => matchesScope(draft.scope, scope))
      && scopeAllows(scopeEnvelope(draft.scope_envelope, recordScope(draft.scope)), access), undefined, { metadataPredicate: allowedMetadata(scopes) }).length > 0;
    const eligible = scoped.map(latest => activeProcedure(this.store, String(latest.id))).filter((item): item is JsonObject =>
      item !== null && programMemoryProcedureVisible(this.store, item, request.program_memory_scope_id));
    if (eligible.length > 10_000) throw new Error("Experience candidate budget exceeded; narrow the scope stack");
    const descriptions = new Map(eligible.map(procedure => [String(procedure.id), this.describe(procedure)]));
    const feedback = contextFeedbackWeights(this.store, "experience", eligible.map(procedure => String(procedure.id)));
    const gatePenalty = experienceGatePenalty(this.store, eligible.map(procedure => String(procedure.id)));
    const isRequired = (procedure: JsonObject) => (request.required_refs ?? []).some(ref => {
      const description = descriptions.get(String(procedure.id));
      return Boolean(description && contextAssetMatches(ref, contextAssetRef("experience", description, description.scope as JsonObject)));
    });
    const procedures = eligible
      .map((procedure) => {
        const weight = feedback.get(String(procedure.id))!.weight * gatePenalty.get(String(procedure.id))!;
        const score = wanted.reduce((sum, term) => sum + Number(String(descriptions.get(String(procedure.id))!.retrieval_text).toLowerCase().includes(term)), 0);
        return { procedure, weight, score: (score + Number(request.candidate_mode === true)) * weight };
      })
      .filter((candidate) => candidate.score > 0)
      .sort((left, right) => Number(isRequired(right.procedure)) - Number(isRequired(left.procedure)) || right.score - left.score || String(left.procedure.id).localeCompare(String(right.procedure.id)));

    const selected: Array<{ item: JsonObject; reference: string }> = procedures
      .map((candidate) => ({ item: { ...descriptions.get(String(candidate.procedure.id))!, ranking_weight: candidate.weight },
        reference: `procedure:${String(candidate.procedure.id)}@${Number(candidate.procedure.version)}` }));
    // One-task Runbooks are useful only as explicitly labeled advice, never as
    // executable Procedure pointers. Keep them inside the exact project scope.
    const projectScopes = scopes.filter(scope => scope.kind === "project" || scope.kind === "global");
    const runbookPage = projectScopes.length ? this.store.listScoped("experience_procedure", projectScopes, 101, procedure =>
      procedure.runbook_candidate === true && procedure.lifecycle === "candidate" && procedure.routeable !== true
      && projectScopes.some(scope => matchesScope(procedure.scope, scope))
      && scopeAllows(scopeEnvelope(procedure.scope_envelope, recordScope(procedure.scope)), access)
      && (request.domain === undefined || procedure.domain === request.domain), undefined, { metadataPredicate: allowedMetadata(projectScopes) }) : [];
    const runbookPartial = runbookPage.length > 100;
    const runbooks = runbookPage.slice(0, 100);
    for (const procedure of runbooks) {
      const ref = procedure.content_ref;
      if (!ref || typeof ref !== "object") continue;
      const content = this.store.contentStore.readCompatSync(ref as never);
      const retrievalText = `${String(procedure.title)} ${String(procedure.applies_when)} ${String(procedure.pitfall)} ${String(procedure.correct_method)}`;
      const score = wanted.reduce((sum, term) => sum + Number(retrievalText.toLowerCase().includes(term)), 0);
      if (!score) continue;
      const item: JsonObject = { kind: "experience_runbook_candidate", status: "待验证", executable: false, routeable: false,
        scope: recordScope(procedure.scope), provenance: procedure.provenance, procedure_id: String(procedure.id), procedure_version: Number(procedure.version), title: String(procedure.title),
        retrieval_text: retrievalText, body: String(content.body), ...(procedure.observation_id ? { source_observation_id: String(procedure.observation_id) } : {}),
        source_evidence_ids: procedure.evidence_ids, ...(procedure.source_ref ? { source_ref: procedure.source_ref,
          ...(typeof (procedure.source_ref as JsonObject).path === "string" && typeof (procedure.source_ref as JsonObject).digest === "string"
            ? { source_status: scriptReferenceStatus(procedure.source_ref as JsonObject) } : {}) } : {}), ...(procedure.script_ref ? { script_ref: procedure.script_ref, script_status: scriptReferenceStatus(procedure.script_ref as JsonObject) } : {}), score };
      selected.push({ item, reference: `runbook-candidate:${String(procedure.id)}@${Number(procedure.version)}` });
    }
    const insightPage = projectScopes.length ? this.store.listScoped("experience_procedure", projectScopes, 101, procedure =>
      procedure.experience_insight_candidate === true && procedure.lifecycle === "candidate" && procedure.routeable === false
      && projectScopes.some(scope => matchesScope(procedure.scope, scope))
      && scopeAllows(scopeEnvelope(procedure.scope_envelope, recordScope(procedure.scope)), access)
      && (request.domain === undefined || procedure.domain == null || procedure.domain === request.domain), undefined,
      { metadataPredicate: allowedMetadata(projectScopes) }) : [];
    const insightPartial = insightPage.length > 100;
    const unavailableSources: JsonObject[] = [];
    const conflictPage = projectScopes.length ? this.store.listScoped("experience_procedure", projectScopes, 101, record =>
      record.insight_conflict === true && (record.lifecycle === "unresolved" || record.lifecycle === "resolved") && projectScopes.some(scope => matchesScope(record.scope, scope))
      && Array.isArray(record.refs) && record.refs.length === 2 && record.refs.every((ref: unknown) => {
        if (!ref || typeof ref !== "object" || Array.isArray(ref) || typeof (ref as JsonObject).id !== "string") return false;
        try {
          const origin = this.store.findMetadata("experience_procedure", String((ref as JsonObject).id));
          return Boolean(origin && origin.scope === record.scope && scopeAllows(scopeEnvelope(origin.scope_envelope, recordScope(origin.scope)), access));
        } catch { return false; }
      }) && (record.lifecycle !== "resolved" || !Array.isArray(record.resolution_refs) || record.resolution_refs.length !== 2
        || record.resolution_refs.some((ref: unknown) => {
          if (!ref || typeof ref !== "object" || Array.isArray(ref) || typeof (ref as JsonObject).id !== "string") return true;
          try {
            const origin = this.store.findMetadata("experience_procedure", String((ref as JsonObject).id));
            return !origin || origin.version !== (ref as JsonObject).version || origin.lifecycle !== "candidate";
          } catch { return true; }
        })), undefined, { metadataPredicate: allowedMetadata(projectScopes) }) : [];
    const conflictPartial = conflictPage.length > 100;
    const insights = conflictPartial ? [] : insightPage.slice(0, 100);
    const conflictStatuses = new Map<string, "unresolved" | "needs_revalidation" | "possible_conflict">();
    const conflictClues = new Map<string, JsonObject>();
    const conflictVerificationDeadline = Date.now() + 300;
    for (const conflict of conflictPage.slice(0, 100)) {
      if (!Array.isArray(conflict.refs) || conflict.refs.length !== 2 || typeof conflict.scope !== "string") continue;
      const refs = conflict.lifecycle === "resolved" && Array.isArray(conflict.resolution_refs) && conflict.resolution_refs.length === 2
        ? conflict.resolution_refs as JsonObject[] : conflict.refs as JsonObject[];
      if (refs.some(ref => !ref || typeof ref.id !== "string" || !Number.isSafeInteger(ref.version))) continue;
      try {
        const metadata = refs.map(ref => this.store.findMetadata("experience_procedure", String(ref.id)));
        if (metadata.some(origin => !origin || origin.scope !== conflict.scope || !scopeAllows(scopeEnvelope(origin.scope_envelope, recordScope(origin.scope)), access))) continue;
        const origins = refs.map(ref => this.store.find("experience_procedure", String(ref.id)));
        if (origins.some((origin, index) => !origin || origin.version !== metadata[index]!.version || origin.scope !== conflict.scope || !scopeAllows(scopeEnvelope(origin.scope_envelope, recordScope(origin.scope)), access))) continue;
        const needsReview = origins.some((origin, index) => origin!.version !== refs[index]!.version || origin!.lifecycle !== "candidate" || origin!.experience_insight_candidate !== true);
        if (conflict.lifecycle === "resolved" && !needsReview) continue;
        let clue: JsonObject | undefined;
        if (!needsReview && conflict.provenance === "model_inferred" && this.verifyInsightSource && Date.now() < conflictVerificationDeadline && typeof conflict.reason === "string" && typeof conflict.applies_when === "string") {
          const verifier = this.verifyInsightSource;
          let timer: ReturnType<typeof setTimeout> | undefined;
          const states = await Promise.race([Promise.all(origins.map(origin => verifier(origin!.source_ref as JsonObject, String(conflict.scope)))),
            new Promise<string[]>(resolve => { timer = setTimeout(() => resolve([]), Math.max(0, conflictVerificationDeadline - Date.now())); })]).finally(() => { if (timer) clearTimeout(timer); });
          if (states.length === 2 && states.every(state => state === "current")) clue = { conflict_id: conflict.id, conflict_version: conflict.version };
        }
        for (const origin of origins) {
          const id = String(origin!.id), existing = conflictStatuses.get(id);
          const status = needsReview || conflict.provenance === "model_inferred" && !clue ? "needs_revalidation" : conflict.provenance === "model_inferred" ? "possible_conflict" : "unresolved";
          conflictStatuses.set(id, existing === "unresolved" ? existing : status);
          if (clue) conflictClues.set(id, clue);
        }
      } catch { /* Inaccessible counterparts must not disclose their presence. */ }
    }
    const foreignVerificationDeadline = Date.now() + 5_000;
    for (const procedure of insights) {
      const retrievalText = [procedure.title, procedure.applies_when, procedure.insight].map(value => String(value ?? "")).join(" ");
      const score = wanted.reduce((sum, term) => sum + Number(retrievalText.toLowerCase().includes(term)), 0);
      if (!score) continue;
      const source = procedure.source_ref as JsonObject | undefined;
      let sourceStatus = "unknown";
      if (source && typeof source.path === "string" && typeof source.digest === "string") sourceStatus = scriptReferenceStatus(source);
      else if (source?.kind === "project_insight_candidate") {
        try {
          const sourceProjectAllowed = typeof source.project_scope_id === "string" && request.scope_kind === "project"
            && scopeKey({ kind: request.scope_kind, id: request.scope_id }) === source.project_scope_id;
          if (!sourceProjectAllowed) {
            const nonce = randomUUID();
            const challenge = { nonce, project_scope_id: source.project_scope_id, procedure_id: source.procedure_id, version: source.version, digest: source.digest,
              requesting_scope_id: scopeKey({ kind: request.scope_kind, id: request.scope_id }), global_id: procedure.id,
              global_version: procedure.version, global_digest: stableDigest(procedure), source_ref_digest: stableDigest(source) };
            const remaining = foreignVerificationDeadline - Date.now();
            let answer: JsonObject | undefined;
            if (remaining > 0 && this.verifyForeignInsight) {
              let cancelTimeout = () => {};
              try { answer = await Promise.race([this.verifyForeignInsight(challenge),
                new Promise<undefined>(resolve => { const timer = setTimeout(resolve, remaining); cancelTimeout = () => clearTimeout(timer); })]); }
              finally { cancelTimeout(); }
            }
            sourceStatus = answer?.nonce === nonce && answer.challenge_digest === stableDigest(challenge)
              && ["current", "changed", "caller_declared"].includes(String(answer.status)) ? String(answer.status) : "unavailable";
          } else {
            const origin = typeof source.procedure_id === "string" ? this.store.find("experience_procedure", source.procedure_id) : null;
            if (!origin) sourceStatus = "unavailable";
            else if (origin.scope !== source.project_scope_id || origin.version !== source.version || origin.lifecycle !== "candidate"
              || stableDigest(origin) !== source.digest) sourceStatus = "changed";
            else if (origin.provenance === "caller_declared" && (origin.source_ref as JsonObject | undefined)?.kind === "caller_declared")
              sourceStatus = "caller_declared";
            else if (this.verifyInsightSource && origin.source_ref && typeof origin.source_ref === "object")
              sourceStatus = await this.verifyInsightSource(origin.source_ref as JsonObject, String(origin.scope));
            else sourceStatus = "unavailable";
          }
          if (sourceStatus === "unknown") sourceStatus = "unavailable";
        } catch { sourceStatus = "unavailable"; }
      }
      else if (source?.kind === "verified_host_archive") {
        try { sourceStatus = this.verifyInsightSource ? await this.verifyInsightSource(source, String(procedure.scope)) : "unavailable"; }
        catch { sourceStatus = "unavailable"; }
        if (sourceStatus === "unknown") sourceStatus = "unavailable";
      }
      if (sourceStatus === "changed" || sourceStatus === "unavailable") {
        unavailableSources.push({ procedure_id: String(procedure.id), procedure_version: Number(procedure.version), source_status: sourceStatus });
        continue;
      }
      let projectedSource: JsonObject | null = source ?? null;
      if (source?.kind === "project_insight_candidate" && (request.scope_kind !== "project"
        || scopeKey({ kind: request.scope_kind, id: request.scope_id }) !== source.project_scope_id)) {
        projectedSource = { kind: "project_insight_candidate" };
      }
      if (source?.kind === "verified_host_archive" && Array.isArray(source.related_sources)) {
        const { related_sources: references, ...anchor } = source;
        projectedSource = { ...anchor, related_sources_count: references.length, related_sources_digest: stableDigest(references) };
      }
      const item: JsonObject = { kind: "experience_insight_candidate", status: "待验证", executable: false, routeable: false,
        scope: recordScope(procedure.scope), procedure_id: String(procedure.id), procedure_version: Number(procedure.version),
        title: procedure.title, applies_when: procedure.applies_when, insight: procedure.insight, uncertainty: procedure.uncertainty,
        retrieval_text: retrievalText, source_ref: projectedSource, source_evidence_ids: procedure.evidence_ids ?? [],
        ...(conflictStatuses.has(String(procedure.id)) ? { conflict_status: conflictStatuses.get(String(procedure.id)) } : {}),
        ...(conflictClues.has(String(procedure.id)) ? { conflict_clue: conflictClues.get(String(procedure.id)) } : {}),
        source_status: sourceStatus, score };
      selected.push({ item, reference: `insight-candidate:${String(procedure.id)}@${Number(procedure.version)}` });
    }
    const items: JsonObject[] = [];
    let usedChars = 0;
    const selectedReferences: string[] = [];
    for (const candidate of selected) {
      if (items.length >= request.max_items) break;
      const size = JSON.stringify(candidate.item).length;
      // The budget is respected by stopping, not by truncating an item: a partial reference would
      // be a reference that does not resolve.
      if (usedChars + size > request.max_chars) continue;
      usedChars += size;
      items.push(candidate.item); selectedReferences.push(candidate.reference);
    }

    return {
      member: this.member,
      items,
      // Content-free and reproducible: a digest of what was selected, so replaying the same
      // resolution produces the same receipt without the receipt holding the query.
      receipt_id: `experience_contribution_${selectedReferences.join("+") || "none"}`,
      omitted_count: selected.length - items.length + Number(runbookPartial) + Number(insightPartial) + (conflictPartial ? insightPage.length : 0),
      diagnostics: { scoped_procedure_count: scoped.length, has_draft: hasDraft, routeable_count: eligible.length, candidate_count: scoped.filter(p => p.lifecycle === "candidate").length,
        runbook_candidate_count: runbooks.length, insight_candidate_count: insights.length, unavailable_sources: unavailableSources, partial: runbookPartial || insightPartial || conflictPartial, ...(conflictPartial ? { partial_reason: "insight_conflict_scan_limit" } : runbookPartial ? { partial_reason: "runbook_candidate_scan_limit" } : insightPartial ? { partial_reason: "insight_candidate_scan_limit" } : {}), reason: eligible.length || runbooks.length || insights.length ? items.length ? "recalled_not_bound" : "query_or_budget_not_matched" : scoped.length ? "no_promoted_release" : hasDraft ? "draft_not_submitted" : "no_accessible_procedure_in_scope",
        next_tool: "craft_experience_graph_inspect", next_action: "diagnose", execution_started: false },
    };
  }

  /** The Gate state makes the Procedure projection safe for this bounded Context. */
  private describe(procedure: JsonObject): JsonObject {
    const definition = procedure.procedure_kind === "graph" && procedureDefinitionRef(procedure.definition_ref)
      ? new ProcedureDefinitionStore(this.store).read(procedure.definition_ref).definition : null;
    const control = definition?.graph_control as JsonObject | undefined;
    const routes = Array.isArray(control?.subscenarios) ? (control.subscenarios as JsonObject[]).map(s => ({ id: s.id, title: s.title, entry_id: s.entry_id, exit_id: s.exit_id })) : [];
    // Context has a 1,200-character shared budget. A full Graph entrypoint (including
    // routes, preconditions and input contracts) can exceed that budget by itself, so
    // inject only bounded labels and let graph_inspect resolve the exact route on demand.
    const entrypoints = Array.isArray(procedure.entrypoints)
      ? (procedure.entrypoints as JsonObject[]).slice(0, 8).map(entry => ({
        id: String(entry.id ?? "").slice(0, 80),
        title: String(entry.title ?? entry.id ?? "").slice(0, 100),
      })) : [];
    const routeTitles = routes.slice(0, 8).map(route => String(route.title ?? "").slice(0, 100)).filter(Boolean);
    const title = String(procedure.title).slice(0, 120);
    const trigger = String(procedure.trigger).slice(0, 180);
    return {
      kind: "experience_procedure",
      scope: recordScope(procedure.scope),
      content_version: procedure.content_version ?? (procedure.definition_ref as JsonObject | undefined)?.procedure_version ?? procedure.version,
      procedure_id: String(procedure.id),
      procedure_version: Number(procedure.version),
      procedure_kind: String(procedure.procedure_kind),
      title,
      trigger,
      retrieval_text: [trigger, title, ...entrypoints.map(entry => entry.title), ...routeTitles].join(" ").slice(0, 500),
      ...(entrypoints.length ? { entrypoints } : {}),
      acceptance_ref: String(procedure.acceptance_ref),
      scenario_signature: procedure.scenario_signature,
      content_digest: procedure.content_digest,
      // A Context contribution is a routeable pointer, never an instruction
      // payload.  A Host must explicitly materialize a procedure under its
      // Task/Policy receipt before it can read the checked body or definition.
      definition_digest: procedure.definition_digest ?? null,
      routeable: true,
      ...(procedure.procedure_kind === "prompt" ? {
        usage_mode: "read_only_guidance",
        host_next_step: "read_promoted_prompt_content",
        materialization_tool: "craft_experience_procedure_projection_get",
        materialization_release_channel: "current",
      } : {
        host_next_step: procedure.procedure_kind === "graph" ? "match_graph_then_plan_and_bind" : "select_entry_exit_then_plan_and_bind",
      }),
      execution_started: false,
    };
  }

}
