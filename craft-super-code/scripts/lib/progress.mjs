import { classifyChangedFiles } from './diff-fingerprint.mjs';
import { testMentioned, testPath } from './delivery.mjs';
import { checkReceiptFreshness } from './task-state.mjs';

// Determine what must change from the approved scope, before looking at the actual diff.
export function targets(root, files) {
  const classified = classifyChangedFiles(root, { files });
  const implementation = classified.executableFiles.filter((file) => !testPath.test(file));
  if (implementation.length) return implementation;
  if (classified.isPureDocs) return classified.docFiles;
  const behavior = files.filter((file) => !classified.docFiles.includes(file) && !testPath.test(file));
  return behavior.length ? behavior : classified.executableFiles;
}

export function localProof(root, task, fp, item, verify) {
  const expected = targets(root, item.files);
  const changed = expected.filter((f) => fp.files.includes(f));
  if (!changed.length) return { reason: 'missing_implementation', expected };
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
    commands: fresh ? verify.testCommands : [] };
}

export function provenTests(root, proof, tests) {
  return Array.isArray(tests) && tests.length > 0 && proof.tests.every((file) => tests.includes(file)) &&
    tests.every((name) => typeof name === 'string' && testPath.test(name) && testMentioned(root, proof.commands, name));
}
