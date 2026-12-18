#!/usr/bin/env node
/**
 * craft-handoff — Cross-session handoff & same-workspace conversation rollover CLI.
 *
 * Delegates `generate | validate | resume | clear` to `handoff.mjs`, and adds
 * `rollover` to atomically generate+validate `.scratch/super-code-handoff/handoff.md`
 * with source-session linkage and:
 *   - Antigravity: directly spawn a fresh same-workspace conversation via local
 *     `ConversationService/CreateConversation` (or print `agy -i ...` command).
 *   - Claude Code: emit ready-to-run `claude "..."` fresh-session command.
 *   - Codex: emit ready-to-run `codex "..."` fresh-session command.
 */
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { recordTrace } from "craft-common-base/trace";
import { main as legacyHandoffMain, readActiveHandoff } from "./handoff.mjs";

const PASSTHROUGH_COMMANDS = new Set(["generate", "validate", "resume", "clear"]);
const VALID_HOSTS = new Set(["auto", "antigravity", "claude", "codex"]);

function readJsonQuiet(file) {
  if (!fs.existsSync(file)) return null;
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return null;
  }
}

/** Collect branch/HEAD/dirty & latest verify/coverage/review gate verdicts across multiple repos. */
export function collectMultiRepoSummary(root, repoNames) {
  return repoNames.map((name) => {
    const dir = path.isAbsolute(name) ? name : path.resolve(root, name);
    if (!fs.existsSync(dir)) return { repo: name, exists: false, branch: "", head: "", dirty: 0, verify: "missing", coverage: "missing", review: "missing" };
    const git = (args) => {
      const r = spawnSync("git", args, { cwd: dir, encoding: "utf8", timeout: 3_000, windowsHide: true });
      return r.status === 0 ? r.stdout.trim() : "";
    };
    const branch = git(["branch", "--show-current"]);
    const head = git(["rev-parse", "--short", "HEAD"]);
    const porcelain = git(["status", "--porcelain"]);
    const dirty = porcelain
      ? porcelain.split(/\r?\n/u).filter((l) => l.length >= 4 && !/^(?:\.craft|\.super-code|\.scratch)\//u.test(l.slice(3).trim())).length
      : 0;
    const tmp = path.join(dir, ".craft", "tmp");
    const v = readJsonQuiet(path.join(tmp, "verify-last.json"));
    const c = readJsonQuiet(path.join(tmp, "coverage-last.json"));
    const rv = readJsonQuiet(path.join(tmp, "review-last.json"));
    return {
      repo: name,
      exists: true,
      branch,
      head,
      dirty,
      verify: v ? (v.ok ? "PASS" : `FAIL(${v.exitCode})`) : "none",
      coverage: c ? (c.ok ? "PASS" : "FAIL") : "none",
      review: rv?.verdict || "none",
    };
  });
}

export function parseRolloverArgs(argv) {
  const args = {
    root: process.cwd(),
    reason: "context-threshold",
    host: "auto",
    fromSession: "",
    repos: [],
    title: "",
    model: "",
    tags: [],
    archiveSource: false,
    data: null,
    dryRun: false,
    json: false,
    help: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--root") args.root = argv[++i];
    else if (arg === "--reason") args.reason = argv[++i];
    else if (arg === "--host") args.host = argv[++i] || "";
    else if (arg === "--from-session") args.fromSession = argv[++i] || "";
    else if (arg === "--repos") args.repos = String(argv[++i] || "").split(",").map((s) => s.trim()).filter(Boolean);
    else if (arg === "--title") args.title = argv[++i];
    else if (arg === "--model") args.model = argv[++i];
    else if (arg === "--tags") args.tags = String(argv[++i] || "").split(",").map((s) => s.trim()).filter(Boolean);
    else if (arg === "--archive-source") args.archiveSource = true;
    else if (arg === "--data") args.data = argv[++i];
    else if (arg === "--dry-run") args.dryRun = true;
    else if (arg === "--json") args.json = true;
    else if (arg === "--help" || arg === "-h") args.help = true;
    else throw new Error(`unknown option: ${arg}`);
  }
  if (!VALID_HOSTS.has(args.host)) throw new Error(`invalid --host: ${args.host}`);
  return args;
}

export function buildRolloverPrompt(relPath, sourceSession = "") {
  const lines = [
    `请先读取 ${relPath} 交接清单，核对当前分支、工作区状态和已验证产物，不要重复已完成工作。`,
  ];
  if (sourceSession) {
    lines.push(`来源会话引用：${sourceSession}`);
  }
  lines.push("核对无误后沿交接清单的 Next 第一项继续推进；完成后运行 craft-handoff.mjs clear 归档交接清单。");
  return lines.join("\n");
}

function shellQuoteSingle(text) {
  return `'${String(text).replace(/'/gu, "'\"'\"'")}'`;
}

export function buildResumeCommands(promptText, model = "") {
  const oneLine = promptText.replace(/\n+/gu, " ");
  const quoted = shellQuoteSingle(oneLine);
  const agModel = model ? ` --model ${shellQuoteSingle(model)}` : "";
  const clModel = model ? ` --model ${shellQuoteSingle(model)}` : "";
  const cxModel = model ? ` -m ${shellQuoteSingle(model)}` : "";
  return {
    antigravity: `agy${agModel} -i ${quoted}`,
    claude: `claude${clModel} ${quoted}`,
    codex: `codex${cxModel} ${quoted}`,
  };
}

export async function runRollover(options, deps = {}) {
  const started = performance.now();
  const root = path.resolve(options.root);
  const env = deps.env || process.env;
  const fetchFn = deps.fetch || fetch;
  const hostPref = options.host || "auto";

  const multiRepo = Array.isArray(options.repos) && options.repos.length > 0
    ? collectMultiRepoSummary(root, options.repos)
    : [];
  let dataArg = options.data;
  if (multiRepo.length > 0) {
    const baseData = options.data ? JSON.parse(options.data) : {};
    const tableLines = multiRepo.map((r) => `${r.repo}: branch=${r.branch || "?"} head=${r.head || "?"} dirty=${r.dirty} verify=${r.verify} cov=${r.coverage} review=${r.review}`);
    baseData.verified = [...(Array.isArray(baseData.verified) ? baseData.verified : []), ...tableLines];
    dataArg = JSON.stringify(baseData);
  }
  const genArgs = ["generate", "--root", root, "--reason", options.reason, "--json"];
  if (dataArg) genArgs.push("--data", dataArg);
  const genCode = legacyHandoffMain(genArgs);
  if (genCode !== 0) {
    return { exitCode: genCode, ok: false, mode: "error", message: "failed to generate handoff" };
  }

  const active = readActiveHandoff(root);
  const relPath = path.relative(root, active.filePath).replace(/\\/gu, "/");
  const sourceSession = options.fromSession || env.ANTIGRAVITY_CONVERSATION_ID || env.CLAUDE_SESSION_ID || env.CODEX_THREAD_ID || "";
  const promptText = buildRolloverPrompt(relPath, sourceSession);
  const resumeCommands = buildResumeCommands(promptText, options.model);
  const title = options.title || `Handoff rollover (${path.basename(root)})`;
  const lsAddress = env.ANTIGRAVITY_LS_ADDRESS || "";
  const csrfToken = env.ANTIGRAVITY_CSRF_TOKEN || "";
  const projectId = env.ANTIGRAVITY_PROJECT_ID || "";
  const antigravityReady = Boolean(lsAddress && csrfToken);

  if (options.dryRun) {
    recordTrace({ plugin: "craft-super-code", cmd: "handoff-rollover", outcome: "ok", durationMs: performance.now() - started, repoRoot: root, metrics: { mode: "dry_run", antigravity_ready: antigravityReady, repos: multiRepo.length } }, { env });
    return { exitCode: 0, ok: true, mode: "dry_run", handoffPath: relPath, sourceSession, title, prompt: promptText, antigravityReady, resumeCommands, ...(multiRepo.length > 0 ? { multiRepo } : {}) };
  }

  if ((hostPref === "auto" || hostPref === "antigravity") && antigravityReady) {
    const mergedTags = [...new Set(["handoff-rollover", ...(Array.isArray(options.tags) ? options.tags : [])])];
    const body = {
      title,
      tags: mergedTags,
      prompt: [{ text: promptText }],
      ...(projectId ? { projectId } : {}),
      ...(options.model ? { model: options.model } : {}),
    };
    try {
      const res = await fetchFn(`http://${lsAddress}/product.v1.ConversationService/CreateConversation`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Connect-Protocol-Version": "1",
          "x-antigravity-csrf-token": csrfToken,
        },
        body: JSON.stringify(body),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = await res.json();
      const conversationId = data?.conversation?.id || data?.conversation?.conversationId || "";
      const conversationLink = conversationId ? `conversation://${conversationId}` : "";
      let sourceArchived = false;
      if (options.archiveSource && sourceSession) {
        try {
          const arch = await fetchFn(`http://${lsAddress}/product.v1.ConversationService/UpdateConversation`, {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              "Connect-Protocol-Version": "1",
              "x-antigravity-csrf-token": csrfToken,
            },
            body: JSON.stringify({ conversationId: sourceSession, annotations: { archived: true, tags: ["rolled-over"] } }),
          });
          sourceArchived = Boolean(arch?.ok);
        } catch {
          sourceArchived = false;
        }
      }
      recordTrace({ plugin: "craft-super-code", cmd: "handoff-rollover", host: "antigravity", outcome: "ok", durationMs: performance.now() - started, repoRoot: root, metrics: { mode: "antigravity_created", conversation_id: conversationId, source_archived: sourceArchived } }, { env });
      return { exitCode: 0, ok: true, mode: "antigravity_created", handoffPath: relPath, sourceSession, sourceArchived, conversationId, conversationLink, title, prompt: promptText, resumeCommands };
    } catch (err) {
      const fallbackReason = err instanceof Error ? err.message : String(err);
      recordTrace({ plugin: "craft-super-code", cmd: "handoff-rollover", host: "antigravity", outcome: "skipped", durationMs: performance.now() - started, repoRoot: root, metrics: { mode: "manual_resume", fallback: fallbackReason } }, { env });
      return { exitCode: 0, ok: true, mode: "manual_resume", handoffPath: relPath, sourceSession, fallbackReason, prompt: promptText, resumeCommands };
    }
  }

  const targetHost = hostPref === "auto" ? (env.CODEX_THREAD_ID ? "codex" : "claude") : hostPref;
  recordTrace({ plugin: "craft-super-code", cmd: "handoff-rollover", host: targetHost, outcome: "ok", durationMs: performance.now() - started, repoRoot: root, metrics: { mode: "manual_resume", target_host: targetHost } }, { env });
  return {
    exitCode: 0,
    ok: true,
    mode: "manual_resume",
    targetHost,
    command: resumeCommands[targetHost],
    handoffPath: relPath,
    sourceSession,
    prompt: promptText,
    resumeCommands,
  };
}

export async function main(argv = process.argv.slice(2), deps = {}) {
  const [cmd, ...rest] = argv;
  if (!cmd || cmd === "--help" || cmd === "-h") {
    process.stdout.write("Usage: craft-handoff <generate|validate|resume|clear|rollover> [--root DIR] [--reason REASON] [--host auto|antigravity|claude|codex] [--from-session ID] [--title TEXT] [--model MODEL] [--data JSON] [--dry-run] [--json]\n");
    return 0;
  }
  if (PASSTHROUGH_COMMANDS.has(cmd)) {
    return legacyHandoffMain(argv);
  }
  if (cmd !== "rollover") {
    process.stderr.write(`craft-handoff: unknown command: ${cmd}\n`);
    return 2;
  }
  let options;
  try {
    options = parseRolloverArgs(rest);
  } catch (err) {
    process.stderr.write(`craft-handoff: ${err.message}\n`);
    return 2;
  }
  if (options.help) {
    process.stdout.write("Usage: craft-handoff rollover [--root DIR] [--reason context-threshold] [--host auto|antigravity|claude|codex] [--from-session ID] [--title TEXT] [--model MODEL] [--data JSON] [--dry-run] [--json]\n");
    return 0;
  }
  const result = await runRollover(options, deps);
  if (options.json) {
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  } else if (result.mode === "antigravity_created") {
    process.stdout.write(`ROLLOVER_STARTED | conversation=${result.conversationId} | handoff=${result.handoffPath}\n`);
  } else {
    const cmdLine = result.command ? `\nRun: ${result.command}` : "";
    process.stdout.write(`ROLLOVER_READY | mode=${result.mode} | handoff=${result.handoffPath}${cmdLine}\n${result.prompt}\n`);
  }
  return result.exitCode;
}

const invokedDirectly =
  Boolean(process.argv[1])
  && fs.existsSync(process.argv[1])
  && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)
  && path.basename(process.argv[1]) === "craft-handoff.mjs";
if (invokedDirectly) {
  process.exitCode = await main();
}
