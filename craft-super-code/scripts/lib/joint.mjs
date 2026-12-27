import { canVerify, coordinate } from './coordination.mjs';
import { withResources } from './resource-lock.mjs';
import { businessImpact } from './scoped-impact.mjs';
import { prepareMapped, runDelivery } from './advance.mjs';
import { report } from './report.mjs';
import { checkRun } from './replay.mjs';
import { digest } from './worktree-snapshot.mjs';
import fs from 'node:fs';
import { computeTargetFingerprint } from './diff-fingerprint.mjs';
import { productStatus } from './delivery.mjs';
import { requireInput, safePath } from './tool-cli.mjs';
import { evaluateDeliveryEvidence, readTaskEvidence, readTaskState } from './task-state.mjs';

function jointBusiness(pending, scopes) {
  let providers;
  try {
    providers = JSON.parse(process.env.CRAFT_TASK_PROVIDERS ?? '{}');
    requireInput(providers && typeof providers === 'object' && !Array.isArray(providers),
      'Expected provider settings');
  } catch {
    return { status: 'disabled' };
  }
  if (Object.hasOwn(providers, 'impact')) return { status: 'disabled' };
  const focus = process.env.CRAFT_SLIM !== 'off' && !Object.hasOwn(providers, 'compression');
  return businessImpact(pending.map((repo) => scopes.get(repo.name)), { focus });
}

function inspect(root, repo, scopes) {
  const dir = safePath(root, repo.name);
  if (!fs.existsSync(`${dir}/.git`)) return { state: 'missing' };
  const snapshot = {};
  try {
    const current = computeTargetFingerprint(dir);
    requireInput(current.ok, 'Unreadable repository');
    snapshot.head = current.headSha;
    snapshot.commit = current.clean ? 'clean_tree' : 'uncommitted';
    const state = readTaskState(dir, { taskId: repo.task });
    const changedHead = state.task?.baseSha && state.task.baseSha !== current.headSha;
    requireInput(!changedHead || current.clean, 'Mixed committed and uncommitted changes');
    const fp = changedHead ? evaluateDeliveryEvidence(dir, { taskId: repo.task }).fingerprint : current;
    requireInput(fp.ok && fp.headSha === current.headSha && (!changedHead || fp.scope === 'commit'), 'Version drift');
    snapshot.diff = fp.digest;
    if (state.effectiveApproved && state.task.taskId === repo.task) {
      scopes.set(repo.name, { root: dir, scope: state.task.scopeFiles, changed: fp.files });
    }
    const status = productStatus(dir, repo.task, fp);
    const review = readTaskEvidence(dir, 'review', state);
    const verifiedAt = Date.parse(status.verification?.at);
    const ready = Number.isFinite(verifiedAt) && status.ready
      && status.stages.codeReview === 'pass' && review?.verdict === 'LGTM';
    return {
      state: ready ? 'accepted' : 'incomplete',
      stages: status.stages,
      plan: digest(JSON.stringify([state.task.planHash, state.task.planVersion])),
      ...snapshot,
      verifiedAt,
      items: new Map(status.rows.map((row) => [row.item, row.qa?.evidence])),
    };
  } catch { return { ...snapshot, state: 'unverified' }; }
}

// Keep the human attestation distinct from checked runner output.
function verifyContract(root, file, tests, binding, evidence) {
  if (!tests) {
    requireInput(file === undefined, 'Set contract.tests before supplying --file');
    const attested = Boolean(evidence?.startsWith(`joint-${binding} `) && evidence.trim().length > binding.length + 6);
    return { status: attested ? 'attested' : 'awaiting_qa', accepted: attested };
  }
  if (file === undefined) return { status: 'missing_report', accepted: false };
  const input = report(root, file);
  if (input?.binding !== binding) return { status: 'stale_report', accepted: false };
  const { runs } = input;
  if (!Array.isArray(runs) || runs.length !== tests.length ||
      tests.some(({ runner, item }, i) => runs[i]?.runner !== runner || runs[i].item !== item)) {
    return { status: 'incomplete_report', accepted: false };
  }
  const unverified = [];
  for (const [index, run] of runs.entries()) {
    if (checkRun(run, run.item) !== 'passed') unverified.push(index);
  }
  if (unverified.length) return { status: 'unverified', accepted: false, unverified };
  const qaReference = `joint-${binding} report-${digest(JSON.stringify(input))}`;
  const accepted = evidence === qaReference;
  return { status: accepted ? 'verified' : 'awaiting_qa', accepted, qaReference };
}

// Schedule a read-only handoff. Hosts still validate ownership in each repository.
function schedule(results, repo, info, execution) {
  const { name, task, needs } = repo;
  const dependencies = needs.map((key) => results.get(key));
  const waiting = dependencies.some((dep) => dep.state !== 'accepted');
  const blockedBy = needs.filter((key) => {
    const upstream = results.get(key);
    return upstream.state !== 'accepted' || upstream.verifiedAt > info.verifiedAt;
  });
  const state = blockedBy.length ? 'blocked' : info.state;
  if (!waiting && state !== 'accepted') {
    let action = 'resolve';
    if (info.state === 'incomplete') action = 'advance';
    if (state === 'blocked') action = 'reverify';
    execution.push({ name, task, action });
  }
  const inputs = digest(JSON.stringify(dependencies.map((dep) => dep.output)));
  const { head, diff, plan, verifiedAt, commit, stages } = info;
  const output = digest(JSON.stringify([inputs, name, task, head, diff, plan, verifiedAt]));
  results.set(name, {
    ...info,
    state,
    task,
    needs,
    inputs,
    output,
    blockedBy,
    stages: {
      local: info.state,
      commit: commit ?? 'unknown',
      push: 'unknown',
      merge: 'unknown',
      deployment: 'unknown',
      runtime: 'unknown',
      ...stages,
    },
  });
}

// Explicit, direct child repositories only. No commands from the project description.
function inspectJoint(root, plan, file, advisory) {
  const pending = plan?.repositories;
  requireInput(Array.isArray(pending) && pending.length >= 2 && pending.length <= 32, 'Expected 2–32 repositories');
  const names = new Set();
  const directories = new Set();
  for (const repo of pending) {
    requireInput(typeof repo?.name === 'string' && /^[\w-][\w.-]{0,99}$/u.test(repo.name) &&
      typeof repo.task === 'string' && /^[\w-][\w.-]{0,79}$/u.test(repo.task) &&
      Array.isArray(repo.needs) && new Set(repo.needs).size === repo.needs.length &&
      !names.has(repo.name), 'Invalid or duplicate repository');
    names.add(repo.name);
    const directory = safePath(root, repo.name);
    if (!fs.existsSync(directory)) continue;
    const canonical = fs.realpathSync(directory);
    requireInput(!directories.has(canonical), 'Duplicate directory');
    directories.add(canonical);
  }
  requireInput(names.has(plan.contract?.repository) && typeof plan.contract.item === 'string' &&
    plan.contract.item.trim(), 'Expected a joint acceptance item');
  const { tests } = plan.contract;
  if (tests !== undefined) {
    requireInput(Array.isArray(tests) && tests.length > 0 && tests.length <= 64 &&
      tests.every((row) => ['jest', 'pytest', 'go'].includes(row?.runner) &&
        typeof row.item === 'string' && row.item.trim() && row.item.length <= 500) &&
      new Set(tests.map(({ runner, item }) => JSON.stringify([runner, item]))).size
        === tests.length,
    'Expected 1–64 unique contract tests with runner and item');
  }
  // The integration owner must also wait for independent terminal branches.
  const terminal = plan.contract.repository;
  const consumed = new Set(pending.flatMap((repo) => repo.needs));
  requireInput(!consumed.has(terminal), 'Integration must run last');
  const extra = [...names].filter((key) => key !== terminal && !consumed.has(key));
  const graph = pending.map((repo) => (repo.name === terminal
    ? { ...repo, needs: [...repo.needs, ...extra] } : repo));
  const execution = [];
  const scopes = new Map();
  const results = new Map();
  const waves = [];
  while (results.size < pending.length) {
    const wave = graph.filter((r) => !results.has(r.name)
      && r.needs.every((name) => results.has(name)));
    requireInput(wave.length, 'Dependency cycle or missing dependency');
    // Keep independent repositories using the same environment or exclusive resource apart.
    const batches = [];
    for (const repo of wave) {
      const resources = repo.resources ?? [];
      requireInput(Array.isArray(resources) && resources.length <= 64 &&
        resources.every((key) => typeof key === 'string' && /^[a-z0-9_-]{1,80}$/iu.test(key)), 'Invalid shared resources');
      const keys = resources.map((key) => key.toLowerCase());
      let batch = batches.find((group) => keys.every((key) => !group.held.has(key)));
      if (!batch) {
        batch = { names: [], held: new Set() };
        batches.push(batch);
      }
      batch.names.push(repo.name);
      for (const key of keys) batch.held.add(key);
    }
    waves.push(...batches.map((batch) => batch.names));
    for (const repo of wave) schedule(results, repo, inspect(root, repo, scopes), execution);
  }
  const owner = results.get(plan.contract.repository);
  const repositories = [...results].map(([name, info]) => ({
    name,
    ...info,
    items: undefined,
    commit: undefined,
  }));
  // A consumer that was verified before the producer must be rechecked.
  const identity = [plan.contract.repository, plan.contract.item,
    pending.map(({ name, task, needs }) => [name, task, needs]),
    repositories.map(({ name, head, diff, verifiedAt }) => [name, head, diff, verifiedAt])];
  if (pending.some((repo) => repo.resources !== undefined)) {
    identity.push(pending.map((repo) => repo.resources));
  }
  if (tests) identity.push(tests.map(({ runner, item }) => [runner, item]));
  identity.push(repositories.map((r) => r.plan));
  const binding = digest(JSON.stringify(identity));
  const evidence = owner.items?.get(plan.contract.item);
  const contract = verifyContract(root, file, tests, binding, evidence);
  const ready = repositories.every((info) => info.state === 'accepted' && info.verifiedAt <= owner.verifiedAt)
    && contract.accepted;
  if (!ready && !execution.length) {
    execution.push({ name: terminal, task: owner.task, action: 'joint' });
  }
  const business = advisory ?? jointBusiness(pending, scopes);
  const result = { ready,
    binding,
    waves,
    execution,
    repositories,
    contract,
    business,
    code: ready ? 0 : 3 };
  if (plan.workers !== undefined || plan.sharedFacts !== undefined ||
    plan.agentResults !== undefined) {
    result.coordination = coordinate(plan, binding, waves, execution, scopes);
  }
  return result;
}

const verifiedSteps = new Set(['coverage', 'review', 'qa', 'acceptance_gate']);

// Preflight the entire earliest outstanding wave before running even its first test.
function prepareWave(root, current, mapped) {
  const wave = current.waves.find((names) => names.includes(current.execution[0]?.name));
  requireInput(wave && Array.isArray(mapped) && mapped.length, 'Expected mapped wave');
  const pending = [];
  const steps = current.execution.filter((step) => wave.includes(step.name));
  requireInput(canVerify(current.coordination, steps), 'Resolve coordination before mapped verification');
  for (const { name, task, action } of steps) {
    requireInput(action === 'advance', 'Resolve blocked repositories first');
    const dir = safePath(root, name);
    const next = prepareMapped(dir, task);
    if (verifiedSteps.has(next.action)) continue;
    const entry = mapped[pending.length];
    requireInput(next.action === 'verify' && entry?.name === name && entry.binding === next.binding,
      'Expected approved mapped bindings in execution order');
    pending.push({ dir, name, task, binding: next.binding, validateOwner: next.validateOwner });
  }
  requireInput(pending.length === mapped.length, 'Unexpected mapped repositories');
  return pending;
}

// Verification may update its own receipt, never another target or its checkpoints.
function drifted(before, after, name) {
  return before.repositories.some((repo, i) => {
    const next = after.repositories[i];
    const snapshot = ({ head, diff, plan }) => JSON.stringify([head, diff, plan]);
    if (repo.name === name) return snapshot(repo) !== snapshot(next);
    const evidence = ({ verifiedAt, state, stages }) => JSON.stringify([verifiedAt, state, stages]);
    return snapshot(repo) !== snapshot(next) || evidence(repo) !== evidence(next);
  });
}

export function joint(root, plan, file, expected) {
  let current = inspectJoint(root, plan, file);
  if (expected === undefined) return current;
  requireInput(expected === current.binding, 'Expected current joint binding');
  const pending = prepareWave(root, current, plan.mapped);
  // Recheck ownership, bindings and coordination. A slow optional Git history lookup
  // must not invalidate unchanged verification targets or expand the approved wave.
  const preflight = inspectJoint(root, plan, file, current.business);
  requireInput(JSON.stringify(current) === JSON.stringify(preflight),
    'Joint state changed during preflight');
  const runs = [];
  for (const { name, task, dir, binding, validateOwner } of pending) {
    safePath(root, name);
    validateOwner();
    const { resources = [] } = plan.repositories.find((repo) => repo.name === name);
    const result = withResources(dir, resources, () => runDelivery(dir, task, binding));
    const { action, verificationExit, stop } = result;
    if (action === 'pause') return { ...current, runs, stop };
    runs.push({ name, action, verificationExit });
    const after = inspectJoint(root, plan, file);
    if (drifted(current, after, name)) return { ...after, runs, stop: 'drift' };
    if (verificationExit !== 0 || !verifiedSteps.has(action)) {
      return { ...after, runs, stop: action };
    }
    if (runs.length < pending.length &&
      !canVerify(after.coordination, pending.slice(runs.length))) {
      return { ...after, runs, stop: 'coordination' };
    }
    current = after;
  }
  return { ...current, runs, stop: 'host' };
}
