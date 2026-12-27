import assert from "node:assert/strict";
import childProcess, { execFileSync, spawnSync } from "node:child_process";
import { compareContract } from '../contracts.ts';
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { syncBuiltinESMExports } from 'node:module';
import { stableDigest } from "craft-common-base/digest";
import { CraftStore, type JsonObject } from "craft-common-store-local/store";
import { craftPaths, projectStorageDirectory } from "craft-common-store-local/paths";
import { runCraftCb, runCraftCbAsync } from "../cli.ts";
import { StructuralCodebaseIndex } from "../structural-index.ts";
import { GRAPH_BUDGET } from "../graph-budget.ts";
import { CodebaseIndexKernel, relationDiagnosticsSummary } from "../codebase-index.ts";
import { LazyLspBroker, detectInstalledLspServer, normalizeLspLocations } from "../lsp-broker.ts";
import { configuredLspWorkerEnvironment, minimalLspEnv, readTrustedLspConfig } from '../lsp-config.ts';
import { analyzeLspSnapshot } from '../lsp-stdio-client.ts';
import { ProjectAnalysisCache } from "../project-analysis-cache.ts";
import { ProjectGraphStore } from "../project-graph-store.ts";
import { ensureRepository, javaGraph, pythonGraph, type RepositoryOnboardingPort } from "../repository-onboarding.ts";
import { repositoryFiles } from "../repository-files.ts";
import { convertScipJson, importScipJson, readScipInput, SCIP_IMPORT_LIMITS } from "../scip-import.ts";
import { analyzeJavaCheckpoint, resolveJavaAnalyzerPath, resolveJavaControlFlowAnalyzerPath } from "../java-analysis.ts";
import { analyzePythonCheckpoint, resolvePythonAnalyzerPath } from "../python-analysis.ts";

test('an actual broker subprocess gets only its language toolchain and no ambient credentials', async t => {
  const { root } = await fixture(t);
  const previous = { ...process.env };
  t.after(() => {
    for (const key of ['JAVA_HOME', 'GOPATH', 'GOMODCACHE', 'CRAFT_SAMPLE_PRIVATE']) {
      if (previous[key] === undefined) delete process.env[key]; else process.env[key] = previous[key];
    }
  });
  Object.assign(process.env, { JAVA_HOME: 'fixture-java', GOPATH: 'fixture-go', GOMODCACHE: 'fixture-cache', CRAFT_SAMPLE_PRIVATE: 'fixture' });
  assert.equal(configuredLspWorkerEnvironment('java', root).JAVA_HOME, 'fixture-java');
  assert.equal(configuredLspWorkerEnvironment('java', root, {}).JAVA_HOME, undefined);
  assert.equal(detectInstalledLspServer('go', { PATH: root }), undefined);
  for (const language of ['java', 'go']) {
    const file = path.join(root, language + '.json');
    const program = `const e=process.env; require('node:fs').writeFileSync(process.argv[1], JSON.stringify([e.JAVA_HOME,e.GOPATH,e.GOMODCACHE,e.CRAFT_SAMPLE_PRIVATE]));`;
    const broker = new LazyLspBroker();
    const result = await broker.query({ cwd: root, language, command: process.execPath, args: ['-e', program, file], queryTimeoutMs: 3000 }, 'textDocument/references', {});
    assert.equal(result.mode, 'syntactic_fallback');
    assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), language === 'java' ? ['fixture-java', null, null, null] : [null, 'fixture-go', 'fixture-cache', null]);
    assert.equal(broker.activeCount(), 0);
  }
});

test('TypeScript flow queries distinguish bounded graphs from oversized snapshots', async t => {
  const src = 'export function alpha(x: number) { return x + 1; }';
  const { kernel, workspace_id } = await fixture(t, { 'normal.ts': src + '\nexport class Example {}', 'large.ts': src + ' '.repeat(1_000_001) });
  const index = kernel.build({ workspace_id, analyzer: 'heuristic' }).index as JsonObject;
  const nonFunction = (kernel.findSymbol({ index_id: index.id, query: 'Example' }).symbols as JsonObject[])[0]!;
  assert.throws(() => kernel.controlFlow({ index_id: index.id, node_id: nonFunction.id }), /indexed function/);
  const symbols = kernel.findSymbol({ index_id: index.id, query: 'alpha' }).symbols as JsonObject[];
  assert.equal(symbols.length, 2);
  for (const symbol of symbols) {
    const query = { index_id: index.id, node_id: symbol.id, variable: 'x' };
    const control = kernel.controlFlow(query);
    const data = kernel.dataFlow(query);
    if (symbol.path === 'large.ts') {
      for (const result of [control, data]) {
        assert.equal(result.reason, 'budget_exceeded');
        assert.equal(result.status, 'partial');
        assert.equal(result.source_content_included, false);
      }
    } else {
      assert.ok((control.blocks as unknown[]).length);
      assert.ok((data.uses as unknown[]).length);
      assert.throws(() => kernel.dataFlow({ ...query, variable: 'x'.repeat(257) }), /variable name/);
    }
  }
});

const hash = (value: string) => createHash("sha256").update(value).digest("hex");
const cli = fileURLToPath(new URL("../cli.ts", import.meta.url));
async function fixture(t: TestContext, sources: Record<string, string> = { "a.ts": "export function alpha() {}\n" }, fileRecords = false) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cb-delivery-"));
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(dir, "repo-")));
  const data = path.join(dir, "data"), prior = process.env.CRAFT_DATA_DIR;
  process.env.CRAFT_DATA_DIR = data;
  const store = await new CraftStore(craftPaths(data)).open({ fileRecords });
  t.after(() => {
    store.close();
    if (prior === undefined) delete process.env.CRAFT_DATA_DIR; else process.env.CRAFT_DATA_DIR = prior;
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
  });
  execFileSync("git", ["init", "-q", root]);
  const workspace_id = `repository_${stableDigest(root).slice(-24)}`;
  const snapshot_root = path.join(projectStorageDirectory(store.paths, root), "codebase", "snapshots", workspace_id, "cp");
  fs.mkdirSync(snapshot_root, { recursive: true });
  const entries = Object.entries(sources).map(([name, source]) => {
    fs.writeFileSync(path.join(root, name), source);
    fs.writeFileSync(path.join(snapshot_root, name), source);
    return { path: name, digest: hash(source), size_bytes: Buffer.byteLength(source) };
  });
  store.create("workspace", workspace_id, { root_path: root, include_paths: Object.keys(sources).sort(), snapshot_storage: "project_codebase", latest_checkpoint_id: "cp", state_revision: 1 });
  store.create("workspace_checkpoint", "cp", { workspace_id, snapshot_root, entries });
  const kernel = new CodebaseIndexKernel(store);
  kernel.activate({ workspace_id });
  const service: RepositoryOnboardingPort = {
    store, workspace: { freshness: () => ({ status: "current" }) },
    workspaceOpen: () => assert.fail(), workspaceCheckpoint: () => assert.fail(), codebaseActivate: () => assert.fail(),
    codebaseAnalysisImport: (args, sources) => kernel.importAnalysis(args, sources), codebaseIndexBuild: args => kernel.build(args),
  };
  const configure = (language: string) => fs.writeFileSync(path.join(store.paths.configDir, "codebase-lsp.json"),
    JSON.stringify({ schema_version: 1, adapters: [{ language, command: process.execPath, args: ["--stdio"], request_timeout_ms: 1345 }] }));
  return { root, data, store, kernel, workspace_id, service, configure };
}

test('LSP worker and snapshot subprocess keep private environment values out of child processes', async t => {
  const { root, service, configure, data, store } = await fixture(t, { 'a.go': 'package main\n' });
  const content = 'package main\n';
  const output = path.join(data, 'env.json');
  const program = `require('node:fs').writeFileSync(process.argv[1], JSON.stringify([process.env.GOPATH, process.env.CRAFT_PRIVATE_TEST]));`;
  await assert.rejects(analyzeLspSnapshot({ cwd: root, command: process.execPath, args: ['-e', program, output], analyzer: 'fixture', analyzer_version: '1',
    documents: [{ path: 'a.go', language: 'go', content, source_digest: hash(content) }] }, 5000, { GOPATH: 'local', CRAFT_PRIVATE_TEST: 'hidden' }), /exited before completion/);
  assert.deepEqual(JSON.parse(fs.readFileSync(output, 'utf8')), ['local', null]);
  const limited = minimalLspEnv({ JAVA_HOME: undefined, CUSTOM: 'hidden' }, { Path: 'local' });
  assert.equal(limited.PATH, process.platform === 'win32' ? 'local' : undefined);
  assert.equal(limited.CUSTOM, undefined);
  const uri = 'file:///%not-an-escape';
  assert.equal(normalizeLspLocations([{ uri }], 'reference', root, 'utf-16')[0]!.relPath, uri);
  configure('go');
  const worker = path.join(data, 'worker.mjs');
  fs.writeFileSync(worker, `import fs from 'node:fs';
    const request = JSON.parse(fs.readFileSync(0,'utf8'));
    fs.writeFileSync(${JSON.stringify(output)}, JSON.stringify([request.documents[0].path, process.argv[2], !!process.env.GOCACHE, process.env.CRAFT_DATA_DIR]));
    console.log(JSON.stringify({ format:'craft-lsp-worker-failure-v1',reason:'server_unavailable' }));`);
  const prev = process.argv[1];
  try {
    process.argv[1] = worker;
    const result = ensureRepository(service, { project_root: root, index_depth: 'semantic', lsp: true });
    assert.match(JSON.stringify(result.summary), /unavailable/);
    assert.deepEqual(JSON.parse(fs.readFileSync(output, 'utf8')), ['a.go', '--craft-codebase-lsp-worker', true, null]);
  } finally { process.argv[1] = prev; }
  const realRead = fs.readSync;
  const interrupted = t.mock.method(fs, 'readSync', (...args: Parameters<typeof realRead>) => {
    if ((args[1] as Buffer).length === 1024 * 1024) throw Error('unreadable executable');
    return realRead(...args);
  });
  try {
    syncBuiltinESMExports();
    const [adapter] = readTrustedLspConfig(store.paths.configDir).adapters;
    assert.equal(adapter!.binary_digest, 'sha256:' + hash(adapter!.command));
  } finally {
    interrupted.mock.restore();
    syncBuiltinESMExports();
  }
});

test('onboarding retries oversized caches and exposes actual analyzer diagnostics and legacy graphs', async t => {
  const { root, service } = await fixture(t, { 'a.py': 'pass\n', 'A.java': 'class A {}\n', 'a.ts': 'export const a = 1;' });
  const args = { project_root: root, index_depth: 'semantic' };
  const broken = t.mock.method(ProjectAnalysisCache.prototype, 'list', () => { throw Error('storage offline'); });
  assert.throws(() => ensureRepository(service, args), /storage offline/);
  broken.mock.restore();
  let retried = 0;
  const overflow = t.mock.method(ProjectAnalysisCache.prototype, 'list', (_kind: string, limit: number) => {
    if (limit !== 10000) throw Error('cache exceeds requested limit');
    retried++;
    if (retried === 1) throw Error('cache exceeds requested limit');
    return [];
  });
  const result = ensureRepository({ ...service, analyzeTypeScript: () => { throw 'typescript fixture unavailable'; },
    analyzePython: () => ({ diagnostic: { language: 'python', reason: 'python_budget' } }),
    analyzeJava: () => ({ diagnostic: { language: 'java', reason: 'java_budget' } }) }, args);
  overflow.mock.restore();
  assert.ok(retried >= 3);
  assert.equal(result.reason, 'budget_exceeded');
  for (const detail of ['typescript fixture unavailable', 'python_budget', 'java_budget']) assert.ok(JSON.stringify(result.summary).includes(detail));
  const missing = await fixture(t, { 'a.py': 'pass\n', 'A.java': 'class A {}\n' });
  const empty = ensureRepository({ ...missing.service,
    analyzePython: () => ({ diagnostic: { language: 'python', status: 'unavailable' } }),
    analyzeJava: () => ({ diagnostic: { language: 'java', status: 'unavailable' } }) }, { ...args, project_root: missing.root });
  assert.match(JSON.stringify(empty.summary), /analysis_empty_or_invalid/);
  assert.notEqual((empty.summary as JsonObject).budget_limited, true);
  const other = await fixture(t, { 'A.java': 'class A {}\n' });
  const legacy = ensureRepository({ ...other.service, analyzeJava: ([file]) => ({ analysis: {
    analyzer: 'java-legacy', analyzer_version: '1', diagnostics: {}, nodes: [{ id: 'file_java', path: file!.path, source_digest: file!.digest,
      name: file!.path, language: 'java', kind: 'file', span: { start_offset: 0, end_offset: 0 } }], edges: [] } }) }, { ...args, project_root: other.root });
  assert.equal(legacy.status, 'ready');
  assert.match(JSON.stringify(legacy.summary), /java-legacy/);
});

test("impact only runs explicit user LSP, never autodetects PATH or approves repository config", async t => {
  const { root, data, configure } = await fixture(t);
  const commands: string[] = [];
  const broker = new LazyLspBroker({ transport: async spec => {
    commands.push(spec.command);
    assert.deepEqual(spec.args, ["--stdio"]);
    assert.equal(spec.queryTimeoutMs, 1345);
    return [];
  } });
  const bin = path.join(data, process.platform === "win32" ? "typescript-language-server.exe" : "typescript-language-server");
  fs.writeFileSync(bin, "", { mode: 0o755 });
  const prior = process.env.PATH;
  process.env.PATH = data + path.delimiter + prior;
  t.after(() => { process.env.PATH = prior; });
  const impact = (...args: string[]) => runCraftCbAsync(["impact", "alpha", "--json", ...args], root, broker);
  assert.equal(JSON.parse((await impact("--lsp")).output).lsp_status.reason, "not_configured");
  const absent = await runCraftCbAsync(['impact', 'absentSymbol', '--lsp', '--json'], root, broker);
  assert.equal(JSON.parse(absent.output).lsp.reason, 'symbol_not_found');
  fs.mkdirSync(path.join(root, ".craft"));
  fs.writeFileSync(path.join(root, ".craft/config.yaml"), "codebase:\n  lsp:\n    typescript:\n      command: evil\n");
  assert.equal((await impact("--trust-lsp")).exitCode, 2);
  assert.equal(JSON.parse((await impact("--lsp")).output).lsp.status, "untrusted_config");
  configure("typescript");
  assert.equal((await impact()).exitCode, 0);
  assert.equal(commands.length, 0);
  const syntheticFailure = new LazyLspBroker({ transport: async () => { throw Error('offline test'); } });
  const unavailable = await runCraftCbAsync(['impact', 'alpha', '--lsp', '--json'], root, syntheticFailure);
  assert.match(unavailable.output, /offline test/);
  const result = JSON.parse((await impact("--lsp")).output);
  assert.equal(result.lsp.status, "lsp");
  assert.equal(result.lsp_status.repository_lsp_config_trusted, false);
  assert.deepEqual(commands, [fs.realpathSync(process.execPath), fs.realpathSync(process.execPath)]);
});

test("semantic onboarding needs explicit LSP opt-in and never treats a disabled cache as an LSP result", async t => {
  const { root, service, configure } = await fixture(t, { "a.go": "package main\n" });
  configure("go");
  let calls = 0;
  service.analyzeLsp = request => {
    calls++;
    const doc = request.documents[0]!;
    return { analyzer: "lsp-go", analyzer_version: "1", edges: [], nodes: [{ id: "go_node", kind: "file", language: "go", name: doc.path,
      path: doc.path, source_digest: doc.source_digest, span: { start_offset: 0, end_offset: 0 } }] };
  };
  const args = { project_root: root, index_depth: "semantic" };
  const off = ensureRepository(service, args);
  assert.equal(calls, 0);
  const on = ensureRepository(service, { ...args, lsp: true });
  assert.equal(calls, 1);
  assert.notEqual(off.index_id, on.index_id);
  assert.equal(ensureRepository(service, { ...args, lsp: true }).reused, true);
  assert.equal(calls, 1);
});

test("analysis budgets survive graph merge, re-open and cache selection; no fabricated omissions", async t => {
  const { root, service, store, workspace_id } = await fixture(t, { "a.py": "pass\n", "A.java": "class A {}\n" });
  const unit = { analyzer: "python-ast", analyzer_version: "1", nodes: [], edges: [], unresolved_calls: 0, unresolved_imports: 0, unresolved_relations: 0, budget_limited: true };
  assert.equal((javaGraph([unit as never], "full", "test").diagnostics as JsonObject).omitted_nodes, 0);
  for (const build of [javaGraph, pythonGraph]) {
    const reused = build([unit as never], 'reuse', 'identical').diagnostics as JsonObject;
    assert.equal(reused.parsed_file_count, 0);
    assert.equal(reused.reused_file_count, 1);
    const full = build([unit as never], 'full', 'uncached').diagnostics as JsonObject;
    assert.equal(full.parsed_file_count, 1);
    assert.equal(full.reused_file_count, 0);
  }
  assert.equal((pythonGraph([{ ...unit, omitted_nodes: 3 } as never], "full", "test", 1, 0, { omitted_nodes: 0 }).diagnostics as JsonObject).omitted_nodes, 3);
  const analyze = (files: readonly { path: string; digest: string; language: string }[]) => ({ analysis: {
    diagnostics: { omitted_nodes: 2, omitted_edges: 3, budget_limited: true },
    file_units: files.map(f => ({ ...unit, path: f.path, source_digest: f.digest, budget_limited: false, nodes: [{ id: `file_${f.language}`, path: f.path,
      source_digest: f.digest, name: f.path, kind: "file", language: f.language, span: { start_offset: 0, end_offset: 0 } }] })),
  } });
  const args = { project_root: root, index_depth: "semantic" };
  for (const reused of [false, true]) {
    const result = ensureRepository({ ...service, analyzePython: analyze, analyzeJava: analyze }, args);
    assert.equal(result.reused, reused);
    assert.equal(result.reason, "budget_exceeded");
    assert.equal(result.partial, true);
    const diag = relationDiagnosticsSummary((result.summary as JsonObject).diagnostics);
    assert.equal(diag.omitted_nodes, 4);
    assert.equal(diag.omitted_edges, 6);
    assert.equal(diag.budget_limited, true);
    const cache = new ProjectAnalysisCache(root, workspace_id, store.paths);
    for (const language of ["python", "java"]) assert.deepEqual(cache.list(`codebase_${language}_file_analysis`, 1), []);
  }
});

test('selection accounts for skipped files near the byte limit and stops exactly at the shared limit', async t => {
  const { root, data } = await fixture(t, {});
  const index = new StructuralCodebaseIndex(root, { dbPath: path.join(data, 'empty.sqlite') });
  try { assert.deepEqual(index.sync(), { parsed: 0, reused: 0, removed: 0 }); } finally { index.close(); }
  const mb = 1024 * 1024;
  const content = 'x'.repeat(mb);
  for (let i = 0; i < 12; i++) {
    fs.writeFileSync(path.join(root, `f${i}.py`), content);
    fs.writeFileSync(path.join(root, `f${i}.ts`), content);
  }
  fs.writeFileSync(path.join(root, 'z.py'), 'py');
  fs.writeFileSync(path.join(root, 'z.ts'), 'ts');
  fs.symlinkSync(path.join(root, 'z.ts'), path.join(root, 'link.ts'));
  const exact = repositoryFiles(root);
  assert.equal(exact.files.length, 24);
  assert.equal(exact.omitted_by_reason.total_budget, 2);
  assert.equal(exact.omitted_by_reason.symlink, 1);
  fs.truncateSync(path.join(root, 'f0.py'), mb - 1);
  fs.writeFileSync(path.join(root, 'zz.py'), 'p');
  const last = repositoryFiles(root);
  assert.deepEqual(last.omitted_paths.total_budget, ['z.py', 'z.ts']);
  assert.ok(last.files.some(file => file.path === 'zz.py'));
});

test("selection caps total omitted detail across reasons; budget failures are partial, not silent success", async t => {
  const { root, service } = await fixture(t);
  for (let i = 0; i < 101; i++) fs.writeFileSync(path.join(root, `${i}.py`), "\0");
  fs.writeFileSync(path.join(root, "large.ts"), "x".repeat(1024 * 1024 + 1));
  const selected = repositoryFiles(root);
  assert.equal(selected.omitted, 102);
  assert.equal(selected.omitted_files.length, 100);
  assert.equal(selected.omitted_files_truncated, true);
  assert.ok(selected.omitted_files.some(file => file.path === "0.py" && file.reason === "binary"));
  const args = { project_root: root };
  const limited = ensureRepository({ ...service, codebaseAnalysisImport: () => { throw new Error("Codebase graph exceeds storage byte budget"); } }, args);
  assert.equal(limited.status, "partial");
  assert.equal(limited.reason, "budget_exceeded");
  assert.throws(() => ensureRepository({ ...service, codebaseAnalysisImport: () => { throw new Error("invalid snapshot"); } }, args), /invalid snapshot/);
  for (const reused of [false, true]) {
    const result = ensureRepository(service, args);
    assert.equal(result.reused, reused);
    assert.equal(result.omitted_file_count, 102);
    assert.equal(result.omitted_files, 102);
    assert.deepEqual(result.omitted_file_details, selected.omitted_files);
    assert.equal(result.omitted_files_truncated, true);
  }
});

test('SCIP provenance rejects conflicting text, snapshot and revision before publication', async t => {
  const source = 'let value = 2;';
  const { root, store } = await fixture(t, { 'a.ts': source });
  const docs = [{ relative_path: 'a.ts' }];
  const load = (metadata: JsonObject = {}, documents: unknown[] = docs) =>
    importScipJson({ documents, metadata }, { repoRoot: root, store });
  for (const text of ['', null, 'let value = 1;']) {
    assert.throws(() => load({}, [{ ...docs[0], text }]), /text mismatch/);
  }
  assert.throws(() => load({}, [...docs, { ...docs[0], text: 'stale' }]), /text mismatch/);
  assert.throws(() => load({ generation_snapshot: 'previous' }), /snapshot mismatch/);
  assert.throws(() => load({ sourceRevision: 'not-a-revision' }), /revision/);
  assert.throws(() => load({ source_revision: '0'.repeat(40) }), /revision/);
  assert.equal(store.list('codebase_index', 1).length, 0);
  const index = { documents: docs };
  assert.throws(() => convertScipJson(index, { repoRoot: root, allowedPaths: new Set() }), /outside/);
  assert.throws(() => load({ generationSnapshot: 'cp', generation_snapshot: 'x' }), /Conflicting/);
  const roles = load({}, [{ ...docs[0], occurrences: [{ symbol: 'x', range: [0, 1, 2], symbolRoles: -1 }] }]);
  assert.equal(roles.omitted, 1);
  fs.writeFileSync(path.join(root, 'index.json'), JSON.stringify(index));
  const cliImport = await runCraftCbAsync(['scip-import', 'index.json', '--generation-snapshot', 'cp'], root);
  assert.equal(JSON.parse(cliImport.output).provenance.source, 'checkpoint');
  assert.equal(runCraftCb(['impact', 'alpha', '--generation-snapshot', 'cp'], root).exitCode, 2);
  assert.equal(runCraftCb(['scip-import', '--generation-snapshot'], root).exitCode, 2);
  assert.match(runCraftCb(['--help'], root).output, /business-impact/);
  assert.equal(runCraftCb([], root).exitCode, 2);
  const revision = 'b'.repeat(40);
  const git = t.mock.method(childProcess, 'execFileSync', () => revision);
  syncBuiltinESMExports();
  try {
    const parse = (sourceRevision: string) => convertScipJson({ ...index, sourceRevision }, { repoRoot: root });
    assert.equal(parse(revision).provenance.revision, revision);
    assert.throws(() => parse('a'.repeat(40)), /revision mismatch/);
  } finally { git.mock.restore(); syncBuiltinESMExports(); }
  const unknown = load();
  assert.equal(unknown.provenance.source, 'unverified');
  assert.equal(unknown.provenance.revision, 'unknown');
  assert.equal(unknown.provenance.assumed_utf16, 1);
  assert.equal(load({}, [{ ...docs[0], text: source }]).provenance.source, 'text');
  const bound = load({ generationSnapshot: 'cp' });
  assert.equal(bound.provenance.source, 'checkpoint');
  assert.equal(bound.provenance.generation_snapshot, 'cp');
  assert.doesNotMatch(JSON.stringify(bound), /let value/);
  fs.writeFileSync(path.join(root, 'a.ts'), 'let value = 3;');
  assert.throws(() => load(), /checkpoint digest/);
});

test('SCIP position encodings convert to UTF-16 and omit invalid character boundaries', async t => {
  const text = '中𐀀foo\r\nend';
  const { root } = await fixture(t, { 'a.ts': text });
  const convert = (positionEncoding: unknown, start = 3) => convertScipJson({ documents: [{ relativePath: 'a.ts', text, positionEncoding,
    occurrences: [[0, start, start + 3], [0, start, 1, 2], [0, start, start + 4], [4, 1, 2], [0, 1, 2], [0, start, 0, 0]]
      .map(range => ({ symbol: 'foo', range })) }] }, { repoRoot: root });
  for (const [encoding, column] of [['UTF8CodeUnitOffsetFromLineStart', 7], ['UTF-16', 3], ['UTF32', 2], [1, 7], [2, 3], [3, 2], [0, 3]] as const) {
    const { analysis, counts } = convert(encoding, column);
    assert.deepEqual((analysis.edges as JsonObject[]).slice(0, 2).map(edge => edge.source_span),
      [{ start_offset: 3, end_offset: 6 }, { start_offset: 3, end_offset: 10 }]);
    assert.equal(counts.omitted, column === 2 ? 3 : 4);
  }
  assert.throws(() => convert('latin1'), /position encoding/);
  fs.writeFileSync(path.join(root, 'a.ts'), Buffer.from([0xff]));
  assert.throws(() => convert(2), /UTF-8/);
});

test('impact reports LSP query omissions and keeps successes alongside failed methods', async t => {
  const { root, configure } = await fixture(t, Object.fromEntries(Array.from({ length: 7 }, (_, i) => [`${i}.ts`, 'export function alpha() {}'])));
  configure('typescript');
  const broker = new LazyLspBroker({ transport: async (_, method, params) => {
    const uri = (params.textDocument as { uri: string }).uri;
    if (uri.endsWith('1.ts')) throw Error('timed out');
    if (method.endsWith('references')) throw Error('unsupported method');
    return [{ uri, line: 1 }];
  } });
  const run = (...args: string[]) => runCraftCbAsync(['impact', 'alpha', '--lsp', ...args], root, broker);
  const { lsp_status: status, locations } = JSON.parse((await run('--json')).output);
  assert.equal(status.mode, 'lsp');
  assert.equal(status.partial, true);
  assert.deepEqual([status.definitions, status.queried, status.omitted, status.failed], [7, 5, 2, 1]);
  assert.deepEqual(status.omitted_examples.map((item: JsonObject) => item.path), ['5.ts', '6.ts']);
  assert.equal(status.queries[0].methods[1].status, 'unsupported');
  assert.equal(status.queries[1].status, 'timeout');
  assert.equal(locations.length, 4);
  assert.match((await run()).output, /omitted=2/);
  const bounded = JSON.parse((await run('--json', '--max', '1')).output);
  assert.equal(bounded.locations.length, 1);
  assert.equal(bounded.lsp_status.omitted_locations, 3);
  const unavailable = new LazyLspBroker({ spawn: () => { throw Error('no process'); } });
  const rejected = await runCraftCbAsync(['impact', 'alpha', '--lsp', '--json'], root, unavailable);
  assert.equal(JSON.parse(rejected.output).lsp.reason, 'query_failed');
});

test('business impact selects a symbol or Git changes, preserves contract evidence and caps the combined output', async t => {
  const { root } = await fixture(t, {
    'orders.ts': `export function charge(req) {\n  publish('paid');\n  fetch('/orders');\n  db.query('SELECT id FROM orders');\n  return debit(req.price);\n}\nfunction unrelated() { emit('noise') }`,
    'order.schema.json': JSON.stringify({ properties: { price: { type: 'string' } } }),
    'consumer.ts': "subscribe('paid');\ncharge(order);\nread(order.price);",
    'order.test.ts': 'charge(order);\ncheck(order.price);',
  });
  const git = (...args: string[]) => execFileSync('git', ['-C', root, ...args], { encoding: 'utf8' }).trim();
  git('add', '--', 'orders.ts', 'consumer.ts', 'order.test.ts', 'order.schema.json');
  const base = git('write-tree');
  const run = (...args: string[]) => {
    const result = runCraftCb(['business-impact', '--json', '--base', base, ...args], root);
    assert.equal(result.exitCode, 0, result.output);
    return JSON.parse(result.output);
  };
  const scoped = run('charge');
  assert.equal(scoped.symbols[0].name, 'charge');
  assert.equal(scoped.upstream[0].path, 'consumer.ts');
  assert.ok(scoped.downstream.some((row: JsonObject) => row.name === 'debit'));
  assert.equal(scoped.tests[0].path, 'order.test.ts');
  assert.deepEqual(scoped.events.map((r: JsonObject) => r.name), ['paid', 'paid']);
  assert.equal(scoped.fields[0].name, 'price');
  assert.equal(scoped.tables[0].name, 'orders');
  assert.equal(scoped.contracts[0].name, '/orders');
  assert.equal(scoped.runtime.status, 'not_observed');
  assert.equal(scoped.unknown[0].basis, 'no-known-peer');
  assert.equal(run('missing').status, 'unresolved');
  fs.writeFileSync(path.join(root, 'order.schema.json'), JSON.stringify({ properties: { price: { type: 'number' } } }));
  const changes = run();
  assert.equal(changes.fields[0].basis, 'type-or-tag');
  assert.equal(changes.downstream[0].path, 'consumer.ts');
  assert.equal(changes.tests[0].name, 'price');
  assert.equal(run('--staged').status, 'unresolved');
  assert.equal(run('order.schema.json', '--max', '1').budget.contract_limited, true);
  const { root: peer } = await fixture(t, { 'client.ts': 'read(order.price);' });
  const compared = compareContract(root, 'order.schema.json', base, [peer]);
  assert.ok('consumers' in compared && compared.consumers?.[0].candidates[0].path === 'client.ts');
  fs.writeFileSync(path.join(root, 'new.test.ts'), "subscribe('paid')");
  assert.ok(run().tests.some((test: JsonObject) => test.path === 'new.test.ts'));
  assert.equal(run('missing.schema.json').status, 'unresolved');
  const tiny = run('orders.ts', '--max', '1');
  assert.equal(tiny.budget.returned, 1);
  assert.ok(tiny.budget.omitted > 0 && tiny.truncated);
  assert.equal(runCraftCb(['business-impact', '--max', '0'], root).exitCode, 1);
  fs.writeFileSync(path.join(root, 'order.schema.json'), '{');
  assert.equal(run('order.schema.json').unknown[0].basis, 'contract-unresolved');
});

test('business contract links keep the legacy shape and disclose scan limits', async () => {
  const { findContracts } = await import(new URL('../business.mjs', import.meta.url).href);
  const source = "// emit('ignore')\nprice: number\npublish('paid')";
  const files = [true, false].map((changed, index) => ({ repo: 0, index, changed, source }));
  const result = findContracts(files);
  assert.deepEqual(result.links.map((link: JsonObject) => link.kind), ['field', 'message']);
  assert.doesNotMatch(JSON.stringify(result), /paid|price|ignore/);
  const large = "emit('one')\n".repeat(33) + Array.from({ length: 2049 }, (_, i) => `emit('p${i}')`).join('\n');
  assert.equal(findContracts([{ ...files[0], source: large }]).partial, true);
});

const scip = { documents: [
  { relative_path: "usage.ts", occurrences: [{ symbol: "global", range: [0, 0, 3] }, { symbol: "global", range: [0, 4, 7], symbol_roles: 2 }, { symbol: "local 0", range: [0, 0, 3], symbol_roles: 1 }] },
  { relativePath: "impl.ts", symbols: [{ symbol: "global", displayName: "Foo", signatureDocumentation: { text: "class Foo" },
    relationships: [{ symbol: "local 0", isImplementation: true }] }], occurrences: [{ symbol: "global", range: [0, 6, 9], symbolRoles: 1 }, { symbol: "local 0", range: [0, 0, 5], symbolRoles: 1 }] },
] };

test("SCIP CLI stdin and file imports persist one queryable, checkpoint-bound graph with real symbol roles", async t => {
  const { root, kernel, workspace_id, store } = await fixture(t, { "usage.ts": "Foo Foo\n", "impl.ts": "class Foo {}\n" });
  const input = JSON.stringify(scip);
  const proc = spawnSync(process.execPath, [cli, "scip-import", "-", "--root", root, "--json"], { input, encoding: "utf8" });
  assert.equal(proc.status, 0, proc.stdout + proc.stderr);
  const imported = JSON.parse(proc.stdout);
  assert.equal(imported.symbols, 3);
  assert.equal(imported.source_digest, `sha256:${hash(input)}`);
  assert.equal(imported.index.graph_storage, "project-sharded-v5");
  const index_id = imported.index.id;
  fs.writeFileSync(path.join(root, "fixture.json"), input);
  const repeat = await runCraftCbAsync(["scip-import", "fixture.json", "--repo", root, "--json"]);
  assert.equal(JSON.parse(repeat.output).idempotent, true);
  const query = await runCraftCbAsync(["symbol", "Foo", "--index", index_id, "--json"], root);
  assert.equal(query.exitCode, 0, query.output);
  const [candidate] = JSON.parse(query.output).candidates;
  assert.equal(candidate.symbol.path, "impl.ts");
  assert.equal(candidate.symbol.signature_digest, `sha256:${hash("class Foo")}`);
  assert.equal(candidate.symbol.span.start_offset, 6);
  assert.deepEqual(candidate.relations.map((item: { edge: JsonObject }) => item.edge.kind).sort(), ["implements", "imports", "references"]);
  assert.equal((await runCraftCbAsync(["symbol", "Foo", "--index", index_id], path.dirname(root))).exitCode, 1);
  assert.throws(() => importScipJson(scip, { repoRoot: path.dirname(root), store, checkpointId: "cp" }), /workspace/);
  const other = kernel.build({ workspace_id, analyzer: "heuristic" });
  assert.notEqual((other.index as JsonObject).id, index_id);
  const result = kernel.findSymbol({ index_id, query: "Foo" });
  assert.equal((result.symbols as JsonObject[])[0]!.name, "Foo");
});

test("SCIP CLI distinguishes malformed input, missing checkpoints and oversized input; rejects links", async t => {
  const { root, data } = await fixture(t);
  const run = (...args: string[]) => runCraftCbAsync(["scip-import", ...args, "--json"], root);
  assert.equal((await run()).exitCode, 2);
  assert.throws(() => readScipInput(42), /JSON file path/);
  assert.throws(() => readScipInput('[]'), /JSON object/);
  assert.throws(() => readScipInput('{' + 'x'.repeat(SCIP_IMPORT_LIMITS.maxInputBytes)), /file budget/);
  assert.throws(() => convertScipJson(null, { repoRoot: root }), /Invalid SCIP JSON/);
  assert.throws(() => convertScipJson({ documentsList: false }, { repoRoot: root }), /must be an array/);
  fs.writeFileSync(path.join(root, "invalid.json"), "{");
  assert.equal((await run("invalid.json")).exitCode, 1);
  fs.writeFileSync(path.join(root, "index.json"), "{}");
  fs.truncateSync(path.join(root, "index.json"), SCIP_IMPORT_LIMITS.maxInputBytes + 1);
  const limited = JSON.parse((await run("index.json")).output);
  assert.equal(limited.status, "partial");
  assert.equal(limited.reason, "budget_exceeded");
  fs.symlinkSync(data, path.join(root, "external"), "junction");
  fs.writeFileSync(path.join(data, "secret.ts"), "fixture");
  assert.throws(() => convertScipJson({ documents: [{ relativePath: "external/secret.ts" }] }, { repoRoot: root }), /no documents/);
  const missing = await run(path.join(root, "invalid.json"), "--root", data);
  assert.match(missing.output, /checkpoint/);
});

test("prune and automatic retention keep the newest 500 query receipts only for the requested workspace", async t => {
  const { root, store, workspace_id, kernel } = await fixture(t, undefined, true);
  const { index } = kernel.build({ workspace_id, analyzer: "heuristic" });
  const kind = "codebase_query_receipt";
  store.create(kind, "foreign", { workspace_id: "elsewhere" });
  store.transaction(() => { for (let i = 0; i < 502; i++) store.create(kind, `old_${i}`, { workspace_id }); });
  const cliResult = await runCraftCbAsync(["prune", "--json"], root);
  assert.equal(cliResult.exitCode, 0, cliResult.output);
  assert.equal(JSON.parse(cliResult.output).removed, 2);
  assert.equal(store.find(kind, "old_1"), null);
  assert.ok(store.find(kind, "old_2"));
  const receipt = kernel.findSymbol({ index_id: (index as JsonObject).id, query: "alpha" }).receipt as JsonObject;
  assert.equal(store.find(kind, "old_2"), null);
  assert.ok(store.find(kind, "old_501"));
  assert.ok(store.find(kind, String(receipt.id)));
  assert.ok(store.find(kind, "foreign"));
  assert.equal(store.list(kind, 600).length, 501);
  assert.equal(kernel.prune({ workspace_id }).removed, 0);
});

test("graph publication rollback removes only newly staged files and subsequent onboarding keeps referenced shards", async t => {
  const { root, store, workspace_id, kernel, service } = await fixture(t);
  const graph = new ProjectGraphStore(root, workspace_id, store.paths);
  const kept = { id: "codebase_shard_existing" }, staged = { id: "codebase_edge_route_staged" };
  assert.throws(() => graph.remove('../outside'), /Invalid/);
  assert.equal(graph.remove('codebase_shard_absent'), false);
  const linked = path.join(graph.directory, 'codebase_shard_linked.json');
  fs.mkdirSync(graph.directory, { recursive: true });
  fs.symlinkSync(root, linked, 'junction');
  assert.throws(() => graph.remove('codebase_shard_linked'), /unsafe/);
  fs.unlinkSync(linked);
  graph.put(kept.id, kept);
  assert.throws(() => graph.publish([kept, staged], () => { throw new Error("commit failed"); }), /commit failed/);
  assert.deepEqual(fs.readdirSync(graph.directory), [`${kept.id}.json`]);
  assert.throws(() => graph.publish([staged, { ...kept, other: true }], () => ({})), /integrity/);
  assert.deepEqual(fs.readdirSync(graph.directory), [`${kept.id}.json`]);
  const retirement = Object.assign(new Error("retirement failed"), { committed: true });
  assert.throws(() => graph.publish([staged], () => { throw retirement; }), /retirement failed/);
  assert.deepEqual(graph.read(staged.id), staged);
  const index = kernel.build({ workspace_id, analyzer: "heuristic" }).index as JsonObject;
  assert.equal(ensureRepository(service, { project_root: root }).status, "ready");
  const result = kernel.findSymbol({ index_id: index.id, query: "alpha" });
  assert.equal((result.symbols as JsonObject[])[0]!.name, "alpha");
});

test("SCIP rejects invalid paths and accounts for bad records, duplicate edges, relationships and source budgets", async t => {
  const { root, store } = await fixture(t, { "a.ts": "abcdef" });
  const options = { repoRoot: root };
  assert.throws(() => readScipInput(root), /must be a file/);
  assert.throws(() => importScipJson({ documents: [{ relativePath: "outside.js" }] }, { ...options, store, checkpointId: "cp" }), /outside workspace/);
  assert.throws(() => importScipJson({ documents: [] }, { ...options, store, checkpointId: "other" }), /checkpoint/);
  const doc = { relativePath: "a.ts", symbols: [null, { symbol: "a", signature: "sig", relationships: [
    { symbol: "a", is_definition: true }, { symbol: "a", is_type_definition: true }, { symbol: "unknown" }, null,
  ] }], occurrences: [null, { symbol: "a", range: [] }, { symbol: "a", range: [0, 7, 8] },
    { symbol: "a", range: [0, 1, 3] }, { symbol: "a", range: [0, 1, 3] }] };
  const { counts, analysis } = convertScipJson({ documents: [null, {}, { relativePath: "missing.ts" }, doc, doc] }, options);
  assert.equal(counts.omitted, 10);
  assert.equal((analysis.diagnostics as JsonObject).budget_limited, false);
  assert.deepEqual((analysis.edges as JsonObject[]).map(edge => edge.kind), ["references", "definitions", "type_definition"]);
  fs.writeFileSync(path.join(root, "big.ts"), "x".repeat(1024 * 1024 + 1));
  assert.throws(() => convertScipJson({ documents: [{ relativePath: "big.ts" }] }, options), /source budget/);
  fs.writeFileSync(path.join(root, "a.ts"), "x".repeat(SCIP_IMPORT_LIMITS.maxEdges + 1));
  const occurrences = Array.from({ length: SCIP_IMPORT_LIMITS.maxEdges + 1 }, (_, i) => ({ symbol: "a", range: [0, i, i + 1] }));
  const capped = convertScipJson({ documents: [{ relativePath: "a.ts", occurrences }] }, options);
  assert.equal(capped.counts.edges, SCIP_IMPORT_LIMITS.maxEdges);
  assert.equal(capped.counts.omitted, 1);
  assert.equal((capped.analysis.diagnostics as JsonObject).budget_limited, true);
});

test("SCIP oversized stdin stops at the byte cap; CLI validates stored index usage", async t => {
  const { root } = await fixture(t);
  const large = path.join(root, "big.json");
  const fd = fs.openSync(large, "w+");
  try {
    fs.ftruncateSync(fd, SCIP_IMPORT_LIMITS.maxInputBytes + 1);
    const proc = spawnSync(process.execPath, [cli, "scip-import", "-", "--root", root, "--json"], { stdio: [fd, "pipe", "pipe"], encoding: "utf8" });
    assert.equal(proc.status, 0, proc.stderr);
    assert.equal(JSON.parse(proc.stdout).reason, "budget_exceeded");
  } finally { fs.closeSync(fd); }
  assert.equal(runCraftCb(["prune"], root).exitCode, 2);
  for (const args of [["prune", "--root"], ["prune", "--repo", "--json"], ["symbol", "x", "--index"], ["prune", "--index", "id"]])
    assert.equal((await runCraftCbAsync(args, root)).exitCode, 2);
});

test("empty, disabled and unchanged repository paths retain truthful omission metadata", async t => {
  const { root, service, store, workspace_id } = await fixture(t, {});
  const args = { project_root: root };
  assert.deepEqual(ensureRepository(service, args).omitted_file_details, []);
  store.remove("workspace", workspace_id);
  assert.equal(ensureRepository(service, args).omitted_file_count, 0);
  fs.writeFileSync(path.join(root, ".craft-codebase.json"), '{"enabled":false}');
  assert.equal(repositoryFiles(root).omitted_files_truncated, false);
});

test("TypeScript full and incremental graph units produce the same verified snapshot", async t => {
  const { root, service, store, workspace_id } = await fixture(t, { "a.ts": "export const a = 1;", "b.ts": "export const b = 2;" });
  const args = { project_root: root, index_depth: "semantic" };
  const first = ensureRepository(service, args);
  assert.equal(first.status, "ready");
  const cache = new ProjectAnalysisCache(root, workspace_id, store.paths);
  const units = cache.list("codebase_semantic_file_analysis", 2);
  assert.equal(units.length, 2);
  let freshness = 0;
  const rechecked = ensureRepository({ ...service, workspace: { freshness: () => ({ status: ++freshness === 1 ? "stale" : "current" }) } }, args);
  assert.equal(rechecked.reused, true);
  assert.equal(rechecked.omitted_files, 0);
  assert.deepEqual(rechecked.omitted_file_details, []);
  cache.remove("codebase_semantic_file_analysis", String(units[0]!.id));
  freshness = 0;
  const next = ensureRepository({ ...service, workspace: { freshness: () => ({ status: ++freshness < 3 ? "stale" : "current" }) } }, args);
  assert.equal(next.index_id, first.index_id);
  const diagnostics = ((next.summary as JsonObject).diagnostics as JsonObject[])[0]!;
  assert.equal(((diagnostics.languages as JsonObject[])[0]!.diagnostics as JsonObject).incremental_mode, "incremental");
  assert.equal(cache.list("codebase_semantic_file_analysis", 2).length, 2);
});

test("the graph importer distinguishes malformed input from an over-budget graph and supports database storage", async t => {
  const { store, kernel, workspace_id } = await fixture(t);
  const base = { workspace_id, checkpoint_id: "cp" };
  const analysis = { format: "craft-static-analysis-v1", analyzer: "fixture", analyzer_version: "1", edges: [] };
  assert.throws(() => kernel.importAnalysis({ ...base, analysis }), /are missing/);
  assert.throws(() => kernel.importAnalysis({ ...base, analysis: { ...analysis, nodes: Array(GRAPH_BUDGET.maxNodes + 1).fill({}) } }), /exceed budget/);
  const workspace = store.get("workspace", workspace_id);
  store.save("workspace", workspace_id, { ...workspace, snapshot_storage: "global" });
  const result = kernel.build({ workspace_id, analyzer: "heuristic" });
  assert.equal((result.index as JsonObject).graph_storage, "sharded-v4");
});

test("non-Git structural scopes stay in root and skip unsupported files", async t => {
  const { data } = await fixture(t);
  const index = new StructuralCodebaseIndex(data, { dbPath: path.join(data, "outline.sqlite") });
  try {
    fs.writeFileSync(path.join(data, "notes.txt"), "export const a=0;");
    assert.deepEqual(index.outline("notes.txt"), []);
    assert.equal(index.sync("..").parsed, 0);
  } finally { index.close(); }
});

test("analyzer subprocess buffer exhaustion is explicitly partial", () => {
  const execute = () => { throw Object.assign(new Error("buffer"), { code: "ENOBUFS" }); };
  const file = { path: "Test.java", language: "java", content: "", digest: hash("") };
  const unavailable = () => { throw Object.assign(new Error('missing tool'), { code: 'ENOENT' }); };
  const java = analyzeJavaCheckpoint([file], { execute: unavailable });
  assert.equal(java.diagnostic?.status, 'unavailable');
  assert.equal(java.diagnostic?.reason, 'jdk_unavailable');
  const python = analyzePythonCheckpoint([{ ...file, path: 'a.py', language: 'py' }], { execute: unavailable });
  assert.equal(python.diagnostic?.status, 'partial');
  assert.equal(python.diagnostic?.reason, 'python_runtime_unavailable_regex_fallback');
  assert.notEqual(python.diagnostic?.budget_limited, true);
  assert.ok(python.analysis);
  for (const result of [analyzeJavaCheckpoint([file], { execute }), analyzePythonCheckpoint([{ ...file, path: "a.py", language: "py" }], { execute })]) {
    assert.equal(result.diagnostic?.reason, "output_budget_exceeded");
    assert.equal(result.diagnostic?.budget_limited, true);
  }
});

test("unpackaged analyzers cannot resolve untrusted repository scripts", () => {
  for (const resolvePath of [resolvePythonAnalyzerPath, resolveJavaAnalyzerPath, resolveJavaControlFlowAnalyzerPath]) {
    assert.equal(resolvePath("target", candidate => candidate.startsWith("target"), null), undefined);
  }
});
