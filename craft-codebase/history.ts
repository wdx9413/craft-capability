import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { detectLanguage, parseSourceStructure } from './structural-parser.ts';

// Inspect successive file revisions already selected by literal-path Git history.
// Do not infer changes across unavailable blobs, renames, or deleted revisions.
export function symbolHistory(root: string, target: string, revisions: string[]) {
  if (process.env.CRAFT_CB_GRAPH === 'off') return { status: 'disabled' };
  if (!detectLanguage(target)) return { status: 'unsupported' };
  const changes = [];
  let previous: Map<string, string> | undefined;
  let skipped = 0;
  for (const item of revisions.slice(0, 11).reverse()) {
    const commit = item.split(' ')[0];
    try {
      const source = execFileSync('git', ['cat-file', 'blob', `${commit}:${target}`],
        { cwd: root, encoding: 'utf8', timeout: 1000, maxBuffer: 262144, stdio: ['ignore', 'pipe', 'ignore'] });
      const lines = source.split('\n');
      if (lines.some((line) => line.length > 4096)) throw Error('Oversized source line');
      const current = new Map<string, string>();
      const { symbols } = parseSourceStructure(target, source);
      if (symbols.length > 512) throw Error('Symbol budget exceeded');
      for (const { name, startLine, endLine } of symbols) {
        const body = lines.slice(startLine - 1, endLine).join('\n');
        current.set(name, createHash('sha256').update(current.get(name) ?? '').update(body).digest('hex'));
      }
      if (previous) {
        const base = previous;
        changes.unshift({ commit,
          added: [...current.keys()].filter((name) => !base.has(name)),
          removed: [...base.keys()].filter((name) => !current.has(name)),
          modified: [...current.keys()].filter((name) =>
            base.has(name) && base.get(name) !== current.get(name)) });
      }
      previous = current;
    } catch {
      previous = undefined;
      skipped++;
    }
  }
  return { status: 'partial', changes, skipped, truncated: revisions.length > 11 };
}
