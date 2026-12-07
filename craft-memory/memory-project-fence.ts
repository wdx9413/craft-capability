import type { CraftStore } from "craft-common-store-local/store";

export function memoryProjectId(scope: unknown): string | undefined {
  let projectId: unknown;
  if (typeof scope === "string") {
    const value = scope.trim();
    if (!value.startsWith("project:")) return undefined;
    projectId = value.slice("project:".length);
  } else if (scope && typeof scope === "object" && !Array.isArray(scope)) {
    const value = scope as Record<string, unknown>;
    if (typeof value.kind !== "string" || value.kind.trim() !== "project") return undefined;
    projectId = value.id;
  } else return undefined;
  return typeof projectId === "string" && projectId.trim() ? projectId.trim() : undefined;
}

/** Hold the same project fence across content, catalog and projection writes. */
export function withMemoryProjectFence<T>(store: CraftStore, scope: unknown, operation: () => T): T {
  const projectId = memoryProjectId(scope);
  if (!projectId) return operation();
  const fenced = store as CraftStore & { withProjectWriteFence?: <R>(projectId: string, callback: () => R) => R };
  if (!fenced.withProjectWriteFence) return operation();
  return fenced.withProjectWriteFence(projectId, operation);
}

/** Re-read the record after acquiring its project fence before choosing a write path. */
export function withMemoryRecordFence<T>(store: CraftStore, kind: string, id: string, scope: unknown, version: unknown, operation: () => T): T {
  const projectId = memoryProjectId(scope);
  if (!projectId) return operation();
  return withMemoryProjectFence(store, scope, () => {
    const current = store.get(kind, id);
    if (memoryProjectId(current.scope)?.replace(/^project:/u, "") !== projectId.replace(/^project:/u, "") || current.version !== version) {
      throw new Error("Memory project scope or version changed during write; retry");
    }
    return operation();
  });
}
