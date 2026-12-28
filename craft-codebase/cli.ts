#!/usr/bin/env node
import { runtimePath } from './runtime-path.ts';
import { symbolHistory } from './history.ts';
import { compareContract } from './contracts.ts';
import { businessImpact } from './business-impact.ts';
/**
 * craft-cb — High-density pipe-delimited code slicing & impact CLI.
 *
 * Commands: deps <file>, diff-impact [--base REF] [--staged] and
 *   craft-cb outline <file>
 *   craft-cb symbol <name> [scope]
 *   craft-cb read <file:start-end>
 *   craft-cb impact <symbol> [--max N] [--lsp] [--json]
 */
import { boundary, inspectProject } from './profile.ts';
import path from "node:path";
import fs from "node:fs";
import { fileURLToPath } from "node:url";
import { loadCraftConfig } from "craft-common-base/craft-config";
import { recordTrace } from "craft-common-base/trace";
import { digestValue, isTrusted } from "../shared/trust.mjs";
import { wrapUntrustedBlock, wrapUntrustedDocument } from "../shared/untrusted.mjs";
import { craftPaths } from "craft-common-store-local/paths";
import { CraftStore } from "craft-common-store-local/store";
import { CodebaseIndexKernel } from "./codebase-index.ts";
import { budgetExceeded } from "./graph-budget.ts";
import { StructuralCodebaseIndex } from "./structural-index.ts";
import { readTrustedLspConfig } from "./lsp-config.ts";
import { LazyLspBroker, type LspSemanticItem } from "./lsp-broker.ts";
import { detectLanguage } from "./structural-parser.ts";
import { formatArchHotspots, scanArchHotspots } from "./arch-hotspots.ts";
import { checkpointWorkspace, importScipJson } from "./scip-import.ts";

export interface CraftCbResult {
  readonly exitCode: number;
  readonly output: string;
}

function parseCraftCbArgs(argv: readonly string[], defaultRoot: string) {
  let root = defaultRoot;
  let maxItems: number | undefined;
  let indexId: string | undefined, generationSnapshot: string | undefined;
  let baseRef = "HEAD", staged = false;
  let useLsp = false;
  let json = false;
  let help = false;
  const positional: string[] = [];

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    if (arg === "--root" || arg === "--repo") {
      root = argv[++i];
      if (!root || root.startsWith("-")) throw new Error(`${arg} requires a directory`);
    }
    else if (arg === '--generation-snapshot') {
      generationSnapshot = argv[++i];
      if (!generationSnapshot || generationSnapshot.startsWith('-')) throw new Error('expected generation checkpoint id');
    }
    else if (arg === "--index") { indexId = argv[++i]; if (!indexId) throw new Error("--index requires an index id"); }
    else if (arg === "--base") { baseRef = argv[++i] ?? ""; if (!baseRef || baseRef.startsWith("-")) throw new Error("invalid base"); }
    else if (arg === "--staged") staged = true;
    else if (arg === "--max") maxItems = Number(argv[++i]);
    else if (arg === "--lsp") useLsp = true;
    else if (arg === "--json") json = true;
    else if (arg === "-" && positional[0] === "scip-import") positional.push(arg);
    else if (arg === "--help" || arg === "-h") help = true;
    else if (arg.startsWith("-")) throw new Error(`unknown option ${arg}`);
    else positional.push(arg);
  }
  if (generationSnapshot && positional[0] !== 'scip-import') throw new Error('--generation-snapshot requires scip-import');
  return { root, generationSnapshot, baseRef, staged, maxItems, useLsp, json, help, positional, indexId };
}

export function runCraftCb(argv: readonly string[], defaultRoot = process.cwd()): CraftCbResult {
  let opts;
  try {
    opts = parseCraftCbArgs(argv, defaultRoot);
  } catch (error) {
    return { exitCode: 2, output: `craft-cb: ${(error as Error).message}` };
  }
  if (opts.help) {
    return {
      exitCode: 0,
      output: 'Usage: craft-cb <outline|symbol|read|impact|deps|diff-impact|business-impact|hotspots|profile|onboard|field|map|history|contracts|tests|flow|dataflow|state|domain|config-impact|architecture|runtime-path|scip-import|prune> [target] [scope] [--root DIR] [--max N] [--index ID] [--generation-snapshot ID] [--base REF] [--staged] [--lsp] [--json]',
    };
  }
  const cmd = opts.positional[0];
  const target = opts.positional[1] ?? (cmd === "diff-impact" ? opts.baseRef : "");
  if (cmd === 'business-impact') {
    try {
      return { exitCode: 0, output: JSON.stringify(businessImpact(opts.root, target, opts)) };
    } catch (error) { return { exitCode: 1, output: (error as Error).message }; }
  }
  if (['profile', 'map', 'onboard', 'field', 'history', 'contracts', 'runtime-path'].includes(cmd) || (cmd === 'architecture' && target)) {
    try {
      if (cmd === 'runtime-path') {
        const roots = [opts.root, ...opts.positional.slice(2)];
        const result = runtimePath(path.resolve(opts.root, target), roots);
        return { exitCode: 0, output: JSON.stringify(result) };
      }
      if (cmd === 'architecture') {
        const result = boundary(opts.root, target, opts.positional[2], opts.maxItems);
        return { exitCode: 0, output: JSON.stringify(result) };
      }
      if (cmd === 'contracts' && target) {
        const report = compareContract(opts.root, target, opts.baseRef, opts.positional.slice(2), opts.maxItems);
        return { exitCode: 0, output: JSON.stringify(report) };
      }
      const reports = [opts.root, ...opts.positional.slice(2)].map((root) => {
        const result = inspectProject(root, cmd, target, opts.maxItems);
        const evolution = cmd === 'history' && opts.json && Array.isArray(result)
          ? symbolHistory(root, target, result) : undefined;
        return { root: path.resolve(root), result, evolution };
      });
      return { exitCode: 0, output: JSON.stringify(reports, null, 2) };
    } catch (error) {
      if (cmd === 'runtime-path') return { exitCode: 1, output: 'Invalid trace or unavailable Git source' };
      return { exitCode: 1, output: (error as Error).message };
    }
  }
  if (cmd === 'hotspots' || cmd === 'architecture') {
    const started = performance.now();
    const report = scanArchHotspots(opts.root, { maxCandidates: opts.maxItems });
    const output = opts.json ? JSON.stringify(report, null, 2) : formatArchHotspots(report);
    recordTrace({
      plugin: "craft-codebase",
      cmd: "hotspots",
      outcome: "ok",
      durationMs: performance.now() - started,
      repoRoot: opts.root,
      metrics: { candidates: report.candidates.length, output_chars: output.length },
    });
    return { exitCode: 0, output };
  }
  if (cmd === "scip-import" || cmd === "prune" || opts.indexId)
    return { exitCode: 2, output: "craft-cb: stored index commands require runCraftCbAsync" };
  if (!cmd || !target) {
    return { exitCode: 2, output: 'craft-cb: requires <outline|symbol|read|impact|deps|diff-impact|business-impact|hotspots|profile|onboard|field|map|history|contracts|tests|flow|dataflow|state|domain|config-impact|architecture|runtime-path|scip-import|prune> and <target>' };
  }

  const started = performance.now();
  const index = new StructuralCodebaseIndex(opts.root);
  try {
    if (cmd === "deps" || cmd === "diff-impact") {
      const result = cmd === "deps" ? index.deps(target) : index.diffImpact(opts);
      const output = opts.json ? JSON.stringify(result) : result.lines.join("\n");
      recordTrace({ plugin: "craft-codebase", cmd, outcome: "ok", repoRoot: opts.root,
        durationMs: performance.now() - started, metrics: { output_chars: output.length } });
      return { exitCode: 0, output };
    }
    if (cmd === "outline") {
      const lines = index.outline(target);
      const output = opts.json ? JSON.stringify({ lines }) : (lines.join("\n") || "(no symbols)");
      recordTrace({
        plugin: "craft-codebase",
        cmd: "outline",
        outcome: "ok",
        durationMs: performance.now() - started,
        repoRoot: opts.root,
        metrics: { lang: detectLanguage(target) ?? "unknown", output_lines: lines.length, output_chars: output.length },
      });
      return { exitCode: 0, output };
    }
    if (cmd === "symbol") {
      const lines = index.symbol(target, opts.positional[2]);
      const output = opts.json ? JSON.stringify({ lines }) : (lines.join("\n") || "(not found)");
      recordTrace({
        plugin: "craft-codebase",
        cmd: "symbol",
        outcome: "ok",
        durationMs: performance.now() - started,
        repoRoot: opts.root,
        metrics: { output_lines: lines.length, output_chars: output.length },
      });
      return { exitCode: 0, output };
    }
    if (cmd === "read") {
      const lines = index.readSlice(target);
      const output = opts.json ? JSON.stringify({ lines }) : lines.join("\n");
      const filePart = target.split(":")[0] ?? target;
      recordTrace({
        plugin: "craft-codebase",
        cmd: "read",
        outcome: "ok",
        durationMs: performance.now() - started,
        repoRoot: opts.root,
        metrics: { lang: detectLanguage(filePart) ?? "unknown", output_lines: lines.length, output_chars: output.length },
      });
      return { exitCode: 0, output };
    }
    if (['dataflow', 'domain', 'state', 'config-impact'].includes(cmd)) {
      const report = index.behavior(cmd, target, opts.maxItems);
      return { exitCode: 0, output: JSON.stringify(report) };
    }
    if (cmd === 'flow' && /^[\w$]+$/u.test(target)) {
      const callers = index.callers(target, false, opts.maxItems);
      const report = index.behavior(cmd, target, opts.maxItems);
      return { exitCode: 0, output: JSON.stringify({ ...callers, behavior: report }) };
    }
    if (cmd === 'tests' || cmd === 'flow') {
      return { exitCode: 0, output: JSON.stringify(index.callers(target, cmd === 'tests', opts.maxItems)) };
    }
    if (cmd === "impact") {
      const res = index.impact(target, { maxItems: opts.maxItems, traceTests: opts.json });
      const lines = [...res.lines];
      if (res.escalate) lines.push(`ESCALATE | callers=${res.callerCount} (>5), check affected callers and regression tests`);
      const output = opts.json ? JSON.stringify(res) : (lines.join("\n") || "(no callers)");
      recordTrace({
        plugin: "craft-codebase",
        cmd: "impact",
        outcome: "ok",
        durationMs: performance.now() - started,
        repoRoot: opts.root,
        metrics: {
          callers: res.callerCount,
          escalated_gt5: res.escalate,
          truncated: res.truncated,
          output_lines: lines.length,
          output_chars: output.length,
          lsp_used: false,
        },
      });
      return { exitCode: 0, output };
    }
    return { exitCode: 2, output: `craft-cb: unsupported command ${cmd}` };
  } catch (error) {
    recordTrace({
      plugin: "craft-codebase",
      cmd,
      outcome: "error",
      durationMs: performance.now() - started,
      repoRoot: opts.root,
    });
    return { exitCode: 1, output: `craft-cb: ${error instanceof Error ? error.message : String(error)}` };
  } finally {
    index.close();
  }
}

/** Async entry supporting `--lsp` semantic enrichment with graceful `[syntactic]` fallback. */
export async function runCraftCbAsync(
  argv: readonly string[],
  defaultRoot = process.cwd(),
  broker = new LazyLspBroker(),
): Promise<CraftCbResult> {
  let opts;
  try {
    opts = parseCraftCbArgs(argv, defaultRoot);
  } catch (error) {
    return { exitCode: 2, output: `craft-cb: ${(error as Error).message}` };
  }
  const [command, input] = opts.positional;
  if (!opts.help && (command === "scip-import" || command === "prune" || opts.indexId)) {
    if (command !== "prune" && !input) return { exitCode: 2, output: `craft-cb ${command} requires a target` };
    if (opts.indexId && command !== "symbol") return { exitCode: 2, output: "--index requires symbol <query>" };
    const repoRoot = path.resolve(opts.root);
    const store = new CraftStore(craftPaths());
    let result;
    try {
      await store.open();
      if (command === "scip-import") {
        result = importScipJson(input === "-" ? input : path.resolve(repoRoot, input), { repoRoot, store, generationSnapshot: opts.generationSnapshot });
      } else {
        const workspace_id = checkpointWorkspace(store, repoRoot).id;
        const kernel = new CodebaseIndexKernel(store);
        result = command === "prune" ? kernel.prune({ workspace_id })
          : kernel.exploreSymbols({ workspace_id, index_id: opts.indexId, query: input, symbol_limit: opts.maxItems, path: opts.positional[2] });
      }
    } catch (error) {
      result = budgetExceeded(error);
      if (!result) {
        const message = `craft-cb ${command}: ${(error as Error).message}`;
        return { exitCode: 1, output: opts.json ? JSON.stringify({ status: "error", message }) : message };
      }
    } finally { store.close(); }
    return { exitCode: 0, output: JSON.stringify(result) };
  }
  if (!opts.useLsp || opts.positional[0] !== "impact" || !opts.positional[1]) {
    return runCraftCb(argv, defaultRoot);
  }
  const target = opts.positional[1];
  const base = runCraftCb(argv.filter((a) => a !== "--lsp"), defaultRoot);
  if (base.exitCode !== 0) return base;

  const index = new StructuralCodebaseIndex(opts.root);
  let defs: ReturnType<StructuralCodebaseIndex["findSymbolLocations"]> = [];
  try {
    defs = index.findSymbolLocations(target, opts.positional[2]);
  } finally {
    index.close();
  }

  const lspStarted = performance.now();
  const rootPath = path.resolve(opts.root);
  const cfgLsp = loadCraftConfig(rootPath).codebase.lsp ?? {};
  const cfgLspKeys = Object.keys(cfgLsp);
  const cfgLspDigest = cfgLspKeys.length > 0 ? digestValue(cfgLsp) : null;
  // ADR-0005: repository `.craft/config.yaml` LSP entries are untrusted data.
  // Only an explicit digest-based `lsp` trust entry permits spawning them.
  const cfgLspTrusted = cfgLspDigest !== null
    ? isTrusted("lsp", rootPath, cfgLspDigest).trusted
    : false;
  const userLsp = readTrustedLspConfig(craftPaths().configDir);
  const usableCfgLsp = cfgLspTrusted ? cfgLsp : {};
  const bareSymbol = target.includes(".") ? target.slice(target.lastIndexOf(".") + 1) : target;
  const locations: LspSemanticItem[] = [];
  const seenLocs = new Set<string>();
  const primaryLang = defs.length > 0 ? detectLanguage(defs[0]!.relPath) : null;
  let lspNote: string;
  let lspMode: "lsp" | "fallback" = "fallback";
  let lspReason: string | null = null;
  let lastFallbackReason: string | null = null;
  const queries = [];
  const semanticLanguages = new Set<string>();
  const skipped = { not_configured: 0, untrusted_config: 0, budget: 0 };
  const omitted_examples: { path: string; line: number; reason: keyof typeof skipped }[] = [];
  let failed = 0, partialQueries = 0;
  let usedLang = primaryLang;

  try {
    for (const definition of defs) {
      const lang = detectLanguage(definition.relPath)!;
      const adapter = userLsp.adapters.find(item => item.language === lang);
      const server = adapter ?? usableCfgLsp[lang];
      if (!server || queries.length >= 5) {
        const reason = server ? 'budget' : cfgLsp[lang] ? 'untrusted_config' : 'not_configured';
        skipped[reason]++;
        if (omitted_examples.length < 5) omitted_examples.push({ path: definition.relPath, line: definition.startLine, reason });
        continue;
      }
      usedLang = lang;
      const site = { path: definition.relPath, line: definition.startLine, language: lang };
      const res = await broker.querySymbol(
        {
          language: lang,
          command: server.command,
          args: server.args,
          cwd: rootPath,
          queryTimeoutMs: adapter?.request_timeout_ms ?? usableCfgLsp[lang]?.queryTimeoutMs,
        },
        { relPath: definition.relPath, line: definition.startLine, symbolName: bareSymbol },
      ).catch(() => null);
      if (!res) {
        queries.push({ ...site, status: 'error', reason: 'query_failed' });
        failed++;
        lastFallbackReason = 'query_failed';
        continue;
      }
      queries.push({ ...site, status: res.status, reason: res.reason, methods: res.methods });
      if (res.mode === "lsp") {
        semanticLanguages.add(lang);
        if (res.status === 'partial') partialQueries++;
        lspMode = "lsp";
        for (const item of res.items) {
          const key = `${item.kind}:${item.location}`;
          if (!seenLocs.has(key)) {
            seenLocs.add(key);
            locations.push(item);
          }
        }
      } else {
        failed++;
        lastFallbackReason = res.reason;
      }
    }
  } finally {
    broker.dispose();
  }

  const anyConfigured = queries.length > 0;
  const untrusted = !anyConfigured && skipped.untrusted_config > 0;
  const omitted = defs.length - queries.length;
  const shown = locations.slice(0, opts.maxItems ?? 500);
  const omitted_locations = locations.length - shown.length;
  const partial = !anyConfigured || omitted + failed + partialQueries + omitted_locations > 0;
  const coverage = { definitions: defs.length, queried: queries.length, omitted, failed, skipped, omitted_examples, queries, partial,
    partial_queries: partialQueries, omitted_locations, confidence: failed === queries.length ? 'syntactic' : partial ? 'partial' : 'semantic' };
  if (untrusted) {
    lspReason = "untrusted_repository_lsp_config";
    lspMode = "fallback";
    lspNote = `[syntactic] LSP fallback (untrusted_repository_lsp_config) — after review, approve from the repository root with craft-trust trust --kind lsp --digest ${cfgLspDigest}`;
  } else if (defs.length === 0) {
    lspReason = "symbol_not_found";
    lspNote = `[syntactic] LSP skipped: symbol "${target}" not found in structural index`;
  } else if (!anyConfigured) {
    lspReason = "not_configured";
    lspNote = `[syntactic] LSP not configured for ${usedLang ?? "unknown"}`;
  } else if (lspMode === "lsp") {
    if (partial) lspReason = 'partial_query';
    lspNote = `[lsp:${[...semanticLanguages].join(',')}] ${shown.length} semantic implementation/reference item(s) ${shown.map(i => i.location).join(", ")}`;
  } else {
    lspReason = lastFallbackReason ?? "unavailable";
    lspNote = `[syntactic] LSP fallback (${lspReason})`;
  }
  if (partial) lspNote += ` [partial queried=${queries.length}/${defs.length} omitted=${omitted} failed=${failed} partial_queries=${partialQueries} omitted_locations=${omitted_locations}]`;
  recordTrace({
    plugin: "craft-codebase",
    cmd: "impact-lsp",
    outcome: lspMode === "lsp" ? "ok" : "skipped",
    durationMs: performance.now() - lspStarted,
    repoRoot: opts.root,
    metrics: { lang: usedLang ?? "unknown", defs_queried: queries.length, defs_omitted: omitted, defs_failed: failed, partial, lsp_used: lspMode === "lsp", lsp_fallback: lspMode !== "lsp", lsp_reason: lspReason ?? "none" },
  });

  if (opts.json) {
    const parsed = JSON.parse(base.output) as Record<string, unknown>;
    const lsp = { status: untrusted ? "untrusted_config" : lspMode, note: lspNote, reason: lspReason };
    return { exitCode: 0, output: JSON.stringify({ ...parsed, lsp, lsp_status: { ...coverage, mode: lspMode, reason: lspReason, repository_lsp_config_trusted: cfgLspTrusted }, locations: shown }) };
  }
  return { exitCode: 0, output: wrapUntrustedDocument([wrapUntrustedBlock("impact", base.output), wrapUntrustedBlock("lsp", lspNote)]) };
}

const invokedDirectly = Boolean(process.argv[1]) && fs.existsSync(process.argv[1]) && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url);
if (invokedDirectly) {
  const result = await runCraftCbAsync(process.argv.slice(2));
  process.stdout.write(`${result.output}\n`);
  process.exitCode = result.exitCode;
}
