import fs from 'node:fs';
import { digest, git, sensitive } from './worktree-snapshot.mjs';
import { computeTargetFingerprint } from './diff-fingerprint.mjs';
import { checkOwner, registry } from './continuity.mjs';
import { organize } from './delivery-plan.mjs';
import { evaluateDeliveryEvidence, checkReceiptFreshness, readTaskEvidence, readTaskState, recordTaskEvidence, sanitizeTaskId } from './task-state.mjs';
import { requireInput } from './tool-cli.mjs';
import { usageObservation } from './outcomes.mjs';
import { productStatus } from './delivery.mjs';

const schema = 'craft.task.brief.v2';
const progressKeys = ['decisions', 'completed', 'pending', 'blockers'];
const hash = value => digest(JSON.stringify(value));
const isHash = value => typeof value === 'string' && /^[a-f0-9]{64}$/u.test(value);
const text = value => typeof value === 'string' && !sensitive(value) && !/\[CRAFT_|[\x00-\x08\x0b-\x1f]|(?:\/Users\/|\/home\/|[a-z]:\\|:\/\/[^/\s]+@)/iu.test(value);
const hosts = ['claude', 'codex', 'antigravity', 'cli'];

function parse(raw) {
  try { return JSON.parse(raw); } catch { throw Object.assign(new Error('Invalid task JSON'), { exitCode: 2 }); }
}

function progress(data) {
  requireInput(data && Object.keys(data).length && Object.keys(data).every(k => progressKeys.includes(k)), 'Invalid checkpoint fields');
  return Object.fromEntries(progressKeys.map(k => {
    const rows = data[k] ?? [];
    requireInput(Array.isArray(rows) && rows.length <= 32 &&
      rows.every(s => text(s) && s.trim() && s.length <= 500), 'Expected short, non-sensitive progress items');
    return [k, rows];
  }));
}

function workspace(root, fp) {
  const common = git(root, 'rev-parse', '--path-format=absolute', '--git-common-dir');
  return { project: digest(fs.realpathSync(common)),
    tree: digest(fs.realpathSync(root)),
    branch: fp.branch,
    head: fp.headSha,
    diff: fp.digest ?? 'clean' };
}

function leaseState(root, branch, taskId) {
  const current = registry(root).find(r => r.branch === branch && !r.archivedAt);
  if (!current) return 'unregistered';
  if (current.taskId !== taskId || current.worktreePath !== fs.realpathSync(root)) return 'mismatch';
  if (!current.lease || Date.parse(current.lease.until) <= Date.now()) return 'available';
  return Number.isFinite(Date.parse(current.lease.until)) ? 'occupied' : 'mismatch';
}

function receipt(root, task, fp, kind) {
  const record = readTaskEvidence(root, kind, { taskId: task.taskId });
  return record && record.planVersion === task.planVersion &&
    checkReceiptFreshness(record, { fp, currentBranch: fp.branch, taskId: task.taskId }).fresh ? record : null;
}

export function checkpoint(root, taskId, opts) {
  const { task, stale } = readTaskState(root, { taskId });
  const fp = computeTargetFingerprint(root);
  const host = opts.host || 'cli';
  requireInput(task && !stale && fp.ok && fp.digest && opts.data && hosts.includes(host), 'Need current task, host and --data');
  const state = leaseState(root, fp.branch, taskId);
  requireInput(state !== 'mismatch', 'Wrong task or worktree');
  checkOwner(root, process.env.SC_SESSION_ID);
  requireInput(state !== 'occupied' || process.env.SC_SESSION_ID, 'Cannot confirm lease');
  const session = process.env.SC_SESSION_ID ? digest(process.env.SC_SESSION_ID) : null;
  const note = { progress: progress(parse(opts.data)),
    host,
    session,
    at: new Date().toISOString(),
    diffHash: fp.digest,
    workspace: workspace(root, fp) };
  recordTaskEvidence(root, 'checkpoint', note, { taskId });
  requireInput(hash(receipt(root, task, fp, 'checkpoint')?.progress) === hash(note.progress), 'Checkpoint readback failed');
  return { saved: true, at: note.at };
}

function references(root, task, fp) {
  const refs = {};
  for (const kind of ['verify', 'coverage', 'review']) {
    const record = receipt(root, task, fp, kind);
    if (record) refs[kind] = hash(record);
    if (kind === 'verify' && record?.ctxUseId) refs.context = hash(record.ctxUseId);
  }
  const usage = usageObservation(root, task.taskId);
  if (isHash(usage?.digest)) refs.usage = usage.digest;
  try {
    const status = productStatus(root, task.taskId, fp);
    if (status.rows.some(row => row.qa)) refs.acceptance = hash(status.rows);
  } catch { /* Independent QA may be unavailable on this host. */ }
  return refs;
}

function validate(data) {
  const w = data.workspace;
  requireInput(data.schema === schema && typeof data.taskId === 'string' &&
    sanitizeTaskId(data.taskId) && text(data.planHash) && Number.isSafeInteger(data.planVersion) && data.planVersion > 0 &&
    Array.isArray(data.constraints) && Array.isArray(data.acceptance) && w &&
    [w.branch, w.head, w.diff, data.original, data.objective, ...data.constraints, ...data.acceptance].every(text),
  'Invalid task brief fields');
  const { plan } = data;
  if (plan) {
    requireInput(Array.isArray(plan.files) && plan.files.every(text) && Array.isArray(plan.completed),
      'Invalid delivery plan');
    const items = organize({ scopeFiles: plan.files, acceptanceItems: data.acceptance }, plan.items);
    requireInput(plan.completed.every((id) => items.some((item) => item.id === id)), 'Unknown completed outcome');
    requireInput(hash(items) === hash(plan.items) && items.every((item) => text(item.goal) && text(item.check)),
      'Invalid delivery items');
  }
  const { refs, note } = data;
  requireInput(isHash(w.project) && isHash(w.tree) && refs && !Array.isArray(refs) && typeof refs === 'object' &&
    Object.entries(refs).every(([k, v]) => ['verify', 'coverage', 'review', 'context', 'usage', 'acceptance'].includes(k) && isHash(v)),
  'Invalid task references');
  if (note === null) return { refs, note, plan };
  requireInput(note && hosts.includes(note.host) && (note.session === null || isHash(note.session)) &&
    typeof note.at === 'string' && Number.isFinite(Date.parse(note.at)) && new Date(note.at).toISOString() === note.at, 'Invalid checkpoint');
  return { refs, plan, note: { host: note.host, session: note.session, at: note.at, progress: progress(note.progress) } };
}

function brief(root, taskId) {
  const { task, stale } = readTaskState(root, { taskId });
  const fp = computeTargetFingerprint(root);
  requireInput(task && !stale && fp.ok, 'Missing current task or workspace fingerprint');
  const w = workspace(root, fp);
  const saved = receipt(root, task, fp, 'checkpoint');
  const note = saved && hash(w) === hash(saved.workspace) ?
    { host: saved.host, session: saved.session, at: saved.at, progress: saved.progress } : null;
  const { progress: current } = evaluateDeliveryEvidence(root, { taskId });
  const plan = current && { items: current.items,
    files: task.scopeFiles,
    completed: current.completed ?? [] };
  const result = { schema,
    plan,
    taskId: task.taskId,
    planHash: task.planHash,
    planVersion: task.planVersion,
    original: task.originalObjective,
    objective: task.planSummary,
    constraints: task.constraints,
    acceptance: task.acceptanceItems,
    workspace: w,
    refs: references(root, task, fp),
    note };
  return { ...result, ...validate(result) };
}

export function transfer(root, taskId, file, action) {
  requireInput(file, 'Provide --file for task transfer');
  if (action === 'export') {
    const payload = JSON.stringify(brief(root, taskId));
    const bytes = JSON.stringify({ payload, checksum: digest(payload) });
    requireInput(Buffer.byteLength(bytes) <= 65536 && !sensitive(payload), 'Oversized or sensitive task brief');
    fs.writeFileSync(file, bytes, { mode: 0o600, flag: 'wx' });
    requireInput(fs.readFileSync(file, 'utf8') === bytes, 'Task brief readback failed');
    return { exported: true, bytes: Buffer.byteLength(bytes) };
  }
  const stat = fs.lstatSync(file);
  requireInput(stat.isFile() && stat.size <= 65536, 'Invalid task brief');
  const { payload, checksum } = parse(fs.readFileSync(file, 'utf8'));
  requireInput(typeof payload === 'string' && checksum === digest(payload) && !sensitive(payload), 'Invalid checksum or sensitive content');
  const data = parse(payload);
  const details = validate(data);
  const fp = computeTargetFingerprint(root);
  const { task, stale } = readTaskState(root, { taskId: taskId || data.taskId });
  const w = workspace(root, fp);
  const projectMatches = w.project === data.workspace.project && Boolean(details);
  const workspaceMatches = Boolean(projectMatches && fp.ok && w.tree === data.workspace.tree &&
    w.branch === data.workspace.branch && w.head === data.workspace.head && w.diff === data.workspace.diff);
  const objectiveMatches = Boolean(task && task.taskId === data.taskId && task.planSummary === data.objective &&
    hash(task.constraints) === hash(data.constraints) && hash(task.acceptanceItems) === hash(data.acceptance));
  const planMatches = Boolean(objectiveMatches && !stale && task.planHash === data.planHash && task.planVersion === data.planVersion
    && task.originalObjective === data.original);
  const lease = leaseState(root, fp.branch, data.taskId);
  const eligible = planMatches && workspaceMatches && lease !== 'mismatch';
  const local = eligible ? references(root, task, fp) : {};
  const refChecks = {};
  for (const [kind, ref] of Object.entries(details?.refs ?? {})) {
    if (!local[kind]) refChecks[kind] = 'unavailable';
    else refChecks[kind] = local[kind] === ref ? 'matched' : 'changed';
  }
  const evidence = {};
  for (const name of ['verify', 'coverage', 'review']) {
    const record = eligible && receipt(root, task, fp, name);
    evidence[name] = record?.status || 'unverified';
  }
  const active = eligible && details.plan && evaluateDeliveryEvidence(root, { taskId: data.taskId }).progress;
  const resume = Boolean(active && hash(active.items) === hash(details.plan.items));
  return { readOnly: true,
    resume: resume ? active : null,
    projectMatches,
    workspaceMatches,
    objectiveMatches,
    planMatches,
    lease,
    evidence,
    taskId: data.taskId,
    original: data.original,
    objective: data.objective,
    constraints: data.constraints,
    acceptance: data.acceptance,
    refChecks,
    reported: details };
}
