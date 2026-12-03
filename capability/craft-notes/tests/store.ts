import { mkdtemp } from "node:fs/promises";
import { mkdirSync } from "node:fs";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CraftStore } from "craft-common-store-local/store";
import { craftPaths } from "craft-common-store-local/paths";

export async function openStore(prefix = "craft-notes-test-"): Promise<{ root: string; store: CraftStore; close(): Promise<void> }> {
  const root = await mkdtemp(join(tmpdir(), prefix));
  const store = await new CraftStore(craftPaths(root)).open();
  return {
    root,
    store,
    async close() {
      await store.close();
      const { rm } = await import("node:fs/promises");
      await rm(root, { recursive: true, force: true, maxRetries: 5 });
    },
  };
}

export function registerProject(store: CraftStore, projectId: string): void {
  const alias = join(store.paths.root, "workspaces", projectId);
  mkdirSync(alias, { recursive: true });
  store.create("scope_alias", `alias_${projectId}`, {
    status: "active",
    alias_kind: "path",
    alias,
    alias_digest: `sha256:${createHash("sha256").update(JSON.stringify(alias)).digest("hex")}`,
    scope: { kind: "project", id: projectId },
  });
}
