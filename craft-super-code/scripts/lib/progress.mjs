import fs from 'node:fs';
import { safePath } from './tool-cli.mjs';
import { linksImplementation } from './evidence-integrity.mjs';
import { classifyChangedFiles } from './diff-fingerprint.mjs';
import { testMentioned, testPath } from './delivery.mjs';
import { checkReceiptFreshness } from './task-state.mjs';

// Determine what must change from the approved scope, before looking at the actual diff.
export function implementationFiles(root, files) {
  const { docFiles } = classifyChangedFiles(root, { files });
  return files.filter((file) => !docFiles.includes(file) && !testPath.test(file));
}

export function targets(root, files) {
  const behavior = implementationFiles(root, files);
  if (behavior.length) return behavior;
  const classified = classifyChangedFiles(root, { files });
  return classified.isPureDocs ? classified.docFiles : classified.executableFiles;
}

export function localProof(root, task, fp, item, verify) {
  const expected = targets(root, item.files);
  const changed = expected.filter((f) => fp.files.includes(f));
  if (!changed.length || changed.length !== expected.length) return { reason: 'missing_implementation', expected };
  if (classifyChangedFiles(root, { files: item.files }).isPureDocs) return { changed };
  const tests = new Set(item.files.filter((f) => testPath.test(f)));
  const fresh = verify?.ok && verify.status === 'pass' && verify.antiGaming === true &&
    checkReceiptFreshness(verify, { fp, taskId: task.taskId, currentBranch: task.branch }).fresh;
  if (fresh && verify.retirement) {
    for (const decision of verify.retirement.decisions) {
      for (const deleted of decision.deleted) {
        if (tests.delete(deleted)) tests.add(decision.replacement);
      }
    }
  }
  return { changed,
    tests: [...tests],
    reason: fresh ? 'select_executed_tests' : 'verify_current_diff',
    verification: fresh ? verify : null };
}

export function provenTests(root, proof, tests) {
  return Array.isArray(tests) && tests.length > 0 && proof.tests.every((file) => tests.includes(file)) &&
    Boolean(proof.verification) &&
    tests.every((name) => typeof name === 'string' && testPath.test(name) &&
      testMentioned(root, proof.verification.testCommands, name)) &&
    linksImplementation(proof.changed.filter((file) => fs.existsSync(safePath(root, file))),
      tests, proof.verification);
}
