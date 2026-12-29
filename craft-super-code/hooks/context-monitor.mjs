#!/usr/bin/env node
// Count completed compactions and normal turns. Only a bounded transcript-tail read
// to estimate context fullness on hosts with no usage field; never feed a context
// warning back into a Stop decision (it only nudges, never blocks).
import { rolloverPolicy, rolloverAdvice } from '../scripts/lib/rollover-policy.mjs';
import { turnCheckpoint } from './turn-checkpoint.mjs';
import { deliveryGuard } from '../scripts/lib/advance.mjs';
import { notice, toolEvent } from '../scripts/lib/events.mjs';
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
import { resolveHostAdapter } from '../../shared/host-adapter.mjs';

const inject = message => ({ injectSteps: [{ systemMessage: { systemMessage: '仅在本轮最终回复末尾提示，不要启动会话。' + message } }] });
const COMPACTIONS = 3;
const FALLBACK_TURNS = 40;
const HIGH_USAGE_THRESHOLD_PCT = 75;
const DEFAULT_REWARN_DELTA_PCT = 20;
const DEFAULT_REWARN_TURNS = 8;

function readContextUsage(input, options, env) {
  const adapter = resolveHostAdapter(input, { host: options.host, env });
  if (typeof input.context_usage_pct === 'number' && Number.isFinite(input.context_usage_pct)) {
    return { adapter, reading: { pct: input.context_usage_pct, tokens: null, capacity: null, source: 'explicit', diagnostic: null } };
  }
  // Only inspect transcripts on turn boundaries (Stop / PostCompact / PreInvocation)
  // so high-frequency PostToolUse stays O(1) without touching disk.
  const onBoundary = Boolean(options.stop || input.hook_event_name === 'PostCompact' || (input.hookEventName === 'PreInvocation' && input.invocationNum === 0));
  if (!onBoundary) {
    return { adapter, reading: { pct: null, tokens: null, capacity: null, source: 'skipped', diagnostic: null } };
  }
  const reading = adapter.readContextUsage(input, env);
  if (reading.diagnostic && reading.diagnostic !== 'missing_path') {
    process.stderr.write(`[craft] context usage diagnostic (${adapter.id}/${reading.source}): ${reading.diagnostic}\n`);
  }
  return { adapter, reading };
}

export function handleContextMonitor(input, options = {}) {
  const env = options.env || process.env;
  const session = ownerFor(input, env);
  if (!session || env.SC_CONTEXT_MONITOR === 'off' || input.agent_id) return {};
  const compact = input.hook_event_name === 'PostCompact';
  const preview = input.hookEventName === 'PreInvocation' && input.invocationNum === 0;
  const submit = input.hook_event_name === 'UserPromptSubmit';
  const post = ['PostToolUse', 'PostToolUseFailure'].includes(input.hook_event_name);
  if (!post && !compact && !preview && !submit && !options.stop) return {};
  try {
    const event = post ? toolEvent(input) : '';
    const dir = rolloverDir(env);
    const file = path.join(dir, digest(session) + '.json');
    const fileExists = fs.existsSync(file);
    const pressure = Number.isFinite(input.context_usage_pct) && input.context_usage_pct >= 60;
    // Ultra-fast exit for normal passing PostToolUse events with no pending rollover notice.
    if (post && !event && !pressure && !fileExists) return turnCheckpoint(input, session, env);
    const counts = fileExists ? JSON.parse(fs.readFileSync(file, 'utf8')) : { compact: 0, turns: 0 };
    if (post && !counts.pending && !event && (!pressure || (counts.prepared && input.context_usage_pct < 75))) return turnCheckpoint(input, session, env);
    const root = path.resolve(options.root || input.cwd || input.workspacePaths?.[0] || process.cwd());
    const state = options.state || readTaskState(root, { taskId: env.SC_TASK_ID });
    const task = state.task;
    const request = submit || preview ? parseRequest(input.prompt || input.lastUserInput) : {};
    const finished = task?.deliveryStatus === 'completed' || task?.action === 'READY' ||
      (task?.mode === 'auto' && task.deliveryStatus === 'passed');
    const repeat = (message) => {
      const key = digest(JSON.stringify([root, task.taskId, task.planHash, message]));
      if (counts.lastHint === key) return true;
      counts.lastHint = key;
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
      atomic(file, JSON.stringify(counts));
      return false;
    };
    if (post && event) {
      if (finished || !task) return {};
      const { signals } = taskSignals(root, task.taskId, { env });
      const hint = notice(root, state, event, signals, env);
      if (!hint) return {};
      const message = event === 'branch' ? hint : hint + promptAnalysis(root, state,
        event === 'failure' ? { ...signals, recall: { source: 'disabled' } } : signals, env, '测试');
      if (event !== 'branch' && repeat(message)) return {};
      return { systemMessage: message };
    }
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
      if (submit || (preview && task)) {
        const urgent = counts.pending || pressure || preview;
        const route = discover(intent, {}, env);
        if (!urgent && !route && !/^(?:纠正|更正|correction)\s*[:：]/iu.test(intent)) return {};
        const taskId = task?.taskId || env.SC_TASK_ID;
        const signals = taskId ? taskSignals(root, taskId, { env }).signals :
          taskSignals(root, '', { env: { ...env, CRAFT_TRACE: 'off' }, recentExpansionsOnly: true }).signals;
        const correction = finished ? '' : notice(root, state, 'prompt', signals, env, intent,
          () => deliveryGuard(root, taskId, session));
        const detail = finished || !route ? '' : promptAnalysis(root, state, signals, env, intent);
        const guidance = discover(intent, signals, env);
        // Suppress only identical routine suggestions. Never hide corrections or protection notices.
        const routine = guidance===route && !correction && !signals.protection?.counts?.denials &&
          !signals.protection?.counts?.stopRequests && env.CRAFT_DATASEC_BLOCK_SHELL!=='1' && !guidance.includes('保护');
        const repeated = task && routine && (guidance || detail) && repeat(guidance + detail);
        const additionalContext = (repeated && guidance === route && !correction ? '' : guidance) +
          correction + (detail && !repeated ? detail : '');
        if (additionalContext && (!routine || !urgent || (preview && !pressure && !counts.pending)))
          return preview ? {injectSteps:[{systemMessage:{systemMessage:additionalContext}}]} :
            { hookSpecificOutput: { hookEventName: input.hook_event_name, additionalContext } };
        if (!urgent) return {};
      }
    }
    if (finished) return {};
    const policy = rolloverPolicy(env,root,task?.taskId || env.SC_TASK_ID);
    if (policy.mode === 'off') return post ? turnCheckpoint(input,session,env) : {};
    const { adapter, reading } = readContextUsage(input, options, env);
    const usagePct = reading.pct;
    const deltaStep = /^[1-9]\d{0,2}$/u.test(String(env.SC_ROLLOVER_DELTA_PCT || '')) ? Number(env.SC_ROLLOVER_DELTA_PCT) : DEFAULT_REWARN_DELTA_PCT;
    const remindTurns = /^[1-9]\d{0,2}$/u.test(String(env.SC_ROLLOVER_REMIND_TURNS || '')) ? Number(env.SC_ROLLOVER_REMIND_TURNS) : DEFAULT_REWARN_TURNS;

    if (compact) {
      delete counts.lastHint;
      counts.compact++;
      // After compaction, clear stale high-usage latches unless the current reading is still >=75%.
      if (usagePct === null || usagePct < HIGH_USAGE_THRESHOLD_PCT) {
        delete counts.high;
        delete counts.lastWarnedPct;
        delete counts.lastWarnedTurn;
      }
    } else if (options.stop) {
      if (input.turn_id && input.turn_id === counts.lastTurn) return {};
      counts.lastTurn = input.turn_id;
      counts.turns++;
    }

    // Track real high usage and clear the latch as soon as usage drops below threshold.
    let rewarnHigh = false;
    if (usagePct !== null) {
      counts.lastPct = Math.round(usagePct);
      if (usagePct >= HIGH_USAGE_THRESHOLD_PCT) {
        counts.high = true;
        if (counts.shown || typeof counts.lastWarnedPct === 'number') {
          if (typeof counts.lastWarnedPct !== 'number') {
            // Fresh high-usage episode after previously dropping below 75%.
            rewarnHigh = true;
          } else {
            const prevTurn = typeof counts.lastWarnedTurn === 'number' ? counts.lastWarnedTurn : 0;
            if (usagePct >= counts.lastWarnedPct + deltaStep || (options.stop && counts.turns - prevTurn >= remindTurns)) {
              rewarnHigh = true;
            }
          }
        }
      } else {
        delete counts.high;
        delete counts.lastWarnedPct;
        delete counts.lastWarnedTurn;
      }
    }

    if (counts.shown && !counts.pending && !compact && !rewarnHigh && !options.signal) {
      // Persist cleared high-usage latch or updated turn counters before exiting early.
      if (usagePct !== null || options.stop) {
        fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
        atomic(file, JSON.stringify(counts));
      }
      return {};
    }

    if (Number.isFinite(usagePct) && usagePct >= 60 && usagePct < 75 && !counts.prepared &&
        !counts.pending && !compact && policy.mode === 'auto' && !options.stop) {
      counts.prepared = true;
      fs.mkdirSync(dir,{recursive:true,mode:0o700});
      atomic(file,JSON.stringify(counts));
      const prepare = '上下文已达 60%。在现有任务记录中核对进展、证据位置和下一步，暂不切换。';
      return preview ? inject(prepare) : {hookSpecificOutput:{hookEventName:input.hook_event_name,additionalContext:prepare}};
    }
    if (options.signal) counts.signal = options.signal;
    const threshold = /^[1-9]\d{0,2}$/u.test(env.SC_ROLLOVER_AFTER) ? Number(env.SC_ROLLOVER_AFTER) : COMPACTIONS;
    const due = Boolean(counts.pending) || rewarnHigh || (counts.next != null
      ? (counts.compact >= counts.next || Boolean(counts.high && counts.lastWarnedPct == null))
      : (counts.signal || counts.high || counts.compact >= threshold ||
        (counts.compact === 0 && counts.turns + Number(preview) >= FALLBACK_TURNS)));
    // Antigravity Stop cannot display a message without restarting the loop.
    if (preview && !due) return {};
    const willShow = due && !compact && !(options.stop && adapter.id === 'antigravity');
    counts.shown = willShow || Boolean(counts.shown && !compact && !due);
    counts.pending = Boolean(due && !willShow);
    if (willShow) {
      counts.next = counts.compact + 2;
      if (counts.high) {
        counts.lastWarnedPct = usagePct !== null ? Math.round(usagePct) : HIGH_USAGE_THRESHOLD_PCT;
        counts.lastWarnedTurn = counts.turns;
      }
    }
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    atomic(file, JSON.stringify(counts));
    if (!willShow) return {};
    let reason = counts.compact ? `已压缩 ${counts.compact} 次` : `已完成 ${counts.turns} 轮对话`;
    if (counts.high) reason = usagePct !== null ? `上下文占用较高（约 ${Math.round(usagePct)}%）` : '上下文占用较高';
    if (counts.signal) reason = counts.signal;
    const advice = reason + '。' + rolloverAdvice(policy.mode);
    if (preview) return inject(advice);
    if (post || submit) return { hookSpecificOutput: { hookEventName: input.hook_event_name, additionalContext: advice } };
    const action = adapter.rolloverAction();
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

export async function runContextMonitorCli({ stdin = process.stdin, stdout = process.stdout, argv = process.argv.slice(2) } = {}) {
  if (stdin.isTTY) {
    stdout.write("{}\n");
    return;
  }
  const hostIdx = argv.indexOf("--host");
  const host = hostIdx >= 0 && argv[hostIdx + 1] ? argv[hostIdx + 1] : undefined;
  let raw = "";
  for await (const chunk of stdin) raw += chunk;
  stdout.write(`${JSON.stringify(processRawContextMonitor(raw, host ? { host } : {}))}\n`);
}

const invokedDirectly = Boolean(process.argv[1]) && fs.existsSync(process.argv[1]) && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url) && path.basename(process.argv[1]) === 'context-monitor.mjs';
if (invokedDirectly) {
  await runContextMonitorCli();
}
