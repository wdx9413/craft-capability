/**
 * Claude Code adapter for run-behavioral-evals.mjs.
 *
 * Calls the `claude` CLI in print mode (`-p`) with the eval prompt and reads
 * `stream-json` events. A `Skill` tool_use is the strongest observable trigger
 * signal; the adapter also accepts an explicit `SKILLS_USED:` line and falls
 * back to skill names in the final text.
 *
 * To use:
 *   node scripts/run-behavioral-evals.mjs \
 *     --adapter scripts/eval-adapters/claude.mjs \
 *     --trials 3
 *
 * Environment:
 *   SC_EVAL_CLAUDE_BIN          real executable (Windows .cmd shims cannot be
 *                               started by execFile; point to claude.exe)
 *   SC_EVAL_CLAUDE_PLUGIN_DIR   load the pack with `--plugin-dir` so its skills
 *                               are actually available to the model
 *
 * The adapter expects the `claude` CLI to be authenticated.
 */
import { execFile } from 'node:child_process';

const CLAUDE_BIN = process.env.SC_EVAL_CLAUDE_BIN || 'claude';
const CLAUDE_PLUGIN_DIR = process.env.SC_EVAL_CLAUDE_PLUGIN_DIR || null;

function execAsync(cmd, args, options) {
  return new Promise((resolve, reject) => {
    execFile(cmd, args, { ...options, maxBuffer: 10 * 1024 * 1024 }, (err, stdout, stderr) => {
      if (err && err.code !== 0) reject({ error: err, stdout, stderr });
      else resolve({ stdout, stderr });
    });
  });
}

function normalizeSkillName(name) {
  const value = String(name || '').trim();
  const colon = value.lastIndexOf(':');
  return colon === -1 ? value : value.slice(colon + 1);
}

function parseStream(stdout, fallbackSkills, blind = false) {
  const events = [];
  let text = '';
  const skills = new Set();
  for (const line of stdout.split(/\r?\n/)) {
    if (!line.trim().startsWith('{')) continue;
    let event;
    try {
      event = JSON.parse(line);
    } catch {
      continue;
    }
    events.push(event);
    if (event.type === 'assistant' && event.message && Array.isArray(event.message.content)) {
      for (const block of event.message.content) {
        if (!block || typeof block !== 'object') continue;
        if (block.type === 'text' && typeof block.text === 'string') text += block.text;
        if (block.type === 'tool_use' && (block.name === 'Skill' || block.name === 'skill')) {
          const input = block.input && typeof block.input === 'object' ? block.input : {};
          const skill = input.skill || input.name || input.skill_id;
          if (typeof skill === 'string') skills.add(normalizeSkillName(skill));
        }
      }
    }
    if (event.type === 'result' && typeof event.result === 'string') text += event.result;
  }

  if (!blind) {
    if (skills.size === 0) {
      const explicit = stdout.match(/SKILLS_USED:\s*(.+)/i) || text.match(/SKILLS_USED:\s*(.+)/i);
      if (explicit) {
        for (const skill of explicit[1].split(',').map((s) => s.trim()).filter(Boolean)) skills.add(normalizeSkillName(skill));
      }
    }
    if (skills.size === 0) {
      for (const skill of fallbackSkills) {
        if (text.includes(skill) || stdout.includes(skill)) skills.add(normalizeSkillName(skill));
      }
    }
  }
  return { events, text, skillsUsed: [...skills] };
}

export async function runTrial({ prompt, cwd, skills, model, env, timeout, blind = false }) {
  // blind 模式：不告诉 agent 这是评测、不要求自报、不给候选 skill 列表。
  // 触发判定只依赖真实 Skill tool_use 事件，消除"为配合评测而加载 skill"的泄漏。
  const systemPrompt = blind
    ? 'Handle the user request with the tools available in this session.'
    : [
        'You are running a behavioral eval for the Super Code pack.',
        'When you handle the user prompt, use the most appropriate skill from the pack.',
        'If a skill applies, invoke it through the Skill tool.',
        'At the end of your response, output a final line in this exact format:',
        'SKILLS_USED: <comma-separated skill names>',
        '',
        'Available skills: ' + skills.join(', '),
      ].join('\n');

  const args = ['-p', prompt, '--system-prompt', systemPrompt, '--output-format', 'stream-json', '--verbose'];
  if (CLAUDE_PLUGIN_DIR) args.push('--plugin-dir', CLAUDE_PLUGIN_DIR);
  if (model) args.push('--model', model);

  let stdout = '';
  let stderr = '';
  let error = null;
  try {
    const result = await execAsync(CLAUDE_BIN, args, { cwd, env, timeout });
    stdout = result.stdout || '';
    stderr = result.stderr || '';
  } catch (e) {
    error = (e.error && e.error.message) || e.message || 'claude CLI failed';
    stdout = e.stdout || '';
    stderr = e.stderr || '';
  }

  const parsed = parseStream(stdout, skills, blind);
  return {
    output: parsed.text || stdout,
    trace: [
      { type: 'cli', data: { command: 'claude', model, pluginDir: CLAUDE_PLUGIN_DIR } },
      ...parsed.events.map((event) => ({ type: event.type || 'event', data: event })),
    ],
    skillsUsed: parsed.skillsUsed,
    error: error || (stderr ? stderr.slice(0, 500) : null),
  };
}