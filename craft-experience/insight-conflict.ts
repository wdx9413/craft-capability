import { payload, stableDigest } from "craft-common-base/digest";
import { scopeAccess, scopeAllows, scopeEnvelope } from "craft-common-base/scope-policy";
import type { CraftStore, JsonObject } from "craft-common-store-local/store";

function scopeRef(scope: string): { kind: string; id: string } {
  if (scope === "global:global") return { kind: "global", id: "global" };
  if (/^project:[a-f0-9]{64}$/u.test(scope)) return { kind: "project", id: scope };
  throw new Error("Insight conflict requires an explicit project or global scope");
}

export function reportInsightConflict(store: CraftStore, args: JsonObject, authorize: (scope: string, args: JsonObject) => boolean): JsonObject {
  if (typeof args.scope !== "string") throw new Error("Insight conflict scope is required");
  const scope = args.scope, ref = scopeRef(scope);
  if (ref.kind === "project" && !authorize(scope, args)) throw new Error("Insight conflict requires trusted project authorization");
  if (typeof args.conflict_left_id !== "string" || typeof args.conflict_right_id !== "string" || args.conflict_left_id === args.conflict_right_id)
    throw new Error("Two distinct insight candidates are required");
  return store.transaction(() => {
    const left = store.get("experience_procedure", args.conflict_left_id as string);
    const right = store.get("experience_procedure", args.conflict_right_id as string);
    for (const [record, expected] of [[left, args.left_version], [right, args.right_version]] as const) {
      if (record.scope !== scope || record.experience_insight_candidate !== true || record.lifecycle !== "candidate"
        || record.routeable !== false || !Number.isSafeInteger(expected) || record.version !== expected
        || !scopeAllows(scopeEnvelope(record.scope_envelope, ref), scopeAccess(args)))
        throw new Error("Current accessible insight candidates in the same scope are required");
    }
    const refs = [{ id: String(left.id), version: Number(left.version) }, { id: String(right.id), version: Number(right.version) }]
      .sort((a, b) => a.id.localeCompare(b.id));
    const id = `experience_insight_conflict_${stableDigest({ scope, refs }).slice(-24)}`;
    const prior = store.find("experience_procedure", id);
    if (prior) {
      if (prior.insight_conflict !== true || prior.scope !== scope || prior.lifecycle !== "unresolved"
        || stableDigest(prior.refs) !== stableDigest(refs)) throw new Error("Insight conflict identity unavailable");
      return { conflict_id: id, conflict_version: prior.version, idempotent: true, advisory_only: true };
    }
    store.create("experience_procedure", id, { scope, insight_conflict: true, lifecycle: "unresolved", routeable: false,
      publication_allowed: false, execution_visible: false, refs, provenance: "caller_declared" });
    return { conflict_id: id, conflict_version: 1, idempotent: false, advisory_only: true };
  });
}

export function resolveInsightConflict(store: CraftStore, args: JsonObject, authorize: (scope: string, args: JsonObject) => boolean): JsonObject {
  if (typeof args.scope !== "string" || typeof args.conflict_id !== "string") throw new Error("Insight conflict scope and id are required");
  const scope = args.scope, ref = scopeRef(scope);
  if (ref.kind === "project" && !authorize(scope, args)) throw new Error("Insight conflict requires trusted project authorization");
  if (!["different_conditions", "retracted_report"].includes(String(args.resolution))) throw new Error("Unsupported insight conflict resolution");
  if (typeof args.conflict_left_id !== "string" || typeof args.conflict_right_id !== "string" || args.conflict_left_id === args.conflict_right_id)
    throw new Error("Two distinct insight candidates are required");
  return store.transaction(() => {
    const conflict = store.get("experience_procedure", args.conflict_id as string);
    if (conflict.insight_conflict !== true || conflict.scope !== scope || !["unresolved", "resolved"].includes(String(conflict.lifecycle))
      || !Number.isSafeInteger(args.conflict_version) || conflict.version !== args.conflict_version || !Array.isArray(conflict.refs)
      || conflict.refs.length !== 2) throw new Error("Current insight conflict unavailable");
    const left = store.get("experience_procedure", args.conflict_left_id as string);
    const right = store.get("experience_procedure", args.conflict_right_id as string);
    const expectedIds = conflict.refs.map((item: JsonObject) => item.id).sort();
    if (stableDigest(expectedIds) !== stableDigest([left.id, right.id].sort())) throw new Error("Insight conflict references do not match");
    for (const [record, expected] of [[left, args.left_version], [right, args.right_version]] as const) {
      if (record.scope !== scope || record.experience_insight_candidate !== true || !Number.isSafeInteger(expected) || record.version !== expected
        || !scopeAllows(scopeEnvelope(record.scope_envelope, ref), scopeAccess(args))) throw new Error("Current accessible insight candidates in the same scope are required");
    }
    if (conflict.lifecycle === "resolved" && Array.isArray(conflict.resolution_refs)
      && stableDigest([...conflict.resolution_refs].sort((a: JsonObject, b: JsonObject) => String(a.id).localeCompare(String(b.id))))
        === stableDigest([{ id: left.id, version: left.version }, { id: right.id, version: right.version }].sort((a, b) => String(a.id).localeCompare(String(b.id)))))
      throw new Error("Insight conflict resolution is already current");
    const resolved = store.updateIfVersion("experience_procedure", String(conflict.id), Number(conflict.version), { ...payload(conflict), lifecycle: "resolved",
      resolution: args.resolution, resolution_refs: [{ id: left.id, version: left.version }, { id: right.id, version: right.version }], resolved_by: "caller_declared" });
    return { conflict_id: resolved.id, conflict_version: resolved.version, resolved: true, advisory_only: true };
  });
}
