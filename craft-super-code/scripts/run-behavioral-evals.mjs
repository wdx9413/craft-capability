#!/usr/bin/env node
/**
 * run-behavioral-evals.mjs — Tier 2.5 (behavioral trigger) and Tier 3 (output quality) eval runner.
 *
 * Zero runtime dependencies. Node.js >= 18.
 *
 * The lexical router (run-evals.mjs / run-holdout.mjs) is only a proxy. This
 * runner closes the real gate by invoking an actual agent on each eval prompt
 * and checking (a) whether the intended skill was triggered, and (b) whether
 * the produced artifacts satisfy the case-file assertions.
 *
 * Tier 2.5: for each `trigger` prompt, run N trials with a real agent and
 *   compute the trigger rate for the expected skill. A trigger is detected by
 *   the agent reporting which skills it used, or by inspecting its trace.
 * Tier 3: for each `evals[]` entry, run the agent in a fixture workspace,
 *   then execute the assertion suite:
 *     - programmatic: file exists, JSON parses, command exit code 0, text match
 *     - trace: ordered events in the agent's trace (e.g. red before green)
 *     - semantic: delegated to a judge agent (optional, --judge)
 *
 * --baseline: for each trigger positive prompt, also run one blind trial with
 *   skills: [] (no skill loaded) to establish a no-skill baseline. The report
 *   adds baselineRate (0 or 1) and lift (rate - baselineRate) per trigger row.
 *
 * The runner is host-agnostic: it does NOT call Claude Code or Codex by itself.
 * Instead it loads an adapter module (--adapter PATH) exporting:
 *
 *   export async function runTrial({ prompt, cwd, skills, model, env }): Promise<{
 *     output: string;
 *     trace: Array<{ type: string; data: any }>;
 *     skillsUsed: string[];
 *   }>
 *
 * Adapters for Claude Code and Codex are provided in scripts/eval-adapters/.
 * This split keeps the eval logic testable without a live agent and avoids
 * hard-coding a vendor CLI's flags into the runner.
 *
 * Usage:
 *   node scripts/run-behavioral-evals.mjs [--root DIR] [--tier 2.5|3|all]
 *                                         [--adapter PATH] [--model ID] [--trials N]
 *                                         [--judge] [--judge-adapter PATH]
 *                                         [--filter SKILL] [--baseline] [--json] [--help]
 *
 * Exit codes: 0 = pass, 1 = eval failure, 2 = usage/IO/config error.
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const DEFAULT_TRIALS = 3;
const DEFAULT_MIN_TRIGGER_RATE = 0.6;

class UsageError extends Error {}

function usage() {
  return `run-behavioral-evals.mjs — Tier 2.5/3 behavioral eval runner

Usage:
  node scripts/run-behavioral-evals.mjs [options]

Options:
  --root DIR          Package root (default: parent of this script)
  --tier LEVEL        2.5 (trigger), 3 (output), or all (default: all)
  --adapter PATH      Agent adapter module (required unless --dry-run)
  --judge-adapter PATH  Judge adapter for semantic assertions (optional)
  --model ID          Model id passed to the adapter (pin this in CI)
  --trials N          Trials per trigger prompt (default: ${DEFAULT_TRIALS})
  --min-trigger-rate N  0-1 threshold (default: ${DEFAULT_MIN_TRIGGER_RATE})
  --filter SKILL      Only eval this skill (e.g. sc-model)
  --timeout MS        Per-trial timeout (default: 120000)
  --dry-run           Validate case files and print the plan without running agents
  --blind             Blind mode: no eval framing, no skill list, no SKILLS_USED
                      self-report; trigger判定只用真实 tool_use 事件
  --baseline          Also run one no-skill (skills: [], blind: true) trial per
                      trigger prompt; report baselineRate and lift
  --json              Emit machine-readable JSON
  --help              Show this help and exit 0

Adapter contract (ES module):
  export async function runTrial({ prompt, cwd, skills, model, env, timeout }): Promise<{
    output: string;
    trace: Array<{ type: string; data: any }>;
    skillsUsed: string[];
    error?: string;
  }>

Exit codes: 0 pass, 1 failure, 2 usage/config error.`;
}

function parseArgs(argv) {
  const args = {
    root: null, tier: 'all', adapter: null, judgeAdapter: null, model: null,
    trials: DEFAULT_TRIALS, minTriggerRate: DEFAULT_MIN_TRIGGER_RATE,
    filter: null, timeout: 120000, dryRun: false, json: false, help: false,
    blind: false, baseline: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    switch (arg) {
      case '--root': args.root = argv[++i]; if (!args.root) throw new UsageError('--root needs a value'); break;
      case '--tier': args.tier = argv[++i]; if (!['2.5', '3', 'all'].includes(args.tier)) throw new UsageError('--tier must be 2.5, 3, or all'); break;
      case '--adapter': args.adapter = argv[++i]; if (!args.adapter) throw new UsageError('--adapter needs a value'); break;
      case '--judge-adapter': args.judgeAdapter = argv[++i]; if (!args.judgeAdapter) throw new UsageError('--judge-adapter needs a value'); break;
      case '--model': args.model = argv[++i]; if (!args.model) throw new UsageError('--model needs a value'); break;
      case '--trials': {
        const n = Number(argv[++i]);
        if (!Number.isInteger(n) || n < 1) throw new UsageError('--trials must be an integer >= 1');
        args.trials = n;
        break;
      }
      case '--min-trigger-rate': {
        const n = Number(argv[++i]);
        if (!Number.isFinite(n) || n < 0 || n > 1) throw new UsageError('--min-trigger-rate must be 0-1');
        args.minTriggerRate = n;
        break;
      }
      case '--filter': args.filter = argv[++i]; if (!args.filter) throw new UsageError('--filter needs a value'); break;
      case '--timeout': {
        const n = Number(argv[++i]);
        if (!Number.isInteger(n) || n < 1000) throw new UsageError('--timeout must be >= 1000ms');
        args.timeout = n;
        break;
      }
      case '--dry-run': args.dryRun = true; break;
      case '--blind': args.blind = true; break;
      case '--baseline': args.baseline = true; break;
      case '--json': args.json = true; break;
      case '--help': case '-h': args.help = true; break;
      default: throw new UsageError(`unknown argument: ${arg}`);
    }
  }
  return args;
}

function loadCases(root) {
  const dir = path.join(root, 'evals', 'cases');
  if (!fs.existsSync(dir)) throw new UsageError(`case directory not found: ${dir}`);
  const files = fs.readdirSync(dir).filter((f) => f.endsWith('.json')).sort();
  const cases = [];
  for (const file of files) {
    const parsed = JSON.parse(fs.readFileSync(path.join(dir, file), 'utf8'));
    if (!parsed.skill_name) throw new UsageError(`${file}: missing skill_name`);
    cases.push({ ...parsed, file });
  }
  return cases;
}

async function loadAdapter(adapterPath) {
  if (!adapterPath) return null;
  const resolved = path.resolve(adapterPath);
  if (!fs.existsSync(resolved)) throw new UsageError(`adapter not found: ${resolved}`);
  const mod = await import(pathToFileURL(resolved).href);
  if (typeof mod.runTrial !== 'function') throw new UsageError(`adapter must export runTrial(): ${resolved}`);
  return mod;
}

/** Parse a programmatic assertion string into a checkable command. */
function parseAssertion(assertion) {
  const s = assertion.trim();
  // "file exists" / "file contains X" / "file not contains X"
  let m = s.match(/^(.+?)\s+exists$/i);
  if (m) return { kind: 'file_exists', target: m[1].trim() };
  m = s.match(/^(.+?)\s+contains\s+"?(.+?)"?$/i);
  if (m) return { kind: 'file_contains', target: m[1].trim(), text: m[2].trim() };
  m = s.match(/^(.+?)\s+does not contain\s+"?(.+?)"?$/i);
  if (m) return { kind: 'file_not_contains', target: m[1].trim(), text: m[2].trim() };
  m = s.match(/^JSON\s+(.+?)\s+parses$/i);
  if (m) return { kind: 'json_parses', target: m[1].trim() };
  m = s.match(/^command\s+"?(.+?)"?\s+exits?\s+0$/i);
  if (m) return { kind: 'command_exit0', command: m[1].trim() };
  m = s.match(/^trace\s+contains\s+"?(.+?)"?$/i);
  if (m) return { kind: 'trace_contains', text: m[1].trim() };
  m = s.match(/^trace\s+order:\s*(.+)$/i);
  if (m) return { kind: 'trace_order', sequence: m[1].split(',').map((x) => x.trim()) };
  return { kind: 'manual', text: s };
}

function runProgrammaticAssertion(check, workspace) {
  const target = path.resolve(workspace, check.target || '');
  switch (check.kind) {
    case 'file_exists':
      return { ok: fs.existsSync(target), detail: check.target };
    case 'file_contains': {
      if (!fs.existsSync(target)) return { ok: false, detail: `missing file: ${check.target}` };
      const content = fs.readFileSync(target, 'utf8');
      return { ok: content.includes(check.text), detail: check.text };
    }
    case 'file_not_contains': {
      if (!fs.existsSync(target)) return { ok: true, detail: `missing file (vacuously ok): ${check.target}` };
      const content = fs.readFileSync(target, 'utf8');
      return { ok: !content.includes(check.text), detail: check.text };
    }
    case 'json_parses': {
      if (!fs.existsSync(target)) return { ok: false, detail: `missing file: ${check.target}` };
      try { JSON.parse(fs.readFileSync(target, 'utf8')); return { ok: true, detail: check.target }; }
      catch (e) { return { ok: false, detail: `invalid JSON: ${e.message}` }; }
    }
    case 'command_exit0': {
      // Note: commands are executed with cwd = workspace. Adapters must ensure
      // the workspace is a sandbox; this runner never runs arbitrary commands
      // in the package root.
      try {
        execFileSync('sh', ['-c', check.command], { cwd: workspace, stdio: 'pipe', timeout: 60000 });
        return { ok: true, detail: check.command };
      } catch (e) {
        return { ok: false, detail: `${check.command}: ${e.message}` };
      }
    }
    case 'trace_contains':
    case 'trace_order':
    case 'manual':
    default:
      return { ok: null, detail: check.text || check.command || JSON.stringify(check) };
  }
}

function checkTraceAssertion(check, trace) {
  if (!trace || !Array.isArray(trace)) return { ok: false, detail: 'no trace' };
  const events = trace.map((e) => `${e.type}:${JSON.stringify(e.data || {})}`).join('\n');
  switch (check.kind) {
    case 'trace_contains':
      return { ok: events.includes(check.text), detail: check.text };
    case 'trace_order': {
      let cursor = 0;
      for (const token of check.sequence) {
        const idx = events.indexOf(token, cursor);
        if (idx === -1) return { ok: false, detail: `missing/out-of-order: ${token}` };
        cursor = idx + token.length;
      }
      return { ok: true, detail: check.sequence.join(' -> ') };
    }
    default:
      return { ok: null, detail: check.text };
  }
}

function normalizeSkillName(name) {
  const value = String(name || '').trim();
  const colon = value.lastIndexOf(':');
  return colon === -1 ? value : value.slice(colon + 1);
}

function isTriggered(trial, skillName) {
  return Array.isArray(trial.skillsUsed)
    && trial.skillsUsed.some((skill) => skill === skillName || normalizeSkillName(skill) === skillName);
}

async function runTriggerEval(caseData, adapter, options) {
  const positives = (caseData.trigger?.positive || []).filter((p) => p.top_k === 1 || p.signature);
  const results = [];
  for (const positive of positives) {
    const trials = [];
    for (let i = 0; i < options.trials; i += 1) {
      try {
        const trial = await adapter.runTrial({
          prompt: positive.prompt,
          cwd: options.root,
          skills: [caseData.skill_name],
          model: options.model,
          env: process.env,
          timeout: options.timeout,
          blind: options.blind,
        });
        // Hosts may report namespaced skill ids such as
        // "craft-super-code:super-code"; compare the final segment.
        trials.push({ ok: isTriggered(trial, caseData.skill_name), error: trial.error || null, skillsUsed: trial.skillsUsed || [] });
      } catch (e) {
        trials.push({ ok: false, error: e.message, skillsUsed: [] });
      }
    }
    const hits = trials.filter((t) => t.ok).length;
    const rate = hits / trials.length;

    // Baseline: one no-skill blind trial per positive prompt.
    let baselineRate = null;
    if (options.baseline) {
      try {
        const trial = await adapter.runTrial({
          prompt: positive.prompt,
          cwd: options.root,
          skills: [],
          model: options.model,
          env: process.env,
          timeout: options.timeout,
          blind: true,
        });
        baselineRate = isTriggered(trial, caseData.skill_name) ? 1 : 0;
      } catch (e) {
        baselineRate = 0;
      }
    }

    results.push({
      prompt: positive.prompt,
      trials,
      hits,
      total: trials.length,
      rate,
      baselineRate,
      lift: baselineRate !== null ? +(rate - baselineRate).toFixed(4) : null,
      pass: rate >= options.minTriggerRate,
    });
  }
  return results;
}

async function runOutputEval(caseData, adapter, options) {
  const results = [];
  for (const evalEntry of caseData.evals || []) {
    if (evalEntry.kind !== 'execution') continue;
    const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'sc-behavioral-'));
    let trial;
    try {
      trial = await adapter.runTrial({
        prompt: evalEntry.prompt,
        cwd: workspace,
        skills: [caseData.skill_name],
        model: options.model,
        env: process.env,
        timeout: options.timeout,
        blind: options.blind,
      });
    } catch (e) {
      trial = { output: '', trace: [], skillsUsed: [], error: e.message };
    }

    const assertions = [];
    for (const raw of evalEntry.assertions || []) {
      const check = parseAssertion(raw);
      let result;
      if (check.kind === 'trace_contains' || check.kind === 'trace_order') {
        result = checkTraceAssertion(check, trial.trace);
      } else if (check.kind === 'manual') {
        result = { ok: null, detail: check.text };
      } else {
        result = runProgrammaticAssertion(check, workspace);
      }
      assertions.push({ raw, ...result });
    }

    results.push({
      id: evalEntry.id,
      prompt: evalEntry.prompt,
      error: trial.error || null,
      assertions,
      pass: assertions.every((a) => a.ok === true),
      hasManual: assertions.some((a) => a.ok === null),
      incomplete: assertions.some((a) => a.ok === null),
    });
    fs.rmSync(workspace, { recursive: true, force: true });
  }
  return results;
}

function printReport(report) {
  console.log(`run-behavioral-evals: tier=${report.tier} model=${report.model || '(default)'} trials=${report.trials} baseline=${report.baseline || false}`);
  for (const caseResult of report.cases) {
    console.log(`\n${caseResult.pass ? 'PASS' : 'FAIL'} ${caseResult.skill}`);
    if (caseResult.trigger) {
      for (const t of caseResult.trigger) {
        const extra = t.baselineRate !== null
          ? ` baselineRate=${(t.baselineRate * 100).toFixed(0)}% lift=${t.lift}`
          : '';
        console.log(`  trigger ${t.pass ? 'PASS' : 'FAIL'} ${(t.rate * 100).toFixed(0)}% (${t.hits}/${t.total})${extra} — ${t.prompt}`);
      }
    }
    if (caseResult.output) {
      for (const o of caseResult.output) {
        console.log(`  output ${o.pass ? 'PASS' : 'FAIL'} eval#${o.id}${o.hasManual ? ' (manual assertions pending)' : ''}`);
        for (const a of o.assertions) {
          const mark = a.ok === null ? 'MANUAL' : a.ok ? 'PASS' : 'FAIL';
          console.log(`    ${mark} ${a.raw} — ${a.detail}`);
        }
      }
    }
  }
  console.log(`\nSummary: ${report.passed}/${report.total} case(s) pass — ${report.ok ? 'PASS' : 'FAIL'}`);
}

async function main() {
  let options;
  try { options = parseArgs(process.argv.slice(2)); }
  catch (e) {
    if (e instanceof UsageError) { console.error(`run-behavioral-evals: ${e.message}\n`); console.error(usage()); process.exit(2); }
    throw e;
  }
  if (options.help) { console.log(usage()); return; }

  const here = path.dirname(fileURLToPath(import.meta.url));
  const root = options.root ? path.resolve(options.root) : path.resolve(here, '..');
  options.root = root;
  const cases = loadCases(root).filter((c) => !options.filter || c.skill_name === options.filter);

  let adapter = null;
  if (!options.dryRun) {
    if (!options.adapter) throw new UsageError('--adapter is required unless --dry-run');
    adapter = await loadAdapter(options.adapter);
  }

  if (options.dryRun) {
    const plan = {
      dryRun: true,
      tier: options.tier,
      trials: options.trials,
      blind: options.blind,
      baseline: options.baseline,
      minTriggerRate: options.minTriggerRate,
      cases: cases.map((c) => ({
        skill: c.skill_name,
        triggerPrompts: (c.trigger?.positive || []).filter((p) => p.top_k === 1 || p.signature).length,
        outputEvals: (c.evals || []).filter((e) => e.kind === 'execution').length,
      })),
    };
    if (options.json) console.log(JSON.stringify(plan, null, 2));
    else {
      console.log('Dry run — behavioral eval plan:');
      for (const c of plan.cases) console.log(`  ${c.skill}: ${c.triggerPrompts} trigger prompt(s), ${c.outputEvals} output eval(s)`);
      console.log(`  total trials: ${plan.cases.reduce((s, c) => s + c.triggerPrompts * options.trials, 0)}`);
    }
    return;
  }

  const caseResults = [];
  for (const caseData of cases) {
    const result = { skill: caseData.skill_name, trigger: null, output: null, pass: true };
    if (options.tier === '2.5' || options.tier === 'all') {
      result.trigger = await runTriggerEval(caseData, adapter, options);
      if (result.trigger.some((t) => !t.pass)) result.pass = false;
    }
    if (options.tier === '3' || options.tier === 'all') {
      result.output = await runOutputEval(caseData, adapter, options);
      if (result.output.some((o) => !o.pass)) result.pass = false;
    }
    caseResults.push(result);
  }

  const passed = caseResults.filter((r) => r.pass).length;
  const report = {
    ok: passed === caseResults.length,
    tier: options.tier,
    model: options.model,
    trials: options.trials,
    baseline: options.baseline,
    total: caseResults.length,
    passed,
    cases: caseResults,
  };
  if (options.json) console.log(JSON.stringify(report, null, 2));
  else printReport(report);
  process.exitCode = report.ok ? 0 : 1;
}

main().catch((e) => {
  console.error(`run-behavioral-evals: ${e && e.stack ? e.stack : e}`);
  process.exit(2);
});
