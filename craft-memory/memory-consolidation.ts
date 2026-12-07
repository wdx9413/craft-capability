import { randomUUID } from "node:crypto";
import type { JsonObject } from "craft-common-store-local/store";
import { CraftStore } from "craft-common-store-local/store";
import { text } from "craft-common-base/validation";
import { digestJson, payload } from "craft-common-base/digest";
import { memoryProjectId, withMemoryProjectFence, withMemoryRecordFence } from "./memory-project-fence.ts";

function searchScope(value: unknown): { scope: string | null; skipped: boolean } {
  if (value === undefined) return { scope: null, skipped: false };
  if (value === null) return { scope: null, skipped: true };
  if (typeof value === "string") return value.trim() ? { scope: value.trim(), skipped: false } : { scope: null, skipped: true };
  if (value && typeof value === "object" && !Array.isArray(value)) {
    const record = value as JsonObject;
    const kind = record.kind ?? record.scope_kind;
    const id = record.id ?? record.scope_id;
    if (typeof kind !== "string" || typeof id !== "string" || !kind.trim() || !id.trim()) return { scope: null, skipped: true };
    return { scope: `${kind.trim()}:${id.trim()}`, skipped: false };
  }
  throw new Error("scope must be a string or scope object");
}
function storedScopeKey(value: unknown): string | null {
  if (typeof value === "string") return value;
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const record = value as JsonObject;
  if (typeof record.kind !== "string" || typeof record.id !== "string") return null;
  // Older records used the plain scope name (`user`, `task`); the partitioned
  // store returns an envelope. Preserve that read compatibility without
  // conflating named project scopes.
  return record.kind === record.id ? record.kind : `${record.kind}:${record.id}`;
}
const SECRET = /(?:api[_-]?key|authorization|cookie|password|passwd|secret|token)\s*[:=]\s*[^\s]{6,}/iu;

export class MemoryConsolidationKernel {
  readonly store: CraftStore;
  constructor(store: CraftStore) { this.store = store; }

  private body(record: JsonObject): string {
    if (typeof record.content === "string") return record.content;
    const ref = record.content_ref;
    if (!ref || typeof ref !== "object" || Array.isArray(ref)) return "";
    try { return this.store.contentStore.readCompatSync(ref as never).body; } catch { return ""; }
  }

  remember(args: JsonObject): JsonObject {
    return withMemoryProjectFence(this.store, args.scope ?? "task", () => this.rememberFenced(args));
  }

  private rememberFenced(args: JsonObject): JsonObject {
    const memoryId = String(args.memory_id ?? `memory_${randomUUID().replaceAll("-", "")}`);
    const scope = text(args.scope ?? "task", "scope");
    const content = text(args.content, "content");
    const source = text(args.source ?? "work", "source");
    if (SECRET.test(content) || SECRET.test(source)) throw new Error("Memory content and source must not contain credentials or secrets");
    const existing = this.store.find("episodic_memory", memoryId);
    const identityDigest = digestJson({ scope, content, source, task_id: args.task_id ?? null });
    if (existing) {
      if (existing.identity_digest !== identityDigest) throw new Error("Memory idempotency conflict");
      return { memory: existing, idempotent: true };
    }
    const contentRef = this.store.contentStore.writeSync({ kind: "memory", record_id: memoryId, version: 1,
      scope, status: "active", sensitivity: "internal", source_id: source, body: content });
    return { memory: this.store.create("episodic_memory", memoryId, { scope, source, task_id: args.task_id ?? null,
      content_ref: contentRef, content_digest: contentRef.digest, identity_digest: identityDigest, consolidated: false,
      confidence: Number(args.confidence ?? 0.5) }), idempotent: false };
  }

  consolidate(args: JsonObject): JsonObject {
    const ids = Array.isArray(args.memory_ids) ? args.memory_ids.map(item => text(item, "memory_ids")) : [];
    if (!ids.length) return this.consolidateFenced(args);
    const memories = ids.map(id => this.store.get("episodic_memory", id));
    const scope = searchScope(args.scope ?? memories[0]!.scope ?? "task").scope;
    const normalize = (id: string | undefined) => id?.replace(/^project:/u, "");
    const projectId = memoryProjectId(scope);
    if (!projectId || memories.some(item => normalize(memoryProjectId(item.scope)) !== normalize(projectId))) return this.consolidateFenced(args);
    return withMemoryProjectFence(this.store, scope, () => {
      if (memories.some(memory => { const current = this.store.get("episodic_memory", String(memory.id)); return normalize(memoryProjectId(current.scope)) !== normalize(projectId) || current.version !== memory.version; })) throw new Error("Memory project scope or version changed during write; retry");
      return this.consolidateFenced(args);
    });
  }

  private consolidateFenced(args: JsonObject): JsonObject {
    const memoryIds = Array.isArray(args.memory_ids) ? args.memory_ids.map((item) => text(item, "memory_ids")) : [];
    if (!memoryIds.length) throw new Error("memory_ids must contain at least one id");
    const memories = memoryIds.map((memoryId) => this.store.get("episodic_memory", memoryId));
    const scopeResult = searchScope(args.scope ?? memories[0]!.scope ?? "task");
    if (scopeResult.skipped || !scopeResult.scope) throw new Error("scope must identify one Memory partition");
    const scope = scopeResult.scope;
    const content = text(args.content ?? memories.map((memory) => this.body(memory)).filter(Boolean).join("\n"), "content");
    if (SECRET.test(content)) throw new Error("Semantic memory content must not contain credentials or secrets");
    const semanticId = String(args.semantic_id ?? `semantic_memory_${randomUUID().replaceAll("-", "")}`);
    const identityDigest = digestJson({ scope, content, memory_ids: memoryIds });
    const existing = this.store.find("semantic_memory", semanticId);
    if (existing) {
      if (existing.identity_digest !== identityDigest) throw new Error("Semantic memory idempotency conflict");
      return { memory: existing, idempotent: true };
    }
    for (const memory of memories) this.store.save("episodic_memory", String(memory.id), { ...payload(memory), consolidated: true, consolidated_into: semanticId });
    const contentRef = this.store.contentStore.writeSync({ kind: "memory", record_id: semanticId, version: 1,
      scope, status: "active", sensitivity: "internal", source_id: "consolidation", body: content });
    return { memory: this.store.create("semantic_memory", semanticId, { scope, memory_ids: memoryIds,
      content_ref: contentRef, content_digest: contentRef.digest, identity_digest: identityDigest,
      confidence: Number(args.confidence ?? 0.8), status: "active" }), idempotent: false };
  }

  resolve(args: JsonObject): JsonObject {
    const memory = this.store.get("semantic_memory", text(args.semantic_id, "semantic_id"));
    return withMemoryRecordFence(this.store, "semantic_memory", String(memory.id), memory.scope, memory.version, () => this.resolveFenced(args));
  }

  private resolveFenced(args: JsonObject): JsonObject {
    const semantic = this.store.get("semantic_memory", text(args.semantic_id, "semantic_id"));
    const status = text(args.status, "status");
    if (!(new Set(["active", "superseded", "rejected"]).has(status))) throw new Error("Unsupported semantic memory status");
    return { memory: this.store.save("semantic_memory", String(semantic.id), { ...payload(semantic), status, resolution: text(args.resolution ?? status, "resolution") }), idempotent: false };
  }

  search(args: JsonObject): JsonObject {
    const query = text(args.query, "query").toLowerCase();
    const resolvedScope = searchScope(args.scope);
    if (resolvedScope.skipped) {
      return { query, scope: null, results: [], skipped: true, reason: "scope_unavailable" };
    }
    const scope = resolvedScope.scope;
    const memories = this.store.list("semantic_memory", 10_000, (item) => {
      if (item.status !== "active" || scope === null) return item.status === "active";
      const stored = storedScopeKey(item.scope);
      const separator = scope.indexOf(":");
      const legacyPartitionKey = separator > 0 ? `${scope.slice(0, separator)}:${scope}` : null;
      return stored === scope || stored === legacyPartitionKey
        || ["user", "task", "workspace"].includes(scope) && (stored?.startsWith(`${scope}:`) ?? false)
        || scope === "user" && (stored === "global" || stored === "global:global");
    });
    const results = memories.filter((item) => this.body(item).toLowerCase().includes(query))
      .map((item) => ({ ...item, content: this.body(item) }));
    return { query, results };
  }
}
