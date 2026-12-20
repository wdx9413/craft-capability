import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { CRAFT_TRACE_SCHEMA, detectTraceHost, resolveTraceDirs, taskHash } from 'craft-common-base/trace';
import { readEvidence } from './report.mjs';

const hooks = new Set(['UserPromptSubmit', 'PreToolUse', 'PostToolUse', 'PostToolUseFailure', 'SessionEnd']);
const outcomes = new Set(['ok', 'fail', 'asked', 'denied', 'error']);
const windowMs = 15 * 60000;

// Evidence that the hook ran never grants permission or establishes end-to-end enforcement.
export function sessionHealth(root, env = process.env, now = Date.now()) {
  const host = detectTraceHost(env);
  const session = env.SC_SESSION_ID || env.CODEX_THREAD_ID;
  const result = { host, status: 'unknown', events: {}, enforcement: 'unknown' };
  if (!session || !['codex', 'claude'].includes(host) ||
    String(env.CRAFT_TRACE).trim().toLowerCase() === 'off') return result;
  const hash = taskHash(root, session);
  const storage = env.CRAFT_DATASEC_DIR ?? path.join(os.homedir(), '.craft-datasec');
  const { primaryDir } = resolveTraceDirs({ env });
  const latest = new Map();
  try {
    if (fs.existsSync(path.join(storage, 'pause-state.json'))) {
      const pause = JSON.parse(readEvidence(storage, 'pause-state.json', 4096));
      if (pause.paused && Date.parse(pause.expiresAt) > now) return { ...result, status: 'paused' };
    }
    const dates = [now - windowMs, now];
    const days = new Set(dates.map((ms) => new Date(ms).toISOString().slice(0, 10)));
    for (const day of days) {
      const file = `events-${day}.jsonl`;
      if (!fs.existsSync(path.join(primaryDir, file))) continue;
      for (const line of readEvidence(primaryDir, file, 4194304).split('\n')) {
        if (!line) continue;
        const row = JSON.parse(line);
        const at = Date.parse(row.at);
        if (row.schema === CRAFT_TRACE_SCHEMA && row.plugin === 'craft-datasec' &&
          row.host === host && row.metrics?.session_hash === hash && hooks.has(row.cmd) &&
          outcomes.has(row.outcome) && now >= at && now - at < windowMs &&
          at >= (latest.get(row.cmd) ?? 0)) {
          latest.set(row.cmd, at);
          result.events[row.cmd] = row.outcome;
        }
      }
    }
  } catch {
    return { ...result, events: {} };
  }
  if (latest.has('SessionEnd')) return { ...result, status: 'ended', events: {} };
  if (latest.size) result.status = 'observed';
  return result;
}
