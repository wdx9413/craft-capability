import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';

export function projectPolicy(root, options = {}, previous, probe = false) {
  const file = path.join(root, '.super-code', 'policy.json');
  const raw = fs.existsSync(file) ? fs.readFileSync(file,'utf8') : '{}';
  let policy, invalid = false;
  try { policy = JSON.parse(raw); }
  catch {
    if (!probe) throw Error('Invalid JSON in .super-code/policy.json');
    invalid = true;
    policy = {};
  }
  const digest = createHash('sha256').update(raw).digest('hex');
  const thresholds = {}, sources = {}, overrides = {};
  for (const section of [policy, policy.coverage, policy.docs, policy.ci?.coverage]) {
    if (section !== undefined && (!section || typeof section !== 'object' || Array.isArray(section)))
      throw Error('Invalid project policy');
  }
  for (const key of ['lineThreshold','branchThreshold']) {
    const project = policy.coverage?.[key];
    const floor = policy.ci?.coverage?.[key];
    const task = options[key] ?? previous?.overrides?.[key];
    for (const value of [task,project,floor]) {
      if (value !== undefined && (!Number.isFinite(value) || value < 0 || value > 100))
        throw Error('Invalid coverage.' + key);
    }
    if (task !== undefined) overrides[key] = task;
    const requested = task ?? project ?? 100;
    thresholds[key] = Math.max(requested, floor ?? 0);
    sources[key] = floor > requested ? 'ci.coverage' : task !== undefined ? 'task' : project !== undefined ? '.super-code/policy.json' : 'default';
  }
  const docs = {domain:'docs/domain',architecture:'docs/architecture',adr:fs.existsSync(path.join(root,'docs/adr')) ? 'docs/adr' : 'docs/decisions',
    contracts:'docs/contracts',requirements:'docs/requirements',testing:'docs/testing',runbooks:'docs/runbooks',data:'docs/data'};
  for (const key of Object.keys(docs)) if (Object.hasOwn(policy.docs ?? {},key)) docs[key] = policy.docs[key];
  for (const dir of Object.values(docs)) {
    if (typeof dir !== 'string' || !dir.trim() || path.isAbsolute(dir) || dir.split(/[\\/]/).includes('..'))
      throw Error('Expected repository-relative docs paths');
  }
  const authoritative = Object.keys(docs).filter(key => Object.hasOwn(policy.docs ?? {},key));
  return {thresholds, sources, overrides, docs, authoritative, digest, invalid, scope: 'repository-diff'};
}
