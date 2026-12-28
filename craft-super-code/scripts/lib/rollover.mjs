import fs from 'node:fs';
import path from 'node:path';
import { atomic, digest, directory } from './worktree-snapshot.mjs';
import { computeTargetFingerprint } from './diff-fingerprint.mjs';
import { checkOwner, currentTaskId, registry, transferLeases, observationFile, rolloverDir } from './continuity.mjs';
import { readTaskState } from './task-state.mjs';
import { resolveProjectAnchor } from '../../../shared/project-anchor.mjs';
import { safePath } from './tool-cli.mjs';

// One path policy for snapshot creation, the session pointer and ticket acceptance.
export function rolloverPath(root, selected) {
  if (/^\.tmp\/craft\/super-code-handoff\/[a-f0-9]{24}\/[a-f0-9-]{36}\.md$/u.test(selected)) {
    return safePath(root, selected);
  }
  const { dataRoot, worktreeDir } = resolveProjectAnchor(root);
  const base = path.join(worktreeDir, 'handoff');
  if (!path.isAbsolute(selected) || path.resolve(selected) !== selected || !/^[a-f0-9]{24}[/\\][a-f0-9-]{36}\.md$/u.test(path.relative(base, selected))) {
    throw Error('Unknown handoff location');
  }
  return safePath(dataRoot, selected);
}

export { rolloverDir };

export function sessionWorkspace(env, session, fallback, remember = false) {
  if (!session) return fallback;
  const dir = rolloverDir(env);
  const file = path.join(dir, digest(session) + '.workspace');
  if (fs.existsSync(file)) return fs.readFileSync(file, 'utf8');
  if (remember) {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    fs.writeFileSync(file, fs.realpathSync(fallback), { flag: 'wx', mode: 0o600 });
  }
  return fallback;
}

// Only inspect the active root and explicitly supplied task repositories.
export function inventory(roots, session) {
  return [...new Set(roots.map(r => fs.realpathSync(r)))].map(root => {
    const { ok, branch, headSha, digest: diff } = computeTargetFingerprint(root);
    if (!ok || !fs.existsSync(path.join(root, '.git'))) throw Error('Cannot verify repository: ' + root);
    checkOwner(root, session);
    const state = readTaskState(root);
    const taskId = currentTaskId(root, branch);
    const lease = taskId && registry(root).find(t => t.taskId === taskId)?.lease;
    // A foreign expired lease predating the snapshot is evidence only, never ours to give away.
    const foreign = lease && lease.key !== digest(session || '').slice(0, 24);
    if (foreign && !(Date.parse(lease.until) <= Date.now())) throw Error('Lease changed');
    return { root, branch, headSha, diff, taskId: foreign ? null : taskId,
      ...(foreign ? { readOnlyLease: digest(JSON.stringify([taskId, lease])) } : {}),
      gate: state.taskId, plan: state.task?.planHash, approved: state.effectiveApproved };
  });
}

function ticketFile(env, ticket) {
  if (!/^[a-f0-9-]{36}$/u.test(ticket)) throw Error('Invalid ticket');
  return path.join(directory(rolloverDir(env), 'tickets'), ticket + '.json');
}

export function issue(env, ticket, data) {
  atomic(ticketFile(env, ticket), JSON.stringify({ ...data, expires: Date.now() + 30 * 60_000 }));
}

export function ticketStatus(env, ticket) {
  const data = JSON.parse(fs.readFileSync(ticketFile(env, ticket), 'utf8'));
  const mode = data.consumed ? 'accepted' : data.expires <= Date.now() ? 'expired' : 'pending';
  return { exitCode: 0, ok: true, mode };
}

export function accept(env, ticket, cwd, owner, host) {
  const file = ticketFile(env, ticket);
  const lock = file + '.lock';
  fs.writeFileSync(lock, '', {flag:'wx',mode:0o600});
  try {
    const data = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (data.consumed || data.expires <= Date.now()) throw Error('Ticket consumed or expired');
    if (!owner || owner === data.sourceSession) throw Error('Requires a new session');
    if (fs.realpathSync(cwd) !== data.workspaceRoot) throw Error('Wrong workspace');
    const snapshot = rolloverPath(data.workspaceRoot, data.handoffPath);
    const stat = fs.lstatSync(snapshot);
    if (!stat.isFile() || stat.size > 512 * 1024 || digest(fs.readFileSync(snapshot)) !== data.hash)
      throw Error('Handoff changed');
    const validate = () => {
      const fresh = inventory(data.repositories.map(r => r.root), data.sourceSession);
      if (fresh.some((r,i) => r.readOnlyLease !== data.repositories[i].readOnlyLease)) throw Error('Lease changed');
      if (JSON.stringify(fresh) !== JSON.stringify(data.repositories)) throw Error('Repository changed');
    };
    transferLeases(data.repositories, data.sourceSession, owner, host, validate, () => {
      const added = [];
      try {
        for (const repo of data.repositories.filter(r => r.readOnlyLease)) {
          const marker = observationFile(env, owner, repo.root, repo.readOnlyLease);
          if (!fs.existsSync(marker)) {
            fs.writeFileSync(marker, '', {flag:'wx',mode:0o600});
            added.push(marker);
          }
        }
        atomic(file, JSON.stringify({ consumed: true }));
      } catch (error) {
        for (const marker of added) fs.rmSync(marker, {force:true});
        throw error;
      }
    });
    return { exitCode: 0, ok: true, mode: 'accepted', handoffPath: data.handoffPath,
      repositories: data.repositories, activeRoot: data.activeRoot };
  } finally { fs.unlinkSync(lock); }
}
