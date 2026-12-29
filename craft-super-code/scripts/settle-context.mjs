import fs from 'node:fs';
import path from 'node:path';
import { detectTraceHost } from 'craft-common-base/trace';
import { CraftContextStore, collectionPaused } from '../../craft-context/context-cli-store.ts';
import { selectContextProject } from '../../craft-context/project-selection.ts';
import { registry } from './lib/continuity.mjs';
import { digest, git } from './lib/worktree-snapshot.mjs';

// Stop and release have already verified the lease under the registry lock.
// A direct completion must independently verify the current lease.
export function settle(root, taskId, owner, managed, env = process.env) {
  if (collectionPaused(process.cwd()) || collectionPaused(root) ||
      (env.CRAFT_CTX_PRIVATE_DIRS && env.CRAFT_CTX_PRIVATE_DIRS !== process.env.CRAFT_CTX_PRIVATE_DIRS)) return 0;
  const cwd = fs.realpathSync(root);
  if (selectContextProject(cwd, env.CRAFT_CTX_HOOK_ROOT) !== cwd) return 0;
  const tasks = managed ? [managed] : registry(cwd).filter((row) => !row.archivedAt && row.worktreePath === cwd);
  if (tasks.length !== 1) return 0;
  const [task] = tasks;
  if (task.archivedAt || task.worktreePath !== cwd || (task.gateId && task.gateId !== taskId) ||
      task.lease?.key !== digest(String(owner)).slice(0, 24) ||
      !(Date.parse(task.lease.until) > Date.now()) || git(cwd, 'branch', '--show-current') !== task.branch) return 0;
  if (!managed && task.lease.host !== 'cli') {
    const hosts = [detectTraceHost(env), env.CLAUDE_SESSION_ID && 'claude',
      env.ANTIGRAVITY_CONVERSATION_ID && 'antigravity', (env.CODEX_THREAD_ID || env.CODEX_HOME) && 'codex'];
    if (hosts.some((host) => host && host !== 'cli' && host !== task.lease.host)) return 0;
  }
  const store = new CraftContextStore(cwd);
  const file = path.join(store.runtimeTmpDir(), 'task-gate.json');
  const info = fs.lstatSync(file, { throwIfNoEntry: false });
  if (!info?.isFile() || info.size > 512 * 1024) return 0;
  const gate = JSON.parse(fs.readFileSync(file, 'utf8'));
  // Acceptance or direct completion can precede the first checkpoint.
  if (gate.taskId !== taskId || gate.branch !== task.branch) return 0;
  if (!task.gateId && gate.deliveryStatus !== 'completed' &&
      !(gate.deliveryStatus === 'passed' && task.taskId === taskId)) return 0;
  return store.settleVerifications(taskId);
}
