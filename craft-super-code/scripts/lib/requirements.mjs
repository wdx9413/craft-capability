import { isDeepStrictEqual } from 'node:util';
import { requireInput } from './tool-cli.mjs';
import { digest } from './worktree-snapshot.mjs';

const label = (s) => typeof s === 'string' && /^[\w-][\w.-]{0,79}$/u.test(s);
const text = (s) => typeof s === 'string' && s.length <= 1000 && s.trim();
const distinct = (a) => Array.isArray(a) && new Set(a).size === a.length;

function graph(rows) {
  requireInput(Array.isArray(rows) && rows.length && rows.length <= 256, 'Expected 1–256 requirements');
  const byId = new Map();
  for (const row of rows) {
    requireInput(label(row?.id) && !byId.has(row.id) && distinct(row.needs) &&
      row.needs.every(label) && distinct(row.acceptance) && row.acceptance.every(text) &&
      row.constraints && typeof row.constraints === 'object' && !Array.isArray(row.constraints) &&
      Object.entries(row.constraints).every(([key, value]) => label(key) && text(value)),
    'Expected distinct requirement IDs, dependencies, acceptance and constraints');
    byId.set(row.id, row);
  }
  const waves = [];
  const done = new Set();
  while (done.size < rows.length) {
    const wave = rows.filter((row) => !done.has(row.id) && row.needs.every((key) => done.has(key))).map((row) => row.id);
    requireInput(wave.length, 'Missing requirement or dependency cycle');
    waves.push(wave);
    for (const id of wave) done.add(id);
  }
  return { requirements: byId, waves };
}

// Compare the approved baseline and proposed specification without exposing their contents.
export function requirements(current, before) {
  const { requirements: next, waves } = graph(current);
  const prior = before === undefined ? new Map() : graph(before).requirements;
  const affected = new Set();
  const added = [];
  const changed = [];
  const missingAcceptance = [];
  const incompleteDesign = [];
  const constraints = new Map();
  for (const id of waves.flat()) {
    const row = next.get(id);
    if (!prior.has(id)) added.push(id);
    else if (!isDeepStrictEqual(row, prior.get(id))) changed.push(id);
    if (added.includes(id) || changed.includes(id) || row.needs.some((key) => affected.has(key))) affected.add(id);
    if (!row.acceptance.length) missingAcceptance.push(id);
    const d = row.design;
    if (!['flow', 'exception', 'decision', 'risk', 'rollback'].every((key) => text(d?.[key])) ||
      !distinct(d.alternatives) || d.alternatives.length < 2 || !d.alternatives.every(text) || !d.alternatives.includes(d.decision)) {
      incompleteDesign.push(id);
    }
    for (const [key, value] of Object.entries(row.constraints)) {
      const group = constraints.get(key) ?? { values: new Set(), owners: [] };
      group.values.add(value);
      group.owners.push(id);
      constraints.set(key, group);
    }
  }
  const conflicts = [...constraints].filter(([, g]) => g.values.size > 1)
    .map(([key, group]) => ({ key, owners: group.owners }));
  const removed = [...prior.keys()].filter((id) => !next.has(id));
  return {
    digest: digest(JSON.stringify(current)),
    waves,
    dispatch: waves.flatMap(wave => schedule(wave, next)),
    added,
    changed,
    removed,
    affected: [...affected],
    missingAcceptance,
    incompleteDesign,
    conflicts,
    advisory: true,
    code: missingAcceptance.length || incompleteDesign.length || conflicts.length ? 3 : 0,
  };
}

// Missing ownership is exclusive. Never infer authority from these advisory batches.
function schedule(wave, nodes) {
  const batches = [];
  for (const id of wave) {
    const { scopeFiles } = nodes.get(id);
    if (scopeFiles === undefined) {
      batches.push({ ids: [id] });
      continue;
    }
    requireInput(distinct(scopeFiles) && scopeFiles.length && scopeFiles.every(name =>
      text(name) && /^[\w.-]+(?:\/[\w.-]+)*$/u.test(name) &&
      name.split('/').every(part => !['.', '..', '.git'].includes(part))), 'Expected relative scope files');
    const paths = scopeFiles.map(name => name.toLowerCase());
    let batch = batches.find(entry => entry.owned && paths.every(name => !entry.owned.has(name)));
    if (!batch) {
      batch = { ids: [], owned: new Set() };
      batches.push(batch);
    }
    batch.ids.push(id);
    for (const name of paths) batch.owned.add(name);
  }
  return batches.map(batch => batch.ids);
}
