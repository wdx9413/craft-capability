import { digest } from './worktree-snapshot.mjs';
import { requireInput } from './tool-cli.mjs';

const id = (value) => typeof value === 'string' && /^[a-z][a-z0-9_-]{0,39}$/u.test(value);
const hash = (value) => typeof value === 'string' && /^[a-f0-9]{64}$/u.test(value);
const invalid = 'Expected bounded coordination records';

function list(value) {
  requireInput(Array.isArray(value) && value.length <= 64, invalid);
  return value;
}

function skills(row) {
  const tags = list(row.skills ?? []);
  requireInput(tags.every(id) && new Set(tags).size === tags.length, invalid);
  return tags;
}

// An augmenting path can move a generalist to leave room for a constrained job.
function match(jobs) {
  const byWorker = new Map();
  function assign(job, seen) {
    for (const worker of job.candidates) {
      if (seen.has(worker)) continue;
      seen.add(worker);
      const previous = byWorker.get(worker);
      if (!previous || assign(previous, seen)) {
        byWorker.set(worker, job);
        return true;
      }
    }
    return false;
  }
  for (const job of jobs) assign(job, new Set());
  return byWorker;
}

function reconcile(assignments, records) {
  const results = [];
  const current = new Map();
  for (const [index, row] of list(records).entries()) {
    requireInput(id(row?.worker) && typeof row.name === 'string' && hash(row.binding) &&
      hash(row.evidenceHash) && ['complete', 'blocked', 'findings'].includes(row.status), invalid);
    const job = assignments.find((item) => item.worker === row.worker && item.name === row.name &&
      item.binding === row.binding);
    const reply = { index, action: 'stale' };
    results.push(reply);
    if (!job) continue;
    const earlier = current.get(job);
    if (earlier) {
      earlier.action = 'resolve_conflict';
      reply.action = 'resolve_conflict';
    } else {
      current.set(job, reply);
      reply.action = row.status === 'complete' ? 'verify_locally' : 'investigate';
    }
  }
  for (const [job, reply] of current) job.handoff = reply.action;
  return results;
}

export function coordinate(plan, binding, waves, execution, scopes) {
  const workers = list(plan.workers).map((row) => {
    requireInput(id(row?.id) && ['idle', 'busy', 'offline'].includes(row.state), invalid);
    const held = list(row.held ?? []);
    requireInput(held.every(id) && (!held.length || row.state !== 'idle'), invalid);
    return { id: row.id, state: row.state, skills: skills(row), held };
  });
  requireInput(new Set(workers.map((row) => row.id)).size === workers.length, invalid);
  const facts = list(plan.sharedFacts ?? []).map((row) => {
    requireInput(id(row?.key) && hash(row.digest), invalid);
    return { key: row.key, digest: row.digest };
  });
  requireInput(new Set(facts.map((row) => row.key)).size === facts.length, 'Conflicting shared facts');
  const held = new Set(workers.flatMap((worker) => worker.held));
  const reserved = new Set(plan.repositories
    .filter((repo) => repo.resources?.some((name) => held.has(name.toLowerCase())))
    .map((repo) => repo.name));
  const requirements = new Map(plan.repositories.map((repo) => [repo.name, skills(repo)]));
  const wave = waves.find((names) => names.includes(execution[0]?.name));
  const jobs = [];
  const deferred = [];
  for (const step of execution) {
    const { name } = step;
    if (!wave.includes(name)) deferred.push({ name, reason: 'later_wave' });
    else if (reserved.has(name)) deferred.push({ name, reason: 'resource_busy' });
    else if (!scopes.has(name) || step.action === 'resolve') {
      deferred.push({ name, reason: 'inspect_scope' });
    } else {
      const tags = requirements.get(name);
      const candidates = workers.filter((worker) => worker.state === 'idle' &&
        tags.every((tag) => worker.skills.includes(tag)));
      jobs.push({ step, tags, candidates });
    }
  }
  const assignments = [];
  const snapshot = digest(JSON.stringify([binding, workers, facts, [...requirements]]));
  for (const [worker, job] of match(jobs)) {
    const { scope } = scopes.get(job.step.name);
    const scopeHash = digest(JSON.stringify(scope));
    const key = digest(JSON.stringify([snapshot, job.step, worker.id, scopeHash]));
    assignments.push({ ...job.step,
      worker: worker.id,
      skills: job.tags,
      scopeHash,
      files: scope.length,
      binding: key,
      handoff: 'proposed' });
  }
  for (const job of jobs) {
    if (!assignments.some((item) => item.name === job.step.name)) {
      deferred.push({ name: job.step.name, reason: 'no_available_worker' });
    }
  }
  const results = reconcile(assignments, plan.agentResults ?? []);
  return { advisory: true, facts, assignments, deferred, results };
}

export function canVerify(coordination, steps) {
  if (!coordination) return true;
  const { assignments, results } = coordination;
  return results.every((row) => row.action === 'verify_locally') &&
    steps.every(({ name }) => assignments.some((job) => job.name === name && job.action === 'advance'));
}
