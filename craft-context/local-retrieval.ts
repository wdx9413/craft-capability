import fs from 'node:fs';
import path from 'node:path';
import type { RetrievalHit, RetrievalPort } from 'craft-common-base/retrieval-port';
import { resolveCraftDataRoot } from '../shared/project-anchor.mjs';

/** Local token embeddings are inert JSON data. No code, credentials or network endpoints are loaded. */
export class LocalEmbeddingPort implements RetrievalPort {
  private readonly vectors = new Map<string, number[]>();
  private dimensions = 0;

  constructor() {
    const file = path.join(resolveCraftDataRoot(), 'config', 'context-embeddings.json');
    const stat = fs.lstatSync(file, { throwIfNoEntry: false });
    if (!stat) return;
    if (!stat.isFile() || stat.size > 8_000_000) throw Error('Invalid local embeddings file');
    const table: unknown = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (!table || typeof table !== 'object' || Array.isArray(table)) throw Error('Expected token vectors');
    for (const [word, vector] of Object.entries(table)) {
      if (!Array.isArray(vector) || !vector.length || vector.length > 8192 || !vector.every(Number.isFinite)
          || (this.dimensions && this.dimensions !== vector.length)) throw Error('Invalid local vector');
      this.dimensions = vector.length;
      this.vectors.set(word.toLowerCase(), vector);
    }
    if (!this.dimensions) throw Error('Empty local embeddings file');
  }

  private embed(text: string): number[] {
    const sum = new Array<number>(this.dimensions).fill(0);
    for (const term of text.toLowerCase().match(/[\p{L}\p{N}_]+/gu) ?? []) {
      this.vectors.get(term)?.forEach((value, i) => { sum[i] += value; });
    }
    const norm = Math.hypot(...sum);
    return norm ? sum.map(v => v / norm) : sum;
  }

  searchSync(query: string, documents: readonly { id: string; body: string }[]) {
    const start = performance.now();
    const hits: RetrievalHit[] = [];
    const q = this.embed(query);
    if (q.some(Boolean)) {
      for (const doc of documents) {
        const score = this.embed(doc.body).reduce((dot, v, i) => dot + q[i] * v, 0);
        if (score >= 0.25) hits.push({ id: doc.id, score, reason: 'vector_cosine' });
      }
    }
    return { hits, execution: { requested: 'vector', used: this.dimensions ? 'vector' : 'keyword',
      provider: 'local', model: 'token-vectors', latency_ms: performance.now() - start, cost_summary: null,
      unavailable_reason: this.dimensions ? null : 'provider_unconfigured' } };
  }

  async search(...args: Parameters<RetrievalPort['search']>) {
    return this.searchSync(...args);
  }
}
