#!/usr/bin/env node
/**
 * test-guard.mjs — fixture tests for hooks/guard.mjs and hooks/bootstrap.mjs.
 *
 * The hook is the only hard, automatic gate in the pack. A hook that silently
 * stops denying is worse than no hook, because the policy still claims the
 * gate exists. These tests feed JSON on stdin the way Claude Code does and
 * assert the emitted decision.
 *
 * Usage:
 *   node scripts/test-guard.mjs [--verbose] [--help]
 */

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '..');
const guard = path.join(root, 'hooks', 'guard.mjs');
const bootstrap = path.join(root, 'hooks', 'bootstrap.mjs');

class UsageError extends Error {}

function runHook(script, input, env = {}) {
  try {
    const stdout = execFileSync(process.execPath, [script], {
      input: JSON.stringify(input),
      encoding: 'utf8',
      stdio: ['pipe', 'pipe', 'ignore'],
      env: { ...process.env, CRAFT_DATA_DIR: path.resolve(input.cwd, '../data'), ...env },
    });
    return { code: 0, json: JSON.parse(stdout.trim() || '{}') };
  } catch (err) {
    return { code: typeof err.status === 'number' ? err.status : 2, stdout: String(err.stdout || '') };
  }
}

function write(filePath, content) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content);
}

function main() {
  const args = process.argv.slice(2);
  if (args.includes('--help') || args.includes('-h')) {
    console.log('test-guard.mjs — fixture tests for hooks/guard.mjs and hooks/bootstrap.mjs');
    return;
  }
  for (const arg of args) if (arg !== '--verbose') throw new UsageError(`unknown argument: ${arg}`);

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sc-guard-'));
  const project = path.join(tmp, 'project');
  fs.mkdirSync(project, { recursive: true });
  const results = [];
  const record = (name, ok, detail) => {
    results.push({ name, ok });
    console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${ok ? '' : ` — ${detail || ''}`}`);
  };

  const writeEvent = (file, extra = {}) => ({
    hook_event_name: 'PreToolUse',
    tool_name: 'Write',
    cwd: project,
    tool_input: { file_path: path.join(project, file), content: 'x' },
    ...extra,
  });

  try {
    // 1. Non-protected write allowed.
    const plain = runHook(guard, writeEvent('src/app.ts'));
    record('non-protected write allowed', plain.json.continue === true);

    record('no project policy needs no artifacts', runHook(guard, writeEvent('infra/main.tf')).json.continue === true);
    write(path.join(project, '.super-code/policy.json'), JSON.stringify({ protectedPaths: ['infra/**', 'migrations/**'] }));
    // Explicit project protection requires CONSTRAINTS.md.
    const denied = runHook(guard, writeEvent('infra/main.tf'));
    record(
      'protected path denied without required artifact',
      denied.json.hookSpecificOutput?.permissionDecision === 'deny',
      JSON.stringify(denied.json),
    );

    // 3. migrations/** is protected by default (it was missing before).
    const migrations = runHook(guard, writeEvent('migrations/001_init.sql'));
    record(
      'migrations path protected by default',
      migrations.json.hookSpecificOutput?.permissionDecision === 'deny',
      JSON.stringify(migrations.json),
    );

    // 4. Allowed once CONSTRAINTS.md exists.
    write(path.join(project, 'CONSTRAINTS.md'), '# Constraints\n');
    const allowed = runHook(guard, writeEvent('infra/main.tf'));
    record('protected path allowed with required artifact', allowed.json.continue === true);

    // 5. Secret tripwire denies a normal-path write.
    const secret = runHook(guard, {
      ...writeEvent('src/config.ts'),
      tool_input: {
        file_path: path.join(project, 'src/config.ts'),
        content: 'const key = "sk-abcdefghijklmnop123456";',
      },
    });
    record(
      'secret pattern denied on a normal path',
      secret.json.hookSpecificOutput?.permissionDecision === 'deny',
    );

    // 5b. MultiEdit / NotebookEdit secret cannot bypass the tripwire.
    const multiSecret = runHook(guard, {
      hook_event_name: 'PreToolUse',
      tool_name: 'MultiEdit',
      cwd: project,
      tool_input: {
        file_path: path.join(project, 'src/config.ts'),
        edits: [{ old_string: 'x', new_string: 'const key = "ghp_abcdefghijklmnopqrst";' }],
      },
    });
    record(
      'secret in MultiEdit edits[].new_string is denied',
      multiSecret.json.hookSpecificOutput?.permissionDecision === 'deny',
    );
    const notebookSecret = runHook(guard, {
      hook_event_name: 'PreToolUse',
      tool_name: 'NotebookEdit',
      cwd: project,
      tool_input: {
        notebook_path: path.join(project, 'n.ipynb'),
        new_source: 'const key = "ghp_abcdefghijklmnopqrst";',
      },
    });
    record(
      'secret in NotebookEdit new_source is denied',
      notebookSecret.json.hookSpecificOutput?.permissionDecision === 'deny',
    );

    // 6. Policy additions never weaken the built-in protection.
    write(
      path.join(project, '.super-code', 'policy.json'),
      JSON.stringify({ protectedPaths: ['custom/**'], requiredArtifacts: ['DOD.md'] }),
    );
    const customDenied = runHook(guard, writeEvent('custom/thing.txt'));
    record(
      'policy protectedPaths are honoured',
      customDenied.json.hookSpecificOutput?.permissionDecision === 'deny',
    );
    const infraNowAllowed = runHook(guard, writeEvent('infra/main.tf'));
    record(
      'policy protectedPaths union keeps built-in infra rule protected',
      infraNowAllowed.json.hookSpecificOutput?.permissionDecision === 'deny',
    );
    const policySelfEdit = runHook(guard, writeEvent('.super-code/policy.json'));
    record(
      'agent cannot rewrite policy.json without human grant',
      policySelfEdit.json.hookSpecificOutput?.permissionDecision === 'deny',
    );

    // 7. policy requiredArtifacts are honoured.
    write(path.join(project, 'DOD.md'), '# DoD\n');
    fs.rmSync(path.join(project, 'CONSTRAINTS.md'));
    const defaultRequired = runHook(guard, writeEvent('custom/thing.txt'));
    record('DOD.md cannot replace CONSTRAINTS.md', defaultRequired.json.hookSpecificOutput?.permissionDecision === 'deny' && defaultRequired.json.hookSpecificOutput.permissionDecisionReason.includes('CONSTRAINTS.md'));
    write(path.join(project, 'CONSTRAINTS.md'), '# Constraints\n');
    const customAllowed = runHook(guard, writeEvent('custom/thing.txt'));
    record('policy requiredArtifacts are honoured', customAllowed.json.continue === true);

    // 8. Non-write tools and non-PreToolUse events pass through.
    const bash = runHook(guard, { hook_event_name: 'PreToolUse', tool_name: 'Bash', cwd: project, tool_input: { command: 'ls' } });
    record('Bash is not gated', bash.json.continue === true);
    const post = runHook(guard, { hook_event_name: 'PostToolUse', tool_name: 'Write', cwd: project, tool_input: {} });
    record('PostToolUse is not gated', post.json.continue === true);

    // 9. Environment requirements are also enforced.
    const envOverride = runHook(guard, writeEvent('custom/thing.txt'), {
      SC_REQUIRED_ARTIFACTS: 'MISSING.md',
    });
    record(
      'SC_REQUIRED_ARTIFACTS adds a requirement',
      envOverride.json.hookSpecificOutput?.permissionDecision === 'deny',
    );

    // 10. 开工必读硬门（可选）：开启后缺 BRIEF 拒绝，生成合法 BRIEF 放行。
    const briefDenied = runHook(guard, writeEvent('custom/brief-gate.txt'), { SC_REQUIRE_BRIEF: 'true' });
    record(
      'brief gate denies protected write when BRIEF.md missing or invalid',
      briefDenied.json.hookSpecificOutput?.permissionDecision === 'deny' &&
        String(briefDenied.json.hookSpecificOutput?.permissionDecisionReason || '').includes('BRIEF.md'),
    );
    const fakePlugin = path.join(tmp, 'plugin');
    write(path.join(fakePlugin, 'scripts', 'brief.mjs'), 'process.exit(1)');
    const silentBrief = runHook(guard, writeEvent('custom/brief-gate.txt'), { SC_REQUIRE_BRIEF: 'true', CLAUDE_PLUGIN_ROOT: fakePlugin });
    record('brief gate denies a silent failure without inventing output', silentBrief.json.hookSpecificOutput?.permissionDecision === 'deny' && !silentBrief.json.hookSpecificOutput.permissionDecisionReason.includes('<untrusted-data'));
    // 让 BRIEF 有可提取的红线（否则 check 会因红线节空而失败）。
    write(path.join(project, 'CONSTRAINTS.md'), '# 约束\n\n<!-- sc-redlines:start -->\n- [ ] R1: 不提交 secret\n<!-- sc-redlines:end -->\n');
    const briefScript = path.join(root, 'scripts', 'brief.mjs');
    execFileSync(process.execPath, [briefScript, 'generate', '--root', project, '--data', '{"generated_at":"2026-12-15"}'], {
      encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'],
    });
    const briefAllowed = runHook(guard, writeEvent('custom/brief-gate.txt'), { SC_REQUIRE_BRIEF: 'true' });
    record(
      'brief gate allows protected write when BRIEF.md is valid',
      briefAllowed.json.continue === true,
    );

    // 11. Bootstrap emits SessionStart additionalContext.
    const boot = runHook(bootstrap, { hook_event_name: 'SessionStart', source: 'compact', cwd: project });
    record(
      'bootstrap emits SessionStart context',
      boot.json.hookSpecificOutput?.hookEventName === 'SessionStart' &&
        typeof boot.json.hookSpecificOutput?.additionalContext === 'string' &&
        boot.json.hookSpecificOutput.additionalContext.includes('/super-code'),
    );
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }

  const failed = results.filter((r) => !r.ok).length;
  console.log(`\n${results.length - failed}/${results.length} passed`);
  process.exitCode = failed === 0 ? 0 : 1;
}

try {
  main();
} catch (err) {
  if (err instanceof UsageError) {
    console.error(`test-guard: ${err.message}`);
    process.exit(2);
  }
  console.error(`test-guard: unexpected error: ${err && err.stack ? err.stack : err}`);
  process.exit(2);
}
