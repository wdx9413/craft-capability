import { linksImplementation, testPath, validateObservations } from './evidence-integrity.mjs';
export { testPath } from './evidence-integrity.mjs';
// Product evidence is local to a task, approved plan and exact workspace diff.
// Session labels are audit records, not authentication or release permission.
import { assertionOffsets } from './assertion-evidence.mjs';
import { scanRepoAntiGaming } from '../gate-edit-check.mjs';
import { invalidateAcceptance, recordAcceptance } from './outcomes.mjs';
import fs from 'node:fs';
import path from 'node:path';
import { atomic, digest, sensitive } from './worktree-snapshot.mjs';
import { recordTaskEvidence, evaluateDeliveryEvidence, getTaskDir, readTaskEvidence, readTaskState } from './task-state.mjs';
import { computeTargetFingerprint, isInternalMetaPath } from './diff-fingerprint.mjs';
import { requireInput, safePath } from './tool-cli.mjs';

const hash = data => digest(JSON.stringify(data));
const normalized = rows => [...rows].sort((a, b) => a.localeCompare(b));
const same = (a, b) => hash(normalized(a)) === hash(normalized(b));
const removable = new Set(['removed_assertion', 'removed_test_definition', 'deleted_test_file']);
export function concise(s) {
  requireInput(typeof s === 'string' && s.trim() && s.length <= 500 && !sensitive(s), 'Expected short, non-sensitive evidence');
  return s.trim();
}

export function identify(findings) {
  return findings.map(f => ({ file: f.file,
    line: f.line,
    rule: f.rule,
    id: hash(f),
    eligible: removable.has(f.rule) && testPath.test(f.file) && !f.evidence.startsWith('断言被注释') }));
}

function load(root, taskId, fp) {
  const state = readTaskState(root, { taskId });
  requireInput(state.taskId && state.effectiveApproved && fp.ok && fp.digest, 'Need an approved, current task and readable diff');
  const { task } = state;
  const items = task.acceptanceItems;
  requireInput(items.length && items.length === new Set(items).size, 'Plan needs distinct --acceptance items');
  const file = safePath(getTaskDir(root, state.taskId), 'delivery.json');
  const binding = hash([task.taskId, task.planHash, task.planVersion, fp.branch, fp.headSha, fp.scope, fp.digest]);
  const existing = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : {};
  const data = existing.binding === binding ? existing : { binding };
  const read = kind => {
    const receipt = readTaskEvidence(root, kind, state);
    if (kind === 'verify' && fp.scope === 'commit' && receipt?.cleanHead !== fp.headSha) return null;
    return receipt?.diffHash === fp.digest && !receipt.mutatedDuringRun ? receipt : null;
  };
  const verify = read('verify');
  const review = read('review');
  const evidence = hash([verify, review, read('coverage'), data.rows, data.author]);
  return { items, file, data, verify, review, evidence, managed: task.lifecycle };
}

export function testMentioned(root, commands, test) {
  // A Node file with no recognizable assertion still counts as a pass in TAP.
  // This conservative screen does not establish that a particular branch ran.
  if (/\.[cm]?[jt]sx?$/u.test(test)) {
    if (!assertionOffsets(safePath(root, test)).length) return false;
  }
  return commands?.some(cmd => cmd.split(/[\s'"]+/u).some(token => token.replace(/^\.\//u, '') === test));
}

function verified(root, data, verify, managed) {
  return data.rows && verify?.ok && verify.status === 'pass' && verify.antiGaming === true &&
    data.rows.every((row) =>
      row.tests.every((test) => testMentioned(root, verify.testCommands, test)) &&
      (!managed || linksImplementation(row.files.filter((f) => fs.existsSync(safePath(root, f))),
        row.tests, verify)));
}

const downstream = ['deployment', 'runtime', 'reproduction', 'followUp'];
function followUp(observations) {
  const rows = downstream.map(stage => observations[stage]).filter(Boolean);
  const missing = downstream.filter(stage => observations[stage]?.result !== 'pass');
  const mixed = new Set(rows.map(row => row.target)).size > 1;
  const state = !rows.length ? 'unobserved' : mixed ? 'mixed-targets'
    : rows.some(row => row.result === 'fail') ? 'failed'
    : rows.some(row => row.result === 'paused') ? 'paused'
    : missing.length ? 'pending' : 'reported';
  return { state, missing, authorized: false };
}

export function productStatus(root, taskId, fp) {
  const { data, items, verify, review, evidence, managed } = load(root, taskId, fp);
  const tested = Boolean(verified(root, data, verify, managed));
  const fresh = tested && data.verification === hash([evidence, data.qa, data.reviewer]);
  const retirement = verify?.retirement;
  const verification = tested ? { at: verify.at, diff: fp.digest, reviewedRemovals: retirement?.ids.length || 0 } : null;
  const rows = items.map(item => {
    const link = data.rows?.find(r => r.item === item);
    const qa = fresh && data.qa?.find(r => r.item === item);
    return { item, ...link, tested: Boolean(link && tested), qa: qa || null };
  });
  const accepted = rows.every(r => r.qa?.result === 'pass') ? 'pass' : 'incomplete';
  const stages = {
    implementation: data.rows ? 'mapped' : 'unknown',
    localVerification: tested ? 'pass' : 'unverified',
    codeReview: review?.status ?? 'unverified',
    productAcceptance: fresh && data.qa ? accepted : 'unverified',
  };
  const observations = data.observations ?? {};
  for (const [stage, entry] of Object.entries(observations)) stages[stage] = 'reported:' + entry.result;
  return { stages, observations, followUp: followUp(observations), verification, ready: rows.every(r => r.qa?.result === 'pass'), author: data.author, reviewer: data.reviewer, rows };
}

function checkMap(root, fp, rows) {
  for (const row of rows) {
    concise(row.entry);
    concise(row.expected);
    for (const key of ['files', 'tests']) {
      requireInput(Array.isArray(row[key]) && row[key].length, 'Missing ' + key);
      for (const name of row[key]) {
        const full = safePath(root, concise(name));
        requireInput(path.relative(root, full).split(path.sep).join('/') === name && !isInternalMetaPath(name), 'Expected repository path');
        if (key === 'files') requireInput(fp.files.includes(name), 'Implementation outside diff');
        else requireInput(testPath.test(name) && fs.statSync(full).isFile(), 'Expected a test file');
      }
    }
  }
  return rows.map(({ item, files, tests, entry, expected }) => ({ item, files, tests, entry, expected }));
}

export function recordDelivery(root, taskId, action, actor, rows, findings = [], commit) {
  const fp = action === 'observe' || commit !== undefined
    ? evaluateDeliveryEvidence(root, { taskId }).fingerprint
    : computeTargetFingerprint(root);
  if (commit !== undefined) {
    requireInput(['map', 'qa'].includes(action) && fp.ok && fp.scope === 'commit' && fp.headSha === commit,
      'Expected clean worktree at the requested HEAD with an approved baseline');
    requireInput(scanRepoAntiGaming(root, fp.baseSha).ok, 'Review changes to committed tests before acceptance');
  }
  const { file, data, items, verify, review, evidence, managed } = load(root, taskId, fp);
  const who = concise(actor).toLowerCase();
  requireInput(/^[\w.-]+$/u.test(who), 'Expected a session label');
  requireInput(Array.isArray(rows) && rows.length, 'Expected a nonempty evidence array');
  if (action === 'observe') {
    requireInput(new Set(rows.map(row => row.stage)).size === rows.length, 'Duplicate observation');
    data.observations ??= {};
    const changed = new Set(rows.map(r => r.stage));
    for (const [index, stage] of downstream.entries()) {
      if (!changed.has(stage) && (downstream.slice(0, index).some(key => changed.has(key))
        || changed.has('configuration') || changed.has('migration'))) delete data.observations[stage];
    }
    for (const row of rows) {
      requireInput(['push', 'merge', 'configuration', 'migration', ...downstream].includes(row.stage) &&
        ['pass', 'fail', 'blocked', 'unknown', 'not-run', 'paused'].includes(row.result)
        && (row.level === undefined || ['L0','L1','L2','L3','L4','L5'].includes(row.level)), 'Invalid observation');
      data.observations[row.stage] = {
        level: row.level ?? null,
        result: row.result,
        target: concise(row.target),
        evidence: concise(row.evidence),
        actor: who,
        at: new Date().toISOString(),
      };
    }
    atomic(file, JSON.stringify(data));
    requireInput(fs.readFileSync(file, 'utf8') === JSON.stringify(data), 'Observation readback failed');
    return { recorded: action, count: rows.length, diff: fp.digest };
  }
  if (action !== 'retire') requireInput(same(items, rows.map(r => r.item)), 'Map every acceptance item exactly once');
  if (action === 'map') {
    requireInput(!data.author || data.author === who, 'Wrong implementation owner');
    if (managed && process.env.SC_SESSION_ID) {
      requireInput(who === process.env.SC_SESSION_ID.toLowerCase(), '映射必须绑定当前实现会话');
    }
    data.rows = checkMap(root, fp, rows);
    data.author = who;
    invalidateAcceptance(root, taskId);
    delete data.qa;
    delete data.reviewer;
    delete data.verification;
    delete data.retirement;
  } else {
    requireInput(data.rows && who !== data.author, 'Independent actor and current map required');
    if (action === 'qa') {
      if (managed) {
        requireInput(!process.env.SC_SESSION_ID || process.env.SC_SESSION_ID.toLowerCase() === who,
          '验收必须由独立会话提交');
        requireInput(who !== review?.actor, '评审和验收需相互独立');
        const pending = evaluateDeliveryEvidence(root, { taskId }).blockingCheck;
        requireInput(!pending || ['qa', 'retro', 'learn'].includes(pending.name), 'Complete earlier stages before QA');
      }
      requireInput(verified(root, data, verify, managed), 'Run anti-gaming verification naming each mapped test first');
      data.qa = rows.map(r => {
        requireInput(['pass', 'fail', 'blocked'].includes(r.result), 'Invalid QA result');
        return { item: r.item, ...(r.level !== undefined ? {level:concise(r.level)} : {}), result: r.result, observed: concise(r.observed), evidence: concise(r.evidence) };
      });
      if (managed || items.some(item=>/^\[L[0-5]\]/u.test(item))) validateObservations(data.qa);
      data.reviewer = who;
      data.verification = hash([evidence, data.qa, data.reviewer]);
    } else {
      requireInput(action === 'retire' && review?.status === 'pass' && review.verdict === 'LGTM', 'Fresh independent diff review required');
      const ids = findings.map(f => f.id);
      requireInput(ids.length && findings.every(f => f.eligible) && same(ids, rows.flatMap(r => r.ids)) &&
        verify?.blockedFindings === hash(ids), 'Findings changed, incomplete or ineligible');
      const decisions = rows.map(r => {
        const link = data.rows.find(row => row.item === r.item);
        requireInput(Array.isArray(r.ids) && r.ids.length && link?.tests.includes(r.replacement) && fp.files.includes(r.replacement) &&
          testMentioned(root, verify.testCommands, r.replacement), 'Missing executed replacement in this diff');
        const deleted = findings.filter((f) => f.rule === 'deleted_test_file' && r.ids.includes(f.id));
        return { ids: r.ids,
          deleted: deleted.map((f) => f.file),
          item: r.item,
          reason: concise(r.reason),
          replacement: r.replacement };
      });
      data.retirement = { actor: who, decisions, commands: hash(verify.commands), reviewed: hash(review), ids };
    }
  }
  data.at = new Date().toISOString();
  atomic(file, JSON.stringify(data));
  if (action === 'qa') {
    recordAcceptance(root, taskId, data.qa);
    if (data.qa.some((row) => row.result !== 'pass')) recordTaskEvidence(root, 'qa', { ok: false, diffHash: fp.digest }, { taskId });
  }
  return { recorded: action, count: rows.length, diff: fp.digest };
}

export function reviewedRetirement(root, taskId, fp, findings, commands) {
  if (!taskId || fp.scope !== 'workspace') return null;
  try {
    const { data, review } = load(root, taskId, fp);
    const proof = data.retirement;
    const ids = identify(findings);
    if (proof && ids.length && ids.every(f => f.eligible) && proof.actor !== data.author &&
        proof.commands === hash(commands) && review?.verdict === 'LGTM' && proof.reviewed === hash(review) &&
        same(proof.ids, ids.map(f => f.id))) return proof;
  } catch (error) {
    process.stderr.write('Cannot apply test retirement: ' + error.message + '\n');
  }
  return null;
}
