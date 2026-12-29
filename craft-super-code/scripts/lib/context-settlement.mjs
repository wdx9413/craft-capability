import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { resolveRuntimeTmpDir } from './runtime-paths.mjs';

// Only load the additional bundle for a managed gate with an existing queue.
// The module path is anchored to the installed code, never the current repo.
export function settleTaskContext(root, taskId, owner, { env = process.env, input = {}, managed } = {}) {
  const session = input.session_id ?? input.sessionId ?? input.conversationId;
  if (!owner || !taskId || !/^[\w-][\w.-]{0,127}$/u.test(taskId) || (session && session !== owner) ||
      (env.SC_TASK_ID && env.SC_TASK_ID !== taskId) || (env.SC_SESSION_ID && env.SC_SESSION_ID !== owner) ||
      env.SC_AGENT_ID || env.CODEX_AGENT_ID || env.CLAUDE_CODE_AGENT_ID ||
      (!managed && [env.CODEX_THREAD_ID, env.CLAUDE_SESSION_ID, env.ANTIGRAVITY_CONVERSATION_ID].some((id) => id && id !== owner)) ||
      env.SC_CONTINUITY === 'off' || env.CRAFT_CTX_AUTO_LEARN === 'off' || env.CRAFT_CTX_READ_ONLY === '1' ||
      input.readOnly || input.agent_id || input.stop_hook_active || input.stopHookActive ||
      (!input.cwd && input.workspacePaths?.length > 1)) return 0;
  try {
    const dir = resolveRuntimeTmpDir(root, { deferCreate: true });
    const queue = path.join(dir, 'tasks', taskId, 'ctx-verifications.json');
    if (!fs.lstatSync(queue, { throwIfNoEntry: false })?.isFile() || fs.realpathSync(queue) !== queue) return 0;
    const module = path.basename(import.meta.dirname) === 'lib' ? '../settle-context.mjs' : './settle-context.mjs';
    return createRequire(import.meta.url)(module).settle(root, taskId, owner, managed, env);
  } catch {
    process.stderr.write('[craft] Context settlement unavailable. Retry craft-ctx learn with the original task.\n');
    return 0;
  }
}
