// Private, bounded notes. Never persist a transcript, a diff, or raw tool output.
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { atomic, digest, sensitive } from './worktree-snapshot.mjs';
import { evaluateDeliveryEvidence, readTaskEvidence } from './task-state.mjs';
import { readBreakerState } from './circuit-breaker.mjs';
import { Sanitizer, EXTENDED_RULES } from '@craft/capability-datasec/rules';

const headings = ['目标与进度', '核心文件', '硬约束与踩坑', '下一步'];
const fields = ['goal', 'done', 'files', 'constraints', 'decided', 'watch_out', 'dead_ends', 'open', 'next', 'skills', 'focus'];
const scrubBriefText = (raw) => {
  const clean = new Sanitizer(EXTENDED_RULES, (name) => `[REDACTED_${name.toUpperCase()}]`).text(String(raw || ''));
  return clean.replace(/\r?\n+/gu, ' ').trim();
};
const lines = value => [value].flat().filter(item => typeof item === 'string' && item.trim())
  .map(item => {
    const scrubbed = scrubBriefText(item);
    if (sensitive(scrubbed.normalize('NFKC'))) return '已省略敏感内容，继续前核对原始要求';
    return scrubbed.length > 400 ? `${scrubbed.slice(0, 397)}...` : scrubbed;
  });
const unique = items => [...new Set(items)];

export function briefFile(root, state, session, env) {
  const key = digest(JSON.stringify([fs.realpathSync(root), state.currentBranch, state.taskId, session]));
  return path.join(env.XDG_STATE_HOME || path.join(os.homedir(), '.local/state'), 'craft', 'briefs', key + '.json');
}

export function savedBrief(file) {
  if (!fs.existsSync(file)) return {};
  const stat = fs.lstatSync(file);
  if (!stat.isFile() || stat.size > 65536) throw Error('Unsafe task brief');
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

export function parseRequest(text) {
  // Only explicit short clauses qualify. Questions and quoted examples are not task switches.
  const prompt = String(text || '').trim();
  if (/[?？]$|\x60{3}/u.test(prompt)) return {};
  if (/^(?:换个?需求|切换(?:到)?(?:新)?(?:需求|任务)|换个?任务|另一个需求|开始新任务|本任务已完成|本次任务结束|当前任务已验收|new task\b)/iu.test(prompt)) {
    return { fresh: true };
  }
  const signal = /(?:刚回滚|已经回滚|全部撤销|回滚了|走了弯路|忘了.{0,12}(?:约束|限制)|还是旧代码|原地打转|切到前端|切到后端|转去排查构建)/u.test(prompt);
  const safeAutoClause = (s) => s.length <= 180 && !/密码|密钥|口令|验证码|身份证|银行卡|私钥/u.test(s);
  const parts = prompt.split(/[。；\n]/u).map(s => s.trim());
  const goal = parts.find(s => /^(?:目标|任务)[：:]/u.test(s) && safeAutoClause(s));
  const constraints = parts.filter(s => /^(?:禁止|不能|不得|不要|别动|必须|仅允许|只允许|硬约束[：:]|生产只读|不允许)/u.test(s) && safeAutoClause(s));
  return { goal, constraints, signal };
}

export function repeatedFailure(root, state) {
  const breaker = readBreakerState(state.taskId ? { root, taskId: state.taskId } : root);
  const verify = readTaskEvidence(root, 'verify', state);
  return breaker.strikes >= 2 && breaker.lastHash && verify?.ok === false &&
    (verify.breakerTripped || verify.signature?.hash === breaker.lastHash);
}

// Reuse the delivery gate's current diff, not an earlier successful run on this branch.
export function handoffChecks(root, taskId) {
  const { taskState, checks, fingerprint } = evaluateDeliveryEvidence(root, { taskId, autoReviewMode: 'always' });
  const status = (check, label, failed) => {
    const row = check.receipt;
    if (!row) return 'none';
    if (row.ok === false || row.status === 'fail' || row.verdict === 'FINDINGS') return failed;
    if (taskState.stale || taskState.planChanged || check.status !== 'pass' || !fingerprint.ok ||
        row.scope !== fingerprint.scope || row.branch !== fingerprint.branch || row.baseSha !== fingerprint.baseSha ||
        (row.taskId ?? null) !== taskState.taskId) return 'unverified';
    return label;
  };
  return {
    verify: status(checks.verify, 'PASS', `FAIL(${checks.verify.receipt?.exitCode ?? '?'})`),
    coverage: status(checks.coverage, 'PASS', 'FAIL'),
    review: status(checks.review, 'LGTM', 'FINDINGS'),
  };
}

export function validBrief(content) {
  const parts = content.trim().split(/^## /mu);
  return parts.length === 5 && !parts[0] && headings.every((title, index) =>
    parts[index + 1].startsWith(title + '\n- ') && parts[index + 1].slice(title.length + 3).trim());
}

export function updateBrief({ root, session, env, state, snapshot, managed, data = {}, save = false }) {
  const file = briefFile(root, state, session, env);
  const previous = session ? savedBrief(file) : {};
  let adopted;
  // The first prompt can precede task registration. Adopt its notes only once.
  if (session && state.taskId && !previous.notes && save) {
    const pending = briefFile(root, { ...state, taskId: null }, session, env);
    const seed = savedBrief(pending);
    if (seed.notes && !seed.adopted) {
      previous.notes = { ...seed.notes };
      adopted = { pending, seed };
    }
  }
  const notes = previous.notes || {};
  if (data.constraints && data.replaceConstraints === true) notes.constraints = [];
  for (const field of fields) {
    if (data[field] === undefined) continue;
    const items = lines(data[field]);
    notes[field] = field === 'constraints' ? unique([...(notes.constraints || []), ...items]) : items;
    if (notes[field].length > 12) throw Error('请先合并同类交接要点，每项最多 12 条');
  }
  const task = state.stale ? null : state.task;
  const dirty = snapshot.uncommitted.split('\n').filter(s => !['unavailable', '(clean)'].includes(s))
    .map((s) => s.replace(/^[ MADRCU?!]{1,2} /u, '')).filter((s) => !/^(?:\.tmp\/craft|\.craft|\.super-code|\.env)(?:[./]|$)/u.test(s));
  const files = unique(lines([...(notes.files || []), ...dirty, ...lines(task?.scopeFiles)]));
  const repeated = !state.stale && repeatedFailure(root, state);
  const rollback = snapshot.head !== 'unavailable' && snapshot.uncommitted !== 'unavailable' && previous.head === snapshot.head && previous.dirty >= 4 && dirty.length * 4 <= previous.dirty;
  const goal = lines(notes.goal || task?.planSummary || managed?.topic);
  const progress = lines(notes.done || managed?.progress);
  if (rollback) notes.rollback = snapshot.head;
  const verify = readTaskEvidence(root, 'verify', state);
  if (verify && !state.stale) {
    const passed = verify.ok && handoffChecks(root, state.taskId).verify === 'PASS';
    progress.unshift(passed ? '当前差异最近验证通过，仍需核对验收项' :
      verify.ok === false ? '最近验证未通过，先核对失败证据' : '验证证据待复验，不能沿用旧结论');
  }
  const risks = unique(lines([...(notes.constraints || []), ...(notes.decided || []),
    ...lines(managed?.decisions), ...(notes.dead_ends || []).map((d) => `已排除: ${d}`), ...(notes.watch_out || []), ...(notes.open || [])]));
  if (state.stale || state.planChanged) risks.unshift('任务计划或分支已变，重新核对范围和授权');
  if (repeated) risks.unshift('验证连续重复同一错误，先复现并更换排查方向');
  if (notes.rollback === snapshot.head) risks.unshift('同一提交下改动文件大幅减少，先核对是否回滚');
  if (task) progress.push(state.effectiveApproved ? '已记录计划，验收和发布需单独核实' : '待核对计划审批');
  if (task?.mode === 'manual' && task.approved) risks.push('验证通过后仍需人工验收');
  const next = unique(lines([
    ...(notes.focus || []).map((f) => `下轮聚焦: ${f}`),
    ...(notes.next || managed?.next || task?.acceptanceItems || []),
    ...(notes.skills?.length ? [`建议技能: ${notes.skills.join(', ')}`] : []),
  ]));
  if (state.stale || state.planChanged) next.unshift('重新确认目标、约束与授权后再继续');
  if (repeated) next.unshift('复现失败并验证新的根因假设，避免重复修改');
  const sections = [
    [...goal.slice(0, 2), ...progress.slice(0, 12), ...lines([`分支 ${snapshot.branch}，HEAD ${snapshot.head}`])],
    files.length ? files.slice(0, 16) : ['未记录文件，先看 git status 和 git diff'],
    risks.length ? risks : ['无额外记录，核对项目规则和本次授权'],
    next.length ? next.slice(0, 12) : ['从磁盘核对任务范围与最新差异，再确认剩余验收项'],
  ];
  if (!goal.length) sections[0].unshift('目标未记录，继续前核对用户要求');
  const content = sections.map((items, i) => '## ' + headings[i] + '\n- ' + items.join('\n- ')).join('\n\n') + '\n';
  if (!validBrief(content) || content.length > 6400) throw Error('交接内容过长或不完整，请先精简');
  if (save && session) {
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    atomic(file, JSON.stringify({ notes, content, dirty: dirty.length, head: snapshot.head }));
    if (adopted) atomic(adopted.pending, JSON.stringify({ ...adopted.seed, adopted: state.taskId }));
  }
  return { content, file, repeated, rollback };
}
