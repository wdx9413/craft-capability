#!/usr/bin/env node
// Save only the managed task checkpoint. Never publish a workspace-wide handoff.
import { updateBrief } from '../scripts/lib/task-brief.mjs';
import { collectSnapshot } from '../scripts/handoff.mjs';
import { readTaskState } from '../scripts/lib/task-state.mjs';
import { hookTask, ownerFor } from '../scripts/lib/continuity.mjs';
import { existsSync, readFileSync, writeSync } from "node:fs";
import { resolve } from 'node:path';

function log(message) {
  try { writeSync(2, `[super-code pre-compact] ${message}\n`); } catch { /* stderr 不可用 */ }
}

function emit(payload) {
  try { writeSync(1, `${JSON.stringify(payload)}\n`); } catch { /* stdout 关闭 */ }
}

async function readInput(argv) {
  const arg = (argv[2] || "").trim();
  if (arg) {
    try {
      if (arg.startsWith("{")) return JSON.parse(arg);
      if (existsSync(arg)) return JSON.parse(readFileSync(arg, "utf8"));
    } catch { /* 回退 stdin */ }
  }
  if (process.stdin.isTTY) return {};
  let data = "";
  for await (const chunk of process.stdin) data += chunk;
  try { return JSON.parse(data.trim() || "{}"); } catch { return {}; }
}

async function main() {
  const input = await readInput(process.argv);
  const root = resolve(input.cwd || process.cwd());
  try {
    const managed = hookTask(root, input, 'compact');
    const session = ownerFor(input);
    if (session && !input.agent_id && process.env.SC_CONTINUITY !== 'off') {
      const state = readTaskState(root, { taskId: process.env.SC_TASK_ID });
      updateBrief({ root, session, state, env: process.env, managed, snapshot: collectSnapshot(root), save: true });
    }
  }
  catch (error) { log('Checkpoint failed: ' + error.message); }
  emit({ continue: true });
}

main().catch((error) => {
  log(`hook 错误，fail-open：${error && error.message ? error.message : error}`);
  emit({ continue: true });
});
