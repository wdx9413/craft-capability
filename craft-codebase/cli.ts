#!/usr/bin/env node
import { runtimePath } from './runtime-path.ts';
import { symbolHistory } from './history.ts';
import { compareContract } from './contracts.ts';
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
import { fileURLToPath } from "node:url";
import { loadCraftConfig } from "craft-common-base/craft-config";
import { recordTrace } from "craft-common-base/trace";
import { StructuralCodebaseIndex } from "./structural-index.ts";
import { detectInstalledLspServer, LazyLspBroker, type LspSemanticItem } from "./lsp-broker.ts";
import { detectLanguage } from "./structural-parser.ts";
import { formatArchHotspots, scanArchHotspots } from "./arch-hotspots.ts";

export interface CraftCbResult {
  readonly exitCode: number;
  readonly output: string;
}

function parseCraftCbArgs(argv: readonly string[], defaultRoot: string) {
  let root = defaultRoot;
  let maxItems: number | undefined;
  let baseRef = "HEAD", staged = false;
  let useLsp = false;
  let json = false;
  let help = false;
  const positional: string[] = [];

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    if (arg === "--root") root = argv[++i] ?? "";
    else if (arg === "--base") { baseRef = argv[++i] ?? ""; if (!baseRef || baseRef.startsWith("-")) throw new Error("invalid base"); }
    else if (arg === "--staged") staged = true;
    else if (arg === "--max") maxItems = Number(argv[++i]);
    else if (arg === "--lsp") useLsp = true;
    else if (arg === "--json") json = true;
    else if (arg === "--help" || arg === "-h") help = true;
    else if (arg.startsWith("-")) throw new Error(`unknown option ${arg}`);
    else positional.push(arg);
  }
  return { root, baseRef, staged, maxItems, useLsp, json, help, positional };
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
      output: 'Usage: craft-cb <outline|symbol|read|impact|deps|diff-impact|hotspots|profile|onboard|field|map|history|contracts|tests|flow|dataflow|state|domain|config-impact|architecture|runtime-path> [target] [scope] [--root DIR] [--max N] [--lsp] [--json]',
    };
  }
  const cmd = opts.positional[0];
  const target = opts.positional[1] ?? (cmd === "diff-impact" ? opts.baseRef : "");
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
  if (!cmd || !target) {
    return { exitCode: 2, output: 'craft-cb: requires <outline|symbol|read|impact|deps|diff-impact|hotspots|profile|onboard|field|map|history|contracts|tests|flow|dataflow|state|domain|config-impact|architecture|runtime-path> and <target>' };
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
  const cfgLsp = loadCraftConfig(path.resolve(opts.root)).codebase.lsp ?? {};
  const bareSymbol = target.includes(".") ? target.slice(target.lastIndexOf(".") + 1) : target;
  const locations: LspSemanticItem[] = [];
  const seenLocs = new Set<string>();
  const primaryLang = defs.length > 0 ? detectLanguage(defs[0]!.relPath) : null;
  let lspNote: string;
  let lspMode: "lsp" | "fallback" = "fallback";
  let lastFallbackReason: string | null = null;
  let anyConfigured = false;
  let usedLang = primaryLang;

  try {
    for (const definition of defs.slice(0, 5)) {
      const lang = detectLanguage(definition.relPath);
      if (!lang) continue;
      const explicitCfg = cfgLsp[lang];
      const detected = explicitCfg ? undefined : (Object.keys(cfgLsp).length === 0 ? detectInstalledLspServer(lang) : undefined);
      const server = explicitCfg ?? detected;
      if (!server) continue;
      anyConfigured = true;
      usedLang = lang;
      const res = await broker.querySymbol(
        {
          language: lang,
          command: server.command,
          args: server.args,
          cwd: path.resolve(opts.root),
          queryTimeoutMs: explicitCfg?.queryTimeoutMs,
        },
        { relPath: definition.relPath, line: definition.startLine, symbolName: bareSymbol },
      );
      if (res.mode === "lsp") {
        lspMode = "lsp";
        for (const item of res.items) {
          const key = `${item.kind}:${item.location}`;
          if (!seenLocs.has(key)) {
            seenLocs.add(key);
            locations.push(item);
          }
        }
      } else if (res.reason) {
        lastFallbackReason = res.reason;
      }
    }
  } finally {
    broker.dispose();
  }

  if (defs.length === 0) {
    lspNote = `[syntactic] LSP skipped: symbol "${target}" not found in structural index`;
  } else if (!anyConfigured) {
    lspNote = `[syntactic] LSP not configured for ${usedLang ?? "unknown"} in .craft/config.yaml`;
  } else if (lspMode === "lsp") {
    lspNote = `[lsp:${usedLang ?? "unknown"}] ${locations.length} semantic implementation/reference item(s) ${locations.map(i => i.location).join(", ")}`;
  } else {
    lspNote = `[syntactic] LSP fallback (${lastFallbackReason ?? "unavailable"})`;
  }
  recordTrace({
    plugin: "craft-codebase",
    cmd: "impact-lsp",
    outcome: lspMode === "lsp" ? "ok" : "skipped",
    durationMs: performance.now() - lspStarted,
    repoRoot: opts.root,
    metrics: { lang: usedLang ?? "unknown", defs_queried: Math.min(defs.length, 5), lsp_used: lspMode === "lsp", lsp_fallback: lspMode !== "lsp" },
  });

  if (opts.json) {
    const parsed = JSON.parse(base.output) as Record<string, unknown>;
    return { exitCode: 0, output: JSON.stringify({ ...parsed, lsp: lspNote, locations }) };
  }
  return { exitCode: 0, output: `${base.output}\n${lspNote}` };
}

const invokedDirectly = Boolean(process.argv[1]) && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (invokedDirectly) {
  const result = await runCraftCbAsync(process.argv.slice(2));
  process.stdout.write(`${result.output}\n`);
  process.exitCode = result.exitCode;
}
