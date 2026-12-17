#!/usr/bin/env node
/**
 * classify.mjs — 判档确定性信号采集（不替代人的最终判档）。
 *
 * 只读扫描项目根目录，采集可用于判档的客观信号：技术栈、已有产物、CI/测试
 * 基础设施、受保护路径命中、风险主题命中，并给出保守的 tierFloor 与下一步
 * 阶段建议。本工具只提供信号：tierFloor 是「下限」而非结论，最终档位必须由
 * 人确认，输出固定带 human_confirmation_required: true。
 *
 * 用法：
 *   node scripts/classify.mjs [--root DIR] [--json]
 *                             [--files "a.ts,b.py"] [--keywords "auth,pii"]
 *   node scripts/classify.mjs --help
 *
 * 退出码：0 采集成功；1 检查失败/拒绝（本工具不判档，正常使用不返回 1）；
 * 2 用法/IO 错误。--json 时 stdout 仅输出单行 JSON，日志与错误走 stderr。
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { recordTrace } from 'craft-common-base/trace';

class UsageError extends Error {}

const SCHEMA = 'super-code.classify.v1';
const DEFAULT_PROTECTED = ['infra/**', 'schema/**', 'migrations/**', '.github/workflows/**'];
const DEFAULT_RISK_TOPICS = ['auth', 'permissions', 'tenant-isolation', 'public-api', 'pii', 'untrusted-input'];
const CORE_ARTIFACTS = ['CONTEXT.md', 'CONTEXT-MAP.md'];
const ARTIFACT_KEYS = [
  'CONTEXT.md',
  'docs/adr',
  'docs/domain/aggregates.md',
  'docs/data/*.md',
  'CONTEXT-MAP.md',
  '.scratch/*/spec.md',
  '.scratch/*/issues/',
];
const CI_PATHS = [
  '.github/workflows',
  '.gitlab-ci.yml',
  'Jenkinsfile',
  '.travis.yml',
  '.circleci',
  'circle.yml',
  'azure-pipelines.yml',
  'bitbucket-pipelines.yml',
];
const TEST_DIRS = ['test', 'tests'];
const TEST_CONFIG_PREFIXES = ['jest.config.', 'vitest.config.', 'pytest.ini'];

/** 关键词 -> 阶段建议；按数组顺序取第一个命中的规则，仅建议不决策。 */
const STAGE_SIGNALS = [
  { stage: 'sc-grill', re: /(模糊|不清|不明|澄清|发散|探讨|ambiguous|vague|unclear|clarify|clarification)/i },
  { stage: 'sc-model', re: /(schema|entity|entities|实体|模型|model|domain|领域|聚合|aggregate|er图|表结构)/i },
  { stage: 'sc-tdd', re: /(bug|test|测试|修复|fix|缺陷|回归|red|green)/i },
  { stage: 'sc-review', re: /(review|审查|评审|audit)/i },
];

function usage() {
  return `classify.mjs — 判档确定性信号采集（信号仅供参考，档位必须人确认）

用法：
  node scripts/classify.mjs [--root DIR] [--json] [--files "a.ts,b.py"] [--keywords "auth,pii"]
  node scripts/classify.mjs --help

选项：
  --root DIR       项目根目录（默认：当前目录）
  --json           stdout 仅输出单行 JSON
  --files LIST     逗号分隔的待改文件路径，用于受保护路径命中
  --keywords LIST  逗号分隔的需求关键词，用于风险主题与阶段建议
  --help           显示本帮助

输出：stack、artifacts、ci、tests、protectedHits、riskHits、tierFloor、
reasonCodes、nextStageSuggestion、human_confirmation_required。
tierFloor 只有 L1 或 null，且只是下限；必须人工确认最终档位。

退出码：0 成功，1 检查失败/拒绝，2 用法/IO 错误。`;
}

function parseArgs(argv) {
  const args = { root: process.cwd(), json: false, files: [], keywords: [], help: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    switch (arg) {
      case '--root':
        args.root = argv[++i];
        if (!args.root) throw new UsageError('--root requires a value');
        break;
      case '--json':
        args.json = true;
        break;
      case '--files': {
        const value = argv[++i];
        if (!value) throw new UsageError('--files requires a value');
        args.files = value.split(',').map((f) => f.trim()).filter(Boolean);
        break;
      }
      case '--keywords': {
        const value = argv[++i];
        if (!value) throw new UsageError('--keywords requires a value');
        args.keywords = value.split(',').map((k) => k.trim()).filter(Boolean);
        break;
      }
      case '--callers': {
        const value = Number(argv[++i]);
        if (!Number.isSafeInteger(value) || value < 0) throw new UsageError('--callers requires a non-negative integer');
        args.callers = value;
        break;
      }
      case '--public-api-change':
        args.publicApiChange = true;
        break;
      case '--state-or-concurrency':
        args.stateOrConcurrency = true;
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

function exists(p) {
  try { return fs.existsSync(p); } catch { return false; }
}

function isDir(p) {
  try { return fs.existsSync(p) && fs.statSync(p).isDirectory(); } catch { return false; }
}

function readJsonSafe(p) {
  try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch { return null; }
}

function normalizePath(p) {
  return String(p).replace(/\\/g, '/').replace(/^\.\//, '');
}

/** 与 scripts/orchestrate.mjs 路径匹配风格一致的最小 glob（仅 * 与 **）。 */
function globToRegExp(glob) {
  const escaped = normalizePath(glob)
    .replace(/[.+^${}()|[\]\\]/g, '\\$&')
    .replace(/\*\*/g, '\u0000')
    .replace(/\*/g, '[^/]*')
    .replace(/\u0000/g, '.*');
  return new RegExp(`^${escaped}$`);
}

/** 既能匹配从根开始的路径，也允许前面有额外目录（src/infra/x 命中 infra/**）。 */
function matchesGlobFlexible(file, glob) {
  const normalized = normalizePath(file);
  const re = globToRegExp(glob);
  if (re.test(normalized)) return true;
  const parts = normalized.split('/');
  for (let i = 1; i < parts.length; i += 1) {
    if (re.test(parts.slice(i).join('/'))) return true;
  }
  return false;
}

function hasMarkdown(dir) {
  if (!isDir(dir)) return false;
  return fs.readdirSync(dir, { withFileTypes: true })
    .some((entry) => entry.isFile() && /\.md$/i.test(entry.name));
}

function scratchHas(scratchRoot, predicate) {
  if (!isDir(scratchRoot)) return false;
  return fs.readdirSync(scratchRoot, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .some((entry) => predicate(path.join(scratchRoot, entry.name)));
}

function hasConfigWithPrefix(root, prefixes) {
  if (!isDir(root)) return false;
  return fs.readdirSync(root, { withFileTypes: true })
    .some((entry) => entry.isFile() && prefixes.some((prefix) => entry.name.startsWith(prefix)));
}

function topicMatches(keyword, topic) {
  const k = String(keyword).trim().toLowerCase();
  const t = String(topic).trim().toLowerCase();
  if (!k || !t) return false;
  return t === k || t.includes(k) || k.includes(t);
}

function suggestStage(keywords) {
  for (const keyword of keywords) {
    for (const signal of STAGE_SIGNALS) {
      if (signal.re.test(String(keyword))) return signal.stage;
    }
  }
  return 'sc-classify';
}

/**
 * 采集全部信号。policy.protectedPaths / policy.riskOverrides.topics 与默认清单
 * 取并集，避免策略文件意外缩窄默认风险覆盖。ARTIFACT_GAP 只在核心产物
 * CONTEXT.md 或 CONTEXT-MAP.md 缺失时给出，避免空项目永远噪声告警。
 */
export function collectSignals(root, options = {}) {
  const files = Array.isArray(options.files) ? options.files : [];
  const keywords = Array.isArray(options.keywords) ? options.keywords : [];

  const policy = readJsonSafe(path.join(root, '.super-code', 'policy.json'));
  const stack = policy && policy.stack && typeof policy.stack === 'object' && !Array.isArray(policy.stack)
    ? policy.stack
    : null;

  const artifacts = {};
  for (const key of ARTIFACT_KEYS) artifacts[key] = false;
  artifacts['CONTEXT.md'] = exists(path.join(root, 'CONTEXT.md'));
  artifacts['CONTEXT-MAP.md'] = exists(path.join(root, 'CONTEXT-MAP.md'));
  artifacts['docs/adr'] = isDir(path.join(root, 'docs', 'adr'));
  artifacts['docs/domain/aggregates.md'] = exists(path.join(root, 'docs', 'domain', 'aggregates.md'));
  artifacts['docs/data/*.md'] = hasMarkdown(path.join(root, 'docs', 'data'));
  const scratchRoot = path.join(root, '.scratch');
  artifacts['.scratch/*/spec.md'] = scratchHas(scratchRoot, (dir) => exists(path.join(dir, 'spec.md')));
  artifacts['.scratch/*/issues/'] = scratchHas(scratchRoot, (dir) => isDir(path.join(dir, 'issues')));

  const ci = CI_PATHS.some((p) => exists(path.join(root, p)));
  const pkg = readJsonSafe(path.join(root, 'package.json'));
  const hasTestScript = Boolean(pkg && pkg.scripts && typeof pkg.scripts.test === 'string' && pkg.scripts.test.trim());
  const tests = TEST_DIRS.some((dir) => isDir(path.join(root, dir)))
    || hasTestScript
    || hasConfigWithPrefix(root, TEST_CONFIG_PREFIXES);

  const policyProtected = Array.isArray(policy?.protectedPaths)
    ? policy.protectedPaths.filter((p) => typeof p === 'string' && p.trim())
    : [];
  const protectedPatterns = [...new Set([...DEFAULT_PROTECTED, ...policyProtected])];
  const protectedHits = [...new Set(files.filter((file) => protectedPatterns.some((glob) => matchesGlobFlexible(file, glob))))];

  const policyTopics = Array.isArray(policy?.riskOverrides?.topics)
    ? policy.riskOverrides.topics.filter((t) => typeof t === 'string' && t.trim())
    : [];
  const riskTopics = [...new Set([...DEFAULT_RISK_TOPICS, ...policyTopics])];
  const riskHits = [...new Set(keywords.filter((keyword) => riskTopics.some((topic) => topicMatches(keyword, topic))))];

  const tierFloor = protectedHits.length > 0 || riskHits.length > 0 ? 'L1' : null;
  const callers = Number.isSafeInteger(options.callers) ? options.callers : 0;
  const publicApiChange = options.publicApiChange === true;
  const stateOrConcurrency = options.stateOrConcurrency === true;
  let recommendedTier = 'L1';
  if (files.length > 8 || stateOrConcurrency || protectedHits.length > 0) {
    recommendedTier = 'L3';
  } else if (files.length >= 3 || publicApiChange || riskHits.length > 0) {
    recommendedTier = 'L2';
  }
  const escalationRequired = callers > 5 && recommendedTier !== 'L3';
  if (escalationRequired) {
    recommendedTier = recommendedTier === 'L1' ? 'L2' : 'L3';
  }
  const reasonCodes = [];
  if (protectedHits.length > 0) reasonCodes.push('RISK_PATH');
  if (riskHits.length > 0) reasonCodes.push('RISK_TOPIC');
  if (escalationRequired) reasonCodes.push('IMPACT_ESCALATION');
  if (CORE_ARTIFACTS.some((key) => !artifacts[key])) reasonCodes.push('ARTIFACT_GAP');

  return {
    schema: SCHEMA,
    root: path.resolve(root),
    ok: true,
    stack,
    artifacts,
    ci,
    tests,
    protectedHits,
    riskHits,
    tierFloor,
    recommendedTier,
    callers,
    escalationRequired,
    reasonCodes,
    nextStageSuggestion: suggestStage(keywords),
    human_confirmation_required: true,
  };
}

function formatText(report) {
  const yesNo = (value) => (value ? 'YES' : 'NO');
  const lines = [
    `classify: root=${report.root}`,
    `stack: ${report.stack ? JSON.stringify(report.stack) : '(none)'}`,
    `artifacts: ${ARTIFACT_KEYS.map((key) => `${key}=${yesNo(report.artifacts[key])}`).join('  ')}`,
    `ci: ${yesNo(report.ci)}  tests: ${yesNo(report.tests)}`,
    `protectedHits: ${report.protectedHits.join(', ') || '(none)'}`,
    `riskHits: ${report.riskHits.join(', ') || '(none)'}`,
    `tierFloor: ${report.tierFloor ?? 'null'}  reasonCodes: ${report.reasonCodes.join(', ') || '(none)'}`,
    `nextStageSuggestion: ${report.nextStageSuggestion}`,
    'human_confirmation_required: true（信号仅供参考，最终档位必须由人确认）',
  ];
  return lines.join('\n');
}

export function main(argv = process.argv.slice(2)) {
  let options;
  try {
    options = parseArgs(argv);
  } catch (err) {
    if (err instanceof UsageError) {
      console.error(`classify: ${err.message}\n`);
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
  if (!isDir(root)) {
    console.error(`classify: 项目根目录不存在或不是目录: ${root}`);
    return 2;
  }

  const started = performance.now();
  const report = collectSignals(root, {
    files: options.files,
    keywords: options.keywords,
    callers: options.callers,
    publicApiChange: options.publicApiChange,
    stateOrConcurrency: options.stateOrConcurrency,
  });
  recordTrace({
    plugin: 'craft-super-code',
    cmd: 'classify',
    outcome: 'ok',
    durationMs: performance.now() - started,
    repoRoot: root,
    metrics: {
      tier: report.recommendedTier,
      file_count: options.files.length,
      callers: report.callers,
      impact_escalated: report.escalationRequired,
      risk_hits: report.riskHits.length,
    },
  });
  if (options.json) console.log(JSON.stringify(report));
  else console.log(formatText(report));
  return 0;
}

const invokedDirectly = Boolean(process.argv[1]) && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (invokedDirectly) {
  try {
    process.exitCode = main();
  } catch (err) {
    console.error(`classify: unexpected error: ${err && err.stack ? err.stack : err}`);
    process.exitCode = 2;
  }
}
