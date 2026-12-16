import { observeOperation } from 'craft-common-log/index';
/**
 * The governed Knowledge read side.
 *
 * Knowledge is eligible for a Host context only after review.  A search may show a
 * candidate to a person for diagnosis, but a candidate is not an instruction for
 * an execution Host.  Keeping that distinction here prevents an import or a
 * draft Wiki page from silently changing future behaviour.
 */
import type { ContextContribution, ContextContributionProvider, ContextRequest } from 'craft-common-base/capability-protocol';
import type { CraftStore, JsonObject } from 'craft-common-store-local/store';
import { ContextReadGuard, type ContextReadRef } from 'craft-common-store-local/context-access-guard';
import { contentReference } from 'craft-common-store-local/content-store';
import { scopeAllows, scopeEnvelope, sourceAllows, type ScopeAccess } from 'craft-common-base/scope-policy';
import { KeywordRetrievalPort } from 'craft-common-base/keyword-retrieval';
import { retrievalExcerpt } from 'craft-common-base/retrieval-excerpt';
import { contextAssetMatches, contextAssetRef } from 'craft-common-base/context-assets';
import { knowledgeClaimPromotionProofVerified } from "./knowledge-evaluation-provenance.ts";
import { contextFeedbackWeights } from "@craft/capability-memory/context-feedback-weight";
import { createHash } from "node:crypto";
import { constants } from "node:fs";
import fsPromises from "node:fs/promises";
import { dirname, isAbsolute, join, relative, sep } from "node:path";
import { stableDigest } from 'craft-common-base/digest';

const inFlightFileVerifications = new Map<string, Promise<boolean>>();

/** Verify only file-backed ingested documents. Virtual session evidence has no local root. */
async function currentFileDocument(locator: string, document: JsonObject): Promise<boolean> {
  if (typeof document.root_digest !== "string") return false;
  try {
    if ((await fsPromises.lstat(locator)).isSymbolicLink()) return false;
    const root = await fsPromises.realpath(locator);
    if (typeof document.path !== "string") return false;
    const rootStat = await fsPromises.lstat(root);
    const path = document.path === "." ? root : join(root, document.path);
    const resolved = await fsPromises.realpath(path), rel = relative(root, resolved);
    if (rootStat.isFile() ? resolved !== root : !rootStat.isDirectory() || rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) return false;
    let ingestRoot = rootStat.isFile() ? root : dirname(resolved), rootMatches = false;
    for (let depth = 0; depth < 256; depth++) {
      if (stableDigest(ingestRoot) === document.root_digest) { rootMatches = true; break; }
      if (ingestRoot === root) break;
      ingestRoot = dirname(ingestRoot);
    }
    if (!rootMatches) return false;
    const stat = await fsPromises.lstat(path);
    if (stat.isSymbolicLink() || !stat.isFile() || stat.size > 2_000_000) return false;
    const fd = await fsPromises.open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
    try {
      const before = await fd.stat();
      if (!before.isFile() || before.dev !== stat.dev || before.ino !== stat.ino || before.size > 2_000_000) return false;
      const buffer = Buffer.alloc(before.size + 1);
      let offset = 0;
      while (offset < buffer.length) {
        const { bytesRead: count } = await fd.read(buffer, offset, buffer.length - offset, offset);
        if (!count) break;
        offset += count;
      }
      const after = await fd.stat(), current = await fsPromises.lstat(path);
      if (offset !== before.size || after.size !== before.size || after.mtimeMs !== before.mtimeMs || after.ctimeMs !== before.ctimeMs
        || current.isSymbolicLink() || current.dev !== before.dev || current.ino !== before.ino || await fsPromises.realpath(path) !== resolved) return false;
      const body = buffer.subarray(0, offset).toString("utf8").replace(/\r\n/g, "\n");
      return `sha256:${createHash("sha256").update(body).digest("hex")}` === document.content_digest;
    } finally { await fd.close(); }
  } catch { return false; }
}

function sharedFileVerification(locator: string, document: JsonObject): Promise<boolean> | null {
  const key = stableDigest({ locator, path: document.path ?? null, root_digest: document.root_digest ?? null, content_digest: document.content_digest ?? null });
  const existing = inFlightFileVerifications.get(key);
  if (existing) return existing;
  if (inFlightFileVerifications.size >= 64) return null;
  const pending = currentFileDocument(locator, document);
  inFlightFileVerifications.set(key, pending);
  void pending.finally(() => { if (inFlightFileVerifications.get(key) === pending) inFlightFileVerifications.delete(key); });
  return pending;
}

function recordScope(value: unknown): { kind: string; id: string } {
  if (value === "global") return { kind: "global", id: "global" };
  const [kind, ...rest] = String(value).split(":");
  return { kind, id: rest.join(":") };
}

function scopeMatches(claimScope: unknown, request: ContextRequest, projectAliases: readonly string[], scopes: readonly { kind: string; id: string }[]): boolean {
  // Scope ids are stored bare (`<hash>`); a caller may pass the serialized key
  // (`project:<hash>`), and older records may even carry a doubled prefix
  // (`project:project:<hash>`). Normalizing both sides keeps every spelling
  // addressable instead of silently returning zero hits.
  const bare = (value: unknown) => String(value).replace(/^(?:project:)+/u, "");
  const claim = String(claimScope), claimKind = claim.split(":")[0];
  return scopes.some((scope) => scope.kind === claimKind && bare(scope.id) === bare(claim)
      || claim === "global" && scope.kind === "global")
    || request.scope_kind === "project" && projectAliases.includes(claim);
}

function access(request: ContextRequest): ScopeAccess {
  return { principal_id: request.principal_id, principal_ids: request.principal_ids, tenant_id: request.tenant_id, purpose: request.cognitive_purpose };
}

function validAt(value: unknown, now: number): boolean {
  if (value === null || value === undefined) return true;
  if (typeof value !== "string") return false;
  const expiry = Date.parse(value);
  return Number.isFinite(expiry) && expiry >= now;
}

/**
 * Advisory-only freshness for stale records. Strong reviewed knowledge is 1.
 * `expired` decays with how long it has been past `valid_until` (0.5 → 0.1);
 * `stale`/`disputed` sit at a flat low band because their defect is not time.
 * A null score means the record is not advisory and must not be down-weighted.
 */
function advisoryFreshness(claim: JsonObject, now: number): number | null {
  const status = String(claim.status);
  if (status === "stale" || status === "disputed") return 0.3;
  if (status !== "expired") return null;
  const expiry = typeof claim.valid_until === "string" ? Date.parse(claim.valid_until) : Number.NaN;
  if (!Number.isFinite(expiry)) return 0.3;
  const agedDays = Math.max(0, (now - expiry) / 86_400_000);
  return Math.max(0.1, 0.5 - agedDays * 0.01);
}

/** A small, receipt-bearing projection of reviewed evidence-backed claims. */
export class KnowledgeContribution implements ContextContributionProvider {
  readonly member = "knowledge" as const;
  readonly store: CraftStore;
  constructor(store: CraftStore) { this.store = store; }

  async contribute(request: ContextRequest): Promise<ContextContribution> {
    return observeOperation(this.store, "knowledge", "contribute", request, () => this.readContribution(request));
  }

  private async readContribution(request: ContextRequest): Promise<ContextContribution> {
    return this.search(request, false);
  }

  async search(request: ContextRequest, includeCandidates: boolean): Promise<ContextContribution> {
    const now = request.now === undefined ? Date.now() : Date.parse(request.now);
    if (!Number.isFinite(now)) throw new Error("Knowledge Context now must be a valid timestamp");
    // A reviewed claim is not automatically trustworthy merely because its review record
    // exists.  Sources can be revoked after review; Context must fail closed in that case.
    const sources = new Map<string, JsonObject | null>();
    const dependencies = new Map<string, { source: JsonObject; document: JsonObject | null }>();
    const sourceFor = (sourceId: string): JsonObject | null => {
      if (sources.has(sourceId)) return sources.get(sourceId)!;
      const source = this.store.find("knowledge_source", sourceId);
      if (sources.size < 10_001) sources.set(sourceId, source);
      return source;
    };
    const aliases = request.scope_kind === "project"
      ? this.store.list("scope_alias", 10_001, (alias) => alias.status === "active" && JSON.stringify(alias.scope) === JSON.stringify({ kind: "project", id: request.scope_id }))
      : [];
    const pathIdentity = request.scope_kind === "project" && /^project:[a-f0-9]{64}$/u.test(request.scope_id);
    const projectAliases = pathIdentity ? [] : aliases.map(alias => `project:${String(alias.alias)}`);
    const scopes = (request.scope_stack ?? [{ kind: request.scope_kind, id: request.scope_id }])
      .filter(scope => !pathIdentity || scope.kind !== "project" || scope.id === request.scope_id);
    if (projectAliases.length > 10_000) throw new Error("Knowledge candidate budget exceeded; narrow project aliases");
    // SQL scope selection and metadata predicates precede content hydration.
    const eligible = this.store.listScoped("knowledge_claim", [...scopes, ...projectAliases.map(alias => recordScope(alias))], 10_001, (claim) => {
        const applicability = recordScope(claim.scope);
        if (!scopeMatches(claim.scope, request, projectAliases, scopes) || !scopeAllows(scopeEnvelope(claim.scope_envelope, applicability), access(request))
          || claim.sensitivity === "restricted" && request.allow_restricted !== true) return false;
        // A stale advisory is any non-reviewed lifecycle exit (expired/stale/disputed)
        // read only when the caller explicitly opts in. It is never strong context:
        // it still requires a governed source and a live promotion-proof record is
        // NOT required, because the whole point is that the old proof no longer holds.
        const staleAdvisory = request.include_stale === true
          && ["expired", "stale", "disputed"].includes(String(claim.status));
        if (staleAdvisory) {
          const advisorySourceId = typeof claim.source_id === "string" ? claim.source_id : null;
          if (!advisorySourceId) return false;
          const advisorySource = sourceFor(advisorySourceId);
          if (!advisorySource || !sourceAllows(advisorySource, access(request))) return false;
          if (request.source_ids?.length && !request.source_ids.includes(advisorySourceId)) return false;
          dependencies.set(String(claim.id), { source: advisorySource,
            document: claim.document_id ? this.store.find("knowledge_document", String(claim.document_id)) : null });
          return true;
        }
        if ((claim.status !== "reviewed" && !(includeCandidates && claim.status === "candidate"))
          || claim.status === "reviewed" && !knowledgeClaimPromotionProofVerified(this.store, claim)
          || !validAt(claim.valid_until, now)) return false;
        // Legacy records without a persisted source cannot become execution Context
        // merely because an old Markdown frontmatter happened to name one.  The
        // database record is the governed authority.  Fresh claims always persist
        // `source_id`; imported claims must be revalidated/re-attributed first.
        const sourceId = typeof claim.source_id === "string" ? claim.source_id : null;
        if (!sourceId) return false;
        const source = sourceFor(sourceId);
        if (source && (source.status !== "active" || source.trust === "untrusted")) return false;
        // A missing explicit source is never silently treated as trusted.  The built-in
        // Evidence Wiki remains backwards-compatible because it is installed locally by
        // Craft and does not represent an external trust assertion.
        if (!source || !sourceAllows(source, access(request))) return false;
        if (request.source_ids?.length && !request.source_ids.includes(sourceId)) return false;
        const document = claim.document_id ? this.store.find("knowledge_document", String(claim.document_id)) : null;
        if (claim.document_id && (!document || document.status !== "current" || document.content_digest !== claim.document_digest)) return false;
        const review = claim.review as JsonObject | undefined;
        // A reviewed Claim must carry the source digest required by its verified
        // promotion proof; missing and mismatched digests both fail closed.
        if (claim.status === "reviewed" && review?.source_digest !== source.content_digest) return false;
        dependencies.set(String(claim.id), { source, document }); return true;
      });
    if (eligible.length > 10_000) throw new Error("Knowledge candidate budget exceeded; narrow scope or source filters");
    // Capture the exact authorized corpus before the first await. Dependencies are
    // revision metadata, so SDK callers share the same read fence as Context.
    const refs: ContextReadRef[] = aliases.map(alias => ({ kind: "scope_alias", id: String(alias.id), version: Number(alias.version) }));
    for (const claim of eligible) {
      refs.push({ kind: "knowledge_claim", id: String(claim.id), version: Number(claim.version) });
      const { source, document } = dependencies.get(String(claim.id))!;
      refs.push({ kind: "knowledge_source", id: String(source.id), version: Number(source.version) });
      if (document) refs.push({ kind: "knowledge_document", id: String(document.id), version: Number(document.version) });
    }
    const guard = new ContextReadGuard(this.store, refs);
    for (const ref of refs) guard.track(ref.kind, ref.id);
    const matches = eligible.map((claim) => {
        const content = this.content(claim);
        const haystack = `${content} ${Array.isArray(claim.tags) ? claim.tags.join(" ") : ""}`.toLowerCase();
        return { claim, content, body: haystack };
      });
    const ranking = await new KeywordRetrievalPort().search(request.query, matches.map(match => ({ id: String(match.claim.id), body: match.body })));
    guard.assertCurrent();
    const scores = new Map(ranking.hits.map(hit => [hit.id, hit.score]));
    const feedback = contextFeedbackWeights(this.store, "knowledge", matches.map(match => String(match.claim.id)));
    const weightOf = (claim: JsonObject): number => feedback.get(String(claim.id))!.weight;
    const freshnessOf = (claim: JsonObject): number | null => advisoryFreshness(claim, now);
    const scoreOf = (claim: JsonObject): number => {
      const freshness = freshnessOf(claim);
      return (scores.get(String(claim.id)) ?? 0) * weightOf(claim) * (freshness === null ? 1 : freshness);
    };
    const isRequired = (item: JsonObject) => (request.required_refs ?? []).some(ref => contextAssetMatches(ref, contextAssetRef("knowledge", item, item.scope as JsonObject)));
    const ranked = matches.filter(match => request.candidate_mode || scores.has(String(match.claim.id)))
      .sort((a, b) => Number(isRequired(b.claim)) - Number(isRequired(a.claim)) || scoreOf(b.claim) - scoreOf(a.claim) || String(a.claim.id).localeCompare(String(b.claim.id)));

    // A disputed claim is never presented alone. Under an explicit stale read,
    // find the live `contradicts` edge and keep both sides as a pair, so the
    // reader sees the conflict instead of one side laundered as a weak hint.
    const conflictPeer = (claim: JsonObject): JsonObject | null => {
      const claimId = String(claim.id);
      const edge = this.store.list("knowledge_relation", 1_000, relation => relation.relation === "contradicts"
        && relation.valid_to === null && [relation.source, relation.target].some((ref) =>
          ref && typeof ref === "object" && (ref as JsonObject).kind === "knowledge_claim" && String((ref as JsonObject).id) === claimId), false)[0];
      if (!edge) return null;
      const peer = [edge.source, edge.target].find((ref) => ref && typeof ref === "object"
        && (ref as JsonObject).kind === "knowledge_claim" && String((ref as JsonObject).id) !== claimId) as JsonObject | undefined;
      return peer ? (this.store.find("knowledge_claim", String(peer.id)) ?? null) : null;
    };

    const items: JsonObject[] = [];
    const verifiedDocuments = new Map<string, boolean>();
    let verificationBudgetOmitted = 0, verificationRejected = 0;
    let usedChars = 0;
    for (const match of ranked) {
      if (items.length >= request.max_items) break;
      const dependency = dependencies.get(String(match.claim.id))!;
      if (dependency.document && typeof dependency.source.locator === "string" && isAbsolute(dependency.source.locator)) {
        const key = String(dependency.document.id);
        if (!verifiedDocuments.has(key)) {
          // Bound per-request disk reads even when many claims share a source.
          if (verifiedDocuments.size >= 12) { verificationBudgetOmitted++; continue; }
          const verification = sharedFileVerification(dependency.source.locator, dependency.document);
          if (!verification) { verificationBudgetOmitted++; continue; }
          verifiedDocuments.set(key, await verification);
        }
        if (!verifiedDocuments.get(key)) { verificationRejected++; continue; }
      }
      let item: JsonObject = {
        kind: "knowledge_claim",
        scope: recordScope(match.claim.scope),
        claim_id: match.claim.id,
        claim_version: match.claim.version,
        status: match.claim.status,
        content: match.content,
        retrieval_text: match.body,
        content_digest: match.claim.content_digest,
        evidence_ids: match.claim.evidence_ids,
        source_id: match.claim.source_id,
        // The shared concept tag travels with the hit so context assembly can
        // explain *why* a record was selected, not just that it matched.
        ...(typeof match.claim.concept_kind === "string" ? { concept_kind: match.claim.concept_kind } : {}),
        reason: match.claim.status === "reviewed" ? "reviewed_bm25"
          : freshnessOf(match.claim) === null ? "candidate_diagnostic_only" : "stale_advisory",
        ranking_weight: weightOf(match.claim),
        ...(freshnessOf(match.claim) === null ? {} : { advisory: true, freshness_score: freshnessOf(match.claim) }),
      };
      if (request.include_stale === true && match.claim.status === "disputed") {
        const peer = conflictPeer(match.claim);
        if (peer) {
          let peerContent: string | null = null;
          try { peerContent = this.content(peer); } catch { /* unreadable peer body must not hide the conflict */ }
          item = { ...item, conflicting_pair: true, conflict_group: `disputed:${String(match.claim.id)}`,
            conflict_with: [{ claim_id: peer.id, claim_version: peer.version, status: peer.status,
              advisory: true, ...(peerContent === null ? {} : { content: peerContent }) }] };
        }
      }
      if (request.candidate_mode === true) {
        const { retrieval_text: _retrievalText, ...bounded } = item;
        item = bounded;
        if (!isRequired(item) && typeof item.content === "string") {
          const excerpt = retrievalExcerpt(item.content, request.query, 600);
          if (excerpt.reason !== "complete") item = { ...item, content: excerpt.text, content_excerpt: {
            source_start: excerpt.source_start, source_end: excerpt.source_end, source_chars: excerpt.source_chars, reason: excerpt.reason,
            ...(excerpt.matched_terms ? { matched_terms: excerpt.matched_terms } : {}),
          } };
        }
      }
      const size = JSON.stringify(item).length;
      if (usedChars + size > request.max_chars) continue;
      usedChars += size;
      items.push(item);
    }
    guard.assertCurrent();
    return {
      member: this.member,
      items,
      receipt_id: `knowledge_contribution_${items.map((item) => `${String(item.claim_id)}@${String(item.claim_version)}`).join("+") || "none"}`,
      omitted_count: ranked.length - items.length,
      ...(verificationBudgetOmitted || verificationRejected ? { diagnostics: { source_verification_incomplete: true,
        verification_budget_omitted_count: verificationBudgetOmitted, verification_rejected_count: verificationRejected } } : {}),
    };
  }

  private content(claim: JsonObject): string {
    if (typeof claim.content === "string") return claim.content;
    if (!contentReference(claim.content_ref)) throw new Error("Knowledge content reference is missing");
    return this.store.contentStore.readCompatSync(claim.content_ref, String(claim.scope)).body;
  }
}
