import type { CraftStore, JsonObject } from 'craft-common-store-local/store';
import { payload, stableDigest } from 'craft-common-base/digest';
import { repositoryFiles, repositoryPolicyDigest, repositoryPolicySnapshot, repositoryPolicySnapshotCurrent, repositoryRoot, REPOSITORY_SELECTION_LIMITS } from "./repository-files.ts";
import { basicAnalysis } from "./basic-analysis.ts";
import { analyzeShell } from "./shell-analysis.ts";
import { analyzeTypeScript, TYPESCRIPT_ANALYZER_VERSION, type TypeScriptFileUnit } from "./typescript-analysis.ts";
import { planTypeScriptIncremental } from "./typescript-incremental.ts";
import { planPythonIncremental, type PythonFileUnit } from "./python-incremental.ts";
import { analyzePythonCheckpoint } from "./python-analysis.ts";
import { analyzeJavaCheckpoint } from "./java-analysis.ts";
import { JAVA_ANALYZER_VERSION, planJavaIncremental, type JavaFileUnit } from "./java-incremental.ts";
import { combineLanguageAnalyses } from "./multi-language-analysis.ts";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { configuredLspWorkerEnvironment, languageIdForFile, minimalLspEnv, readTrustedLspConfig, type TrustedLspAdapter } from "./lsp-config.ts";
import { lspDocumentSymbolsDigest } from "./lsp-adapter.ts";
import { CODEBASE_LSP_WORKER_FLAG } from "./lsp-worker.ts";
import { stageLspSnapshotFiles } from "./lsp-snapshot-files.ts";
import { ProjectAnalysisCache } from "./project-analysis-cache.ts";
import { budgetExceeded } from "./graph-budget.ts";
import { projectStorageDirectory } from 'craft-common-store-local/paths';
import type { RepositoryContextFile, RepositoryFile } from "./repository-files.ts";
import type { LspStdioRequest } from "./lsp-stdio-client.ts";
export interface RepositoryOnboardingPort {
  store: CraftStore;
  workspace: { freshness(args: JsonObject): JsonObject };
  workspaceOpen(args: JsonObject): JsonObject;
  workspaceCheckpoint(args: JsonObject): JsonObject;
  workspaceCheckpointFromRepositoryFiles?(args: JsonObject): JsonObject;
  codebaseActivate(args: JsonObject): JsonObject;
  codebaseAnalysisImport(args: JsonObject, verifiedSources?: readonly RepositoryFile[]): JsonObject;
  codebaseIndexBuild(args: JsonObject): JsonObject;
  analyzeTypeScript?: typeof analyzeTypeScript;
  analyzePython?: typeof analyzePythonCheckpoint;
  analyzeJava?: typeof analyzeJavaCheckpoint;
  analyzeLsp?: (request: LspStdioRequest, timeoutMs: number) => JsonObject;
}
// Older summaries lack bounded omission details and may contain implicit LSP results.
const REPOSITORY_INDEX_POLICY = 15;
const SEMANTIC_RETRY_DELAY_MS = 5 * 60 * 1_000;
// Align cache listing with the repository selection limit (1500 files) with
// headroom so a full selection never trips ProjectAnalysisCache.list's limit.
export const ANALYSIS_CACHE_LIST_LIMIT = REPOSITORY_SELECTION_LIMITS.maxFiles * 2;

function hasSemanticAdapterFailure(prior: JsonObject | null | undefined): boolean {
  const diagnostics = Array.isArray((prior?.summary as JsonObject | undefined)?.diagnostics)
    ? (prior!.summary as JsonObject).diagnostics as JsonObject[] : [];
  return diagnostics.some(diagnostic => Array.isArray(diagnostic.degraded_languages)
    && (diagnostic.degraded_languages as JsonObject[]).some(language => language.semantic_adapter_status === "unavailable"));
}

function repositoryStateReusable(prior: JsonObject | null | undefined): boolean {
  if (typeof prior?.semantic_retry_after !== "string") return !hasSemanticAdapterFailure(prior);
  const retryAfter = Date.parse(prior.semantic_retry_after);
  return Number.isFinite(retryAfter) && retryAfter > Date.now();
}

function lspFailureDiagnostic(error: unknown): JsonObject {
  const message = error instanceof Error ? error.message : "";
  const stage = /(?:during|at) ([a-zA-Z][\w/.-]*)/u.exec(message)?.[1];
  const signal = /signal (SIG[A-Z0-9]+)/u.exec(message)?.[1];
  const exitCode = /\(code (-?\d+), signal/u.exec(message)?.[1];
  const protocolCode = /(?:protocol code |Language server request failed[^\n]*\()(-?\d+)\)/u.exec(message)?.[1];
  const reason = /timed out/iu.test(message) ? "request_timeout"
    : signal ? "server_crash"
    : /Unable to start configured language server/u.test(message) ? "server_unavailable"
    : /worker_unavailable/u.test(message) ? "worker_unavailable"
    : /Language server request failed/u.test(message) ? "server_request_failed"
    : "analysis_failed";
  return { reason, ...(stage ? { failure_stage: stage } : {}), ...(signal ? { signal } : {}),
    ...(exitCode && Number.isSafeInteger(Number(exitCode)) ? { exit_code: Number(exitCode) } : {}),
    ...(protocolCode !== undefined && Number.isSafeInteger(Number(protocolCode)) ? { protocol_error_code: Number(protocolCode) } : {}) };
}

type LspSourceFile = { readonly path: string; readonly content: string; readonly digest: string; readonly cached_symbols?: JsonObject[]; readonly cached_symbols_digest?: string };

function runConfiguredLsp(adapter: TrustedLspAdapter, files: readonly LspSourceFile[], service: RepositoryOnboardingPort, repositoryRootPath: string,
  contextFiles: readonly RepositoryContextFile[] = []): JsonObject {
  const root = mkdtempSync(join(tmpdir(), "craft-codebase-lsp-"));
  try {
    stageLspSnapshotFiles(root, files, contextFiles);
    const request: LspStdioRequest = { command: adapter.command, args: adapter.args, cwd: root, analyzer: `lsp-${adapter.language}`,
      analyzer_version: adapter.analyzer_version, relations: adapter.relations as LspStdioRequest["relations"], relation_symbol_limit: adapter.relation_symbol_limit,
      request_timeout_ms: adapter.request_timeout_ms,
      documents: files.map(file => ({ path: file.path, language: languageIdForFile(file.path)!, content: file.content, source_digest: file.digest,
        ...(file.cached_symbols ? { cached_symbols: file.cached_symbols, cached_symbols_digest: file.cached_symbols_digest } : {}) })) };
    let result: JsonObject;
    if (service.analyzeLsp) result = service.analyzeLsp(request, adapter.request_timeout_ms);
    else {
      const entry = process.argv[1];
      if (!entry) throw new Error("worker_unavailable");
      const entryArgs = entry.endsWith(".ts") ? ["--experimental-strip-types", entry, CODEBASE_LSP_WORKER_FLAG] : [entry, CODEBASE_LSP_WORKER_FLAG];
      const env = minimalLspEnv(configuredLspWorkerEnvironment(adapter.language, join(projectStorageDirectory(service.store.paths, repositoryRootPath), "codebase")));
      const output = execFileSync(process.execPath, entryArgs, { cwd: root, input: JSON.stringify(request), encoding: "utf8", timeout: 120_000,
        maxBuffer: 96 * 1024 * 1024, shell: false, stdio: ["pipe", "pipe", "ignore"], env });
      result = JSON.parse(output) as JsonObject;
    }
    if (result.format === "craft-lsp-worker-failure-v1") {
      const reason = String(result.reason ?? "analysis_failed");
      const stage = typeof result.failure_stage === "string" ? ` during ${result.failure_stage}` : "";
      const protocolCode = Number.isSafeInteger(result.protocol_error_code) ? ` (protocol code ${String(result.protocol_error_code)})` : "";
      throw new Error(`${reason === "server_request_failed" ? "Language server request failed" : reason}${stage}${protocolCode}`);
    }
    return contextFiles.length ? { ...result, diagnostics: { ...(result.diagnostics as JsonObject), workspace_file_digests: contextFiles.map(({ path, digest }) => ({ path, digest })) } } : result;
  } finally { rmSync(root, { recursive: true, force: true }); }
}

// An analyzer may report global truncation without marking every affected unit.
// Counts in both places describe the same omissions, not two disjoint sets.
function graphBudget(units: readonly JsonObject[], diagnostics: JsonObject) {
  const count = (key: string) => Math.max(Number(diagnostics[key] ?? 0), units.reduce((sum, unit) => sum + Number(unit[key] ?? 0), 0));
  const omitted_nodes = count("omitted_nodes"), omitted_edges = count("omitted_edges");
  return { omitted_nodes, omitted_edges, budget_limited: diagnostics.budget_limited === true || omitted_nodes > 0 || omitted_edges > 0
    || units.some(unit => unit.budget_limited === true) };
}

function typeScriptGraph(units: readonly TypeScriptFileUnit[], mode: string, reason: string, diagnostics: JsonObject = {}): JsonObject {
  const nodes = units.flatMap(unit => unit.nodes), edges = units.flatMap(unit => unit.edges);
  const sum = (field: "unresolved_relations" | "external_references" | "unresolved_type_references" | "unresolved_heritage" | "unresolved_imports" | "unresolved_calls" | "local_type_parameters" | "computed_invocations" | "inline_invocations"): number =>
    units.reduce((total, unit) => total + Number(unit[field] ?? 0), 0);
  return { format: "craft-static-analysis-v1", analyzer: "typescript-checker", analyzer_version: TYPESCRIPT_ANALYZER_VERSION, nodes, edges,
    diagnostics: { unresolved_relations: sum("unresolved_relations"),
      unresolved_type_references: sum("unresolved_type_references"), unresolved_heritage: sum("unresolved_heritage"),
      unresolved_imports: sum("unresolved_imports"), unresolved_calls: sum("unresolved_calls"),
      local_type_parameters: sum("local_type_parameters"), computed_invocations: sum("computed_invocations"),
      inline_invocations: sum("inline_invocations"),
      // Samples live per file; union them so the merged graph still reports them.
      unresolved_call_samples: [...new Set(units.flatMap((unit) => unit.unresolved_call_samples ?? []))].sort().slice(0, 20),
      external_references: sum("external_references"), ...graphBudget(units, diagnostics),
      selected_file_count: units.length, incremental_mode: mode, incremental_reason: reason } };
}

function typeScriptCacheId(workspaceId: string, path: string): string {
  return `codebase_semantic_file_${stableDigest({ workspaceId, path }).slice(-24)}`;
}
function pythonCacheId(workspaceId: string, path: string): string {
  return `codebase_python_file_${stableDigest({ workspaceId, path }).slice(-24)}`;
}
function javaCacheId(workspaceId: string, path: string): string {
  return `codebase_java_file_${stableDigest({ workspaceId, path }).slice(-24)}`;
}
function analysisCacheRecords(cache: ProjectAnalysisCache, store: CraftStore, kind: string, workspaceId: string, limit: number): JsonObject[] {
  let project: JsonObject[];
  try { project = cache.list(kind, limit); }
  catch (error) {
    if (!/cache exceeds requested limit/iu.test(error instanceof Error ? error.message : String(error))) throw error;
    // Stale or legacy cache files may outnumber the current selection budget;
    // never abort repository onboarding because the cache is large.
    try { project = cache.list(kind, 10_000); } catch { project = []; }
  }
  const projectIds = new Set(project.map(item => String(item.id)));
  const legacy = store.list(kind, limit, item => item.workspace_id === workspaceId).filter(item => !projectIds.has(String(item.id)));
  return [...legacy, ...project];
}
function removeLegacyAnalysisCache(store: CraftStore, kind: string, workspaceId: string): void {
  for (const record of store.list(kind, 10_000, item => item.workspace_id === workspaceId)) store.remove(kind, String(record.id));
}
/** Propagate the analyzer's truthful truncation/budget fields instead of overriding them. */
export function pythonGraph(units: readonly PythonFileUnit[], mode: string, reason: string, parsedFileCount = mode === "reuse" ? 0 : units.length,
  reusedFileCount = mode === "reuse" ? units.length : 0, diagnostics: JsonObject = {}): JsonObject {
  return { format: "craft-static-analysis-v1", analyzer: units[0]!.analyzer, analyzer_version: units[0]!.analyzer_version,
    nodes: units.flatMap(unit => unit.nodes), edges: units.flatMap(unit => unit.edges), diagnostics: {
      ...diagnostics,
      unresolved_calls: units.reduce((sum, unit) => sum + unit.unresolved_calls, 0),
      unresolved_imports: units.reduce((sum, unit) => sum + unit.unresolved_imports, 0),
      unresolved_relations: units.reduce((sum, unit) => sum + unit.unresolved_relations, 0),
      ...graphBudget(units, diagnostics),
      incremental_mode: mode, incremental_reason: reason,
      parsed_file_count: parsedFileCount, reused_file_count: reusedFileCount,
    } };
}
export function javaGraph(units: readonly JavaFileUnit[], mode: string, reason: string, parsedFileCount = mode === "reuse" ? 0 : units.length,
  reusedFileCount = mode === "reuse" ? units.length : 0, diagnostics: JsonObject = {}): JsonObject {
  return { format: "craft-static-analysis-v1", analyzer: "jdk-compiler-tree", analyzer_version: units[0]!.analyzer_version,
    nodes: units.flatMap(unit => unit.nodes), edges: units.flatMap(unit => unit.edges), diagnostics: {
      ...diagnostics, unresolved_calls: units.reduce((sum, unit) => sum + unit.unresolved_calls, 0),
      unresolved_imports: units.reduce((sum, unit) => sum + unit.unresolved_imports, 0),
      ...graphBudget(units, diagnostics), incremental_mode: mode, incremental_reason: reason,
      parsed_file_count: parsedFileCount, reused_file_count: reusedFileCount,
      graph_unit_rebuild_count: parsedFileCount, graph_unit_reuse_count: reusedFileCount,
    } };
}

/** Same real worktree + same data space yields the same identity across all Hosts. */
export function ensureRepository(service: RepositoryOnboardingPort, args: JsonObject): JsonObject {
  try {
    const result = ensureRepositoryAttempt(service, args, 0);
    const summary = result.summary as JsonObject | undefined;
    if (summary?.budget_limited === true) return { ...result, partial: true, budget_limited: true, reason: "budget_exceeded" };
    return result;
  } catch (error) {
    const partial = budgetExceeded(error);
    if (!partial) throw error;
    return partial;
  }
}

function ensureRepositoryAttempt(service: RepositoryOnboardingPort, args: JsonObject, sourceRetry: number): JsonObject {
  const { root, isRepository } = repositoryRoot(args.project_root);
  const workspaceId = `repository_${stableDigest(root).slice(-24)}`;
  const base = { root_path: root, workspace_id: workspaceId };
  if (!isRepository) return { ...base, status: "skipped", reason: "not_repository" };
  if (args.index_depth !== undefined && !["basic", "semantic"].includes(String(args.index_depth))) throw new Error("index_depth must be basic or semantic");
  if (service.store.find("codebase_activation", `codebase_activation_${workspaceId}`)?.status === "disabled") return { ...base, status: "disabled", reason: "project_opt_out" };
  const depth = args.index_depth ?? "basic";
  const lspEnabled = depth === "semantic" && args.lsp === true;
  const lspConfig = lspEnabled ? readTrustedLspConfig(service.store.paths.configDir) : { digest: "disabled", adapters: [], diagnostics: [] };
  const stateId = `${workspaceId}_${depth}`;
  const priorState = service.store.find("codebase_repository_state", stateId);
  const policySnapshot = repositoryPolicySnapshot(root);
  const currentPolicyDigest = policySnapshot.digest;
  const warmWorkspace = service.store.find("workspace", workspaceId);
  const priorIndex = priorState ? service.store.find("codebase_index", String(priorState.index_id)) : undefined;
  const priorCheckpointId = String(warmWorkspace?.latest_checkpoint_id || priorState?.checkpoint_id || priorIndex?.checkpoint_id || "");
  const priorCheckpoint = priorCheckpointId ? service.store.find("workspace_checkpoint", priorCheckpointId) : undefined;
  const expectedSnapshotRoot = join(projectStorageDirectory(service.store.paths, root), "codebase", "snapshots", workspaceId, priorCheckpointId);
  const checkpointMetadataMatches = priorState?.checkpoint_id === priorCheckpointId
    || (!priorState?.checkpoint_id && priorIndex?.checkpoint_id === priorCheckpointId);
  if (priorState?.repository_policy_digest === currentPolicyDigest && priorState.policy_version === REPOSITORY_INDEX_POLICY
    && priorState.adapter_config_digest === lspConfig.digest && checkpointMetadataMatches && priorIndex?.checkpoint_id === priorCheckpointId
    && warmWorkspace?.snapshot_storage === "project_codebase" && priorCheckpoint?.snapshot_root === expectedSnapshotRoot
    && priorIndex?.status === "ready" && repositoryStateReusable(priorState)
    && service.workspace.freshness({ workspace_id: workspaceId }).status === "current"
    && repositoryPolicySnapshotCurrent(policySnapshot)) {
    const summary = priorState.summary as JsonObject;
    if (!priorState.checkpoint_id) service.store.save("codebase_repository_state", stateId, { ...priorState, checkpoint_id: priorCheckpointId });
    return { ...base, status: "ready", index_id: priorState.index_id, checkpoint_id: priorCheckpointId, index_depth: depth,
      reused: true, omitted_files: summary.omitted_files ?? 0, omitted_file_details: summary.omitted_file_details ?? [], omitted_file_count: summary.omitted_files ?? 0,
      omitted_files_truncated: summary.omitted_files_truncated, omitted_by_language: summary.omitted_by_language, omitted_by_reason: summary.omitted_by_reason,
      omitted_paths: summary.omitted_paths, omitted_paths_truncated: summary.omitted_paths_truncated, summary };
  }
  const analysisCache = new ProjectAnalysisCache(root, workspaceId, service.store.paths);
  const selected = repositoryFiles(root);
  // Existing kernel callers consume omitted_files as a count; keep the bounded detail additive.
  const selection = { omitted_files: selected.omitted, omitted_file_details: selected.omitted_files, omitted_file_count: selected.omitted, omitted_files_truncated: selected.omitted_files_truncated,
    omitted_by_language: selected.omitted_by_language, omitted_by_reason: selected.omitted_by_reason,
    omitted_paths: selected.omitted_paths, omitted_paths_truncated: selected.omitted_paths_truncated };
  const hasGoLspAdapter = lspConfig.adapters.some(adapter => adapter.language === "go");
  const workspaceContextFiles = args.index_depth === "semantic" && hasGoLspAdapter && selected.files.some(file => file.language === "go")
    ? selected.context_files : [];
  const typeScriptPathSetDigest = stableDigest(selected.files.filter(file => /^(?:tsx?|mts|cts|jsx?|mjs|cjs)$/u.test(file.language)
    && !(languageIdForFile(file.path) && lspConfig.adapters.some(adapter => adapter.language === languageIdForFile(file.path)))).map(file => file.path).sort());
  const includes = [...selected.files.map(file => file.path), ...workspaceContextFiles.map(file => file.path)].sort();
  // A current snapshot and policy can be returned without invoking language
  // analyzers. This is the common path for repeated Context calls.
  const existingWorkspace = service.store.find("workspace", workspaceId);
  const existingState = service.store.find("codebase_repository_state", `${workspaceId}_${depth}`);
  const stateCheckpointId = existingState ? existingState.checkpoint_id : undefined;
  const projectCheckpoint = service.store.list("workspace_checkpoint", 1_000, item => item.workspace_id === workspaceId)
    .find(item => item.snapshot_root === join(projectStorageDirectory(service.store.paths, root), "codebase", "snapshots", workspaceId, String(item.id)));
  const snapshotCheckpointId = String(existingWorkspace?.latest_checkpoint_id || stateCheckpointId || projectCheckpoint?.id || "");
  const existingCheckpoint = snapshotCheckpointId ? service.store.find("workspace_checkpoint", snapshotCheckpointId) : undefined;
  const expectedExistingSnapshotRoot = join(projectStorageDirectory(service.store.paths, root), "codebase", "snapshots", workspaceId, snapshotCheckpointId);
  if (existingWorkspace && JSON.stringify(existingWorkspace.include_paths) === JSON.stringify(includes)
    && existingWorkspace.snapshot_storage === "project_codebase" && existingCheckpoint?.snapshot_root === expectedExistingSnapshotRoot
    && service.workspace.freshness({ workspace_id: workspaceId }).status === "current") {
    const checkpointId = String(existingWorkspace.latest_checkpoint_id ?? stateCheckpointId ?? "");
    const prior = service.store.find("codebase_repository_state", `${workspaceId}_${depth}`);
    const cachedIndex = prior ? service.store.find("codebase_index", String(prior.index_id)) : undefined;
    if (prior?.checkpoint_id === checkpointId && prior.policy_version === REPOSITORY_INDEX_POLICY && prior.adapter_config_digest === lspConfig.digest
      && prior.repository_policy_digest === currentPolicyDigest
      && cachedIndex?.status === "ready" && repositoryStateReusable(prior) && repositoryPolicySnapshotCurrent(policySnapshot)) {
      service.store.save("codebase_repository_state", stateId, { ...prior, repository_policy_digest: currentPolicyDigest });
      return { ...base, status: "ready", index_id: prior.index_id, checkpoint_id: checkpointId, index_depth: depth, reused: true, ...selection, summary: prior.summary };
    }
  }
  // Parsing and per-file cache publication must not retain the checkpoint/index
  // writer transaction. The import below validates every source digest against
  // the checkpoint, so file changes between discovery and publication fail closed.
  const configuredLanguages = new Set(lspConfig.adapters.map(adapter => adapter.language));
  const semanticFiles = selected.files.filter(file => /^(?:tsx?|mts|cts|jsx?|mjs|cjs)$/u.test(file.language)
    && !(languageIdForFile(file.path) && configuredLanguages.has(languageIdForFile(file.path)!)));
  const pythonFiles = selected.files.filter(file => file.language === "py"
    && !(languageIdForFile(file.path) && configuredLanguages.has(languageIdForFile(file.path)!)));
  const javaFiles = selected.files.filter(file => file.language === "java"
    && !(languageIdForFile(file.path) && configuredLanguages.has(languageIdForFile(file.path)!)));
  const adapterlessFiles = selected.files.filter(file => depth === "semantic" && !semanticFiles.includes(file)
    && !pythonFiles.includes(file) && !javaFiles.includes(file));
  const degraded: JsonObject[] = [];
  const semanticAnalyses: JsonObject[] = [];
  let semanticAdapterFailed = false;
  let semanticFileUnits: TypeScriptFileUnit[] = [];
  let pythonFileUnits: PythonFileUnit[] = [];
  let javaFileUnits: JavaFileUnit[] = [];
  let lspFileUnits: JsonObject[] = [];
  let cachedTypeScriptUnits: TypeScriptFileUnit[] = [];
  let cachedPythonUnits: PythonFileUnit[] = [];
  let cachedJavaUnits: JavaFileUnit[] = [];
  if (depth === "semantic") {
    cachedTypeScriptUnits = analysisCacheRecords(analysisCache, service.store, "codebase_semantic_file_analysis", workspaceId, ANALYSIS_CACHE_LIST_LIMIT) as TypeScriptFileUnit[];
    cachedPythonUnits = analysisCacheRecords(analysisCache, service.store, "codebase_python_file_analysis", workspaceId, ANALYSIS_CACHE_LIST_LIMIT) as PythonFileUnit[];
    cachedJavaUnits = analysisCacheRecords(analysisCache, service.store, "codebase_java_file_analysis", workspaceId, ANALYSIS_CACHE_LIST_LIMIT) as JavaFileUnit[];
  }
  const cachedLspFileUnits = lspEnabled
    ? analysisCacheRecords(analysisCache, service.store, "codebase_lsp_file_analysis", workspaceId, ANALYSIS_CACHE_LIST_LIMIT) : [];
  if (selected.state === "ready" && depth === "semantic") {
    degraded.push(...lspConfig.diagnostics);
    if (hasGoLspAdapter && selected.files.some(file => file.language === "go") && selected.context_files_omitted > 0)
      degraded.push({ language: "go", status: "partial", reason: "workspace_context_file_omitted", omitted_files: selected.context_files_omitted });
    const adaptedPaths = new Set<string>();
    for (const adapter of lspConfig.adapters) {
      const languageFiles = adapterlessFiles.filter(file => languageIdForFile(file.path) === adapter.language);
      if (!languageFiles.length) continue;
      const bounded = languageFiles.slice(0, adapter.max_documents);
      bounded.forEach(file => adaptedPaths.add(file.path));
      const analyzer = `lsp-${adapter.language}`;
      const adapterContextFiles = adapter.language === "go" ? workspaceContextFiles : [];
      const adapterConfigDigest = stableDigest({ config_digest: lspConfig.digest, workspace_files: adapterContextFiles.map(({ path, digest }) => ({ path, digest })) });
      const cachedByPath = new Map(cachedLspFileUnits.filter(item => item.language === adapter.language).map(item => [String(item.path), item]));
      const filesWithCache = bounded.map(file => {
        const cached = cachedByPath.get(file.path);
        if (!cached || cached.source_digest !== file.digest || cached.analyzer !== analyzer || cached.analyzer_version !== adapter.analyzer_version
          || cached.adapter_config_digest !== adapterConfigDigest || !Array.isArray(cached.symbols)) return file;
        const expectedDigest = lspDocumentSymbolsDigest({ analyzer, analyzer_version: adapter.analyzer_version, path: file.path,
          language: languageIdForFile(file.path)!, source_digest: file.digest, symbols: cached.symbols });
        if (cached.cached_symbols_digest !== expectedDigest) return file;
        return { ...file, cached_symbols: cached.symbols as JsonObject[], cached_symbols_digest: expectedDigest };
      });
      try {
        const lspAnalysis = runConfiguredLsp(adapter, filesWithCache, service, root, adapterContextFiles);
        semanticAnalyses.push(lspAnalysis);
        if (Array.isArray(lspAnalysis.document_symbol_cache)) lspFileUnits.push(...(lspAnalysis.document_symbol_cache as JsonObject[]).map(unit => ({ ...unit,
          analyzer, analyzer_version: adapter.analyzer_version, adapter_config_digest: adapterConfigDigest })));
      }
      catch (error) {
        semanticAdapterFailed = true;
        const failure = lspFailureDiagnostic(error);
        if (adapter.language === "go") {
          semanticAnalyses.push(basicAnalysis(analysisCache, workspaceId, languageFiles));
          degraded.push({ language: "go", status: "partial", reason: failure.reason, semantic_adapter_status: "unavailable",
            failure_stage: failure.failure_stage, protocol_error_code: failure.protocol_error_code,
            fallback_analyzer: "craft-basic-symbols", relations: "not_analyzed" });
        } else degraded.push({ language: adapter.language, status: "unavailable", ...failure });
      }
      if (languageFiles.length > bounded.length) degraded.push({ language: adapter.language, status: "partial", reason: "document_limit", omitted_documents: languageFiles.length - bounded.length });
    }
    // Shell and PowerShell get a deterministic built-in analyzer instead of a
    // language server: definitions plus source/Import-Module and call edges.
    const shellFiles = adapterlessFiles.filter(file => ["sh", "bash", "ps1", "psm1"].includes(file.language));
    if (shellFiles.length) {
      try {
        semanticAnalyses.push(analyzeShell(shellFiles));
        shellFiles.forEach(file => adaptedPaths.add(file.path));
      } catch (error) {
        degraded.push({ language: "shell", status: "unavailable", reason: "analysis_failed",
          detail: error instanceof Error ? error.message : String(error) });
      }
    }
    for (const language of [...new Set(adapterlessFiles.filter(file => !adaptedPaths.has(file.path)).map(file => file.language))].sort()) {
      if (language === "go" && !configuredLanguages.has("go")) continue;
      const configuredLanguage = adapterlessFiles.filter(file => file.language === language).map(file => languageIdForFile(file.path)).find(Boolean);
      if (configuredLanguage && configuredLanguages.has(configuredLanguage)) continue;
      degraded.push({ language, status: "unavailable", reason: configuredLanguage ? "no_semantic_adapter" : "unsupported_lsp_language" });
    }
    const goFiles = selected.files.filter(file => file.language === "go" && !configuredLanguages.has("go"));
    if (goFiles.length) {
      semanticAnalyses.push(basicAnalysis(analysisCache, workspaceId, goFiles));
      degraded.push({ language: "go", status: "partial", reason: "no_semantic_adapter", fallback_analyzer: "craft-basic-symbols", relations: "not_analyzed" });
    }
    if (semanticFiles.length) {
      try {
        const files = semanticFiles.map(file => ({ ...file, language: file.language === "tsx" ? "jsx" : file.language }));
        const cached = cachedTypeScriptUnits;
        const plan = planTypeScriptIncremental(files, cached, TYPESCRIPT_ANALYZER_VERSION,
          typeof priorState?.typescript_path_set_digest === "string" ? priorState.typescript_path_set_digest : undefined);
        let tsAnalysis: JsonObject;
        if (plan.mode === "reuse") {
            semanticFileUnits = cached;
          tsAnalysis = typeScriptGraph(semanticFileUnits, plan.mode, plan.reason);
        } else if (plan.mode === "incremental") {
          const partial = (service.analyzeTypeScript ?? analyzeTypeScript)(files, { include_paths: plan.affected_paths, include_file_units: true });
          if (!Array.isArray(partial.file_units)) {
            const full = (service.analyzeTypeScript ?? analyzeTypeScript)(files, { include_file_units: true });
            semanticFileUnits = (full.file_units ?? []) as TypeScriptFileUnit[];
            tsAnalysis = { ...full, diagnostics: { ...(full.diagnostics as JsonObject), incremental_mode: "full", incremental_reason: "incremental_result_incomplete" } };
          } else {
            const refreshed = new Map((partial.file_units as TypeScriptFileUnit[]).map(unit => [unit.path, unit]));
            const cachedByPath = new Map(cached.map(unit => [unit.path, unit]));
            if (plan.affected_paths.some(path => !refreshed.has(path))) {
              const full = (service.analyzeTypeScript ?? analyzeTypeScript)(files, { include_file_units: true });
              semanticFileUnits = (full.file_units ?? []) as TypeScriptFileUnit[];
              tsAnalysis = { ...full, diagnostics: { ...(full.diagnostics as JsonObject), incremental_mode: "full", incremental_reason: "incremental_result_incomplete" } };
            } else {
              semanticFileUnits = files.map(file => refreshed.get(file.path) ?? cachedByPath.get(file.path)!);
              tsAnalysis = typeScriptGraph(semanticFileUnits, plan.mode, plan.reason, partial.diagnostics as JsonObject);
            }
          }
        } else {
          const full = (service.analyzeTypeScript ?? analyzeTypeScript)(files, { include_file_units: true });
          semanticFileUnits = (full.file_units ?? []) as TypeScriptFileUnit[];
          tsAnalysis = semanticFileUnits.length === files.length
            ? typeScriptGraph(semanticFileUnits, "full", plan.reason, full.diagnostics as JsonObject)
            : { ...full, diagnostics: { ...(full.diagnostics as JsonObject), incremental_mode: "full", incremental_reason: plan.reason } };
        }
        const { file_units: _fileUnits, ...importableAnalysis } = tsAnalysis;
        semanticAnalyses.push(importableAnalysis);
      }
      catch (error) {
        // A swallowed exception turned an import-budget rejection into a silent
        // `degraded` state: the evaluation then measured a partial graph and
        // reported missing callers with no clue why. Keep the failure bounded
        // but make its cause observable.
        const detail = error instanceof Error ? error.message : String(error);
        if (/budget/iu.test(detail)) {
          degraded.push({ language: "typescript", status: "partial", reason: "input_budget_exceeded", budget_limited: true, detail });
        } else {
          degraded.push({ language: "typescript", status: "unavailable", reason: "analysis_failed", detail });
        }
      }
    }
    if (pythonFiles.length) {
      const pythonDiagnostic = (diagnostic: JsonObject | undefined): JsonObject => {
        const reason = String(diagnostic?.reason ?? "");
        return diagnostic && /budget/iu.test(reason) ? { ...diagnostic, budget_limited: true } : (diagnostic ?? { language: "python", status: "unavailable", reason: "analysis_empty_or_missing_file_units" });
      };
      try {
        const cached = cachedPythonUnits;
        const plan = planPythonIncremental(pythonFiles, cached);
        if (plan.mode === "reuse") {
          pythonFileUnits = cached;
          semanticAnalyses.push(pythonGraph(pythonFileUnits, plan.mode, plan.reason));
        } else if (plan.mode === "incremental") {
          const reused = new Set(plan.reused_paths);
          const partial = (service.analyzePython ?? analyzePythonCheckpoint)(pythonFiles, { includePaths: plan.affected_paths, includeFileUnits: true,
            cachedFileUnits: cached.filter(unit => reused.has(String(unit.path))) });
          const units = partial.analysis?.file_units;
          const partialDiagnostics = (partial.analysis?.diagnostics as JsonObject | undefined) ?? {};
          const expectedVersion = String((cached[0] as JsonObject).analyzer_version);
          const unitPaths = Array.isArray(units) ? new Set(units.map(unit => String(unit.path))) : new Set<string>();
          const completeUnits = Array.isArray(units) && unitPaths.size === pythonFiles.length
            && pythonFiles.every(file => unitPaths.has(file.path));
          const unitVersionChanged = Array.isArray(units) && units.some(unit => unit.analyzer_version !== expectedVersion);
          const analyzerCompletedFullFallback = partialDiagnostics.incremental_mode === "full" && completeUnits;
          if (!partial.analysis || !Array.isArray(units) || partialDiagnostics.budget_limited === true
            || units.some(unit => unit.budget_limited !== false) || ((unitVersionChanged || analyzerCompletedFullFallback) && !completeUnits)) {
            const full = (service.analyzePython ?? analyzePythonCheckpoint)(pythonFiles, { includeFileUnits: true });
            if (full.analysis && Array.isArray(full.analysis.file_units) && full.analysis.file_units.length > 0) {
              pythonFileUnits = full.analysis.file_units as PythonFileUnit[];
              semanticAnalyses.push(pythonGraph(pythonFileUnits, "full", "incremental_result_incomplete_or_analyzer_changed", undefined, undefined, full.analysis.diagnostics as JsonObject));
            } else if (full.analysis && Array.isArray(full.analysis.nodes) && full.analysis.nodes.length > 0) semanticAnalyses.push(full.analysis);
            else if (!full.diagnostic) degraded.push({ language: "python", status: "unavailable", reason: "analysis_empty_or_missing_file_units" });
            if (full.diagnostic) degraded.push(pythonDiagnostic(full.diagnostic));
          } else if (completeUnits && (unitVersionChanged || analyzerCompletedFullFallback)) {
            pythonFileUnits = units as PythonFileUnit[];
            semanticAnalyses.push(pythonGraph(pythonFileUnits, "full", String(partialDiagnostics.incremental_reason ?? "analyzer_version_changed"), undefined, undefined, partialDiagnostics));
          } else {
            const refreshed = new Map((units as PythonFileUnit[]).map(unit => [unit.path, unit]));
            pythonFileUnits = pythonFiles.map(file => refreshed.get(file.path) ?? cached.find(unit => unit.path === file.path) as PythonFileUnit);
            const incrementalUsed = partialDiagnostics.incremental_mode === "incremental";
            semanticAnalyses.push(pythonGraph(pythonFileUnits, incrementalUsed ? plan.mode : "full",
              incrementalUsed ? plan.reason : "analyzer_did_not_confirm_incremental_reuse",
              incrementalUsed ? plan.affected_paths.length : pythonFiles.length,
              incrementalUsed ? plan.reused_paths.length : 0, partialDiagnostics));
          }
        } else {
          const full = (service.analyzePython ?? analyzePythonCheckpoint)(pythonFiles, { includeFileUnits: true });
          if (full.analysis && Array.isArray(full.analysis.file_units) && full.analysis.file_units.length > 0) {
            pythonFileUnits = full.analysis.file_units as PythonFileUnit[];
            semanticAnalyses.push(pythonGraph(pythonFileUnits, "full", plan.reason, undefined, undefined, full.analysis.diagnostics as JsonObject));
          } else if (full.analysis && Array.isArray(full.analysis.nodes) && full.analysis.nodes.length > 0) semanticAnalyses.push(full.analysis);
          else if (!full.diagnostic) degraded.push({ language: "python", status: "unavailable", reason: "analysis_empty_or_missing_file_units" });
          if (full.diagnostic) degraded.push(pythonDiagnostic(full.diagnostic));
        }
      } catch (error) {
        const detail = error instanceof Error ? error.message : String(error);
        degraded.push(/budget/iu.test(detail)
          ? { language: "python", status: "partial", reason: "input_budget_exceeded", budget_limited: true, detail }
          : { language: "python", status: "unavailable", reason: "analysis_failed", detail });
      }
    }
    if (javaFiles.length) {
      const javaDiagnostic = (diagnostic: JsonObject | undefined): JsonObject => {
        const reason = String(diagnostic?.reason ?? "");
        return diagnostic && /budget/iu.test(reason) ? { ...diagnostic, budget_limited: true } : (diagnostic ?? { language: "java", status: "unavailable", reason: "analysis_empty_or_invalid" });
      };
      try {
        const analyze = (includePaths: readonly string[]) => (service.analyzeJava ?? analyzeJavaCheckpoint)(javaFiles, { includePaths });
        const completeUnits = (units: unknown, paths: readonly string[]): units is JavaFileUnit[] => Array.isArray(units)
          && units.length === paths.length && new Set(units.map(unit => String((unit as JsonObject).path))).size === paths.length
          && paths.every(path => units.some(unit => (unit as JsonObject).path === path));
        const publishFull = (reason: string): boolean => {
          const full = analyze(javaFiles.map(file => file.path));
          const units = full.analysis?.file_units;
          if (full.analysis && completeUnits(units, javaFiles.map(file => file.path)) && units!.length > 0) {
            javaFileUnits = units;
            semanticAnalyses.push(javaGraph(javaFileUnits, "full", reason, undefined, undefined, full.analysis.diagnostics as JsonObject));
            return true;
          }
          if (full.analysis && Array.isArray(full.analysis.nodes) && full.analysis.nodes.length > 0 && Array.isArray(full.analysis.edges)) {
            const { file_units: _units, ...graph } = full.analysis;
            semanticAnalyses.push(graph);
            return true;
          }
          if (full.diagnostic) degraded.push(javaDiagnostic(full.diagnostic));
          return false;
        };
        const plan = planJavaIncremental(javaFiles, cachedJavaUnits, JAVA_ANALYZER_VERSION);
        if (plan.mode === "reuse") {
          javaFileUnits = cachedJavaUnits;
          semanticAnalyses.push(javaGraph(javaFileUnits, plan.mode, plan.reason));
        } else if (plan.mode === "incremental") {
          const partial = analyze(plan.affected_paths);
          const refreshed = partial.analysis?.file_units;
          const completeAffected = completeUnits(refreshed, plan.affected_paths);
          const refreshedByPath = new Map((completeAffected ? refreshed : []).map(unit => [unit.path, unit]));
          const cachedByPath = new Map(cachedJavaUnits.map(unit => [unit.path, unit]));
          const combined = javaFiles.map(file => refreshedByPath.get(file.path) ?? cachedByPath.get(file.path)).filter(Boolean) as JavaFileUnit[];
          const unmappedCompilerErrors = Number((partial.analysis?.diagnostics as JsonObject | undefined)?.unmapped_compiler_errors ?? 0);
          if (!partial.analysis || !completeAffected || combined.length !== javaFiles.length
            || unmappedCompilerErrors > 0 || plan.affected_paths.some(path => refreshedByPath.get(path)?.budget_limited)) {
            if (!publishFull("incremental_result_incomplete_or_unsafe")) degraded.push(javaDiagnostic(partial.diagnostic));
          } else {
            javaFileUnits = combined;
            semanticAnalyses.push(javaGraph(javaFileUnits, plan.mode, plan.reason, plan.affected_paths.length, plan.reused_paths.length,
              partial.analysis.diagnostics as JsonObject));
          }
        } else if (!publishFull(plan.reason)) degraded.push({ language: "java", status: "unavailable", reason: "analysis_empty_or_invalid" });
      } catch (error) {
        const detail = error instanceof Error ? error.message : String(error);
        degraded.push(/budget/iu.test(detail)
          ? { language: "java", status: "partial", reason: "input_budget_exceeded", budget_limited: true, detail }
          : { language: "java", status: "unavailable", reason: "analysis_failed", detail });
      }
    }
  }
  const analysis = selected.state !== "ready" || selected.files.length === 0 ? undefined
    : depth === "basic" ? basicAnalysis(analysisCache, workspaceId, selected.files)
    : combineLanguageAnalyses(semanticAnalyses, degraded);
  if (repositoryPolicyDigest(root) !== currentPolicyDigest) {
    if (sourceRetry < 1) return ensureRepositoryAttempt(service, args, sourceRetry + 1);
    throw new Error("Repository selection policy changed during index analysis");
  }
  // Keep the shared writer lock for metadata only. Repository freshness scans,
  // checkpoint file copies and analyzer work must not hold it across filesystems.
  const publish = () => {
    const prepared = service.store.transaction(() => {
    const activation = service.store.find("codebase_activation", `codebase_activation_${workspaceId}`);
    if (activation?.status === "disabled") return { ...base, status: "disabled", reason: "project_opt_out" };
    if (selected.state === "disabled") return { ...base, status: "disabled", reason: "project_opt_out" };
    const old = service.store.find("workspace", workspaceId);
    if (!old && !includes.length) return { ...base, status: "empty", ...selection };
    if (!old) service.workspaceOpen({ workspace_id: workspaceId, root_path: root, include_paths: includes, name: root, snapshot_storage: "project_codebase" });
    else if (JSON.stringify(old.include_paths) !== JSON.stringify(includes) || old.snapshot_storage !== "project_codebase")
      service.store.save("workspace", workspaceId, { ...payload(old), include_paths: includes, snapshot_storage: "project_codebase" });
    if (!activation) service.codebaseActivate({ workspace_id: workspaceId, actor: "repository-auto" });
    const workspace = service.store.get("workspace", workspaceId);
    const active = service.store.get("codebase_activation", `codebase_activation_${workspaceId}`);
    return { workspace, activationVersion: Number(active.version) };
    });
    const preparedIndex = prepared as JsonObject & { workspace?: JsonObject; activationVersion?: number };
    if (!preparedIndex.workspace || preparedIndex.activationVersion === undefined) return prepared as JsonObject;
    const workspaceBeforeSnapshot = preparedIndex.workspace;
    const latestCheckpointIdBeforeSnapshot = String(workspaceBeforeSnapshot.latest_checkpoint_id ?? "");
    const latestCheckpointBeforeSnapshot = latestCheckpointIdBeforeSnapshot
      ? service.store.find("workspace_checkpoint", latestCheckpointIdBeforeSnapshot) : undefined;
    const expectedSnapshotRoot = join(projectStorageDirectory(service.store.paths, root), "codebase", "snapshots", workspaceId, latestCheckpointIdBeforeSnapshot);
    const freshness = service.workspace.freshness({ workspace_id: workspaceId });
    if (freshness.status !== "current" || latestCheckpointBeforeSnapshot?.snapshot_root !== expectedSnapshotRoot) {
      const checkpointArgs = { workspace_id: workspaceId, label: "automatic repository snapshot" };
      try {
        if (service.workspaceCheckpointFromRepositoryFiles)
          service.workspaceCheckpointFromRepositoryFiles({ ...checkpointArgs, repository_files: [...selected.files, ...workspaceContextFiles] });
        else service.workspaceCheckpoint(checkpointArgs);
      } catch (error) {
        const message = error instanceof Error ? error.message : "";
        if (!/Workspace changed before repository checkpoint publication/u.test(message)) throw error;
        const currentWorkspace = service.store.get("workspace", workspaceId);
        const currentCheckpointId = String(currentWorkspace.latest_checkpoint_id ?? "");
        const currentCheckpoint = currentCheckpointId ? service.store.find("workspace_checkpoint", currentCheckpointId) : undefined;
        const currentFreshness = service.workspace.freshness({ workspace_id: workspaceId });
        if (currentFreshness.status !== "current" || currentCheckpoint?.snapshot_root !== join(projectStorageDirectory(service.store.paths, root), "codebase", "snapshots", workspaceId, currentCheckpointId)) throw error;
      }
    }
    const workspace = service.store.get("workspace", workspaceId);
    if (!includes.length) return { ...base, status: "empty", checkpoint_id: workspace.latest_checkpoint_id, ...selection };
    const checkpointId = String(workspace.latest_checkpoint_id);
    if (workspaceContextFiles.length) {
      const checkpoint = service.store.get("workspace_checkpoint", checkpointId);
      const checkpointDigests = new Map((checkpoint.entries as JsonObject[]).map(entry => [String(entry.path), String(entry.digest)]));
      if (workspaceContextFiles.some(file => checkpointDigests.get(file.path) !== file.digest)) throw new Error("Go workspace context changed during snapshot analysis");
    }
    const { activationVersion } = preparedIndex;
    const stateId = `${workspaceId}_${depth}`;
    // Restoring a checkpoint must not revive the stale index previously attached to it.
    const indexId = `repository_index_${stableDigest({ workspaceId, depth, checkpointId, state_revision: workspace.state_revision,
      policy: REPOSITORY_INDEX_POLICY, adapter_config: lspConfig.digest,
      ...(typeof priorState?.semantic_retry_after === "string" ? { semantic_retry_after: priorState.semantic_retry_after } : {}),
      ...(hasSemanticAdapterFailure(priorState) && typeof priorState?.index_id === "string" ? { previous_index_id: priorState.index_id } : {}) }).slice(-24)}`;
    const publication_guard = { workspace_version: workspace.version, checkpoint_id: checkpointId, activation_version: activationVersion };
    const built = analysis ? service.codebaseAnalysisImport({ workspace_id: workspaceId, checkpoint_id: checkpointId, index_id: indexId, analysis, publication_guard }, selected.files)
      : service.codebaseIndexBuild({ workspace_id: workspaceId, index_id: indexId, analyzer: "heuristic", publication_guard });
    const index = built.index as JsonObject;
    const details = index.analysis as JsonObject;
    const rawDiagnostics = analysis?.diagnostics ?? index.diagnostics;
    const diagnostics = Array.isArray(rawDiagnostics) ? rawDiagnostics : rawDiagnostics ? [rawDiagnostics] : [];
    if (!analysis) diagnostics.push(...degraded);
    const summary = { analyzer: details.analyzer, certainty: details.certainty, supported_file_count: details.supported_file_count, unsupported_file_count: details.unsupported_file_count,
      ...selection,
      budget_limited: diagnostics.some(item => item.budget_limited === true), diagnostic_count: diagnostics.length, diagnostics: diagnostics.slice(0, 10) };
    service.store.transaction(() => {
      const current = service.store.get("workspace", workspaceId);
      if (current.version !== workspace.version || current.latest_checkpoint_id !== checkpointId)
        throw new Error("Repository snapshot changed before state publication");
      const active = service.store.get("codebase_activation", `codebase_activation_${workspaceId}`);
      if (active.status !== "active" || Number(active.version) !== activationVersion)
        throw new Error("Codebase activation changed before state publication");
      service.store.save("codebase_repository_state", stateId, { workspace_id: workspaceId, checkpoint_id: checkpointId, policy_version: REPOSITORY_INDEX_POLICY,
      adapter_config_digest: lspConfig.digest, repository_policy_digest: currentPolicyDigest, index_id: index.id, summary,
      ...(semanticAdapterFailed ? { semantic_retry_after: new Date(Date.now() + SEMANTIC_RETRY_DELAY_MS).toISOString() } : {}),
      ...(depth === "semantic" ? { typescript_path_set_digest: typeScriptPathSetDigest } : {}) });
    });
    // Never promote globally truncated graphs to a complete per-file cache.
    const cacheable = depth === "semantic" && !summary.budget_limited;
    if (cacheable && semanticFileUnits.length === semanticFiles.length) {
      const cacheableUnits = semanticFileUnits.filter(unit => unit.budget_limited === false);
      const livePaths = new Set(cacheableUnits.map(unit => unit.path));
      const oldUnits = cachedTypeScriptUnits;
      const oldByPath = new Map(oldUnits.map(unit => [unit.path, unit]));
      for (const oldUnit of oldUnits)
        if (!livePaths.has(String(oldUnit.path))) analysisCache.remove("codebase_semantic_file_analysis", String(oldUnit.id));
      for (const unit of cacheableUnits) {
        const id = typeScriptCacheId(workspaceId, unit.path);
        if (oldByPath.get(unit.path)?.unit_digest !== unit.unit_digest || !analysisCache.find("codebase_semantic_file_analysis", id))
          analysisCache.save("codebase_semantic_file_analysis", id, { ...payload(unit), workspace_id: workspaceId });
      }
      removeLegacyAnalysisCache(service.store, "codebase_semantic_file_analysis", workspaceId);
    }
    if (cacheable && pythonFileUnits.length === pythonFiles.length && pythonFileUnits.every(unit => unit.budget_limited === false)) {
      const livePaths = new Set(pythonFileUnits.map(unit => unit.path));
      const oldUnits = cachedPythonUnits;
      const oldByPath = new Map(oldUnits.map(unit => [unit.path, unit]));
      for (const oldUnit of oldUnits)
        if (!livePaths.has(String(oldUnit.path))) analysisCache.remove("codebase_python_file_analysis", String(oldUnit.id));
      for (const unit of pythonFileUnits) {
        const id = pythonCacheId(workspaceId, unit.path);
        if (oldByPath.get(unit.path)?.unit_digest !== unit.unit_digest || !analysisCache.find("codebase_python_file_analysis", id))
          analysisCache.save("codebase_python_file_analysis", id, { ...payload(unit), workspace_id: workspaceId });
      }
      removeLegacyAnalysisCache(service.store, "codebase_python_file_analysis", workspaceId);
    }
    if (cacheable && javaFileUnits.length === javaFiles.length && javaFileUnits.every(unit => unit.budget_limited === false)) {
      const livePaths = new Set(javaFileUnits.map(unit => unit.path));
      const oldUnits = cachedJavaUnits;
      const oldByPath = new Map(oldUnits.map(unit => [unit.path, unit]));
      for (const oldUnit of oldUnits) if (!livePaths.has(String(oldUnit.path)))
        analysisCache.remove("codebase_java_file_analysis", String(oldUnit.id));
      for (const unit of javaFileUnits) {
        const id = javaCacheId(workspaceId, unit.path);
        if (oldByPath.get(unit.path)?.unit_digest !== unit.unit_digest || !analysisCache.find("codebase_java_file_analysis", id))
          analysisCache.save("codebase_java_file_analysis", id, { ...payload(unit), workspace_id: workspaceId });
      }
      removeLegacyAnalysisCache(service.store, "codebase_java_file_analysis", workspaceId);
    }
    if (cacheable && lspEnabled) {
      const livePaths = new Set(selected.files.map(file => `${languageIdForFile(file.path) ?? ""}\0${file.path}`));
      for (const oldUnit of cachedLspFileUnits) {
        if (!configuredLanguages.has(String(oldUnit.language)) || !livePaths.has(`${String(oldUnit.language)}\0${String(oldUnit.path)}`))
          analysisCache.remove("codebase_lsp_file_analysis", String(oldUnit.id));
        else analysisCache.save("codebase_lsp_file_analysis", String(oldUnit.id), { ...payload(oldUnit), workspace_id: workspaceId });
      }
      for (const unit of lspFileUnits) {
        const cacheId = lspCacheId(workspaceId, String(unit.language), String(unit.path));
        analysisCache.save("codebase_lsp_file_analysis", cacheId, { ...payload(unit), workspace_id: workspaceId });
      }
      removeLegacyAnalysisCache(service.store, "codebase_lsp_file_analysis", workspaceId);
    }
    return { ...base, status: "ready", index_id: index.id, checkpoint_id: checkpointId, index_depth: depth, reused: false, ...selection, summary };
  };
  try { return publish(); }
  catch (error) {
    const message = error instanceof Error ? error.message : "";
    const snapshotChanged = /Analysis source digest mismatch:|Go workspace context changed during snapshot analysis|repository source changed (?:before|during) snapshot:/u.test(message);
    if (snapshotChanged && sourceRetry < 1) return ensureRepositoryAttempt(service, args, sourceRetry + 1);
    throw error;
  }
}

function lspCacheId(workspaceId: string, language: string, path: string): string {
  return `codebase_lsp_file_${stableDigest({ workspaceId, language, path }).slice(-24)}`;
}
