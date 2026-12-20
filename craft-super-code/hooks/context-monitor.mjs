#!/usr/bin/env node
// Count completed compactions and normal turns. Never read transcript bytes or
// feed a context warning back into a Stop decision.
import { promptAnalysis } from '../scripts/lib/dispatch.mjs';
import { discover } from '../scripts/lib/discovery.mjs';
import { taskSignals } from 'craft-common-base/trace';
import fs from "node:fs";
import path from "node:path";
import { rolloverDir } from '../scripts/lib/rollover.mjs';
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
  const post = input.hook_event_name === 'PostToolUse';
  if (!post && !compact && !preview && !submit && !options.stop) return {};
  try {
    const dir = rolloverDir(env);
    const file = path.join(dir, digest(session) + '.json');
    const counts = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : { compact: 0, turns: 0 };
    if (post && !counts.pending) return {};
    const root = path.resolve(options.root || input.cwd || input.workspacePaths?.[0] || process.cwd());
    const state = options.state || readTaskState(root, { taskId: env.SC_TASK_ID });
    const task = state.task;
    const request = submit || preview ? parseRequest(input.prompt || input.lastUserInput) : {};
    const finished = task?.deliveryStatus === 'completed' || task?.action === 'READY' ||
      (task?.mode === 'auto' && task.deliveryStatus === 'passed');
    if (submit || preview) {
      const intent = String(input.prompt || input.lastUserInput || '').trim();
      if (/^(换个会话继续|准备交接)[。！!]?$/u.test(intent)) {
        const instruction = intent.startsWith('换') ?
          '用户已明确要求换个会话继续。调用 craft-rollover，先刷新快照再启动并接续原任务，无需再次确认。' :
          '调用 craft-rollover 准备交接并展示选项，不启动会话。';
        if (preview) return { injectSteps: [{ systemMessage: { systemMessage: instruction } }] };
        return { hookSpecificOutput: { hookEventName: input.hook_event_name, additionalContext: instruction } };
      }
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
      if (submit && !counts.pending) {
        const route = discover(intent, {}, env);
        if (!route) return {};
        const taskId = task?.taskId || env.SC_TASK_ID;
        const signals = taskId ? taskSignals(root, taskId, { env }).signals :
          taskSignals(root, '', { env: { ...env, CRAFT_TRACE: 'off' }, recentExpansionsOnly: true }).signals;
        const additionalContext = discover(intent, signals, env) +
          (finished ? '' : promptAnalysis(root, state, signals, env, intent));
        return { hookSpecificOutput: { hookEventName: input.hook_event_name, additionalContext } };
      }
    }
    if (finished) return {};
    if (counts.shown && !compact) return {};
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
    const threshold = /^[1-9]\d{0,2}$/u.test(env.SC_ROLLOVER_AFTER) ? Number(env.SC_ROLLOVER_AFTER) : COMPACTIONS;
    const due = counts.next != null ? counts.compact >= counts.next :
      counts.signal || counts.high || counts.compact >= threshold ||
      (counts.compact === 0 && counts.turns + Number(preview) >= FALLBACK_TURNS);
    // Antigravity Stop cannot display a message without restarting the loop.
    if (preview && !due) return {};
    counts.shown = due && !compact && options.host !== 'antigravity';
    counts.pending = Boolean(due && !counts.shown);
    if (counts.shown) counts.next = counts.compact + 2;
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    atomic(file, JSON.stringify(counts));
    if (!counts.shown) return {};
    let reason = counts.compact ? `已压缩 ${counts.compact} 次` : `已完成 ${counts.turns} 轮对话`;
    if (counts.high) reason = '压缩后上下文占用仍较高';
    if (counts.signal) reason = counts.signal;
    const advice = reason + '。同一任务仍有待办时，在本轮安全停顿点自动调用 craft-rollover 准备交接，使用宿主交互选项提供「换个会话继续」「继续当前会话」「查看交接详情」。只有用户选择换会话才启动。已完成、独立新需求或正在交接时跳过。';
    if (preview) return inject(advice);
    if (post || submit) return { hookSpecificOutput: { hookEventName: input.hook_event_name, additionalContext: advice } };
    const action = options.host === 'codex' ? '$craft-rollover' : '/craft-super-code:craft-rollover';
    return { systemMessage: `${reason}。回复「换个会话继续」即可交接，或用 ${action} 查看详情。` };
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
