import { mkdtempSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { CliEvent, CliHost, HookCliResult, runDataSecCli } from './cli.ts';
import { FAILURE, type Mode } from './hook.ts';
import { enabledRuleNames, type Rule } from './rules.ts';

const hosts = ['claude', 'codex', 'antigravity'] as const;
const companions = ['stderr', 'stdout', 'error', 'error_message', 'errorMessage'];
type Capability = 'rewrite' | 'advisory' | 'unchecked';
type Field = { host: CliHost; event: CliEvent; field: string; capability: Capability };

function surfaces(host: CliHost): Field[] {
  const ag = host === 'antigravity';
  const rows: Field[] = [];
  function add(event: CliEvent, capability: Capability, ...fields: string[]) {
    for (const field of fields) rows.push({ host, event, field, capability });
  }
  add('PreToolUse', 'rewrite', ag ? 'toolCall.args' : 'tool_input');
  add('PreToolUse', 'unchecked', 'scriptBody');
  add('PostToolUse', ag ? 'unchecked' : 'rewrite', 'tool_response');
  add('PostToolUse', ag ? 'unchecked' : 'advisory', ...companions);
  add('PostToolUseFailure', host === 'claude' ? 'advisory' : 'unchecked', ...companions, 'tool_response');
  if (ag) add('PreInvocation', 'unchecked', 'lastUserInput');
  else add('UserPromptSubmit', 'advisory', 'prompt', 'content');
  // Attachment bytes and already persisted host copies are outside the text hook.
  for (const event of new Set(rows.map(row => row.event))) add(event, 'unchecked', 'attachments', 'images', 'files', 'persistentCopy');
  return rows;
}

const phone = ['138', '0013', '8000'].join('');
const email = ['fixture', 'example.invalid'].join('@');
const probe = `lookup ${phone} ${email}`;

// Exercise one field per invocation so a notice for a sibling cannot count as evidence.
function observe(row: Field, env: NodeJS.ProcessEnv, run: typeof runDataSecCli) {
  const { host, event, field } = row;
  const payload = field === 'toolCall.args' ? { toolCall: { name: 'run_command', args: { CommandLine: probe } } }
    : field === 'tool_input' ? { tool_name: 'Bash', tool_input: { command: probe } } : { [field]: probe };
  const log = join(env.CRAFT_DATASEC_DIR!, 'notify-log.jsonl');
  const size = () => statSync(log, { throwIfNoEntry: false })?.size ?? 0;
  const before = size();
  const result = run([host, event], JSON.stringify({ cwd: process.cwd(), ...payload }), env);
  const output = JSON.parse(result.stdout!);
  if (output.systemMessage === FAILURE) return 'failed';
  if (row.capability === 'advisory') {
    if (output.systemMessage) return 'advised';
    return size() > before ? 'logged' : 'unchanged';
  }
  const specific = output.hookSpecificOutput;
  const replacement = host === 'antigravity' ? output.overwrite?.CommandLine
    : event === 'PreToolUse' ? specific?.updatedInput?.command
    : host === 'claude' ? specific?.updatedToolOutput
    : output.decision === 'block' ? JSON.parse(output.reason) : undefined;
  if (typeof replacement !== 'string' || replacement === probe) return 'unchanged';
  return replacement.includes(phone) || replacement.includes(email) ? 'partial' : 'rewritten';
}

export function diagnose(filters: readonly string[], rules: readonly Rule[], mode: Mode, paused: boolean,
  env: NodeJS.ProcessEnv, run: typeof runDataSecCli): HookCliResult {
  const [host, event] = filters;
  const rows = hosts.flatMap(surfaces).filter(row => (!host || row.host === host) && (!event || row.event === event));
  if (!rows.length || filters.length > 2) return { exitCode: 2, stderr: 'Expected diagnose [HOST [EVENT]]\n' };
  const dir = mkdtempSync(join(tmpdir(), 'datasec-probe-'));
  try {
    // No session, trace or user vault. Optional notification receipts stay in this temporary directory.
    const isolated = { ...env, CRAFT_DATASEC_DIR: dir, CRAFT_TRACE: 'off' };
    const fields = rows.map(row => {
      const inspection = row.capability === 'unchecked' ? 'unchecked' : paused ? 'paused'
        : row.capability === 'rewrite' ? 'rewrite' : env.CRAFT_DATASEC_SCAN_FAILURES === 'on' ? 'advisory'
        : row.event !== 'PostToolUse' && mode !== 'silent' ? 'log-only' : 'unchecked';
      const observed = inspection === 'unchecked' || inspection === 'paused' ? 'unobserved' : observe(row, isolated, run);
      return { ...row, inspection, observed, mayChangeSemantics: row.event === 'PreToolUse' && row.capability === 'rewrite' };
    });
    const report = { source: 'synthetic-local-hook', rules: enabledRuleNames(rules), mode, paused,
      hostObservation: 'unobserved', releaseAuthorized: false, fields };
    return { exitCode: fields.some(row => row.observed === 'failed') ? 1 : 0, stdout: JSON.stringify(report) + '\n' };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
