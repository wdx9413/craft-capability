#!/usr/bin/env node
/**
 * classify.mjs — 任务判档和阶段门禁。
 *
 * 只读扫描项目根目录，采集可用于判档的客观信号：技术栈、已有产物、CI/测试
 * 基础设施、受保护路径命中、风险主题和针对实际变更的检查建议。
 * 阶段建议。默认自动完成，需要人工门禁时显式指定 --mode manual。
 *
 * 用法：
 *   node scripts/classify.mjs [--root DIR] [--json]
 *                             [--files "a.ts,b.py"] [--keywords "auth,pii"]
 *   node scripts/classify.mjs --help
 *
 * 退出码：0 采集成功；1 门禁等待、返工或阻塞；
 * 2 用法/IO 错误。--json 时 stdout 仅输出单行 JSON，日志与错误走 stderr。
 */
import fs from 'node:fs';
import { knowledgeEntries } from 'craft-common-base/context-assets';
import { detect } from './detect-stack.mjs';
import { projectPolicy, coverageForPath, coverageRisks } from './lib/project-policy.mjs';
import { documentImpact } from './lib/document-impact.mjs';
import { readBaseline } from './lib/source-baseline.mjs';
import { lifecyclePlan } from './lib/lifecycle.mjs';
import { implementationFiles } from './lib/progress.mjs';
import { classifyChangedFiles } from './lib/diff-fingerprint.mjs';
import { productStatus } from './lib/delivery.mjs';
import {currentTaskId} from './lib/continuity.mjs';
import { settleTaskContext } from './lib/context-settlement.mjs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { recordTrace } from 'craft-common-base/trace';
import {
  evaluateDeliveryEvidence, updateDeliveryStatus,
  computePlanHash,
  generateTaskId,
  getCurrentBranch,
  readTaskState,
  sanitizeTaskId,
  writeTaskState,
} from './lib/task-state.mjs';

class UsageError extends Error {}

const SCHEMA = 'super-code.classify.v1';
const DEFAULT_PROTECTED = ['infra/**', 'schema/**', 'migrations/**', '.github/workflows/**'];
const PUBLIC_API = /\bpublic[- ]api\b|(?:公开|公共|对外)\s*(?:接口|API)/iu;
const STATE_CHANGE = /并发|状态转换|状态迁移|状态机|\b(?:concurrency|concurrent|state[- ]transition)\b/iu;
const SECURITY_TOPIC = /鉴权|认证|授权|权限|租户隔离|数据隔离|个人信息|隐私数据|不可信输入|资金|支付|扣款|退款|删除|外发|\b(?:auth|oauth2?|authentication|authorization|permissions?|(?:tenant|data)[- ]isolation|pii|untrusted[-_ ]input|payments?|refunds?|delet(?:e|ion)|purge|egress)\b/iu;
const CORE_ARTIFACTS = ['CONTEXT.md', 'CONTEXT-MAP.md'];
const ARTIFACT_KEYS = [
  'CONTEXT.md',
  'docs/adr',
  'docs/domain/aggregates.md',
  'docs/data/*.md',
  'CONTEXT-MAP.md',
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
  { stage: 'sc-retro', re: /^(?:\/?sc-retro\b|(?:请|帮我)?复盘(?:这次|本次|上次|这轮|一下|$))/iu },
  { stage: 'sc-learn', re: /^(?:\/?sc-learn\b|(?:请|帮我)?(?:记录|沉淀)(?:这次|本次|这条)?(?:教训|经验))/iu },
  { stage: 'sc-plan', re: /实施计划|拆分交付|交付依赖/u },
  { stage: 'sc-requirements', re: /需求说明|验收场景/u },
  { stage: 'craft-clarify', re: /(模糊|不清|不明|澄清|发散|探讨|头脑风暴|拷问|ambiguous|vague|unclear|clarify|clarification|brainstorm|grill)/i },
  { stage: 'sc-model', re: /(schema|entity|entities|实体|模型|model|domain|领域|聚合|aggregate|er图|表结构)/i },
  { stage: 'sc-tdd', re: /(bug|test|测试|修复|fix|缺陷|回归|red|green)/i },
  { stage: 'sc-review', re: /(review|审查|评审|audit)/i },
];

const BROWSER_EXPLICIT_RE = /\b(?:ego-browser|playwright(?:-cli)?|chrome-devtools|puppeteer|selenium|headless|e2e|end-to-end|web\s*automation|browser\s*automation|screenshot|localstorage|devtools)\b|(?:浏览器|登录态|网页|截图|端到端测试|抓包|控制台报错|录屏)/iu;
const BROWSER_DOM_RE = /\b(?:dom|cookie|cookies)\b/iu;
const BROWSER_SURFACE_RE = /(?:页面|后台|控制台|网站|url|\bpage\b|\bweb\b|\bsite\b)/iu;
const BROWSER_ACTION_RE = /(?:打开|访问|抓取|点击|填表|填写|操作|实测|复现|爬虫|自动登录|\bopen\b|\bvisit\b|\bnavigate\b|\bclick\b|\bfill\b|\bscrape\b|\bcrawl\b|\bbrowse\b|\bautomate\b)/iu;
const COPY_OR_STYLE_EDIT_RE = /(?:文案|标题|错别字|翻译|措辞|字样|提示语|占位符|样式|颜色|间距|边距|字体|布局|\btypo\b|\bcopy\b|\blabel\b|\bwording\b|\bcss\b|\bstyle\b)/iu;
const BROWSER_REGRESSION_RE = /\b(?:playwright|e2e|end-to-end|regression)\b|(?:回归测试|端到端|自动化回归)/iu;
const DESKTOP_GUI_RE = /\b(?:cua-driver|desktop\s*(?:app|gui|automation)|mac\s*app|native\s*app|accessibility\s*tree|gui\s*automation)\b|(?:原生桌面|桌面应用|桌面客户端|桌面软件|操作桌面|操控桌面|桌面窗口|微信窗口|点击菜单栏|模拟键鼠|原生客户端)/iu;
const GH_PLATFORM_RE = /\b(?:github|gh\s+(?:pr|issue|run|release)|pull\s*request|github\s*actions?)\b|(?:查\s*PR|拉取\s*PR|查看\s*Issue|GitHub\s*仓库)/iu;
const CONTEXT7_RE = /\b(?:context7|library\s*docs?|framework\s*docs?|official\s*docs?)\b|(?:查官方文档|最新\s*API\s*文档|三方库文档)/iu;
const SENTRY_RE = /\b(?:sentry)\b|(?:线上异常监控|Sentry\s*报错|错误监控平台)/iu;

/**
 * Deterministic ecosystem tool hints. Carefully avoids false positives on UI
 * copy/style edits (e.g. "修改登录页面文案" must NOT trigger browser login actions).
 */
export function detectEcosystemHints({ keywords = [], files = [], planSummary = '' } = {}) {
  const text = [...keywords, planSummary].filter(Boolean).join(' ').trim();
  const hints = [];
  if (!text) return hints;

  const hasExplicitBrowser = BROWSER_EXPLICIT_RE.test(text) || BROWSER_DOM_RE.test(text);
  const hasInteractivePage = BROWSER_SURFACE_RE.test(text)
    && BROWSER_ACTION_RE.test(text)
    && !COPY_OR_STYLE_EDIT_RE.test(text);

  if (hasExplicitBrowser || hasInteractivePage) {
    const isRegression = BROWSER_REGRESSION_RE.test(text);
    const recommended = isRegression
      ? ['playwright', 'ego-browser']
      : ['ego-browser', 'playwright', 'chrome-devtools'];
    hints.push({
      category: 'browser',
      recommended,
      matchedBy: isRegression ? 'browser_regression' : 'browser_interaction',
      guidance: isRegression
        ? '自动化网页回归优先使用 playwright / playwright-cli；需复用用户登录态协作时使用 ego-browser。'
        : '网页交互、登录态操作或页面诊断优先使用 ego-browser（复用登录态），自动化回归使用 playwright；若当前环境未安装请先提示用户。',
      requiresUserAuthorization: false,
      reference: 'references/ecosystem-routing.md',
    });
  }

  if (DESKTOP_GUI_RE.test(text)) {
    hints.push({
      category: 'desktop',
      recommended: ['cua-driver'],
      matchedBy: 'desktop_gui',
      guidance: '原生桌面 GUI 自动化请使用 cua-driver（高风险能力、默认不安装，执行前须获用户明确授权）。',
      requiresUserAuthorization: true,
      risk: 'high_risk_not_default',
      reference: 'references/ecosystem-routing.md',
    });
  }

  const externalTools = [];
  if (GH_PLATFORM_RE.test(text)) externalTools.push('gh');
  if (CONTEXT7_RE.test(text)) externalTools.push('context7');
  if (SENTRY_RE.test(text)) externalTools.push('sentry');
  if (externalTools.length > 0) {
    hints.push({
      category: 'external_platform',
      recommended: externalTools,
      matchedBy: 'external_platform',
      guidance: `外部代码托管/文档/监控任务优先使用已配置的只读 CLI/MCP：${externalTools.join(', ')}；缺失时给出按需安装或授权引导。`,
      requiresUserAuthorization: false,
      reference: 'references/ecosystem-routing.md',
    });
  }

  void files;
  return hints;
}

export function detectContractHints({ files = [], publicApiChange = false } = {}) {
  const hints = [];
  const sqlFiles = files.filter((f) => /\.sql$/iu.test(String(f).trim()));
  if (sqlFiles.length > 0) {
    hints.push({
      kind: 'ddl',
      files: sqlFiles,
      command: 'craft-contract --root .',
      reason: `变更包含 SQL/DDL 文件（${sqlFiles.join(', ')}），建议运行 craft-contract 执行 DDL 与契约检查。`,
    });
  }
  if (publicApiChange === true) {
    hints.push({
      kind: 'public-api',
      files: [],
      command: 'craft-contract --root .',
      reason: '变更涉及公共 API，建议运行 craft-contract 检查导出签名兼容性与文档漂移。',
    });
  }
  return hints;
}

function usage() {
  return `classify.mjs — 任务判档和阶段门禁

用法：
  node scripts/classify.mjs [--root DIR] [--json] [--files "a.ts,b.py"] [--keywords "auth,pii"]
  node scripts/classify.mjs --help

选项：
  --root DIR       项目根目录（默认：当前目录）
  --json           stdout 仅输出单行 JSON
  --requirements-file FILE   对照仓内原始需求 JSON，绑定后自动沿用
  --files LIST     逗号分隔的待改文件路径，用于受保护路径命中
  --keywords LIST  逗号分隔的需求关键词，用于风险主题与阶段建议
  --mode manual|auto  默认为自动完成（auto），需要人工门禁确认时使用 manual
  --gate plan|acceptance  开工或验收门禁。省略时只采集判档信号
  --verify-exit 0|1|2|3  当前改动的实际验证退出码
  --review-verdict VALUE  评审结果取自 craft-review --json
  --callers N      直接调用方数量
  --public-api-change / --state-or-concurrency  标明接口变更或核心状态并发风险
  --task-id ID     绑定或指定任务 ID（默认复用同分支活动任务或自动生成）
  --reject TEXT      明确否决项，可重复指定，随任务约束保留
  --constraint TEXT  可重复指定用户约束，参与 planHash 计算
  --line-threshold N / --branch-threshold N  任务增量行、分支百分比，普通改动默认 90/85
  --coverage-risk critical|high|normal|low  风险分级；关键路径自动提升，不得调低项目及 CI 下限
  --plan-summary TEXT  当前方案摘要，参与 planHash 计算
  --acceptance LIST  逗号分隔的验收项列表，参与 planHash 计算
  --require-coverage  标记本次任务必须执行增量覆盖率门禁
  --strict-lifecycle  启用 15 阶段严格前置生命周期门禁（默认关闭，auto 获批后可直接实施）
  --help           显示本帮助

输出：stack、artifacts、ci、tests、protectedHits、riskHits、checks、
reasonCodes、nextStageSuggestion、verificationHints（仅建议）、human_confirmation_required。
按 checks 检查变更。READY 仅表示本地可交付，不授予外部操作权限。

退出码：0 成功，1 检查失败/拒绝，2 用法/IO 错误。`;
}

const FLOW_OPTIONS = new Map([
  ['--mode', ['manual', 'auto']],
  ['--gate', ['plan', 'acceptance']],
  ['--verify-exit', ['0', '1', '2', '3']],
  ['--review-verdict', ['LGTM', 'FINDINGS', 'EMPTY', 'DRY_RUN', 'TRUNCATED', 'UNCONFIGURED']],
]);

function parseArgs(argv) {
  const args = { root: process.cwd(), json: false, files: [], keywords: [], acceptance: [], planSummary: '', taskId: null, requireCoverage: false, help: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (FLOW_OPTIONS.has(arg)) {
      const key = arg.slice(2);
      const value = argv[++i];
      if (Object.hasOwn(args, key) || !FLOW_OPTIONS.get(arg).includes(value)) {
        throw new UsageError(`invalid or duplicate ${arg}`);
      }
      args[key] = value;
      continue;
    }
    switch (arg) {
      case '--root':
        args.root = argv[++i];
        if (!args.root) throw new UsageError('--root requires a value');
        break;
      case '--json':
        args.json = true;
        break;
      case '--requirements-file':
        if (args.requirementsFile || !argv[i + 1]?.trim() || argv[i + 1].startsWith('-')) {
          throw new UsageError('--requirements-file requires one file');
        }
        args.requirementsFile = argv[++i];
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
      case '--task-id': {
        const value = argv[++i];
        if (!value) throw new UsageError('--task-id requires a value');
        args.taskId = sanitizeTaskId(value);
        break;
      }
      case '--reject':
      case '--constraint': {
        const value = argv[++i]?.trim();
        if (!value) throw new UsageError('--constraint requires a value');
        (args.constraints ??= []).push(arg === '--reject' ? 'REJECT ' + value : value);
        break;
      }
      case '--coverage-risk':
        args.coverageRisk = argv[++i];
        if (!Object.hasOwn(coverageRisks, args.coverageRisk)) throw new UsageError('invalid --coverage-risk');
        break;
      case '--line-threshold':
      case '--branch-threshold': {
        const value = argv[++i];
        if (!/^\d+(?:\.\d+)?$/u.test(value) || Number(value) > 100) throw new UsageError(arg + ' expects 0..100');
        args[arg === '--line-threshold' ? 'lineThreshold' : 'branchThreshold'] = Number(value);
        break;
      }
      case '--plan-summary': {
        const value = argv[++i];
        if (!value) throw new UsageError('--plan-summary requires a value');
        args.planSummary = value;
        break;
      }
      case '--acceptance': {
        const value = argv[++i];
        if (!value) throw new UsageError('--acceptance requires a value');
        args.acceptance = value.split(',').map((a) => a.trim()).filter(Boolean);
        break;
      }
      case '--require-coverage':
        args.requireCoverage = true;
        break;
      case '--strict-lifecycle':
        args.strictLifecycle = true;
        break;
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
      case '--approve-plan':
        args.approvePlan = true;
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
  if (args.gate !== 'acceptance' && (args['verify-exit'] || args['review-verdict'])) {
    throw new UsageError('check results require --gate acceptance');
  }
  if (args.requirementsFile && !args.gate) throw new UsageError('--requirements-file requires --gate');
  if (args.approvePlan && args.gate !== 'plan') {
    throw new UsageError('--approve-plan requires --gate plan');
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

function hasConfigWithPrefix(root, prefixes) {
  if (!isDir(root)) return false;
  return fs.readdirSync(root, { withFileTypes: true })
    .some((entry) => entry.isFile() && prefixes.some((prefix) => entry.name.startsWith(prefix)));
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
  const topics = policyTopics.map((topic) => topic.trim().toLowerCase());
  const words = (text) => text.replaceAll('_', ' ');
  const hasRisk = (text) => PUBLIC_API.test(words(text)) || SECURITY_TOPIC.test(words(text))
    || topics.some((topic) => text.toLowerCase().includes(topic));
  const riskHits = [...new Set(keywords.filter(hasRisk))];
  const acceptanceItems = Array.isArray(options.acceptanceItems) ? options.acceptanceItems : [];
  const requirements = [options.planSummary || '', ...acceptanceItems];
  const riskDetected = riskHits.length > 0 || requirements.some(hasRisk);
  const signals = [...keywords, ...requirements].map(words);
  const callers = Number.isSafeInteger(options.callers) ? options.callers : 0;
  const publicApiChange = options.publicApiChange === true
    || signals.some((text) => PUBLIC_API.test(text));
  const stateOrConcurrency = options.stateOrConcurrency === true
    || signals.some((text) => STATE_CHANGE.test(text));
  const escalationRequired = callers > 5;
  const checks = ['验证', '增量覆盖率', '独立评审', '产品验收'];
  if (publicApiChange) checks.push('接口兼容');
  if (stateOrConcurrency) checks.push('状态与并发');
  if (protectedHits.length || riskDetected) checks.push('安全边界');
  if (escalationRequired || files.length > 8) checks.push('调用方回归');
  const reasonCodes = [];
  if (protectedHits.length > 0) reasonCodes.push('RISK_PATH');
  if (riskDetected) reasonCodes.push('RISK_TOPIC');
  if (escalationRequired) reasonCodes.push('IMPACT_ESCALATION');
  const contractHints = detectContractHints({ files, publicApiChange });
  const ecosystemHints = detectEcosystemHints({
    keywords,
    files,
    planSummary: options.planSummary || '',
  });
  if (contractHints.length > 0) reasonCodes.push('CONTRACT_CHECK');
  if (CORE_ARTIFACTS.some((key) => !artifacts[key])) reasonCodes.push('ARTIFACT_GAP');

  const resolvedRoot = path.resolve(root);
  const branch = getCurrentBranch(resolvedRoot);
  const updatedAt = new Date().toISOString();
  const thresholds = options.thresholds;
  const planHash = computePlanHash({
    configuration: options.configuration,
    requirementsBaseline: options.requirementsBaseline,
    thresholds,
    constraints: options.constraints,
    planSummary: options.planSummary || '',
    files,
    keywords,
    checks,
    acceptanceItems,
    publicApiChange,
    stateOrConcurrency,
  });
  const active = options.taskId ? null : readTaskState(resolvedRoot, { currentBranch: branch });
  const taskId = options.taskId
    ? sanitizeTaskId(options.taskId)
    : (active && active.exists && active.taskId && !active.stale
      ? active.taskId
      : currentTaskId(resolvedRoot,branch) ?? generateTaskId(resolvedRoot, branch, planHash));

  return {
    schema: SCHEMA,
    root: resolvedRoot,
    ok: true,
    taskId,
    planHash,
    thresholds,
    requirementsBaseline: options.requirementsBaseline ?? null,
    lifecycle: lifecyclePlan(checks, files),
    branch,
    updatedAt,
    stack,
    artifacts,
    ci,
    tests,
    protectedPatterns,
    protectedHits,
    riskHits,
    checks,
    callers,
    escalationRequired,
    reasonCodes,
    ecosystemHints,
    contractHints,
    nextStageSuggestion: suggestStage(keywords),
    mode: options.mode === 'manual' ? 'manual' : 'auto',
    human_confirmation_required: options.mode === 'manual',
  };
}

// The host supplies current check results and obtains user decisions. This
// command never grants permissions or stores approvals across tasks.
function gateAction(report, options) {
  const manual = report.human_confirmation_required;
  if (options.gate === 'plan') return manual && !options.approvePlan ? 'WAIT_PLAN' : 'IMPLEMENT';
  const verify = options['verify-exit'];
  const review = options['review-verdict'];
  if (verify === '3') return 'STOP_BREAKER';
  if (verify === '1') return 'REPAIR';
  if (verify !== '0') return 'BLOCKED';
  if (review === 'FINDINGS') return 'REPAIR';
  if (review && review !== 'LGTM') return 'BLOCKED';
  return manual ? 'WAIT_ACCEPTANCE' : 'READY';
}

function replanReasons(root, previous, report, files) {
  const reasons = [];
  if (report.objectiveChanged) reasons.push('任务目标已变化');
  if (report.droppedAcceptance.length) reasons.push('移除了原验收场景');
  // WAIT_PLAN stores the proposed plan. Repeating it must not turn the proposal into approval.
  if (!previous.approved) reasons.push('上次计划变更仍在等待确认');
  if (previous.mode === 'manual' && report.mode === 'auto') reasons.push('手动确认改为自动完成');
  if (!previous.approvedPlanHash) return reasons;
  const retained = new Set(implementationFiles(root, files));
  const removed = implementationFiles(root, previous.scopeFiles)
    .filter((file) => !retained.has(file));
  if (removed.length) reasons.push(`移除了 ${removed.length} 个原定功能实现文件`);
  for (const check of previous.checks) {
    if (!report.checks.includes(check)) reasons.push(`移除了${check}检查`);
  }
  for (const [key, name] of [['lineThreshold', '行'], ['branchThreshold', '分支']]) {
    const before = previous.thresholds?.[key] ?? 100;
    const after = report.thresholds[key];
    if (after < before) reasons.push(`${name}覆盖率门槛从 ${before}% 降至 ${after}%`);
  }
  if (previous.configuration?.riskPolicy || report.configuration.riskPolicy) {
    for (const file of retained) {
      const before = coverageForPath(previous.configuration ?? { thresholds: previous.thresholds }, file);
      const after = coverageForPath(report.configuration, file);
      if (Object.keys(coverageRisks.critical).some(key => after.thresholds[key] < (before.thresholds?.[key] ?? 100))) {
        reasons.push(`降低了 ${file} 的覆盖率门槛`);
      }
    }
  }
  return reasons;
}

// Suggestions are not plan requirements, execution receipts or permission to operate a host.
function verificationHints(report, { files, keywords, planSummary, acceptance }) {
  const { hasAnyChanges, isPureDocs, hasExecutableChanges } = classifyChangedFiles(report.root, { files });
  if (!hasAnyChanges) return ['先按验收条件确定入口和改动范围'];
  if (isPureDocs) return ['核对原始来源、链接和示例，按需试跑文档中的命令'];
  const hints = [hasExecutableChanges ? '运行项目静态检查和增量单测，保留能复现问题的反例' : '校验配置并从实际入口试用'];
  const text = [...keywords, planSummary, ...acceptance].join(' ');
  const contract = report.contractHints.length > 0;
  if (contract) hints.push('用现有调用方复验契约，覆盖旧输入和不兼容输入');
  if (contract || /跨层|跨端|跨进程|端到端|\b(?:e2e|end-to-end)\b/iu.test(text)) hints.push('从用户入口做端到端检查，独立回读结果');
  if (/界面|页面|布局|桌面窗口|\b(?:ui|gui|layout)\b/iu.test(text) || files.some(f => /\.(?:[jt]sx|vue|svelte|html|css|scss)$/iu.test(f))) {
    hints.push('在获准的真实界面检查渲染和交互，覆盖窄屏与错误状态');
  }
  if (/解析|转换|往返|序列化|导入导出|\b(?:parser|codec|round[- ]trip)\b/iu.test(text)) hints.push('用属性测试检查边界输入、往返一致性或幂等性');
  if (report.checks.includes('状态与并发')) hints.push('做有限状态枚举，检查中断、乱序回执和重复提交');
  if (report.checks.includes('安全边界') || report.coveragePlan.some(p => p.risk === 'critical')) {
    hints.push('验证越权请求被拒绝，核对没有写入或外发副作用');
  }
  return hints;
}

function formatText(report) {
  const yesNo = (value) => (value ? 'YES' : 'NO');
  const lines = [
    `classify: root=${report.root}`,
    'stack: ' + JSON.stringify(report.stack || report.project.stack.languages),
    'knowledge: ' + report.project.knowledge.join(', '),
    'coverage: ' + JSON.stringify(report.configuration.thresholds) + ' ' + JSON.stringify(report.configuration.sources),
    ...report.coveragePlan.map(p => `  ${p.file}: ${p.risk} ${p.thresholds.lineThreshold}/${p.thresholds.branchThreshold}`),
    `artifacts: ${ARTIFACT_KEYS.map((key) => `${key}=${yesNo(report.artifacts[key])}`).join('  ')}`,
    `ci: ${yesNo(report.ci)}  tests: ${yesNo(report.tests)}`,
    `protectedHits: ${report.protectedHits.join(', ') || '(none)'}`,
    `riskHits: ${report.riskHits.join(', ') || '(none)'}`,
    `reasonCodes: ${report.reasonCodes.join(', ') || '(none)'}`,
    `nextStageSuggestion: ${report.nextStageSuggestion}`,
    `验证建议（未执行）：${report.verificationHints.join('；')}`,
    `执行方式：${report.mode === 'auto' ? '自动完成' : '手动确认'} · ${report.checks.join('、')}`,
    `human_confirmation_required: ${report.human_confirmation_required}`,
  ];
  if (report.ecosystemHints?.length > 0) {
    lines.push(`ecosystemHints: ${report.ecosystemHints.map((h) => `${h.category}->${h.recommended.join('/')}`).join('; ')}`);
  }
  if (report.contractHints?.length > 0) {
    lines.push(`contractHints: ${report.contractHints.map((h) => `${h.kind}(${h.command})`).join('; ')}`);
  }
  if (report.blockingReason) lines.push(report.blockingReason);
  if (report.action) lines.push(`action: ${report.action}`);
  return lines.join('\n');
}

function persistTaskGate(root, report, options) {
  try {
    if (options.gate === 'acceptance') {
      const evidence = evaluateDeliveryEvidence(root, { taskId: report.taskId });
      const task = evidence.taskState.task;
      const samePlan = evidence.taskState.effectiveApproved && task.planHash === report.planHash && task.mode === report.mode;
      report.maintenance = evidence.maintenance;
      report.approved = Boolean(samePlan);
      report.planVersion = task?.planVersion;
      report.deliveryStatus = samePlan ? evidence.deliveryStatus : 'pending';
      report.blockingReason = samePlan ? evidence.blockingCheck?.reason : 'plan_missing_or_changed';
      if (['READY', 'WAIT_ACCEPTANCE'].includes(report.action) && (!samePlan || !evidence.ok)) {
        report.action = 'BLOCKED';
        report.ok = false;
      }
      if (samePlan && evidence.ok && ['READY', 'WAIT_ACCEPTANCE'].includes(report.action) &&
          evidence.fileClasses.requiresVerification && !task.acceptanceItems.length) {
        report.ok = false;
        report.action = 'BLOCKED';
        report.blockingReason = 'missing_acceptance_items';
      } else if (samePlan && evidence.ok && !evidence.fileClasses.isPureDocs && task.acceptanceItems.length && ['READY', 'WAIT_ACCEPTANCE'].includes(report.action)) {
        report.product = productStatus(root, report.taskId, evidence.fingerprint);
        if (!report.product.ready) {
          report.action = 'BLOCKED';
          report.ok = false;
          report.blockingReason = 'product_acceptance_pending';
        }
      }
      if (samePlan) {
        const status = report.action === 'READY' ? 'passed' : report.action === 'STOP_BREAKER'
          ? 'handed_off' : report.action === 'REPAIR' ? 'failed' : 'pending';
        const saved = updateDeliveryStatus(root, status, { taskId: report.taskId });
        // Only the explicit acceptance gate establishes READY. A passive Stop
        // can also write "passed" while running read-only or in a child agent.
        if (report.action === 'READY' && saved?.deliveryStatus === 'passed') {
          const owner = process.env.SC_SESSION_ID || process.env.CODEX_THREAD_ID ||
            process.env.CLAUDE_SESSION_ID || process.env.ANTIGRAVITY_CONVERSATION_ID;
          settleTaskContext(root, report.taskId, owner);
        }
        report.deliveryStatus = status;
      }
      return;
    }
    const approved = report.action === 'IMPLEMENT' || options.approvePlan === true;
    const deliveryStatus = 'pending';
    const state = writeTaskState(
      root,
      {
        taskId: report.taskId,
        planHash: report.planHash,
        thresholds: report.thresholds,
        configuration: report.configuration,
        requirementsBaseline: report.requirementsBaseline,
        lifecycle: true,
        strictLifecycle: Boolean(options.strictLifecycle),
        planSummary: options.planSummary || '',
        gate: options.gate,
        mode: report.mode,
        action: report.action,
        checks: report.checks,
        approved,
        scopeFiles: options.files,
        constraints: options.constraints,
        acceptanceItems: options.acceptance || [],
        branch: report.branch,
        requireCoverage: options.requireCoverage === true,
        deliveryStatus,
      },
      {
        approvePlan: options.gate === 'plan' && approved,
        nowIso: report.updatedAt,
      },
    );
    report.planVersion = state.planVersion;
    report.approved = state.approved;
    report.approvedPlanHash = state.approvedPlanHash;
  } catch (error) {
    report.ok = false;
    report.action = 'BLOCKED';
    report.blockingReason = error.message;
  }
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
  const selected = options.taskId || process.env.SC_TASK_ID;
  const prior = readTaskState(root, { taskId: selected });
  if (options.gate && prior.task && (selected || !prior.stale)) {
    options.constraints = [...new Set([...(prior.task.constraints || []), ...(options.constraints || [])])];
    if (!options.planSummary) options.planSummary = prior.task.planSummary;
    if (!options.acceptance.length) options.acceptance = prior.task.acceptanceItems;
    options.requirementsFile ??= prior.task.requirementsBaseline?.file;
  }
  const configuration = projectPolicy(root, options, prior.stale ? undefined : prior.task?.configuration, !options.gate);
  const { thresholds } = configuration;
  let requirementsBaseline;
  let sourceError;
  if (options.requirementsFile) {
    try {
      requirementsBaseline = readBaseline(root, options.requirementsFile,
        options.acceptance, options.files);
    } catch (error) {
      sourceError = error.message;
    }
  }
  const report = collectSignals(root, {
    configuration,
    requirementsBaseline,
    thresholds,
    mode: options.mode,
    files: options.files,
    keywords: options.keywords,
    callers: options.callers,
    publicApiChange: options.publicApiChange,
    stateOrConcurrency: options.stateOrConcurrency,
    taskId: options.taskId || process.env.SC_TASK_ID,
    planSummary: options.planSummary,
    constraints: options.constraints,
    acceptanceItems: options.acceptance,
  });
  report.configuration = configuration;
  report.coveragePlan = options.files.map(file => ({ file, ...coverageForPath(configuration, file) }));
  report.verificationHints = verificationHints(report, options);
  const entries = ['AGENTS.md','README.md',...Object.values(configuration.docs)];
  const present = knowledgeEntries(root,options.files,Object.values(configuration.docs));
  const detected = detect(root);
  // Project commands can contain private values. Only expose script entry names here.
  if (detected.languages.includes('javascript/typescript')) {
    const scripts = readJsonSafe(path.join(root,'package.json'))?.scripts ?? {};
    for (const [key,value] of Object.entries(detected.commands)) {
      if (!value) continue;
      const name = Object.keys(scripts).find(n => scripts[n] === value && /^[a-z][a-z0-9:._-]*$/i.test(n));
      detected.commands[key] = name ? 'package.json#scripts.' + name : 'package.json#scripts';
    }
  }
  report.project = {stack:detected, knowledge:present, missing:entries.filter(f=>!present.includes(f)),
    impact:documentImpact(options.files,options.planSummary), context:'unverified',
    protectedPaths:report.protectedPatterns,
    branch:report.branch, root, ci:report.ci, checks:report.checks};
  if (options.gate) {
    report.action = gateAction(report, options);
    report.ok = ['IMPLEMENT', 'READY'].includes(report.action);
    const previous = prior.task;
    if (previous && previous.taskId === report.taskId) {
      report.objectiveChanged = previous.planSummary !== options.planSummary;
      report.droppedAcceptance = previous.acceptanceItems.filter(item => !options.acceptance.includes(item));
      if (options.gate === 'plan' && !options.approvePlan) {
        const reasons = replanReasons(root, previous, report, options.files);
        if (reasons.length) {
          report.action = 'WAIT_PLAN';
          report.ok = false;
          report.human_confirmation_required = true;
          report.confirmationReasons = reasons;
          report.blockingReason = `请确认计划变更。${reasons.join('。')}。`;
        }
      }
    }
    const baseline = previous?.requirementsBaseline;
    if (options.gate === 'acceptance' && previous?.configuration && previous.taskId === report.taskId &&
        JSON.stringify(configuration) !== JSON.stringify(previous.configuration)) {
      sourceError = '项目配置已变化，请重新确认计划并验证';
    }
    if (sourceError) {
      report.action = 'BLOCKED';
      report.ok = false;
      report.blockingReason = sourceError;
    } else if (requirementsBaseline && previous?.approvedPlanHash && !options.approvePlan &&
      (baseline?.file !== requirementsBaseline.file ||
      baseline.digest !== requirementsBaseline.digest)) {
      report.action = options.gate === 'plan' ? 'WAIT_PLAN' : 'BLOCKED';
      report.ok = false;
      report.human_confirmation_required = true;
      report.blockingReason = '原始需求清单来源或内容已变化，请重新确认计划';
    } else {
      persistTaskGate(root, report, options);
    }
  }
  recordTrace({
    plugin: 'craft-super-code',
    cmd: 'classify', taskId: report.taskId,
    outcome: report.ok ? 'ok' : 'fail',
    durationMs: performance.now() - started,
    repoRoot: root,
    metrics: {
      mode: report.mode,
      action: report.action ?? 'CLASSIFY',
      check_count: report.checks.length,
      file_count: options.files.length,
      callers: report.callers,
      impact_escalated: report.escalationRequired,
      risk_hits: report.riskHits.length,
    },
  });
  if (options.json) console.log(JSON.stringify(report));
  else console.log(formatText(report));
  return report.ok ? 0 : 1;
}

const invokedDirectly = Boolean(process.argv[1]) && fs.existsSync(process.argv[1]) && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url);
if (invokedDirectly) {
  try {
    process.exitCode = main();
  } catch (err) {
    console.error(`classify: unexpected error: ${err && err.stack ? err.stack : err}`);
    process.exitCode = 2;
  }
}
