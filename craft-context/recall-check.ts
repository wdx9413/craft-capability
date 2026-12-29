import { type CraftContextStore, fitUntrustedBlocks, automaticBlocks } from './context-cli-store.ts';

// Run against the automatic retrieval path and its display budget, without recording impressions.
export function checkRecall(store: CraftContextStore, cases: unknown) {
  if (!Array.isArray(cases) || !cases.length || cases.length > 100) throw Error('Invalid cases');
  const failed:number[] = [];
  const incomplete:number[] = [];
  let pointers = 0;
  let positive = 0, hits = 0, falsePositives = 0, first = 0;
  const health = store.pipeline();
  if (health.unavailable.length) throw Error('Unavailable index');
  for (const [index,row] of cases.entries()) {
    if (!row || typeof row.query !== 'string' || !row.query.trim() || row.query.length>500 ||
        !(row.expected === null || (typeof row.expected === 'string' && row.expected.trim())) ||
        Object.keys(row).some(k=>!['query','expected','pressure'].includes(k)) ||
        (row.pressure !== undefined && typeof row.pressure !== 'boolean')) throw Error('Invalid case');
    const {items, scanTruncated} = store.search(row.query,{ recordRecall:false, reconciled:true,
      automatic:{seen:new Set(),visible:[],globalOnly:false} });
    // A partial scan cannot certify a miss or establish the correct ranking.
    if (scanTruncated) {
      incomplete.push(index + 1);
      failed.push(index + 1);
      continue;
    }
    const budget = row.pressure ? 800 : 1200;
    const prepared = automaticBlocks(items,budget);
    const {indices} = fitUntrustedBlocks(prepared.blocks,budget,row.pressure ? 1 : 3);
    if (prepared.pointer && indices.includes(0)) pointers++;
    const displayed = indices.filter(i=>!prepared.pointer || i!==0).map(i=>items[i].entry.id);
    if (row.expected === null) {
      if (indices.length) { falsePositives++; failed.push(index+1); }
    } else {
      positive++;
      if (displayed.includes(row.expected)) hits++; else failed.push(index+1);
      if (displayed[0] === row.expected) first++;
    }
  }
  const negative = cases.length-positive-incomplete.length;
  return {positive,negative,failed,...(incomplete.length ? {incomplete} : {}),...(pointers ? {pointers} : {}),top1:positive ? first/positive : null,
    recall:positive ? hits/positive : null,falsePositiveRate:negative ? falsePositives/negative : null};
}
