#!/usr/bin/env node
// Compatibility CLI: keep the JSON/exit-code protocol, not a second state machine.
import path from 'node:path';
import { loopStatePath, readLoopState, startLoop, tickLoop, completeLoop, stopLoop } from './craft-loop.mjs';
export { loopStatePath as statePath, readLoopState as readState };
const readState = readLoopState;
class UsageError extends Error {}
const usage = () => `Usage: loop.mjs start|status|next|tick|done|stop [--root DIR] [--prompt TEXT] [--max N] [--promise TEXT]
  done requires --evidence TEXT or --verify-cmd CMD (default max 10, hard cap 50).`;

export async function start(root, args) {
  try { return startLoop(root, { ...args, max: args.max ?? undefined }); }
  catch (error) { throw new UsageError(error.message); }
}

export async function tick(root) {
  const result = tickLoop(root);
  return { ...result, runId: result.state?.runId };
}

export async function done(root, { evidence, command } = {}) {
  const result = completeLoop(root, { evidence, verifyCmd: command });
  if (!result.ok) throw new UsageError(result.message);
  return result.state;
}

export async function stop(root) { return stopLoop(root).state ?? null; }

function parseArgs(argv) {
  const [command, ...rest] = argv;
  const args = { command, root: process.cwd(), prompt: null, max: null, promise: null, evidence: null, verifyCmd: null };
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
      case '--evidence':
        args.evidence = rest[++i];
        if (!args.evidence || args.evidence.startsWith('--')) throw new UsageError('--evidence requires a value');
        break;
      case '--verify-cmd':
        args.verifyCmd = rest[++i];
        if (!args.verifyCmd || args.verifyCmd.startsWith('--')) throw new UsageError('--verify-cmd requires a value');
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
      try {
        const state = await done(root, { evidence: args.evidence, command: args.verifyCmd });
        console.log(state ? JSON.stringify(state, null, 2) : 'no active loop');
        return state ? 0 : 1;
      } catch (err) {
        console.error(`loop: ${err.message}`);
        return 1;
      }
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
  Boolean(process.argv[1]) && path.basename(process.argv[1]) === 'loop.mjs' && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (invokedDirectly) {
  main().then(
    (code) => { process.exitCode = code;  },
    (err) => {
      if (err instanceof UsageError) {
        console.error(`loop: ${err.message}\n`);
        if (err.exitCode !== 1) console.error(usage());
        process.exitCode = err.exitCode ?? 2;
      } else {
        console.error(`loop: unexpected error: ${err && err.stack ? err.stack : err}`);
        process.exitCode = 2;
      }

    },
  );
}
