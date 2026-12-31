import path from 'node:path';
import fs from 'node:fs';
import { parseArgs } from 'node:util';
import { collectionPaused, CraftContextStore, type ContextMember, type ContextTombstone } from './context-cli-store.ts';
import { containsInstructionInjection } from './context-governance.ts';
import { hashTombstoneText } from './shared-tombstones.ts';
import { validInstant } from './memory-quality.ts';
import { rejectsCredentials } from './permission-boundary.ts';
import { Sanitizer, EXTENDED_RULES, TOKEN_PREFIX } from '@craft/capability-datasec/rules';
import { wrapUntrustedBlock, wrapUntrustedDocument } from '../shared/untrusted.mjs';
import { acquireLockDir, releaseLockDir, atomicWriteWithFsync } from './fs-lock.ts';
import { curate, eligibleNotes, layout, renderMarkdown, unwrapMarkdown } from './document-layout.ts';
import { documentsGit, recordGitFiles } from './document-git.ts';
import { check, digest, DocumentError, indexName, maxDocs, members, object, effectiveTier, openSource, parse, privateRoot, projectMarkdown, sources, fileName,
  planIdentity, strongEtag, type Document, type Source, type Transport } from './document-transport.ts';

type Entry = { id: string; member: ContextMember; revision: number; hash: string; file?: string };
type Manifest = { schema: 'craft.mirror.v1'; scope: string; entries: Entry[]; forgotten: ContextTombstone[] };
type FileRow = { item: Entry; doc: Document; summary: string; body: string };
const hex = /^[a-f0-9]{64}$/u;
const validId = (id: unknown) => typeof id === 'string' && /^[\w-][\w.-]{0,127}$/u.test(id) && !id.includes('..');
const fileOf = (row: Entry) => row.file ?? `${row.member}-${row.id}-${row.hash}.md`;
const toJson = (data: unknown) => JSON.stringify(data, null, 2) + '\n';
const safe = (body: string) => new Sanitizer(EXTENDED_RULES, () => '[REDACTED]').text(body);
export function admissible(body: string) {
  return safe(body) === body && !body.includes('[' + TOKEN_PREFIX) && !rejectsCredentials(body).rejected
    && !containsInstructionInjection(body) && !/\0|(?:\b[A-Za-z]:[\\/]|\/(?:Users|home|root|private|tmp)\/)|<\/?untrusted-data\b/iu.test(body);
}
function binding(source: Source, store: CraftContextStore) {
  return source.scope === 'global' ? 'global' : 'project:' + digest(source.projectKey ?? store.repoId);
}
function manifest(json: string, scope: string, source: Source): Manifest {
  const raw = parse(json);
  check(object(raw) && raw.schema === 'craft.mirror.v1' && raw.scope === scope && !raw.has_more && !raw.next && !raw.partial &&
    Array.isArray(raw.entries) && raw.entries.length <= maxDocs && Array.isArray(raw.forgotten) && raw.forgotten.length <= 10000, 'invalid_or_incomplete_manifest');
  const seen = new Set<string>();
  for (const row of raw.entries) {
    check(object(row) && validId(row.id) && members.includes(row.member as ContextMember) && source.include.includes(row.member as ContextMember) &&
      typeof row.hash === 'string' && hex.test(row.hash) && Number.isSafeInteger(row.revision) && Number(row.revision) > 0 && !seen.has(String(row.id)), 'invalid_manifest_entry');
    if (row.file !== undefined) check(typeof row.file === 'string' && fileName(row.file).endsWith(`-${row.hash}.md`), 'invalid_manifest_path');
    seen.add(String(row.id));
  }
  for (const t of raw.forgotten) {
    check(object(t) && validId(t.id) && !seen.has(String(t.id)) && t.scopeTier === source.scope && typeof t.summaryHash === 'string' && hex.test(t.summaryHash)
      && (t.contentHash === undefined || (typeof t.contentHash === 'string' && hex.test(t.contentHash))) && typeof t.forgottenAt === 'string'
      && validInstant(t.forgottenAt) && Object.keys(t).every(k => ['id','scopeTier','summaryHash','contentHash','forgottenAt'].includes(k)), 'invalid_tombstone');
    seen.add(String(t.id));
  }
  return raw as unknown as Manifest;
}
function localRows(store: CraftContextStore, source: Source) {
  const { notes, forgotten } = eligibleNotes(store, source);
  const rows: FileRow[] = [];
  let withheld = 0;
  let bytes = 0;
  const files = new Set<string>();
  for (const { entry, body } of notes) {
    const text = renderMarkdown(source, `# ${entry.summary}\n\n${body}\n`, entry.summary, entry.tags);
    if (!validId(entry.id) || !entry.revision || !admissible(text) || /[\r\n]/u.test(entry.summary)) { withheld++; continue; }
    bytes += Buffer.byteLength(text);
    check(rows.length < maxDocs && bytes <= 8_000_000 && Buffer.byteLength(text) <= 1024 * 1024, 'source_budget_exceeded');
    const hash = digest(text);
    const item: Entry = { id: entry.id, member: entry.member, revision: entry.revision, hash };
    if (source.directoryTemplate || source.fileTemplate) {
      item.file = layout(source, { ...item, title:entry.summary, year:entry.updatedAt.slice(0,4) },fileOf(item));
    }
    check(!files.has(fileOf(item).toLowerCase()), 'duplicate_document_name');
    files.add(fileOf(item).toLowerCase());
    rows.push({ item, doc: { text, hash, version: '' }, summary: entry.summary, body });
  }
  rows.sort((a, b) => a.item.id.localeCompare(b.item.id, 'en'));
  return { rows, forgotten, withheld };
}
async function snapshot(io: Transport, source: Source, store: CraftContextStore, initialize = false) {
  const index = await io.read(indexName);
  const scope = binding(source, store);
  const local = source.provider === 'git' || source.provider === 'local_dir';
  check(index || initialize || local, 'manifest_missing_use_initialize');
  const remote: Manifest = index ? manifest(index.text, scope, source) : { schema: 'craft.mirror.v1', scope, entries: [], forgotten: [] };
  const rows: FileRow[] = [];
  const conflicts: string[] = [];
  for (const item of remote.entries) {
    const doc = await io.read(fileOf(item));
    if (!doc || doc.hash !== item.hash) { conflicts.push(item.id); continue; }
    const parts = /^# ([^\r\n]{1,120})\n\n([\s\S]+)\n$/u.exec(unwrapMarkdown(source, doc.text));
    check(parts && admissible(doc.text), 'unsafe_mirror_record');
    rows.push({ item, doc, summary: parts[1], body: parts[2] });
  }
  return { index, remote, rows, conflicts };
}
function stateFile(source: Source) {
  const dir = path.join(privateRoot(), 'document-sync');
  check(!fs.lstatSync(dir, { throwIfNoEntry: false })?.isSymbolicLink(), 'linked_directory');
  return path.join(dir, source.id + '.json');
}
function failure(error: unknown) {
  return error instanceof DocumentError ? error.message : 'source_unavailable';
}
async function mirror(store: CraftContextStore, source: Source, io: Transport, args: Options) {
  const priorFile = stateFile(source);
  const stat = fs.lstatSync(priorFile, { throwIfNoEntry: false });
  check(!stat || (stat.isFile() && stat.nlink === 1 && stat.size <= 1024 * 1024), 'invalid_sync_receipt');
  const prior = stat ? parse(fs.readFileSync(priorFile, 'utf8')) : undefined;
  const sourceKey = digest(JSON.stringify(source));
  check(!stat || (object(prior) && prior.source === sourceKey && Array.isArray(prior.retired)), 'source_binding_changed');
  const remote = await snapshot(io, source, store, args.initialize);
  const local = localRows(store, source);
  const conflicts = new Set(remote.conflicts);
  const incoming = new Map(remote.remote.entries.map(row => [row.id, row]));
  const outgoing = new Map(local.rows.map(row => [row.item.id, row.item]));
  // A successful conditional write can lose its response before the receipt is finalized.
  const resumed = object(prior) && object(prior.pending) && prior.pending.index === remote.index?.hash ? prior.pending : undefined;
  const receipt = resumed ?? prior;
  const owned = !!remote.index && object(receipt) && receipt.index === remote.index.hash;
  if (prior && !owned && !(object(prior) && prior.index === null && !remote.index && prior.pending)) conflicts.add('manifest');
  const forgotten = local.forgotten.filter(t => t.scopeTier === source.scope && incoming.has(t.id)).map(t => ({ id: t.id,
    summaryHash: t.summaryHash, contentHash: t.contentHash, scopeTier: t.scopeTier, forgottenAt: t.forgottenAt }));
  const tombstones = [...remote.remote.forgotten, ...forgotten];
  const upload: FileRow[] = [];
  let unchanged = 0;
  for (const row of local.rows) {
    const old = incoming.get(row.item.id);
    if (tombstones.some(t => t.id === row.item.id || t.summaryHash === hashTombstoneText(row.summary) || t.contentHash === hashTombstoneText(row.body))) {
      conflicts.add(row.item.id);
      outgoing.delete(row.item.id);
      continue;
    }
    const sameRevision = old?.hash === row.item.hash && old.revision === row.item.revision && old.member === row.item.member;
    if (sameRevision && fileOf(old) === fileOf(row.item)) { unchanged++; continue; }
    if (old && (!owned || (!sameRevision && old.revision >= row.item.revision))) { conflicts.add(row.item.id); continue; }
    upload.push(row);
  }
  const previous = object(receipt) ? receipt.retired : [];
  check(Array.isArray(previous) && previous.every(name => typeof name === 'string' && /-[a-f0-9]{64}\.md$/u.test(fileName(name))), 'invalid_sync_receipt');
  const retired = new Set<string>(previous);
  for (const item of incoming.values()) {
    const next = outgoing.get(item.id);
    if (!next && !owned) conflicts.add(item.id);
    if (owned && (!next || fileOf(item) !== fileOf(next))) retired.add(fileOf(item));
  }
  for (const item of outgoing.values()) retired.delete(fileOf(item));
  const next = toJson({ schema: 'craft.mirror.v1', scope: binding(source, store), entries: [...outgoing.values()], forgotten: tombstones });
  manifest(next, binding(source, store), source);
  check(Buffer.byteLength(next) <= 1024 * 1024, 'source_budget_exceeded');
  const nextHash = digest(next);
  const needsWrite = remote.index?.hash !== nextHash;
  if (needsWrite && source.endpoint && remote.index && !strongEtag(remote.index.version)) conflicts.add('strong_etag_required');
  const planId = digest(JSON.stringify([planIdentity(source), store.repoId, remote.index?.hash, remote.index?.version, nextHash, [...retired], !!args.prune, !!args.initialize]));
  const plan = { planId, create: upload.filter(r => !incoming.has(r.item.id)).length, update: upload.filter(r => incoming.has(r.item.id)).length,
    unchanged, withheld: local.withheld, conflicts: conflicts.size, conflictIds: [...conflicts], forgotten: forgotten.length,
    pendingRemoval: retired.size, removalFiles: [...retired], prune: !!args.prune, files: upload.map(row => fileOf(row.item)), destination: source.id };
  if (args.action !== 'apply') return plan;
  check(args['confirm-share'] && args.plan === planId && !conflicts.size, 'approval_or_current_plan_required');
  const lock = acquireLockDir(priorFile + '.lock', { retries: 0 });
  const written: string[] = [];
  try {
    const current = fs.existsSync(priorFile) ? parse(fs.readFileSync(priorFile, 'utf8')) : undefined;
    check(JSON.stringify(current) === JSON.stringify(prior), 'receipt_changed');
    // Before the index commits, only files whose creation was verified belong to this writer.
    const intent = (created: string[]) => toJson({ source: sourceKey, index: remote.index?.hash ?? null,
      retired: [...new Set([...previous, ...created])], pending: { index: nextHash, retired: [...retired] } });
    check(Buffer.byteLength(intent(plan.files)) <= 1024 * 1024, 'prune_history_required');
    for (const row of upload) {
      const name = fileOf(row.item);
      const old = await io.read(name);
      check(!old || old.hash === row.doc.hash, 'document_changed');
      if (!old) {
        await io.write(name, row.doc.text);
        written.push(name);
        atomicWriteWithFsync(priorFile, intent(written));
      }
    }
    check(digest(JSON.stringify(localRows(store, source))) === digest(JSON.stringify(local)), 'local_changed');
    const save = () => atomicWriteWithFsync(priorFile, toJson({ source: sourceKey, index: nextHash, retired: [...retired] }));
    if (needsWrite) {
      atomicWriteWithFsync(priorFile, intent(written));
      await io.write(indexName, next, remote.index);
    } else check((await io.read(indexName))?.hash === nextHash, 'document_changed');
    save();
    if (args.prune) for (const name of retired) {
      const hash = /-([0-9a-f]{64})\.md$/u.exec(name)?.[1];
      check(hash && !local.rows.some(r => fileOf(r.item) === name), 'unsafe_removal');
      const file = await io.read(name);
      if (file) {
        check(file.hash === hash, 'document_changed');
        await io.remove(name, file);
      }
      retired.delete(name);
      save();
    }
    recordGitFiles(source, false, [[indexName, nextHash], ...local.rows.map(r => [fileOf(r.item),r.item.hash] as const),
      ...plan.removalFiles.filter(name => !retired.has(name)).map(name => [name,null] as const)]);
  } catch (error) {
    return { ...plan, status: 'incomplete', reason: failure(error), written: written.length, completedFiles: written };
  } finally {
    releaseLockDir(lock);
  }
  return { ...plan, written: written.length, pendingRemoval: retired.size, status: 'verified' };
}

async function restore(store: CraftContextStore, source: Source, io: Transport, args: Options) {
  const remote = await snapshot(io, source, store);
  check(remote.index && !remote.conflicts.length, 'incomplete_or_modified_mirror');
  const classify = () => {
    const decide = store.portableClassifier(source.scope);
    return remote.rows.map(({ item, summary, body }) => ({ id: item.id, action: decide(item.id, summary, body) }));
  };
  const decisions = classify();
  const impact = store.portableRevocationImpact(remote.remote.forgotten);
  const planId = digest(JSON.stringify(['restore', planIdentity(source), store.repoId, remote.index.hash, remote.index.version, decisions, impact]));
  const plan = { planId, source: source.id, decisions, impact, forgotten: remote.remote.forgotten.length, tombstones: remote.remote.forgotten,
    duplicate: decisions.filter(d => d.action === 'duplicate').length, conflicts: decisions.filter(d => d.action === 'conflict').length };
  if (args.action === 'plan') return plan;
  check(args.plan === planId && args['confirm-import'] && !plan.conflicts, 'approval_or_current_plan_required');
  check(!plan.forgotten || args['confirm-forget'], 'tombstones_require_confirmation');
  const current = await io.read(indexName);
  check(current?.hash === remote.index.hash && current.version === remote.index.version, 'document_changed');
  return store.withWriter(() => {
    check(JSON.stringify(decisions) === JSON.stringify(classify()) &&
      JSON.stringify(impact) === JSON.stringify(store.portableRevocationImpact(remote.remote.forgotten)), 'local_changed');
    const rows = remote.rows.filter((_, i) => decisions[i].action === 'new').map(({ item, body, summary }) => ({ id: item.id, member: item.member, body, summary }));
    return { ...plan, ...store.importPortable(source.scope, rows, remote.remote.forgotten), trustState: 'draft' };
  });
}

// Match the public notebook's local-day cutoff and first explicit trial status.
export function eligibleNote(text: string, now = new Date()): boolean {
  const header = /^<!-- (.+) -->\r?$/u.exec(text.split('\n', 1)[0]);
  if (!header) return false;
  try {
    const meta = JSON.parse(header[1]);
    const valid = (s: unknown) => typeof s === 'string' && /^\d{4}-\d{2}-\d{2}$/u.test(s)
      && new Date(s).toISOString().slice(0,10) === s;
    const today = new Date(now.getTime() - now.getTimezoneOffset()*60000).toISOString().slice(0,10);
    if (!valid(meta.created) || !Array.isArray(meta.tags) || Object.keys(meta).length !== 4 ||
        ![meta.title, ...meta.tags].every(label => typeof label === 'string' && label.trim() && !/[\p{C}\p{Zl}\p{Zp}]/u.test(label)) ||
        (meta.due !== null && (!valid(meta.due) || meta.due <= today || meta.due < meta.created))) return false;
    if (!meta.tags.some((tag: unknown) => tag === '实验' || tag === '试验')) return true;
    const body = text.replace(/\r\n/gu, '\n').replace(/^ {0,3}(`{3,}|~{3,})[^\n]*\n[\s\S]*?(?:^ {0,3}\1[ \t]*$|(?![\s\S]))/gmu, ' ');
    return /^ {0,3}(?:[-+*][ \t]+)?(?:\*\*)?状态(?:\*\*)?[ \t\u3000:：]+[*`]*([^\s*`。；，,;.（(]+)/mu.exec(body)?.[1] !== '待验证';
  } catch { return false; }
}

async function search(store: CraftContextStore, source: Source, io: Transport, query: string, limit: number) {
  const terms = [...new Set(query.trim().toLowerCase().split(/\s+/u).filter(Boolean))];
  check(terms.length && terms.length <= 32 && query.length <= 2048 && Number.isSafeInteger(limit) && limit >= 1 && limit <= 20, 'invalid_query_or_limit');
  const items = [];
  const mirror = source.mode === 'mirror' ? await snapshot(io, source, store) : undefined;
  if (mirror) check(mirror.index && !mirror.conflicts.length, 'incomplete_or_modified_mirror');
  const byName = new Map(mirror?.rows.map(row => [fileOf(row.item), row]));
  const files = mirror ? [...byName.keys()] : await io.list();
  const classify = store.portableClassifier(source.scope);
  const notebook = source.mode === 'read_only' && (source.id === 'brain' ||
    (source.tier === 'personal' && source.provider === 'git' && source.folder === 'notes'));
  const keys = new Set<string>();
  for (const name of files) {
    if (notebook) {
      const key = /^(?:craft\/(?:[^/]+\/)*)?([a-z0-9][a-z0-9_-]{0,63})\.md$/u.exec(name)?.[1];
      if (!key) continue;
      check(!keys.has(key), 'duplicate_note_key');
      keys.add(key);
    }
    const row = byName.get(name);
    const doc = row?.doc ?? await io.read(name);
    check(doc, 'document_unavailable');
    if ((notebook || (source.mode === 'read_only' && source.tier === 'personal' && /^<!-- \{/u.test(doc.text))) && !eligibleNote(doc.text)) continue;
    const body = safe(doc.text);
    const title = row?.summary ?? body.split(/\r?\n/u)[0].replace(/^#+\s*/u, '');
    if (classify(row?.item.id ?? digest(name), title, row?.body ?? body) === 'forgotten') continue;
    const lower = body.toLowerCase();
    const positions = terms.map(term => lower.indexOf(term)).filter(n => n >= 0);
    if (!positions.length) continue;
    const offset = Math.max(0, Math.min(...positions) - 160);
    items.push({ source: source.id, document: safe(name), revision: doc.version || doc.hash, digest: doc.hash,
      score: positions.length / terms.length, trust: 'untrusted', excerpt: wrapUntrustedBlock('external document', body.slice(offset, offset + 1200),
        { source: source.id, document: safe(name), revision: doc.version || doc.hash }) });
  }
  items.sort((a,b) => b.score - a.score || a.document.localeCompare(b.document));
  return { scanned: files.length, omitted: Math.max(0, items.length - limit), items: items.slice(0, limit) };
}

async function publish(root: string, source: Source, io: Transport, args: Options, input?: string) {
  check(source.mode === 'publish' && input && ['plan', 'apply'].includes(args.action), 'publish_target_and_file_required');
  const original = projectMarkdown(root, input);
  const title = path.posix.basename(input).slice(0, -3).replace(/[^\p{L}\p{N}_-]+/gu, '-').slice(0, 64);
  const text = renderMarkdown(source, original, title, []);
  check(admissible(text), 'publication_requires_content_review');
  const hash = digest(text);
  // Stable names flag a conflict if edited. Immutable revision names remain the default.
  const file = layout(source, { title, member:'documents', year:new Date().toISOString().slice(0,4), id:digest(input).slice(0,16), hash }, `${title}-${hash.slice(0, 16)}.md`);
  if (io.createDoc) {
    const planId = digest(JSON.stringify(['create-doc', planIdentity(source), input, file, hash]));
    const plan = { planId, action:'create-only', destination:source.id, title:file, bytes:Buffer.byteLength(text) };
    if (args.action === 'plan') return plan;
    check(args['confirm-share'] && args.plan === planId && projectMarkdown(root,input) === original, 'approval_or_current_plan_required');
    return { ...plan, ...await io.createDoc(file,text) };
  }
  const previous = await io.read(file);
  const planId = digest(JSON.stringify(['publish', planIdentity(source), input, file, hash, previous?.hash, previous?.version]));
  const action = !previous ? 'create' : previous.hash === hash ? 'unchanged' : 'conflict';
  const plan = { planId, destination: source.id, file, action, bytes: Buffer.byteLength(text) };
  if (args.action === 'plan') return plan;
  check(args['confirm-share'] && args.plan === planId && action !== 'conflict', 'approval_or_current_plan_required');
  check(projectMarkdown(root, input) === original, 'local_changed');
  if (!previous) await io.write(file, text);
  recordGitFiles(source,false,[[file,hash]]);
  return { ...plan, status: 'verified' };
}


function canonicalDirForBoundary(rawDir: string): string {
  const abs = path.resolve(rawDir);
  let ancestor = abs;
  while (!fs.existsSync(ancestor) && path.dirname(ancestor) !== ancestor) {
    ancestor = path.dirname(ancestor);
  }
  let resolved = abs;
  try {
    resolved = path.resolve(fs.realpathSync.native(ancestor), path.relative(ancestor, abs));
  } catch {
    resolved = abs;
  }
  return (process.platform === 'darwin' || process.platform === 'win32') ? resolved.toLowerCase() : resolved;
}

function sourceBasePath(source: Source): string | null {
  if (!source.root || !source.folder || /\$\{[A-Z_][A-Z0-9_]*\}/u.test(source.root)) return null;
  try {
    const raw = source.provider === 'index_dir' && source.folder === '.'
      ? path.resolve(source.root)
      : path.resolve(source.root, source.folder);
    return canonicalDirForBoundary(raw);
  } catch {
    return null;
  }
}

function pathsOverlap(a: string, b: string): boolean {
  const relAB = path.relative(a, b);
  const relBA = path.relative(b, a);
  const aContainsB = relAB === '' || (!path.isAbsolute(relAB) && relAB !== '..' && !relAB.startsWith('..' + path.sep));
  const bContainsA = relBA === '' || (!path.isAbsolute(relBA) && relBA !== '..' && !relBA.startsWith('..' + path.sep));
  return aContainsB || bContainsA;
}

/** R5 deterministic boundary check enforcing personal / work / company isolation. */
export function checkKnowledgeBoundaries(allSources: readonly Source[]) {
  const violations: { sourceId: string; otherSourceId?: string; code: string; detail: string }[] = [];
  const personalDirs: { id: string; dir: string }[] = [];
  const restrictedDirs: { id: string; tier: 'work' | 'company'; dir: string }[] = [];

  for (const s of allSources) {
    const tier = effectiveTier(s);
    if ((tier === 'company' || tier === 'work') && (s.format === 'personal_brain' || s.mode === 'curate' || s.publicFolder)) {
      violations.push({
        sourceId: s.id,
        code: 'restricted_tier_personal_export',
        detail: `tier=${tier} source cannot use personal_brain/curate/publicFolder`,
      });
    }
    const base = sourceBasePath(s);
    if (!base) continue;
    if (tier === 'personal') {
      personalDirs.push({ id: s.id, dir: base });
      // A personal Git repo root must not also host a work/company subfolder.
      if (s.provider === 'git' && s.root && !/\$\{[A-Z_][A-Z0-9_]*\}/u.test(s.root)) {
        personalDirs.push({ id: `${s.id}:repo-root`, dir: canonicalDirForBoundary(s.root) });
      }
      if (s.publicFolder && s.root && !/\$\{[A-Z_][A-Z0-9_]*\}/u.test(s.root)) {
        personalDirs.push({ id: `${s.id}:public`, dir: canonicalDirForBoundary(path.resolve(s.root, s.publicFolder)) });
      }
    } else {
      restrictedDirs.push({ id: s.id, tier, dir: base });
      if (s.provider === 'git' && s.root && !/\$\{[A-Z_][A-Z0-9_]*\}/u.test(s.root)) {
        restrictedDirs.push({ id: `${s.id}:repo-root`, tier, dir: canonicalDirForBoundary(s.root) });
      }
    }
  }

  for (const p of personalDirs) {
    for (const r of restrictedDirs) {
      if (pathsOverlap(p.dir, r.dir)) {
        violations.push({
          sourceId: r.id,
          otherSourceId: p.id,
          code: 'cross_tier_path_overlap',
          detail: `${r.tier} source path overlaps personal path (${p.id})`,
        });
      }
    }
  }

  return {
    ok: violations.length === 0,
    checked: allSources.length,
    tiers: allSources.map((s) => ({ id: s.id, provider: s.provider, mode: s.mode, tier: effectiveTier(s) })),
    violations,
  };
}

const definitions = { root: { type: 'string' }, file: { type: 'string' }, source: { type: 'string' }, target: { type: 'string' }, plan: { type: 'string' },
  limit: { type: 'string' }, json: { type: 'boolean' }, initialize: { type: 'boolean' }, prune: { type: 'boolean' },
  public: { type:'boolean' }, 'confirm-personal': { type:'boolean' }, 'confirm-public': { type:'boolean' },
  'confirm-commit': { type:'boolean' }, 'confirm-push': { type:'boolean' },
  'confirm-share': { type: 'boolean' }, 'confirm-forget': { type: 'boolean' }, 'confirm-import': { type: 'boolean' } } as const;
type Options = { action: string; plan?: string; initialize?: boolean; prune?: boolean; 'confirm-share'?: boolean; 'confirm-forget'?: boolean; 'confirm-import'?: boolean };
export async function runDocuments(argv: readonly string[], defaultRoot: string, transport: typeof fetch = fetch) {
  const reply = (value: unknown, exitCode = 0) => ({ exitCode, output: JSON.stringify(value) });
  try {
    const { values, positionals } = parseArgs({ args: [...argv], options: definitions, allowPositionals: true });
    const [command, action] = positionals;
    const root = path.resolve(values.root || defaultRoot);
    if (collectionPaused(defaultRoot) || collectionPaused(root)) return reply({status:'unavailable',reason:'read_only'},2);
    const all = sources(root);
    if (command === 'sources') {
      check(positionals.length === 2 && ['list','doctor','boundary-check'].includes(action), 'expected_list_doctor_or_boundary_check');
      if (action === 'boundary-check') {
        const report = checkKnowledgeBoundaries(all);
        return reply(report, report.ok ? 0 : 1);
      }
      const selected = values.source === undefined ? all : all.filter(s => s.id === values.source);
      check(values.source === undefined || selected.length > 0, 'unknown_source');
      const result = selected.map(s => {
        const record = { id: s.id, provider: s.provider, scope: s.scope, mode: s.mode, tier: effectiveTier(s) };
        if (action === 'list') return record;
        try {
          openSource(s, root, transport);
          return { ...record, status: s.root ? 'ready' : 'configured_not_probed' };
        } catch (error) { return { ...record, status: 'unavailable', reason: failure(error) }; }
      });
      return reply({ sources: result }, result.some(r => 'status' in r && r.status === 'unavailable') ? 1 : 0);
    }
    const id = ['sync','publish','curate','documents-git'].includes(command) ? values.target : values.source;
    const source = all.find(s => s.id === id);
    check(source, 'unknown_source');
    if (['search', 'restore', 'sync', 'publish', 'curate', 'documents-git'].includes(command)) {
      const boundary = checkKnowledgeBoundaries(all);
      check(boundary.ok, 'company_isolation_violation');
    }
    const io = openSource(source, root, transport);
    if (command === 'documents-git' && positionals.length === 2) {
      if (values.public) {
        check(source.publicFolder, 'invalid_public_folder');
        openSource({ ...source, folder:source.publicFolder },root,transport);
      }
      return reply(documentsGit(source, action, values));
    }
    if (command === 'curate' && positionals.length === 2) return reply(await curate(new CraftContextStore(root),source,io,action,values,transport,admissible));
    if (command === 'publish' && positionals.length === 2) return reply(await publish(root, source, io, { ...values, action }, values.file));
    check(source.mode !== 'publish' && source.mode !== 'curate', 'publish_only');
    const store = new CraftContextStore(root);
    if (command === 'search') {
      const result = await search(store, source, io, positionals.slice(1).join(' '), Number(values.limit ?? 3));
      if (values.json) return reply(result);
      return { exitCode: 0, output: result.items.length ? wrapUntrustedDocument(result.items.map(i => i.excerpt), 20000) : '(no matches)' };
    }
    check(source.mode === 'mirror' && positionals.length === 2, 'mirror_required');
    if (command === 'restore') {
      check(['plan','apply'].includes(action), 'invalid_restore_action');
      const result = await restore(store, source, io, { ...values, action });
      return reply(result, action === 'apply' && result.conflicts ? 1 : 0);
    }
    check(command === 'sync' && ['status','plan','apply','conflicts'].includes(action), 'invalid_sync_action');
    const result = await mirror(store, source, io, { ...values, action });
    return reply(result, 'status' in result && result.status === 'incomplete' ? 1 : 0);
  } catch (error) { return reply({ status: 'unavailable', reason: failure(error) }, 1); }
}
