#!/usr/bin/env node
/**
 * tickets-check.mjs — ticket 结构与依赖 DAG 校验。
 *
 * 扫描 <issues>/NN-*.md（NN 为两位数字），校验编号连续、必需字段（支持中英
 * 别名）、acceptance 条数与失败路径关键词、blocked-by 引用存在，以及依赖图
 * 无环。只读取文件，不写任何工作区。校验错误以 "file:字段" 形式列出。
 *
 * 用法：
 *   node scripts/tickets-check.mjs --root DIR --issues DIR [--json]
 *   node scripts/tickets-check.mjs --help
 *
 * 退出码：0 校验通过；1 校验失败或拒绝；2 用法/IO 错误。
 * --json 时 stdout 仅输出单行 JSON，日志与错误走 stderr。
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

class UsageError extends Error {}

const SCHEMA = 'super-code.tickets-check.v1';
const FILE_RE = /^(\d{2})-(.+)\.md$/;
const FIELD_ALIASES = {
  target: ['target', '目标'],
  acceptance: ['acceptance', '验收'],
  seam: ['seam', '接缝'],
  'blocked-by': ['blocked-by', 'blocked_by', '依赖'],
  'not-do': ['not-do', '不做'],
};
const FAILURE_KEYWORDS = /失败|错误|异常|fail|error|invalid|拒绝/i;

function usage() {
  return `tickets-check.mjs — ticket 结构与依赖 DAG 校验

用法：
  node scripts/tickets-check.mjs --root DIR --issues DIR [--json]
  node scripts/tickets-check.mjs --help

选项：
  --root DIR     项目根目录（默认：当前目录）
  --issues DIR   ticket 目录（必填；相对路径按 --root 解析）
  --json         stdout 仅输出单行 JSON
  --help         显示本帮助

校验项：编号从 01 连续；target/acceptance/seam/blocked-by/not-do 字段（支持
中英别名）；acceptance 为 3-6 条列表且至少一条含失败路径关键词；blocked-by
引用存在；依赖 DAG 无环（cycle detected）。

退出码：0 通过，1 校验失败，2 用法/IO 错误。`;
}

function parseArgs(argv) {
  const args = { root: process.cwd(), issues: null, json: false, help: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    switch (arg) {
      case '--root':
        args.root = argv[++i];
        if (!args.root) throw new UsageError('--root requires a value');
        break;
      case '--issues':
        args.issues = argv[++i];
        if (!args.issues) throw new UsageError('--issues requires a value');
        break;
      case '--json':
        args.json = true;
        break;
      case '--help':
      case '-h':
        args.help = true;
        break;
      default:
        if (arg.startsWith('-')) throw new UsageError(`unknown option: ${arg}`);
        throw new UsageError(`unexpected argument: ${arg}`);
    }
  }
  return args;
}

function stripFrontmatter(text) {
  const normalized = text.replace(/^﻿/, '').replace(/\r\n/g, '\n');
  if (!normalized.startsWith('---\n')) return normalized;
  const end = normalized.indexOf('\n---', 4);
  if (end === -1) return normalized;
  return normalized.slice(end + 4).replace(/^\n/, '');
}

/**
 * 把首部一条字段解析成值。支持：
 *   - target: xxx / - 目标：xxx / **seam**: xxx / blocked_by: [01, 02]
 *   - Markdown 无序列表项 "- acceptance: xxx"（后续缩进行并入同一条）
 * 返回 { raw, items }；items 为多行列表的值。
 */
function readField(lines, aliases) {
  const keyPattern = aliases.map((alias) => alias.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|');
  const fieldRe = new RegExp(`^\\s*(?:[-*]\\s+)?(?:\\*\\*)?(?:${keyPattern})(?:\\*\\*)?\\s*[:：]\\s*(.*)$`, 'i');
  const results = [];
  let current = null;
  const pushCurrent = () => {
    if (current !== null) {
      current.raw = current.items.join('\n').trim();
      results.push(current);
      current = null;
    }
  };
  for (const line of lines) {
    const match = line.match(fieldRe);
    if (match) {
      pushCurrent();
      current = { raw: '', items: [match[1].trim()] };
      continue;
    }
    if (current !== null && /^\s+/.test(line) && line.trim()) {
      current.items.push(line.trim());
    } else if (current !== null && !line.trim()) {
      // 空行保留在条目内，但不终止：列表项之间可能有空行。
      current.items.push('');
    } else {
      pushCurrent();
    }
  }
  pushCurrent();
  if (results.length === 0) return null;
  return results[0].raw ? results[0] : { raw: results[0].raw, items: results[0].items.filter(Boolean) };
}

function parseList(raw) {
  const trimmed = raw.trim();
  if (trimmed.startsWith('[') && trimmed.endsWith(']')) {
    return trimmed.slice(1, -1).split(',').map((item) => item.trim().replace(/^["'`]|["'`]$/g, '')).filter(Boolean);
  }
  return [];
}

function ticketIdFromRef(ref) {
  const cleaned = String(ref).trim().replace(/^#/, '').replace(/\.md$/i, '');
  const match = cleaned.match(/^(\d{2})\b/);
  return match ? match[1] : cleaned;
}

function collectTickets(issuesDir, errors) {
  let entries;
  try {
    entries = fs.readdirSync(issuesDir, { withFileTypes: true });
  } catch (err) {
    errors.push({ file: issuesDir, field: 'issues', message: `无法读取目录: ${err && err.message ? err.message : err}` });
    return [];
  }
  const tickets = [];
  for (const entry of entries) {
    if (!entry.isFile()) continue;
    const match = entry.name.match(FILE_RE);
    if (!match) continue;
    let text;
    try {
      text = fs.readFileSync(path.join(issuesDir, entry.name), 'utf8');
    } catch (err) {
      errors.push({ file: entry.name, field: 'read', message: `无法读取文件: ${err && err.message ? err.message : err}` });
      continue;
    }
    const lines = stripFrontmatter(text).split('\n');
    tickets.push({ file: entry.name, id: match[1], lines });
  }
  tickets.sort((a, b) => a.id.localeCompare(b.id));
  return tickets;
}

function checkNumbering(tickets, errors) {
  if (tickets.length === 0) return;
  if (tickets[0].id !== '01') {
    errors.push({ file: tickets[0].file, field: 'numbering', message: `编号必须从 01 开始，实际为 ${tickets[0].id}` });
  }
  for (let i = 1; i < tickets.length; i += 1) {
    const expected = String(i + 1).padStart(2, '0');
    if (tickets[i].id !== expected) {
      errors.push({
        file: tickets[i].file,
        field: 'numbering',
        message: `编号必须连续，期望 ${expected}，实际为 ${tickets[i].id}`,
      });
    }
  }
  const seen = new Set();
  for (const ticket of tickets) {
    if (seen.has(ticket.id)) {
      errors.push({ file: ticket.file, field: 'numbering', message: `编号 ${ticket.id} 重复` });
    }
    seen.add(ticket.id);
  }
}

function hasText(value) {
  return typeof value === 'string' && value.trim().length > 0;
}

function checkTicket(ticket, knownIds, errors) {
  for (const [canonical, aliases] of Object.entries(FIELD_ALIASES)) {
    const field = readField(ticket.lines, aliases);
    if (!field || !hasText(field.raw)) {
      errors.push({
        file: ticket.file,
        field: canonical,
        message: `缺少必需字段（可用别名: ${aliases.join(' / ')}）`,
      });
    }
  }

  // 可选的可验证单元括号（pstack sequence-verifiable-units）：若声明，必须
  // 含 start/change/check/end 四段；不声明时只提示，不破坏既有 ticket 格式。
  const unitBracket = readField(ticket.lines, ['unit_bracket', 'unit-bracket', '单元括号']);
  if (unitBracket && hasText(unitBracket.raw)) {
    const hasAll = ['start', 'change', 'check', 'end'].every((part) =>
      new RegExp(`\\b${part}\\s*=`).test(unitBracket.raw));
    if (!hasAll) {
      errors.push({
        file: ticket.file,
        field: 'unit_bracket',
        message: 'unit_bracket 必须包含 start= / change= / check= / end= 四段（绿态→单变更→检查命令→绿态）',
      });
    }
  }

  const acceptance = readField(ticket.lines, FIELD_ALIASES.acceptance);
  if (acceptance && hasText(acceptance.raw)) {
    let items = null;
    if (acceptance.raw.startsWith('[')) {
      items = parseList(acceptance.raw);
    } else {
      const nested = acceptance.items.slice(1).filter((line) => /^\s*[-*]\s+/.test(line));
      items = nested.length > 0
        ? nested.map((line) => line.replace(/^\s*[-*]\s+/, '').trim()).filter(Boolean)
        : acceptance.items.filter(Boolean);
    }
    if (items.length < 3 || items.length > 6) {
      errors.push({
        file: ticket.file,
        field: 'acceptance',
        message: `acceptance 必须是 3-6 条列表，实际 ${items.length} 条`,
      });
    }
    if (!items.some((item) => FAILURE_KEYWORDS.test(item))) {
      errors.push({
        file: ticket.file,
        field: 'acceptance',
        message: 'acceptance 至少一条必须包含失败路径关键词（失败/错误/异常/fail/error/invalid/拒绝）',
      });
    }
  }

  const blockedBy = readField(ticket.lines, FIELD_ALIASES['blocked-by']);
  if (!blockedBy || !hasText(blockedBy.raw)) return [];
  const EMPTY_MARKERS = new Set(['无', '没有', 'none', 'n/a', 'na', '-']);
  if (EMPTY_MARKERS.has(blockedBy.raw.toLowerCase())) return [];
  const refs = blockedBy.raw.startsWith('[')
    ? parseList(blockedBy.raw)
    : splitRefs(blockedBy.raw);
    for (const ref of refs) {
      const id = ticketIdFromRef(ref);
      if (!id) continue;
      if (id === ticket.id) {
        errors.push({ file: ticket.file, field: 'blocked-by', message: `ticket ${ticket.id} 不能依赖自己` });
      } else if (!knownIds.has(id)) {
        errors.push({ file: ticket.file, field: 'blocked-by', message: `引用的 ticket ${id} 不存在` });
      }
    }
    return refs.map(ticketIdFromRef).filter(Boolean);
}

function splitRefs(raw) {
  return String(raw)
    .split(/[,，\s、]+/)
    .map((item) => item.trim().replace(/^["'`，,]+|["'`，,]+$/g, ''))
    .filter(Boolean);
}

/** 自实现 DFS 三色标记（white/gray/black）；错误措辞与 orchestrate.mjs 一致。 */
function detectCycles(graph, tickets, errors) {
  const color = new Map();
  for (const id of graph.keys()) color.set(id, 'white');
  const fileById = new Map(tickets.map((ticket) => [ticket.id, ticket.file]));
  const stack = [];
  const reported = new Set();

  const visit = (id) => {
    color.set(id, 'gray');
    stack.push(id);
    for (const dep of graph.get(id) || []) {
      if (color.get(dep) === 'gray') {
        const cycle = [...stack.slice(stack.indexOf(dep)), dep].join(' -> ');
        if (!reported.has(cycle)) {
          reported.add(cycle);
          errors.push({
            file: fileById.get(id) || id,
            field: 'blocked-by',
            message: `cycle detected: ${cycle}`,
          });
        }
      } else if (color.get(dep) === 'white') {
        visit(dep);
      }
    }
    stack.pop();
    color.set(id, 'black');
  };

  for (const id of graph.keys()) {
    if (color.get(id) === 'white') visit(id);
  }
}

export function checkTickets(issuesDir) {
  const errors = [];
  const tickets = collectTickets(issuesDir, errors);
  const knownIds = new Set(tickets.map((ticket) => ticket.id));
  checkNumbering(tickets, errors);
  const graph = new Map();
  for (const ticket of tickets) {
    graph.set(ticket.id, checkTicket(ticket, knownIds, errors));
  }
  detectCycles(graph, tickets, errors);
  errors.sort((a, b) => a.file.localeCompare(b.file) || a.field.localeCompare(b.field));
  return { errors, tickets: tickets.map((ticket) => ({ file: ticket.file, id: ticket.id })) };
}

function formatText(report, issuesDir) {
  const lines = [`tickets-check: ${issuesDir} — ${report.tickets.length} ticket(s)`];
  for (const error of report.errors) lines.push(`  ${error.file}:${error.field} — ${error.message}`);
  lines.push(`Summary: ${report.errors.length} error(s) — ${report.errors.length === 0 ? 'PASS' : 'FAIL'}`);
  return lines.join('\n');
}

export function main(argv = process.argv.slice(2)) {
  let options;
  try {
    options = parseArgs(argv);
  } catch (err) {
    if (err instanceof UsageError) {
      console.error(`tickets-check: ${err.message}\n`);
      console.error(usage());
      return 2;
    }
    throw err;
  }
  if (options.help) {
    console.log(usage());
    return 0;
  }
  if (!options.issues) {
    console.error('tickets-check: --issues is required');
    console.error(usage());
    return 2;
  }

  const root = path.resolve(options.root);
  if (!fs.existsSync(root) || !fs.statSync(root).isDirectory()) {
    console.error(`tickets-check: 项目根目录不存在或不是目录: ${root}`);
    return 2;
  }
  const issuesDir = path.isAbsolute(options.issues)
    ? options.issues
    : path.resolve(root, options.issues);
  if (!fs.existsSync(issuesDir) || !fs.statSync(issuesDir).isDirectory()) {
    console.error(`tickets-check: ticket 目录不存在或不是目录: ${issuesDir}`);
    return 2;
  }

  const { errors, tickets } = checkTickets(issuesDir);
  const report = {
    schema: SCHEMA,
    root,
    issues: issuesDir,
    ok: errors.length === 0,
    tickets,
    errors,
  };
  if (options.json) console.log(JSON.stringify(report));
  else console.log(formatText(report, issuesDir));
  return errors.length === 0 ? 0 : 1;
}

const invokedDirectly = Boolean(process.argv[1]) && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (invokedDirectly) {
  try {
    process.exitCode = main();
  } catch (err) {
    console.error(`tickets-check: unexpected error: ${err && err.stack ? err.stack : err}`);
    process.exitCode = 2;
  }
}
