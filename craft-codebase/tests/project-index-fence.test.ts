import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { craftPaths, projectStorageDirectory } from "craft-common-store-local/paths";
import { CraftStore, type JsonObject } from "craft-common-store-local/store";
import { CodebaseIndexKernel } from "../codebase-index.ts";

test("project graph publication competes on its project fence and leaves other projects writable", async t => {
  const root = mkdtempSync(join(tmpdir(), "craft-index-fence-"));
  const first = join(root, "first"), second = join(root, "second");
  mkdirSync(first); mkdirSync(second);
  const paths = craftPaths(join(root, "data"));
  const store = await new CraftStore(paths).open();
  const holder = await new CraftStore(paths).open();
  try {
    const fenced = holder as unknown as { withProjectRootWriteFence?: <T>(root: string, operation: () => T) => T };
    if (!fenced.withProjectRootWriteFence) { t.skip("requires local store source with project fence"); return; }
    for (const [id, path] of [["first_workspace", first], ["second_workspace", second]]) {
      store.create("workspace", id, { root_path: path, snapshot_storage: "project_codebase", latest_checkpoint_id: "checkpoint" });
      store.create("codebase_activation", `codebase_activation_${id}`, { status: "active" });
    }
    const kernel = new CodebaseIndexKernel(store) as unknown as {
      persistIndex(identity: JsonObject, indexId: string, count: number, analysis: JsonObject,
        nodes: JsonObject[], edges: JsonObject[], diagnostics: JsonObject[], guard?: JsonObject): JsonObject;
    };
    const publish = (workspace: string, index: string) => {
      const current = store.get("workspace", workspace), activation = store.get("codebase_activation", `codebase_activation_${workspace}`);
      return kernel.persistIndex({ workspace_id: workspace, checkpoint_id: "checkpoint" }, index, 1, {},
        [{ id: `${workspace}_node`, path: "src/main.ts" }], [], [],
        { workspace_version: Number(current.version), checkpoint_id: "checkpoint", activation_version: Number(activation.version) });
    };
    const graphDir = join(projectStorageDirectory(paths, first), "codebase", "indexes", "first_workspace", "graph_records");
    fenced.withProjectRootWriteFence(first, () => {
      assert.throws(() => publish("first_workspace", "first_index"), /fence is busy/u);
      assert.equal(existsSync(graphDir), false);
      assert.equal(store.find("codebase_index", "first_index"), null);
      assert.equal(publish("second_workspace", "second_index").id, "second_index");
    });
    assert.equal(publish("first_workspace", "first_index").id, "first_index");
    assert.ok(readdirSync(graphDir).length > 0);
    assert.equal(store.get("codebase_index", "first_index").status, "ready");
  } finally { holder.close(); store.close(); rmSync(root, { recursive: true, force: true, maxRetries: 5 }); }
});
