import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { acquireLockDir, atomicWriteWithFsync, releaseLockDir } from './fs-lock.ts';
import { check, digest, fileName, fileText, object, parse, plainPath, privateRoot, type Source } from './document-transport.ts';

type FileRecord = readonly [string, string | null];
type GitOptions = { plan?: string; public?: boolean; 'confirm-commit'?: boolean; 'confirm-push'?: boolean };

function registry(source: Source, published: boolean) {
  const folder = published ? source.publicFolder! : source.folder!;
  const identity = digest(JSON.stringify([source,folder]));
  const file = plainPath(path.join(privateRoot(), 'document-sync', `git-${identity}.json`));
  const data = fileText(file);
  const saved = data ? parse(data) : {};
  check(object(saved), 'invalid_git_receipt');
  const entries = new Map<string,string|null>();
  for (const [name, hash] of Object.entries(saved)) {
    check(fileName(name) && (hash === null || (typeof hash === 'string' && /^[a-f0-9]{64}$/u.test(hash))), 'invalid_git_receipt');
    entries.set(name, hash);
  }
  return { folder, identity, file, entries };
}

export function recordGitFiles(source: Source, published: boolean, files: readonly FileRecord[]) {
  if (!source.gitMode || source.gitMode === 'files') return;
  const lock = acquireLockDir(registry(source,published).file + '.lock');
  try {
    const { entries, file } = registry(source,published);
    for (const [name,hash] of files) entries.set(name,hash);
    const data = JSON.stringify(Object.fromEntries(entries));
    check(Buffer.byteLength(data) <= 1024 * 1024, 'git_receipt_limit');
    atomicWriteWithFsync(file,data);
  } finally { releaseLockDir(lock); }
}

/** The private receipt binds a reviewed file set. Neither a note nor a repository can add paths. */
export function documentsGit(source: Source, action: string, args: GitOptions) {
  check(source.provider === 'git' && source.gitMode && source.gitMode !== 'files' && ['diff','commit','push'].includes(action), 'git_not_enabled');
  check(source.mode !== 'curate' || args.public, 'drafts_never_committed');
  const { folder, identity, file, entries } = registry(source,!!args.public);
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(GIT_|CRAFT_DOC_)/iu.test(k)));
  const git = (...argv:string[]) => execFileSync('git',['--literal-pathspecs','--no-replace-objects','-C',source.root!,...argv],{
    env:{...env,GIT_TERMINAL_PROMPT:'0',GIT_NO_LAZY_FETCH:'1'},stdio:['ignore','pipe','pipe'],timeout:30000,maxBuffer:4*1024*1024,encoding:'utf8',windowsHide:true,
  }).trimEnd();
  const branch = git('symbolic-ref','--short','HEAD');
  check(!source.branch || branch === source.branch,'git_branch_mismatch');
  const head = git('rev-parse','--verify','HEAD^{commit}');
  const staged = () => git('diff','--cached','--name-only','-z','--no-renames','--').split('\0').filter(Boolean).sort();
  check(!staged().length,'git_staged_changes');
  const changed = new Set([...git('diff','--no-ext-diff','--no-renames','--name-only','-z','HEAD','--',folder).split('\0'),
    ...git('ls-files','--others','--exclude-standard','-z','--',folder).split('\0')].filter(Boolean));
  const pending: FileRecord[] = [];
  for (const [name,expected] of entries) {
    const rel = `${folder}/${name}`;
    if (!changed.delete(rel)) continue;
    const text = fileText(plainPath(path.join(source.root!,rel)));
    check((text === undefined ? null : digest(text)) === expected,'git_content_changed');
    pending.push([rel,expected]);
  }
  const files = pending.map(([rel]) => rel).sort();
  const planId = digest(JSON.stringify(['commit',identity,branch,head,pending]));
  const receipt = plainPath(file + '.commit');
  const last = fileText(receipt);
  const prior = last ? parse(last) : null;
  let pushPlanId: string | undefined;
  if (source.gitMode === 'push' && object(prior) && prior.commit === head && !files.length) {
    const urls = git('remote','get-url','--push','--all',source.remote!).split(/\r?\n/u);
    check(urls.length === 1 && !urls[0].startsWith('-') && !urls[0].includes('::'), 'expected_single_remote');
    const upstream = git('rev-parse','--verify',`refs/remotes/${source.remote}/${branch}^{commit}`);
    if (upstream !== head) {
      check(prior.parent === upstream && git('rev-list','--parents','-n','1',head) === `${head} ${upstream}`, 'git_unreviewed_history');
      pushPlanId = digest(JSON.stringify(['push',identity,branch,head,upstream,urls]));
    }
  }
  const summary = { branch, head, files, changes:pending.map(([file,hash])=>({ file,hash,action: hash ? 'write' : 'delete' })),
    unrelated:changed.size, planId, pushPlanId, remote:source.remote };
  if (action === 'diff') return summary;
  if (action === 'push') {
    check(pushPlanId && args['confirm-push'] && args.plan === pushPlanId,'push_confirmation_required');
    // Only a direct child of the reviewed remote tip can reach this point. Pin the parent on
    // the server too, so a concurrent deletion or rollback cannot resurrect withdrawn history.
    const parent = git('rev-parse','--verify',`${head}^`);
    git('push','--porcelain','--atomic','--no-follow-tags','--recurse-submodules=no',
      `--force-with-lease=refs/heads/${branch}:${parent}`,source.remote!,`${head}:refs/heads/${branch}`);
    check(git('rev-parse','--verify',`refs/remotes/${source.remote}/${branch}^{commit}`) === head, 'push_not_verified');
    return { ...summary, pushed:true };
  }
  check(source.gitMode !== 'diff' && files.length && args['confirm-commit'] && args.plan === planId, 'commit_confirmation_required');
  git('add','--',...files);
  check(JSON.stringify(staged()) === JSON.stringify(files) && git('rev-parse','HEAD') === head,'git_index_changed');
  for (const [rel,expected] of pending) {
    if (expected !== null) {
      const raw = execFileSync('git',['-C',source.root!,'show',`:${rel}`], {env,stdio:['ignore','pipe','pipe'],timeout:5000,maxBuffer:1024*1024});
      check(digest(raw.toString('utf8')) === expected,'git_index_changed');
    }
  }
  const tree = git('write-tree');
  git('commit','--only','-m',`Update reviewed documents for ${source.id}`,'--',...files);
  const commit = git('rev-parse','HEAD');
  check(git('rev-parse','HEAD^{tree}') === tree && git('rev-list','--parents','-n','1',commit) === `${commit} ${head}`,'unexpected_commit');
  atomicWriteWithFsync(receipt,JSON.stringify({commit,parent:head}));
  return { ...summary, commit, pushed:false };
}
