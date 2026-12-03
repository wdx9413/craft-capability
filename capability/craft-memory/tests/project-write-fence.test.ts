import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { CraftStore, type JsonObject } from "craft-common-store-local/store";
import { craftPaths } from "craft-common-store-local/paths";
import { MemoryLedgerKernel } from "../memory-ledger.ts";
import { MemoryGovernanceKernel } from "../memory-governance.ts";
import { MemoryConsolidationKernel } from "../memory-consolidation.ts";
import { memoryProjectId, withMemoryProjectFence, withMemoryRecordFence } from "../memory-project-fence.ts";

type FencedStore = CraftStore & { withProjectLifecycleFence<T>(projectId: string, operation: () => T): T };

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "craft-memory-project-fence-"));
  const paths = craftPaths(join(root, "data"));
  const holder = await new CraftStore(paths).open();
  const store = await new CraftStore(paths).open();
  for (const id of ["p", "q"]) {
    const project = join(root, id); await mkdir(project);
    store.create("scope_alias", `alias-${id}`, { status: "active", alias_kind: "path", alias: project, scope: { kind: "project", id } });
  }
  store.create("knowledge_source", "source", { status: "active", trust: "verified", scope: { kind: "global", id: "global" } });
  store.create("evidence", "evidence", { source_type: "human", confidence: "bounded" });
  const ledger = new MemoryLedgerKernel(store);
  return { root, holder: holder as FencedStore, store, ledger, governance: new MemoryGovernanceKernel(store, ledger), consolidation: new MemoryConsolidationKernel(store) };
}

function hasFence(store: CraftStore): boolean { return typeof (store as unknown as Partial<FencedStore>).withProjectLifecycleFence === "function"; }

test("project Ledger content, catalog and projection share one fence", async t => {
  const f = await fixture();
  try {
    if (!hasFence(f.holder)) { t.skip("requires local store source with project fence"); return; }
    const args = { memory_id: "ledger-p", source_id: "source", kind: "preference", scope_kind: "project", scope_id: "p", content: "Prefer short reviews." };
    f.holder.withProjectLifecycleFence("p", () => {
      assert.throws(() => f.ledger.remember(args), /fence is busy/u);
      assert.equal(f.store.find("memory_ledger", "ledger-p"), null);
      assert.equal(existsSync(join(f.root, "p", ".craft_data", "memory", "memory.md")), false);
      const other = f.ledger.remember({ ...args, memory_id: "ledger-q", scope_id: "q" });
      assert.equal((other.memory as JsonObject).id, "ledger-q");
    });
    const created = f.ledger.remember(args);
    assert.equal((created.memory as JsonObject).status, "active");
    assert.equal(existsSync(join(f.root, "p", ".craft_data", "memory", "memory.md")), true);
    f.holder.withProjectLifecycleFence("p", () => {
      assert.throws(() => f.ledger.remember(args), /fence is busy/u);
      assert.throws(() => f.ledger.files.sync({ kind: "project", id: "p" }), /fence is busy/u);
      assert.throws(() => f.ledger.transitionForGovernance({ memory_id: "ledger-p", status: "expired", reason: "expired" }), /fence is busy/u);
      assert.equal(f.store.get("memory_ledger", "ledger-p").status, "active");
    });
    assert.equal((f.ledger.transitionForGovernance({ memory_id: "ledger-p", status: "expired", reason: "expired" }).memory as JsonObject).status, "expired");
  } finally { f.store.close(); f.holder.close(); await rm(f.root, { recursive: true, force: true }); }
});

test("project governance holds its fence through candidate review and Ledger publication", async t => {
  const f = await fixture();
  try {
    if (!hasFence(f.holder)) { t.skip("requires local store source with project fence"); return; }
    const args = { candidate_id: "candidate-p", source_id: "source", kind: "preference", scope_kind: "project", scope_id: "p", content: "Prefer short reviews.", evidence_ids: ["evidence"], proposal_only: true };
    f.holder.withProjectLifecycleFence("p", () => {
      assert.throws(() => f.governance.propose(args), /fence is busy/u);
      assert.throws(() => f.governance.propose({ ...args, scope_kind: " project ", scope_id: " p " }), /fence is busy/u);
      assert.equal(f.store.find("memory_candidate", "candidate-p"), null);
    });
    assert.equal((f.governance.propose(args).candidate as JsonObject).status, "candidate");
    f.holder.withProjectLifecycleFence("p", () => {
      assert.throws(() => f.governance.review({ candidate_id: "candidate-p", decision: "approve", reviewer: "tester", reason: "reviewed" }), /fence is busy/u);
      assert.equal(f.store.get("memory_candidate", "candidate-p").status, "candidate");
    });
    assert.equal((f.governance.review({ candidate_id: "candidate-p", decision: "approve", reviewer: "tester", reason: "reviewed" }).candidate as JsonObject).status, "approved");
    f.holder.withProjectLifecycleFence("p", () => {
      assert.throws(() => f.governance.remember({ candidate_id: "candidate-p", memory_id: "committed-p" }), /fence is busy/u);
      assert.equal(f.store.find("memory_ledger", "committed-p"), null);
    });
    const committed = f.governance.remember({ candidate_id: "candidate-p", memory_id: "committed-p" }).memory as JsonObject;
    assert.equal(committed.id, "committed-p");
    const confirmation = { memory_id: "committed-p", scope_kind: "project", scope_id: "p", explicit_consent: true, expected_version: committed.version, evidence_ids: ["evidence"] };
    f.holder.withProjectLifecycleFence("p", () => {
      assert.throws(() => f.governance.confirm(confirmation), /fence is busy/u);
      assert.equal(f.store.count("memory_confirmation"), 0);
    });
    assert.equal((f.governance.confirm(confirmation).confirmation as JsonObject).memory_id, "committed-p");
    const first = { ...args, candidate_id: "conflict-a", topic: "review-style", content: "Prefer short reviews." };
    const second = { ...first, candidate_id: "conflict-b", content: "Prefer longer reviews." };
    f.governance.propose(first); f.governance.propose(second);
    const resolution = { candidate_id: "conflict-a", resolution: "dismiss", actor: "tester", reason: "not needed" };
    f.holder.withProjectLifecycleFence("p", () => {
      assert.throws(() => f.governance.resolveConflict(resolution), /fence is busy/u);
      assert.equal(f.store.get("memory_candidate", "conflict-a").status, "conflict_pending");
    });
    assert.equal((f.governance.resolveConflict(resolution).candidate as JsonObject).status, "rejected");
  } finally { f.store.close(); f.holder.close(); await rm(f.root, { recursive: true, force: true }); }
});

test("single-project episodic consolidation holds its fence through both records and content", async t => {
  const f = await fixture();
  try {
    if (!hasFence(f.holder)) { t.skip("requires local store source with project fence"); return; }
    const make = (memory_id: string, content: string) => f.consolidation.remember({ memory_id, scope: "project:p", content, source: "fixture" });
    const legacy = f.consolidation.remember({ memory_id: "episode-legacy", content: "Legacy task observation.", source: "fixture" });
    assert.deepEqual((legacy.memory as JsonObject).scope, { kind: "task", id: "legacy" });
    assert.throws(() => f.consolidation.consolidate({ memory_ids: [], scope: "task", content: "No inputs." }), /at least one id/u);
    f.consolidation.remember({ memory_id: "episode-legacy-b", content: "A second task observation.", source: "fixture" });
    const legacyMerged = f.consolidation.consolidate({ memory_ids: ["episode-legacy", "episode-legacy-b"], semantic_id: "semantic-legacy" });
    assert.equal((legacyMerged.memory as JsonObject).scope && ((legacyMerged.memory as JsonObject).scope as JsonObject).id, "legacy");
    f.holder.withProjectLifecycleFence("p", () => {
      assert.throws(() => make("episode-a", "First observation."), /fence is busy/u);
      assert.equal(f.store.find("episodic_memory", "episode-a"), null);
    });
    make("episode-a", "First observation."); make("episode-b", "Second observation.");
    const input = { semantic_id: "semantic-p", memory_ids: ["episode-a", "episode-b"], scope: "project:p", content: "Combined observation." };
    const originalGet = f.store.get.bind(f.store); let episodeReads = 0;
    f.store.get = ((kind, ...args) => {
      const current = originalGet(kind, ...args);
      return kind === "episodic_memory" && args[0] === "episode-a" && episodeReads++ > 0
        ? { ...current, version: Number(current.version) + 1 } : current;
    }) as typeof f.store.get;
    try { assert.throws(() => f.consolidation.consolidate({ ...input, semantic_id: "semantic-stale" }), /scope or version changed during write/u); }
    finally { f.store.get = originalGet; }
    f.holder.withProjectLifecycleFence("p", () => {
      assert.throws(() => f.consolidation.consolidate(input), /fence is busy/u);
      assert.equal(f.store.get("episodic_memory", "episode-a").consolidated, false);
      assert.equal(f.store.find("semantic_memory", "semantic-p"), null);
    });
    assert.equal((f.consolidation.consolidate(input).memory as JsonObject).id, "semantic-p");
    assert.equal(f.store.get("episodic_memory", "episode-a").consolidated, true);
    f.holder.withProjectLifecycleFence("p", () => {
      assert.throws(() => f.consolidation.resolve({ semantic_id: "semantic-p", status: "rejected" }), /fence is busy/u);
      assert.equal(f.store.get("semantic_memory", "semantic-p").status, "active");
    });
    assert.equal((f.consolidation.resolve({ semantic_id: "semantic-p", status: "rejected" }).memory as JsonObject).status, "rejected");
  } finally { f.store.close(); f.holder.close(); await rm(f.root, { recursive: true, force: true }); }
});

test("Memory fence preserves legacy scopes and rechecks a stale project binding", async t => {
  const f = await fixture();
  try {
    if (!hasFence(f.holder)) { t.skip("requires local store source with project fence"); return; }
    for (const value of [undefined, null, [], {}, { kind: "global", id: "global" }, { kind: "project" }, { kind: "project", id: "" }, "project", "project:", "global:global"]) {
      assert.equal(memoryProjectId(value), undefined);
    }
    assert.equal(memoryProjectId("project:project:p"), "project:p");
    assert.equal(memoryProjectId(" project: p "), "p");
    assert.equal(memoryProjectId({ kind: "project", id: "p" }), "p");
    assert.equal(memoryProjectId({ kind: " project ", id: " p " }), "p");
    assert.deepEqual(f.ledger.files.sync({ kind: "project", id: "legacy-unregistered" }), { status: "unavailable", reason: "scope_path_unavailable", count: 0 });
    f.store.create("memory_candidate", "candidate-q", { scope: { kind: "project", id: "q" }, status: "candidate", content: "q" });
    let invoked = false;
    assert.throws(() => withMemoryRecordFence(f.store, "memory_candidate", "candidate-q", { kind: "project", id: "p" }, 1, () => { invoked = true; }), /scope or version changed during write/u);
    assert.equal(invoked, false);
    assert.throws(() => withMemoryRecordFence(f.store, "memory_candidate", "candidate-q", { kind: "project", id: "q" }, 2, () => { invoked = true; }), /scope or version changed during write/u);
    assert.equal(invoked, false);
    assert.equal(withMemoryProjectFence(f.store, "task", () => "nonproject"), "nonproject");
    assert.equal(withMemoryRecordFence(f.store, "memory_candidate", "candidate-q", { kind: "global", id: "global" }, 1, () => "global"), "global");
    Object.defineProperty(f.store, "withProjectWriteFence", { value: undefined, configurable: true });
    assert.equal(withMemoryProjectFence(f.store, "project:p", () => "legacy-store"), "legacy-store");
  } finally { f.store.close(); f.holder.close(); await rm(f.root, { recursive: true, force: true }); }
});

test("governance consolidation fences one project and preserves mixed-project behavior", async t => {
  const f = await fixture();
  try {
    if (!hasFence(f.holder)) { t.skip("requires local store source with project fence"); return; }
    for (const [id, project] of [["p-a", "p"], ["p-b", "p"], ["q-a", "q"]]) {
      f.store.create("memory_candidate", id, { scope: { kind: "project", id: project }, status: "approved", content: `Sample ${id}.` });
    }
    assert.throws(() => f.governance.consolidate({ candidate_ids: ["p-a"], consolidation_id: "too-small", summary: "One candidate." }), /at least two ids/u);
    assert.throws(() => f.governance.confirm({ memory_id: "missing", explicit_consent: true }), /not found|unknown|missing/u);
    const same = { candidate_ids: ["p-a", "p-b"], consolidation_id: "same-project", summary: "Project summary." };
    f.holder.withProjectLifecycleFence("p", () => {
      assert.throws(() => f.governance.consolidate(same), /fence is busy/u);
      assert.equal(f.store.find("memory_consolidation", "same-project"), null);
      const mixed = f.governance.consolidate({ ...same, candidate_ids: ["p-a", "q-a"], consolidation_id: "mixed-project" });
      assert.equal((mixed.consolidation as JsonObject).id, "mixed-project");
    });
    assert.equal((f.governance.consolidate(same).consolidation as JsonObject).id, "same-project");
    const originalGet = f.store.get.bind(f.store); let reads = 0;
    f.store.get = ((kind, ...args) => {
      const current = originalGet(kind, ...args);
      return kind === "memory_candidate" && args[0] === "p-b" && reads++ > 0
        ? { ...current, version: Number(current.version) + 1 } : current;
    }) as typeof f.store.get;
    try { assert.throws(() => f.governance.consolidate({ ...same, consolidation_id: "stale-project" }), /scope or version changed during write/u); }
    finally { f.store.get = originalGet; }
  } finally { f.store.close(); f.holder.close(); await rm(f.root, { recursive: true, force: true }); }
});
