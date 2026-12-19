#!/usr/bin/env node
// Count completed compactions and normal turns. Never read transcript bytes or
// feed a context warning back into a Stop decision.
import fs from "node:fs";
import path from "node:path";
import os from 'node:os';
import { digest, atomic } from '../scripts/lib/worktree-snapshot.mjs';
import { fileURLToPath } from "node:url";
import { readTaskState } from '../scripts/lib/task-state.mjs';
import { ownerFor } from '../scripts/lib/continuity.mjs';

import { parseRequest, updateBrief } from '../scripts/lib/task-brief.mjs';
import { collectSnapshot } from '../scripts/handoff.mjs';

const inject = message => ({ injectSteps: [{ systemMessage: { systemMessage: '仅在本轮最终回复末尾提示，不要启动会话。' + message } }] });
const COMPACTIONS = 3;
const FALLBACK_TURNS = 40;

export function handleContextMonitor(input, options = {}) {
  const env = options.env || process.env;
  const session = ownerFor(input, env);
  if (!session || env.SC_CONTEXT_MONITOR === 'off' || input.agent_id) return {};
  const compact = input.hook_event_name === 'PostCompact';
  const preview = input.hookEventName === 'PreInvocation' && input.invocationNum === 0;
  const submit = input.hook_event_name === 'UserPromptSubmit';
  if (!compact && !preview && !submit && !options.stop) return {};
  try {
    const root = path.resolve(options.root || input.cwd || input.workspacePaths?.[0] || process.cwd());
    const state = options.state || readTaskState(root, { taskId: env.SC_TASK_ID });
    const task = state.task;
    const request = submit || preview ? parseRequest(input.prompt || input.lastUserInput) : {};
    const finished = task?.deliveryStatus === 'completed' || task?.action === 'READY' ||
      (task?.mode === 'auto' && task.deliveryStatus === 'passed');
    const key = digest(JSON.stringify([root, state.currentBranch, state.taskId, session]));
    const dir = path.join(env.XDG_STATE_HOME || path.join(os.homedir(), '.local/state'), 'craft', 'rollover');
    const file = path.join(dir, key + '.json');
    const counts = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : { compact: 0, turns: 0 };
    if (submit || preview) {
      if (!request.fresh && env.SC_CONTINUITY !== 'off' && (request.goal || request.constraints?.length)) {
        updateBrief({ root, state, session, env, data: request, snapshot: collectSnapshot(root), save: true });
      }
      if (request.fresh || request.signal) {
        const category = request.fresh ? 'switchShown' : 'driftShown';
        if (counts[category]) return {};
        counts[category] = true;
        fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
        atomic(file, JSON.stringify(counts));
        const message = request.fresh ? '独立需求建议开空白会话，不继承上一任务的交接和授权。若仍是原任务可继续。' :
          '建议核对最新差异和用户约束，收尾后可输入「准备交接」在新会话继续。';
        return preview ? inject(message) : { systemMessage: message };
      }
      if (submit) return {};
    }
    if (finished) return {};
    if (counts.shown) return {};
    if (compact) {
      counts.compact++;
      // Only trust an explicit post-compaction measurement.
      if (input.context_usage_pct >= 75 && input.context_usage_pct <= 100) counts.high = true;
    } else if (options.stop) {
      if (input.turn_id && input.turn_id === counts.lastTurn) return {};
      counts.lastTurn = input.turn_id;
      counts.turns++;
    }
    if (options.signal) counts.signal = options.signal;
    const due = counts.signal || counts.high || counts.compact >= COMPACTIONS ||
      (counts.compact === 0 && counts.turns + Number(preview) >= FALLBACK_TURNS);
    // Antigravity Stop cannot display a message without restarting the loop.
    if (preview && !due) return {};
    counts.shown = due && !compact && options.host !== 'antigravity';
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    atomic(file, JSON.stringify(counts));
    if (!counts.shown) return {};
    let reason = counts.compact ? `已压缩 ${counts.compact} 次` : `已完成 ${counts.turns} 轮对话`;
    if (counts.high) reason = '压缩后上下文占用仍较高';
    if (counts.signal) reason = counts.signal;
    if (preview) return inject(reason + '。仍有待办时可输入「准备交接」，也可继续当前会话。');
    const action = options.host === 'codex' ? '$craft-rollover' : '/craft-super-code:craft-rollover';
    return { systemMessage: `${reason}。如需新会话继续，输入 ${action} 准备交接。忽略即可继续当前会话。` };
  } catch (error) {
    process.stderr.write('[craft] context advice unavailable: ' + error.message + '\n');
    return {};
  }
}

export function processRawContextMonitor(raw, options = {}) {
  try {
    const payload = JSON.parse(raw.trim() || "{}");
    return handleContextMonitor(payload, options);
  } catch {
    return {};
  }
}

export async function runContextMonitorCli({ stdin = process.stdin, stdout = process.stdout } = {}) {
  if (stdin.isTTY) {
    stdout.write("{}\n");
    return;
  }
  let raw = "";
  for await (const chunk of stdin) raw += chunk;
  stdout.write(`${JSON.stringify(processRawContextMonitor(raw))}\n`);
}

const invokedDirectly = fs.existsSync(process.argv[1]) && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url) && path.basename(process.argv[1]) === 'context-monitor.mjs';
if (invokedDirectly) {
  await runContextMonitorCli();
}
