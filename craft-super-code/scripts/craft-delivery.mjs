#!/usr/bin/env node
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
import { taskSignals } from 'craft-common-base/trace';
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
  if (opts.help) return { text: 'Usage: craft-delivery session|stage|advance|run|drive|probe-node|certify|replay|requirements|joint|map|qa|retire|observe|status|budget|measure|metrics|checkpoint|export|import [--file PATH] [--impact REPORT] [--run-mapped BINDING] [--actor SESSION --data JSON] [--commit FULL_HEAD_SHA] [--ctx-use-id ID] [--tokens N | --usage FILE [--links FILE]] [--host HOST] [--root DIR --task-id ID --json]' };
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
  if (cmd === 'measure' && opts.usage) return measureUsage(root, taskId, opts.usage, opts.host, opts.links);
  if (cmd === 'measure') return measure(root, taskId, Number(opts.tokens || 'invalid'), opts.host);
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
  return recordDelivery(root, taskId, cmd, opts.actor || process.env.SC_SESSION_ID, JSON.parse(opts.data), findings, opts.commit);
});
