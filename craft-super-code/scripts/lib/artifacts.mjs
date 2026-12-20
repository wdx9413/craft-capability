import { inspectArtifact } from '../../../craft-datasec/artifact.mjs';
import { readEvidence } from './report.mjs';
import { requireInput } from './tool-cli.mjs';
import { digest } from './worktree-snapshot.mjs';

const media = /\.(?:pdf|png|jpe?g|gif|webp|zip|docx?|xlsx?|mp[34]|mov|wav)$/iu;
const stores = new Set(['input', 'attachment', 'output', 'failure', 'cache', 'log', 'memory',
  'context', 'report', 'handoff', 'evaluation', 'external', 'subagent']);

export function artifacts(root, scope, changed, flows = []) {
  requireInput(Array.isArray(flows) && flows.length <= 16, 'Expected up to 16 flows');
  const selected = new Map();
  for (const { file, stages } of flows) {
    requireInput(scope.includes(file) && !selected.has(file) && Array.isArray(stages) &&
      stages.length > 0 && stages.length <= 16 && stages.every((stage) => stores.has(stage)),
    'Expected unique approved files and known flow stages');
    selected.set(file, stages);
  }
  for (const file of changed) {
    if (selected.has(file) || !scope.includes(file)) continue;
    if (media.test(file)) selected.set(file, ['attachment']);
    else if (/\.(?:jsonl|log|csv)$/iu.test(file)) selected.set(file, ['log']);
  }
  const rows = [];
  const hashes = [];
  const truncated = selected.size > 16;
  for (const [file, stages] of [...selected].slice(0, 16)) {
    let status = 'uninspectable';
    if (!media.test(file)) {
      try {
        const raw = readEvidence(root, file, 131072);
        status = inspectArtifact(raw, file);
        hashes.push(digest(raw));
      } catch { /* Missing, oversized, binary or malformed data cannot authorize execution. */ }
    }
    rows.push({ index: scope.indexOf(file), stages, status });
  }
  const blocked = truncated || rows.some((row) => row.status !== 'clear');
  const binding = digest(JSON.stringify([hashes, rows]));
  return { rows, blocked, truncated, binding };
}
