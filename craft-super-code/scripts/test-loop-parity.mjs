#!/usr/bin/env node
/**
 * test-loop-parity.mjs — replay references/loop-parity-cases.json against loop.mjs.
 *
 * The case table is carrier-neutral: its steps and checks use words like
 * "run", "round", "budget", "the run stops" — never `maxIterations`,
 * `max_attempts`, `exhausted` or `tick`. This file is the loop carrier's
 * adapter: it maps that neutral vocabulary onto scripts/loop.mjs and
 * evaluates the neutral checks. Every case in the table is replayed here.
 *
 * The graph carrier (craft-common-base/src/workflow-graph.ts) has its own
 * adapter in its own repo. Nothing here asserts anything about the graph
 * carrier, and nothing here is allowed to require the graph carrier to
 * satisfy the loop-only rows.
 *
 * Zero dependencies: node builtins only.
 *
 * Usage:
 *   node scripts/test-loop-parity.mjs
 *   node --test scripts/test-loop-parity.mjs
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, '..');
const LOOP_SCRIPT = path.join(repoRoot, 'scripts', 'loop.mjs');
const TABLE_PATH = path.join(repoRoot, 'references', 'loop-parity-cases.json');

const table = JSON.parse(fs.readFileSync(TABLE_PATH, 'utf8'));
const carrier = table.carriers.loop;

const EXIT_CLASS_BY_CODE = new Map((carrier.exit_classes ?? []).map((entry) => [entry.code, entry.class]));
const REASON_BY_STATUS = carrier.status_to_reason ?? {};

/* ------------------------------------------------------------------ *
 * Loop carrier adapter
 * ------------------------------------------------------------------ */

function exitClassOf(code) {
  return EXIT_CLASS_BY_CODE.get(code) ?? 'unknown';
}

import { statePath as loopRuntimeStatePath } from './loop.mjs';
function statePath(root) {
  return loopRuntimeStatePath(root);
}

function readState(root) {
  const file = statePath(root);
  if (!fs.existsSync(file)) return null;
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

/** Run the carrier's public entry point; the process exit code is part of the contract. */
function cli(args) {
  const res = spawnSync(process.execPath, [LOOP_SCRIPT, ...args], { encoding: 'utf8' });
  return {
    code: typeof res.status === 'number' ? res.status : 2,
    stdout: res.stdout ?? '',
    stderr: res.stderr ?? '',
  };
}

function parseNextAction(stdout) {
  try {
    const parsed = JSON.parse(stdout);
    if (parsed.action === 'continue') return 'advance';
    return parsed.action ?? null;
  } catch {
    return null;
  }
}

/**
 * Resolve a neutral budget token into a concrete value for this carrier.
 * Reserved tokens are relative to the carrier; any other value is passed
 * through verbatim (which is how deliberately illegal budgets are expressed).
 */
function resolveBudget(token) {
  if (token === undefined || token === null) return null;
  if (token === 'omitted') return null;
  if (token === 'at_ceiling') return carrier.budget.ceiling;
  if (token === 'above_ceiling') return carrier.budget.ceiling + 1;
  return token;
}

/**
 * Execute one run of a case and record the neutral observations.
 * `root` is a fresh directory: the carrier keeps its state under it.
 */
function executeRun(run, root) {
  const given = run.given ?? {};
  const resolved = resolveBudget(given.round_budget);
  const history = [];
  let state = null;
  let rounds = 0;
  let roundsAtStop = null;
  let reasonAtStop = null;
  let terminalReason = null;
  let active = false;
  let lastExitClass = null;
  let nextAction = null;
  let statusExitClass = null;
  let beginExitClass = null;
  let beginRefused = false;

  for (const step of run.steps ?? []) {
    const name = step.step;
    const before = {
      counter: state ? Number(state.iteration ?? 0) : rounds,
      status: state ? state.status : null,
    };
    let res;
    switch (name) {
      case 'begin': {
        const args = ['start', '--root', root];
        if (given.task_text !== null && given.task_text !== undefined) args.push('--prompt', String(given.task_text));
        if (resolved !== null) args.push('--max', String(resolved));
        if (given.completion_condition !== null && given.completion_condition !== undefined) {
          args.push('--promise', String(given.completion_condition));
        }
        res = cli(args);
        beginExitClass = exitClassOf(res.code);
        beginRefused = beginExitClass === 'usage_error';
        break;
      }
      case 'advance':
        res = cli(['tick', '--root', root]);
        break;
      case 'complete_the_work':
        res = cli(['done', '--root', root, '--evidence', 'parity done']);
        break;
      case 'cancel':
        res = cli(['stop', '--root', root]);
        break;
      case 'ask_status':
        res = cli(['status', '--root', root]);
        statusExitClass = exitClassOf(res.code);
        break;
      case 'ask_next_action':
        res = cli(['next', '--root', root]);
        nextAction = parseNextAction(res.stdout);
        break;
      default:
        throw new Error(`unknown step in case table: ${name}`);
    }

    const exitClass = exitClassOf(res.code);
    lastExitClass = exitClass;
    state = readState(root);
    const counter = state ? Number(state.iteration ?? 0) : before.counter;
    const status = state ? state.status : null;
    const reason = status ? (REASON_BY_STATUS[status] ?? null) : null;
    if (counter > rounds) rounds = counter;
    if (reason !== null && roundsAtStop === null) {
      roundsAtStop = rounds;
      reasonAtStop = reason;
    }
    terminalReason = reason;
    active = status === 'running';
    history.push({
      step: name,
      exitClass,
      counterBefore: before.counter,
      counterAfter: counter,
      wasActive: before.status === 'running',
      status,
      reason,
    });
  }

  return {
    given,
    budget: resolved ?? (state ? state.maxIterations : null),
    state,
    rounds,
    roundsAtStop,
    reasonAtStop,
    terminalReason,
    active,
    lastExitClass,
    nextAction,
    statusExitClass,
    beginExitClass,
    beginRefused,
    history,
  };
}

/** Canonical, comparable view of a run's observations. */
function summarize(ctx) {
  return JSON.stringify({
    rounds: ctx.rounds,
    terminalReason: ctx.terminalReason,
    budget: ctx.state ? ctx.state.maxIterations : null,
    taskText: ctx.state ? ctx.state.prompt : null,
    completionCondition: ctx.state ? ctx.state.completionPromise : null,
    nextAction: ctx.nextAction,
    steps: ctx.history.map((entry) => `${entry.step}:${entry.exitClass}`),
    counters: ctx.history.map((entry) => entry.counterAfter),
  });
}

/* ------------------------------------------------------------------ *
 * Neutral checks, expressed against the observations above
 * ------------------------------------------------------------------ */

const pass = (detail) => ({ ok: true, detail });
const fail = (detail) => ({ ok: false, detail });

const RUN_CHECKS = {
  run_refused_or_bounded(ctx) {
    if (ctx.beginRefused) return pass('the begin request was refused');
    if (!ctx.state) return fail('the begin request was neither refused nor accepted');
    const budget = ctx.state.maxIterations;
    if (!Number.isInteger(budget) || budget < 1) return fail(`the run has no finite budget (${budget})`);
    return pass(`the run has a finite budget of ${budget}`);
  },
  start_refused(ctx) {
    if (ctx.beginExitClass === 'usage_error') return pass('the begin request was refused as a usage error');
    return fail(`the begin request returned class "${ctx.beginExitClass}" instead of being refused`);
  },
  no_run_created(ctx) {
    if (ctx.state === null) return pass('no run was left behind');
    return fail(`a run was left behind: ${JSON.stringify(ctx.state)}`);
  },
  budget_equals(ctx, value) {
    if (!ctx.state) return fail('no run exists');
    if (ctx.state.maxIterations === value) return pass(`the budget is ${value}`);
    return fail(`the budget is ${ctx.state.maxIterations}, expected ${value}`);
  },
  rounds_exactly(ctx, value) {
    if (ctx.rounds === value) return pass(`${value} rounds executed`);
    return fail(`${ctx.rounds} rounds executed, expected ${value}`);
  },
  rounds_at_most(ctx, value) {
    if (ctx.rounds <= value) return pass(`${ctx.rounds} rounds executed, at most ${value}`);
    return fail(`${ctx.rounds} rounds executed, more than ${value}`);
  },
  run_stopped(ctx) {
    if (!ctx.state) return fail('no run exists');
    if (!ctx.active) return pass('the run has stopped');
    return fail('the run is still able to advance');
  },
  run_active(ctx) {
    if (!ctx.state) return fail('no run exists');
    if (ctx.active) return pass('the run is still able to advance');
    return fail('the run has stopped');
  },
  no_progress_after_stop(ctx) {
    if (ctx.roundsAtStop === null) return fail('the run never stopped');
    if (ctx.rounds === ctx.roundsAtStop) return pass(`no further rounds after the stop (${ctx.roundsAtStop})`);
    return fail(`rounds grew from ${ctx.roundsAtStop} to ${ctx.rounds} after the run stopped`);
  },
  terminal_classification_stable(ctx) {
    if (ctx.reasonAtStop === null) return fail('the run never stopped');
    if (ctx.terminalReason === ctx.reasonAtStop) return pass(`the terminal classification stayed "${ctx.terminalReason}"`);
    return fail(`the terminal classification changed from "${ctx.reasonAtStop}" to "${ctx.terminalReason}"`);
  },
  counter_monotonic(ctx) {
    for (const entry of ctx.history) {
      if (entry.counterAfter < entry.counterBefore) {
        return fail(`the round count went backwards at step "${entry.step}" (${entry.counterBefore} -> ${entry.counterAfter})`);
      }
      if (entry.wasActive && entry.counterAfter !== entry.counterBefore + 1) {
        return fail(`an active round did not add exactly one at step "${entry.step}" (${entry.counterBefore} -> ${entry.counterAfter})`);
      }
      if (!entry.wasActive && entry.counterAfter !== entry.counterBefore) {
        return fail(`the round count changed while the run was not active at step "${entry.step}" (${entry.counterBefore} -> ${entry.counterAfter})`);
      }
    }
    return pass('the round count only ever grew, by exactly one per active round');
  },
  deterministic_replay(ctx, value, run, root) {
    const replayRoot = fs.mkdtempSync(path.join(root, 'replay-'));
    const replay = executeRun(run, replayRoot);
    if (summarize(replay) === summarize(ctx)) return pass('the replay produced identical observations');
    return fail(`the replay differed:\n  first:  ${summarize(ctx)}\n  replay: ${summarize(replay)}`);
  },
  finished_before_budget(ctx) {
    if (!ctx.state) return fail('no run exists');
    if (!ctx.active && ctx.budget !== null && ctx.rounds < ctx.budget) {
      return pass(`the run stopped with ${ctx.rounds} of ${ctx.budget} rounds used`);
    }
    return fail(`the run did not finish before the budget (rounds=${ctx.rounds}, budget=${ctx.budget}, active=${ctx.active})`);
  },
  termination_reason_is(ctx, value) {
    if (ctx.terminalReason === value) return pass(`the termination reason is "${value}"`);
    return fail(`the termination reason is "${ctx.terminalReason}", expected "${value}"`);
  },
  status_reports_absence(ctx) {
    if (ctx.statusExitClass === 'no_action') return pass('the status query reported that there is no run');
    return fail(`the status query returned class "${ctx.statusExitClass}" instead of reporting absence`);
  },
  next_action_is(ctx, value) {
    if (ctx.nextAction === value) return pass(`the next action is "${value}"`);
    return fail(`the next action is "${ctx.nextAction}", expected "${value}"`);
  },
  exit_class_is(ctx, value) {
    if (ctx.lastExitClass === value) return pass(`the request returned class "${value}"`);
    return fail(`the request returned class "${ctx.lastExitClass}", expected "${value}"`);
  },
  task_text_verbatim(ctx) {
    if (!ctx.state) return fail('no run exists');
    if (ctx.state.prompt === ctx.given.task_text) return pass('the task text was retained verbatim');
    return fail(`the retained task text is ${JSON.stringify(ctx.state.prompt)}, expected ${JSON.stringify(ctx.given.task_text)}`);
  },
  completion_condition_verbatim(ctx) {
    if (!ctx.state) return fail('no run exists');
    if (ctx.state.completionPromise === ctx.given.completion_condition) return pass('the completion condition was retained verbatim');
    return fail(`the retained completion condition is ${JSON.stringify(ctx.state.completionPromise)}, expected ${JSON.stringify(ctx.given.completion_condition)}`);
  },
  completion_condition_absent(ctx) {
    if (!ctx.state) return fail('no run exists');
    const value = ctx.state.completionPromise;
    if (value === null || value === undefined) return pass('no completion condition was stored');
    return fail(`a completion condition was stored: ${JSON.stringify(value)}`);
  },
  advance_is_inert_without_run(ctx) {
    if (ctx.state !== null) return fail(`a run was created: ${JSON.stringify(ctx.state)}`);
    if (ctx.lastExitClass !== 'ok') return fail(`the request returned class "${ctx.lastExitClass}" instead of succeeding quietly`);
    return pass('the request created nothing and did not fail');
  },
  default_budget_is(ctx, value) {
    if (!ctx.state) return fail('no run exists');
    if (ctx.state.maxIterations === value) return pass(`the default budget is ${value}`);
    return fail(`the default budget is ${ctx.state.maxIterations}, expected ${value}`);
  },
};

const CASE_CHECKS = {
  termination_reasons_distinct(contexts) {
    const reasons = contexts.map((ctx) => ctx.terminalReason);
    if (reasons.some((reason) => reason === null)) return fail(`some runs had no termination reason: ${JSON.stringify(reasons)}`);
    const unique = new Set(reasons);
    if (unique.size === reasons.length) return pass(`the termination reasons are distinct: ${reasons.join(', ')}`);
    return fail(`the termination reasons are not distinct: ${JSON.stringify(reasons)}`);
  },
};

const KNOWN_STEPS = new Set(['begin', 'advance', 'complete_the_work', 'cancel', 'ask_status', 'ask_next_action']);

/* ------------------------------------------------------------------ *
 * Tests
 * ------------------------------------------------------------------ */

test('the neutral case table is well formed', () => {
  assert.equal(table.schema, 'craft.loop-parity-cases/1');
  assert.ok(Array.isArray(table.cases) && table.cases.length > 0, 'the table has no cases');
  const ids = new Set();
  for (const entry of table.cases) {
    assert.ok(entry.id && !ids.has(entry.id), `duplicate or missing case id: ${entry.id}`);
    ids.add(entry.id);
    assert.ok(['shared', 'loop-only'].includes(entry.layer), `${entry.id}: unknown layer ${entry.layer}`);
    assert.ok(entry.runs && entry.runs.length > 0, `${entry.id}: no runs`);
    for (const run of entry.runs ?? []) {
      for (const step of run.steps ?? []) {
        assert.ok(KNOWN_STEPS.has(step.step), `${entry.id}: unknown step "${step.step}"`);
      }
      for (const expectation of run.expect ?? []) {
        assert.ok(RUN_CHECKS[expectation.check], `${entry.id}: unknown check "${expectation.check}"`);
      }
    }
    for (const expectation of entry.expect ?? []) {
      assert.ok(CASE_CHECKS[expectation.check], `${entry.id}: unknown case check "${expectation.check}"`);
    }
  }
});

test('loop.mjs satisfies the neutral case table', async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sc-parity-'));
  try {
    for (const entry of table.cases) {
      await t.test(`${entry.id} — ${entry.title}`, () => {
        const contexts = [];
        for (const run of entry.runs ?? []) {
          const root = fs.mkdtempSync(path.join(tmp, 'run-'));
          const ctx = executeRun(run, root);
          const failures = [];
          for (const expectation of run.expect ?? []) {
            const check = RUN_CHECKS[expectation.check];
            const result = expectation.check === 'deterministic_replay'
              ? check(ctx, expectation.value, run, root)
              : check(ctx, expectation.value);
            if (!result.ok) failures.push(`${expectation.check}: ${result.detail}`);
          }
          assert.deepEqual(failures, [], `${entry.id}/${run.name} did not meet its expectations`);
          contexts.push(ctx);
        }
        const caseFailures = [];
        for (const expectation of entry.expect ?? []) {
          const check = CASE_CHECKS[expectation.check];
          const result = check(contexts);
          if (!result.ok) caseFailures.push(`${expectation.check}: ${result.detail}`);
        }
        assert.deepEqual(caseFailures, [], `${entry.id} did not meet its expectations`);
      });
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
