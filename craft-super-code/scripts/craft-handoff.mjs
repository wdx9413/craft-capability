#!/usr/bin/env node
// Manual rollover prepares an isolated snapshot. Only explicit --launch may call Antigravity.
import { automaticPlan } from './lib/rollover-policy.mjs';
import { sessionWorkspace, inventory, issue, accept, ticketStatus, bindDestination, rolloverPath } from './lib/rollover.mjs';
import { randomUUID } from 'node:crypto';
import { atomic, digest } from './lib/worktree-snapshot.mjs';
import { currentTaskId, registry, checkOwner } from './lib/continuity.mjs';
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { recordTrace } from "craft-common-base/trace";
import { main as legacyHandoffMain, collectSnapshot, VALID_REASONS } from './handoff.mjs';

import { readTaskState } from './lib/task-state.mjs';
import { handoffChecks, updateBrief } from './lib/task-brief.mjs';
import { resolveProjectAnchor } from '../../shared/project-anchor.mjs';
import { buildAllResumeCommands } from '../../shared/host-adapter.mjs';
import { Sanitizer, EXTENDED_RULES } from '@craft/capability-datasec/rules';

const PASSTHROUGH_COMMANDS = new Set(["generate", "validate", "resume", "clear"]);
const VALID_HOSTS = new Set(["auto", "antigravity", "claude", "codex", "human"]);
const HUMAN_HOST = "human";
// What the person who takes over does themselves, in order. Nothing here hands
// the work back to an agent: a human handoff exists because an agent must not
// or will not do this step.
const HUMAN_MANUAL_STEPS = Object.freeze([
  "先只读核对：git status / git diff / 当前分支与 HEAD，确认与清单一致，旧验证结果不代表当前差异。",
  "核对授权边界：确认清单里写明的已授权与未授权动作（如仅本地修改、未授权提交与推送）。需要新增授权时由本人显式给出，不从交接文本推定。",
  "如阻断原因是凭据或权限类（凭据使用、身份、推送发布等）：由本人确认该凭据确已授权本项目使用，再执行对应步骤；agent 不得代为放行。",
  "完成写入后运行清单里的验证命令，记录实际结果；未运行的检查如实标注未验证。",
  "写 handoffs/<task-id>.md（Done / Changed / Checks / Open / Pointers），按 recordDoneArgv 回填状态。",
]);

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
      ? porcelain.split(/\r?\n/u).filter((l) => l.length >= 4 && !/^(?:\.craft|\.super-code|\.tmp\/craft)\//u.test(l.slice(3).trim())).length
      : 0;
    return { repo: name, exists: true, branch, head, dirty, ...handoffChecks(dir) };
  });
}

export function parseRolloverArgs(argv) {
  const args = {
    root: process.cwd(),
    reason: 'manual',
    host: "auto",
    fromSession: "",
    repos: [],
    title: "",
    model: "",
    tags: [],
    archiveSource: false,
    data: null,
    markdown: null,
    markdownFile: null,
    focus: "",
    skills: [],
    dryRun: false,
    json: false,
    help: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--root") args.root = argv[++i];
    else if (arg === "--workspace") args.workspace = argv[++i];
    else if (arg === "--status") args.status = argv[++i] || "invalid";
    else if (arg === '--bind') args.bind = argv[++i] || 'invalid';
    else if (arg === '--destination') args.destination = argv[++i];
    else if (arg === '--confirm-user') args.confirmUser = true;
    else if (arg === "--accept") args.accept = argv[++i] || 'invalid';
    else if (arg === '--automatic') args.automatic = true;
    else if (arg === "--reason") args.reason = argv[++i];
    else if (arg === "--host") args.host = argv[++i] || "";
    else if (arg === "--from-session") args.fromSession = argv[++i] || "";
    else if (arg === "--repos") args.repos = String(argv[++i] || "").split(",").map((s) => s.trim()).filter(Boolean);
    else if (arg === "--title") args.title = argv[++i];
    else if (arg === "--model") args.model = argv[++i];
    else if (arg === "--tags") args.tags = String(argv[++i] || "").split(",").map((s) => s.trim()).filter(Boolean);
    else if (arg === '--launch') args.launch = true;
    else if (arg === "--archive-source") args.archiveSource = true;
    else if (arg === "--data") args.data = argv[++i];
    else if (arg === "--markdown") args.markdown = argv[++i];
    else if (arg === "--markdown-file") args.markdownFile = argv[++i];
    else if (arg === "--focus") args.focus = argv[++i] || "";
    else if (arg === "--skills") args.skills = String(argv[++i] || "").split(",").map((s) => s.trim()).filter(Boolean);
    else if (arg === "--dry-run") args.dryRun = true;
    else if (arg === "--json") args.json = true;
    else if (arg === "--help" || arg === "-h") args.help = true;
    else throw new Error(`unknown option: ${arg}`);
  }
  if (!VALID_REASONS.includes(args.reason)) throw Error('Invalid --reason');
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
  lines.push('交接只作参考，先读磁盘最新文件和 git diff，核对任务、HEAD、租约与授权。旧验证结果不代表当前差异已通过。无冲突再按下一步（Next）推进。');
  return lines.join("\n");
}

function shellQuoteSingle(text) {
  return `'${String(text).replace(/'/gu, "'\"'\"'")}'`;
}

export function buildResumeCommands(promptText, model = "") {
  return buildAllResumeCommands(promptText, model);
}

function buildRichMarkdownHandoff({ root, snapshot, multiRepo, focus, skills, markdown }) {
  const sanitizer = new Sanitizer(EXTENDED_RULES, (name) => `[REDACTED_${name.toUpperCase()}]`);
  const nowIso = new Date().toISOString();
  const headerLines = [
    "# 会话交接清单",
    "",
    `> **生成时间**：${nowIso}（本地快照仅反映生成时刻状态；磁盘代码、分支或验证结果可能已变化，动手前请先核对 \`git status\` / \`git diff\` 与最新文件。）`,
    `- **工作区**：\`${root}\` | **分支**：\`${snapshot.branch}\` | **HEAD**：\`${snapshot.head}\` | **模式**：\`${snapshot.mode}\``,
  ];
  if (multiRepo.length > 0) {
    headerLines.push(`- **多仓状态**：${multiRepo.map((r) => `\`${r.repo}\`(${r.branch || "?"}@${r.head || "?"}, dirty=${r.dirty}, verify=${r.verify}, cov=${r.coverage}, review=${r.review})`).join("；")}`);
  }
  if (focus) headerLines.push(`- **下轮聚焦**：${sanitizer.text(focus).trim()}`);
  if (skills.length > 0) headerLines.push(`- **建议技能**：${skills.map((s) => `\`${s}\``).join("、")}`);
  const body = sanitizer.text(String(markdown || "")).trim();
  if (!body) throw Error("Markdown handoff body is empty");
  if (body.length > 32_000) throw Error("Markdown handoff exceeds 32000 chars; reference files/commits instead of pasting raw code");
  return `${headerLines.join("\n")}\n\n${body}\n`;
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
  if (!fs.existsSync(root) || !fs.statSync(root).isDirectory()) {
    return { exitCode: 2, ok: false, message: 'Invalid workspace' };
  }
  let targetHost = hostPref;
  if (targetHost === 'auto') {
    targetHost = 'claude';
    if (env.ANTIGRAVITY_CONVERSATION_ID || env.ANTIGRAVITY_LS_ADDRESS) targetHost = 'antigravity';
    if (env.CODEX_THREAD_ID) targetHost = 'codex';
  }
  const sourceSession = options.fromSession || env.SC_SESSION_ID ||
    ({ codex: env.CODEX_THREAD_ID, claude: env.CLAUDE_SESSION_ID, antigravity: env.ANTIGRAVITY_CONVERSATION_ID })[targetHost] || '';
  if (!/^[a-zA-Z0-9_.:-]{0,128}$/u.test(sourceSession)) throw Error('Invalid session ID');
  if (targetHost === HUMAN_HOST) {
    // A person takes over: nothing is launched and no model is chosen, so these options have no meaning.
    if (options.launch) throw Error('--launch cannot start a human takeover; the person runs the checklist themselves');
    if (options.model) throw Error('--model is not applicable to a human takeover');
  }
  if ([options.bind,options.accept,options.status].filter(Boolean).length>1 ||
      (options.bind || options.accept || options.status) && (options.launch || options.automatic || options.dryRun))
    throw Error('Invalid accept mode or ticket operation');
  if (options.bind) return bindDestination(env,options.bind,options.destination,options.confirmUser);
  if (options.status) return ticketStatus(env, options.status);
  if (options.accept) {
    if (options.dryRun || options.brief) throw Error('Invalid accept mode');
    return accept(env, options.accept, root, sourceSession, targetHost);
  }
  const data = JSON.parse(options.data || '{}');
  if (!data || typeof data !== 'object' || Array.isArray(data)) throw Error('Expected --data JSON object');
  const list = value => (value == null ? [] : [value].flat());
  if (data.done || data.completed || data.verified) {
    data.done = [...list(data.done ?? data.completed), ...list(data.verified)];
  }
  if (options.focus && !data.focus) data.focus = [options.focus];
  if (options.skills?.length && !data.skills) data.skills = options.skills;
  data.decided ??= data.decisions;
  data.dead_ends ??= data.deadEnds;
  if (data.generated_at && Number.isNaN(Date.parse(data.generated_at))) throw Error('Invalid generated_at');
  const snapshot = collectSnapshot(root);
  const state = readTaskState(root, { taskId: env.SC_TASK_ID });
  if (options.brief && !sourceSession) throw Error('Brief requires --from-session ID');
  const taskId = currentTaskId(root, snapshot.branch);
  const managed = taskId && registry(root).find(t => t.taskId === taskId);
  if (managed?.lease) {
    if (!sourceSession) throw Error('Managed lease requires --from-session ID');
    checkOwner(root, sourceSession);
  }
  const rawMarkdown = options.markdownFile
    ? fs.readFileSync(path.resolve(root, options.markdownFile), "utf8")
    : options.markdown;
  let content;
  let briefPath;
  if (rawMarkdown) {
    content = buildRichMarkdownHandoff({
      root,
      snapshot,
      multiRepo,
      focus: options.focus || (Array.isArray(data.focus) ? data.focus[0] : data.focus) || "",
      skills: options.skills?.length ? options.skills : list(data.skills),
      markdown: rawMarkdown,
    });
    briefPath = null;
  } else {
    const briefRes = updateBrief({ root,
      session: sourceSession,
      env,
      state,
      snapshot,
      managed,
      data,
      save: options.brief && Boolean(options.data) && !options.dryRun });
    content = briefRes.content;
    briefPath = briefRes.file;
    if (multiRepo.length > 0 && !options.brief) {
      const repoLine = multiRepo.map((r) => `- ${r.repo}: branch=${r.branch || "?"} head=${r.head || "?"} dirty=${r.dirty} verify=${r.verify} cov=${r.coverage} review=${r.review}`).join("\n");
      content = `${content}\n## 多仓状态\n${repoLine}\n`;
    }
  }
  if (options.brief) return { exitCode: 0, ok: true, content, briefPath };
  const workspaceRoot = fs.realpathSync(options.workspace || sessionWorkspace(env, sourceSession, root));
  const activeRoot = fs.realpathSync(root);
  const roots = fs.existsSync(path.join(root, '.git')) ? [root] : [];
  for (const name of options.repos || []) roots.push(path.resolve(root, name));
  const repositories = options.dryRun ? [] : inventory(roots, sourceSession);
  const observed = repositories.filter(r => r.readOnlyLease);
  if (observed.some(r => r.root === activeRoot)) throw Error('Lease changed: reclaim the active task before handoff');
  const scope = digest(JSON.stringify([workspaceRoot, activeRoot, taskId, state.taskId, sourceSession])).slice(0, 24);
  const ticket = randomUUID();
  const handoffDir = path.join(resolveProjectAnchor(workspaceRoot).worktreeDir, "handoff", scope);
  const relPath = rolloverPath(workspaceRoot, path.join(handoffDir, `${ticket}.md`));
  const hasLease = Boolean(taskId || repositories.some(r => r.taskId || r.readOnlyLease));
  const currentHost = env.CODEX_THREAD_ID ? 'codex' : env.ANTIGRAVITY_CONVERSATION_ID ? 'antigravity' :
    env.CLAUDE_SESSION_ID ? 'claude' : undefined;
  const owner = {codex:env.CODEX_THREAD_ID,claude:env.CLAUDE_SESSION_ID,antigravity:env.ANTIGRAVITY_CONVERSATION_ID}[targetHost];
  const hasGoal = typeof data.goal === 'string' && data.goal.trim();
  const hasNext = list(data.next).some(step=>typeof step === 'string' && step.trim());
  const progress = hasGoal && hasNext ? digest(JSON.stringify([data.done ?? [],repositories.map(r=>[r.headSha,r.diff])])) : '';
  const plan = options.automatic && automaticPlan(env,activeRoot,sourceSession,state.taskId || taskId,progress);
  if (plan && (plan.mode === 'off' || plan.mode === 'suggest')) {
    return {exitCode:0,ok:true,mode:plan.mode,reason:plan.reason};
  }
  if (plan && (options.archiveSource || options.model || targetHost === HUMAN_HOST || currentHost !== targetHost || owner !== sourceSession ||
      !hasGoal || !hasNext || options.markdown || options.markdownFile ||
      state.stale || state.task?.deliveryStatus === 'completed' || state.task?.action === 'READY' ||
      data.busy || data.awaitingApproval || data.finished || data.fresh || observed.length)) {
    return {exitCode:0,ok:true,mode:'deferred',reason:'unsafe_or_unavailable'};
  }
  const chain = plan?.mode === 'auto' ? plan : undefined;
  let promptText = hasLease
    ? buildRolloverPrompt(relPath, sourceSession) +
      `\n先只读检查。使用 craft-rollover 在原工作区执行 craft-handoff rollover --accept ${ticket} --from-session 新会话实际ID --json。成功后按返回的 activeRoot 和 repositories 复核并继续，失败停止写入。交接不增加授权。`
    : buildRolloverPrompt(relPath, sourceSession);
  if (observed.length) {
    const notice = '\n返回列表中带 readOnlyLease 的子仓仅供只读核对，未移交旧任务，不可续写。';
    promptText += notice;
    content += notice + '\n';
  }
  if (plan) {
    promptText = '只读开始。请在原工作区用 craft-handoff rollover --accept '+ticket+
      ' --host '+targetHost+' --from-session 当前真实会话ID --json 接管。如启动回执尚未绑定，短暂等待后重试一次，仍失败停止。后续工具沿用返回的 contextTaskId 作 --task。按返回的 handoffPath 读取交接，核对 activeRoot、分支、差异和授权，复用证据后继续 Next。交接不增加授权。';
  }
  const forHuman = targetHost === HUMAN_HOST;
  const resumeCommands = forHuman ? {} : buildResumeCommands(promptText, options.model);
  const prefix = 'cd ' + shellQuoteSingle(workspaceRoot) + ' && SC_HANDOFF_FILE=' + shellQuoteSingle(relPath) + ' ';
  for (const key of Object.keys(resumeCommands)) resumeCommands[key] = prefix + resumeCommands[key];
  const manualSteps = forHuman ? [...HUMAN_MANUAL_STEPS] : undefined;
  if (forHuman) {
    content += `\n## 人工接管\n\n本任务由用户本人接手，不转交任何 agent。阻断原因属于凭据或权限类时，只能由本人确认后继续。\n\n${HUMAN_MANUAL_STEPS.map((step, i) => `${i + 1}. ${step}`).join('\n')}\n`;
    promptText = `请先读取 ${relPath} 交接清单，按「人工接管」一节逐条执行。本任务由用户本人接手，不转交任何 agent。`;
  }
  const title = options.title || `Handoff rollover (${path.basename(root)})`;
  const lsAddress = env.ANTIGRAVITY_LS_ADDRESS || "";
  const csrfToken = env.ANTIGRAVITY_CSRF_TOKEN || "";
  const projectId = env.ANTIGRAVITY_PROJECT_ID || "";
  const antigravityReady = Boolean(lsAddress && csrfToken);

  if (options.dryRun) {
    recordTrace({ plugin: "craft-super-code", cmd: "handoff-rollover", outcome: "ok", durationMs: performance.now() - started, repoRoot: root, metrics: { mode: "dry_run", antigravity_ready: antigravityReady, repos: multiRepo.length } }, { env });
    return { exitCode: 0, ok: true, mode: "dry_run", handoffPath: relPath, sourceSession, title, prompt: promptText, antigravityReady, resumeCommands, ...(manualSteps ? { targetHost, manualSteps } : {}), ...(multiRepo.length > 0 ? { multiRepo } : {}) };
  }

  fs.mkdirSync(handoffDir, { recursive: true, mode: 0o700 });
  const file = relPath;
  atomic(file, content);
  if (fs.readFileSync(file, 'utf8') !== content) throw Error('Handoff readback failed');
  const context = { title, workspaceRoot, activeRoot, repositories, ticket,
    contextTaskId:state.taskId || taskId || undefined,
    ...(plan && {targetHost,chain,policy:plan.mode,reason:plan.reason,
      action:chain && targetHost === 'codex' ? 'request_native_thread' : 'confirm',
      choices:['换个会话继续','继续当前会话','查看交接详情']}) };
  issue(env, ticket, { ...context, targetHost, sourceSession, handoffPath: relPath, hash: digest(content) });
  if (chain && targetHost === 'codex' && deps.createThread && options.launch) {
    try {
      const result = await deps.createThread({title,prompt:promptText});
      if (!result?.id) throw Error('No thread receipt');
      return {...context,...bindDestination(env,ticket,result.id)};
    } catch {
      return {exitCode:1,ok:false,mode:'launch_unknown',ticket,message:'Check --status before retrying'};
    }
  }
  if (options.launch && (!plan || chain) && targetHost === 'antigravity' && antigravityReady && !hasLease) {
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
      const response = await res.json();
      const conversationId = response?.conversation?.id || response?.conversation?.conversationId || '';
      if (!conversationId) throw Error('Missing conversation ID');
      const conversationLink = `conversation://${conversationId}`;
      if (chain) return {...context,...bindDestination(env,ticket,conversationId,true)};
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
      return { exitCode: 0, ok: true, mode: "antigravity_created", ...context, handoffPath: relPath, sourceSession, sourceArchived, conversationId, conversationLink, prompt: promptText, resumeCommands };
    } catch (err) {
      if (chain) return {exitCode:1,ok:false,mode:'launch_unknown',ticket,message:'Check --status before retrying'};
      const fallbackReason = err instanceof Error ? err.message : String(err);
      recordTrace({ plugin: "craft-super-code", cmd: "handoff-rollover", host: "antigravity", outcome: "skipped", durationMs: performance.now() - started, repoRoot: root, metrics: { mode: "manual_resume", fallback: fallbackReason } }, { env });
      return { exitCode: 0, ok: true, mode: 'manual_resume', ...context, targetHost, command: resumeCommands[targetHost], handoffPath: relPath, sourceSession, fallbackReason, prompt: promptText, resumeCommands };
    }
  }

  recordTrace({ plugin: "craft-super-code", cmd: "handoff-rollover", host: targetHost, outcome: "ok", durationMs: performance.now() - started, repoRoot: root, metrics: { mode: forHuman ? 'human_takeover' : plan ? 'prepared' : 'manual_resume', target_host: targetHost } }, { env });
  return {
    exitCode: 0,
    ok: true,
    mode: forHuman ? 'human_takeover' : plan ? 'prepared' : 'manual_resume',
    ...context,
    targetHost,
    command: resumeCommands[targetHost],
    handoffPath: relPath,
    sourceSession,
    prompt: promptText,
    resumeCommands,
    ...(manualSteps ? { manualSteps } : {}),
  };
}

const HOST_USAGE = "[--host auto|antigravity|claude|codex|human]";

export async function main(argv = process.argv.slice(2), deps = {}) {
  const [cmd, ...rest] = argv;
  if (!cmd || cmd === "--help" || cmd === "-h") {
    process.stdout.write(`Usage: craft-handoff <generate|validate|resume|clear|brief|rollover> [--root DIR] [--workspace DIR] [--accept TICKET|--status TICKET|--bind TICKET --destination ID [--confirm-user]] [--automatic] [--reason REASON] ${HOST_USAGE} [--from-session ID] [--title TEXT] [--model MODEL] [--data JSON] [--launch] [--dry-run] [--json]\n`);
    return 0;
  }
  if (PASSTHROUGH_COMMANDS.has(cmd)) {
    return legacyHandoffMain(argv);
  }
  if (cmd !== 'rollover' && cmd !== 'brief') {
    process.stderr.write(`craft-handoff: unknown command: ${cmd}\n`);
    return 2;
  }
  let options;
  try {
    options = parseRolloverArgs(rest);
    options.brief = cmd === 'brief';
  } catch (err) {
    process.stderr.write(`craft-handoff: ${err.message}\n`);
    return 2;
  }
  if (options.help) {
    process.stdout.write(`Usage: craft-handoff rollover [--root DIR] [--workspace DIR] [--accept TICKET|--status TICKET|--bind TICKET --destination ID [--confirm-user]] [--automatic] [--reason manual] ${HOST_USAGE} [--from-session ID] [--title TEXT] [--model MODEL] [--data JSON] [--launch] [--dry-run] [--json]\n`);
    return 0;
  }
  let result;
  try {
    result = await runRollover(options, deps);
  } catch (error) {
    result = { exitCode: 2, ok: false, message: error.message };
  }
  if (options.json) {
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  } else if (!result.ok) {
    process.stderr.write(result.message + '\n');
  } else if (options.accept || options.status || options.automatic) {
    process.stdout.write(JSON.stringify(result) + "\n");
  } else if (options.brief) {
    process.stdout.write(result.content);
  } else if (result.mode === "antigravity_created") {
    process.stdout.write(`ROLLOVER_STARTED | conversation=${result.conversationId} | handoff=${result.handoffPath}\n`);
  } else if (result.mode === "human_takeover") {
    process.stdout.write(`ROLLOVER_READY | mode=human_takeover | handoff=${result.handoffPath}\n本任务由用户本人接手，未生成任何 agent 启动命令。\n人工步骤：\n${result.manualSteps.map((step, i) => `${i + 1}. ${step}`).join('\n')}\n`);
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
