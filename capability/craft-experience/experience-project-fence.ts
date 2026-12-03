import type { CraftStore, JsonObject } from "craft-common-store-local/store";

function projectId(scope: unknown): string | null {
  if (typeof scope !== "string" || !scope.trim().startsWith("project:")) return null;
  const id = scope.trim().slice("project:".length).replace(/^project:/u, "");
  return id || null;
}

/** Keep legacy or unresolved scopes on their existing path; fence registered projects. */
export function withExperienceProjectFence<T>(store: CraftStore, scope: unknown, operation: () => T): T {
  const id = projectId(scope);
  const target = store as CraftStore & { withProjectWriteFence?: <R>(projectId: string, callback: () => R) => R };
  if (!id || !target.withProjectWriteFence) return operation();
  const alias = store.list("scope_alias", 1, item => {
    const bound = item.scope as JsonObject | undefined;
    return item.status === "active" && item.alias_kind === "path" && bound?.kind === "project"
      && typeof bound.id === "string" && bound.id.replace(/^project:/u, "") === id;
  }, false);
  if (!alias.length && !store.find("project_identity", `project:${id}`, undefined, false) && !store.find("project_identity", id, undefined, false)) return operation();
  return target.withProjectWriteFence(id, operation);
}

export function withExperienceRecordFence<T>(store: CraftStore, kind: string, record: JsonObject, operation: () => T): T {
  const id = projectId(record.scope);
  if (!id) return operation();
  return withExperienceProjectFence(store, record.scope, () => {
    const current = store.get(kind, String(record.id));
    if (current.version !== record.version || projectId(current.scope) !== id) throw new Error("Experience project scope or version changed during write; retry");
    return operation();
  });
}
