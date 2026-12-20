import { createHash } from 'node:crypto';
import { check, count } from '../../craft-common/craft-common-base/advice.mjs';

const sources = ['personal', 'team', 'project', 'repository', 'task',
  'branches', 'config', 'localConfig'];
const kinds = ['workflow', 'branch', 'contract', 'domain', 'preference', 'lesson', 'constraint'];
const readable = new Set(['trunk', 'test', 'staging', 'release', 'checks', 'style',
  'unit', 'integration', 'contract', 'manual', 'review', 'required', 'optional',
  'node', 'python', 'go', 'java', 'typescript', 'lint', 'build', 'format']);
const ageLimit = 30 * 86400000;
const hash = (text) => createHash('sha256').update(text).digest('hex');

function validText(value) {
  return typeof value === 'string' && value.trim().length > 0 && value.length <= 256;
}

function relevant(row, source, task) {
  if (source === 'task' || row.taskId !== undefined) {
    check(validText(row.taskId));
    if (row.taskId !== task.taskId) return false;
  }
  if (row.path !== undefined) {
    check(validText(row.path));
    if (!task.scopeFiles.some((file) => file === row.path || file.startsWith(`${row.path}/`))) return false;
  }
  if (row.keyword !== undefined) {
    check(validText(row.keyword));
    const text = [task.planSummary, ...task.acceptanceItems, ...task.scopeFiles].join('\n');
    if (!text.toLowerCase().includes(row.keyword.toLowerCase())) return false;
  }
  return true;
}

function normalize(row, source, index, now) {
  check(kinds.includes(row.kind) && validText(row.key) && validText(row.value));
  check(row.revoked === undefined || typeof row.revoked === 'boolean');
  const verified = count(row.verifiedAt ?? 0);
  const evidenceHash = row.evidence === undefined ? null : hash(row.evidence);
  const expired = (row.expiresAt !== undefined && count(row.expiresAt) <= now) ||
    (verified > 0 && now - verified >= ageLimit);
  const current = verified > 0 && verified <= now && validText(row.evidence);
  const entry = {
    source,
    index,
    kind: row.kind,
    keyHash: hash(row.key),
    valueHash: hash(row.value),
    evidenceHash,
    key: readable.has(row.key) ? row.key : null,
    value: readable.has(row.value) ? row.value : null,
    state: 'current',
  };
  if (row.revoked) entry.state = 'revoked';
  else if (expired) entry.state = 'expired';
  else if (!current) entry.state = 'unverified';
  return entry;
}

// Higher priority never silently overwrites a conflicting observation or a revocation.
export function govern(layers, task, now, unavailable = []) {
  count(now);
  check(layers && typeof layers === 'object' && !Array.isArray(layers));
  const facts = [];
  const groups = new Map();
  for (const [source, rows] of Object.entries(layers)) {
    check(sources.includes(source));
    const batch = [];
    try {
      check(Array.isArray(rows) && rows.length <= 32);
      for (const [index, row] of rows.entries()) {
        if (relevant(row, source, task)) batch.push(normalize(row, source, index, now));
      }
    } catch {
      unavailable.push(source);
      continue;
    }
    for (const fact of batch) {
      const key = fact.kind + fact.keyHash;
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push(fact);
      facts.push(fact);
    }
  }
  let conflicts = 0;
  for (const group of groups.values()) {
    const withdrawn = group.some((item) => item.state === 'revoked');
    const live = group.filter((item) => item.state !== 'expired');
    const conflict = !withdrawn && new Set(live.map((item) => item.valueHash)).size > 1;
    if (conflict) conflicts++;
    for (const item of group) {
      item.action = 'revalidate';
      if (withdrawn) item.action = 'withdraw';
      else if (conflict) item.action = 'resolve_conflict';
      else if (!unavailable.length && item.state === 'current') item.action = 'consult';
      item.confidence = item.action === 'consult' ? 'reported' : 'low';
    }
  }
  const status = facts.length ? 'available' : 'unknown';
  return { advisory: true,
    status: unavailable.length ? 'partial' : status,
    facts,
    conflicts,
    unavailable,
    expired: facts.filter((item) => item.state === 'expired').length,
    revoked: facts.filter((item) => item.state === 'revoked').length,
    revalidate: facts.filter((item) => item.action === 'revalidate').length };
}
