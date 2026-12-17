#!/usr/bin/env node
/**
 * craft-ctx — Unified zero-LLM context CLI over Memory, Knowledge, Experience,
 * and Notes.
 *
 * Commands:
 *   craft-ctx search [query] [--root DIR] [--path REL] [--scope-tag TAG] [--limit 3] [--json]
 *   craft-ctx upsert --member <memory|knowledge|experience|notes> --kind <concept>
 *                    --scope <global|team|local> --scope-tag <tag> --tags <a,b>
 *                    --summary <text> --conclusion <text> --boundary <text> --verify <text>
 *                    [--scenario KEY] [--verified] [--action create|update|supersede] [--target ID] [--force-new]
 *   craft-ctx note --subject <device|directory|file> --path <P> --scope <global|team|local>
 *                  --summary <text> --conclusion <text> --boundary <text> --verify <text> [--verified]
 *   craft-ctx feedback (--id <ID> | --from-session) --outcome <hit|fail> [--root DIR]
 *   craft-ctx check [--root DIR] [--json]
 *   craft-ctx migrate --from <LEGACY_CRAFT_DATA_DIR> [--scope global|team|local]
 */
import path from "node:path";
import { fileURLToPath } from "node:url";
import { recordTrace } from "craft-common-base/trace";
import { CraftContextStore, formatSearchResults, type ContextMember, type ContextScopeTier, type NoteSubjectType } from "./context-cli-store.ts";
import type { ConceptKind } from "craft-common-ontology";

export function runCraftCtx(argv: readonly string[], defaultRoot = process.cwd()): { exitCode: number; output: string } {
  const cmd = argv[0];
  if (!cmd || cmd === "--help" || cmd === "-h") {
    return {
      exitCode: 0,
      output: "Usage: craft-ctx <search|upsert|note|feedback|check|migrate> [options]",
    };
  }

  let root = defaultRoot;
  let globalDir: string | undefined;
  let json = false;
  let limit: number | undefined;
  const scopeTags: string[] = [];
  let member: ContextMember = "experience";
  let kind: ConceptKind = "procedure";
  let scopeTier: ContextScopeTier = "local";
  let scopeTag = `repo/${path.basename(path.resolve(defaultRoot)).toLowerCase()}`;
  let tags: string[] = [];
  let summary = "";
  let conclusion = "";
  let boundary = "";
  let verify = "";
  let verified = false;
  let action: "create" | "update" | "supersede" = "create";
  let targetId: string | undefined;
  let forceNew = false;
  let id = "";
  let fromSession = false;
  let outcome: "hit" | "fail" = "hit";
  let fromDir = "";
  let targetPath: string | undefined;
  let subjectType: NoteSubjectType | undefined;
  let scenarioKey: string | undefined;
  const positional: string[] = [];

  for (let i = 1; i < argv.length; i += 1) {
    const arg = argv[i]!;
    if (arg === "--root") root = argv[++i] ?? "";
    else if (arg === "--global-dir") globalDir = argv[++i] ?? "";
    else if (arg === "--from") fromDir = argv[++i] ?? "";
    else if (arg === "--path") targetPath = argv[++i] ?? "";
    else if (arg === "--subject") subjectType = (argv[++i] ?? "directory") as NoteSubjectType;
    else if (arg === "--scenario") scenarioKey = argv[++i] ?? "";
    else if (arg === "--json") json = true;
    else if (arg === "--limit") limit = Number(argv[++i]);
    else if (arg === "--scope-tag") { scopeTag = argv[++i] ?? ""; scopeTags.push(scopeTag); }
    else if (arg === "--scope") scopeTier = (argv[++i] ?? "local") as ContextScopeTier;
    else if (arg === "--member") member = (argv[++i] ?? "experience") as ContextMember;
    else if (arg === "--kind") kind = (argv[++i] ?? "procedure") as ConceptKind;
    else if (arg === "--tags") tags = (argv[++i] ?? "").split(",").map((t) => t.trim()).filter(Boolean);
    else if (arg === "--summary") summary = argv[++i] ?? "";
    else if (arg === "--conclusion") conclusion = argv[++i] ?? "";
    else if (arg === "--boundary") boundary = argv[++i] ?? "";
    else if (arg === "--verify") verify = argv[++i] ?? "";
    else if (arg === "--verified") verified = true;
    else if (arg === "--action") action = (argv[++i] ?? "create") as "create" | "update" | "supersede";
    else if (arg === "--target") targetId = argv[++i] ?? "";
    else if (arg === "--force-new") forceNew = true;
    else if (arg === "--id") id = argv[++i] ?? "";
    else if (arg === "--from-session") fromSession = true;
    else if (arg === "--outcome") outcome = (argv[++i] ?? "hit") as "hit" | "fail";
    else if (arg.startsWith("-")) return { exitCode: 2, output: `craft-ctx: unknown option ${arg}` };
    else positional.push(arg);
  }

  const started = performance.now();
  const store = new CraftContextStore(root, { globalDir });

  if (cmd === "search") {
    const query = positional.join(" ");
    const res = store.search(query, { scopeTags, currentPath: targetPath, limit });
    const output = json ? JSON.stringify(res, null, 2) : formatSearchResults(res);
    recordTrace({
      plugin: "craft-context",
      cmd: "search",
      outcome: "ok",
      durationMs: performance.now() - started,
      repoRoot: root,
      metrics: {
        hit_count: res.items.length,
        top_score: res.items[0]?.score ?? 0,
        injected_ids: res.items.map((i) => i.entry.id),
        output_chars: output.length,
        global_accessible: res.globalAccessible,
      },
    });
    return { exitCode: 0, output };
  }

  if (cmd === "upsert" || cmd === "note") {
    const isNote = cmd === "note";
    const resolvedSubject = isNote ? (subjectType ?? "directory") : subjectType;
    const resolvedScopeTag = isNote && resolvedSubject === "device" ? `device/${process.platform}` : scopeTag;
    const res = store.upsert({
      member: isNote ? "notes" : member,
      concept: isNote ? "rule" : kind,
      scopeTier,
      scopeTag: resolvedScopeTag,
      tags: isNote ? [...new Set([...tags, resolvedSubject ?? "note"])] : tags,
      summary,
      sections: { conclusion, boundary, verification: verify },
      verified,
      action,
      targetId,
      forceNew,
      subjectType: resolvedSubject,
      targetPath,
      scenarioKey,
    });
    recordTrace({
      plugin: "craft-context",
      cmd,
      outcome: res.ok ? "ok" : (res.status === "duplicate_check_required" ? "duplicate" : "denied"),
      durationMs: performance.now() - started,
      repoRoot: root,
      metrics: {
        member: isNote ? "notes" : member,
        action,
        status: res.status,
        redline_codes: (res.violations ?? []).map((v) => v.code),
        conflict_count: res.warnings?.length ?? 0,
      },
    });
    if (json) return { exitCode: res.ok ? 0 : 1, output: JSON.stringify(res, null, 2) };
    const lines = [res.message];
    if (res.similar?.length) {
      for (const s of res.similar) lines.push(`  SIMILAR | ${s.id} [${s.status}] | ${s.scopeTag} | ${s.summary}`);
    }
    if (res.warnings?.length) {
      for (const w of res.warnings) lines.push(`  CONFLICT | ${w.kind} | ${w.detail} (${w.recordIds.join(",")})`);
    }
    return { exitCode: res.ok ? 0 : 1, output: lines.join("\n") };
  }

  if (cmd === "feedback") {
    if (outcome !== "hit" && outcome !== "fail") {
      return { exitCode: 2, output: "craft-ctx feedback requires --outcome <hit|fail>" };
    }
    if (fromSession) {
      const res = store.feedbackFromSession(outcome);
      const demotedCount = res.results.filter((r) => r.demoted).length;
      recordTrace({
        plugin: "craft-context",
        cmd: "feedback",
        outcome: res.skipped ? "skipped" : (demotedCount > 0 ? "stale" : "ok"),
        durationMs: performance.now() - started,
        repoRoot: root,
        metrics: { from_session: true, feedback_outcome: outcome, count: res.results.length, demoted_stale: demotedCount },
      });
      return { exitCode: res.ok ? 0 : 1, output: json ? JSON.stringify(res, null, 2) : res.message };
    }
    if (!id) {
      return { exitCode: 2, output: "craft-ctx feedback requires --id <ID> or --from-session with --outcome <hit|fail>" };
    }
    const res = store.feedback(id, outcome);
    recordTrace({
      plugin: "craft-context",
      cmd: "feedback",
      outcome: !res.ok ? "fail" : (res.demoted ? "stale" : "ok"),
      durationMs: performance.now() - started,
      repoRoot: root,
      metrics: { from_session: false, feedback_outcome: outcome, demoted_stale: res.demoted ? 1 : 0 },
    });
    return { exitCode: res.ok ? 0 : 1, output: json ? JSON.stringify(res, null, 2) : res.message };
  }

  if (cmd === "check") {
    const res = store.checkConsistency();
    recordTrace({
      plugin: "craft-context",
      cmd: "check",
      outcome: res.ok ? "ok" : "fail",
      durationMs: performance.now() - started,
      repoRoot: root,
      metrics: { active_count: res.activeCount, stale_count: res.staleCount, issues_count: res.issues.length },
    });
    if (json) return { exitCode: res.ok ? 0 : 1, output: JSON.stringify(res, null, 2) };
    const lines = [`CHECK | active=${res.activeCount} stale=${res.staleCount} issues=${res.issues.length} — ${res.ok ? "OK" : "CONFLICTS"}`];
    for (const issue of res.issues) lines.push(`  CONFLICT | ${issue.kind} | ${issue.detail} (${issue.recordIds.join(",")})`);
    return { exitCode: res.ok ? 0 : 1, output: lines.join("\n") };
  }

  if (cmd === "migrate") {
    if (!fromDir) return { exitCode: 2, output: "craft-ctx migrate requires --from <legacy_craft_data_dir>" };
    const res = store.migrateFromLegacy(fromDir, scopeTier);
    recordTrace({
      plugin: "craft-context",
      cmd: "migrate",
      outcome: "ok",
      durationMs: performance.now() - started,
      repoRoot: root,
      metrics: { imported: res.imported, skipped: res.skipped, sources: res.sources.length },
    });
    return {
      exitCode: 0,
      output: json ? JSON.stringify(res, null, 2) : `MIGRATED | imported=${res.imported} skipped=${res.skipped} sources=${res.sources.length}`,
    };
  }

  return { exitCode: 2, output: `craft-ctx: unsupported command ${cmd}` };
}

const invokedDirectly = Boolean(process.argv[1]) && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (invokedDirectly) {
  const result = runCraftCtx(process.argv.slice(2));
  process.stdout.write(`${result.output}\n`);
  process.exitCode = result.exitCode;
}
