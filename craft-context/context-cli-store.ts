/**
 * Unified lightweight CLI store for `craft-ctx`.
 *
 * Composes all 4 Craft Context members (`memory`, `knowledge`, `experience`,
 * `notes`) onto the shared `craft-common-ontology` 6-concept taxonomy, with:
 *   - Two-level storage: global (`~/.craft-context/`) + repo (`<repo>/.craft/context/{team,local}/`)
 *   - Compact `index.yaml` (<= 20 tokens per entry) + <= 300-char 3-section Markdown notes
 *   - Zero-LLM local weighted BM25 scoring (exact scope > BM25/tags > verified > decay * feedback)
 *   - Deterministic 4-redline gate + `craft-datasec` redaction
 *   - Mandatory Top 1-2 similarity Upsert (`UPDATE` / `SUPERSEDE`) before create
 *   - Negative feedback auto-demotion to `stale` after 2 consecutive failures
 */
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { Bm25Index } from "craft-common-base/bm25";
import { loadCraftConfig } from "craft-common-base/craft-config";
import { formatPipeLine } from "craft-common-base/compact-output";
import { checkConceptConsistency, checkWriteRedlines, isConceptKind, isStaticCodeFact, isTransientFlake, type ConceptConsistencyIssue, type ConceptKind, type ThreeSectionNoteInput } from "craft-common-ontology";
import { Sanitizer, enabledBuiltinRules } from "@craft/capability-datasec/rules";
import { assessDistillCandidate, type DistillActionTier, type DistillConfidence } from "./context-governance.ts";

export type ContextMember = "memory" | "knowledge" | "experience" | "notes";
export type ContextScopeTier = "global" | "team" | "local";
export type ContextEntryStatus = "active" | "stale" | "superseded";

export type NoteSubjectType = "device" | "directory" | "file";

export interface ContextRelation {
  readonly kind: "supersedes" | "contradicts" | "supports" | "derives_from";
  readonly targetId: string;
}

export interface ContextIndexEntry {
  readonly id: string;
  readonly member: ContextMember;
  readonly concept: ConceptKind;
  readonly scopeTier: ContextScopeTier;
  readonly scopeTag: string;
  readonly tags: readonly string[];
  readonly summary: string;
  readonly verified: boolean;
  readonly status: ContextEntryStatus;
  readonly hitCount: number;
  readonly failCount: number;
  readonly consecutiveFails: number;
  readonly impressionCount?: number;
  readonly alwaysTop?: boolean;
  readonly updatedAt: string;
  readonly file: string;
  readonly supersedes?: string;
  readonly supersededBy?: string;
  readonly subjectType?: NoteSubjectType;
  readonly targetPath?: string;
  readonly sourceHead?: string;
  readonly branchRef?: string;
  readonly worktreePath?: string;
  readonly scenarioKey?: string;
  readonly relations?: readonly ContextRelation[];
}

export interface ContextDraftRecord {
  readonly at: string;
  readonly command: string;
  readonly file: string;
  readonly errorType: string;
  readonly headline: string;
  readonly strikes: number;
}

export interface ContextStaleCandidate {
  readonly id: string;
  readonly scopeTier: ContextScopeTier;
  readonly reason: "target_missing" | "code_changed" | "branch_deleted" | "worktree_missing" | "aged_unused" | "readme_bloat" | "duplicate_summary" | "unused_impressions";
  readonly detail: string;
}

export interface ContextDistillCandidate {
  readonly source: "verify_draft" | "handoff_decision";
  readonly member: ContextMember;
  readonly concept: ConceptKind;
  readonly stage: "fact" | "knowledge";
  readonly confidence: DistillConfidence;
  readonly actionTier: DistillActionTier;
  readonly summary: string;
  readonly detail: string;
  readonly suggestedCommand: string;
}

export interface ContextDistillResult {
  readonly count: number;
  readonly candidates: readonly ContextDistillCandidate[];
}

export interface ContextMaintainResult {
  readonly ok: boolean;
  readonly applied: boolean;
  readonly activeCount: number;
  readonly staleCount: number;
  readonly staleCandidates: readonly ContextStaleCandidate[];
  readonly demotedIds: readonly string[];
  readonly consistencyIssues: readonly ConceptConsistencyIssue[];
  readonly pendingDrafts: readonly ContextDraftRecord[];
  readonly autoReconciledFeedback?: number;
}

export interface ContextSearchResult {
  readonly entry: ContextIndexEntry;
  readonly body: string;
  readonly score: number;
}

export interface ContextSearchResponse {
  readonly items: readonly ContextSearchResult[];
  readonly globalAccessible: boolean;
  readonly note: string | null;
}

export interface ContextUpsertInput {
  readonly member: ContextMember;
  readonly concept: ConceptKind;
  readonly scopeTier: ContextScopeTier;
  readonly scopeTag: string;
  readonly tags: readonly string[];
  readonly summary: string;
  readonly sections: ThreeSectionNoteInput;
  readonly verified: boolean;
  readonly action?: "create" | "update" | "supersede";
  readonly targetId?: string;
  readonly forceNew?: boolean;
  readonly nowIso?: string;
  readonly subjectType?: NoteSubjectType;
  readonly targetPath?: string;
  readonly branchRef?: string;
  readonly worktreePath?: string;
  readonly scenarioKey?: string;
  readonly alwaysTop?: boolean;
  readonly relations?: readonly ContextRelation[];
}

export interface ContextUpsertResponse {
  readonly ok: boolean;
  readonly status: "created" | "updated" | "superseded" | "duplicate_check_required" | "rejected";
  readonly entry?: ContextIndexEntry;
  readonly similar?: readonly ContextIndexEntry[];
  readonly violations?: readonly { code: string; message: string }[];
  readonly warnings?: readonly ConceptConsistencyIssue[];
  readonly consumedDrafts?: number;
  readonly message: string;
}

export interface SessionFeedbackResult {
  readonly ok: boolean;
  readonly skipped: boolean;
  readonly results: readonly { id: string; ok: boolean; demoted: boolean; message: string }[];
  readonly message: string;
}

const VALID_MEMBERS = new Set<ContextMember>(["memory", "knowledge", "experience", "notes"]);
const DATASEC_RULES = enabledBuiltinRules("phone,email,api_key,password,jwt,private_key");

function sanitizeNoteText(text: string): string {
  const sanitizer = new Sanitizer(DATASEC_RULES, (name) => `[REDACTED_${name.toUpperCase()}]`);
  return sanitizer.text(text);
}

function serializeIndexYaml(entries: readonly ContextIndexEntry[]): string {
  const header = "# craft-ctx compact index (one logical record per entry, generated deterministically)\nentries:\n";
  if (entries.length === 0) return `${header}  []\n`;
  const lines: string[] = [header.trimEnd()];
  for (const e of entries) {
    lines.push(`  - ${JSON.stringify(e)}`);
  }
  return `${lines.join("\n")}\n`;
}

function parseIndexYaml(raw: string): ContextIndexEntry[] {
  const entries: ContextIndexEntry[] = [];
  for (const line of raw.replace(/\r\n/gu, "\n").split("\n")) {
    const trimmed = line.trim();
    if (!trimmed.startsWith("- {")) continue;
    try {
      entries.push(JSON.parse(trimmed.slice(2)) as ContextIndexEntry);
    } catch {
      // ignore corrupted line
    }
  }
  return entries;
}

function freshnessFactor(updatedAt: string, nowMs: number): number {
  const ts = Date.parse(updatedAt);
  if (!Number.isFinite(ts)) return 0.7;
  const ageDays = Math.max(0, (nowMs - ts) / 86_400_000);
  return Math.max(0.35, Math.pow(0.5, ageDays / 90));
}

function readGitHeadShort(repoRoot: string): string | undefined {
  const res = spawnSync("git", ["rev-parse", "--short", "HEAD"], {
    cwd: repoRoot,
    encoding: "utf8",
    timeout: 3_000,
    windowsHide: true,
  });
  return res.status === 0 ? res.stdout.trim() : undefined;
}

function hasGitPathChanged(repoRoot: string, fromHead: string, targetPath: string): boolean {
  const res = spawnSync("git", ["diff", "--name-only", `${fromHead}..HEAD`, "--", targetPath], {
    cwd: repoRoot,
    encoding: "utf8",
    timeout: 3_000,
    windowsHide: true,
  });
  return res.status === 0 && res.stdout.trim().length > 0;
}

function isGitRepository(repoRoot: string): boolean {
  const res = spawnSync("git", ["rev-parse", "--is-inside-work-tree"], {
    cwd: repoRoot,
    encoding: "utf8",
    timeout: 3_000,
    windowsHide: true,
  });
  return res.status === 0 && res.stdout.trim() === "true";
}

function doesGitBranchExist(repoRoot: string, branchRef: string): boolean {
  for (const ref of [`refs/heads/${branchRef}`, `refs/remotes/origin/${branchRef}`]) {
    const res = spawnSync("git", ["show-ref", "--verify", "--quiet", ref], {
      cwd: repoRoot,
      encoding: "utf8",
      timeout: 3_000,
      windowsHide: true,
    });
    if (res.status === 0) return true;
  }
  return false;
}

function extractConclusionLine(body: string): string {
  const match = /^做法结论[：:]\s*(.+)$/mu.exec(body);
  return match ? match[1]!.trim() : "";
}

function feedbackFactor(entry: ContextIndexEntry): number {
  const positive = Math.min(0.4, entry.hitCount * 0.05);
  const penalty = Math.min(0.6, entry.failCount * 0.25);
  const impressionDecay = entry.hitCount === 0 && (entry.impressionCount ?? 0) >= 6 ? 0.25 : 0;
  return Math.max(0.2, 1 + positive - penalty - impressionDecay);
}

export class CraftContextStore {
  readonly repoRoot: string;
  readonly globalDir: string;
  readonly staleFailThreshold: number;
  readonly maxItems: number;

  constructor(repoRoot: string, options: { globalDir?: string; staleFailThreshold?: number; maxItems?: number } = {}) {
    this.repoRoot = path.resolve(repoRoot);
    const cfg = loadCraftConfig(this.repoRoot).context;
    const rawGlobal = options.globalDir ?? process.env.CRAFT_CTX_GLOBAL_DIR ?? cfg.globalDir ?? path.join(os.homedir(), ".craft-context");
    this.globalDir = path.resolve(rawGlobal.startsWith("~/") ? path.join(os.homedir(), rawGlobal.slice(2)) : rawGlobal);
    this.staleFailThreshold = Math.max(1, options.staleFailThreshold ?? cfg.staleFailThreshold ?? 2);
    this.maxItems = Math.max(1, Math.min(3, options.maxItems ?? cfg.maxItems ?? 3));
  }

  tierDir(tier: ContextScopeTier): string {
    if (tier === "global") return this.globalDir;
    return path.join(this.repoRoot, ".craft", "context", tier);
  }

  private readTierEntries(tier: ContextScopeTier): { entries: ContextIndexEntry[]; accessible: boolean } {
    const dir = this.tierDir(tier);
    try {
      const idxPath = path.join(dir, "index.yaml");
      if (!fs.existsSync(idxPath)) return { entries: [], accessible: true };
      return { entries: parseIndexYaml(fs.readFileSync(idxPath, "utf8")), accessible: true };
    } catch {
      return { entries: [], accessible: false };
    }
  }

  private writeTierEntries(tier: ContextScopeTier, entries: readonly ContextIndexEntry[]): void {
    const dir = this.tierDir(tier);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "index.yaml"), serializeIndexYaml(entries), "utf8");
  }

  private readBody(entry: ContextIndexEntry): string {
    const full = path.join(this.tierDir(entry.scopeTier), entry.file);
    if (!fs.existsSync(full)) return entry.summary;
    const raw = fs.readFileSync(full, "utf8");
    const parts = raw.split(/^---$/mu);
    return (parts.length >= 3 ? parts.slice(2).join("---") : raw).trim();
  }

  private writeNoteFile(entry: ContextIndexEntry, body: string): void {
    const dir = path.join(this.tierDir(entry.scopeTier), "notes");
    fs.mkdirSync(dir, { recursive: true });
    const frontmatter = [
      "---",
      `id: ${entry.id}`,
      `member: ${entry.member}`,
      `concept: ${entry.concept}`,
      `scope: ${entry.scopeTag}`,
      `status: ${entry.status}`,
      `verified: ${entry.verified}`,
      `updated_at: ${entry.updatedAt}`,
      "---",
      "",
      body,
      "",
    ].join("\n");
    fs.writeFileSync(path.join(this.tierDir(entry.scopeTier), entry.file), frontmatter, "utf8");
  }

  private loadAllActive(includeStale = false): { entries: ContextIndexEntry[]; globalAccessible: boolean } {
    const all: ContextIndexEntry[] = [];
    let globalAccessible = true;
    for (const tier of ["team", "local", "global"] as const) {
      const loaded = this.readTierEntries(tier);
      if (tier === "global" && !loaded.accessible) globalAccessible = false;
      for (const entry of loaded.entries) {
        if (entry.status === "superseded") continue;
        if (!includeStale && entry.status === "stale") continue;
        all.push(entry);
      }
    }
    return { entries: all, globalAccessible };
  }

  /**
   * Zero-LLM local weighted recall:
   *   always-top memory > error-fingerprint experience > exact scope / dir note > BM25 & tag overlap.
   * Strictly isolates foreign `project/*` / `repo/*` scopes unless `allProjects: true`.
   * Returns Top 2-3 notes and writes `.craft/tmp/ctx-session.json` receipt.
   */
  search(
    query: string,
    options: {
      scopeTags?: readonly string[];
      currentPath?: string;
      limit?: number;
      includeStale?: boolean;
      allProjects?: boolean;
      errorKey?: string;
      nowMs?: number;
    } = {},
  ): ContextSearchResponse {
    const limit = Math.max(1, Math.min(3, options.limit ?? this.maxItems));
    const nowMs = options.nowMs ?? Date.now();
    const currentPathNorm = (options.currentPath ? path.relative(this.repoRoot, path.resolve(this.repoRoot, options.currentPath)) : "")
      .replace(/\\/gu, "/")
      .replace(/^\.\//u, "");
    const activeScopeTags = new Set<string>([
      `repo/${path.basename(this.repoRoot).toLowerCase()}`,
      `device/${process.platform}`,
      ...(options.scopeTags ?? []).map((t) => t.toLowerCase()),
    ]);

    // Before starting a new search receipt, auto-reconcile any unconsumed prior recall
    // that already has a newer `verify-last.json` outcome so the feedback loop never silently stalls.
    this.reconcilePendingVerifySession(new Date(nowMs).toISOString());

    const { entries, globalAccessible } = this.loadAllActive(options.includeStale === true);
    if (entries.length === 0) {
      return {
        items: [],
        globalAccessible,
        note: globalAccessible ? null : "global ~/.craft-context unavailable in sandbox; searched repo context only",
      };
    }

    const bm25 = new Bm25Index();
    for (const entry of entries) {
      bm25.add(entry.id, `${entry.scopeTag} ${entry.tags.join(" ")} ${entry.summary} ${entry.member} ${entry.concept} ${entry.scenarioKey ?? ""} ${entry.targetPath ?? ""}`);
    }
    const effectiveQuery = query.trim() || (options.errorKey ?? "").trim();
    const bm25Map = effectiveQuery ? new Map(bm25.score(effectiveQuery).map((h) => [h.id, h.score])) : new Map<string, number>();
    const queryLower = query.toLowerCase();
    const errorKeyLower = (options.errorKey ?? "").trim().toLowerCase();

    const scored: ContextSearchResult[] = [];
    for (const entry of entries) {
      const scopeExact = activeScopeTags.has(entry.scopeTag.toLowerCase()) ? 1 : 0;
      const isForeignProjectScope = /^(?:project|repo)\//u.test(entry.scopeTag.toLowerCase()) && scopeExact === 0;
      if (isForeignProjectScope && options.allProjects !== true) continue;

      const textScore = bm25Map.get(entry.id) ?? 0;
      const tagHits = entry.tags.filter((t) => queryLower.includes(t.toLowerCase()) || activeScopeTags.has(t.toLowerCase())).length;
      const notePathMatch = entry.member === "notes" && entry.targetPath
        ? (
          entry.targetPath === "."
          || (currentPathNorm && (currentPathNorm === entry.targetPath || currentPathNorm.startsWith(`${entry.targetPath.replace(/\/+$/u, "")}/`)))
            ? 1
            : 0
        )
        : 0;
      const scenarioMatch = entry.member === "experience" && entry.scenarioKey && queryLower.includes(entry.scenarioKey.toLowerCase()) ? 1 : 0;
      const errorMatch = errorKeyLower && entry.member === "experience"
        && `${entry.scenarioKey ?? ""} ${entry.tags.join(" ")} ${entry.summary}`.toLowerCase().includes(errorKeyLower)
        ? 1
        : 0;
      const alwaysTopBoost = entry.alwaysTop === true && entry.member === "memory" ? 1 : 0;

      if (query.trim() && textScore === 0 && scopeExact === 0 && tagHits === 0 && notePathMatch === 0 && scenarioMatch === 0 && errorMatch === 0 && alwaysTopBoost === 0) continue;

      const scopePenalty = isForeignProjectScope ? 0.25 : 1;
      const base = (alwaysTopBoost * 15) + (errorMatch * 14) + (scopeExact * 12) + (notePathMatch * 10) + (scenarioMatch * 8) + (textScore * 3) + (tagHits * 2) + (entry.verified ? 2.5 : 0.5);
      const finalScore = Number((base * scopePenalty * freshnessFactor(entry.updatedAt, nowMs) * feedbackFactor(entry)).toFixed(4));
      scored.push({ entry, body: this.readBody(entry), score: finalScore });
    }

    scored.sort((a, b) => b.score - a.score || a.entry.id.localeCompare(b.entry.id));
    const selected = scored.slice(0, limit);

    // Record injected IDs in session receipt and bump impression counters for zero-hit decay.
    if (selected.length > 0) {
      const tmpDir = path.join(this.repoRoot, ".craft", "tmp");
      fs.mkdirSync(tmpDir, { recursive: true });
      fs.writeFileSync(
        path.join(tmpDir, "ctx-session.json"),
        `${JSON.stringify({ at: new Date(nowMs).toISOString(), query, injectedIds: selected.map((s) => s.entry.id), consumed: false }, null, 2)}\n`,
        "utf8",
      );
      const byTier = new Map<ContextScopeTier, Set<string>>();
      for (const item of selected) {
        const set = byTier.get(item.entry.scopeTier) ?? new Set<string>();
        set.add(item.entry.id);
        byTier.set(item.entry.scopeTier, set);
      }
      for (const [tier, idSet] of byTier.entries()) {
        const tierEntries = this.readTierEntries(tier).entries;
        for (let i = 0; i < tierEntries.length; i += 1) {
          const item = tierEntries[i]!;
          if (idSet.has(item.id)) {
            tierEntries[i] = { ...item, impressionCount: (item.impressionCount ?? 0) + 1 };
          }
        }
        this.writeTierEntries(tier, tierEntries);
      }
    }

    return {
      items: selected,
      globalAccessible,
      note: globalAccessible ? null : "global ~/.craft-context unavailable in sandbox; searched repo context only",
    };
  }

  /** Find Top 1-2 most similar active or stale notes in the same tier for mandatory Upsert dedup / stale revival. */
  findSimilar(tier: ContextScopeTier, scopeTag: string, tags: readonly string[], summary: string): ContextIndexEntry[] {
    const candidates = this.readTierEntries(tier).entries.filter((e) => e.status === "active" || e.status === "stale");
    if (candidates.length === 0) return [];
    const query = `${tags.join(" ")} ${summary}`.trim();
    if (!query) return [];
    const bm25 = new Bm25Index();
    for (const entry of candidates) {
      bm25.add(entry.id, `${entry.tags.join(" ")} ${entry.summary}`);
    }
    const byId = new Map(candidates.map((e) => [e.id, e]));
    const scopeLower = scopeTag.toLowerCase();
    const hits = bm25
      .score(query)
      .filter((h) => {
        const entry = byId.get(h.id)!;
        const sameScope = entry.scopeTag.toLowerCase() === scopeLower;
        return h.score > (sameScope ? 0.5 : 1.2);
      })
      .slice(0, 2);
    return hits.map((h) => byId.get(h.id)!);
  }

  private collectConsistencyWarnings(entry: ContextIndexEntry): readonly ConceptConsistencyIssue[] {
    if (entry.member !== "knowledge" && entry.concept !== "rule" && entry.concept !== "decision") return [];
    return this.checkConsistency().issues.filter((issue) => issue.recordIds.includes(entry.id));
  }

  /**
   * Enforce 4 write redlines + datasec redaction + mandatory Top 1-2 Upsert
   * (`UPDATE` / `SUPERSEDE`) before persisting.
   */
  upsert(input: ContextUpsertInput): ContextUpsertResponse {
    if (!VALID_MEMBERS.has(input.member)) {
      return { ok: false, status: "rejected", message: `invalid member: ${input.member}` };
    }
    if (!isConceptKind(input.concept)) {
      return { ok: false, status: "rejected", message: `invalid concept kind: ${input.concept}` };
    }

    const sanitizedSections: ThreeSectionNoteInput = {
      conclusion: sanitizeNoteText(input.sections.conclusion),
      boundary: sanitizeNoteText(input.sections.boundary),
      verification: sanitizeNoteText(input.sections.verification),
    };
    const redline = checkWriteRedlines({
      text: sanitizeNoteText(input.summary),
      verified: input.verified,
      sections: sanitizedSections,
      requireThreeSections: true,
    });
    if (!redline.allowed) {
      return {
        ok: false,
        status: "rejected",
        violations: redline.violations,
        message: `write rejected by redlines: ${redline.violations.map((v) => `${v.code}(${v.message})`).join("; ")}`,
      };
    }

    const nowIso = input.nowIso ?? new Date().toISOString();
    const tierEntries = this.readTierEntries(input.scopeTier).entries;
    const action = input.action ?? "create";
    const summaryClean = sanitizeNoteText(input.summary).trim().replace(/\s+/gu, " ").slice(0, 120);

    if (action === "create" && !input.forceNew) {
      const similar = this.findSimilar(input.scopeTier, input.scopeTag, input.tags, summaryClean);
      if (similar.length > 0) {
        return {
          ok: false,
          status: "duplicate_check_required",
          similar,
          message: `found ${similar.length} similar note(s); re-run with --action update --target <id> or --action supersede --target <id> (or --force-new)`,
        };
      }
    }

    if (action === "update") {
      const idx = tierEntries.findIndex((e) => e.id === input.targetId);
      if (idx === -1) return { ok: false, status: "rejected", message: `target note not found: ${input.targetId ?? "(none)"}` };
      const old = tierEntries[idx]!;
      const normTargetPath = input.targetPath !== undefined ? input.targetPath.replace(/\\/gu, "/").replace(/^\.\//u, "") : old.targetPath;
      const sourceHead = normTargetPath ? readGitHeadShort(this.repoRoot) : undefined;
      const updated: ContextIndexEntry = {
        ...old,
        member: input.member,
        concept: input.concept,
        scopeTag: input.scopeTag,
        tags: [...new Set(input.tags.map((t) => t.trim()).filter(Boolean))],
        summary: summaryClean,
        verified: input.verified,
        status: "active",
        consecutiveFails: 0,
        updatedAt: nowIso,
        ...(input.subjectType !== undefined ? { subjectType: input.subjectType } : {}),
        ...(input.targetPath !== undefined ? { targetPath: normTargetPath } : {}),
        ...(sourceHead ? { sourceHead } : {}),
        ...(input.branchRef !== undefined ? { branchRef: input.branchRef.trim() || undefined } : {}),
        ...(input.worktreePath !== undefined ? { worktreePath: input.worktreePath.trim() || undefined } : {}),
        ...(input.scenarioKey !== undefined ? { scenarioKey: input.scenarioKey } : {}),
        ...(input.relations !== undefined ? { relations: input.relations } : {}),
      };
      tierEntries[idx] = updated;
      this.writeNoteFile(updated, redline.formattedBody);
      this.writeTierEntries(input.scopeTier, tierEntries);
      const consumedDrafts = this.consumeMatchingDrafts(updated, redline.formattedBody);
      const warnings = this.collectConsistencyWarnings(updated);
      return {
        ok: true,
        status: "updated",
        entry: updated,
        ...(warnings.length > 0 ? { warnings } : {}),
        ...(consumedDrafts > 0 ? { consumedDrafts } : {}),
        message: `UPDATED | ${updated.id} | ${updated.summary}`,
      };
    }

    const id = `${input.member.slice(0, 3)}_${createHash("sha256").update(`${input.scopeTag}|${summaryClean}|${nowIso}`).digest("hex").slice(0, 10)}`;
    const file = `notes/${id}.md`;
    const normTargetPath = input.targetPath ? input.targetPath.replace(/\\/gu, "/").replace(/^\.\//u, "") : undefined;
    const sourceHead = normTargetPath ? readGitHeadShort(this.repoRoot) : undefined;
    const created: ContextIndexEntry = {
      id,
      member: input.member,
      concept: input.concept,
      scopeTier: input.scopeTier,
      scopeTag: input.scopeTag,
      tags: [...new Set(input.tags.map((t) => t.trim()).filter(Boolean))],
      summary: summaryClean,
      verified: input.verified,
      status: "active",
      hitCount: 0,
      failCount: 0,
      consecutiveFails: 0,
      updatedAt: nowIso,
      file,
      ...(action === "supersede" && input.targetId ? { supersedes: input.targetId, relations: [...(input.relations ?? []), { kind: "supersedes" as const, targetId: input.targetId }] } : (input.relations?.length ? { relations: input.relations } : {})),
      ...(input.subjectType ? { subjectType: input.subjectType } : {}),
      ...(normTargetPath ? { targetPath: normTargetPath } : {}),
      ...(sourceHead ? { sourceHead } : {}),
      ...(input.branchRef?.trim() ? { branchRef: input.branchRef.trim() } : {}),
      ...(input.worktreePath?.trim() ? { worktreePath: input.worktreePath.trim() } : {}),
      ...(input.scenarioKey ? { scenarioKey: input.scenarioKey } : {}),
      ...(input.alwaysTop ? { alwaysTop: true } : {}),
    };

    if (action === "supersede") {
      const idx = tierEntries.findIndex((e) => e.id === input.targetId);
      if (idx === -1) return { ok: false, status: "rejected", message: `target note not found for supersede: ${input.targetId ?? "(none)"}` };
      tierEntries[idx] = { ...tierEntries[idx]!, status: "superseded", supersededBy: id, updatedAt: nowIso };
    }

    tierEntries.push(created);
    this.writeNoteFile(created, redline.formattedBody);
    this.writeTierEntries(input.scopeTier, tierEntries);
    const consumedDrafts = this.consumeMatchingDrafts(created, redline.formattedBody);
    const warnings = this.collectConsistencyWarnings(created);
    return {
      ok: true,
      status: action === "supersede" ? "superseded" : "created",
      entry: created,
      ...(warnings.length > 0 ? { warnings } : {}),
      ...(consumedDrafts > 0 ? { consumedDrafts } : {}),
      message: `${action === "supersede" ? "SUPERSEDED" : "CREATED"} | ${created.id} | ${created.summary}`,
    };
  }

  /** Apply hit/fail feedback to notes recorded in `.craft/tmp/ctx-session.json` once per recall receipt. */
  feedbackFromSession(outcome: "hit" | "fail", nowIso = new Date().toISOString(), onlyIds?: readonly string[]): SessionFeedbackResult {
    const receiptPath = path.join(this.repoRoot, ".craft", "tmp", "ctx-session.json");
    if (!fs.existsSync(receiptPath)) {
      return { ok: true, skipped: true, results: [], message: "FEEDBACK | no active ctx-session.json receipt" };
    }
    let receipt: { at?: string; query?: string; injectedIds?: unknown; consumed?: boolean };
    try {
      receipt = JSON.parse(fs.readFileSync(receiptPath, "utf8")) as { at?: string; query?: string; injectedIds?: unknown; consumed?: boolean };
    } catch {
      return { ok: false, skipped: true, results: [], message: "FEEDBACK | malformed ctx-session.json receipt" };
    }
    if (receipt.consumed === true) {
      return { ok: true, skipped: true, results: [], message: "FEEDBACK | current session receipt already recorded" };
    }
    let ids = Array.isArray(receipt.injectedIds)
      ? [...new Set(receipt.injectedIds.filter((v): v is string => typeof v === "string" && v.trim().length > 0))]
      : [];
    if (onlyIds && onlyIds.length > 0) {
      const allow = new Set(onlyIds);
      ids = ids.filter((id) => allow.has(id));
    }
    if (ids.length === 0) {
      return { ok: true, skipped: true, results: [], message: "FEEDBACK | no injected note IDs in session receipt" };
    }
    const results = ids.map((id) => {
      const res = this.feedback(id, outcome, nowIso);
      return { id, ok: res.ok, demoted: res.demoted, message: res.message };
    });
    fs.writeFileSync(
      receiptPath,
      `${JSON.stringify({ ...receipt, consumed: true, feedbackOutcome: outcome, feedbackIds: ids, feedbackAt: nowIso }, null, 2)}\n`,
      "utf8",
    );
    const ok = results.every((r) => r.ok);
    const summary = results.map((r) => r.message).join("\n");
    return { ok, skipped: false, results, message: summary };
  }

  /** Remove consumed recovery drafts from `.craft/tmp/ctx-drafts.jsonl` once captured into a verified note. */
  private consumeMatchingDrafts(entry: ContextIndexEntry, body: string): number {
    const draftsPath = path.join(this.repoRoot, ".craft", "tmp", "ctx-drafts.jsonl");
    if (!fs.existsSync(draftsPath)) return 0;
    const rawLines = fs.readFileSync(draftsPath, "utf8").split(/\r?\n/u).filter((l) => l.trim());
    if (rawLines.length === 0) return 0;
    const entrySummaryLower = entry.summary.toLowerCase();
    const entryBodyLower = body.toLowerCase();
    const entryTargetLower = (entry.targetPath ?? "").toLowerCase();
    const entryScenarioLower = (entry.scenarioKey ?? "").toLowerCase();
    const entryTagsLower = new Set(entry.tags.map((t) => t.toLowerCase()));

    const kept: string[] = [];
    let removed = 0;
    for (const line of rawLines) {
      let matched = false;
      try {
        const draft = JSON.parse(line) as Partial<ContextDraftRecord>;
        const err = typeof draft.errorType === "string" ? draft.errorType.trim().toLowerCase() : "";
        const file = typeof draft.file === "string" ? draft.file.trim().toLowerCase() : "";
        const headline = typeof draft.headline === "string" ? draft.headline.trim().toLowerCase() : "";
        const errMatch = Boolean(err && err !== "unknown_error" && (entryScenarioLower === err || entryTagsLower.has(err)));
        const fileMatch = Boolean(file && file !== "unknown" && (
          entryTargetLower === file
          || entrySummaryLower.includes(file)
          || entryBodyLower.includes(file)
        ));
        const headPrefix = headline.slice(0, 40);
        const sumPrefix = entrySummaryLower.slice(0, 40);
        const headlineMatch = headline.length >= 8 && (
          (headPrefix.length >= 8 && entrySummaryLower.includes(headPrefix))
          || (sumPrefix.length >= 8 && headline.includes(sumPrefix))
        );
        matched = errMatch || fileMatch || headlineMatch;
      } catch {
        matched = false;
      }
      if (matched) removed += 1;
      else kept.push(line);
    }
    if (removed > 0) {
      if (kept.length === 0) fs.rmSync(draftsPath, { force: true });
      else fs.writeFileSync(draftsPath, `${kept.join("\n")}\n`, "utf8");
    }
    return removed;
  }

  /** Automatically reconcile an unconsumed `ctx-session.json` if a newer `verify-last.json` exists. */
  private reconcilePendingVerifySession(nowIso: string): number {
    const receiptPath = path.join(this.repoRoot, ".craft", "tmp", "ctx-session.json");
    const verifyPath = path.join(this.repoRoot, ".craft", "tmp", "verify-last.json");
    if (!fs.existsSync(receiptPath) || !fs.existsSync(verifyPath)) return 0;
    try {
      const receipt = JSON.parse(fs.readFileSync(receiptPath, "utf8")) as { at?: unknown; consumed?: unknown };
      const verify = JSON.parse(fs.readFileSync(verifyPath, "utf8")) as { at?: unknown; ok?: unknown };
      if (receipt.consumed === true || typeof verify.ok !== "boolean") return 0;
      const sessionMs = typeof receipt.at === "string" ? Date.parse(receipt.at) : Number.NaN;
      const verifyMs = typeof verify.at === "string" ? Date.parse(verify.at) : Number.NaN;
      if (!Number.isFinite(sessionMs) || !Number.isFinite(verifyMs) || verifyMs < sessionMs) return 0;
      const res = this.feedbackFromVerify(nowIso);
      return res.results.length;
    } catch {
      return 0;
    }
  }

  private entryMatchesVerifyFailure(
    entry: ContextIndexEntry,
    sig: { file?: unknown; errorType?: unknown; headline?: unknown },
  ): boolean {
    const err = typeof sig.errorType === "string" ? sig.errorType.trim().toLowerCase() : "";
    const file = typeof sig.file === "string" ? sig.file.trim().toLowerCase() : "";
    const base = file && file !== "unknown" ? path.basename(file) : "";
    if (err && err !== "unknown_error") {
      if (entry.scenarioKey?.toLowerCase() === err) return true;
      if (entry.tags.some((t) => t.toLowerCase() === err)) return true;
    }
    if (file && file !== "unknown") {
      const target = (entry.targetPath ?? "").toLowerCase();
      const summary = entry.summary.toLowerCase();
      const body = this.readBody(entry).toLowerCase();
      if (target === file || summary.includes(file) || body.includes(file)) return true;
      if (base.length >= 4 && (target.endsWith(base) || summary.includes(base) || body.includes(base))) return true;
    }
    return false;
  }

  /** Apply session feedback automatically from `.craft/tmp/verify-last.json` emitted by `craft-verify`. */
  feedbackFromVerify(nowIso = new Date().toISOString(), onlyIds?: readonly string[]): SessionFeedbackResult {
    const verifyPath = path.join(this.repoRoot, ".craft", "tmp", "verify-last.json");
    if (!fs.existsSync(verifyPath)) {
      return { ok: true, skipped: true, results: [], message: "FEEDBACK | no verify-last.json outcome found" };
    }
    let verifyData: { ok?: unknown; signature?: { file?: unknown; errorType?: unknown; headline?: unknown } };
    try {
      verifyData = JSON.parse(fs.readFileSync(verifyPath, "utf8")) as {
        ok?: unknown;
        signature?: { file?: unknown; errorType?: unknown; headline?: unknown };
      };
    } catch {
      return { ok: false, skipped: true, results: [], message: "FEEDBACK | malformed verify-last.json" };
    }
    if (typeof verifyData.ok !== "boolean") {
      return { ok: false, skipped: true, results: [], message: "FEEDBACK | verify-last.json missing boolean ok" };
    }
    if (verifyData.ok) {
      return this.feedbackFromSession("hit", nowIso, onlyIds);
    }
    // Precision failure attribution: when a failure signature is available and caller did not
    // pass explicit `--ids`, only demote recalled notes related to the failing file/errorType.
    if ((!onlyIds || onlyIds.length === 0) && verifyData.signature && (verifyData.signature.file || verifyData.signature.errorType)) {
      const receiptPath = path.join(this.repoRoot, ".craft", "tmp", "ctx-session.json");
      if (!fs.existsSync(receiptPath)) {
        return { ok: true, skipped: true, results: [], message: "FEEDBACK | no active ctx-session.json receipt" };
      }
      let receipt: { at?: string; query?: string; injectedIds?: unknown; consumed?: boolean };
      try {
        receipt = JSON.parse(fs.readFileSync(receiptPath, "utf8")) as { at?: string; query?: string; injectedIds?: unknown; consumed?: boolean };
      } catch {
        return { ok: false, skipped: true, results: [], message: "FEEDBACK | malformed ctx-session.json receipt" };
      }
      if (receipt.consumed === true) {
        return { ok: true, skipped: true, results: [], message: "FEEDBACK | current session receipt already recorded" };
      }
      const injectedIds = Array.isArray(receipt.injectedIds)
        ? [...new Set(receipt.injectedIds.filter((v): v is string => typeof v === "string" && v.trim().length > 0))]
        : [];
      const allById = new Map(this.loadAllActive(true).entries.map((e) => [e.id, e]));
      const attributedIds = injectedIds.filter((id) => {
        const entry = allById.get(id);
        return entry ? this.entryMatchesVerifyFailure(entry, verifyData.signature!) : false;
      });
      if (attributedIds.length === 0) {
        fs.writeFileSync(
          receiptPath,
          `${JSON.stringify({ ...receipt, consumed: true, feedbackOutcome: "unattributed_fail", feedbackIds: [], feedbackAt: nowIso }, null, 2)}\n`,
          "utf8",
        );
        return {
          ok: true,
          skipped: true,
          results: [],
          message: `FEEDBACK | skipped fail demotion (0/${injectedIds.length} recalled notes matched failure signature; pass --ids to force)`,
        };
      }
      return this.feedbackFromSession("fail", nowIso, attributedIds);
    }
    return this.feedbackFromSession("fail", nowIso, onlyIds);
  }

  /** Record hit/fail feedback; 2 consecutive failures automatically downgrade entry to `stale`. */
  feedback(id: string, outcome: "hit" | "fail", nowIso = new Date().toISOString()): { ok: boolean; entry?: ContextIndexEntry; demoted: boolean; message: string } {
    for (const tier of ["team", "local", "global"] as const) {
      const entries = this.readTierEntries(tier).entries;
      const idx = entries.findIndex((e) => e.id === id);
      if (idx === -1) continue;
      const current = entries[idx]!;
      const consecutiveFails = outcome === "fail" ? current.consecutiveFails + 1 : 0;
      const demoted = outcome === "fail" && consecutiveFails >= this.staleFailThreshold;
      const updated: ContextIndexEntry = {
        ...current,
        hitCount: outcome === "hit" ? current.hitCount + 1 : current.hitCount,
        failCount: outcome === "fail" ? current.failCount + 1 : current.failCount,
        consecutiveFails,
        status: demoted ? "stale" : current.status,
        updatedAt: nowIso,
      };
      entries[idx] = updated;
      this.writeTierEntries(tier, entries);
      return {
        ok: true,
        entry: updated,
        demoted,
        message: demoted
          ? `STALE | ${updated.id} auto-demoted after ${consecutiveFails} consecutive failures`
          : `FEEDBACK | ${updated.id} | hits=${updated.hitCount} fails=${updated.failCount}`,
      };
    }
    return { ok: false, demoted: false, message: `note not found: ${id}` };
  }

  /**
   * Read-only, idempotent migration bridge from legacy `~/.craft_data/` SQLite
   * stores (`memory_ledger`, `knowledge_claim`, `experience_procedure`,
   * `craft_note`, `craft_notes_location`) into `craft-ctx` `index.yaml` + Markdown.
   */
  migrateFromLegacy(legacyDataDir: string, targetTier: ContextScopeTier = "global"): { imported: number; skipped: number; sources: readonly string[] } {
    const rootDir = path.resolve(legacyDataDir);
    const dbCandidates = [
      path.join(rootDir, "db", "craft.db"),
      path.join(rootDir, "memory", "memory.db"),
      path.join(rootDir, "knowledge", "knowledge.db"),
      path.join(rootDir, "experience", "experience.db"),
    ].filter((p) => fs.existsSync(p));

    const kindMap: Record<string, { member: ContextMember; concept: ConceptKind }> = {
      memory_ledger: { member: "memory", concept: "preference" },
      knowledge_claim: { member: "knowledge", concept: "rule" },
      experience_procedure: { member: "experience", concept: "procedure" },
      craft_note: { member: "notes", concept: "fact" },
      craft_notes_location: { member: "notes", concept: "fact" },
    };

    const existing = this.readTierEntries(targetTier).entries;
    const seenIds = new Set(existing.map((e) => e.id));
    let imported = 0;
    let skipped = 0;
    const nowIso = new Date().toISOString();

    for (const dbFile of dbCandidates) {
      let db: DatabaseSync | null = null;
      try {
        db = new DatabaseSync(dbFile, { readOnly: true });
        const tables = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'records'").all();
        if (tables.length === 0) continue;
        const cols = (db.prepare("PRAGMA table_info(records)").all() as Array<{ name: string }>).map((c) => c.name);
        const payloadCol = cols.includes("payload_json") ? "payload_json" : cols.includes("payload") ? "payload" : null;
        if (!payloadCol) continue;
        const rows = db.prepare(`SELECT kind, id, ${payloadCol} AS payload FROM records ORDER BY version DESC`).all() as Array<{ kind: string; id: string; payload: string }>;
        const latestSeen = new Set<string>();
        for (const row of rows) {
          const mapped = kindMap[row.kind];
          if (!mapped) continue;
          const dedupKey = `${row.kind}:${row.id}`;
          if (latestSeen.has(dedupKey)) continue;
          latestSeen.add(dedupKey);

          let payload: Record<string, unknown>;
          try { payload = JSON.parse(row.payload) as Record<string, unknown>; } catch { skipped += 1; continue; }
          const status = String(payload.status ?? "active");
          if (["revoked", "expired", "superseded", "rejected", "archived"].includes(status)) { skipped += 1; continue; }

          let rawText = String(payload.statement ?? payload.content ?? payload.note ?? payload.summary ?? payload.title ?? "").trim();
          if (!rawText && payload.content_ref && typeof payload.content_ref === "object") {
            const refPath = (payload.content_ref as Record<string, unknown>).path;
            if (typeof refPath === "string" && fs.existsSync(refPath)) {
              rawText = fs.readFileSync(refPath, "utf8").replace(/^---[\s\S]*?---/u, "").trim();
            }
          }
          if (!rawText) { skipped += 1; continue; }
          if (/^#\s+/u.test(rawText) && rawText.length > 160) { skipped += 1; continue; }
          const sanitized = sanitizeNoteText(rawText).replace(/\s+/gu, " ").slice(0, 260);
          if (isStaticCodeFact(sanitized) || isTransientFlake(sanitized)) { skipped += 1; continue; }
          const migratedId = `mig_${createHash("sha256").update(dedupKey).digest("hex").slice(0, 10)}`;
          if (seenIds.has(migratedId)) { skipped += 1; continue; }

          const conceptRaw = typeof payload.concept_kind === "string" && isConceptKind(payload.concept_kind) ? payload.concept_kind : mapped.concept;
          const scopeObj = payload.scope && typeof payload.scope === "object" ? payload.scope as Record<string, unknown> : {};
          const scopeTag = typeof scopeObj.id === "string" && scopeObj.id ? `${String(scopeObj.kind ?? "project")}/${scopeObj.id}` : `legacy/${mapped.member}`;
          const entry: ContextIndexEntry = {
            id: migratedId,
            member: mapped.member,
            concept: conceptRaw,
            scopeTier: targetTier,
            scopeTag,
            tags: [mapped.member, "migrated"],
            summary: sanitized.slice(0, 120),
            verified: status === "confirmed" || status === "reviewed" || status === "active",
            status: "active",
            hitCount: 0,
            failCount: 0,
            consecutiveFails: 0,
            updatedAt: typeof payload.updated_at === "string" ? payload.updated_at : nowIso,
            file: `notes/${migratedId}.md`,
          };
          const body = `做法结论：${sanitized}\n触发边界：自历史 ${row.kind} (${row.id}) 迁移\n验证方式：历史已确认记录`;
          this.writeNoteFile(entry, body.slice(0, 300));
          existing.push(entry);
          seenIds.add(migratedId);
          imported += 1;
        }
      } catch {
        skipped += 1;
      } finally {
        db?.close();
      }
    }

    if (imported > 0) this.writeTierEntries(targetTier, existing);
    return { imported, skipped, sources: dbCandidates };
  }

  /** Read pending troubleshooting experience drafts captured by `craft-verify` after FAIL -> PASS recovery. */
  readPendingDrafts(): ContextDraftRecord[] {
    const draftsPath = path.join(this.repoRoot, ".craft", "tmp", "ctx-drafts.jsonl");
    if (!fs.existsSync(draftsPath)) return [];
    const drafts: ContextDraftRecord[] = [];
    for (const line of fs.readFileSync(draftsPath, "utf8").split(/\r?\n/u)) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      try {
        const parsed = JSON.parse(trimmed) as Partial<ContextDraftRecord>;
        if (typeof parsed.headline === "string" && parsed.headline.trim()) {
          drafts.push({
            at: typeof parsed.at === "string" ? parsed.at : "",
            command: typeof parsed.command === "string" ? parsed.command : "",
            file: typeof parsed.file === "string" ? parsed.file : "unknown",
            errorType: typeof parsed.errorType === "string" ? parsed.errorType : "unknown_error",
            headline: parsed.headline,
            strikes: typeof parsed.strikes === "number" ? parsed.strikes : 1,
          });
        }
      } catch {
        // ignore malformed draft line
      }
    }
    return drafts;
  }

  /**
   * Zero-LLM maintenance pass (code-anchored staleness, unused-age decay,
   * ontology conflict audit, and pending verify-recovery draft summary).
   */
  maintain(options: { staleDays?: number; apply?: boolean; nowMs?: number } = {}): ContextMaintainResult {
    const staleDays = Math.max(1, options.staleDays ?? 180);
    const apply = options.apply === true;
    const nowMs = options.nowMs ?? Date.now();
    const nowIso = new Date(nowMs).toISOString();
    const autoReconciledFeedback = this.reconcilePendingVerifySession(nowIso);
    const consistency = this.checkConsistency();
    const gitRepo = isGitRepository(this.repoRoot);
    const currentRepoScope = `repo/${path.basename(this.repoRoot).toLowerCase()}`;
    const staleCandidates: ContextStaleCandidate[] = [];
    const demotedIds: string[] = [];

    for (const tier of ["team", "local", "global"] as const) {
      const entries = this.readTierEntries(tier).entries;
      const seenSummaryKeys = new Set<string>();
      let mutated = false;
      for (let i = 0; i < entries.length; i += 1) {
        const entry = entries[i]!;
        if (entry.status !== "active") continue;
        let candidate: ContextStaleCandidate | null = null;

        if (entry.tags.includes("migrated") && /^#\s+/u.test(entry.summary)) {
          candidate = { id: entry.id, scopeTier: tier, reason: "readme_bloat", detail: "migrated Markdown README heading excerpt" };
        }
        const summaryKey = `${entry.scopeTag.toLowerCase()}::${entry.summary.trim().toLowerCase()}`;
        if (!candidate && seenSummaryKeys.has(summaryKey)) {
          candidate = { id: entry.id, scopeTier: tier, reason: "duplicate_summary", detail: `duplicate summary in ${entry.scopeTag}` };
        }
        seenSummaryKeys.add(summaryKey);

        if (!candidate && tier !== "global" && entry.targetPath) {
          const absTarget = path.resolve(this.repoRoot, entry.targetPath);
          const relCheck = path.relative(this.repoRoot, absTarget);
          const insideRepo = relCheck !== "" && !relCheck.startsWith("..") && !path.isAbsolute(relCheck);
          if (insideRepo) {
            if (!fs.existsSync(absTarget)) {
              candidate = { id: entry.id, scopeTier: tier, reason: "target_missing", detail: `target path removed: ${entry.targetPath}` };
            } else if (entry.sourceHead && hasGitPathChanged(this.repoRoot, entry.sourceHead, entry.targetPath)) {
              candidate = { id: entry.id, scopeTier: tier, reason: "code_changed", detail: `${entry.targetPath} changed since ${entry.sourceHead}` };
            }
          }
        }

        const belongsToCurrentRepo = tier !== "global" || entry.scopeTag.toLowerCase() === currentRepoScope;
        if (!candidate && belongsToCurrentRepo && gitRepo && entry.branchRef) {
          if (!doesGitBranchExist(this.repoRoot, entry.branchRef)) {
            candidate = { id: entry.id, scopeTier: tier, reason: "branch_deleted", detail: `git branch deleted: ${entry.branchRef}` };
          }
        }
        if (!candidate && belongsToCurrentRepo && entry.worktreePath) {
          const absWt = path.isAbsolute(entry.worktreePath) ? entry.worktreePath : path.resolve(this.repoRoot, entry.worktreePath);
          if (!fs.existsSync(absWt)) {
            candidate = { id: entry.id, scopeTier: tier, reason: "worktree_missing", detail: `worktree removed: ${entry.worktreePath}` };
          }
        }

        if (!candidate && entry.hitCount === 0 && (entry.impressionCount ?? 0) >= 10) {
          candidate = { id: entry.id, scopeTier: tier, reason: "unused_impressions", detail: `injected ${entry.impressionCount} times with 0 hits` };
        }

        if (!candidate && entry.hitCount === 0) {
          const ts = Date.parse(entry.updatedAt);
          if (Number.isFinite(ts) && (nowMs - ts) / 86_400_000 >= staleDays) {
            candidate = { id: entry.id, scopeTier: tier, reason: "aged_unused", detail: `unused for >= ${staleDays} days` };
          }
        }

        if (candidate) {
          staleCandidates.push(candidate);
          if (apply) {
            entries[i] = { ...entry, status: "stale", updatedAt: nowIso };
            demotedIds.push(entry.id);
            mutated = true;
          }
        }
      }
      if (mutated) this.writeTierEntries(tier, entries);
    }

    const pendingDrafts = this.readPendingDrafts();
    return {
      ok: consistency.issues.length === 0 && staleCandidates.length === 0,
      applied: apply,
      activeCount: consistency.activeCount - demotedIds.length,
      staleCount: consistency.staleCount + demotedIds.length,
      staleCandidates,
      demotedIds,
      consistencyIssues: consistency.issues,
      pendingDrafts,
      ...(autoReconciledFeedback > 0 ? { autoReconciledFeedback } : {}),
    };
  }

  /** Distill candidate lessons from pending verify-recovery drafts & active handoff decisions (read-only; never auto-writes). */
  distill(): ContextDistillResult {
    const repoScope = `repo/${path.basename(this.repoRoot).toLowerCase()}`;
    const seen = new Set<string>();
    const candidates: ContextDistillCandidate[] = [];

    for (const draft of this.readPendingDrafts()) {
      const key = `draft:${draft.errorType}:${draft.headline}`.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      const safeSummary = draft.headline.replace(/"/gu, "'").slice(0, 100);
      const assess = assessDistillCandidate({ source: "verify_draft", detail: draft.file, hasCommandEvidence: Boolean(draft.command) });
      candidates.push({
        source: "verify_draft",
        member: "experience",
        concept: "procedure",
        stage: assess.stage,
        confidence: assess.confidence,
        actionTier: assess.actionTier,
        summary: safeSummary,
        detail: `${draft.file} [${draft.errorType}] (cmd: ${draft.command})`,
        suggestedCommand: `craft-ctx upsert --member experience --kind procedure --scope local --scope-tag ${repoScope} --tags ${draft.errorType} --scenario ${draft.errorType} --summary "${safeSummary}" --conclusion "<root-cause & fix>" --boundary "${draft.file}" --verify "${draft.command || "craft-verify PASS"}" --verified`,
      });
    }

    const handoffPath = path.join(this.repoRoot, ".scratch", "super-code-handoff", "handoff.md");
    if (fs.existsSync(handoffPath)) {
      const raw = fs.readFileSync(handoffPath, "utf8");
      const m = /^##\s+(?:Decisions|Decided)\s*\r?\n([\s\S]*)/mu.exec(raw);
      if (m) {
        const section = m[1]!.split(/\r?\n##\s+/u)[0]!;
        for (const line of section.split(/\r?\n/u)) {
          const item = line.replace(/^\s*[-*]\s+/u, "").trim();
          if (item.length < 8 || /^[(（].*[)）]$/u.test(item)) continue;
          const key = `dec:${item}`.toLowerCase();
          if (seen.has(key)) continue;
          seen.add(key);
          const safeSummary = item.replace(/"/gu, "'").slice(0, 100);
          const assess = assessDistillCandidate({ source: "handoff_decision", detail: item });
          candidates.push({
            source: "handoff_decision",
            member: "knowledge",
            concept: "decision",
            stage: assess.stage,
            confidence: assess.confidence,
            actionTier: assess.actionTier,
            summary: safeSummary,
            detail: "from active handoff ## Decisions",
            suggestedCommand: `craft-ctx upsert --member knowledge --kind decision --scope team --scope-tag ${repoScope} --tags decision --summary "${safeSummary}" --conclusion "${safeSummary}" --boundary "${repoScope}" --verify "handoff confirmed" --verified`,
          });
        }
      }
    }

    return { count: candidates.length, candidates };
  }

  /** Run read-only Knowledge/Ontology consistency diagnostics across active entries (summary + conclusion body). */
  checkConsistency(): { ok: boolean; activeCount: number; staleCount: number; issues: readonly ConceptConsistencyIssue[] } {
    const active = this.loadAllActive(false).entries;
    const allInclStale = this.loadAllActive(true).entries;
    const staleCount = allInclStale.length - active.length;
    const records: Array<{ id: string; concept_kind: ConceptKind; statement: string; subject: string }> = [];
    for (const entry of active) {
      const subject = entry.tags[0] ?? entry.scopeTag;
      records.push({ id: entry.id, concept_kind: entry.concept, statement: entry.summary, subject });
      const conclusion = extractConclusionLine(this.readBody(entry));
      if (conclusion && conclusion.toLowerCase() !== entry.summary.trim().toLowerCase()) {
        records.push({ id: entry.id, concept_kind: entry.concept, statement: conclusion, subject });
      }
    }
    const rawIssues = checkConceptConsistency(records);
    // Filter out self-only pairings while preserving genuine cross-record conflicts.
    const issues = rawIssues
      .map((issue) => ({ ...issue, recordIds: [...new Set(issue.recordIds)] }))
      .filter((issue) => issue.recordIds.length > 1);
    return { ok: issues.length === 0, activeCount: active.length, staleCount, issues };
  }
}

export function formatSearchResults(res: ContextSearchResponse): string {
  const lines: string[] = [];
  if (res.note) lines.push(`NOTE | ${res.note}`);
  if (res.items.length === 0) {
    lines.push("(no relevant context notes recalled for this query/scope; verify current code directly)");
    return lines.join("\n");
  }
  for (const item of res.items) {
    const e = item.entry;
    lines.push(formatPipeLine(`${e.id} [${e.scopeTier}:${e.scopeTag}]`, `${e.member}/${e.concept}`, `${e.summary} (score=${item.score}, verified=${e.verified})`));
    lines.push(item.body);
  }
  return lines.join("\n");
}
