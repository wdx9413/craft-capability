#!/usr/bin/env node
import { browserOutcome, parseBrowserObservation } from '../../shared/browser-observation.mts';
import { randomUUID } from 'node:crypto';
import { digest } from './lib/worktree-snapshot.mjs';
import { checkArtifact } from './lib/handoff-check.mjs';
import { readEvidence } from './lib/report.mjs';
import { deliverySummary, efficiencySummary } from './lib/delivery-summary.mjs';
import { sessionHealth } from './lib/session-health.mjs';
import { recordStage } from './lib/lifecycle.mjs';
import { repairBudget } from './lib/repair-budget.mjs';
import { evaluateDeliveryEvidence } from './lib/task-state.mjs';
import { deliveryGuard, advance, runDelivery, driveDelivery } from './lib/advance.mjs';
import { probeNode } from './lib/node-probe.mjs';
import { certify } from './lib/certification.mjs';
import { replay } from './lib/replay.mjs';
import { report } from './lib/report.mjs';
import { requirements } from './lib/requirements.mjs';
import { joint } from './lib/joint.mjs';
import fs from 'node:fs';
import { checkpoint, transfer } from './lib/task-transfer.mjs';
import { runTool, requireInput, safePath } from './lib/tool-cli.mjs';
import { readTaskState } from './lib/task-state.mjs';
import { scanRepoAntiGaming } from './gate-edit-check.mjs';
import { identify, productStatus, recordDelivery } from './lib/delivery.mjs';
import { taskSignals, recordTrace } from 'craft-common-base/trace';
import { measure, measureUsage, metrics, usageObservation } from './lib/outcomes.mjs';

// Treat optional provider output as data. No commands, gate decisions or path traversal.
function suggestedTests(root, file) {
  if (!file) return undefined;
  try {
    const input = safePath(root, file);
    const stat = fs.lstatSync(input);
    requireInput(stat.isFile() && stat.size <= 262144, 'Expected bounded report');
    const data = JSON.parse(fs.readFileSync(input, 'utf8'));
    const paths = new Set();
    for (const peer of data.consumers) {
      if (peer.peer !== root) continue;
      for (const name of peer.tests) {
        if (typeof name !== 'string' || !/^[\w][\w./-]{0,239}$/u.test(name) || name.split('/').includes('..')) continue;
        if (fs.lstatSync(safePath(root, name), { throwIfNoEntry: false })?.isFile()) paths.add(name);
      }
    }
    return { advisory: true, candidates: [...paths].slice(0, 50) };
  } catch { return { advisory: true, unavailable: true }; }
}

runTool('delivery', ['run-mapped', 'impact', 'file', 'before', 'item', 'usage', 'links', 'actor', 'data', 'tokens', 'host', 'ctx-use-id', 'commit'], [], ({ root, git, opts, args: [cmd] }) => {
  requireInput(opts.commit === undefined || ['map', 'qa'].includes(cmd), '--commit is only for map or qa');
  if (opts.help) return { text: 'Usage: craft-delivery trace-start|trace-end|browser|decision --data JSON | check-artifact --before MANIFEST --file ARTIFACT | snapshot [--file CONDITIONS --before SNAPSHOT] | session|stage|advance|run|drive|probe-node|certify|replay|requirements|joint|map|qa|retire|observe|status|budget|measure|metrics|checkpoint|export|import [--file PATH] [--impact REPORT] [--run-mapped BINDING] [--actor SESSION --data JSON] [--commit FULL_HEAD_SHA] [--ctx-use-id ID] [--tokens N | --usage FILE [--links FILE]] [--host HOST] [--root DIR --task-id ID --json]' };
  if (cmd === 'check-artifact') {
    requireInput(opts.before && opts.file, 'Expected --before MANIFEST --file ARTIFACT');
    return checkArtifact(report(root, opts.before), readEvidence(root, opts.file, 1024 * 1024));
  }
  if (cmd === 'advance' || cmd === 'run' || cmd === 'drive') {
    const selected = opts['task-id'] || process.env.SC_TASK_ID || readTaskState(root).taskId;
    const params = [root, selected, opts['run-mapped'], opts['ctx-use-id']];
    if (cmd === 'drive') return driveDelivery(...params, opts.file);
    return cmd === 'run' ? runDelivery(...params, opts.file) : advance(...params);
  }
  requireInput(cmd === 'joint' || opts['run-mapped'] === undefined, 'Expected advance, run or joint');
  if (opts.links !== undefined) requireInput(cmd === 'measure' && opts.usage && opts.links, 'Expected measure --usage FILE --links FILE');
  if (cmd === 'probe-node') return probeNode(root, opts.file);
  if (cmd === 'certify') return certify(root, git, report(root, opts.file));
  if (cmd === 'replay') return replay(report(root, opts.before), report(root, opts.file), opts.item);
  if (cmd === 'requirements') return requirements(report(root, opts.file), opts.before && report(root, opts.before));
  if (cmd === 'joint') {
    return joint(root, JSON.parse(opts.data || 'null'), opts.file, opts['run-mapped']);
  }
  if (cmd === 'session') return sessionHealth(root);
  if (cmd === 'metrics') {
    const groups = metrics(root, opts['ctx-use-id']);
    return { groups, summary: efficiencySummary(groups) };
  }
  const taskId = opts['task-id'] || process.env.SC_TASK_ID || readTaskState(root).taskId;
  if (cmd === 'trace-start' || cmd === 'trace-end') {
    const sessionId = opts.actor || process.env.SC_SESSION_ID;
    const host = opts.host;
    requireInput(opts['task-id'] && sessionId && ['codex','claude','antigravity','cli'].includes(host),
      'Expected --task-id, --actor and --host');
    const runId = process.env.CRAFT_RUN_ID || (cmd === 'trace-start' && randomUUID());
    requireInput(runId && /^[a-zA-Z0-9_.-]{1,100}$/.test(runId), 'Expected CRAFT_RUN_ID');
    const env = {...process.env, CRAFT_RUN_ID:runId};
    if (cmd === 'trace-start') {
      const data = JSON.parse(opts.data || '{}');
      const keys = ['model','hostBuild','plugins','rules','baseline','strategy'];
      const values = keys.map(k=>data[k]);
      requireInput(values.every(v=>typeof v==='string' && v.trim() && v.length<=256), 'Expected environment snapshot');
      env.CRAFT_ENV_DIGEST = digest(JSON.stringify(values));
    }
    requireInput(host!=='codex' || !env.CODEX_THREAD_ID || sessionId===env.CODEX_THREAD_ID, 'Conflicting native thread');
    requireInput((!env.SC_SESSION_ID || sessionId===env.SC_SESSION_ID) && (!env.SC_TASK_ID || taskId===env.SC_TASK_ID),
      'Conflicting session or task');
    const r=recordTrace({plugin:'craft-super-code',cmd,taskId,repoRoot:root,sessionId,host,outcome:'ok',durationMs:0},{env});
    return {recorded:r.written,runId,environment:r.event?.link?.environment,traceId:r.event?.link?.traceId,code:r.written?0:3};
  }
  if (cmd === 'browser') {
    const metrics = parseBrowserObservation(opts.data);
    requireInput(metrics && (opts['task-id'] || process.env.SC_TASK_ID) &&
      (!process.env.SC_TASK_ID || taskId === process.env.SC_TASK_ID),
      'Expected explicit task and browser route, reason, login, action and readback');
    const outcome = browserOutcome(metrics);
    const receipt = recordTrace({plugin:'craft-super-code',cmd,repoRoot:root,taskId,metrics,outcome,durationMs:0});
    const recorded = receipt.written && receipt.event?.link?.binding === 'task';
    return {recorded, observation:metrics.readback, advisory:true, code:recorded ? 0 : 3};
  }
  if (cmd === 'decision') {
    const data = JSON.parse(opts.data || 'null');
    const choices = ['reuse','extend','create','simplify','guard','ask','defer'];
    const reasons = ['existing','missing','scope','risk','authorization','regression','cost','correction'];
    requireInput(taskId && choices.includes(data?.selected) && reasons.includes(data.reason)
      && Array.isArray(data.alternatives) && data.alternatives.length <= choices.length
      && data.alternatives.every(x => choices.includes(x)) && data.alternatives.includes(data.selected)
      && new Set(data.alternatives).size === data.alternatives.length && data.alternatives.length >= 2
      && typeof data.evidence === 'string' && /^[0-9a-f]{64}$/u.test(data.evidence), 'Expected decision and evidence digest');
    const result = recordTrace({ plugin:'craft-super-code', cmd:'decision', taskId, repoRoot:root,
      durationMs:0, outcome:'ok', metrics:{selected:data.selected, alternatives:data.alternatives,
        reason:data.reason, evidence_ref:data.evidence} });
    return { recorded:result.written, decisionId:result.event?.eventId, code:result.written ? 0 : 3 };
  }
  if (cmd === 'snapshot') {
    const { fingerprint: fp, taskState } = evaluateDeliveryEvidence(root, { taskId });
    const actor = opts.actor || process.env.SC_SESSION_ID;
    requireInput(taskId && actor, 'Expected task and session');
    const status = productStatus(root, taskId, fp);
    const repo = digest(fs.realpathSync(git('rev-parse','--path-format=absolute','--git-common-dir')));
    const task = digest(JSON.stringify([repo,taskId]));
    const conditions = opts.file ? digest(readEvidence(root, opts.file, 1024 * 1024)) : null;
    const basis = digest(JSON.stringify([task,taskState.task.planHash,fp.headSha,fp.digest,conditions]));
    const previous = opts.before && report(root,opts.before);
    if (opts.before) requireInput(previous && typeof previous.stale === 'boolean'
      && typeof previous.task === 'string' && typeof previous.basis === 'string', 'Expected delivery snapshot');
    const stale = Boolean(previous && (previous.stale || previous.task !== task || previous.basis !== basis));
    return { task, repo, session:digest(actor), basis, at:Date.now(),
      files:taskState.task.scopeFiles.map(file => digest(file)),
      stale, accepted:!stale && status.ready, followUp:stale ? 'stale' : status.followUp.state,
      code:stale ? 3 : 0 };
  }
  if (cmd === 'budget') return repairBudget(readTaskState(root, { taskId }).task);
  if (cmd === 'stage') {
    const validate = deliveryGuard(root, taskId);
    let current;
    const state = evaluateDeliveryEvidence(root, { taskId, inspect: (inspection) => { current = inspection; } });
    const { task } = state.taskState;
    requireInput(state.stage && state.blockingCheck?.name === state.stage.stage && opts.data, 'No actionable stage');
    return recordStage(root, task, current, JSON.parse(opts.data), opts.actor || process.env.SC_SESSION_ID, validate);
  }
  if (cmd === 'checkpoint') return checkpoint(root, taskId, opts);
  if (cmd === 'export' || cmd === 'import') return transfer(root, taskId, opts.file, cmd);
  if (cmd === 'measure') {
    const row = opts.usage ? measureUsage(root, taskId, opts.usage, opts.host, opts.links)
      : measure(root, taskId, Number(opts.tokens ?? 'invalid'), opts.host);
    const usage = row.usage;
    const tokens = usage?.tokens;
    const measured = usage?.coverage === 'complete' && Number.isSafeInteger(tokens.input_tokens)
      && Number.isSafeInteger(tokens.output_tokens) ? tokens.input_tokens + tokens.output_tokens : row.tokens;
    recordTrace({plugin:'craft-super-code',cmd:'measure',taskId,repoRoot:root,host:opts.host,
      durationMs:0,outcome:'ok',metrics:{
        ...(Number.isSafeInteger(measured) && {measured_tokens:measured}),
        ...(Number.isFinite(usage?.billing?.actualUsd) && {cost_usd:usage.billing.actualUsd}),
      }});
    return row;
  }
  const scan = scanRepoAntiGaming(root);
  requireInput(!scan.error, 'Cannot inspect Git diff');
  const findings = identify(scan.findings);
  if (cmd === 'status') {
    let inspection;
    const state = evaluateDeliveryEvidence(root, { taskId, inspect: (value) => { inspection = value; } });
    const summary = deliverySummary(state);
    const completed = state.stage?.completed ?? inspection?.completed ?? [];
    const decisions = Object.fromEntries(completed.map((stage) => [stage, inspection.saved[stage].evidence]));
    const text = [summary.goal, summary.status, summary.current, ...summary.guidance].filter(Boolean).join('\n');
    if (state.taskState.task?.lifecycle && state.fingerprint.clean) {
      return { summary,
        text,
        decisions,
        ready: false,
        productReady: false,
        progress: state.progress,
        pending: state.blockingCheck?.name,
        code: 3 };
    }
    const status = productStatus(root, taskId, state.fingerprint);
    const budget = repairBudget(state.taskState.task);
    const ready = !budget.stop && (state.taskState.task.lifecycle ? state.ok : status.ready);
    const collaboration = taskSignals(root, taskId, {}, usageObservation(root, taskId));
    return { ...status,
      repairBudget:budget,
      summary,
      decisions,
      text,
      productReady: status.ready,
      ready,
      progress: state.progress,
      pending: state.blockingCheck?.name,
      findings,
      collaboration,
      impact: suggestedTests(root, opts.impact),
      code: ready ? 0 : 3 };
  }
  requireInput(['map', 'qa', 'retire', 'observe'].includes(cmd) && opts.data, 'Expected a command and --data JSON');
  const rows = JSON.parse(opts.data);
  const started = performance.now();
  const result = recordDelivery(root, taskId, cmd, opts.actor || process.env.SC_SESSION_ID, rows, findings, opts.commit);
  const trace = {plugin:'craft-super-code', taskId, repoRoot:root,
    durationMs:performance.now()-started};
  if (cmd === 'observe') {
    for (const row of rows) recordTrace({...trace, cmd:'observe', outcome:row.result==='pass'?'ok':row.result==='fail'?'fail':'skipped',
      metrics:{stage:row.stage,result:row.result,target_ref:digest(row.target),artifact_ref:digest(result.diff),evidence_ref:digest(row.evidence)}});
  } else {
    recordTrace({...trace, cmd, outcome:cmd==='qa' && rows.some(row=>row.result!=='pass')?'fail':'ok',
      metrics:{artifact_ref:digest(result.diff),count:result.count}});
  }
  return result;
});
