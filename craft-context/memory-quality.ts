import { createHash } from "node:crypto";
import type { ContextIndexEntry, ContextLocalEvent } from './context-cli-store.ts';

// Date.parse accepts numbers and silently rolls invalid calendar days into the next month.
export function validInstant(value: string): boolean {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}(?:T(?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d(?:\.\d+)?)?(?:Z|[+-]\d{2}:\d{2}))?$/u.test(value)
      || !Number.isFinite(Date.parse(value))) return false;
  const date = value.slice(0, 10);
  return new Date(date).toISOString().startsWith(date);
}

export function timeBlock(entry: Pick<ContextIndexEntry, 'validFrom' | 'expiresAt'>, nowMs = Date.now()) {
  if (entry.validFrom !== undefined && !(Date.parse(entry.validFrom) <= nowMs)) return 'not-yet-valid';
  if (entry.expiresAt !== undefined && !(Date.parse(entry.expiresAt) > nowMs)) return 'expired';
  return null;
}

// Count independent tasks, not actions, host sessions or retries. A reported hit
// is still compatible with `effect`, but only a bound test receipt verifies it.
export function memoryQuality(events: readonly ContextLocalEvent[], id: string, revision: number) {
  const revoked = new Set(events.filter(e => e.type === 'revoke' && e.entryId === id).map(e => e.revokedEventId));
  const recalled = new Set<string>(), displayed = new Set<string>(), hosts = new Set<string>();
  const uses = new Map<string, string>(), evidence = new Map<string, string>();
  const adopted = new Set<string>(), successful = new Set<string>(), failed = new Set<string>();
  const verified = new Set<string>(), verifiedFail = new Set<string>(), assertions = new Set<string>();
  const counterExamples = new Set<string>();
  let revokedCount = 0, unboundDisplays = 0;
  for (const event of events) {
    const { taskId, useId, evidenceId, type } = event;
    if (event.entries?.some(row => row.id === id && row.revision === revision)) {
      if (type === 'recall' && taskId) recalled.add(taskId);
      if (type === 'display') {
        if (taskId) displayed.add(taskId);
        else unboundDisplays++;
        if (event.host) hosts.add(event.host);
      }
    }
    if (event.entryId !== id || event.revision !== revision) continue;
    if (revoked.has(event.eventId)) { revokedCount++; continue; }
    if (type === 'use' && useId && event.actionId && taskId) {
      uses.set(useId, taskId);
      adopted.add(taskId);
    }
    if (type !== 'feedback') continue;
    if (event.outcome === 'misleading') counterExamples.add(taskId || evidenceId || event.counterExample || event.eventId);
    if (!taskId || !useId || uses.get(useId) !== taskId) continue;
    if (event.outcome === 'misleading') failed.add(taskId);
    if (!evidenceId || evidenceId === useId || (evidence.has(evidenceId) && evidence.get(evidenceId) !== taskId)) continue;
    if (event.outcome === 'unknown') continue;
    evidence.set(evidenceId, taskId);
    if (event.outcome === 'hit') successful.add(taskId);
    if (event.outcome === 'fail') failed.add(taskId);
    if (event.verification) {
      verified.add(taskId);
      if (event.outcome === 'fail') verifiedFail.add(taskId);
      if (event.verification === 'assertions') assertions.add(taskId);
    }
  }
  for (const task of failed) successful.delete(task);
  const verifiedPass = [...verified].filter(task => successful.has(task)).length;
  return { revision, recalled: recalled.size, displayed: displayed.size, unboundDisplays, hosts: [...hosts].sort(),
    adopted: adopted.size, successful: successful.size, failed: failed.size, verified: verified.size,
    verifiedPass, verifiedFail: verifiedFail.size, assertions: assertions.size, counterExamples: counterExamples.size,
    revoked: revokedCount, unknown: adopted.size - verifiedPass - failed.size,
    verificationRate: adopted.size ? verified.size / adopted.size : null,
    verifiedPassRate: verified.size ? verifiedPass / verified.size : null };
}

// Stable local pointers, never executable examples or automatic endorsements.
export function suggestCases(events: readonly ContextLocalEvent[]) {
  const revoked = new Set(events.filter(e => e.type === 'revoke').map(e => e.revokedEventId));
  const uses = new Map<string, ContextLocalEvent>();
  const receipts = new Map<string,string>();
  const priority = {success:0, regression:1, counterexample:2};
  const cases = new Map<string, {kind:keyof typeof priority; source:string}>();
  for (const e of events) {
    if (revoked.has(e.eventId) || !e.useId || !e.taskId || !e.entryId || !e.revision) continue;
    if (e.type === 'use' && e.actionId) uses.set(e.useId,e);
    const use = uses.get(e.useId);
    if (e.type !== 'feedback' || !use || e.entryId !== use.entryId || e.taskId !== use.taskId || e.revision !== use.revision) continue;
    const source = createHash('sha256').update(JSON.stringify([e.taskId,e.entryId,e.revision])).digest('hex');
    if (e.outcome !== 'misleading') {
      if (!e.verification || !e.evidenceId || e.evidenceId === e.useId || !['fail','hit'].includes(e.outcome ?? '')) continue;
      if (receipts.has(e.evidenceId) && receipts.get(e.evidenceId) !== e.taskId) continue;
      receipts.set(e.evidenceId,e.taskId);
    }
    const kind = e.outcome === 'misleading' ? 'counterexample' : e.outcome === 'fail' ? 'regression' : 'success';
    const prior = cases.get(source);
    if (!prior || priority[kind] >= priority[prior.kind]) {
      const evidence = [source, kind, e.eventId, e.evidenceId];
      cases.set(source, {kind, source:createHash('sha256').update(JSON.stringify(evidence)).digest('hex')});
    }
  }
  return [...cases.values()];
}
