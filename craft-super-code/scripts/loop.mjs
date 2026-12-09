#!/usr/bin/env node
/**
 * loop.mjs — bounded self-referential iteration state.
 *
 * The "Ralph" pattern: feed the same task prompt back after every turn until
 * an observable completion condition is met or a hard iteration cap is hit.
 * This pack adds two constraints the original pattern does not have:
 *
 *   - max_iterations is REQUIRED to be finite (default 10, hard cap 50);
 *   - the agent must explicitly declare completion via `done`, and the skill
 *     forbids declaring it falsely. A loop that can only end by the agent's
 *     own claim is exactly how "done" becomes a lie.
 *
 * State lives at .super-code/loop/state.json. The Stop hook reads it; when no
 * file exists, the hook does nothing.
 *
 * Usage:
 *   node scripts/loop.mjs start --root . --prompt "..." [--max 10] [--promise "..."]
 *   node scripts/loop.mjs status --root .
 *   node scripts/loop.mjs next --root .          # print action for the host
 *   node scripts/loop.mjs tick --root .          # called by the Stop hook
 *   node scripts/loop.mjs done --root .          # completion declared by agent
 *   node scripts/loop.mjs stop --root .          # human/agent cancels
 *
 * Exit codes: 0 = ok, 1 = no active loop / refused, 2 = usage/IO error.
 */

import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { closeMcp, loopStart, loopTick } from '../hooks/loop-tick-bridge.mjs';

const DEFAULT_MAX = 10;
const HARD_MAX = 50;
const STATE_PATH = ['.super-code', 'loop', 'state.json'];
const PLUGIN_VERSION = '0.27.0';

class UsageError extends Error {}

function usage() {
  return `loop.mjs — bounded self-referential iteration state

Usage:
  node scripts/loop.mjs start --root DIR --prompt TEXT [--max N] [--promise TEXT]
  node scripts/loop.mjs status --root DIR
  node scripts/loop.mjs next --root DIR
  node scripts/loop.mjs tick --root DIR
  node scripts/loop.mjs done --root DIR
  node scripts/loop.mjs stop --root DIR

Defaults: --max ${DEFAULT_MAX}; hard cap ${HARD_MAX}. The loop never runs
without a finite max. State: .super-code/loop/state.json.

Exit codes: 0 ok, 1 no active loop / refused, 2 usage/IO.`;
}

export function statePath(root) {
  return path.join(root, ...STATE_PATH);
}

export function readState(root) {
  const p = statePath(root);
  if (!fs.existsSync(p)) return null;
  try {
    return JSON.parse(fs.readFileSync(p, 'utf8'));
  } catch {
    return null;
  }
}

function writeState(root, state) {
  const p = statePath(root);
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, JSON.stringify(state, null, 2) + '\n');
}

function now() {
  return new Date().toISOString();
}

export async function start(root, { prompt, max, promise }) {
  if (!prompt || !String(prompt).trim()) throw new UsageError('--prompt is required');
  const maxIterations = Number(max ?? DEFAULT_MAX);
  if (!Number.isInteger(maxIterations) || maxIterations < 1) {
    throw new UsageError('--max must be an integer >= 1');
  }
  if (maxIterations > HARD_MAX) throw new UsageError(`--max cannot exceed ${HARD_MAX}`);
  const runId = loopRunId(root, { prompt: String(prompt), max: maxIterations });
  const state = {
    schema: 1,
    runId,
    prompt: String(prompt),
    iteration: 0,
    maxIterations,
    completionPromise: promise ? String(promise) : null,
    status: 'running',
    startedAt: now(),
    updatedAt: now(),
  };
  // Start the graph run via MCP. If MCP is unavailable, keep local state as a
  // graceful degradation but mark the state so the hook can fail open.
  try {
    await loopStart({ runId, workflowId: `loop_graph_${runId.slice(7, 19)}`, maxIterations, root: path.resolve(root) });
  } catch (e) {
    state.graphStartFailed = `${e instanceof Error ? e.message : String(e)}`;
  }
  writeState(root, state);
  return state;
}

/** Compute the deterministic run id for a loop root + prompt combination. */
function loopRunId(root, { prompt, max }) {
  const identity = `loop:${path.resolve(root)}:${PLUGIN_VERSION}:${String(prompt)}:${Number(max)}`;
  return `sha256:${createHash("sha256").update(identity).digest("hex")}`;
}

/** Advance one iteration through the workflow graph via craft_loop_tick MCP.
 * Returns { action, state, runId }. state is the loop state.json projection.
 */
export async function tick(root) {
  const state = readState(root);
  if (!state || state.status !== 'running') return { action: 'stop', state };
  state.iteration += 1;
  state.updatedAt = now();

  const runId = state.runId ?? loopRunId(root, { prompt: state.prompt, max: state.maxIterations });

  let mcpResult;
  try {
    mcpResult = await loopTick({ runId, action: 'tick', root });
  } catch (e) {
    // MCP bridge failure: still enforce the local iteration cap. Without this
    // the hook fails open on every tick and a loop whose bridge is down runs
    // past max_iterations forever.
    if (state.iteration >= state.maxIterations) {
      state.status = 'exhausted';
      writeState(root, state);
      return { action: 'stop', reason: 'max_iterations reached (mcp bridge unavailable)', state, runId };
    }
    state.status = 'running';
    writeState(root, state);
    return { action: 'continue', state, reason: `mcp_tick_failed: ${e instanceof Error ? e.message : String(e)}`, runId };
  }

  if (state.iteration >= state.maxIterations) {
    state.status = 'exhausted';
    writeState(root, state);
    return { action: 'stop', reason: 'max_iterations reached', state, runId };
  }
  writeState(root, state);
  return { action: 'continue', state, runId };
}

/** Declare completion through the graph: drive craft_loop_tick with action done. */
export async function done(root) {
  const state = readState(root);
  if (!state) return null;
  const runId = state.runId ?? loopRunId(root, { prompt: state.prompt, max: state.maxIterations });
  try {
    await loopTick({ runId, action: 'done', root });
  } catch (e) {
    // Best effort: still mark done locally so the hook unblocks.
  }
  state.status = 'done';
  state.updatedAt = now();
  writeState(root, state);
  return state;
}

/** Cancel through the graph: drive craft_loop_tick with action stop. */
export async function stop(root) {
  const state = readState(root);
  if (!state) return null;
  const runId = state.runId ?? loopRunId(root, { prompt: state.prompt, max: state.maxIterations });
  try {
    await loopTick({ runId, action: 'stop', root });
  } catch (e) {
    // Best effort.
  }
  state.status = 'stopped';
  state.updatedAt = now();
  writeState(root, state);
  return state;
}

function parseArgs(argv) {
  const [command, ...rest] = argv;
  const args = { command, root: process.cwd(), prompt: null, max: null, promise: null };
  for (let i = 0; i < rest.length; i += 1) {
    const arg = rest[i];
    switch (arg) {
      case '--root':
        args.root = rest[++i];
        if (!args.root) throw new UsageError('--root requires a value');
        break;
      case '--prompt':
        args.prompt = rest[++i];
        if (!args.prompt) throw new UsageError('--prompt requires a value');
        break;
      case '--max':
        args.max = rest[++i];
        if (!args.max) throw new UsageError('--max requires a value');
        break;
      case '--promise':
        args.promise = rest[++i];
        if (!args.promise) throw new UsageError('--promise requires a value');
        break;
      case '--help':
      case '-h':
        args.command = 'help';
        break;
      default:
        if (arg.startsWith('-')) throw new UsageError(`unknown option: ${arg}`);
        throw new UsageError(`unexpected argument: ${arg}`);
    }
  }
  return args;
}

export async function main(argv = process.argv.slice(2)) {
  const args = parseArgs(argv);
  if (args.command === 'help' || args.command === undefined) {
    console.log(usage());
    return 0;
  }
  const root = path.resolve(args.root);

  switch (args.command) {
    case 'start': {
      const state = await start(root, args);
      console.log(JSON.stringify(state, null, 2));
      return 0;
    }
    case 'status': {
      const state = readState(root);
      console.log(state ? JSON.stringify(state, null, 2) : 'no active loop');
      return state ? 0 : 1;
    }
    case 'next': {
      const state = readState(root);
      if (!state || state.status !== 'running') {
        console.log(JSON.stringify({ action: 'stop', state }, null, 2));
        return 1;
      }
      console.log(JSON.stringify({ action: 'continue', state }, null, 2));
      return 0;
    }
    case 'tick': {
      const result = await tick(root);
      console.log(JSON.stringify(result, null, 2));
      return 0;
    }
    case 'done': {
      const state = await done(root);
      console.log(state ? JSON.stringify(state, null, 2) : 'no active loop');
      return state ? 0 : 1;
    }
    case 'stop': {
      const state = await stop(root);
      console.log(state ? JSON.stringify(state, null, 2) : 'no active loop');
      return state ? 0 : 1;
    }
    default:
      throw new UsageError(`unknown command: ${args.command}`);
  }
}

import { fileURLToPath } from 'node:url';
const invokedDirectly =
  Boolean(process.argv[1]) && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (invokedDirectly) {
  main().then(
    (code) => { process.exitCode = code; return closeMcp(); },
    (err) => {
      if (err instanceof UsageError) {
        console.error(`loop: ${err.message}\n`);
        console.error(usage());
        process.exitCode = 2;
      } else {
        console.error(`loop: unexpected error: ${err && err.stack ? err.stack : err}`);
        process.exitCode = 2;
      }
      return closeMcp();
    },
  ).catch(() => { /* best-effort MCP shutdown */ });
}
