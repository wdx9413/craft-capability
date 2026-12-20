import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { directory, digest, git } from './worktree-snapshot.mjs';
import { requireInput } from './tool-cli.mjs';

// One local writer per declared resource in linked worktrees. Do not steal old locks.
export function withResources(root, resources, run) {
  if (!resources.length) return run();
  const common = fs.realpathSync(git(root, 'rev-parse', '--path-format=absolute', '--git-common-dir'));
  const locks = directory(directory(common, 'craft'), 'resources');
  const keys = new Set(resources.map((name) => digest(name.toLowerCase())));
  const held = [];
  const owner = JSON.stringify({ pid: process.pid, id: randomUUID() });
  try {
    for (const key of [...keys].sort()) {
      const file = path.join(locks, key);
      try {
        fs.writeFileSync(file, owner, { flag: 'wx', mode: 0o600 });
      } catch {
        throw new Error('Resource busy or unavailable. Inspect the owning worktree before retrying.');
      }
      held.push(file);
    }
    return run();
  } finally {
    for (const file of held) {
      requireInput(fs.lstatSync(file).isFile() && fs.readFileSync(file, 'utf8') === owner,
        'Resource lock owner changed');
      fs.unlinkSync(file);
    }
  }
}
