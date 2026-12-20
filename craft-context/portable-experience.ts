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

export function recordProof(home: string, summary: string, project: string, repository: string,
  task: string, evidence: string, blocked: boolean) {
  const file = path.join(home, `proof-${digest(summary)}.json`);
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
export function reopenProof(home: string, summary: string, apply: boolean, revise: () => void) {
  const file = path.join(home, `proof-${digest(summary)}.json`);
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
