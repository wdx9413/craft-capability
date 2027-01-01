import { assessGoal } from '../shared/goal.mjs';
import { advise as context } from '../craft-context/advice.mjs';
import { advise as codebase } from '../craft-codebase/advice.mjs';
import { advise as slim } from '../craft-slim/advice.mjs';
import { advise as usage } from '../craft-usage/advice.mjs';
import { advise as datasec } from '../craft-datasec/advice.mjs';
import { check, count, rows, token, resolveClaims } from '../../craft-common/craft-common-base/advice.mjs';

const actions = new Map([
  ['environment', 'check_environment'], ['implementation', 'isolate_change'],
  ['test', 'reproduce_assertion'], ['design', 'revisit_design'],
]);

export function recovery({ action, stop, failures, failureKind }) {
  if (stop === 'rediagnose' || failures >= 3) return 'change_hypothesis';
  if (action === 'repair') return actions.get(failureKind) ?? 'classify_failure';
  if (stop === 'no_progress') return 'inspect_blocker';
  return action;
}

// Check before provider selection: even a completed node must not consume a goal as evidence.
export function isEngineeringPlan(input) {
  return input.kind !== 'goal' && !Object.values(input.sources ?? {}).some(source => source?.kind === 'goal');
}

export function advise(input) {
  if (input.kind === 'goal') return assessGoal(input, { check, rows, token });
  check(isEngineeringPlan(input));
  const claims = resolveClaims(input);
  const states = new Map(claims.map((row) => [row.id, row.state]));
  const pending = new Map();
  for (const row of rows(input.nodes)) {
    check(!pending.has(token(row.id)) && typeof row.done === 'boolean');
    pending.set(row.id, row);
  }
  const providers = new Map();
  for (const row of rows(input.providers ?? [])) {
    const role = token(row.role);
    check(!providers.has(role));
    const available = row.task === input.task && row.revision === input.revision &&
      row.status === 'ok' && count(row.durationMs) <= 5000;
    providers.set(role, available ? token(row.source) : null);
  }
  const analysis = {};
  const unavailable = [];
  const sources = input.sources ?? {};
  for (const [role, evaluate] of Object.entries({ context, codebase, slim, usage, datasec })) {
    if (!Object.hasOwn(sources, role) || providers.has(role)) continue;
    try {
      const source = sources[role];
      check(source.task === input.task && source.revision === input.revision);
      analysis[role] = evaluate({ ...source, claims: input.claims });
      providers.set(role, 'local');
    } catch {
      unavailable.push(role);
    }
  }
  const finished = new Set();
  const redo = new Set();
  const blocked = new Set();
  const batches = [];
  const steps = [];
  while (pending.size) {
    const wave = [...pending.values()].filter((row) =>
      rows(row.needs).every((id) => finished.has(id)));
    check(wave.length);
    const groups = [];
    for (const row of wave) {
      const { id } = row;
      pending.delete(id);
      finished.add(id);
      const invalid = rows(row.claims).filter((key) => !['observed', 'supported'].includes(states.get(key)));
      const upstream = row.needs.some((key) => redo.has(key));
      const resources = rows(row.resources).map((value) => token(value).toLowerCase());
      const missing = rows(row.roles).filter((role) => !providers.get(token(role)));
      const failures = count(row.failures ?? 0);
      // An isolated prompt probe cannot attest to the active session.
      const protectedStep = row.roles.includes('datasec');
      const impact = analysis.codebase;
      const retest = impact && row.repo && (impact.partial || impact.retest.includes(row.repo));
      const repeated = analysis.usage?.reconsider.includes(id);
      if (row.done && !invalid.length && !upstream && !failures && !protectedStep &&
        !retest && !repeated) continue;
      redo.add(id);
      let action = 'implement';
      if (row.needs.some((key) => blocked.has(key))) action = 'wait';
      else if (protectedStep) action = 'confirm_active_protection';
      else if (invalid.length) action = 'replan';
      else if (repeated) action = 'change_hypothesis';
      else if (failures) action = recovery({ action: 'repair', failures, failureKind: row.failureKind });
      else if (upstream || retest) action = 'reverify';
      else if (missing.length) action = 'manual_investigation';
      steps.push({ id, action, invalid, missing });
      if (['wait', 'confirm_active_protection', 'replan', 'change_hypothesis'].includes(action)) {
        blocked.add(id);
        continue;
      }
      let batch = groups.find((group) => resources.length && group.owned.size &&
        resources.every((key) => !group.owned.has(key)));
      if (!batch) {
        batch = { ids: [], owned: new Set() };
        groups.push(batch);
      }
      batch.ids.push(id);
      for (const key of resources) batch.owned.add(key);
    }
    batches.push(...groups.map((group) => group.ids));
  }
  return { analysis, unavailable, claims, steps, batches, blocked: [...blocked], next: batches[0] ?? [], independentQA: 'required' };
}
