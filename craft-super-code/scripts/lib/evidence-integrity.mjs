import { requireInput } from './tool-cli.mjs';

export const testPath = /(?:^|\/)(?:tests?\/|__tests__\/|test[-_.])|(?:[.-](?:spec|test)\.|Test\.java$|_test\.)/iu;

// A worker proves execution, not the semantic correctness of an assertion.
// Subprocesses cannot be attributed to one particular test in a shared invocation.
export function linksImplementation(files, tests, verify) {
  const sources = files.filter((f) => /\.[cm]?[jt]sx?$/u.test(f) && !testPath.test(f));
  const measured = verify.testCommands.some((cmd) => cmd.startsWith('node --test ') &&
    cmd.split(/[\s'"]+/u).some((token) => tests.includes(token.replace(/^\.\//u, ''))));
  if (!sources.length || !measured) return true;
  const reached = new Set();
  for (const group of verify.nodeExecution ?? []) {
    if (group.truncated) continue;
    for (const worker of group.workers) {
      if (tests.includes(worker.test)) {
        for (const file of worker.files) reached.add(file);
      }
    }
    if (group.workers.length && group.workers.every((worker) => tests.includes(worker.test))) {
      for (const file of group.unassigned) reached.add(file);
    }
  }
  return sources.every((f) => reached.has(f));
}

const normalize = (s) => s.normalize('NFKC').toLowerCase().replace(/[\s\p{P}\p{S}]+/gu, '');
const empty = /^(?:通过|成功|正常|已验证|已通过|已完成|已核实|符合预期|没问题|见上|同上|待验证|ok|pass|passed|done|lgtm|todo|none|na)?$/u;

export function validateObservations(rows) {
  const seen = new Set();
  for (const row of rows) {
    if (row.result !== 'pass') continue;
    const minimum = /^\[(L[0-5])\]/u.exec(row.item)?.[1];
    if (minimum) {
      requireInput(typeof row.level === 'string' && /^L[0-5]$/u.test(row.level) && row.level >= minimum,
        '验收证据未达到原场景要求');
      if (minimum >= 'L4') requireInput(!/未部署|未实测|待验证|尚未生效/u.test(row.observed), '实际验收尚未完成');
    }
    const actual = normalize(row.observed);
    const proof = normalize(row.evidence);
    const key = JSON.stringify([actual, proof]);
    requireInput(!empty.test(actual) && !empty.test(proof) && actual !== proof && !seen.has(key),
      '每个验收场景都需要具体、可区分的观察结果和证据');
    seen.add(key);
  }
}
