import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import type { ContextMember } from './context-cli-store.ts';
import { discoverDav, createTencent } from './remote-documents.ts';
import { listIndexedMarkdownPages } from './index-provider.ts';

export const members: ContextMember[] = ['knowledge', 'experience', 'memory', 'notes'];
export const maxDocs = 500;
const maxBytes = 1024 * 1024;
const maxTotal = 16 * maxBytes;
export const strongEtag = (version: string) => /^"[\x21\x23-\x7e\x80-\xff]+"$/u.test(version);
export function planIdentity(source: Source) {
  // A refreshed account or token requires a fresh preview. Never persist the credential.
  return digest(JSON.stringify([source, source.tokenEnv && credential(source.tokenEnv),
    source.provider === 'tencent_docs' && [credential(source.clientIdEnv!), credential(source.openIdEnv!)]]));
}
export const digest = (s: string) => createHash('sha256').update(s).digest('hex');
export class DocumentError extends Error {}
export function check(ok: unknown, code: string): asserts ok {
  if (!ok) throw new DocumentError(code);
}
export function object(x: unknown): x is Record<string, unknown> {
  return x !== null && typeof x === 'object' && !Array.isArray(x);
}
export function parse(text: string): unknown {
  try { return JSON.parse(text); } catch { throw new DocumentError('invalid_document_json'); }
}
export type KnowledgeTier = 'personal' | 'work' | 'company';
export type Source = {
  id: string; provider: 'local_dir' | 'index_dir' | 'git' | 'webdav' | 'http_object' | 'tencent_docs';
  mode: 'mirror' | 'read_only' | 'publish' | 'curate'; scope: 'local' | 'global'; include: ContextMember[];
  tier?: KnowledgeTier;
  format?: 'markdown' | 'obsidian' | 'personal_brain'; directoryTemplate?: string; fileTemplate?: string;
  tags?: string[]; ids?: string[]; minVerifiedTasks?: number; requireUserConfirmation?: boolean;
  publicFolder?: string; gitMode?: 'files' | 'diff' | 'commit' | 'push'; remote?: string; branch?: string;
  root?: string; folder?: string; projectRoot?: string; projectKey?: string;
  endpoint?: string; tokenEnv?: string; clientIdEnv?: string; openIdEnv?: string;
  files?: string[]; folderId?: string; discovery?: 'propfind' | 'sync-collection';
};
export type Document = { text: string; version: string; hash: string };
export type Transport = {
  createDoc?(title: string, text: string): Promise<{ document: string; version: string; status: string }>;
  read(name: string): Promise<Document | undefined>;
  list(): Promise<string[]>;
  write(name: string, text: string, previous?: Document): Promise<void>;
  remove(name: string, previous: Document): Promise<void>;
};
export const indexName = 'craft-index.json';
const idPattern = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/u;
const authPattern = /^CRAFT_DOC_[A-Z][A-Z0-9_]{0,88}$/u;
export function fileName(name: string) {
  check(typeof name === 'string' && name.length <= 440 && name.split('/').every(part => part && !part.startsWith('.') &&
    !/[\\:*?"<>|\p{Cc}]|[ .]$/u.test(part) && !/^(?:con|aux|prn|nul|lpt[1-9]|com[1-9])(?:\.|$)/iu.test(part)), 'unsafe_document_path');
  return name;
}
const ENV_VAR_REF_RE = /\$\{([A-Z_][A-Z0-9_]*)\}/gu;

export function expandPortablePath(location: string, env: Record<string, string | undefined> = process.env, { deferMissing = false } = {}): string {
  let value = String(location || '').trim();
  const home = env.HOME || env.USERPROFILE || os.homedir();
  if (value === '~') value = home;
  else if (value.startsWith('~/') || value.startsWith('~\\')) value = path.join(home, value.slice(2));
  value = value.replace(ENV_VAR_REF_RE, (match, key: string) => {
    const resolved = key === 'HOME' || key === 'USERPROFILE' ? home : env[key];
    if (typeof resolved === 'string' && resolved.trim().length > 0) return resolved.trim();
    if (deferMissing) return match;
    throw new DocumentError('unresolved_portable_path_env');
  });
  return value;
}

function isAbsoluteOrDeferredEnv(value: string): boolean {
  return path.isAbsolute(value) || /^\$\{[A-Z_][A-Z0-9_]*\}/u.test(value);
}

export function plainPath(location: string) {
  const expanded = expandPortablePath(location);
  check(path.isAbsolute(expanded) && !/^[\\/]{2}/u.test(expanded), 'absolute_path_required');
  let p = path.resolve(expanded);
  while (true) {
    check(!fs.lstatSync(p, { throwIfNoEntry: false })?.isSymbolicLink(), 'linked_directory');
    if (path.dirname(p) === p) break;
    p = path.dirname(p);
  }
  return path.resolve(expanded);
}
function within(base: string, child: string) {
  const rel = path.relative(base, child);
  return !path.isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + path.sep);
}
export function fileText(file: string): string | undefined {
  const stat = fs.lstatSync(file, { throwIfNoEntry: false });
  if (!stat) return undefined;
  check(stat.isFile() && stat.nlink === 1 && stat.size <= maxBytes, 'unsafe_or_oversized_document');
  const bytes = fs.readFileSync(file);
  check(bytes.length <= maxBytes && !bytes.includes(0), 'unsafe_or_oversized_document');
  return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
}
export function projectMarkdown(root: string, file: string) {
  check(/\.md$/iu.test(fileName(file)), 'markdown_required');
  const text = fileText(plainPath(path.join(fs.realpathSync.native(root), file)));
  check(text && text.trim(), 'empty_or_missing_markdown');
  return text;
}
export function privateRoot() {
  const data = process.env.CRAFT_DATA_DIR || path.join(os.homedir(), '.craft_data');
  return plainPath(data);
}
export function checkConfigOwner(stat: Pick<fs.Stats, 'mode' | 'uid'>, uid: number | undefined) {
  check(uid === undefined || (!(stat.mode & 0o077) && stat.uid === uid), 'private_source_config_required');
}
export function sources(project: string): Source[] {
  const config = plainPath(path.join(privateRoot(), 'config', 'context-sources.json'));
  const stat = fs.lstatSync(config, { throwIfNoEntry: false });
  if (!stat) return [];
  check(!within(fs.realpathSync.native(project), fs.realpathSync.native(config)), 'private_source_config_required');
  checkConfigOwner(stat, process.getuid?.());
  const raw = parse(fileText(config)!);
  check(object(raw) && Array.isArray(raw.sources) && raw.sources.length <= 32, 'invalid_sources');
  const seen = new Set<string>();
  return raw.sources.map((item: unknown) => {
    check(object(item) && Object.keys(item).every(k => ['id','provider','mode','scope','tier','include','root','folder','projectRoot','projectKey','endpoint','tokenEnv','clientIdEnv','openIdEnv','files',
      'format','directoryTemplate','fileTemplate','tags','ids','minVerifiedTasks','requireUserConfirmation','publicFolder','gitMode','remote','branch','folderId','discovery'].includes(k)), 'invalid_source_fields');
    const s = item as Source;
    check(typeof s.id === 'string' && idPattern.test(s.id) && !seen.has(s.id.toLowerCase()), 'invalid_or_duplicate_source_id');
    seen.add(s.id.toLowerCase());
    check(['global','local'].includes(s.scope) && ['read_only','mirror','publish','curate'].includes(s.mode), 'explicit_scope_and_mode_required');
    check(s.tier === undefined || ['personal', 'work', 'company'].includes(s.tier), 'invalid_knowledge_tier');
    // R5 hard isolation: work/company knowledge can never curate/publish into personal_brain or public folders.
    if (s.tier === 'company' || s.tier === 'work') {
      check(s.format !== 'personal_brain' && s.mode !== 'curate' && s.publicFolder === undefined, 'company_isolation_violation');
    }
    if (s.provider === 'index_dir') {
      check(s.mode === 'read_only', 'index_dir_read_only_required');
    }
    check(s.format === undefined || ['markdown','obsidian','personal_brain'].includes(s.format), 'unsupported_format');
    if (s.format === 'personal_brain' || s.mode === 'curate') {
      check(s.mode === 'curate' && s.format === 'personal_brain' && s.provider === 'git' && /^local\/craft(?:\/|$)/u.test(s.folder!) && !s.fileTemplate, 'personal_draft_required');
    }
    if (s.publicFolder !== undefined) check(s.mode === 'curate' && /^notes\/craft(?:\/|$)/u.test(fileName(s.publicFolder)), 'invalid_public_folder');
    if (s.directoryTemplate !== undefined) check(/^(?:\{(?:member|year|project)\})(?:\/\{(?:member|year|project)\}){0,2}$/u.test(fileName(s.directoryTemplate)), 'invalid_directory_template');
    if (s.fileTemplate !== undefined) check(typeof s.fileTemplate === 'string' && /^\{(?:title|member|id|hash)\}(?:[-_]\{(?:title|member|id|hash)\}){0,3}\.md$/u.test(s.fileTemplate)
      && (s.mode === 'publish' || (s.mode === 'mirror' && s.fileTemplate.endsWith('-{hash}.md'))), 'invalid_file_template');
    if (s.directoryTemplate?.includes('{project}')) check(!!s.projectKey, 'project_key_required');
    for (const values of [s.tags, s.ids]) if (values !== undefined) check(['mirror','curate'].includes(s.mode) && Array.isArray(values) && values.length && values.length <= maxDocs &&
      values.every(x => typeof x === 'string' && !!x.trim() && x.length <= 128 && !/\p{Cc}/u.test(x)), 'invalid_selection_filter');
    if (s.minVerifiedTasks !== undefined) check(Number.isSafeInteger(s.minVerifiedTasks) && s.minVerifiedTasks > 0 && ['mirror','curate'].includes(s.mode), 'invalid_evidence_threshold');
    if (s.requireUserConfirmation !== undefined) check(typeof s.requireUserConfirmation === 'boolean' && ['mirror','curate'].includes(s.mode), 'invalid_confirmation_filter');
    if (s.gitMode !== undefined) check(s.provider === 'git' && s.mode !== 'read_only' && ['files','diff','commit','push'].includes(s.gitMode), 'invalid_git_mode');
    if (s.gitMode === 'commit' || s.gitMode === 'push') check(typeof s.branch === 'string' && /^[a-zA-Z0-9][\w/-]{0,99}$/u.test(s.branch), 'git_branch_required');
    if (s.gitMode === 'push') check(typeof s.remote === 'string' && idPattern.test(s.remote), 'git_remote_required');
    if (s.mode === 'publish') check(s.scope === 'local', 'project_binding_required');
    if (s.scope === 'local' || s.projectRoot !== undefined) {
      check(typeof s.projectRoot === 'string', 'project_binding_required');
      s.projectRoot = expandPortablePath(s.projectRoot, process.env, { deferMissing: true });
      check(isAbsoluteOrDeferredEnv(s.projectRoot), 'project_binding_required');
    }
    if (s.projectKey !== undefined) check(typeof s.projectKey === 'string' && idPattern.test(s.projectKey), 'invalid_project_key');
    if (s.mode === 'mirror' || s.mode === 'curate') check(Array.isArray(s.include) && s.include.length && s.include.every(m => members.includes(m)), 'explicit_members_required');
    if (s.discovery !== undefined) check(s.provider === 'webdav' && s.mode === 'read_only' && !s.files &&
      ['propfind','sync-collection'].includes(s.discovery), 'invalid_discovery');
    if (s.folderId !== undefined) check(s.provider === 'tencent_docs' && s.mode === 'publish' && typeof s.folderId === 'string' && /^[\w$-]{1,180}$/u.test(s.folderId), 'invalid_folder_id');
    if (s.provider === 'local_dir' || s.provider === 'index_dir' || s.provider === 'git') {
      check(typeof s.root === 'string' && !!s.folder, 'absolute_root_and_folder_required');
      s.root = expandPortablePath(s.root, process.env, { deferMissing: true });
      check(isAbsoluteOrDeferredEnv(s.root), 'absolute_root_and_folder_required');
      if (!(s.provider === 'index_dir' && s.folder === '.')) fileName(s.folder);
    } else {
      check(['http_object','webdav','tencent_docs'].includes(s.provider), 'unsupported_provider');
      check(typeof s.tokenEnv === 'string' && authPattern.test(s.tokenEnv), 'invalid_credential_reference');
      if (s.provider === 'tencent_docs') {
        check((s.mode === 'read_only' || (s.mode === 'publish' && s.folderId && !s.directoryTemplate && !s.fileTemplate)) &&
          !s.endpoint && s.clientIdEnv && authPattern.test(s.clientIdEnv) && s.openIdEnv && authPattern.test(s.openIdEnv), 'tencent_read_only_or_create_only');
      } else {
        const url = new URL(s.endpoint!);
        check(url.protocol === 'https:' && !url.username && !url.password && !url.search && !url.hash, 'https_endpoint_required');
      }
      if (s.mode === 'read_only' && !s.discovery) check(Array.isArray(s.files) && s.files.length && s.files.length <= 64, 'explicit_documents_required');
    }
    if (s.files !== undefined) {
      check(s.mode === 'read_only' && Array.isArray(s.files) && s.files.length <= maxDocs && new Set(s.files).size === s.files.length, 'invalid_document_selection');
      for (const name of s.files) check(s.provider === 'tencent_docs' ? typeof name === 'string' && /^[\w$-]{1,180}$/u.test(name) : /\.md$/iu.test(fileName(name)), 'invalid_document_selection');
    }
    return s;
  });
}
function credential(key: string): string {
  const v = process.env[key];
  check(v && !/[\r\n]/u.test(v), 'credential_unavailable');
  return v;
}
export async function responseText(response: Response) {
  check(Number(response.headers.get('content-length')) <= maxBytes && response.body, 'invalid_or_oversized_response');
  const reader = response.body.getReader();
  const parts: Uint8Array[] = [];
  let bytes = 0;
  try {
    for (;;) {
      const row = await reader.read();
      if (row.done) break;
      bytes += row.value.length;
      check(bytes <= maxBytes, 'invalid_or_oversized_response');
      parts.push(row.value);
    }
  } finally { await reader.cancel(); }
  return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(Buffer.concat(parts));
}
export function tencentText(doc: unknown) {
  check(object(doc) && Number.isSafeInteger(doc.version) && object(doc.document), 'invalid_tencent_document');
  const lines: string[] = [];
  function visit(node: unknown, depth: number) {
    check(object(node) && depth <= 48, 'invalid_tencent_document');
    if (node.type === 'Text' && typeof node.text === 'string') lines.push(node.text);
    if (Array.isArray(node.children)) for (const item of node.children) visit(item, depth + 1);
    if (node.type === 'Paragraph') lines.push('\n');
  }
  visit(doc.document, 0);
  return { text: lines.join('').trim(), version: String(doc.version) };
}

export function effectiveTier(source: Source): 'personal' | 'work' | 'company' {
  if (source.tier) return source.tier;
  if (source.format === 'personal_brain' || source.mode === 'curate') return 'personal';
  return 'work';
}

/** A named source is resolved only from private configuration, never a project or document. */
export function openSource(source: Source, project: string, transport: typeof fetch): Transport {
  const current = fs.realpathSync.native(project);
  if (effectiveTier(source) !== 'personal') {
    check(source.projectRoot, 'project_binding_required');
    check(source.mode !== 'mirror' || source.scope === 'local', 'restricted_mirror_requires_local_scope');
  }
  if (source.projectRoot) check(fs.realpathSync.native(plainPath(source.projectRoot)) === current, 'wrong_project');
  let bytes = 0;
  const observed = (text: string, version = '') => {
    bytes += Buffer.byteLength(text);
    check(bytes <= maxTotal, 'source_budget_exceeded');
    return { text, version, hash: digest(text) };
  };
  if (source.provider === 'local_dir' || source.provider === 'index_dir' || source.provider === 'git') {
    const root = fs.realpathSync.native(plainPath(source.root!));
    const base = source.provider === 'index_dir' && source.folder === '.' ? root : plainPath(path.join(root, source.folder!));
    const protectedDirs = [current, privateRoot()];
    if (process.env.CRAFT_CTX_GLOBAL_DIR) protectedDirs.push(plainPath(process.env.CRAFT_CTX_GLOBAL_DIR));
    for (const dir of protectedDirs) {
      const own = fs.existsSync(dir) ? fs.realpathSync.native(dir) : dir;
      check(!within(own, base) && !within(base, own), 'overlapping_storage');
    }
    if (fs.existsSync(base)) check(fs.statSync(base).isDirectory(), 'directory_required');
    check(fs.statSync(root).isDirectory(), 'directory_required');
    if (source.provider === 'git') {
      const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith('GIT_')));
      const top = execFileSync('git', ['-C', root, 'rev-parse', '--show-toplevel'], { encoding: 'utf8', timeout: 5000, env, stdio: ['ignore','pipe','pipe'] });
      check(fs.realpathSync.native(top.trim()) === root, 'git_worktree_root_required');
    }
    const location = (name: string) => plainPath(path.join(base, fileName(name)));
    const validate = (name: string, previous?: Document) => {
      const file = location(name);
      const old = fileText(file);
      check(old === undefined ? !previous : previous?.hash === digest(old), 'document_changed');
      return file;
    };
    return {
      async read(name) {
        const data = fileText(location(name));
        return data === undefined ? undefined : observed(data);
      },
      async list() {
        if (source.provider === 'index_dir') {
          try {
            return listIndexedMarkdownPages(base);
          } catch (err) {
            throw new DocumentError(err instanceof Error ? err.message : 'invalid_index_directory');
          }
        }
        if (source.files) return source.files;
        const files: string[] = [];
        let visited = 0;
        function walk(folder: string, prefix: string) {
          for (const entry of fs.readdirSync(folder, { withFileTypes: true })) {
            check(++visited <= 4000, 'source_budget_exceeded');
            if (entry.name.startsWith('.') || entry.isSymbolicLink()) continue;
            const name = fileName(prefix + entry.name);
            if (entry.isDirectory()) walk(location(name), name + '/');
            if (entry.isFile() && /\.md$/iu.test(name)) files.push(name);
            check(files.length <= maxDocs, 'source_budget_exceeded');
          }
        }
        walk(base, '');
        return files.sort();
      },
      async write(name, text, previous) {
        check(source.provider !== 'index_dir', 'write_not_permitted');
        check((source.mode === 'mirror' || (['publish','curate'].includes(source.mode) && !previous)) && Buffer.byteLength(text) <= maxBytes, 'write_not_permitted');
        const file = validate(name, previous);
        fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
        const tmp = plainPath(path.join(path.dirname(file), `pending-${randomUUID()}`));
        fs.writeFileSync(tmp, text, { flag: 'wx', flush: true, mode: 0o600 });
        try {
          validate(name, previous);
          if (previous) fs.renameSync(tmp, file);
          else fs.linkSync(tmp, file);
        } finally { fs.rmSync(tmp, { force: true }); }
        check(fileText(file) === text, 'document_readback_failed');
      },
      async remove(name, previous) {
        check(source.mode === 'mirror', 'write_not_permitted');
        fs.unlinkSync(validate(name, previous));
      },
    };
  }
  const tencent = source.provider === 'tencent_docs';
  const auth = credential(source.tokenEnv!);
  const headers: Record<string,string> = tencent ? {
    'Access-Token': auth, 'Client-Id': credential(source.clientIdEnv!), 'Open-Id': credential(source.openIdEnv!),
  } : { Authorization: `Bearer ${auth}` };
  const deadline = AbortSignal.timeout(45_000);
  const request = async (url: string, method: string, extra: Record<string,string> = {}, body?: string) => {
    const res = await transport(url, { method, headers: { ...headers, ...extra }, body, redirect: 'error',
      signal: AbortSignal.any([deadline, AbortSignal.timeout(8000)]) });
    if (res.status !== 404 && !res.ok) throw new DocumentError(`source_http_${res.status}`);
    return res;
  };
  const url = (name: string) => source.endpoint!.replace(/\/+$/u, '') + '/' + fileName(name).split('/').map(encodeURIComponent).join('/');
  const condition = (previous?: Document): Record<string,string> => {
    check(!tencent && (source.mode === 'mirror' || (source.mode === 'publish' && !previous)), 'write_not_permitted');
    if (!previous) return { 'If-None-Match': '*' };
    check(strongEtag(previous.version), 'strong_etag_required');
    return { 'If-Match': previous.version };
  };
  return {
    ...(tencent && source.mode === 'publish' ? { createDoc: (title:string, text:string) =>
      createTencent(source, headers, title, text, request) } : {}),
    async list() { return source.discovery ? discoverDav(source,request) : source.files!; },
    async read(name) {
      if (tencent) {
        const id = encodeURIComponent(name);
        const access = await request(`https://docs.qq.com/openapi/drive/v2/files/${id}/access`, 'GET');
        check(access.ok, 'permission_unavailable');
        const raw = parse(await responseText(access));
        check(object(raw) && raw.ret === 0 && (object(raw.data) ? raw.data : raw).readEnable === true, 'access_denied');
        const response = await request(`https://docs.qq.com/openapi/doc/v3/${id}`, 'GET');
        check(response.ok, 'document_unavailable');
        const content = tencentText(parse(await responseText(response)));
        return observed(content.text, content.version);
      }
      const response = await request(url(name), 'GET');
      if (response.status === 404) return undefined;
      check(response.status === 200 && !response.headers.has('content-range'), 'partial_response');
      return observed(await responseText(response), response.headers.get('etag') ?? '');
    },
    async write(name, text, previous) {
      check(Buffer.byteLength(text) <= maxBytes, 'source_budget_exceeded');
      const res = await request(url(name), 'PUT', { ...condition(previous), 'Content-Type': name === indexName ? 'application/json' : 'text/markdown; charset=utf-8' }, text);
      check(res.ok && (await this.read(name))?.hash === digest(text), 'document_readback_failed');
    },
    async remove(name, previous) {
      const res = await request(url(name), 'DELETE', condition(previous));
      check(res.ok && !(await this.read(name)), 'delete_unverified');
    },
  };
}
