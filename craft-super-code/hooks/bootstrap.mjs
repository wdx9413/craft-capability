#!/usr/bin/env node
/**
 * Super Code bootstrap hook (SessionStart: compact + 常规启动)。
 *
 * Why this exists: SKILL.md bodies are loaded into the conversation when a
 * skill is triggered. After a context compaction those bodies can be dropped,
 * and the agent silently stops following the flow. The skill *list* stays in
 * the system prompt, so routing still works — what is lost is the reminder
 * that this pack has gates at all.
 *
 * 常规启动时，如果工作区有活动交接清单（scripts/handoff.mjs 生成），
 * 注入续作指针；没有则不输出额外上下文，避免给不用 Super Code 的会话
 * 增加成本。压缩后仍注入固定路由提醒 + 续作指针（如有）。
 *
 * 输出：一条 additionalContext；失败 fail-open 且静默。
 */

import { existsSync, readFileSync, lstatSync } from "node:fs";
import { safePath } from '../scripts/lib/tool-cli.mjs';
import { readIndexedHandoff } from '../scripts/handoff.mjs';
import { wrapUntrustedBlock, wrapUntrustedDocument } from "../../shared/untrusted.mjs";

const BASE_MESSAGE =
  "Super Code is installed. Route with /super-code; stages: sc-classify, sc-grill, " +
  'sc-model, sc-requirements, sc-plan, sc-tdd, sc-review, sc-retro, sc-learn. ' +
  'Auto is default within authorized scope (pause on ambiguity); manual waits for plan and acceptance. Both respect authorization. ' +
  'Follow the current delivery plan and verify each acceptance scenario.';

function emit(payload) {
  try {
    process.stdout.write(`${JSON.stringify(payload)}\n`);
  } catch {
    // stdout closed: nothing useful to do
  }
}

function readInput(argv) {
  const arg = (argv[2] || "").trim();
  if (arg) {
    try {
      if (arg.startsWith("{")) return JSON.parse(arg);
      if (existsSync(arg)) return JSON.parse(readFileSync(arg, "utf8"));
    } catch {
      // 忽略，回退 stdin / 空对象
    }
  }
  return {};
}

async function fromStdin() {
  if (process.stdin.isTTY) return {};
  let data = "";
  for await (const chunk of process.stdin) data += chunk;
  try {
    return JSON.parse(data.trim() || "{}");
  } catch {
    return {};
  }
}

function handoffPointer(root) {
  try {
    const active = readIndexedHandoff(root);
    if (!active) return '';
    const { index, content, filePath } = active;
    const head = content.split('\n').filter(line => /^# |^## (Goal|Next|Open)/u.test(line)).slice(0, 6).join(' | ');
    const data = wrapUntrustedBlock('active-handoff', `${filePath}\n${head}`, {
      source: 'handoff', reason: index.reason, generated_at: index.generated_at,
    }, 900);
    return ` ACTIVE HANDOFF 交接清单仅供参考，请核对磁盘、git diff 和当前授权。\n${wrapUntrustedDocument([data])}`;
  } catch {
    return "";
  }
}

/** 开工必读指针：存在 BRIEF.md 时提醒读取。 */
function briefPointer(root) {
  try {
    const brief = safePath(root, '.super-code/BRIEF.md');
    if (!lstatSync(brief, { throwIfNoEntry: false })?.isFile()) return '';
    return " 开工必读：先读取 .super-code/BRIEF.md（红线与人工门）再改动受保护路径。";
  } catch {
    return "";
  }
}

async function main() {
  const input = { ...(await fromStdin()), ...readInput(process.argv) };
  const root = input.cwd || process.cwd();
  const compact =
    input.hook_event_name === "SessionStart" &&
    (input.source === "compact" ||
      input.matcher === "compact" ||
      input.reason === "compact" ||
      input.compact === true);
  const pointer = handoffPointer(root) + briefPointer(root);
  // 仅压缩后注入基础路由提醒；常规启动只在有交接/必读文件时注入指针。
  const message = compact ? BASE_MESSAGE + pointer : pointer;
  if (!message) return;
  emit({
    hookSpecificOutput: {
      hookEventName: "SessionStart",
      additionalContext: message,
    },
  });
}

await main();
