#!/usr/bin/env node
/**
 * brief.mjs — 开工必读生成与校验。
 *
 * 用途：从项目自身的 CONSTRAINTS.md 与 .super-code/policy.json 生成
 * .super-code/BRIEF.md，把红线、不可取消人工门、当前策略固定在一份可校验的
 * 开工清单里。脚本不编造内容：提取不到机器可读红线块时明确写明缺失。
 *
 * 用法：
 *   node scripts/brief.mjs generate --root DIR [--tier L0|L1|L2|L3]
 *                                   [--output PATH] [--data FILE|--data 'JSON'] [--json]
 *   node scripts/brief.mjs check --root DIR [--output PATH] [--json]
 *   node scripts/brief.mjs --help
 *
 * 退出码：0 成功/pass，1 检查失败或拒绝，2 用法/IO 错误。
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const DEFAULT_OUTPUT = ['.super-code', 'BRIEF.md'];
const SCHEMA = 'super-code.brief.v1';
const TIERS = new Set(['L0', 'L1', 'L2', 'L3']);
const SECTIONS = ['红线', '不可取消人工门', '当前策略', '开工确认'];
const NO_REDLINES = '未在 CONSTRAINTS.md 找到机器可读红线块';

// 固定六条人工门，内容取自 references/gates.md「不可取消的人工门」表。
// 这些门不可取消，因此不读 policy 覆盖。
const HUMAN_GATES = [
  '决策确认：grill 结束前，由人确认共识后退出',
  'seam 确认：写测试前，由人确认 seam 后退出',
  'ticket 拆分确认：发布 ticket 前，由人确认粒度与依赖后退出',
  '合并确认：合并前，由人 review 并批准后退出',
  '流程改进确认：retro 候选晋升前，由人批准后退出',
  '外部副作用：发布/付款/删除/权限/生产操作前，单独确认后退出',
];

const CHECK_ITEMS = [
  '已读红线',
  '已知 human gate（不可取消人工门）',
  '已知当前 tier',
  '已知受保护路径（protectedPaths）',
];

class UsageError extends Error {}
class RefusedError extends Error {}

function usage() {
  return `brief.mjs — 开工必读生成/校验

Usage:
  node scripts/brief.mjs generate --root DIR [--tier L0|L1|L2|L3]
                                  [--output PATH] [--data FILE|JSON] [--json]
  node scripts/brief.mjs check --root DIR [--output PATH] [--json]
  node scripts/brief.mjs --help

Options:
  --root DIR    项目根目录（默认当前目录）
  --tier LEVEL  L0 | L1 | L2 | L3（仅 generate；未指定时取 policy.tier）
  --output PATH BRIEF.md 路径（默认 <root>/.super-code/BRIEF.md）
  --data VALUE  注入生成信息（JSON 字符串或文件路径，含 generated_at 等），便于测试
  --json        stdout 输出单行 JSON
  --help        显示帮助

Exit codes: 0 成功/pass, 1 检查失败或拒绝, 2 用法/IO 错误。`;
}

function parseArgs(argv) {
  const args = {
    command: null,
    root: process.cwd(),
    tier: null,
    output: null,
    data: null,
    json: false,
    help: false,
  };
  if (argv.length > 0 && !argv[0].startsWith('-')) {
    args.command = argv[0];
    argv = argv.slice(1);
  }
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    switch (arg) {
      case '--root':
        args.root = argv[++i];
        if (!args.root) throw new UsageError('--root 需要一个值');
        break;
      case '--tier':
        args.tier = argv[++i];
        if (!args.tier) throw new UsageError('--tier 需要一个值');
        if (!TIERS.has(args.tier)) throw new UsageError(`--tier 必须是 L0|L1|L2|L3，收到 "${args.tier}"`);
        break;
      case '--output':
        args.output = argv[++i];
        if (!args.output) throw new UsageError('--output 需要一个值');
        break;
      case '--data':
        args.data = argv[++i];
        if (!args.data) throw new UsageError('--data 需要一个值');
        break;
      case '--json':
        args.json = true;
        break;
      case '--help':
      case '-h':
        args.help = true;
        break;
      default:
        if (arg.startsWith('-')) throw new UsageError(`未知选项: ${arg}`);
        throw new UsageError(`多余参数: ${arg}`);
    }
  }
  return args;
}

function outputPath(root, output) {
  if (!output) return path.join(root, ...DEFAULT_OUTPUT);
  const target = path.resolve(output);
  const rel = path.relative(root, target);
  if (rel === ".." || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) {
    throw new UsageError('--output 必须位于 --root 目录内');
  }
  return target;
}

/** 读取 --data：JSON 字符串或 JSON 文件；不提供时返回 {}。 */
function readData(value) {
  if (value === null) return {};
  const raw = fs.existsSync(value) && fs.statSync(value).isFile()
    ? fs.readFileSync(value, 'utf8')
    : value;
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new UsageError('--data 不是合法 JSON（字符串或文件路径）');
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new UsageError('--data 必须是 JSON 对象');
  }
  return parsed;
}

/**
 * 从 CONSTRAINTS.md 提取 Floor/红线章节、或 sc-redlines 标记块内的列表项。
 * 支持 "- [ ] id: 文本" 与 "- id: 文本"；"## Exceptions" 等其它章节不读取。
 */
function extractRedlines(root) {
  const file = path.join(root, 'CONSTRAINTS.md');
  if (!fs.existsSync(file)) return { lines: [], file };
  const text = fs.readFileSync(file, 'utf8');
  const lines = text.split(/\r?\n/);
  const selected = [];
  const markerStart = lines.findIndex((line) => line.includes('<!-- sc-redlines:start -->'));
  const markerEnd = lines.findIndex((line) => line.includes('<!-- sc-redlines:end -->'));
  if (markerStart !== -1 && markerEnd > markerStart) {
    for (let i = markerStart + 1; i < markerEnd; i += 1) {
      const match = lines[i].match(/^\s*-\s+(?:\[[ xX]\]\s+)?(.+?)\s*$/);
      if (match) selected.push({ line: i + 1, text: match[1] });
    }
  } else {
    const heading = /^##\s+(?:Floor\b|红线)/i;
    let inSection = false;
    for (let i = 0; i < lines.length; i += 1) {
      if (/^##\s+/.test(lines[i])) {
        inSection = heading.test(lines[i]);
        continue;
      }
      if (!inSection) continue;
      const match = lines[i].match(/^\s*-\s+(?:\[[ xX]\]\s+)?(.+?)\s*$/);
      if (match) selected.push({ line: i + 1, text: match[1] });
    }
  }
  return { lines: selected, file };
}

function formatValue(value) {
  if (value === null || value === undefined) return '(未设置)';
  if (typeof value === 'object') return JSON.stringify(value);
  return String(value);
}

/** 当前策略段落：只呈现 policy 里实际存在的值，缺失不编造。 */
function policySection(root, tierOption) {
  const file = path.join(root, '.super-code', 'policy.json');
  if (!fs.existsSync(file)) {
    return ['policy 未初始化，先运行 init-policy.mjs'];
  }
  let policy;
  try {
    policy = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return ['policy.json 无法解析，先运行 init-policy.mjs 修复'];
  }
  if (!policy || typeof policy !== 'object' || Array.isArray(policy)) {
    return ['policy.json 内容不是对象，先运行 init-policy.mjs 修复'];
  }
  const gates = policy.gates && typeof policy.gates === 'object' && !Array.isArray(policy.gates)
    ? policy.gates
    : {};
  const tier = tierOption ?? policy.tier ?? '(未设置)';
  const protectedPaths = Array.isArray(policy.protectedPaths) ? policy.protectedPaths : [];
  const lines = [
    `policy 文件：.super-code/policy.json`,
    `tier: ${formatValue(tier)}`,
    'gates:',
  ];
  const gateKeys = Object.keys(gates);
  if (gateKeys.length === 0) {
    lines.push('  (policy.gates 未设置)');
  } else {
    for (const key of gateKeys.sort()) lines.push(`  ${key}: ${formatValue(gates[key])}`);
  }
  lines.push('protectedPaths:');
  if (protectedPaths.length === 0) {
    lines.push('  (policy.protectedPaths 未设置)');
  } else {
    for (const item of protectedPaths) lines.push(`  - ${formatValue(item)}`);
  }
  return lines;
}

function renderBrief(root, options, data) {
  const generatedAt = data.generated_at ?? new Date().toISOString();
  const redlines = extractRedlines(root);
  const redlineLines = redlines.lines.length > 0
    ? redlines.lines.map((entry) => `- ${entry.text}`)
    : [`- ${NO_REDLINES}`];
  const body = [
    '# Super Code 开工必读',
    '',
    `schema: ${SCHEMA}`,
    `generated_at: ${String(generatedAt)}`,
    '',
    '## 红线',
    ...redlineLines,
    '',
    '## 不可取消人工门',
    ...HUMAN_GATES.map((gate) => `- ${gate}`),
    '',
    '## 当前策略',
    ...policySection(root, options.tier),
    '',
    '## 开工确认',
    ...CHECK_ITEMS.map((item) => `- [ ] ${item}`),
    '',
    '## 生成信息',
    `- schema: ${SCHEMA}`,
    `- generated_at: ${String(generatedAt)}`,
    `- root: ${root}`,
    '',
  ];
  return { text: body.join('\n'), redlineCount: redlines.lines.length, generatedAt };
}

function generate(root, options) {
  const data = readData(options.data);
  const { text, redlineCount, generatedAt } = renderBrief(root, options, data);
  const target = outputPath(root, options.output);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, text, 'utf8');
  return { ok: true, path: target, schema: SCHEMA, generated_at: generatedAt, redlines: redlineCount };
}

function check(root, options) {
  const target = outputPath(root, options.output);
  const missing = [];
  if (!fs.existsSync(target) || !fs.statSync(target).isFile()) {
    return {
      ok: false,
      path: target,
      violations: [{ file: path.relative(root, target) || target, reason: 'BRIEF.md 不存在' }],
      hint: `运行 node scripts/brief.mjs generate --root ${root} 重新生成`,
    };
  }
  const text = fs.readFileSync(target, 'utf8');
  if (!text.includes(`schema: ${SCHEMA}`)) {
    missing.push(`schema 行缺失或不是 ${SCHEMA}`);
  }
  const headings = [...text.matchAll(/^##\s+(.+?)\s*$/gm)].map((match) => match[1].trim());
  for (const section of SECTIONS) {
    if (!headings.includes(section)) missing.push(`缺少必需节: ## ${section}`);
  }

  // 红线节非空：位于 ## 红线 与下一个 ## 之间，必须有实际条目。
  const lines = text.split(/\r?\n/);
  const start = lines.findIndex((line) => /^##\s+红线\s*$/.test(line));
  let redlineCount = 0;
  if (start !== -1) {
    for (let i = start + 1; i < lines.length && !/^##\s+/.test(lines[i]); i += 1) {
      const line = lines[i];
      // 生成器在找不到红线块时写入的占位说明不是真实红线，不计入。
      if (/^\s*-\s+\S/.test(line) && !/未在 CONSTRAINTS\.md 找到机器可读红线块/.test(line)) {
        redlineCount += 1;
      }
    }
  }
  if (redlineCount === 0) missing.push('红线节为空');

  return {
    ok: missing.length === 0,
    path: target,
    violations: missing.map((reason) => ({ file: path.relative(root, target) || target, reason })),
    hint: missing.length
      ? `运行 node scripts/brief.mjs generate --root ${root} 重新生成`
      : null,
  };
}

function main(argv) {
  let options;
  try {
    options = parseArgs(argv);
  } catch (err) {
    if (err instanceof UsageError) {
      console.error(`brief: ${err.message}\n`);
      console.error(usage());
      return 2;
    }
    throw err;
  }
  if (options.help || options.command === null) {
    console.log(usage());
    return 0;
  }

  const root = path.resolve(options.root);
  if (!fs.existsSync(root) || !fs.statSync(root).isDirectory()) {
    console.error(`brief: 项目根目录不存在: ${root}`);
    return 2;
  }

  try {
    if (options.command === 'generate') {
      const result = generate(root, options);
      if (options.json) {
        console.log(JSON.stringify(result));
      } else {
        console.log(`brief: 已生成 ${result.path}（红线 ${result.redlines} 条，schema ${result.schema}）`);
      }
      return 0;
    }
    if (options.command === 'check') {
      const result = check(root, options);
      if (options.json) {
        console.log(JSON.stringify(result));
      } else {
        if (result.ok) {
          console.log(`brief: PASS ${result.path}`);
        } else {
          console.error(`brief: FAIL ${result.path}`);
          for (const item of result.violations) console.error(`  ${item.file}: ${item.reason}`);
          console.error(`  ${result.hint}`);
        }
      }
      return result.ok ? 0 : 1;
    }
    console.error(`brief: 未知命令: ${options.command}`);
    console.error(usage());
    return 2;
  } catch (err) {
    if (err instanceof RefusedError || err instanceof UsageError) {
      console.error(`brief: ${err.message}`);
      return err instanceof RefusedError ? 1 : 2;
    }
    console.error(`brief: unexpected error: ${err && err.stack ? err.stack : err}`);
    return 2;
  }
}

const invokedDirectly = Boolean(process.argv[1]) && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (invokedDirectly) {
  try {
    process.exitCode = main(process.argv.slice(2));
  } catch (err) {
    console.error(`brief: unexpected error: ${err && err.stack ? err.stack : err}`);
    process.exitCode = 2;
  }
}

export { extractRedlines, renderBrief, generate, check, main };
