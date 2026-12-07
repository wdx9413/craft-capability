#!/usr/bin/env node
/**
 * Super Code loop-stop hook (Stop event).
 *
 * Only acts when .super-code/loop/state.json exists with status "running".
 * A normal session has no state file, so the hook exits immediately — it does
 * not block stopping for anyone who never started a loop.
 *
 * When a loop is active, each Stop increments the iteration and blocks the
 * stop with the same task prompt as the reason. The loop ends when:
 *   - the agent declares completion (`loop.mjs done`), or
 *   - max_iterations is reached (default 10, hard cap 50), or
 *   - the user runs `loop.mjs stop`.
 *
 * Fails open: any error returns { continue: true }.
 */

import { readState, tick } from '../scripts/loop.mjs';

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

const input = await readInput();

if (input.hook_event_name !== 'Stop') {
  emit({ continue: true });
} else {
  const root = input.cwd || process.cwd();
  const state = readState(root);
  if (!state || state.status !== 'running') {
    emit({ continue: true });
  } else {
    const result = tick(root);
    if (result.action === 'stop') {
      emit({ continue: true });
    } else {
      const promise = result.state.completionPromise
        ? `\n完成条件：${result.state.completionPromise}。达成后先运行 node scripts/loop.mjs done --root . 再结束。`
        : '\n完成条件未声明；达到可观察的完成状态后运行 node scripts/loop.mjs done --root . 再结束。';
      emit({
        decision: 'block',
        reason:
          `[sc-loop iteration ${result.state.iteration}/${result.state.maxIterations}] ` +
          `${result.state.prompt}${promise}`,
      });
    }
  }
}
