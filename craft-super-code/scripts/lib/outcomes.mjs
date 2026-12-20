import { indicators } from '../../../craft-usage/effectiveness.mjs';
import { taskSignals } from 'craft-common-base/trace';
import { cohort } from './steering.mjs';
// One sample per task and plan. Repeated measurements replace cumulative totals.
import { parseClaudeLines, parseCodexLines } from '../../../craft-usage/transcripts.ts';
import { parseAntigravityLines } from '../../../craft-usage/antigravity-transcripts.ts';
import { dedupeClaude, dedupeCodex } from '../../../craft-usage/aggregate.ts';
import { reconcileTask } from '../../../craft-usage/task.ts';
import { loadPricingTable } from '../../../craft-usage/pricing.ts';
import { readEvidence } from './report.mjs';
import path from 'node:path';
import fs from 'node:fs';
import { atomic, digest } from './worktree-snapshot.mjs';
import { readTaskState, getTaskDir } from './task-state.mjs';
import { requireInput, safePath } from './tool-cli.mjs';

function sample(root, taskId) {
  const { task } = readTaskState(root, { taskId });
  requireInput(task?.taskId, 'No current task');
  const file = safePath(root, path.join(getTaskDir(root, task.taskId), 'outcomes.json'));
  const all = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : {};
  const key = digest(JSON.stringify([task.planHash, task.planVersion]));
  all[key] ||= { mode: task.mode, attempts: 0, failures: 0, uses: [], recalled: false };
  // Keep one sample per plan. Mixed attempts cannot be attributed to a single mode.
  if (all[key].mode !== task.mode) all[key].mode = 'unknown';
  return { row: all[key], save: () => atomic(file, JSON.stringify(all)) };
}

export function usageObservation(root, taskId) {
  try { return sample(root, taskId).row.usage; } catch { return undefined; }
}

export function recordAttempt(root, taskId, receipt) {
  if (!taskId || !receipt.commands.length) return;
  try {
    const { row, save } = sample(root, taskId);
    delete row.latestAcceptance;
    row.attempts++;
    row.passed = receipt.ok && receipt.status === 'pass';
    row.verifiedAt = receipt.at;
    row.firstPass ??= row.passed;
    if (!row.passed) {
      row.failures++;
      row.errors ??= [];
      if (receipt.signature && row.errors.length < 128) {
        row.errors.push(digest(JSON.stringify(receipt.signature)));
      }
    }
    if (receipt.ctxSessionIds?.length) row.recalled = true;
    if (receipt.ctxUseId) row.uses = [...new Set([...row.uses, digest(receipt.ctxUseId)])];
    delete row.usage;
    delete row.tokens;
    delete row.source;
    save();
  } catch (error) {
    process.stderr.write('Outcome unavailable: ' + error.message + '\n');
  }
}

export function invalidateAcceptance(root, taskId) {
  const { row, save } = sample(root, taskId);
  if (Object.hasOwn(row, 'latestAcceptance')) {
    delete row.latestAcceptance;
    save();
  }
}

export function recordAcceptance(root, taskId, rows) {
  const { row, save } = sample(root, taskId);
  const { task } = readTaskState(root, { taskId });
  row.cohort = cohort(task);
  // Only task-bound local observations are eligible. A signal does not imply adoption.
  const snapshot = taskSignals(root, taskId, {}, row.usage);
  row.observed = Object.keys(snapshot.signals).filter((key) =>
    ['trace', 'local'].includes(snapshot.signals[key].source));
  const rejected = rows.filter((item) => item.result !== 'pass').map((item) => digest(item.item));
  row.rejectedItems = [...new Set([...(row.rejectedItems ?? []), ...rejected])];
  row.latestAcceptance = rows.every((item) => item.result === 'pass');
  row.firstAcceptance ??= row.latestAcceptance;
  if (row.latestAcceptance) row.acceptedAt = Date.now();
  save();
}

export function measureUsage(root, taskId, file, host, links) {
  const { row, save } = sample(root, taskId);
  requireInput(row.attempts && ['claude', 'codex', 'antigravity'].includes(host), 'Expected verified task and host');
  let content;
  let report;
  let charges;
  const detail = {};
  try {
    content = readEvidence(root, file, 8388608);
    const lines = content.split(/\r?\n/u);
    const parse = {
      claude: parseClaudeLines,
      codex: parseCodexLines,
      antigravity: parseAntigravityLines,
    }[host];
    let records = parse(lines).usage;
    let ledger = [];
    if (links) {
      ledger = JSON.parse(readEvidence(root, links, 1048576));
      requireInput(ledger?.closed === true, 'Expected closed request list');
      for (const line of lines) if (line.trim()) JSON.parse(line);
      // Preserve conflicting records until reconcileTask validates their attribution.
      records = records.map((record) => ({ ...record, host }));
    } else if (host === 'claude') records = dedupeClaude(records);
    else if (host === 'codex') records = dedupeCodex(records);
    const history = process.env.CRAFT_PRICING_HISTORY;
    report = reconcileTask(taskId, records, ledger, loadPricingTable(), history);
    if (report.coverage === 'complete') {
      const plugin = ledger.requests.filter((entry) => entry.stage === 'plugin');
      if (plugin.length) {
        detail.pluginTokens = report.stages.plugin;
        detail.pluginUsdMicros = plugin.reduce((total, entry) => total + entry.usdMicros, 0);
      }
      const { humanInterventions, requestedAt } = ledger;
      if (Number.isSafeInteger(humanInterventions) && humanInterventions >= 0) {
        detail.interventions = humanInterventions;
      }
      if (Number.isSafeInteger(requestedAt) && requestedAt > 0) detail.requestedAt = requestedAt;
      charges = ledger.requests.map(({ id, usdMicros }) => [
        digest(JSON.stringify([host, id])), usdMicros,
      ]);
    }
  } catch {
    requireInput(false, 'Invalid usage evidence, request list or pricing history');
  }
  requireInput(report.matched && Object.values(report.tokens).some(Number.isSafeInteger), 'No attributed usage for this task');
  // Transfer receipts must change when the bill changes, even for identical transcripts.
  const evidence = links ? JSON.stringify([digest(content), report.billing.billDigest]) : content;
  const { tokens, matched, coverage, billing, reworkTokens } = report;
  delete row.tokens;
  delete row.source;
  const receipt = digest(evidence);
  row.usage = { host,
    digest: receipt,
    tokens,
    matched,
    coverage,
    billing,
    reworkTokens,
    charges,
    ...detail };
  save();
  return row;
}

export function measure(root, taskId, tokens, source) {
  const { row, save } = sample(root, taskId);
  requireInput(row.attempts && Number.isSafeInteger(tokens) && tokens >= 0 &&
    ['codex', 'claude', 'antigravity'].includes(source), 'Need verification and measured task tokens with host');
  delete row.usage;
  row.tokens = tokens;
  row.source = source;
  save();
  return row;
}

export function metrics(root, useId) {
  const dir = safePath(root, '.craft/tmp/tasks');
  const groups = new Map();
  const samples = new Map();
  for (const id of fs.existsSync(dir) ? fs.readdirSync(dir) : []) {
    const file = safePath(root, path.join(dir, id, 'outcomes.json'));
    if (!fs.existsSync(file)) continue;
    for (const row of Object.values(JSON.parse(fs.readFileSync(file, 'utf8')))) {
      if (useId && !row.uses.includes(digest(useId))) continue;
      let use = row.recalled ? 'recalled' : 'unrecorded';
      if (row.uses.length) use = 'used';
      const host = row.usage?.host ?? row.source ?? 'unknown';
      const mode = ['manual', 'auto'].includes(row.mode) ? row.mode : 'unknown';
      const key = [mode, host, use].join('/');
      const bucket = groups.get(key) || { mode, host, use, tasks: 0, passed: 0, firstPass: 0, retries: 0, measured: 0, tokens: 0 };
      if (!samples.has(bucket)) samples.set(bucket, []);
      samples.get(bucket).push(row);
      bucket.tasks++;
      if (typeof row.firstAcceptance === 'boolean') {
        bucket.acceptedFirst = (bucket.acceptedFirst || 0) + Number(row.firstAcceptance);
        bucket.assessed = (bucket.assessed || 0) + 1;
      }
      bucket.passed += Number(row.passed);
      bucket.firstPass += Number(row.firstPass);
      bucket.retries += row.failures - Number(!row.passed);
      let { tokens } = row;
      if (row.usage) {
        const { coverage, tokens: usage } = row.usage;
        tokens = coverage === 'complete' ? usage.input_tokens + usage.output_tokens : undefined;
      }
      if (Number.isSafeInteger(tokens)) {
        bucket.measured++;
        bucket.tokens += tokens;
      }
      groups.set(key, bucket);
    }
  }
  return [...groups.values()].map(b => ({ ...b,
    indicators: indicators(samples.get(b)),
    firstAcceptanceRate: b.assessed ? b.acceptedFirst / b.assessed : null,
    firstPassRate: b.firstPass / b.tasks,
    retriesPerTask: b.retries / b.tasks,
    tokensPerTask: b.measured ? b.tokens / b.measured : null }));
}
