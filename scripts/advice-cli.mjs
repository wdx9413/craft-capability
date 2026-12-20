import { decode, check } from '../../craft-common/craft-common-base/advice.mjs';
import { advise } from 'advice-provider';

const timer = setTimeout(() => process.stdin.destroy(new Error('timeout')), 5000);
try {
  const chunks = [];
  let size = 0;
  for await (const chunk of process.stdin) {
    size += chunk.length;
    check(size <= 1048576);
    chunks.push(chunk);
  }
  const input = decode(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks)));
  const { task, revision } = input;
  const output = { task, revision, advisory: true, result: advise(input) };
  process.stdout.write(JSON.stringify(output));
} catch {
  process.stderr.write('Expected bounded task evidence on stdin. See references/advice.md\n');
  process.exitCode = 2;
} finally {
  clearTimeout(timer);
}
