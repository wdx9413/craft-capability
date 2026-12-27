import { lstatSync, readFileSync } from 'node:fs';
import type { PricingTable } from './pricing.ts';

interface Snapshot {
  effective: string;
  rates: PricingTable;
}

// Snapshots replace the whole table. Never backfill missing historical rates with today's rates.
export function loadPriceHistory(file?: string): Snapshot[] {
  if (!file) return [];
  const stat = lstatSync(file);
  if (!stat.isFile() || stat.size > 1048576) throw new Error('Invalid pricing archive');
  const history = JSON.parse(readFileSync(file, 'utf8'));
  if (!Array.isArray(history) || !history.length || history.length > 512) throw new Error('Expected 1..512 snapshots');
  let previous = '';
  const allowed = new Set(['input', 'output', 'cache_read', 'cache_write', 'reasoning']);
  return history.map(({ effective, rates }) => {
    if (new Date(effective).toISOString() !== effective || effective <= previous) throw new Error('Expected increasing UTC instants');
    previous = effective;
    if (!rates || typeof rates !== 'object' || Array.isArray(rates)) throw new Error('Invalid rates');
    for (const [key, value] of Object.entries<any>(rates)) {
      if (!/^[a-z0-9][a-z0-9._-]*$/u.test(key) || !Object.hasOwn(value, 'input') || !Object.hasOwn(value, 'output')) {
        throw new Error('Invalid model price');
      }
      for (const [metric, price] of Object.entries(value)) {
        if (metric === 'effective_from' || metric === 'source') {
          if (typeof price !== 'string') throw new Error('Invalid rate metadata');
          continue;
        }
        if (!allowed.has(metric) || typeof price !== 'number' || !Number.isFinite(price) || price < 0) throw new Error('Invalid rate');
      }
    }
    return { effective, rates };
  });
}
