import path from 'node:path';
import fs from 'node:fs';
import { atomic, digest } from './worktree-snapshot.mjs';
import { productStatus } from './delivery.mjs';
import { readEvidence } from './report.mjs';
import { getTaskDir } from './task-state.mjs';
import { safePath, requireInput } from './tool-cli.mjs';

const hash = (data) => digest(JSON.stringify(data));
const stages = ['push', 'merge', 'configuration', 'migration', 'deployment', 'runtime'];
const indices = (names, scope) => [...new Set(names.map((file) => scope.indexOf(file)))]
  .filter((index) => index >= 0);

function read(root, file) {
  if (!fs.lstatSync(file, { throwIfNoEntry: false })) return null;
  return JSON.parse(readEvidence(root, file, 256 * 1024));
}

function baseline(root, dir, task) {
  const spec = read(root, path.join(dir, 'requirements.json'));
  if (!spec) return { status: 'unknown' };
  if (spec.planHash !== task.planHash) return { status: 'stale' };
  requireInput(Array.isArray(spec.requirements) && spec.requirements.length > 0 &&
    spec.requirements.length <= 256, 'Invalid requirement source');
  const gaps = [];
  const claimed = new Set();
  for (const [index, row] of spec.requirements.entries()) {
    const missing = row.acceptance.filter((item) => !task.acceptanceItems.includes(item));
    for (const item of row.acceptance) claimed.add(item);
    const outside = row.scopeFiles.filter((name) => !task.scopeFiles.includes(name));
    if (!row.acceptance.length || missing.length || outside.length) {
      gaps.push({ index, missing: missing.length, outside: outside.length });
    }
  }
  const extra = task.acceptanceItems.flatMap((item, index) => (claimed.has(item) ? [] : [index]));
  return { status: 'compared', gaps, extra, binding: hash(spec) };
}

function audit(task, files, rows) {
  const scope = task.scopeFiles;
  const linked = new Set();
  const items = rows.map((row, index) => {
    const sources = row.files ?? [];
    const tests = row.tests ?? [];
    const paths = [...sources, ...tests];
    for (const file of paths) linked.add(file);
    const outside = paths.filter((name) => !scope.includes(name)).length;
    const missing = [];
    if (!sources.length) missing.push('implementation');
    if (!tests.length) missing.push('tests');
    if (!row.tested) missing.push('verification');
    if (row.qa?.result !== 'pass') missing.push('acceptance');
    return { index, missing, outside, tests: indices(tests, scope) };
  });
  const orphaned = indices(files.filter((file) => !linked.has(file)), scope);
  const outside = files.filter((file) => !scope.includes(file)).length;
  return { items, orphaned, outside };
}

function track(observations, now) {
  return stages.map((stage) => {
    const row = observations[stage];
    const result = row?.result;
    const age = now - Date.parse(row?.at);
    if (!['pass', 'fail', 'unknown', 'not-run', 'blocked'].includes(result) ||
      !(age >= 0 && age <= 86400000)) return { stage, status: 'unknown', next: 'recheck' };
    return { stage,
      status: `reported_${result}`,
      target: hash(row.target),
      evidence: hash(row.evidence),
      next: result === 'pass' ? 'confirm_effect' : 'investigate' };
  });
}

// Build a red/green replay specification using only indices into approved files and map entries.
function regression(root, task, rows, params) {
  const { signature, impact, failures } = params;
  const scope = task.scopeFiles;
  const source = scope.findIndex((name) => name === signature?.file ||
    path.join(root, name) === signature?.file);
  const cases = [];
  const recommended = indices(impact?.candidates ?? [], scope);
  for (const [item, row] of rows.entries()) {
    if (!row.tests) continue;
    const direct = [...row.files, ...row.tests].includes(scope[source]);
    const selected = indices(row.tests, scope);
    for (const test of selected) {
      let priority = recommended.includes(test) ? 2 : 3;
      if (direct) priority = 1;
      if (test === source) priority = 0;
      const node = /^[\w][\w./-]*\.[cm]?js$/u.test(scope[test]);
      cases.push({ item,
        test,
        priority,
        assert: { before: 'failure_at_anchor', after: 'exit_zero_with_assertions' },
        entry: hash(row.entry),
        expected: hash(row.expected),
        runner: node ? 'mapped_node' : 'external',
        argv: node ? ['--test', { scopeIndex: test }] : null });
    }
  }
  cases.sort((a, b) => a.priority - b.priority);
  return { source,
    line: Number.isSafeInteger(signature?.line) && signature.line > 0 ? signature.line : null,
    failure: hash([signature, params.revision, params.checks.verify.status]),
    strategy: failures > 1 ? 'expand_dependencies' : 'isolate_first',
    selected: cases.slice(0, failures > 1 ? cases.length : 1),
    total: cases.length,
    steps: cases.length
      ? ['reproduce_failure', 'assert_expected', 'rerun_all_mapped', 'independent_qa']
      : ['add_reproducer', 'map_acceptance'] };
}

function checkpoint(root, file, task, params, now, goal, progress, status) {
  const old = read(root, file);
  const identity = hash([task.taskId, task.branch, task.planHash, task.planVersion, goal]);
  const { revision } = params;
  if (old) {
    const { key, at, ...state } = old;
    requireInput(hash(state) === key && Number.isFinite(at), 'Invalid checkpoint');
  }
  const session = hash([process.env.SC_SESSION_ID, process.env.CODEX_THREAD_ID]);
  const changed = Boolean(old && old.goal !== goal);
  const changes = old ? [...old.changes, old.goal] : [];
  requireInput(Array.isArray(changes) && changes.every((value) =>
    typeof value === 'string' && /^[a-f0-9]{64}$/u.test(value)), 'Invalid goal history');
  if (!changed && old) changes.pop();
  const contract = hash(status.rows.map(({ item, tests, entry, expected }) =>
    [item, tests, entry, expected]));
  const { verify } = params.checks;
  let red = old?.identity === identity ? old.red : null;
  let replay = 'none';
  if (params.action === 'repair' && verify.status === 'fail' &&
      verify.receipt?.diffHash === params.fingerprint.digest &&
      status.rows.some((row) => row.tests)) {
    red = { contract, revision };
    replay = 'failed_run';
  } else if (red) {
    replay = 'replay_required';
    if (red.contract !== contract) replay = 'remap';
    else if (status.verification && verify.status === 'pass' && red.revision !== revision) {
      replay = 'mapped_suite_passed';
    }
    red = { contract: String(red.contract), revision: String(red.revision) };
  }
  const record = { identity, revision, session, goal, changes: changes.slice(-8), progress, red };
  const key = hash(record);
  let resume = 'start';
  if (old) {
    resume = old.identity === identity && old.revision === revision ? 'resume' : 'revalidate';
  }
  const crossDay = old && Math.floor(old.at / 86400000) !== Math.floor(now / 86400000);
  const crossSession = Boolean(old && old.session !== session);
  if (old?.key !== key || crossDay) {
    params.validateOwner();
    const data = JSON.stringify({ ...record, key, at: now });
    requireInput(Buffer.byteLength(data) <= 256 * 1024, 'Checkpoint too large');
    atomic(safePath(root, file), data);
    requireInput(readEvidence(root, file, 256 * 1024) === data, 'Checkpoint unavailable');
  }
  return { action: resume,
    replay,
    crossDay: Boolean(crossDay),
    crossSession,
    changed,
    history: record.changes,
    progressChanged: Boolean(old && old.progress !== progress),
    key };
}

export function assurance(root, task, params) {
  const authority = { grants: [],
    readOnly: params.analysis?.goal?.constraints.includes('read_only') === true,
    confirm: ['scope', 'shared_write', 'migration', 'deployment',
      'production', 'agent_launch', 'external_send'] };
  const result = { advisory: true, authority };
  if (authority.readOnly) return { ...result, resume: { action: 'check_read_only' } };
  if (!params.approved || params.blocked) {
    return { ...result, resume: { action: params.blocked ? 'inspect_artifacts' : 'renew_plan' } };
  }
  try {
    const now = params.now ?? Date.now();
    const dir = getTaskDir(root, task.taskId);
    const status = task.acceptanceItems.length && !params.fingerprint.clean
      ? productStatus(root, task.taskId, params.fingerprint)
      : { rows: task.acceptanceItems.map((item) => ({ item })), observations: {} };
    const requirements = audit(task, params.files, status.rows);
    requirements.original = baseline(root, dir, task);
    const rollout = track(status.observations, now);
    const goal = hash([task.planSummary, task.acceptanceItems, task.scopeFiles,
      requirements.original]);
    const progress = hash([params.action, requirements, rollout, params.failures,
      params.budget?.warning,
      Object.values(params.checks).map((check) => check.status)]);
    const replay = params.action === 'repair' ? regression(root, task, status.rows, params) : null;
    const resume = checkpoint(root, path.join(dir, 'assurance.json'), task, params,
      now, goal, progress, status);
    return { ...result, resume, requirements, rollout, regression: replay };
  } catch {
    return { ...result, resume: { action: 'inspect_checkpoint' } };
  }
}
