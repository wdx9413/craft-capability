import { rememberRetrospective } from '../../../craft-context/verification-receipts.ts';
import { missingDocuments, documentImpact, substantive, relevantDocument } from './document-impact.mjs';
import { localProof, provenTests } from './progress.mjs';
import { classifyChangedFiles } from './diff-fingerprint.mjs';
import { testPath } from './evidence-integrity.mjs';
import { coverageForPath } from './project-policy.mjs';
import { suggest, organize, schedule, assess, testSnapshot } from './delivery-plan.mjs';
// Native checks keep their own receipts. Semantic work is dispatched to the host.
import fs from 'node:fs';
import path from 'node:path';
import { atomic, digest, git, sensitive } from './worktree-snapshot.mjs';
import { requireInput, safePath, safeRuntimePath } from './tool-cli.mjs';

const criteria = {
  requirements: ['用户目标与成功指标', '非目标与约束', '正常路径和异常场景'],
  model: ['领域术语与已有定义', '业务不变量与边界'],
  design: ['用户路径与可观察结果', '备选方案及取舍', '兼容性与失败恢复'],
  design_review: ['独立复述目标', '反例与遗漏检查', '阻塞项关闭依据'],
  outcomes: ['可独立验收的切片', '依赖顺序和回归范围'],
  implement: ['先观察失败', '最小实现与回归'],
  verify: ['实际项目命令和断言有效性'],
  coverage: ['增量单元测试行、分支分别达到计划阈值'],
  review: ['当前增量独立评审通过'],
  audit: ['分支基线与范围', '风险与异常路径', '可维护性与依赖方向', '阻塞项关闭依据'],
  documentation: ['按变更说明文档影响或无需更新的理由', '核对权威来源、代码、回归结果与受影响的历史知识'],
  qa: ['独立验收每个场景及可观察结果'],
  retro: ['问题或无异常的证据', '根因与反例', '预防措施或无需沉淀的依据'],
  learn: ['适用范围', '复验方式', '失效条件'],
  acceptance_gate: ['验收项全部通过且证据仍有效'],
};
const titles = {
  requirements: '需求说明',
  model: '业务模型',
  design: '技术方案',
  design_review: '方案评审',
  outcomes: '实施计划',
  implement: '编码实现',
  verify: '测试验证',
  coverage: '增量覆盖率',
  review: '代码评审',
  audit: '分支审计',
  documentation: '文档维护',
  qa: '独立验收',
  retro: '复盘',
  learn: '经验沉淀',
  acceptance_gate: '整体验收',
};
const native = new Set(['implement', 'verify', 'coverage', 'review', 'qa', 'acceptance_gate']);
const independent = new Set(['audit', 'design_review']);
const hash = (value) => digest(JSON.stringify(value));
const docs = /\.(?:mdx?|rst|adoc|txt)$/iu;
export function lifecyclePlan(checks, files) {
  const high = checks.some((c) => ['接口兼容', '状态与并发', '安全边界', '调用方回归'].includes(c));
  const light = !high && files.length > 0 && files.every((f) => /\.(?:mdx?|rst|adoc|css|scss)$/iu.test(f));
  const stages = [
    ...light ? [] : ['requirements', ...high ? ['model', 'design', 'design_review', 'outcomes'] : ['design', 'outcomes']],
    'implement', 'verify', 'coverage', 'review', ...high ? ['audit'] : [],
    'documentation', 'qa', 'retro', 'learn', 'acceptance_gate',
  ];
  return stages.map((stage) => ({ stage,
    title: titles[stage],
    criteria: criteria[stage],
    independent: independent.has(stage),
    native: native.has(stage),
    conditional: stage === 'learn' || (stage === 'retro' && !high) }));
}

function read(root, file) {
  const target = safePath(root, file);
  const stat = fs.lstatSync(target, { throwIfNoEntry: false });
  if (!stat) return {};
  requireInput(stat.isFile() && stat.size <= 262144, 'Invalid stage evidence');
  return JSON.parse(fs.readFileSync(target, 'utf8'));
}

const planning = ['requirements', 'design', 'outcomes'];
const standardChecks = ['验证', '增量覆盖率', '独立评审', '产品验收'];
// A low coverage tier alone does not rule out a sensitive path or acceptance condition.
const riskSignal = /(?:^|[^a-z\d])(?:auth|security|crypto|secret|token|permission|rbac|acl|payment|billing|sql|ddl|migration|schema|hook|guard|policy|prisma|dbproxy|tenant|concurren|read[-_ ]only)|权限|鉴权|授权|认证|租户|隐私|敏感|资金|支付|退款|迁移|状态机|并发|只读|禁止写入/iu;
function concrete(value) {
  if (typeof value !== 'string' || value.length > 500) return false;
  const text = value.replace(/\[L[0-5]\]/giu, '').trim();
  return text.length >= 4 && !sensitive(value) && !riskSignal.test(value) &&
    !/^(?:todo|tbd|none|pass|passed|skip|done|ok|通过|待补充|符合预期|已完成)?$/iu.test(text.replace(/[\s\p{P}\p{S}]/gu, ''));
}

// Recheck the actual workspace on each inspection. Untracked files are absent from numstat.
function smallWorkspace(root, fp, limit) {
  if (fp.clean) return true;
  let lines = 0;
  const pending = new Set(fp.files);
  for (const row of git(root, 'diff', '--numstat', '--no-renames', '-z', fp.baseSha, '--').split('\0')) {
    if (!row) continue;
    const match = /^(\d+)\t(\d+)\t(.+)$/u.exec(row);
    if (!match || !pending.delete(match[3])) return false;
    lines += Number(match[1]) + Number(match[2]);
  }
  for (const file of fp.untrackedHashed) {
    if (!pending.delete(file)) return false;
    const text = fs.readFileSync(safePath(root, file), 'utf8');
    if (text) lines += text.split('\n', limit + 2).length - Number(text.endsWith('\n'));
  }
  return !pending.size && lines > 0 && lines <= limit;
}

function canReusePlan(root, task, fp, saved) {
  const { configuration, scopeFiles: files, planSummary, acceptanceItems, checks } = task;
  if (task.mode !== 'auto' || task.strictLifecycle !== false || process.env.SC_STRICT_LIFECYCLE === '1' ||
      task.requirementsBaseline || planning.some(stage => Object.hasOwn(saved, stage)) ||
      task.gate !== 'plan' || task.action !== 'IMPLEMENT' || task.approved !== true ||
      !task.planHash || task.planHash !== task.approvedPlanHash) return false;
  if (checks.length !== standardChecks.length || !standardChecks.every(check => checks.includes(check)) ||
      task.constraints?.some(rule => rule !== 'scope-only') || acceptanceItems.length !== 1 ||
      !concrete(planSummary) || !concrete(acceptanceItems[0])) return false;

  const review = configuration?.review;
  if (configuration?.invalid !== false || !review || review.maxSmallLines <= 0 ||
      !files.length || files.length > Math.min(2, review.maxSmallFiles) ||
      fp.scope !== 'workspace' || !fp.ok || !task.baseSha || fp.baseSha !== task.baseSha || fp.binaryFiles.length ||
      fp.files.some(file => !files.includes(file))) return false;
  const scope = classifyChangedFiles(root, { files });
  const impact = documentImpact(files, `${planSummary}\n${acceptanceItems[0]}`);
  if (scope.files.length !== files.length || scope.configOrCiFiles.length || scope.otherFiles.length ||
      !scope.executableFiles.some(file => !testPath.test(file)) ||
      impact.targets.some(key => ['domain', 'contracts'].includes(key) || configuration.authoritative.includes(key))) return false;
  try {
    for (const file of files) {
      if (coverageForPath(configuration, file).risk !== 'low' || riskSignal.test(file) || /[*?\[\]{}]/u.test(file)) return false;
      const full = safePath(root, file);
      if (path.relative(root, full).split(path.sep).join('/') !== file || (fp.files.includes(file) && !fs.statSync(full).isFile())) return false;
    }
    return smallWorkspace(root, fp, Math.min(80, review.maxSmallLines));
  } catch {
    return false;
  }
}

export function inspectStages(root, dir, task, fp, receipts, product, { strictLifecycle } = {}) {
  const plan = lifecyclePlan(task.checks, task.scopeFiles);
  const high = plan.some((r) => r.stage === 'audit');
  const file = path.join(dir, 'stages.json');
  const saved = read(dir, file);
  const correction = read(dir, path.join(dir, 'correction.json'));
  const reasons = [...new Set([...task.retrospective ?? [],
    ...correction.plan === task.planHash ? ['correction'] : [],
    ...receipts.verify?.recoveredFromFailure ? ['recovery'] : []])];
  let key = hash([task.taskId, task.branch, task.planVersion, task.planHash, task.baseSha]);
  const completed = [];
  let progress;
  const reuse = !high && !strictLifecycle && !reasons.includes('replan') && canReusePlan(root, task, fp, saved);
  if (reuse) {
    const items = organize(task, [{ ...suggest(task)[0], goal: task.planSummary, check: task.acceptanceItems[0] }]);
    progress = { items, assessment: assess(items) };
    key = hash([key, items]);
  }
  let candidate = false;
  let before = true;
  for (const row of plan) {
    const { stage } = row;
    if (reuse && planning.includes(stage)) continue;
    if (stage === 'implement') {
      before = false;
      key = hash([key, fp.scope, fp.digest, fp.headSha, receipts]);
    }
    if (stage === 'qa') key = hash([key, product?.rows, reasons]);
    if (row.native || (stage === 'retro' && !high && !reasons.length) || (stage === 'learn' && !candidate)) continue;
    const entry = saved[stage];
    if (entry?.binding !== key || entry.result !== 'pass') {
      const status = entry?.binding === key ? entry.result : 'unverified';
      const next = { ...row,
        binding: key,
        before,
        status,
        reasons,
        completed,
        documents: fp.files.filter((f) => docs.test(f)),
        impact: documentImpact(fp.files,task.planSummary),
        requiresDocument: task.checks.includes('接口兼容') ||
          documentImpact(fp.files,task.planSummary).targets.some(key=>['contracts','domain'].includes(key) || task.configuration?.authoritative?.includes(key)),
        documentTargets: task.scopeFiles.filter((f) => docs.test(f)),
        scenarios: task.acceptanceItems };
      if (stage === 'design' || stage === 'requirements') {
        next.guidance = [
          ...task.acceptanceItems.length > 1 ? ['逐项核对成功与失败场景，找出跨场景约束'] : [],
          ...high ? ['列出关键依赖、恢复路径和独立评审所需的设计依据'] : [],
          ...next.requiresDocument && !next.documentTargets.length ? ['将公开接口文档纳入计划后再开始实现'] : [],
        ];
      }
      if (stage === 'outcomes') {
        next.suggested = suggest(task);
        next.assessment = assess(next.suggested);
      }
      return { next, file, saved, progress, author: product?.author };
    }
    completed.push(stage);
    key = hash([key, entry]);
    if (stage === 'outcomes') {
      const items = organize(task, entry.outcomes);
      if (items.length > 1) {
        const work = schedule(root, items, saved, key, fp.files);
        progress = work.progress;
        if (work.next) {
          const proof = localProof(root, task, fp, work.next.current, receipts.verify);
          const required = { ...proof };
          delete required.verification;
          return { next: { ...work.next, progress, required, completed }, progress, file, saved, proof };
        }
        key = hash([key, work.binding]);
      } else progress = { items };
      progress.assessment = assess(items);
    }
    if (stage === 'retro') candidate = Boolean(entry.lesson);
  }
  return { completed, progress, saved };
}

export function recordStage(root, task, inspection, input, actor, validate) {
  const { next, saved } = inspection;
  requireInput(next && input.stage === next.stage && input.binding === next.binding, 'Refresh the current stage');
  const { stage, criteria: fields } = next;
  requireInput(/^[\w.-]{1,128}$/u.test(actor || ''), 'Expected session identity');
  const who = actor.toLowerCase();
  const authors = [saved.requirements?.actor, saved.design?.actor, inspection.author, process.env.SC_SESSION_ID?.toLowerCase()];
  if (next.independent) requireInput(!authors.includes(who), 'Independent reviewer required');
  else if (process.env.SC_SESSION_ID) requireInput(who === process.env.SC_SESSION_ID.toLowerCase(), 'Wrong session');
  const { result, evidence, lesson, document } = input;
  requireInput(['pass', 'fail', 'blocked'].includes(result), 'Invalid stage result');
  const valid = (s) => typeof s === 'string' && s.trim().length >= 4 && s.length <= 500 &&
    !sensitive(s) && !/^(?:todo|none|pass|skip|待补充)$/iu.test(s.trim());
  requireInput(Array.isArray(evidence) && evidence.length === (result === 'pass' ? fields.length : 1) &&
    evidence.every(valid) && new Set(evidence.map((s) => s.trim())).size === evidence.length, 'Provide distinct, bounded evidence per criterion');
  const placeholder = /^(?:已核实|已验证|已完成|通过|无|ok|done|pass)?$/iu;
  requireInput(evidence.every((value, i) => !placeholder.test(value.replace(fields[i], '').trim())),
    '请提供可复核的事实，不要重复检查项');
  requireInput(lesson === undefined || (stage === 'retro' && result === 'pass' && valid(lesson)), 'Invalid retrospective lesson');
  if (stage === 'documentation' && result === 'pass' && (next.requiresDocument || document !== undefined)) {
    const files = Array.isArray(document) ? document : [document];
    const {docs, authoritative} = task.configuration ?? {};
    requireInput(files.length && !missingDocuments(files,next.impact,docs,authoritative).length, 'Missing affected document');
    for (const file of files) {
      requireInput(next.documents.includes(file) && task.scopeFiles.includes(file), 'Update the approved document first');
      requireInput(relevantDocument(file, next.impact, docs, authoritative), 'Document does not match affected area');
      const name = safePath(root, file);
      const stat = fs.statSync(name);
      requireInput(stat.isFile() && stat.size <= 1048576 && substantive(root,file,task.baseSha), 'Missing document content');
    }
  }
  requireInput(document === undefined || (stage === 'documentation' && result === 'pass'), 'Unexpected document');
  const entry = { actor: who, binding: next.binding, result, evidence, lesson, document, at: new Date().toISOString() };
  if (stage === 'documentation') {
    entry.impact = next.impact;
    entry.maintenance = result === 'pass' ? (document ? 'updated' : 'unnecessary') :
      result === 'fail' ? 'pending' : 'unknown';
  }
  let slot = stage;
  if (stage === 'outcomes' && result === 'pass') {
    const proposed = task.acceptanceItems.length === 1 && input.outcomes === undefined
      ? next.suggested : input.outcomes;
    entry.outcomes = organize(task, proposed);
  }
  if (stage === 'deliver') {
    if (result === 'pass') {
      const { proof } = inspection;
      requireInput(proof.changed, '请先实现交付项承诺的变更');
      if (proof.tests) {
        requireInput(provenTests(root, proof, input.tests), '请在当前差异上验证交付项并指定实际运行的测试');
        entry.tests = input.tests;
        entry.testSnapshot = testSnapshot(root, entry.tests);
        entry.verification = hash(proof.verification);
      }
      entry.files = proof.changed;
    }
    slot = `deliver-${next.current.id}`;
  }
  validate();
  const file = safeRuntimePath(root, inspection.file);
  if (stage === 'learn' && result === 'pass') {
    entry.contextDraft = rememberRetrospective(root, safeRuntimePath(root, 'ctx-drafts.jsonl'), {
      taskId: task.taskId, planHash: task.planHash, at: entry.at, headline: saved.retro.lesson, evidence,
    });
  }
  const history = stage === 'requirements' ? {} : saved;
  const payload = JSON.stringify({ ...history, [slot]: entry });
  requireInput(Buffer.byteLength(payload) <= 262144, '阶段证据过长，请缩短记录');
  atomic(file, payload);
  requireInput(read(path.dirname(file), file)[slot].binding === next.binding, 'Stage receipt missing');
  return { recorded: stage, result, ...(entry.contextDraft && { contextDraft: entry.contextDraft }) };
}
