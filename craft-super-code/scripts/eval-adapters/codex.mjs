/**
 * Codex adapter for run-behavioral-evals.mjs.
 *
 * Calls the `codex` CLI with a prompt and captures structured output.
 * Codex CLI usage varies by version; this adapter uses the common
 * `codex exec --json` shape and parses JSONL events for skill invocations.
 *
 * To use:
 *   node scripts/run-behavioral-evals.mjs \
 *     --adapter scripts/eval-adapters/codex.mjs \
 *     --model gpt-5 --trials 3
 *
 * The adapter expects `codex` on PATH and authenticated. If your CLI uses
 * different flags, edit the `args` construction below.
 *
 * On Windows the CLI is usually a `.cmd` shim. Set SC_EVAL_CODEX_BIN to the
 * real executable (for example `.../node/node.exe`) and SC_EVAL_CODEX_SCRIPT
 * to the JS entrypoint (for example `.../node_modules/@openai/codex/bin/codex.js`)
 * when the shim cannot be started directly.
 */
import { execFile } from 'node:child_process';

const CODEX_BIN = process.env.SC_EVAL_CODEX_BIN || 'codex';
const CODEX_SCRIPT = process.env.SC_EVAL_CODEX_SCRIPT || null;

function execAsync(cmd, args, options) {
  return new Promise((resolve, reject) => {
    execFile(cmd, args, { ...options, maxBuffer: 10 * 1024 * 1024 }, (err, stdout, stderr) => {
      if (err && err.code !== 0) reject({ error: err, stdout, stderr });
      else resolve({ stdout, stderr });
    });
  });
}

export async function runTrial({ prompt, cwd, skills, model, env, timeout, blind = false }) {
  const systemPrompt = blind
    ? 'Handle the user request with the tools available in this session.'
    : [
        'You are running a behavioral eval for the Super Code pack.',
        'When you handle the user prompt, use the most appropriate skill from the pack.',
        'At the end of your response, output a final line in this exact format:',
        'SKILLS_USED: <comma-separated skill names>',
        '',
        'Available skills: ' + skills.join(', '),
      ].join('\n');

  const cliArgs = ['exec', '--json', '--cd', cwd, '-'];
  if (model) cliArgs.push('--model', model);
  const args = CODEX_SCRIPT ? [CODEX_SCRIPT, ...cliArgs] : cliArgs;
  const stdin = `${systemPrompt}\n\n---\n\n${prompt}\n`;

  let stdout = '';
  let stderr = '';
  let error = null;
  try {
    const result = await new Promise((resolve, reject) => {
      const child = execFile(CODEX_BIN, args, { env, timeout, maxBuffer: 10 * 1024 * 1024 }, (err, out, errOut) => {
        if (err && err.code !== 0) reject({ error: err, stdout: out, stderr: errOut });
        else resolve({ stdout: out, stderr: errOut });
      });
      child.stdin.write(stdin);
      child.stdin.end();
    });
    stdout = result.stdout || '';
    stderr = result.stderr || '';
  } catch (e) {
    error = (e.error && e.error.message) || e.message || 'codex CLI failed';
    stdout = e.stdout || '';
    stderr = e.stderr || '';
  }

  const trace = [];
  for (const line of stdout.split(/\r?\n/)) {
    if (!line.trim()) continue;
    try {
      const event = JSON.parse(line);
      trace.push({ type: event.type || 'event', data: event });
    } catch {
      trace.push({ type: 'raw', data: line.slice(0, 500) });
    }
  }

  let skillsUsed = [];
  // Codex does not expose Skill tool calls in its event stream. Only an
  // explicit line is trustworthy; substring matching would count reasoning
  // text that merely mentions a skill name.
  const explicit = stdout.match(/^\s*SKILLS_USED:\s*(.+)$/im);
  if (explicit) {
    skillsUsed = explicit[1]
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean)
      .map((s) => {
        const i = s.lastIndexOf(':');
        return i === -1 ? s : s.slice(i + 1);
      });
  }

  return {
    output: stdout,
    trace,
    skillsUsed,
    error: error || (stderr ? stderr.slice(0, 500) : null),
  };
}
