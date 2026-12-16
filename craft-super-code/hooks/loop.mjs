#!/usr/bin/env node
/**
 * Super Code loop-stop hook (Stop event).
 *
 * Each Stop advances the loop through scripts/loop.mjs tick(), which drives the
 * workflow graph via the craft_loop_tick MCP bridge and then updates the local
 * state.json projection. The graph is the state machine; state.json is a
 * read-only projection used for the prompt banner and terminal classification.
 *
 * Fails open: any error returns { continue: true }.
 */

import path from "node:path";
import { fileURLToPath } from "node:url";
import { readState, tick } from "../scripts/loop.mjs";
import { closeMcp } from "./loop-tick-bridge.mjs";

function emit(payload) {
  try {
    process.stdout.write(`${JSON.stringify(payload)}\n`);
  } catch {
    // stdout closed
  }
}

async function readInput() {
  if (process.stdin.isTTY) return {};
  let data = "";
  for await (const chunk of process.stdin) data += chunk;
  try {
    return JSON.parse(data.trim() || "{}");
  } catch {
    return {};
  }
}

async function main() {
  const input = await readInput();
  if (input.hook_event_name !== "Stop") {
    emit({ continue: true });
    return;
  }
  const root = input.cwd || process.cwd();
  const state = readState(root);
  if (!state || state.status !== "running") {
    emit({ continue: true });
    return;
  }
  if (!state.runId) {
    emit({ continue: true, reason: "loop state has no run id; restart the loop" });
    return;
  }
  let result;
  try {
    result = await tick(root);
  } catch (e) {
    emit({ continue: true, reason: `loop tick failed: ${e instanceof Error ? e.message : String(e)}` });
    return;
  }
  if (!result || result.action === "stop") {
    emit({ continue: true });
    return;
  }
  const next = result.state;
  const loopCli = path.join(path.resolve(path.dirname(fileURLToPath(import.meta.url)), ".."), "scripts", "loop.mjs");
  const promise = next.completionPromise
    ? `\n完成条件：${next.completionPromise}。达成后先运行 node "${loopCli}" done --root . 再结束。`
    : `\n完成条件未声明；达到可观察的完成状态后运行 node "${loopCli}" done --root . 再结束。`;
  emit({
    decision: "block",
    reason:
      `[sc-loop iteration ${next.iteration}/${next.maxIterations}] ` +
      `${next.prompt}${promise}`,
  });
}

try {
  await main();
} finally {
  await closeMcp();
}
