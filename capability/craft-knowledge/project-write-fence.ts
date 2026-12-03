import type { CraftStore } from "craft-common-store-local/store";
import { scopeFromKey } from "craft-common-base/scope-policy";

/** Keep project content publication inside the same lifecycle fence as its catalog writes. */
export function withKnowledgeProjectFence<T>(store: CraftStore, scope: string, operation: () => T): T {
  const parsed = scopeFromKey(scope);
  if (parsed.kind !== "project") return operation();
  const authority = store as CraftStore & { withProjectWriteFence?: <R>(id: string, operation: () => R) => R };
  if (!authority.withProjectWriteFence) return operation();
  return authority.withProjectWriteFence(parsed.id, operation);
}
