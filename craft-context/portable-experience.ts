import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';

// Only reviewed, immutable text may cross a project boundary. No free text is copied.
export const portableRules = new Map([
  ['回归测试应先复现故障再验证修复', '本地回归测试'],
  ['测试报告应区分跳过和实际执行的用例', '测试结果核验'],
  ['超时样本只能说明已关联请求的失败原因', '运行日志分析'],
]);
export const portableSource = '独立项目采用并验证通过';
const digest = (value: string) => createHash('sha256').update(value).digest('hex');

export function recordProof(home: string, proofKey: string, project: string, repository: string,
  task: string, evidence: string, blocked: boolean) {
  const file = path.join(home, `proof-${digest(proofKey)}.json`);
  const stat = fs.lstatSync(file, { throwIfNoEntry: false });
  if (stat && (!stat.isFile() || stat.size > 1024 * 1024)) throw Error('Invalid proof store');
  const proofs: string[][] = stat ? JSON.parse(fs.readFileSync(file, 'utf8')) : [];
  if (proofs === null) return false;
  if (!Array.isArray(proofs) || !proofs.every((p) => Array.isArray(p) && p.length === 4
      && p.every((x) => typeof x === 'string' && /^[a-f0-9]{64}$/.test(x)))) throw Error('Invalid proofs');
  const proof = [project, repository, digest(task), digest(evidence)];
  const independent = proofs.some((p) => p.every((value, index) => value !== proof[index]));
  if (blocked || !proofs.some((p) => p[0] === project || p[1] === repository)) {
    const temp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(temp, JSON.stringify(blocked ? null : [...proofs, proof]), { mode: 0o600, flag: 'wx' });
    fs.renameSync(temp, file);
  }
  return !blocked && independent;
}

// Only an explicit review opens a new proof round. Existing private evidence is never copied.
export function reopenProof(home: string, proofKey: string, apply: boolean, revise: () => void) {
  const file = path.join(home, `proof-${digest(proofKey)}.json`);
  if (!fs.lstatSync(file).isFile() || fs.readFileSync(file, 'utf8') !== 'null') throw Error('Expected suspended proof');
  const temp = `${file}.${process.pid}.tmp`;
  if (!apply) return;
  revise();
  fs.writeFileSync(temp, '[]', { mode: 0o600, flag: 'wx' });
  fs.renameSync(temp, file);
}

export const reviewedBoundaries = new Map([
  ['回归测试应先复现故障再验证修复', '本地回归测试且可隔离复现'],
  ['测试报告应区分跳过和实际执行的用例', '测试结果核验且有逐项执行记录'],
  ['超时样本只能说明已关联请求的失败原因', '运行日志分析且请求标识唯一'],
]);

// A closed grammar prevents arbitrary identifiers, instructions and source text in reviewed rules.
const statement = /^(?:单元测试|集成测试|回归测试|接口测试|性能测试|故障分析|日志分析|结果核验|代码评审|变更评审|数据校验|迁移验证)应(?:先核对|先记录|先验证|区分|比较|保留|检查|核对)(?:输入条件|输出结果|错误类型|失败样本|基准结果|执行环境|边界条件|异常分支|重试次数|请求标识|时间范围|实际结果与预期结果|失败与跳过|事实与推断)$/u;
const scope = /^(?:本地|离线|隔离|只读|自动化|手动)(?:单元测试|集成测试|回归测试|接口测试|性能测试|故障分析|日志分析|结果核验|代码评审|变更评审|数据校验|迁移验证)$/u;
const condition = /^且(?:可隔离复现|有基准结果|有逐项执行记录|请求标识唯一|输入条件一致|执行环境一致|有失败样本|时间范围一致)$/u;

function canonical(home: string, summary: string, boundary: string, revised: string) {
  if (![summary, boundary, revised].every((text) => typeof text === 'string' && text.length <= 40)
      || !statement.test(summary) || !scope.test(boundary)
      || !revised.startsWith(boundary) || !condition.test(revised.slice(boundary.length))) {
    throw Error('Unsupported generic rule or scope');
  }
  const id = digest(JSON.stringify([home, summary, boundary, revised]));
  return { id, summary, boundary, revised };
}

const reviewFile = (home: string, summary: string) => path.join(home, `review-${digest(summary)}.json`);

export function reviewRule(home: string, summary: string, boundary: string, revised: string, confirmation: string, apply: boolean) {
  const rule = canonical(home, summary, boundary, revised);
  if (apply) {
    if (confirmation !== rule.id) throw Error('Confirm the reviewed rule with --confirm-share --id ID');
    fs.mkdirSync(home, { recursive: true, mode: 0o700 });
    fs.writeFileSync(reviewFile(home, summary), JSON.stringify(rule), { mode: 0o600, flag: 'wx', flush: true });
  }
  return { ...rule, applied: apply, requiredProjects: 2 };
}

const REVIEW_OWNER_UNSUPPORTED = process.platform === 'win32' && process.getuid === undefined;

export function portableRule(home: string, summary: string) {
  const boundary = portableRules.get(summary);
  if (boundary) return { id: undefined, summary, boundary, revised: reviewedBoundaries.get(summary)! };
  const file = reviewFile(home, summary);
  const stat = fs.lstatSync(file, { throwIfNoEntry: false });
  if (!stat) return;
  if (!stat.isFile() || stat.size > 1024) throw Error('Unsafe local review');
  if (REVIEW_OWNER_UNSUPPORTED) {
    // Windows Node does not expose POSIX mode/uid; exact canonical JSON equality below
    // performs the same tamper detection without false positives on inherited ACLs.
  } else if ((stat.mode & 0o077) !== 0 || stat.uid !== process.getuid!()) {
    throw Error('Unsafe local review');
  }
  const raw = fs.readFileSync(file, 'utf8');
  const saved = JSON.parse(raw);
  const rule = canonical(home, summary, saved.boundary, saved.revised);
  if (JSON.stringify(rule) !== raw) throw Error('Local review changed');
  return rule;
}
