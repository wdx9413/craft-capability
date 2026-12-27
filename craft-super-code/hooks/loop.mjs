#!/usr/bin/env node
// The CLI and Stop hooks share the same bounded, evidence-backed state.
import { wrapUntrustedBlock, wrapUntrustedDocument } from '../../shared/untrusted.mjs';
import path from "node:path";
import { fileURLToPath } from "node:url";
import { readState, tick } from "../scripts/loop.mjs";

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
  const data = wrapUntrustedDocument([wrapUntrustedBlock('loop prompt',
    [next.prompt, next.completionPromise].filter(Boolean).join('\n'), { source: 'loop-state' })]);
  emit({ decision: 'block', reason: `[sc-loop iteration ${next.iteration}/${next.maxIterations}]\n${data}\n达成后运行 node "${loopCli}" done --root . --evidence "<验证结果>" 或 --verify-cmd "<验证命令>"。` });
}

await main();
