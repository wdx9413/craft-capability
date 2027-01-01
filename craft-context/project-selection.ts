import { spawnSync } from 'node:child_process';
import { lstatSync, readFileSync, realpathSync } from 'node:fs';
import path from 'node:path';

// Later store operations also call Git. Never let inherited repository overrides
// resolve the index, events or verification receipts in a different worktree.
const gitOverrides = ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_COMMON_DIR', 'GIT_CEILING_DIRECTORIES',
  'GIT_DISCOVERY_ACROSS_FILESYSTEM', 'GIT_CONFIG_PARAMETERS', 'GIT_CONFIG_COUNT'];

function worktree(directory: string) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_')));
  const git = spawnSync('git', ['rev-parse', '--path-format=absolute', '--show-toplevel', '--git-common-dir', '--absolute-git-dir'],
    { cwd: directory, encoding: 'utf8', env: { ...env, LC_ALL: 'C' }, timeout: 1000, windowsHide: true });
  if (git.status === 128 && git.stderr.startsWith('fatal: not a git repository (')) return null;
  if (git.status !== 0) return;
  const paths = git.stdout.replace(/\r?\n$/u, '').split(/\r?\n/u);
  if (paths.length !== 3) return;
  const [root, common, admin] = paths.map((p) => realpathSync.native(p));
  if (directory !== root && !directory.startsWith(root + path.sep)) return;
  const marker = path.join(root, '.git');
  const stat = lstatSync(marker);
  if (stat.isDirectory() && admin === marker && common === marker) return { root, linked: false };
  // A copied .git file must not impersonate the worktree it points to.
  if (!stat.isFile() || path.dirname(admin) !== path.join(common, 'worktrees')) return;
  const backlink = path.join(admin, 'gitdir');
  const info = lstatSync(backlink);
  if (info.isFile() && info.size <= 4096 && realpathSync.native(readFileSync(backlink, 'utf8').trimEnd()) === marker) { return { root, linked: true }; }
}

// A host may select the current Git worktree, or one independent child of a
// non-Git workspace. Never infer a project from a sibling, prompt or repo file.
export function selectContextProject(directory: string, target?: string): string | undefined {
  if (!directory || gitOverrides.some((key) => process.env[key] !== undefined)) return;
  try {
    // Git for Windows expands 8.3 paths. Compare physical paths, but still reject a linked host target.
    const cwd = realpathSync.native(directory);
    const current = worktree(cwd);
    if (current === undefined) return;
    if (target === undefined) return current?.root ?? cwd;
    if (!path.isAbsolute(target) || realpathSync(target) !== target) return;
    const bound = realpathSync.native(target);
    if (current) return current.root === bound ? bound : undefined;
    if (path.dirname(bound) !== cwd) return;
    const child = worktree(bound);
    if (child?.root === bound && !child.linked) return bound;
  } catch { /* Unsafe or missing paths must never fall back to another project. */ }
}

// Keep directory-specific notes in scope when the caller is below the root.
export function projectSearchPath(root: string, directory: string) {
  const cwd = realpathSync.native(directory);
  return cwd.startsWith(root + path.sep) ? cwd : root;
}
