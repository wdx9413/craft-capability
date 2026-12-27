import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';

export const coverageRisks = {
  critical: { lineThreshold: 100, branchThreshold: 100 },
  high: { lineThreshold: 95, branchThreshold: 90 },
  normal: { lineThreshold: 90, branchThreshold: 85 },
  low: { lineThreshold: 85, branchThreshold: 75 },
};

export const defaultTestStrategy = Object.freeze({
  maxRepairRounds: 2, maxRepairTokens: null, smallChangeLines: 20, smallChangeBranches: 5,
  requireBehaviorAssertions: true, mutationTesting: 'high-risk', detectRedundantTests: true, protectProductionCode: true,
});

function readStrategy(input) {
  const strategy = { ...defaultTestStrategy, ...input };
  for (const key of ['maxRepairRounds', 'maxRepairTokens', 'smallChangeLines', 'smallChangeBranches']) {
    const value = strategy[key];
    if (key === 'maxRepairTokens' && value === null) continue;
    if (!Number.isSafeInteger(value) || value < 0) throw Error(`Invalid testStrategy.${key}`);
  }
  for (const key of ['requireBehaviorAssertions', 'detectRedundantTests', 'protectProductionCode']) {
    if (typeof strategy[key] !== 'boolean') throw Error(`Invalid testStrategy.${key}`);
  }
  if (!['high-risk', 'always', 'off'].includes(strategy.mutationTesting)) throw Error('Invalid testStrategy.mutationTesting');
  return strategy;
}

const criticalPath = /\b(?:auth(?:n|z|entication|ori[sz](?:e|ation))?|oauth2?|permissions?|rbac|acl|access control|grants?|tenants?|isolation|rls|billing|payments?|pay|refunds?|wallets?|money|funds?|transfers?|ledger|payouts?|withdrawals?|balances?|delet(?:e|ion)s?|purge|erase|drop|truncate|outbound|egress|webhooks?|exports?|pii|exfiltration)\b|授权|鉴权|权限|租户|隔离|支付|退款|资金|转账|删除|外发|导出/iu;
const highPath = /\b(?:state machine|workflow|migrations?|schema|contracts?|security|secrets?|tokens?|guard|polic(?:y|ies))\b|状态机|迁移|核心契约/iu;

function stronger(left, right) {
  return (coverageRisks[left]?.lineThreshold ?? 0) >= (coverageRisks[right]?.lineThreshold ?? 0) ? left : right;
}

function resolveThresholds({ riskPolicy: policy, overrides }, risk) {
  const thresholds = {}, sources = {};
  for (const [key, standard] of Object.entries(coverageRisks.normal)) {
    const base = risk ? coverageRisks[risk][key] : overrides[key] ?? policy.project[key] ?? standard;
    const value = Math.max(base, overrides[key] ?? 0, policy.project[key] ?? 0, policy.floor[key] ?? 0);
    thresholds[key] = value;
    sources[key] = value === policy.floor[key] ? 'ci.coverage' : value === policy.project[key] ? '.super-code/policy.json'
      : value === overrides[key] ? 'task' : risk ? `risk.${risk}` : 'default';
  }
  return { thresholds, sources };
}

export function coverageForPath(config, file) {
  const normalized = file.replaceAll('\\', '/');
  const words = normalized.replace(/([A-Z])([A-Z][a-z])/gu, '$1 $2').replace(/([a-z\d])([A-Z])/gu, '$1 $2').replace(/[_-]/gu, ' ');
  const policy = config.riskPolicy;
  if (!policy) return { thresholds: config.thresholds, sources: config.sources };
  let risk = policy.risk;
  for (const [pattern, tier] of Object.entries(policy.paths)) {
    if (path.posix.matchesGlob(normalized, pattern)) risk = stronger(risk, tier);
  }
  if (criticalPath.test(words)) risk = 'critical';
  else if (highPath.test(words)) risk = stronger(risk, 'high');
  return { ...resolveThresholds(config, risk), risk: risk ?? 'normal' };
}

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
  const overrides = {};
  for (const section of [policy, policy.coverage, policy.docs, policy.review, policy.git, policy.verify, policy.ci?.coverage, policy.testStrategy]) {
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
  const testStrategy = readStrategy(policy.testStrategy);
  const { risk, paths = {}, ...project } = policy.coverage ?? {};
  const chosen = options.coverageRisk ?? previous?.overrides?.coverageRisk;
  if (!paths || typeof paths !== 'object' || Array.isArray(paths) || Object.keys(paths).some(pattern =>
    !pattern.trim() || pattern.startsWith('/') || pattern.includes('\\') || pattern.split('/').includes('..'))) throw Error('Invalid coverage.paths');
  for (const value of [risk, chosen, ...Object.values(paths)]) {
    if (value !== undefined && (typeof value !== 'string' || !Object.hasOwn(coverageRisks, value))) throw Error('Invalid coverage.risk');
  }
  if (chosen) overrides.coverageRisk = chosen;
  const riskPolicy = { risk: stronger(chosen, risk), paths, project, floor: policy.ci?.coverage ?? {} };
  const base = resolveThresholds({ riskPolicy, overrides }, riskPolicy.risk);
  return { ...base, overrides, docs, docsLanguage, review, git, verify, authoritative, digest, invalid,
    scope: 'repository-diff', riskPolicy, testStrategy };
}
