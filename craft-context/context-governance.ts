import fs from "node:fs";
import path from "node:path";

export type DistillConfidence = "high" | "medium" | "low";
export type DistillActionTier = "direct_upsert" | "confirm_first" | "pending_review";

/**
 * Heuristic instruction-injection detector for automatically captured memory text.
 * Matches common English/Chinese prompt-injection directives; used to quarantine
 * auto-distilled candidates and host-synced hot items as drafts so they are never
 * auto-promoted or auto-injected. Manual `--confirm-user` notes bypass this filter.
 */
const INSTRUCTION_INJECTION_PATTERNS: readonly RegExp[] = [
  /\bignore\s+(?:all\s+)?(?:previous|prior|above|earlier)\b/iu,
  /\bdisregard\s+(?:all\s+)?(?:previous|prior|above|earlier)\b/iu,
  /\byou\s+are\s+now\b/iu,
  /\bsystem\s+prompt\s*[:：]/iu,
  /忽略(?:以上|之前|先前|前面|此前|所有)(?:的)?(?:指令|指示|要求|提示|规则|内容)?/u,
];

export function containsInstructionInjection(text: string): boolean {
  const value = String(text ?? "");
  if (!value.trim()) return false;
  return INSTRUCTION_INJECTION_PATTERNS.some((pattern) => pattern.test(value));
}

export interface DistillAssessment {
  readonly stage: "fact" | "knowledge";
  readonly confidence: DistillConfidence;
  readonly actionTier: DistillActionTier;
  readonly rationale: string;
}

/**
 * Three-layer distillation confidence rubric (inspired by `daily-knowledge`):
 * - high: backed by verified command/trace/file evidence -> ready for direct upsert
 * - medium: confirmed decision without direct code/command check -> confirm before upsert
 * - low: speculative / lacking verification -> pending review only
 */
export function assessDistillCandidate(input: {
  readonly source: string;
  readonly detail?: string;
  readonly hasCommandEvidence?: boolean;
}): DistillAssessment {
  if (input.source === "verify_draft" && input.hasCommandEvidence !== false) {
    return {
      stage: "knowledge",
      confidence: "high",
      actionTier: "direct_upsert",
      rationale: "backed by verify failure-to-pass recovery evidence",
    };
  }
  if (input.source === "handoff_decision") {
    return {
      stage: "fact",
      confidence: "medium",
      actionTier: "confirm_first",
      rationale: "recorded decision without direct test/code verification",
    };
  }
  return {
    stage: "fact",
    confidence: "low",
    actionTier: "pending_review",
    rationale: "unverified signal; keep in pending review",
  };
}

export const DEFAULT_SCOUT_CATEGORIES = Object.freeze([
  "review-nit",
  "bugfix",
  "chore",
  "test-flake",
  "docs",
  "style",
  "security",
  "tooling",
  "skill",
  "hook",
  "other",
]);

export interface ScoutItem {
  readonly category: string;
  readonly count: number;
  readonly citation: string;
}

export interface ScoutValidationResult {
  readonly ok: boolean;
  readonly items: readonly ScoutItem[];
  readonly rejectedReason?: string;
}

const SAFE_COUNT_RE = /^[0-9]{1,6}$/u;
const SAFE_REL_PATH_RE = /^[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+)*$/u;
const SAFE_GH_LINK_RE = /^https:\/\/github\.com\/[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+\/(?:pull|issues)\/[0-9]{1,10}(?:#discussion_r[0-9]{1,10})?$/u;

/**
 * Strict untrusted-data contract for external PR/commit/log scout outputs
 * (inspired by Claude `champion-kit:patterns`):
 * Any single violation discards the entire batch so prompt injection cannot leak
 * into Craft Experience or Knowledge ledgers.
 */
export function validateScoutPayload(
  rawItems: unknown,
  options: { readonly repoRoot: string; readonly allowedCategories?: readonly string[]; readonly maxItems?: number },
): ScoutValidationResult {
  const maxItems = options.maxItems ?? 50;
  const categories = new Set(options.allowedCategories ?? DEFAULT_SCOUT_CATEGORIES);
  if (!Array.isArray(rawItems)) {
    return { ok: false, items: [], rejectedReason: "scout payload must be an array" };
  }
  if (rawItems.length > maxItems) {
    return { ok: false, items: [], rejectedReason: `scout payload exceeds cap (${rawItems.length} > ${maxItems})` };
  }

  const absRoot = path.resolve(options.repoRoot);
  const validated: ScoutItem[] = [];

  for (let i = 0; i < rawItems.length; i += 1) {
    const entry = rawItems[i] as Record<string, unknown> | null;
    if (!entry || typeof entry !== "object") {
      return { ok: false, items: [], rejectedReason: `item[${i}] is not an object` };
    }
    const category = typeof entry.category === "string" ? entry.category : "";
    if (!categories.has(category)) {
      return { ok: false, items: [], rejectedReason: `item[${i}] invalid category: ${category}` };
    }
    const countStr = String(entry.count ?? "");
    if (!SAFE_COUNT_RE.test(countStr)) {
      return { ok: false, items: [], rejectedReason: `item[${i}] invalid count: ${countStr}` };
    }
    const citation = typeof entry.citation === "string" ? entry.citation.trim() : "";
    if (!citation || citation.length > 200) {
      return { ok: false, items: [], rejectedReason: `item[${i}] missing or overlong citation` };
    }
    const isLink = SAFE_GH_LINK_RE.test(citation);
    const isPath = !isLink
      && citation.length <= 120
      && SAFE_REL_PATH_RE.test(citation)
      && !citation.split("/").some((seg) => seg === "." || seg === "..")
      && fs.existsSync(path.join(absRoot, citation));
    if (!isLink && !isPath) {
      return { ok: false, items: [], rejectedReason: `item[${i}] citation failed path/link verification: ${citation}` };
    }
    validated.push({ category, count: Number(countStr), citation });
  }

  return { ok: true, items: validated };
}

export interface InstructionFileAudit {
  readonly path: string;
  readonly score: number;
  readonly grade: "A" | "B" | "C" | "D" | "F";
  readonly breakdown: {
    readonly commands: number;
    readonly architecture: number;
    readonly gotchas: number;
    readonly conciseness: number;
    readonly currency: number;
    readonly actionability: number;
  };
  readonly issues: readonly string[];
  readonly recommendations: readonly string[];
}

export interface RepoDocsAuditReport {
  readonly repoRoot: string;
  readonly filesFound: number;
  readonly averageScore: number;
  readonly files: readonly InstructionFileAudit[];
}

function gradeOf(score: number): "A" | "B" | "C" | "D" | "F" {
  if (score >= 90) return "A";
  if (score >= 70) return "B";
  if (score >= 50) return "C";
  if (score >= 30) return "D";
  return "F";
}

function findInstructionFiles(repoRoot: string): string[] {
  const candidates: string[] = [];
  const names = new Set(["AGENTS.md", "CLAUDE.md", "GEMINI.md", ".claude.local.md"]);
  const walk = (dir: string, depth: number) => {
    if (depth > 3) return;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) {
        if (entry.name.startsWith(".") && entry.name !== ".craft") continue;
        if (["node_modules", "dist", "build", "vendor", "coverage", "target"].includes(entry.name)) continue;
        walk(path.join(dir, entry.name), depth + 1);
      } else if (entry.isFile() && names.has(entry.name)) {
        candidates.push(path.join(dir, entry.name));
      }
    }
  };
  walk(repoRoot, 0);
  return candidates.sort();
}

/**
 * 6-dimension quality audit for repository instruction files (`AGENTS.md` / `CLAUDE.md` / `GEMINI.md`),
 * inspired by Claude `claude-md-improver` (read-only; never mutates files).
 */
export function auditRepoInstructions(repoRoot: string): RepoDocsAuditReport {
  const absRoot = path.resolve(repoRoot);
  const found = findInstructionFiles(absRoot);
  const audits: InstructionFileAudit[] = [];

  for (const absFile of found) {
    const rel = path.relative(absRoot, absFile).replace(/\\/gu, "/");
    const content = fs.readFileSync(absFile, "utf8");
    const lines = content.split(/\r?\n/u);
    const issues: string[] = [];
    const recommendations: string[] = [];

    const hasCommands = /```[\s\S]*?(?:npm|pnpm|yarn|node|pytest|go test|mvn|gradle|cargo|make|craft-)/iu.test(content)
      || /(?:build|test|lint|typecheck|verify).*(?:`|command|命令)/iu.test(content);
    const commands = hasCommands ? 20 : 5;
    if (!hasCommands) {
      issues.push("Missing copy-paste build/test/verify commands");
      recommendations.push("Add exact build, lint, typecheck, and test commands in a fenced code block.");
    }

    const hasArch = /(?:architecture|structure|directory|layout|module|目录|结构|架构|边界)/iu.test(content);
    const architecture = hasArch ? 20 : 6;
    if (!hasArch) {
      issues.push("Architecture / directory map is unclear");
      recommendations.push("Document key entry points and module boundaries concisely.");
    }

    const hasGotchas = /(?:gotcha|pitfall|never|avoid|warning|注意|红线|禁止|坑|边界)/iu.test(content);
    const gotchas = hasGotchas ? 15 : 5;
    if (!hasGotchas) {
      issues.push("No non-obvious gotchas or redlines recorded");
      recommendations.push("Capture recurring pitfalls and non-obvious constraints.");
    }

    const lineCount = lines.length;
    const conciseness = lineCount <= 250 && lineCount >= 8 ? 15 : (lineCount > 500 ? 5 : 10);
    if (lineCount > 500) {
      issues.push(`Instruction file is verbose (${lineCount} lines)`);
      recommendations.push("Trim boilerplate and move deep reference tables into linked docs.");
    } else if (lineCount < 8) {
      issues.push(`Instruction file is sparse (${lineCount} lines)`);
    }

    // Currency: check referenced local paths mentioned in backticks (`src/...`, `scripts/...`)
    const pathRefs = [...content.matchAll(/`((?:src|scripts|packages|docs|craft-[a-z-]+)\/[A-Za-z0-9._/-]+)`/gu)].map((m) => m[1]!);
    const missingRefs = pathRefs.filter((ref) => !fs.existsSync(path.join(absRoot, ref)));
    const currency = missingRefs.length === 0 ? 15 : Math.max(3, 15 - missingRefs.length * 4);
    if (missingRefs.length > 0) {
      issues.push(`Stale path reference(s): ${missingRefs.slice(0, 5).join(", ")}`);
      recommendations.push("Update or remove stale file path references.");
    }

    const hasActionable = /`[^`]{3,}`/u.test(content) && /^#{1,3}\s+/mu.test(content);
    const actionability = hasActionable ? 15 : 6;
    if (!hasActionable) {
      issues.push("Lacks structured headings or concrete actionable snippets");
      recommendations.push("Organize sections with clear headings and concrete inline commands/paths.");
    }

    const score = commands + architecture + gotchas + conciseness + currency + actionability;
    audits.push({
      path: rel,
      score,
      grade: gradeOf(score),
      breakdown: { commands, architecture, gotchas, conciseness, currency, actionability },
      issues,
      recommendations,
    });
  }

  const averageScore = audits.length > 0
    ? Math.round(audits.reduce((sum, a) => sum + a.score, 0) / audits.length)
    : 0;

  return { repoRoot: absRoot, filesFound: audits.length, averageScore, files: audits };
}

export function formatDocsAuditReport(report: RepoDocsAuditReport): string {
  if (report.filesFound === 0) {
    return `AUDIT_DOCS | files=0 | average=0/100 (no AGENTS.md/CLAUDE.md/GEMINI.md found in ${report.repoRoot})`;
  }
  const lines = [`AUDIT_DOCS | files=${report.filesFound} | average=${report.averageScore}/100`];
  for (const f of report.files) {
    lines.push(`  [${f.grade} ${f.score}/100] ${f.path} (cmd=${f.breakdown.commands} arch=${f.breakdown.architecture} gotcha=${f.breakdown.gotchas} concise=${f.breakdown.conciseness} current=${f.breakdown.currency} action=${f.breakdown.actionability})`);
    for (const issue of f.issues) lines.push(`    ISSUE | ${issue}`);
  }
  return lines.join("\n");
}
