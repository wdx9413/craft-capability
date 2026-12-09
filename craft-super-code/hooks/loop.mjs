#!/usr/bin/env node
/**
 * Super Code loop-stop hook (Stop event).
 *
 * Drives the loop through the workflow graph via the craft_loop_tick MCP tool
 * (stdio bridge in hooks/loop-tick-bridge.mjs), instead of touching
 * .super-code/loop/state.json directly. The graph is the single source of
 * truth for loop state; state.json is a read-only projection.
 *
 * Only acts when .super-code/loop/state.json exists with status "running".
 * A normal session has no state file, so the hook exits immediately — it does
 * not block stopping for anyone who never started a loop.
 *
 * When a loop is active, each Stop advances the graph one tick and blocks the
 * stop with the same task prompt as the reason. The loop ends when:
 *   - the agent declares completion (`loop.mjs done`), or
 *   - max_iterations is reached (default 10, hard cap 50), or
 *   - the user runs `loop.mjs stop`.
 *
 * Fails open: any error returns { continue: true }.
 */

import { readState } from '../scripts/loop.mjs';
import { closeMcp, loopTick } from './loop-tick-bridge.mjs';

function emit(payload) {
  try {
    process.stdout.write(`${JSON.stringify(payload)}\n`);
  } catch {
    // stdout closed
  }
}

async function readInput() {
  if (process.stdin.isTTY) return {};
  let data = '';
  for await (const chunk of process.stdin) data += chunk;
  try {
    return JSON.parse(data.trim() || '{}');
  } catch {
    return {};
  }
}

async function main() {
  const input = await readInput();

  if (input.hook_event_name !== 'Stop') {
    emit({ continue: true });
    return;
  }
  const root = input.cwd || process.cwd();
  const state = readState(root);
  if (!state || state.status !== 'running') {
    emit({ continue: true });
    return;
  }
  const runId = state.runId;
  if (!runId) {
    emit({ continue: true, reason: 'loop state has no run id; restart the loop' });
    return;
  }
  let mcpResult;
  try {
    mcpResult = await loopTick({ runId, action: 'tick', root });
  } catch (e) {
    emit({ continue: true, reason: `loop tick bridge failed: ${e instanceof Error ? e.message : String(e)}` });
    return;
  }
  if (mcpResult && mcpResult.action === 'stop') {
    // Graph exhausted or MCP tick returned stop: unblock the host.
    emit({ continue: true });
    return;
  }
  const promise = state.completionPromise
    ? `\n完成条件：${state.completionPromise}。达成后先运行 node scripts/loop.mjs done --root . 再结束。`
    : '\n完成条件未声明；达到可观察的完成状态后运行 node scripts/loop.mjs done --root . 再结束。';
  emit({
    decision: 'block',
    reason:
      `[sc-loop iteration ${state.iteration}/${state.maxIterations}] ` +
      `${state.prompt}${promise}`,
  });
}

await main();
await closeMcp();
