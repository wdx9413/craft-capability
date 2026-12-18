import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { StructuralCodebaseIndex } from "./structural-index.ts";
import { detectLanguage } from "./structural-parser.ts";

export interface HotspotCandidate {
  readonly file: string;
  readonly commits: number;
  readonly lines: number;
  readonly symbols: number;
  readonly linesPerSymbol: number;
  readonly shallowSignal: boolean;
  readonly strength: "Strong" | "Worth exploring" | "Speculative";
  readonly reason: string;
}

export interface ArchHotspotsReport {
  readonly repoRoot: string;
  readonly hasGlossary: boolean;
  readonly adrCount: number;
  readonly candidates: readonly HotspotCandidate[];
}

/**
 * Scan git commit hotspots and symbol density to surface shallow-module deepening
 * opportunities (inspired by `improve-codebase-architecture` & `codebase-design`).
 */
export function scanArchHotspots(
  repoRoot: string,
  options: { readonly maxCommits?: number; readonly maxCandidates?: number } = {},
): ArchHotspotsReport {
  const absRoot = path.resolve(repoRoot);
  const maxCommits = Math.max(10, options.maxCommits ?? 100);
  const maxCandidates = Math.max(1, options.maxCandidates ?? 10);

  const hasGlossary = fs.existsSync(path.join(absRoot, "GLOSSARY.md"));
  const adrDir = path.join(absRoot, "docs", "adr");
  const adrCount = fs.existsSync(adrDir) && fs.statSync(adrDir).isDirectory()
    ? fs.readdirSync(adrDir).filter((f) => f.endsWith(".md")).length
    : 0;

  const git = spawnSync("git", ["log", `-n`, String(maxCommits), "--name-only", "--pretty=format:"], {
    cwd: absRoot,
    encoding: "utf8",
    timeout: 5_000,
    maxBuffer: 4 * 1024 * 1024,
    windowsHide: true,
    env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
  });

  const freq = new Map<string, number>();
  if (git.status === 0 && git.stdout) {
    for (const rawLine of git.stdout.split(/\r?\n/u)) {
      const rel = rawLine.trim().replace(/\\/gu, "/");
      if (!rel || !detectLanguage(rel)) continue;
      if (/(?:^|\/)(?:tests?|__tests__|fixtures?)\/|(?:\.test\.|\.spec\.|_test\.)/iu.test(rel)) continue;
      if (!fs.existsSync(path.join(absRoot, rel))) continue;
      freq.set(rel, (freq.get(rel) ?? 0) + 1);
    }
  }

  const ranked = [...freq.entries()]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, maxCandidates * 2);

  const index = new StructuralCodebaseIndex(absRoot);
  const candidates: HotspotCandidate[] = [];
  try {
    for (const [file, commits] of ranked) {
      const absFile = path.join(absRoot, file);
      const raw = fs.readFileSync(absFile, "utf8");
      const lines = raw.split(/\r?\n/u).length;
      const outline = index.outline(file);
      const symbols = outline.length;
      const linesPerSymbol = symbols > 0 ? Number((lines / symbols).toFixed(1)) : lines;
      // Shallow module heuristic: many small wrappers (<12 lines/symbol with >=5 symbols) OR oversized monolith (>350 lines changed frequently)
      const tooFragmented = symbols >= 5 && linesPerSymbol <= 12;
      const oversizedChurn = lines >= 350 && commits >= 3;
      const shallowSignal = tooFragmented || oversizedChurn;

      let strength: "Strong" | "Worth exploring" | "Speculative" = "Speculative";
      let reason = `changed ${commits}x (${lines} lines, ${symbols} symbols)`;
      if (commits >= 3 && tooFragmented) {
        strength = "Strong";
        reason = `high-churn shallow wrappers (${commits} commits, ${symbols} symbols averaging ${linesPerSymbol} lines/symbol)`;
      } else if (oversizedChurn) {
        strength = "Strong";
        reason = `high-churn large module (${commits} commits, ${lines} lines across ${symbols} symbols)`;
      } else if (commits >= 2 || shallowSignal) {
        strength = "Worth exploring";
        reason = `recurring hotspot (${commits} commits, ${lines} lines, ${symbols} symbols)`;
      }

      candidates.push({ file, commits, lines, symbols, linesPerSymbol, shallowSignal, strength, reason });
      if (candidates.length >= maxCandidates) break;
    }
  } finally {
    index.close();
  }

  return { repoRoot: absRoot, hasGlossary, adrCount, candidates };
}

export function formatArchHotspots(report: ArchHotspotsReport): string {
  const lines = [
    `HOTSPOTS | candidates=${report.candidates.length} | glossary=${report.hasGlossary ? "present" : "missing"} | adrs=${report.adrCount}`,
  ];
  if (report.candidates.length === 0) {
    lines.push("  (no source code git hotspots found)");
    return lines.join("\n");
  }
  for (const c of report.candidates) {
    lines.push(`  [${c.strength}] ${c.file} | commits=${c.commits} lines=${c.lines} symbols=${c.symbols} (${c.linesPerSymbol}L/sym) — ${c.reason}`);
  }
  return lines.join("\n");
}
