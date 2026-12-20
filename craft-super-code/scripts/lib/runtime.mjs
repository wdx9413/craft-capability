import { traceSourceMap } from '../../../craft-codebase/runtime-path.ts';
import { probe, replayHealth } from './local-probe.mjs';
import { spans } from './span-summary.mjs';
import fs from 'node:fs';
import { isUtf8 } from 'node:buffer';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { requireInput, safePath } from './tool-cli.mjs';

const limit = 1024 * 1024;
const causes = new Set(['timeout', 'connection', 'permission', 'validation', 'exception', 'configuration', 'inconsistency', 'backlog', 'retry', 'dependency']);
const fingerprint = (text) => createHash('sha256').update(text).digest('hex').slice(0, 16);

function decode(data) {
  return isUtf8(data) ? { text: data.toString('utf8') } : { status: 'invalid' };
}

function validRevision(value) {
  return value === undefined || (typeof value === 'string' && value.length > 0 && value.trim() === value);
}

function read(root, file) {
  if (file === undefined) {
    // Keep synchronous CLI dispatch while bounding a stalled pipe.
    const result = spawnSync(process.execPath, ['-e', 'process.stdin.pipe(process.stdout)'],
      { stdio: ['inherit', 'pipe', 'ignore'], timeout: 3000, maxBuffer: limit });
    if (result.status !== 0) return { status: result.error?.code === 'ENOBUFS' ? 'truncated' : 'failed' };
    return decode(result.stdout);
  }
  const target = safePath(root, file);
  requireInput(fs.lstatSync(target, { throwIfNoEntry: false })?.isFile() !== false, 'Expected a regular file');
  const fd = fs.openSync(target, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  try {
    const data = Buffer.alloc(limit + 1);
    let size = 0;
    while (size <= limit) {
      const n = fs.readSync(fd, data, size, data.length - size);
      if (!n) break;
      size += n;
    }
    return size > limit ? { status: 'truncated' } : decode(data.subarray(0, size));
  } finally { fs.closeSync(fd); }
}

function location(root, row, scrub) {
  if (!Number.isSafeInteger(row.line) || row.line < 1 || typeof row.file !== 'string' ||
      !/^[\w-]+(?:\/[\w-]+)*\.(?:[mc]?[jt]sx?|java|go|py)$/u.test(row.file) || row.file.length > 180) return null;
  if (!fs.existsSync(safePath(root, row.file))) return null;
  return `${scrub.text(row.file)}:${row.line}`;
}

function sample(root, file, opts, scrub) {
  const input = read(root, file);
  if (input.status) return { status: input.status };
  const rows = new Map();
  const metadata = ['inputDigest', 'configDigest', 'dependencyDigest'];
  let duplicates = 0;
  let invalid = 0;
  for (const line of input.text.split('\n')) {
    if (!line.trim()) continue;
    let row;
    try { row = JSON.parse(line); } catch { invalid++; continue; }
    if (typeof row?.id !== 'string' || !row.id.trim() ||
        (row.durationMs !== undefined && (!Number.isFinite(row.durationMs) || row.durationMs < 0 || row.durationMs > Number.MAX_SAFE_INTEGER)) ||
        !metadata.every(key => validRevision(row[key])) ||
        !validRevision(row.revision) ||
        (Object.hasOwn(row, 'environment') && (typeof row.environment !== 'string' || !row.environment.trim())) ||
        !['success', 'failure', 'unknown'].includes(row.outcome)) { invalid++; continue; }
    const value = {
      ...Object.fromEntries(metadata.filter(key => row[key]).map(key => [key, fingerprint(row[key])])),
      durationMs: row.durationMs,
      outcome: row.outcome,
      cause: row.outcome === 'failure' && causes.has(row.cause) ? row.cause : 'unknown',
      environment: row.environment ? fingerprint(row.environment) : null,
      service: typeof row.service === 'string' && row.service.trim() ? fingerprint(row.service) : null,
      revision: row.revision ? fingerprint(row.revision) : null,
      location: location(root, row, scrub),
    };
    const key = JSON.stringify([opts.crossEnvironment ? null : value.environment, value.service, row.id]);
    if (rows.has(key)) {
      duplicates++;
      if (JSON.stringify(rows.get(key)) !== JSON.stringify(value)) rows.set(key, { outcome: 'unknown', cause: 'conflict' });
    } else rows.set(key, value);
    if (rows.size > 5000) return { status: 'truncated' };
  }
  const total = Number(opts.total ?? rows.size);
  requireInput(Number.isSafeInteger(total) && total >= rows.size, 'Invalid population size');
  const counts = new Map();
  const outcomes = { success: 0, failure: 0, unknown: 0 };
  const revisions = new Set();
  for (const value of rows.values()) {
    outcomes[value.outcome]++;
    revisions.add(value.revision);
    const group = { ...value };
    delete group.durationMs;
    const key = JSON.stringify(group);
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  const groups = [...counts].sort((a, b) => b[1] - a[1]).slice(0, 30).map(([key, count]) => ({ ...JSON.parse(key), count }));
  let status = invalid || outcomes.unknown || total > rows.size ? 'partial' : 'observed';
  if (!rows.size) status = invalid ? 'invalid' : 'no-match';
  let revision = 'unknown';
  if (opts.revision && rows.size && !revisions.has(null) && !revisions.has(undefined)) {
    revision = revisions.has(fingerprint(opts.revision)) ? 'match' : 'different';
    if (revisions.size > 1) revision = 'mixed';
  }
  return { status,
    rows,
    revision,
    outcomes,
    total,
    successRate: total ? outcomes.success / total : null,
    failureRate: total ? outcomes.failure / total : null,
    missing: total - rows.size,
    duplicates,
    invalid,
    groups,
    omittedGroups: counts.size - groups.length };
}

function local(root, opts) {
  const result = { node: process.version, process: 'not-requested', scripts: [] };
  if (opts.pid !== undefined) {
    const pid = Number(opts.pid);
    requireInput(Number.isInteger(pid) && pid > 0 && pid <= 2147483647, 'Invalid process id');
    try {
      process.kill(pid, 0); // existence check only, no signal sent
      result.process = 'present';
    } catch (error) { result.process = error.code === 'ESRCH' ? 'absent' : 'unknown'; }
  }
  if (!fs.existsSync(safePath(root, 'package.json'))) return { ...result, manifest: 'missing' };
  const input = read(root, 'package.json');
  if (input.status) return { ...result, manifest: input.status };
  let manifest;
  try { manifest = JSON.parse(input.text); } catch { return { ...result, manifest: 'invalid' }; }
  const names = Object.keys(manifest?.scripts ?? {});
  result.scripts = ['build', 'test', 'typecheck', 'lint', 'start', 'dev', 'debug'].filter((key) => names.includes(key));
  return { ...result, manifest: 'observed' };
}

export function runtime(root, action, opts, scrub) {
  requireInput(process.env.SC_RUNTIME !== 'off', 'Runtime disabled');
  requireInput(validRevision(opts.revision) && validRevision(opts['before-revision']), 'Invalid revision');
  if (action === 'replay') return replayHealth(opts);
  if (['http', 'container', 'port'].includes(action)) return probe(action, opts);
  requireInput(action === 'trace' || action === 'local' || action === 'observe' || (['compare', 'environments'].includes(action) && opts.before && opts.log), 'Expected local, observe or compare --before FILE --log FILE');
  try {
    if (action === 'trace') {
      const evidence = opts.evidence && read(root, opts.evidence);
      const report = spans(read(root, opts.log), evidence, opts.logs && read(root, opts.logs));
      if (report.failures) {
        report.sourceMap = process.env.SC_RUNTIME_SOURCE === 'off'
          ? { status: 'disabled' } : traceSourceMap(report, root);
      }
      return report;
    }
    if (action === 'local') return local(root, opts);
    const crossEnvironment = action === 'environments';
    opts = { ...opts, crossEnvironment };
    const { rows, ...current } = sample(root, opts.log, opts, scrub);
    if (!rows) return { ...current, code: 3 };
    if (action === 'observe') return current;
    const { rows: previous, ...before } = sample(root, opts.before, { ...opts, revision: opts['before-revision'] }, scrub);
    if (!previous) return { before, current, code: 3 };
    const changed = { revision: 0, configDigest: 0, dependencyDigest: 0 };
    let timed = 0;
    let durationDelta = 0;
    let paired = 0;
    let recovered = 0;
    let regressed = 0;
    for (const [id, row] of rows) {
      const prior = previous.get(id);
      if (!prior || prior.service !== row.service || prior.outcome === 'unknown' || row.outcome === 'unknown') continue;
      if (crossEnvironment && (!row.environment || !prior.environment || row.environment === prior.environment ||
          !row.service || !row.inputDigest)) continue;
      if (row.inputDigest !== prior.inputDigest) continue;
      for (const key of Object.keys(changed)) {
        if (row[key] && prior[key] && row[key] !== prior[key]) changed[key]++;
      }
      if (row.durationMs !== undefined && prior.durationMs !== undefined) {
        durationDelta += row.durationMs - prior.durationMs;
        timed++;
      }
      paired++;
      if (row.outcome !== prior.outcome) {
        if (row.outcome === 'success') recovered++;
        else regressed++;
      }
    }
    const comparable = before.status === 'observed' && current.status === 'observed' && paired === rows.size && paired === previous.size;
    const verifiedRecovery = !crossEnvironment && comparable && recovered > 0 && !current.outcomes.failure
      && before.revision === 'match' && current.revision === 'match' && opts['before-revision'] !== opts.revision
      && [...rows.values()].every((row) => row.environment && row.service);
    return { before,
      current,
      paired,
      recovered,
      regressed,
      comparable,
      verifiedRecovery,
      unpairedBefore: previous.size - paired,
      unpairedCurrent: rows.size - paired,
      changed,
      timed,
      meanDurationDeltaMs: timed ? durationDelta / timed : null };
  } catch (error) {
    if (error.exitCode) throw error;
    const status = error.code === 'EACCES' ? 'denied' : 'failed';
    return { code: 3, status: error.code === 'ENOENT' ? 'missing' : status };
  }
}
