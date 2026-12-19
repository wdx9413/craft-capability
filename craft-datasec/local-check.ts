import { execFileSync } from 'node:child_process';
import { lstatSync, readFileSync, realpathSync } from 'node:fs';
import { resolve, sep } from 'node:path';

const limit = 4 * 1024 * 1024;

export function localText(args: readonly string[], binary: RegExp): string {
  const decode = (bytes: Buffer) => {
    if (bytes.includes(0)) throw new Error('Binary');
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  };
  if (args.length === 3 && args[1] === '--file') {
    const file = resolve(args[2]);
    const stat = lstatSync(file);
    if (!stat.isFile() || stat.size > limit || binary.test(file) ||
      !realpathSync(file).startsWith(realpathSync('.') + sep)) throw new Error('Unsupported input');
    return decode(readFileSync(file));
  }
  if (args.length !== 2 || args[1] !== '--staged' || args[0] !== 'check') throw new Error('Invalid options');
  const git = (...params: string[]) => execFileSync('git', params, {
    stdio: ['ignore', 'pipe', 'pipe'], timeout: 3000, maxBuffer: limit,
  });
  const records = new TextDecoder('utf-8', { fatal: true }).decode(git('diff', '--cached', '--raw', '--no-abbrev', '--no-ext-diff', '--no-renames',
    '--diff-filter=d', '-z', '--')).split('\0');
  if (records.length > 201) throw new Error('Too many files');
  let remaining = limit;
  const parts = [];
  for (let i = 0; i < records.length - 1; i += 2) {
    const [, mode, , oid] = records[i].split(' ');
    if (!/^100(?:644|755)$/u.test(mode) || binary.test(records[i + 1])) throw new Error('Unsupported index entry');
    const bytes = git('cat-file', 'blob', oid);
    remaining -= bytes.length;
    if (remaining < 0) throw new Error('Too large');
    parts.push(decode(bytes));
  }
  return parts.join('\n');
}
