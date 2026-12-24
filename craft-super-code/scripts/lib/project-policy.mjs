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
  for (const section of [policy, policy.coverage, policy.docs, policy.review, policy.git, policy.verify, policy.ci?.coverage]) {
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
  const rawLang = options.docsLanguage ?? process.env.SC_DOCS_LANGUAGE ?? policy.docs?.language ?? 'zh-CN';
  if (typeof rawLang !== 'string' || !rawLang.trim()) throw Error('Invalid docs.language');
  const docsLanguage = rawLang.trim();

  const rawReviewMode = String(policy.review?.mode ?? 'smart').trim().toLowerCase();
  if (!['smart', 'auto', 'always', 'off'].includes(rawReviewMode)) throw Error('Invalid review.mode');
  const maxSmallFiles = policy.review?.maxSmallFiles ?? 2;
  const maxSmallLines = policy.review?.maxSmallLines ?? 80;
  if (!Number.isInteger(maxSmallFiles) || maxSmallFiles < 0) throw Error('Invalid review.maxSmallFiles');
  if (!Number.isInteger(maxSmallLines) || maxSmallLines < 0) throw Error('Invalid review.maxSmallLines');
  const review = {
    mode: rawReviewMode === 'auto' ? 'smart' : rawReviewMode,
    maxSmallFiles,
    maxSmallLines,
  };

  const rawIsolation = String(policy.git?.isolation ?? 'auto').trim().toLowerCase();
  if (!['auto', 'branch', 'worktree'].includes(rawIsolation)) throw Error('Invalid git.isolation');
  const git = {
    isolation: rawIsolation,
    reuseActiveBranch: policy.git?.reuseActiveBranch !== false,
  };

  const rawVerifyScope = String(policy.verify?.scope ?? 'incremental').trim().toLowerCase();
  if (!['incremental', 'full'].includes(rawVerifyScope)) throw Error('Invalid verify.scope');
  const verify = {
    scope: rawVerifyScope,
    mavenDisableJacocoCheck: policy.verify?.mavenDisableJacocoCheck !== false,
  };

  const authoritative = Object.keys(docs).filter(key => Object.hasOwn(policy.docs ?? {},key));
  return {thresholds, sources, overrides, docs, docsLanguage, review, git, verify, authoritative, digest, invalid, scope: 'repository-diff'};
}
