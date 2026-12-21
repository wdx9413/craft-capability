import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import { requireInput, safePath } from './tool-cli.mjs';
import { collectAssertions } from './assertion-evidence.mjs';

// The child runs a single approved test in the test job. The signing job never runs this code.
// Drop diagnostics, absolute paths and assertion operands before emitting the report.
const reporter = `
  (async () => {
    const events = [];
    for await (const {type, data} of require('node:test').run({ files: [process.argv[2]] })) {
      if (type === 'test:summary' && !data.file) {
        events.push({type, data: {success: data.success, counts: data.counts}});
      }
      if (type !== 'test:pass' && type !== 'test:fail') continue;
      const {name, skip, todo, details} = data;
      const error = details.error && {cause: {code: details.error.cause?.code}};
      events.push({type, data: {name, skip, todo, details: {type: details.type, error}}});
    }
    console.log(JSON.stringify(events));
  })();
`;

export function probeNode(root, file) {
  requireInput(/^[\w][\w./-]*\.[cm]?js$/u.test(file), 'Expected a Node test file');
  const target = safePath(root, file);
  const source = () => createHash('sha256').update(fs.readFileSync(target)).digest('hex');
  const initial = source();
  const { events, assertionEvidence } = collectAssertions(`node --test ${file}`, root, (directory) => {
    const output = execFileSync(process.execPath, ['-', target], {
      cwd: root,
      encoding: 'utf8',
      timeout: 60000,
      input: reporter,
      stdio: ['pipe', 'pipe', 'pipe'],
      env: { ...process.env, NODE_TEST_CONTEXT: undefined, NODE_V8_COVERAGE: directory },
    });
    return { events: JSON.parse(output) };
  });
  requireInput(initial === source(), 'Test changed during execution');
  return { events, assertionEvidence, source: initial };
}
