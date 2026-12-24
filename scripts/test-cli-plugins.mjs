import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { buildAllCliPlugins } from "./build-cli-plugins.mjs";
import { evaluateSkillTriggers, recommendPluginsForRepo, runAblationComparison } from "./eval-skill-triggers.mjs";

test("shipped Super Code hook generates a usable handoff outside the source tree", t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "craft-package-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const fixtureEnv = { ...process.env, XDG_STATE_HOME: root };
  for (const name of ['SC_TASK_ID', 'SC_SESSION_ID', 'CODEX_THREAD_ID']) delete fixtureEnv[name];
  const plugins = path.join(root, "plugins");
  buildAllCliPlugins(plugins);
  const release = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
  assert.equal(fs.readdirSync(plugins).length, 6);
  for (const name of fs.readdirSync(plugins)) {
    const manifest = host => JSON.parse(fs.readFileSync(path.join(plugins, name, "." + host + "-plugin/plugin.json"), "utf8"));
    const codex = manifest("codex");
    const claude = manifest("claude");
    assert.equal(codex.version, release.version);
    assert.equal(claude.version, codex.version);
    assert.equal(manifest("antigravity").version, codex.version);
    assert.equal(claude.cli, undefined);
    assert.ok(Array.isArray(codex.cli));
    const doctors = codex.cli.filter(command => command.name === 'craft-doctor');
    assert.equal(doctors.length, Number(name === 'craft-super-code'));
    const doctor = path.join(plugins, name, 'bin/craft-doctor.mjs');
    const result = JSON.parse(execFileSync(process.execPath, [doctor, 'codex'], {
      cwd: root, encoding: 'utf8', env: { HOME: root },
    }));
    assert.equal(result.reports[0].name, name);
    for (const command of codex.cli) assert.ok(fs.existsSync(path.join(plugins, name, command.path)));
  }
  const dir = path.join(plugins, "craft-super-code");
  const output = execFileSync(process.execPath, [path.join(dir, "bin/pre-compact.mjs")], {
    cwd: root, input: JSON.stringify({ cwd: root }), encoding: "utf8",
  });
  const preCompactJson = JSON.parse(output);
  assert.equal(preCompactJson.continue, true);
  assert.equal(preCompactJson.hookSpecificOutput, undefined);
  assert.equal(preCompactJson.systemMessage, undefined);
  assert.equal(fs.existsSync(path.join(root, '.super-code/handoff-index.json')), false);
  const prepared = JSON.parse(execFileSync(process.execPath, [path.join(dir, 'bin/craft-handoff.mjs'), 'rollover', '--workspace', root, '--host', 'codex', '--json', '--data', JSON.stringify({ goal: 'demo', verified: ['build passed'] })], { cwd: root, env: fixtureEnv, encoding: 'utf8' }));
  assert.match(prepared.handoffPath, /[/\\]handoff[/\\][a-f0-9]{24}[/\\][a-f0-9-]{36}\.md$/);
  assert.equal(fs.existsSync(path.join(root, '.tmp')), false);
  assert.ok(fs.existsSync(path.join(dir, 'skills/craft-super-code/references/lifecycle.md')));
  assert.match(fs.readFileSync(path.resolve(root, prepared.handoffPath), 'utf8'), /build passed/);
  for (const manifest of ['hooks/hooks.json', 'hooks/codex-hooks.json']) {
    const hooks = JSON.parse(fs.readFileSync(path.join(dir, manifest), 'utf8')).hooks;
    assert.ok(hooks.UserPromptSubmit);
    assert.ok(hooks.PostCompact);
    assert.ok(hooks.PostToolUse);
    assert.equal(hooks.PreModelRequest, undefined);
  }
  execFileSync(process.execPath, [path.join(dir, 'bin/craft-handoff.mjs'), 'generate', '--root', root]);
  const skill = fs.readFileSync(path.join(dir, "skills/craft-super-code/SKILL.md"), "utf8");
  assert.match(skill, /需求说明、技术方案、实施计划和验收结果/u);
  const lifecycle = path.join(dir, 'skills/craft-super-code/references/lifecycle.md');
  assert.match(fs.readFileSync(lifecycle, 'utf8'), /progress\.parallel/u);
  assert.match(fs.readFileSync(lifecycle, 'utf8'), /--requirements-file/u);
  const help = execFileSync(process.execPath, [path.join(dir, 'bin/craft-delivery.mjs'), '--help'],
    { cwd: root, env: fixtureEnv, encoding: 'utf8' });
  assert.match(help, /probe-node\|certify/u);
  assert.match(skill, /user-specified branch/);
  assert.match(skill, /Git worktree/);
  assert.match(skill, /feat\/csc-/);
  assert.match(skill, /ask the user before pushing to remote/);
  assert.match(skill, /default to auto/);
  assert.match(skill, /craft-clarify/);
  assert.match(skill, /WAIT_ACCEPTANCE/);
  const linked = path.join(root, "linked-plugin");
  fs.symlinkSync(dir, linked, "junction");
  for (const command of ['craft-review', 'craft-verify', 'craft-security', 'craft-ddl-check', 'craft-worktree', 'craft-loop', 'craft-coverage', 'craft-handoff', 'craft-delivery']) {
    const help = execFileSync(process.execPath, [path.join(linked, "bin", command + ".mjs"), "--help"], { encoding: "utf8" });
    assert.match(help, /Usage:|ddl-check/);
  }
  assert.ok(fs.existsSync(path.join(dir, "skills/craft-super-code/references/standards.md")));
  assert.ok(fs.existsSync(path.join(dir, "skills/craft-super-code/references/clarify.md")));
  assert.ok(fs.existsSync(path.join(dir, "skills/craft-clarify/SKILL.md")));
  assert.ok(fs.existsSync(path.join(dir, "skills/craft-clarify/references/clarify.md")));
  const clarifySkill = fs.readFileSync(path.join(dir, "skills/craft-clarify/SKILL.md"), "utf8");
  assert.match(clarifySkill, /all mutually independent frontier questions in one round/);
  assert.match(clarifySkill, /Clear \(no material decision gap\)/);
  assert.ok(fs.existsSync(path.join(dir, "skills/craft-code-review/SKILL.md")));
  assert.ok(fs.existsSync(path.join(dir, "skills/craft-security/SKILL.md")));
  assert.ok(fs.existsSync(path.join(dir, "skills/craft-rollover/SKILL.md")));
  assert.ok(fs.existsSync(path.join(dir, 'skills/craft-product-qa/SKILL.md')));
  // Verify bundled write-guard hard-blocks SQL injection on Antigravity PreToolUse
  const sqliGuardOut = execFileSync(process.execPath, [path.join(dir, "bin/write-guard.mjs"), "--host", "antigravity"], {
    cwd: root,
    input: JSON.stringify({
      hookEventName: "PreToolUse",
      workspacePaths: [root],
      toolCall: { name: "write_file", args: { Path: path.join(root, "src/dao.py"), Content: 'cur.execute(f"SELECT * FROM users WHERE id={uid}")' } },
    }),
    encoding: "utf8",
  });
  assert.equal(JSON.parse(sqliGuardOut).decision, "deny");
  assert.match(JSON.parse(sqliGuardOut).reason, /SECURITY AUTO-FIX/);
  assert.ok(fs.existsSync(path.join(dir, 'skills/craft-product-qa/SKILL.md')));
  // Verify bundled write-guard hard-blocks non-compliant .sql DDL on Antigravity PreToolUse
  const ddlGuardOut = execFileSync(process.execPath, [path.join(dir, "bin/write-guard.mjs"), "--host", "antigravity"], {
    cwd: root,
    input: JSON.stringify({
      hookEventName: "PreToolUse",
      workspacePaths: [root],
      toolCall: { name: "write_file", args: { Path: path.join(root, "db/init.sql"), Content: "CREATE INDEX idx_a ON g_order_01 (a);\n" } },
    }),
    encoding: "utf8",
  });
  assert.equal(JSON.parse(ddlGuardOut).decision, "deny");
  assert.match(JSON.parse(ddlGuardOut).reason, /DDL AUTO-FIX/);
  // Verify all built plugin SKILL.md trigger descriptions pass benchmark, ablation check & recommender
  const triggerEval = evaluateSkillTriggers(plugins);
  assert.equal(triggerEval.failed, 0, `trigger eval failed: ${JSON.stringify(triggerEval.rows.filter((r) => !r.passed))}`);
  assert.equal(triggerEval.passRate, 100);
  const ablation = runAblationComparison(plugins);
  assert.equal(ablation.profiles.length, 3);
  assert.equal(ablation.profiles.find((p) => p.profile === "domain_only")?.passRate, 100);
  assert.ok((ablation.profiles.find((p) => p.profile === "full")?.passRate ?? 0) >= 94);
  assert.deepEqual(ablation.bloatWarnings, [], `skill bloat warnings: ${JSON.stringify(ablation.bloatWarnings)}`);
  const rec = recommendPluginsForRepo(root);
  assert.ok(rec.recommendations.some((r) => r.plugin === "craft-context"));
  const slimDir = path.join(plugins, "craft-slim");
  assert.ok(fs.existsSync(path.join(slimDir, "bin/craft-slim.mjs")));
  assert.ok(fs.existsSync(path.join(slimDir, "bin/craft-slim-hook.mjs")));
  // Verify bundled craft-slim-hook.mjs does not inline craft-datasec CLI entry or node:sqlite
  const slimHookSource = fs.readFileSync(path.join(slimDir, "bin/craft-slim-hook.mjs"), "utf8");
  assert.doesNotMatch(slimHookSource, /craft-datasec: expected/);
  assert.doesNotMatch(slimHookSource, /node:sqlite/);
  // Static guard: no built plugin bundle may contain an unguarded extra invokedDirectly entry
  for (const pluginName of fs.readdirSync(plugins)) {
    const binDir = path.join(plugins, pluginName, "bin");
    if (!fs.existsSync(binDir)) continue;
    for (const file of fs.readdirSync(binDir)) {
      if (!file.endsWith(".mjs")) continue;
      const lines = fs.readFileSync(path.join(binDir, file), "utf8").split("\n");
      const guardLines = [];
      for (let i = 0; i < lines.length; i += 1) {
        if (/\binvokedDirectly\d*\s*=/.test(lines[i])) guardLines.push(lines.slice(i, i + 5).join(" "));
      }
      if (guardLines.length > 1) {
        for (const guard of guardLines.slice(0, -1)) {
          assert.match(guard, /basename\(/, `unguarded extra invokedDirectly in ${pluginName}/bin/${file}: ${guard}`);
        }
      }
    }
  }
  // Use realpath so process.argv[1] matches import.meta.url just like real user installs (macOS /var -> /private/var)
  const realSlimHook = fs.realpathSync(path.join(slimDir, "bin/craft-slim-hook.mjs"));
  const slimHookAg = spawnSync(process.execPath, [realSlimHook, "--host", "antigravity"], {
    cwd: root, input: JSON.stringify({ toolCall: { args: { CommandLine: "git diff HEAD" } } }), encoding: "utf8",
  });
  assert.equal(slimHookAg.status, 0, `antigravity slim-hook failed: ${slimHookAg.stderr}`);
  assert.equal(slimHookAg.stderr, "");
  assert.equal(JSON.parse(slimHookAg.stdout).decision, undefined);
  assert.match(JSON.parse(slimHookAg.stdout).overwrite.CommandLine, /craft-slim\.mjs" --hint diff -- git diff HEAD/);
  const slimHookCodex = spawnSync(process.execPath, [realSlimHook], {
    cwd: root, input: JSON.stringify({ tool_name: "exec_command", tool_input: { cmd: "git status --short --branch" } }), encoding: "utf8",
  });
  assert.equal(slimHookCodex.status, 0, `codex slim-hook failed: ${slimHookCodex.stderr}`);
  assert.equal(slimHookCodex.stderr, "");
  assert.match(JSON.parse(slimHookCodex.stdout).hookSpecificOutput.updatedInput.cmd, /craft-slim\.mjs" --hint status -- git status --short --branch/);
  const slimHookClaude = spawnSync(process.execPath, [realSlimHook], {
    cwd: root, input: JSON.stringify({ tool_name: "Bash", tool_input: { command: "git status" } }), encoding: "utf8",
  });
  assert.equal(slimHookClaude.status, 0, `claude slim-hook failed: ${slimHookClaude.stderr}`);
  assert.equal(slimHookClaude.stderr, "");
  assert.match(JSON.parse(slimHookClaude.stdout).hookSpecificOutput.updatedInput.command, /craft-slim\.mjs" --hint status -- git status/);
  // Verify lazy node:sqlite in datasec & context hooks (zero ExperimentalWarning: SQLite on normal invocations)
  const datasecHookRes = spawnSync(process.execPath, [fs.realpathSync(path.join(plugins, "craft-datasec/bin/hook.mjs")), "codex", "PreToolUse"], {
    cwd: root, input: JSON.stringify({ cwd: root, tool_name: "exec_command", tool_input: { cmd: "git status" } }), encoding: "utf8",
  });
  assert.equal(datasecHookRes.status, 0);
  assert.doesNotMatch(datasecHookRes.stderr, /ExperimentalWarning: SQLite/);
  const ctxHookRes = spawnSync(process.execPath, [fs.realpathSync(path.join(plugins, "craft-context/bin/craft-ctx-hook.mjs"))], {
    cwd: root, env: { ...fixtureEnv, CRAFT_CTX_GLOBAL_DIR: path.join(root, "empty-ctx") }, input: JSON.stringify({ cwd: root, session_id: "s1", prompt: "hello" }), encoding: "utf8",
  });
  assert.equal(ctxHookRes.status, 0);
  assert.doesNotMatch(ctxHookRes.stderr, /ExperimentalWarning: SQLite/);
  // Verify thin fast-path launchers for stop-gate.mjs and context-monitor.mjs are lightweight (<5KB)
  assert.ok(fs.statSync(path.join(dir, "bin/stop-gate.mjs")).size < 5000);
  assert.ok(fs.statSync(path.join(dir, "bin/context-monitor.mjs")).size < 5000);
  const agHooks = JSON.parse(fs.readFileSync(path.join(dir, "hooks.json"), "utf8"));
  assert.ok(Array.isArray(agHooks["craft-super-code-bash-guard"]?.SessionStart));
  assert.ok(Array.isArray(agHooks["craft-super-code-bash-guard"]?.PreInvocation));
  assert.ok(Array.isArray(agHooks["craft-super-code-bash-guard"]?.Stop));
  assert.equal(agHooks["craft-super-code-bash-guard"]?.PreToolUse?.length, 2);
  const sessionOut = execFileSync(process.execPath, [path.join(dir, "bin/session-start.mjs"), "antigravity"], {
    cwd: root, input: JSON.stringify({ hookEventName: "SessionStart", workspacePaths: [root] }), encoding: "utf8",
  });
  assert.doesNotMatch(sessionOut, /Handoff active/);
  const selected = execFileSync(process.execPath, [path.join(dir, 'bin/session-start.mjs')], {
    cwd: root, env: { ...fixtureEnv, SC_HANDOFF_FILE: prepared.handoffPath }, input: JSON.stringify({ cwd: root }), encoding: 'utf8',
  });
  assert.ok(selected.includes(prepared.handoffPath));
  assert.ok(!selected.includes('/handoff.md'));
  const hook = (name, payload, args = []) => JSON.parse(execFileSync(process.execPath, [path.join(dir, 'bin', name + '.mjs'), ...args], {
    cwd: root, env: fixtureEnv, input: JSON.stringify({ cwd: root, ...payload }), encoding: 'utf8',
  }));
  for (const host of ['codex', 'claude']) {
    const session_id = host + '-fixture';
    for (let i = 0; i < 3; i++) assert.deepEqual(hook('context-monitor', { session_id, hook_event_name: 'PostCompact' }), {});
    const advice = hook('stop-gate', { session_id, context_usage_pct: 85 }, ['--host', host]);
    assert.equal(advice.continue, true);
    assert.ok(advice.systemMessage.includes(host === 'codex' ? '$craft-rollover' : '/craft-super-code:craft-rollover'));
    assert.deepEqual(hook('stop-gate', { session_id }, ['--host', host]), { continue: true });
  }
  for (const host of ['codex', 'claude', 'antigravity']) {
    const id = host + '-handoff';
    const prompt = '目标：继续' + host + '。禁止更改签名。';
    const event = host === 'antigravity' ?
      { conversationId: id, hookEventName: 'PreInvocation', invocationNum: 0, lastUserInput: prompt } :
      { session_id: id, hook_event_name: 'UserPromptSubmit', prompt };
    assert.deepEqual(hook('context-monitor', event), {});
    const saved = hook('craft-handoff', {}, ['brief', '--host', host, '--from-session', id, '--json']);
    assert.match(saved.content, /禁止更改签名/);
    assert.ok(saved.content.includes('继续' + host));
    assert.equal(fs.statSync(saved.briefPath).mode & 0o777, 0o600);
    const manual = hook('craft-handoff', {}, ['rollover', '--host', host, '--from-session', id, '--json']);
    assert.equal(manual.mode, 'manual_resume');
    assert.ok(manual.prompt.includes(manual.handoffPath));
    const take = hook('craft-handoff', {}, ['rollover','--host',host,'--accept',manual.ticket,'--from-session',id+'-new','--json']);
    assert.equal(take.mode,'accepted');
    assert.equal(hook('craft-handoff', {}, ['rollover','--status',manual.ticket,'--json']).mode,'accepted');
    assert.equal(fs.readFileSync(path.resolve(root, manual.handoffPath), 'utf8'), saved.content);
  }
  const cmOut = execFileSync(process.execPath, [path.join(dir, "bin/context-monitor.mjs")], {
    cwd: root, input: JSON.stringify({ cwd: root, conversationId: "pkg-1", context_usage_pct: 50 }), encoding: "utf8",
  });
  assert.deepEqual(JSON.parse(cmOut), {});
  const stopOut = execFileSync(process.execPath, [path.join(dir, "bin/stop-gate.mjs"), "--host", "antigravity"], {
    cwd: root, input: JSON.stringify({ hookEventName: "Stop", cwd: root }), encoding: "utf8",
  });
  assert.deepEqual(JSON.parse(stopOut), {});
  const classify = path.join(linked, "bin/craft-classify.mjs");
  const plan = (...args) => spawnSync(process.execPath, [classify, "--gate", "plan", "--json", ...args], { cwd: root, encoding: "utf8" });
  const defaultAuto = plan();
  assert.equal(defaultAuto.status, 0);
  assert.equal(JSON.parse(defaultAuto.stdout).mode, "auto");
  assert.equal(JSON.parse(defaultAuto.stdout).action, "IMPLEMENT");
  const manualRoot = fs.mkdtempSync(path.join(os.tmpdir(), "craft-manual-"));
  t.after(() => fs.rmSync(manualRoot, { recursive: true, force: true }));
  const manualPlan = (...args) => spawnSync(process.execPath, [classify, "--gate", "plan", "--json", ...args], { cwd: manualRoot, encoding: "utf8" });
  const manual = manualPlan("--mode", "manual");
  assert.equal(manual.status, 1);
  assert.equal(JSON.parse(manual.stdout).action, "WAIT_PLAN");
  const implicitBypass = manualPlan();
  assert.equal(implicitBypass.status, 1);
  assert.equal(JSON.parse(implicitBypass.stdout).action, "WAIT_PLAN");
  const pending = manualPlan('--mode', 'auto');
  assert.equal(pending.status, 1);
  assert.equal(JSON.parse(pending.stdout).action, 'WAIT_PLAN');
  const approvedAuto = manualPlan('--mode', 'auto', '--approve-plan');
  assert.equal(approvedAuto.status, 0);
  assert.equal(JSON.parse(approvedAuto.stdout).action, "IMPLEMENT");

  // Bundled craft-review.mjs must not statically import node:sqlite (zero ExperimentalWarning noise)
  const reviewBundle = fs.readFileSync(path.join(dir, "bin/craft-review.mjs"), "utf8");
  assert.equal(/from\s+["']node:sqlite["']/u.test(reviewBundle), false, "craft-review.mjs must not statically import node:sqlite");
});
