#!/usr/bin/env node
/**
 * Build all 6 self-contained, lightweight tri-host CLI plugins directly from
 * `craft-capability` (Option B: pure plugin-internal execution, zero OS/home
 * `~/.local/bin` side effects; optional host hooks where supported).
 *
 * Outputs into `dist/plugins/<name>/`:
 *   - craft-codebase   (bin/craft-cb.mjs)
 *   - craft-super-code (bin/craft-verify.mjs, bin/craft-review.mjs, bin/craft-classify.mjs, optional bash-guard/pre-compact hooks, on-demand references/checks.md)
 *   - craft-context    (bin/craft-ctx.mjs, optional zero-LLM UserPromptSubmit bin/craft-ctx-hook.mjs)
 *   - craft-slim       (bin/craft-slim.mjs and a PreToolUse hook)
 *   - craft-datasec    (bin/hook.mjs + restored Claude/Codex hooks/hooks.json & codex-hooks.json)
 *   - craft-usage      (bin/craft-usage.mjs covering Claude Code + Codex + Antigravity)
 */
import { buildPin } from '../craft-super-code/scripts/lib/marketplace-build.mjs';
import { buildSync } from "esbuild";
import { createRequire } from "node:module";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const CAP_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const DOCTOR_ENTRY = path.resolve(CAP_ROOT, '../craft-common/craft-common-base/doctor.mjs');
const OUT_ROOT = path.join(CAP_ROOT, "dist", "plugins");
const { version: VERSION } = JSON.parse(fs.readFileSync(path.join(CAP_ROOT, 'package.json'), 'utf8'));
const ANTIGRAVITY_ALLOWED_MANIFEST_KEYS = new Set([
  "name",
  "displayName",
  "version",
  "description",
  "author",
  "license",
  "homepage",
  "repository",
  "logo",
  "suggestedPrompts",
  "disabled",
  "skills",
]);

// The JS API selects the platform binary, including native esbuild installs without a shebang.
function bundleCli(entryFile, outFile, options = {}) {
  buildSync({ absWorkingDir: CAP_ROOT, entryPoints: [entryFile], outfile: outFile, bundle: true,
    platform: 'node', format: 'esm', target: 'node23', external: ['node:*'], ...options });
  const raw = fs.readFileSync(outFile, 'utf8');
  if (!raw.startsWith('#!')) fs.writeFileSync(outFile, '#!/usr/bin/env node\n' + raw);
  fs.chmodSync(outFile, 0o755);
}

function shipAnalyzers(bin) {
  // The semantic host uses noLib:true and loads the compiler only on demand.
  const local = createRequire(path.join(CAP_ROOT, 'craft-codebase/package.json'));
  const ts = path.dirname(local.resolve('typescript/package.json'));
  // Keep the standalone compiler within the marketplace's 4 MiB file limit.
  buildSync({ entryPoints: [local.resolve('typescript')], outfile: path.join(bin, 'craft-typescript.cjs'),
    platform: 'node', target: 'node23', minify: true, keepNames: true, legalComments: 'eof',
    banner: { js: '/* TypeScript, minified by Craft. See typescript-LICENSE.txt and typescript-ThirdPartyNoticeText.txt. */' } });
  fs.writeFileSync(path.join(bin, 'craft-typescript-version.json'), JSON.stringify({ version: local('typescript/package.json').version }) + '\n');
  for (const file of ['LICENSE.txt', 'ThirdPartyNoticeText.txt']) {
    fs.copyFileSync(path.join(ts, file), path.join(bin, 'typescript-' + file));
  }
  const analyzers = path.join(CAP_ROOT, 'craft-codebase/analyzers');
  fs.mkdirSync(path.join(bin, 'analyzers'), { recursive: true });
  for (const file of fs.readdirSync(analyzers).filter(file => /\.(?:py|java)$/u.test(file))) {
    fs.copyFileSync(path.join(analyzers, file), path.join(bin, 'analyzers', file));
  }
}

function writeTriHostManifests(pluginDir, { name, description, commands, hasHooks = false, hasCodexHooks = false, codexInterface, agentFiles = [], commandFiles = [], withMcp = false }) {
  const base = {
    name,
    version: VERSION,
    description,
    author: { name: "wdx9413" },
    license: "MIT",
    skills: "./skills/",
  };
  const claude = {
    ...base,
    ...(hasHooks ? { hooks: "./hooks/hooks.json" } : {}),
    ...(agentFiles.length ? { agents: agentFiles.map((f) => `./agents/${f}`) } : {}),
    ...(commandFiles.length ? { commands: commandFiles.map((f) => `./commands/${f}`) } : {}),
  };
  const codex = {
    ...claude,
    cli: commands.map((c) => ({ name: c.name, path: `./bin/${c.file}` })),
    ...(codexInterface ? { interface: codexInterface } : {}),
    ...(hasCodexHooks ? { hooks: "./hooks/codex-hooks.json" } : {}),
  };
  if (name === 'craft-super-code') {
    claude.userConfig = { review_api_key: { type: 'string', title: 'Review API key',
      description: 'Optional key for the explicitly configured review endpoint', sensitive: true, required: false } };
  }
  const product = { 'craft-context': 'context', 'craft-codebase': 'codebase' }[name];
  if (withMcp && product) {
    const servers = { [name]: { command: 'craft-mcp', args: ['--product', product] } };
    claude.mcpServers = servers;
    codex.mcpServers = './.mcp.json';
    fs.writeFileSync(path.join(pluginDir, '.mcp.json'), JSON.stringify({ mcpServers: servers }, null, 2) + '\n');
  }
  // Antigravity native manifest: enforce strict allowlist so unknown fields are never silently dropped.
  const antigravity = {
    ...(name === 'craft-super-code' ? { suggestedPrompts: ['使用 craft-clarify 澄清模糊需求与方案权衡', '使用 craft-rollover 准备交接，保留当前会话'] } : {}),
    name,
    version: VERSION,
    description,
    author: { name: "wdx9413" },
    license: "MIT",
    skills: "./skills/",
  };
  for (const key of Object.keys(antigravity)) {
    if (!ANTIGRAVITY_ALLOWED_MANIFEST_KEYS.has(key)) {
      throw new Error(`Invalid Antigravity plugin.json key: ${key}`);
    }
  }

  for (const [dir, payload] of [
    [".claude-plugin", claude],
    [".codex-plugin", codex],
    [".antigravity-plugin", antigravity],
  ]) {
    fs.mkdirSync(path.join(pluginDir, dir), { recursive: true });
    fs.writeFileSync(path.join(pluginDir, dir, "plugin.json"), `${JSON.stringify(payload, null, 2)}\n`, "utf8");
  }
}

function writeHooks(pluginDir, { claudeHooks, codexHooks, antigravityHooks }) {
  if (claudeHooks || codexHooks) {
    fs.mkdirSync(path.join(pluginDir, "hooks"), { recursive: true });
  }
  if (claudeHooks) {
    fs.writeFileSync(path.join(pluginDir, "hooks", "hooks.json"), `${JSON.stringify(claudeHooks, null, 2)}\n`, "utf8");
  }
  if (codexHooks) {
    fs.writeFileSync(path.join(pluginDir, "hooks", "codex-hooks.json"), `${JSON.stringify(codexHooks, null, 2)}\n`, "utf8");
  }
  if (antigravityHooks) {
    // Antigravity native plugins load hooks exclusively from `<plugin_root>/hooks.json`.
    const hooks = JSON.stringify(antigravityHooks, (key, value) => key === 'command'
      ? value.replace(/^node \.\/bin\/([\w.-]+)/u, 'node "${ANTIGRAVITY_PLUGIN_ROOT}/bin/$1"') : value, 2);
    fs.writeFileSync(path.join(pluginDir, 'hooks.json'), hooks + '\n');
  }
}

function formatYamlScalar(value) {
  const text = String(value);
  return /[:#\n\r]|^[\s!&*?|>'"%@`[\]{},-]/u.test(text) ? JSON.stringify(text) : text;
}

function writeSkill(pluginDir, skillName, description, body, references = {}) {
  const skillDir = path.join(pluginDir, "skills", skillName);
  fs.mkdirSync(skillDir, { recursive: true });
  const content = `---\nname: ${skillName}\ndescription: ${formatYamlScalar(description)}\n---\n\n${body.trim()}\n`;
  fs.writeFileSync(path.join(skillDir, "SKILL.md"), content, "utf8");
  for (const [relPath, refContent] of Object.entries(references)) {
    const full = path.join(skillDir, "references", relPath);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, `${refContent.trim()}\n`, "utf8");
  }
}

function readPluginSkill(name) {
  return fs.readFileSync(path.join(CAP_ROOT, "craft-super-code", "plugin-skills", name, "SKILL.md"), "utf8").trim();
}

function readSuperCodeRef(name) {
  return fs.readFileSync(path.join(CAP_ROOT, "craft-super-code", "references", name), "utf8");
}

function contextMonitor(variable, matcher) {
  const command = `node "\${${variable}}/bin/context-monitor.mjs"`;
  return [{ ...(matcher ? { matcher } : {}), hooks: [{ type: 'command', command, timeout: 5 }] }];
}

const PLUGINS = [
  {
    name: "craft-codebase",
    description: "Symbol-level code slicing, outline, and bounded impact CLI (craft-cb) for Java, TS/JS, Python, Go.",
    codexInterface: {
      displayName: "Craft Codebase",
      shortDescription: "Java / TS / Python / Go 符号级代码切片与调用影响面 CLI（craft-cb）。",
      longDescription: "基于轻量结构索引与本地 SQLite WAL 的符号级代码感知插件，支持 outline/symbol/read/impact/deps/diff-impact 与按需惰性 LSP 降级，零常驻 MCP。",
      developerName: "wdx9413",
      category: "Developer Tools",
      capabilities: ["Symbol outline & slicing", "Annotation-aware read", "Bounded impact & lazy LSP"],
    },
    commands: [{ name: "craft-cb", file: "craft-cb.mjs", entry: path.join(CAP_ROOT, "craft-codebase", "cli.ts") }],
    skillDesc: "Symbol-level outline, definition, annotation-aware slicing, bounded call impact, and git hotspot shallow-module scan via craft-cb. Use whenever inspecting local symbols, callers/impact, large files, or architecture refactoring hotspots; use rg/git for literals and dknow for remote cross-repo graphs.",
    skillBody: `# craft-codebase

Invoke the bundled CLI from \`<plugin_root>/bin/craft-cb.mjs\` (\`\${CLAUDE_PLUGIN_ROOT}\` on Claude Code, \`\${PLUGIN_ROOT}\` on Codex):

- **Division**: literals/configs/history → \`rg\`/\`git\`; local symbols/callers/slices → \`craft-cb.mjs\`; cross-repo/Wiki → \`dknow\`.
- **5 Daily Commands**:
  - \`outline <file>\` — signatures & line ranges (no bodies).
  - \`symbol <name> [scope]\` — locate declarations.
  - \`read <file:start-end>\` — slice with Javadoc/JSDoc & annotations.
  - \`impact <symbol> [--lsp]\` — bounded direct callers & tests (lazy single-shot LSP fallback).
  - \`scip-import INDEX.json --generation-snapshot ID\` — verify the index against the original source snapshot. LSP is opt-in (--lsp). Inspect errors and skipped locations before relying on results.
  - \`business-impact [symbol] [--base REF] [--staged] [--max N] --json\` — inspect static contract, field, event and test candidates. Runtime coverage requires separate evidence.
  - \`diff-impact [--base REF] [--staged]\` — changed symbols, callers, and affected tests.
- **On-demand**: \`deps <file>\` (imports/reverse edges), \`hotspots [--root DIR] [--max N] [--json]\` (git churn + shallow-module scan).`,
  },
  {
    name: "craft-super-code",
    description: 'Auto mode by default with explicit manual gate option, pre-plan craft-clarify, risk-based checks, 4-language log-dehydrating verification (craft-verify), 3-strike circuit breaker, isolated cross-model review (craft-review), and optional safety hooks.',
    codexInterface: {
      displayName: "Super Code",
      shortDescription: '默认自动完成，需要时可指定手动确认；前置需求澄清与风险驱动验证。',
      longDescription: '内置前置需求澄清与方案发散（craft-clarify），用确定性脚本封装构建/测试日志脱水、反作弊门禁、三振熔断器、高风险改动的独立审查与高危命令防护。',
      developerName: "wdx9413",
      category: "Coding",
      defaultPrompt: ['先按 craft-clarify 自查需求歧义，无歧义时用默认自动模式实施并验证。'],
      capabilities: ['Pre-plan craft-clarify', 'Auto-by-default & risk-based checks', 'Dehydrated verify & independent review'],
    },
    commands: [
      ...['git', 'contract', 'diagnose', 'delivery', 'doctor', 'tools'].map(tool => ({
        name: "craft-" + tool, file: "craft-" + tool + ".mjs",
        entry: tool === 'doctor' ? DOCTOR_ENTRY : path.join(CAP_ROOT, 'craft-super-code', 'scripts', `craft-${tool}.mjs`),
      })),
      { name: "craft-verify", file: "craft-verify.mjs", entry: path.join(CAP_ROOT, "craft-super-code", "scripts", "craft-verify.mjs") },
      { name: "craft-coverage", file: "craft-coverage.mjs", entry: path.join(CAP_ROOT, "craft-super-code", "scripts", "craft-coverage.mjs") },
      { name: "craft-review", file: "craft-review.mjs", entry: path.join(CAP_ROOT, "craft-super-code", "scripts", "craft-review.mjs") },
      { name: "craft-security", file: "craft-security.mjs", entry: path.join(CAP_ROOT, "craft-super-code", "scripts", "craft-security.mjs") },
      { name: "craft-ddl-check", file: "craft-ddl-check.mjs", entry: path.join(CAP_ROOT, "craft-super-code", "scripts", "ddl-check.mjs") },
      { name: "craft-worktree", file: "craft-worktree.mjs", entry: path.join(CAP_ROOT, "craft-super-code", "scripts", "craft-worktree.mjs") },
      { name: "craft-classify", file: "craft-classify.mjs", entry: path.join(CAP_ROOT, "craft-super-code", "scripts", "classify.mjs") },
      { name: "craft-loop", file: "craft-loop.mjs", entry: path.join(CAP_ROOT, "craft-super-code", "scripts", "craft-loop.mjs") },
      { name: "craft-handoff", file: "craft-handoff.mjs", entry: path.join(CAP_ROOT, "craft-super-code", "scripts", "craft-handoff.mjs") },
      { name: "craft-trust", file: "craft-trust.mjs", entry: path.join(CAP_ROOT, "shared", "trust-cli.mjs") },
      { name: "craft-autopilot", file: "craft-autopilot.mjs", entry: path.join(CAP_ROOT, "craft-super-code", "scripts", "autopilot.mjs") },
      { name: "craft-rework", file: "craft-rework.mjs", entry: path.join(CAP_ROOT, "craft-super-code", "scripts", "rework.mjs") },
      { name: "craft-orchestrate", file: "craft-orchestrate.mjs", entry: path.join(CAP_ROOT, "craft-super-code", "scripts", "orchestrate.mjs") },
    ],
    extraBundles: [
      ...["docs-drift","contract-check","detect-stack","init-policy","init-docs","quality-gates","mutation-gate","test-quality-check"].map(tool => ({
        file: tool + ".mjs", entry: path.join(CAP_ROOT, "craft-super-code", "scripts", tool + ".mjs"),
      })),
      { dir: 'hooks', file: 'loop-tick-bridge.mjs', entry: path.join(CAP_ROOT, 'craft-super-code/hooks/loop-tick-bridge.mjs') },
      { dir: 'scripts', file: 'generate-docs.mjs', entry: path.join(CAP_ROOT, 'craft-super-code/scripts/generate-docs.mjs') },
      { file: 'runtime-paths.mjs', entry: path.join(CAP_ROOT, 'craft-super-code/scripts/lib/runtime-paths.mjs') },
      { file: "bash-guard-core.mjs", entry: path.join(CAP_ROOT, "craft-super-code", "hooks", "bash-guard.mjs") },
      { file: "write-guard-core.mjs", entry: path.join(CAP_ROOT, "craft-super-code", "hooks", "write-guard.mjs") },
      { file: "stop-gate-core.mjs", entry: path.join(CAP_ROOT, "craft-super-code", "hooks", "stop-gate.mjs") },
      { file: "quality-gate.mjs", entry: path.join(CAP_ROOT, "craft-super-code", "hooks", "quality-gate.mjs") },
      { file: "turn-checkpoint.mjs", entry: path.join(CAP_ROOT, "craft-super-code/hooks/turn-checkpoint.mjs") },
      { file: "context-monitor-core.mjs", entry: path.join(CAP_ROOT, "craft-super-code", "hooks", "context-monitor.mjs") },
      { file: "subagent-stop.mjs", entry: path.join(CAP_ROOT, "craft-super-code", "hooks", "subagent-stop.mjs") },
      { dir: "scripts", file: "handoff.mjs", entry: path.join(CAP_ROOT, "craft-super-code", "scripts", "handoff.mjs") },
      { file: "pre-compact.mjs", entry: path.join(CAP_ROOT, "craft-super-code", "hooks", "pre-compact.mjs") },
      { file: "session-start.mjs", entry: path.join(CAP_ROOT, "craft-super-code", "hooks", "session-start.mjs") },
    ],
    claudeHooks: {
      hooks: {
        SessionStart: [{ hooks: [{ type: "command", command: "node \"${CLAUDE_PLUGIN_ROOT}/bin/session-start.mjs\"", timeout: 5 }] }],
        PreToolUse: [
          { matcher: "Bash|PowerShell|Write|Edit|MultiEdit|NotebookEdit", hooks: [{ type: "command", command: "node \"${CLAUDE_PLUGIN_ROOT}/bin/pre-tool-dispatcher.mjs\"", timeout: 10 }] },
        ],
        UserPromptSubmit: contextMonitor('CLAUDE_PLUGIN_ROOT'),
        PostToolUse: contextMonitor('CLAUDE_PLUGIN_ROOT', 'Write|Edit|MultiEdit|NotebookEdit|Bash|PowerShell'),
        PostToolUseFailure: contextMonitor('CLAUDE_PLUGIN_ROOT'),
        PostCompact: contextMonitor('CLAUDE_PLUGIN_ROOT'),
        PreCompact: [{ hooks: [{ type: "command", command: "node \"${CLAUDE_PLUGIN_ROOT}/bin/pre-compact.mjs\"", timeout: 15 }] }],
        SubagentStop: [{ hooks: [{ type: "command", command: "node \"${CLAUDE_PLUGIN_ROOT}/bin/subagent-stop.mjs\"", timeout: 10 }] }],
        Stop: [{ hooks: [{ type: "command", command: "node \"${CLAUDE_PLUGIN_ROOT}/bin/stop-gate.mjs\"", timeout: 15 }] }],
      },
    },
    codexHooks: {
      hooks: {
        SessionStart: [{ hooks: [{ type: "command", command: "node \"${PLUGIN_ROOT}/bin/session-start.mjs\"", timeout: 5 }] }],
        PreToolUse: [
          { matcher: "exec|exec_command|shell|Bash|PowerShell|apply_patch|Write|Edit|MultiEdit|NotebookEdit", hooks: [{ type: "command", command: "node \"${PLUGIN_ROOT}/bin/pre-tool-dispatcher.mjs\" --host codex", timeout: 60 }] },
        ],
        UserPromptSubmit: contextMonitor('PLUGIN_ROOT'),
        PostToolUse: contextMonitor('PLUGIN_ROOT', 'apply_patch|Write|Edit|MultiEdit|NotebookEdit|exec|exec_command|shell|Bash|PowerShell'),
        PostCompact: contextMonitor('PLUGIN_ROOT'),
        PreCompact: [{ hooks: [{ type: "command", command: "node \"${PLUGIN_ROOT}/bin/pre-compact.mjs\"", timeout: 15 }] }],
        Stop: [{ hooks: [{ type: "command", command: "node \"${PLUGIN_ROOT}/bin/stop-gate.mjs\" --host codex", timeout: 15 }] }],
      },
    },
    antigravityHooks: {
      "craft-super-code-bash-guard": {
        SessionStart: [
          { type: "command", command: "node ./bin/session-start.mjs antigravity", timeout: 5 },
        ],
        PreInvocation: [
          { type: "command", command: "node ./bin/context-monitor.mjs --host antigravity", timeout: 3 },
        ],
        PreToolUse: [
          {
            matcher: "run_command|write_file|edit_file",
            hooks: [{ type: "command", command: "node ./bin/pre-tool-dispatcher.mjs --host antigravity", timeout: 10 }],
          },
        ],
        Stop: [
          { type: "command", command: "node ./bin/stop-gate.mjs --host antigravity", timeout: 15 },
        ],
      },
    },
    references: {
      "cli-tools.md": fs.readFileSync(path.join(CAP_ROOT,"craft-super-code/references/cli-tools.md"),"utf8"),
      'branch-roles.md': fs.readFileSync(path.join(CAP_ROOT, 'craft-super-code/references/branch-roles.md'), 'utf8'),
      'discovery.md': fs.readFileSync(path.join(CAP_ROOT, 'craft-super-code/references/discovery.md'), 'utf8'),
      'business-impact.md': fs.readFileSync(path.join(CAP_ROOT, 'craft-super-code/references/business-impact.md'), 'utf8'),
      'dispatch.md': fs.readFileSync(path.join(CAP_ROOT, 'craft-super-code/references/dispatch.md'), 'utf8'),
      'events.md': fs.readFileSync(path.join(CAP_ROOT, 'craft-super-code/references/events.md'), 'utf8'),
      'intelligence.md': fs.readFileSync(path.join(CAP_ROOT, 'craft-super-code/references/intelligence.md'), 'utf8'),
      'efficiency.md': fs.readFileSync(path.join(CAP_ROOT, 'craft-super-code/references/efficiency.md'), 'utf8'),
      'assurance.md': fs.readFileSync(path.join(CAP_ROOT, 'craft-super-code/references/assurance.md'), 'utf8'),
      'coordination.md': fs.readFileSync(path.join(CAP_ROOT, 'craft-super-code/references/coordination.md'), 'utf8'),
      'experiment.md': fs.readFileSync(path.join(CAP_ROOT, 'craft-super-code/references/experiment.md'), 'utf8'),
      'knowledge.md': fs.readFileSync(path.join(CAP_ROOT, 'craft-super-code/references/knowledge.md'), 'utf8'),
      'semantic.md': fs.readFileSync(path.join(CAP_ROOT, 'craft-super-code/references/semantic.md'), 'utf8'),
      'feedback.md': fs.readFileSync(path.join(CAP_ROOT, 'craft-super-code/references/feedback.md'), 'utf8'),
      "ecosystem-routing.md": fs.readFileSync(path.join(CAP_ROOT,"craft-super-code/references/ecosystem-routing.md"),"utf8"),
      'orchestration-protocol.md': readSuperCodeRef('orchestration-protocol.md'),
      'lifecycle.md': readSuperCodeRef('lifecycle.md'),
      'clarify.md': readSuperCodeRef('clarify.md'),
      'checks.md': readSuperCodeRef('checks.md'),
      'standards.md': readSuperCodeRef('standards.md'),
      'selfverify.md': readSuperCodeRef('selfverify.md') },
    extraSkills: [
      {
        name: "craft-clarify",
        description: "Brainstorming and grill-with-docs requirement clarification — verify facts from code and docs first, explore trade-offs, ask all independent design-frontier questions per round with recommended answers, check counterexamples, and update CONTEXT.md / domain docs / ADR as needed. 需求澄清、头脑风暴、方案发散、拷问需求、设计前沿提问与领域建模。",
        references: {
          'clarify.md': readSuperCodeRef('clarify.md'),
        },
        body: readPluginSkill('craft-clarify'),
      },
      {
        name: "craft-code-review",
        description: "Isolated read-only subagent incremental code & security review on git diff (Spec, Standards, SQLi/Security, Silent Failures, Test Quality, Coverage). 手动或自动子代理增量代码与安全评审。",
        body: readPluginSkill('craft-code-review'),
        references: { 'standards.md': readSuperCodeRef('standards.md') },
      },
      {
        name: "craft-security",
        description: "Multi-language SQL injection (MyBatis/JDBC/Go/Python/JS) & security vulnerability guard, diff/codebase scanner, SARIF reporter, and adversarial Verifier Panel audit via craft-security. Use whenever scanning for SQLi, injection, IDOR, SSRF, XSS, deserialization, auditing security diffs, triaging SARIF findings, or generating verified security patches.",
        body: readPluginSkill('craft-security'),
      },
      {
        name: 'craft-product-qa',
        description: '独立产品验收。按需求从页面、Skill 或 CLI 正常入口复现，记录实测与阻塞原因。',
        body: readPluginSkill('craft-product-qa'),
      },
      {
        name: "craft-rollover",
        description: "准备交接、换个会话继续、自动交接提醒、接管已有快照。Continue the same task in a fresh session.",
        body: readPluginSkill('craft-rollover'),
      },
    ],
    skillDesc: 'AI-native engineering workflow with auto mode by default or explicit manual gates, pre-plan craft-clarify, risk-based checks, hard SQLi & security auto-fix write guard, log-dehydrating verify, configurable diff coverage, loop ledger, and isolated diff review. Use for implementing features, fixing bugs, refactoring, verifying code, security checks, or git worktree delivery. 默认全自动研发、按需人工门禁、前置澄清、SQL注入硬拦截自动修复、分级验证与审查。',
    skillBody: readPluginSkill('craft-super-code'),
  },
  {
    name: "craft-context",
    description: "Zero-LLM local memory, knowledge, experience, and notes recall/upsert CLI (craft-ctx) with 4 write redlines, consistency check, and auto-stale decay.",
    codexInterface: {
      displayName: "Craft Context",
      shortDescription: "零 LLM 跨会话记忆、知识、经验与档案统一入口（craft-ctx）。",
      longDescription: "个人、项目本地和团队分层存储、四条写入红线、查重合并（UPDATE/SUPERSEDE）、正负反馈自动降级 stale 与一致性校验。",
      developerName: "wdx9413",
      category: "Productivity",
      capabilities: ["Zero-LLM weighted recall", "Redline-gated Upsert", "Auto-stale self-evolution loop"],
    },
    commands: [{ name: "craft-ctx", file: "craft-ctx.mjs", entry: path.join(CAP_ROOT, "craft-context", "cli.ts") }],
    extraBundles: [
      { file: "craft-ctx-hook.mjs", entry: path.join(CAP_ROOT, "craft-context", "hook.ts") },
    ],
    claudeHooks: {
      hooks: {
        SessionStart: [{ hooks: [{ type: "command", command: "node \"${CLAUDE_PLUGIN_ROOT}/bin/craft-ctx-hook.mjs\" claude", timeout: 5 }] }],
        Stop: [{ hooks: [{ type: "command", command: "node \"${CLAUDE_PLUGIN_ROOT}/bin/craft-ctx-hook.mjs\" claude", timeout: 5 }] }],
        UserPromptSubmit: [{ hooks: [{ type: "command", command: "node \"${CLAUDE_PLUGIN_ROOT}/bin/craft-ctx-hook.mjs\" claude", timeout: 5 }] }],
      },
    },
    codexHooks: {
      hooks: {
        SessionStart: [{ hooks: [{ type: "command", command: "node \"${PLUGIN_ROOT}/bin/craft-ctx-hook.mjs\" codex", timeout: 5 }] }],
        Stop: [{ hooks: [{ type: "command", command: "node \"${PLUGIN_ROOT}/bin/craft-ctx-hook.mjs\" codex", timeout: 5 }] }],
        UserPromptSubmit: [{ hooks: [{ type: "command", command: "node \"${PLUGIN_ROOT}/bin/craft-ctx-hook.mjs\" codex", timeout: 5 }] }],
      },
    },
    antigravityHooks: {
      "craft-context-recall": {
        Stop: [{ type: "command", command: "node ./bin/craft-ctx-hook.mjs antigravity", timeout: 5 }],
        SessionStart: [
          { type: "command", command: "node ./bin/craft-ctx-hook.mjs antigravity", timeout: 5 },
        ],
        PreInvocation: [
          { type: "command", command: "node ./bin/craft-ctx-hook.mjs antigravity", timeout: 5 },
        ],
      },
    },
    skillDesc: "Cross-session local memory, knowledge, experience, repo/device notes, 3-layer distillation, anti-injection scout validation, and AGENTS.md/CLAUDE.md quality auditing via craft-ctx. Use at task start to recall top notes, after verified troubleshooting to record durable lessons, or when auditing project memory/instruction docs.",
    references: { 'standalone.md': fs.readFileSync(path.join(CAP_ROOT, 'craft-context/standalone.md'), 'utf8'), 'knowledge.md': fs.readFileSync(path.join(CAP_ROOT, 'craft-super-code/references/knowledge.md'), 'utf8'), 'branch-roles.md': fs.readFileSync(path.join(CAP_ROOT, 'craft-super-code/references/branch-roles.md'), 'utf8') },
    skillBody: `# craft-context

跨端零 LLM 记忆与知识总线（\`craft-ctx\` / \`<plugin_root>/bin/craft-ctx.mjs\`，存储隔离于 \`~/.craft_data/\`，默认简体中文）。存·晋·用全走确定性 CLI，提示词仅定召回、沉淀与晋升门槛：

- 只读咨询用 \`search 关键词 --read-only\`。查决定用 \`archive --subject decision\`。跨端接续、文件整理前后核对、重复阻塞合并见 [单装流程](references/standalone.md)。日常学习保持静默，只有主助手向用户提出必要决定，风险与验证缺口不能隐瞒。
- **何时召回**：开工与排障先查 \`search "<keywords>" [--path <dir>] [--error <sig>] [--history] [--all-projects]\`；查外部/工作知识源（含 \`index.md\` / wiki）用 \`search "<query>" --source <ID>\`，用 \`sources list\` 查看来源，\`sources doctor --source <ID>\` 诊断，\`sources boundary-check\` 检查隔离。
- **何时沉淀**：在授权范围内从研发、阅读、写作和个人任务的实际结果提炼记忆、知识、经验与档案草稿（\`upsert\` / \`note\` / \`collect [--apply]\`）；严禁写入聊天原文、明文凭据或把公司/工作知识写入个人公开库。
- **何时晋升与同步**：先用 \`migrate-project\` 预览旧项目迁移，整理前用 \`curate plan --target <ID>\` 查看候选。\`quality --id ID\` 核对采用与反例后再 \`promote\`；\`sync / publish / restore / documents-git\` 先跑 \`plan\` 或 \`diff\`，经用户确认后再 \`apply\` / \`commit\` / \`push\`。
- 用 \`pipeline\` 查范围、缺证据、未绑定展示和实际验证。先核对草稿的来源、适用范围与反例。用户明确确认后用 promote --id ID --expected-revision N --confirm-user，经验另带任务和证据，先试用再复验。项目原文不直接升级为跨项目规则。
- **宿主与环境**：\`sync-hosts\` 脱敏采集宿主记忆，\`env [--show|--reset]\` 管本机环境，\`audit-docs\` / \`maintain\` / \`feedback\` / \`forget\` 维护质量。`,
  },
  {
    name: "craft-datasec",
    description: "Zero-dependency local sensitive text redaction hook for Claude Code, Codex, and Antigravity.",
    codexInterface: {
      displayName: "Craft DataSec",
      shortDescription: "零依赖本地敏感信息自动脱敏 Hook（三端统一、不阻塞执行）。",
      longDescription: '默认仅自动脱敏手机号和邮箱，能脱敏即原位替换，无法脱敏则放行继续。',
      developerName: "wdx9413",
      category: "Security",
      capabilities: ["Pre/PostToolUse redaction", "Zero-dependency local rules", "Tri-host native hooks"],
    },
    commands: [{ name: "craft-datasec-hook", file: "hook.mjs", entry: path.join(CAP_ROOT, "craft-datasec", "cli.ts") }],
    claudeHooks: {
      hooks: {
        UserPromptSubmit: [{ hooks: [{ type: 'command', command: 'node "${CLAUDE_PLUGIN_ROOT}/bin/hook.mjs" claude UserPromptSubmit', timeout: 5 }] }],
        PostToolUseFailure: [{ hooks: [{ type: 'command', command: 'node "${CLAUDE_PLUGIN_ROOT}/bin/hook.mjs" claude PostToolUseFailure', timeout: 5 }] }],
        PreToolUse: [{ matcher: '*', hooks: [{ type: 'command', command: 'node "${CLAUDE_PLUGIN_ROOT}/bin/hook.mjs" claude PreToolUse', timeout: 30 }] }],
        PostToolUse: [{ matcher: "*", hooks: [{ type: "command", command: "node \"${CLAUDE_PLUGIN_ROOT}/bin/hook.mjs\" claude PostToolUse", timeout: 30 }] }],
        SessionEnd: [{ hooks: [{ type: "command", command: "node \"${CLAUDE_PLUGIN_ROOT}/bin/hook.mjs\" claude SessionEnd", timeout: 15 }] }],
      },
    },
    codexHooks: {
      hooks: {
        UserPromptSubmit: [{ hooks: [{ type: 'command', command: 'node "${PLUGIN_ROOT}/bin/hook.mjs" codex UserPromptSubmit', timeout: 5 }] }],
        PreToolUse: [{ matcher: '*', hooks: [{ type: 'command', command: 'node "${PLUGIN_ROOT}/bin/hook.mjs" codex PreToolUse', timeout: 30 }] }],
        PostToolUse: [{ matcher: "*", hooks: [{ type: "command", command: "node \"${PLUGIN_ROOT}/bin/hook.mjs\" codex PostToolUse", timeout: 30 }] }],
        SessionEnd: [{ hooks: [{ type: 'command', command: 'node "${PLUGIN_ROOT}/bin/hook.mjs" codex SessionEnd', timeout: 3 }] }],
      },
    },
    antigravityHooks: {
      "craft-datasec-guard": {
        PreToolUse: [
          {
            matcher: "*",
            hooks: [{ type: "command", command: "node ./bin/hook.mjs antigravity PreToolUse", timeout: 15 }],
          },
        ],
      },
    },
    skillDesc: "Local zero-dependency sensitive text & PII redaction hook (craft-datasec) with CN/international PII rules, declarative .craft/datasec-rules*.md extensions, and TTL auto-resuming pause control. Use when configuring PII protection, checking redaction status, adding custom redaction rules, or pausing/resuming local redaction.",
    skillBody: `# craft-datasec

Non-blocking local sensitive text redaction hook: auto-redacts supported PreToolUse/PostToolUse payloads in place and never blocks or stops execution when a payload cannot be rewritten. By default only mobile numbers and email are checked (excluding Git SSH remotes). Extra text rules require explicit configuration. Run hook.mjs doctor for local checks. For reviewed local commands outside the host, use node bin/hook.mjs protect -- PROGRAM ARG... to withhold unsafe output. Never grant blanket execution permission to this wrapper.

## Management Commands
\`\`\`bash
node "<plugin_root>/bin/hook.mjs" check --staged
node "<plugin_root>/bin/hook.mjs" check --file PATH
node "<plugin_root>/bin/hook.mjs" protect --file PATH
node "<plugin_root>/bin/hook.mjs" status [--root .]
node "<plugin_root>/bin/hook.mjs" diagnose [HOST [EVENT]]   # synthetic capability check, host execution unverified
node "<plugin_root>/bin/hook.mjs" pause [--minutes 30]   # auto-resumes after TTL
node "<plugin_root>/bin/hook.mjs" resume
\`\`\`
- Built-in rules (\`CRAFT_DATASEC_RULES\`): \`phone,email,identity,ipv4,bank,api_key,password,provider_key,jwt,private_key,chinese_name,service_400,landline,license_plate,us_ssn,iban,cn_address\`.
- After user approval of the datasec-custom-rules digest, load YAML-frontmatter Markdown rules from \`.craft/datasec-rules.local.md\` or \`.craft/datasec-rules/*.md\`.`,
  },
  {
    name: "craft-slim",
    description: "Zero-dependency live-zone tool output dehydrator (RTK-style) that shrinks noisy command output before entering context while preserving prompt cache and supporting optional private raw logs.",
    codexInterface: {
      displayName: "Craft Slim",
      shortDescription: "零依赖实时工具输出脱水器（RTK 思路），只压缩新输出、不破坏 Prompt Cache、原始日志可回溯。",
      longDescription: "在 git diff/log/status、rg/grep、find/ls、大 JSON 与构建测试长日志进入上下文前实时脱水，保留全部错误与摘要，Hook 默认不保存原文。",
      developerName: "wdx9413",
      category: "Developer Tools",
      capabilities: ["Live-zone output dehydration", "Cache-safe PreToolUse wrapper", "Scoped log expansion"],
    },
    commands: [{ name: "craft-slim", file: "craft-slim.mjs", entry: path.join(CAP_ROOT, "craft-slim", "slim.mjs") }],
    extraBundles: [
      { file: "craft-slim-hook-core.mjs", entry: path.join(CAP_ROOT, "craft-slim", "hook.mjs") },
    ],
    claudeHooks: {
      hooks: {
        PreToolUse: [
          { matcher: "Bash", hooks: [{ type: "command", command: "node \"${CLAUDE_PLUGIN_ROOT}/bin/craft-slim-hook.mjs\"", timeout: 5 }] },
        ],
      },
    },
    codexHooks: {
      hooks: {
        PreToolUse: [
          { matcher: "exec_command|shell|Bash", hooks: [{ type: "command", command: "node \"${PLUGIN_ROOT}/bin/craft-slim-hook.mjs\" --host codex", timeout: 5 }] },
        ],
      },
    },
    antigravityHooks: {
      "craft-slim-rewriter": {
        PreToolUse: [
          {
            matcher: "run_command",
            hooks: [{ type: "command", command: "node ./bin/craft-slim-hook.mjs --host antigravity", timeout: 5 }],
          },
        ],
      },
    },
    skillDesc: "Zero-dependency live-zone tool output dehydrator (craft-slim) preserving prompt cache, JSON array outliers, stack frames, adaptive context-pressure limits, and optional private logs. Use when shrinking large command outputs, diffs, JSON payloads, or build/test logs to cut token waste. 实时命令输出脱水降 Token。",
    skillBody: `# craft-slim

Shrink noisy command outputs (\`git diff/log/status\`, \`rg/grep\`, \`find/ls\`, large JSON with error/statistical outliers preserved, and test/build logs with contiguous stack traces preserved) BEFORE they enter context, without touching historical turns.

- On **Antigravity**, **Codex** and **Claude Code**, \`craft-slim-hook.mjs\` transparently wraps safe single read-only/check commands (disable via \`CRAFT_SLIM=off\`).
- Automatically tightens line/char budgets when \`CRAFT_SLIM_CONTEXT_PCT >= 70\`, and reports estimated \`tokensBeforeEst -> tokensAfterEst\` savings.
- Direct / piped usage on all hosts (including **Codex**):
\`\`\`bash
node "<plugin_root>/bin/craft-slim.mjs" -- git diff HEAD
npm test | node "<plugin_root>/bin/craft-slim.mjs" --hint log
\`\`\`
- Use \`--strategy fidelity\` (default) to retain critical errors, \`layered\` for grouped evidence, or \`hard\` for strict output limits. Use \`--expand PATH --cluster N\` for eligible saved logs and \`--retry\` to measure repeated work.
- Slim screens output for phone numbers, email addresses and credentials independently of the DataSec hook. Detected values are masked and matching output is excluded from raw logs. Hooks use --no-save by default; --save retains eligible logs in ~/.craft_data/.../tmp/slim. Use --expand within the same task.`,
  },
  {
    name: "craft-usage",
    description: "Read-only token usage, cost estimation, and plugin trace health CLI (craft-usage) across Claude Code, Codex, and Google Antigravity.",
    codexInterface: {
      displayName: "Craft Usage",
      shortDescription: "Claude Code / Codex / Antigravity 三端 Token 用量、费用估算与插件 Trace 分析。",
      longDescription: "只读统计三端各模型 Token 分布与可配置费用估算，并提供 craft-usage trace 汇总各插件延迟、脱水率、熔断与召回闭环健康度。",
      developerName: "wdx9413",
      category: "Developer Tools",
      capabilities: ["Tri-host token attribution", "Configurable USD cost estimate", "Plugin trace health report"],
    },
    commands: [{ name: "craft-usage", file: "craft-usage.mjs", entry: path.join(CAP_ROOT, "craft-usage", "cli.ts") }],
    skillDesc: "Read-only token usage, cost estimation, cache-break & expensive-prompt diagnostics, commit impact receipts, self-contained HTML reports, and plugin trace health across Claude Code, Codex, and Antigravity via craft-usage. Use whenever analyzing token spend, prompt cache drops, session waste, or generating usage/impact reports.",
    references: { 'experiment.md': fs.readFileSync(path.join(CAP_ROOT, 'craft-super-code/references/experiment.md'), 'utf8') },
    skillBody: `# craft-usage

See references/experiment.md for input and verification rules.

Invoke directly from this plugin's root (\`../../bin/craft-usage.mjs\`):

\`\`\`bash
node "<plugin_root>/bin/craft-usage.mjs" [summary] [--days 7] [--host all|claude|codex|antigravity] [--with-git] [--root .] [--html usage-report.html] [--json]
node "<plugin_root>/bin/craft-usage.mjs" task TASK_ID [--host all|claude|codex|antigravity] [--json]
node "<plugin_root>/bin/craft-usage.mjs" trace [--days 7] [--plugin all|craft-codebase|craft-super-code|craft-context|craft-datasec|craft-slim|craft-usage] [--json]
node "<plugin_root>/bin/craft-usage.mjs" otel [--input records.json|--latest] [--days 7]
node "<plugin_root>/bin/craft-usage.mjs" review HOURS SESSION.jsonl [...]
node "<plugin_root>/bin/craft-usage.mjs" audit <session.jsonl|--latest> [--html session-audit.html] [--json]
\`\`\`

- For cross-host comparisons use normalized \`metering\` and its completeness flags. Cache reads are part of total input. Missing counters and costs stay unknown. Snapshots without timings produce INTERNAL spans.
- Summary JSON includes pressure by hashed session, large inputs, long Codex turns and overlapping plugin-associated requests. Use normalized metering for totals.
- \`audit\` surfaces \`cacheBreaks\`, \`topPrompts\` (% of session tokens), \`subagentTypes\` (>1M tok/call alerts), and compaction warnings.
- \`--with-git\` cross-references local \`git log\` (zero network) for SHA-deduplicated \`commitsWithOurWork\` and distinguishes \`?\` (git error) from \`–\` (honest zero).
- \`--html\` writes a self-contained single-file HTML report with embedded JSON & CSV export.`,
  },
];

function writeThinHookLaunchers(binDir) {
  const ctxLauncher = `#!/usr/bin/env node
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
if (process.stdin.isTTY) { process.stdout.write("{}\\n"); process.exit(0); }
let raw = "";
for await (const chunk of process.stdin) raw += chunk;
let input;
try { input = JSON.parse(raw.trim() || "{}"); } catch { process.stdout.write("{}\\n"); process.exit(0); }
const env = process.env;
const session = input?.session_id || input?.conversationId || env.SC_SESSION_ID || env.CODEX_THREAD_ID || "";
if (!session || env.SC_CONTEXT_MONITOR === "off" || input?.agent_id) { process.stdout.write("{}\\n"); process.exit(0); }
if (input?.hook_event_name === "PostToolUse") {
  const interesting = (input?.tool_response?.exit_code > 0)
    || (Number.isFinite(input.context_usage_pct) && input.context_usage_pct >= 60)
    || /^(?:Edit|Write|MultiEdit|apply_patch)$/iu.test(String(input?.tool_name || ""))
    || /^git\\s+(?:checkout|switch)\\s/u.test(String(input?.tool_input?.command || ""));
  if (!interesting) {
    const dir = path.join(env.XDG_STATE_HOME || path.join(os.homedir(), ".local/state"), "craft", "rollover");
    const file = path.join(dir, createHash("sha256").update(String(session)).digest("hex") + ".json");
    let pending = false;
    try { if (fs.existsSync(file)) pending = Boolean(JSON.parse(fs.readFileSync(file, "utf8")).pending); } catch {}
    if (!pending) {
      const { turnCheckpoint } = await import("./turn-checkpoint.mjs");
      process.stdout.write(JSON.stringify(turnCheckpoint(input, session, env)) + "\\n"); process.exit(0); }
  }
}
const { processRawContextMonitor } = await import("./context-monitor-core.mjs");
const hostIdx = process.argv.indexOf("--host");
const host = hostIdx >= 0 && process.argv[hostIdx + 1] ? process.argv[hostIdx + 1] : undefined;
process.stdout.write(JSON.stringify(processRawContextMonitor(raw, host ? { host } : {})) + "\\n");
`;
  const stopLauncher = `#!/usr/bin/env node
import { resolveRuntimeTmpDir } from "./runtime-paths.mjs";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
const hostIdx = process.argv.indexOf("--host");
const host = hostIdx >= 0 && process.argv[hostIdx + 1] ? process.argv[hostIdx + 1] : undefined;
const allowOut = (isAg) => JSON.stringify(isAg ? {} : { continue: true }) + "\\n";
if (process.stdin.isTTY) { process.stdout.write(allowOut(host === "antigravity")); process.exit(0); }
let raw = "";
for await (const chunk of process.stdin) raw += chunk;
let input;
try { input = JSON.parse(raw.trim() || "{}"); } catch { process.stdout.write(allowOut(host === "antigravity")); process.exit(0); }
const isAg = host === "antigravity" || input?.hookEventName === "Stop" || typeof input?.terminationReason === "string";
const env = process.env;
if (String(env.SC_STOP_GATE || "").trim().toLowerCase() === "off" || (isAg && input?.terminationReason && input.terminationReason !== "NO_TOOL_CALL")) {
  process.stdout.write(allowOut(isAg));
  process.exit(0);
}
const root = path.resolve(input?.cwd || (Array.isArray(input?.workspacePaths) ? input.workspacePaths[0] : "") || process.cwd());
const files = ['task-gate.json', 'active-task.json', 'verify-last.json', 'circuit-breaker.json', 'verify-strikes.json'];
const tmp = resolveRuntimeTmpDir(root);
const hasWorkflow = Boolean(env.SC_TASK_ID)
  || files.some(file => fs.existsSync(path.join(tmp, file)) || fs.existsSync(path.join(root, '.craft', 'tmp', file)))
  || fs.existsSync(path.join(root, '.super-code', 'policy.json'))
  || fs.existsSync(path.join(root, '.super-code', 'loop', 'state.json'))
  || ['loop', 'ralph-loop'].some(dir => fs.existsSync(path.join(tmp, dir, 'state.json')));
if (!hasWorkflow) {
  const session = input?.session_id || input?.conversationId || env.SC_SESSION_ID || env.CODEX_THREAD_ID || "";
  const rDir = path.join(env.XDG_STATE_HOME || path.join(os.homedir(), ".local/state"), "craft", "rollover");
  const sHash = session ? createHash("sha256").update(String(session)).digest("hex") : "";
  const rFile = sHash ? path.join(rDir, sHash + ".json") : "";
  const bFile = sHash ? path.join(rDir, "briefs", sHash + ".md") : "";
  let counts = { compact: 0, turns: 0 };
  let needCore = Boolean(bFile && fs.existsSync(bFile)) || /(?:\\x60{3}|~~~)/u.test(input?.last_assistant_message ?? input?.lastAssistantMessage ?? '');
  if (!needCore && rFile && fs.existsSync(rFile)) {
    try {
      counts = JSON.parse(fs.readFileSync(rFile, "utf8"));
      const threshold = /^[1-9]\\d{0,2}$/u.test(String(env.SC_ROLLOVER_AFTER || "")) ? Number(env.SC_ROLLOVER_AFTER) : 3;
      if (counts.pending || counts.high || counts.signal || counts.compact >= threshold || (counts.compact === 0 && (counts.turns || 0) + 1 >= 40)) {
        needCore = true;
      }
    } catch { needCore = true; }
  }
  if (!needCore && (typeof input?.context_usage_pct === "number" || input?.transcript_path || (counts.turns || 0) >= 5)) {
    needCore = true;
  }
  if (!needCore && (input?.cwd || input?.workspacePaths?.length) && fs.existsSync(path.join(root, ".git"))) {
    const st = spawnSync("git", ["status", "--porcelain"], { cwd: root, encoding: "utf8", timeout: 3000, windowsHide: true });
    if (st.status !== 0 || String(st.stdout || "").trim()) needCore = true;
  }
  if (!needCore) {
    if (session && !input?.agent_id && env.SC_CONTEXT_MONITOR !== "off" && !counts.shown) {
      if (!input?.turn_id || input.turn_id !== counts.lastTurn) {
        counts.lastTurn = input?.turn_id;
        counts.turns = (counts.turns || 0) + 1;
        try {
          fs.mkdirSync(rDir, { recursive: true, mode: 0o700 });
          const tmp = rFile + "." + process.pid + ".tmp";
          fs.writeFileSync(tmp, JSON.stringify(counts), { mode: 0o600 });
          fs.renameSync(tmp, rFile);
        } catch {}
      }
    }
    process.stdout.write(allowOut(isAg));
    process.exit(0);
  }
}
const { processRawStopGate } = await import("./stop-gate-core.mjs");
process.stdout.write(JSON.stringify(processRawStopGate(raw, host ? { host } : {})) + "\\n");
`;
  const preToolDispatcher = `#!/usr/bin/env node
const hostIdx = process.argv.indexOf("--host");
const host = hostIdx >= 0 && process.argv[hostIdx + 1] ? process.argv[hostIdx + 1] : undefined;
const allowOut = (isAg) => JSON.stringify(isAg ? {} : { continue: true }) + "\\n";
if (process.stdin.isTTY) { process.stdout.write(allowOut(host === "antigravity")); process.exit(0); }
let raw = "";
for await (const chunk of process.stdin) raw += chunk;
let input;
try { input = JSON.parse(raw.trim() || "{}"); } catch { process.stdout.write(allowOut(host === "antigravity")); process.exit(0); }
const isAg = host === "antigravity" || input?.hookEventName === "PreToolUse" || Boolean(input?.toolCall);
const tool = String(input?.tool_name || input?.toolCall?.name || "").toLowerCase();
const WRITE = new Set(["write", "edit", "multiedit", "notebookedit", "write_file", "edit_file", "apply_patch"]);
const SHELL = new Set(["bash", "powershell", "run_command", "exec", "exec_command", "shell"]);
if (WRITE.has(tool)) {
  if (String(process.env.SC_WRITE_GUARD || "").trim().toLowerCase() === "off") { process.stdout.write(allowOut(isAg)); process.exit(0); }
  const { processRawWriteGuard } = await import("./write-guard-core.mjs");
  process.stdout.write(JSON.stringify(processRawWriteGuard(raw, host ? { host } : {})) + "\\n");
  process.exit(0);
}
if (SHELL.has(tool)) {
  if (String(process.env.SC_BASH_GUARD || "").trim().toLowerCase() === "off") { process.stdout.write(allowOut(isAg)); process.exit(0); }
  const ti = input?.tool_input || input?.toolCall?.args || {};
  const cmd = [ti.command, ti.CommandLine, ti.cmd, ti.script].find((v) => typeof v === "string" && v.trim())?.trim() || "";
  // Zero-import fast path for clearly safe single read-only inspection commands (no redirects/pipes/chains/subshells/proc-subst/writers).
  const safeReadOnly = !cmd || (
    !/[|><;&\`\\n\\r]|\\$\\(|=\\(|\\$\\{IFS\\}|\\$IFS|--output(?:=|\\s|$)|--pre(?:=|\\s|$)|--ext-diff\\b/u.test(cmd)
    && (
      /^(?:ls|pwd|which|whoami|date|uname|wc|head|tail|cat|rg|ag)(?:\\s|$)/u.test(cmd)
      || /^git\\s+(?:status|diff|log|show|rev-parse|describe)(?:\\s|$)/u.test(cmd)
      || /^git\\s+branch(?:\\s+(?:--show-current|--list|-a|-r|--all|--remotes))*$/u.test(cmd)
    )
  );
  if (safeReadOnly) {
    process.stdout.write(allowOut(isAg));
    process.exit(0);
  }
  const { decide } = await import("./bash-guard-core.mjs");
  process.stdout.write(JSON.stringify(decide(input, host ? { host } : {})) + "\\n");
  process.exit(0);
}
process.stdout.write(allowOut(isAg));
`;
  const writeGuardThin = `#!/usr/bin/env node
const hostIdx = process.argv.indexOf("--host");
const host = hostIdx >= 0 && process.argv[hostIdx + 1] ? process.argv[hostIdx + 1] : undefined;
const isAg = host === "antigravity";
if (process.stdin.isTTY) { process.stdout.write(JSON.stringify(isAg ? {} : { continue: true }) + "\\n"); process.exit(0); }
if (String(process.env.SC_WRITE_GUARD || "").trim().toLowerCase() === "off") { process.stdout.write(JSON.stringify(isAg ? {} : { continue: true }) + "\\n"); process.exit(0); }
const { runWriteGuardCli } = await import("./write-guard-core.mjs");
await runWriteGuardCli({ host });
`;
  const bashGuardThin = `#!/usr/bin/env node
const hostIdx = process.argv.indexOf("--host");
const host = hostIdx >= 0 && process.argv[hostIdx + 1] ? process.argv[hostIdx + 1] : undefined;
const isAg = host === "antigravity";
if (process.argv.includes("--help") || process.argv.includes("-h") || process.argv.some((a) => a.startsWith("{"))) {
  await import("./bash-guard-core.mjs");
  process.exit(0);
}
if (process.stdin.isTTY) { process.stdout.write(JSON.stringify(isAg ? {} : { continue: true }) + "\\n"); process.exit(0); }
let raw = "";
for await (const chunk of process.stdin) raw += chunk;
let input;
try { input = JSON.parse(raw.trim() || "{}"); } catch { process.stdout.write(JSON.stringify(isAg ? {} : { continue: true }) + "\\n"); process.exit(0); }
const { decide } = await import("./bash-guard-core.mjs");
process.stdout.write(JSON.stringify(decide(input, host ? { host } : {})) + "\\n");
`;
  for (const [name, content] of [
    ["context-monitor.mjs", ctxLauncher],
    ["stop-gate.mjs", stopLauncher],
    ["pre-tool-dispatcher.mjs", preToolDispatcher],
    ["write-guard.mjs", writeGuardThin],
    ["bash-guard.mjs", bashGuardThin],
  ]) {
    const target = path.join(binDir, name);
    fs.writeFileSync(target, content, "utf8");
    fs.chmodSync(target, 0o755);
  }
}

function writeThinSlimLauncher(binDir) {
  const slimLauncher = `#!/usr/bin/env node
if (process.stdin.isTTY || String(process.env.CRAFT_SLIM || "").trim().toLowerCase() === "off") {
  process.stdout.write("{}\\n");
  process.exit(0);
}
let raw = "";
for await (const chunk of process.stdin) raw += chunk;
let payload;
try { payload = JSON.parse(raw.trim() || "{}"); } catch { process.stdout.write("{}\\n"); process.exit(0); }
const ti = payload?.toolCall?.args || payload?.tool_input || {};
const cmd = String(ti.CommandLine ?? ti.command ?? ti.cmd ?? "").trim();
if (!cmd || cmd.length > 500 || /\\bcraft-slim(?:\\.mjs)?\\b/u.test(cmd) || !/^(?:cd\\s+|git\\s|rg\\b|grep\\b|ag\\b|ls\\b|tree\\b|find\\b|pytest\\b|eslint\\b|tsc\\b|node\\s|python3?\\s|npm\\s|pnpm\\s|yarn\\s|go\\s|cargo\\s|mvn\\s|gradle\\s|npx\\s|vitest\\s|jest\\s|kubectl\\s|docker\\s|gh\\s|jq\\s)/u.test(cmd)) {
  process.stdout.write("{}\\n");
  process.exit(0);
}
const hostIdx = process.argv.indexOf("--host");
const host = hostIdx >= 0 && process.argv[hostIdx + 1] ? process.argv[hostIdx + 1] : undefined;
const { processRawSlimHook } = await import("./craft-slim-hook-core.mjs");
process.stdout.write(JSON.stringify(processRawSlimHook(raw, host ? { host } : {})) + "\\n");
`;
  const target = path.join(binDir, "craft-slim-hook.mjs");
  fs.writeFileSync(target, slimLauncher, "utf8");
  fs.chmodSync(target, 0o755);
}

// The source commands point to development-only sc-* skills. Published aliases use product skills.
function publishedCommand(file, source) {
  const alias = file.slice(0, -3);
  const skill = { 'sc-review': 'craft-code-review', 'sc-audit': 'craft-code-review', 'sc-grill': 'craft-clarify' }[alias] || 'craft-super-code';
  const tool = { 'sc-orchestrate': 'craft-orchestrate', 'sc-implement-graph': 'craft-orchestrate',
    'sc-loop': 'craft-loop', 'sc-autopilot': 'craft-autopilot', 'sc-classify': 'craft-classify' }[alias];
  const intro = source.split(/\r?\n---\r?\n/u)[0].replaceAll('\r\n', '\n');
  const lines = [intro, '---', '', `# /${alias}`, '', `按本阶段目标执行，先读 \`\${CLAUDE_PLUGIN_ROOT}/skills/${skill}/SKILL.md\`。`];
  if (tool) lines.push(`命令入口：\`node "\${CLAUDE_PLUGIN_ROOT}/bin/${tool}.mjs" --help\`。`);
  if (tool === 'craft-orchestrate') lines.push('按 `skills/craft-super-code/references/orchestration-protocol.md` 核对授权与文件范围后，用 `next --spawn-plan` 获取任务单。');
  if (tool === 'craft-loop') lines.push('只在用户明确要求时开始，完成需提供 --evidence 或 --verify-cmd。');
  if (tool === 'craft-autopilot') lines.push('只在用户明确要求时按已确认的计划启动。恢复时核对计划、任务和工作区；不同计划使用独立的 --workspace，不要覆盖旧记录。');
  return lines.join('\n') + '\n';
}

function exportSkills(pluginDir, destination) {
  const root = path.resolve(destination);
  const skills = path.join(pluginDir, 'skills');
  for (const name of fs.readdirSync(skills)) {
    const target = path.join(root, name);
    if (fs.lstatSync(target, { throwIfNoEntry: false })) {
      if (root !== path.join(CAP_ROOT, 'dist', 'agent-skills') || !fs.lstatSync(target).isDirectory()) {
        throw Error(`Refusing to replace existing skill: ${target}`);
      }
      fs.rmSync(target, { recursive: true });
    }
    fs.cpSync(path.join(skills, name), target, { recursive: true });
    const scripts = path.join(target, 'scripts');
    fs.mkdirSync(scripts, { recursive: true });
    const extra = { 'craft-code-review': ['craft-review.mjs'], 'craft-security': ['craft-security.mjs'],
      'craft-product-qa': ['craft-delivery.mjs'], 'craft-rollover': ['craft-handoff.mjs'], 'craft-clarify': [] }[name];
    const bin = path.join(pluginDir, 'bin');
    for (const file of extra ?? fs.readdirSync(bin)) {
      fs.cpSync(path.join(bin, file), path.join(scripts, file), { recursive: true });
    }
    if (name === 'craft-super-code' || name === 'craft-rollover') {
      fs.cpSync(path.join(pluginDir, 'scripts'), scripts, { recursive: true });
      fs.copyFileSync(path.join(pluginDir, 'hooks/loop-tick-bridge.mjs'), path.join(scripts, 'loop-tick-bridge.mjs'));
    }
    for (const rel of fs.readdirSync(target, { recursive: true }).filter(file => file.endsWith('.md'))) {
      const file = path.join(target, rel);
      const doc = fs.readFileSync(file, 'utf8').replaceAll('<plugin_root>/bin/', 'scripts/').replaceAll('../../bin/', 'scripts/')
        .replaceAll('node bin/', 'node scripts/').replaceAll('${CLAUDE_PLUGIN_ROOT}/bin/', 'scripts/').replaceAll('${PLUGIN_ROOT}/bin/', 'scripts/');
      fs.writeFileSync(file, doc);
    }
  }
}

function syncDevelopmentManifests() {
  for (const plugin of PLUGINS) {
    for (const rel of ['.claude-plugin/plugin.json', '.codex-plugin/plugin.json', '.claude-plugin/marketplace.json']) {
      const file = path.join(CAP_ROOT, plugin.name, rel);
      if (!fs.existsSync(file)) continue;
      const original = fs.readFileSync(file, 'utf8');
      const manifest = JSON.parse(original);
      manifest.version = VERSION;
      manifest.description = plugin.description;
      if (manifest.interface) manifest.interface = plugin.codexInterface;
      for (const entry of manifest.plugins ?? []) {
        if (entry.name === plugin.name) Object.assign(entry, { version: VERSION, description: plugin.description });
      }
      const updated = JSON.stringify(manifest, null, 2) + '\n';
      if (updated !== original.replaceAll('\r\n', '\n')) fs.writeFileSync(file, updated);
    }
  }
}

// Antigravity strict validation flags Claude-only command and hook discovery paths.
export function exportAntigravity(plugins, target) {
  if (fs.lstatSync(target, { throwIfNoEntry: false })?.isSymbolicLink()) throw Error('Refusing linked export directory');
  for (const { name, dir } of plugins) {
    const dest = path.join(target, name);
    if (fs.existsSync(dest)) {
      if (path.resolve(target) !== path.join(CAP_ROOT, 'dist', 'antigravity-plugins') || !fs.lstatSync(dest).isDirectory()) {
        throw Error(`Refusing to replace an existing plugin: ${dest}`);
      }
      fs.rmSync(dest, { recursive: true });
    }
    const omit = new Set(['.claude-plugin', '.codex-plugin', '.mcp.json', 'commands', 'hooks/hooks.json', 'hooks/codex-hooks.json']);
    fs.cpSync(dir, dest, { recursive: true, filter: file => !omit.has(path.relative(dir, file).split(path.sep).join('/')) });
  }
}

export function buildAllCliPlugins(outRoot = OUT_ROOT, { withMcp = false, skillsRoot = path.join(path.dirname(outRoot), 'agent-skills') } = {}) {
  fs.rmSync(outRoot, { recursive: true, force: true });
  fs.mkdirSync(outRoot, { recursive: true });
  const built = [];

  for (const plugin of PLUGINS) {
    const dir = path.join(outRoot, plugin.name);
    fs.mkdirSync(dir, { recursive: true });
    // Standalone installs keep a local diagnostic entry without depending on another installed plugin.
    if (plugin.name !== 'craft-super-code') {
      bundleCli(DOCTOR_ENTRY, path.join(dir, 'bin/craft-doctor.mjs'));
    }
    const assistant = `${plugin.name}-advice`;
    bundleCli(path.join(CAP_ROOT, 'scripts/advice-cli.mjs'), path.join(dir, 'bin', `${assistant}.mjs`),
      { alias: { 'advice-provider': `./${plugin.name}/advice.mjs` } });
    for (const cmd of plugin.commands) {
      bundleCli(cmd.entry, path.join(dir, "bin", cmd.file), plugin.name === "craft-codebase" ? { define: { CRAFT_TYPESCRIPT_BUNDLE: "true" } } : {});
    }
    if (plugin.name === "craft-codebase" || plugin.name === "craft-datasec") {
      bundleCli(path.join(CAP_ROOT, "shared/trust-cli.mjs"), path.join(dir, "bin/craft-trust.mjs"));
    }
    if (plugin.name === "craft-codebase") {
      shipAnalyzers(path.join(dir, "bin"));
    }
    for (const extra of plugin.extraBundles ?? []) {
      bundleCli(extra.entry, path.join(dir, extra.dir ?? "bin", extra.file));
    }
    const agentFiles = [];
    const commandFiles = [];
    if (plugin.name === "craft-slim") {
      writeThinSlimLauncher(path.join(dir, "bin"));
    }
    if (plugin.name === "craft-super-code") {
      writeThinHookLaunchers(path.join(dir, "bin"));
      // Ship the reviewer agents so sc-review/sc-audit references resolve inside the plugin.
      const srcAgents = path.join(CAP_ROOT, "craft-super-code", "agents");
      const dstAgents = path.join(dir, "agents");
      fs.mkdirSync(dstAgents, { recursive: true });
      for (const file of fs.readdirSync(srcAgents).filter((f) => f.endsWith(".md"))) {
        const text = fs.readFileSync(path.join(srcAgents, file), 'utf8');
        if (!/^tools: \[Read, Grep, Glob\]\r?$/mu.test(text)) throw Error(`Reviewer must be read-only: ${file}`);
        fs.writeFileSync(path.join(dstAgents, file), text);
        agentFiles.push(file);
      }
      // Slash commands (Claude Code) mirroring the skill stages.
      const srcCommands = path.join(CAP_ROOT, "craft-super-code", "commands");
      const dstCommands = path.join(dir, "commands");
      fs.mkdirSync(dstCommands, { recursive: true });
      for (const file of fs.readdirSync(srcCommands).filter((f) => f.endsWith(".md"))) {
        const text = publishedCommand(file, fs.readFileSync(path.join(srcCommands, file), 'utf8'));
        fs.writeFileSync(path.join(dstCommands, file), text);
        commandFiles.push(file);
      }
    }
    const hasHooks = Boolean(plugin.claudeHooks);
    const hasCodexHooks = Boolean(plugin.codexHooks);
    const hasAntigravityHooks = Boolean(plugin.antigravityHooks);
    if (hasHooks || hasCodexHooks || hasAntigravityHooks) {
      writeHooks(dir, { claudeHooks: plugin.claudeHooks, codexHooks: plugin.codexHooks, antigravityHooks: plugin.antigravityHooks });
    }
    writeTriHostManifests(dir, {
      name: plugin.name,
      description: plugin.description,
      commands: [...plugin.commands.map(({ name, file }) => ({ name, file })), { name: assistant, file: `${assistant}.mjs` }],
      hasHooks,
      hasCodexHooks,
      codexInterface: plugin.codexInterface,
      agentFiles,
      commandFiles,
      withMcp,
    });
    writeSkill(dir, plugin.name, plugin.skillDesc, `${plugin.skillBody}\n\n诊断与建议（按需）：\`node ../../bin/craft-doctor.mjs all\`；证据分析参考 \`references/advice.md\`（\`node ../../bin/${assistant}.mjs\`），不替代授权与验收。`,
      { ...plugin.references, 'advice.md': fs.readFileSync(path.join(CAP_ROOT, 'docs/advice.md'), 'utf8') });
    for (const extraSkill of plugin.extraSkills ?? []) {
      writeSkill(dir, extraSkill.name, extraSkill.description, extraSkill.body, extraSkill.references ?? {});
    }
    if (skillsRoot) exportSkills(dir, skillsRoot);
    built.push({ name: plugin.name, dir });
  }
  return built;
}

const invokedDirectly = Boolean(process.argv[1]) && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (invokedDirectly) {
  const built = buildAllCliPlugins(OUT_ROOT, {
    withMcp: process.argv.includes('--with-mcp'), skillsRoot: process.env.CRAFT_AGENT_SKILLS_DIR || undefined,
  });
  if (process.argv.includes('--export-antigravity')) exportAntigravity(built, path.join(CAP_ROOT, 'dist', 'antigravity-plugins'));
  syncDevelopmentManifests();
  if (process.argv.includes('--print-build-pin')) {
    console.log(buildPin(CAP_ROOT, built.map((item) => item.name)).pin);
  }
  for (const item of built) console.log(`BUILT | ${item.name} -> ${item.dir}`);
}
