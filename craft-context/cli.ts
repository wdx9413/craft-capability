#!/usr/bin/env node
/**
 * craft-ctx — Unified zero-LLM context CLI over Memory, Knowledge, Experience,
 * and Notes with full self-evolution lifecycle.
 *
 * Commands:
 *   craft-ctx search [query] [--root DIR] [--path REL] [--error SIG] [--task ID] [--scope-tag TAG] [--limit 3] [--semantic] [--all-projects] [--include-drafts] [--include-stale] [--no-synonyms] [--json]
 *   craft-ctx show <ID> [--root DIR] [--json]
 *   craft-ctx upsert --member <memory|knowledge|experience|notes> --kind <concept>
 *                    --scope <global|team|local> --scope-tag <tag> --tags <a,b>
 *                    --summary <text> --conclusion <text> --boundary <text> --verify <text>
 *                    [--draft] [--trust-state <state>] [--expected-revision N] [--source <summary>]
 *                    [--evidence-id ID] [--task ID] [--counter-example <text>]
 *                    [--scenario KEY] [--verified] [--action create|update|supersede] [--target ID] [--force-new]
 *   craft-ctx note --subject <device|directory|file> --path <P> --scope <global|team|local>
 *                  --summary <text> [--conclusion <text> --boundary <text> --verify <text>] [--draft] [--verified]
 *   craft-ctx use --id <ID> --task <taskId> --action <actionId> [--revision N] [--recall-id ID] [--root DIR] [--json]
 *   craft-ctx feedback (--use-id <ID> | --id <ID> | --from-session [--id <ID> | --ids <a,b>] | --from-verify [--id <ID> | --ids <a,b>])
 *                      [--outcome <hit|fail|misleading|unknown>] [--evidence-id ID] [--task ID] [--counter-example <text>]
 *                      [--narrow-boundary <text>] [--root DIR] [--json]
 *   craft-ctx distill [--reject <candidateId>] [--promote <candidateId>] [--root DIR] [--json]
 *   craft-ctx promote (--candidate <candidateId> | --id <entryId>) [--scope local|team|global] [--confirm-share]
 *                     [--expected-revision N] [--conclusion <text>] [--boundary <text>] [--verify <text>] [--root DIR] [--json]
 *   craft-ctx history <ID> [--root DIR] [--json]
 *   craft-ctx revoke --id <ID> [--event <eventId>] [--root DIR] [--json]
 *   craft-ctx forget --id <ID> [--apply] [--root DIR] [--json]
 *   craft-ctx check [--root DIR] [--json]
 *   craft-ctx maintain [--root DIR] [--stale-days 180] [--apply] [--json]
 *   craft-ctx migrate --from <LEGACY_CRAFT_DATA_DIR> [--dry-run] [--scope global|team|local]
 */
import path from "node:path";
import { existsSync, realpathSync } from 'node:fs';
import { fileURLToPath } from "node:url";
import { createHash } from "node:crypto";
import { recordTrace } from "craft-common-base/trace";
import {
  CraftContextStore,
  formatSearchResults, storeRecallBlock,
  type ContextFeedbackOutcome,
  type ContextMember,
  type ContextRelation,
  type ContextScopeTier,
  type ContextTrustState,
  collectionPaused, type NoteSubjectType,
} from "./context-cli-store.ts";
import { auditRepoInstructions, formatDocsAuditReport, validateScoutPayload } from "./context-governance.ts";
import { formatHostRecallDocument, listUnattributed, searchHostKnowledge, searchSessionArchives, syncHostMemories, type HostSource } from "./host-memory-sync.ts";
import { wrapUntrustedBlock } from '../shared/untrusted.mjs';
import { fitUntrustedBlocks } from './recall.ts';
import { readEnvProfile, resetEnvProfile } from "../shared/project-anchor.mjs";
import type { ConceptKind } from "craft-common-ontology";

import { checkRecall } from './recall-check.ts';
import { projectSearchPath, selectContextProject } from './project-selection.ts';
import { collect } from './collect.ts';
import { runDocuments } from './document-sources.ts';

const VALID_OUTCOMES = new Set<ContextFeedbackOutcome>(["hit", "fail", "misleading", "unknown"]);
const directoryCommands = new Set(['env', 'sync-hosts', 'review-unattributed', 'audit-docs', 'validate-scout']);

function documentCommand(argv: readonly string[]) {
  return ['sources', 'sync', 'publish', 'curate', 'documents-git'].includes(argv[0]) || (argv[0] === 'search' && argv.some(x => x === '--source' || x.startsWith('--source='))) ||
    (argv[0] === 'restore' && ['plan', 'apply'].includes(argv[1]));
}

export async function runCraftCtxAsync(argv: readonly string[], defaultRoot = process.cwd()) {
  if (documentCommand(argv) && (collectionPaused(defaultRoot) || argv.includes('--read-only')))
    return {exitCode:2,output:'Read-only Context session'};
  return documentCommand(argv) ? runDocuments(argv, defaultRoot) : runCraftCtx(argv, defaultRoot);
}

export function runCraftCtx(argv: readonly string[], defaultRoot = process.cwd()): { exitCode: number; output: string } {
  const cmd = argv[0];
  if (documentCommand(argv)) return { exitCode: 2, output: 'Document commands require runCraftCtxAsync or the CLI.' };
  if (!cmd || cmd === "--help" || cmd === "-h") {
    return {
      exitCode: 0,
      output: 'Usage: craft-ctx <attention KIND --task TASK --id DECISION --action IMPACT|archive [--subject TYPE]|check-files --use-id ID --task TASK FILES...|collect [--apply] < batch.json|env|sync-hosts|review-unattributed|review-legacy|profile|review|audit-docs|search|show|upsert|note|suggest|visibility|use|resolve-use|feedback|distill|promote|effect|history|revoke|forget|check|maintain|migrate|migrate-project|learn|reconcile|review-rule|recheck|health|conflicts|workflow|rebind|explain|export|backup|import|restore|pipeline|recall-check|quality|sources|sync|publish|curate|documents-git> [options] [search --semantic] [--valid-from ISO]\n' +
        'review-legacy [--id ID --path FILE --summary QUOTE] [--apply --plan DIGEST --confirm-user]\n' +
        'sources list|doctor|boundary-check [--source ID] · search QUERY --source ID · quality --id ID [--revision N]\n' +
        'sync plan|status|conflicts|apply --target ID [--initialize] [--prune] [--plan DIGEST --confirm-share]\n' +
        'restore plan|apply --source ID [--plan DIGEST --confirm-import] [--confirm-forget]\n' +
        'publish plan|apply --file RELATIVE.md --target ID [--plan DIGEST --confirm-share]\n' +
        'curate list|plan|apply --target ID [--file INPUT.json] [--public] [--plan DIGEST --confirm-personal [--confirm-public]]\n' +
        'documents-git diff|commit|push --target ID [--public] [--plan DIGEST --confirm-commit|--confirm-push]',
    };
  }

  let explicitRoot: string | undefined;
  let globalDir: string | undefined;
  let json = false;
  let limit: number | undefined;
  const scopeTags: string[] = [];
  let member: ContextMember = "experience";
  let kind: ConceptKind = "procedure";
  let scopeTier: ContextScopeTier | undefined;
  let scopeTag = "";
  let tags: string[] = [];
  let summary = "";
  let conclusion = "";
  let boundary = "";
  let verify = "";
  let verified = false;
  let draft = false;
  let trustState: ContextTrustState | undefined;
  let actionRaw: string | undefined;
  let targetId: string | undefined;
  let forceNew = false;
  let id = "";
  let useId = "";
  let legacyPlan: string | undefined;
  let candidateId = "";
  let rejectId = "";
  let eventId: string | undefined;
  let onlyIds: string[] | undefined;
  let fromSession = false;
  let fromVerify = false;
  let outcome: ContextFeedbackOutcome = "hit";
  let staleDays: number | undefined;
  let dryRun = false;
  let apply = false;
  let fromDir = "";
  const preserve: string[] = [];
  let targetPath: string | undefined;
  let branchRef: string | undefined;
  let worktreePath: string | undefined;
  let subjectType: NoteSubjectType | undefined;
  let scenarioKey: string | undefined;
  let allProjects = false;
  let includeDrafts = false;
  let includeStale = false;
  let noSynonyms = false;
  let errorKey: string | undefined;
  let expiresAt: string | undefined;
  let validFrom: string | undefined;
  let alwaysTop = false;
  let expectedRevision: number | undefined;
  let revision: number | undefined;
  let sourceSummary: string | undefined;
  let evidenceId: string | undefined;
  let taskId: string | undefined = process.env.SC_TASK_ID;
  let recallId: string | undefined;
  let sessionId: string | undefined;
  let counterExample: string | undefined;
  let narrowBoundary: string | undefined;
  let confirmedByUser = false;
  let confirmShare = false;
  let includeHistory = false;
  let semantic = false;
  let hostFilter = "";
  let resetFlag = false;
  const relations: ContextRelation[] = [];
  let inputJson = "";
  const positional: string[] = [];
  const feedbackFlags = new Set<string>();

  for (let i = 1; i < argv.length; i += 1) {
    const arg = argv[i]!;
    if (cmd === 'feedback') {
      if (feedbackFlags.has(arg)) return { exitCode: 2, output: 'Repeated feedback option' };
      feedbackFlags.add(arg);
      if (['--id', '--ids', '--use-id', '--outcome', '--task', '--counter-example', '--narrow-boundary', '--evidence-id', '--revision'].includes(arg)) {
        const value = argv[i + 1]?.trim();
        if (!value || value.startsWith('--')) return { exitCode: 2, output: `Expected a value for ${arg}` };
      }
    }
    if (arg === '--root') explicitRoot = argv[++i] ?? '';
    else if (arg === "--global-dir") globalDir = argv[++i] ?? "";
    else if (cmd === 'review-legacy' && arg === '--plan') legacyPlan = argv[++i];
    else if (arg === "--from") fromDir = argv[++i] ?? "";
    else if (arg === "--read-only") continue;
    else if (arg === "--preserve") preserve.push(argv[++i] ?? "");
    else if (arg === "--path") targetPath = argv[++i] ?? "";
    else if (arg === "--branch") branchRef = argv[++i] ?? "";
    else if (arg === "--worktree") worktreePath = argv[++i] ?? "";
    else if (arg === "--subject") subjectType = (argv[++i] ?? "directory") as NoteSubjectType;
    else if (arg === "--scenario") scenarioKey = argv[++i] ?? "";
    else if (arg === "--semantic") semantic = true;
    else if (arg === "--history") includeHistory = true;
    else if (arg === "--host") hostFilter = argv[++i] ?? "";
    else if (arg === "--reset") resetFlag = true;
    else if (arg === "--show") { /* default show mode for env */ }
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
    else if (arg === "--draft") draft = true;
    else if (arg === "--trust-state") trustState = (argv[++i] ?? "") as ContextTrustState;
    else if (arg === "--action") actionRaw = argv[++i] ?? "";
    else if (arg === "--target") targetId = argv[++i] ?? "";
    else if (arg === "--force-new") forceNew = true;
    else if (arg === "--id") id = argv[++i] ?? "";
    else if (arg === "--use-id") useId = argv[++i] ?? "";
    else if (arg === "--candidate" || arg === "--promote") candidateId = argv[++i] ?? "";
    else if (arg === "--reject") rejectId = argv[++i] ?? "";
    else if (arg === "--event") eventId = argv[++i] ?? "";
    else if (arg === "--ids") onlyIds = (argv[++i] ?? '').split(',').map(v => v.trim());
    else if (arg === "--from-session") fromSession = true;
    else if (arg === "--from-verify") fromVerify = true;
    else if (arg === "--stale-days") staleDays = Number(argv[++i]);
    else if (arg === "--dry-run") dryRun = true;
    else if (arg === "--apply") apply = true;
    else if (arg === "--all-projects") allProjects = true;
    else if (arg === "--include-drafts") includeDrafts = true;
    else if (arg === "--include-stale") includeStale = true;
    else if (arg === "--no-synonyms") noSynonyms = true;
    else if (arg === "--error") errorKey = argv[++i] ?? "";
    else if (arg === "--always-top") alwaysTop = true;
    else if (arg === "--expected-revision") expectedRevision = Number(argv[++i]);
    else if (arg === "--revision") revision = Number(argv[++i]);
    else if (arg === "--source") sourceSummary = argv[++i] ?? "";
    else if (arg === "--evidence-id") evidenceId = argv[++i] ?? "";
    else if (arg === '--expires') expiresAt = argv[++i] ?? '';
    else if (arg === '--valid-from') validFrom = argv[++i] ?? '';
    else if (arg === "--task") taskId = argv[++i] ?? "";
    else if (arg === "--recall-id") recallId = argv[++i] ?? "";
    else if (arg === "--session") sessionId = argv[++i] ?? "";
    else if (arg === "--counter-example") counterExample = argv[++i] ?? "";
    else if (arg === "--narrow-boundary") narrowBoundary = argv[++i] ?? "";
    else if (arg === "--confirm-user") confirmedByUser = true;
    else if (arg === "--confirm-share") confirmShare = true;
    else if (arg === "--derives-from") relations.push({ kind: "derives_from", targetId: argv[++i] ?? "" });
    else if (arg === "--supports") relations.push({ kind: "supports", targetId: argv[++i] ?? "" });
    else if (arg === "--contradicts") relations.push({ kind: "contradicts", targetId: argv[++i] ?? "" });
    else if (arg === "--outcome") outcome = (argv[++i] ?? "hit") as ContextFeedbackOutcome;
    else if (arg === "--input") inputJson = argv[++i] ?? "";
    else if (arg.startsWith("-")) return { exitCode: 2, output: `craft-ctx: unknown option ${arg}` };
    else positional.push(arg);
  }

  if (cmd === 'feedback') {
    const fromReceipt = fromSession || fromVerify;
    if (positional.length || (fromSession && fromVerify) || [id, useId, onlyIds].filter(Boolean).length > 1 ||
        (fromReceipt && useId) || (!fromReceipt && onlyIds)) {
      return { exitCode: 2, output: 'Choose one feedback source and at most one selector (--id ID or --ids A,B)' };
    }
    if (id.includes(',') || onlyIds?.some(v => !v || v.startsWith('--'))) {
      return { exitCode: 2, output: 'Expected --id ID or a non-empty list of IDs with --ids A,B' };
    }
    if (fromReceipt && revision !== undefined) return { exitCode: 2, output: 'Receipt feedback uses the recorded revision' };
    if (fromVerify && (feedbackFlags.has('--outcome') || counterExample || narrowBoundary || evidenceId)) {
      return { exitCode: 2, output: '--from-verify uses the recorded outcome and evidence' };
    }
    if (fromReceipt && id) onlyIds = [id.trim()];
  }
  const directory = explicitRoot ?? defaultRoot;
  const root = directoryCommands.has(cmd) ? directory
    : selectContextProject(directory, explicitRoot === undefined ? process.env.CRAFT_CTX_HOOK_ROOT : undefined);
  if (!root) return { exitCode: 2, output: 'Cannot verify Context project. Check --root and Git environment.' };
  const readOnly = collectionPaused(defaultRoot) || collectionPaused(directory) || collectionPaused(root) || argv.includes('--read-only');
  if (readOnly && cmd && !(cmd === 'review-legacy' && !apply) && !['search', 'archive', 'show', 'history', 'profile', 'review', 'pipeline', 'quality', '--help', '-h'].includes(cmd))
    return {exitCode:2,output:'Read-only Context session'};
  if (dryRun && cmd !== 'migrate' && cmd !== 'sync-hosts') return { exitCode: 2, output: '--dry-run only supports migrate and sync-hosts' };
  if (semantic && cmd !== 'search') return { exitCode: 2, output: '--semantic only supports search' };
  if (preserve.length && (cmd !== 'use' || preserve.length < 2)) return {exitCode:2,output:'Use --preserve for at least two files'};
  if (!taskId && sessionId && (cmd === 'use' || cmd === 'check-files'))
    taskId = 'session-' + createHash('sha256').update(JSON.stringify([hostFilter,sessionId])).digest('hex').slice(0,24);
  const started = performance.now();
  const ref = (id:string) => createHash('sha256').update(id).digest('hex');
  const taskMetric: Record<string,string> = taskId ? {
    task_hash: createHash("sha256").update(JSON.stringify([path.resolve(root), taskId])).digest("hex").slice(0, 24),
  } : {};
  if (scopeTier !== undefined && !['local','team','global'].includes(scopeTier))
    return {exitCode:2,output:'Invalid scope'};
  const store = new CraftContextStore(root, { globalDir, readOnly });
  if (cmd === 'review-legacy') {
    if (positional.length || (scopeTier && scopeTier !== 'local')) return { exitCode: 2, output: 'Expected a local review' };
    const review = () => store.reviewLegacy({ id, path: targetPath, summary, apply, plan: legacyPlan, confirmed: confirmedByUser });
    try {
      return { exitCode: 0, output: JSON.stringify(apply ? store.withWriter(review) : review()) };
    } catch (err) {
      return { exitCode: 1, output: JSON.stringify({ status: 'blocked', reason: (err as NodeJS.ErrnoException).code ? 'Source unavailable' : (err as Error).message }) };
    }
  }
  if (cmd === 'pipeline') return {exitCode:0,output:JSON.stringify(store.pipeline(taskId),null,2)};
  if (cmd === 'quality') {
    if (!id || (revision !== undefined && (!Number.isSafeInteger(revision) || revision < 1))) return { exitCode: 2, output: 'Expected --id ID [--revision N]' };
    const result = store.quality(id, revision);
    return { exitCode: result ? 0 : 1, output: JSON.stringify(result ?? { status: 'not_found' }) };
  }
  if (cmd === 'reconcile') {
    if (!taskId) return { exitCode: 2, output: 'Expected --task ID' };
    try {
      return { exitCode: 0, output: JSON.stringify(store.reconcile(taskId)) };
    } catch {
      return { exitCode: 1, output: 'Reconciliation unavailable' };
    }
  }
  const execute = (): {exitCode:number;output:string} => {

    if (['export', 'backup', 'import', 'restore'].includes(cmd)) {
      if (!positional[0]) return { exitCode: 2, output: 'Archive path required' };
      try {
        const result = cmd === 'export' || cmd === 'backup'
          ? store.exportNotes(positional[0], positional.slice(1), cmd === 'backup')
          : store.importNotes(positional[0], apply, cmd === 'restore' ? sourceSummary : undefined);
        return { exitCode: 0, output: JSON.stringify(result) };
      } catch { return { exitCode: 1, output: 'Archive operation failed. Check integrity, content and paths.' }; }
    }
    if (cmd === 'rebind') {
      const result = store.rebind(id || positional[0], targetPath ?? '', apply, expectedRevision);
      return { exitCode: 0, output: JSON.stringify(result) };
    }
    if (cmd === 'workflow') {
      const entry = id || positional.shift() || '';
      const result = store.workflow(entry, positional[0] ?? 'status', inputJson, apply);
      return { exitCode: 0, output: JSON.stringify(result) };
    }
  if (cmd === 'archive') {
    const current = store.profile(targetPath);
    const drafts = includeDrafts ? store.profile(targetPath,true).items.filter(e=>e.trustState==='draft') : [];
    const items = [...current.items,...drafts].filter(e=>(
      (e.member==='notes' && (!subjectType || e.subjectType===subjectType || e.tags.includes('archive-'+subjectType)))
      || (e.member==='knowledge' && e.concept==='decision' && (!subjectType || subjectType==='decision')))
      && positional.every(word=>e.summary.includes(word)));
    return {exitCode:0,output:json ? JSON.stringify({items}) : items.map(e=>
      [e.id,e.revision,e.trustState,e.summary,e.sourceSummary].join(' · ')).join('\n')};
  }
  if (cmd === 'profile' || cmd === 'review') {
    const view = store.profile(targetPath, cmd === 'review');
    return {exitCode:0, output:json ? JSON.stringify(view) : [
      '# ' + view.project + (view.review ? ' 待复核' : ' 项目档案'),
      ...view.documents.map(file => '- ' + file),
      ...view.items.map(e => '- [' + (e.subjectType ?? e.member) + '] ' + e.summary +
        ' · ' + e.id + ' @' + e.revision + ' · ' + (e.targetPath || e.sourceSummary || '来源待确认') +
        (e.blockedBy ? ' · 待复核 ' + e.blockedBy : ''))
    ].join('\n')};
  }
  if (cmd === "env") {
    if (resetFlag) {
      const res = resetEnvProfile(root);
      return { exitCode: 0, output: json ? JSON.stringify(res, null, 2) : `ENV_RESET | ${res.anchor.slug} (${res.anchor.envFile})` };
    }
    const res = readEnvProfile(root);
    return {
      exitCode: 0,
      output: json
        ? JSON.stringify(res, null, 2)
        : (res.env ? `ENV | ${res.anchor.slug} | ${JSON.stringify(res.env)}` : `ENV | ${res.anchor.slug} | (empty)`),
    };
  }
  if (cmd === 'review-unattributed') {
    const items = listUnattributed({ limit });
    const blocks = items.map(item => wrapUntrustedBlock(item.title.replace(/\s+/gu, ' '), item.preview,
      { id: item.id, source: 'claude/unattributed' }));
    return { exitCode: 0, output: json ? JSON.stringify({ items }) : fitUntrustedBlocks(blocks, 20_000).text };
  }
  if (cmd === "sync-hosts") {
    const parsedSources = fromDir
      ? fromDir.split(",").map((s) => s.trim().toLowerCase()).filter((s): s is HostSource => s === "codex" || s === "claude")
      : undefined;
    if (argv.includes('--from') && parsedSources?.length !== fromDir.split(',').length) {
      return { exitCode: 2, output: 'Expected --from codex,claude or one of those sources' };
    }
    const res = syncHostMemories({ sources: parsedSources, dryRun });
    return {
      exitCode: 0,
      output: json
        ? JSON.stringify(res, null, 2)
        : `SYNCED | hot_updated=${res.updatedHot} cold_updated=${res.updatedCold} skipped=${res.skipped} total_hot=${res.totalHot} total_cold=${res.totalCold}${res.dryRun ? " (dry-run)" : ""}`,
    };
  }
  if (cmd === "search") {
    const query = positional.join(" ");
    const res = store.search(query, {
      recordRecall: !readOnly, reconciled: readOnly,
      semantic,
      scopeTags,
        currentPath: targetPath ?? projectSearchPath(root, directory),
      limit,
      allProjects,
      includeDrafts,
      includeStale,
      noSynonyms,
      errorKey,
      taskId,
    });
    const hostHits = searchHostKnowledge(query, { cwd: root, currentHost: hostFilter || undefined, limit: limit ?? 3, excludeBodies: res.items.map(i => i.body) });
    const historyHits = includeHistory ? searchSessionArchives(query, { cwd: root, limit: limit ?? 5, allProjects }) : [];
    const display = !json && res.items.length ? fitUntrustedBlocks(res.items.map(storeRecallBlock), 20_000) : null;
    const displayed = display?.fitted ?? res.items.length;
    const output = json
      ? JSON.stringify({ ...res, ...(hostHits.length ? { hostKnowledge: hostHits } : {}), ...(includeHistory ? { sessionArchives: historyHits } : {}) }, null, 2)
      : [
          semantic ? ['retrieval_mode=' + res.retrieval_mode, res.semanticFallbackReason].filter(Boolean).join(' ') : '',
          display?.text ?? formatSearchResults(res),
          formatHostRecallDocument(hostHits),
          fitUntrustedBlocks(historyHits.map(a => wrapUntrustedBlock(a.title.replace(/\s+/gu, ' '), a.excerpt,
            { id: a.id, source: a.sourceHost + '/archive', score: a.score })), 20_000).text,
        ].filter(Boolean).join("\n");
    if (!readOnly) recordTrace({
      plugin: "craft-context",
      cmd: "search", taskId,
      outcome: "ok",
      durationMs: performance.now() - started,
      repoRoot: root,
      metrics: { ...taskMetric,
        // A search receipt covers all hits. A partial display cannot prove which hit was used.
        displayed_count: displayed,
        ...(res.recallId && displayed===res.items.length && {recall_ref:ref(res.recallId)}),
        hit_count: res.items.length,
        top_score: res.items[0]?.score ?? 0,

        output_chars: output.length,
        global_accessible: res.globalAccessible,
      },
    });
    return { exitCode: 0, output };
  }

    if (cmd === 'explain') {
      const entry = id || positional.shift() || '';
      const result = store.explain(entry, positional.join(' '), {
        scopeTags, currentPath: targetPath, limit, allProjects, includeDrafts, includeStale, noSynonyms, errorKey, taskId,
      });
      return { exitCode: 0, output: JSON.stringify(result) };
    }
    if (cmd === 'show') {
    const showId = id || positional[0] || "";
    if (!showId) return { exitCode: 2, output: "craft-ctx show requires <ID> or --id <ID>" };
    const res = store.show(showId);
    if (json) return { exitCode: res.ok ? 0 : 1, output: JSON.stringify(res, null, 2) };
    if (!res.ok || !res.entry) return { exitCode: 1, output: res.message };
    const e = res.entry;
    const lines = [
      res.message,
      `  member=${e.member}/${e.concept} verified=${e.verified} hits=${e.hitCount} fails=${e.failCount} needsVerification=${Boolean(e.needsVerification)}`,
      ...(e.sourceSummary ? [`  source=${e.sourceSummary}`] : []),
      ...(e.evidenceRefs?.length ? [`  evidence=${e.evidenceRefs.map((r) => `${r.evidenceId}${r.taskId ? `@${r.taskId}` : ""}`).join(",")}`] : []),
      ...(e.counterExamples?.length ? [`  counterExamples=${e.counterExamples.map((c) => c.text).join("; ")}`] : []),
      ...(e.relations?.length ? [`  relations=${e.relations.map((r) => `${r.kind}:${r.targetId}`).join(",")}`] : []),
      res.body ?? "",
    ];
    return { exitCode: 0, output: lines.join("\n") };
  }

  if (cmd === "upsert" || cmd === "note") {
    const isNote = cmd === "note";
    const category = isNote && subjectType && ['meeting','requirement','learning','session'].includes(subjectType) ? subjectType : undefined;
    const resolvedSubject = category ? 'note' : isNote ? (subjectType ?? "note") : subjectType;
    const resolvedScopeTag = resolvedSubject === "device" ? `device/${process.platform}` : (scopeTag || store.defaultRepoScope);
    const resolvedAction = (actionRaw ?? "create") as "create" | "update" | "supersede";
    const resolvedTier: ContextScopeTier = scopeTier ?? "local";
    if (resolvedTier === 'global' && !confirmedByUser) return {exitCode:2,output:'Explicit --confirm-user required for global content'};
    if (resolvedTier === 'team' && !confirmShare) return {exitCode:2,output:'Explicit --confirm-share required'};
    if (!isNote && member === 'memory' && !draft && !confirmedByUser && !(taskId && (expiresAt || /这次|暂时|本次|仅本轮/.test(summary + boundary))))
      return {exitCode:2,output:'Explicit --confirm-user required for durable memory'};
    if (isNote && !verified) draft = true;
    const res = store.upsert({
      confirmedByUser, confirmShare,
      member: isNote ? "notes" : member,
      concept: isNote ? "rule" : kind,
      scopeTier: resolvedTier,
      scopeTag: resolvedScopeTag,
      tags: isNote ? [...new Set([...tags, ...(category ? ["archive-"+category] : []), resolvedSubject ?? "note"])] : tags,
      summary,
        expiresAt, validFrom,
      sections: { conclusion, boundary, verification: verify },
      verified,
      draft,
      trustState,
      expectedRevision: Number.isFinite(expectedRevision) ? expectedRevision : undefined,
      sourceSummary,
      evidenceId,
      taskId,
      counterExample,
      action: resolvedAction,
      targetId,
      forceNew,
      subjectType: resolvedSubject,
      targetPath,
      branchRef,
      worktreePath,
      scenarioKey,
      alwaysTop,
      ...(relations.length > 0 ? { relations } : {}),
    });
    recordTrace({
      plugin: "craft-context",
      cmd,
      outcome: res.ok ? "ok" : (res.status === "duplicate_check_required" ? "duplicate" : "denied"),
      durationMs: performance.now() - started,
      repoRoot: root,
      metrics: { ...taskMetric,
        member: isNote ? "notes" : member,
        action: resolvedAction,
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

    if (cmd === 'suggest') {
      return { exitCode: 0, output: JSON.stringify(store.noteSuggestions(id)) };
    }
    if (cmd === 'visibility') {
      const result = store.visibility(id, actionRaw ?? '', apply, expectedRevision);
      return { exitCode: 0, output: JSON.stringify(result) };
    }
    if (cmd === 'resolve-use') {
      const [ref] = positional;
      if (!taskId || positional.length !== 1 || !ref || !/^[a-f0-9]{64}$/u.test(ref)) {
        return { exitCode: 2, output: 'Usage: craft-ctx resolve-use SHA256 --task ID' };
      }
      try {
        return { exitCode: 0, output: JSON.stringify(store.resolveUse(taskId, ref)) };
      } catch {
        return { exitCode: 1, output: JSON.stringify({ status: 'unavailable' }) };
      }
    }

  if (cmd === 'attention') {
    const result = store.attention(positional[0] ?? '',taskId ?? '',id ?? '',actionRaw ?? '');
    return {exitCode:0,output:JSON.stringify(result)};
  }
  if (cmd === 'check-files') {
    if (!taskId || !useId) return {exitCode:2,output:'Expected --use-id and --task or --session'};
    const status = store.checkFiles(taskId,useId,positional);
    return {exitCode:status==='preserved'?0:1,output:JSON.stringify({status})};
  }
  if (cmd === "use") {
    const useEntryId = id || positional[0] || "";
    if (!useEntryId || !taskId || !actionRaw) {
      return { exitCode: 2, output: "craft-ctx use requires --id <ID> --task <taskId> --action <actionId>" };
    }
    const res = store.use({
      id: useEntryId, host:hostFilter, preserve:preserve.length ? preserve : undefined,
      taskId,
      actionId: actionRaw,
      revision: Number.isFinite(revision) ? revision : undefined,
      recallId,
      sessionId,
    });
    recordTrace({
      plugin: "craft-context",
      cmd: "use", sessionId, taskId,
      outcome: res.ok ? "ok" : "fail",
      durationMs: performance.now() - started,
      repoRoot: root,
      metrics: { ...taskMetric, adopted: res.ok, ...(res.useId && {use_ref:ref(res.useId)}),
        ...(res.recallId && {recall_ref:ref(res.recallId)}) },
    });
    return { exitCode: res.ok ? 0 : 1, output: json ? JSON.stringify(res, null, 2) : res.message };
  }

  if (cmd === "feedback") {
    if (fromVerify) {
      const res = store.feedbackFromVerify(undefined, onlyIds, { taskId });
      if (!res.ok || res.skipped) recordTrace({
        plugin: 'craft-context', cmd: 'feedback', taskId, repoRoot: root,
        outcome: res.ok ? 'skipped' : 'fail', durationMs: performance.now() - started,
        metrics: { ...taskMetric, from_verify: true, count: res.results.length },
      });
      return { exitCode: res.ok ? 0 : 1, output: json ? JSON.stringify(res, null, 2) : res.message };
    }
    if (!VALID_OUTCOMES.has(outcome)) {
      return { exitCode: 2, output: "craft-ctx feedback requires --outcome <hit|fail|misleading|unknown>" };
    }
    if (useId) {
      const res = store.feedbackFromUse(useId, outcome, undefined, {
        taskId,
        evidenceId,
        counterExample,
        narrowBoundary,
        revision: Number.isFinite(revision) ? revision : undefined,
      });
      recordTrace({
        plugin: "craft-context",
        cmd: "feedback",
        outcome: !res.ok ? "fail" : res.skipped ? "skipped" : (res.demoted ? "stale" : "ok"),
        durationMs: performance.now() - started,
        repoRoot: root,
        metrics: { ...taskMetric, use_ref:ref(useId), from_use: true, feedback_outcome: outcome, paused: Boolean(res.paused), demoted_stale: res.demoted ? 1 : 0 },
      });
      return { exitCode: res.ok ? 0 : 1, output: json ? JSON.stringify(res, null, 2) : res.message };
    }
    if (fromSession) {
      const res = store.feedbackFromSession(outcome, undefined, onlyIds, {
        taskId,
        evidenceId,
        counterExample,
        narrowBoundary,
      });
      const demotedCount = res.results.filter((r) => r.demoted).length;
      recordTrace({
        plugin: "craft-context",
        cmd: "feedback",
        outcome: res.skipped ? "skipped" : (demotedCount > 0 ? "stale" : "ok"),
        durationMs: performance.now() - started,
        repoRoot: root,
        metrics: { ...taskMetric, from_session: true, feedback_outcome: outcome, count: res.results.length, demoted_stale: demotedCount },
      });
      return { exitCode: res.ok ? 0 : 1, output: json ? JSON.stringify(res, null, 2) : res.message };
    }
    if (!id) {
      return { exitCode: 2, output: "craft-ctx feedback requires --use-id <ID>, --id <ID>, --from-session, or --from-verify" };
    }
    const res = store.feedback(id, outcome, undefined, {
      taskId,
      evidenceId,
      counterExample,
      narrowBoundary,
      revision: Number.isFinite(revision) ? revision : undefined,
    });
    recordTrace({
      plugin: "craft-context",
      cmd: "feedback",
      outcome: !res.ok ? "fail" : res.skipped ? "skipped" : (res.demoted ? "stale" : "ok"),
      durationMs: performance.now() - started,
      repoRoot: root,
      metrics: { ...taskMetric, from_session: false, feedback_outcome: outcome, paused: Boolean(res.paused), demoted_stale: res.demoted ? 1 : 0 },
    });
    return { exitCode: res.ok ? 0 : 1, output: json ? JSON.stringify(res, null, 2) : res.message };
  }

  if (cmd === "promote" || (cmd === "distill" && candidateId)) {
    const resolvedAction = actionRaw ? (actionRaw as "create" | "update" | "supersede") : undefined;
    const res = store.promote({
      confirmedByUser,
      candidateId: candidateId || undefined,
      entryId: !candidateId ? (id || positional[0] || undefined) : undefined,
      scopeTier,
      confirmShare,
      expectedRevision: Number.isFinite(expectedRevision) ? expectedRevision : undefined,
      conclusion: conclusion || undefined,
      boundary: boundary || undefined,
      verification: verify || undefined,
      taskId,
      evidenceId,
      action: resolvedAction,
      targetId,
    });
    recordTrace({
      plugin: "craft-context",
      cmd: "promote",
      outcome: res.ok ? "ok" : "denied",
      durationMs: performance.now() - started,
      repoRoot: root,
      metrics: { ...taskMetric, status: res.status },
    });
    return { exitCode: res.ok ? 0 : 1, output: json ? JSON.stringify(res, null, 2) : res.message };
  }

  if (cmd === "distill") {
    if (rejectId) {
      const rej = store.rejectCandidate(rejectId);
      return { exitCode: rej.ok ? 0 : 1, output: json ? JSON.stringify(rej, null, 2) : rej.message };
    }
    const res = store.distill(undefined, taskId);
    recordTrace({
      plugin: "craft-context",
      cmd: "distill",
      outcome: "ok",
      durationMs: performance.now() - started,
      repoRoot: root,
      metrics: { ...taskMetric, candidates: res.count, skipped_tombstoned: res.skippedTombstoned },
    });
    if (json) return { exitCode: 0, output: JSON.stringify(res, null, 2) };
    const lines = [`DISTILL | candidates=${res.count}`];
    for (const c of res.candidates) {
      lines.push(`  [${c.source}] ${c.candidateId} (${c.trustState}) ${c.member}/${c.concept} | ${c.summary}`);
      lines.push(`    -> ${c.suggestedCommand}`);
    }
    return { exitCode: 0, output: lines.join("\n") };
  }

    if (cmd === 'effect') {
      const result = store.effect(id || positional[0]);
      return result ? { exitCode: 0, output: JSON.stringify(result) } : { exitCode: 1, output: 'Unknown entry' };
    }

  if (cmd === "history") {
    const histId = id || positional[0] || "";
    if (!histId) return { exitCode: 2, output: "craft-ctx history requires <ID> or --id <ID>" };
    const res = store.history(histId);
    if (json) return { exitCode: res.ok ? 0 : 1, output: JSON.stringify(res, null, 2) };
    if (!res.ok || !res.entry) return { exitCode: 1, output: res.message };
    const lines = [res.message];
    for (const r of res.revisions) lines.push(`  REV | r${r.revision ?? 1} ${r.action ?? "create"} | ${r.summary ?? ""}`);
    for (const f of res.feedbacks) lines.push(`  FB  | ${f.eventId} r${f.revision ?? 1} ${f.outcome} ${f.evidenceId ? `ev=${f.evidenceId}` : ""}`);
    for (const rv of res.revokes) lines.push(`  REVOKED | ${rv.revokedEventId}`);
    for (const rel of res.entry.relations ?? []) lines.push(`  REL | -> ${rel.kind} ${rel.targetId}`);
    for (const inc of res.incomingRelations) lines.push(`  REL | <- ${inc.kind} ${inc.fromId}`);
    return { exitCode: 0, output: lines.join("\n") };
  }

  if (cmd === "revoke") {
    const revId = id || positional[0] || "";
    if (!revId) return { exitCode: 2, output: "craft-ctx revoke requires --id <ID>" };
    const res = store.revoke(revId, eventId);
    recordTrace({
      plugin: "craft-context",
      cmd: "revoke",
      outcome: res.ok ? "ok" : "fail",
      durationMs: performance.now() - started,
      repoRoot: root,
      metrics: { ...taskMetric, revoked: true },
    });
    return { exitCode: res.ok ? 0 : 1, output: json ? JSON.stringify(res, null, 2) : res.message };
  }

  if (cmd === "forget") {
    const forgetId = id || positional[0] || "";
    if (!forgetId) return { exitCode: 2, output: "craft-ctx forget requires --id <ID>" };
    const res = store.forget(forgetId, apply);
    recordTrace({
      plugin: "craft-context",
      cmd: "forget",
      outcome: res.ok ? "ok" : "fail",
      durationMs: performance.now() - started,
      repoRoot: root,
      metrics: { ...taskMetric, applied: res.applied, affected_count: res.affectedIds.length },
    });
    return { exitCode: res.ok ? 0 : 1, output: json ? JSON.stringify(res, null, 2) : res.message };
  }

  if (cmd === "maintain") {
    const res = store.maintain({ staleDays: Number.isFinite(staleDays) ? staleDays : undefined, apply });
    recordTrace({
      plugin: "craft-context",
      cmd: "maintain",
      outcome: res.ok ? "ok" : "fail",
      durationMs: performance.now() - started,
      repoRoot: root,
      metrics: { ...taskMetric,
        applied: res.applied,
        stale_candidates: res.staleCandidates.length,
        demoted_count: res.demotedIds.length,
        issues_count: res.consistencyIssues.length,
        pending_drafts: res.pendingDrafts.length,
      },
    });
    if (json) return { exitCode: res.ok ? 0 : 1, output: JSON.stringify(res, null, 2) };
    const lines = [
      `MAINTAIN | active=${res.activeCount} stale=${res.staleCount} candidates=${res.staleCandidates.length} demoted=${res.demotedIds.length} issues=${res.consistencyIssues.length} drafts=${res.pendingDrafts.length} — ${res.ok ? "OK" : "ATTENTION"}`,
    ];
    for (const c of res.staleCandidates) lines.push(`  STALE_CANDIDATE | ${c.id} [${c.reason}] | ${c.detail}`);
    for (const w of res.consistencyIssues) lines.push(`  CONFLICT | ${w.kind} | ${w.detail} (${w.recordIds.join(",")})`);
    for (const d of res.pendingDrafts.slice(-3)) lines.push(`  DRAFT | ${d.file} | ${d.errorType} | ${d.headline}`);
    return { exitCode: res.ok ? 0 : 1, output: lines.join("\n") };
  }

    if (cmd === 'check' || cmd === 'health' || cmd === 'conflicts') {
    const res = store.checkConsistency();
    recordTrace({
      plugin: "craft-context",
      cmd: "check",
      outcome: res.ok ? "ok" : "fail",
      durationMs: performance.now() - started,
      repoRoot: root,
      metrics: { ...taskMetric, active_count: res.activeCount, stale_count: res.staleCount, issues_count: res.issues.length },
    });
    if (json) return { exitCode: res.ok ? 0 : 1, output: JSON.stringify(res, null, 2) };
    const lines = [`CHECK | active=${res.activeCount} stale=${res.staleCount} issues=${res.issues.length} — ${res.ok ? "OK" : "CONFLICTS"}`];
    for (const issue of res.issues) lines.push(`  CONFLICT | ${issue.kind} | ${issue.detail} (${issue.recordIds.join(",")})`);
    return { exitCode: res.ok ? 0 : 1, output: lines.join("\n") };
  }

  if (cmd === "audit-docs") {
    const report = auditRepoInstructions(root);
    recordTrace({
      plugin: "craft-context",
      cmd: "audit-docs",
      outcome: "ok",
      durationMs: performance.now() - started,
      repoRoot: root,
      metrics: { files: report.filesFound, avg_score: report.averageScore },
    });
    return { exitCode: 0, output: json ? JSON.stringify(report, null, 2) : formatDocsAuditReport(report) };
  }

  if (cmd === "validate-scout") {
    if (!inputJson) return { exitCode: 2, output: "craft-ctx validate-scout requires --input '<json array>'" };
    let parsed: unknown;
    try {
      parsed = JSON.parse(inputJson);
    } catch {
      return { exitCode: 2, output: "craft-ctx validate-scout: invalid JSON in --input" };
    }
    const res = validateScoutPayload(parsed, { repoRoot: root });
    return {
      exitCode: res.ok ? 0 : 1,
      output: json ? JSON.stringify(res, null, 2) : (res.ok ? `SCOUT_OK | items=${res.items.length}` : `SCOUT_REJECTED | ${res.rejectedReason}`),
    };
  }

    if (cmd === 'learn') {
      return { exitCode: 0, output: JSON.stringify({ trial: store.learn(taskId) }) };
    }
    if (cmd === 'review-rule') {
      const rule = store.reviewPortable(summary, boundary, narrowBoundary ?? '', confirmShare ? id : '', apply && !dryRun);
      return { exitCode: 0, output: JSON.stringify(rule) };
    }
    if (cmd === 'recheck') {
      return { exitCode: 0, output: JSON.stringify(store.recheck(id, expectedRevision, apply)) };
    }
    if (cmd === 'migrate-project') {
      return { exitCode: 0, output: JSON.stringify(store.migrateProject(apply)) };
    }
  if (cmd === "migrate") {
    if (!fromDir) return { exitCode: 2, output: "craft-ctx migrate requires --from <legacy_craft_data_dir>" };
    const res = store.migrateFromLegacy(fromDir, scopeTier ?? "local", dryRun);
    if (dryRun) return {exitCode:res.failed ? 1 : 0,output:json ? JSON.stringify(res) :
      `PREVIEW | planned=${res.planned} skipped=${res.skipped} failed=${res.failed}`};
    recordTrace({
      plugin: "craft-context",
      cmd: "migrate",
      outcome: res.failed ? "fail" : "ok",
      durationMs: performance.now() - started,
      repoRoot: root,
      metrics: { ...taskMetric, imported: res.imported, skipped: res.skipped, failed: res.failed, sources: res.sources.length },
    });
    return {
      exitCode: res.failed ? 1 : 0,
      output: json
        ? JSON.stringify(res, null, 2)
        : `MIGRATED | imported=${res.imported} skipped=${res.skipped} failed=${res.failed} sources=${res.sources.length}`,
    };
  }

  return { exitCode: 2, output: `craft-ctx: unsupported command ${cmd}` };
  };
  if (['archive', 'profile', 'review', 'audit-docs', 'show', 'history', 'check', 'search', 'resolve-use', 'env', 'sync-hosts', 'review-unattributed'].includes(cmd)) return execute();
  try { return dryRun ? execute() : store.withWriter(execute); }
  catch (err) { return {exitCode:1,output:"craft-ctx: " + (err as Error).message}; }
}

const invokedDirectly = Boolean(process.argv[1]) && existsSync(process.argv[1]) && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url);
if (invokedDirectly) {
  if (process.argv[2] === 'collect' || process.argv[2] === 'recall-check') {
    try {
      const args = process.argv.slice(3);
      const flag = args.indexOf('--root');
      const explicit = flag < 0 ? undefined : args.splice(flag, 2)[1];
      if (flag >= 0 && (!explicit || explicit.startsWith('-'))) throw Error();
      const directory = explicit ?? process.cwd();
      const root = selectContextProject(directory, explicit === undefined ? process.env.CRAFT_CTX_HOOK_ROOT : undefined);
      if (!root || args.length > 1 || (args.length && args[0] !== '--apply')) throw Error();
      const apply = args[0] === '--apply';
      if (apply && (collectionPaused(process.cwd()) || collectionPaused(directory) || collectionPaused(root))) throw Error();
      let input = '';
      process.stdin.setEncoding('utf8');
      for await (const chunk of process.stdin) {
        input += chunk;
        if (input.length > 65536) throw Error();
      }
      if (process.argv[2] === 'recall-check') {
        if (apply) throw Error();
        const result = checkRecall(new CraftContextStore(root, { readOnly: true }), JSON.parse(input));
        console.log(JSON.stringify(result));
        if (result.failed.length) process.exitCode = 1;
      } else {
        const result = collect(input, apply, root, (argv) => runCraftCtx([...argv, '--root', root]));
        console.log(JSON.stringify(result));
        if (result.mode === 'stopped') process.exitCode = 1;
      }
    } catch {
      console.error(process.argv[2]+': invalid or unsafe input, or store unavailable. Check drafts before retrying.');
      process.exitCode = 2;
    }
  } else {
    const result = await runCraftCtxAsync(process.argv.slice(2));
    process.stdout.write(`${result.output}\n`);
    process.exitCode = result.exitCode;
  }
}
