import path from 'node:path';
import fs from 'node:fs';
import { execFileSync } from 'node:child_process';
import type { CraftContextStore, ContextMember } from './context-cli-store.ts';
import { check, digest, fileName, fileText, members, object, openSource, parse, planIdentity, plainPath, privateRoot,
  type Source, type Transport } from './document-transport.ts';
import { validInstant } from './memory-quality.ts';
import { recordGitFiles } from './document-git.ts';

type Fields = { title: string; member: string; id: string; year: string; hash: string };
export function layout(source: Source, fields: Fields, fallback: string) {
  const values: Record<string,string> = { ...fields, project: source.projectKey!,
    title: fields.title.replace(/[^\p{L}\p{N}_-]+/gu, '-').slice(0, 64) };
  const expand = (text: string) => text.replace(/\{(\w+)\}/gu, (_, key: string) => values[key]);
  const dir = source.directoryTemplate ? expand(source.directoryTemplate) + '/' : '';
  return fileName(dir + (source.fileTemplate ? expand(source.fileTemplate) : fallback));
}

export function renderMarkdown(source: Source, text: string, title: string, tags: readonly string[]) {
  if (source.format !== 'obsidian') return text;
  return `---\ntitle: ${JSON.stringify(title)}\ntags: ${JSON.stringify(tags)}\n---\n${text}`;
}
export function unwrapMarkdown(source: Source, text: string) {
  if (source.format !== 'obsidian') return text;
  const match = /^---\ntitle: ([^\n]+)\ntags: ([^\n]+)\n---\n/u.exec(text);
  check(match && typeof parse(match[1]) === 'string' && Array.isArray(parse(match[2])), 'invalid_frontmatter');
  return text.slice(match[0].length);
}

export function eligibleNotes(store: CraftContextStore, source: Source) {
  const snapshot = store.portableNotes(source.scope);
  const notes = snapshot.notes.filter(({ entry }) => {
    if (!source.include.includes(entry.member) || (source.ids && !source.ids.includes(entry.id)) ||
      (source.tags && !source.tags.some(tag => entry.tags.includes(tag))) ||
      (source.requireUserConfirmation && !entry.evidenceRefs?.some(e => e.kind === 'user_confirmed'))) return false;
    if (!source.minVerifiedTasks) return true;
    const quality = store.quality(entry.id, entry.revision);
    return quality && !quality.truncatedLog && quality.failed === 0 && quality.verifiedPass >= source.minVerifiedTasks;
  });
  return { notes, forgotten: snapshot.forgotten };
}

type Curation = { key: string; title: string; created: string; due?: string | null; tags: string[]; member: ContextMember;
  judgment: string; source: string; counterexample: string; review: string; entryId?: string; revision?: number };
type Selection = { file?: string; public?: boolean; plan?: string; 'confirm-personal'?: boolean; 'confirm-public'?: boolean };
function reviewedInput(root: string, file: string | undefined) {
  check(file && /^[\w-]{1,80}\.json$/u.test(file), 'private_curation_file_required');
  const location = plainPath(path.join(privateRoot(), 'curation', file));
  const relative = path.relative(fs.realpathSync.native(root), fs.realpathSync.native(location));
  check(path.isAbsolute(relative) || relative.startsWith('..' + path.sep), 'private_curation_file_required');
  const raw = parse(fileText(location)!);
  check(object(raw) && Object.keys(raw).every(k => ['key','title','created','due','tags','member','judgment','source','counterexample','review','entryId','revision'].includes(k)), 'invalid_curation_fields');
  const row = raw as Curation;
  const date = (value: string) => validInstant(value) && value.length === 10;
  check(typeof row.key === 'string' && /^[a-z0-9][a-z0-9_-]{0,63}$/u.test(row.key) && members.includes(row.member) && date(row.created)
    && (row.due == null || (date(row.due) && row.due >= row.created)) && Array.isArray(row.tags) && row.tags.length <= 16
    && [row.title, row.source, row.judgment, row.counterexample, row.review, ...row.tags].every(x => typeof x === 'string' && x.trim().length > 0
      && x.length < 4096 && !/[<>\p{C}\p{Zl}\p{Zp}]|(?:https?:\/\/)(?:localhost|127\.|10\.|192\.168\.|172\.(?:1[6-9]|2\d|3[01])\.|[^/\s]*@)|https?:\/\/\S+\?/iu.test(x)), 'invalid_personal_note');
  return row;
}

/** A Brain key spans one library's top level and its craft tree, not the rest of the library. */
function duplicateKey(source: Source, file: string, project: string, transport: typeof fetch) {
  const [library] = source.folder!.split('/');
  const key = path.posix.basename(file);
  if (fs.lstatSync(plainPath(path.join(source.root!, library, key)), { throwIfNoEntry: false })) return true;

  const folder = `${library}/craft`;
  // Recheck protected storage boundaries before widening a configured subfolder.
  if (source.folder !== folder) openSource({ ...source, folder }, project, transport);
  const base = path.join(source.root!, folder);
  if (!fs.lstatSync(base, { throwIfNoEntry: false })) return false;
  // Brain includes hidden directories. Inspect names only; no bodies or transport list quota.
  const pending = [base];
  const destination = path.join(source.root!, source.folder!, file);
  let visited = 0;
  while (pending.length) {
    const dir = plainPath(pending.pop()!);
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      check(++visited <= 4000, 'source_budget_exceeded');
      check(!entry.isSymbolicLink(), 'linked_directory');
      const next = path.join(dir, entry.name);
      if (entry.name === key && next !== destination) return true;
      if (entry.isDirectory()) pending.push(next);
    }
  }
  return false;
}

/** A reviewed rewrite is the only input to the personal notebook. No project body is copied. */
export async function curate(store: CraftContextStore, target: Source, draft: Transport, action: string, args: Selection,
  transport: typeof fetch, admissible: (text: string) => boolean) {
  check(target.mode === 'curate' && ['list','plan','apply'].includes(action), 'curation_target_required');
  const entries = () => eligibleNotes(store, target).notes;
  if (action === 'list') return { items: entries().map(({ entry }) => ({ id: entry.id, member: entry.member, revision: entry.revision,
    verifiedPass: store.quality(entry.id, entry.revision)?.verifiedPass })) };
  const row = reviewedInput(store.repoRoot, args.file);
  check(target.include.includes(row.member), 'excluded_member');
  const chosen = row.entryId !== undefined || row.revision !== undefined;
  const selection = () => entries().find(({entry}) => entry.id === row.entryId && entry.revision === row.revision && entry.member === row.member);
  const original = chosen ? selection() : undefined;
  if (chosen || target.tags || target.ids || target.minVerifiedTasks || target.requireUserConfirmation) {
    check(original && original.body.trim() !== row.judgment.trim() && original.entry.summary !== row.judgment, 'reviewed_revision_required');
  }
  const meta = { title: row.title, created: row.created, due: row.due ?? null, tags: row.tags };
  const text = `<!-- ${JSON.stringify(meta)} -->\n# ${row.title}\n\n${row.judgment}\n\n**来源**  ${row.source}\n\n**反例**  ${row.counterexample}\n\n**复查方法**  ${row.review}\n`;
  check(admissible(text), 'publication_requires_content_review');
  const hash = digest(text);
  const file = layout(target, { title:row.title, member:row.member, id:row.key, hash, year:row.created.slice(0,4) }, `${row.key}.md`);
  const isPublic = !!args.public;
  const source = isPublic ? { ...target, folder:target.publicFolder } : target;
  const git = (name:string) => execFileSync('git', ['-C',target.root!,'check-ignore','--no-index','--',name], {
    stdio:['ignore','pipe','pipe'], timeout:5000, env:Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^GIT_/iu.test(k))) });
  check(git(`${target.folder}/${file}`).length, 'draft_must_be_ignored');
  if (isPublic) check(target.publicFolder && (await draft.read(file))?.hash === hash, 'review_current_draft_first');
  const io = isPublic ? openSource(source, store.repoRoot, transport) : draft;
  const previous = await io.read(file);
  const duplicates = duplicateKey(source, file, store.repoRoot, transport);
  const status = duplicates || (previous && previous.hash !== hash) ? 'conflict' : previous ? 'unchanged' : 'create';
  const planId = digest(JSON.stringify(['curate',planIdentity(target),store.repoId, row, original?.entry.revision, original?.body, file, hash, previous?.hash, isPublic, status]));
  const plan = { planId, destination:target.id, folder:source.folder, file, public:isPublic, action:status, digest:hash, title:row.title };
  if (action === 'plan') return plan;
  check(args.plan === planId && args['confirm-personal'] && (!isPublic || args['confirm-public']) && status !== 'conflict', 'review_and_confirmation_required');
  check(JSON.stringify(reviewedInput(store.repoRoot, args.file)) === JSON.stringify(row) && (!chosen || selection()?.body === original?.body), 'local_changed');
  if (!previous) await io.write(file,text);
  if (isPublic) recordGitFiles(target,true,[[file,hash]]);
  return { ...plan, status:'verified', committed:false, pushed:false };
}
