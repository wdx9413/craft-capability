import { digest } from './worktree-snapshot.mjs';
import fs from 'node:fs';
import { computeTargetFingerprint } from './diff-fingerprint.mjs';
import { productStatus } from './delivery.mjs';
import { requireInput, safePath } from './tool-cli.mjs';
import { readTaskEvidence, readTaskState } from './task-state.mjs';

function inspect(root, repo) {
  const dir = safePath(root, repo.name);
  if (!fs.existsSync(`${dir}/.git`)) return { state: 'missing' };
  try {
    const fp = computeTargetFingerprint(dir);
    const status = productStatus(dir, repo.task, fp);
    const review = readTaskEvidence(dir, 'review', readTaskState(dir, { taskId: repo.task }));
    const ready = status.ready && status.stages.codeReview === 'pass' && review?.verdict === 'LGTM';
    return {
      state: ready ? 'accepted' : 'incomplete',
      stages: status.stages,
      head: fp.headSha,
      diff: fp.digest,
      verifiedAt: Date.parse(status.verification?.at),
      items: new Map(status.rows.map((row) => [row.item, row.qa?.evidence])),
    };
  } catch { return { state: 'unverified' }; }
}

// Explicit, direct child repositories only. No commands from the project description.
export function joint(root, plan) {
  const pending = plan?.repositories;
  requireInput(Array.isArray(pending) && pending.length >= 2 && pending.length <= 32, 'Expected 2–32 repositories');
  const names = new Set();
  const directories = new Set();
  for (const repo of pending) {
    requireInput(typeof repo?.name === 'string' && /^[\w-][\w.-]{0,99}$/u.test(repo.name) &&
      typeof repo.task === 'string' && /^[\w-][\w.-]{0,79}$/u.test(repo.task) &&
      Array.isArray(repo.needs) && !names.has(repo.name), 'Invalid or duplicate repository');
    names.add(repo.name);
    const directory = safePath(root, repo.name);
    if (!fs.existsSync(directory)) continue;
    const canonical = fs.realpathSync(directory);
    requireInput(!directories.has(canonical), 'Duplicate directory');
    directories.add(canonical);
  }
  requireInput(names.has(plan.contract?.repository) && typeof plan.contract.item === 'string' &&
    plan.contract.item.trim(), 'Expected a joint acceptance item');
  const results = new Map();
  const waves = [];
  while (results.size < pending.length) {
    const wave = pending.filter((r) => !results.has(r.name) && r.needs.every((name) => results.has(name)));
    requireInput(wave.length, 'Dependency cycle or missing dependency');
    waves.push(wave.map((r) => r.name));
    for (const repo of wave) {
      const info = inspect(root, repo);
      const blockedBy = repo.needs.filter((name) => {
        const upstream = results.get(name);
        return upstream.state !== 'accepted' || upstream.verifiedAt > info.verifiedAt;
      });
      if (blockedBy.length) info.state = 'blocked';
      results.set(repo.name, { ...info, blockedBy });
    }
  }
  const owner = results.get(plan.contract.repository);
  const repositories = [...results].map(([name, info]) => ({ name, ...info, items: undefined }));
  // A consumer that was verified before the producer must be rechecked.
  const binding = digest(JSON.stringify([plan.contract.repository, plan.contract.item,
    pending.map(({ name, task, needs }) => [name, task, needs]),
    repositories.map(({ name, head, diff, verifiedAt }) => [name, head, diff, verifiedAt])]));
  const evidence = owner.items?.get(plan.contract.item);
  const ready = repositories.every((info) => info.state === 'accepted' && info.verifiedAt <= owner.verifiedAt)
    && Boolean(evidence?.startsWith(`joint-${binding} `) && evidence.trim().length > binding.length + 6);
  return { ready, binding, waves, repositories, code: ready ? 0 : 3 };
}
