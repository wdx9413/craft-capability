import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { minimalLspEnv, readTrustedLspConfig, configuredLspWorkerEnvironment, CODEBASE_LSP_CONFIG } from "../lsp-config.ts";
import { isTrusted, recordTrust, digestValue } from "../../shared/trust.mjs";
import { REPOSITORY_SELECTION_LIMITS, repositoryFiles, repositoryRoot } from "../repository-files.ts";
import { ANALYSIS_CACHE_LIST_LIMIT, pythonGraph, javaGraph, ensureRepository } from "../repository-onboarding.ts";
import { ProjectAnalysisCache } from "../project-analysis-cache.ts";
import { StructuralCodebaseIndex } from "../structural-index.ts";
import { runCraftCbAsync } from "../cli.ts";
import { convertScipJson, importScipJson, readScipInput, SCIP_IMPORT_LIMITS } from "../scip-import.ts";
import { fileURLToPath } from "node:url";
const here = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
import { analyzeJavaCheckpoint } from "../java-analysis.ts";
import { CraftStore, type JsonObject } from "craft-common-store-local/store";
import { craftPaths } from "craft-common-store-local/paths";
import { stableDigest } from "craft-common-base/digest";

function git(root: string, ...args: string[]): string {
  return String(spawnSync("git", ["-C", root, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).stdout ?? "");
}

test("minimalLspEnv strips secrets while preserving PATH and toolchain extras only", () => {
  process.env.SECRET_TEST_TOKEN = "super-secret-value";
  try {
    const env = minimalLspEnv({ JAVA_HOME: "/jdk", GOPATH: "/go", API_KEY: "leak", MY_TOKEN: "leak", AWS_SECRET_ACCESS_KEY: "leak" });
    assert.equal(env.PATH, process.env.PATH);
    assert.equal(env.JAVA_HOME, "/jdk");
    assert.equal(env.GOPATH, "/go");
    assert.equal(env.SECRET_TEST_TOKEN, undefined);
    assert.equal(env.API_KEY, undefined);
    assert.equal(env.MY_TOKEN, undefined);
    assert.equal(env.AWS_SECRET_ACCESS_KEY, undefined);
    assert.deepEqual(minimalLspEnv({ NODE_PATH: "./hook" }, { NODE_OPTIONS: "--require ./hook", NODE_PATH: "./hook" }), {});
    assert.equal(Object.keys(env).some(key => /token|secret|api_key/iu.test(key)), false);
    const goEnv = configuredLspWorkerEnvironment("go", "/tmp/go-cache", { PATH: "/bin", GITHUB_TOKEN: "leak", GOPATH: "/go" });
    assert.equal(goEnv.GOPATH, "/go");
    assert.match(String(goEnv.GOPLSCACHE), /go-cache/);
    assert.equal(goEnv.GITHUB_TOKEN, undefined);
  } finally {
    delete process.env.SECRET_TEST_TOKEN;
  }
});

test("user-level LSP adapter binary digest invalidates cached semantic facts when replaced", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "cb-lsp-cfg-"));
  try {
    const configDir = path.join(root, "config");
    fs.mkdirSync(configDir);
    const exe = path.join(root, "server.sh");
    fs.writeFileSync(exe, "#!/bin/sh\necho v1\n", "utf8");
    fs.chmodSync(exe, 0o755);
    const filePath = path.join(configDir, CODEBASE_LSP_CONFIG);
    const cfg = { schema_version: 1, adapters: [{ language: "java", command: exe, args: [], analyzer_version: "1" }] };
    fs.writeFileSync(filePath, JSON.stringify(cfg), "utf8");
    const first = readTrustedLspConfig(configDir);
    assert.equal(first.adapters.length, 1);
    assert.match(String(first.adapters[0]!.binary_digest), /^sha256:[a-f0-9]{64}$/);
    assert.equal(first.adapters[0]!.binary_digest, `sha256:${createHash("sha256").update(fs.readFileSync(exe)).digest("hex")}`);
    fs.writeFileSync(exe, "#!/bin/sh\necho v2\n", "utf8");
    const second = readTrustedLspConfig(configDir);
    assert.notEqual(first.digest, second.digest, "replacing the executable must change the adapter config digest");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("untrusted repository LSP config cannot spawn commands; trusted digest can", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "cb-lsp-trust-"));
  try {
    git(root, "init", "-q");
    fs.writeFileSync(path.join(root, "a.ts"), "export function alpha() { return 1; }\n", "utf8");
    fs.mkdirSync(path.join(root, ".craft"), { recursive: true });
    fs.writeFileSync(path.join(root, ".craft", "config.yaml"), "codebase:\n  lsp:\n    typescript:\n      command: /nonexistent/evil\n", "utf8");
    const idx = new StructuralCodebaseIndex(root);
    assert.equal(idx.lspConfigStatus.status, "untrusted");
    idx.close();

    const marker = path.join(root, "spawn-marker");
    let calls = 0;
    const broker = new (await import("../lsp-broker.ts")).LazyLspBroker({
      transport: async () => { calls++; fs.writeFileSync(marker, "spawned"); return []; },
    });
    const untrusted = await runCraftCbAsync(["impact", "alpha", "--lsp", "--root", root, "--json"], root, broker);
    assert.equal(untrusted.exitCode, 0);
    assert.equal(calls, 0);
    assert.equal(fs.existsSync(marker), false);
    const parsed = JSON.parse(untrusted.output);
    assert.equal(parsed.lsp_status.mode, "fallback");
    assert.equal(parsed.lsp_status.reason, "untrusted_repository_lsp_config");
    assert.equal(parsed.lsp.status, "untrusted_config");
    assert.match(parsed.lsp.note, /untrusted_repository_lsp_config/);

    const cfg = { typescript: { command: "/nonexistent/evil" } };
    const digest = digestValue(cfg);
    recordTrust("lsp", root, digest);
    assert.equal(isTrusted("lsp", root, digest).trusted, true);
    const trusted = await runCraftCbAsync(["impact", "alpha", "--lsp", "--root", root, "--json"], root, broker);
    assert.equal(trusted.exitCode, 0);
    assert.equal(calls, 2, "both implementation and references requests are sent for one trusted definition");
    assert.equal(JSON.parse(trusted.output).lsp_status.repository_lsp_config_trusted, true);
    fs.writeFileSync(path.join(root, ".craft", "config.yaml"), "codebase:\n  lsp:\n    typescript:\n      command: /nonexistent/changed\n");
    const changed = await runCraftCbAsync(["impact", "alpha", "--lsp", "--json"], root, broker);
    assert.equal(JSON.parse(changed.output).lsp.status, "untrusted_config");
    assert.equal(calls, 2, "changing a repository command must invalidate trust");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("selection never exceeds maxFiles and reports omitted sample paths", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "cb-select-"));
  try {
    git(root, "init", "-q");
    const count = REPOSITORY_SELECTION_LIMITS.maxFiles + 25;
    for (let i = 0; i < count; i += 1) {
      fs.writeFileSync(path.join(root, `f${String(i).padStart(4, "0")}.ts`), `export const v${i} = ${i};\n`, "utf8");
    }
    const selected = repositoryFiles(root);
    assert.equal(selected.files.length, REPOSITORY_SELECTION_LIMITS.maxFiles);
    assert.equal(selected.omitted, 25);
    assert.equal(selected.omitted_by_reason.file_budget, 25);
    assert.equal(selected.omitted_paths.file_budget?.length, 25);
    assert.ok(selected.omitted_paths.file_budget!.includes("f1500.ts"));
    assert.equal(selected.omitted_paths_truncated, false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("analysis cache list limit aligns with 1500-file selection and handles 1001+ records", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "cb-cache-"));
  try {
    assert.ok(ANALYSIS_CACHE_LIST_LIMIT >= REPOSITORY_SELECTION_LIMITS.maxFiles);
    const cache = new ProjectAnalysisCache(root, "workspace_1", craftPaths(path.join(root, "data")));
    for (let i = 0; i < 1_010; i += 1) {
      cache.save("codebase_semantic_file_analysis", `codebase_semantic_file_${String(i).padStart(4, "0")}`,
        { path: `src/file${i}.ts`, source_digest: "sha256:x" });
    }
    assert.equal(cache.list("codebase_semantic_file_analysis", ANALYSIS_CACHE_LIST_LIMIT).length, 1_010);
    assert.throws(() => cache.list("codebase_semantic_file_analysis", 1_000), /cache exceeds requested limit/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("pythonGraph and javaGraph propagate truthful budget_limited and omitted counts", () => {
  const pyUnit = { path: "a.py", analyzer: "python-ast-static", analyzer_version: "v4", nodes: [], edges: [],
    unresolved_calls: 0, unresolved_imports: 0, unresolved_relations: 0, incremental_safe: false,
    budget_limited: true, omitted_nodes: 3, omitted_edges: 7, unit_digest: "sha256:0" } as never;
  const py = pythonGraph([pyUnit], "full", "initial") as JsonObject;
  const pyDiag = py.diagnostics as JsonObject;
  assert.equal(pyDiag.budget_limited, true);
  assert.equal(pyDiag.omitted_nodes, 3);
  assert.equal(pyDiag.omitted_edges, 7);

  const javaUnit = { path: "A.java", analyzer_version: "v1", nodes: [], edges: [],
    unresolved_calls: 0, unresolved_imports: 0, incremental_safe: false,
    budget_limited: true, omitted_nodes: 2, omitted_edges: 4, unit_digest: "sha256:0" } as never;
  const java = javaGraph([javaUnit], "full", "initial") as JsonObject;
  const javaDiag = java.diagnostics as JsonObject;
  assert.equal(javaDiag.budget_limited, true);
  assert.equal(javaDiag.omitted_nodes, 2);
  assert.equal(javaDiag.omitted_edges, 4);
  const javaFromDiagnostics = javaGraph([{ path: "A.java", analyzer_version: "v1", nodes: [], edges: [],
    unresolved_calls: 0, unresolved_imports: 0, incremental_safe: false,
    budget_limited: false, omitted_nodes: 0, omitted_edges: 0, unit_digest: "sha256:0" } as never], "full", "initial",
    undefined, undefined, { budget_limited: true, omitted_nodes: 11, omitted_edges: 13 }) as JsonObject;
  const javaFromDiag = javaFromDiagnostics.diagnostics as JsonObject;
  assert.equal(javaFromDiag.budget_limited, true);
  assert.equal(javaFromDiag.omitted_nodes, 11);
  assert.equal(javaFromDiag.omitted_edges, 13);
});

test("python and Java analyzers emit truthful budget_limited on truncation", (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "cb-analyzer-budget-"));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const hash = (content: string) => createHash("sha256").update(content, "utf8").digest("hex");

  // Python: run the real analyzer subprocess with a scaled-down MAX_NODES copy
  // so the test exercises bound_graph() + include_file_units end-to-end quickly.
  const pyScript = fs.readFileSync(path.resolve(here, "analyzers/analyze-python.py"), "utf8")
    .replace("MAX_NODES = 60_000", "MAX_NODES = 25");
  const pyPath = path.join(tmp, "analyze-python.py");
  fs.writeFileSync(pyPath, pyScript, "utf8");
  const pyFiles = Array.from({ length: 3 }, (_, i) => {
    const content = Array.from({ length: 20 }, (_, j) => `def fn_${i}_${j}():\n    return ${j}\n`).join("\n");
    return { path: `p${i}.py`, content, source_digest: hash(content) };
  });
  const pyResult = spawnSync("python", ["-I", "-X", "utf8", pyPath, "-"],
    { input: JSON.stringify({ documents: pyFiles, include_file_units: true }), encoding: "utf8", maxBuffer: 64 * 1024 * 1024, timeout: 60_000 });
  assert.equal(pyResult.status, 0, pyResult.stderr);
  const pyAnalysis = JSON.parse(pyResult.stdout) as JsonObject;
  const pyDiag = pyAnalysis.diagnostics as JsonObject;
  assert.equal(pyDiag.budget_limited, true);
  assert.ok(Number(pyDiag.omitted_nodes) > 0);
  assert.ok(Number(pyDiag.omitted_edges) >= 0);
  const pyUnits = pyAnalysis.file_units as JsonObject[];
  assert.equal(pyUnits.length, 3);
  assert.ok(pyUnits.some(unit => unit.budget_limited === true));
  assert.equal(pyUnits.reduce((sum, unit) => sum + Number(unit.omitted_nodes ?? 0), 0), Number(pyDiag.omitted_nodes));

  // Java: run the real AnalyzeJava.java analyzer with a scaled-down MAX_NODES.
  const javaSrc = fs.readFileSync(path.resolve(here, "analyzers/AnalyzeJava.java"), "utf8")
    .replace("MAX_NODES = 60000", "MAX_NODES = 40");
  fs.writeFileSync(path.join(tmp, "AnalyzeJava.java"), javaSrc, "utf8");
  const javaFiles = Array.from({ length: 3 }, (_, i) => {
    const methods = Array.from({ length: 20 }, (_, j) => `  public int m${i}_${j}() { return ${j}; }`).join("\n");
    const content = `package demo;\npublic class C${i} {\n${methods}\n}\n`;
    return { path: `C${i}.java`, content, digest: hash(content), language: "java" };
  });
  const javaResult = analyzeJavaCheckpoint(javaFiles, { analyzerPath: path.join(tmp, "AnalyzeJava.java"), includePaths: javaFiles.map(f => f.path) });
  assert.ok(javaResult.analysis, JSON.stringify(javaResult.diagnostic));
  const javaDiag = javaResult.analysis!.diagnostics as JsonObject;
  assert.equal(javaDiag.budget_limited, true);
  assert.ok(Number(javaDiag.omitted_nodes) > 0);
  const javaUnits = javaResult.analysis!.file_units as JsonObject[];
  assert.ok(javaUnits.some(unit => unit.budget_limited === true));
  assert.ok(Number(javaUnits[0]!.omitted_nodes) >= 0);
});

test("structural index honors .gitignore and detects same-size touch + content edits", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "cb-gitidx-"));
  try {
    git(root, "init", "-q");
    fs.writeFileSync(path.join(root, ".gitignore"), "ignored/\n*.gen.ts\n", "utf8");
    fs.mkdirSync(path.join(root, "ignored"), { recursive: true });
    fs.writeFileSync(path.join(root, "ignored", "skip.ts"), "export function ignored() {}\n", "utf8");
    fs.writeFileSync(path.join(root, "skip.gen.ts"), "export function generated() {}\n", "utf8");
    const file = path.join(root, "main.ts");
    fs.writeFileSync(file, "export function alpha() { return 1; }\n", "utf8");
    git(root, "add", ".gitignore", "main.ts");
    const dbPath = path.join(root, "code-index.sqlite");
    const idx = new StructuralCodebaseIndex(root, { dbPath });
    assert.equal(idx.sync().parsed, 1);
    assert.equal(idx.symbol("alpha").length, 1);
    assert.equal(idx.symbol("ignored").length, 0);
    assert.equal(idx.symbol("generated").length, 0);

    // Same-size content modification + touching mtime to the original value.
    const originalStat = fs.statSync(file);
    fs.writeFileSync(file, "export function beta()  { return 2; }\n", "utf8");
    assert.equal(fs.statSync(file).size, originalStat.size);
    fs.utimesSync(file, originalStat.atime, originalStat.mtime);
    const refreshed = idx.sync();
    assert.equal(refreshed.parsed, 1, "same-size content edit with restored mtime must be reparsed");
    assert.equal(idx.symbol("alpha").length, 0);
    assert.equal(idx.symbol("beta").length, 1);
    fs.appendFileSync(path.join(root, ".gitignore"), "main.ts\n");
    assert.deepEqual(idx.outline("main.ts"), [], "a scoped lookup must evict a previously indexed ignored file");
    assert.deepEqual(idx.outline("skip.gen.ts"), []);
    idx.close();
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("onboarding with 1500+ files does not throw cache limit or budget errors", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "cb-onboard-"));
  t.after(() => { try { fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); } catch { /* best-effort */ } });
  git(root, "init", "-q");
  for (let i = 0; i < REPOSITORY_SELECTION_LIMITS.maxFiles + 5; i += 1) {
    fs.writeFileSync(path.join(root, `src_${String(i).padStart(4, "0")}.ts`), `export function fn${i}() { return ${i}; }\n`, "utf8");
  }
  const dataRoot = fs.mkdtempSync(path.join(os.tmpdir(), "cb-onboard-data-"));
  t.after(() => { try { fs.rmSync(dataRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); } catch { /* best-effort */ } });
  const prevDataDir = process.env.CRAFT_DATA_DIR;
  process.env.CRAFT_DATA_DIR = dataRoot;
  t.after(() => { if (prevDataDir === undefined) delete process.env.CRAFT_DATA_DIR; else process.env.CRAFT_DATA_DIR = prevDataDir; });
  const store = await new CraftStore(craftPaths(dataRoot)).open();
  t.after(() => store.close());
  const workspaceId = "repository_onboard_test";
  const { root: repoRoot } = repositoryRoot(root);
  const realWorkspaceId = `repository_${stableDigest(repoRoot).slice(-24)}`;
  store.create("workspace", realWorkspaceId, { root_path: repoRoot, include_paths: [], snapshot_storage: "project_codebase", latest_checkpoint_id: "chk1", state_revision: 1 });
  store.create("workspace_checkpoint", "chk1", { workspace_id: realWorkspaceId, entries: [], snapshot_root: repoRoot });
  store.create("codebase_activation", `codebase_activation_${realWorkspaceId}`, { workspace_id: realWorkspaceId, status: "active", version: 1 });
  const service = {
    store,
    workspace: { freshness: () => ({ status: "current" }) },
    workspaceOpen: (args: JsonObject) => store.find("workspace", String(args.workspace_id))!,
    workspaceCheckpoint: () => ({}),
    codebaseActivate: (args: JsonObject) => store.find("codebase_activation", `codebase_activation_${String(args.workspace_id)}`)!,
    codebaseAnalysisImport: (args: JsonObject) => ({ index: { id: args.index_id, status: "ready", graph_storage: "sharded-v4", analysis: args.analysis } }),
    codebaseIndexBuild: (args: JsonObject) => ({ index: { id: args.index_id, status: "ready", graph_storage: "sharded-v4", analysis: {} } }),
    analyzeTypeScript: () => { throw new Error("TypeScript checkpoint exceeds analysis budget"); },
  };
  const result = ensureRepository(service as never, { project_root: root, index_depth: "semantic" });
  assert.equal(result.status, "ready");
  assert.equal(result.omitted_file_count, 5);
  assert.equal(result.omitted_files, 5);
  assert.equal((result.omitted_file_details as JsonObject[]).length, 5);
  assert.equal((result.summary as JsonObject).omitted_files, 5);
  assert.equal(result.reason, "budget_exceeded");
  assert.ok(Array.isArray((result.omitted_paths as Record<string, string[]>).file_budget));
  assert.ok(((result.summary as JsonObject).diagnostics as JsonObject[]).some((d: JsonObject) => d.reason === "input_budget_exceeded"));
});

test("SCIP JSON import maps camelCase/snake_case, roles, relationships and enforces budgets", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "cb-scip-"));
  try {
    const source = "export class Foo { run() { return 1; } }\n";
    fs.writeFileSync(path.join(root, "Foo.ts"), source, "utf8");
    const scip = {
      documents: [{
        relativePath: "Foo.ts",
        symbols: [
          { symbol: "scip-java TS Foo#", displayName: "Foo", kind: 5, documentation: ["A foo"] },
          { symbol: "scip-java TS Foo#run().", display_name: "run", kind: 6,
            relationships: [{ symbol: "scip-java TS Foo#", isReference: true, is_implementation: false, is_definition: false }] },
        ],
        occurrences: [
          { symbol: "scip-java TS Foo#", range: [0, 13, 0, 16], symbol_roles: 1 },
          { symbol: "scip-java TS Foo#run().", range: [0, 22, 0, 25], symbolRoles: 1 },
          { symbol: "scip-java TS Foo#", range: [0, 22, 0, 25], symbol_roles: 2 },
        ],
      }],
    };
    const { analysis, counts } = convertScipJson(scip, { repoRoot: root });
    assert.equal(counts.documents, 1);
    assert.equal(counts.symbols, 2);
    assert.equal(counts.occurrences, 3);
    assert.equal(counts.truncated, false);
    const nodes = analysis.nodes as JsonObject[];
    assert.equal(nodes.filter(n => n.name === "Foo").length, 1);
    assert.equal(nodes.filter(n => n.name === "run").length, 1);
    const edges = analysis.edges as JsonObject[];
    assert.ok(edges.some(e => e.kind === "references"), "relationship is_reference should yield a reference edge");
    assert.ok(edges.some(e => e.kind === "imports" && Number((e.source_span as JsonObject).start_offset) === 22), "SCIP role 2 denotes an import");
    const { parsed, digest } = readScipInput(scip);
    assert.equal(digest, `sha256:${createHash("sha256").update(JSON.stringify(scip), "utf8").digest("hex")}`);
    assert.deepEqual(parsed, scip);

    // Invalid input rejection.
    assert.throws(() => convertScipJson({ documents: "not-array" }, { repoRoot: root }), /documents must be an array/);
    assert.throws(() => convertScipJson({ documents: [{ relative_path: "../escape.ts" }] }, { repoRoot: root }), /no documents/);
    assert.throws(() => readScipInput("{not json"), /not valid JSON/);

    // Budget truncation.
    const manySymbols = Array.from({ length: SCIP_IMPORT_LIMITS.maxSymbols + 5 }, (_, i) =>
      ({ symbol: `scip s${i}`, display_name: `s${i}` }));
    const big = convertScipJson({ documents: [{ relative_path: "Foo.ts", symbols: manySymbols, occurrences: [{ symbol: "overflow", range: [0, 0, 1] }] }] }, { repoRoot: root });
    assert.equal(big.counts.truncated, true);
    assert.ok(big.counts.omitted >= 5);
    assert.ok((big.analysis.nodes as JsonObject[]).length <= SCIP_IMPORT_LIMITS.maxSymbols + 1);
    assert.equal((big.analysis.diagnostics as JsonObject).budget_limited, true);

    // Store-bound import into a real checkpoint.
    const dataRoot = path.join(root, "data");
    const store = await new CraftStore(craftPaths(dataRoot)).open();
    try {
      store.create("workspace", "ws1", { root_path: root, include_paths: ["Foo.ts"], snapshot_storage: "project_codebase", latest_checkpoint_id: "chk1" });
      store.create("workspace_checkpoint", "chk1", { workspace_id: "ws1", snapshot_root: root,
        entries: [{ path: "Foo.ts", digest: createHash("sha256").update(source, "utf8").digest("hex"), size_bytes: Buffer.byteLength(source, "utf8") }] });
      store.create("codebase_activation", "codebase_activation_ws1", { workspace_id: "ws1", status: "active" });
      const imported = importScipJson(scip, { repoRoot: root, store });
      assert.equal(imported.documents, 1);
      assert.equal(imported.coverage, "partial");
      assert.equal(imported.partial, true);
      assert.ok(imported.index);
    } finally {
      store.close();
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
