import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, symlink, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { CraftStore, type JsonObject } from "craft-common-store-local/store";
import { craftPaths } from "craft-common-store-local/paths";
import { stableDigest } from "craft-common-base/digest";
import { KnowledgeClaimGovernance } from "../claim-governance.ts";
import { KnowledgeSourceRegistry } from "../knowledge-source-registry.ts";
import { bindProjectKnowledgeContentDirectory } from "../project-knowledge-content.ts";
import { recordKnowledgeSessionEvidence } from "../session-evidence.ts";

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "craft-knowledge-fence-"));
  const project = join(root, "project"), unrelated = join(root, "unrelated"); await mkdir(project); await mkdir(unrelated);
  const store = await new CraftStore(craftPaths(join(root, "data"))).open();
  const other = await new CraftStore(craftPaths(join(root, "data"))).open();
  bindProjectKnowledgeContentDirectory(store);
  store.create("scope_alias", "project", { scope: { kind: "project", id: "project:craft" }, alias_kind: "path", alias: project, alias_digest: stableDigest(project), status: "active" });
  store.create("scope_alias", "unrelated", { scope: { kind: "project", id: "project:other" }, alias_kind: "path", alias: unrelated, alias_digest: stableDigest(unrelated), status: "active" });
  store.create("knowledge_source", "builtin.evidence-wiki", { scope: { kind: "global", id: "global" }, status: "active", trust: "verified", content_digest: "source-v1" });
  store.create("evidence", "evidence", { source_type: "program", confidence: "bounded", claim: "Sanitized verification." });
  return { root, project, store, other };
}

test("discovery rejects malformed and linked parents of conventional project sources", async () => {
  const f = await fixture();
  const parent = join(f.project, ".serena");
  const registry = new KnowledgeSourceRegistry(f.store);
  const discover = () => registry.discoverProjectSources({ project_root: f.project, scope_kind: "project", scope_id: "craft" });
  try {
    await mkdir(join(f.project, "README.md"));
    await writeFile(parent, "not a directory");
    assert.equal(discover().skipped_sources, 2);
    await unlink(parent);
    const alternate = join(f.project, "alternate");
    await mkdir(join(alternate, "memories"), { recursive: true });
    await symlink(alternate, parent, process.platform === "win32" ? "junction" : "dir");
    const linked = discover();
    assert.equal(linked.skipped_sources, 2);
    assert.equal(linked.sources_registered, 0);
    await unlink(parent);
    await mkdir(join(parent, "memories"), { recursive: true });
    // path.relative returns an absolute path, not ../..., across Windows volumes.
    const outside = process.platform === 'win32' ? (f.project.charAt(0).toUpperCase() === 'Z' ? 'Y:/elsewhere' : 'Z:/elsewhere') : join(f.root,'elsewhere');
    const redirected = new KnowledgeSourceRegistry(f.store, path => path === f.project ? path : outside);
    const result = redirected.discoverProjectSources({project_root:f.project, scope_kind:'project', scope_id:'craft'});
    assert.equal(result.skipped_sources,2);assert.equal(result.sources_registered,0);
    assert.equal(discover().sources_registered, 1);
  } finally { f.other.close(); f.store.close(); await rm(f.root, { recursive: true, force: true }); }
});

for (const operation of ["claim", "source", "session"] as const) {
  test(`${operation} holds the project fence through Markdown and catalog publication`, async () => {
    const f = await fixture();
    const originalWrite = f.store.contentStore.writeSync.bind(f.store.contentStore);
    const originalCreate = f.store.create.bind(f.store);
    let contentWrites = 0, publicationChecks = 0;
    const contender = f.other as typeof f.other & { withProjectWriteFence: <T>(id: string, action: () => T) => T };
    const assertLocked = () => {
      assert.throws(() => contender.withProjectWriteFence("craft", () => undefined), /fence is busy/u);
      assert.equal(contender.withProjectWriteFence("other", () => "available"), "available");
    };
    try {
      if (operation === "source") {
        const readme = join(f.project, "README.md"); await writeFile(readme, "A project document with useful facts.\n");
        f.store.create("knowledge_source", "source", { scope: { kind: "project", id: "craft" }, kind: "readme", locator: readme, status: "active", access: "read_only", trust: "bounded" });
      }
      f.store.contentStore.writeSync = ((args) => { assertLocked(); const result = originalWrite(args); assertLocked(); contentWrites++; return result; }) as typeof f.store.contentStore.writeSync;
      f.store.create = ((kind, ...args) => {
        if (["knowledge_claim", "knowledge_fragment", "evidence"].includes(kind)) { assertLocked(); publicationChecks++; }
        const result = originalCreate(kind, ...args);
        if (["knowledge_claim", "knowledge_fragment", "evidence"].includes(kind)) assertLocked();
        return result;
      }) as typeof f.store.create;
      let result: JsonObject;
      if (operation === "claim") result = new KnowledgeClaimGovernance(f.store).knowledgeClaimSave({ scope: "project:craft", claim_id: "claim", kind: "fact", content: "This project uses focused verification.", evidence_ids: ["evidence"] });
      else if (operation === "source") result = new KnowledgeSourceRegistry(f.store).sourceIngest({ source_id: "source" });
      else {
        const hash = (character: string) => `sha256:${character.repeat(64)}`;
        result = recordKnowledgeSessionEvidence(f.store, { scope: "project:craft", task_id: "task", source_session_id: "session", turn_id: "turn", source_ref: hash("a"), task_goal: "Review project behavior", task_result: "Tests passed", sanitized: true,
          verification_artifacts: [{ runner: "javascript", command_digest: hash("b"), result_digest: hash("c"), call_digest: hash("d"), exit_code: 0, summary_kind: "tests_passed", content_stored: false }] });
      }
      assert.ok(contentWrites > 0);
      assert.ok(publicationChecks > 0);
      assert.ok(result);
      assert.equal(contender.withProjectWriteFence("craft", () => "released"), "released");
      if (operation === "claim") assert.equal(f.store.get("knowledge_claim", "claim").status, "candidate");
      if (operation === "source") assert.equal(f.store.list("knowledge_fragment", 10).length, 1);
      if (operation === "session") assert.equal((result.evidence as JsonObject).confidence, "unverified");
    } finally { f.store.contentStore.writeSync = originalWrite; f.store.create = originalCreate; f.other.close(); f.store.close(); await rm(f.root, { recursive: true, force: true }); }
  });
}

test("old stores preserve project and global write behavior without claiming fencing", async t => {
  const root = await mkdtemp(join(tmpdir(), "craft-knowledge-old-store-"));
  const projectRoot = join(root, "project"); await mkdir(projectRoot);
  const require = createRequire(import.meta.url);
  const legacy = await import(pathToFileURL(require.resolve("craft-common-store-local/store")).href);
  const store: CraftStore = await new legacy.CraftStore(craftPaths(join(root, "data"))).open() as CraftStore;
  try {
    if ("withProjectWriteFence" in (store as object)) { t.skip("installed package already supports project fencing"); return; }
    bindProjectKnowledgeContentDirectory(store);
    const legacyCreate = (store as unknown as { create(kind: string, id: string, value: JsonObject): unknown }).create.bind(store);
    legacyCreate("scope_alias", "project", { scope: { kind: "project", id: "project:craft" }, alias_kind: "path", alias: projectRoot, alias_digest: stableDigest(projectRoot), status: "active" });
    legacyCreate("knowledge_source", "builtin.evidence-wiki", { scope: { kind: "global", id: "global" }, status: "active", trust: "verified", content_digest: "source-v1" });
    legacyCreate("evidence", "evidence", { source_type: "program", confidence: "bounded", claim: "Sanitized verification." });
    const claims = new KnowledgeClaimGovernance(store);
    const project = claims.knowledgeClaimSave({ scope: "project:craft", claim_id: "project-claim", kind: "fact", content: "Project fact is precise.", evidence_ids: ["evidence"] });
    assert.equal((project.claim as JsonObject).id, "project-claim");
    const global = claims.knowledgeClaimSave({ scope: "global", claim_id: "global-claim", kind: "fact", content: "Global fact is precise.", evidence_ids: ["evidence"] });
    assert.equal((global.claim as JsonObject).id, "global-claim");
  } finally { store.close(); await rm(root, { recursive: true, force: true }); }
});

test("a failed catalog publish releases the project fence and a retry publishes the same claim", async () => {
  const f = await fixture();
  const original = f.store.create.bind(f.store);
  const args = { scope: "project:craft", claim_id: "retry", kind: "fact", content: "This project verifies changes.", evidence_ids: ["evidence"] };
  try {
    f.store.create = ((kind, ...rest) => {
      if (kind === "knowledge_claim") throw new Error("injected publish failure");
      return original(kind, ...rest);
    }) as typeof f.store.create;
    assert.throws(() => new KnowledgeClaimGovernance(f.store).knowledgeClaimSave(args), /injected publish failure/u);
    assert.equal(f.store.find("knowledge_claim", "retry"), null);
    assert.equal((f.other as typeof f.other & { withProjectWriteFence<T>(id: string, action: () => T): T }).withProjectWriteFence("craft", () => "released"), "released");
    f.store.create = original;
    const retry = new KnowledgeClaimGovernance(f.store).knowledgeClaimSave(args);
    assert.equal((retry.claim as JsonObject).id, "retry");
    assert.equal(f.store.get("knowledge_claim", "retry").status, "candidate");
  } finally { f.store.create = original; f.other.close(); f.store.close(); await rm(f.root, { recursive: true, force: true }); }
});

for (const phase of ["before_lock", "after_content"] as const) {
  test(`source ingest refuses scope drift ${phase}`, async () => {
    const f = await fixture();
    const originalGet = f.store.get.bind(f.store), originalWrite = f.store.contentStore.writeSync.bind(f.store.contentStore);
    try {
      const readme = join(f.project, "README.md"); await writeFile(readme, "A project document with useful facts.\n");
      f.store.create("knowledge_source", "source", { scope: { kind: "project", id: "craft" }, kind: "readme", locator: readme, status: "active", access: "read_only", trust: "bounded" });
      const changeSource = () => {
        const row = f.other.database.prepare("SELECT payload_json FROM records WHERE kind='knowledge_source' AND id='source' ORDER BY version DESC LIMIT 1").get() as { payload_json: string };
        const pointer = (JSON.parse(row.payload_json) as JsonObject)._knowledge_partition as JsonObject;
        const partition = new DatabaseSync(String(pointer.file));
        try {
          const original = partition.prepare("SELECT payload_json FROM records WHERE kind='knowledge_source' AND id='source' ORDER BY version DESC LIMIT 1").get() as { payload_json: string };
          const payload = JSON.parse(original.payload_json) as JsonObject;
          payload.scope = { kind: "project", id: "other" };
          partition.prepare("UPDATE records SET payload_json=? WHERE kind='knowledge_source' AND id='source'").run(JSON.stringify(payload));
        } finally { partition.close(); }
        assert.deepEqual((f.other.get("knowledge_source", "source").scope as JsonObject), { kind: "project", id: "other" });
      };
      let changed = false, wroteContent = false;
      f.store.get = ((kind, ...args) => {
        const result = originalGet(kind, ...args);
        if (phase === "before_lock" && !changed && kind === "knowledge_source" && args[0] === "source") { changed = true; changeSource(); }
        return result;
      }) as typeof f.store.get;
      f.store.contentStore.writeSync = ((args) => {
        const ref = originalWrite(args); wroteContent = true;
        if (phase === "after_content" && !changed) { changed = true; changeSource(); }
        return ref;
      }) as typeof f.store.contentStore.writeSync;
      assert.throws(() => new KnowledgeSourceRegistry(f.store).sourceIngest({ source_id: "source" }), /Source changed during ingest/u);
      assert.equal(changed, true);
      assert.equal(wroteContent, phase === "after_content");
      assert.deepEqual(f.store.list("knowledge_fragment", 10), []);
      assert.deepEqual(f.store.list("knowledge_claim", 10), []);
    } finally { f.store.get = originalGet; f.store.contentStore.writeSync = originalWrite; f.other.close(); f.store.close(); await rm(f.root, { recursive: true, force: true }); }
  });
}

test("Knowledge write entrypoints reject unverified source and session scope before taking a fence", async () => {
  const f = await fixture();
  const originalGet = f.store.get.bind(f.store);
  try {
    f.store.create("knowledge_source", "unscoped-source", { scope: { kind: "global", id: "global" }, status: "active", kind: "readme", locator: "README.md" });
    f.store.get = ((kind, ...args) => {
      const record = originalGet(kind, ...args);
      return kind === "knowledge_source" && args[0] === "unscoped-source" ? { ...record, scope: undefined } : record;
    }) as typeof f.store.get;
    assert.throws(() => new KnowledgeSourceRegistry(f.store).sourceIngest({ source_id: "unscoped-source" }), /scope is unavailable/u);
    assert.throws(() => recordKnowledgeSessionEvidence(f.store, { scope: "project:craft", sanitized: false }), /sanitized must be true/u);
    assert.throws(() => recordKnowledgeSessionEvidence(f.store, { scope: "global", sanitized: true }), /canonical project scope/u);
    assert.throws(() => recordKnowledgeSessionEvidence(f.store, { scope: "project:bad!", sanitized: true }), /canonical project scope/u);
  } finally { f.store.get = originalGet; f.other.close(); f.store.close(); await rm(f.root, { recursive: true, force: true }); }
});
