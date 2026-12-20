import fs from 'node:fs';
import path from 'node:path';
import { incremental } from '../../../craft-slim/incremental.mjs';
import { effectiveness } from '../../../craft-usage/effectiveness.mjs';
import { getTaskDir } from './task-state.mjs';
import { readEvidence } from './report.mjs';
import { safePath } from './tool-cli.mjs';
import { atomic, digest } from './worktree-snapshot.mjs';

function load(root, dir, file) {
  const full = safePath(root, path.join(dir, file));
  return fs.existsSync(full) ? JSON.parse(readEvidence(root, full, 65536)) : {};
}

export function efficiency(root, task, params, env = process.env) {
  const { analysis, impact, signals, failures, revision, validateOwner } = params;
  if (task.approved !== true || !task.planHash || task.approvedPlanHash !== task.planHash ||
    ['disabled', 'deferred'].includes(analysis.status)) return {};
  const output = {};
  let pending;
  try {
    const providers = JSON.parse(env.CRAFT_TASK_PROVIDERS ?? '{}');
    if (!providers || typeof providers !== 'object' || Array.isArray(providers)) return {};
    const local = (role) => !Object.hasOwn(providers, role) &&
      !['external', 'disabled', 'unavailable'].includes(signals[role]?.source);
    const dir = getTaskDir(root, task.taskId);
    const plan = digest(JSON.stringify([task.planHash, task.planVersion]));
    if (env.SC_USAGE_ADVICE !== 'off' && local('usage')) {
      const row = load(root, dir, 'outcomes.json')[plan] ?? {};
      output.usage = effectiveness(row, signals, analysis);
    }
    const focus = impact?.business?.focus;
    if (!focus || env.CRAFT_SLIM === 'off' || !local('compression')) return output;
    const scope = digest(JSON.stringify([root, task.taskId, task.branch, plan, task.scopeFiles]));
    const file = 'slim-index.json';
    const prior = load(root, dir, file);
    const index = prior.scope === scope ? prior.index : {};
    let remaining = 2097152;
    const source = (i) => {
      if (!Number.isSafeInteger(i) || i < 0 || i >= task.scopeFiles.length) throw new Error();
      const text = readEvidence(root, task.scopeFiles[i], Math.min(remaining, 262144));
      remaining -= Buffer.byteLength(text);
      return text;
    };
    const level = env.CRAFT_SLIM_EXPAND;
    const mode = ['nearby', 'full'].includes(level) ? level : 'delta';
    const hash = (text) => digest(JSON.stringify([scope, text]));
    const next = incremental(focus, source, index, mode, failures > 0, hash);
    const sameRevision = prior.scope === scope && prior.revision === digest(revision);
    output.cache = { ...next.result, sameRevision };
    pending = { file: safePath(root, path.join(dir, file)),
      data: JSON.stringify({ scope, revision: digest(revision), index: next.index }) };
  } catch {
    return { ...output, incomplete: true };
  }
  validateOwner();
  try { atomic(pending.file, pending.data); } catch { output.incomplete = true; }
  return output;
}
