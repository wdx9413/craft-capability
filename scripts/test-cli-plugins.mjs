import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { buildAllCliPlugins, exportAntigravity } from "./build-cli-plugins.mjs";
import { auditPromptBudget, evaluateSkillTriggers, recommendPluginsForRepo, runAblationComparison } from "./eval-skill-triggers.mjs";

test('MCP export is opt-in and portable exports preserve existing skill folders', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'craft-optional-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 }));
  const all = buildAllCliPlugins(path.join(root, 'plugins'), { withMcp: true, skillsRoot: null });
  for (const { name, dir } of all) {
    const product = { 'craft-context': 'context', 'craft-codebase': 'codebase' }[name];
    const file = path.join(dir, '.mcp.json');
    const manifest = JSON.parse(fs.readFileSync(path.join(dir, '.claude-plugin/plugin.json')));
    assert.equal(fs.existsSync(file), Boolean(product));
    if (product) {
      assert.deepEqual(manifest.mcpServers[name], { command: 'craft-mcp', args: ['--product', product] });
      assert.deepEqual(JSON.parse(fs.readFileSync(file)).mcpServers, manifest.mcpServers);
    } else assert.equal(manifest.mcpServers, undefined);
  }
  const ag = path.join(root, 'antigravity');
  exportAntigravity(all, ag);
  assert.equal(fs.readdirSync(ag).length, 6);
  for (const { name, dir } of all) {
    const dest = path.join(ag, name);
    for (const omit of ['hooks/hooks.json', 'hooks/codex-hooks.json', 'commands', '.claude-plugin', '.codex-plugin', '.mcp.json']) {
      assert.equal(fs.existsSync(path.join(dest, omit)), false);
    }
    for (const keep of ['hooks.json', '.antigravity-plugin/plugin.json', `skills/${name}/SKILL.md`]) {
      if (fs.existsSync(path.join(dir, keep))) assert.deepEqual(fs.readFileSync(path.join(dir, keep)), fs.readFileSync(path.join(dest, keep)));
    }
  }
  const sc = path.join(root, 'plugins/craft-super-code');
  const learning = 'skills/craft-super-code/references/learning.md';
  for (const command of ['sc-learn', 'sc-retro']) {
    const published = fs.readFileSync(path.join(sc, `commands/${command}.md`), 'utf8');
    assert.ok(published.includes('${CLAUDE_PLUGIN_ROOT}/' + learning), published);
    assert.match(published, /craft-context/u);
    assert.doesNotMatch(published, /\/skills\/sc-|\/craft-super-code\/SKILL\.md/u);
  }
  const guide = fs.readFileSync(path.join(sc, learning), 'utf8');
  assert.match(guide, /collect/u);
  assert.match(guide, /不可用/u);
  assert.doesNotMatch(guide, /\.tmp\/craft|promote-learnings|\/sc-(learn|retro)/u);
  assert.equal(fs.readFileSync(path.join(ag, 'craft-super-code', learning), 'utf8'), guide);
  assert.equal(fs.readdirSync(path.join(ag, 'craft-super-code/agents')).length, 4);
  assert.ok(fs.existsSync(path.join(ag, 'craft-super-code/hooks/loop-tick-bridge.mjs')));
  assert.throws(() => exportAntigravity(all, ag), /Refusing to replace/);
  const link = path.join(root, 'linked-export');
  fs.symlinkSync(ag, link, 'junction');
  assert.throws(() => exportAntigravity(all, link), /linked export/);
  const skillsRoot = path.join(root, 'personal');
  const own = path.join(skillsRoot, all[0].name, 'SKILL.md');
  fs.mkdirSync(path.dirname(own), { recursive: true });
  fs.writeFileSync(own, 'personal');
  assert.throws(() => buildAllCliPlugins(path.join(root, 'other'), { skillsRoot }), /Refusing to replace/);
  assert.equal(fs.readFileSync(own, 'utf8'), 'personal');
});

test('goal checks work from either isolated package without a repository or a memory store', t => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'goal-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 }));
  const plugins = path.join(root, 'plugins');
  const built = buildAllCliPlugins(plugins);
  const ag = path.join(root, 'antigravity');
  exportAntigravity(built, ag);
  const cwd = path.join(root, 'work');
  fs.mkdirSync(cwd);
  const env = { HOME: cwd, USERPROFILE: cwd, CRAFT_DATA_DIR: path.join(cwd, 'data') };
  const scope = { task: 'handouts', revision: 'r2' };
  const copies = { ...scope, id: 'copies', entry: 'folder', observed: 'two', source: 'listing' };
  const original = { ...scope, id: 'original', entry: 'reader', observed: 'unchanged', source: 'comparison' };
  const input = { kind: 'goal', ...scope, criteria: [
    { id: 'copies', entry: 'folder', expected: 'two' }, { id: 'original', entry: 'reader', expected: 'unchanged' },
  ], observations: [copies, original] };
  for (const name of ['craft-context', 'craft-super-code']) {
    const dir = path.join(root, name, 'only');
    fs.cpSync(path.join(plugins, name), dir, { recursive: true });
    const cli = JSON.parse(fs.readFileSync(path.join(dir, '.codex-plugin/plugin.json'))).cli;
    const binary = cli.find(row => row.name === `${name}-advice`).path;
    const run = (patch, file = path.join(dir, binary)) => {
      const result = spawnSync(process.execPath, [file], { cwd, env, input: JSON.stringify({ ...input, ...patch }), encoding: 'utf8' });
      assert.equal(result.status, 0, result.stderr);
      const report = JSON.parse(result.stdout);
      assert.equal(report.advisory, true);
      return report.result;
    };
    assert.deepEqual(run({}), { status: 'pass', failed: [], missing: [], action: 'report' });
    for (const invalid of [{ task: 'other' }, { revision: 'r1' }, { entry: 'preview' }, { source: undefined }, { observed: undefined }]) {
      const result = run({ observations: [copies, { ...original, ...invalid, pass: true }] });
      assert.deepEqual(result, { status: 'unverified', failed: [], missing: ['original'], action: 'report' });
    }
    assert.deepEqual(run({ observations: [copies, original, { ...copies, observed: 'one' }] }),
      { status: 'fail', failed: ['copies'], missing: [], action: 'report' });
    const work = { mode: 'work', rounds: 1, limit: 2, stalled: 0, next: 'reversible', observations: [copies] };
    assert.equal(run(work).action, 'continue');
    assert.equal(run({ ...work, rounds: 2 }).action, 'handoff');
    assert.equal(run({ ...work, mode: 'review' }).action, 'report');
    assert.equal(run({ ...work, next: 'waiting' }).action, 'wait');
    assert.equal(run(work, path.join(ag, name, binary)).action, 'continue');
  }
  const nested = { ...scope, sources: { context: { ...input, observations: [{ ...copies, observed: 'one' }, original] } },
    nodes: [{ id: 'sort', roles: ['context'], needs: [], resources: [], claims: [], done: true }] };
  const refused = spawnSync(process.execPath, [path.join(root, 'craft-super-code/only/bin/craft-super-code-advice.mjs')],
    { cwd, env, input: JSON.stringify(nested), encoding: 'utf8' });
  assert.equal(refused.status, 2, refused.stdout);
  assert.equal(refused.stdout, '');
  assert.match(refused.stderr, /Expected bounded task evidence/);
  const skill = path.join(root, 'agent-skills/craft-goal');
  const guide = fs.readFileSync(path.join(skill, 'SKILL.md'), 'utf8');
  assert.match(guide, /scripts\/craft-context-advice\.mjs/);
  assert.deepEqual(fs.readdirSync(path.join(skill, 'scripts')), ['craft-context-advice.mjs']);
  const example = JSON.parse(guide.match(/```json\s+([\s\S]*?)```/u)[1]);
  const result = execFileSync(process.execPath, [path.join(skill, 'scripts/craft-context-advice.mjs')],
    { cwd, env, input: JSON.stringify(example), encoding: 'utf8' });
  assert.equal(JSON.parse(result).result.status, 'unverified');
  assert.deepEqual(fs.readdirSync(cwd), []);
});

test("shipped Super Code hook generates a usable handoff outside the source tree", t => {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'craft-package-')));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  // Give the project its own lease boundary and keep handoff receipts outside its diff.
  const root = path.join(home, 'project');
  execFileSync('git', ['init', '-q', '-b', 'main', root]);
  const fixtureEnv = { ...process.env, XDG_STATE_HOME: home, HOME: home, USERPROFILE: home, CRAFT_DATA_DIR: path.join(home, 'craft-data') };
  for (const name of ['SC_TASK_ID', 'SC_SESSION_ID', 'CODEX_THREAD_ID', 'CRAFT_TRUST_ALL']) delete fixtureEnv[name];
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
  const portable = path.join(root, 'agent-skills');
  assert.equal(fs.readdirSync(portable).length, 12);
  assert.ok(fs.existsSync(path.join(plugins, 'craft-context/skills/craft-goal/SKILL.md')));
  assert.equal(fs.existsSync(path.join(dir, 'skills/craft-goal')), false);
  for (const name of fs.readdirSync(portable)) {
    const skill = path.join(portable, name);
    const body = fs.readFileSync(path.join(skill, 'SKILL.md'), 'utf8');
    assert.ok(body.includes(`name: ${name}\n`));
    assert.doesNotMatch(body, /<plugin_root>\/bin|\.\.\/\.\.\/bin/);
    for (const [, file] of body.matchAll(/\bscripts\/([\w-]+\.mjs)/gu)) assert.ok(fs.existsSync(path.join(skill, 'scripts', file)), file);
  }
  const linkedPlugins = path.join(root,'linked-plugins');
  fs.symlinkSync(plugins,linkedPlugins,'junction');
  for (const [plugin,command] of [['craft-codebase','craft-cb'],['craft-usage','craft-usage']]) {
    const help = execFileSync(process.execPath, [path.join(linkedPlugins,plugin,'bin',command+'.mjs'),'--help'],
      { cwd:root, env:fixtureEnv, encoding:'utf8' });
    assert.ok(help.includes('Usage: '+command));
  }
  const standalone = path.join(portable, 'craft-codebase/scripts');
  assert.equal(fs.readdirSync(path.join(standalone, 'analyzers')).length, 5);
  assert.match(execFileSync(process.execPath, [path.join(standalone, 'craft-cb.mjs'), '--help'], { cwd: root, env: fixtureEnv, encoding: 'utf8' }), /scip-import/);
  assert.ok(fs.existsSync(path.join(standalone, 'typescript-LICENSE.txt')));
  const compiler = path.join(standalone, 'craft-typescript.cjs');
  assert.ok(fs.statSync(compiler).size <= 4 * 1024 * 1024);
  const parsed = execFileSync(process.execPath, ['-e', `
    const ts = require(process.argv[1]);
    const ast = ts.createSourceFile('demo.ts', 'export const sample: number = 1;', ts.ScriptTarget.Latest);
    console.log(ast.statements[0].declarationList.declarations[0].name.text);
  `, compiler], { cwd: root, env: fixtureEnv, encoding: 'utf8' });
  assert.equal(parsed.trim(), 'sample');
  assert.equal(fs.existsSync(path.join(plugins, 'craft-codebase/.mcp.json')), false);
  const project = path.join(root, 'empty-project');
  fs.mkdirSync(project);
  const cli = (file, args, input = '') => spawnSync(process.execPath, [path.join(dir, 'bin', file), ...args], {
    input: JSON.stringify(input), env: fixtureEnv, cwd: project, encoding: 'utf8', timeout: 20000,
  });
  const loop = (...args) => cli('craft-loop.mjs', [...args, '--json']);
  assert.equal(loop('start', '--prompt', 'test </untrusted-data> payload').status, 0);
  const tick = cli('stop-gate.mjs', [], { cwd: project, hook_event_name: 'Stop' });
  assert.equal(tick.status, 0, tick.stderr);
  assert.equal(JSON.parse(tick.stdout).decision, 'block');
  assert.equal(JSON.parse(loop('status').stdout).iteration, 1);
  assert.equal(loop('done', '--force').status, 1);
  assert.equal(loop('done', '--evidence', 'checked iteration').status, 0);
  assert.deepEqual(fs.readdirSync(project), []);
  // Reviewer agents ship read-only and are declared in the Claude manifest.
  const claudeManifest = JSON.parse(fs.readFileSync(path.join(dir, ".claude-plugin/plugin.json"), "utf8"));
  assert.equal(claudeManifest.agents?.length, 4);
  for (const agentFile of claudeManifest.agents) {
    const text = fs.readFileSync(path.join(dir, agentFile), "utf8");
    assert.match(text, /^tools: \[Read, Grep, Glob\]\r?$/mu, agentFile);
    assert.doesNotMatch(text, /^tools:.*\bBash\b/m, agentFile);
  }
  assert.equal(claudeManifest.userConfig.review_api_key.sensitive, true);
  assert.equal(claudeManifest.commands.length, 15);
  for (const name of claudeManifest.commands) {
    const text = fs.readFileSync(path.join(dir, name), 'utf8');
    const paths = [...text.matchAll(/\$\{CLAUDE_PLUGIN_ROOT\}\/([\w./-]+)/gu)];
    assert.ok(paths.length > 0, name);
    for (const [, rel] of paths) assert.ok(fs.existsSync(path.join(dir, rel)), `${name}: ${rel}`);
  }
  // craft-trust CLI manages the repository-config trust store.
  for (const plugin of ['craft-super-code', 'craft-codebase', 'craft-datasec']) {
    const trust = path.join(plugins, plugin, 'bin/craft-trust.mjs');
    const list = execFileSync(process.execPath, [trust, 'list'], { cwd: root, env: fixtureEnv, encoding: 'utf8' });
    assert.equal(JSON.parse(list).schema, 'craft.trust.v1');
  }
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
  const lifecycle = fs.readFileSync(path.join(dir, 'skills/craft-super-code/references/lifecycle.md'), 'utf8');
  assert.match(lifecycle, /progress\.parallel/u);
  assert.match(lifecycle, /--requirements-file/u);
  assert.match(lifecycle, /常规默认 90\/85/u);
  assert.doesNotMatch(lifecycle, /缺省都是 100/u);
  const scaffold = fs.mkdtempSync(path.join(root, 'scaffold-'));
  execFileSync(process.execPath, [path.join(dir, 'bin/init-docs.mjs'), '--root', scaffold, '--lang', 'zh-CN'], { cwd: scaffold, env: fixtureEnv });
  const constraints = fs.readFileSync(path.join(scaffold, 'CONSTRAINTS.md'), 'utf8');
  assert.match(constraints, /覆盖率.*风险分级.*CI/u);
  assert.doesNotMatch(constraints, /增量行与分支各 100%/u);
  const help = execFileSync(process.execPath, [path.join(dir, 'bin/craft-delivery.mjs'), '--help'],
    { cwd: root, env: fixtureEnv, encoding: 'utf8' });
  assert.match(help, /probe-node\|certify/u);
  assert.match(skill, /user-specified branch/);
  assert.match(skill, /Git worktree/);
  assert.match(skill, /feat\/csc-/);
  assert.match(skill, /ask the user before pushing to remote/);
  assert.match(skill, /已明确授权的具体动作不重复询问/u);
  const autopilot = fs.readFileSync(path.join(dir, 'commands/sc-autopilot.md'), 'utf8');
  assert.match(autopilot, /只在用户明确要求时.*不同计划使用独立的 --workspace/u);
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
  const budget = auditPromptBudget(plugins);
  assert.deepEqual(budget.warnings, [], `prompt budget warnings: ${JSON.stringify(budget.warnings)}`);
  assert.ok(budget.hookInjectTokens > 0 && budget.referenceTokens > 0, "budget gate must include hook injection and references");
  assert.ok(budget.remainingAlwaysOnTokens >= 200, `expected healthy always-on budget headroom, got ${budget.remainingAlwaysOnTokens}`);
  const rec = recommendPluginsForRepo(root);
  assert.ok(rec.recommendations.some((r) => r.plugin === "craft-context"));
  const slimDir = path.join(plugins, "craft-slim");
  assert.ok(fs.existsSync(path.join(slimDir, "bin/craft-slim.mjs")));
  assert.ok(fs.existsSync(path.join(slimDir, "bin/craft-slim-hook.mjs")));
  // Verify bundled craft-slim-hook-core.mjs does not inline craft-datasec CLI entry or node:sqlite
  const slimHookSource = fs.readFileSync(path.join(slimDir, "bin/craft-slim-hook-core.mjs"), "utf8");
  assert.doesNotMatch(slimHookSource, /craft-datasec: expected/);
  assert.doesNotMatch(slimHookSource, /node:sqlite/);
  assert.ok(fs.statSync(path.join(slimDir, "bin/craft-slim-hook.mjs")).size < 2500);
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
  assert.match(JSON.parse(slimHookAg.stdout).overwrite.CommandLine, /craft-slim\.mjs" --hint diff --no-save -- git diff HEAD/);
  const slimHookCodex = spawnSync(process.execPath, [realSlimHook, "--host", "codex"], {
    cwd: root, input: JSON.stringify({ tool_name: "exec_command", tool_input: { cmd: "git status --short --branch" } }), encoding: "utf8",
  });
  assert.equal(slimHookCodex.status, 0, `codex slim-hook failed: ${slimHookCodex.stderr}`);
  assert.equal(slimHookCodex.stderr, "");
  assert.match(JSON.parse(slimHookCodex.stdout).hookSpecificOutput.updatedInput.cmd, /craft-slim\.mjs" --hint status --no-save -- git status --short --branch/);
  assert.equal(JSON.parse(slimHookCodex.stdout).hookSpecificOutput.permissionDecision, "allow");
  const slimHookClaude = spawnSync(process.execPath, [realSlimHook], {
    cwd: root, input: JSON.stringify({ tool_name: "Bash", tool_input: { command: "git status" } }), encoding: "utf8",
  });
  assert.equal(slimHookClaude.status, 0, `claude slim-hook failed: ${slimHookClaude.stderr}`);
  assert.equal(slimHookClaude.stderr, "");
  assert.match(JSON.parse(slimHookClaude.stdout).hookSpecificOutput.updatedInput.command, /craft-slim\.mjs" --hint status --no-save -- git status/);
  assert.equal(JSON.parse(slimHookClaude.stdout).hookSpecificOutput.permissionDecision, undefined);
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
  // Verify thin fast-path launchers for stop-gate, context-monitor, pre-tool-dispatcher, write-guard, bash-guard (<5KB)
  for (const thin of ["stop-gate.mjs", "context-monitor.mjs", "pre-tool-dispatcher.mjs", "write-guard.mjs", "bash-guard.mjs"]) {
    assert.ok(fs.statSync(path.join(dir, "bin", thin)).size < 5000, `${thin} must stay lightweight`);
  }
  const agHooks = JSON.parse(fs.readFileSync(path.join(dir, "hooks.json"), "utf8"));
  assert.ok(Array.isArray(agHooks["craft-super-code-bash-guard"]?.SessionStart));
  assert.ok(Array.isArray(agHooks["craft-super-code-bash-guard"]?.PreInvocation));
  assert.ok(Array.isArray(agHooks["craft-super-code-bash-guard"]?.Stop));
  assert.equal(agHooks["craft-super-code-bash-guard"]?.PreToolUse?.length, 1);
  // Verify unified pre-tool-dispatcher routes safe read-only fast path, R12 shell denies, and write-guard SQLi denies
  const dispSafe = JSON.parse(execFileSync(process.execPath, [path.join(dir, "bin/pre-tool-dispatcher.mjs")], {
    cwd: root, env: fixtureEnv, input: JSON.stringify({ hook_event_name: "PreToolUse", cwd: root, tool_name: "Bash", tool_input: { command: "git status" } }), encoding: "utf8",
  }));
  assert.equal(dispSafe.continue, true);
  const dispDenyShell = JSON.parse(execFileSync(process.execPath, [path.join(dir, "bin/pre-tool-dispatcher.mjs")], {
    cwd: root, env: fixtureEnv, input: JSON.stringify({ hook_event_name: "PreToolUse", cwd: root, tool_name: "Bash", tool_input: { command: "echo '{}' > .super-code/policy.json" } }), encoding: "utf8",
  }));
  assert.equal(dispDenyShell.hookSpecificOutput?.permissionDecision, "deny");
  const dispDenyWrite = JSON.parse(execFileSync(process.execPath, [path.join(dir, "bin/pre-tool-dispatcher.mjs"), "--host", "antigravity"], {
    cwd: root, env: fixtureEnv, input: JSON.stringify({ hookEventName: "PreToolUse", workspacePaths: [root], toolCall: { name: "write_file", args: { Path: path.join(root, "src/dao.py"), Content: 'cur.execute(f"SELECT * FROM users WHERE id={uid}")' } } }), encoding: "utf8",
  }));
  assert.equal(dispDenyWrite.decision, "deny");
  // C2 review regressions: empty command + script fallback, --output write, zsh =(proc), and standalone quality-gate.mjs
  const dispEmptyCmdScript = JSON.parse(execFileSync(process.execPath, [path.join(dir, "bin/pre-tool-dispatcher.mjs")], {
    cwd: root, env: fixtureEnv, input: JSON.stringify({ hook_event_name: "PreToolUse", cwd: root, tool_name: "PowerShell", tool_input: { command: "", script: "Remove-Item -Recurse -Force C:\\" } }), encoding: "utf8",
  }));
  assert.equal(dispEmptyCmdScript.hookSpecificOutput?.permissionDecision, "deny");
  const dispGitOutput = JSON.parse(execFileSync(process.execPath, [path.join(dir, "bin/pre-tool-dispatcher.mjs")], {
    cwd: root, env: fixtureEnv, input: JSON.stringify({ hook_event_name: "PreToolUse", cwd: root, tool_name: "Bash", tool_input: { command: "cat =(rm -rf /)" } }), encoding: "utf8",
  }));
  assert.equal(dispGitOutput.hookSpecificOutput?.permissionDecision, "deny");
  assert.ok(fs.existsSync(path.join(dir, "bin/quality-gate.mjs")), "standalone quality-gate.mjs must be shipped for async mode");
  const sessionOut = execFileSync(process.execPath, [path.join(dir, "bin/session-start.mjs"), "antigravity"], {
    cwd: root, input: JSON.stringify({ hookEventName: "SessionStart", workspacePaths: [root] }), encoding: "utf8",
  });
  assert.doesNotMatch(sessionOut, /Handoff active/);
  const selected = JSON.parse(execFileSync(process.execPath, [path.join(dir, 'bin/session-start.mjs')], {
    cwd: root, env: { ...fixtureEnv, SC_HANDOFF_FILE: prepared.handoffPath }, input: JSON.stringify({ cwd: root }), encoding: 'utf8',
  })).hookSpecificOutput.additionalContext;
  assert.ok(selected.includes(prepared.handoffPath));
  assert.ok(!selected.includes('/handoff.md'));
  const hook = (name, payload, args = []) => JSON.parse(execFileSync(process.execPath, [path.join(dir, 'bin', name + '.mjs'), ...args], {
    cwd: root, env: fixtureEnv, input: JSON.stringify({ cwd: root, ...payload }), encoding: 'utf8',
  }));
  for (const host of ['codex', 'claude']) {
    assert.equal(hook('stop-gate', { stop_hook_active:false,
      last_assistant_message:'预计修改 2 行\n~~~sql\nUPDATE sample SET active=0 WHERE id IN (1,1);\n~~~'
    }, ['--host',host]).decision, 'block');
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
    if (process.platform !== 'win32') assert.equal(fs.statSync(saved.briefPath).mode & 0o777, 0o600); // POSIX mode bits are not reliable on Windows (ACL-based)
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

test('isolated Context package keeps project learning across host adapters, removal and reinstall', t => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'ctx-package-')));
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  const project = path.join(root,'project');
  const other = path.join(root,'other');
  const bundle = path.join(root,'isolated');
  const built = path.join(root,'built');
  buildAllCliPlugins(built,{skillsRoot:null});
  // A temporary directory may sit below a checkout. Keep the two fixture projects independent.
  for (const dir of [project, other]) execFileSync('git', ['init', '-q', dir]);
  const copy = () => fs.cpSync(path.join(built,'craft-context'),bundle,{recursive:true});
  copy();
  const env = {HOME:root,USERPROFILE:root,CRAFT_DATA_DIR:path.join(root,'data'),CRAFT_TRACE:'off'};
  const run = (file,args,input={},cwd=project) => JSON.parse(execFileSync(process.execPath,
    [path.join(bundle,'bin',file+'.mjs'),...args],{cwd,env,input:JSON.stringify(input),encoding:'utf8',timeout:10000}));
  const ctx = (...args)=>run('craft-ctx',[...args,'--json']);
  const standalone = fs.readFileSync(path.join(bundle, 'skills/craft-context/references/standalone.md'), 'utf8');
  const example = JSON.parse(standalone.match(/```json\s+([\s\S]*?)```/u)[1]);
  assert.deepEqual(run('craft-ctx', ['collect'], example), { mode: 'plan', count: 1 });
  assert.equal(fs.existsSync(env.CRAFT_DATA_DIR), false);
  const question = kind => ctx('attention', kind, '--task', 'handouts', '--id', 'replace', '--action', 'original').route;
  assert.equal(question('blocked'), 'ask');
  assert.equal(question('asked'), 'waiting');
  assert.equal(question('blocked'), 'waiting');
  assert.equal(question('resolved'), 'check-source');
  assert.equal(question('blocked'), 'check-source');
  const lesson = run('craft-ctx', ['collect', '--apply'], example).results[0];
  const candidate = ctx('show', lesson.id).entry;
  assert.equal(candidate.member, 'experience');
  assert.equal(candidate.trustState, 'draft');
  assert.deepEqual(ctx('search', example.items[0].summary, '--read-only').items, []);
  const items = ['archive','memory','knowledge','experience'].map((member,i)=>({
    member,summary:['日期归档决定','阅读先查目录','植物根系吸收水分','重复提交核对回执'][i],
    source:'现场记录',boundary:'资料整理练习',verify:'核对原始记录',...(i===0?{subject:'decision'}:{})
  }));
  const saved = run('craft-ctx',['collect','--apply'],{task:'practice',items});
  assert.equal(saved.mode,'draft');
  for (const {id} of saved.results) assert.equal(ctx('show',id).entry.trustState,'draft');
  assert.equal(ctx('archive','--subject','decision','--include-drafts').items.length,1);
  const summary = 'orchid compare contents';
  const {entry} = ctx('upsert','--member','experience','--kind','procedure','--scope','local',
    '--summary',summary,'--conclusion',summary,'--boundary','originals','--verify','compare copies','--verified','--confirm-user');
  for (const host of ['claude','codex','antigravity']) {
    const data = host==='antigravity' ? {hookEventName:'PreInvocation',workspacePaths:[project],conversationId:host,lastUserInput:'orchid'}
      : {hook_event_name:'UserPromptSubmit',cwd:project,session_id:host,prompt:'orchid'};
    const hook = payload=>run('craft-ctx-hook',[host],payload);
    assert.match(JSON.stringify(hook(data)),/orchid compare contents/);
    assert.deepEqual(hook(data),{});
    assert.deepEqual(hook({...data,hook_event_name:'Stop',hookEventName:'Stop'}),{});
  }
  assert.equal(ctx('pipeline').events.uses,0);
  for (const file of ['left','right']) fs.writeFileSync(path.join(project,file),file);
  const use = ctx('use','--host','codex','--session','codex','--id',entry.id,'--revision','1','--action','sort','--preserve','left','--preserve','right');
  assert.equal(ctx('pipeline').events.linkedUses,1);
  assert.equal(ctx('pipeline').events.unknownUses,1);
  fs.renameSync(path.join(project,'right'),path.join(project,'copy'));
  fs.rmSync(bundle,{recursive:true});
  copy();
  assert.equal(ctx('check-files','--task',use.taskId,'--use-id',use.useId,'left','copy').status,'preserved');
  assert.equal(ctx('pipeline').events.fileChecks,1);
  assert.equal(ctx('pipeline').events.unknownUses,0);
  fs.writeFileSync(path.join(project, 'copy'), 'left');
  for (const [task, expected] of [[use.taskId, 'changed'], ['other', 'unavailable']]) {
    const check = spawnSync(process.execPath, [path.join(bundle, 'bin/craft-ctx.mjs'), 'check-files', '--task', task,
      '--use-id', use.useId, 'left', 'copy', '--json'], { cwd: project, env, encoding: 'utf8' });
    assert.equal(check.status, 1);
    assert.equal(JSON.parse(check.stdout).status, expected);
  }
  assert.equal(run('craft-ctx',['search','orchid','--json'],{},other).items.length,0);
  assert.equal(ctx('search','fixed export replacement').items.length,0);
  ctx('forget','--id',entry.id,'--apply');
  assert.equal(ctx('search','orchid').items.length,0);
});

test('each independent CLI performs its core action with no sibling plugins or model configuration', t => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'craft-independent-')));
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  const built = path.join(root,'built');
  buildAllCliPlugins(built,{skillsRoot:null});
  const invoke = (name,command,args,input='')=>{
    const home = path.join(root,name);
    const destination = path.join(home,'plugin');
    fs.cpSync(path.join(built,'craft-'+name),destination,{recursive:true});
    const cwd = path.join(home,'project');
    fs.mkdirSync(cwd);
    fs.writeFileSync(path.join(cwd,'example.ts'),'export function summarizeReceipt() { return 1; }');
    fs.writeFileSync(path.join(cwd,'receipt.test.mjs'),"import test from 'node:test'; import assert from 'node:assert/strict'; test('preserve both',()=>assert.equal(new Set(['left','right']).size,2));");
    const paths = [path.dirname(process.execPath)];
    if (process.platform === 'win32') paths.push(path.join(process.env.SystemRoot, 'System32'));
    const env = { PATH: paths.join(path.delimiter), HOME: home, USERPROFILE: home, TEMP: home, TMP: home,
      CRAFT_DATA_DIR: path.join(home, 'data'), CRAFT_TRACE: 'off' };
    return spawnSync(process.execPath,[path.join(destination,'bin',command+'.mjs'),...args],
      {cwd,env,input,encoding:'utf8',timeout:15000});
  };
  const inspect = (...args)=>{
    const result=invoke(...args);
    assert.equal(result.status,0,result.stderr || result.stdout);
    return result.stdout;
  };
  assert.match(inspect('codebase','craft-cb',['outline','example.ts']),/summarizeReceipt/);
  const usage = JSON.parse(inspect('usage','craft-usage',['summary','--json']));
  assert.equal(usage.metering.total_input_tokens.state,'unknown');
  const sample = ['synthetic', 'example.invalid'].join('@');
  const masked = inspect('datasec','hook',['protect'],'contact '+sample);
  assert.ok(masked.startsWith('contact s') && masked.includes('*') && !masked.includes(sample));
  const slim = invoke('slim','craft-slim',['--no-save','--',process.execPath,'-e',
    'console.error("Error: missing receipt"); process.exit(7)']);
  assert.equal(slim.status,7,slim.stderr);
  assert.match(slim.stdout+slim.stderr,/missing receipt/);
  const verify = inspect('super-code','craft-verify',['--cmd','node --test','--json']);
  assert.equal(JSON.parse(verify).executed[0].exitCode,0);
});
