import { createPublicKey, verify } from 'node:crypto';
import { compareBaseline } from './source-baseline.mjs';
import { requireInput } from './tool-cli.mjs';
import { replay } from './replay.mjs';

const roles = ['review', 'qa'];
const text = (s) => typeof s === 'string' && s.length > 0 && s.trim() === s;
const sha = (s) => typeof s === 'string' && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u.test(s);

// Only the protected job supplies policy and keys, independently of the proposed change.
function checkApprovals(policy, evidence) {
  const actors = [policy.author, policy.review?.actor, policy.qa?.actor];
  const names = actors.filter(text).map((name) => name.normalize('NFKC').toLowerCase());
  requireInput(new Set(names).size === 3, '作者、评审和验收身份必须独立');
  const keys = roles.map((role) => createPublicKey(policy[role].key));
  requireInput(keys.every((key) => key.asymmetricKeyType === 'ed25519') && !keys[0].equals(keys[1]),
    '独立评审和验收需要不同的 Ed25519 公共密钥');
  for (const [i, role] of roles.entries()) {
    const message = Buffer.from(JSON.stringify(['craft-delivery', role, policy, evidence.runs]));
    const signature = evidence[role];
    requireInput(text(signature) && verify(null, message, keys[i], Buffer.from(signature, 'base64')),
      `${role} 签名无效`);
  }
}

function matches(expected, result, revision) {
  return result?.revision === revision && ['scenario', 'runner', 'trigger', 'item', 'fixture']
    .every((field) => expected[field] === result[field]);
}

export function certify(root, git, evidence) {
  requireInput(process.env.CRAFT_CI_POLICY, '受保护任务需要独立提供 CRAFT_CI_POLICY');
  const policy = JSON.parse(process.env.CRAFT_CI_POLICY);
  const { project, taskId, runId, base, head, cases } = policy;
  requireInput([project, taskId, runId].every(text) && sha(base) && sha(head) && base !== head &&
    git('rev-parse', 'HEAD') === head, '请核对项目、任务、运行标识和候选提交');
  const files = git('diff', '--name-only', '-z', '--no-renames', base, head, '--').split('\0').slice(0, -1);
  requireInput(Array.isArray(cases) && cases.length &&
    new Set(cases.map((row) => row.scenario)).size === cases.length &&
    new Set(cases.map((row) => JSON.stringify([row.runner, row.item]))).size === cases.length,
  '每个场景需要独立的测试用例');
  const count = compareBaseline(root, policy.requirements, cases.map((row) => row.scenario), files);
  const { runs } = evidence;
  requireInput(Array.isArray(runs) && runs.length === cases.length, '回放数量不符合计划');
  checkApprovals(policy, evidence);
  for (const [index, expected] of cases.entries()) {
    const { before, after } = runs[index];
    requireInput(text(expected.item) && text(expected.runner) &&
      text(expected.fixture) && /^[a-f0-9]{64}$/u.test(expected.fixture) &&
      matches(expected, before, base) && matches(expected, after, head) &&
      replay(before, after, expected.item).reproduced, `回放证据不成立，场景序号 ${index + 1}`);
  }
  return { status: 'passed', head, requirements: count, scenarios: cases.length };
}
