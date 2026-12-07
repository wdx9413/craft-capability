import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { stableDigest } from "craft-common-base/digest";
import { craftPaths, projectStorageDirectory } from "craft-common-store-local/paths";
import { CraftStore, type JsonObject } from "craft-common-store-local/store";
import { ProcedureDefinitionStore } from "../procedure-definition.ts";

test("definition maintenance retries a locked project before moving its cursor", async t => {
  const root = mkdtempSync(join(tmpdir(), "craft-definition-fence-"));
  const project = join(root, "project"); mkdirSync(project);
  const paths = craftPaths(join(root, "data"));
  const store = await new CraftStore(paths).open();
  const holder = await new CraftStore(paths).open();
  try {
    const fenced = holder as unknown as { withProjectLifecycleFence?: <T>(id: string, operation: () => T) => T };
    if (!fenced.withProjectLifecycleFence) { t.skip("requires local store source with project fence"); return; }
    const scope = "project:definition-test";
    store.create("scope_alias", "project-path", { status: "active", alias_kind: "path", alias: project,
      alias_digest: stableDigest(project), scope: { kind: "project", id: scope } });
    const definition = { schema_version: "craft.procedure.v1", procedure_id: "procedure", procedure_version: 1,
      kind: "workflow", scope, trigger: "coding", preconditions: [], allowed_effects: [], acceptance_ref: "check",
      failure_disposition: "stop", scenario_signature: {}, evidence_ids: [], proposal_ref: { id: "proposal", version: 1 }, definition: {} };
    const legacy = join(paths.experienceProcedureDir, "workflows", "procedure.v1.json");
    mkdirSync(dirname(legacy), { recursive: true }); writeFileSync(legacy, JSON.stringify(definition));
    const ref = { format: "json", procedure_id: "procedure", procedure_version: 1, kind: "workflow", scope, path: legacy, digest: stableDigest(definition) };
    store.create("experience_procedure", "procedure", { scope, definition_ref: ref });
    const target = join(projectStorageDirectory(paths, project), "experience", "graph", "procedure", "versions", "000001.json");
    const failureId = stableDigest(["procedure", 1]);
    store.create("experience_asset_migration_failure", failureId, { scope, procedure_id: "procedure",
      procedure_version: 1, status: "retry_pending", reason: "definition_migration_failed", attempts: 1 });
    const definitions = new ProcedureDefinitionStore(store);
    fenced.withProjectLifecycleFence("definition-test", () => {
      assert.throws(() => definitions.maintain(1), /fence is busy/u);
      assert.equal(existsSync(target), false);
      assert.deepEqual(store.get("experience_procedure", "procedure").definition_ref, ref);
      assert.equal(store.find("experience_asset_migration", "definition-locations"), null);
      assert.equal(store.get("experience_asset_migration_failure", failureId).status, "retry_pending");
    });
    assert.equal(definitions.maintain(1).migrated, 1);
    const relocated = store.get("experience_procedure", "procedure").definition_ref as JsonObject;
    assert.equal(relocated.path, target);
    assert.equal(existsSync(target), true);
    assert.equal(store.get("experience_asset_migration", "definition-locations").after_id, "procedure");
    assert.equal(store.get("experience_asset_migration_failure", failureId).status, "resolved");
  } finally { holder.close(); store.close(); rmSync(root, { recursive: true, force: true }); }
});

test("definition maintenance advances safe metadata-only records and resolves their prior retry marker", async () => {
  const root = mkdtempSync(join(tmpdir(), "craft-definition-no-ref-"));
  const store = await new CraftStore(craftPaths(join(root, "data"))).open();
  try {
    store.create("experience_procedure", "metadata-only", { scope: "global", definition_ref: null, lifecycle: "candidate" });
    const failureId = stableDigest(["metadata-only", 1]);
    store.create("experience_asset_migration_failure", failureId, { procedure_id: "metadata-only", procedure_version: 1,
      status: "retry_pending", reason: "definition_migration_failed", attempts: 2 });
    const result = new ProcedureDefinitionStore(store).maintain(1);
    assert.equal(result.processed, 1);
    assert.equal(result.migrated, 0);
    assert.equal(result.status, "progress");
    assert.equal(store.get("experience_asset_migration_failure", failureId).status, "resolved");
    assert.equal(store.get("experience_asset_migration", "definition-locations").after_id, "metadata-only");
  } finally { store.close(); rmSync(root, { recursive: true, force: true }); }
});
