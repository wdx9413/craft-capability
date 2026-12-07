import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { craftPaths } from "craft-common-store-local/paths";
import { CraftStore, type JsonObject } from "craft-common-store-local/store";
import { KnowledgeClaimGovernance } from "../claim-governance.ts";
import { KnowledgeSourceRegistry } from "../knowledge-source-registry.ts";

test("scoped Knowledge lists isolate removed worktree partitions", async () => {
  const root = mkdtempSync(join(tmpdir(), "craft-knowledge-list-"));
  const store = await new CraftStore(craftPaths(join(root, "data"))).open();
  try {
    for (const id of ["current", "removed-worktree"]) {
      const projectRoot = join(root, id);
      mkdirSync(projectRoot);
      const scope = { kind: "project", id };
      store.create("scope_alias", id, { scope, alias_kind: "path", alias: projectRoot, status: "active" });
      store.create("knowledge_source", `source-${id}`, { scope, status: "active" });
      store.create("knowledge_claim", `claim-${id}`, {
        scope: `project:${id}`, source_id: `source-${id}`, status: "candidate", content: "Example claim",
      });
    }
    const registry = new KnowledgeSourceRegistry(store);
    const governance = new KnowledgeClaimGovernance(store);
    const current = { scope_kind: "project", scope_id: "current" };
    const removed = { scope_kind: "project", scope_id: "removed-worktree" };
    assert.deepEqual((registry.sourceList(removed).sources as JsonObject[]).map(source => source.id), ["source-removed-worktree"]);
    assert.deepEqual((governance.knowledgeClaimList(removed).claims as JsonObject[]).map(claim => claim.id), ["claim-removed-worktree"]);
    assert.equal((registry.sourceList().sources as JsonObject[]).length, 2);
    assert.equal((governance.knowledgeClaimList({}).claims as JsonObject[]).length, 2);
    assert.deepEqual(governance.knowledgeClaimList({ scope_kind: "project" }), { claims: governance.knowledgeClaimList({}).claims });
    assert.deepEqual(governance.knowledgeClaimList({ ...current, scope_id: "" }), { claims: [] });

    // Deleting a directory the open store still holds is not portable on
    // Windows. Deactivating its scope alias is the same observable state: the
    // partition is no longer registered.
    const removedAlias = store.find("scope_alias", "removed-worktree")!;
    store.save("scope_alias", "removed-worktree", { ...removedAlias, status: "inactive" });

    assert.throws(() => registry.sourceList(removed), /Project Knowledge storage root is not registered/u);
    assert.throws(() => governance.knowledgeClaimList(removed), /Project Knowledge storage root is not registered/u);
    assert.deepEqual((registry.sourceList(current).sources as JsonObject[]).map(source => source.id), ["source-current"]);
    assert.deepEqual((governance.knowledgeClaimList(current).claims as JsonObject[]).map(claim => claim.id), ["claim-current"]);
    assert.deepEqual(registry.sourceList({ ...current, scope_id: "project:empty" }), { sources: [] });
    assert.deepEqual(governance.knowledgeClaimList({ ...current, scope_id: "project:empty" }), { claims: [] });
  } finally {
    store.close();
    rmSync(root, { recursive: true, force: true });
  }
});
