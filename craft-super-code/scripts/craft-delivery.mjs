#!/usr/bin/env node
import { runTool, requireInput } from './lib/tool-cli.mjs';
import { computeTargetFingerprint } from './lib/diff-fingerprint.mjs';
import { readTaskState } from './lib/task-state.mjs';
import { scanRepoAntiGaming } from './gate-edit-check.mjs';
import { identify, productStatus, recordDelivery } from './lib/delivery.mjs';
import { measure, metrics } from './lib/outcomes.mjs';

runTool('delivery', ['actor', 'data', 'tokens', 'host', 'ctx-use-id'], [], ({ root, opts, args: [cmd] }) => {
  if (opts.help) return { text: 'Usage: craft-delivery map|qa|retire|status|measure|metrics [--actor SESSION --data JSON] [--ctx-use-id ID] [--tokens N --host HOST] [--root DIR --task-id ID --json]' };
  if (cmd === 'metrics') return { groups: metrics(root, opts['ctx-use-id']) };
  const taskId = opts['task-id'] || process.env.SC_TASK_ID || readTaskState(root).taskId;
  if (cmd === 'measure') return measure(root, taskId, Number(opts.tokens || 'invalid'), opts.host);
  const scan = scanRepoAntiGaming(root);
  requireInput(!scan.error, 'Cannot inspect Git diff');
  const findings = identify(scan.findings);
  if (cmd === 'status') {
    const status = productStatus(root, taskId, computeTargetFingerprint(root));
    return { ...status, findings, code: status.ready ? 0 : 3 };
  }
  requireInput(['map', 'qa', 'retire'].includes(cmd) && opts.data, 'Expected a command and --data JSON');
  return recordDelivery(root, taskId, cmd, opts.actor || process.env.SC_SESSION_ID, JSON.parse(opts.data), findings);
});
