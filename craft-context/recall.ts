import { wrapUntrustedDocument } from '../shared/untrusted.mjs';

/** Fit whole entries, including the shared directive and separators, before logging any displays. */
export function fitUntrustedBlocks(blocks: readonly string[], budget: number, limit = Infinity) {
  const kept: string[] = [];
  const indices: number[] = [];
  let text = '';
  for (const [index, block] of blocks.entries()) {
    const candidate = wrapUntrustedDocument([...kept, block], Infinity);
    if (candidate.length > budget) continue;
    kept.push(block);
    indices.push(index);
    text = candidate;
    if (kept.length === limit) break;
  }
  return { text, fitted: kept.length, indices };
}
