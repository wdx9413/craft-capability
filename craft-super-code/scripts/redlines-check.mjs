#!/usr/bin/env node
/**
 * redlines-check.mjs — 红线机器化校验。
 *
 * 用途：把 CONSTRAINTS.md 中的红线变成机器可读、可判决的条目：
 *   - 优先解析 <!-- sc-redlines:start --> ... <!-- sc-redlines:end --> 内的列表；
 *   - 无标记时降级解析 "## Floor" / "## 红线" 章节到下一个 "##" 前的列表项；
 *   - 每条须有 id 与规则文本；含 "例外" 的条目须有 owner 与未过期的 expires-at；
 *   - 不得删除或弱化基线中已有 id（基线存 .super-code/redlines-baseline.json）；
 *   - 正文出现高信号 secret 模式即失败（与 hooks/guard.mjs 一致的 7 种正则）。
 *
 * 用法：
 *   node scripts/redlines-check.mjs --root DIR [--json] [--data FILE|JSON]
 *                                   [--update-baseline] [--help]
 *
 * --data 可注入 generated_at，便于测试例外是否过期；也接受 "generated_at" 直接作为字符串。
 * --update-baseline 只更新基线文件后 exit 0（跳过其余校验）。
 *
 * 退出码：0 通过，1 检查失败或拒绝，2 用法/IO 错误。
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const BASELINE_PATH = ['.super-code', 'redlines-baseline.json'];
const CONSTRAINTS = 'CONSTRAINTS.md';
const SCHEMA = 'super-code.redlines-baseline.v1';

// 高信号 secret 形状，与 hooks/guard.mjs 的 SECRET_PATTERNS 保持一致。
const SECRET_PATTERNS = [
  { name: 'private key block', re: /-----BEGIN [A-Z ]*PRIVATE KEY-----/ },
  { name: 'AWS access key', re: /\bAKIA[0-9A-Z]{16}\b/ },
  { name: 'GitHub token', re: /\bgh[pousr]_[A-Za-z0-9]{20,}\b/ },
  { name: 'Slack token', re: /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/ },
  { name: 'API key (sk-)', re: /\bsk-[A-Za-z0-9_-]{16,}\b/ },
  { name: 'Google API key', re: /\bAIza[0-9A-Za-z_-]{35}\b/ },
  { name: 'JWT', re: /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/ },
];

const HEAD_RE = /^\s*-\s+(?:\[[ xX]\]\s+)?(.+?)\s*$/;
const ID_RE = /^(?:([\p{L}\p{N}_][\p{L}\p{N}_.\-]*)\s*:\s*)?(.+)$/u;
const EXPIRES_RE = /expires-at\s*:\s*(\d{4}-\d{2}-\d{2})\b/i;
const OWNER_RE = /owner\s*:\s*([^\s,;]+)/i;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

class UsageError extends Error {}
class RefusedError extends Error {}

function usage() {
  return `redlines-check.mjs — CONSTRAINTS.md 红线机器校验

Usage:
  node scripts/redlines-check.mjs --root DIR [--json] [--data FILE|JSON]
                                  [--update-baseline] [--help]

Options:
  --root DIR          项目根目录（默认当前目录）
  --json              stdout 输出单行 JSON
  --data VALUE        注入 generated_at（JSON 对象或字符串），便于测试过期例外
  --update-baseline   只更新 .super-code/redlines-baseline.json 后 exit 0
  --help              显示帮助

Exit codes: 0 通过, 1 检查失败或拒绝, 2 用法/IO 错误。`;
}

function parseArgs(argv) {
  const args = { root: process.cwd(), json: false, data: null, updateBaseline: false, help: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    switch (arg) {
      case '--root':
        args.root = argv[++i];
        if (!args.root) throw new UsageError('--root 需要一个值');
        break;
      case '--json':
        args.json = true;
        break;
      case '--data':
        args.data = argv[++i];
        if (!args.data) throw new UsageError('--data 需要一个值');
        break;
      case '--update-baseline':
        args.updateBaseline = true;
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

function readData(value) {
  if (value === null) return {};
  let raw = value;
  if (fs.existsSync(value) && fs.statSync(value).isFile()) raw = fs.readFileSync(value, 'utf8');
  if (DATE_RE.test(raw.trim())) return { generated_at: raw.trim() };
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

function baselinePath(root) {
  return path.join(root, ...BASELINE_PATH);
}

/** 从 CONSTRAINTS.md 解析红线列表，返回带行号与来源的条目。 */
function parseRedlines(root, file = CONSTRAINTS) {
  const full = path.join(root, file);
  if (!fs.existsSync(full)) {
    return { file, source: null, lines: [], exists: false };
  }
  const text = fs.readFileSync(full, 'utf8');
  const lines = text.split(/\r?\n/);
  const startMark = lines.findIndex((line) => line.includes('<!-- sc-redlines:start -->'));
  const endMark = lines.findIndex((line) => line.includes('<!-- sc-redlines:end -->'));
  let raw = [];
  let source = null;

  if (startMark !== -1 && endMark > startMark) {
    source = 'markers';
    for (let i = startMark + 1; i < endMark; i += 1) {
      const match = lines[i].match(HEAD_RE);
      if (match) raw.push({ line: i + 1, text: match[1] });
    }
  } else {
    source = 'floor-section';
    const heading = /^##\s+(?:Floor\b|红线)/i;
    let inSection = false;
    for (let i = 0; i < lines.length; i += 1) {
      if (/^##\s+/.test(lines[i])) {
        inSection = heading.test(lines[i]);
        continue;
      }
      if (!inSection) continue;
      const match = lines[i].match(HEAD_RE);
      if (match) raw.push({ line: i + 1, text: match[1] });
    }
  }

  const entries = raw.map((item) => {
    const match = item.text.match(ID_RE) ?? [];
    return {
      id: match[1] || null,
      rule: (match[2] || item.text).trim(),
      text: item.text,
      line: item.line,
    };
  });
  return { file, source, lines: entries, exists: true, text };
}

function readBaseline(root) {
  const file = baselinePath(root);
  if (!fs.existsSync(file)) return null;
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    return parsed;
  } catch {
    return null;
  }
}

function writeBaseline(root, report, generatedAt) {
  const file = baselinePath(root);
  const baseline = {
    schema: SCHEMA,
    generated_at: generatedAt,
    ids: report.redlines.filter((entry) => entry.id).map((entry) => entry.id),
  };
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify(baseline, null, 2)}\n`, 'utf8');
  return { file: path.relative(root, file) || file, count: baseline.ids.length };
}

function isEarlierDate(a, b) {
  // ISO YYYY-MM-DD 可直接按字典序比较。
  return a < b;
}

function validate(root, data) {
  const generatedAt = data.generated_at ?? new Date().toISOString().slice(0, 10);
  const generatedDate = String(generatedAt).slice(0, 10);
  const parsed = parseRedlines(root);
  const violations = [];
  const add = (entry, reason) => violations.push({
    file: parsed.file,
    line: entry ? entry.line : null,
    id: entry && entry.id ? entry.id : null,
    reason,
  });

  if (!parsed.exists) {
    add(null, `${CONSTRAINTS} 不存在`);
    return {
      ok: false,
      schema: 'super-code.redlines-check.v1',
      generated_at: String(generatedAt),
      source: null,
      redlines: [],
      violations,
      baseline: { exists: false, missing_ids: [], added_ids: [] },
    };
  }

  const seen = new Set();
  for (const entry of parsed.lines) {
    if (!entry.id) {
      add(entry, '红线缺少 id（格式: "- id: 规则文本"）');
      continue;
    }
    if (!entry.rule) {
      add(entry, '红线缺少规则文本');
      continue;
    }
    if (seen.has(entry.id)) {
      add(entry, `红线 id 重复: ${entry.id}`);
      continue;
    }
    seen.add(entry.id);

    if (entry.text.includes('例外')) {
      const owner = entry.text.match(OWNER_RE);
      const expires = entry.text.match(EXPIRES_RE);
      if (!owner) add(entry, '含"例外"的红线缺少 owner:');
      if (!expires) {
        add(entry, '含"例外"的红线缺少 expires-at: YYYY-MM-DD');
      } else if (!isEarlierDate(generatedDate, expires[1])) {
        add(entry, `例外已过期或日期不晚于 generated_at（${expires[1]} <= ${generatedDate}）`);
      }
    }
  }
  if (parsed.lines.length === 0) {
    add(null, `${CONSTRAINTS} 未找到机器可读红线块`);
  }

  // secret 模式在 CONSTRAINTS.md 全文上检查。
  for (const pattern of SECRET_PATTERNS) {
    const match = parsed.text.split(/\r?\n/).findIndex((line) => pattern.re.test(line));
    if (match !== -1) {
      violations.push({
        file: parsed.file,
        line: match + 1,
        id: null,
        reason: `疑似 secret: ${pattern.name}`,
      });
    }
  }

  const baseline = readBaseline(root);
  const baselineIds = baseline && Array.isArray(baseline.ids) ? baseline.ids : [];
  const missingIds = baselineIds.filter((id) => !seen.has(id));
  for (const id of missingIds) {
    violations.push({
      file: parsed.file,
      line: null,
      id,
      reason: `基线中的红线 id 被删除或弱化（缺少 id: ${id}）`,
    });
  }
  const addedIds = parsed.lines.map((entry) => entry.id).filter((id) => id && !baselineIds.includes(id));

  return {
    ok: violations.length === 0,
    schema: 'super-code.redlines-check.v1',
    generated_at: String(generatedAt),
    source: parsed.source,
    redlines: parsed.lines,
    violations,
    baseline: {
      exists: Boolean(baseline),
      missing_ids: missingIds,
      added_ids: addedIds,
    },
  };
}

function main(argv) {
  let options;
  try {
    options = parseArgs(argv);
  } catch (err) {
    if (err instanceof UsageError) {
      console.error(`redlines-check: ${err.message}\n`);
      console.error(usage());
      return 2;
    }
    throw err;
  }
  if (options.help) {
    console.log(usage());
    return 0;
  }

  const root = path.resolve(options.root);
  if (!fs.existsSync(root) || !fs.statSync(root).isDirectory()) {
    console.error(`redlines-check: 项目根目录不存在: ${root}`);
    return 2;
  }

  try {
    const data = readData(options.data);
    if (options.updateBaseline) {
      const report = validate(root, data);
      const saved = writeBaseline(root, report, report.generated_at);
      if (options.json) {
        console.log(JSON.stringify({ ok: true, baseline: saved }));
      } else {
        console.log(`redlines-check: 基线已写入 ${saved.file}（${saved.count} 条 id；校验发现 ${report.violations.length} 项问题）`);
      }
      return 0;
    }

    const report = validate(root, data);
    if (options.json) {
      console.log(JSON.stringify(report));
    } else {
      console.log(`redlines-check: ${report.ok ? 'PASS' : 'FAIL'} ${CONSTRAINTS}（来源: ${report.source ?? '无'}，红线 ${report.redlines.length} 条）`);
      for (const item of report.violations) {
        const where = item.line ? `${item.file}:${item.line}` : item.file;
        console.error(`  ${where}: ${item.reason}`);
      }
      if (!report.ok) console.error('  Regenerate/修复后重跑；首次使用 --update-baseline 建立基线。');
    }
    return report.ok ? 0 : 1;
  } catch (err) {
    if (err instanceof RefusedError || err instanceof UsageError) {
      console.error(`redlines-check: ${err.message}`);
      return err instanceof RefusedError ? 1 : 2;
    }
    console.error(`redlines-check: unexpected error: ${err && err.stack ? err.stack : err}`);
    return 2;
  }
}

const invokedDirectly = Boolean(process.argv[1]) && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (invokedDirectly) {
  try {
    process.exitCode = main(process.argv.slice(2));
  } catch (err) {
    console.error(`redlines-check: unexpected error: ${err && err.stack ? err.stack : err}`);
    process.exitCode = 2;
  }
}

export { parseRedlines, readBaseline, validate, main };
