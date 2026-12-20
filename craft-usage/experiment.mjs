import { check, count, rows, token } from '../../craft-common/craft-common-base/advice.mjs';

const hash = (value) => typeof value === 'string' && /^[a-f0-9]{64}$/u.test(value);
const roles = ['slim', 'usage', 'super-code', 'context', 'codebase', 'datasec'];

function measure(row, task, builds) {
  for (const field of ['model_digest', 'environment_digest', 'task_digest']) {
    check(hash(task[field]) && task[field] === row[field]);
  }
  const chosen = rows(row.chosen);
  check(row.selection === 'free' && row.executed === Boolean(chosen.length));
  check(count(row.calls) >= chosen.length && new Set(chosen).size === chosen.length);
  check(chosen.every((role) => roles.includes(role)));
  if (chosen.length) {
    const id = [...chosen].sort().join('/');
    check(row.mode === 'plugins' && hash(row.tool_digest));
    if (builds.has(id)) check(builds.get(id) === row.tool_digest);
    builds.set(id, row.tool_digest);
  } else check(!row.tool_digest);
  check(typeof row.ok === 'boolean' && ['passed', 'rejected'].includes(row.independent_review));
  check(Number.isSafeInteger(row.exit) && (row.exit === 0 || !row.ok));
  check(row.ok === (row.independent_review === 'passed'));
  const accepted = row.ok;
  if (row.usage.cached_input_tokens !== undefined) {
    check(count(row.usage.cached_input_tokens) <= row.usage.input_tokens);
  }
  const tokens = count(count(row.usage.input_tokens) + count(row.usage.output_tokens));
  check(tokens > 0 && count(row.ms) > 0);
  return { accepted, tokens, ms: row.ms, interventions: count(row.human_interventions) };
}

function totals(observations) {
  const sum = (key) => observations.reduce((total, row) => count(total + Number(row[key])), 0);
  const accepted = sum('accepted');
  const tokens = sum('tokens');
  return { accepted, tokens, ms: sum('ms'), tokensPerSuccess: accepted ? tokens / accepted : null };
}

// Every attempt remains in the denominator, including failures and non-adoption.
export function compare({ manifest, rounds, strategy }) {
  const tasks = rows(manifest);
  check(tasks.length >= 2 && rows(rounds).length >= 3 && rounds.length <= 30);
  check(['focus', 'balanced'].includes(strategy));
  check(new Set(tasks.map((task) => token(task.name))).size === tasks.length);
  check(new Set(tasks.map((task) => task.task_digest)).size === tasks.length);
  const replay = [];
  const builds = new Map();
  const seen = new Set();
  const previous = new Map();
  const native = [];
  const plugins = [];
  const byRole = {};
  let invoked = 0;
  for (const [roundIndex, round] of rounds.entries()) {
    check(rows(round).length === tasks.length * 2);
    for (const [taskIndex, task] of tasks.entries()) {
      const pair = round.filter((row) => row.name === task.name);
      check(pair.length === 2 && previous.get(task.name) !== pair[0].mode);
      previous.set(task.name, pair[0].mode);
      const base = pair.find((row) => row.mode === 'native');
      const trial = pair.find((row) => row.mode === 'plugins');
      check(base && trial);
      const before = measure(base, task, builds);
      const after = measure(trial, task, builds);
      const signature = JSON.stringify([taskIndex, before, after, [...trial.chosen].sort()]);
      check(!seen.has(signature));
      seen.add(signature);
      native.push(before);
      plugins.push(after);
      if (trial.executed) {
        check(trial.strategy === strategy);
        invoked++;
      }
      const saved = before.tokens - after.tokens;
      for (const role of trial.chosen) {
        byRole[role] ??= { observed: 0, accepted: 0, pairedTokenDelta: 0 };
        const group = byRole[role];
        group.observed++;
        group.accepted += Number(after.accepted);
        group.pairedTokenDelta -= saved;
      }
      if (!after.accepted || saved < 0 || after.ms > before.ms ||
          after.interventions > before.interventions) replay.push([roundIndex, taskIndex]);
    }
  }
  const baseline = totals(native);
  const candidate = totals(plugins);
  const adoption = invoked / plugins.length;
  const eligible = !replay.length && adoption === 1 && candidate.tokens < baseline.tokens;
  return { native: baseline,
    plugins: candidate,
    adoption,
    byRole,
    replay,
    eligible,
    causal: false };
}
