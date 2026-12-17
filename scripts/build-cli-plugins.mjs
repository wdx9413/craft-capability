#!/usr/bin/env node
/**
 * Build all 5 self-contained, lightweight tri-host CLI plugins directly from
 * `craft-capability` (Option B: pure plugin-internal execution, zero OS/home
 * `~/.local/bin` side effects; optional host hooks where supported).
 *
 * Outputs into `dist/plugins/<name>/`:
 *   - craft-codebase   (bin/craft-cb.mjs)
 *   - craft-super-code (bin/craft-verify.mjs, bin/craft-review.mjs, bin/craft-classify.mjs, optional bash-guard/pre-compact hooks, on-demand references/tiers.md)
 *   - craft-context    (bin/craft-ctx.mjs, optional zero-LLM UserPromptSubmit bin/craft-ctx-hook.mjs)
 *   - craft-datasec    (bin/hook.mjs + restored Claude/Codex hooks/hooks.json & codex-hooks.json)
 *   - craft-usage      (bin/craft-usage.mjs covering Claude Code + Codex + Antigravity)
 */
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const CAP_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const OUT_ROOT = path.join(CAP_ROOT, "dist", "plugins");
const VERSION = "0.29.6";

function resolveEsbuildBin() {
  const direct = path.join(CAP_ROOT, "node_modules", ".bin", process.platform === "win32" ? "esbuild.cmd" : "esbuild");
  if (fs.existsSync(direct)) return direct;
  const pnpmDir = path.join(CAP_ROOT, "node_modules", ".pnpm");
  if (fs.existsSync(pnpmDir)) {
    const match = fs.readdirSync(pnpmDir).find((name) => name.startsWith("esbuild@"));
    if (match) {
      const candidate = path.join(pnpmDir, match, "node_modules", "esbuild", "bin", "esbuild");
      if (fs.existsSync(candidate)) return candidate;
    }
  }
  return "esbuild";
}

const ESBUILD = resolveEsbuildBin();

function bundleCli(entryFile, outFile) {
  fs.mkdirSync(path.dirname(outFile), { recursive: true });
  const res = spawnSync(
    ESBUILD,
    [
      entryFile,
      "--bundle",
      "--platform=node",
      "--format=esm",
      "--target=node24",
      "--packages=bundle",
      "--external:node:*",
      `--outfile=${outFile}`,
    ],
    { cwd: CAP_ROOT, encoding: "utf8" },
  );
  if (res.status !== 0) {
    throw new Error(`esbuild failed for ${entryFile}: ${res.stderr || res.stdout}`);
  }
  const raw = fs.readFileSync(outFile, "utf8");
  const normalized = raw.startsWith("#!") ? raw : `#!/usr/bin/env node\n${raw}`;
  fs.writeFileSync(outFile, normalized, "utf8");
  fs.chmodSync(outFile, 0o755);
}

function writeTriHostManifests(pluginDir, { name, description, commands, hasHooks = false, hasCodexHooks = false, codexInterface }) {
  const base = {
    name,
    version: VERSION,
    description,
    author: { name: "wdx9413" },
    license: "MIT",
    skills: "./skills/",
  };
  const claude = { ...base, ...(hasHooks ? { hooks: "./hooks/hooks.json" } : {}) };
  const codex = {
    ...claude,
    cli: commands.map((c) => ({ name: c.name, path: `./bin/${c.file}` })),
    ...(codexInterface ? { interface: codexInterface } : {}),
    ...(hasCodexHooks ? { hooks: "./hooks/codex-hooks.json" } : {}),
  };
  // Antigravity native manifest: omit unknown fields (`cli`, `hooks`, `runtime`) so `agy plugin validate` stays clean.
  const antigravity = {
    name,
    version: VERSION,
    description,
    author: { name: "wdx9413" },
    license: "MIT",
    skills: "./skills/",
  };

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
    fs.writeFileSync(path.join(pluginDir, "hooks.json"), `${JSON.stringify(antigravityHooks, null, 2)}\n`, "utf8");
  }
}

function writeSkill(pluginDir, skillName, description, body, references = {}) {
  const skillDir = path.join(pluginDir, "skills", skillName);
  fs.mkdirSync(skillDir, { recursive: true });
  const content = `---\nname: ${skillName}\ndescription: ${description}\n---\n\n${body.trim()}\n`;
  fs.writeFileSync(path.join(skillDir, "SKILL.md"), content, "utf8");
  for (const [relPath, refContent] of Object.entries(references)) {
    const full = path.join(skillDir, "references", relPath);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, `${refContent.trim()}\n`, "utf8");
  }
}

const SUPER_CODE_TIERS_REF = `# L1 / L2 / L3 Detailed Engineering Protocol (On-Demand)

## L1 Fast Lane (<=2 files, no public signature/state/concurrency change)
1. Locate via \`craft-cb.mjs\` (symbols/slices) or native \`rg\` (literals).
2. Apply minimal edit directly; skip planning doc.
3. Run \`node "<plugin_root>/bin/craft-verify.mjs"\` -> finish on single-line PASS.

## L2 Standard Lane (3-8 files or new independent API)
1. Output <=15-line plan: changed files, key boundaries, verification command.
2. Check caller blast radius via the separate craft-codebase plugin (\`craft-cb.mjs impact <symbol>\`) or native search; if callers > 5, pause and escalate to L3.
3. Implement cleanly and run \`craft-verify.mjs\`.

## L3 Heavy Lane (>8 files or core state machine / concurrency / schema change)
1. Output concise design memo: boundary conditions, backward compatibility, rollback plan.
2. Implement incrementally and run full \`craft-verify.mjs --anti-gaming\`.
3. Confirm the review endpoint is authorized for the diff. Select a model with \`--model ID\` when multiple local models exist. Default diff covers unstaged tracked edits only. Use \`--staged\` for staged changes and \`--base REF\` for commits. Account separately for untracked files. Never count empty, truncated or unavailable reviews as complete.
4. Mandatory isolated diff review: \`node "<plugin_root>/bin/craft-review.mjs" --req "<3-5 sentence requirement>"\`. Fix any of the 5 high-risk defect findings until LGTM.

## 3-Strike Circuit Breaker
If \`craft-verify.mjs\` exits with code 3 (same error hash 3 times), STOP editing and output:
1. Summary of the 3 attempted fixes
2. Root-cause hypothesis
3. Decision branch for human approval`;

const PLUGINS = [
  {
    name: "craft-codebase",
    description: "Symbol-level code slicing, outline, and bounded impact CLI (craft-cb) for Java, TS/JS, Python, Go.",
    codexInterface: {
      displayName: "Craft Codebase",
      shortDescription: "Java / TS / Python / Go 符号级代码切片与调用影响面 CLI（craft-cb）。",
      longDescription: "基于轻量结构索引与本地 SQLite WAL 的符号级代码感知插件，支持 outline/symbol/read/impact 与按需惰性 LSP 降级，零常驻 MCP。",
      developerName: "wdx9413",
      category: "Developer Tools",
      capabilities: ["Symbol outline & slicing", "Annotation-aware read", "Bounded impact & lazy LSP"],
    },
    commands: [{ name: "craft-cb", file: "craft-cb.mjs", entry: path.join(CAP_ROOT, "craft-codebase", "cli.ts") }],
    skillDesc: "Symbol-level outline, definition, annotation-aware slicing, and bounded impact via craft-cb. Use for symbols, call impact, and large-file reads; use rg/git for literals or history.",
    skillBody: `# craft-codebase

Invoke the bundled CLI directly from this plugin's root (\`<plugin_root>\` is two directories above this \`SKILL.md\`, i.e. \`../../bin/craft-cb.mjs\`; on Claude Code \`\${CLAUDE_PLUGIN_ROOT}/bin/craft-cb.mjs\`; on Codex \`\${PLUGIN_ROOT}/bin/craft-cb.mjs\`):

\`\`\`bash
node "<plugin_root>/bin/craft-cb.mjs" <command> ...
\`\`\`

## Tool Division
- Literals, error strings, configs, Git history: use native \`rg\` / \`git\`.
- Symbol definitions, interface implementations, call impact, large-file slices: use \`craft-cb.mjs\`.

## Commands (Pipe-Delimited Output)
- \`outline <file>\` — class/method signatures & line ranges (no bodies).
- \`symbol <name> [scope]\` — locate symbol declarations.
- \`read <file:start-end>\` — read slice with contiguous Javadoc/JSDoc & annotations (\`@Transactional\`, \`@Async\`).
- \`impact <symbol> [--lsp]\` — direct callers & related tests (capped at 15–20 with directory summary; >5 callers triggers tier escalation; optional \`--lsp\` uses lazy LSP with \`[syntactic]\` fallback).`,
  },
  {
    name: "craft-super-code",
    description: "L1/L2/L3 complexity routing, 4-language log-dehydrating verification (craft-verify), 3-strike circuit breaker, isolated cross-model review (craft-review), and optional safety hooks.",
    codexInterface: {
      displayName: "Super Code",
      shortDescription: "L1/L2/L3 分级执行、4 语言日志脱水校验（craft-verify）、三振熔断与隔离 Review。",
      longDescription: "用确定性脚本封装构建/测试日志脱水、反作弊门禁、三振熔断器、L3 隔离式高危 Diff 审查与高危命令防护。",
      developerName: "wdx9413",
      category: "Coding",
      capabilities: ["L1/L2/L3 routing", "Dehydrated verify & 3-strike breaker", "Isolated L3 diff review"],
    },
    commands: [
      { name: "craft-verify", file: "craft-verify.mjs", entry: path.join(CAP_ROOT, "craft-super-code", "scripts", "craft-verify.mjs") },
      { name: "craft-review", file: "craft-review.mjs", entry: path.join(CAP_ROOT, "craft-super-code", "scripts", "craft-review.mjs") },
      { name: "craft-classify", file: "craft-classify.mjs", entry: path.join(CAP_ROOT, "craft-super-code", "scripts", "classify.mjs") },
    ],
    extraBundles: [
      { file: "bash-guard.mjs", entry: path.join(CAP_ROOT, "craft-super-code", "hooks", "bash-guard.mjs") },
      { dir: "scripts", file: "handoff.mjs", entry: path.join(CAP_ROOT, "craft-super-code", "scripts", "handoff.mjs") },
      { file: "pre-compact.mjs", entry: path.join(CAP_ROOT, "craft-super-code", "hooks", "pre-compact.mjs") },
    ],
    claudeHooks: {
      hooks: {
        PreToolUse: [{ matcher: "Bash|PowerShell", hooks: [{ type: "command", command: "node \"${CLAUDE_PLUGIN_ROOT}/bin/bash-guard.mjs\"", timeout: 10 }] }],
        PreCompact: [{ hooks: [{ type: "command", command: "node \"${CLAUDE_PLUGIN_ROOT}/bin/pre-compact.mjs\"", timeout: 15 }] }],
      },
    },
    codexHooks: {
      hooks: {
        PreToolUse: [{ matcher: "Bash|PowerShell", hooks: [{ type: "command", command: "node \"${PLUGIN_ROOT}/bin/bash-guard.mjs\" --host codex", timeout: 10 }] }],
        PreCompact: [{ hooks: [{ type: "command", command: "node \"${PLUGIN_ROOT}/bin/pre-compact.mjs\"", timeout: 15 }] }],
      },
    },
    antigravityHooks: {
      "craft-super-code-bash-guard": {
        PreToolUse: [
          {
            matcher: "run_command",
            hooks: [{ type: "command", command: "node ./bin/bash-guard.mjs --host antigravity", timeout: 10 }],
          },
        ],
      },
    },
    references: { "tiers.md": SUPER_CODE_TIERS_REF },
    skillDesc: "L1/L2/L3 engineering flow, dehydrated verification (craft-verify), 3-strike breaker, and L3 isolated diff review (craft-review). Trigger for code changes, fixes, refactors, or verification.",
    skillBody: `# craft-super-code

## Drive the task
- Establish scope and acceptance criteria. Keep analysis-only requests read-only.
- Before edits, check each target repository's branch, status, diff and worktree list. Honor a user-specified branch or path. Otherwise prefer an isolated Git worktree for development, reusing a matching one when available. Respect permissions and preserve unrelated changes. Never force a checkout.
- Run classification, implementation, project checks and tier-required review in each selected worktree. Verify actual commands. Auto-detection may run tests only. Report changed files, actual checks and remaining gaps. Commit, push or deploy only as authorized.

Invoke the bundled CLIs directly from this plugin's root (\`<plugin_root>\` is two directories above this \`SKILL.md\`, i.e. \`../../bin/\`; on Claude Code \`\${CLAUDE_PLUGIN_ROOT}/bin/\`; on Codex \`\${PLUGIN_ROOT}/bin/\`):

\`\`\`bash
node "<plugin_root>/bin/craft-classify.mjs" --files a.ts,b.ts --callers 6
node "<plugin_root>/bin/craft-verify.mjs" [--anti-gaming]
node "<plugin_root>/bin/craft-review.mjs" --req "<3-5 lines>"
\`\`\`

## Complexity Routing (Details in \`references/tiers.md\` when L2/L3)
- **L1** (<=2 files, no public signature/state/concurrency change): edit -> \`craft-verify.mjs\` -> done.
- **L2** (3-8 files or new independent API): <=15-line plan -> edit -> \`craft-verify.mjs\`.
- **L3** (>8 files or core state/concurrency/schema): concise design + rollback -> stepped edit -> \`craft-verify.mjs --anti-gaming\` -> mandatory \`craft-review.mjs\`.
- **Dynamic Escalation**: if \`craft-cb.mjs impact\` reports >5 callers, pause and escalate one tier.`,
  },
  {
    name: "craft-context",
    description: "Zero-LLM local memory, knowledge, experience, and notes recall/upsert CLI (craft-ctx) with 4 write redlines, consistency check, and auto-stale decay.",
    codexInterface: {
      displayName: "Craft Context",
      shortDescription: "零 LLM 跨会话记忆、知识、经验与目录注记统一入口（craft-ctx）。",
      longDescription: "双层存储（全局 + 仓库）、四条写入红线、查重合并（UPDATE/SUPERSEDE）、正负反馈自动降级 stale 与一致性校验。",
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
        UserPromptSubmit: [{ hooks: [{ type: "command", command: "node \"${CLAUDE_PLUGIN_ROOT}/bin/craft-ctx-hook.mjs\"", timeout: 5 }] }],
      },
    },
    codexHooks: {
      hooks: {
        UserPromptSubmit: [{ hooks: [{ type: "command", command: "node \"${PLUGIN_ROOT}/bin/craft-ctx-hook.mjs\"", timeout: 5 }] }],
      },
    },
    antigravityHooks: {
      "craft-context-recall": {
        PreInvocation: [
          { type: "command", command: "node ./bin/craft-ctx-hook.mjs antigravity", timeout: 5 },
        ],
      },
    },
    skillDesc: "Cross-session memory, knowledge, experience, and device/repo notes via craft-ctx. Recall top 2-3 notes at task start; upsert only verified non-static lessons after real troubleshooting.",
    skillBody: `# craft-context

Invoke the bundled CLI directly from this plugin's root (\`<plugin_root>\` is two directories above this \`SKILL.md\`, i.e. \`../../bin/craft-ctx.mjs\`; on Claude Code \`\${CLAUDE_PLUGIN_ROOT}/bin/craft-ctx.mjs\`; on Codex \`\${PLUGIN_ROOT}/bin/craft-ctx.mjs\`):

\`\`\`bash
node "<plugin_root>/bin/craft-ctx.mjs" <search|upsert|note|feedback|check|migrate> ...
\`\`\`

## Commands
- Task start: \`search "<keywords>" [--path <dir>]\` — zero-LLM BM25 + scope/path/scenario weighted recall (Top 2–3 active notes; auto-mounted via hook on Claude/Codex).
- After verified troubleshooting: \`upsert --member <memory|knowledge|experience|notes> --kind <fact|rule|decision|term|preference|procedure> --scope <global|team|local> --scope-tag <tag> --tags <a,b> --summary <...> --conclusion <...> --boundary <...> --verify <...> [--scenario KEY] --verified\` (when \`SIMILAR\` includes an \`active\` or \`stale\` note, re-run with \`--action update|supersede --target <id>\`).
- Device/dir/file notes: \`note --subject <device|directory|file> --path <p> --scope <global|team|local> --summary <...> --conclusion <...> --boundary <...> --verify <...> --verified\`.
- Self-evolution feedback & check: after \`craft-verify\` passes or fails when \`ctx_session\` notes were injected, run \`feedback --from-session --outcome <hit|fail>\` (or \`--id <id>\`; 2 consecutive fails auto-demote to \`stale\`); \`check\` (ontology conflict check); \`migrate --from ~/.craft_data --scope global\`.`,
  },
  {
    name: "craft-datasec",
    description: "Zero-dependency local sensitive text redaction hook for Claude Code, Codex, and Antigravity.",
    codexInterface: {
      displayName: "Craft DataSec",
      shortDescription: "零依赖本地敏感信息同步脱敏与拦截 Hook（三端统一）。",
      longDescription: "在工具调用前后同步检测手机号、邮箱、密钥、密码、JWT 与私钥，本地零外传，支持 Claude Code、Codex 与 Antigravity。",
      developerName: "wdx9413",
      category: "Security",
      capabilities: ["Pre/PostToolUse redaction", "Zero-dependency local rules", "Tri-host native hooks"],
    },
    commands: [{ name: "craft-datasec-hook", file: "hook.mjs", entry: path.join(CAP_ROOT, "craft-datasec", "cli.ts") }],
    claudeHooks: {
      hooks: {
        PreToolUse: [{ matcher: "*", hooks: [{ type: "command", command: "node \"${CLAUDE_PLUGIN_ROOT}/bin/hook.mjs\" claude PreToolUse", timeout: 30, onFailure: "block" }] }],
        PostToolUse: [{ matcher: "*", hooks: [{ type: "command", command: "node \"${CLAUDE_PLUGIN_ROOT}/bin/hook.mjs\" claude PostToolUse", timeout: 30, onFailure: "block" }] }],
        SessionEnd: [{ hooks: [{ type: "command", command: "node \"${CLAUDE_PLUGIN_ROOT}/bin/hook.mjs\" claude SessionEnd", timeout: 15 }] }],
      },
    },
    codexHooks: {
      hooks: {
        PreToolUse: [{ matcher: "*", hooks: [{ type: "command", command: "node \"${PLUGIN_ROOT}/bin/hook.mjs\" codex PreToolUse", timeout: 30 }] }],
        PostToolUse: [{ matcher: "*", hooks: [{ type: "command", command: "node \"${PLUGIN_ROOT}/bin/hook.mjs\" codex PostToolUse", timeout: 30 }] }],
        SessionEnd: [{ hooks: [{ type: "command", command: "node \"${PLUGIN_ROOT}/bin/hook.mjs\" codex SessionEnd", timeout: 15 }] }],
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
        Stop: [
          { type: "command", command: "node ./bin/hook.mjs antigravity Stop", timeout: 10 },
        ],
      },
    },
    skillDesc: "Local zero-dependency sensitive text redaction hook (craft-datasec).",
    skillBody: "# craft-datasec\n\nLocal synchronous redaction hook protecting outbound model prompts and durable context writes.",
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
    skillDesc: "Read-only token usage, cost estimates, and plugin trace health across Claude Code, Codex, and Antigravity via craft-usage.",
    skillBody: `# craft-usage

Invoke directly from this plugin's root (\`../../bin/craft-usage.mjs\`):

\`\`\`bash
node "<plugin_root>/bin/craft-usage.mjs" [summary] [--days 7] [--host all|claude|codex|antigravity] [--json]
node "<plugin_root>/bin/craft-usage.mjs" trace [--days 7] [--plugin all|craft-codebase|craft-super-code|craft-context|craft-datasec|craft-usage] [--json]
\`\`\``,
  },
];

export function buildAllCliPlugins(outRoot = OUT_ROOT) {
  fs.rmSync(outRoot, { recursive: true, force: true });
  fs.mkdirSync(outRoot, { recursive: true });
  const built = [];

  for (const plugin of PLUGINS) {
    const dir = path.join(outRoot, plugin.name);
    fs.mkdirSync(dir, { recursive: true });
    for (const cmd of plugin.commands) {
      bundleCli(cmd.entry, path.join(dir, "bin", cmd.file));
    }
    for (const extra of plugin.extraBundles ?? []) {
      bundleCli(extra.entry, path.join(dir, extra.dir ?? "bin", extra.file));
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
      commands: plugin.commands.map(({ name, file }) => ({ name, file })),
      hasHooks,
      hasCodexHooks,
      codexInterface: plugin.codexInterface,
    });
    writeSkill(dir, plugin.name, plugin.skillDesc, plugin.skillBody, plugin.references);
    built.push({ name: plugin.name, dir });
  }
  return built;
}

const invokedDirectly = Boolean(process.argv[1]) && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (invokedDirectly) {
  const built = buildAllCliPlugins();
  for (const item of built) console.log(`BUILT | ${item.name} -> ${item.dir}`);
}
